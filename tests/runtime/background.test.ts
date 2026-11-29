/**
 * The run's map of background calls: a yield opens its handle, the run's end settles the open
 * ones, the map's JSON form, and the checks the run makes of a yield step before it records it.
 */

import { expect, test } from "bun:test";

import { loadFlow } from "../../src/compose/loader.ts";
import { Parameter, ValueContract } from "../../src/nodes/contracts.ts";
import { cancel } from "../../src/run.ts";
import { applyBackgroundRecord, BackgroundState, openOnInbox, settleAtEnd } from "../../src/runtime/background.ts";
import { NodeStepRecord, readRunLog, type RecordEnvelope } from "../../src/runtime/log.ts";
import {
  commitPrepared,
  prepareNodeStarted,
  prepareNodeStep,
  prepareRunStarted,
  prepareSend,
  PreparedTransition,
  RunState,
} from "../../src/runtime/state.ts";
import type { JsonObject } from "../../src/typesys/json.ts";
import { builtinType } from "../../src/typesys/types.ts";
import { inboxType, Type, ValueKind } from "../../src/typesys/values.ts";
import { BRANCH, CALL, ranToEnd, replayLog, UNREACHABLE, withChat, yieldIntoLog } from "../helpers/background_flows.ts";
import { FINGERPRINT, FIXED_AT, FuncNode, requiredEndFlow, RUN_ID, startData, userText } from "../helpers/run_state_fixtures.ts";
import { paramFlow, started } from "../helpers/waits_fixtures.ts";

/** The handle of `build`, the one call of `chat`'s first reply. */
const H = `${RUN_ID}/chat/1/0`;
/** Another call's handle. */
const OTHER = `${RUN_ID}/chat/9/0`;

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

/** An inbox param of `element` events. */
const inboxParam = (name: string, element: Type) => new Parameter(name, { contract: new ValueContract(inboxType(element)) });
/** The START's inboxes: `m` and `n` of messages, `s` of texts. */
const INBOXES = [
  inboxParam("m", builtinType("Message")!),
  inboxParam("n", builtinType("Message")!),
  inboxParam("s", Type.scalar(ValueKind.STRING)),
];

/** A node that reads a steer inbox, records steps and lets its tools run in the background unless told not to. */
class BackgroundNode extends FuncNode {
  override readsSteerInbox = true;
  override readonly needsSteps = true;
  readonly #backgroundTools: boolean;
  constructor(nodeId: string, backgroundTools: boolean) {
    super(nodeId, () => "ok");
    this.#backgroundTools = backgroundTools;
  }
  override allowsBackgroundTools(): boolean {
    return this.#backgroundTools;
  }
}

/** A run whose agent `node` is running, its latest reply (its step 1) calling `build` once as `c1`. */
function runningAgent(node: string, options: { backgroundTools?: boolean } = {}) {
  const run = started(paramFlow(INBOXES, new BackgroundNode(node, options.backgroundTools ?? true)), { fingerprint: FINGERPRINT });
  const { log, state } = run;
  commitPrepared(log, state, prepareNodeStarted(state, node));
  const reply = { role: "assistant", parts: [{ type: "tool_call", id: "c1", name: "build", arguments: {} }] };
  commitPrepared(log, state, prepareNodeStep(state, node, { kind: "model_call", output: reply }));
  return run;
}

/** `runningAgent(node)` with a message sent to `inbox` and read by a steer step. */
function stateWithSteerStep(node: string, inbox: string): RunState {
  const { log, state } = runningAgent(node);
  const send = prepareSend(state, inbox, userText("hi"));
  commitPrepared(log, state, send);
  commitPrepared(log, state, prepareNodeStep(state, node, { kind: "steer", inbox, from: [BigInt(send.expectedSequence)] }));
  return state;
}

test("a yield step is checked: its call, inbox, moved and label, on an agent with background_tools", () => {
  const { state } = runningAgent("chat");
  expect(() => prepareNodeStep(state, "chat", yieldStep({ handle: "r/other/1/0" }))).toThrow("a yield's handle must be a call of node 'chat'");
  expect(() => prepareNodeStep(state, "chat", yieldStep({ tool: "deploy" }))).toThrow(
    "a yield's tool 'deploy' isn't the tool its call names, 'build'",
  );
  expect(() => prepareNodeStep(state, "chat", yieldStep({ inbox: "q" }))).toThrow("a yield's inbox 'q' is no inbox the START declares");
  expect(() => prepareNodeStep(stateWithSteerStep("chat", "m"), "chat", yieldStep({ inbox: "n" }))).toThrow(
    "node 'chat' reads steer inbox 'm', not 'n'",
  );
  expect(() => prepareNodeStep(state, "chat", yieldStep({ moved: "later" }))).toThrow(RangeError);
  expect(() => prepareNodeStep(state, "chat", { ...yieldStep(), is_error: true })).toThrow("a yield is no error");
  expect(() => prepareNodeStep(runningAgent("chat", { backgroundTools: false }).state, "chat", yieldStep())).toThrow(
    "node 'chat' doesn't run tools in the background",
  );
  applyBackgroundRecord(state.background, { seq: 3, record: yieldRecord("chat", { handle: OTHER, label: "build 1" }) });
  expect(() => prepareNodeStep(state, "chat", yieldStep({ label: "build 1" }))).toThrow("label `build 1` is already used in this run");
  expect(prepareNodeStep(state, "chat", yieldStep({ label: "build 2" }))).toBeInstanceOf(PreparedTransition);
});

test("a yield's inbox is the run's own: a top-level inbox that holds messages, the one the node's yields name", () => {
  const { state } = runningAgent("chat");
  // The top-level inbox decides, whatever type a def's input declares for it.
  expect(() => prepareNodeStep(state, "chat", yieldStep({ inbox: "s" }))).toThrow("a yield's inbox 's' can't hold a Message");
  applyBackgroundRecord(state.background, { seq: 3, record: yieldRecord("chat", { handle: OTHER, inbox: "n", label: "build 1" }) });
  expect(() => prepareNodeStep(state, "chat", yieldStep({ label: "build 2" }))).toThrow("node 'chat' reads steer inbox 'n', not 'm'");
  expect(() => prepareNodeStep(state, "chat", yieldStep({ handle: OTHER, inbox: "n", label: "build 2" }))).toThrow(
    "a yield's handle must be a call of node 'chat'",
  );
});

test("a yield's fields are checked, and it is no closer", () => {
  const { state } = runningAgent("chat");
  const refusals: [JsonObject, string][] = [
    [{ ...yieldStep(), background: { ...(yieldStep()["background"] as JsonObject), extra: 1 } }, "a yield's background holds exactly handle"],
    [yieldStep({ owner: "" }), "a yield's owner must be a non-empty string"],
    [{ ...yieldStep(), background: { ...(yieldStep()["background"] as JsonObject), cancelled: "no" } }, "a yield's cancelled must be a bool"],
    [{ ...yieldStep(), closed: "skipped" }, "a yield is no closer"],
    [{ ...yieldStep(), started_at: null }, "a yield's started_at must be a record time"],
  ];
  for (const [step, message] of refusals) expect(() => prepareNodeStep(state, "chat", step)).toThrow(message);
});

test("the fold and the reducer agree on a yield's shape: the fold skips each yield the reducer refuses", () => {
  const { state } = runningAgent("chat");
  const background = yieldStep()["background"] as JsonObject;
  const malformed: JsonObject[] = [
    { ...yieldStep(), background: { ...background, extra: 1 } },
    { ...yieldStep(), background: { ...background, cancelled: "no" } },
    { ...yieldStep(), is_error: true },
    { ...yieldStep(), closed: "skipped" },
    { ...yieldStep(), started_at: null },
    yieldStep({ label: "" }),
    yieldStep({ owner: "" }),
    yieldStep({ moved: "later" }),
  ];
  const folded = (step: JsonObject) => {
    const b = new BackgroundState();
    applyBackgroundRecord(b, { seq: 3, record: new NodeStepRecord("chat", 2, step) });
    return b.calls.size;
  };
  for (const step of malformed) {
    expect(() => prepareNodeStep(state, "chat", step)).toThrow(RangeError);
    expect(folded(step)).toBe(0);
  }
  expect(prepareNodeStep(state, "chat", yieldStep())).toBeInstanceOf(PreparedTransition);
  expect(folded(yieldStep())).toBe(1);
});

test("a committed yield opens its handle, and a second yield for it is refused", () => {
  const { log, state } = runningAgent("chat");
  commitPrepared(log, state, prepareNodeStep(state, "chat", yieldStep()));
  expect(openOnInbox(state.background, "m").map((call) => call.handle)).toEqual([H]);
  expect(() => prepareNodeStep(state, "chat", yieldStep({ label: "build 2" }))).toThrow(`call '${H}' already moved to the background`);
});

/** After `chat`, a code node that throws. */
const FAILING = withChat(
  "failing",
  "",
  `  boom:
    kind: code
    depends_on: [chat]
    code: throw new Error("boom")
`,
  "${chat.output}",
);

/** The seq of the first record of `log` that `test` matches. */
function seqOf(log: string, test: (envelope: RecordEnvelope) => boolean): number {
  return readRunLog(log).find(test)!.seq;
}

test("END's success with another node waiting ends nothing; the last node's success ends the run", async () => {
  const { flow, log, result } = await ranToEnd(BRANCH);
  expect(result.status).toBe("succeeded");
  yieldIntoLog(log, CALL, { inbox: "m", label: "build 1" });
  const records = readRunLog(log);
  const endSeq = records.find((e) => e.kind === "node_succeeded" && e.payload["node_id"] === "__end__")!.seq;
  const last = records.at(-1)!;
  expect(last).toMatchObject({ kind: "node_succeeded", payload: { node_id: "side" } });
  expect(endSeq).toBeLessThan(last.seq);
  expect(replayLog(log, flow, { through: endSeq }).background.calls.get(CALL)!.state).toBe("open");
  expect(replayLog(log, flow).background.calls.get(CALL)).toMatchObject({
    state: "settled",
    outcome: "cancelled",
    delivered: "none",
    settledAt: last.seq,
  });
});

test("a route that proves END unreachable ends the run and settles its open calls", async () => {
  const { flow, log, result } = await ranToEnd(requiredEndFlow(await loadFlow(UNREACHABLE)), { inputs: { score: 0.0 } });
  expect(result.failure?.code).toBe("graph.terminal_unreachable");
  yieldIntoLog(log, CALL, { inbox: "m", label: "build 1" });
  const routed = readRunLog(log).at(-1)!;
  expect(routed.kind).toBe("node_routed");
  expect(replayLog(log, flow).background.calls.get(CALL)).toMatchObject({ outcome: "cancelled", settledAt: routed.seq });
});

test("a cancel and a top-level node failure end the run too", async () => {
  const cancelled = await ranToEnd(BRANCH, { waiting: (log, env) => cancel(log, { env }) });
  yieldIntoLog(cancelled.log, CALL, { inbox: "m", label: "build 1" });
  const cancelSeq = seqOf(cancelled.log, (e) => e.kind === "run_cancelled");
  expect(replayLog(cancelled.log, cancelled.flow, { through: cancelSeq - 1 }).background.calls.get(CALL)!.state).toBe("open");
  expect(replayLog(cancelled.log, cancelled.flow).background.calls.get(CALL)).toMatchObject({ outcome: "cancelled", settledAt: cancelSeq });

  const failed = await ranToEnd(FAILING);
  expect(failed.result.status).toBe("failed");
  yieldIntoLog(failed.log, CALL, { inbox: "m", label: "build 1" });
  const failSeq = seqOf(failed.log, (e) => e.kind === "node_failed");
  expect(replayLog(failed.log, failed.flow, { through: failSeq - 1 }).background.calls.get(CALL)!.state).toBe("open");
  expect(replayLog(failed.log, failed.flow).background.calls.get(CALL)).toMatchObject({ outcome: "cancelled", settledAt: failSeq });
});

/** A def whose agent reads its `Inbox(Any)` input as its steer inbox, called with the run's `Inbox(str)`. */
const THROUGH_A_DEF = `
id: through-a-def
name: through_a_def
llm_config: {provider: openai, model: test-model}
input:
  m: !Inbox(str)
defs:
  turn:
    input:
      m: !Inbox(Any)
    nodes:
      chat:
        kind: agent
        prompt: build it
        tools: [build]
        steer_inbox: \${input.m}
        background_tools: true
        output: !str
    output: \${chat.output}
nodes:
  step:
    kind: call
    call: turn
    input:
      m: \${input.m}
output: \${step.output}
`;

test("a yield is checked against the run's own inbox, whatever type a def's input gives it", async () => {
  const { flow, log, result } = await ranToEnd(THROUGH_A_DEF);
  expect(result.status).toBe("succeeded");
  yieldIntoLog(log, "r/step/chat/1/0", { inbox: "m", label: "build 1" });
  expect(() => replayLog(log, flow)).toThrow("a yield's inbox 'm' can't hold a Message");
});
