/**
 * An AGENT's calls in background mode: the tool declares `background:` and the agent sets
 * `background_tools: true`. A call runs in a window of its tool's `wait`; one that ends in it is an
 * ordinary result, and one still running at its end, at once for a `wait` of 0, or when a steer
 * lands, moves to the background: its yield is recorded, the model reads "still running", and the
 * process adopts it. Driven through `runAgent` directly, with a stand-in `NodeBackground`.
 */

import { dirname } from "node:path";

import { expect, test } from "bun:test";

import { loadFlow } from "../../src/compose/loader.ts";
import { ModelCallStarted, ToolCallFinished } from "../../src/events.ts";
import { BUILTIN, install } from "../../src/defaults.ts";
import { ToolResultPart } from "../../src/llm/messages.ts";
import { ScriptedModel } from "../../src/llm/testing.ts";
import { capRefusal, windowed } from "../../src/nodes/agent/background.ts";
import { Interrupted } from "../../src/nodes/agent/interrupts.ts";
import { TOOL_INTERRUPTED_OUTCOME } from "../../src/nodes/agent/results.ts";
import { CapabilityFault, Output } from "../../src/nodes/base.ts";
import { virtualScheduler, withWarnings } from "../../src/platform.ts";
import { agentCall, runFlow } from "../../src/run.ts";
import { BackgroundState } from "../../src/runtime/background.ts";
import { BackgroundCancelledRecord, readRunLog } from "../../src/runtime/log.ts";
import { BackgroundOwners } from "../../src/runtime/background_owner.ts";
import { type BackgroundCancelled, backgroundEnd, type BackgroundOptions, type YieldInfo } from "../../src/tools/background.ts";
import { pending, type ToolContext } from "../../src/tools/context.ts";
import type { GatedCall } from "../../src/tools/gate.ts";
import type { JsonObject } from "../../src/typesys/json.ts";
import { tool } from "../../src/tools/function_tools.ts";
import {
  agentContext,
  chat,
  chatLoop,
  fakeBackground,
  freshLog,
  INTERRUPTED_AT,
  oneCall,
  resultText,
  runAgentWith,
  slowTool,
  type SteerAt,
  steerInbox,
  stepsOf,
  toolResultText,
  withChat,
  yieldOf,
} from "../helpers/background_flows.ts";
import { hostEnv } from "../helpers/mcp_helpers.ts";
import { callReply, serving, textReply } from "../helpers/run_state_fixtures.ts";

const CONFIG = { provider: "openai", model: "test-model" };

/** The `tool_result` steps among `steps`. */
const results = (steps: readonly Record<string, unknown>[]) => steps.filter((step) => step["kind"] === "tool_result");

test("a call that ends in its window is an ordinary result and adopts nothing", async () => {
  const scheduler = virtualScheduler(0);
  const build = slowTool({ wait: 5 }, {}, { endsAfterMs: 1000, scheduler });
  const background = fakeBackground();
  const model = new ScriptedModel([callReply(["build", {}, "c1"]), textReply("built")], CONFIG);
  const { steps } = await runAgentWith(agentContext({ model, tools: { build: build.tool }, background, scheduler }));
  expect(results(steps).map((step) => [step["output"], step["background"] ?? null])).toEqual([["built", null]]);
  expect(background.adopted).toEqual([]);
  expect(build.calls[0]!.ctx.background).toMatchObject({ handle: "r/chat/1/0" });
  expect(build.calls[0]!.ctx.background!.moved.aborted).toBe(false);
});

test("only a background-mode call gets ctx.background", async () => {
  const off = slowTool({ wait: 0 }, {}, { endsAtOnce: true });
  await runAgentWith(agentContext({ model: oneCall("build"), tools: { build: off.tool }, background: fakeBackground(), backgroundTools: false }));
  expect(off.calls[0]!.ctx.background).toBeNull();
  const plain = slowTool(null, {}, { endsAtOnce: true, name: "lookup" });
  await runAgentWith(agentContext({ model: oneCall("lookup"), tools: { lookup: plain.tool }, background: fakeBackground() }));
  expect(plain.calls[0]!.ctx.background).toBeNull();
  const unheld = slowTool({ wait: 0 }, {}, { endsAtOnce: true });
  await runAgentWith(agentContext({ model: oneCall("build"), tools: { build: unheld.tool }, background: fakeBackground({ holds: false }) }));
  expect(unheld.calls[0]!.ctx.background).toBeNull();
});

test("a TOOL node's call and a granted flow tool's call stay in the foreground", async () => {
  const direct = slowTool({ wait: 0 }, {}, { endsAtOnce: true });
  const flow = await loadFlow(`
id: direct
name: direct
nodes:
  b: {kind: call, call: build, input: {}}
output: \${b.output}
`);
  expect((await runFlow(flow, {}, { tools: { build: direct.tool } })).output).toBe("built");
  expect(direct.calls[0]!.ctx.background).toBeNull();

  // A flow tool declares no background, so its call is never a yield.
  const flowTool = `
id: outer
name: outer
llm_config: {provider: openai, model: test-model}
input:
  m: !Inbox(Message)
defs:
  inner:
    description: Take a while.
    nodes:
      done: {kind: code, code: return "inner done", output: !str}
    output: \${done.output}
nodes:
  heard: {kind: call, call: take, input: {from: "\${input.m}", take: all}}
  chat:
    kind: agent
    input: {got: "\${heard.output.events}"}
    prompt: "heard \${got}"
    tools: [inner]
    steer_inbox: \${input.m}
    background_tools: true
    output: !str
output: \${chat.output}
`;
  const model = new ScriptedModel([callReply(["inner", {}, "c1"]), textReply("ok")], CONFIG);
  const { log, result } = await chat(flowTool, { models: serving(model) }, "go");
  expect(result.output).toBe("ok");
  expect(toolResultText(model.requests[1]!, "c1")).toBe("inner done");
  expect(yieldOf(stepsOf(log, "chat"), "c1")).toBeUndefined();
});

test("a call past its window moves: the model reads still running, and the yield is recorded", async () => {
  const scheduler = virtualScheduler(0);
  const build = slowTool({ wait: 5 });
  const background = fakeBackground({ owner: "o1" });
  const model = new ScriptedModel([callReply(["build", {}, "c1"]), textReply("started it")], CONFIG);
  const test = agentContext({ model, tools: { build: build.tool }, background, scheduler });
  const { output, steps } = await runAgentWith(test);
  expect(output).toEqual(new Output("started it"));
  const text = "Still running in the background as `build 1` (handle `r/chat/1/0`, 5 s so far). You'll be told when it ends; don't poll it.";
  expect(toolResultText(model.requests[1]!, "c1")).toBe(text);
  expect(yieldOf(steps, "c1")).toEqual({ handle: "r/chat/1/0", inbox: "m", tool: "build", label: "build 1", owner: "o1", moved: "window", attempt: 1n, cancelled: false });
  expect(results(steps)[0]).toMatchObject({ output: text, is_error: false, started_at: "1970-01-01T00:00:00.000Z" });
  // The finished event carries what the model reads.
  expect(test.events.filter((event) => event instanceof ToolCallFinished).map((event) => (event as ToolCallFinished).result)).toEqual([text]);
  expect(build.calls[0]!.ctx.background!.moved.aborted).toBe(true);
  expect(background.looks()).toBe(0);
  build.calls[0]!.ctx.background!.progress("40%"); // a later progress changes nothing recorded
  expect(results(steps)).toHaveLength(1);
  expect(background.looks()).toBe(1); // but reads the log for a cancel made elsewhere
});

test("the yield's text ends with the call's last progress", async () => {
  const scheduler = virtualScheduler(0);
  const build = tool({
    name: "build",
    description: "Build.",
    parameters: { type: "object" },
    background: { wait: 5 },
    execute: (_args, ctx) => {
      ctx.background!.progress("compiling");
      ctx.background!.progress("linking 3 of 4");
      return new Promise(() => {});
    },
  });
  const background = fakeBackground();
  const { steps } = await runAgentWith(agentContext({ model: oneCall("build"), tools: { build }, background, scheduler }));
  expect(resultText(steps, "c1")).toEndWith("don't poll it.\n\nlinking 3 of 4");
  expect(background.looks()).toBe(0); // progress in its window reads no log
});

test("a sibling's fault kills a call whose yield didn't commit, but not one whose yield did", async () => {
  const scheduler = virtualScheduler(0);
  const build = slowTool({ wait: 5 }, {}, { safe: true });
  // Its throw at 6 s, after build's yield at 5 s, fails the node.
  const fault = tool({
    name: "fault",
    description: "Fail.",
    parameters: { type: "object" },
    isConcurrencySafe: () => true,
    execute: () => scheduler.sleep(6_000).then(() => Promise.reject(new Error("boom"))),
  });
  const model = new ScriptedModel([callReply(["build", {}, "c1"], ["fault", {}, "c2"])], CONFIG);
  const after = await runAgentWith(agentContext({ model, tools: { build: build.tool, fault }, background: fakeBackground(), scheduler }));
  expect(after.failed).toBe(true);
  expect(yieldOf(after.steps, "c1")).toBeDefined();
  expect(build.calls[0]!.ctx.signal.aborted).toBe(false);

  // The yield's write throws, so the call never left its group, whose failure aborts it.
  const refused = slowTool({ wait: 5 });
  const cut = await runAgentWith(agentContext({ model: oneCall("build"), tools: { build: refused.tool }, background: fakeBackground(), refuseYields: true }));
  expect([cut.failed, (cut.error as Error).message]).toEqual([true, "refused yield"]);
  expect(refused.calls[0]!.ctx.signal.aborted).toBe(true);
  expect(yieldOf(cut.steps, "c1")).toBeUndefined();
});

test("the adopted call's end is the agent's rendering: a value, an error, a backgroundEnd's note, or a refusal of pending()", async () => {
  const background = fakeBackground();
  const [a, b, c, d] = ["a", "b", "c", "d"].map((name) => slowTool({ wait: 5 }, {}, { name, safe: true }));
  const model = new ScriptedModel([callReply(["a", {}, "c1"], ["b", {}, "c2"], ["c", {}, "c3"], ["d", {}, "c4"]), textReply("done")], CONFIG);
  const tools = { a: a!.tool, b: b!.tool, c: c!.tool, d: d!.tool };
  await runAgentWith(agentContext({ model, tools, background }));
  expect(background.adopted.map(({ handle, inbox, tool, label, node, startedAt }) => [handle, inbox, tool, label, node, startedAt])).toEqual([
    ["r/chat/1/0", "m", "a", "a 1", "chat", 0],
    ["r/chat/1/1", "m", "b", "b 1", "chat", 0],
    ["r/chat/1/2", "m", "c", "c 1", "chat", 0],
    ["r/chat/1/3", "m", "d", "d 1", "chat", 0],
  ]);
  a!.finish("exit 0");
  b!.fail(new Error("boom"));
  c!.finish(backgroundEnd({ reply: "r", note: "n" }));
  d!.finish(pending()); // only the foreground can pend
  expect(await Promise.all(background.adopted.map((call) => call.ended))).toEqual([
    { outcome: "done", text: "exit 0", result: "exit 0" },
    { outcome: "failed", text: "boom", result: "boom" },
    { outcome: "done", text: "n", result: "n" },
    { outcome: "failed", text: "a call in the background can't pend", result: "a call in the background can't pend" },
  ]);
  background.adopted[0]!.abort(new Error("stop it"));
  expect(a!.calls[0]!.ctx.signal.reason).toEqual(new Error("stop it"));

  const inside = slowTool({ wait: 5 }, {}, { endsAtOnce: true, value: backgroundEnd({ reply: "r", note: "n" }) });
  const ended = await runAgentWith(agentContext({ model: oneCall("build"), tools: { build: inside.tool }, background: fakeBackground() }));
  expect(resultText(ended.steps, "c1")).toBe("r");
});

test("a tool whose default wait is 0 moves before its first await", async () => {
  const build = slowTool({ wait: 0 });
  const { steps } = await runAgentWith(agentContext({ model: oneCall("build"), tools: { build: build.tool }, background: fakeBackground() }));
  expect(yieldOf(steps, "c1")).toMatchObject({ moved: "at_once" });
  expect(resultText(steps, "c1")).toContain("0 s so far");
  expect(build.calls[0]!.ctx.background!.moved.aborted).toBe(true);
  // Even a call that would end at once moves: its value is its end note's.
  const quick = slowTool({ wait: 0 }, {}, { endsAtOnce: true });
  const background = fakeBackground();
  const moved = await runAgentWith(agentContext({ model: oneCall("build"), tools: { build: quick.tool }, background }));
  expect(yieldOf(moved.steps, "c1")).toMatchObject({ moved: "at_once" });
  expect(await background.adopted[0]!.ended).toEqual({ outcome: "done", text: "built", result: "built" });
});

test("a steer moves a call in its window without aborting ctx.steered; an action doesn't", async () => {
  const scheduler = virtualScheduler(0);
  const build = slowTool({ wait: 5 });
  const inbox = steerInbox([{ at: 500, action: true }, { at: 1_000, text: "also this" }], scheduler);
  const test = agentContext({ model: oneCall("build"), tools: { build: build.tool }, background: fakeBackground(), steerInbox: inbox, scheduler });
  const { steps, model } = await runAgentWith(test);
  expect(yieldOf(steps, "c1")).toMatchObject({ moved: "steer" });
  expect(toolResultText(model.requests[1]!, "c1")).toEndWith(
    "1 s so far). You'll be told when it ends; don't poll it. A new message came, so it moved early.",
  );
  expect(build.calls[0]!.ctx.steered.aborted).toBe(false);
  // A steer that lands while the model answers is queued as the call starts, and moves it at once.
  const queued = steerInbox([]);
  const late = slowTool({ wait: 5 });
  const onEvent = (event: unknown) => event instanceof ModelCallStarted && event.n === 1 && queued.land("queued");
  const atStart = agentContext({ model: oneCall("build"), tools: { build: late.tool }, background: fakeBackground(), steerInbox: queued, onEvent });
  const { steps: first } = await runAgentWith(atStart);
  expect(yieldOf(first, "c1")).toMatchObject({ moved: "steer" });
  expect(resultText(first, "c1")).toContain("0 s so far");
});

test("a yield whose write throws gives its label back", async () => {
  const background = fakeBackground();
  const build = slowTool({ wait: 0 });
  const cut = await runAgentWith(agentContext({ model: oneCall("build"), tools: { build: build.tool }, background, refuseYields: true }));
  expect(cut.failed).toBe(true);
  expect(background.claimLabel("build", "build", "build").label).toBe("build 1");
});

/** A `build` tool (its `background:` `background`) whose call runs until its signal aborts, then rejects with the reason. */
function untilAborted(background: Record<string, unknown> = { wait: 5 }, name = "build") {
  const calls: ToolContext[] = [];
  const built = tool({
    name,
    description: "Build.",
    parameters: { type: "object" },
    background,
    execute: (_args, ctx) => {
      calls.push(ctx);
      return new Promise((_resolve, reject) => ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason), { once: true }));
    },
  });
  return { tool: built, calls };
}

test.each([
  ["claimLabel", "the window's end"],
  ["claimLabel", "a steer"],
  ["owner", "the window's end"],
  ["owner", "a steer"],
] as const)("a %s that throws at %s fails the group, and the call never moves", async (which, how) => {
  const scheduler = virtualScheduler(0);
  const build = untilAborted();
  const fault = new CapabilityFault(new Error(`${which} refused`));
  const background = { ...fakeBackground(), [which]: () => { throw fault; } };
  const inbox = steerInbox(how === "a steer" ? [{ at: 1_000, text: "hi" }] : [], scheduler);
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => void unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    const run = await runAgentWith(agentContext({ model: oneCall("build"), tools: { build: build.tool }, background, scheduler, steerInbox: inbox }));
    await new Promise((settle) => setTimeout(settle, 20));
    expect([run.failed, run.error]).toEqual([true, fault]);
    expect(build.calls[0]!.signal.aborted).toBe(true); // it died with its group
    expect(results(run.steps)).toEqual([]);
    expect(unhandled).toEqual([]);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("a steer's move runs in the window's own context, never inside the sender's send", async () => {
  // The real owner's claim, over a run whose map holds `build 1`, so the label `Build 1` falls back with a warning.
  const owner = new BackgroundOwners({ deliver: async () => ({ seq: 1 }), timers: virtualScheduler(0), lease: () => ({ release() {} }) });
  const log = owner.forLog("/runs/r.jsonl", { runId: "r", log: "/runs/r.jsonl", delivery: null, scheduler: virtualScheduler(0), limits: { noteChars: 100, maxEventBytes: 1_000, maxNotes: 20 }, watchSeconds: 1 });
  const map = new BackgroundState();
  map.calls.set("r/old/1/0", { handle: "r/old/1/0", inbox: "m", tool: "build", label: "build 1", node: "old", owner: "o1", attempt: 1, startedAt: 0, yieldSeq: 3, moved: "window", state: "settled", outcome: "done", delivered: "note", settledAt: 4, why: null, notes: 0, sent: [], owed: [], endSent: null });
  const labels = { people: ["the user"], reserved: {} };
  const background = { ...fakeBackground(), claimLabel: (label: string, tool: string, stem: string) => log.claimLabel(label, map, tool, stem, labels) };
  const scheduler = virtualScheduler(0);
  const deploy = untilAborted({ wait: 5, label: "Build 1" }, "deploy");
  const inbox = steerInbox([], scheduler);
  const [run, sender] = [[] as string[], [] as string[]];
  void scheduler.sleep(1_000).then(() => withWarnings((message) => void sender.push(message), () => inbox.land("hi")));
  const test0 = agentContext({ model: oneCall("deploy"), tools: { deploy: deploy.tool }, background, scheduler, steerInbox: inbox });
  const { steps } = await withWarnings((message) => void run.push(message), () => runAgentWith(test0));
  expect(yieldOf(steps, "c1")).toMatchObject({ label: "deploy 1", moved: "steer" });
  expect([run.length, sender]).toEqual([1, []]);
});

test("a tool whose moved listener sends to its own agent's inbox moves once, and its end still comes", async () => {
  const scheduler = virtualScheduler(0);
  const inbox = steerInbox([], scheduler);
  let finish: (value: string) => void = () => {};
  const build = tool({
    name: "build",
    description: "Build.",
    parameters: { type: "object" },
    background: { wait: 5 },
    execute: (_args, ctx) => {
      ctx.background!.moved.addEventListener("abort", () => inbox.land("I moved"));
      return new Promise<string>((resolve) => (finish = resolve));
    },
  });
  const background = fakeBackground();
  const { steps, failed } = await runAgentWith(agentContext({ model: oneCall("build"), tools: { build }, background, scheduler, steerInbox: inbox }));
  expect([failed, results(steps).map((step) => (step["background"] as Record<string, unknown>)["moved"])]).toEqual([false, ["window"]]);
  finish("the end");
  expect([background.adopted.length, await background.adopted[0]!.ended]).toEqual([1, { outcome: "done", text: "the end", result: "the end" }]);
});

test("a steer that lands just after the call ended in its window moves nothing: one result, no yield", async () => {
  const steer = new AbortController();
  const writes: string[] = [];
  let done: Promise<unknown> = Promise.resolve();
  const call = { plan: { stem: "build", waitMs: 5_000, ask: null, graceMs: 2_000, timeLimitS: null }, handle: "r/chat/1/0", tool: "build", inbox: "m", node: "chat", replySeq: 1, startedAt: 0, attempt: 1, steered: steer.signal, interrupted: new AbortController().signal };
  const ports = {
    background: fakeBackground(),
    scheduler: virtualScheduler(0),
    invoke: () => (done = Promise.resolve("built")),
    write: (text: string) => void writes.push(text),
  };
  const result = windowed(call, new AbortController().signal, ports);
  // After windowed's own handler on the same promise: the call has just ended.
  await done.then(() => steer.abort());
  await new Promise((settle) => setTimeout(settle, 0));
  expect(await result).toBe("built");
  expect([writes, ports.background.adopted]).toEqual([[], []]);
});

test("a yield whose write throws stops the window's timer", async () => {
  const sleeps: AbortSignal[] = [];
  const base = virtualScheduler(0);
  const scheduler = { now: () => base.now(), sleep: (ms: number, signal?: AbortSignal) => (signal && sleeps.push(signal), base.sleep(ms, signal)) };
  const build = untilAborted();
  const inbox = steerInbox([{ at: 1_000, text: "go" }], base);
  const run = await runAgentWith(agentContext({ model: oneCall("build"), tools: { build: build.tool }, background: fakeBackground(), scheduler, steerInbox: inbox, refuseYields: true }));
  expect(run.failed).toBe(true);
  expect(sleeps.map((signal) => signal.aborted)).toEqual([true]);
});

test("under background_tools a declared tool shows yian's wait, replacing its own, and a resume rebuilds it", async () => {
  const build = slowTool({ wait: 3, maxWait: 60 }, { target: { type: "string" }, wait: { type: "integer" } });
  const model = new ScriptedModel([textReply("done")], CONFIG);
  const { log, env } = await chat(chatLoop({ times: 1 }), { tools: { build: build.tool }, models: serving(model) }, "go");
  expect(model.requests[0]!.tools[0]!.parameters).toEqual({
    type: "object",
    properties: {
      target: { type: "string" },
      wait: {
        type: "number",
        minimum: 0,
        maximum: 60,
        description: "Seconds to wait before moving to the background (default 3, at most 60); 0 runs it in the background at once.",
      },
    },
  });
  expect((await agentCall(log, { nodeId: "loop#0/chat", n: 1 }, { env })).digestMismatch).toBe(false);
  const off = new ScriptedModel([textReply("done")], CONFIG);
  await chat(chatLoop({ times: 1, background: false }), { tools: { build: build.tool }, models: serving(off) }, "go");
  expect((off.requests[0]!.tools[0]!.parameters["properties"] as Record<string, unknown>)["wait"]).toEqual({ type: "integer" });
});

test("yian's wait is checked, clamped and stripped before the tool, and kept for the gate", async () => {
  const build = slowTool({ maxWait: 60 }, { target: { type: "string" } }, { endsAtOnce: true });
  const gated: GatedCall[] = [];
  const model = new ScriptedModel(
    [
      callReply(["build", { target: "a", wait: 999n }, "c1"], ["build", { target: "b", wait: "soon" }, "c2"], ["build", { target: "c", wait: 0n }, "c3"]),
      textReply("done"),
    ],
    CONFIG,
  );
  const beforeToolCall = (call: GatedCall) => void gated.push(call);
  const { log } = await chat(chatLoop({ times: 1 }), { tools: { build: build.tool }, models: serving(model), beforeToolCall }, "go");
  expect(build.calls.map((each) => each.args)).toEqual([{ target: "a" }, { target: "c" }]);
  expect(gated.map((each) => each.arguments)).toEqual([{ target: "a", wait: 999n }, { target: "c", wait: 0n }]);
  expect(toolResultText(model.requests[1]!, "c2")).toBe("`wait` must be seconds, 0 or more");
  expect(yieldOf(stepsOf(log, "loop#0/chat"), "c1")).toBeUndefined(); // it ended in its window
  expect(yieldOf(stepsOf(log, "loop#0/chat"), "c3")).toMatchObject({ moved: "at_once" });
});

test("a call's wait sets its window, clamped to the tool's maxWait", async () => {
  const scheduler = virtualScheduler(0);
  const build = slowTool({ wait: 1, maxWait: 30 });
  const model = new ScriptedModel([callReply(["build", { wait: 999n }, "c1"]), textReply("started")], CONFIG);
  const { steps } = await runAgentWith(agentContext({ model, tools: { build: build.tool }, background: fakeBackground(), scheduler }));
  expect(resultText(steps, "c1")).toContain("30 s so far");
  expect(build.calls[0]!.args).toEqual({});
});

/** A model whose first reply calls each of `names` once, as `c1`, `c2`, ..., then answers `done`. */
const callsTo = (names: readonly string[]) =>
  new ScriptedModel([callReply(...names.map((name, i) => [name, {}, `c${i + 1}`] as [string, JsonObject, string])), textReply("done")], CONFIG);

test("onYield names the label and adds its text; a late, throwing or ill-shaped hook falls back with a warning", async () => {
  const scheduler = virtualScheduler(0);
  const hooks = [
    () => ({ label: "shell 3", text: "$ make\nbuilding..." }),
    () => new Promise<YieldInfo>(() => {}), // past YIAN_BACKGROUND_YIELD_GRACE_SECONDS
    () => {
      throw new Error("no shell");
    },
    () => ({ label: 3 }) as unknown as YieldInfo,
    async () => ({ text: "half way" }), // no label: the declared one, else the tool's name
  ];
  const tools = Object.fromEntries(hooks.map((onYield, i) => [`t${i}`, slowTool({ wait: 0, onYield }, {}, { name: `t${i}` }).tool]));
  const warnings: string[] = [];
  const test0 = agentContext({ model: callsTo(Object.keys(tools)), tools, background: fakeBackground(), scheduler });
  const { steps } = await withWarnings((message) => void warnings.push(message), () => runAgentWith(test0));
  expect(["c1", "c2", "c3", "c4", "c5"].map((id) => yieldOf(steps, id)!["label"])).toEqual(["shell 3", "t1 1", "t2 1", "t3 1", "t4 1"]);
  expect(resultText(steps, "c1")).toEndWith("don't poll it.\n\n$ make\nbuilding...");
  expect(resultText(steps, "c5")).toEndWith("\n\nhalf way");
  expect(resultText(steps, "c2")).toContain("2 s so far"); // the grace, on the run's clock
  expect(warnings).toEqual([
    "tool `t1`'s onYield gave no answer within 2 s, so its call is signed `t1 1`",
    "tool `t2`'s onYield failed (no shell), so its call is signed `t2 1`",
    "tool `t3`'s onYield must give {label?, text?}, each well-formed text, so its call is signed `t3 1`",
  ]);
});

test("a call that ends while its onYield is asked ends in the foreground, with its value or its error", async () => {
  const scheduler = virtualScheduler(0);
  const slowHook = () => scheduler.sleep(1_000).then(() => ({ label: "late 1" }));
  const build = slowTool({ wait: 0, onYield: slowHook }, {}, { endsAfterMs: 500, scheduler, value: backgroundEnd({ reply: "ok", note: "n" }) });
  const background = fakeBackground();
  const { steps } = await runAgentWith(agentContext({ model: oneCall("build"), tools: { build: build.tool }, background, scheduler }));
  expect([yieldOf(steps, "c1"), resultText(steps, "c1")]).toEqual([undefined, "ok"]);
  expect(build.calls[0]!.ctx.background!.moved.aborted).toBe(true); // it started to move
  expect([background.adopted, background.claims()]).toEqual([[], []]);
  const failing = untilAborted({ wait: 0, onYield: () => new Promise<YieldInfo>(() => {}) });
  const cut = new AbortController();
  void scheduler.sleep(500).then(() => cut.abort(new Error("stopped")));
  const stopped = agentContext({ model: oneCall("build"), tools: { build: failing.tool }, background, scheduler });
  const run = await runAgentWith({ ...stopped, ctx: { ...stopped.ctx, signal: cut.signal } });
  expect([run.failed, (run.error as Error).message, yieldOf(run.steps, "c1")]).toEqual([true, "stopped", undefined]);
  expect(background.claims()).toEqual([]);
});

test("a hook's label is checked: one that reads as a person, takes a reserved stem, is in use or reads as one in use falls back", async () => {
  const labels = { people: ["the user"], reserved: { shell: ["terminal_run"] } };
  const hooks: Record<string, () => YieldInfo> = {
    a: () => ({ label: "The User" }),
    b: () => ({ label: "shell 2" }),
    c: () => ({ label: "build 1" }),
    d: () => ({ label: "buiӏd 1" }),
    terminal_run: () => ({ label: "shell 2" }), // the tool the stem is kept for
  };
  const names = Object.keys(hooks);
  const tools = Object.fromEntries(names.map((name) => [name, slowTool({ wait: 0, onYield: hooks[name] }, {}, { name }).tool]));
  const background = fakeBackground({ labels, used: ["build 1"] });
  const warnings: string[] = [];
  const test0 = agentContext({ model: callsTo(names), tools, background });
  const { steps } = await withWarnings((message) => void warnings.push(message), () => runAgentWith(test0));
  expect(names.map((_, i) => yieldOf(steps, `c${i + 1}`)!["label"])).toEqual(["a 1", "b 1", "c 1", "d 1", "shell 2"]);
  expect(warnings).toEqual([
    "tool `a`'s label `The User 1`, whose stem `The User` reads as `the user`, one of the people, so it is signed `a 1`",
    "tool `b`'s label stem `shell` is reserved for terminal_run, so it is signed `b 1`",
    "a background call's label `build 1` is already used, so it is signed `c 1`",
    "a background call's label `buiӏd 1` reads as `build 1`, another call's, so it is signed `d 1`",
  ]);
});

test("an interrupt moves a call in its window, never aborts its ctx.interrupted, and the agent ends interrupted", async () => {
  const scheduler = virtualScheduler(0);
  const build = slowTool({ wait: 5 }, {}, { safe: true });
  const lookup = slowTool(null, {}, { endsOnInterrupt: true, name: "lookup", safe: true }); // no background: the interrupt cuts it
  const inbox = steerInbox([{ at: 1_000, interrupt: true }], scheduler);
  const model = new ScriptedModel([callReply(["build", {}, "c1"], ["lookup", {}, "c2"])], CONFIG);
  const tools = { build: build.tool, lookup: lookup.tool };
  const { output, steps } = await runAgentWith(agentContext({ model, tools, background: fakeBackground(), steerInbox: inbox, scheduler }));
  expect(output).toEqual(new Interrupted(INTERRUPTED_AT));
  expect(yieldOf(steps, "c1")).toMatchObject({ moved: "interrupt" });
  expect(resultText(steps, "c1")).toEndWith("1 s so far). You'll be told when it ends; don't poll it. The interrupt moved it to the background.");
  expect([build.calls[0]!.ctx.interrupted.aborted, build.calls[0]!.ctx.signal.aborted]).toEqual([false, false]);
  expect(lookup.calls[0]!.ctx.interrupted.aborted).toBe(true);
  // The yield, the other call's result, then the honor.
  expect(steps.map((step) => [step["kind"], step["call_id"] ?? null])).toEqual([
    ["model_call", null], ["tool_result", "c1"], ["tool_result", "c2"], ["interrupted", null],
  ]);
});

test("an interrupt during the grace of a call the window is moving keeps its reason, and its yield comes before the honor", async () => {
  const scheduler = virtualScheduler(0);
  const onYield = () => scheduler.sleep(1_000).then(() => ({ text: "half way" }));
  const build = slowTool({ wait: 1, onYield });
  const inbox = steerInbox([{ at: 1_500, interrupt: true }], scheduler);
  const { output, steps } = await runAgentWith(agentContext({ model: oneCall("build"), tools: { build: build.tool }, background: fakeBackground(), steerInbox: inbox, scheduler }));
  expect(output).toEqual(new Interrupted(INTERRUPTED_AT));
  expect(yieldOf(steps, "c1")).toMatchObject({ moved: "window" });
  expect(steps.map((step) => step["kind"])).toEqual(["model_call", "tool_result", "interrupted"]);
});

test("a call moved after an interrupt-cancel that follows its reply is cancelled at its yield, whatever moved it", async () => {
  // Reply 1 calls build `a` (wait 5) and `b` (wait 0, whose hook answers after 1 s). An interrupt
  // that cancels background calls lands at 0.4 s, while `b` moves and `a` is in its window.
  const scheduler = virtualScheduler(0);
  const cancels = new Map<string, number>();
  void scheduler.sleep(400).then(() => cancels.set("m", INTERRUPTED_AT)); // the record, before the interrupt reaches the agent
  const inbox = steerInbox([{ at: 400, interrupt: true }], scheduler);
  const onYield = (args: Record<string, unknown>) => (args["name"] === "b" ? scheduler.sleep(1_000).then(() => ({ text: "half" })) : {});
  const build = slowTool({ wait: 5, onYield }, { name: { type: "string" } }, { safe: true });
  const background = fakeBackground({ cancels });
  const model = new ScriptedModel([callReply(["build", { name: "a" }, "c1"], ["build", { name: "b", wait: 0 }, "c2"])], CONFIG);
  const { output, steps } = await runAgentWith(agentContext({ model, tools: { build: build.tool }, background, steerInbox: inbox, scheduler }));
  expect(output).toEqual(new Interrupted(INTERRUPTED_AT));
  expect(yieldOf(steps, "c1")).toMatchObject({ moved: "interrupt", cancelled: true, label: "build 1" });
  expect(yieldOf(steps, "c2")).toMatchObject({ moved: "at_once", cancelled: true }); // moved before the press, cancelled all the same
  expect([resultText(steps, "c1"), resultText(steps, "c2")]).toEqual(["Cancelled by the interrupt after 0 s.", "Cancelled by the interrupt after 1 s."]);
  expect(build.calls.map((call) => (call.ctx.signal.reason as BackgroundCancelled).why)).toEqual(["interrupt", "interrupt"]);
  expect([background.adopted, background.claims()]).toEqual([[], []]);
  // A press before the reply cancels nothing it moves.
  const later = fakeBackground({ cancels: new Map([["m", 0]]) });
  const { steps: kept } = await runAgentWith(agentContext({ model: oneCall("build"), tools: { build: slowTool({ wait: 0 }).tool }, background: later }));
  expect(yieldOf(kept, "c1")).toMatchObject({ cancelled: false });
  expect(later.adopted).toHaveLength(1);
});

test("an adopted call carries its tool's recorded time limit: its own, else the setting's, and none for null", async () => {
  const cases: [BackgroundOptions, number | null][] = [[{ wait: 0 }, 1800], [{ wait: 0, timeLimit: 60 }, 60], [{ wait: 0, timeLimit: null }, null]];
  for (const [declared, limit] of cases) {
    const background = fakeBackground();
    await runAgentWith(agentContext({ model: oneCall("build"), tools: { build: slowTool(declared).tool }, background }));
    expect(background.adopted[0]!.timeLimitS).toBe(limit);
  }
});

test("a call in background mode that rejects with an abort as it moves fails: no interrupt reached its tool", async () => {
  const scheduler = virtualScheduler(0);
  const build = tool({
    name: "build",
    description: "Build.",
    parameters: { type: "object" },
    background: { wait: 5, onYield: () => new Promise<YieldInfo>(() => {}) },
    execute: (_args, ctx) =>
      new Promise((_resolve, reject) => {
        ctx.background!.moved.addEventListener("abort", () => reject(new DOMException("stream stopped", "AbortError")), { once: true });
      }),
  });
  const inbox = steerInbox([{ at: 1_000, interrupt: true }], scheduler);
  const run = await runAgentWith(agentContext({ model: oneCall("build"), tools: { build }, background: fakeBackground(), steerInbox: inbox, scheduler }));
  expect([run.failed, (run.error as Error).name, yieldOf(run.steps, "c1")]).toEqual([true, "AbortError", undefined]);
});

test("over the cap a background-mode call is refused before the gate, with a text that points to the built-ins", async () => {
  install({ ...BUILTIN, modelRetries: 0, backgroundMaxOpen: 2 });
  const gated: string[] = [];
  const beforeToolCall = (call: GatedCall) => void gated.push(call.callId);
  const build = slowTool({ wait: 0 });
  const background = fakeBackground({ open: ["build 1"] }); // one already open on m
  const { steps } = await runAgentWith(agentContext({ model: callsTo(["build", "build"]), tools: { build: build.tool }, background, beforeToolCall }));
  expect(yieldOf(steps, "c1")).toMatchObject({ label: "build 2" });
  expect(resultText(steps, "c2")).toBe("2 background calls are open: wait on one with background_wait, or stop one with background_cancel.");
  expect(gated).toEqual(["r/chat/1/0"]);
  expect(build.calls).toHaveLength(1);
});

test("the cap counts a group's earlier background-mode calls from their check, before any moved", async () => {
  install({ ...BUILTIN, modelRetries: 0, backgroundMaxOpen: 2 });
  const build = slowTool({ wait: 0 }, {}, { safe: true });
  const lookup = slowTool(null, {}, { endsAtOnce: true, name: "lookup", safe: true }); // never in background mode
  const model = callsTo(["build", "lookup", "build", "build"]);
  const { steps } = await runAgentWith(agentContext({ model, tools: { build: build.tool, lookup: lookup.tool }, background: fakeBackground() }));
  expect(["c1", "c2", "c3"].map((id) => yieldOf(steps, id)?.["label"] ?? null)).toEqual(["build 1", null, "build 2"]);
  expect(resultText(steps, "c4")).toBe("2 background calls are open: wait on one with background_wait, or stop one with background_cancel.");
});

test("the cap leaves out a reply's earlier calls that ended in their window or were refused", async () => {
  install({ ...BUILTIN, modelRetries: 0, backgroundMaxOpen: 1 });
  // Each runs alone: the first ends in its window, so the second is under the cap.
  const quick = slowTool({ wait: 5 }, {}, { endsAtOnce: true });
  const first = await runAgentWith(agentContext({ model: callsTo(["build", "build"]), tools: { build: quick.tool }, background: fakeBackground() }));
  expect([resultText(first.steps, "c1"), resultText(first.steps, "c2")]).toEqual(["built", "built"]);
  // A refused call never runs, so it doesn't count either.
  install({ ...BUILTIN, modelRetries: 0, backgroundMaxOpen: 2 });
  const slow = slowTool({ wait: 0 });
  const model = new ScriptedModel([callReply(["build", { wait: "soon" }, "c1"], ["build", {}, "c2"]), textReply("done")], CONFIG);
  const second = await runAgentWith(agentContext({ model, tools: { build: slow.tool }, background: fakeBackground({ open: ["build 1"] }) }));
  expect(yieldOf(second.steps, "c2")).toMatchObject({ label: "build 2" });
});

test("a call refused at the cap is written before its group's calls start, and its result keeps call order", async () => {
  install({ ...BUILTIN, modelRetries: 0, backgroundMaxOpen: 1 });
  const build = slowTool({ wait: 5 }, {}, { endsAtOnce: true, safe: true });
  const { steps, model } = await runAgentWith(agentContext({ model: callsTo(["build", "build"]), tools: { build: build.tool }, background: fakeBackground() }));
  // The first was in its window at the second's check, so it counted then.
  expect(steps.filter((step) => step["kind"] === "tool_result").map((step) => [step["call_id"], step["closed"] ?? null])).toEqual([
    ["c2", "refused"],
    ["c1", null],
  ]);
  expect(model.requests[1]!.messages.slice(-2).map((message) => (message.parts[0] as ToolResultPart).callId)).toEqual(["c1", "c2"]);
  expect(build.calls).toHaveLength(1);
});

test("a hook's text or a progress that isn't well-formed text is left out, with a warning", async () => {
  const scheduler = virtualScheduler(0);
  const hooked = tool({
    name: "build",
    description: "Build.",
    parameters: { type: "object" },
    background: { wait: 1, label: "maker", onYield: () => ({ label: "shell 3", text: "a \uD800 b" }) },
    execute: (_args, ctx) => {
      ctx.background!.progress("compiling");
      return new Promise(() => {});
    },
  });
  const progressed = tool({
    name: "deploy",
    description: "Deploy.",
    parameters: { type: "object" },
    background: { wait: 1 },
    execute: (_args, ctx) => {
      ctx.background!.progress("uploading");
      ctx.background!.progress("a \uDC00 b");
      return new Promise(() => {});
    },
  });
  const warnings: string[] = [];
  const test0 = agentContext({ model: callsTo(["build", "deploy"]), tools: { build: hooked, deploy: progressed }, background: fakeBackground(), scheduler });
  const { steps, failed } = await withWarnings((message) => void warnings.push(message), () => runAgentWith(test0));
  expect(failed).toBe(false);
  expect([yieldOf(steps, "c1")!["label"], resultText(steps, "c1")!.endsWith("\n\ncompiling")]).toEqual(["build 1", true]);
  expect(resultText(steps, "c2")!.endsWith("\n\nuploading")).toBe(true);
  expect(warnings).toEqual([
    "tool `build`'s onYield must give {label?, text?}, each well-formed text, so its call is signed `build 1`",
    "tool `deploy`'s progress isn't well-formed text, so it is left out",
  ]);
});

test("a hook that fails warns once, even when its fallback label is refused too", async () => {
  const build = slowTool({ wait: 0, onYield: () => { throw new Error("no shell"); } });
  const background = fakeBackground({ labels: { people: ["Build 1"], reserved: {} } });
  const warnings: string[] = [];
  const test0 = agentContext({ model: oneCall("build"), tools: { build: build.tool }, background });
  const { steps } = await withWarnings((message) => void warnings.push(message), () => runAgentWith(test0));
  expect(yieldOf(steps, "c1")).toMatchObject({ label: "build 2" });
  expect(warnings).toEqual(["tool `build`'s onYield failed (no shell), so its call is signed `build 2`"]);
});

test("a tool's call lists the agent's open calls, with how long they ran, their progress and where they run", async () => {
  // build 1 and build 3 run here, their notes held; build 2's owner is another process; build 0 settled.
  const background = fakeBackground({ used: ["build 0"], open: ["build 1", "build 2", "build 3"], here: { "build 1": "40%", "build 3": null }, held: true });
  const lookup = slowTool(null, {}, { endsAtOnce: true, name: "lookup" });
  await runAgentWith(agentContext({ model: oneCall("lookup"), tools: { lookup: lookup.tool }, background }));
  expect(lookup.calls[0]!.ctx.backgroundCalls!.list().map(({ handle, label, startedAt, here, progress, held }) => [handle, label, startedAt, here, progress, held])).toEqual([
    ["r/earlier/1/0", "build 1", 0, true, "40%", true],
    ["r/earlier/2/0", "build 2", 0, false, null, false],
    ["r/earlier/3/0", "build 3", 0, true, null, true],
  ]);
  // Under background_tools: false a call gets none.
  await runAgentWith(agentContext({ model: oneCall("lookup"), tools: { lookup: lookup.tool }, background, backgroundTools: false }));
  expect(lookup.calls[1]!.ctx.backgroundCalls).toBeNull();
});

test("a tool claims one of the agent's background calls under its own call id, and show() comes only after the end", async () => {
  const background = fakeBackground({ open: ["build 1"], here: { "build 1": null } });
  const H1 = "r/earlier/0/0";
  const shown: unknown[] = [];
  const read = tool({
    name: "read",
    description: "Read a build's end.",
    parameters: { type: "object" },
    execute: async (_args, ctx) => {
      const claim = ctx.backgroundCalls!.claim(H1);
      try {
        claim.show();
      } catch (error) {
        shown.push((error as Error).message);
      }
      background.end(H1, { outcome: "done", text: "build 1 (handle …) ended after 3 s: done.\n\nok" });
      shown.push(await claim.ended);
      claim.show();
      expect(() => ctx.backgroundCalls!.claim("r/elsewhere/0/0")).toThrow("'r/elsewhere/0/0' is not a call this process runs on inbox 'm'");
      return "read it";
    },
  });
  await runAgentWith(agentContext({ model: oneCall("read"), tools: { read }, background }));
  expect(shown).toEqual(["show() comes after the call has ended", { outcome: "done", text: "build 1 (handle …) ended after 3 s: done.\n\nok" }]);
  expect(background.claimed).toEqual([["r/chat/1/0", H1]]);
});

test("under background_tools the three built-ins are granted after the tools, never asked about, and rebuilt", async () => {
  const gated: GatedCall[] = [];
  const on = new ScriptedModel([callReply(["background_list", {}, "c1"]), textReply("ok")], CONFIG);
  const beforeToolCall = (call: GatedCall) => void gated.push(call);
  const { log, env } = await chat(chatLoop({ times: 1 }), { tools: { build: slowTool().tool }, models: serving(on), beforeToolCall }, "go");
  expect(on.requests[0]!.tools.map((spec) => spec.name)).toEqual(["build", "background_list", "background_wait", "background_cancel"]);
  expect(on.requests[0]!.tools[2]!.parameters["properties"]).toMatchObject({ seconds: { type: "number", minimum: 0, maximum: 120 } });
  expect(on.requests[0]!.tools[2]!.description).toEndWith("A call whose end it returns gets no note.");
  expect(gated).toEqual([]);
  expect((await agentCall(log, { nodeId: "loop#0/chat", n: 1 }, { env })).digestMismatch).toBe(false);
  const off = new ScriptedModel([textReply("ok")], CONFIG);
  await chat(chatLoop({ times: 1, background: false }), { tools: { build: slowTool().tool }, models: serving(off) }, "go");
  expect(off.requests[0]!.tools.map((spec) => spec.name)).toEqual(["build"]);
});

test("the cap's text points to the built-ins", () => {
  expect(capRefusal(7)).toBeNull();
  expect(capRefusal(8)).toBe("8 background calls are open: wait on one with background_wait, or stop one with background_cancel.");
  install({ ...BUILTIN, backgroundMaxOpen: 1 });
  expect(capRefusal(1)).toBe("1 background call is open: wait on one with background_wait, or stop one with background_cancel.");
});

test("background_list lists the agent's open calls with how long they ran, their progress and where they run", async () => {
  // build 1 and build 3 run here, their notes held; build 2's owner is another process; build 0 settled.
  const background = fakeBackground({ used: ["build 0"], open: ["build 1", "build 2", "build 3"], here: { "build 1": "40%", "build 3": null }, held: true });
  const { steps } = await runAgentWith(agentContext({ model: oneCall("background_list"), background, scheduler: virtualScheduler(12_000) }));
  expect(resultText(steps, "c1")).toBe(
    "3 background calls are open:\n" +
      "- build 1 (handle `r/earlier/1/0`), build, running 12 s, here (its note held), last output: 40%\n" +
      "- build 2 (handle `r/earlier/2/0`), build, running 12 s, in another process\n" +
      "- build 3 (handle `r/earlier/3/0`), build, running 12 s, here (its note held)",
  );
  const none = await runAgentWith(agentContext({ model: oneCall("background_list"), background: fakeBackground() }));
  expect(resultText(none.steps, "c1")).toBe("No background calls are open.");
});

/** The handles of `fakeBackground`'s first two open calls, `build 1` and `build 2`. */
const [B1, B2] = ["r/earlier/0/0", "r/earlier/1/0"];

/**
 * Run an agent whose reply calls `background_wait` with `args` as `w1`, `build 1` and `build 2`
 * running here unless `open` says otherwise, on a virtual clock: `end` ends a call so many
 * milliseconds in, and `events` land in its steer inbox.
 */
async function waitRun(
  args: JsonObject,
  options: { end?: [string, number]; events?: SteerAt[]; open?: string[]; here?: Record<string, null>; ended?: string[]; claimed?: string[] } = {},
) {
  const scheduler = virtualScheduler(0);
  const open = options.open ?? ["build 1", "build 2"];
  const here = options.here ?? Object.fromEntries(open.map((label) => [label, null]));
  const background = fakeBackground({ open, here, ended: options.ended, claimed: options.claimed });
  if (options.end !== undefined) {
    const [handle, at] = options.end;
    void scheduler.sleep(at).then(() => background.end(handle, { outcome: "done", text: `${handle} ended after 3 s: done.\n\nok` }));
  }
  const model = new ScriptedModel([callReply(["background_wait", args, "w1"]), textReply("done")], CONFIG);
  const inbox = steerInbox(options.events ?? [], scheduler);
  return { ...(await runAgentWith(agentContext({ model, background, steerInbox: inbox, scheduler }))), background, scheduler };
}

test("background_wait returns at the first end, which it shows, or at a steer, or at its seconds", async () => {
  const ends = await waitRun({}, { end: [B2, 3_000] });
  expect(resultText(ends.steps, "w1")).toBe(`${B2} ended after 3 s: done.\n\nok`);
  expect(ends.steps.find((step) => step["call_id"] === "w1")!["shows"]).toEqual([{ handle: B2, outcome: "done" }]);
  expect([ends.background.claimed, ends.background.lapsed]).toEqual([[["r/chat/1/0", B1], ["r/chat/1/0", B2]], [["r/chat/1/0", [B2]]]]);
  const steered = await waitRun({ seconds: 30 }, { events: [{ at: 2_000, text: "hi" }] });
  expect(resultText(steered.steps, "w1")).toBe("A new message came; 2 background calls are still running.");
  expect(steered.steps.find((step) => step["call_id"] === "w1")).not.toHaveProperty("shows");
  expect(steered.background.lapsed).toEqual([["r/chat/1/0", []]]);
  const timed = await waitRun({ seconds: 999 });
  expect(resultText(timed.steps, "w1")).toBe("Still running after 120 s: build 1, build 2."); // clamped to the max wait
  expect(timed.scheduler.now()).toBe(120_000);
  const one = await waitRun({ handles: [B1], seconds: 1n as unknown as number });
  expect([resultText(one.steps, "w1"), one.background.claimed]).toEqual(["Still running after 1 s: build 1.", [["r/chat/1/0", B1]]]);
  const none = await waitRun({}, { open: [] });
  expect(resultText(none.steps, "w1")).toBe("No background calls are open.");
  // An interrupt ends it as it ends any call, and the agent ends interrupted.
  const cut = await waitRun({}, { events: [{ at: 2_000, interrupt: true }] });
  expect(resultText(cut.steps, "w1")).toBe(TOOL_INTERRUPTED_OUTCOME);
  expect(cut.output).toBeInstanceOf(Interrupted);
  // Bad arguments are the call's error.
  const refusals: [JsonObject, string][] = [
    [{ seconds: -1 }, "`seconds` must be seconds, 0 or more"],
    [{ handles: "all" }, "`handles` must be a list of call handles"],
    [{ handles: [] }, "`handles` must name at least one call"],
    [{ handles: ["r/other/1/0"] }, "r/other/1/0 is not one of your background calls."],
  ];
  for (const [args, error] of refusals) {
    const bad = await waitRun(args);
    expect([resultText(bad.steps, "w1"), bad.steps.find((step) => step["call_id"] === "w1")!["is_error"]]).toEqual([error, true]);
  }
});

test("background_wait reads a call that has ended from the log, its result in full, lists the others still running, and waits on another process's", async () => {
  // build 1 ended with a long result, build 2's end a claimer showed, build 3 runs in another process.
  const background = fakeBackground({ used: ["build 1", "build 2"], open: ["build 3"], results: { "build 1": "x".repeat(20_000), "build 2": "read: ok" } });
  const [b1, b2, b3] = ["r/earlier/0/0", "r/earlier/1/0", "r/earlier/2/0"];
  const model = new ScriptedModel(
    [callReply(["background_wait", { handles: [b1] }, "w1"]), callReply(["background_wait", { handles: [b2, b3] }, "w2"]), callReply(["background_wait", {}, "w3"]), textReply("done")],
    CONFIG,
  );
  const scheduler = virtualScheduler(0);
  const { steps } = await runAgentWith(agentContext({ model, background, scheduler }));
  expect(resultText(steps, "w1")).toBe(`build 1 (handle \`${b1}\`) has ended: done.\n\n${"x".repeat(20_000)}`);
  expect(resultText(steps, "w2")).toBe(`build 2 (handle \`${b2}\`) has ended: done.\n\nread: ok\n\nbuild 3 (handle \`${b3}\`) is still running.`);
  // Nothing to claim: it waits for a steer, which its note would be, or its seconds.
  expect(resultText(steps, "w3")).toBe(`Still running after 120 s: build 3.\nbuild 3 (handle \`${b3}\`) is running in another process; its note will come.`);
  expect(scheduler.now()).toBe(120_000);
  expect(background.claimed).toEqual([]);
  expect(steps.find((step) => step["call_id"] === "w1")).not.toHaveProperty("shows");
});

test("background_cancel cancels one call, says how a settled one ended, and refuses a call not the agent's", async () => {
  const build = slowTool({ wait: 0 });
  const handle = "r/loop#0/chat/1/0";
  const cancels = [handle, handle, "r/other/1/0"].map((each, i) => callReply(["background_cancel", { handle: each }, `x${i + 1}`]));
  const model = new ScriptedModel([callReply(["build", {}, "c1"]), ...cancels, textReply("done")], CONFIG);
  const { log } = await chat(chatLoop({ times: 1 }), { runId: "r", tools: { build: build.tool }, models: serving(model) }, "go");
  const records = readRunLog(log).filter(({ record }) => record instanceof BackgroundCancelledRecord);
  expect(records.map(({ record }) => record)).toMatchObject([
    { inbox: "m", handles: [handle], why: "model", by: { kind: "agent", name: "loop/chat", run: "r", node: "loop#0/chat" } },
  ]);
  const steps = stepsOf(log, "loop#0/chat");
  expect(resultText(steps, "x1")).toBe("Cancelled build 1.");
  expect(resultText(steps, "x2")).toBe("build 1 has already ended: cancelled.");
  expect([resultText(steps, "x3"), steps.find((step) => step["call_id"] === "x3")!["is_error"]]).toEqual(["r/other/1/0 is not one of your background calls.", true]);
  expect((build.calls[0]!.ctx.signal.reason as BackgroundCancelled).why).toBe("model");
  // A bad handle is the call's error too.
  const bad = new ScriptedModel([callReply(["background_cancel", { handle: 7 }, "x1"]), textReply("done")], CONFIG);
  const { log: second } = await chat(chatLoop({ times: 1 }), { tools: { build: build.tool }, models: serving(bad) }, "go");
  expect(resultText(stepsOf(second, "loop#0/chat"), "x1")).toBe("`handle` must be a call's handle");
});

test("background_wait tells a call whose end came here from one another call waits on, claims the rest, and waits", async () => {
  // build 1 ended here, its note on its way; another call's claim holds build 2; build 3 runs here; build 4 elsewhere.
  const open = ["build 1", "build 2", "build 3", "build 4"];
  const here = { "build 1": null, "build 2": null, "build 3": null };
  const lines =
    "build 1 (handle `r/earlier/0/0`) has ended; its note will come.\n" +
    "build 2 (handle `r/earlier/1/0`) is still running; another call is waiting on it.\n" +
    "build 4 (handle `r/earlier/3/0`) is running in another process; its note will come.";
  const timed = fakeBackground({ open, here, ended: ["build 1"], claimed: ["build 2"] });
  const model = new ScriptedModel([callReply(["background_wait", { seconds: 10 }, "w1"]), textReply("done")], CONFIG);
  const { steps } = await runAgentWith(agentContext({ model, background: timed }));
  expect(resultText(steps, "w1")).toBe(`Still running after 10 s: build 2, build 3, build 4.\n${lines}`);
  expect(timed.claimed).toEqual([["r/chat/1/0", "r/earlier/2/0"]]);
  const steered = await waitRun({ seconds: 30 }, { events: [{ at: 2_000, text: "hi" }], open, here, ended: ["build 1"], claimed: ["build 2"] });
  expect(resultText(steered.steps, "w1")).toBe(`A new message came; 3 background calls are still running.\n${lines}`);
  // With nothing to claim it waits too: the notes come as steers.
  const ended = await waitRun({ seconds: 5 }, { open: ["build 1"], here: { "build 1": null }, ended: ["build 1"] });
  expect(resultText(ended.steps, "w1")).toBe("build 1 (handle `r/earlier/0/0`) has ended; its note will come.");
  expect(ended.scheduler.now()).toBe(5_000);
});
