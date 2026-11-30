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
 * runtime/state (`DeliveryRefused`), runtime/waits (`withdrawableEvents`), tools/background (label
 * rules, abort reasons), tools/gate (`isThenable`), typesys.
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
import { type BackgroundSend, InboxWithdrawnRecord, RunCancelledRecord, type RunRecord } from "./log.ts";
import { DeliveryRefused } from "./state.ts";
import { type WaitsState, withdrawableEvents } from "./waits.ts";

/** The owner's first wait before it sends a note to a busy log again; each later wait doubles. */
const BUSY_FIRST_MS = 100;
/** The owner's longest wait before it sends a note to a busy log again. */
const BUSY_MOST_MS = 5_000;

/**
 * What `deliver` gives back: the seq and the record it appended (`null` when it appended nothing;
 * a repeated send's seq is the first one's), or that another writer holds the log.
 */
export type DeliverResult = { readonly seq: number | null; readonly record?: RunRecord | null } | { readonly busy: true };

/** A note an owner sent: whose it is, what it says, and how the host hears of it once it is out. */
interface Sent {
  readonly call: AdoptedCall;
  readonly event: object;
  readonly kind: "end" | "note";
  readonly quiet: boolean;
  readonly outcome: CallEnd["outcome"] | null;
  /** The seq it was first owed under, which keeps its place among owed notes; absent until owed. */
  readonly first?: number;
}

/**
 * Deliver `op` to the run at `log` (its real path) with `options`, the delivery options of the
 * segment that last moved the run.
 *
 * @throws DeliveryRefused when the run refuses it; nothing was appended.
 */
export type BackgroundDeliver = (log: string, op: DeliveryOp, options: unknown) => Promise<DeliverResult>;

/** The run's recorded limits on a call's notes. */
export interface NoteLimits {
  /** `YIAN_BACKGROUND_NOTE_CHARS`: the most characters of a call's text the agent reads. */
  readonly noteChars: number;
  /** `YIAN_MAX_EVENT_BYTES`: the largest event the run's inboxes take. */
  readonly maxEventBytes: number;
  /** `YIAN_BACKGROUND_MAX_NOTES`: the most notes a call sends while it runs, besides its end note. */
  readonly maxNotes: number;
}

/** The limits that cut a note's text. */
type Cut = Pick<NoteLimits, "noteChars" | "maxEventBytes">;

/** What `note()` answers once the call's end is out of its hands. */
const ENDED = "the call has ended";

/**
 * What became of a call's note, as the host hears of it (`onNote`): its end note landed (`end`), a
 * note it sent while it ran landed (`note`), it ended while notes were held (`held`), the run
 * refused its end note (`refused`), or a host's withdraw took one of its notes (`taken`).
 */
export interface NoteEvent {
  /** The run's log, as the host named it. */
  readonly log: string;
  readonly handle: string;
  readonly kind: "end" | "note" | "held" | "refused" | "taken";
  /** Whether the agent reads it only with its next turn: a quiet note, sent or taken. */
  readonly quiet: boolean;
  /** The seq of its send, or of the `background_settled` that settled a `held` or `refused` call. */
  readonly seq: number;
  /** How the call ended; `null` for a `note`. */
  readonly outcome: CallEnd["outcome"] | null;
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

/** The parts of `BackgroundOwnersOptions` each `LogOwner` shares, with the defaults filled in, and whether a log's notes are held. */
interface OwnerPorts {
  readonly deliver: BackgroundDeliver;
  readonly newOwnerId: () => string;
  readonly timers: Scheduler;
  readonly warn: (message: string) => void;
  readonly held: (key: string) => boolean;
}

/** A hold of a log's notes (`BackgroundOwners.hold`). */
export interface NoteHold {
  /**
   * Let the notes go again once no other hold stands: owed notes are sent, waiting while another
   * writer holds the log. A second call does nothing.
   */
  release(): Promise<void>;
}

/** A process's owner of background calls: one `LogOwner` per run log. */
export class BackgroundOwners {
  /** Where every wait of the owner sleeps. */
  readonly timers: Scheduler;
  readonly #ports: OwnerPorts;
  readonly #logs = new Map<string, LogOwner>();
  /** The holds standing on each log, by its real path. */
  readonly #holds = new Map<string, number>();

  constructor(options: BackgroundOwnersOptions) {
    const { deliver, newOwnerId = defaultRunId, timers = unrefScheduler, warn = yianWarn } = options;
    this.#ports = { deliver, newOwnerId, timers, warn, held: (key) => this.#holds.has(key) };
    this.timers = timers;
  }

  /**
   * Hold the notes of this process's calls of the log at `key` (its real path), whether or not it
   * has an owner yet, until the returned hold is released: a call that ends meanwhile settles
   * `held`, and each note still unread, or that lands meanwhile, is withheld and owed. Holds nest:
   * the last release sends what is owed.
   */
  async hold(key: string): Promise<NoteHold> {
    this.#holds.set(key, (this.#holds.get(key) ?? 0) + 1);
    await this.#logs.get(key)?.withhold();
    let released = false;
    return {
      release: async () => {
        if (released) return;
        released = true;
        const left = this.#holds.get(key)! - 1;
        if (left > 0) return void this.#holds.set(key, left);
        this.#holds.delete(key);
        await this.#logs.get(key)?.sendOwed();
      },
    };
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

/** A call an owner adopted: the notes it numbered, and whether its function returned. */
interface LiveCall {
  readonly call: AdoptedCall;
  notes: number;
  over: boolean;
}

/** Whether the run refused a delivery because it ended or the call settled, so no one waits for it. */
function moot(error: unknown): boolean {
  return error instanceof DeliveryRefused && (error.reason === "ended" || error.reason === "settled");
}

/** One run log's owner in this process: the calls that moved here, and their ends. */
export class LogOwner {
  /** The log's real path, which `deliver` is given. */
  readonly key: string;
  readonly #ports: OwnerPorts;
  #segment: OwnerSegment;
  #onNote: NoteListener | null = null;
  #id: string | null = null;
  /**
   * The calls this owner still runs or still sends the end of, by handle, in adoption order, each
   * with the notes it numbered and whether its function returned.
   */
  readonly #live = new Map<string, LiveCall>();
  /** Each call's end, from when it is adopted until its note lands or is dropped. */
  readonly #ending = new Set<Promise<void>>();
  /** The labels claimed for calls whose yields aren't written yet. */
  readonly #claims = new Set<string>();
  /** What this owner warned of once. */
  readonly #warned = new Set<string>();
  /** The live calls the run's end cancelled, whose ends it would refuse. */
  readonly #cancelled = new Set<string>();
  /** The notes this owner sent that may be unread, by seq; read ones are dropped as the run is seen. */
  readonly #unread = new Map<number, Sent>();
  /** The notes this owner owes, by the seq they are owed under: withheld by a hold, or an end it held. */
  readonly #owed = new Map<number, Sent>();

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
    const live: LiveCall = { call, notes: 0, over: false };
    this.#live.set(call.handle, live);
    const ending: Promise<void> = this.#end(live).finally(() => {
      this.#live.delete(call.handle);
      this.#cancelled.delete(call.handle);
      this.#ending.delete(ending);
    });
    // `#end` never rejects; this keeps a host free of an unhandled rejection should that break.
    ending.catch(() => {});
    this.#ending.add(ending);
  }

  /**
   * Send `text` to the agent as the next note of the adopted call `handle`, keyed
   * `background:<handle>:<n>` and signed as its end note is (`runningNote`); a quiet one is an
   * action. It resolves once the note lands, after any wait while another writer holds the log.
   * Refused, saying why, once the call's function returned or the run's end cancelled it, past the
   * run's `maxNotes`, or when the run refuses the send (it ended, the call settled, the inbox
   * closed, a host took the key). Never rejects.
   */
  async note(handle: string, text: string, quiet: boolean): Promise<{ sent: boolean; reason?: string }> {
    const live = this.#live.get(handle);
    if (live === undefined || live.over || this.#cancelled.has(handle)) return { sent: false, reason: ENDED };
    const { limits } = this.#segment;
    if (live.notes >= limits.maxNotes) {
      return { sent: false, reason: `a call sends at most ${limits.maxNotes} note${limits.maxNotes === 1 ? "" : "s"}` };
    }
    const { call } = live;
    const n = ++live.notes;
    let event!: object;
    let seq: number;
    try {
      event = runningNote(call, text, quiet, limits);
      seq = (await this.#send(this.#sendOp(call, event, `background:${handle}:${n}`, { handle, note: n }))).seq!;
    } catch (error) {
      return { sent: false, reason: moot(error) ? ENDED : error instanceof Error ? error.message : String(error) };
    }
    await this.#landed(seq, { call, event, kind: "note", quiet, outcome: null });
    return { sent: true };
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
   * as the run's end does; its end then sends nothing. Forget the notes `waits` shows no longer
   * withdrawable: read.
   */
  sawState(background: BackgroundState, waits: WaitsState): void {
    for (const { call } of this.#live.values()) {
      if (background.calls.get(call.handle)?.outcome === "cancelled") this.#cancel(call);
    }
    for (const [seq, { call }] of this.#unread) if (!withdrawableEvents(waits, call.inbox).includes(seq)) this.#unread.delete(seq);
  }

  /**
   * Take in `record`, a host's delivery: a cancel aborts every call this owner still runs and
   * forgets its notes. A withdraw that took notes of this owner's makes them owed when its `by` is
   * a tool's, as a hold's is, and they go again at once unless a hold stands; any other `by` took
   * them for good, which the host hears of as `taken`.
   */
  sawRecord(record: RunRecord): void {
    if (record instanceof RunCancelledRecord) {
      for (const { call } of this.#live.values()) this.#cancel(call);
      this.#forget();
    }
    if (!(record instanceof InboxWithdrawnRecord)) return;
    const owes = record.by?.kind === "tool";
    for (const seq of record.events) {
      const sent = this.#unread.get(seq);
      if (sent === undefined) continue;
      this.#unread.delete(seq);
      if (owes) this.#owed.set(seq, { ...sent, first: sent.first ?? seq });
      else this.#tell(sent.call, { kind: "taken", quiet: sent.quiet, seq, outcome: sent.outcome });
    }
    // After the delivery that told of it has let go of the log.
    if (owes && !this.#ports.held(this.key)) void Promise.resolve().then(() => this.sendOwed());
  }

  /** Forget the notes this owner owes or may withhold: the run ended, so none can go again. */
  #forget(): void {
    this.#unread.clear();
    this.#owed.clear();
  }

  /** Abort `call`, which the run's end cancelled, once. */
  #cancel(call: AdoptedCall): void {
    if (this.#cancelled.has(call.handle)) return;
    this.#cancelled.add(call.handle);
    call.abort(new BackgroundCancelled("run_end"));
  }

  /** The calls this owner still runs, or whose end it still sends, in adoption order. */
  live(): readonly AdoptedCall[] {
    return [...this.#live.values()].map(({ call }) => call);
  }

  /** Resolve once every adopted call's end has been sent or dropped. */
  async settledAll(): Promise<void> {
    while (this.#ending.size > 0) await Promise.all(this.#ending);
  }

  /**
   * Wait for `call` to end, then send its end note; never rejects. A call the run's end cancelled
   * sends none, and one that ends while notes are held settles `held`. A note the run refuses as
   * `ended` or `settled` is dropped, since no one waits for it. Any other refusal settles the call
   * `refused` with its result, warned of unless the inbox closed, so its handle never stays open;
   * any other failure leaves it open, with a warning.
   */
  async #end(live: LiveCall): Promise<void> {
    const { call } = live;
    const named = `background call ${call.label} (handle ${reprText(call.handle)})`;
    // Set before the send, which alone throws a refusal.
    let end!: CallEnd;
    let note!: EndNote;
    let seq: number;
    try {
      end = await call.ended;
      live.over = true;
      // The run would refuse it as ended, after a pointless open of its log.
      if (this.#cancelled.has(call.handle)) return;
      note = endNote(call, end, { ...this.#segment.limits, now: this.#segment.scheduler.now() });
      if (this.#ports.held(this.key)) return this.#settle(call, end, note, "held");
      const background: BackgroundSend = { handle: call.handle, outcome: end.outcome, result: note.result };
      seq = (await this.#send(this.#sendOp(call, note.message, `background:${call.handle}:end`, background))).seq!;
    } catch (error) {
      if (moot(error)) return;
      if (!(error instanceof DeliveryRefused)) return this.#warn(`${named} sent no end note, so it stays open`, error);
      if (error.reason !== "inbox_closed") this.#warn(`${named}'s end note was refused (${error.reason}), so it settles refused`, error);
      return this.#settle(call, end, note, "refused");
    }
    await this.#landed(seq, { call, event: note.message, kind: "end", quiet: false, outcome: end.outcome });
  }

  /** Keep `sent`, which landed at `seq`, as maybe unread: withheld at once while notes are held, else told to the host. */
  async #landed(seq: number, sent: Sent): Promise<void> {
    this.#unread.set(seq, sent);
    if (this.#ports.held(this.key)) await this.withhold();
    else this.#tell(sent.call, { kind: sent.kind, quiet: sent.quiet, seq, outcome: sent.outcome });
  }

  /**
   * @internal Withdraw each note of this owner's that may be unread, by its seq and its call's own
   * `by`; the notes the withdraw takes are owed, and the others were read. A refusal is warned of,
   * unless the run ended, which forgets them. If no hold stands once the withdraws land, the owed
   * notes go again.
   */
  async withhold(): Promise<void> {
    const groups = new Map<string, [number, Sent][]>();
    for (const [seq, sent] of this.#unread) {
      const { inbox, tool, node } = sent.call;
      const key = JSON.stringify([inbox, tool, node]);
      groups.set(key, [...(groups.get(key) ?? []), [seq, sent]]);
    }
    for (const group of groups.values()) {
      const { call } = group[0]![1];
      for (const [seq] of group) this.#unread.delete(seq);
      let taken: readonly number[];
      try {
        const { record } = await this.#send({ kind: "withdraw", inbox: call.inbox, events: group.map(([seq]) => seq), by: this.#by(call) });
        taken = record instanceof InboxWithdrawnRecord ? record.events : [];
      } catch (error) {
        if (error instanceof DeliveryRefused && error.reason === "ended") return this.#forget();
        this.#warn(`background call ${call.label}'s notes weren't withheld`, error);
        continue;
      }
      for (const [seq, sent] of group) if (taken.includes(seq)) this.#owed.set(seq, { ...sent, first: sent.first ?? seq });
    }
    // The last hold may have been released while the withdraws were sent.
    if (!this.#ports.held(this.key)) await this.sendOwed();
  }

  /**
   * Settle `call`, which ended as `end`, with no note sent, as `delivered` says, its result kept in
   * the record; tell the host. A settle the run refuses as `ended` or `settled` is dropped; any
   * other failure leaves the call open, with a warning.
   */
  async #settle(call: AdoptedCall, end: CallEnd, note: EndNote, delivered: "held" | "refused"): Promise<void> {
    const op: DeliveryOp = { kind: "background_settled", handle: call.handle, outcome: end.outcome, delivered, result: note.result };
    let seq: number;
    try {
      seq = (await this.#send(op)).seq!;
    } catch (error) {
      if (moot(error)) return;
      return this.#warn(`background call ${call.label} (handle ${reprText(call.handle)}) wasn't settled ${delivered}, so it stays open`, error);
    }
    if (delivered === "held") this.#owed.set(seq, { call, event: note.message, kind: "end", quiet: false, outcome: end.outcome, first: seq });
    this.#tell(call, { kind: delivered, quiet: false, seq, outcome: end.outcome });
    // The hold may have ended while the settle was sent.
    if (delivered === "held" && !this.#ports.held(this.key)) await this.sendOwed();
  }

  /**
   * @internal Send each owed note again, in the order they were first owed, until notes are held
   * again: keyed `background:<handle>:end:again:<seq>`, `seq` the one it is owed under now, saying
   * what it said. One the run refuses is dropped, warned of unless the inbox closed or the note
   * went already; once the run ended, the rest are forgotten.
   */
  async sendOwed(): Promise<void> {
    for (const [seq, sent] of [...this.#owed].sort(([, a], [, b]) => a.first! - b.first!)) {
      if (this.#ports.held(this.key)) return;
      // Another release may have sent it meanwhile.
      if (!this.#owed.delete(seq)) continue;
      const { call } = sent;
      let again: number;
      try {
        again = (await this.#send(this.#sendOp(call, sent.event, `background:${call.handle}:end:again:${seq}`, { handle: call.handle, again: seq }))).seq!;
      } catch (error) {
        if (error instanceof DeliveryRefused && error.reason === "ended") return this.#forget();
        const dropped = moot(error) || (error instanceof DeliveryRefused && error.reason === "inbox_closed");
        if (!dropped) this.#warn(`background call ${call.label} (handle ${reprText(call.handle)})'s owed note wasn't sent`, error);
        continue;
      }
      await this.#landed(again, sent);
    }
  }

  /** The send of `event`, a note of `call`, to its agent's inbox under `key`, for `background`. */
  #sendOp(call: AdoptedCall, event: object, key: string, background: BackgroundSend): DeliveryOp {
    return { kind: "send", inbox: call.inbox, event, key, by: this.#by(call), background };
  }

  /** Who `call`'s notes are from: its tool, in this run, made by its agent. */
  #by(call: AdoptedCall): Author {
    return { kind: "tool", name: call.tool, run: this.#segment.runId, node: call.node };
  }

  /** Tell the host's `onNote` of what became of `call`'s note; one that throws or rejects is warned of. */
  #tell(call: AdoptedCall, fields: Pick<NoteEvent, "kind" | "quiet" | "seq" | "outcome">): void {
    const threw = (error: unknown) => this.#warn(`a host's onNote for background call ${call.label} threw`, error);
    try {
      const returned = this.#onNote?.({ log: this.#segment.log, handle: call.handle, ...fields });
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

  /**
   * Deliver `op`, again after a wait on the owner's timers while another writer holds the log;
   * return its seq and record. A send always has a seq: a repeat's is the first send's.
   */
  async #send(op: DeliveryOp): Promise<{ readonly seq: number | null; readonly record: RunRecord | null }> {
    for (let wait = BUSY_FIRST_MS; ; wait = Math.min(2 * wait, BUSY_MOST_MS)) {
      const delivered = await this.#ports.deliver(this.key, op, this.#segment.delivery);
      if (!("busy" in delivered)) return { seq: delivered.seq, record: delivered.record ?? null };
      await this.#ports.timers.sleep(wait);
    }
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
  limits: Cut & { readonly now: number },
): EndNote {
  const seconds = Math.max(0, Math.round((limits.now - call.startedAt) / 1000));
  const head = `${call.label} (handle \`${call.handle}\`) ended after ${seconds} s: ${end.outcome}.\n\n`;
  const message = (text: string) => ({ role: "user", author: call.label, parts: [{ type: "text", text }] }) as const;
  const text = noteText(head, end.text, limits, message);
  // A lone surrogate can't be written to the log, so it reads as U+FFFD.
  const result = fitted(end.result.toWellFormed(), Number.POSITIVE_INFINITY, (cut) => eventBytes(cut) <= limits.maxEventBytes);
  return { text, message: message(text), result };
}

/**
 * Return the message of a note `call` sends while it runs, cut as an end note is: a loud one is
 * signed by its label and names its handle; a quiet one is an action of the tool `background`,
 * whose summary is `text` and whose arguments name the call's handle and tool.
 */
export function runningNote(call: Pick<AdoptedCall, "label" | "handle" | "tool">, text: string, quiet: boolean, limits: Cut): object {
  if (!quiet) {
    const message = (said: string) => ({ role: "user", author: call.label, parts: [{ type: "text", text: said }] });
    return message(noteText(`${call.label} (handle \`${call.handle}\`) is still running.\n\n`, text, limits, message));
  }
  const action = (summary: string) => ({
    role: "user",
    author: call.label,
    parts: [{ type: "action", tool: "background", summary, arguments: { handle: call.handle, tool: call.tool } }],
  });
  return action(noteText("", text, limits, action));
}

/**
 * Return `head`, then `said` cut at `limits.noteChars` characters (code points) and further until
 * `message` of the text fits `limits.maxEventBytes`; a head that alone is over it is cut too. A cut
 * text ends with where it was cut. A lone surrogate in `said` is replaced by U+FFFD.
 */
function noteText(head: string, said: string, limits: Cut, message: (text: string) => unknown): string {
  const fits = (text: string) => eventBytes(message(text)) <= limits.maxEventBytes;
  // A lone surrogate can't be written to the log, so it reads as U+FFFD.
  const whole = said.toWellFormed();
  const body = fitted(whole, limits.noteChars, (cut) => fits(head + cut));
  return fits(head + body) ? head + body : fitted(head + whole, Number.POSITIVE_INFINITY, fits);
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
