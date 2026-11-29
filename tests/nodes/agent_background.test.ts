/**
 * An AGENT's calls in background mode: the tool declares `background:` and the agent sets
 * `background_tools: true`. A call runs in a window of its tool's `wait`; one that ends in it is an
 * ordinary result, and one still running at its end, at once for a `wait` of 0, or when a steer
 * lands, moves to the background: its yield is recorded, the model reads "still running", and the
 * process adopts it. Driven through `runAgent` directly, with a stand-in `NodeBackground`.
 */

import { expect, test } from "bun:test";

import { loadFlow } from "../../src/compose/loader.ts";
import { ScriptedModel } from "../../src/llm/testing.ts";
import { virtualScheduler } from "../../src/platform.ts";
import { runFlow } from "../../src/run.ts";
import {
  agentContext,
  chat,
  fakeBackground,
  oneCall,
  runAgentWith,
  slowTool,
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
