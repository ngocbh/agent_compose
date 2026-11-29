/** Flows, tools and runs the tests of background tool calls share. */

import { afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadFlow } from "../../src/compose/loader.ts";
import { userMessage } from "../../src/nodes/agent/structured.ts";
import type { Scheduler } from "../../src/platform.ts";
import { advance, type RunFlowOptions, runFlow, send } from "../../src/run.ts";
import type { BackgroundOptions } from "../../src/tools/background.ts";
import type { ToolContext } from "../../src/tools/context.ts";
import { tool } from "../../src/tools/function_tools.ts";
import type { JsonObject } from "../../src/typesys/json.ts";
import { hostEnv } from "./mcp_helpers.ts";

const dir = mkdtempSync(join(tmpdir(), "yian-background-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let logs = 0;

/** A fresh, absent log path in this test's temp folder. */
export function freshLog(): string {
  return join(dir, `run-${++logs}.jsonl`);
}

/** A chat loop of `times` turns: each takes all of `m`, then `chat` answers, reading `m` as its steer inbox. */
export const chatLoop = ({ tools = ["build"], background = true, times = 3 } = {}) => `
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
    times: ${times}
    nodes:
      heard: {kind: call, call: take, input: {from: "\${input.m}", take: all}}
      chat:
        kind: agent
        input: {got: "\${heard.output.events}"}
        prompt: "heard \${got}"
        tools: [${tools.join(", ")}]
        steer_inbox: \${input.m}
        background_tools: ${background}
        output: !Optional(str)
    output:
      said: \${chat.output}
output: \${loop.output.said}
`;

/** How a `slowTool` call ends on its own, and whether the tool is resumable. */
export interface SlowToolHow {
  /** End each call with `"built"` this many milliseconds after it starts, on `scheduler`. */
  readonly endsAfterMs?: number;
  readonly scheduler?: Scheduler;
  readonly resumable?: boolean;
}

/**
 * A `build` tool that declares `background` (unless `null`) and ends when the test calls
 * `finish(value)` or `fail(error)`; `calls` holds each call's `{args, ctx}`. `how.endsAfterMs` ends it
 * on `how.scheduler` instead, `how.resumable` sets `resumable`.
 *
 * `finish` and `fail` end the oldest call still running, or the next call at its start when none is.
 */
export function slowTool(
  background: BackgroundOptions | null = {},
  properties: Readonly<Record<string, JsonObject>> = {},
  how: SlowToolHow = {},
) {
  const calls: { args: Record<string, unknown>; ctx: ToolContext }[] = [];
  const running: { end: (outcome: Outcome) => void }[] = [];
  const early: Outcome[] = [];
  type Outcome = { value: unknown } | { error: unknown };
  const endOne = (outcome: Outcome) => {
    const call = running.shift();
    if (call === undefined) early.push(outcome);
    else call.end(outcome);
  };
  const build = tool({
    name: "build",
    description: "Build.",
    parameters: { type: "object", properties: { ...properties } },
    background,
    resumable: how.resumable ?? false,
    execute: (args, ctx) => {
      calls.push({ args, ctx });
      if (how.endsAfterMs !== undefined) {
        if (how.scheduler === undefined) throw new Error("endsAfterMs needs a scheduler");
        return how.scheduler.sleep(how.endsAfterMs).then(() => "built");
      }
      return new Promise((resolve, reject) => {
        const end = (outcome: Outcome) => ("error" in outcome ? reject(outcome.error) : resolve(outcome.value));
        const now = early.shift();
        if (now === undefined) running.push({ end });
        else end(now);
      });
    },
  });
  return {
    tool: build,
    calls,
    finish: (value: unknown = "built") => endOne({ value }),
    fail: (error: unknown) => endOne({ error }),
  };
}

/** The `runFlow` options `advance` takes too. */
const DRIVE = [
  "tools", "context", "completesCalls", "signal", "live", "onEvent", "onStream", "onConsole", "scheduler", "random",
  "models", "beforeToolCall",
] as const;

/** Start `flowText` on a fresh log in a temp folder (it waits at its take), send each message to `m`, and advance. */
export async function chat(flowText: string, options: Partial<RunFlowOptions>, ...messages: string[]) {
  const log = freshLog();
  const env = options.env ?? hostEnv(dir);
  const started = await runFlow(await loadFlow(flowText), {}, { ...options, env, log });
  if (started.status !== "waiting") throw new Error(`the run didn't wait at its take: ${started.status}`);
  for (const text of messages) await send(log, "m", userMessage(text), { env });
  const drive = Object.fromEntries(DRIVE.filter((key) => options[key] !== undefined).map((key) => [key, options[key]]));
  return { log, result: await advance({ ...drive, log, env }) };
}
