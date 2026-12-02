/**
 * The host call `interrupt(log, inbox)` on a run log, live through this process's engine or
 * offline under the log's lock, and the agents it cuts.
 */
import { afterAll, afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { loadFlow } from "../src/compose/loader.ts";
import { ModelCallFinished, NodeSucceeded, NodeWaiting, type RunEvent, type StreamChunk } from "../src/events.ts";
import { Finish, TextDelta } from "../src/llm/events.ts";
import { ScriptedModel } from "../src/llm/testing.ts";
import { FileLockError, lockFile, virtualScheduler } from "../src/platform.ts";
import {
  advance,
  close,
  complete,
  DeliveryRefused,
  disposeBackground,
  interrupt,
  pendingCalls,
  replayRunLog,
  RunBusyError,
  runFlow,
  send,
} from "../src/run.ts";
import { BackgroundCancelledRecord, decodeRecord, InterruptedRecord, JsonlRunLog, NodeStepRecord, readRunLog } from "../src/runtime/log.ts";
import { applyWaitsRecord, WaitsState } from "../src/runtime/waits.ts";
import { pending } from "../src/tools/context.ts";
import type { BackgroundCancelled } from "../src/tools/background.ts";
import { tool } from "../src/tools/function_tools.ts";
import { chatLoop, handleOf, slowTool, until } from "./helpers/background_flows.ts";
import { hostEnv } from "./helpers/mcp_helpers.ts";
import { callReply, crashAfter, rejected, serving, textReply, userText } from "./helpers/run_state_fixtures.ts";
import { outputTag } from "./helpers/output_tags.ts";

const dir = mkdtempSync(join(tmpdir(), "yian-interrupt-host-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
// No test leaves a background call running into the next.
afterEach(() => disposeBackground());

let logs = 0;
/** A fresh log path. */
const freshLog = () => join(dir, `run-${++logs}.jsonl`);

const CONFIG = { provider: "openai", model: "test-model" };
const env = hostEnv(dir);

/** One AGENT `reply` reading steer inbox `m`, granted `hold` and `lookup`, with output `output` (none when `null`). */
const replyFlow = (output: string | null = "Optional(str)", steerInbox = true) => `
id: interrupt_host
name: interrupt_host
llm_config: {provider: openai, model: test-model}
input:
  m: !Inbox(str)
nodes:
  reply:
    kind: agent
    prompt: go
    tools: [hold, lookup]
${steerInbox ? "    steer_inbox: \${input.m}\n" : ""}${output === null ? "" : `    output: ${outputTag(output)}\n`}${steerInbox ? "" : HEARD}output: \${reply.output}
`;

/** A take from `m`, so a flow whose agent reads no steer inbox still reads its inbox. */
const HEARD = `  heard:
    kind: call
    call: take
    input:
      from: \${input.m}
      take: all
`;

/** `hold` pends; `lookup` answers "found". */
const tools = () => ({
  hold: tool({ name: "hold", description: "Hold.", parameters: { type: "object", properties: {} }, execute: () => pending() }),
  lookup: tool({ name: "lookup", description: "Look up.", parameters: { type: "object", properties: {} }, execute: () => "found" }),
});

/** The kinds of the log's records, a step as its own `kind`. */
const kinds = (log: string) =>
  readFileSync(log, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => decodeRecord(line))
    .map(({ kind, record }) => (record instanceof NodeStepRecord ? String(record.step["kind"]) : kind));

/** The steps of node `node` in the log, in order. */
const stepsOf = (log: string, node: string) =>
  readRunLog(log).flatMap(({ record }) => (record instanceof NodeStepRecord && record.nodeId === node ? [record.step] : []));

/** A waiting run whose agent pends `hold`. */
async function waitingReply(model: ScriptedModel, output: string | null = "Optional(str)") {
  const log = freshLog();
  const flow = await loadFlow(replyFlow(output));
  const options = { env, log, tools: tools(), models: serving(model), runId: "r" };
  const result = await runFlow(flow, {}, options);
  expect(result.status, result.failure?.message).toBe("waiting");
  return { log, flow, options };
}

test("an idle interrupt of a waiting agent closes its call, returns it, and refuses a later complete", async () => {
  const model = new ScriptedModel([callReply(["hold", {}, "c1"])], CONFIG);
  const { log } = await waitingReply(model);
  const [call] = pendingCalls(log);
  const { seq, nodes, calls } = await interrupt(log, "m", { env });
  expect(seq).toBe(readRunLog(log).at(-1)!.seq);
  expect(nodes).toEqual(["reply"]);
  expect(calls).toEqual([call!]);
  expect(pendingCalls(log)).toEqual([]);
  const record = readRunLog(log).at(-1)!.record as InterruptedRecord;
  expect([record.inbox, [...record.nodes]]).toEqual(["m", ["reply"]]);
  const refused = (await rejected(complete(log, call!.callId, { output: "late" }, { env }))) as DeliveryRefused;
  expect(refused).toBeInstanceOf(DeliveryRefused);
  expect([refused.reason, refused.callState]).toEqual(["call_settled", "closed"]);
});

test("interrupt while idle at the take appends nothing", async () => {
  const log = freshLog();
  const flow = await loadFlow(replyFlow("Optional(str)", false));
  const model = new ScriptedModel([callReply(["hold", {}, "c1"])], CONFIG);
  await runFlow(flow, {}, { env, log, tools: tools(), models: serving(model), runId: "r" });
  const before = readFileSync(log);
  expect(await interrupt(log, "m", { env })).toEqual({ seq: null, nodes: [], calls: [], released: [] });
  expect(readFileSync(log).equals(before)).toBe(true);
});

test("interrupt refusals: unknown inbox; RunBusyError under another writer", async () => {
  const model = new ScriptedModel([callReply(["hold", {}, "c1"])], CONFIG);
  const { log } = await waitingReply(model);
  const unknown = (await rejected(interrupt(log, "nope", { env }))) as DeliveryRefused;
  expect([unknown.reason, unknown.message]).toEqual(["unknown_inbox", "the run has no inbox 'nope'"]);
  expect(await rejected(interrupt(log, 1 as never, { env }))).toBeInstanceOf(TypeError);
  const holder = lockFile(`${realpathSync(log)}.lock`);
  try {
    const busy = (await rejected(interrupt(log, "m", { env }))) as RunBusyError;
    expect([busy instanceof RunBusyError, busy.cause instanceof FileLockError]).toEqual([true, true]);
  } finally {
    holder.release();
  }
});

test("an interrupt of a closed inbox still cuts a waiting reader", async () => {
  const model = new ScriptedModel([callReply(["hold", {}, "c1"])], CONFIG);
  const { log } = await waitingReply(model);
  await close(log, "m", { env });
  expect((await interrupt(log, "m", { env })).calls.length).toBe(1);
  expect(kinds(log).at(-1)).toBe("interrupted");
});

test("a crashed run: an offline interrupt names the reader a crash left in flight, bound to the inbox", async () => {
  // The agent was mid-call when the run crashed: it is in flight, its wiring bound to the inbox.
  const flow = await loadFlow(replyFlow());
  const script = () => new ScriptedModel([callReply(["lookup", {}, "c1"]), textReply("done")], CONFIG);
  const whole = freshLog();
  await runFlow(flow, {}, { env, log: whole, tools: tools(), models: serving(script()), runId: "r" });
  const cut = kinds(whole).indexOf("model_call") + 1;
  const log = freshLog();
  await crashAfter(cut, () => runFlow(flow, {}, { env, log, tools: tools(), models: serving(script()), runId: "r" }));
  const before = readRunLog(log).length;
  expect(await interrupt(log, "m", { env })).toEqual({ seq: before, nodes: ["reply"], calls: [], released: [] });
  const appended = readRunLog(log).slice(before);
  expect(appended.map(({ record }) => record)).toEqual([new InterruptedRecord("m", ["reply"])]);
});

test("advance after an idle interrupt: the wake, the interrupted closer, the honor step; output null", async () => {
  const model = new ScriptedModel([callReply(["hold", {}, "c1"], ["lookup", {}, "c2"])], CONFIG);
  const { log, options } = await waitingReply(model);
  await interrupt(log, "m", { env });
  const done = await advance(options);
  expect(done.status, done.failure?.message).toBe("succeeded");
  expect(done.output).toBeNull();
  expect(kinds(log).slice(-9, -5)).toEqual(["node_woken", "tool_result", "interrupted", "pool_commit"]);
  const steps = stepsOf(log, "reply");
  expect(steps.at(-2)).toMatchObject({ call_id: "c1", closed: "interrupted", is_error: true });
  const record = readRunLog(log).find(({ record }) => record instanceof InterruptedRecord)!;
  expect(steps.at(-1)).toEqual({ kind: "interrupted", by: BigInt(record.seq) });
  // The model was asked once: the woken agent honored the interrupt instead of calling it again.
  expect(model.requests).toHaveLength(1);
});

test("an idle interrupt of a str agent fails it agent.interrupted on advance", async () => {
  const model = new ScriptedModel([callReply(["hold", {}, "c1"])], CONFIG);
  const { log, options } = await waitingReply(model, "str");
  await interrupt(log, "m", { env });
  const done = await advance(options);
  expect(done.status).toBe("failed");
  expect(done.failure?.code).toBe("agent.interrupted");
});

test("a live interrupt from onStream cuts the reply at the next chunk", async () => {
  const log = freshLog();
  const flow = await loadFlow(replyFlow());
  const model = new ScriptedModel([[new TextDelta(0, "hello"), new TextDelta(0, " big"), new TextDelta(0, " world"), new Finish({ reason: "stop" })]], CONFIG);
  const onStream = (chunk: StreamChunk) => void (chunk.chunk === " big" && interrupt(log, "m", { env }));
  const result = await runFlow(flow, {}, { env, log, tools: tools(), models: serving(model), runId: "r", onStream, numWorkers: 0 });
  expect(result.status, result.failure?.message).toBe("succeeded");
  expect(result.output).toBeNull();
  expect(stepsOf(log, "reply").map((step) => [step["kind"], step["finish"] ?? null])).toEqual([
    ["model_call", "interrupted"],
    ["interrupted", null],
  ]);
});

/** The `interrupted` flag of each `NodeSucceeded` the events hold, by node. */
const succeeded = (events: readonly RunEvent[]) =>
  Object.fromEntries(events.flatMap((event) => (event instanceof NodeSucceeded ? [[event.nodeId, event.interrupted]] : [])));

test("NodeSucceeded says interrupted: true for an interrupted Optional agent, live and on a resume past its honor step", async () => {
  const flow = await loadFlow(replyFlow());
  const script = () =>
    new ScriptedModel([[new TextDelta(0, "hello"), new TextDelta(0, " big"), new TextDelta(0, " world"), new Finish({ reason: "stop" })]], CONFIG);
  const whole = freshLog();
  const events: RunEvent[] = [];
  const cutAt = (log: string) => (chunk: StreamChunk) => void (chunk.chunk === " big" && interrupt(log, "m", { env }));
  const result = await runFlow(flow, {}, {
    env, log: whole, tools: tools(), models: serving(script()), runId: "r", numWorkers: 0, onStream: cutAt(whole), onEvent: (event) => void events.push(event),
  });
  expect(result.output).toBeNull();
  expect(succeeded(events)).toEqual({ __start__: false, reply: true, __end__: false });
  expect(events.find((event) => event instanceof NodeSucceeded && event.nodeId === "reply")!.toJSON()).toMatchObject({ interrupted: true });

  // Cut right after the honor step: the resumed agent replays to it and says the same.
  const log = freshLog();
  const honor = kinds(whole).indexOf("interrupted", kinds(whole).indexOf("model_call"));
  await crashAfter(honor, () =>
    runFlow(flow, {}, { env, log, tools: tools(), models: serving(script()), runId: "r", numWorkers: 0, onStream: cutAt(log) }),
  );
  const resumed: RunEvent[] = [];
  const done = await advance({ env, log, tools: tools(), models: serving(script()), onEvent: (event) => void resumed.push(event) });
  expect(done.status, done.failure?.message).toBe("succeeded");
  expect(succeeded(resumed)).toEqual({ reply: true, __end__: false });
});

test("an interrupt that lands after the final reply: the agent answers and NodeSucceeded says interrupted: false", async () => {
  const log = freshLog();
  const flow = await loadFlow(replyFlow());
  const model = new ScriptedModel([[new TextDelta(0, "hello"), new TextDelta(0, " world"), new Finish({ reason: "stop" })]], CONFIG);
  const events: RunEvent[] = [];
  const onEvent = (event: RunEvent) => {
    events.push(event);
    if (event instanceof ModelCallFinished) void interrupt(log, "m", { env });
  };
  const result = await runFlow(flow, {}, { env, log, tools: tools(), models: serving(model), runId: "r", numWorkers: 0, onEvent });
  expect(result.output).toBe("hello world");
  // The interrupt landed and named the agent, but the reply was whole: nothing was cut.
  expect(readRunLog(log).some(({ record }) => record instanceof InterruptedRecord)).toBe(true);
  expect(succeeded(events)["reply"]).toBe(false);
});

// --- The remembered Stop through the host calls ----------------------------------------------- //

/** The `nodes` of each `interrupted` record at `log`, in log order. */
const stopsAt = (log: string) => readRunLog(log).flatMap(({ record }) => (record instanceof InterruptedRecord ? [[...record.nodes]] : []));

/** The waits the records at `log` fold to. */
function foldedWaits(log: string): WaitsState {
  const w = new WaitsState();
  for (const envelope of readRunLog(log)) applyWaitsRecord(w, envelope);
  return w;
}

/** The step kinds node `node` recorded at `log`. */
const stepKinds = (log: string, node: string) => stepsOf(log, node).map((step) => String(step["kind"]));

/** `heard` takes one message from `m`; `gate`, a node beside it, holds the reply back; then `reply` reads steer inbox `m`. */
const gateFlow = (gate: string) => `
id: stop_gate
name: stop_gate
llm_config: {provider: openai, model: test-model}
input:
  m: !Inbox(str)
nodes:
  heard:
    kind: call
    call: take
    input:
      from: \${input.m}
      take: one
  gate:
${gate}
  reply:
    kind: agent
    prompt: "answer \${got}"
    steer_inbox: \${input.m}
    input:
      got: \${heard.output.events}
      gated: \${gate.output}
    output: !Optional(str)
output: \${reply.output}
`;

const ASK_GATE = `    kind: call
    call: ask
    input:
      prompt: approve?`;

const SLEEP_GATE = `    kind: call
    call: sleep
    input:
      for: 60s`;

/** `heard` takes one message from `m`, then `reply` reads steer inbox `m` and answers it. */
const TAKE_REPLY = gateFlow(`    kind: code
    code: return 1`);

/** A run of `text` waiting at its take, then `send` "hi" and an advance to the next wait. */
async function heardHi(text: string, model: ScriptedModel, extra: Record<string, unknown> = {}) {
  const log = freshLog();
  const flow = await loadFlow(text);
  const options = { env, log, models: serving(model), runId: "r", tools: { ask: () => pending() }, ...extra };
  expect((await runFlow(flow, {}, options)).status).toBe("waiting");
  await send(log, "m", "hi", { env });
  return { log, flow, options };
}

/** The reply was stopped by its own applied record: honored, no model call, null. */
function expectStoppedByApplied(log: string, output: unknown, model: ScriptedModel) {
  expect(output).toBeNull();
  expect(model.requests).toHaveLength(0);
  expect(stopsAt(log).at(-1)).toEqual(["reply"]);
  expect(stepKinds(log, "reply")).toEqual(["interrupted"]);
}

test("idle at the take: interrupt records nothing", async () => {
  const log = freshLog();
  const model = new ScriptedModel([], CONFIG);
  expect((await runFlow(await loadFlow(TAKE_REPLY), {}, { env, log, models: serving(model), runId: "r" })).status).toBe("waiting");
  const before = readFileSync(log);
  expect(await interrupt(log, "m", { env })).toEqual({ seq: null, nodes: [], calls: [], released: [] });
  expect(readFileSync(log).equals(before)).toBe(true);
});

test("a Stop during an approval ask stops the reply after it", async () => {
  const model = new ScriptedModel([], CONFIG);
  const { log, options } = await heardHi(gateFlow(ASK_GATE), model);
  expect((await advance(options)).status).toBe("waiting");
  const [ask] = pendingCalls(log);
  const stop = await interrupt(log, "m", { env });
  expect(stop).toEqual({ seq: readRunLog(log).at(-1)!.seq, nodes: [], calls: [], released: [] });
  await complete(log, ask!.callId, { output: "yes" }, { env });
  const done = await advance(options);
  expect(done.status, done.failure?.message).toBe("succeeded");
  expectStoppedByApplied(log, done.output, model);
  expect(stopsAt(log)).toEqual([[], ["reply"]]);
});

test("a Stop during a sleep stops the reply when the sleep ends", async () => {
  const start = Date.parse("2026-01-01T00:00:00Z");
  const model = new ScriptedModel([], CONFIG);
  const { log, options } = await heardHi(gateFlow(SLEEP_GATE), model, { scheduler: virtualScheduler(start) });
  expect((await advance(options)).status).not.toBe("succeeded");
  expect((await interrupt(log, "m", { env })).seq).not.toBeNull();
  const done = await advance({ ...options, scheduler: virtualScheduler(start + 61_000) });
  expect(done.status, done.failure?.message).toBe("succeeded");
  expectStoppedByApplied(log, done.output, model);
});

test("a Stop survives a host stop and a re-wait before it stopped anyone", async () => {
  const model = new ScriptedModel([], CONFIG);
  const { log, options } = await heardHi(gateFlow(ASK_GATE), model);
  expect((await advance(options)).status).toBe("waiting");
  const [ask] = pendingCalls(log);
  await interrupt(log, "m", { env });
  const stopped = new AbortController();
  stopped.abort(new Error("host stop"));
  await rejected(advance({ ...options, signal: stopped.signal }));
  expect((await advance(options)).status).toBe("waiting");
  expect(foldedWaits(log).stops.has("m")).toBe(true);
  await complete(log, ask!.callId, { output: "yes" }, { env });
  const done = await advance(options);
  expectStoppedByApplied(log, done.output, model);
});

test("a Stop after the send, before the take wakes, stops the reply, the send seen or not", async () => {
  const model = new ScriptedModel([], CONFIG);
  const { log, options } = await heardHi(TAKE_REPLY, model);
  const seen = readRunLog(log).at(-1)!.seq;
  expect(await interrupt(log, "m", { env, seen })).toEqual({ seq: seen + 1, nodes: [], calls: [], released: [], turnOver: false });
  const done = await advance(options);
  expect(done.status, done.failure?.message).toBe("succeeded");
  expectStoppedByApplied(log, done.output, model);
});

const EXAMPLES_DIR = fileURLToPath(new URL("../examples", import.meta.url));
/** `examples/chat.yaml`. */
const chatExample = () => loadFlow(readFileSync(join(EXAMPLES_DIR, "chat.yaml"), "utf8"), { searchPaths: [EXAMPLES_DIR] });
const CHUNKS = () => [new TextDelta(0, "one"), new TextDelta(0, " two"), new TextDelta(0, " three"), new Finish({ reason: "stop" })];

test("a message sent after a cut reply is taken at the next turn and answered in full", async () => {
  const log = freshLog();
  const flow = await chatExample();
  const model = new ScriptedModel([CHUNKS(), textReply("the second answer")], CONFIG);
  const options = { env, log, models: serving(model), runId: "r", numWorkers: 0, llmConfig: CONFIG };
  expect((await runFlow(flow, {}, options)).status).toBe("waiting");
  await send(log, "owner_messages", userText("first"), { env });
  const onStream = (chunk: StreamChunk) => void (chunk.chunk === " two" && interrupt(log, "owner_messages", { env }));
  const onEvent = (event: RunEvent) =>
    void (event instanceof NodeSucceeded && event.nodeId === "chat#0/answered/reply" && send(log, "owner_messages", userText("second"), { env }));
  expect((await advance({ ...options, onStream, onEvent })).status).toBe("waiting");
  expect(stopsAt(log)).toEqual([["chat#0/answered/reply"]]);
  expect(model.requests).toHaveLength(2);
  expect(stepKinds(log, "chat#1/answered/reply")).toEqual(["model_call"]);
  expect(foldedWaits(log).stops.size).toBe(0);
});

test("Esc after the reply finished records an empty Stop; the next take ends it", async () => {
  const log = freshLog();
  const flow = await chatExample();
  const model = new ScriptedModel([textReply("answer")], CONFIG);
  const options = { env, log, models: serving(model), runId: "r", numWorkers: 0, llmConfig: CONFIG };
  expect((await runFlow(flow, {}, options)).status).toBe("waiting");
  await send(log, "owner_messages", userText("first"), { env });
  let stop: Promise<{ seq: number | null }> | null = null;
  const onEvent = (event: RunEvent) => {
    if (event instanceof NodeSucceeded && event.nodeId === "chat#0/answered/reply") stop = interrupt(log, "owner_messages", { env });
  };
  expect((await advance({ ...options, onEvent })).status).toBe("waiting");
  expect((await stop!).seq).not.toBeNull();
  expect(stopsAt(log)).toEqual([[]]);
  expect(stepKinds(log, "chat#0/answered/reply")).toEqual(["model_call"]);
  expect(foldedWaits(log).stops.size).toBe(0);
});

/** `heard`, then `reply1` (a reader), then `approve` (an ask), then `reply2` (a reader). */
const TWO_REPLIES = `
id: two_replies
name: two_replies
llm_config: {provider: openai, model: test-model}
input:
  m: !Inbox(str)
nodes:
  heard:
    kind: call
    call: take
    input:
      from: \${input.m}
      take: one
  reply1:
    kind: agent
    prompt: "answer \${got}"
    steer_inbox: \${input.m}
    input:
      got: \${heard.output.events}
    output: !Optional(str)
  approve:
    kind: call
    call: ask
    input:
      prompt: 'approve? \${reply1.output :- "-"}'
  reply2:
    kind: agent
    prompt: "go on \${ok}"
    steer_inbox: \${input.m}
    input:
      ok: \${approve.output}
    output: !Optional(str)
output: \${reply2.output}
`;

test("a Stop that stopped an agent ends at the next wait: the reply after the approval answers in full", async () => {
  const model = new ScriptedModel([CHUNKS(), textReply("second reply")], CONFIG);
  const { log, options } = await heardHi(TWO_REPLIES, model, { numWorkers: 0 });
  const onStream = (chunk: StreamChunk) => void (chunk.nodeId === "reply1" && chunk.chunk === "one" && interrupt(log, "m", { env }));
  expect((await advance({ ...options, onStream })).status).toBe("waiting");
  expect(stopsAt(log)).toEqual([["reply1"]]);
  expect(foldedWaits(log).stops.size).toBe(0);
  await complete(log, pendingCalls(log)[0]!.callId, { output: "yes" }, { env });
  const done = await advance(options);
  expect(done.status, done.failure?.message).toBe("succeeded");
  expect(done.output).toBe("second reply");
  expect(stopsAt(log)).toEqual([["reply1"]]);
  expect(stepKinds(log, "reply2")).toEqual(["model_call"]);
});

test("a repeated Esc during the reply records nothing and never carries over", async () => {
  const model = new ScriptedModel([CHUNKS(), textReply("second reply")], CONFIG);
  const { log, options } = await heardHi(TWO_REPLIES, model, { numWorkers: 0 });
  let second: unknown = null;
  const onStream = (chunk: StreamChunk) => {
    if (chunk.nodeId !== "reply1" || chunk.chunk !== "one") return;
    void (async () => {
      await interrupt(log, "m", { env });
      second = await interrupt(log, "m", { env });
    })();
  };
  expect((await advance({ ...options, onStream })).status).toBe("waiting");
  expect(second).toEqual({ seq: null, nodes: [], calls: [], released: [] });
  expect(stopsAt(log)).toEqual([["reply1"]]);
  await complete(log, pendingCalls(log)[0]!.callId, { output: "yes" }, { env });
  const done = await advance(options);
  expect(done.output).toBe("second reply");
  expect(stopsAt(log)).toEqual([["reply1"]]);
});

test("a repeated Esc during an approval ask records nothing; the reply after it gets one applied record", async () => {
  const model = new ScriptedModel([], CONFIG);
  const { log, options } = await heardHi(gateFlow(ASK_GATE), model);
  expect((await advance(options)).status).toBe("waiting");
  expect((await interrupt(log, "m", { env })).seq).not.toBeNull();
  const before = readFileSync(log);
  expect(await interrupt(log, "m", { env })).toEqual({ seq: null, nodes: [], calls: [], released: [] });
  expect(readFileSync(log).equals(before)).toBe(true);
  await complete(log, pendingCalls(log)[0]!.callId, { output: "yes" }, { env });
  const done = await advance(options);
  expectStoppedByApplied(log, done.output, model);
  expect(stopsAt(log)).toEqual([[], ["reply"]]);
});

test("a crashed reader is stopped after an offline interrupt: it replays its recorded call, then honors", async () => {
  const flow = await loadFlow(replyFlow());
  const script = () => new ScriptedModel([callReply(["lookup", {}, "c1"]), textReply("done")], CONFIG);
  const whole = freshLog();
  await runFlow(flow, {}, { env, log: whole, tools: tools(), models: serving(script()), runId: "r" });
  const log = freshLog();
  await crashAfter(kinds(whole).indexOf("model_call") + 1, () =>
    runFlow(flow, {}, { env, log, tools: tools(), models: serving(script()), runId: "r" }),
  );
  expect((await interrupt(log, "m", { env })).nodes).toEqual(["reply"]);
  const model = new ScriptedModel([], CONFIG);
  const done = await advance({ env, log, tools: tools(), models: serving(model) });
  expect(done.status, done.failure?.message).toBe("succeeded");
  expect(done.output).toBeNull();
  expect(model.requests).toHaveLength(0);
  expect(stopsAt(log)).toEqual([["reply"]]);
  expect(stepKinds(log, "reply").filter((kind) => kind === "model_call")).toHaveLength(1);
  expect(stepKinds(log, "reply").at(-1)).toBe("interrupted");
});

test("a crashed reader whose final answer was recorded keeps it", async () => {
  const flow = await loadFlow(replyFlow());
  const script = () => new ScriptedModel([textReply("done")], CONFIG);
  const whole = freshLog();
  await runFlow(flow, {}, { env, log: whole, tools: tools(), models: serving(script()), runId: "r" });
  const log = freshLog();
  await crashAfter(kinds(whole).indexOf("model_call") + 1, () =>
    runFlow(flow, {}, { env, log, tools: tools(), models: serving(script()), runId: "r" }),
  );
  await interrupt(log, "m", { env });
  const events: RunEvent[] = [];
  const model = new ScriptedModel([], CONFIG);
  const done = await advance({ env, log, tools: tools(), models: serving(model), onEvent: (event) => void events.push(event) });
  expect(done.status, done.failure?.message).toBe("succeeded");
  expect(done.output).toBe("done");
  expect(model.requests).toHaveLength(0);
  const succeededReply = events.find((event) => event instanceof NodeSucceeded && event.nodeId === "reply") as NodeSucceeded;
  expect(succeededReply.interrupted).toBe(false);
});

test("a Stop recorded offline before the take wakes stops the reply across a crash at every boundary", async () => {
  const flow = await loadFlow(TAKE_REPLY);
  const start = async (log: string) => {
    expect((await runFlow(flow, {}, { env, log, models: serving(new ScriptedModel([], CONFIG)), runId: "r" })).status).toBe("waiting");
    await send(log, "m", "hi", { env });
    return (await interrupt(log, "m", { env })).seq!;
  };
  const whole = freshLog();
  const r = await start(whole);
  expect((await advance({ env, log: whole, models: serving(new ScriptedModel([], CONFIG)) })).status).toBe("succeeded");
  const n = readRunLog(whole).length;
  for (let k = r + 1; k < n; k++) {
    const log = freshLog();
    await start(log);
    await crashAfter(k, () => advance({ env, log, models: serving(new ScriptedModel([], CONFIG)) }));
    const model = new ScriptedModel([], CONFIG);
    const done = await advance({ env, log, models: serving(model) });
    expect(done.status, `cut at ${k}: ${done.failure?.message}`).toBe("succeeded");
    expect(done.output).toBeNull();
    expect(model.requests).toHaveLength(0);
    expect(stopsAt(log), `cut at ${k}`).toEqual([[], ["reply"]]);
    expect(stepKinds(log, "reply").filter((kind) => kind === "interrupted")).toHaveLength(1);
    expect(stepKinds(log, "reply")).not.toContain("model_call");
    const authority = JsonlRunLog.resume(log);
    try {
      expect(foldedWaits(log).toJSON()).toEqual(replayRunLog(flow, authority).waits.toJSON());
    } finally {
      authority.close();
    }
  }
}, 60_000);

test("a host call re-pended after a replay stays open; an interrupt closes it", async () => {
  const model = new ScriptedModel([callReply(["hold", {}, "c1"])], CONFIG);
  const { log, options } = await waitingReply(model);
  const stopped = new AbortController();
  stopped.abort(new Error("host stop"));
  await rejected(advance({ ...options, signal: stopped.signal }));
  expect((await advance(options)).status).toBe("waiting");
  const [call] = pendingCalls(log);
  expect(call).toBeDefined();
  const { nodes, calls } = await interrupt(log, "m", { env });
  expect([nodes, calls]).toEqual([["reply"], [call!]]);
  const refused = (await rejected(complete(log, call!.callId, { output: "late" }, { env }))) as DeliveryRefused;
  expect(refused.reason).toBe("call_settled");
  const done = await advance(options);
  expect(done.status, done.failure?.message).toBe("succeeded");
  expect(done.output).toBeNull();
  expect(stepKinds(log, "reply").slice(-2)).toEqual(["tool_result", "interrupted"]);
});

test("offline Esc on a crashed run with a take waiting and a node in flight is recorded", async () => {
  // `gate`, a host tool beside the take, was mid-call when the run crashed.
  const text = gateFlow(`    kind: call
    call: lookup`);
  const flow = await loadFlow(text);
  const lookup = tool({ name: "lookup", description: "Look up.", parameters: { type: "object", properties: {} }, execute: () => "found" });
  const whole = freshLog();
  await runFlow(flow, {}, { env, log: whole, tools: { lookup }, models: serving(new ScriptedModel([], CONFIG)), runId: "r" });
  // Cut once `heard` waits, with `gate` started and not yet committed.
  const heardWaits = readRunLog(whole).findIndex(({ kind, record }) => kind === "node_waiting" && (record as { nodeId: string }).nodeId === "heard");
  const log = freshLog();
  await crashAfter(heardWaits + 1, () =>
    runFlow(flow, {}, { env, log, tools: { lookup }, models: serving(new ScriptedModel([], CONFIG)), runId: "r" }),
  );
  expect([...foldedWaits(log).waiting.keys()]).toEqual(["heard"]);
  expect(kinds(log).at(-1)).toBe("node_waiting");
  expect(readRunLog(log).some(({ kind, record }) => kind === "node_started" && (record as { nodeId: string }).nodeId === "gate")).toBe(true);
  const before = readRunLog(log).length;
  expect(await interrupt(log, "m", { env })).toEqual({ seq: before, nodes: [], calls: [], released: [] });
});

/** `reply` reads steer inbox `m` and calls `slow`; beside it `heard` takes from `m` once `gate` has run. */
const PARALLEL_TAKE = `
id: parallel_take
name: parallel_take
llm_config: {provider: openai, model: test-model}
input:
  m: !Inbox(str)
nodes:
  reply:
    kind: agent
    prompt: go
    tools: [slow]
    steer_inbox: \${input.m}
    output: !Optional(str)
  gate:
    kind: call
    call: open
  heard:
    kind: call
    call: take
    depends_on: [gate]
    input:
      from: \${input.m}
      take: one
output: \${reply.output}
`;

/**
 * Run PARALLEL_TAKE at `log`: while `reply` runs `slow`, a live interrupt names it, then `gate`
 * opens and `heard`'s take waits on `m`, which ends the Stop with `reply` still stopping.
 */
async function stopThenTakeWaits(log: string) {
  let openGate!: () => void;
  const gateOpen = new Promise<void>((resolve) => (openGate = resolve));
  let heardWaits!: () => void;
  const heardWaiting = new Promise<void>((resolve) => (heardWaits = resolve));
  const parameters = { type: "object", properties: {} };
  const open = tool({ name: "open", description: "Open.", parameters, execute: async () => (await gateOpen, "open") });
  const slow = tool({
    name: "slow",
    description: "Slow.",
    parameters,
    execute: async () => {
      await interrupt(log, "m", { env });
      openGate();
      await heardWaiting;
      return "slow";
    },
  });
  const onEvent = (event: RunEvent) => void (event instanceof NodeWaiting && event.nodeId === "heard" && heardWaits());
  const model = new ScriptedModel([callReply(["slow", {}, "c1"]), textReply("done")], CONFIG);
  return runFlow(await loadFlow(PARALLEL_TAKE), {}, { env, log, tools: { open, slow }, models: serving(model), runId: "r", onEvent });
}

test("offline, a crashed reader still holding its interrupt is being stopped: a repeated Esc records nothing", async () => {
  const whole = freshLog();
  await stopThenTakeWaits(whole);
  const heardWaits = readRunLog(whole).findIndex(({ kind, record }) => kind === "node_waiting" && (record as { nodeId: string }).nodeId === "heard");
  const log = freshLog();
  await crashAfter(heardWaits + 1, () => stopThenTakeWaits(log));
  const w = foldedWaits(log);
  expect(stopsAt(log)).toEqual([["reply"]]);
  expect(w.stops.size).toBe(0);
  expect([...w.interrupts.keys()]).toEqual(["reply"]);
  const before = readFileSync(log);
  expect(await interrupt(log, "m", { env })).toEqual({ seq: null, nodes: [], calls: [], released: [] });
  expect(readFileSync(log).equals(before)).toBe(true);
});

/** `noter` reads steer inbox `b` and calls `slow`; after it, `reply` reads steer inbox `a`. */
const TWO_INBOXES = `
id: two_inboxes
name: two_inboxes
llm_config: {provider: openai, model: test-model}
input:
  a: !Inbox(str)
  b: !Inbox(str)
nodes:
  noter:
    kind: agent
    prompt: note
    tools: [slow]
    steer_inbox: \${input.b}
    output: !Optional(str)
  reply:
    kind: agent
    prompt: answer
    steer_inbox: \${input.a}
    depends_on: [noter]
    output: !Optional(str)
output: \${reply.output}
`;

/** Run TWO_INBOXES at `log`: while `noter` runs `slow`, a live interrupt of `b` names it. */
async function stopNoter(log: string) {
  const parameters = { type: "object", properties: {} };
  const slow = tool({ name: "slow", description: "Slow.", parameters, execute: async () => (await interrupt(log, "b", { env }), "slow") });
  const model = new ScriptedModel([callReply(["slow", {}, "c1"]), textReply("noted"), textReply("answer")], CONFIG);
  return runFlow(await loadFlow(TWO_INBOXES), {}, { env, log, tools: { slow }, models: serving(model), runId: "r" });
}

test("offline, a crashed reader stopping by another inbox doesn't make an Esc a no-op", async () => {
  const whole = freshLog();
  await stopNoter(whole);
  const stopped = readRunLog(whole).findIndex(({ record }) => record instanceof InterruptedRecord);
  const log = freshLog();
  await crashAfter(stopped + 1, () => stopNoter(log));
  expect([...foldedWaits(log).interrupts.keys()]).toEqual(["noter"]);
  const before = readRunLog(log).length;
  expect(await interrupt(log, "a", { env })).toEqual({ seq: before, nodes: [], calls: [], released: [] });
});

// --- a running tool call learns of the interrupt, across a crash ------------------------------ //

/** One AGENT `reply` reading steer inbox `m`, granted `wait`. */
const WAIT_FLOW = `
id: wait_flow
name: wait_flow
llm_config: {provider: openai, model: test-model}
input:
  m: !Inbox(str)
nodes:
  reply:
    kind: agent
    prompt: go
    tools: [wait]
    steer_inbox: \${input.m}
    output: !Optional(str)
output: \${reply.output}
`;

/** What one call of `waiting`'s tool saw: its attempt, and whether its interrupt and its signal had aborted at its start and at its end. */
interface WaitSeen {
  attempt: number;
  start: [boolean, boolean];
  end: [boolean, boolean];
}

/**
 * A resumable `wait` tool that calls `began` once it runs, then returns "stopped" once its
 * `ctx.interrupted` aborts, noting each call in `seen`.
 */
function waiting(seen: WaitSeen[], began: () => void = () => {}) {
  const wait = tool({
    name: "wait",
    description: "Wait until interrupted.",
    parameters: { type: "object", properties: {} },
    resumable: true,
    execute: async (_args, ctx) => {
      const start: [boolean, boolean] = [ctx.interrupted.aborted, ctx.signal.aborted];
      began();
      if (!ctx.interrupted.aborted) await new Promise((resolve) => ctx.interrupted.addEventListener("abort", resolve, { once: true }));
      seen.push({ attempt: ctx.attempt, start, end: [ctx.interrupted.aborted, ctx.signal.aborted] });
      return "stopped";
    },
  });
  return { wait };
}

/** Run `WAIT_FLOW` at `log`, a host interrupting `m` once `wait` runs; resolve once the interrupt is delivered too. */
async function interruptedWait(log: string, seen: WaitSeen[]) {
  const delivered: Promise<unknown>[] = [];
  const tools = waiting(seen, () => void delivered.push(interrupt(log, "m", { env })));
  const model = new ScriptedModel([callReply(["wait", {}, "c1"])], CONFIG);
  try {
    return await runFlow(await loadFlow(WAIT_FLOW), {}, { env, log, tools, models: serving(model), runId: "r" });
  } finally {
    await Promise.allSettled(delivered);
  }
}

test("a host interrupt reaches a running tool as ctx.interrupted: its early result is recorded, the agent honors, ctx.signal never fires", async () => {
  const seen: WaitSeen[] = [];
  const log = freshLog();
  const done = await interruptedWait(log, seen);
  expect(done.status, done.failure?.message).toBe("succeeded");
  expect(done.output).toBeNull();
  expect(seen).toEqual([{ attempt: 1, start: [false, false], end: [true, false] }]);
  expect(stepKinds(log, "reply")).toEqual(["model_call", "tool_result", "interrupted"]);
  expect(stepsOf(log, "reply")[1]).toMatchObject({ call_id: "c1", output: "stopped", is_error: false });
});

test("a resume replays a call's recorded early result: the tool isn't called again, and the agent honors the interrupt", async () => {
  const whole = freshLog();
  await interruptedWait(whole, []);
  const seen: WaitSeen[] = [];
  const log = freshLog();
  await crashAfter(kinds(whole).indexOf("tool_result") + 1, () => interruptedWait(log, seen));
  expect(stepKinds(log, "reply")).toEqual(["model_call", "tool_result"]);
  const model = new ScriptedModel([], CONFIG);
  const done = await advance({ env, log, tools: waiting(seen), models: serving(model) });
  expect(done.status, done.failure?.message).toBe("succeeded");
  expect(done.output).toBeNull();
  expect(model.requests).toHaveLength(0);
  expect(seen).toHaveLength(1);
  expect(stepKinds(log, "reply")).toEqual(["model_call", "tool_result", "interrupted"]);
});

test("a resumable call a crash cut off is sent again with ctx.interrupted aborted from its start while the agent holds the interrupt", async () => {
  const whole = freshLog();
  await interruptedWait(whole, []);
  const seen: WaitSeen[] = [];
  const log = freshLog();
  // Cut after the interrupt's record, before the call's result.
  await crashAfter(kinds(whole).indexOf("interrupted") + 1, () => interruptedWait(log, seen));
  expect(stepKinds(log, "reply")).toEqual(["model_call"]);
  const model = new ScriptedModel([], CONFIG);
  const done = await advance({ env, log, tools: waiting(seen), models: serving(model) });
  expect(done.status, done.failure?.message).toBe("succeeded");
  expect(done.output).toBeNull();
  expect(model.requests).toHaveLength(0);
  expect(seen.at(-1)).toEqual({ attempt: 2, start: [true, false], end: [true, false] });
  expect(stepKinds(log, "reply")).toEqual(["model_call", "tool_result", "interrupted"]);
  expect(stepsOf(log, "reply")[1]).toMatchObject({ call_id: "c1", output: "stopped" });
});

// --- An interrupt that cuts only the readers open now (`until: "now"`) ------------------------ //

/** A person, and an agent that shares the inbox with them. */
const ADA = { kind: "user", name: "Ada" } as const;
const BOSS = { kind: "agent", name: "boss", run: "owner-1" } as const;

/** `heard`, then `reply1` (a reader), then `reply2` (a reader) at once, with no wait between them. */
const BACK_TO_BACK = `
id: back_to_back
name: back_to_back
llm_config: {provider: openai, model: test-model}
input:
  m: !Inbox(str)
nodes:
  heard:
    kind: call
    call: take
    input:
      from: \${input.m}
      take: one
  reply1:
    kind: agent
    prompt: "answer \${got}"
    steer_inbox: \${input.m}
    input:
      got: \${heard.output.events}
    output: !Optional(str)
  reply2:
    kind: agent
    prompt: 'go on \${first :- "-"}'
    steer_inbox: \${input.m}
    input:
      first: \${reply1.output}
    output: !Optional(str)
output: \${reply2.output}
`;

test.each([
  ["the take holds another sender's message it hasn't woken for", TAKE_REPLY, false],
  ["a mid-turn ask waits, so no reader is open", gateFlow(ASK_GATE), true],
])("until now with no reader open appends nothing: %s, and the turn answers it", async (_, text, asks) => {
  const model = new ScriptedModel([textReply("the answer")], CONFIG);
  const log = freshLog();
  const options = { env, log, models: serving(model), runId: "r", tools: { ask: () => pending() } };
  expect((await runFlow(await loadFlow(text), {}, options)).status).toBe("waiting");
  await send(log, "m", "from Ada", { env, by: ADA });
  if (asks) expect((await advance(options)).status).toBe("waiting");
  const before = readFileSync(log);
  expect(await interrupt(log, "m", { env, by: BOSS, until: "now" })).toEqual({ seq: null, nodes: [], calls: [], released: [] });
  expect(readFileSync(log).equals(before)).toBe(true);
  if (asks) await complete(log, pendingCalls(log)[0]!.callId, { output: "yes" }, { env });
  const done = await advance(options);
  expect(done.status, done.failure?.message).toBe("succeeded");
  expect(done.output).toBe("the answer");
  expect(stopsAt(log)).toEqual([]);
  expect(JSON.stringify(model.requests[0]!.messages.map((message) => message.toJSON()))).toContain("from Ada");
});

test("until now cuts a waiting reader as the default does, and leaves no Stop", async () => {
  const model = new ScriptedModel([callReply(["hold", {}, "c1"])], CONFIG);
  const { log, options } = await waitingReply(model);
  const [call] = pendingCalls(log);
  const cut = await interrupt(log, "m", { env, by: BOSS, until: "now" });
  expect(cut).toEqual({ seq: readRunLog(log).at(-1)!.seq, nodes: ["reply"], calls: [call!], released: [] });
  expect(readRunLog(log).at(-1)!.record).toEqual(new InterruptedRecord("m", ["reply"], { by: BOSS }));
  expect(foldedWaits(log).stops.size).toBe(0);
  const done = await advance(options);
  expect(done.status, done.failure?.message).toBe("succeeded");
  expect(done.output).toBeNull();
  expect(stepKinds(log, "reply").slice(-2)).toEqual(["tool_result", "interrupted"]);
});

test.each<["turn" | "now" | undefined]>([[undefined], ["now"]])("until %s cuts the running reader live, and the reader after it in the same turn answers in full", async (until) => {
  // The cut uses the turn's Stop up, so neither leaves one for reply2.
  const model = new ScriptedModel([CHUNKS(), textReply("second reply")], CONFIG);
  const { log, options } = await heardHi(BACK_TO_BACK, model, { numWorkers: 0 });
  let cut: Promise<unknown> | null = null;
  const onStream = (chunk: StreamChunk) => {
    if (chunk.nodeId === "reply1" && chunk.chunk === "one") cut = interrupt(log, "m", { env, ...(until === undefined ? {} : { until }) });
  };
  const done = await advance({ ...options, onStream });
  expect(done.status, done.failure?.message).toBe("succeeded");
  expect(await cut!).toMatchObject({ nodes: ["reply1"] });
  expect(done.output).toBe("second reply");
  expect(stopsAt(log)).toEqual([["reply1"]]);
  expect(stepKinds(log, "reply1").at(-1)).toBe("interrupted");
  expect(stepKinds(log, "reply2")).toEqual(["model_call"]);
});

test("until now on a crashed run names the reader a crash left in flight, which is stopped as it runs again", async () => {
  const flow = await loadFlow(replyFlow());
  const script = () => new ScriptedModel([callReply(["lookup", {}, "c1"]), textReply("done")], CONFIG);
  const whole = freshLog();
  await runFlow(flow, {}, { env, log: whole, tools: tools(), models: serving(script()), runId: "r" });
  const log = freshLog();
  await crashAfter(kinds(whole).indexOf("model_call") + 1, () =>
    runFlow(flow, {}, { env, log, tools: tools(), models: serving(script()), runId: "r" }),
  );
  expect(await interrupt(log, "m", { env, until: "now" })).toMatchObject({ nodes: ["reply"] });
  const done = await advance({ env, log, tools: tools(), models: serving(new ScriptedModel([], CONFIG)) });
  expect([done.status, done.output]).toEqual(["succeeded", null]);
  expect(stopsAt(log)).toEqual([["reply"]]);
});

// --- A turn's Stop: used up by its first cut, ended by the next take from any inbox ------------ //

/** Jobs come from `queue`, one turn each; the agent working each job is steered, and interrupted, on `notes`. */
const QUEUE_JOBS = `
id: queue_jobs
name: queue_jobs
llm_config: {provider: openai, model: test-model}
input:
  queue: !Inbox(str)
  notes: !Inbox(str)
defs:
  hear:
    input:
      after: !Optional(str)
      queue: !Inbox(str)
    nodes:
      heard:
        kind: call
        call: take
        input: {from: "\${input.queue}", take: one}
    output: \${heard.output.events}
nodes:
  job1:
    kind: call
    call: hear
    input: {after: null, queue: "\${input.queue}"}
  work1:
    kind: agent
    prompt: "do \${job}"
    steer_inbox: \${input.notes}
    input: {job: "\${job1.output}"}
    output: !Optional(str)
  job2:
    kind: call
    call: hear
    input: {after: "\${work1.output}", queue: "\${input.queue}"}
  work2:
    kind: agent
    prompt: "do \${job}"
    steer_inbox: \${input.notes}
    input: {job: "\${job2.output}"}
    output: !Optional(str)
output: \${work2.output}
`;

/** A run of `QUEUE_JOBS` waiting at job 1's take, answering with `model`. */
async function queueJobs(model: ScriptedModel) {
  const log = freshLog();
  const options = { env, log, models: serving(model), runId: "r", numWorkers: 0 };
  expect((await runFlow(await loadFlow(QUEUE_JOBS), {}, options)).status).toBe("waiting");
  return { log, options };
}

test("a Stop that cut job 1's agent doesn't reach job 2's, taken from another inbox", async () => {
  const model = new ScriptedModel([CHUNKS(), textReply("did job 2")], CONFIG);
  const { log, options } = await queueJobs(model);
  await send(log, "queue", "job one", { env });
  await send(log, "queue", "job two", { env, by: ADA });
  let cut: Promise<unknown> | null = null;
  const onStream = (chunk: StreamChunk) => {
    if (cut === null && chunk.nodeId === "work1" && chunk.chunk === "one") cut = interrupt(log, "notes", { env });
  };
  const done = await advance({ ...options, onStream });
  expect(await cut!).toMatchObject({ nodes: ["work1"] });
  expect([done.status, done.output]).toEqual(["succeeded", "did job 2"]);
  expect(stopsAt(log)).toEqual([["work1"]]);
});

test("a Stop that cut no one ends at the next take, from any inbox", async () => {
  const model = new ScriptedModel([textReply("did job 1"), textReply("did job 2")], CONFIG);
  const { log, options } = await queueJobs(model);
  expect((await interrupt(log, "notes", { env })).seq).not.toBeNull();
  await send(log, "queue", "job one", { env });
  await send(log, "queue", "job two", { env });
  const done = await advance(options);
  expect([done.status, done.output]).toEqual(["succeeded", "did job 2"]);
  expect(stopsAt(log)).toEqual([[]]);
  expect(stepKinds(log, "work1")).toEqual(["model_call"]);
});

test("seen fences a turn that is over: a take recorded since appends nothing, and the next turn answers in full", async () => {
  const log = freshLog();
  const model = new ScriptedModel([textReply("the first answer"), textReply("the second answer")], CONFIG);
  const options = { env, log, models: serving(model), runId: "r", numWorkers: 0, llmConfig: CONFIG };
  expect((await runFlow(await chatExample(), {}, options)).status).toBe("waiting");
  await send(log, "owner_messages", userText("first"), { env });
  // The person presses Stop as the first answer shows, and the press lands after the next take.
  let seen = -1;
  const onEvent = (event: RunEvent) => {
    if (event instanceof NodeSucceeded && event.nodeId === "chat#0/answered/reply") seen = readRunLog(log).at(-1)!.seq;
  };
  expect((await advance({ ...options, onEvent })).status).toBe("waiting");
  await send(log, "owner_messages", userText("second"), { env });
  const before = readFileSync(log);
  expect(await interrupt(log, "owner_messages", { env, seen })).toEqual({ seq: null, nodes: [], calls: [], released: [], turnOver: true });
  expect(readFileSync(log).equals(before)).toBe(true);
  expect((await advance(options)).status).toBe("waiting");
  expect(stopsAt(log)).toEqual([]);
  expect(stepKinds(log, "chat#1/answered/reply")).toEqual(["model_call"]);
});

/** `heardA` takes from `a`, `gate` asks, then `replyA` (steered on `a`) answers; beside it `gate2` asks, then `heardB` takes from `b`. */
const TWO_BRANCHES = `
id: two_branches
name: two_branches
llm_config: {provider: openai, model: test-model}
input:
  a: !Inbox(str)
  b: !Inbox(str)
nodes:
  heardA:
    kind: call
    call: take
    input: {from: "\${input.a}", take: one}
  gate:
    kind: call
    call: ask
    input: {prompt: go}
  replyA:
    kind: agent
    prompt: "answer \${got}"
    steer_inbox: \${input.a}
    input: {got: "\${heardA.output.events}", ok: "\${gate.output}"}
    output: !Optional(str)
  gate2:
    kind: call
    call: ask
    input: {prompt: go2}
  heardB:
    kind: call
    call: take
    depends_on: [gate2]
    input: {from: "\${input.b}", take: one}
output: '\${replyA.output :- "-"}'
`;

test("seen still cuts the reply the person was watching when a take on another branch came since", async () => {
  const model = new ScriptedModel([CHUNKS()], CONFIG);
  const log = freshLog();
  const options = { env, log, models: serving(model), runId: "r", tools: { ask: () => pending() }, numWorkers: 0 };
  expect((await runFlow(await loadFlow(TWO_BRANCHES), {}, options)).status).toBe("waiting");
  await send(log, "a", "hi", { env });
  expect((await advance(options)).status).toBe("waiting");
  const [gate, gate2] = ["gate", "gate2"].map((node) => pendingCalls(log).find((call) => call.node === node)!);
  await complete(log, gate2!.callId, { output: "yes" }, { env });
  expect((await advance(options)).status).toBe("waiting"); // heardB waits on b
  await complete(log, gate!.callId, { output: "yes" }, { env });
  let cut: Promise<unknown> | null = null;
  const onStream = (chunk: StreamChunk) => {
    if (cut !== null || chunk.nodeId !== "replyA" || chunk.chunk !== "one") return;
    // The person sees "one" and presses Stop; another sender's message to b is taken first.
    const seen = readRunLog(log).at(-1)!.seq;
    cut = send(log, "b", "job", { env }).then(() => interrupt(log, "a", { env, seen }));
  };
  const done = await advance({ ...options, onStream });
  expect(await cut!).toMatchObject({ nodes: ["replyA"], turnOver: false });
  expect([done.status, done.output]).toEqual(["succeeded", "-"]);
  expect(stepKinds(log, "replyA").at(-1)).toBe("interrupted");
});

/** Agents `p` and `q`, side by side, both reading steer inbox `m`, each calling `slow` first. */
const TWO_READERS = `
id: two_readers
name: two_readers
llm_config: {provider: openai, model: test-model}
input:
  m: !Inbox(str)
nodes:
  p:
    kind: agent
    prompt: p
    tools: [slow]
    steer_inbox: \${input.m}
    output: !Optional(str)
  q:
    kind: agent
    prompt: q
    tools: [slow]
    steer_inbox: \${input.m}
    output: !Optional(str)
output: '\${(p.output :- "-") + "/" + (q.output :- "-")}'
`;

test("an offline interrupt of a crashed run names both its readers in flight, so each is stopped as it runs again", async () => {
  const slow = tool({ name: "slow", description: "Slow.", parameters: { type: "object", properties: {} }, execute: () => "ok" });
  const drive = (log: string, model: ScriptedModel) => ({ env, log, tools: { slow }, models: serving(model), runId: "r", numWorkers: 2 });
  const script = () => new ScriptedModel([callReply(["slow", {}, "c1"]), callReply(["slow", {}, "c2"]), textReply("P"), textReply("Q")], CONFIG);
  const flow = await loadFlow(TWO_READERS);
  const whole = freshLog();
  await runFlow(flow, {}, drive(whole, script()));
  // Cut right after the second model call, each reader's first: both are in flight.
  const calls = kinds(whole).flatMap((kind, index) => (kind === "model_call" ? [index] : []));
  const log = freshLog();
  await crashAfter(calls[1]! + 1, () => runFlow(flow, {}, drive(log, script())));
  expect(stopsAt(log)).toEqual([]);
  expect(await interrupt(log, "m", { env })).toMatchObject({ nodes: ["p", "q"] });
  const model = new ScriptedModel([textReply("P2"), textReply("Q2")], CONFIG);
  const done = await advance(drive(log, model));
  expect([done.status, done.output], done.failure?.message).toEqual(["succeeded", "-/-"]);
  expect(stopsAt(log)).toEqual([["p", "q"]]);
  expect(model.requests).toHaveLength(0);
});

test.each([1, 0])(
  "a live press during a resume (%d workers) names plainly a reader still queued again; a crash at any record after it ends the same",
  async (workers) => {
    const flow = await loadFlow(TWO_READERS);
    const script = () => new ScriptedModel([callReply(["slow", {}, "c1"]), callReply(["slow", {}, "c2"]), textReply("P"), textReply("Q")], CONFIG);
    const ok = tool({ name: "slow", description: "Slow.", parameters: { type: "object", properties: {} }, resumable: true, execute: () => "ok" });
    const drive = (log: string, model: ScriptedModel, slow: typeof ok) => ({ env, log, tools: { slow }, models: serving(model), runId: "r" });
    const whole = freshLog();
    await runFlow(flow, {}, { ...drive(whole, script(), ok), numWorkers: 2 });
    const calls = kinds(whole).flatMap((kind, index) => (kind === "model_call" ? [index] : []));
    /** Resume a run both readers crashed in, pressing Esc from p's resent call while q waits its turn; cut at `cut`. */
    const life = async (cut: number | null) => {
      const log = freshLog();
      await crashAfter(calls[1]! + 1, () => runFlow(flow, {}, { ...drive(log, script(), ok), numWorkers: 2 }));
      const after: string[] = [];
      let pressed: Promise<unknown> | null = null;
      const pressing = tool({
        name: "slow",
        description: "Slow.",
        parameters: { type: "object", properties: {} },
        resumable: true,
        execute: async (_args, ctx) => {
          if (pressed !== null) after.push(`${ctx.attempt > 1 && ctx.interrupted.aborted ? "resend" : "fresh"} ${ctx.callId}`);
          else await (pressed = interrupt(log, "m", { env }));
          return "ok";
        },
      });
      const model = new ScriptedModel([textReply("A"), textReply("B")], CONFIG);
      const options = { ...drive(log, model, pressing), numWorkers: workers };
      if (cut !== null) await crashAfter(cut, () => advance(options)).catch(() => {});
      const done = await advance(options);
      return { log, done, after, press: await pressed, requests: model.requests.length };
    };
    const uncut = await life(null);
    expect(uncut.press).toMatchObject({ nodes: ["p", "q"] });
    expect(stopsAt(uncut.log)).toEqual([["p", "q"]]);
    expect((readRunLog(uncut.log).find(({ record }) => record instanceof InterruptedRecord)!.record as InterruptedRecord).unopened).toEqual([]);
    // q's call the crash cut is sent again under the interrupt, as a resumable call is, and sees it.
    expect([uncut.done.status, uncut.done.output, uncut.after, uncut.requests]).toEqual(["succeeded", "-/-", ["resend r/q/1/0"], 0]);
    const records = readRunLog(uncut.log).length;
    const pressAt = readRunLog(uncut.log).findIndex(({ record }) => record instanceof InterruptedRecord);
    for (let k = pressAt + 1; k <= records; k++) {
      const cut = await life(k);
      expect([cut.done.status, cut.done.output, cut.requests], `cut at ${k}`).toEqual(["succeeded", "-/-", 0]);
      expect(cut.after.filter((each) => !each.startsWith("resend ")), `cut at ${k}`).toEqual([]);
    }
  },
  120_000,
);

/** `w` pends `hold`, waiting, while `r`, beside it, calls `slow`; both read steer inbox `m`. */
const WAIT_AND_RUN = `
id: wait_and_run
name: wait_and_run
llm_config: {provider: openai, model: test-model}
input:
  m: !Inbox(str)
nodes:
  w:
    kind: agent
    prompt: w
    tools: [hold]
    steer_inbox: \${input.m}
    output: !Optional(str)
  r:
    kind: agent
    prompt: r
    tools: [slow]
    steer_inbox: \${input.m}
    output: !Optional(str)
output: '\${(w.output :- "-") + "/" + (r.output :- "-")}'
`;

test("an offline interrupt of a crashed run names its waiting reader and the one a crash left in flight", async () => {
  const hold = tool({ name: "hold", description: "Hold.", parameters: { type: "object", properties: {} }, execute: () => pending() });
  const slow = tool({ name: "slow", description: "Slow.", parameters: { type: "object", properties: {} }, execute: () => "ok" });
  const drive = (log: string, model: ScriptedModel) => ({ env, log, tools: { hold, slow }, models: serving(model), runId: "r", numWorkers: 2 });
  const script = () => new ScriptedModel([callReply(["hold", {}, "a1"]), callReply(["slow", {}, "s1"]), textReply("R")], CONFIG);
  const flow = await loadFlow(WAIT_AND_RUN);
  const whole = freshLog();
  await runFlow(flow, {}, drive(whole, script()));
  // Cut once `w` waits and `r` has made its model call.
  const records = readRunLog(whole);
  const waited = records.findIndex(({ kind, record }) => kind === "node_waiting" && (record as { nodeId: string }).nodeId === "w");
  const called = records.findIndex(({ record }) => record instanceof NodeStepRecord && record.nodeId === "r" && record.step["kind"] === "model_call");
  const log = freshLog();
  await crashAfter(Math.max(waited, called) + 1, () => runFlow(flow, {}, drive(log, script())));
  expect(await interrupt(log, "m", { env })).toMatchObject({ nodes: ["w", "r"] });
  const model = new ScriptedModel([textReply("R2"), textReply("W2")], CONFIG);
  const done = await advance(drive(log, model));
  expect([done.status, done.output], done.failure?.message).toEqual(["succeeded", "-/-"]);
  expect(stopsAt(log)).toEqual([["w", "r"]]);
  expect(model.requests).toHaveLength(0);
});

test.each<[string, object, typeof TypeError | typeof RangeError, string]>([
  ["until", { until: "later" }, RangeError, 'until must be "turn" or "now"'],
  ["seen", { seen: "3" }, TypeError, "seen must be an integer"],
  ["a negative seen", { seen: -1 }, RangeError, "seen must be 0 or more"],
])("a bad %s is refused", async (_, bad, cls, message) => {
  const model = new ScriptedModel([callReply(["hold", {}, "c1"])], CONFIG);
  const { log } = await waitingReply(model);
  const refused = await rejected(interrupt(log, "m", { env, ...bad }));
  expect([refused instanceof cls, (refused as Error).message]).toEqual([true, message]);
  expect(kinds(log).at(-1)).not.toBe("interrupted");
});

// --- an interrupt that also cancels background calls -------------------------- //

/** The chat loop with `build` (moves at once) and `stall` (in the foreground, until it is interrupted), its first reply calling `build`. */
async function withOpenCall(...replies: ReturnType<typeof callReply>[]) {
  const build = slowTool({ wait: 0 });
  const stall = slowTool(null, {}, { endsOnInterrupt: true, name: "stall" });
  const model = new ScriptedModel([callReply(["build", {}, "c1"]), ...replies, textReply("started")], CONFIG);
  const flow = await loadFlow(chatLoop({ tools: ["build", "stall"], times: 2 }));
  const log = freshLog();
  const drive = { env, log, tools: { build: build.tool, stall: stall.tool }, models: serving(model) };
  await runFlow(flow, {}, drive);
  await send(log, "m", { role: "user", author: "the user", parts: [{ type: "text", text: "go" }] }, { env });
  return { log, drive, build, stall, running: advance(drive) };
}

test("an interrupt that cancels background calls is one record, or background_cancelled when the agent is idle", async () => {
  // Mid-turn: the agent runs `stall` while `build` runs in the background.
  const live = await withOpenCall(callReply(["stall", {}, "s1"]));
  await until(() => live.stall.calls.length === 1);
  const h1 = handleOf(live.log, "c1");
  const cut = await interrupt(live.log, "m", { env, cancelBackground: true });
  expect(readRunLog(live.log).find((e) => e.seq === cut.seq)!.record).toMatchObject({ inbox: "m", nodes: ["loop#0/chat"], cancelBackground: true });
  expect(cut.cancelled).toEqual([h1]);
  expect((live.build.calls[0]!.ctx.signal.reason as BackgroundCancelled).why).toBe("interrupt");
  expect((await live.running).status).toBe("waiting");
  // Idle at its take, a call open: the one record is background_cancelled.
  const idle = await withOpenCall();
  await idle.running;
  const h2 = handleOf(idle.log, "c1");
  const quiet = await interrupt(idle.log, "m", { env, cancelBackground: true });
  expect(readRunLog(idle.log).at(-1)!.record).toEqual(new BackgroundCancelledRecord({ inbox: "m", handles: [h2], why: "interrupt" }));
  expect([quiet.seq, quiet.nodes, quiet.cancelled]).toEqual([readRunLog(idle.log).at(-1)!.seq, [], [h2]]);
  // Nothing to stop and nothing open: nothing is appended. A plain interrupt says nothing of cancels.
  expect(await interrupt(idle.log, "m", { env, cancelBackground: true })).toEqual({ seq: null, nodes: [], calls: [], released: [], cancelled: [] });
  expect(await interrupt(idle.log, "m", { env })).toEqual({ seq: null, nodes: [], calls: [], released: [] });
  await expect(interrupt(idle.log, "m", { env, cancelBackground: "yes" as never })).rejects.toThrow("cancelBackground must be a boolean");
});
