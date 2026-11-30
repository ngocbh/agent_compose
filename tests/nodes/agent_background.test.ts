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
import { ScriptedModel } from "../../src/llm/testing.ts";
import { windowed } from "../../src/nodes/agent/background.ts";
import { CapabilityFault, Output } from "../../src/nodes/base.ts";
import { virtualScheduler, withWarnings } from "../../src/platform.ts";
import { runFlow } from "../../src/run.ts";
import { BackgroundState } from "../../src/runtime/background.ts";
import { BackgroundOwners } from "../../src/runtime/background_owner.ts";
import { backgroundEnd } from "../../src/tools/background.ts";
import { pending, type ToolContext } from "../../src/tools/context.ts";
import { tool } from "../../src/tools/function_tools.ts";
import {
  agentContext,
  chat,
  chatLoop,
  fakeBackground,
  freshLog,
  oneCall,
  resultText,
  runAgentWith,
  slowTool,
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
  expect(yieldOf(steps, "c1")).toEqual({ handle: "r/chat/1/0", inbox: "m", tool: "build", label: "build 1", owner: "o1", moved: "window", cancelled: false });
  expect(results(steps)[0]).toMatchObject({ output: text, is_error: false, started_at: "1970-01-01T00:00:00.000Z" });
  // The finished event carries what the model reads.
  expect(test.events.filter((event) => event instanceof ToolCallFinished).map((event) => (event as ToolCallFinished).result)).toEqual([text]);
  expect(build.calls[0]!.ctx.background!.moved.aborted).toBe(true);
  build.calls[0]!.ctx.background!.progress("40%"); // a later progress changes nothing recorded
  expect(results(steps)).toHaveLength(1);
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
  const { steps } = await runAgentWith(agentContext({ model: oneCall("build"), tools: { build }, background: fakeBackground(), scheduler }));
  expect(resultText(steps, "c1")).toEndWith("don't poll it.\n\nlinking 3 of 4");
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

test("in a run, a background-mode call runs to its end until the run hands its agents a background owner", async () => {
  const build = slowTool({ wait: 0 }, {}, { endsAtOnce: true });
  const model = new ScriptedModel([callReply(["build", {}, "c1"]), textReply("built it")], CONFIG);
  const { log, result } = await chat(chatLoop({ times: 1 }), { tools: { build: build.tool }, models: serving(model) }, "go");
  expect(result.output).toBe("built it");
  expect(build.calls[0]!.ctx.background).toBeNull();
  expect(resultText(stepsOf(log, "loop#0/chat"), "c1")).toBe("built");
  expect(yieldOf(stepsOf(log, "loop#0/chat"), "c1")).toBeUndefined();
});

test("a yield whose write throws gives its label back", async () => {
  const background = fakeBackground();
  const build = slowTool({ wait: 0 });
  const cut = await runAgentWith(agentContext({ model: oneCall("build"), tools: { build: build.tool }, background, refuseYields: true }));
  expect(cut.failed).toBe(true);
  expect(background.claimLabel("build", "build").label).toBe("build 1");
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
  // The real owner's claim, over a run whose map holds `build 1`, so the stem `Build` falls back with a warning.
  const owner = new BackgroundOwners({ deliver: async () => ({ seq: 1 }), timers: virtualScheduler(0) });
  const log = owner.forLog("/runs/r.jsonl", { runId: "r", delivery: null, scheduler: virtualScheduler(0), limits: { noteChars: 100, maxEventBytes: 1_000 } });
  const map = new BackgroundState();
  map.calls.set("r/old/1/0", { handle: "r/old/1/0", inbox: "m", tool: "build", label: "build 1", node: "old", owner: "o1", startedAt: 0, yieldSeq: 3, moved: "window", state: "settled", outcome: "done", delivered: "note", settledAt: 4 });
  const background = { ...fakeBackground(), claimLabel: (stem: string, tool: string) => log.claimLabel(stem, map, tool) };
  const scheduler = virtualScheduler(0);
  const deploy = untilAborted({ wait: 5, label: "Build" }, "deploy");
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
  const call = { plan: { stem: "build", waitMs: 5_000 }, handle: "r/chat/1/0", tool: "build", inbox: "m", node: "chat", startedAt: 0, steered: steer.signal };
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

test("an agent evaluated in runFlow's own segment keeps a background-mode call in the foreground too", async () => {
  const build = slowTool({ wait: 0 }, {}, { endsAtOnce: true });
  const model = new ScriptedModel([callReply(["build", {}, "c1"]), textReply("built it")], CONFIG);
  const log = freshLog();
  const flow = await loadFlow(withChat("direct", "", "", "${chat.output}"));
  const result = await runFlow(flow, {}, { tools: { build: build.tool }, models: serving(model), env: hostEnv(dirname(log)), log });
  expect([result.output, build.calls[0]!.ctx.background]).toEqual(["built it", null]);
  expect(yieldOf(stepsOf(log, "chat"), "c1")).toBeUndefined();
});
