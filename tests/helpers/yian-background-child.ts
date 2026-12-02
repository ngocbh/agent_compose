/**
 * The other process of the tests of background calls across processes: it owns background calls
 * of a run while the test's process cancels them, ends the run, or takes them up once it exits.
 *
 * Run as `bun --no-install tests/helpers/yian-background-child.ts <log> <op>` (or with Node):
 *
 * - `move-and-wait`, for `background_host.test.ts`'s watch tests: it starts the two-turn chat loop
 *   of `background_flows.ts`'s `chatLoop({times: 2})` at `<log>`, sends `go` and advances: the
 *   agent calls `build` (`slowTool({wait: 0})`'s spec), whose call moves at once and runs until its
 *   signal aborts, then answers, and the run waits at its take. It writes `moved`, then, once the
 *   call's signal aborts, `aborted: <reason's name> <its why>`, and exits 0.
 * - `move-and-exit`, for `tests/e2e/background_calls.test.ts`'s restart: it starts the flow the
 *   test wrote to `flow.yaml` beside `<log>`, as run `r`, sends `go` and advances: the agent calls
 *   the host tool `crawl` (moves at once, runs until its signal aborts, not resumable) and the
 *   module tool `build` the flow imports, then answers. It writes `moved` and exits 0 at once,
 *   without detaching, as a process that crashes leaves its calls.
 *
 * It exits 2 after 20 seconds in any case. It imports no test fixture, since those import
 * `bun:test`.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { loadFlow } from "../../src/compose/loader.ts";
import { Message, Response, TextPart, ToolCallPart } from "../../src/llm/messages.ts";
import { ScriptedModel } from "../../src/llm/testing.ts";
import { advance, runFlow, send } from "../../src/run.ts";
import { tool } from "../../src/tools/function_tools.ts";

// A bound, so a stuck child can't outlive its test.
setTimeout(() => process.exit(2), 20_000).unref();
// The owner's timers hold nothing open: the host keeps its process alive while a call runs.
const alive = setInterval(() => {}, 1_000);

const [log, op] = process.argv.slice(2) as [string, string];
if (op !== "move-and-wait" && op !== "move-and-exit") throw new Error(`unknown op ${op}`);
// The test's `hostEnv(dirname(log))`, so both processes record and check the same values.
const env = (name: string) => (name === "YIAN_AUTH_FILE" ? join(dirname(log), "auth.json") : undefined);

const reply = (...parts: (TextPart | ToolCallPart)[]) =>
  new Response({ message: new Message({ role: "assistant", parts }), finishReason: parts[0] instanceof TextPart ? "stop" : "tool_calls" });
const call = (id: string, name: string) => new ToolCallPart({ id, name, arguments: {} });

if (op === "move-and-exit") {
  // The test's `slowTool({wait: 0}, {}, {name: "crawl"})` spec, so a resume finds the tool unchanged.
  const crawl = tool({
    name: "crawl",
    description: "Build.",
    parameters: { type: "object", properties: {} },
    background: { wait: 0 },
    resumable: false,
    isConcurrencySafe: null,
    execute: (_args, ctx) => new Promise((resolve) => ctx.signal.addEventListener("abort", () => resolve("stopped"))),
  });
  const model = new ScriptedModel([reply(call("c1", "crawl"), call("c2", "build")), reply(new TextPart("started"))], {
    provider: "openai",
    model: "test-model",
  });
  const options = { log, env, tools: { crawl }, models: { env, createModel: () => model } };
  const flow = await loadFlow(readFileSync(join(dirname(log), "flow.yaml"), "utf8"), { searchPaths: [dirname(log)] });
  await runFlow(flow, {}, { ...options, runId: "r" });
  await send(log, "m", { role: "user", parts: [{ type: "text", text: "go" }] }, { env });
  const result = await advance(options);
  const moved = result.status === "waiting" && result.background.length === 2;
  process.stdout.write(moved ? "moved\n" : `not moved: ${result.status}\n`, () => process.exit(moved ? 0 : 1));
  await new Promise(() => {});
}

const build = tool({
  name: "build",
  description: "Build.",
  parameters: { type: "object", properties: {} },
  background: { wait: 0 },
  resumable: false,
  isConcurrencySafe: null,
  execute: (_args, ctx) =>
    new Promise((resolve) => {
      ctx.signal.addEventListener("abort", () => {
        const reason = ctx.signal.reason as { name: string; why?: string };
        clearInterval(alive);
        // On the next tick, once its owner, which aborted it, has let its lease go.
        process.stdout.write(`aborted: ${reason.name} ${reason.why ?? ""}\n`, () => setImmediate(() => process.exit(0)));
        resolve("stopped");
      });
    }),
});

const model = new ScriptedModel(
  [reply(call("c1", "build")), reply(new TextPart("started"))],
  { provider: "openai", model: "test-model" },
);
const options = { log, env, tools: { build }, models: { env, createModel: () => model } };

const flow = await loadFlow(`
id: bg
name: bg
llm_config: {provider: openai, model: test-model}
input:
  m: !Inbox(Message)
nodes:
  loop:
    kind: loop
    input:
      m: \${input.m}
      said: !Optional(str) null
    times: 2
    nodes:
      heard: {kind: call, call: take, input: {from: "\${input.m}", take: all}}
      chat:
        kind: agent
        input: {got: "\${heard.output.events}"}
        prompt: "heard \${got}"
        tools: [build]
        steer_inbox: \${input.m}
        background_tools: true
        output: !Optional(str)
    output:
      said: \${chat.output}
output: \${loop.output.said}
`);
await runFlow(flow, {}, options);
await send(log, "m", { role: "user", parts: [{ type: "text", text: "go" }] }, { env });
const result = await advance(options);
process.stdout.write(result.status === "waiting" && result.background.length === 1 ? "moved\n" : `not moved: ${result.status}\n`);
