/**
 * The run's map of background calls: a yield opens its handle, an end note or the run's end
 * settles it, the map's JSON form, and the checks the run makes of a yield step and of a send that
 * speaks for a call before it records them.
 */

import { expect, test } from "bun:test";

import { buildGrow } from "../../src/compile/expand.ts";
import { copyGraph } from "../../src/compile/model.ts";
import { loadFlow } from "../../src/compose/loader.ts";
import { Parameter, ValueContract } from "../../src/nodes/contracts.ts";
import { virtualScheduler, withWarnings } from "../../src/platform.ts";
import { cancel } from "../../src/run.ts";
import {
  applyBackgroundRecord,
  BackgroundState,
  cancelledSince,
  openOnInbox,
  openOnInboxAt,
  settleAtEnd,
} from "../../src/runtime/background.ts";
import { type BackgroundDeliver, BackgroundOwners } from "../../src/runtime/background_owner.ts";
import { type DeliveryOp, prepareDelivery } from "../../src/runtime/engine.ts";
import {
  BackgroundAttachedRecord,
  BackgroundCancelledRecord,
  type BackgroundSend,
  BackgroundSettledRecord,
  decodeRecord,
  encodeRecord,
  InterruptedRecord,
  NodeRoutedRecord,
  NodeStepRecord,
  NodeSucceededRecord,
  PoolCommitRecord,
  readRunLog,
  RecordEnvelope,
  SCHEMA_VERSION,
} from "../../src/runtime/log.ts";
import { emptyRunScan, foldRunScan } from "../../src/runtime/run_index.ts";
import {
  commitPrepared,
  DeliveryRefused,
  inboxHoldsMessages,
  prepareBackgroundAttached,
  prepareNodeStarted,
  prepareNodeStep,
  prepareRecord,
  prepareRunCancelled,
  prepareRunStarted,
  prepareSend,
  PreparedTransition,
  replayRecords,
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
    background: { handle: H, inbox: "m", tool: "build", label: "build 1", owner: "o1", moved: "window", attempt: 1n, cancelled: false, ...fields },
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
  const damaged = (change: Record<string, unknown>, handle = H) => ({ calls: [[handle, { ...call, ...change }]], interruptCancels: [], nodeCancels: [], interrupted: [] });
  expect(() => BackgroundState.fromJSON(damaged({}, "other"))).toThrow("background JSON calls 'other' holds handle");
  expect(() => BackgroundState.fromJSON(damaged({ moved: "later" }))).toThrow(RangeError);
  expect(() => BackgroundState.fromJSON(damaged({ yieldSeq: 1.5 }))).toThrow(RangeError);
  expect(() => BackgroundState.fromJSON(damaged({ outcome: "done" }))).toThrow("an open call has no outcome");
  expect(() => BackgroundState.fromJSON({ calls: [], interruptCancels: [], nodeCancels: [], interrupted: [], more: [] })).toThrow(RangeError);
  expect(() => BackgroundState.fromJSON({ calls: [], interruptCancels: [], nodeCancels: [] })).toThrow(RangeError);
  expect(() => BackgroundState.fromJSON({ calls: [], interruptCancels: [], nodeCancels: [], interrupted: [["chat", 1]] })).toThrow(
    "must be [node, inbox] pairs",
  );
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

/**
 * A run whose agent `node` is running, its latest reply (its step 1) calling `build` once as `c1`
 * with `args`; `defaults` are its recorded settings.
 */
function runningAgent(node: string, options: { backgroundTools?: boolean; defaults?: Record<string, bigint>; args?: JsonObject } = {}) {
  const flow = paramFlow(INBOXES, new BackgroundNode(node, options.backgroundTools ?? true));
  const run = started(flow, { fingerprint: FINGERPRINT, defaults: options.defaults ?? {} });
  const { log, state } = run;
  commitPrepared(log, state, prepareNodeStarted(state, node));
  const reply = { role: "assistant", parts: [{ type: "tool_call", id: "c1", name: "build", arguments: options.args ?? {} }] };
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

/** `runningAgent("chat")`'s run, its call `build` moved to the background: `H` is open on inbox `m`. */
function withOpenHandle(defaults: Record<string, bigint> = {}) {
  const run = runningAgent("chat", { defaults });
  commitPrepared(run.log, run.state, prepareNodeStep(run.state, "chat", yieldStep()));
  return run;
}

/** An end note of `build 1`, and who sends it. */
const NOTE = { role: "user", author: "build 1", parts: [{ type: "text", text: "build 1 ended: done." }] };
const BY = { kind: "tool", name: "build", run: RUN_ID, node: "chat" } as const;
const END_KEY = `background:${H}:end`;

/** The result the send at `seq` of `log` holds for its background call. */
function resultAt(log: string, seq: number): string | undefined {
  const { background } = readRunLog(log).find((envelope) => envelope.seq === seq)!.record as PoolCommitRecord;
  return background !== null && "result" in background ? background.result : undefined;
}

/** What `prepare` throws; fails when it returns. */
function thrown(prepare: () => unknown): unknown {
  try {
    prepare();
  } catch (error) {
    return error;
  }
  throw new Error("expected a throw");
}

test("an end-note send settles its handle, its result kept in the send, and a second is refused settled", () => {
  const { log, state } = withOpenHandle();
  const end: BackgroundSend = { handle: H, outcome: "done", result: "ok" };
  const send = prepareSend(state, "m", NOTE, END_KEY, BY, end) as PreparedTransition;
  commitPrepared(log, state, send);
  expect(state.background.calls.get(H)).toMatchObject({ state: "settled", outcome: "done", delivered: "note", settledAt: send.expectedSequence });
  expect(resultAt(log.path, send.expectedSequence)).toBe("ok");
  // The run keeps a digest of the send's background to know a repeat, never a copy of the result.
  expect(state.sendKeys.get(END_KEY)!.background).toMatch(/^[0-9a-f]{64}$/);
  // A repeat of the same send is the first one; a host's send under its key is none.
  expect(prepareSend(state, "m", NOTE, END_KEY, BY, end)).toEqual({ repeatOf: send.expectedSequence });
  const host = thrown(() => prepareSend(state, "m", NOTE, END_KEY, BY)) as DeliveryRefused;
  expect([host.reason, host.message]).toEqual([
    "key_reused",
    `send key '${END_KEY}' was used by send ${send.expectedSequence} with a different background`,
  ]);
  // Another settling send is refused.
  expect((thrown(() => prepareSend(state, "m", NOTE, `${END_KEY}2`, BY, end)) as DeliveryRefused).reason).toBe("settled");
  expect((thrown(() => prepareSend(state, "m", NOTE, `${END_KEY}2`, BY, { handle: H, lost: true })) as DeliveryRefused).reason).toBe(
    "settled",
  );
  const unknown = thrown(() => prepareSend(state, "m", NOTE, `background:${OTHER}:end`, BY, { ...end, handle: OTHER }));
  expect([unknown instanceof DeliveryRefused, (unknown as DeliveryRefused).reason]).toEqual([true, "unknown_call"]);
  // A replay settles it the same way, and refuses a second settle as a damaged log.
  const records = readRunLog(log.path);
  const replayed = replayRecords(new RunState(state.flow), records, { growBuilder: buildGrow });
  expect(replayed.background.calls.get(H)).toEqual(state.background.calls.get(H)!);
  const second = new PoolCommitRecord("__start__", "__start__.m", (records.at(-1)!.record as PoolCommitRecord).value!, {
    sendKey: `${END_KEY}2`,
    by: BY,
    background: end,
  });
  expect(() => prepareRecord(replayed, second)).toThrow(`background call '${H}' already settled`);
  // A scan folds the same settle, and its stored form reads back.
  const scan = emptyRunScan();
  for (const envelope of records) foldRunScan(scan, envelope);
  expect(scan.background.calls.get(H)).toEqual(state.background.calls.get(H)!);
  expect(BackgroundState.fromJSON(JSON.parse(JSON.stringify(scan.background)))).toEqual(scan.background);
});

/** The delivery of a `background_settled` for `handle`: it ended `done` with `result`, which went out as `delivered` says. */
const settleOp = (handle: string, delivered: "held" | "refused" | "none", result: string | null = "ok"): DeliveryOp =>
  ({ kind: "background_settled", handle, outcome: "done", delivered, result });

test("background_settled settles an open call as it says, keeps its result, and is refused for a settled or unknown one", () => {
  const record = new BackgroundSettledRecord({ handle: H, outcome: "done", delivered: "refused", result: "ok" });
  const envelope = new RecordEnvelope(SCHEMA_VERSION, "run", 14, record);
  expect(decodeRecord(encodeRecord(envelope))).toEqual(envelope);
  expect(() => new BackgroundSettledRecord({ handle: H, outcome: "done", delivered: "note" as never, result: null })).toThrow(RangeError);
  expect(() => new BackgroundSettledRecord({ handle: H, outcome: "cancelled" as never, delivered: "held", result: null })).toThrow(RangeError);
  const { log, state } = withOpenHandle();
  const settle = prepareDelivery(state, settleOp(H, "held")) as PreparedTransition;
  commitPrepared(log, state, settle);
  expect(state.background.calls.get(H)).toMatchObject({ state: "settled", outcome: "done", delivered: "held", settledAt: settle.expectedSequence });
  expect((readRunLog(log.path).at(-1)!.record as BackgroundSettledRecord).result).toBe("ok");
  // Only a refused one of its own outcome, which drops what it owes, comes after it.
  expect((thrown(() => prepareDelivery(state, settleOp(H, "none"))) as DeliveryRefused).reason).toBe("settled");
  expect((thrown(() => prepareDelivery(state, settleOp(OTHER, "refused"))) as DeliveryRefused).reason).toBe("unknown_call");
  // A replay settles it the same way, and refuses a second settle as a damaged log; a scan folds it too.
  const records = readRunLog(log.path);
  const replayed = replayRecords(new RunState(state.flow), records, { growBuilder: buildGrow });
  expect(replayed.background.calls.get(H)).toEqual(state.background.calls.get(H)!);
  const held = new BackgroundSettledRecord({ handle: H, outcome: "done", delivered: "held", result: "ok" });
  expect(() => prepareRecord(replayed, held)).toThrow(`background call '${H}' already settled`);
  const scan = emptyRunScan();
  for (const each of records) foldRunScan(scan, each);
  expect(scan.background.calls.get(H)).toEqual(state.background.calls.get(H)!);
  // A result past the run's limit is refused, as an end note's is.
  const big = withOpenHandle();
  expect((thrown(() => prepareDelivery(big.state, settleOp(H, "refused", "x".repeat(2 * 1024 * 1024)))) as DeliveryRefused).reason).toBe("too_large");
});

/** A map whose calls `handles` are open on inbox `m`, yielded at seqs 9, 10, …, each signed `build <k>`. */
function mapWithOpen(...handles: string[]): BackgroundState {
  const b = new BackgroundState();
  handles.forEach((handle, index) => {
    applyBackgroundRecord(b, { seq: 9 + index, record: yieldRecord("chat", { handle, label: `build ${index + 1}` }) });
  });
  return b;
}

test("background_attached moves an open handle to a new owner and attempt; the run refuses one for a settled call", () => {
  const record = new BackgroundAttachedRecord({ handle: H, owner: "o2", attempt: 2 });
  const envelope = new RecordEnvelope(SCHEMA_VERSION, "run", 30, record);
  expect(decodeRecord(encodeRecord(envelope))).toEqual(envelope);
  expect(() => new BackgroundAttachedRecord({ handle: H, owner: "o2", attempt: 1 })).toThrow("a re-attach's attempt must be an int of at least 2");
  const b = mapWithOpen(H);
  expect(b.calls.get(H)).toMatchObject({ owner: "o1", attempt: 1 });
  applyBackgroundRecord(b, { seq: 30, record });
  expect(b.calls.get(H)).toMatchObject({ state: "open", owner: "o2", attempt: 2 });
  expect(BackgroundState.fromJSON(JSON.parse(JSON.stringify(b)))).toEqual(b);
  // Through the reducer, which a replay and a scan agree with.
  const { log, state } = runningAgent("chat");
  commitPrepared(log, state, prepareNodeStep(state, "chat", yieldStep()));
  expect(() => prepareBackgroundAttached(state, { handle: H, owner: "o2", attempt: 3 })).toThrow(`background call '${H}' is at attempt 1, not 2`);
  commitPrepared(log, state, prepareBackgroundAttached(state, { handle: H, owner: "o2", attempt: 2 }));
  expect(state.background.calls.get(H)).toMatchObject({ owner: "o2", attempt: 2 });
  const records = readRunLog(log.path);
  expect(replayRecords(new RunState(state.flow), records, { growBuilder: buildGrow }).background).toEqual(state.background);
  commitPrepared(log, state, prepareSend(state, "m", NOTE, END_KEY, BY, { handle: H, outcome: "done", result: "ok" }) as PreparedTransition);
  const refused = thrown(() => prepareBackgroundAttached(state, { handle: H, owner: "o3", attempt: 3 })) as DeliveryRefused;
  expect([refused.reason, refused.message]).toEqual(["settled", `background call '${H}' already settled`]);
  expect((thrown(() => prepareBackgroundAttached(state, { handle: OTHER, owner: "o3", attempt: 2 })) as DeliveryRefused).reason).toBe("unknown_call");
});

test("a lost note settles its call lost; a refused settle drops what a settled call owes, and a closed inbox can't hold one", () => {
  const { log, state } = runningAgent("chat");
  commitPrepared(log, state, prepareNodeStep(state, "chat", yieldStep()));
  const lost = prepareSend(state, "m", NOTE, `background:${H}:lost`, BY, { handle: H, lost: true }) as PreparedTransition;
  commitPrepared(log, state, lost);
  expect(state.background.calls.get(H)).toMatchObject({ state: "settled", outcome: "lost", delivered: "note", settledAt: lost.expectedSequence });
  // A held end owes its note; a refused settle of its own outcome drops it, once.
  const held = withOpenHandle();
  commitPrepared(held.log, held.state, prepareDelivery(held.state, settleOp(H, "held")) as PreparedTransition);
  const call = held.state.background.calls.get(H)!;
  expect(call.owed).toHaveLength(1);
  const other = thrown(() => prepareDelivery(held.state, { kind: "background_settled", handle: H, outcome: "failed", delivered: "refused", result: null })) as DeliveryRefused;
  expect(other.reason).toBe("settled");
  commitPrepared(held.log, held.state, prepareDelivery(held.state, settleOp(H, "refused", null)) as PreparedTransition);
  expect(call).toMatchObject({ outcome: "done", delivered: "refused", owed: [] });
  expect((thrown(() => prepareDelivery(held.state, settleOp(H, "refused", null))) as DeliveryRefused).reason).toBe("settled");
  // A closed inbox can't hold a note.
  const closed = withOpenHandle();
  commitPrepared(closed.log, closed.state, prepareDelivery(closed.state, { kind: "close", inbox: "m" }) as PreparedTransition);
  expect((thrown(() => prepareDelivery(closed.state, settleOp(H, "held"))) as DeliveryRefused).reason).toBe("inbox_closed");
  const records = readRunLog(held.log.path);
  const scan = emptyRunScan();
  for (const envelope of records) foldRunScan(scan, envelope);
  expect(scan.background).toEqual(held.state.background);
});

test("background_cancelled settles each call it names in one record; an interrupt's is kept as its inbox's cancel", () => {
  const record = new BackgroundCancelledRecord({ inbox: "m", handles: [H, OTHER], by: null, why: "host" });
  const envelope = new RecordEnvelope(SCHEMA_VERSION, "run", 15, record);
  expect(decodeRecord(encodeRecord(envelope))).toEqual(envelope);
  expect(() => new BackgroundCancelledRecord({ inbox: null, handles: [H], why: "host" })).toThrow("only a stop's cancel names no inbox");
  expect(() => new BackgroundCancelledRecord({ inbox: "m", handles: [H], why: "stop" })).toThrow("a stop's cancel names no inbox");
  expect(() => new BackgroundCancelledRecord({ inbox: "m", handles: [], why: "host" })).toThrow("only an interrupt's cancel may name no handle");
  expect(() => new BackgroundCancelledRecord({ inbox: "m", handles: [OTHER, H], why: "host" })).toThrow("handles must be sorted");
  const b = mapWithOpen(H, OTHER);
  applyBackgroundRecord(b, { seq: 15, record });
  expect([H, OTHER].map((h) => [b.calls.get(h)!.outcome, b.calls.get(h)!.delivered, b.calls.get(h)!.settledAt])).toEqual([
    ["cancelled", "none", 15],
    ["cancelled", "none", 15],
  ]);
  // Only an interrupt's cancel counts for the calls its agents were moving, and it may name none.
  expect(cancelledSince(b, "m", "chat", 0)).toBe(false);
  applyBackgroundRecord(b, { seq: 16, record: new BackgroundCancelledRecord({ inbox: "m", handles: [], why: "interrupt" }) });
  expect([cancelledSince(b, "m", "chat", 15), cancelledSince(b, "m", "chat", 16), cancelledSince(b, "n", "chat", 0)]).toEqual([true, false, false]);
  expect(BackgroundState.fromJSON(JSON.parse(JSON.stringify(b)))).toEqual(b);
  expect(() => BackgroundState.fromJSON({ calls: [], interruptCancels: [["m", "x"]], nodeCancels: [], interrupted: [] })).toThrow("must be [inbox, seq] pairs");
});

test("an interrupt record can cancel its inbox's background calls, and a false one is written as before", () => {
  const record = new InterruptedRecord("m", ["chat"], { cancelBackground: true });
  const line = encodeRecord(new RecordEnvelope(SCHEMA_VERSION, "run", 20, record));
  expect([decodeRecord(line).record, line.includes('"cancel_background":true')]).toEqual([record, true]);
  expect(encodeRecord(new RecordEnvelope(SCHEMA_VERSION, "run", 20, new InterruptedRecord("m", ["chat"])))).not.toContain("cancel_background");
  expect(() => decodeRecord(line.replace('"cancel_background":true', '"cancel_background":false'))).toThrow(
    "cancel_background must be true; an interrupt that cancels none leaves it out",
  );
  const b = mapWithOpen(H, OTHER);
  applyBackgroundRecord(b, { seq: 12, record: yieldRecord("chat", { handle: `${RUN_ID}/chat/9/1`, inbox: "n", label: "build 3" }) });
  applyBackgroundRecord(b, { seq: 20, record });
  expect([...b.calls.values()].map((call) => [call.inbox, call.outcome, call.settledAt])).toEqual([
    ["m", "cancelled", 20],
    ["m", "cancelled", 20],
    ["n", null, null],
  ]);
  // Only the moves of the agents it names are cancelled at their yield, until each settles.
  expect([cancelledSince(b, "m", "chat", 19), cancelledSince(b, "m", "other", 0), cancelledSince(b, "n", "other", 0)]).toEqual([true, false, false]);
  expect(BackgroundState.fromJSON(JSON.parse(JSON.stringify(b)))).toEqual(b);
  expect(() => BackgroundState.fromJSON({ calls: [], interruptCancels: [], nodeCancels: [["chat", "x"]], interrupted: [] })).toThrow("must be [node, seq] pairs");
  applyBackgroundRecord(b, { seq: 21, record: new NodeSucceededRecord("chat", 1) });
  expect(cancelledSince(b, "m", "chat", 19)).toBe(false);
  // It also reaches an agent an earlier interrupt of the inbox named, still stopping; a route or a
  // failure of its flow call's scope settles one.
  const later = mapWithOpen(H);
  for (const [seq, record] of [
    [10, new InterruptedRecord("m", ["a", "s/x"])],
    [11, new InterruptedRecord("n", ["c"])],
    [12, new NodeRoutedRecord("a", "next")],
    [20, new InterruptedRecord("m", ["b"], { cancelBackground: true })],
  ] as const) {
    applyBackgroundRecord(later, { seq, record });
  }
  expect([["b", 19], ["s/x", 19], ["a", 9], ["c", 9]].map(([node, at]) => cancelledSince(later, "m", node as string, at as number))).toEqual([
    true, true, false, false,
  ]);
  expect(BackgroundState.fromJSON(JSON.parse(JSON.stringify(later)))).toEqual(later);
  // An interrupt of an agent ends its flow calls' scopes: the nodes inside them settle.
  applyBackgroundRecord(later, { seq: 21, record: new InterruptedRecord("m", ["s"]) });
  expect([later.interrupted.has("s/x"), later.nodeCancels.has("s/x"), later.interrupted.get("s")]).toEqual([false, false, "m"]);
  // Naming no agent, it reaches the moves of its inbox's readers.
  const empty = mapWithOpen(H);
  applyBackgroundRecord(empty, { seq: 20, record: new InterruptedRecord("m", [], { cancelBackground: true }) });
  expect([cancelledSince(empty, "m", "chat", 19), cancelledSince(empty, "n", "chat", 19)]).toEqual([true, false]);
  // A plain interrupt cancels nothing: its calls in the background run on.
  const plain = mapWithOpen(H);
  applyBackgroundRecord(plain, { seq: 20, record: new InterruptedRecord("m", ["chat"]) });
  expect([plain.calls.get(H)!.state, cancelledSince(plain, "m", "chat", 0)]).toEqual(["open", false]);
});

test("a cancelled call keeps why it was cancelled: by whom, an interrupt, or the run's end", () => {
  const b = mapWithOpen(H, OTHER, `${RUN_ID}/chat/9/1`, `${RUN_ID}/chat/9/2`);
  applyBackgroundRecord(b, { seq: 20, record: new BackgroundCancelledRecord({ inbox: "m", handles: [H], why: "host" }) });
  applyBackgroundRecord(b, { seq: 21, record: new InterruptedRecord("m", ["chat"], { cancelBackground: false }) });
  applyBackgroundRecord(b, { seq: 22, record: new BackgroundCancelledRecord({ inbox: "m", handles: [OTHER], why: "model" }) });
  applyBackgroundRecord(b, { seq: 23, record: new InterruptedRecord("m", ["chat"], { cancelBackground: true }) });
  applyBackgroundRecord(b, { seq: 24, record: yieldRecord("chat", { handle: `${RUN_ID}/chat/9/3`, label: "build 9", cancelled: true }) });
  applyBackgroundRecord(b, { seq: 25, record: yieldRecord("chat", { handle: `${RUN_ID}/chat/9/4`, label: "build 10" }) });
  settleAtEnd(b, 26);
  expect([...b.calls.values()].map((call) => [call.settledAt, call.why])).toEqual([
    [20, "host"], [22, "model"], [23, "interrupt"], [23, "interrupt"], [24, "interrupt"], [26, "run_end"],
  ]);
  expect(BackgroundState.fromJSON(JSON.parse(JSON.stringify(b)))).toEqual(b);
  const open = mapWithOpen(H);
  expect(open.calls.get(H)!.why).toBeNull();
  const [[, call]] = (JSON.parse(JSON.stringify(open)) as { calls: [string, Record<string, unknown>][] }).calls as [[string, Record<string, unknown>]];
  expect(() => BackgroundState.fromJSON({ calls: [[H, { ...call, why: "host" }]], interruptCancels: [], nodeCancels: [], interrupted: [] })).toThrow("only a cancelled call has a why");
  expect(() => BackgroundState.fromJSON({ calls: [[H, { ...call, why: "later" }]], interruptCancels: [], nodeCancels: [], interrupted: [] })).toThrow(RangeError);
});

test("a cancel delivery names open calls of its inbox, leaves settled ones out, and a replay refuses one that names a settled call", () => {
  const { log, state } = withOpenHandle();
  const cancel = (inbox: string, handles: string[] | null) => prepareDelivery(state, { kind: "background_cancel", inbox, handles, why: "host" });
  expect((thrown(() => cancel("m", [OTHER])) as DeliveryRefused).reason).toBe("unknown_call");
  expect((thrown(() => cancel("n", [H])) as DeliveryRefused).reason).toBe("unknown_call");
  expect((thrown(() => cancel("q", null)) as DeliveryRefused).reason).toBe("unknown_inbox");
  expect(cancel("n", null)).toBeNull();
  const prepared = cancel("m", null) as PreparedTransition;
  commitPrepared(log, state, prepared);
  expect(state.background.calls.get(H)).toMatchObject({ state: "settled", outcome: "cancelled", delivered: "none", settledAt: prepared.expectedSequence });
  expect([cancel("m", [H]), cancel("m", null)]).toEqual([null, null]);
  const records = readRunLog(log.path);
  const replayed = replayRecords(new RunState(state.flow), records, { growBuilder: buildGrow });
  expect(replayed.background).toEqual(state.background);
  expect(() => prepareRecord(replayed, records.at(-1)!.record)).toThrow(`background call '${H}' already settled`);
  const scan = emptyRunScan();
  for (const envelope of records) foldRunScan(scan, envelope);
  expect(scan.background).toEqual(state.background);
  const stop = (handle: string) => new BackgroundCancelledRecord({ inbox: null, handles: [handle], why: "stop" });
  expect(() => prepareRecord(replayed, stop(OTHER))).toThrow(new RangeError(`the run has no background call '${OTHER}'`));
  const elsewhere = new BackgroundCancelledRecord({ inbox: "n", handles: [H], why: "host" });
  expect(() => prepareRecord(replayed, elsewhere)).toThrow(new RangeError(`the run has no background call '${H}' of inbox 'n'`));
});

test("a cancelled call owes no note: its cancel clears what it owed, its tool's withdraw owes nothing more, and a send again is refused", () => {
  const { log, state } = withOpenHandle();
  const note = (n: number) => prepareSend(state, "m", NOTE, `background:${H}:${n}`, BY, { handle: H, note: n }) as PreparedTransition;
  const commit = (prepared: PreparedTransition | null) => (commitPrepared(log, state, prepared!), prepared!.expectedSequence);
  const withdrawn = (seq: number) => commit(prepareDelivery(state, { kind: "withdraw", inbox: "m", events: [seq], by: BY }) as PreparedTransition);
  const first = commit(note(1));
  withdrawn(first);
  expect(state.background.calls.get(H)!.owed).toEqual([first]);
  const second = commit(note(2));
  commit(prepareDelivery(state, { kind: "background_cancel", inbox: "m", why: "host" }) as PreparedTransition);
  expect(state.background.calls.get(H)).toMatchObject({ outcome: "cancelled", owed: [] });
  withdrawn(second);
  expect(state.background.calls.get(H)!.owed).toEqual([]);
  for (const seq of [first, second]) {
    const again = thrown(() => prepareSend(state, "m", NOTE, `background:${H}:end:again:${seq}`, BY, { handle: H, again: seq })) as DeliveryRefused;
    expect([again.reason, again.message]).toEqual(["settled", `background call '${H}' was cancelled`]);
  }
  const replayed = replayRecords(new RunState(state.flow), readRunLog(log.path), { growBuilder: buildGrow });
  expect(replayed.background).toEqual(state.background);
});

test("a held end is owed under its settle's seq; a note sent again is taken only for what the call owes, and pays it", () => {
  const { log, state } = withOpenHandle();
  const settle = prepareDelivery(state, settleOp(H, "held")) as PreparedTransition;
  commitPrepared(log, state, settle);
  const at = settle.expectedSequence;
  expect(state.background.calls.get(H)!.owed).toEqual([at]);
  const again = (seq: number) => prepareSend(state, "m", NOTE, `background:${H}:end:again:${seq}`, BY, { handle: H, again: seq });
  const unowed = thrown(() => again(at + 1)) as DeliveryRefused;
  expect([unowed.reason, unowed.message]).toEqual(["settled", `background call '${H}' owes no note ${at + 1}`]);
  const sent = again(at) as PreparedTransition;
  commitPrepared(log, state, sent);
  expect(state.background.calls.get(H)).toMatchObject({ state: "settled", delivered: "held", owed: [], sent: [sent.expectedSequence] });
  expect(again(at)).toEqual({ repeatOf: sent.expectedSequence });
  expect(replayRecords(new RunState(state.flow), readRunLog(log.path), { growBuilder: buildGrow }).background).toEqual(state.background);
});

test("a send settles only an open call of its own inbox, within the run's limits, and the run's end still wins", () => {
  const { log, state } = withOpenHandle();
  const end: BackgroundSend = { handle: H, outcome: "done", result: "ok" };
  const elsewhere = thrown(() => prepareSend(state, "n", NOTE, END_KEY, BY, end)) as DeliveryRefused;
  expect([elsewhere.reason, elsewhere.message]).toEqual(["unknown_call", `background call '${H}' isn't a call of inbox 'n'`]);
  const huge = thrown(() => prepareSend(state, "m", NOTE, END_KEY, BY, { ...end, result: "x".repeat(2 * 1024 * 1024) })) as DeliveryRefused;
  expect(huge.reason).toBe("too_large");
  // A host's send that took the note's key first, with the same value and by, is no repeat of it.
  const host = prepareSend(state, "m", NOTE, END_KEY, BY) as PreparedTransition;
  commitPrepared(log, state, host);
  const reused = thrown(() => prepareSend(state, "m", NOTE, END_KEY, BY, end)) as DeliveryRefused;
  expect([reused.reason, reused.message]).toEqual([
    "key_reused",
    `send key '${END_KEY}' was used by send ${host.expectedSequence} with a different background`,
  ]);
  expect(state.background.calls.get(H)!.state).toBe("open");
  const cancelled = withOpenHandle();
  commitPrepared(cancelled.log, cancelled.state, prepareRunCancelled(cancelled.state));
  expect((thrown(() => prepareSend(cancelled.state, "m", NOTE, END_KEY, BY, end)) as DeliveryRefused).reason).toBe("ended");
});

test("an owner's end note, cut to fit the run's recorded limit, settles its call", async () => {
  const { log, state } = withOpenHandle({ MAX_EVENT_BYTES: 2_000n });
  const deliver: BackgroundDeliver = async (_key, op) => {
    const prepared = prepareDelivery(state, op) as PreparedTransition;
    commitPrepared(log, state, prepared);
    return { seq: prepared.expectedSequence };
  };
  const { backgroundNoteChars: noteChars, maxEventBytes, backgroundMaxNotes: maxNotes } = state.runDefaults;
  const startedAt = state.background.calls.get(H)!.startedAt;
  const segment = { runId: RUN_ID, log: log.path, delivery: {}, scheduler: virtualScheduler(startedAt + 40_000), limits: { noteChars, maxEventBytes, maxNotes }, watchSeconds: 1 };
  const owner = new BackgroundOwners({ deliver, newOwnerId: () => "o1", timers: virtualScheduler(0) }).forLog(log.path, segment);
  const ended = Promise.resolve({ outcome: "done" as const, text: "é".repeat(5000), result: "é".repeat(5000) });
  owner.adopt({ handle: H, inbox: "m", tool: "build", label: "build 1", node: "chat", startedAt, timeLimitS: null, ended, progress: () => null, abort: () => {} });
  await owner.settledAll();
  const call = state.background.calls.get(H)!;
  expect(call).toMatchObject({ state: "settled", outcome: "done", delivered: "note" });
  expect(resultAt(log.path, call.settledAt!)!.length).toBeLessThan(5000);
  const note = state.inboxEvents.get(call.settledAt!)!.toObject() as { author: string; parts: { text: string }[] };
  expect(note.author).toBe("build 1");
  expect(note.parts[0]!.text).toStartWith(`build 1 (handle \`${H}\`) ended after 40 s: done.`);
});

test("a committed yield opens its handle, and a second yield for it is refused", () => {
  const { log, state } = runningAgent("chat");
  commitPrepared(log, state, prepareNodeStep(state, "chat", yieldStep()));
  expect(openOnInbox(state.background, "m").map((call) => call.handle)).toEqual([H]);
  expect(() => prepareNodeStep(state, "chat", yieldStep({ label: "build 2" }))).toThrow(`call '${H}' already moved to the background`);
});

test("the run's copy of a moved call keeps the model's arguments for a restart while it is open; the scan keeps none", () => {
  const args = { target: "a", wait: 0n };
  const { log, state } = runningAgent("chat", { args });
  commitPrepared(log, state, prepareNodeStep(state, "chat", yieldStep()));
  expect(state.reattach.get(H)).toEqual(args);
  const records = readRunLog(log.path);
  expect(replayRecords(new RunState(state.flow), records, { growBuilder: buildGrow }).reattach.get(H)).toEqual(args);
  // The run's calls and the scan's agree, and the scan stores none of it.
  const scan = emptyRunScan();
  for (const envelope of records) foldRunScan(scan, envelope);
  expect(scan.background).toEqual(state.background);
  expect(JSON.stringify(scan)).not.toContain('"target"');
  // Once the call settles, a re-attach needs nothing of it.
  commitPrepared(log, state, prepareSend(state, "m", NOTE, END_KEY, BY, { handle: H, outcome: "done", result: "ok" }) as PreparedTransition);
  expect(state.reattach.has(H)).toBe(false);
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
  // The agent's calls stay in the foreground, with a warning that its steer inbox can't hold a note.
  const warned: string[] = [];
  const { flow, log, result } = await withWarnings((message) => void warned.push(message), () => ranToEnd(THROUGH_A_DEF));
  expect(warned).toHaveLength(1);
  expect(result.status).toBe("succeeded");
  expect(inboxHoldsMessages(replayLog(log, flow), "m")).toBe(false);
  yieldIntoLog(log, "r/step/chat/1/0", { inbox: "m", label: "build 1" });
  expect(() => replayLog(log, flow)).toThrow("a yield's inbox 'm' can't hold a Message");
});

test("an Inbox(Message) or Inbox(Any) holds a background call's notes; an Inbox(str) or a missing one doesn't", async () => {
  for (const [type, holds] of [["Message", true], ["Any", true], ["str", false]] as const) {
    const take = 'heard: {kind: call, call: take, input: {from: "${input.m}", take: all}}';
    const flow = await loadFlow(`id: h\nname: h\ninput:\n  m: !Inbox(${type})\nnodes:\n  ${take}\noutput: \${heard.output}\n`);
    const state = new RunState(copyGraph(flow.compiled));
    expect([inboxHoldsMessages(state, "m"), inboxHoldsMessages(state, "other")]).toEqual([holds, false]);
  }
});

test("the calls open just before a seq: yielded before it, and settled after it or not at all", () => {
  const map = new BackgroundState();
  const call = (handle: string, yieldSeq: number, settledAt: number | null, inbox = "m") => {
    const settled = settledAt === null ? { state: "open", outcome: null, delivered: null } : { state: "settled", outcome: "done", delivered: "note" };
    const facts = { handle, inbox, tool: "build", label: handle, node: "chat", owner: "o1", startedAt: 0, yieldSeq, moved: "window" };
    map.calls.set(handle, { ...facts, ...settled, settledAt } as never);
  };
  call("before, still open", 3, null);
  call("before, settled after", 4, 12);
  call("settled before", 5, 8);
  call("after", 11, null);
  call("another inbox", 3, null, "q");
  expect(openOnInboxAt(map, "m", 10).map((each) => each.handle)).toEqual(["before, still open", "before, settled after"]);
  expect(openOnInbox(map, "m").map((each) => each.handle)).toEqual(["before, still open", "after"]);
});

/** A claimer's `tool_result` for its call `c2`, showing `shows`. */
const claimerStep = (shows: unknown, fields: JsonObject = {}): JsonObject =>
  ({ kind: "tool_result", call_id: "c2", started_at: FIXED_AT, output: "read: ok", is_error: false, shows, ...fields }) as JsonObject;

test("a claimer's result settles each call it shows shown; the run refuses one that is no open call of its inbox, or shows no end", () => {
  const { log, state } = withOpenHandle();
  const refusals: [JsonObject, string][] = [
    [claimerStep([{ handle: H, outcome: null }]), "a shown call has ended: its outcome can't be null"],
    [claimerStep([{ handle: H, outcome: "cancelled" }]), "a shown call's outcome must be one of done, failed, timed_out"],
    [claimerStep([]), "a tool_result's shows must be a non-empty list of {handle, outcome}"],
    [claimerStep([{ handle: H }]), "a tool_result's shows must be a non-empty list of {handle, outcome}"],
    [claimerStep([{ handle: H, outcome: "done" }, { handle: H, outcome: "done" }]), "a tool_result shows each call once"],
    [claimerStep([{ handle: H, outcome: "done" }], { is_error: true }), "only a call's own result shows a background call's end"],
    [claimerStep([{ handle: OTHER, outcome: "done" }]), `a tool_result shows background call '${OTHER}', which isn't open`],
  ];
  for (const [step, message] of refusals) expect(() => prepareNodeStep(state, "chat", step)).toThrow(message);
  applyBackgroundRecord(state.background, { seq: 3, record: yieldRecord("chat", { handle: OTHER, inbox: "n", label: "build 2" }) });
  expect(() => prepareNodeStep(state, "chat", claimerStep([{ handle: OTHER, outcome: "done" }]))).toThrow(
    `a tool_result shows background call '${OTHER}' of inbox 'n'; node 'chat' reads 'm'`,
  );
  state.background.calls.delete(OTHER);
  const shown = prepareNodeStep(state, "chat", claimerStep([{ handle: H, outcome: "done" }]));
  commitPrepared(log, state, shown);
  expect(state.background.calls.get(H)).toMatchObject({ state: "settled", outcome: "done", delivered: "shown", settledAt: shown.expectedSequence });
  // A replay and a scan settle it the same way, and the fold skips a shows the reducer refuses.
  const records = readRunLog(log.path);
  expect(replayRecords(new RunState(state.flow), records, { growBuilder: buildGrow }).background.calls.get(H)).toEqual(state.background.calls.get(H)!);
  const scan = emptyRunScan();
  for (const each of records) foldRunScan(scan, each);
  expect(scan.background.calls.get(H)).toEqual(state.background.calls.get(H)!);
  for (const [step] of refusals.slice(0, -1)) {
    const b = mapWithOpen(H);
    applyBackgroundRecord(b, { seq: 30, record: new NodeStepRecord("chat", 3, step) });
    expect(b.calls.get(H)!.state).toBe("open");
  }
});
