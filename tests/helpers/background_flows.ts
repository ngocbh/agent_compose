/** Flows, tools and runs the tests of background tool calls share. */

import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleepMs } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { buildGrow } from "../../src/compile/expand.ts";
import { copyGraph } from "../../src/compile/model.ts";
import type { ComposedFlow } from "../../src/compose/build/pipeline.ts";
import { loadFlow } from "../../src/compose/loader.ts";
import type { Env } from "../../src/defaults.ts";
import { type Request, ToolResultPart } from "../../src/llm/messages.ts";
import { ScriptedModel } from "../../src/llm/testing.ts";
import { type AgentRunContext, DEFAULT_SYSTEM } from "../../src/nodes/agent/context.ts";
import { runAgent } from "../../src/nodes/agent/loop.ts";
import { userMessage } from "../../src/nodes/agent/structured.ts";
import { type AdoptedCall, CapabilityFault, type ClaimedEnd, type NodeBackground, type SteerInbox } from "../../src/nodes/base.ts";
import { NodeSteps } from "../../src/nodes/contracts.ts";
import { type Scheduler, virtualScheduler } from "../../src/platform.ts";
import { advance, type RunFlowOptions, type RunResult, runFlow, send } from "../../src/run.ts";
import type { Author } from "../../src/memory/base.ts";
import { type BackgroundCall, BackgroundState, openOnInboxAt } from "../../src/runtime/background.ts";
import { BackgroundOwners } from "../../src/runtime/background_owner.ts";
import {
  type BackgroundSend,
  BackgroundSettledRecord,
  decodeRecord,
  encodeRecord,
  NodeStepRecord,
  PoolCommitRecord,
  readRunLog,
  RecordEnvelope,
} from "../../src/runtime/log.ts";
import { backgroundOf, emptyRunScan, foldRunScan } from "../../src/runtime/run_index.ts";
import { replayRecords, RunState } from "../../src/runtime/state.ts";
import { type BackgroundLabels, type BackgroundOptions, DEFAULT_PEOPLE } from "../../src/tools/background.ts";
import type { ToolContext } from "../../src/tools/context.ts";
import { tool } from "../../src/tools/function_tools.ts";
import type { BeforeToolCall } from "../../src/tools/gate.ts";
import { type ToolEntry, ToolSet } from "../../src/tools/registry.ts";
import type { JsonObject } from "../../src/typesys/json.ts";
import type { ValueRecord } from "../../src/typesys/values.ts";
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

/** How a `slowTool` call ends on its own, what the tool is called, and whether it is resumable or safe beside others. */
export interface SlowToolHow {
  /** End each call with `value` this many milliseconds after it starts, on `scheduler`. */
  readonly endsAfterMs?: number;
  readonly scheduler?: Scheduler;
  /** End each call with `value` as it starts. */
  readonly endsAtOnce?: boolean;
  /** End each call with `value` once its `ctx.interrupted` aborts. */
  readonly endsOnInterrupt?: boolean;
  /** What a call that ends on its own returns; `"built"` by default. */
  readonly value?: unknown;
  readonly resumable?: boolean;
  /** The tool's name; `build` by default. */
  readonly name?: string;
  /** Whether its calls may run beside others' (`isConcurrencySafe`). */
  readonly safe?: boolean;
  /** Called with each call's context as it starts, before the call can move. */
  readonly onStart?: (ctx: ToolContext) => unknown;
}

/**
 * A `build` tool that declares `background` (unless `null`) and ends when the test calls
 * `finish(value)` or `fail(error)`; `calls` holds each call's `{args, ctx}`. `how.endsAfterMs` ends it
 * on `how.scheduler` instead, `how.endsAtOnce` at its start, and `how.resumable` sets `resumable`.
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
  const value = Object.hasOwn(how, "value") ? how.value : "built";
  const build = tool({
    name: how.name ?? "build",
    description: "Build.",
    parameters: { type: "object", properties: { ...properties } },
    background,
    resumable: how.resumable ?? false,
    isConcurrencySafe: how.safe === true ? () => true : null,
    execute: (args, ctx) => {
      calls.push({ args, ctx });
      how.onStart?.(ctx);
      if (how.endsAtOnce === true) return value;
      if (how.endsOnInterrupt === true) {
        return new Promise((resolve) => ctx.interrupted.addEventListener("abort", () => resolve(value), { once: true }));
      }
      if (how.endsAfterMs !== undefined) {
        if (how.scheduler === undefined) throw new Error("endsAfterMs needs a scheduler");
        return how.scheduler.sleep(how.endsAfterMs).then(() => value);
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

/**
 * Start `flowText` on a fresh log in a temp folder (it waits at its take), send each message to
 * `m`, and advance. Returns the log, the result, the run's `env` and the options `advance` takes.
 */
export async function chat(flowText: string, options: Partial<RunFlowOptions>, ...messages: string[]) {
  const log = freshLog();
  const env = options.env ?? hostEnv(dirname(log));
  const started = await runFlow(await loadFlow(flowText), {}, { ...options, env, log });
  if (started.status !== "waiting") throw new Error(`the run didn't wait at its take: ${started.status}`);
  for (const text of messages) await send(log, "m", userText(text), { env });
  const drive = { ...Object.fromEntries(DRIVE.filter((key) => options[key] !== undefined).map((key) => [key, options[key]])), log, env };
  return { log, env, drive, result: await advance(drive) };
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
    const background = { handle: callId, inbox: "m", tool: "build", label: "build 1", owner: "o1", moved: "window", attempt: 1n, cancelled: false, ...fields };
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

/** A stand-in `NodeBackground` (`fakeBackground`), which keeps what it adopted and the labels it holds claimed. */
export interface FakeBackground extends NodeBackground {
  readonly adopted: AdoptedCall[];
  /** How many times a moved call's progress asked to read the log. */
  looks(): number;
  /** The labels claimed and neither committed nor dropped. */
  claims(): readonly string[];
  /** Each claim of a call's end made, as `[claimer, handle]`, and each lapse, as `[claimer, shown]`. */
  readonly claimed: [string, string][];
  readonly lapsed: [string, readonly string[]][];
  /** End the claimed call `handle` as `end`, its text the note's, as its owner would. */
  end(handle: string, end: ClaimedEnd): void;
}

/**
 * A stand-in `NodeBackground`: owner `options.owner` (`o1`), an inbox that holds messages unless
 * `options.holds` is false, and labels claimed by a real owner over a run whose settled calls
 * signed `options.used` and whose calls still open on `m` signed `options.open` (none by default),
 * checked against `options.labels`. Of those open calls, the ones `options.here` names by label
 * run in this process, with the progress it gives, and their notes are held when `options.held`
 * is set; the others' owner is another process. Those `options.ended` names ended here, and another
 * call's claim holds those `options.claimed` names, so a claim of either is refused. A settled call's result is the one `options.results`
 * gives by label, else `null`. It keeps each call it adopts, which joins the open
 * calls, as its yield joins a run's, and runs here. An interrupt cancelled an inbox's calls at the
 * seq `options.cancels` holds for it, which a test may set as the run goes.
 */
export function fakeBackground(
  options: {
    owner?: string;
    holds?: boolean;
    labels?: BackgroundLabels;
    used?: readonly string[];
    open?: readonly string[];
    here?: Readonly<Record<string, string | null>>;
    held?: boolean;
    ended?: readonly string[];
    claimed?: readonly string[];
    results?: Readonly<Record<string, string>>;
    cancels?: Map<string, number>;
  } = {},
): FakeBackground {
  const adopted: AdoptedCall[] = [];
  const labels = options.labels ?? { people: DEFAULT_PEOPLE, reserved: {} };
  // The log isn't a file, so its lease holds nothing.
  const owners = new BackgroundOwners({ deliver: async () => ({ seq: 1 }), timers: virtualScheduler(0), lease: () => ({ release() {} }) });
  const segment = { runId: "r", log: "/fake/run.jsonl", delivery: null, scheduler: virtualScheduler(0), limits: { noteChars: 100, maxEventBytes: 1_000, maxNotes: 20 }, watchSeconds: 1 };
  const owner = owners.forLog("/fake/run.jsonl", segment);
  const run = new BackgroundState();
  // The calls given are before any reply; one it adopts is after every reply, as it knows no seqs.
  const sign = (label: string, open: boolean, handle = `r/earlier/${run.calls.size}/0`, yieldSeq = 0) => {
    const call = { handle, inbox: "m", tool: "build", label, node: "earlier", owner: "o0", attempt: 1, startedAt: 0, yieldSeq, moved: "window" as const, why: null, notes: 0, sent: [], owed: [], endSent: null };
    const settled = { state: "settled", outcome: "done", delivered: "note", settledAt: 0 } as const;
    run.calls.set(handle, { ...call, ...(open ? { state: "open", outcome: null, delivered: null, settledAt: null } : settled) });
  };
  for (const label of options.used ?? []) sign(label, false);
  for (const label of options.open ?? []) sign(label, true);
  const claimed = new Set<string>();
  const ends = new Map<string, PromiseWithResolvers<ClaimedEnd>>();
  const claimedEnds: [string, string][] = [];
  const lapsed: [string, readonly string[]][] = [];
  let looks = 0;
  /** The progress of a call that runs here, by handle. */
  const here = new Map<string, () => string | null>();
  for (const call of run.calls.values()) {
    if (options.here !== undefined && Object.hasOwn(options.here, call.label)) here.set(call.handle, () => options.here![call.label]!);
  }
  return {
    adopted,
    claims: () => [...claimed],
    claimed: claimedEnds,
    lapsed,
    end: (handle, end) => ends.get(handle)!.resolve(end),
    result: (handle) => {
      const call = run.calls.get(handle);
      return call?.state === "settled" ? (options.results?.[call.label] ?? null) : null;
    },
    claim: (inbox, handle, claimer) => {
      if (!here.has(handle) || run.calls.get(handle)?.inbox !== inbox) throw new RangeError(`'${handle}' is not a call this process runs on inbox '${inbox}'`);
      if (options.ended?.includes(run.calls.get(handle)!.label)) throw new RangeError(`background call '${handle}' has ended`);
      if (options.claimed?.includes(run.calls.get(handle)!.label)) throw new RangeError(`background call '${handle}' is already claimed`);
      claimedEnds.push([claimer, handle]);
      ends.set(handle, Promise.withResolvers());
      return ends.get(handle)!.promise;
    },
    lapse: (claimer, shown) => void lapsed.push([claimer, shown]),
    // Settles an open call of the inbox cancelled, as the record would.
    cancel: async (inbox, handle) => {
      const call = run.calls.get(handle);
      if (call?.state !== "open" || call.inbox !== inbox) return false;
      Object.assign(call, { state: "settled", outcome: "cancelled", delivered: "none", why: "model" });
      return true;
    },
    owner: () => options.owner ?? "o1",
    calls: (inbox) =>
      [...run.calls.values()].filter((call) => call.inbox === inbox).map((call) => {
        const { handle, tool, label, node, owner, startedAt, state, outcome, delivered } = call;
        const progress = here.get(handle);
        const runs = progress !== undefined && state === "open";
        const claim = !runs ? null : options.ended?.includes(label) ? "ended" : options.claimed?.includes(label) ? "claimed" : "free";
        return { handle, tool, label, node, owner, startedAt, state, outcome, delivered, here: runs, progress: runs ? progress() : null, held: runs && options.held === true, claim } as const;
      }),
    openAt: (inbox, seq) => openOnInboxAt(run, inbox, seq),
    labels,
    holdsMessages: () => options.holds ?? true,
    cancelledSince: (inbox, _node, seq) => (options.cancels?.get(inbox) ?? -1) > seq,
    look: () => void looks++,
    looks: () => looks,
    adopt: (call) => {
      adopted.push(call);
      sign(call.label, true, call.handle, Number.MAX_SAFE_INTEGER);
      here.set(call.handle, call.progress);
    },
    note: async () => ({ sent: false, reason: "a stand-in sends no notes" }),
    claimLabel: (label, tool, stem, failed) => {
      const claim = owner.claimLabel(label, run, tool, stem, labels, failed);
      claimed.add(claim.label);
      return {
        label: claim.label,
        committed: () => {
          claimed.delete(claim.label);
          claim.committed();
        },
        drop: () => {
          claimed.delete(claim.label);
          claim.drop();
        },
      };
    },
  };
}

/** A direct run of `runAgent` (`agentContext`): its context, the steps and events it records, and its model. */
export interface AgentTest {
  readonly ctx: AgentRunContext;
  readonly steps: ValueRecord[];
  readonly events: unknown[];
  readonly model: ScriptedModel;
}

/** The model's config in a direct run. */
const DIRECT_CONFIG = { provider: "openai", model: "test-model" };

/**
 * A direct loop context, as `tests/nodes/agent_steering.test.ts` builds one: agent `chat` of run
 * `r`, prompted "go", calling `model`, granted `tools` with `background_tools` (unless
 * `backgroundTools` is false), its steer inbox `steerInbox` (else one of `m` with nothing queued),
 * `background` as its `NodeBackground`, on `scheduler` (a virtual clock at 0), its tool calls
 * checked by `beforeToolCall` when given. Its steps and events are recorded; `refuseYields` makes
 * recording a yield throw.
 */
export function agentContext(options: {
  model: ScriptedModel;
  tools?: Record<string, ToolEntry>;
  background?: NodeBackground;
  backgroundTools?: boolean;
  steerInbox?: SteerInbox;
  /** The host's check before each tool call. */
  beforeToolCall?: BeforeToolCall;
  scheduler?: Scheduler;
  refuseYields?: boolean;
  /** Sees each event the agent emits. */
  onEvent?: (event: unknown) => void;
}): AgentTest {
  const steps: ValueRecord[] = [];
  const events: unknown[] = [];
  const record = (step: ValueRecord) => {
    if (options.refuseYields === true && Object.hasOwn(step, "background")) throw new CapabilityFault(new Error("refused yield"));
    return steps.push(step);
  };
  const tools = options.tools ?? {};
  const ctx: AgentRunContext = {
    nodeId: "chat",
    messages: [userMessage("go")],
    tools: Object.keys(tools),
    llmConfig: DIRECT_CONFIG,
    outputType: null,
    retries: 0,
    maxToolIterations: -1,
    toolset: new ToolSet(tools).withGate(options.beforeToolCall ?? null).forRun("r"),
    systemPrompt: DEFAULT_SYSTEM,
    skills: [],
    models: serving(options.model),
    sent: () => [],
    // Each step's seq is its `n`.
    steps: new NodeSteps(1, [], record, [], undefined, false, { seqOf: (n) => n }),
    steerInbox: options.steerInbox ?? steerInbox([]),
    background: options.background,
    backgroundTools: options.backgroundTools ?? true,
    scheduler: options.scheduler ?? virtualScheduler(0),
    emitEvent: (event) => {
      events.push(event);
      options.onEvent?.(event);
    },
  };
  return { ctx, steps, events, model: options.model };
}

/** Run `test`'s agent: its output, or whether it failed and with what, and the steps it recorded. */
export async function runAgentWith(test: AgentTest) {
  try {
    const output = await runAgent(test.ctx);
    return { output, failed: false, error: null as unknown, steps: test.steps, model: test.model };
  } catch (error) {
    return { output: null, failed: true, error, steps: test.steps, model: test.model };
  }
}

/**
 * A steer event a stand-in inbox (`steerInbox`) gets `at` milliseconds in: a text, a person's
 * action, or a host interrupt.
 */
export type SteerAt =
  | { readonly at: number; readonly text: string }
  | { readonly at: number; readonly action: true }
  | { readonly at: number; readonly interrupt: true };

/** The seq a stand-in inbox's interrupt (`steerInbox`) reads as recorded at. */
export const INTERRUPTED_AT = 99;

/**
 * A stand-in steer inbox `m`: each of `events` lands `at` milliseconds in on `scheduler` (at once,
 * queued from the start, when `at` is 0), and `land(text)` lands a text now. An action never counts
 * as a steer. An interrupt aborts the inbox's `interrupt`, recorded at `INTERRUPTED_AT`.
 */
export function steerInbox(events: readonly SteerAt[], scheduler: Scheduler = virtualScheduler(0)): SteerInbox & { land(text: string): void } {
  const queue: { value: string; action: boolean }[] = [];
  const listeners = new Set<() => void>();
  const interrupt = new AbortController();
  let by: number | null = null;
  const land = (event: SteerAt) => {
    if ("interrupt" in event) {
      by = INTERRUPTED_AT;
      interrupt.abort();
      return;
    }
    queue.push("text" in event ? { value: event.text, action: false } : { value: "(an action)", action: true });
    for (const listener of [...listeners]) listener();
  };
  for (const event of events) {
    if (event.at === 0) land(event);
    else void scheduler.sleep(event.at).then(() => land(event));
  }
  return {
    land: (text) => land({ at: 0, text }),
    inbox: "m",
    interrupt: interrupt.signal,
    interruptedBy: () => by,
    interruptedSince: () => by,
    onSend: (listener) => (listeners.add(listener), () => void listeners.delete(listener)),
    queuedBesidesActions: () => queue.some((event) => !event.action),
    read: () => (queue.length === 0 ? null : { n: 0, from: queue.map((_, index) => 100 + index), values: queue.splice(0).map(({ value }) => value) }),
  };
}

/** A model whose first reply calls `name` once, as `c1`, then answers `done`. */
export const oneCall = (name: string) => new ScriptedModel([callReply([name, {}, "c1"]), textReply("done")], DIRECT_CONFIG);

/** The text a model `request` holds as the result of tool call `callId`. */
export function toolResultText(request: Request, callId: string): string | undefined {
  for (const message of request.messages) {
    for (const part of message.parts) if (part instanceof ToolResultPart && part.callId === callId) return part.content;
  }
  return undefined;
}

/** The `background` of the yield `steps` hold for tool call `callId`, or `undefined` for none. */
export function yieldOf(steps: readonly ValueRecord[], callId: string): JsonObject | undefined {
  const step = steps.find((each) => each["kind"] === "tool_result" && each["call_id"] === callId && Object.hasOwn(each, "background"));
  return step?.["background"] as JsonObject | undefined;
}

/** The output `steps` record for tool call `callId`. */
export function resultText(steps: readonly ValueRecord[], callId: string): string | undefined {
  return steps.find((each) => each["kind"] === "tool_result" && each["call_id"] === callId)?.["output"] as string | undefined;
}

/** The steps node `node` recorded in the run log at `log`, in order. */
export function stepsOf(log: string, node: string): ValueRecord[] {
  return readRunLog(log).flatMap(({ record }) => (record instanceof NodeStepRecord && record.nodeId === node ? [record.step as ValueRecord] : []));
}

/** One send of a run log: its seq, key, value, `by` and `background`. */
export interface SentRecord {
  readonly seq: number;
  readonly key: string | null;
  readonly value: JsonObject;
  readonly by: Author | null;
  readonly background: BackgroundSend | null;
}

/** The sends the run log at `log` holds, in order. */
export function sendsOf(log: string): SentRecord[] {
  return readRunLog(log).flatMap(({ record, seq }) =>
    record instanceof PoolCommitRecord && record.key.startsWith(`${record.nodeId}.`) && record.value !== null
      ? [{ seq, key: record.sendKey, value: record.value.value as JsonObject, by: record.by, background: record.background }]
      : [],
  );
}

/** The handle of the call the model called `callId` in the run log at `log`, from its yield. */
export function handleOf(log: string, callId: string): string {
  return readRunLog(log).flatMap(({ record }) => {
    const handle = record instanceof NodeStepRecord && record.step["call_id"] === callId ? (record.step["background"] as JsonObject | undefined)?.["handle"] : undefined;
    return handle === undefined ? [] : [handle as string];
  })[0]!;
}

/** The run's background calls, as the run scan's fold of the log at `log` reads them. */
export function backgroundOfLog(log: string): readonly BackgroundCall[] {
  const scan = emptyRunScan();
  for (const envelope of readRunLog(log)) foldRunScan(scan, envelope);
  return backgroundOf(scan);
}

/** The call `handle` of the log at `log`, as `backgroundOfLog` reads it. */
export const callOf = (log: string, handle: string) => backgroundOfLog(log).find((call) => call.handle === handle);

/**
 * The result the record that settled call `handle` of the log at `log` holds: its end note's send's,
 * or its `background_settled`'s; `undefined` while it is open.
 */
export function resultOf(log: string, handle: string): string | null | undefined {
  const settledAt = callOf(log, handle)?.settledAt;
  const record = readRunLog(log).find(({ seq }) => seq === settledAt)?.record;
  if (record instanceof BackgroundSettledRecord) return record.result;
  return record instanceof PoolCommitRecord && record.background !== null && "result" in record.background ? record.background.result : undefined;
}

/** Whether the call `handle` of the log at `log` settled. */
export const settled = (log: string, handle: string) => callOf(log, handle)?.state === "settled";

/** Resolve once `check()` holds, polling every 10 ms; reject after 5 s. */
export async function until(check: () => boolean): Promise<void> {
  for (const started = Date.now(); !check(); await sleepMs(10)) {
    if (Date.now() - started > 5_000) throw new Error("until: still false after 5 s");
  }
}

/** Let the current tick's microtasks and timers run. */
export async function settleTicks(): Promise<void> {
  for (let i = 0; i < 5; i++) await sleepMs(5);
}

/** A bounded child process of a test: its stdout's lines, one at a time, and its exit code. */
export interface TestChild {
  /** The next line it writes; rejects once it closes before one. */
  line(): Promise<string>;
  /** Its exit code once it closes (`null` when a signal ended it). */
  readonly exited: Promise<number | null>;
  /** Kill it unless it has exited. */
  kill(): void;
}

/**
 * Spawn the helper script `name` (in `tests/helpers/`) with `args` on this runtime, piping its
 * stdout; it is killed after 20 s, and each helper also exits on its own by then.
 */
export function spawnChild(name: string, args: readonly string[]): TestChild {
  const script = fileURLToPath(new URL(`./${name}`, import.meta.url));
  // Without `--no-install`, Bun may try to install the script's imports from the network.
  const flags = process.versions.bun === undefined ? [] : ["--no-install"];
  const child = spawn(process.execPath, [...flags, script, ...args], { stdio: ["ignore", "pipe", "inherit"], timeout: 20_000 });
  const lines: string[] = [];
  const waiting: { resolve: (line: string) => void; reject: (error: Error) => void }[] = [];
  let text = "";
  let closed = false;
  child.stdout!.on("data", (chunk: Buffer) => {
    text += chunk.toString("utf8");
    for (let end = text.indexOf("\n"); end >= 0; end = text.indexOf("\n")) {
      const line = text.slice(0, end);
      text = text.slice(end + 1);
      const next = waiting.shift();
      if (next === undefined) lines.push(line);
      else next.resolve(line);
    }
  });
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once("close", (code) => {
      closed = true;
      for (const next of waiting.splice(0)) next.reject(new Error(`${name} closed before a line: ${JSON.stringify(text)}`));
      resolve(code);
    });
    child.once("error", reject);
  });
  return {
    line: () => {
      const line = lines.shift();
      if (line !== undefined) return Promise.resolve(line);
      if (closed) return Promise.reject(new Error(`${name} closed before a line: ${JSON.stringify(text)}`));
      return new Promise((resolve, reject) => waiting.push({ resolve, reject }));
    },
    exited,
    kill: () => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    },
  };
}
