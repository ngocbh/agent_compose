/**
 * A process's owner of its background calls. `BackgroundOwners` keeps one `LogOwner` per run log,
 * which holds the calls that moved to the background in this process and sends each one's end to
 * its agent once, as a keyed note signed by the call's label.
 *
 * An owner outlives the segment that moved a call, so it keeps the delivery options, clock and
 * limits of the segment that last moved the run, reads that clock only for the time, and sleeps
 * only on its own timers. It aborts a call the run's end cancelled.
 *
 * Knows about: diagnostics, labels, memory/base (`Author`), nodes/base (`AdoptedCall`), platform,
 * runtime/background, runtime/engine (`DeliveryOp`), runtime/log (`BackgroundSend`, records),
 * runtime/state (`DeliveryRefused`), tools/background (label rules, abort reasons), tools/gate
 * (`isThenable`), typesys.
 */

import { reprText } from "../diagnostics.ts";
import { labelsAlike } from "../labels.ts";
import type { Author } from "../memory/base.ts";
import type { AdoptedCall, CallEnd, LabelClaim } from "../nodes/base.ts";
import { type Scheduler, unrefScheduler, warn as yianWarn } from "../platform.ts";
import { BackgroundCancelled, type BackgroundLabels, labelStem, toolLabelRefusal } from "../tools/background.ts";
import { isThenable } from "../tools/gate.ts";
import { YianRangeError } from "../typesys/errors.ts";
import { eventBytes } from "../typesys/json.ts";
import { defaultRunId } from "../typesys/seeding.ts";
import { codePointCount } from "../typesys/values.ts";
import type { BackgroundState } from "./background.ts";
import type { DeliveryOp } from "./engine.ts";
import { type BackgroundSend, RunCancelledRecord, type RunRecord } from "./log.ts";
import { DeliveryRefused } from "./state.ts";

/** The owner's first wait before it sends a note to a busy log again; each later wait doubles. */
const BUSY_FIRST_MS = 100;
/** The owner's longest wait before it sends a note to a busy log again. */
const BUSY_MOST_MS = 5_000;

/** What `deliver` gives back: the send's seq (`null` when it appended nothing), or that another writer holds the log. */
export type DeliverResult = { readonly seq: number | null } | { readonly busy: true };

/**
 * Deliver `op` to the run at `log` (its real path) with `options`, the delivery options of the
 * segment that last moved the run.
 *
 * @throws DeliveryRefused when the run refuses it; nothing was appended.
 */
export type BackgroundDeliver = (log: string, op: DeliveryOp, options: unknown) => Promise<DeliverResult>;

/** The run's recorded limits that cut an end note. */
export interface NoteLimits {
  /** `YIAN_BACKGROUND_NOTE_CHARS`: the most characters of a call's text the agent reads. */
  readonly noteChars: number;
  /** `YIAN_MAX_EVENT_BYTES`: the largest event the run's inboxes take. */
  readonly maxEventBytes: number;
}

/** A note that landed, as the host hears of it (`onNote`). */
export interface NoteEvent {
  /** The run's log, as the host named it. */
  readonly log: string;
  readonly handle: string;
  /** What the note says: the call ended. */
  readonly kind: "end";
  /** Whether the agent reads it only with its next turn; never for an end note. */
  readonly quiet: boolean;
  /** Its send's seq. */
  readonly seq: number;
  readonly outcome: CallEnd["outcome"];
}

/** What a host is called with once each note lands; a promise it returns that rejects is warned of. */
export type NoteListener = (note: NoteEvent) => void | PromiseLike<void>;

/** What the segment that last moved a run gives the run's owner. */
export interface OwnerSegment {
  readonly runId: string;
  /** The run's log, as the host named it. */
  readonly log: string;
  /** Called once each note lands; a segment that leaves it out keeps the last, and `null` clears it. */
  readonly onNote?: NoteListener | null;
  /** The options `deliver` sends with; the owner only hands them back. */
  readonly delivery: unknown;
  /** The run's clock, read only for the time: the owner never sleeps on it. */
  readonly scheduler: Scheduler;
  /** From the run's recorded defaults. */
  readonly limits: NoteLimits;
}

/** How a process's owner reaches its runs, makes its ids, waits and warns. */
export interface BackgroundOwnersOptions {
  readonly deliver: BackgroundDeliver;
  /** Make the id a log's owner records on its calls; a fresh random id by default. */
  readonly newOwnerId?: () => string;
  /** Every wait of the owner sleeps here: by default the system clock, whose timers never keep the process alive. */
  readonly timers?: Scheduler;
  /** Where the owner's warnings go: yian's `warn` by default. */
  readonly warn?: (message: string) => void;
}

/** The parts of `BackgroundOwnersOptions` each `LogOwner` shares, with the defaults filled in. */
interface OwnerPorts {
  readonly deliver: BackgroundDeliver;
  readonly newOwnerId: () => string;
  readonly timers: Scheduler;
  readonly warn: (message: string) => void;
}

/** A process's owner of background calls: one `LogOwner` per run log. */
export class BackgroundOwners {
  /** Where every wait of the owner sleeps. */
  readonly timers: Scheduler;
  readonly #ports: OwnerPorts;
  readonly #logs = new Map<string, LogOwner>();

  constructor(options: BackgroundOwnersOptions) {
    const { deliver, newOwnerId = defaultRunId, timers = unrefScheduler, warn = yianWarn } = options;
    this.#ports = { deliver, newOwnerId, timers, warn };
    this.timers = timers;
  }

  /** The owner of the log at `key` (its real path), when it has been made. */
  ownerOf(key: string): LogOwner | undefined {
    return this.#logs.get(key);
  }

  /**
   * Return the owner of the log at `key` (its real path), made on first use, and take `segment`'s
   * delivery options, clock, limits and `onNote` for it: the segment that moved the run last wins,
   * and one that leaves `onNote` out keeps the last.
   */
  forLog(key: string, segment: OwnerSegment): LogOwner {
    let log = this.#logs.get(key);
    if (log === undefined) {
      log = new LogOwner(key, this.#ports, segment);
      this.#logs.set(key, log);
    } else {
      log.refresh(segment);
    }
    return log;
  }
}

/** One run log's owner in this process: the calls that moved here, and their ends. */
export class LogOwner {
  /** The log's real path, which `deliver` is given. */
  readonly key: string;
  readonly #ports: OwnerPorts;
  #segment: OwnerSegment;
  #onNote: NoteListener | null = null;
  #id: string | null = null;
  /** The calls this owner still runs or still sends the end of, by handle, in adoption order. */
  readonly #live = new Map<string, AdoptedCall>();
  /** Each call's end, from when it is adopted until its note lands or is dropped. */
  readonly #ending = new Set<Promise<void>>();
  /** The labels claimed for calls whose yields aren't written yet. */
  readonly #claims = new Set<string>();
  /** What this owner warned of once. */
  readonly #warned = new Set<string>();
  /** The live calls the run's end cancelled, whose ends it would refuse. */
  readonly #cancelled = new Set<string>();

  /** @internal Made by `BackgroundOwners.forLog`. */
  constructor(key: string, ports: OwnerPorts, segment: OwnerSegment) {
    this.key = key;
    this.#ports = ports;
    this.#segment = segment;
    this.refresh(segment);
  }

  /** @internal Take `segment`'s delivery options, clock, limits and `onNote` from now on. */
  refresh(segment: OwnerSegment): void {
    this.#segment = segment;
    if (segment.onNote !== undefined) this.listen(segment.onNote);
  }

  /** Call `onNote` once each note lands from now on; `null` for no one. */
  listen(onNote: NoteListener | null): void {
    this.#onNote = onNote;
  }

  /** This process's owner id in the run: made at the first call, then kept for the log. */
  owner(): string {
    this.#id ??= this.#ports.newOwnerId();
    return this.#id;
  }

  /**
   * Take on `call`, whose yield committed: when it ends, send its end to its agent once.
   *
   * @throws RangeError when this owner still has a call with its handle.
   */
  adopt(call: AdoptedCall): void {
    if (this.#live.has(call.handle)) throw new YianRangeError(`background call ${reprText(call.handle)} is already adopted`);
    this.#live.set(call.handle, call);
    const ending: Promise<void> = this.#end(call).finally(() => {
      this.#live.delete(call.handle);
      this.#cancelled.delete(call.handle);
      this.#ending.delete(ending);
    });
    // `#end` never rejects; this keeps a host free of an unhandled rejection should that break.
    ending.catch(() => {});
    this.#ending.add(ending);
  }

  /**
   * Claim a label for a call of `tool` (the name the model sees) about to move: `label` as given
   * when it ends in a number, else `<label> <k>`, `k` the first number above the run's labels of
   * that stem (`background`'s) that no open claim of this owner holds. Only the process moving a run
   * writes its yields, so the claim is exact. A label the run or a claim already holds, one that
   * reads as another call's (`labelsAlike`), or one `labels` refuse for `tool` (`toolLabelRefusal`)
   * falls back to `<tool> <k>`, or to `<stem> <k>` when `labels` refuse the name itself, `stem`
   * being the tool's own label, which the run checked at its start; `k` is the first number above
   * the run's labels of it that none of these refuse. So does a call whose hook `failed`, which says
   * why it named no label. A fallback warns once, in the caller's context. The claim holds until
   * `committed()` or `drop()`; a dropped number is free again.
   *
   * @throws RangeError when `labels` refuse `stem` too, which a run's start rules out.
   */
  claimLabel(
    label: string,
    background: BackgroundState,
    tool: string,
    stem: string,
    labels: BackgroundLabels,
    failed: string | null = null,
  ): LabelClaim {
    const used = [...background.calls.values()].map((call) => call.label);
    const taken = [...used, ...this.#claims];
    /** Why no call of `tool` may sign `candidate`, or `null` when it may. */
    const refusal = (candidate: string): string | null => {
      if (taken.includes(candidate)) return `a background call's label \`${candidate}\` is already used`;
      const alike = taken.find((other) => labelsAlike(candidate, other) !== null);
      if (alike !== undefined) return `a background call's label \`${candidate}\` reads as \`${alike}\`, another call's`;
      return toolLabelRefusal(candidate, tool, labels);
    };
    /** `base` and its first number above the run's labels of that stem that `fits`. */
    const numbered = (base: string, fits: (candidate: string) => boolean) => {
      const numbers = used.filter((other) => labelStem(other) === base).map((other) => Number(other.slice(base.length + 1)));
      let k = 1 + Math.max(0, ...numbers);
      while (!fits(`${base} ${k}`)) k++;
      return `${base} ${k}`;
    };
    let claimed = labelStem(label) === label ? numbered(label, (candidate) => !taken.includes(candidate)) : label;
    const why = failed === null ? refusal(claimed) : null;
    if (failed !== null || why !== null) {
      // Only finitely many numbers of a base `labels` allow are refused, so the numbering ends.
      const base = [tool, stem].find((each) => toolLabelRefusal(each, tool, labels) === null);
      if (base === undefined) throw new YianRangeError(`tool ${reprText(tool)} has no label it may sign a background call with`);
      const fallback = numbered(base, (candidate) => refusal(candidate) === null);
      yianWarn(failed === null ? `${why}, so it is signed \`${fallback}\`` : `${failed}, so its call is signed \`${fallback}\``);
      claimed = fallback;
    }
    this.#claims.add(claimed);
    const release = () => void this.#claims.delete(claimed);
    return { label: claimed, committed: release, drop: release };
  }

  /** Warn `message` in the caller's context, the first time this owner is told of `topic`. */
  warnOnce(topic: string, message: string): void {
    if (this.#warned.has(topic)) return;
    this.#warned.add(topic);
    yianWarn(message);
  }

  /**
   * Abort each call this owner still runs that `background` (the run's calls) settled `cancelled`,
   * as the run's end does; its end then sends nothing.
   */
  sawState(background: BackgroundState): void {
    for (const call of this.#live.values()) {
      if (background.calls.get(call.handle)?.outcome === "cancelled") this.#cancel(call);
    }
  }

  /** Abort every call this owner still runs when `record`, appended outside a segment, ends the run. */
  sawRecord(record: RunRecord): void {
    if (record instanceof RunCancelledRecord) for (const call of this.#live.values()) this.#cancel(call);
  }

  /** Abort `call`, which the run's end cancelled, once. */
  #cancel(call: AdoptedCall): void {
    if (this.#cancelled.has(call.handle)) return;
    this.#cancelled.add(call.handle);
    call.abort(new BackgroundCancelled("run_end"));
  }

  /** The calls this owner still runs, or whose end it still sends, in adoption order. */
  live(): readonly AdoptedCall[] {
    return [...this.#live.values()];
  }

  /** Resolve once every adopted call's end has been sent or dropped. */
  async settledAll(): Promise<void> {
    while (this.#ending.size > 0) await Promise.all(this.#ending);
  }

  /**
   * Wait for `call` to end, then send its end note; never rejects. A call the run's end cancelled
   * sends none. A note the run refuses as `ended` or `settled` is dropped, since no one waits for
   * it; any other failure leaves the call open, with a warning.
   */
  async #end(call: AdoptedCall): Promise<void> {
    let note: NoteEvent;
    try {
      const end = await call.ended;
      // The run would refuse it as ended, after a pointless open of its log.
      if (this.#cancelled.has(call.handle)) return;
      const seq = await this.#send(this.#endOp(call, end));
      note = { log: this.#segment.log, handle: call.handle, kind: "end", quiet: false, seq, outcome: end.outcome };
    } catch (error) {
      if (error instanceof DeliveryRefused && (error.reason === "ended" || error.reason === "settled")) return;
      this.#warn(`background call ${call.label} (handle ${reprText(call.handle)}) sent no end note, so it stays open`, error);
      return;
    }
    const threw = (error: unknown) => this.#warn(`a host's onNote for background call ${call.label} threw`, error);
    try {
      const returned = this.#onNote?.(note);
      if (isThenable(returned)) Promise.resolve(returned).then(undefined, threw);
    } catch (error) {
      threw(error);
    }
  }

  /** Warn of `what`, then why; a host's warning sink that throws has nowhere to report to. */
  #warn(what: string, error: unknown): void {
    try {
      this.#ports.warn(`${what}: ${error instanceof Error ? error.message : String(error)}`);
    } catch {
      // Nothing to do.
    }
  }

  /** Deliver `op`, again after a wait on the owner's timers while another writer holds the log; return its seq. */
  async #send(op: DeliveryOp): Promise<number> {
    for (let wait = BUSY_FIRST_MS; ; wait = Math.min(2 * wait, BUSY_MOST_MS)) {
      const delivered = await this.#ports.deliver(this.key, op, this.#segment.delivery);
      // A send always has a seq: a repeat's is the first send's.
      if (!("busy" in delivered)) return delivered.seq!;
      await this.#ports.timers.sleep(wait);
    }
  }

  /** The send of `call`'s end, which ends now: keyed by its handle, signed by its label, made by its tool. */
  #endOp(call: AdoptedCall, end: CallEnd): DeliveryOp {
    const { runId, scheduler, limits } = this.#segment;
    const note = endNote(call, end, { ...limits, now: scheduler.now() });
    const by: Author = { kind: "tool", name: call.tool, run: runId, node: call.node };
    const background: BackgroundSend = { handle: call.handle, outcome: end.outcome, result: note.result };
    return { kind: "send", inbox: call.inbox, event: note.message, key: `background:${call.handle}:end`, by, background };
  }
}

/** A call's end note: the text its agent reads, the message that carries it, and the result to record. */
export interface EndNote {
  readonly text: string;
  /** A user message signed by the call's label, as an `Inbox(Message)` takes it. */
  readonly message: { readonly role: "user"; readonly author: string; readonly parts: readonly [{ type: "text"; text: string }] };
  /** The call's whole result, cut only to fit `YIAN_MAX_EVENT_BYTES`. */
  readonly result: string;
}

/**
 * Return the end note of `call`, which ended as `end` at `limits.now` (the run's clock): a head
 * naming its label, handle, outcome and how long it ran, then the agent's text. The text is cut at
 * `limits.noteChars` characters (code points), then further until the message fits
 * `limits.maxEventBytes`; a head that alone is over it is cut too. The result is cut only to fit
 * `maxEventBytes`. A cut text ends with where it was cut. A lone surrogate in the text or the
 * result is replaced by U+FFFD.
 */
export function endNote(
  call: Pick<AdoptedCall, "label" | "handle" | "startedAt">,
  end: CallEnd,
  limits: NoteLimits & { readonly now: number },
): EndNote {
  const seconds = Math.max(0, Math.round((limits.now - call.startedAt) / 1000));
  const head = `${call.label} (handle \`${call.handle}\`) ended after ${seconds} s: ${end.outcome}.\n\n`;
  const message = (text: string) => ({ role: "user", author: call.label, parts: [{ type: "text", text }] }) as const;
  const fits = (text: string) => eventBytes(message(text)) <= limits.maxEventBytes;
  // A lone surrogate can't be written to the log, so it reads as U+FFFD.
  const [said, whole] = [end.text.toWellFormed(), end.result.toWellFormed()];
  const body = fitted(said, limits.noteChars, (cut) => fits(head + cut));
  const text = fits(head + body) ? head + body : fitted(head + said, Number.POSITIVE_INFINITY, fits);
  const result = fitted(whole, Number.POSITIVE_INFINITY, (cut) => eventBytes(cut) <= limits.maxEventBytes);
  return { text, message: message(text), result };
}

/** `text` cut after its first `chars` characters (code points), with a line saying so. */
function cutAt(text: string, chars: number): string {
  let index = 0;
  for (let count = 0; count < chars; count++) index += text.codePointAt(index)! > 0xffff ? 2 : 1;
  return `${text.slice(0, index)}\n… cut at ${chars} characters`;
}

/**
 * Return `text` when it has at most `most` characters and `fits` holds for it; else the longest
 * `cutAt(text, k)`, `k` at most `most` and under its length, that fits, or `cutAt(text, 0)` when
 * none does.
 */
function fitted(text: string, most: number, fits: (text: string) => boolean): string {
  const chars = codePointCount(text);
  if ((chars <= most && fits(text)) || chars === 0) return text;
  // A cut of more characters is never shorter, so the cuts that fit are the first ones.
  let [low, high] = [0, Math.min(most, chars - 1)];
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(cutAt(text, mid))) low = mid;
    else high = mid - 1;
  }
  return cutAt(text, low);
}
