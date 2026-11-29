/**
 * A run's background calls: one map by handle, which the run's records build. A call's yield opens
 * it, and one later record settles it. One fold keeps the map for the reducer (`RunState`) and the
 * run scan (`RunScan`), so both read the same calls from the same records.
 *
 * Knows about: runtime/log (records, record times), nodes/base (`BackgroundMove`), diagnostics,
 * typesys.
 */

import { reprText } from "../diagnostics.ts";
import { BACKGROUND_MOVES, type BackgroundMove } from "../nodes/base.ts";
import { YianRangeError } from "../typesys/errors.ts";
import { isRecord } from "../typesys/values.ts";
import { NodeStepRecord, type RunRecord, recordTimeMs } from "./log.ts";

/** How a background call ended. */
export type BackgroundOutcome = "done" | "failed" | "cancelled" | "timed_out" | "lost";
/** How a background call's end reached its agent, or why it didn't. */
export type BackgroundDelivery = "note" | "shown" | "held" | "refused" | "withdrawn" | "none";

const OUTCOMES: readonly BackgroundOutcome[] = ["done", "failed", "cancelled", "timed_out", "lost"];
const DELIVERIES: readonly BackgroundDelivery[] = ["note", "shown", "held", "refused", "withdrawn", "none"];

/** One background call, opened by its yield. Its last four fields change once, when it settles. */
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
  /** The id of the process that runs it. */
  readonly owner: string;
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
}

/** The keys of a `BackgroundCall`'s JSON form, in order. */
const CALL_KEYS = [
  "handle", "inbox", "tool", "label", "node", "owner", "startedAt", "yieldSeq", "moved", "state", "outcome", "delivered",
  "settledAt",
] as const;

/** The background calls a run's records build, by handle, in yield order. */
export class BackgroundState {
  readonly calls = new Map<string, BackgroundCall>();

  /** Return the plain JSON form, the map as its `[handle, call]` entries in order. */
  toJSON(): { calls: [string, BackgroundCall][] } {
    return { calls: [...this.calls] };
  }

  /**
   * Return the state `json` (a `toJSON` form, read back by `JSON.parse` or `parseJson`) holds.
   * Ints may be numbers or `bigint`s.
   *
   * @throws RangeError when `json` isn't such a form.
   */
  static fromJSON(json: unknown): BackgroundState {
    const entries = isRecord(json) && Object.keys(json).length === 1 ? json["calls"] : undefined;
    if (!Array.isArray(entries)) throw new YianRangeError("background JSON must hold exactly calls, an array");
    const state = new BackgroundState();
    for (const entry of entries) {
      const [handle, call] = Array.isArray(entry) && entry.length === 2 ? entry : [];
      if (typeof handle !== "string") throw new YianRangeError("background JSON calls must be [handle, call] pairs");
      state.calls.set(handle, callFromJson(call, handle));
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
  const startedAt = int(json["startedAt"]);
  const yieldSeq = int(json["yieldSeq"]);
  const settledAt = json["settledAt"] === null ? null : int(json["settledAt"]);
  if (startedAt == null || yieldSeq == null || settledAt === undefined) throw bad("startedAt, yieldSeq and settledAt must be ints");
  const { moved, state, outcome, delivered } = json;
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
    startedAt,
    yieldSeq,
    moved: moved as BackgroundMove,
    state,
    outcome: outcome as BackgroundOutcome | null,
    delivered: delivered as BackgroundDelivery | null,
    settledAt,
  };
}

/** Return the int `value` (a number or a safe `bigint`) as a number, `null` for `null`, else `undefined`. */
function int(value: unknown): number | null | undefined {
  if (value === null) return null;
  const n = typeof value === "bigint" ? Number(value) : value;
  return typeof n === "number" && Number.isSafeInteger(n) ? n : undefined;
}

/**
 * The call a node step opens: a `tool_result` whose `background` is a well-formed yield, or `null`.
 * The reducer refuses a malformed yield before it is recorded, so a scan of any log skips one.
 */
function openedBy(seq: number, record: RunRecord): BackgroundCall | null {
  if (!(record instanceof NodeStepRecord) || record.step["kind"] !== "tool_result") return null;
  const fields = record.step["background"];
  if (!isRecord(fields)) return null;
  const text = (key: string) => (typeof fields[key] === "string" ? fields[key] : null);
  const [handle, inbox, tool, label, owner] = ["handle", "inbox", "tool", "label", "owner"].map(text);
  const moved = fields["moved"] as BackgroundMove;
  if (handle == null || inbox == null || tool == null || label == null || owner == null || !BACKGROUND_MOVES.includes(moved)) {
    return null;
  }
  let startedAt: number;
  try {
    startedAt = recordTimeMs(record.step["started_at"]);
  } catch {
    return null;
  }
  const settled = fields["cancelled"] === true;
  return {
    handle,
    inbox,
    tool,
    label,
    owner,
    node: record.nodeId,
    startedAt,
    yieldSeq: seq,
    moved,
    state: settled ? "settled" : "open",
    outcome: settled ? "cancelled" : null,
    delivered: settled ? "none" : null,
    settledAt: settled ? seq : null,
  };
}

/**
 * Fold the record `envelope` holds into `b`: a yield opens its handle, or opens and settles it
 * `cancelled` when it was cancelled as it moved. A handle already in the map is never opened again.
 */
export function applyBackgroundRecord(b: BackgroundState, envelope: { readonly seq: number; readonly record: RunRecord }): void {
  const call = openedBy(envelope.seq, envelope.record);
  if (call !== null && !b.calls.has(call.handle)) b.calls.set(call.handle, call);
}

/** Settle every open call `cancelled` at `seq`, the commit that ended the run; none was delivered. */
export function settleAtEnd(b: BackgroundState, seq: number): void {
  for (const call of b.calls.values()) {
    if (call.state === "open") Object.assign(call, { state: "settled", outcome: "cancelled", delivered: "none", settledAt: seq });
  }
}

/** Return the open calls of `inbox`, in yield order. */
export function openOnInbox(b: BackgroundState, inbox: string): BackgroundCall[] {
  return [...b.calls.values()].filter((call) => call.state === "open" && call.inbox === inbox);
}
