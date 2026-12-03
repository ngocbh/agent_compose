/**
 * A process's owner of its background calls. `BackgroundOwners` keeps one `LogOwner` per run log,
 * which holds the calls that moved to the background in this process and sends each one's end to
 * its agent once, as a keyed note signed by the call's label.
 *
 * An owner outlives the segment that moved a call, so it keeps the delivery options, clock and
 * limits of the segment that last moved the run, reads that clock only for the time, and sleeps
 * only on its own timers. It aborts a call a record cancelled (a cancel, or the run's end), and
 * waits no longer for it. While it runs calls it holds a lease beside the log, and while no
 * segment here moves the run it watches the log for records another process made. A host's detach
 * lets go of all of it.
 *
 * Knows about: diagnostics, labels, memory/base (`Author`), nodes/base (`AdoptedCall`), platform,
 * runtime/background, runtime/background_lease (leases), runtime/background_notes (the notes'
 * texts), runtime/background_owed (unread and owed notes), runtime/background_watch (the log's
 * watch), runtime/engine (`DeliveryOp`), runtime/log (`BackgroundSend`, records),
 * runtime/state (`DeliveryRefused`), runtime/waits, tools/background (label rules, abort reasons),
 * tools/gate (`isThenable`), typesys.
 */

import { reprText } from "../diagnostics.ts";
import { labelsAlike } from "../labels.ts";
import type { Author } from "../memory/base.ts";
import type { AdoptedCall, CallEnd, ClaimedEnd, LabelClaim } from "../nodes/base.ts";
import { isLocked, type Scheduler, unrefScheduler, warn as yianWarn } from "../platform.ts";
import {
  BackgroundCancelled,
  type BackgroundCancelWhy,
  BackgroundDetached,
  type BackgroundLabels,
  BackgroundTimedOut,
  labelStem,
  toolLabelRefusal,
} from "../tools/background.ts";
import { isThenable } from "../tools/gate.ts";
import { YianRangeError } from "../typesys/errors.ts";
import { isList, jsTypeName } from "../typesys/values.ts";
import { defaultRunId } from "../typesys/seeding.ts";
import type { BackgroundState } from "./background.ts";
import { fileLease, freeLeases, type Lease, leasePath } from "./background_lease.ts";
import { type EndNote, endNote, type NoteLimits, runningNote, timedOutEnd } from "./background_notes.ts";
import { isMoot, type NoteCall, OwedNotes, refusedNote, type Told, warnsOf } from "./background_owed.ts";
import { type LooseCall, type ReconcilePorts, reconcile } from "./background_reconcile.ts";
import { LogWatch } from "./background_watch.ts";
import type { DeliveryOp } from "./engine.ts";
import { BackgroundCancelledRecord, type BackgroundSend, InboxWithdrawnRecord, InterruptedRecord, RunCancelledRecord, type RunRecord } from "./log.ts";
import { DeliveryRefused } from "./state.ts";
import type { WaitsState } from "./waits.ts";

/** The owner's first wait before it sends a note to a busy log again; each later wait doubles. */
const BUSY_FIRST_MS = 100;
/** The owner's longest wait before it sends a note to a busy log again. */
const BUSY_MOST_MS = 5_000;

/**
 * What `deliver` gives back: the seq and the record it appended (`null` when it appended nothing;
 * a repeated send's seq is the first one's), or that another writer holds the log.
 */
export type DeliverResult = { readonly seq: number | null; readonly record?: RunRecord | null } | { readonly busy: true };

/**
 * Deliver `op` to the run at `log` (its real path) with `options`, the delivery options of the
 * segment that last moved the run.
 *
 * @throws DeliveryRefused when the run refuses it; nothing was appended.
 */
export type BackgroundDeliver = (log: string, op: DeliveryOp, options: unknown) => Promise<DeliverResult>;

/** What `note()` answers once the call's end is out of its hands. */
const ENDED = "the call has ended";
/** What `note()` answers once this process detached from the run's calls. */
const DETACHED = "the call was detached";

/**
 * What became of a call's note, as the host hears of it (`onNote`): its end note landed (`end`), a
 * note it sent while it ran landed (`note`), it ended while notes were held (`held`), the run
 * refused its end note (`refused`), or a host's withdraw took one of its notes (`taken`). After a
 * restart, a call whose re-attach the host's gate refused (`refused`, its end note says why) or held
 * (`held`, a lost note) is told with `reattach: true`.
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
  readonly outcome: CallEnd["outcome"] | "lost" | null;
  /** Present on a re-attach the host's gate refused or held. */
  readonly reattach?: true;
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
  /** `YIAN_BACKGROUND_WATCH_SECONDS`, from the run's recorded defaults: how often the watch reads the log. */
  readonly watchSeconds: number;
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
  /** Take the lease at a path (`leasePath`): `fileLease` by default. */
  readonly lease?: (path: string) => Lease;
}

/** The parts of `BackgroundOwnersOptions` each `LogOwner` shares, with the defaults filled in, and whether a log's notes are held. */
interface OwnerPorts {
  readonly deliver: BackgroundDeliver;
  readonly newOwnerId: () => string;
  readonly timers: Scheduler;
  readonly warn: (message: string) => void;
  readonly lease: (path: string) => Lease;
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
    const { deliver, newOwnerId = defaultRunId, timers = unrefScheduler, warn = yianWarn, lease = fileLease } = options;
    this.#ports = { deliver, newOwnerId, timers, warn, lease, held: (key) => this.#holds.has(key) };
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

  /**
   * Detach this process from the calls of the log at `key` (its real path), or of every log for
   * `null`, and forget the log (`LogOwner.detach`): a later segment starts it afresh.
   */
  async detach(key: string | null): Promise<void> {
    const logs = key === null ? [...this.#logs.values()] : [this.#logs.get(key)].filter((log) => log !== undefined);
    for (const log of logs) this.#logs.delete(log.key);
    await Promise.all(logs.map((log) => log.detach()));
  }
}

/** A claim on a call's end: the claimer's id, and whether its result showed the end once the claim lapses. */
interface Claim {
  readonly claimer: string;
  readonly shown: PromiseWithResolvers<boolean>;
}

/** A call an owner adopted: the notes it numbered, whether its function returned, and how its end stops being waited for. */
interface LiveCall {
  readonly call: AdoptedCall;
  notes: number;
  over: boolean;
  /** The claim that holds back its end note, while it stands. */
  claim: Claim | null;
  /** The end each of its claims, lapsed ones included, is given once the call ends or a record cancels it. */
  readonly claimed: PromiseWithResolvers<ClaimedEnd>[];
  /** Resolves with `null` once a record cancelled the call, which then sends nothing, or with its end at its time limit. */
  readonly stopped: PromiseWithResolvers<CallEnd | null>;
  /** Aborted once the call is over, which clears its time limit's timer. */
  readonly timer: AbortController;
}

/**
 * The labels a host's `signers` gives, none for no `signers`. One that throws, or gives anything but
 * a list of text, is the host's bug: it is warned of in the caller's context and gives none, so it
 * costs no call.
 */
function signerLabels(signers: (() => readonly string[]) | null): readonly string[] {
  if (signers === null) return [];
  const bug = (what: string) => {
    yianWarn(`a host's background.signers ${what}, so the call's label avoids no signer's`);
    return [];
  };
  let given: unknown;
  try {
    given = signers();
  } catch (error) {
    let why: string;
    try {
      why = error instanceof Error ? error.message : String(error);
    } catch {
      why = typeof error;
    }
    return bug(`threw (${why})`);
  }
  if (isList(given) && given.every((label) => typeof label === "string")) return given;
  return bug(`must give a list of labels, got ${jsTypeName(given)}`);
}

/** Why `record` cancels background calls, or `null` when it cancels none. */
function cancelWhy(record: RunRecord): BackgroundCancelWhy | null {
  if (record instanceof RunCancelledRecord) return "run_end";
  if (record instanceof BackgroundCancelledRecord) return record.why;
  return record instanceof InterruptedRecord && record.cancelBackground ? "interrupt" : null;
}

/** One run log's owner in this process: the calls that moved here, and their ends. */
export class LogOwner {
  /** The log's real path, which `deliver` is given. */
  readonly key: string;
  readonly #ports: OwnerPorts;
  #segment: OwnerSegment;
  #onNote: NoteListener | null = null;
  /** The leases of dead owners whose notes this owner owes, by owner id, held until it owes none. */
  readonly #borrowed = new Map<string, Lease>();
  /** The id of this taking of the lease, and the lease; both `null` between takings. */
  #id: string | null = null;
  #lease: Lease | null = null;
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
  /** The live calls a record cancelled, whose ends the run would refuse. */
  readonly #cancelled = new Set<string>();
  /** The notes this owner sent that may be unread, and those it owes. */
  readonly #notes: OwedNotes;
  /** Aborted, with a `BackgroundDetached`, once this process detached from the run's calls. */
  readonly #detached = new AbortController();
  /** The watch of the log for records another process made, while a call is live and no segment here moves the run. */
  readonly #watch: LogWatch;

  /** @internal Made by `BackgroundOwners.forLog`. */
  constructor(key: string, ports: OwnerPorts, segment: OwnerSegment) {
    this.key = key;
    this.#ports = ports;
    this.#segment = segment;
    this.refresh(segment);
    this.#notes = new OwedNotes({
      send: (op) => this.#send(op),
      sendOp: (call, event, key, background) => this.#sendOp(call, event, key, background),
      by: (call) => this.#by(call),
      tell: (call, told) => this.#tell(call, told),
      warn: (what, error) => this.#warn(what, error),
      held: () => ports.held(key),
      drained: () => {
        this.#giveBack();
        this.#letGo();
      },
    });
    this.#watch = new LogWatch({
      key,
      timers: ports.timers,
      segment: () => this.#segment,
      watching: () => this.#live.size > 0 && !this.#detached.signal.aborted,
      sawRecord: (record, background) => this.sawRecord(record, background),
      cancel: (handle, why) => {
        const live = this.#live.get(handle);
        if (live !== undefined) this.#cancel(live.call, why);
      },
      forget: () => this.#notes.forget(),
      warn: (what, error) => this.#warn(what, error),
    });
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

  /**
   * This process's owner id in the run. The first call of a taking makes a fresh id and takes its
   * lease (`leasePath`), held until no call or label claim of this owner is live and it owes no
   * note: then the next call starts a new taking.
   *
   * @throws FileLockError, and `lockFile`'s other errors, when the lease can't be taken.
   */
  owner(): string {
    if (this.#id === null) {
      const id = this.#ports.newOwnerId();
      this.#lease = this.#ports.lease(leasePath(this.key, id));
      this.#id = id;
    }
    return this.#id;
  }

  /**
   * Take the lease of the dead owner `owner`, whose notes this owner is to owe, so it reads as live
   * and no other process sends them too; `false` when another holder has it.
   */
  #borrow(owner: string): boolean {
    if (this.#borrowed.has(owner)) return true;
    try {
      this.#borrowed.set(owner, this.#ports.lease(leasePath(this.key, owner)));
      return true;
    } catch {
      return false;
    }
  }

  /** Give back the dead owners' leases this owner took: it owes their notes no more. */
  #giveBack(): void {
    for (const [owner, lease] of this.#borrowed) {
      this.#borrowed.delete(owner);
      try {
        lease.release();
      } catch (error) {
        this.#warn(`the lease of background calls of run log ${this.#segment.log} wasn't given back`, error);
      }
    }
  }

  /**
   * Give the lease back once this taking has nothing live: every call it adopted has sent or dropped
   * its end, or was cancelled, no label claim stands, and it owes no note. A lease that won't go is
   * warned of.
   */
  #letGo(): void {
    if (this.#lease === null || this.#claims.size > 0 || this.#notes.owes()) return;
    for (const handle of this.#live.keys()) if (!this.#cancelled.has(handle)) return;
    const lease = this.#lease;
    this.#lease = null;
    this.#id = null;
    try {
      lease.release();
    } catch (error) {
      this.#warn(`the lease of background calls of run log ${this.#segment.log} wasn't given back`, error);
    }
  }

  /**
   * Take on `call`, whose yield committed: when it ends, send its end to its agent once. Once this
   * process detached from the run, as a segment still running here moves a call, the call is
   * detached at once: aborted with `BackgroundDetached`, its handle left open.
   *
   * A call re-attached after a restart numbers its notes on from `notes`, those it sent before.
   *
   * @throws RangeError when this owner still has a call with its handle.
   */
  adopt(call: AdoptedCall, notes = 0): void {
    if (this.#detached.signal.aborted) return call.abort(new BackgroundDetached());
    if (this.#live.has(call.handle)) throw new YianRangeError(`background call ${reprText(call.handle)} is already adopted`);
    const live: LiveCall = { call, notes, over: false, claim: null, claimed: [], stopped: Promise.withResolvers(), timer: new AbortController() };
    this.#live.set(call.handle, live);
    const { timeLimitS: limit, startedAt } = call;
    // What is left of its limit by the run's clock, slept on the owner's own timers.
    const left = limit === null ? null : startedAt + limit * 1000 - this.#segment.scheduler.now();
    if (left !== null) this.#ports.timers.sleep(Math.max(0, left), live.timer.signal).then(() => this.#timeOut(live, limit!), () => {});
    const ending: Promise<void> = this.#end(live).finally(() => {
      live.timer.abort();
      this.#live.delete(call.handle);
      this.#cancelled.delete(call.handle);
      this.#ending.delete(ending);
      this.#letGo();
      if (this.#live.size === 0) this.#watch.idle();
    });
    // `#end` never rejects; this keeps a host free of an unhandled rejection should that break.
    ending.catch(() => {});
    this.#ending.add(ending);
  }

  /**
   * Send `text` to the agent as the next note of the adopted call `handle`, keyed
   * `background:<handle>:<n>` and signed as its end note is (`runningNote`); a quiet one is an
   * action. It resolves once the note lands, after any wait while another writer holds the log.
   * Refused, saying why, once the call's function returned or the run's end cancelled it, once this
   * process detached from the run's calls, past the run's `maxNotes`, or when the run refuses the
   * send (it ended, the call settled, the inbox closed, a host took the key). Never rejects.
   */
  async note(handle: string, text: string, quiet: boolean): Promise<{ sent: boolean; reason?: string }> {
    if (this.#detached.signal.aborted) return { sent: false, reason: DETACHED };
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
      if (error instanceof BackgroundDetached) return { sent: false, reason: DETACHED };
      return { sent: false, reason: isMoot(error) ? ENDED : error instanceof Error ? error.message : String(error) };
    }
    await this.#notes.landed(seq, { call, event, kind: "note", quiet, outcome: null });
    return { sent: true };
  }

  /**
   * Claim a label for a call of `tool` (the name the model sees) about to move: `label` as given
   * when it ends in a number, else `<label> <k>`, `k` the first number above the run's labels of
   * that stem (`background`'s) whose label reads as no other call's, open claim of this owner's or
   * `labels.signers`' (`labelsAlike`). Only the process moving a run writes its yields, so the claim
   * is exact. A label the run, a claim or a signer already holds, one that reads as another call's
   * or a signer's, or one `labels` refuse for `tool` (`toolLabelRefusal`) falls back to
   * `<tool> <k>`, or to `<stem> <k>` when `labels` refuse the name itself, `stem` being the tool's
   * own label, which the run checked at its start; `k` is the first number above the run's labels
   * of it that none of these refuse.
   * So does a call whose hook `failed`, which says why it named no label. A fallback warns once, in
   * the caller's context. The claim takes this owner's lease (`owner()`), and holds until
   * `committed()` or `drop()`; a dropped number is free again, and a drop that leaves nothing live
   * gives the lease back.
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
    const calls = [...used, ...this.#claims];
    const signers = signerLabels(labels.signers ?? null);
    const taken = [...calls, ...signers];
    /** Whether `candidate` reads as `other`. */
    const alike = (candidate: string) => (other: string) => labelsAlike(candidate, other) !== null;
    /** Why no call of `tool` may sign `candidate`, or `null` when it may. */
    const refusal = (candidate: string): string | null => {
      if (taken.includes(candidate)) return `a background call's label \`${candidate}\` is already used`;
      const readsAs = alike(candidate);
      const call = calls.find(readsAs);
      if (call !== undefined) return `a background call's label \`${candidate}\` reads as \`${call}\`, another call's`;
      const signer = signers.find(readsAs);
      if (signer !== undefined) return `a background call's label \`${candidate}\` reads as \`${signer}\`, another sender's`;
      return toolLabelRefusal(candidate, tool, labels);
    };
    /** `base` and its first number above the run's labels of that stem that `fits`. */
    const numbered = (base: string, fits: (candidate: string) => boolean) => {
      const numbers = used.filter((other) => labelStem(other) === base).map((other) => Number(other.slice(base.length + 1)));
      let k = 1 + Math.max(0, ...numbers);
      while (!fits(`${base} ${k}`)) k++;
      return `${base} ${k}`;
    };
    let claimed = labelStem(label) === label ? numbered(label, (candidate) => !taken.some(alike(candidate))) : label;
    const why = failed === null ? refusal(claimed) : null;
    if (failed !== null || why !== null) {
      // Only finitely many numbers of a base `labels` allow are refused, so the numbering ends.
      const base = [tool, stem].find((each) => toolLabelRefusal(each, tool, labels) === null);
      if (base === undefined) throw new YianRangeError(`tool ${reprText(tool)} has no label it may sign a background call with`);
      const fallback = numbered(base, (candidate) => refusal(candidate) === null);
      yianWarn(failed === null ? `${why}, so it is signed \`${fallback}\`` : `${failed}, so its call is signed \`${fallback}\``);
      claimed = fallback;
    }
    this.owner();
    this.#claims.add(claimed);
    const release = () => void this.#claims.delete(claimed);
    return {
      label: claimed,
      // The agent adopts the call synchronously right after this, unless its yield cancelled it,
      // so a microtask later the lease is held only by an adopted call.
      committed: () => (release(), queueMicrotask(() => this.#letGo())),
      drop: () => (release(), this.#letGo()),
    };
  }

  /**
   * Sort the run's calls `background` for a reconcile, under the run's lock: each open call no live
   * owner runs is picked up (`pick_up`), and each settled call that owes notes no live owner will
   * send has them sent (`owed`). This owner's current taking is live, though a call of it that it
   * no longer runs (its end note's send failed), or whose owed notes it no longer holds (their
   * resend failed), is taken up; any other owner is live while its lease is held. A lease that
   * can't be probed reads as held, with one warning, so no call another process may run is taken up.
   */
  loose(background: BackgroundState): LooseCall[] {
    const free = new Map<string, boolean>();
    const isFree = (owner: string) => {
      if (!free.has(owner)) {
        try {
          free.set(owner, !isLocked(leasePath(this.key, owner)));
        } catch (error) {
          const why = error instanceof Error ? error.message : String(error);
          this.warnOnce(`lease ${owner}`, `can't tell whether the owner ${owner} of background calls of run log ${this.#segment.log} is alive: ${why}`);
          free.set(owner, false);
        }
      }
      return free.get(owner)!;
    };
    const loose: LooseCall[] = [];
    for (const call of background.calls.values()) {
      const mine = call.owner === this.#id;
      if (call.state === "open" && (mine ? this.adopted(call.handle) === null : isFree(call.owner))) loose.push({ kind: "pick_up", call });
      else if (call.owed.length > 0 && (mine ? !this.#notes.owes(call.owed) : isFree(call.owner))) loose.push({ kind: "owed", call });
    }
    return loose;
  }

  /**
   * Take up the run's calls `loose` (`loose`) under the run's lock, through `ports`, as `reconcile`
   * says; then remove the lease files beside the log no process holds and no open call of
   * `background`, the run's calls, names.
   */
  async reconcile(background: BackgroundState, loose: readonly LooseCall[], ports: ReconcilePorts): Promise<void> {
    await reconcile(loose, ports, {
      key: this.key,
      borrow: (owner) => this.#borrow(owner),
      owner: () => this.owner(),
      detached: () => this.#detached.signal.aborted,
      adopt: (call, notes) => this.adopt(call, notes),
      by: (call) => this.#by(call),
      tell: (call, told) => this.#tell(call, told),
      notes: this.#notes,
      held: () => this.held(),
      limits: () => this.#segment.limits,
      warn: (what, error) => this.#warn(what, error),
    });
    const named = new Set([...background.calls.values()].flatMap((call) => (call.state === "open" ? [call.owner] : [])));
    freeLeases(this.key, (owner) => owner === this.#id || named.has(owner) || this.#borrowed.has(owner));
  }

  /** Warn `message` in the caller's context, the first time this owner is told of `topic`. */
  warnOnce(topic: string, message: string): void {
    if (this.#warned.has(topic)) return;
    this.#warned.add(topic);
    yianWarn(message);
  }

  /**
   * Abort each call this owner still runs that `background` (the run's calls) settled `cancelled`,
   * as the run's end or a cancel made by another process does, with the reason the run recorded;
   * its end then sends nothing. Forget the notes `waits` shows no longer withdrawable: read.
   */
  sawState(background: BackgroundState, waits: WaitsState): void {
    for (const { call } of this.#live.values()) {
      const settled = background.calls.get(call.handle);
      if (settled?.outcome === "cancelled") this.#cancel(call, settled.why ?? "run_end");
    }
    this.#notes.read(waits);
  }

  /**
   * Take in `record`, a delivery the run took, and `background`, the run's calls after it (`null`
   * only for a run's cancel). A record that cancels calls (a `background_cancelled`, an interrupt
   * that cancels them, or the run's cancel, which also forgets the notes) aborts each call this
   * owner still runs that it settled `cancelled`, with the record's reason. A withdraw that took
   * notes of this owner's makes them owed when its `by` is a tool's, as a hold's is, and they go
   * again at once unless a hold stands; any other `by` took them for good, which the host hears of
   * as `taken`.
   */
  sawRecord(record: RunRecord, background: BackgroundState | null): void {
    const why = cancelWhy(record);
    if (why !== null) {
      for (const { call } of this.#live.values()) {
        if (why === "run_end" || background?.calls.get(call.handle)?.outcome === "cancelled") this.#cancel(call, why);
      }
      if (record instanceof RunCancelledRecord) this.#notes.forget();
      return;
    }
    if (record instanceof InboxWithdrawnRecord) this.#notes.sawWithdraw(record);
  }

  /**
   * Abort `call`, which a record cancelled as `why` says, once, and wait no longer for its end; forget
   * the notes of it this owner owes or may withhold, since none follows a cancel.
   */
  #cancel(call: AdoptedCall, why: BackgroundCancelWhy): void {
    if (this.#cancelled.has(call.handle)) return;
    this.#cancelled.add(call.handle);
    call.abort(new BackgroundCancelled(why));
    const live = this.#live.get(call.handle);
    live?.stopped.resolve(null);
    // A claim whose end came already keeps it.
    for (const claimed of live?.claimed ?? []) claimed.resolve({ outcome: "cancelled", text: `${call.label} (handle \`${call.handle}\`) was cancelled.` });
    this.#notes.forgetCall(call.handle);
    this.#letGo();
  }

  /** Stop `live`, still running at its time limit of `seconds`: abort it, and end it as timed out. */
  #timeOut(live: LiveCall, seconds: number): void {
    if (live.over || this.#cancelled.has(live.call.handle)) return;
    live.call.abort(new BackgroundTimedOut(seconds));
    live.stopped.resolve(timedOutEnd(seconds));
  }

  /**
   * Claim for call `claimer` the end of call `handle` of `inbox`, which this process runs: while the
   * claim stands its end note isn't sent. Resolves with its end once it ends, its text the end
   * note's, cut only to fit the run's events, even after the claim lapsed; or with `cancelled` once
   * a record cancels it. The claim stands until `lapse`.
   *
   * @throws RangeError when this process doesn't run the call on `inbox`, its end came, or another
   *   claim holds it.
   */
  claim(inbox: string, handle: string, claimer: string): Promise<ClaimedEnd> {
    const live = this.#live.get(handle);
    if (live === undefined || live.call.inbox !== inbox) {
      throw new YianRangeError(`${reprText(handle)} is not a call this process runs on inbox ${reprText(inbox)}`);
    }
    if (live.over || this.#cancelled.has(handle)) throw new YianRangeError(`background call ${reprText(handle)} has ended`);
    if (live.claim !== null) throw new YianRangeError(`background call ${reprText(handle)} is already claimed`);
    live.claim = { claimer, shown: Promise.withResolvers() };
    const ended = Promise.withResolvers<ClaimedEnd>();
    live.claimed.push(ended);
    return ended.promise;
  }

  /**
   * End the claims of call `claimer`, which settled or moved, its result showing the ends of the
   * calls `shown`, which that settles: no note of them goes. The end of each other call it claimed
   * goes as its note, now or when it ends.
   */
  lapse(claimer: string, shown: readonly string[]): void {
    for (const live of this.#live.values()) {
      const { claim } = live;
      if (claim?.claimer !== claimer) continue;
      live.claim = null;
      claim.shown.resolve(shown.includes(live.call.handle));
    }
  }

  /**
   * Whether call `handle`, adopted here, may be claimed (`free`), another call's claim holds it
   * (`claimed`), or its end came (`ended`); `null` for a call not adopted here.
   */
  claimState(handle: string): "free" | "claimed" | "ended" | null {
    const live = this.#live.get(handle);
    if (live === undefined) return null;
    if (live.over || this.#cancelled.has(handle)) return "ended";
    return live.claim === null ? "free" : "claimed";
  }

  /** The call `handle` while this process has it: it runs here, or its end is given or sent here; else `null`. */
  adopted(handle: string): AdoptedCall | null {
    return this.#live.get(handle)?.call ?? null;
  }

  /** Whether a host's hold keeps this log's notes. */
  held(): boolean {
    return this.#ports.held(this.key);
  }

  /**
   * @internal This process's engine moves the run until the returned function is called: the watch
   * waits meanwhile (`LogWatch.moving`).
   */
  moving(): () => void {
    return this.#watch.moving();
  }

  /** Read the records another process appended, while the watch runs (`LogWatch.look`). */
  look(): void {
    this.#watch.look();
  }

  /**
   * Detach this process from the run's calls: abort each with `BackgroundDetached`, wait no longer
   * for its end (one that comes later is dropped), and send no more notes, owed ones included.
   * Nothing is appended, so their handles stay open. Resolves once the notes being sent have landed
   * or stopped.
   */
  async detach(): Promise<void> {
    this.#detached.abort(new BackgroundDetached());
    this.#watch.stop();
    for (const live of this.#live.values()) {
      if (!live.over) live.call.abort(new BackgroundDetached());
      live.stopped.resolve(null);
      live.claim?.shown.resolve(false);
    }
    this.#notes.forget();
    await this.settledAll();
    this.#claims.clear();
    this.#letGo();
  }

  /** Resolve once every adopted call's end has been sent or dropped. */
  async settledAll(): Promise<void> {
    while (this.#ending.size > 0) await Promise.all(this.#ending);
  }

  /**
   * Wait for `call` to end, or to reach its time limit, then send its end note; never rejects. A
   * timed-out call's note gives its limit as its time, and its later value is dropped. A call a
   * record cancelled sends none, and isn't waited for. A claimed call's end goes to its claimer,
   * and its note waits until the claim lapses, unless the claimer showed it. One that ends while
   * notes are held settles `held`. A note the run refuses as `ended` or `settled` is dropped, since no one waits for it.
   * Any other refusal settles the call `refused` with its result, warned of unless the inbox
   * closed, so its handle never stays open; any other failure leaves it open, with a warning.
   */
  async #end(live: LiveCall): Promise<void> {
    const { call } = live;
    const named = `background call ${call.label} (handle ${reprText(call.handle)})`;
    // Set before the send, which alone throws a refusal.
    let end!: CallEnd;
    let note!: EndNote;
    let seq: number;
    try {
      const ended = await Promise.race([call.ended, live.stopped.promise]);
      live.over = true;
      // The run would refuse it, after a pointless open of its log.
      if (ended === null || this.#cancelled.has(call.handle)) return;
      end = ended;
      const now = end.outcome === "timed_out" ? call.startedAt + call.timeLimitS! * 1000 : this.#segment.scheduler.now();
      note = endNote(call, end, { ...this.#segment.limits, now });
      if (live.claimed.length > 0) {
        const text = endNote(call, end, { ...this.#segment.limits, noteChars: Infinity, now }).text;
        for (const claimed of live.claimed) claimed.resolve({ outcome: end.outcome, text });
      }
      // The claimer's result that showed it settled it, as a cancel meanwhile did.
      if (live.claim !== null && ((await live.claim.shown.promise) || this.#cancelled.has(call.handle))) return;
      if (this.#detached.signal.aborted) return;
      if (this.#ports.held(this.key)) return this.#settle(call, end, note, "held");
      const background: BackgroundSend = { handle: call.handle, outcome: end.outcome, result: note.result };
      seq = (await this.#send(this.#sendOp(call, note.message, `background:${call.handle}:end`, background))).seq!;
    } catch (error) {
      const how = refusedNote(error, true);
      if (how === "moot") return;
      if (how === "drop") return this.#warn(`${named} sent no end note, so it stays open`, error);
      if (warnsOf(error)) this.#warn(`${named}'s end note was refused (${(error as DeliveryRefused).reason}), so it settles refused`, error);
      return this.#settle(call, end, note, "refused");
    }
    await this.#notes.landed(seq, { call, event: note.message, kind: "end", quiet: false, outcome: end.outcome });
  }

  /** @internal Withhold this owner's unread notes (`OwedNotes.withhold`). */
  withhold(): Promise<void> {
    return this.#notes.withhold();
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
      if (isMoot(error)) return;
      // A closed inbox can't hold a note: the call settles refused instead.
      if (delivered === "held" && refusedNote(error, true) === "refuse") return this.#settle(call, end, note, "refused");
      return this.#warn(`background call ${call.label} (handle ${reprText(call.handle)}) wasn't settled ${delivered}, so it stays open`, error);
    }
    if (delivered === "held") this.#notes.owe(seq, { call, event: note.message, kind: "end", quiet: false, outcome: end.outcome, first: seq });
    this.#tell(call, { kind: delivered, quiet: false, seq, outcome: end.outcome });
    // The hold may have ended while the settle was sent.
    if (delivered === "held" && !this.#ports.held(this.key)) await this.sendOwed();
  }

  /** @internal Send this owner's owed notes again (`OwedNotes.sendOwed`). */
  sendOwed(): Promise<void> {
    return this.#notes.sendOwed();
  }

  /** The send of `event`, a note of `call`, to its agent's inbox under `key`, for `background`. */
  #sendOp(call: NoteCall, event: object, key: string, background: BackgroundSend): DeliveryOp {
    return { kind: "send", inbox: call.inbox, event, key, by: this.#by(call), background };
  }

  /** Who `call`'s notes are from: its tool, in this run, made by its agent. */
  #by(call: NoteCall): Author {
    return { kind: "tool", name: call.tool, run: this.#segment.runId, node: call.node };
  }

  /** Tell the host's `onNote` of what became of `call`'s note; one that throws or rejects is warned of. */
  #tell(call: NoteCall, fields: Told): void {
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
   *
   * @throws BackgroundDetached once this process detached, before the next try.
   */
  async #send(op: DeliveryOp): Promise<{ readonly seq: number | null; readonly record: RunRecord | null }> {
    const { signal } = this.#detached;
    for (let wait = BUSY_FIRST_MS; ; wait = Math.min(2 * wait, BUSY_MOST_MS)) {
      signal.throwIfAborted();
      const delivered = await this.#ports.deliver(this.key, op, this.#segment.delivery);
      if (!("busy" in delivered)) {
        // Each note and settle is a time to read what others appended.
        this.look();
        return { seq: delivered.seq, record: delivered.record ?? null };
      }
      await this.#ports.timers.sleep(wait, signal);
    }
  }
}
