/** Flows, tools and runs the tests of background tool calls share. */

import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { buildGrow } from "../../src/compile/expand.ts";
import { copyGraph } from "../../src/compile/model.ts";
import type { ComposedFlow } from "../../src/compose/build/pipeline.ts";
import { loadFlow } from "../../src/compose/loader.ts";
import type { Env } from "../../src/defaults.ts";
import { ScriptedModel } from "../../src/llm/testing.ts";
import { type Scheduler, virtualScheduler } from "../../src/platform.ts";
import { advance, type RunFlowOptions, type RunResult, runFlow, send } from "../../src/run.ts";
import { decodeRecord, encodeRecord, NodeStepRecord, readRunLog, RecordEnvelope } from "../../src/runtime/log.ts";
import { replayRecords, RunState } from "../../src/runtime/state.ts";
import type { BackgroundOptions } from "../../src/tools/background.ts";
import type { ToolContext } from "../../src/tools/context.ts";
import { tool } from "../../src/tools/function_tools.ts";
import type { JsonObject } from "../../src/typesys/json.ts";
import { hostEnv } from "./mcp_helpers.ts";
import { callReply, serving, textReply, userText } from "./run_state_fixtures.ts";

/** A fresh, absent log path in this test's temp folder, beside its HOME, which the preload removes. */
export function freshLog(): string {
  return join(mkdtempSync(join(dirname(process.env.HOME!), "background-")), "run.jsonl");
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
  "models", "beforeToolCall", "background",
] as const;

/** Start `flowText` on a fresh log in a temp folder (it waits at its take), send each message to `m`, and advance. */
export async function chat(flowText: string, options: Partial<RunFlowOptions>, ...messages: string[]) {
  const log = freshLog();
  const env = options.env ?? hostEnv(dirname(log));
  const started = await runFlow(await loadFlow(flowText), {}, { ...options, env, log });
  if (started.status !== "waiting") throw new Error(`the run didn't wait at its take: ${started.status}`);
  for (const text of messages) await send(log, "m", userText(text), { env });
  const drive = Object.fromEntries(DRIVE.filter((key) => options[key] !== undefined).map((key) => [key, options[key]]));
  return { log, result: await advance({ ...drive, log, env }) };
}

/** An agent `chat` that calls `build` with `background_tools`, steer inbox `m`, followed by `rest` (each line indented two spaces). */
export const withChat = (id: string, input: string, rest: string, output: string) => `
id: ${id}
name: ${id}
llm_config: {provider: openai, model: test-model}
input:
  m: !Inbox(Message)
${input}nodes:
  chat:
    kind: agent
    prompt: build it
    tools: [build]
    steer_inbox: \${input.m}
    background_tools: true
    output: !str
${rest}output: ${output}
`;

/** END reads `chat`; `side` reads it too and sleeps a second, so END succeeds while `side` still runs or waits. */
export const BRANCH = withChat(
  "branch",
  "",
  `  side:
    kind: call
    call: sleep
    depends_on: [chat]
    input:
      for: 1s
`,
  "${chat.output}",
);

/** After `chat`, a case whose only branch isn't taken proves END unreachable. */
export const UNREACHABLE = withChat(
  "unreachable",
  "  score: !float\n",
  `  gate:
    kind: case
    depends_on: [chat]
    cases:
      - when: "input.score >= 1.0"
        then: selected
  selected:
    kind: code
    code: return "selected"
    output: !str
`,
  "${selected.output}",
);

/** The handle of the one call of `chat`'s first reply, in `ranToEnd`'s run. */
export const CALL = "r/chat/1/0";

/** When `ranToEnd`'s runs start: 2026-10-20 at 14:00 UTC. */
const RAN_AT = Date.UTC(2026, 9, 20, 14, 0);

/**
 * Run `flow` with `inputs` on a fresh log, as run `r`: its agent `chat` calls `build` (which
 * declares `background`) once as `c1`, then answers `built it`. While the run waits it is advanced
 * a minute later each time, at most three times, or handed to `waiting` once when given (to cancel
 * it, say).
 */
export async function ranToEnd(
  flow: string | ComposedFlow,
  options: { inputs?: Record<string, unknown>; waiting?: (log: string, env: Env) => Promise<unknown> } = {},
): Promise<{ flow: ComposedFlow; log: string; result: RunResult }> {
  const loaded = typeof flow === "string" ? await loadFlow(flow) : flow;
  const log = freshLog();
  const env = hostEnv(dirname(log));
  const build = tool({ name: "build", description: "Build.", parameters: { type: "object" }, background: {}, execute: () => "built" });
  const model = new ScriptedModel([callReply(["build", {}, "c1"]), textReply("built it")], { provider: "openai", model: "test-model" });
  const drive = { env, log, tools: { build }, models: serving(model) };
  let result = await runFlow(loaded, options.inputs ?? {}, { ...drive, runId: "r", scheduler: virtualScheduler(RAN_AT) });
  for (let minutes = 1; result.status === "waiting" && minutes <= 3; minutes++) {
    if (options.waiting !== undefined) {
      await options.waiting(log, env);
      break;
    }
    result = await advance({ ...drive, scheduler: virtualScheduler(RAN_AT + minutes * 60_000) });
  }
  return { flow: loaded, log, result };
}

/**
 * Rewrite the `tool_result` of call `callId` (`<run>/<node>/<n>/<index>`) in `log` into its yield:
 * its step gains `background` (`callId` as its handle, tool `build`, owner `o1`, moved at its
 * window's end, `fields` replacing any of them).
 */
export function yieldIntoLog(log: string, callId: string, fields: Record<string, unknown>): void {
  const [, node, n, index] = /^[^/]+\/(.+)\/(\d+)\/(\d+)$/.exec(callId) ?? [];
  let id: unknown;
  let rewritten = false;
  const lines = readFileSync(log, "utf8").split("\n").filter((line) => line !== "").map((line) => {
    const envelope = decodeRecord(line);
    const { record } = envelope;
    if (!(record instanceof NodeStepRecord) || record.nodeId !== node || rewritten) return line;
    if (record.step["kind"] === "model_call" && record.n === Number(n)) {
      const parts = (record.step["output"] as JsonObject)["parts"] as JsonObject[];
      id = parts.filter((part) => part["type"] === "tool_call")[Number(index)]!["id"];
    }
    if (record.step["kind"] !== "tool_result" || id === undefined || record.step["call_id"] !== id) return line;
    rewritten = true;
    const background = { handle: callId, inbox: "m", tool: "build", label: "build 1", owner: "o1", moved: "window", cancelled: false, ...fields };
    const step = new NodeStepRecord(record.nodeId, record.n, { ...record.step, background });
    return encodeRecord(new RecordEnvelope(envelope.schema, envelope.runId, envelope.seq, step, envelope.at));
  });
  if (!rewritten) throw new Error(`no tool_result of ${callId} in ${log}`);
  writeFileSync(log, `${lines.join("\n")}\n`);
}

/** Replay `log` (through the record at seq `through`, when given) into a fresh state of `flow`. */
export function replayLog(log: string, flow: ComposedFlow, options: { through?: number } = {}): RunState {
  const records = readRunLog(log).filter((envelope) => options.through === undefined || envelope.seq <= options.through);
  return replayRecords(new RunState(copyGraph(flow.compiled)), records, { growBuilder: buildGrow });
}
