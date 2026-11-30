/**
 * An AGENT's calls in background mode: the tool declares `background:` and the agent sets
 * `background_tools: true`. A call runs in a window of its tool's `wait`; one that ends in it is an
 * ordinary result, and one still running at its end, at once for a `wait` of 0, or when a steer
 * lands, moves to the background: its yield is recorded, the model reads "still running", and the
 * process adopts it. Driven through `runAgent` directly, with a stand-in `NodeBackground`.
 */

import { expect, test } from "bun:test";

import { loadFlow } from "../../src/compose/loader.ts";
import { ModelCallStarted, ToolCallFinished } from "../../src/events.ts";
import { ScriptedModel } from "../../src/llm/testing.ts";
import { Output } from "../../src/nodes/base.ts";
import { virtualScheduler } from "../../src/platform.ts";
import { runFlow } from "../../src/run.ts";
import { backgroundEnd } from "../../src/tools/background.ts";
import { pending } from "../../src/tools/context.ts";
import { tool } from "../../src/tools/function_tools.ts";
import {
  agentContext,
  chat,
  chatLoop,
  fakeBackground,
  oneCall,
  resultText,
  runAgentWith,
  slowTool,
  steerInbox,
  stepsOf,
  toolResultText,
  yieldOf,
} from "../helpers/background_flows.ts";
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
