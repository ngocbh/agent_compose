/**
 * A run's background calls: one map by handle, which the run's records build. A call's yield opens
 * it, and one later record settles it. One fold keeps the map for the reducer (`RunState`) and the
 * run scan (`RunScan`), so both read the same calls from the same records, and one reader of a
 * yield's shape serves the fold and the reducer's check.
 *
 * Knows about: runtime/log (records, record times, `BackgroundSend`), runtime/waits (`intOrNull`),
 * nodes/base (`BackgroundMove`), tools/background (`BackgroundCancelWhy`), diagnostics, typesys.
 */

import { reprText } from "../diagnostics.ts";
import { BACKGROUND_MOVES, type BackgroundMove, type ShownEnd } from "../nodes/base.ts";
import type { BackgroundCancelWhy } from "../tools/background.ts";
import { YianRangeError } from "../typesys/errors.ts";
import type { JsonObject } from "../typesys/json.ts";
import { isRecord } from "../typesys/values.ts";
import {
  BackgroundAttachedRecord,
  BackgroundCancelledRecord,
  type BackgroundSend,
  BackgroundSettledRecord,
  InboxWithdrawnRecord,
  InterruptedRecord,
  NodeFailedRecord,
  NodeRoutedRecord,
  NodeStepRecord,
  NodeSucceededRecord,
  PoolCommitRecord,
  type RunRecord,
  recordTimeMs,
} from "./log.ts";
import { intOrNull } from "./waits.ts";

/** How a background call ended. */
export type BackgroundOutcome = "done" | "failed" | "cancelled" | "timed_out" | "lost";
/** How a background call's end reached its agent, or why it didn't. */
export type BackgroundDelivery = "note" | "shown" | "held" | "refused" | "withdrawn" | "none";

const OUTCOMES: readonly BackgroundOutcome[] = ["done", "failed", "cancelled", "timed_out", "lost"];
const CANCEL_WHYS: readonly BackgroundCancelWhy[] = ["model", "host", "interrupt", "stop", "run_end"];
const DELIVERIES: readonly BackgroundDelivery[] = ["note", "shown", "held", "refused", "withdrawn", "none"];

/** What a re-attach after a restart reads of a call: its tool as its reply named it, the model's arguments, and its call's id there. */
export interface Reattach {
  readonly tool: string;
  readonly arguments: Readonly<JsonObject>;
  readonly toolCallId: string;
}

/**
 * One background call, opened by its yield. `state`, `outcome`, `delivered` and `settledAt` change
 * when it settles (and `delivered` again when a host takes its end); `notes`, `sent`, `owed` and
 * `endSent` as its notes go.
 */
export interface BackgroundCall {
  /** The call id, `<run>/<node>/<n>/<index>`. */
  readonly handle: string;
  /** The steer inbox its notes go to: a call belongs to its run and this inbox. */
  readonly inbox: string;
  /** The tool's name, as the model sees it. */
  readonly tool: string;
  /** The label its messages are signed with, such as `build 1`. */
  readonly label: string;
  /** The node that made the call; provenance only. */
  readonly node: string;
  /** The id of the process that runs it; a re-attach changes it. */
  owner: string;
  /** Its attempt: 1 at its yield, one more at each re-attach. */
  attempt: number;
  /** When the call started, in epoch milliseconds. */
  readonly startedAt: number;
  /** The seq of its yield. */
  readonly yieldSeq: number;
  readonly moved: BackgroundMove;
  state: "open" | "settled";
  /** `null` while open. */
  outcome: BackgroundOutcome | null;
  /** `null` while open. */
  delivered: BackgroundDelivery | null;
  /** The seq of the record that settled it; `null` while open, or when a scan reads the run's end. */
  settledAt: number | null;
  /** Why it was cancelled: by the model, the host, an interrupt, a stop, or the run's end; `null` unless it was. */
  why: BackgroundCancelWhy | null;
  /** The number of the last note it sent while it ran (`background:<handle>:<n>`); 0 for none. */
  notes: number;
  /** The seqs of the sends that carried its notes, its end note and owed notes sent again included. */
  sent: number[];
  /**
   * The seqs its notes are owed under, ascending: each of its sends a hold withdrew by the call's own
   * `by`, and the settle of an end the hold held; each is sent again, then dropped.
   */
  owed: number[];
  /** The seq of the send that took its end to its agent: its end note, or an owed end sent again; `null` while none did. */
  endSent: number | null;
}

/** The keys of a `BackgroundCall`'s JSON form, in order. */
const CALL_KEYS = [
  "handle", "inbox", "tool", "label", "node", "owner", "attempt", "startedAt", "yieldSeq", "moved", "state", "outcome",
  "delivered", "settledAt", "why", "notes", "sent", "owed", "endSent",
] as const;

/**
 * The background calls a run's records build, by handle, in yield order, and the seq of the latest
 * interrupt that cancelled the calls each steer inbox's readers, or each named reader, move.
 */
export class BackgroundState {
  readonly calls = new Map<string, BackgroundCall>();
  /**
   * By inbox: the seq of the latest `background_cancelled` by an interrupt, or `interrupted` with
   * `cancel_background` that named no agent.
   */
  readonly interruptCancels = new Map<string, number>();
  /**
   * By unsettled node: the seq of the latest `interrupted` with `cancel_background` that named it,
   * or found it stopping on its inbox.
   */
  readonly nodeCancels = new Map<string, number>();
  /** By unsettled node an `interrupted` record named: that record's inbox, which it is stopping on. */
  readonly interrupted = new Map<string, string>();

  /** Return the plain JSON form, each map as its entries in order. */
  toJSON(): {
    calls: [string, BackgroundCall][];
    interruptCancels: [string, number][];
    nodeCancels: [string, number][];
    interrupted: [string, string][];
  } {
    const { calls, interruptCancels, nodeCancels, interrupted } = this;
    return { calls: [...calls], interruptCancels: [...interruptCancels], nodeCancels: [...nodeCancels], interrupted: [...interrupted] };
  }

  /**
   * Return the state `json` (a `toJSON` form, read back by `JSON.parse` or `parseJson`) holds.
   * Ints may be numbers or `bigint`s.
   *
   * @throws RangeError when `json` isn't such a form.
   */
  static fromJSON(json: unknown): BackgroundState {
    const sized = isRecord(json) && Object.keys(json).length === 4;
    const lists: unknown[] = sized ? [json["calls"], json["interruptCancels"], json["nodeCancels"], json["interrupted"]] : [];
    if (!sized || !lists.every(Array.isArray)) {
      throw new YianRangeError("background JSON must hold exactly calls, interruptCancels, nodeCancels and interrupted, arrays");
    }
    const [entries, cancels, nodeCancels, interrupted] = lists as unknown[][];
    const state = new BackgroundState();
    for (const entry of entries!) {
      const [handle, call] = Array.isArray(entry) && entry.length === 2 ? entry : [];
      if (typeof handle !== "string") throw new YianRangeError("background JSON calls must be [handle, call] pairs");
      state.calls.set(handle, callFromJson(call, handle));
    }
    for (const entry of cancels!) {
      const [inbox, seq] = Array.isArray(entry) && entry.length === 2 ? [entry[0], intOrNull(entry[1])] : [];
      if (typeof inbox !== "string" || seq === null || seq === undefined) {
        throw new YianRangeError("background JSON interruptCancels must be [inbox, seq] pairs");
      }
      state.interruptCancels.set(inbox, seq);
    }
    for (const entry of nodeCancels!) {
      const [node, seq] = Array.isArray(entry) && entry.length === 2 ? [entry[0], intOrNull(entry[1])] : [];
      if (typeof node !== "string" || seq === null || seq === undefined) {
        throw new YianRangeError("background JSON nodeCancels must be [node, seq] pairs");
      }
      state.nodeCancels.set(node, seq);
    }
    for (const entry of interrupted!) {
      const [node, inbox] = Array.isArray(entry) && entry.length === 2 ? entry : [];
      if (typeof node !== "string" || typeof inbox !== "string") {
        throw new YianRangeError("background JSON interrupted must be [node, inbox] pairs");
      }
      state.interrupted.set(node, inbox);
    }
    return state;
  }
}

/** Read one call's JSON form, which must name `handle`. */
function callFromJson(json: unknown, handle: string): BackgroundCall {
  const at = `background JSON calls ${reprText(handle)}`;
  const bad = (what: string) => new YianRangeError(`${at} ${what}`);
  if (!isRecord(json) || Object.keys(json).length !== CALL_KEYS.length || !CALL_KEYS.every((key) => Object.hasOwn(json, key))) {
    throw bad(`must hold exactly ${CALL_KEYS.join(", ")}`);
  }
  for (const key of ["handle", "inbox", "tool", "label", "node", "owner"] as const) {
    if (typeof json[key] !== "string" || json[key] === "") throw bad(`${key} must be a non-empty string`);
  }
  if (json["handle"] !== handle) throw bad(`holds handle ${reprText(String(json["handle"]))}`);
  const startedAt = intOrNull(json["startedAt"]);
  const yieldSeq = intOrNull(json["yieldSeq"]);
  const settledAt = intOrNull(json["settledAt"]);
  const endSent = intOrNull(json["endSent"]);
  const notes = intOrNull(json["notes"]);
  const attempt = intOrNull(json["attempt"]);
  const [sent, owed] = [json["sent"], json["owed"]].map((seqs) => (Array.isArray(seqs) ? seqs.map(intOrNull) : [null]));
  const nullable = (value: number | null, key: string) => value === null && json[key] !== null;
  if (startedAt === null || yieldSeq === null || notes === null || attempt === null || nullable(settledAt, "settledAt") || nullable(endSent, "endSent")) {
    throw bad("attempt, startedAt, yieldSeq, settledAt, notes and endSent must be ints");
  }
  if ([...sent!, ...owed!].includes(null)) throw bad("sent and owed must be lists of ints");
  const { moved, state, outcome, delivered, why } = json;
  if (why !== null && !CANCEL_WHYS.includes(why as BackgroundCancelWhy)) throw bad(`why must be null or one of ${CANCEL_WHYS.join(", ")}`);
  if ((why !== null) !== (outcome === "cancelled")) throw bad("only a cancelled call has a why, and it has one");
  if (!BACKGROUND_MOVES.includes(moved as BackgroundMove)) throw bad(`moved must be one of ${BACKGROUND_MOVES.join(", ")}`);
  if (state === "open") {
    if (outcome !== null || delivered !== null || settledAt !== null) throw bad("an open call has no outcome, delivered or settledAt");
  } else if (state !== "settled") {
    throw bad("state must be open or settled");
  } else if (!OUTCOMES.includes(outcome as BackgroundOutcome) || !DELIVERIES.includes(delivered as BackgroundDelivery)) {
    throw bad("a settled call's outcome and delivered must be known");
  }
  const text = json as Record<"handle" | "inbox" | "tool" | "label" | "node" | "owner", string>;
  return {
    handle,
    inbox: text.inbox,
    tool: text.tool,
    label: text.label,
    node: text.node,
    owner: text.owner,
    attempt,
    startedAt,
    yieldSeq,
    moved: moved as BackgroundMove,
    state,
    outcome: outcome as BackgroundOutcome | null,
    delivered: delivered as BackgroundDelivery | null,
    settledAt,
    why: why as BackgroundCancelWhy | null,
    notes,
    sent: sent as number[],
    owed: owed as number[],
    endSent,
  };
}

/** The keys of a yield's `background`. */
const YIELD_KEYS = ["handle", "inbox", "tool", "label", "owner", "moved", "cancelled"] as const;
/** The keys of a yield's `background` that hold texts. */
const YIELD_TEXTS = ["handle", "inbox", "tool", "label", "owner"] as const;

/** What a yield says of its call: its `background`'s fields, and when the call started (epoch milliseconds). */
export interface YieldFacts {
  readonly handle: string;
  readonly inbox: string;
  readonly tool: string;
  readonly label: string;
  readonly owner: string;
  readonly moved: BackgroundMove;
  readonly cancelled: boolean;
  readonly startedAt: number;
}

/**
 * Return what the yield `step` (a `tool_result` with a `background`) says: its `background` holds
 * exactly `YIELD_KEYS`, its texts non-empty, `moved` a `BackgroundMove` and `cancelled` a bool,
 * and the step has no `closed`, `is_error` false and a record-time `started_at`. The reducer
 * refuses a step this refuses, and the fold skips it, so the two never disagree on a yield.
 *
 * @throws RangeError naming what the step gets wrong.
 */
export function yieldFacts(step: Readonly<JsonObject>): YieldFacts {
  const fields = step["background"];
  const sized = isRecord(fields) && Object.keys(fields).length === YIELD_KEYS.length;
  if (!sized || !YIELD_KEYS.every((key) => Object.hasOwn(fields, key))) {
    throw new YianRangeError(`a yield's background holds exactly ${YIELD_KEYS.slice(0, -1).join(", ")} and cancelled`);
  }
  for (const key of YIELD_TEXTS) {
    if (typeof fields[key] !== "string" || fields[key] === "") throw new YianRangeError(`a yield's ${key} must be a non-empty string`);
  }
  const { moved, cancelled } = fields;
  if (!BACKGROUND_MOVES.includes(moved as BackgroundMove)) {
    throw new YianRangeError(`a yield's moved must be one of ${BACKGROUND_MOVES.join(", ")}`);
  }
  if (typeof cancelled !== "boolean") throw new YianRangeError("a yield's cancelled must be a bool");
  if (Object.hasOwn(step, "closed")) throw new YianRangeError("a yield is no closer");
  if (step["is_error"] !== false) throw new YianRangeError("a yield is no error");
  let startedAt: number;
  try {
    startedAt = recordTimeMs(step["started_at"]);
  } catch {
    throw new YianRangeError("a yield's started_at must be a record time, such as 2026-10-20T14:02:11.123Z");
  }
  const texts = fields as Record<(typeof YIELD_TEXTS)[number], string>;
  const { handle, inbox, tool, label, owner } = texts;
  return { handle, inbox, tool, label, owner, moved: moved as BackgroundMove, cancelled, startedAt };
}

/** The outcomes of a call whose end a claimer's result may show: one that ran to its end. */
const SHOWN_OUTCOMES: readonly BackgroundOutcome[] = ["done", "failed", "timed_out"];

/**
 * Return the ends the claimer's `step` (a `tool_result` with `shows`) shows: `shows` a non-empty
 * list of `{handle, outcome}`, each handle a non-empty text named once and each outcome one of
 * `SHOWN_OUTCOMES`; the step no error, closer or yield. The reducer refuses a step this refuses, and
 * the fold skips it.
 *
 * @throws RangeError naming what the step gets wrong.
 */
export function shownEnds(step: Readonly<JsonObject>): ShownEnd[] {
  const shows = step["shows"];
  const shape = "a tool_result's shows must be a non-empty list of {handle, outcome}";
  if (!Array.isArray(shows) || shows.length === 0) throw new YianRangeError(shape);
  const ends = shows.map((entry): ShownEnd => {
    const { handle, outcome } = isRecord(entry) ? entry : {};
    if (!isRecord(entry) || Object.keys(entry).length !== 2 || typeof handle !== "string" || handle === "" || outcome === undefined) {
      throw new YianRangeError(shape);
    }
    if (outcome === null) throw new YianRangeError("a shown call has ended: its outcome can't be null");
    if (!SHOWN_OUTCOMES.includes(outcome as BackgroundOutcome)) {
      throw new YianRangeError(`a shown call's outcome must be one of ${SHOWN_OUTCOMES.join(", ")}`);
    }
    return { handle, outcome: outcome as ShownEnd["outcome"] };
  });
  if (new Set(ends.map((end) => end.handle)).size !== ends.length) throw new YianRangeError("a tool_result shows each call once");
  if (step["is_error"] !== false || Object.hasOwn(step, "closed") || Object.hasOwn(step, "background")) {
    throw new YianRangeError("only a call's own result shows a background call's end: no error, closer or yield");
  }
  return ends;
}

/**
 * The call a node step opens: a `tool_result` whose `background` is a yield `yieldFacts` reads, or
 * `null`. The reducer refuses any other before it is recorded, so a scan of any log skips one.
 */
function openedBy(seq: number, record: RunRecord): BackgroundCall | null {
  if (!(record instanceof NodeStepRecord)) return null;
  const { step } = record;
  if (step["kind"] !== "tool_result" || !Object.hasOwn(step, "background")) return null;
  let facts: YieldFacts;
  try {
    facts = yieldFacts(step);
  } catch (error) {
    if (error instanceof RangeError) return null;
    throw error;
  }
  const { handle, inbox, tool, label, owner, startedAt, moved, cancelled: settled } = facts;
  // In `CALL_KEYS` order, as `callFromJson` builds it, so a stored scan writes the same text.
  return {
    handle,
    inbox,
    tool,
    label,
    node: record.nodeId,
    owner,
    attempt: 1,
    startedAt,
    yieldSeq: seq,
    moved,
    state: settled ? "settled" : "open",
    outcome: settled ? "cancelled" : null,
    delivered: settled ? "none" : null,
    settledAt: settled ? seq : null,
    why: settled ? "interrupt" : null,
    notes: 0,
    sent: [],
    owed: [],
    endSent: null,
  };
}

/**
 * Fold the record `envelope` holds into `b`: a yield opens its handle, or opens and settles it
 * `cancelled` when it was cancelled as it moved; an end note's send settles its open call `note`
 * (its result stays in the send, at `settledAt`), as a `background_settled` settles it as that
 * says (its result stays there), and a claimer's `tool_result` settles each open call it shows
 * `shown` (its output at `settledAt`); a note a call sends while it runs counts. A withdraw by a call's
 * own `by` makes the note it takes owed, as a held end's settle is, unless the call was cancelled;
 * any other that takes the send of its end leaves it `withdrawn`. A `background_cancelled` settles
 * each call it names `cancelled`, which then owes nothing, as an `interrupted` that cancels
 * background calls settles each one open on its inbox. An `interrupted` that cancels is kept as
 * the latest interrupt-cancel of each agent it names or that an earlier one of its inbox named
 * (still stopping), or, naming none, of its inbox, as a `background_cancelled` by an interrupt
 * is; a node's is dropped as it settles. A handle already in the map is never opened again, and a
 * send the run would refuse (`backgroundSendRefusal`) changes nothing.
 */
export function applyBackgroundRecord(b: BackgroundState, envelope: { readonly seq: number; readonly record: RunRecord }): void {
  const { seq, record } = envelope;
  if (record instanceof PoolCommitRecord && record.background !== null) {
    const send = record.background;
    // A send's key is `<START>.<inbox>`, and the START writes it.
    if (backgroundSendRefusal(b, record.key.slice(record.nodeId.length + 1), send) !== null) return;
    const call = b.calls.get(send.handle)!;
    call.sent.push(seq);
    if ("outcome" in send) Object.assign(call, { state: "settled", outcome: send.outcome, delivered: "note", settledAt: seq, endSent: seq });
    else if ("lost" in send) Object.assign(call, { state: "settled", outcome: "lost", delivered: "note", settledAt: seq, endSent: seq });
    else if ("note" in send) call.notes = Math.max(call.notes, send.note);
    else if ("again" in send) {
      call.owed = call.owed.filter((owed) => owed !== send.again);
      // The end goes again under the seq of the send that last carried it, or, never sent (held),
      // of the record that settled the call.
      if (send.again === (call.endSent ?? call.settledAt)) call.endSent = seq;
    }
    return;
  }
  if (record instanceof BackgroundSettledRecord) {
    const call = b.calls.get(record.handle);
    // A refused one drops what the call owes, whose notes can never go, and a held end, which
    // never reached the agent, reads refused; the run refuses any other for a call that isn't open.
    if (call?.state === "settled" && record.delivered === "refused") Object.assign(call, { delivered: call.delivered === "held" ? "refused" : call.delivered, owed: [] });
    if (call?.state !== "open") return;
    Object.assign(call, { state: "settled", outcome: record.outcome, delivered: record.delivered, settledAt: seq });
    if (record.delivered === "held") call.owed.push(seq);
    if (record.delivered === "refused") call.owed = [];
    return;
  }
  if (record instanceof BackgroundAttachedRecord) {
    const call = b.calls.get(record.handle);
    if (call?.state === "open") Object.assign(call, { owner: record.owner, attempt: record.attempt });
    return;
  }
  if (record instanceof BackgroundCancelledRecord) {
    for (const handle of record.handles) cancelAt(b.calls.get(handle), seq, record.why);
    if (record.why === "interrupt") b.interruptCancels.set(record.inbox!, seq);
    return;
  }
  if (record instanceof InterruptedRecord) {
    // The cut ends the scopes of its agents' flow calls, and the nodes inside them settle.
    const inScope = (nodeId: string) => record.nodes.some((named) => nodeId.startsWith(`${named}/`));
    for (const map of [b.nodeCancels, b.interrupted]) for (const nodeId of map.keys()) if (inScope(nodeId)) map.delete(nodeId);
    for (const nodeId of record.nodes) if (!inScope(nodeId)) b.interrupted.set(nodeId, record.inbox);
    if (!record.cancelBackground) return;
    for (const call of openOnInbox(b, record.inbox)) cancelAt(call, seq, "interrupt");
    // The cut reaches the moves of the replies it named and of those already stopping on its inbox;
    // naming none, those of the inbox's readers. The fold knows no turns, so a fenced press also
    // reaches an agent of the next turn that an earlier interrupt is still stopping.
    if (record.nodes.length === 0) b.interruptCancels.set(record.inbox, seq);
    for (const [nodeId, inbox] of b.interrupted) if (inbox === record.inbox) b.nodeCancels.set(nodeId, seq);
    return;
  }
  // A settled node moves no more calls: its own, and its scope's for a flow call's failure.
  const settled =
    record instanceof NodeSucceededRecord || record instanceof NodeRoutedRecord
      ? (nodeId: string) => nodeId === record.nodeId
      : record instanceof NodeFailedRecord
        ? (nodeId: string) => nodeId === record.failure.nodeId || (record.scope !== null && nodeId.startsWith(`${record.scope}/`))
        : null;
  if (settled !== null) {
    for (const map of [b.nodeCancels, b.interrupted]) for (const nodeId of map.keys()) if (settled(nodeId)) map.delete(nodeId);
  }
  if (record instanceof InboxWithdrawnRecord) {
    // A withdraw by a call's own `by` is a hold's, so the note is owed, unless the call was
    // cancelled; any other takes it for good.
    for (const event of record.events) {
      const call = [...b.calls.values()].find((each) => each.sent.includes(event));
      if (call === undefined) continue;
      if (record.by?.kind !== "tool") {
        if (event === call.endSent) call.delivered = "withdrawn";
      } else if (call.outcome !== "cancelled") call.owed = [...call.owed, event].sort((x, y) => x - y);
    }
    return;
  }
  if (record instanceof NodeStepRecord && record.step["kind"] === "tool_result" && Object.hasOwn(record.step, "shows")) {
    let ends: ShownEnd[];
    try {
      ends = shownEnds(record.step);
    } catch (error) {
      if (error instanceof RangeError) return;
      throw error;
    }
    for (const { handle, outcome } of ends) {
      const call = b.calls.get(handle);
      if (call?.state === "open") Object.assign(call, { state: "settled", outcome, delivered: "shown", settledAt: seq });
    }
    return;
  }
  const call = openedBy(seq, record);
  if (call !== null && !b.calls.has(call.handle)) b.calls.set(call.handle, call);
}

/**
 * Return why the run refuses a send to `inbox` that speaks for the background call `send` names,
 * or `null`: no call of the inbox has its handle (`unknown_call`), or the call already settled
 * (`settled`); a note sent again, settled or not, unless the call owes it and wasn't cancelled
 * (`settled`).
 */
export function backgroundSendRefusal(
  b: BackgroundState,
  inbox: string,
  send: BackgroundSend,
): { readonly reason: "unknown_call" | "settled"; readonly message: string } | null {
  const call = b.calls.get(send.handle);
  const handle = reprText(send.handle);
  if (call === undefined) return { reason: "unknown_call", message: `the run has no background call ${handle}` };
  if (call.inbox !== inbox) return { reason: "unknown_call", message: `background call ${handle} isn't a call of inbox ${reprText(inbox)}` };
  if ("again" in send) {
    if (call.outcome === "cancelled") return { reason: "settled", message: `background call ${handle} was cancelled` };
    return call.owed.includes(send.again) ? null : { reason: "settled", message: `background call ${handle} owes no note ${send.again}` };
  }
  if (call.state !== "open") return { reason: "settled", message: `background call ${handle} already settled` };
  return null;
}

/** Settle `call`, when it is open, `cancelled` at `seq` as `why` says; none was delivered. */
function cancelAt(call: BackgroundCall | undefined, seq: number, why: BackgroundCancelWhy): void {
  // A cancelled call's notes never go again: no note follows a cancel.
  if (call?.state === "open") Object.assign(call, { state: "settled", outcome: "cancelled", delivered: "none", settledAt: seq, why, owed: [] });
}

/** Settle every open call `cancelled` at `seq`, the commit that ended the run; none was delivered. */
export function settleAtEnd(b: BackgroundState, seq: number): void {
  for (const call of b.calls.values()) cancelAt(call, seq, "run_end");
}

/** Whether an interrupt recorded after the record at `seq` cancelled the calls `node` moves on `inbox`. */
export function cancelledSince(b: BackgroundState, inbox: string, node: string, seq: number): boolean {
  const after = (at: number | undefined) => at !== undefined && at > seq;
  return after(b.interruptCancels.get(inbox)) || after(b.nodeCancels.get(node));
}

/** Return the open calls of `inbox`, in yield order. */
export function openOnInbox(b: BackgroundState, inbox: string): BackgroundCall[] {
  return [...b.calls.values()].filter((call) => call.state === "open" && call.inbox === inbox);
}

/** Return the calls of `inbox` that were open just before the record at `seq`, in yield order. */
export function openOnInboxAt(b: BackgroundState, inbox: string, seq: number): BackgroundCall[] {
  const openAt = (call: BackgroundCall) => call.yieldSeq < seq && (call.settledAt === null || call.settledAt > seq);
  return [...b.calls.values()].filter((call) => call.inbox === inbox && openAt(call));
}
