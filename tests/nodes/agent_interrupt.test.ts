/**
 * A host's `interrupt(run, inbox)` of a running or waiting AGENT reading `inbox` as its steer
 * inbox. The cut is recorded (a `model_call` with finish `interrupted` and the text so far,
 * `skipped` results for calls not started, `interrupted` closers for the reply's pending calls),
 * then the honor step `interrupted {by: <record seq>}`; the agent's output is null, so
 * `Optional(...)` succeeds and anything else fails `agent.interrupted`. Steers the interrupted
 * agent never read stay unread. A running tool call learns of the interrupt through its own
 * `ctx.interrupted`, and its result is recorded as usual.
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { setTimeout as sleepMs } from "node:timers/promises";

import { type CompiledFlow, FlowOutput, START_ID } from "../../src/compile/model.ts";
import { loadFlow } from "../../src/compose/loader.ts";
import { BUILTIN, forget, install } from "../../src/defaults.ts";
import {
  CallClosed,
  ModelCallFinished,
  ModelCallStarted,
  NodeStarted,
  NodeWoken,
  type RunEvent,
  RunFailed,
  RunSucceeded,
  StreamChunk,
  TokenUsage,
  ToolCallFinished,
  ToolCallStarted,
} from "../../src/events.ts";
import { ProviderError } from "../../src/llm/errors.ts";
import {
  type ChatModel,
  type Event,
  EventStream,
  Finish,
  PartDone,
  ReasoningDelta,
  TextDelta,
  ToolCallDelta,
  UsageReport,
} from "../../src/llm/events.ts";
import { Message, ReasoningPart, Request, Response, TextPart, ToolCallPart, Usage } from "../../src/llm/messages.ts";
import { ScriptedModel } from "../../src/llm/testing.ts";
import type { ModelAccess } from "../../src/llm_clients/factory.ts";
import { type AgentRunContext, DEFAULT_SYSTEM } from "../../src/nodes/agent/context.ts";
import { Interrupted, ReplyInterrupted } from "../../src/nodes/agent/interrupts.ts";
import { callModel, liveSinks } from "../../src/nodes/agent/live.ts";
import { runAgent } from "../../src/nodes/agent/loop.ts";
import { SKIPPED_TOOL_RESULT, TOOL_INTERRUPTED_OUTCOME } from "../../src/nodes/agent/results.ts";
import { AgentNode, STEER_INBOX_KEY } from "../../src/nodes/agent/node.ts";
import { generateStructured, userMessage } from "../../src/nodes/agent/structured.ts";
import { CapabilityFault } from "../../src/nodes/base.ts";
import { NodeSteps, Parameter, ValueContract } from "../../src/nodes/contracts.ts";
import { StartNode } from "../../src/nodes/start/node.ts";
import type { Scheduler } from "../../src/platform.ts";
import { advance, interrupt, runFlow, send } from "../../src/run.ts";
import type { FlowEngine } from "../../src/runtime/engine.ts";
import { InterruptedRecord, NodeStepRecord, NodeWaitingRecord, readRunLog } from "../../src/runtime/log.ts";
import { commitPrepared, prepareSend } from "../../src/runtime/state.ts";
import { applyWaitsRecord, unreadEvents, WaitsState } from "../../src/runtime/waits.ts";
import { pending, type ToolContext } from "../../src/tools/context.ts";
import { FunctionTool } from "../../src/tools/function_tools.ts";
import { ToolSet } from "../../src/tools/registry.ts";
import type { JsonObject } from "../../src/typesys/json.ts";
import { typeFor } from "../../src/typesys/types.ts";
import { inboxType, Type, type ValueRecord, ValueKind } from "../../src/typesys/values.ts";
import { inboxEngine } from "../helpers/inbox_fixtures.ts";
import { crashAfter, graph, interruptible, NO_ENV, rejected, serving } from "../helpers/run_state_fixtures.ts";

beforeEach(() => install({ ...BUILTIN, modelRetries: 0 }));
afterEach(forget);

const CONFIG = { provider: "anthropic", model: "claude-test" };

/** A reply with `text` (none when empty) then one tool call per `[name, arguments, id]`. */
function reply(text: string, ...calls: (readonly [string, JsonObject, string])[]): Response {
  const parts = [
    ...(text ? [new TextPart(text)] : []),
    ...calls.map(([name, args, id]) => new ToolCallPart({ id, name, arguments: args })),
  ];
  const finishReason = calls.length > 0 ? "tool_calls" : "stop";
  return new Response({ message: new Message({ role: "assistant", parts }), finishReason });
}

/** Text and two `lookup` calls. */
function twoCalls(): Response {
  return reply("Checking both.", ["lookup", { topic: "a" }, "call-1"], ["lookup", { topic: "b" }, "call-2"]);
}

/** A tool `name` taking `{topic}` and running `body` with it. */
function topicTool(name: string, body: (topic: string) => unknown): FunctionTool {
  return new FunctionTool({
    name,
    description: `Tool ${name}.`,
    parametersJsonSchema: { type: "object", properties: { topic: { type: "string" } }, required: ["topic"] },
    execute: (args) => body(args.topic as string),
  });
}

/** A `lookup` tool running `body` with the topic. */
const lookupTool = (body: (topic: string) => string) => topicTool("lookup", body);

/** The START's inbox `notes: Inbox(str)`. */
const NOTES = new Parameter("notes", { contract: new ValueContract(inboxType(Type.scalar(ValueKind.STRING))) });

/** The contract of the declared output `text` (`Optional(str)` by default; `null` for none). */
function contract(text: string | null): ValueContract | null {
  if (text === null) return null;
  return new ValueContract(text === "Optional({a: int})" ? recordA(true) : typeFor(text, new Map()));
}

/**
 * One `chat` agent granted `tools` with output `output`, reading steer inbox `notes` unless
 * `steerInbox` is false; with `after`, a summarizing agent reads its output, `(interrupted)` when
 * null. `readers` more agents read `notes` beside it, each answering on its own.
 */
function chatFlow(
  options: { steerInbox?: boolean; tools?: readonly string[]; after?: boolean; output?: string | null; readers?: readonly string[] } = {},
): CompiledFlow {
  const { steerInbox = true, tools = [], after = false, output = "Optional(str)", readers = [] } = options;
  const start = new StartNode(START_ID, { params: [NOTES] });
  const chat = new AgentNode("chat", { prompt: "Help the user.", llmConfig: CONFIG, steerInbox, tools: [...tools] });
  chat.outputContract = contract(output);
  const steer = { [STEER_INBOX_KEY]: "${input.notes}" };
  const others = readers.map((id) => {
    const node = new AgentNode(id, { prompt: "Help the user.", llmConfig: CONFIG, steerInbox: true, tools: [...tools] });
    node.outputContract = contract("Optional(str)");
    return node;
  });
  const wiring: Record<string, Record<string, unknown>> = { chat: steerInbox ? steer : {} };
  for (const node of others) wiring[node.id] = steer;
  if (!after) {
    return graph([start, chat, ...others], [[START_ID, "chat"], ...others.map((node) => [START_ID, node.id] as const)], {
      wiring,
      outputs: [new FlowOutput("output", "${chat.output}"), ...others.map((node) => new FlowOutput(node.id, `\${${node.id}.output}`))],
    });
  }
  const next = new AgentNode("after", { prompt: 'summarize: ${draft :- "(interrupted)"}', llmConfig: CONFIG });
  next.params = [new Parameter("draft")];
  return graph(
    [start, chat, next],
    [
      [START_ID, "chat"],
      ["chat", "after"],
    ],
    { wiring: { ...wiring, after: { draft: "${chat.output}" } }, outputs: [new FlowOutput("output", "${after.output}")] },
  );
}

/** The engine `run` drives, so a host can deliver to it. */
let running: FlowEngine | null = null;

/** Interrupt the running engine's readers of `notes`, as a host does while the run is live; return the record's seq. */
function interruptNow(): number | null {
  return running!.deliver({ kind: "interrupt", inbox: "notes" }).seq;
}

/** Send `event` to the running engine's `notes` inbox. */
function steer(event: string): void {
  running!.deliver({ kind: "send", inbox: "notes", event });
}

/** `model` served so that building it (after the agent opened its steer inbox) interrupts. */
function interruptingAtBuild(model: ChatModel): ModelAccess {
  const base = serving(model);
  const createModel: ModelAccess["createModel"] = (config, options) => (interruptNow(), base.createModel(config, options));
  return { ...base, createModel };
}

/**
 * Run `flow` with `model` (or `models`) and `options`, after sending `before` to its `notes` inbox;
 * return its last event. The engine is `running` while it runs, and after.
 */
async function runEngine(
  flow: CompiledFlow,
  model: ChatModel,
  options: {
    tools?: ToolSet;
    onEvent?: (event: unknown) => void;
    onStream?: (chunk: StreamChunk) => void;
    numWorkers?: number;
    scheduler?: Scheduler;
    before?: readonly string[];
    models?: ModelAccess;
  } = {},
): Promise<RunEvent | undefined> {
  const { before = [], models = serving(model), ...rest } = options;
  running = inboxEngine(flow, { models, ...rest });
  for (const event of before) commitPrepared(running.log, running.state, prepareSend(running.state, "notes", event));
  return (await running.run()).at(-1);
}

/** As `runEngine`, failing unless the run succeeded; return its output. */
async function run(flow: CompiledFlow, model: ChatModel, options: Parameters<typeof runEngine>[2] = {}): Promise<unknown> {
  const last = await runEngine(flow, model, options);
  expect(last, (last as RunFailed | undefined)?.failure?.message).toBeInstanceOf(RunSucceeded);
  return (last as RunSucceeded).output;
}

/** The unread events of the last run's `notes` inbox, as values. */
function unread(): unknown[] {
  return (unreadEvents(running!.state.waits).get("notes") ?? []).map((seq) => running!.state.inboxEvents.get(seq)!.toObject());
}

/** The steps node `node` recorded in the last run. */
function steps(node = "chat"): ValueRecord[] {
  return running!.log.records().flatMap(({ record }) => (record instanceof NodeStepRecord && record.nodeId === node ? [record.step] : []));
}

/** The last run's step kinds of `node`, a closer or skipped result as its `closed` word, a cut call as `cut`. */
function shape(node = "chat"): string[] {
  return steps(node).map((step) => {
    if (step["kind"] === "model_call") return step["finish"] === "interrupted" ? "cut" : Object.hasOwn(step, "error") ? "failed" : "model_call";
    return typeof step["closed"] === "string" ? (step["closed"] as string) : String(step["kind"]);
  });
}

/** The seq of the last run's `interrupted` record. */
function recordSeq(): number {
  return running!.log.records().find(({ record }) => record instanceof InterruptedRecord)!.seq;
}

/** The `by` of the last run's honor steps of `node`. */
function honors(node = "chat"): number[] {
  return steps(node).flatMap((step) => (step["kind"] === "interrupted" ? [Number(step["by"])] : []));
}

/** The text of `node`'s cut `model_call` step in the last run. */
function cutText(node = "chat"): string {
  const step = steps(node).find((each) => each["finish"] === "interrupted")!;
  return Message.fromJSON(step["output"]).text();
}

/** A direct loop context: agent `chat` prompted "go" with no tools, calling `model`; `extra` overrides. */
function agentContext(model: ChatModel, extra: Partial<AgentRunContext>): AgentRunContext {
  return {
    nodeId: "chat",
    messages: [userMessage("go")],
    tools: [],
    llmConfig: CONFIG,
    outputType: null,
    retries: 0,
    maxToolIterations: -1,
    toolset: null,
    systemPrompt: DEFAULT_SYSTEM,
    skills: [],
    models: serving(model),
    sent: () => [],
    ...extra,
  };
}

/** The record type `{a: int}`, `Optional(...)` when `nullable`. */
function recordA(nullable = false): Type {
  return new Type({ kind: ValueKind.OBJECT, fields: new Map([["a", Type.scalar(ValueKind.INTEGER)]]), required: new Set(["a"]), nullable });
}

/** Steps recorded outside a run, with the list they go to. */
function recorded(): { steps: NodeSteps; written: ValueRecord[] } {
  const written: ValueRecord[] = [];
  return { steps: new NodeSteps(1, [], (step) => written.push(step)), written };
}

/** The `[role, text]` of each message. */
function shown(messages: readonly Message[]): [string, string][] {
  return messages.map((message) => [message.role, message.text()]);
}

/** The tool call brackets among `events`, as `[kind, callIndex, toolCallId, result or error]`. */
function toolEvents(events: readonly unknown[]): unknown[][] {
  return events.flatMap((event) => {
    if (event instanceof ToolCallStarted) return [["started", event.callIndex, event.toolCallId]];
    if (event instanceof ToolCallFinished) {
      return [["finished", event.callIndex, event.toolCallId, event.error ?? event.result]];
    }
    return [];
  });
}

/** A reply's events: one text delta per word, then `rest`. */
function words(...items: (string | Event)[]): Event[] {
  return items.map((item) => (typeof item === "string" ? new TextDelta(0, item) : item));
}

/** The `[chunk, final]` of each stream chunk. */
function chunked(chunks: readonly StreamChunk[]): [string, boolean][] {
  return chunks.map((chunk) => [chunk.chunk, chunk.final]);
}

/** A model streaming `events` once, calling `after(index)` once the consumer took event `index`. */
class Paced implements ChatModel {
  readonly provider = "anthropic";
  readonly model = "claude-test";
  /** The events handed out so far. */
  readonly sent: Event[] = [];
  closed = 0;
  readonly #events: readonly Event[];
  readonly #after: (index: number) => void | Promise<void>;

  constructor(events: readonly Event[], after: (index: number) => void | Promise<void>) {
    this.#events = events;
    this.#after = after;
  }

  stream(): EventStream {
    const events = this.#events;
    const after = this.#after;
    const sent = this.sent;
    async function* paced(): AsyncGenerator<Event> {
      for (const [index, event] of events.entries()) {
        sent.push(event);
        yield event;
        await after(index);
      }
    }
    return new EventStream(paced(), () => void this.closed++);
  }
}

/**
 * A model whose call streams `before`, then holds until its signal aborts and throws the signal's
 * reason: with nothing before, a slow first token or a non-streaming request; with reasoning
 * before, a model thinking. `waiting` resolves once the hold starts.
 */
class Held implements ChatModel {
  readonly provider = "anthropic";
  readonly model = "claude-test";
  readonly #waiting = Promise.withResolvers<void>();
  /** Resolves once the consumer waits on the first event. */
  readonly waiting = this.#waiting.promise;
  /** The signal the call was made with, once made. */
  signal: AbortSignal | undefined;
  readonly #before: readonly Event[];

  constructor(before: readonly Event[] = []) {
    this.#before = before;
  }

  stream(_request: Request, options: { signal?: AbortSignal } = {}): EventStream {
    const signal = options.signal;
    this.signal = signal;
    const waiting = this.#waiting;
    const before = this.#before;
    async function* held(): AsyncGenerator<Event> {
      yield* before;
      const { promise, reject } = Promise.withResolvers<never>();
      if (signal?.aborted) reject(signal.reason);
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      waiting.resolve();
      yield await promise;
    }
    return new EventStream(held());
  }
}

const LOOKUP_CALL = new ToolCallDelta({ index: 1, id: "call-1", name: "lookup", arguments: '{"topic": "a"}' });

// --- the loop's honor points (loop level) ------------------------------------------------ //

test("an interrupt mid-stream: the cut model_call, then {kind: interrupted, by}; the result is Interrupted", async () => {
  const host = interruptible();
  const { steps: nodeSteps, written } = recorded();
  const model = new Paced(words("hello", " big", " world", new Finish({ reason: "stop" })), (index) => {
    if (index === 1) host.interrupt(7);
  });
  const result = await runAgent(agentContext(model, { steerInbox: host.steerInbox, steps: nodeSteps }));
  expect(result).toEqual(new Interrupted(7));
  expect(written.map((step) => [step["kind"], step["finish"] ?? step["by"] ?? null])).toEqual([
    ["model_call", "interrupted"],
    ["interrupted", 7n],
  ]);
});

test("a pending interrupt at start: no model call, only the honor step", async () => {
  const host = interruptible();
  host.interrupt(3);
  const { steps: nodeSteps, written } = recorded();
  const model = new ScriptedModel([], CONFIG);
  expect(await runAgent(agentContext(model, { steerInbox: host.steerInbox, steps: nodeSteps }))).toEqual(new Interrupted(3));
  expect(model.requests).toEqual([]);
  expect(written).toEqual([{ kind: "interrupted", by: 3n }]);
});

test("an interrupt after the final reply changes nothing: its text, no honor step", async () => {
  const host = interruptible();
  const { steps: nodeSteps, written } = recorded();
  const emitEvent = (event: unknown) => void (event instanceof ModelCallFinished && host.interrupt());
  const model = new ScriptedModel([reply("done")], CONFIG);
  const result = await runAgent(agentContext(model, { steerInbox: host.steerInbox, steps: nodeSteps, emitEvent }));
  expect(result).toMatchObject({ value: "done" });
  expect(written.map((step) => step["kind"])).toEqual(["model_call"]);
});

test("a stop that lands after a cut, before the loop sees it, wins over the interrupt", async () => {
  const stop = new AbortController();
  const reason = new Error("stopped");
  const host = interruptible();
  // The cut's `ModelCallFinished` is emitted after the reply was cut and before the loop sees it.
  const emitEvent = (event: unknown) => {
    if (event instanceof ModelCallStarted) host.interrupt();
    if (event instanceof ModelCallFinished) stop.abort(reason);
  };
  const model = new ScriptedModel([words("hello", " world", new Finish({ reason: "stop" }))], CONFIG);
  const ctx = agentContext(model, { signal: stop.signal, steerInbox: host.steerInbox, emitEvent });
  expect(await rejected(runAgent(ctx))).toBe(reason);
});

test("a cut with no pending interrupt is a host fault", async () => {
  const controller = new AbortController();
  controller.abort();
  const steerInbox = { ...interruptible().steerInbox, interrupt: controller.signal };
  const fault = await rejected(runAgent(agentContext(new ScriptedModel([], CONFIG), { steerInbox })));
  expect(fault).toBeInstanceOf(CapabilityFault);
  expect(((fault as CapabilityFault).original as Error).message).toBe("node 'chat' was cut with no pending interrupt");
});

// --- the structured calls are cut too ---------------------------------------------------- //

test("a no-tools structured agent is cut in its structured call", async () => {
  const host = interruptible();
  const { steps: nodeSteps, written } = recorded();
  const model = new Paced(words('{"a"', ": 1", "}", new Finish({ reason: "stop" })), (index) => {
    if (index === 0) host.interrupt();
  });
  const outputType = recordA(true);
  const result = await runAgent(agentContext(model, { steerInbox: host.steerInbox, steps: nodeSteps, outputType }));
  expect(result).toEqual(new Interrupted(7));
  expect(written.map((step) => [step["kind"], step["finish"] ?? null])).toEqual([
    ["model_call", "interrupted"],
    ["interrupted", null],
  ]);
});

test("the trailing structured call after tools is cut, or never starts once an interrupt is pending", async () => {
  const host = interruptible();
  const { steps: nodeSteps, written } = recorded();
  const outputType = recordA(true);
  const toolset = new ToolSet({ lookup: lookupTool((topic) => `found ${topic}`) });
  // The final chat answer arrives whole, then the interrupt lands before the structured call.
  const emitEvent = (event: unknown) => void (event instanceof ModelCallFinished && event.n === 3 && host.interrupt());
  const model = new ScriptedModel([reply("", ["lookup", { topic: "a" }, "call-1"]), reply("answer"), reply('{"a": 1}')], CONFIG);
  const ctx = agentContext(model, { steerInbox: host.steerInbox, steps: nodeSteps, outputType, toolset, tools: ["lookup"], emitEvent });
  expect(await runAgent(ctx)).toEqual(new Interrupted(7));
  expect(model.requests).toHaveLength(2);
  expect(written.map((step) => step["kind"])).toEqual(["model_call", "tool_result", "model_call", "interrupted"]);
});

test("a resumed start past the honor before the trailing structured call honors it again: no live call", async () => {
  const outputType = recordA(true);
  const toolset = () => new ToolSet({ lookup: lookupTool((topic) => `found ${topic}`) });
  const host = interruptible();
  const { steps: first, written } = recorded();
  const emitEvent = (event: unknown) => void (event instanceof ModelCallFinished && event.n === 3 && host.interrupt());
  const live = new ScriptedModel([reply("", ["lookup", { topic: "a" }, "call-1"]), reply("answer"), reply('{"a": 1}')], CONFIG);
  const tools = ["lookup"];
  await runAgent(agentContext(live, { steerInbox: host.steerInbox, steps: first, outputType, toolset: toolset(), tools, emitEvent }));
  expect(written.map((step) => step["kind"])).toEqual(["model_call", "tool_result", "model_call", "interrupted"]);

  // A crash before the commit: the honor step deleted the pending interrupt, so the signal is unset.
  const resumed: ValueRecord[] = [];
  const steps = new NodeSteps(2, written, (step) => resumed.push(step));
  const model = new ScriptedModel([reply('{"a": 1}')], CONFIG);
  const ctx = agentContext(model, { steerInbox: interruptible().steerInbox, steps, outputType, toolset: toolset(), tools });
  expect(await runAgent(ctx)).toEqual(new Interrupted(7));
  expect(model.requests).toEqual([]);
  expect(resumed).toEqual([]);
});

/**
 * Run `chat` live over `replies`, interrupted once model call `cutAt` finished, then resume it
 * from the steps it wrote with nothing pending; return what each start wrote and the resume's
 * result and requests.
 */
async function resumedAfterHonor(replies: Response[], cutAt: number, extra: Partial<AgentRunContext>) {
  const host = interruptible();
  const { steps: first, written } = recorded();
  const emitEvent = (event: unknown) => void (event instanceof ModelCallFinished && event.n === cutAt && host.interrupt());
  const live = await runAgent(agentContext(new ScriptedModel(replies, CONFIG), { ...extra, steerInbox: host.steerInbox, steps: first, emitEvent }));
  // A crash before the commit: the honor step deleted the pending interrupt, so the signal is unset.
  const resumed: ValueRecord[] = [];
  const steps = new NodeSteps(2, written, (step) => resumed.push(step));
  const model = new ScriptedModel(replies.slice(cutAt), CONFIG);
  const result = await runAgent(agentContext(model, { ...extra, steerInbox: interruptible().steerInbox, steps }));
  return { live, written: written.map((step) => step["kind"]), result, requests: model.requests.length, resumed };
}

test("a resumed start past the honor after an invalid structured reply makes no correction call", async () => {
  const run = await resumedAfterHonor([reply("not json"), reply("still not"), reply("nope")], 1, { outputType: recordA(true), retries: 2 });
  expect([run.live, run.written]).toEqual([new Interrupted(7), ["model_call", "interrupted"]]);
  expect([run.result, run.requests, run.resumed]).toEqual([new Interrupted(7), 0, []]);
});

test("a resumed start past the honor after a trailing structured attempt makes no correction call", async () => {
  const toolset = new ToolSet({ lookup: lookupTool((topic) => `found ${topic}`) });
  const replies = [reply("", ["lookup", { topic: "a" }, "call-1"]), reply("answer"), reply("not json"), reply("nope"), reply("nope")];
  const run = await resumedAfterHonor(replies, 4, { outputType: recordA(true), retries: 2, toolset, tools: ["lookup"] });
  expect([run.live, run.written]).toEqual([new Interrupted(7), ["model_call", "tool_result", "model_call", "model_call", "interrupted"]]);
  expect([run.result, run.requests, run.resumed]).toEqual([new Interrupted(7), 0, []]);
});

/**
 * The steps of a start that answered "draft" and read a late steer after it, as the engine writes
 * them, before a crash: `extra` sets up the agent, and `replies` follow "draft" for the live run.
 */
async function draftThenSteer(extra: Partial<AgentRunContext>, replies: Response[] = []): Promise<ValueRecord[]> {
  const { steps, written } = recorded();
  await runAgent(agentContext(new ScriptedModel([reply("draft"), ...replies], CONFIG), { ...extra, steps }));
  const steer = { kind: "steer", inbox: "owner", from: [100n], values: ["and cite"] } as unknown as ValueRecord;
  return [written[0]!, steer];
}

/** The `[kind, by]` of each step, `by` only on an honor step. */
const honorShape = (steps: readonly ValueRecord[]) =>
  steps.map((step) => (step["kind"] === "interrupted" ? ["interrupted", Number(step["by"])] : [step["kind"]]));

test("a resumed start past a recorded late steer honors the interrupt that cut the call after it: no live call", async () => {
  const prior = await draftThenSteer({});
  // The crash came after the interrupted record, before the honor step: the interrupt is pending.
  const host = interruptible();
  host.interrupt(12);
  const resumed: ValueRecord[] = [];
  const steps = new NodeSteps(2, prior, (step) => resumed.push(step));
  const model = new ScriptedModel([], CONFIG);
  expect(await runAgent(agentContext(model, { steerInbox: host.steerInbox, steps }))).toEqual(new Interrupted(12));
  expect(model.requests).toEqual([]);
  expect(honorShape(resumed)).toEqual([["interrupted", 12]]);
});

test("a resumed start past a recorded late steer and an honor in its call's retry wait honors it again: no live call", async () => {
  install({ ...BUILTIN, modelRetries: 1 });
  const prior = await draftThenSteer({});
  // The start after the steer: its call fails, and the interrupt lands in the retry wait, which writes no cut call.
  const host = interruptible();
  const scheduler = waitingScheduler();
  const written: ValueRecord[] = [];
  const failing = new ScriptedModel([new ProviderError("server", "boom", { retryAfter: 60 })], CONFIG);
  const cut = runAgent(agentContext(failing, { steerInbox: host.steerInbox, steps: new NodeSteps(2, prior, (step) => written.push(step)), scheduler }));
  await scheduler.slept;
  host.interrupt(12);
  expect(await cut).toEqual(new Interrupted(12));
  expect(honorShape(written)).toEqual([["model_call"], ["interrupted", 12]]);
  expect(Object.hasOwn(written[0]!, "error")).toBe(true);

  // A crash before the commit: the honor step deleted the pending interrupt, so the signal is unset.
  const resumed: ValueRecord[] = [];
  const steps = new NodeSteps(3, [...prior, ...written], (step) => resumed.push(step));
  const model = new ScriptedModel([], CONFIG);
  expect(await runAgent(agentContext(model, { steerInbox: interruptible().steerInbox, steps, scheduler }))).toEqual(new Interrupted(12));
  expect(model.requests).toEqual([]);
  expect(resumed).toEqual([]);
});

test("a resumed structured agent past a recorded late steer honors the interrupt: its trailing call never starts", async () => {
  const toolset = () => new ToolSet({ lookup: lookupTool((topic) => `found ${topic}`) });
  const extra = { outputType: recordA(true), tools: ["lookup"] };
  const prior = await draftThenSteer({ ...extra, toolset: toolset() }, [reply('{"value": {"a": 1}}')]);
  const host = interruptible();
  host.interrupt(12);
  const resumed: ValueRecord[] = [];
  const steps = new NodeSteps(2, prior, (step) => resumed.push(step));
  const model = new ScriptedModel([reply('{"a": 1}')], CONFIG);
  const ctx = agentContext(model, { ...extra, toolset: toolset(), steerInbox: host.steerInbox, steps });
  expect(await runAgent(ctx)).toEqual(new Interrupted(12));
  expect(model.requests).toEqual([]);
  expect(honorShape(resumed)).toEqual([["interrupted", 12]]);
});

test("generateStructured doesn't retry a cut call", async () => {
  const interruptSignal = new AbortController();
  const model = new Paced(words('{"a"', ": x", "}", new Finish({ reason: "stop" })), (index) => {
    if (index === 0) interruptSignal.abort();
  });
  const cut = await rejected(
    generateStructured(model, [userMessage("go")], recordA(), { retries: 3, interrupt: interruptSignal.signal }),
  );
  expect(cut).toBeInstanceOf(ReplyInterrupted);
  expect(model.sent).toHaveLength(2);
});

// --- interrupts at loop safe points (engine) ---------------------------------------------- //

test("an interrupt before the first model call: no call, null, the steer stays unread", async () => {
  const model = new ScriptedModel([], CONFIG);
  expect(await run(chatFlow(), model, { models: interruptingAtBuild(model), before: ["never read"] })).toBeNull();
  expect(model.requests).toEqual([]);
  expect(unread()).toEqual(["never read"]);
  expect(shape()).toEqual(["interrupted"]);
  expect(honors()).toEqual([recordSeq()]);
});

test("an agent without a steer inbox isn't interrupted: an empty Stop is recorded; the event stays unread", async () => {
  const model = new ScriptedModel([reply("done")], CONFIG);
  expect(await run(chatFlow({ steerInbox: false }), model, { models: interruptingAtBuild(model), before: ["ignored"] })).toBe("done");
  const stops = running!.log.records().filter(({ record }) => record instanceof InterruptedRecord);
  expect(stops.map(({ record }) => [...(record as InterruptedRecord).nodes])).toEqual([[]]);
  expect(unread()).toEqual(["ignored"]);
  expect(shown(model.requests[0]!.messages).at(-1)).toEqual(["user", "Help the user."]);
});

test("an interrupt after a reply skips its calls and ends null", async () => {
  const ran: string[] = [];
  const events: unknown[] = [];
  const onEvent = (event: unknown) => {
    events.push(event);
    if (event instanceof ModelCallFinished) interruptNow();
  };
  const lookup = lookupTool((topic) => (ran.push(topic), "found"));
  const model = new ScriptedModel([twoCalls()], CONFIG);
  expect(await run(chatFlow({ tools: ["lookup"] }), model, { tools: new ToolSet({ lookup }), onEvent })).toBeNull();
  expect(ran).toEqual([]);
  expect(model.requests).toHaveLength(1);
  expect(toolEvents(events)).toEqual([
    ["started", 0, "call-1"],
    ["finished", 0, "call-1", "interrupted"],
    ["started", 1, "call-2"],
    ["finished", 1, "call-2", "interrupted"],
  ]);
  expect(shape()).toEqual(["model_call", "skipped", "skipped", "interrupted"]);
  // The record closed no host call, so no observer announced it.
  expect(events.filter((event) => event instanceof CallClosed)).toEqual([]);
});

test("an interrupt before a tool call skips only the remaining calls", async () => {
  const ran: string[] = [];
  const lookup = lookupTool((topic) => (ran.push(topic), interruptNow(), "found"));
  const model = new ScriptedModel([twoCalls()], CONFIG);
  expect(await run(chatFlow({ tools: ["lookup"] }), model, { tools: new ToolSet({ lookup }) })).toBeNull();
  expect(ran).toEqual(["a"]);
  expect(model.requests).toHaveLength(1);
  expect(shape()).toEqual(["model_call", "tool_result", "skipped", "interrupted"]);
});

test("skipped tool calls reach the host as interrupted tool events", async () => {
  const events: unknown[] = [];
  const lookup = lookupTool((topic) => (interruptNow(), `found ${topic}`));
  const model = new ScriptedModel([twoCalls()], CONFIG);
  await run(chatFlow({ tools: ["lookup"] }), model, { tools: new ToolSet({ lookup }), onEvent: (event) => void events.push(event) });
  const brackets = events.filter((event) => event instanceof ToolCallStarted || event instanceof ToolCallFinished);
  const ids = (callIndex: number) => ({ nodeId: "chat", n: 1, callIndex, toolCallId: `call-${callIndex + 1}`, name: "lookup" });
  expect(brackets).toEqual([
    new ToolCallStarted({ ...ids(0), arguments: { topic: "a" } }),
    new ToolCallFinished({ ...ids(0), result: "found a" }),
    new ToolCallStarted({ ...ids(1), arguments: { topic: "b" } }),
    new ToolCallFinished({ ...ids(1), error: "interrupted" }),
  ]);
});

test("an interrupt at the top of a later iteration ends null; a steer sent with it stays queued", async () => {
  const lookup = lookupTool(() => (steer("too late"), interruptNow(), "found"));
  const model = new ScriptedModel([reply("Looking.", ["lookup", { topic: "a" }, "call-1"])], CONFIG);
  expect(await run(chatFlow({ tools: ["lookup"] }), model, { tools: new ToolSet({ lookup }) })).toBeNull();
  expect(model.requests).toHaveLength(1);
  expect(unread()).toEqual(["too late"]);
  expect(shape()).toEqual(["model_call", "tool_result", "interrupted"]);
});

test("an interrupted Optional(str) agent succeeds null and the flow continues", async () => {
  const model = new ScriptedModel([reply("summary")], CONFIG);
  expect(await run(chatFlow({ after: true }), model, { models: interruptingAtBuild(model) })).toBe("summary");
  expect(shown(model.requests[0]!.messages).at(-1)).toEqual(["user", "summarize: (interrupted)"]);
});

test("an interrupt after the reader finished records an empty Stop and stops nothing", async () => {
  let started = 0;
  const seqs: (number | null)[] = [];
  const onEvent = (event: unknown) => void (event instanceof ModelCallStarted && ++started === 2 && seqs.push(interruptNow()));
  const model = new ScriptedModel([reply("chat done"), reply("summary")], CONFIG);
  expect(await run(chatFlow({ after: true }), model, { onEvent })).toBe("summary");
  expect(seqs).toHaveLength(1);
  const record = running!.log.records().find(({ seq }) => seq === seqs[0])!.record as InterruptedRecord;
  expect([...record.nodes]).toEqual([]);
  expect(shown(model.requests[1]!.messages).at(-1)).toEqual(["user", "summarize: chat done"]);
});

test("a too-deep tool call fails the node even with the interrupt pending", async () => {
  const ran: string[] = [];
  const lookup = lookupTool((topic) => (ran.push(topic), "found"));
  const deep = '{"a": '.repeat(100) + '"leaf"' + "}".repeat(100);
  const call = new ToolCallPart({ id: "call-1", name: "lookup", arguments: null, rawArguments: `{"x": ${deep}}` });
  const model = new ScriptedModel(
    [new Response({ message: new Message({ role: "assistant", parts: [call] }), finishReason: "tool_calls" })],
    CONFIG,
  );
  // Once the whole reply arrived, so the interrupt is pending when the reply is checked.
  const onEvent = (event: unknown) => void (event instanceof ModelCallFinished && interruptNow());
  const last = await runEngine(chatFlow({ tools: ["lookup"] }), model, { tools: new ToolSet({ lookup }), onEvent });
  expect(last).toBeInstanceOf(RunFailed);
  expect((last as RunFailed).failure.code).toBe("node.execute");
  expect((last as RunFailed).failure.message).toContain("tool call 'lookup' arguments at x");
  expect(ran).toEqual([]);
});

// A LOOP flow whose agent reads a steer inbox: two LOOP turns, each an
// AGENT reply folded into the transcript; an interrupted reply folds as "-".
const LOOP_FLOW = `
id: t
name: t
input:
  seed: !str
  notes: !Inbox(str)
defs:
  body:
    input:
      transcript: !str
      exited: !bool
      notes: !Inbox(str)
    nodes:
      reply:
        kind: agent
        steer_inbox: \${input.notes}
        tools: [ping]
        input:
          transcript: \${input.transcript}
        output: !Optional(str)
        prompt: "history \${transcript}"
      fold:
        kind: code
        code: |
          return { transcript: inputs.transcript + "|" + (inputs.reply ?? "-"), exited: inputs.exited }
        input:
          transcript: \${input.transcript}
          reply:      \${reply.output}
          exited:     \${input.exited}
        output:
          transcript: !str
          exited: !bool
    output: \${fold.output}
nodes:
  loop:
    kind: loop
    call: body
    input:
      transcript: \${input.seed}
      exited: false
      notes: \${input.notes}
    times: 2
output: \${loop.output.transcript}
`;

test("an interrupt names only the running loop occurrence; the cut uses the Stop up, so the next one answers", async () => {
  const log = `${process.env["TMPDIR"] ?? "/tmp"}/yian-agent-interrupt-loop-${process.pid}-${Date.now()}.jsonl`;
  let started = 0;
  // The first occurrence is interrupted during its model call, so its ping call is skipped.
  const onEvent = (event: unknown) => void (event instanceof ModelCallStarted && ++started === 1 && interrupt(log, "notes"));
  const ping = new FunctionTool({ name: "ping", description: "Ping.", parametersJsonSchema: { type: "object", properties: {} }, execute: () => "pong" });
  const model = new ScriptedModel([reply("partial", ["ping", {}, "p-1"]), reply("turn2")], CONFIG);
  const result = await runFlow(await loadFlow(LOOP_FLOW), { seed: "s" }, {
    tools: { ping },
    onEvent,
    llmConfig: CONFIG,
    models: serving(model),
    env: NO_ENV,
    log,
  });
  expect(result.status, result.failure?.message).toBe("succeeded");
  expect(result.output).toBe("s|-|turn2");
  expect(model.requests).toHaveLength(2);
  const stops = readRunLog(log).flatMap(({ record }) => (record instanceof InterruptedRecord ? [[...record.nodes]] : []));
  expect(stops).toEqual([["loop#0/reply"]]);
});

test("a reader loop with no take or wait: a Stop recorded before it stops only its first iteration", async () => {
  const log = `${process.env["TMPDIR"] ?? "/tmp"}/yian-agent-stop-loop-${process.pid}-${Date.now()}.jsonl`;
  // Recorded as the LOOP starts, before its first body opens the inbox.
  const onEvent = (event: unknown) => void (event instanceof NodeStarted && event.nodeId === "loop" && interrupt(log, "notes"));
  const ping = new FunctionTool({ name: "ping", description: "Ping.", parametersJsonSchema: { type: "object", properties: {} }, execute: () => "pong" });
  const model = new ScriptedModel([reply("two"), reply("three")], CONFIG);
  const result = await runFlow(await loadFlow(LOOP_FLOW.replace("times: 2", "times: 3")), { seed: "s" }, {
    tools: { ping },
    onEvent,
    llmConfig: CONFIG,
    models: serving(model),
    env: NO_ENV,
    log,
  });
  expect(result.status, result.failure?.message).toBe("succeeded");
  expect(result.output).toBe("s|-|two|three");
  expect(model.requests).toHaveLength(2);
  const records = readRunLog(log);
  const stops = records.flatMap(({ record }) => (record instanceof InterruptedRecord ? [[...record.nodes]] : []));
  expect(stops).toEqual([[], ["loop#0/reply"]]);
  const honors = records.filter(({ record }) => record instanceof NodeStepRecord && record.step["kind"] === "interrupted");
  expect(honors.map(({ record }) => (record as NodeStepRecord).nodeId)).toEqual(["loop#0/reply"]);
  const w = new WaitsState();
  for (const envelope of records) applyWaitsRecord(w, envelope);
  expect(w.stops.size).toBe(0);
});

// --- the stream is a safe point ----------------------------------------------------------- //

test("an interrupt mid-stream records the partial text and ends the stream", async () => {
  const model = new ScriptedModel([words("hello", " big", " world", LOOKUP_CALL, new Finish({ reason: "tool_calls" }))], CONFIG);
  const chunks: StreamChunk[] = [];
  const events: unknown[] = [];
  const ran: string[] = [];
  const onStream = (chunk: StreamChunk) => {
    chunks.push(chunk);
    if (chunk.chunk === " big") interruptNow();
  };
  const lookup = lookupTool((topic) => (ran.push(topic), "found"));
  const output = await run(chatFlow({ tools: ["lookup"] }), model, {
    tools: new ToolSet({ lookup }),
    onStream,
    onEvent: (event) => void events.push(event),
  });
  expect(output).toBeNull();
  expect(cutText()).toBe("hello big");
  expect(ran).toEqual([]);
  expect(chunked(chunks)).toEqual([
    ["hello", false],
    [" big", false],
    ["", true],
  ]);
  const finished = events.filter((event) => event instanceof ModelCallFinished);
  expect(finished).toHaveLength(1);
  expect([finished[0]!.error, finished[0]!.usage, finished[0]!.n]).toEqual([null, null, 1]);
  expect(toolEvents(events)).toEqual([]);
  expect(shape()).toEqual(["cut", "interrupted"]);
});

test("an interrupted stream reports the usage received so far", async () => {
  const usage = new Usage({ inputTokens: 1000, outputTokens: 1, totalTokens: 1001 });
  const model = new ScriptedModel([[new UsageReport(usage), ...words("hello", " big", " world", new Finish({ reason: "stop" }))]], CONFIG);
  const events: unknown[] = [];
  const onStream = (chunk: StreamChunk) => void (chunk.chunk === " big" && interruptNow());
  expect(await run(chatFlow(), model, { onStream, onEvent: (event) => void events.push(event) })).toBeNull();
  const finished = events.filter((event) => event instanceof ModelCallFinished);
  expect(finished.map((event) => [event.usage, event.error])).toEqual([
    [new TokenUsage({ inputTokens: 1000, outputTokens: 1, totalTokens: 1001 }), null],
  ]);
});

test("an interrupt mid-stream in a pooled run records partial text", async () => {
  const all = ["hello", " big", " wide", " world"];
  const seen = Promise.withResolvers<void>();
  // Pause after the second word until the host has seen it.
  const model = new Paced(words(...all, new Finish({ reason: "stop" })), (index) => (index === 1 ? seen.promise : undefined));
  const onStream = (chunk: StreamChunk) => {
    if (chunk.chunk === " big") {
      interruptNow();
      seen.resolve();
    }
  };
  expect(await run(chatFlow(), model, { onStream, numWorkers: 2 })).toBeNull();
  const full = all.join("");
  const text = cutText();
  expect(text.length).toBeGreaterThan(0);
  expect(full.startsWith(text) && text !== full).toBe(true);
  expect(model.sent.length).toBeLessThan(all.length);
});

test("an interrupt on the last chunk records the whole reply and skips its call", async () => {
  const usage = new Usage({ inputTokens: 500, outputTokens: 20, totalTokens: 520 });
  const model = new ScriptedModel(
    [
      [
        new ToolCallDelta({ index: 0, id: "call-1", name: "lookup", arguments: '{"topic": "a"}' }),
        new UsageReport(usage),
        new TextDelta(1, "ok"),
        new TextDelta(1, " go"),
        new Finish({ reason: "tool_calls" }),
      ],
    ],
    CONFIG,
  );
  const ran: string[] = [];
  const events: unknown[] = [];
  // The reply's last text chunk.
  const onStream = (chunk: StreamChunk) => void (chunk.chunk === " go" && interruptNow());
  const lookup = lookupTool((topic) => (ran.push(topic), "found"));
  const output = await run(chatFlow({ tools: ["lookup"] }), model, {
    tools: new ToolSet({ lookup }),
    onStream,
    onEvent: (event) => void events.push(event),
  });
  expect(output).toBeNull();
  expect(ran).toEqual([]);
  expect(events.filter((event) => event instanceof ModelCallFinished).map((event) => event.usage)).toEqual([
    new TokenUsage({ inputTokens: 500, outputTokens: 20, totalTokens: 520 }),
  ]);
  expect(toolEvents(events)).toEqual([
    ["started", 0, "call-1"],
    ["finished", 0, "call-1", "interrupted"],
  ]);
  expect(shape()).toEqual(["model_call", "skipped", "interrupted"]);
});

test("an interrupt after a reply's only text chunk records the whole reply and skips its calls", async () => {
  const ran: string[] = [];
  const lookup = lookupTool((topic) => (ran.push(topic), "found"));
  const model = new ScriptedModel([twoCalls()], CONFIG);
  const onStream = (chunk: StreamChunk) => void (chunk.chunk === "Checking both." && interruptNow());
  const output = await run(chatFlow({ tools: ["lookup"] }), model, { tools: new ToolSet({ lookup }), onStream });
  expect(output).toBeNull();
  expect(ran).toEqual([]);
  expect(model.requests).toHaveLength(1);
  expect(shape()).toEqual(["model_call", "skipped", "skipped", "interrupted"]);
});

test("an interrupt while a model call waits for its first event aborts the request at once: an empty cut", async () => {
  const model = new Held();
  const chunks: StreamChunk[] = [];
  const events: unknown[] = [];
  const onStream = (chunk: StreamChunk) => void chunks.push(chunk);
  const done = run(chatFlow(), model, { onStream, onEvent: (event) => void events.push(event) });
  await model.waiting;
  interruptNow();
  expect(await done).toBeNull();
  expect(model.signal?.aborted).toBe(true);
  expect(shape()).toEqual(["cut", "interrupted"]);
  expect(cutText()).toBe("");
  expect(steps()[0]!["usage"]).toBeNull();
  expect(chunked(chunks)).toEqual([["", true]]);
  const finished = events.filter((event) => event instanceof ModelCallFinished);
  expect(finished.map((event) => [event.error, event.usage, event.n])).toEqual([[null, null, 1]]);
});

test("an interrupt while the model streams reasoning aborts the request at once: the cut drops the reasoning", async () => {
  const usage = new Usage({ inputTokens: 7, outputTokens: 2, totalTokens: 9 });
  const model = new Held([
    new ReasoningDelta(0, "think"),
    new ReasoningDelta(0, "ing"),
    new PartDone(0, new ReasoningPart("thinking")),
    new UsageReport(usage),
  ]);
  const events: unknown[] = [];
  const done = run(chatFlow(), model, { onStream: () => {}, onEvent: (event) => void events.push(event) });
  await model.waiting;
  interruptNow();
  expect(await done).toBeNull();
  expect(model.signal?.aborted).toBe(true);
  expect(shape()).toEqual(["cut", "interrupted"]);
  expect(Message.fromJSON(steps()[0]!["output"]).parts).toEqual([]);
  const finished = events.filter((event) => event instanceof ModelCallFinished);
  const used = new TokenUsage({ inputTokens: 7, outputTokens: 2, totalTokens: 9 });
  expect(finished.map((event) => [event.error, event.usage])).toEqual([[null, used]]);
});

test("once a reply's tool call starts streaming, an interrupt no longer aborts it: the reply stands, its call is skipped", async () => {
  const ran: string[] = [];
  const events: unknown[] = [];
  const model = new Paced([new ReasoningDelta(0, "hmm"), LOOKUP_CALL, new Finish({ reason: "tool_calls" })], (index) => {
    if (index === 1) interruptNow();
  });
  const lookup = lookupTool((topic) => (ran.push(topic), "found"));
  const output = await run(chatFlow({ tools: ["lookup"] }), model, {
    tools: new ToolSet({ lookup }),
    onEvent: (event) => void events.push(event),
  });
  expect(output).toBeNull();
  expect(ran).toEqual([]);
  expect(shape()).toEqual(["model_call", "skipped", "interrupted"]);
});

test("an interrupt as a model call starts cuts it before its reply: its calls never start", async () => {
  const ran: string[] = [];
  const onEvent = (event: unknown) => void (event instanceof ModelCallStarted && interruptNow());
  const lookup = lookupTool((topic) => (ran.push(topic), "found"));
  const model = new ScriptedModel([twoCalls()], CONFIG);
  const output = await run(chatFlow({ tools: ["lookup"] }), model, { tools: new ToolSet({ lookup }), onEvent, onStream: () => {} });
  expect(output).toBeNull();
  expect(ran).toEqual([]);
  expect(model.requests).toHaveLength(1);
  expect(shape()).toEqual(["cut", "interrupted"]);
  expect(cutText()).toBe("");
});

test("callModel: an interrupt before the first event rejects with an empty reply; a stop with it wins", async () => {
  const events: unknown[] = [];
  const live = liveSinks({ nodeId: "chat", llmConfig: CONFIG, emitEvent: (event) => void events.push(event) });
  const interruptSignal = new AbortController();
  const model = new Held();
  const call = callModel(live, model, REQUEST, { purpose: "chat", interrupt: interruptSignal.signal });
  await model.waiting;
  interruptSignal.abort(new Error("interrupted"));
  const cut = await rejected(call);
  expect(cut).toBeInstanceOf(ReplyInterrupted);
  expect([(cut as ReplyInterrupted).reply.parts, (cut as ReplyInterrupted).usage]).toEqual([[], null]);
  expect(typesAndErrors(events)).toEqual([
    ["ModelCallStarted", null],
    ["ModelCallFinished", null],
  ]);

  const stop = new AbortController();
  const both = new AbortController();
  const held = new Held();
  const stopped = callModel(null, held, REQUEST, { purpose: "chat", signal: stop.signal, interrupt: both.signal });
  await held.waiting;
  both.abort(new Error("interrupted"));
  stop.abort(new Error("stopped"));
  expect(((await rejected(stopped)) as Error).message).toBe("stopped");
});

test("an interrupt after the last text chunk, before the stream ends, cuts the whole reply", async () => {
  const events: unknown[] = [];
  const chunks: StreamChunk[] = [];
  const usage = new Usage({ inputTokens: 5, outputTokens: 3, totalTokens: 8 });
  const model = new Paced(words("hello", " world", new UsageReport(usage), new Finish({ reason: "stop" })), (index) => {
    if (index === 1) interruptNow();
  });
  const output = await run(chatFlow(), model, {
    onEvent: (event) => void events.push(event),
    onStream: (chunk) => void chunks.push(chunk),
  });
  expect(output).toBeNull();
  expect(shape()).toEqual(["cut", "interrupted"]);
  expect(cutText()).toBe("hello world");
  expect(steps("chat")[0]!["usage"]).toMatchObject({ input_tokens: 5n, output_tokens: 3n });
  expect(events.filter((event) => event instanceof ModelCallFinished).map((event) => event.usage)).toEqual([
    new TokenUsage({ inputTokens: 5, outputTokens: 3, totalTokens: 8 }),
  ]);
  expect(chunked(chunks)).toEqual([
    ["hello", false],
    [" world", false],
    ["", true],
  ]);
});

test("a cut with no stream sink still records the text received", async () => {
  const model = new Paced(words("hello", " big", " world", new Finish({ reason: "stop" })), (index) => void (index === 1 && interruptNow()));
  expect(await run(chatFlow(), model)).toBeNull();
  expect(cutText()).toBe("hello big");
  expect(model.closed).toBe(1);
});

test("a partial reply's tool call never runs", async () => {
  const ran: string[] = [];
  const events: unknown[] = [];
  const model = new ScriptedModel(
    [[new TextDelta(0, "hello"), LOOKUP_CALL, new TextDelta(2, " big"), new Finish({ reason: "tool_calls" })]],
    CONFIG,
  );
  const lookup = lookupTool((topic) => (ran.push(topic), "found"));
  const output = await run(chatFlow({ tools: ["lookup"] }), model, {
    tools: new ToolSet({ lookup }),
    onStream: (chunk) => void (chunk.chunk === "hello" && interruptNow()),
    onEvent: (event) => void events.push(event),
  });
  expect(output).toBeNull();
  expect(cutText()).toBe("hello");
  expect(ran).toEqual([]);
  expect(toolEvents(events)).toEqual([]);
});

test("a non-text event after the interrupt doesn't cut the reply", async () => {
  const ran: string[] = [];
  const events: unknown[] = [];
  const usage = new Usage({ inputTokens: 5, outputTokens: 3, totalTokens: 8 });
  const model = new ScriptedModel(
    [
      [
        new TextDelta(0, "hello"),
        new TextDelta(0, ""),
        new UsageReport(usage),
        LOOKUP_CALL,
        new ReasoningDelta(2, "thinking"),
        new Finish({ reason: "tool_calls" }),
      ],
    ],
    CONFIG,
  );
  const lookup = lookupTool((topic) => (ran.push(topic), "found"));
  const output = await run(chatFlow({ tools: ["lookup"] }), model, {
    tools: new ToolSet({ lookup }),
    onStream: (chunk) => void (chunk.chunk === "hello" && interruptNow()),
    onEvent: (event) => void events.push(event),
  });
  expect(output).toBeNull();
  expect(ran).toEqual([]);
  expect(events.filter((event) => event instanceof ModelCallFinished).map((event) => event.usage)).toEqual([
    new TokenUsage({ inputTokens: 5, outputTokens: 3, totalTokens: 8 }),
  ]);
  expect(toolEvents(events)).toEqual([
    ["started", 0, "call-1"],
    ["finished", 0, "call-1", "interrupted"],
  ]);
});

// --- the output contract ------------------------------------------------------------------- //

test.each([
  ["str", "str"],
  ["no output:", null],
])("an interrupted agent with output %s fails agent.interrupted, with no messages commit", async (_name, output) => {
  const model = new ScriptedModel([], CONFIG);
  const last = await runEngine(chatFlow({ output }), model, { models: interruptingAtBuild(model) });
  expect(last).toBeInstanceOf(RunFailed);
  expect((last as RunFailed).failure.code).toBe("agent.interrupted");
  expect((last as RunFailed).failure.nodeId).toBe("chat");
  expect((last as RunFailed).failure.message).toBe(
    "agent node 'chat' was interrupted and its output doesn't allow null; declare `output: !Optional(...)` to route on an interrupt",
  );
  expect(running!.state.pool.store.has("chat.new_messages")).toBe(false);
});

test("an interrupted Optional({a: int}) agent succeeds null", async () => {
  const model = new ScriptedModel([], CONFIG);
  expect(await run(chatFlow({ output: "Optional({a: int})" }), model, { models: interruptingAtBuild(model) })).toBeNull();
});

// --- pending calls close interrupted ------------------------------------------------------ //

/** `hold` returns pending(); `save` runs `body`. Both unsafe, so `hold` runs alone first. */
function holdAndSave(body: () => unknown): ToolSet {
  return new ToolSet({
    hold: topicTool("hold", () => pending()),
    save: topicTool("save", body),
  });
}

/** A reply calling `hold` then `save`. */
const holdThenSave = () => reply("", ["hold", { topic: "h" }, "c-hold"], ["save", { topic: "s" }, "c-save"]);

test("an interrupt while a sibling runs closes the pending call: its closer, then the honor step; no wait", async () => {
  const events: unknown[] = [];
  const tools = holdAndSave(() => (interruptNow(), "saved"));
  const model = new ScriptedModel([holdThenSave()], CONFIG);
  const flow = chatFlow({ tools: ["hold", "save"] });
  expect(await run(flow, model, { tools, onEvent: (event) => void events.push(event) })).toBeNull();
  expect(shape()).toEqual(["model_call", "pending", "tool_result", "interrupted", "interrupted"]);
  expect(steps()[3]).toMatchObject({ call_id: "c-hold", closed: "interrupted", output: TOOL_INTERRUPTED_OUTCOME, is_error: true });
  expect(running!.log.records().some(({ record }) => record instanceof NodeWaitingRecord)).toBe(false);
  expect(events.filter((event) => event instanceof CallClosed)).toEqual([
    new CallClosed({ callId: `${running!.state.runId}/chat/1/0`, reason: "interrupted" }),
  ]);
});

test("a pending call the host answered before the interrupt keeps its answer: no closer", async () => {
  const callId = () => `${running!.state.runId}/chat/1/0`;
  const tools = holdAndSave(() => {
    running!.deliver({ kind: "complete", callId: callId(), result: { output: "held" } });
    interruptNow();
    return "saved";
  });
  const model = new ScriptedModel([holdThenSave()], CONFIG);
  expect(await run(chatFlow({ tools: ["hold", "save"] }), model, { tools })).toBeNull();
  expect(shape()).toEqual(["model_call", "pending", "tool_result", "tool_result", "interrupted"]);
  expect(steps()[2]).toMatchObject({ call_id: "c-hold", output: "held" });
});

test("a call that pends after the record is registered closed; its closer, then the honor step", async () => {
  const events: unknown[] = [];
  // One safe group: `save` interrupts while `hold`, already started, pends a tick later.
  const saveThenHold = reply("", ["save", {}, "c-save"], ["hold", {}, "c-hold"]);
  const model = new ScriptedModel([saveThenHold], CONFIG);
  const safe = new ToolSet({
    hold: new FunctionTool({ name: "hold", description: "Hold.", parametersJsonSchema: { type: "object", properties: {} }, isConcurrencySafe: () => true, execute: async () => (await Promise.resolve(), pending()) }),
    save: new FunctionTool({ name: "save", description: "Save.", parametersJsonSchema: { type: "object", properties: {} }, isConcurrencySafe: () => true, execute: () => (interruptNow(), "saved") }),
  });
  expect(await run(chatFlow({ tools: ["hold", "save"] }), model, { tools: safe, onEvent: (event) => void events.push(event) })).toBeNull();
  expect(shape()).toEqual(["model_call", "tool_result", "pending", "interrupted", "interrupted"]);
  expect(events.filter((event) => event instanceof CallClosed)).toEqual([
    new CallClosed({ callId: `${running!.state.runId}/chat/1/1`, reason: "interrupted" }),
  ]);
});

// --- a running tool call learns of the interrupt ------------------------------------------- //

/** Resolve once `signal` aborts: at once when it already has. */
function aborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

/**
 * A tool `name`, safe to run beside others when `safe`, that keeps its context in `seen`, calls
 * `began`, then returns `<name> stopped` once its `ctx.interrupted` aborts.
 */
function stoppingTool(name: string, seen: Map<string, ToolContext>, began: () => void, safe = false): FunctionTool {
  return new FunctionTool({
    name,
    description: `Tool ${name}.`,
    parametersJsonSchema: { type: "object", properties: {} },
    isConcurrencySafe: safe ? () => true : null,
    execute: async (_args, ctx) => {
      seen.set(name, ctx);
      began();
      await aborted(ctx.interrupted);
      return `${name} stopped`;
    },
  });
}

/** A tool `name` that keeps its context in `seen` and returns `body()`. */
function keptTool(name: string, seen: Map<string, ToolContext>, body: () => string, safe = false): FunctionTool {
  return new FunctionTool({
    name,
    description: `Tool ${name}.`,
    parametersJsonSchema: { type: "object", properties: {} },
    isConcurrencySafe: safe ? () => true : null,
    execute: (_args, ctx) => (seen.set(name, ctx), body()),
  });
}

/** The `[call_id, output]` of each `tool_result` step of `chat` in the last run, in record order. */
function results(): [unknown, unknown][] {
  return steps().flatMap((step) => (step["kind"] === "tool_result" ? [[step["call_id"], step["output"]]] : []));
}

test("a tool that watches ctx.interrupted returns early: its result is recorded, the agent ends interrupted, ctx.signal never fires", async () => {
  const seen = new Map<string, ToolContext>();
  const began = Promise.withResolvers<void>();
  const wait = stoppingTool("wait", seen, began.resolve);
  const model = new ScriptedModel([reply("Waiting.", ["wait", {}, "call-1"])], CONFIG);

  const done = run(chatFlow({ tools: ["wait"] }), model, { tools: new ToolSet({ wait }) });
  await began.promise;
  expect(seen.get("wait")!.interrupted.aborted).toBe(false);
  interruptNow();

  expect(await done).toBeNull();
  expect(model.requests).toHaveLength(1);
  expect(shape()).toEqual(["model_call", "tool_result", "interrupted"]);
  expect(steps()[1]).toMatchObject({ call_id: "call-1", output: "wait stopped", is_error: false });
  expect(honors()).toEqual([recordSeq()]);
  expect([seen.get("wait")!.interrupted.aborted, seen.get("wait")!.signal.aborted]).toEqual([true, false]);
  // The interrupt isn't a steer.
  expect(seen.get("wait")!.steered.aborted).toBe(false);
});

test("calls running together each learn of the interrupt: one result each, and the calls after them are skipped", async () => {
  const seen = new Map<string, ToolContext>();
  const began = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const tools = new ToolSet({
    a: stoppingTool("a", seen, began[0]!.resolve, true),
    b: stoppingTool("b", seen, began[1]!.resolve, true),
    lookup: lookupTool(() => "found"),
  });
  const calls = reply("", ["a", {}, "call-1"], ["b", {}, "call-2"], ["lookup", { topic: "x" }, "call-3"]);
  const model = new ScriptedModel([calls], CONFIG);

  const done = run(chatFlow({ tools: ["a", "b", "lookup"] }), model, { tools });
  await Promise.all(began.map((each) => each.promise));
  interruptNow();

  expect(await done).toBeNull();
  expect(shape()).toEqual(["model_call", "tool_result", "tool_result", "skipped", "interrupted"]);
  expect(results()).toEqual([
    ["call-1", "a stopped"],
    ["call-2", "b stopped"],
    ["call-3", SKIPPED_TOOL_RESULT],
  ]);
  expect([...seen.values()].map((ctx) => [ctx.interrupted.aborted, ctx.signal.aborted])).toEqual([
    [true, false],
    [true, false],
  ]);
});

test("a call that finished as the interrupt landed keeps its one result, and its ctx.interrupted never fires", async () => {
  const seen = new Map<string, ToolContext>();
  const tools = new ToolSet({ quick: keptTool("quick", seen, () => "found", true), wait: stoppingTool("wait", seen, () => {}, true) });
  // The interrupt lands as `quick` finishes, while `wait` still runs beside it.
  const onEvent = (event: unknown) => void (event instanceof ToolCallFinished && event.toolCallId === "call-1" && interruptNow());
  const model = new ScriptedModel([reply("", ["quick", {}, "call-1"], ["wait", {}, "call-2"])], CONFIG);

  expect(await run(chatFlow({ tools: ["quick", "wait"] }), model, { tools, onEvent })).toBeNull();
  expect(shape()).toEqual(["model_call", "tool_result", "tool_result", "interrupted"]);
  expect(results()).toEqual([
    ["call-1", "found"],
    ["call-2", "wait stopped"],
  ]);
  expect([seen.get("quick")!.interrupted.aborted, seen.get("wait")!.interrupted.aborted]).toEqual([false, true]);
});

test("a call's ctx.interrupted is its own: an interrupt during a later call leaves an earlier call's unfired", async () => {
  const seen = new Map<string, ToolContext>();
  const tools = new ToolSet({
    keep: keptTool("keep", seen, () => "kept"),
    later: keptTool("later", seen, () => (interruptNow(), "late")),
    lookup: lookupTool(() => "found"),
  });
  const model = new ScriptedModel([reply("", ["keep", {}, "call-1"], ["later", {}, "call-2"], ["lookup", { topic: "x" }, "call-3"])], CONFIG);

  expect(await run(chatFlow({ tools: ["keep", "later", "lookup"] }), model, { tools })).toBeNull();
  expect(shape()).toEqual(["model_call", "tool_result", "tool_result", "skipped", "interrupted"]);
  expect([seen.get("keep")!.interrupted.aborted, seen.get("later")!.interrupted.aborted]).toEqual([false, true]);
});

/** A `wait` tool that calls `began`, then returns what `body` does with its context. */
function waitTool(began: () => void, body: (ctx: ToolContext) => Promise<unknown>): ToolSet {
  const wait = new FunctionTool({
    name: "wait",
    description: "Wait.",
    parametersJsonSchema: { type: "object", properties: {} },
    execute: async (_args, ctx) => (began(), await body(ctx)),
  });
  return new ToolSet({ wait });
}

test.each<[string, (ctx: ToolContext) => Promise<unknown>]>([
  ["an abortable timer's AbortError", (ctx) => sleepMs(30_000, undefined, { signal: ctx.interrupted })],
  ["the signal's own reason", (ctx) => aborted(ctx.interrupted).then(() => Promise.reject(ctx.interrupted.reason))],
])("a tool that rejects with its interrupt's abort (%s) gets the interrupted result; the agent ends interrupted", async (_name, body) => {
  const began = Promise.withResolvers<void>();
  const model = new ScriptedModel([reply("Waiting.", ["wait", {}, "call-1"])], CONFIG);

  const done = run(chatFlow({ tools: ["wait"] }), model, { tools: waitTool(began.resolve, body) });
  await began.promise;
  interruptNow();

  expect(await done).toBeNull();
  expect(shape()).toEqual(["model_call", "tool_result", "interrupted"]);
  expect(steps()[1]).toMatchObject({ call_id: "call-1", output: TOOL_INTERRUPTED_OUTCOME, is_error: true });
  // The call ran, so its result is its own, not a closer yian wrote in its place.
  expect(Object.hasOwn(steps()[1]!, "closed")).toBe(false);
});

test.each<[string, boolean, (ctx: ToolContext) => Promise<unknown>, string]>([
  ["another error after the interrupt", true, (ctx) => aborted(ctx.interrupted).then(() => Promise.reject(new Error("broke on the way out"))), "broke on the way out"],
  ["an AbortError of its own, with no interrupt", false, () => Promise.reject(new DOMException("gave up", "AbortError")), "gave up"],
])("any other rejection still fails the node: %s", async (_name, interrupts, body, message) => {
  const began = Promise.withResolvers<void>();
  const model = new ScriptedModel([reply("Waiting.", ["wait", {}, "call-1"])], CONFIG);

  const done = runEngine(chatFlow({ tools: ["wait"] }), model, { tools: waitTool(began.resolve, body) });
  await began.promise;
  if (interrupts) interruptNow();

  const last = await done;
  expect(last).toBeInstanceOf(RunFailed);
  expect([(last as RunFailed).failure.code, (last as RunFailed).failure.message]).toEqual(["node.execute", expect.stringContaining(message)]);
  expect(shape()).toEqual(["model_call"]);
});

// --- one interrupt, every reader ----------------------------------------------------------- //

test("one interrupt cuts every running reader of the inbox, in flight order", async () => {
  let started = 0;
  const both = Promise.withResolvers<void>();
  const seqs: (number | null)[] = [];
  // Each reader streams one word; the second to do so interrupts, then both go on.
  const model: ChatModel = {
    provider: "anthropic",
    model: "claude-test",
    stream: () =>
      new EventStream(
        (async function* () {
          yield new TextDelta(0, "hi");
          if (++started === 2) {
            seqs.push(interruptNow());
            both.resolve();
          }
          await both.promise;
          yield new TextDelta(0, " there");
          yield new Finish({ reason: "stop" });
        })(),
      ),
  };
  const last = await runEngine(chatFlow({ readers: ["b"] }), model, { numWorkers: 2 });
  expect(last, (last as RunFailed).failure?.message).toBeInstanceOf(RunSucceeded);
  expect((last as RunSucceeded).output).toEqual({ output: null, b: null });
  const record = running!.log.records().find(({ record }) => record instanceof InterruptedRecord)!.record as InterruptedRecord;
  expect([...record.nodes]).toEqual(["chat", "b"]);
  expect(seqs.filter((seq) => seq !== null)).toHaveLength(1);
  expect([honors("chat"), honors("b")]).toEqual([[recordSeq()], [recordSeq()]]);
});

// --- the model-retry wait ------------------------------------------------------------------ //

/**
 * A scheduler whose sleeps wait only on their signal (one already aborted rejects at once);
 * `pending` counts the sleeps not settled.
 */
function waitingScheduler(): Scheduler & { pending: number; slept: Promise<void> } {
  const slept = Promise.withResolvers<void>();
  const scheduler = {
    pending: 0,
    slept: slept.promise,
    now: () => 0,
    sleep: (_ms: number, signal?: AbortSignal) =>
      new Promise<void>((_resolve, reject) => {
        if (signal?.aborted) return reject(signal.reason);
        scheduler.pending++;
        signal?.addEventListener(
          "abort",
          () => {
            scheduler.pending--;
            reject(signal.reason);
          },
          { once: true },
        );
        slept.resolve();
      }),
  };
  return scheduler;
}

/** The `[type, error]` of each model call event. */
function typesAndErrors(events: readonly unknown[]): [string, string | null][] {
  return events.map((event) => [(event as { type: string }).type, (event as ModelCallFinished).error ?? null]);
}

const REQUEST = new Request({ messages: [new Message({ role: "user", parts: [new TextPart("hi")] })] });

test("an interrupt during a model-retry wait ends the wait at once with an empty reply", async () => {
  install({ ...BUILTIN, modelRetries: 1 });
  const events: unknown[] = [];
  const live = liveSinks({ nodeId: "chat", llmConfig: CONFIG, emitEvent: (event) => void events.push(event) });
  const model = new ScriptedModel([new ProviderError("server", "boom", { retryAfter: 60 }), reply("never")], CONFIG);
  const scheduler = waitingScheduler();
  const interruptSignal = new AbortController();
  const call = callModel(live, model, REQUEST, { purpose: "chat", interrupt: interruptSignal.signal, retry: { scheduler } });
  await scheduler.slept;
  interruptSignal.abort(new Error("interrupted"));
  const cut = await rejected(call);
  expect(cut).toBeInstanceOf(ReplyInterrupted);
  expect((cut as ReplyInterrupted).reply.parts).toEqual([]);
  expect((cut as ReplyInterrupted).usage).toBeNull();
  expect(typesAndErrors(events)).toEqual([
    ["ModelCallStarted", null],
    ["ModelCallFinished", "ProviderError"],
  ]);
  expect(model.requests).toHaveLength(1);
  expect(scheduler.pending).toBe(0);
});

test("an interrupt already set when a model-retry wait begins ends it with an empty reply", async () => {
  install({ ...BUILTIN, modelRetries: 1 });
  const events: unknown[] = [];
  const interruptSignal = new AbortController();
  // Set as the failing attempt ends, so it is already aborted when the wait starts.
  const emitEvent = (event: unknown) => {
    events.push(event);
    if (event instanceof ModelCallFinished) interruptSignal.abort(new Error("interrupted"));
  };
  const live = liveSinks({ nodeId: "chat", llmConfig: CONFIG, emitEvent });
  const model = new ScriptedModel([new ProviderError("server", "boom", { retryAfter: 60 }), reply("never")], CONFIG);
  const scheduler = waitingScheduler();
  const cut = await rejected(callModel(live, model, REQUEST, { purpose: "chat", interrupt: interruptSignal.signal, retry: { scheduler } }));
  expect(cut).toBeInstanceOf(ReplyInterrupted);
  expect((cut as ReplyInterrupted).reply.parts).toEqual([]);
  expect(typesAndErrors(events)).toEqual([
    ["ModelCallStarted", null],
    ["ModelCallFinished", "ProviderError"],
  ]);
  expect(model.requests).toHaveLength(1);
  expect(scheduler.pending).toBe(0);
});

test("a stop during a model-retry wait still rejects with the stop", async () => {
  install({ ...BUILTIN, modelRetries: 1 });
  const model = new ScriptedModel([new ProviderError("server", "boom", { retryAfter: 60 }), reply("never")], CONFIG);
  const scheduler = waitingScheduler();
  const stop = new AbortController();
  const reason = new Error("stopped");
  const interruptSignal = new AbortController();
  const call = callModel(null, model, REQUEST, {
    purpose: "chat",
    signal: stop.signal,
    interrupt: interruptSignal.signal,
    retry: { scheduler },
  });
  await scheduler.slept;
  stop.abort(reason);
  interruptSignal.abort(new Error("interrupted"));
  expect(await rejected(call)).toBe(reason);
  expect(model.requests).toHaveLength(1);
  expect(scheduler.pending).toBe(0);
});

test("an interrupt during a later model call's retry wait ends the loop null: no model_call for the cut wait", async () => {
  install({ ...BUILTIN, modelRetries: 1 });
  const events: unknown[] = [];
  const model = new ScriptedModel(
    [reply("Checking.", ["lookup", { topic: "a" }, "call-1"]), new ProviderError("server", "boom", { retryAfter: 60 }), reply("never")],
    CONFIG,
  );
  const scheduler = waitingScheduler();
  const tools = new ToolSet({ lookup: lookupTool((topic) => `found ${topic}`) });
  const output = run(chatFlow({ tools: ["lookup"] }), model, { tools, scheduler, onEvent: (event) => void events.push(event) });
  await scheduler.slept;
  interruptNow();
  expect(await output).toBeNull();
  // The retry the wait was for never starts.
  expect(events.filter((event) => event instanceof ModelCallStarted)).toHaveLength(2);
  expect(model.requests).toHaveLength(2);
  expect(scheduler.pending).toBe(0);
  expect(shape()).toEqual(["model_call", "tool_result", "failed", "interrupted"]);
});


const TAKE_REPLY_FLOW = `
id: t
name: t
input:
  notes: !Inbox(str)
nodes:
  heard:
    kind: call
    call: take
    input:
      from: \${input.notes}
      take: one
  reply:
    kind: agent
    prompt: "answer \${got}"
    steer_inbox: \${input.notes}
    input:
      got: \${heard.output.events}
    output: !Optional(str)
output: \${reply.output}
`;

test("an interrupt between a take's wake and its commit stops the reply before its model call", async () => {
  const log = `${process.env["TMPDIR"] ?? "/tmp"}/yian-agent-stop-wake-${process.pid}-${Date.now()}.jsonl`;
  const flow = await loadFlow(TAKE_REPLY_FLOW);
  const model = new ScriptedModel([reply("full answer")], CONFIG);
  const options = { llmConfig: CONFIG, models: serving(model), env: NO_ENV, log, runId: "r" };
  expect((await runFlow(flow, {}, options)).status).toBe("waiting");
  await send(log, "notes", "hi", { env: NO_ENV });
  const onEvent = (event: unknown) => void (event instanceof NodeWoken && event.nodeId === "heard" && interrupt(log, "notes"));
  const result = await advance({ ...options, onEvent });
  expect(result.status, result.failure?.message).toBe("succeeded");
  expect(result.output).toBeNull();
  expect(model.requests).toHaveLength(0);
  const order = readRunLog(log).flatMap(({ kind, record }) =>
    record instanceof InterruptedRecord ? [`interrupted ${record.nodes.join(",")}`] : ["node_woken", "pool_commit"].includes(kind) ? [kind] : [],
  );
  const woken = order.indexOf("node_woken");
  expect(order.slice(woken, woken + 4)).toEqual(["node_woken", "interrupted ", "pool_commit", "interrupted reply"]);
});

// --- the remembered Stop across a crash ------------------------------------------------------ //

const REPLY_FLOW = `
id: t
name: t
input:
  notes: !Inbox(str)
nodes:
  reply:
    kind: agent
    prompt: go
    tools: [ping]
    steer_inbox: \${input.notes}
    output: !Optional(str)
output: \${reply.output}
`;

/** The kinds of the records at `log`, a step as its own `kind`. */
const recordKinds = (log: string) =>
  readRunLog(log).map(({ kind, record }) => (record instanceof NodeStepRecord ? String(record.step["kind"]) : kind));

test("a reader that honored the Stop before a crash gets no second record when it reopens", async () => {
  const flow = await loadFlow(REPLY_FLOW);
  const tmp = process.env["TMPDIR"] ?? "/tmp";
  const ping = new FunctionTool({ name: "ping", description: "Ping.", parametersJsonSchema: { type: "object", properties: {} }, execute: () => "pong" });
  const options = (log: string, model: ScriptedModel, onEvent?: (event: unknown) => void) => ({
    tools: { ping },
    onEvent,
    llmConfig: CONFIG,
    models: serving(model),
    env: NO_ENV,
    log,
    runId: "r",
  });
  // The interrupt lands during the model call, so the reply's ping call is skipped and the agent honors it.
  const stopAtCall = (log: string) => (event: unknown) => void (event instanceof ModelCallStarted && interrupt(log, "notes"));
  const script = () => new ScriptedModel([reply("partial", ["ping", {}, "p-1"])], CONFIG);
  const whole = `${tmp}/yian-agent-honor-whole-${process.pid}-${Date.now()}.jsonl`;
  const done = await runFlow(flow, {}, options(whole, script(), stopAtCall(whole)));
  expect(done.output).toBeNull();
  const honored = recordKinds(whole).indexOf("interrupted", recordKinds(whole).indexOf("model_call"));
  expect(honored).toBeGreaterThan(0);
  const log = `${tmp}/yian-agent-honor-crash-${process.pid}-${Date.now()}.jsonl`;
  await crashAfter(honored + 1, () => runFlow(flow, {}, options(log, script(), stopAtCall(log))));
  expect(recordKinds(log).at(-1)).toBe("interrupted");
  const model = new ScriptedModel([], CONFIG);
  const resumed = await advance(options(log, model));
  expect(resumed.status, resumed.failure?.message).toBe("succeeded");
  expect(resumed.output).toBeNull();
  expect(model.requests).toHaveLength(0);
  const stops = readRunLog(log).flatMap(({ record }) => (record instanceof InterruptedRecord ? [[...record.nodes]] : []));
  expect(stops).toEqual([["reply"]]);
});
