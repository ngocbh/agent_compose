/**
 * The other process of `run_tool_modules.test.ts`'s exit test: a host whose tool module call in
 * the background passed its time limit, while the module's function ignores the stop and never
 * returns.
 *
 * Run as `bun --no-install tests/helpers/yian-module-child.ts <dir>` (or with Node). It writes the
 * module `build.ts` into `<dir>` (`background: {wait: 0, timeLimit: 1}`), starts a chat loop
 * granting it at `<dir>/run.jsonl`, sends `go` and advances: the call moves at once. Once its end
 * note (`timed_out`) is in the log it writes `ended` and returns from its main, so the process exits
 * once nothing holds it, long before the 10 s grace its kept thread gives the stuck call. It exits 2
 * after 20 seconds in any case. It imports no test fixture, since
 * those import `bun:test`.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { loadFlow } from "../../src/compose/loader.ts";
import { Message, Response, TextPart, ToolCallPart } from "../../src/llm/messages.ts";
import { ScriptedModel } from "../../src/llm/testing.ts";
import { advance, runFlow, send } from "../../src/run.ts";

// A bound, so a stuck child can't outlive its test.
setTimeout(() => process.exit(2), 20_000).unref();

const [dir] = process.argv.slice(2) as [string];
// A grace past the test's wait: only a thread that holds nothing lets the process exit in time.
const vars: Record<string, string> = { YIAN_AUTH_FILE: join(dir, "auth.json"), YIAN_BACKGROUND_YIELD_GRACE_SECONDS: "10" };
const env = (name: string) => vars[name];
writeFileSync(
  join(dir, "build.ts"),
  `export const build = { name: "build", description: "Build.", parameters: { type: "object", properties: {} },
  background: { wait: 0, timeLimit: 1 }, execute: () => new Promise(() => {}) };\n`,
);
const reply = (...parts: (TextPart | ToolCallPart)[]) =>
  new Response({ message: new Message({ role: "assistant", parts }), finishReason: parts[0] instanceof TextPart ? "stop" : "tool_calls" });
const model = new ScriptedModel(
  [reply(new ToolCallPart({ id: "c1", name: "build", arguments: {} })), reply(new TextPart("started"))],
  { provider: "openai", model: "test-model" },
);
const log = join(dir, "run.jsonl");
const options = { log, env, models: { env, createModel: () => model } };
const flow = await loadFlow(
  `
id: bg
name: bg
llm_config: {provider: openai, model: test-model}
input:
  m: !Inbox(Message)
uses:
  build: ./build.ts:build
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
`,
  { searchPaths: [dir] },
);
await runFlow(flow, {}, options);
await send(log, "m", { role: "user", parts: [{ type: "text", text: "go" }] }, { env });
await advance(options);
// The end note's key; polled, with nothing else holding the process.
const ended = () => readFileSync(log, "utf8").includes(':end"');
for (let i = 0; i < 100 && !ended(); i++) await sleep(50);
process.stdout.write(ended() ? "ended\n" : "no end note\n");
