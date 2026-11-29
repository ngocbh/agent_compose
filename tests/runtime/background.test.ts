/**
 * The run's map of background calls: a yield opens its handle, the run's end settles the open
 * ones, the map's JSON form, and the checks the run makes of a yield step before it records it.
 */

import { expect, test } from "bun:test";

import { applyBackgroundRecord, BackgroundState, openOnInbox, settleAtEnd } from "../../src/runtime/background.ts";
import { NodeStepRecord } from "../../src/runtime/log.ts";
import { prepareRunStarted, RunState } from "../../src/runtime/state.ts";
import type { JsonObject } from "../../src/typesys/json.ts";
import { FIXED_AT, RUN_ID, startData } from "../helpers/run_state_fixtures.ts";
import { paramFlow } from "../helpers/waits_fixtures.ts";

/** The handle of `build`, the one call of `chat`'s first reply. */
const H = `${RUN_ID}/chat/1/0`;

/** A yield's `background` fields: the call `build` (handle `H`, inbox `m`, label `build 1`, owner `o1`, moved at its window's end). */
interface YieldStepFields {
  handle?: string;
  inbox?: string;
  tool?: string;
  label?: string;
  owner?: string;
  moved?: string;
  cancelled?: boolean;
}

/** A yield `tool_result` step for the call `build`, `fields` replacing its background's. */
function yieldStep(fields: YieldStepFields = {}): JsonObject {
  return {
    kind: "tool_result",
    call_id: "c1",
    started_at: FIXED_AT,
    output: "Still running in the background as `build 1`.",
    is_error: false,
    background: { handle: H, inbox: "m", tool: "build", label: "build 1", owner: "o1", moved: "window", cancelled: false, ...fields },
  };
}

/** A `NodeStepRecord` of `node` holding `yieldStep(fields)`. */
function yieldRecord(node: string, fields: YieldStepFields = {}): NodeStepRecord {
  return new NodeStepRecord(node, 2, yieldStep(fields));
}

test("a yield opens its handle; settleAtEnd settles the open ones; the map round-trips as JSON", () => {
  const b = new BackgroundState();
  applyBackgroundRecord(b, { seq: 9, record: yieldRecord("chat", { handle: H, inbox: "m", label: "build 1" }) });
  expect(openOnInbox(b, "m").map((call) => call.handle)).toEqual([H]);
  expect(b.calls.get(H)).toMatchObject({ state: "open", node: "chat", tool: "build", owner: "o1", yieldSeq: 9 });
  expect(b.calls.get(H)!.startedAt).toBe(Date.parse(FIXED_AT));
  settleAtEnd(b, 12);
  expect(b.calls.get(H)).toMatchObject({ state: "settled", outcome: "cancelled", delivered: "none", settledAt: 12 });
  expect(openOnInbox(b, "m")).toEqual([]);
  expect(BackgroundState.fromJSON(JSON.parse(JSON.stringify(b)))).toEqual(b);
  expect(() => BackgroundState.fromJSON({ calls: [["x", { state: "open" }]] })).toThrow(RangeError);
  const cancelledAtYield = new BackgroundState();
  applyBackgroundRecord(cancelledAtYield, { seq: 9, record: yieldRecord("chat", { handle: H, cancelled: true }) });
  expect(cancelledAtYield.calls.get(H)).toMatchObject({ state: "settled", outcome: "cancelled", settledAt: 9 });
  // A second yield for a handle in the map is never folded again.
  applyBackgroundRecord(b, { seq: 14, record: yieldRecord("chat", { handle: H, label: "build 2" }) });
  expect(b.calls.get(H)).toMatchObject({ label: "build 1", yieldSeq: 9, state: "settled" });
  // A run start needs an empty map.
  const state = new RunState(paramFlow([]));
  expect(() => prepareRunStarted(state, startData())).not.toThrow();
  applyBackgroundRecord(state.background, { seq: 3, record: yieldRecord("chat") });
  expect(() => prepareRunStarted(state, startData())).toThrow("RunStarted requires a pristine RunState at sequence 0");
});

test("the map's JSON form is checked field by field", () => {
  const b = new BackgroundState();
  applyBackgroundRecord(b, { seq: 9, record: yieldRecord("chat") });
  const json = JSON.parse(JSON.stringify(b)) as { calls: [string, Record<string, unknown>][] };
  const [[, call]] = json.calls as [[string, Record<string, unknown>]];
  const damaged = (change: Record<string, unknown>, handle = H) => ({ calls: [[handle, { ...call, ...change }]] });
  expect(() => BackgroundState.fromJSON(damaged({}, "other"))).toThrow("background JSON calls 'other' holds handle");
  expect(() => BackgroundState.fromJSON(damaged({ moved: "later" }))).toThrow(RangeError);
  expect(() => BackgroundState.fromJSON(damaged({ yieldSeq: 1.5 }))).toThrow(RangeError);
  expect(() => BackgroundState.fromJSON(damaged({ outcome: "done" }))).toThrow("an open call has no outcome");
  expect(() => BackgroundState.fromJSON({ calls: [], more: [] })).toThrow(RangeError);
  expect(() => BackgroundState.fromJSON(null)).toThrow(RangeError);
});
