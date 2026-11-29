/**
 * Builders shared by the run-state tests.
 *
 * A `*.test.ts` imported by another test file registers its tests twice, so a helper that two or
 * more run-state test files use lives here: also the recording `send`, reply streams and secret
 * scan the provider and host-credential tests share, and the `runFlow` and `advance` helpers of
 * the run-level AGENT tests (`PLAIN_FLOW`, `runWith`, `resumeWith`, `CrashAt`, `crashes`,
 * `sentTexts`, `reply`) and the in-process `yian run` over a fake chat endpoint (`runCli`,
 * `ChatText`), and the chat examples' model that answers by system prompt
 * (`PromptModel`) and small-budget copy (`writeSmallBudgetChat`).
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { inspect } from "node:util";

import { expect } from "bun:test";

import { main } from "../../src/cli/index.ts";
import type { CliIo } from "../../src/cli/utils.ts";
import { buildGrow } from "../../src/compile/expand.ts";
import { flowFingerprint } from "../../src/compile/manifest.ts";
import { CompiledFlow, copyGraph, Edge, END_ID, Flow, FlowOutput, START_ID } from "../../src/compile/model.ts";
import type { Env } from "../../src/defaults.ts";
import { ComposedFlow } from "../../src/compose/build/pipeline.ts";
import { LoadDiagnostics } from "../../src/compose/helpers/errors.ts";
import type { ChildResolver } from "../../src/compose/loader.ts";
import { Failure, type OriginRef } from "../../src/diagnostics.ts";
import { ExpressionError } from "../../src/expr/expressions.ts";
import { bindingCoSkips, exprRefsOf } from "../../src/expr/template.ts";
import {
  Grow,
  Node,
  type NodeCaps,
  NodeKind,
  type NodeResult,
  Output,
  Route,
  type SteerInbox,
} from "../../src/nodes/base.ts";
import { AgentNode } from "../../src/nodes/agent/node.ts";
import { CallNode } from "../../src/nodes/call/node.ts";
import { CodeNode } from "../../src/nodes/code/node.ts";
import { Binding, Parameter, ValueContract } from "../../src/nodes/contracts.ts";
import { EndNode } from "../../src/nodes/end/node.ts";
import { StartNode } from "../../src/nodes/start/node.ts";
import { NodeState } from "../../src/runtime/common.ts";
import { FlowEngine, type FlowEngineOptions } from "../../src/runtime/engine.ts";
import { type EvalNodeOptions, evalNode, type WorkerOutcome } from "../../src/runtime/eval_node.ts";
import { NodeStarted, type RunEvent, type RunFailed, type RunSucceeded, StreamChunk } from "../../src/events.ts";
import { type ChatModel, EventStream } from "../../src/llm/events.ts";
import { Message, type Request, Response, TextPart, ToolCallPart } from "../../src/llm/messages.ts";
import { ScriptedModel, type ScriptedReply } from "../../src/llm/testing.ts";
import { chatModelFromConfig, type ModelAccess } from "../../src/llm_clients/factory.ts";
import type { Send } from "../../src/platform.ts";
import {
  type AdvanceOptions,
  advance,
  type RunFlowOptions,
  type RunInspection,
  type RunResult,
  runFlow,
} from "../../src/run.ts";
import {
  decodeRecord,
  encodeRecord,
  MemoryRunLog,
  RecordEnvelope,
  type RunLog,
  type RunRecord,
  RunStartedRecord,
} from "../../src/runtime/log.ts";
import {
  commitInitialPool,
  commitPrepared,
  type GrowBuilder,
  type GrowthIndex,
  growthIndex,
  isDerivedCommit,
  planExpansion,
  prepareExpanded,
  prepareExpansionCommit,
  prepareNodeStarted,
  prepareNodeSucceeded,
  prepareMessagesCommit,
  preparePoolCommit,
  prepareRecord,
  type PreparedTransition,
  prepareRunStarted,
  rebuildCommit,
  replayRecords,
  type RunStartData,
  RunState,
} from "../../src/runtime/state.ts";
import { decodeTyped } from "../../src/runtime/sources.ts";
import { type JsonObject, logJson, parseJson } from "../../src/typesys/json.ts";
import { VariablePool } from "../../src/typesys/pool.ts";
import { seedSystemClock } from "../../src/typesys/seeding.ts";
import { Type, ValueKind } from "../../src/typesys/values.ts";
import { withAppendHook } from "./append_hook.ts";
import { loadConformanceFlow } from "./declarations.ts";

/** The run id the run-state tests record. */
export const RUN_ID = "run-123";
/** The time every fixture log stamps its records with, and the clock that reads it. */
export const FIXED_AT = "2026-10-20T14:02:11.123Z";
export const FIXED_CLOCK = (): number => Date.UTC(2026, 9, 20, 14, 2, 11, 123);

/** The run-log line `line` without its time: the text the engine prepares and traces a record as. */
export function untimed(line: string): string {
  const { schema, runId, seq, record } = decodeRecord(line);
  return encodeRecord(new RecordEnvelope(schema, runId, seq, record));
}
/** The flow fingerprint the run-state tests record. */
export const FINGERPRINT = "a".repeat(64);

/**
 * A deterministic node: `fn(inputs)` is its single value. `reads` (`{param: source}`) declares its
 * inputs: it stamps `params`, and `graph` collects it into the flow's wiring.
 */
export class FuncNode extends Node {
  readonly kind = NodeKind.CODE;
  /** The body, from the bound input record to the value. */
  readonly fn: (inputs: Record<string, unknown>) => unknown;
  /** The declared input sources by parameter name. */
  readonly reads: Readonly<Record<string, unknown>>;

  constructor(
    nodeId: string,
    fn: (inputs: Record<string, unknown>) => unknown,
    options: { reads?: Readonly<Record<string, unknown>> } & ConstructorParameters<typeof Node>[1] = {},
  ) {
    const { reads = {}, ...rest } = options;
    super(nodeId, rest);
    this.fn = fn;
    this.reads = { ...reads };
    this.params = Object.keys(reads).map((name) => new Parameter(name));
  }

  override forward(inputs: Record<string, unknown>): NodeResult {
    return new Output(this.fn(inputs));
  }
}

/** A `FuncNode` that appends its id to `log` when it runs and returns `{output}`. */
export class RecordNode extends FuncNode {
  constructor(
    nodeId: string,
    log: string[],
    output: unknown = "",
    options: ConstructorParameters<typeof FuncNode>[2] = {},
  ) {
    super(
      nodeId,
      () => {
        log.push(nodeId);
        return { output };
      },
      options,
    );
  }
}

/** Throws a plain `Error` with `message` from its body. */
export class FailNode extends Node {
  readonly kind = NodeKind.CODE;
  /** The thrown error's message. */
  readonly message: string;

  constructor(nodeId: string, message = "boom", options: ConstructorParameters<typeof Node>[1] = {}) {
    super(nodeId, options);
    this.message = message;
  }

  override forward(): NodeResult {
    throw new Error(this.message);
  }
}

/** A CASE fake that routes to one handle. */
export class BranchNode extends Node {
  readonly kind = NodeKind.CASE;
  /** The chosen handle (which downstream edge to take). */
  readonly handle: string;

  constructor(nodeId: string, handle: string, options: ConstructorParameters<typeof Node>[1] = {}) {
    super(nodeId, options);
    this.handle = handle;
  }

  override forward(): NodeResult {
    return new Route(this.handle);
  }
}

/**
 * Streams its chunks through `caps.emitStream` under key `output`, then returns
 * `{output: <the chunks joined>}` (the AGENT streaming shape).
 */
export class StreamNode extends Node {
  readonly kind = NodeKind.AGENT;
  override readonly needsLiveEvents = true;
  /** The chunks to stream, in order. */
  readonly chunks: readonly string[];

  constructor(nodeId: string, chunks: readonly string[], options: ConstructorParameters<typeof Node>[1] = {}) {
    super(nodeId, options);
    this.chunks = [...chunks];
  }

  override forward(_inputs: Record<string, unknown>, caps: NodeCaps): NodeResult {
    let text = "";
    for (const chunk of this.chunks) {
      text += chunk;
      caps.emitStream?.(new StreamChunk({ nodeId: this.id, key: "output", chunk }));
    }
    return new Output({ output: text });
  }
}

/** Return a promise that rejects with `signal`'s reason once it aborts, at once if it has. */
export function aborted(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

/**
 * Blocks on `gate`, a promise the test settles, standing in for a node that waits on a human: its
 * value is what `gate` resolves to, and when its signal aborts first it rejects with the signal's
 * reason. `entered` resolves once it blocks; `released` turns true once it stops blocking.
 */
export class BlockingNode extends Node {
  readonly kind = NodeKind.CODE;
  /** The promise the node waits on. */
  readonly gate: Promise<unknown>;
  /** Resolves once the node blocks. */
  readonly entered: Promise<void>;
  /** Whether the node has stopped blocking. */
  released = false;
  readonly #enter: () => void;

  constructor(nodeId: string, gate: Promise<unknown>, options: ConstructorParameters<typeof Node>[1] = {}) {
    super(nodeId, options);
    this.gate = gate;
    const { promise, resolve } = Promise.withResolvers<void>();
    this.entered = promise;
    this.#enter = resolve;
  }

  override async forward(_inputs: Record<string, unknown>, caps: NodeCaps): Promise<NodeResult> {
    this.#enter();
    try {
      return new Output(await Promise.race([this.gate, aborted(caps.signal!)]));
    } finally {
      this.released = true;
    }
  }
}

/** Return `START -> work -> END`, with a real START and an output-less END. */
export function flow(): CompiledFlow {
  const nodes = new Map<string, Node>([
    [START_ID, new StartNode(START_ID)],
    ["work", new FuncNode("work", (inputs) => inputs)],
    [END_ID, EndNode.value(END_ID, { outputName: null })],
  ]);
  return new CompiledFlow(nodes, [
    new Edge("start-work", START_ID, "work"),
    new Edge("work-end", "work", END_ID),
  ]);
}

/** Return a complete graph whose START success makes `first` and `second` ready in order. */
export function fanoutFlow(): CompiledFlow {
  const nodes = new Map<string, Node>([
    [START_ID, new StartNode(START_ID)],
    ["first", new FuncNode("first", (inputs) => inputs)],
    ["second", new FuncNode("second", (inputs) => inputs)],
    [END_ID, EndNode.value(END_ID, { outputName: null })],
  ]);
  return new CompiledFlow(nodes, [
    new Edge("start-first", START_ID, "first"),
    new Edge("start-second", START_ID, "second"),
  ]);
}

/** Return a route whose unselected `no` sibling has a two-node skip chain and `yes` leads to `chosen`. */
export function routeFlow(): CompiledFlow {
  const nodes = new Map<string, Node>([
    [START_ID, new StartNode(START_ID)],
    ...["router", "chosen", "dead-parent", "dead-child"].map(
      (id) => [id, new FuncNode(id, (inputs) => inputs)] as const,
    ),
    [END_ID, EndNode.value(END_ID, { outputName: null })],
  ]);
  return new CompiledFlow(nodes, [
    new Edge("start-router", START_ID, "router"),
    new Edge("route-dead", "router", "dead-parent", { sourceHandle: "no" }),
    new Edge("route-chosen", "router", "chosen", { sourceHandle: "yes" }),
    new Edge("dead-child", "dead-parent", "dead-child"),
  ]);
}

/**
 * Return a route whose selected `go` control into END still co-skips two of END's groups: `zeta`
 * (through `dead-z`) and then `alpha` (through `dead-a`), after an optional group. END is a record
 * of `zeta` and `alpha`. `routerOrigin` is the router's origin; `sibling` adds a START successor
 * `unrelated`.
 */
export function terminalSkipRouteFlow(
  options: { routerOrigin?: OriginRef | null; sibling?: boolean } = {},
): CompiledFlow {
  const nodes = new Map<string, Node>([
    [START_ID, new StartNode(START_ID)],
    ["router", new FuncNode("router", (inputs) => inputs, { origin: options.routerOrigin ?? null })],
    ...["dead-optional", "dead-z", "dead-a"].map((id) => [id, new FuncNode(id, (inputs) => inputs)] as const),
    [END_ID, EndNode.record(END_ID, { outputNames: ["zeta", "alpha"] })],
  ]);
  const edges = [
    new Edge("start-router", START_ID, "router"),
    new Edge("router-end", "router", END_ID, { sourceHandle: "go" }),
    new Edge("router-dead-optional", "router", "dead-optional", { sourceHandle: "skip-optional" }),
    new Edge("dead-optional-end", "dead-optional", END_ID, { inputGroup: "optional-first", optional: true }),
    new Edge("router-dead-z", "router", "dead-z", { sourceHandle: "skip-z" }),
    new Edge("dead-z-end", "dead-z", END_ID, { inputGroup: "zeta" }),
    new Edge("router-dead-a", "router", "dead-a", { sourceHandle: "skip-a" }),
    new Edge("dead-a-end", "dead-a", END_ID, { inputGroup: "alpha" }),
  ];
  if (options.sibling) {
    nodes.set("unrelated", new FuncNode("unrelated", (inputs) => inputs));
    edges.push(new Edge("start-unrelated", START_ID, "unrelated"));
  }
  return new CompiledFlow(nodes, edges);
}

/** The id of `callRedirectFlow`'s child END. */
export const CHILD_END = "call/__end__";

/**
 * Return a CALL-shaped graph: the router's `child` branch reaches the child END, which redirects
 * its output to the logical parent `call`, whose value END requires. With `fallback`, a START
 * successor `fallback` also feeds END's `result` group.
 */
export function callRedirectFlow(options: { fallback?: boolean } = {}): CompiledFlow {
  const childEnd = EndNode.value(CHILD_END, { outputName: null });
  childEnd.commitAs = "call";
  const nodes = new Map<string, Node>([
    [START_ID, new StartNode(START_ID)],
    ["router", new FuncNode("router", (inputs) => inputs)],
    [CHILD_END, childEnd],
    ["call", new CallNode("call", { flowId: "child" })],
    [END_ID, EndNode.value(END_ID, { outputName: null })],
  ]);
  const edges = [
    new Edge("start-router", START_ID, "router"),
    new Edge("router-child-end", "router", CHILD_END, { sourceHandle: "child" }),
    new Edge("call-end", "call", END_ID, { inputGroup: "result" }),
  ];
  if (options.fallback) {
    nodes.set("fallback", new FuncNode("fallback", (inputs) => inputs));
    edges.splice(1, 0, new Edge("start-fallback", START_ID, "fallback"));
    edges.push(new Edge("fallback-end", "fallback", END_ID, { inputGroup: "result" }));
  }
  return new CompiledFlow(nodes, edges);
}

/** Return the complete pool a fresh run of `flow` records under `runId`. */
export function pool(flow: CompiledFlow, runId: string = RUN_ID): VariablePool {
  const built = new VariablePool(flow.startId);
  built.set(flow.startId, { name: "Ada", count: 2n, aliases: ["A", "B"] });
  built.addSystem("run_id", runId);
  built.addSystem("today", "2026-08-13");
  built.addSystem("now", "2026-08-13T12:34:56+00:00");
  built.addSystem("tenant", "tests");
  return built;
}

/** Return representative fresh-run data for a flow. */
export function startData(options: { runId?: string; numWorkers?: number } = {}): RunStartData {
  const { runId = RUN_ID, numWorkers = 3 } = options;
  return {
    runId,
    flowFingerprint: FINGERPRINT,
    startWiringOverride: { name: "${input.name}", metadata: { labels: ["one", "two"] } },
    effectiveLlmByStaticPath: { agent: { provider: "openai", model: "gpt-test", options: { temperature: 0.2 } } },
    numWorkers,
  };
}

/** The flow wiring the nodes declare through `FuncNode.reads`; another node declares none. */
function deriveWiring(nodes: ReadonlyMap<string, Node>): Record<string, Readonly<Record<string, unknown>>> {
  return Object.fromEntries([...nodes].map(([id, node]) => [id, node instanceof FuncNode ? node.reads : {}]));
}

/** Return a flow holding only `node`, wired from `wiring` (by default its `FuncNode.reads`). */
export function nodeFlow(
  node: Node,
  wiring: Readonly<Record<string, unknown>> = node instanceof FuncNode ? node.reads : {},
): CompiledFlow {
  return new CompiledFlow(new Map([[node.id, node]]), [], {
    wiring: new Map([[node.id, new Map(Object.entries(wiring))]]),
  });
}

/**
 * Evaluate `node` through `evalNode` and return its raw outcome; the other options go to `evalNode`.
 *
 * @param options.pool The pool the sources read; a fresh one by default.
 * @param options.flow The flow whose wiring holds the sources; `nodeFlow(node)` by default.
 */
export async function drive(
  node: Node,
  options: { pool?: VariablePool; flow?: CompiledFlow | null } & EvalNodeOptions = {},
): Promise<WorkerOutcome> {
  const { pool = new VariablePool(), flow = nodeFlow(node), ...rest } = options;
  return (await evalNode(node, flow, pool, rest)).outcome;
}

/** Return an assistant reply holding only `text`, finished with `stop`. */
export function textReply(text: string): Response {
  return new Response({ message: new Message({ role: "assistant", parts: [new TextPart(text)] }), finishReason: "stop" });
}

/** The first line of `examples/compact_history.yaml`'s summarizer system prompt. */
export const SUMMARIZER_FIRST_LINE =
  "You keep a running summary of a conversation between a user and an assistant, so the";
/** The first line of `examples/chat.yaml`'s reply system prompt. */
export const REPLY_FIRST_LINE = "You are a helpful conversational assistant.";

/** A request's system message text, or "". */
export const systemText = (request: Request): string =>
  request.messages.find((message) => message.role === "system")?.text() ?? "";

/**
 * A `ChatModel` that answers by system prompt: the summarizer gets `summary`, a reply request
 * `reply`; any other request throws. Every request is kept in `requests`.
 */
export class PromptModel implements ChatModel {
  readonly provider = "anthropic";
  readonly model = "claude-test";
  readonly requests: Request[] = [];
  readonly answers: { reply: string; summary: string };
  constructor(answers: { reply: string; summary: string }) {
    this.answers = answers;
  }
  stream(request: Request, options: { signal?: AbortSignal } = {}): EventStream {
    this.requests.push(request);
    const system = systemText(request);
    let answer: string;
    if (system.startsWith(SUMMARIZER_FIRST_LINE)) answer = this.answers.summary;
    else if (system.startsWith(REPLY_FIRST_LINE)) answer = this.answers.reply;
    else throw new Error(`PromptModel has no answer for the system prompt ${JSON.stringify(system)}`);
    return new ScriptedModel([textReply(answer)], this).stream(request, options);
  }
}

/** A user message holding only `text`, as a plain `Message` value a host sends to an `Inbox(Message)`. */
export const userText = (text: string) => ({ role: "user", parts: [{ type: "text", text }] });

/**
 * Write `examples/chat.yaml` with a 200-character compaction budget (passed to its `compacted`
 * call) and an unchanged `examples/compact_history.yaml` beside it into `dir`; return the chat's
 * path. Five 60-character turns pass that budget, so small tests fold.
 */
export function writeSmallBudgetChat(dir: string): string {
  const examples = join(import.meta.dirname, "../../examples");
  const chatText = readFileSync(join(examples, "chat.yaml"), "utf8");
  const compactedInput = `input: {summary: "\${input.summary}", history: "\${input.history}"}`;
  expect(chatText).toContain(compactedInput);
  const path = join(dir, "chat.yaml");
  writeFileSync(path, chatText.replace(compactedInput, `${compactedInput.slice(0, -1)}, budget: 200}`));
  writeFileSync(join(dir, "compact_history.yaml"), readFileSync(join(examples, "compact_history.yaml"), "utf8"));
  return path;
}

/** One assistant reply calling `calls` (`[name, args, id]`), finished with `tool_calls`. */
export function callReply(...calls: [string, JsonObject, string][]): Response {
  const parts = calls.map(([name, args, id]) => new ToolCallPart({ id, name, arguments: args }));
  return new Response({ message: new Message({ role: "assistant", parts }), finishReason: "tool_calls" });
}

/**
 * An environment holding only the test's `YIAN_AUTH_FILE` and `HOME`, read per call, so a run
 * reads no host setting and its default store and home are the test's.
 */
export const NO_ENV = (name: string): string | undefined =>
  name === "YIAN_AUTH_FILE" || name === "HOME" ? process.env[name] : undefined;

/**
 * Return a model access over `env` (default: `NO_ENV`) that serves `model`; `built` counts the
 * builds and `configs` holds the config given to each build, in order.
 */
export function serving(
  model: ChatModel,
  env: Env = NO_ENV,
): ModelAccess & { built: number; configs: Readonly<Record<string, unknown>>[] } {
  const access = {
    built: 0,
    configs: [] as Readonly<Record<string, unknown>>[],
    env,
    createModel: (config: Readonly<Record<string, unknown>>) => {
      access.built++;
      access.configs.push(config);
      return model;
    },
  };
  return access;
}

// ---- Provider traffic: a recording `send` and the reply streams it answers with ----

/** One request a `recorder` received; `body` is its parsed JSON. */
export interface Sent {
  url: string;
  headers: Headers;
  body: Record<string, unknown>;
}

/** What a `recorder` answers a request with: a reply stream's chunks, sent 200, or a whole response. */
export type Reply = string[] | globalThis.Response;

/** Answers a request given it and the number of requests recorded so far, it included. */
export type Replier = (sent: Sent, count: number) => Reply;

/** A `send` that records each request and answers it with `reply` (called per request when a function). */
export function recorder(reply: Reply | Replier): { requests: Sent[]; send: Send } {
  const requests: Sent[] = [];
  const send: Send = async (input, init) => {
    const sent = { url: String(input), headers: new Headers(init.headers), body: JSON.parse(String(init.body)) };
    requests.push(sent);
    const answer = typeof reply === "function" ? reply(sent, requests.length) : reply;
    if (answer instanceof globalThis.Response) return answer;
    return new globalThis.Response(answer.join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  return { requests, send };
}

/** Answer the requests with `replies` in order, repeating the last. */
export function inOrder(...replies: Reply[]): Replier {
  return (_sent, count) => replies[Math.min(count, replies.length) - 1]!;
}

/**
 * Return a model access over `env` whose `createModel` builds through the real
 * `chatModelFromConfig` with a recording `send` that answers `reply` (see `recorder`): `configs`
 * holds the config given to each build and `requests` each request sent, in order.
 */
export function recording(
  env: Env,
  reply: Reply | Replier,
): ModelAccess & { configs: Readonly<Record<string, unknown>>[]; requests: Sent[]; send: Send } {
  const { requests, send } = recorder(reply);
  const configs: Readonly<Record<string, unknown>>[] = [];
  return {
    configs,
    requests,
    send,
    env,
    createModel: (config, { signal, onReplayDegraded }) => {
      configs.push(config);
      return chatModelFromConfig(config, { env, send, signal, onReplayDegraded, onWarning: () => {} });
    },
  };
}

/** Server-Sent Events, one per `[event, data]`, each data carrying its event as `type`. */
export function sse(events: [string, Record<string, unknown>][]): string[] {
  return events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
}

/** An OpenAI Responses stream that answers `text`. */
export function responsesText(text: string): string[] {
  const message = { id: "msg_1", type: "message", role: "assistant", content: [{ type: "output_text", text }] };
  return sse([
    ["response.output_item.added", { output_index: 0, item: { ...message, content: [] } }],
    ["response.output_text.delta", { output_index: 0, content_index: 0, item_id: "msg_1", delta: text }],
    ["response.completed", { response: { id: "resp_1", status: "completed", output: [message] } }],
  ]);
}

/** An OpenAI Responses stream that calls `name` once with `args`. */
export function toolReply(name: string, args: string): string[] {
  const call = { id: "fc_1", type: "function_call", name, arguments: args, call_id: "call_1", status: "completed" };
  return sse([
    ["response.output_item.added", { output_index: 0, item: { ...call, arguments: "", status: "in_progress" } }],
    ["response.function_call_arguments.delta", { output_index: 0, item_id: "fc_1", delta: args }],
    ["response.output_item.done", { output_index: 0, item: call }],
    ["response.completed", { response: { id: "resp_1", status: "completed", output: [call] } }],
  ]);
}

/** A Chat Completions stream (`openai`-compatible providers and `azure`): one `data:` event per choice delta, then `[DONE]`. */
function chatStream(...deltas: [Record<string, unknown>, string | null][]): string[] {
  const chunks = deltas.map(([delta, finishReason]) => ({
    id: "c",
    object: "chat.completion.chunk",
    created: 0,
    model: "m",
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  }));
  return [...chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`), "data: [DONE]\n\n"];
}

/** A Chat Completions stream that answers `text`. */
export function chatText(text: string): string[] {
  return chatStream([{ role: "assistant", content: text }, null], [{}, "stop"]);
}

/** A Chat Completions stream that calls `name` once with `args`. */
export function chatTool(name: string, args: string): string[] {
  const call = { index: 0, id: "call_1", type: "function", function: { name, arguments: args } };
  return chatStream([{ role: "assistant", tool_calls: [call] }, null], [{}, "tool_calls"]);
}

/** An Anthropic Messages stream that answers `text`. */
export function anthropicText(text: string): string[] {
  const message = { id: "msg_1", type: "message", role: "assistant", model: "m", content: [], stop_reason: null };
  return sse([
    ["message_start", { message: { ...message, usage: { input_tokens: 1, output_tokens: 1 } } }],
    ["content_block_start", { index: 0, content_block: { type: "text", text: "" } }],
    ["content_block_delta", { index: 0, delta: { type: "text_delta", text } }],
    ["content_block_stop", { index: 0 }],
    ["message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } }],
    ["message_stop", {}],
  ]);
}

/** An Ollama chat stream (newline-delimited JSON) that answers `text`. */
export function ollamaText(text: string): string[] {
  return [
    { model: "m", message: { role: "assistant", content: text }, done: false },
    { model: "m", message: { role: "assistant", content: "" }, done: true, done_reason: "stop" },
  ].map((line) => `${JSON.stringify(line)}\n`);
}

/** A 401 that echoes `key` masked, as OpenAI's does. */
export function keyEcho401(key: string): globalThis.Response {
  const message = `Incorrect API key provided: ${key.slice(0, 8)}****${key.slice(-4)}.`;
  return globalThis.Response.json(
    { error: { message, type: "invalid_request_error", code: "invalid_api_key" } },
    { status: 401 },
  );
}

/**
 * `value` field by field, so a JSON scan sees every value: an object's own enumerable entries (an
 * error's message and cause too), maps and sets as entry lists, bigints as text, a value already
 * on the path as `null`.
 */
export function plain(value: unknown, seen: ReadonlySet<unknown> = new Set()): unknown {
  if (typeof value === "bigint") return String(value);
  if (typeof value === "function" || typeof value === "symbol") return String(value);
  if (value === null || typeof value !== "object") return value ?? null;
  if (seen.has(value)) return null;
  const inner = new Set(seen).add(value);
  if (value instanceof Map) return [...value].map(([key, item]) => [plain(key, inner), plain(item, inner)]);
  if (Array.isArray(value) || value instanceof Set) return [...value].map((item) => plain(item, inner));
  const entries = Object.entries(value);
  if (value instanceof Error) entries.push(["message", value.message], ["cause", value.cause]);
  return Object.fromEntries(entries.map(([key, item]) => [key, plain(item, inner)]));
}

/**
 * Expect none of `fragments` in the file at `path` (when given) or in any of `values`, each read
 * as `inspect` shows it and as `plain`'s JSON.
 */
export function expectHidden(path: string | null, values: unknown[], fragments: readonly string[]): void {
  const texts = path === null ? [] : [readFileSync(path, "utf8")];
  for (const value of values) texts.push(inspect(value, { depth: null }), JSON.stringify(plain(value)));
  for (const text of texts) {
    for (const fragment of fragments) expect(text).not.toContain(fragment);
  }
}

/** Return the value `promise` rejects with, or fail when it resolves. */
export async function rejected(promise: unknown): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected a rejection");
}

/** The text references of `source`, or none for a literal. */
function refsOf(source: unknown): string[] {
  return typeof source === "string" ? exprRefsOf(source) : [];
}

/** The producer node id of one reference: START for `input.<key>`, `<id>` for `<id>.output...`. */
function refProducer(path: string): string | null {
  const parts = path.split(".");
  if (parts.length >= 2 && parts[0] === "input") return START_ID;
  if (parts.length >= 2 && parts[1] === "output" && parts[0] !== "system" && parts[0] !== "item") return parts[0]!;
  return null;
}

/**
 * Build a compiled flow from `nodes` and `[from, to, handle?]` edges, adding a real START (with
 * one parameter per `${input.X}` the wiring reads) and END. END reads the declared `outputs` (one
 * as a value, more as a record) through edges minted from their bindings, and the manual edges
 * into END are dropped; with no outputs END returns `null`. An END with no incoming edge gets one
 * from START. `wiring` defaults to the `FuncNode.reads` of the nodes.
 */
export function graph(
  nodes: readonly Node[],
  rawEdges: readonly (readonly [string, string, string?])[],
  options: {
    outputs?: readonly FlowOutput[];
    wiring?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  } = {},
): CompiledFlow {
  const nodeMap = new Map(nodes.map((node) => [node.id, node]));
  const sources = options.wiring ?? deriveWiring(nodeMap);
  if (!nodeMap.has(START_ID)) {
    const names = new Set<string>();
    for (const nodeWiring of Object.values(sources)) {
      for (const source of Object.values(nodeWiring)) {
        for (const ref of refsOf(source)) {
          const name = ref.startsWith("input.") ? ref.slice("input.".length).split(".")[0]! : "";
          if (name) names.add(name);
        }
      }
    }
    nodeMap.set(START_ID, new StartNode(START_ID, { params: [...names].map((name) => new Parameter(name)) }));
  }
  const outputs = options.outputs ?? [];
  if (!nodeMap.has(END_ID)) {
    nodeMap.set(
      END_ID,
      outputs.length <= 1
        ? EndNode.value(END_ID, { outputName: outputs[0]?.name ?? null })
        : EndNode.record(END_ID, { outputNames: outputs.map((output) => output.name) }),
    );
  }
  let manual = rawEdges;
  const endEdges: Edge[] = [];
  if (outputs.length > 0) {
    manual = rawEdges.filter(([, to]) => to !== END_ID);
    const counts = new Map<string, number>();
    for (const output of outputs) {
      const optional = !bindingCoSkips(output.binding.source);
      for (const ref of refsOf(output.binding.source)) {
        const producer = refProducer(ref);
        if (producer === null || !nodeMap.has(producer)) continue;
        const index = counts.get(producer) ?? 0;
        counts.set(producer, index + 1);
        const id = `${producer}->${END_ID}#${index}`;
        endEdges.push(new Edge(id, producer, END_ID, { inputGroup: output.name, optional }));
      }
    }
  }
  const edges = manual.map(([from, to, handle], i) => new Edge(`e${i}`, from, to, { sourceHandle: handle ?? null }));
  edges.push(...endEdges);
  if (!edges.some((edge) => edge.to === END_ID)) edges.push(new Edge(`${START_ID}->${END_ID}`, START_ID, END_ID));
  const finalSources = options.wiring ?? deriveWiring(nodeMap);
  const wiring = new Map(
    Object.entries(finalSources).map(([id, nodeWiring]) => [id, new Map(Object.entries(nodeWiring))]),
  );
  if (outputs.length > 0) {
    wiring.set(END_ID, new Map(outputs.map((output) => [output.name, output.binding])));
  }
  return new CompiledFlow(nodeMap, edges, { outputs, wiring });
}

/** A growth builder for flows that never grow; a call fails the test. */
export const noGrowth: GrowBuilder = () => {
  throw new Error("this flow does not grow");
};

/**
 * Return a direct engine over a fresh in-memory authority for `flow`: `RunStarted` is prepared and committed on a `MemoryRunLog`, so START
 * is ready. The run's id is `runId` (`RUN_ID` by default). The pool primes START with `inputs`,
 * START's wiring is `startWiringOverride`, by default reading each input as `${input.<name>}`, and
 * the run records `effectiveLlmByStaticPath` (none by default) and the `yian.defaults` values in
 * `defaults` (none by default). The other options go to `FlowEngine`.
 */
export function engine(
  flow: CompiledFlow,
  options: {
    inputs?: Readonly<Record<string, unknown>>;
    runId?: string;
    startWiringOverride?: RunStartData["startWiringOverride"];
    effectiveLlmByStaticPath?: RunStartData["effectiveLlmByStaticPath"];
    defaults?: Readonly<Record<string, bigint>>;
  } & Partial<FlowEngineOptions> = {},
): FlowEngine {
  const {
    inputs = {},
    runId = RUN_ID,
    numWorkers = 0,
    growBuilder = noGrowth,
    startWiringOverride = Object.fromEntries(Object.keys(inputs).map((name) => [name, `\${input.${name}}`])),
    effectiveLlmByStaticPath = {},
    defaults = {},
    ...rest
  } = options;
  const state = new RunState(flow);
  const initialPool = new VariablePool(flow.startId);
  initialPool.set(flow.startId, { ...inputs });
  initialPool.addSystem("run_id", runId);
  const log = new MemoryRunLog(runId, { clock: FIXED_CLOCK });
  const prepared = prepareRunStarted(state, {
    runId,
    flowFingerprint: FINGERPRINT,
    startWiringOverride,
    effectiveLlmByStaticPath,
    numWorkers,
    defaults,
  });
  commitPrepared(log, state, prepared);
  commitInitialPool(log, state, initialPool);
  return new FlowEngine(state, log, { growBuilder, numWorkers, ...rest });
}

/**
 * Return a child resolver that serves `children[path]` for a `uses: <path>`, loaded on first use
 * (and then reused) with the conformance fixtures as its base directory; an unknown path is a `LoadError`.
 */
export function childResolver(children: Readonly<Record<string, string>>): ChildResolver {
  const loaded = new Map<string, Promise<ComposedFlow>>();
  return (path) => {
    const text = children[path];
    if (text === undefined) throw new LoadDiagnostics().error(`unknown child ${JSON.stringify(path)}`);
    if (!loaded.has(path)) loaded.set(path, loadConformanceFlow(text));
    return loaded.get(path)!;
  };
}

/**
 * Expect `state.growthIndex` to equal one rebuilt from the live state, and every edge and reducer
 * container to name only live nodes.
 */
export function expectIndexMatchesRebuild(state: RunState): void {
  const flow = state.flow;
  const kept = state.growthIndex!;
  state.growthIndex = null;
  let fresh: GrowthIndex;
  try {
    fresh = growthIndex(state);
  } finally {
    state.growthIndex = kept;
  }
  const sortedIds = (entries: Iterable<readonly [string, ReadonlySet<string>]>) =>
    Object.fromEntries([...entries].map(([key, ids]) => [key, [...ids].sort()]));
  expect(Object.fromEntries(kept.names)).toEqual(Object.fromEntries(fresh.names));
  expect(sortedIds(kept.referrers)).toEqual(sortedIds(fresh.referrers));
  // The kept index leaves an empty entry for an owner whose grown nodes all moved or retired.
  expect(sortedIds([...kept.grown].filter(([, ids]) => ids.size > 0))).toEqual(sortedIds(fresh.grown));

  const outgoing = new Map<string, Edge[]>();
  const incoming = new Map<string, Edge[]>();
  for (const edge of flow.edges) {
    expect([edge.id, flow.nodes.has(edge.from) && flow.nodes.has(edge.to)]).toEqual([edge.id, true]);
    outgoing.set(edge.from, [...(outgoing.get(edge.from) ?? []), edge]);
    incoming.set(edge.to, [...(incoming.get(edge.to) ?? []), edge]);
  }
  expect(Object.fromEntries(flow.outgoingEdges)).toEqual(Object.fromEntries(outgoing));
  expect(Object.fromEntries(flow.incomingEdges)).toEqual(Object.fromEntries(incoming));
  expect([...state.edgeState.keys()].sort()).toEqual(flow.edges.map((edge) => edge.id).sort());
  expect([...state.nodeState.keys()].sort()).toEqual([...flow.nodes.keys()].sort());
  for (const ids of [
    flow.wiring.keys(),
    state.depth.keys(),
    state.growthOwner.keys(),
    state.growthOwner.values(),
    state.deferredPrune,
    state.ready,
    state.inFlight,
  ]) {
    expect([...ids].filter((nodeId) => !flow.nodes.has(nodeId))).toEqual([]);
  }
}

/** Expect `state.unknownIncoming` to equal a recount of each live node's `UNKNOWN` incoming edges. */
export function expectUnknownIncomingMatchesRecount(state: RunState): void {
  const recount = new Map<string, number>();
  for (const edge of state.flow.edges) {
    if (state.edgeState.get(edge.id) === NodeState.UNKNOWN) recount.set(edge.to, (recount.get(edge.to) ?? 0) + 1);
  }
  expect(Object.fromEntries(state.unknownIncoming)).toEqual(Object.fromEntries(recount));
}

/**
 * Return every reducer-owned value of `state` in a form `toEqual` compares: the pool as its wire
 * object, maps and sets as entry arrays, JSON values as copies, and the flow and result by
 * reference.
 */
export function stateSnapshot(state: RunState): Record<string, unknown> {
  return {
    flow: state.flow,
    pool: state.pool.toWire(),
    inputsCommitted: state.inputsCommitted,
    pendingCommits: [...state.pendingCommits],
    producers: [...state.producers],
    nodeState: [...state.nodeState],
    edgeState: [...state.edgeState],
    ready: [...state.ready],
    inFlight: [...state.inFlight],
    acceptedStarts: [...state.acceptedStarts],
    result: state.result,
    depth: [...state.depth],
    growthOwner: [...state.growthOwner],
    deferredPrune: [...state.deferredPrune],
    wiringOverrides: structuredClone([...state.wiringOverrides]),
    runId: state.runId,
    flowFingerprint: state.flowFingerprint,
    nextSequence: state.nextSequence,
    numWorkers: state.numWorkers,
    input: structuredClone(state.input),
    effectiveLlmByStaticPath: structuredClone(state.effectiveLlmByStaticPath),
    // Sorted: the counts are keyed by head, whatever order the heads were first counted in.
    unknownIncoming: [...state.unknownIncoming].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  };
}

/** The root containers whose identity a commit keeps. */
export function roots(state: RunState): unknown[] {
  return [
    state.pool,
    state.pool.store,
    state.nodeState,
    state.edgeState,
    state.ready,
    state.inFlight,
    state.acceptedStarts,
    state.crashedAttempts,
    state.depth,
    state.wiringOverrides,
    state.input,
    state.effectiveLlmByStaticPath,
  ];
}

/** Every reducer coordinate in a detached form, plus the root containers by reference. */
export interface Snapshot {
  values: Record<string, unknown>;
  roots: unknown[];
}

/**
 * Return `state`'s snapshot: `stateSnapshot` with the latch, start counts, steps,
 * crashed-attempt counts, last stop sequence, waits, background calls, inbox events and their
 * senders as well.
 */
export function snapshot(state: RunState): Snapshot {
  return {
    values: {
      ...stateSnapshot(state),
      terminalUnreachableFailure: state.terminalUnreachableFailure,
      nodeStarts: [...state.nodeStarts],
      nodeSteps: [...state.nodeSteps],
      crashedAttempts: [...state.crashedAttempts],
      lastStopSequence: state.lastStopSequence,
      waits: structuredClone(state.waits.toJSON()),
      background: structuredClone(state.background.toJSON()),
      inboxEvents: [...state.inboxEvents].map(([seq, value]) => [seq, logJson(value.toWire())]),
      sendBy: [...state.sendBy].map(([seq, by]) => [seq, { ...by }]),
    },
    roots: roots(state),
  };
}

/** Assert `state` still has `before`'s values and root containers. */
export function expectUnchanged(state: RunState, before: Snapshot): void {
  const after = snapshot(state);
  expect(after.values).toEqual(before.values);
  after.roots.forEach((root, index) => expect(root).toBe(before.roots[index]));
}

/** Return `state`'s values without the flow, for comparing independent replays. */
export function reducerSnapshot(state: RunState): Record<string, unknown> {
  const { flow: _flow, ...values } = snapshot(state).values;
  return values;
}

/**
 * Return a state and log of `flow` after a replay-valid RunStarted (START primed with
 * `{items: ["seed"]}`, two workers) and START's dispatch.
 */
export function initializedAndStarted(flow: CompiledFlow): { state: RunState; log: MemoryRunLog } {
  const initialPool = new VariablePool(flow.startId);
  initialPool.set(flow.startId, { items: ["seed"] });
  initialPool.addSystem("run_id", RUN_ID);
  const state = new RunState(flow);
  const log = new MemoryRunLog(RUN_ID, { clock: FIXED_CLOCK });
  commitPrepared(
    log,
    state,
    prepareRunStarted(state, {
      runId: RUN_ID,
      flowFingerprint: FINGERPRINT,
      startWiringOverride: {},
      effectiveLlmByStaticPath: {},
      numWorkers: 2,
    }),
  );
  commitInitialPool(log, state, initialPool);
  commitPrepared(log, state, prepareNodeStarted(state, START_ID));
  return { state, log };
}

/**
 * Commit `output` as in-flight `nodeId`'s pool commit (under `options.commitAs` when given), and
 * for a node that produces messages its messages commit, then prepare the success that accepts
 * them, with the other `options`. A derived node's value is the one its binding rebuilds, whatever
 * `output` is.
 */
export function prepareOutput(
  log: RunLog,
  state: RunState,
  nodeId: string,
  output: unknown,
  options: { commitAs?: string | null } = {},
): PreparedTransition {
  const { commitAs = null } = options;
  // A child START's expansion committed its value already; its success only names it. A derived
  // node's commit points at every pool name, which holds what its binding reads; its success
  // rebuilds the value from them.
  if (!state.pendingCommits.has(nodeId)) {
    const from = isDerivedCommit(state, nodeId) ? new Map(state.producers) : null;
    commitPrepared(log, state, preparePoolCommit(state, nodeId, output, { commitAs, from }));
    if (state.flow.nodes.get(nodeId)!.producesMessages) commitPrepared(log, state, prepareMessagesCommit(state, nodeId));
  }
  const pending = state.pendingCommits.get(nodeId)!;
  if (pending.valueJson === null) {
    // The success checks a derived value against the one evaluated: here, its own rebuild.
    const rebuilt = decodeTyped(rebuildCommit(state, nodeId, pending.key, pending.from!));
    return prepareNodeSucceeded(state, nodeId, { output: rebuilt });
  }
  return prepareNodeSucceeded(state, nodeId);
}

/**
 * Commit in-flight spawner `nodeId`'s expansion commits for `grow`, as the engine does before its
 * `NodeExpanded`, each with `from` (empty by default); return how many it committed.
 */
export function commitExpansion(
  log: RunLog,
  state: RunState,
  nodeId: string,
  grow: Grow,
  growBuilder: GrowBuilder,
  from: ReadonlyMap<string, number> = new Map(),
): number {
  const { commits } = planExpansion(state, nodeId, grow, growBuilder);
  for (const [key] of commits) commitPrepared(log, state, prepareExpansionCommit(state, nodeId, key, from));
  return commits.length;
}

/** `commitExpansion` with `options.from`, then prepare the expansion. */
export function prepareGrowth(
  log: RunLog,
  state: RunState,
  nodeId: string,
  grow: Grow,
  growBuilder: GrowBuilder,
  options: { from?: ReadonlyMap<string, number> } = {},
): PreparedTransition {
  commitExpansion(log, state, nodeId, grow, growBuilder, options.from);
  return prepareExpanded(state, nodeId, grow, growBuilder);
}

/**
 * Commit START's success (`output`, by default `{items: ["canonical"]}`), so its successors enter
 * the ready FIFO.
 */
export function commitStartSuccess(state: RunState, log: MemoryRunLog, output?: unknown): void {
  commitPrepared(log, state, prepareOutput(log, state, START_ID, output === undefined ? { items: ["canonical"] } : output));
}

/** Return one canonical node-execution failure of `nodeId`. */
export function nodeFailure(
  nodeId: string,
  message = "boom",
  options: { causeType?: string | null; traceback?: string | null } = {},
): Failure {
  return new Failure({ code: "node.execute", message, nodeId, ...options });
}

/**
 * Return a state and log of `flow` (by default `routeFlow()`) with START succeeded and its
 * `router` in flight.
 */
export function routeInFlight(flow: CompiledFlow = routeFlow()): { state: RunState; log: MemoryRunLog } {
  const { state, log } = initializedAndStarted(flow);
  commitStartSuccess(state, log);
  commitPrepared(log, state, prepareNodeStarted(state, "router"));
  return { state, log };
}

/**
 * Run `write` on `state`'s inventories as the reducer writes them: marking `nodeId` for the next
 * transition's check (`RunState.touched`).
 */
export function reducerWrite(state: RunState, nodeId: string, write: () => void): void {
  write();
  state.touched.add(nodeId);
}

/**
 * Replay `log` over `flow`, letting `corrupt` break the state just before the last record applies.
 * A write that doesn't mark its node (`reducerWrite`) is found only when the replay ends.
 */
export function replayCorrupted(flow: CompiledFlow, log: RunLog, corrupt: (state: RunState) => void): RunState {
  const records = log.records();
  // `onPrepared` sees every record after the run start.
  let left = records.length - 1;
  return replayRecords(new RunState(flow), records, {
    growBuilder: buildGrow,
    onPrepared: (_prepared, state) => {
      if (--left === 0) corrupt(state);
    },
  });
}

/**
 * Replay `source`'s records over a fresh state of `flow` through `prepareRunStarted` (from the
 * recorded RunStarted fields) and `prepareRecord`; return the state, the new log and each
 * transition's observers.
 */
export function replayOutcomeLog(
  flow: CompiledFlow,
  source: MemoryRunLog,
): { state: RunState; log: MemoryRunLog; observers: (readonly RunEvent[])[] } {
  const records = source.records().map((envelope) => envelope.record);
  const started = records[0];
  if (!(started instanceof RunStartedRecord)) throw new Error("the log must start with RunStarted");
  const state = new RunState(flow);
  const log = new MemoryRunLog(RUN_ID, { clock: FIXED_CLOCK });
  const observers = [
    commitPrepared(
      log,
      state,
      prepareRunStarted(state, {
        runId: RUN_ID,
        flowFingerprint: started.flowFingerprint,
        startWiringOverride: started.startWiringOverride,
        effectiveLlmByStaticPath: started.effectiveLlmByStaticPath,
        numWorkers: started.numWorkers,
      }),
    ),
  ];
  for (const record of records.slice(1)) observers.push(commitPrepared(log, state, prepareRecord(state, record)));
  return { state, log, observers };
}

// The growth builders.

/** A minimal kind-blind spawner used to isolate reducer behavior. */
export class Spawner extends Node {
  readonly kind = NodeKind.CALL;
  override readonly isSpawner = true;
  override readonly growDepthDelta = 1;
  // A spawner's seed is rebuilt from its binding on replay, so the double is derived too.
  override readonly derived = true;
  /** The growth `forward` returns; a test that grows with another sets it before a replay. */
  grow = new Grow({});

  override forward(): Grow {
    return this.grow;
  }
}

/** Return a complete static graph whose one spawner can be put in flight. */
export function parentFlow(options: { spawner?: Node; sibling?: boolean } = {}): CompiledFlow {
  const spawner = options.spawner ?? new Spawner("spawn");
  const nodes = new Map<string, Node>([
    [START_ID, new StartNode(START_ID, { params: [] })],
    [spawner.id, spawner],
    [END_ID, EndNode.value(END_ID, { outputName: null })],
  ]);
  if (options.sibling) nodes.set("side", new FuncNode("side", (inputs) => inputs));
  const edges = [new Edge("start-spawn", START_ID, spawner.id), new Edge("spawn-end", spawner.id, END_ID)];
  if (options.sibling) edges.push(new Edge("start-side", START_ID, "side"));
  return new CompiledFlow(nodes, edges, { wiring: new Map([...nodes.keys()].map((id) => [id, new Map()])) });
}

/** Return a replay-valid state and log with the static spawner in flight. */
export function initializedSpawner(flow: CompiledFlow = parentFlow()): { state: RunState; log: MemoryRunLog } {
  const initialPool = new VariablePool(flow.startId);
  initialPool.set(flow.startId, {});
  initialPool.addSystem("run_id", RUN_ID);
  const state = new RunState(flow);
  const log = new MemoryRunLog(RUN_ID, { clock: FIXED_CLOCK });
  commitPrepared(
    log,
    state,
    prepareRunStarted(state, {
      runId: RUN_ID,
      flowFingerprint: FINGERPRINT,
      startWiringOverride: {},
      effectiveLlmByStaticPath: {},
      numWorkers: 0,
    }),
  );
  commitInitialPool(log, state, initialPool);
  commitPrepared(log, state, prepareNodeStarted(state, START_ID));
  commitPrepared(log, state, prepareOutput(log, state, START_ID, {}));
  commitPrepared(log, state, prepareNodeStarted(state, "spawn"));
  return { state, log };
}

/** Return a manifestable two-boundary fragment committing under `spawnerId`. */
export function fragment(spawnerId: string, suffix: string = "child"): Flow {
  const startId = `${spawnerId}/${suffix}/start`;
  const endId = `${spawnerId}/${suffix}/end`;
  const end = EndNode.value(endId, { outputName: null });
  end.commitAs = spawnerId;
  return new Flow(
    new Map<string, Node>([
      [startId, new StartNode(startId, { params: [] })],
      [endId, end],
    ]),
    [new Edge(`${startId}->${endId}`, startId, endId, { ordering: true })],
    {
      wiring: new Map([
        [startId, new Map()],
        [endId, new Map()],
      ]),
      startId,
      endId,
    },
  );
}

/** A builder returning `fragment(spawner.id)`. */
export const fragmentBuilder: GrowBuilder = (spawner) => fragment(spawner.id);

/** The fragment start and end ids of a prepared growth's plan. */
export function fragmentIds(prepared: PreparedTransition): { fragmentStartId: string; fragmentEndId: string } {
  return (prepared._plan as { delta: { fragmentStartId: string; fragmentEndId: string } }).delta;
}

/**
 * Return a real manifestable child flow, as `buildGrow` accepts; with `optionalInput`, its START
 * declares an optional text input `optional` defaulting to `fallback`.
 */
export function canonicalChild(options: { optionalInput?: boolean } = {}): CompiledFlow {
  const parameters = options.optionalInput
    ? [
        new Parameter("optional", {
          contract: new ValueContract(Type.scalar(ValueKind.STRING)),
          hasDefault: true,
          default: "fallback",
          coerceStrings: true,
        }),
      ]
    : [];
  const nodes = new Map<string, Node>([
    [START_ID, new StartNode(START_ID, { params: parameters })],
    [END_ID, EndNode.value(END_ID, { outputName: null })],
  ]);
  return new CompiledFlow(nodes, [new Edge("child-boundary", START_ID, END_ID, { ordering: true })], {
    wiring: new Map([
      [START_ID, new Map(options.optionalInput ? [["optional", "${input.optional}"]] : [])],
      [END_ID, new Map()],
    ]),
  });
}

/** A required int parameter that coerces supplied strings. */
export function intParameter(name: string): Parameter {
  return new Parameter(name, {
    contract: new ValueContract(Type.scalar(ValueKind.INTEGER)),
    required: true,
    coerceStrings: true,
  });
}

/**
 * A child START -> head (reads `${input.x}`) -> tail (reads `${head.output}`) -> END.
 */
export function childFlow(): CompiledFlow {
  const head = new CodeNode("head", { code: 'return inputs["x"] + 1' });
  head.params = [new Parameter("x")];
  const tail = new CodeNode("tail", { code: 'return inputs["r"] * 10' });
  tail.params = [new Parameter("r")];
  const nodes = new Map<string, Node>([
    [START_ID, new StartNode(START_ID, { params: [intParameter("x")] })],
    ["head", head],
    ["tail", tail],
    [END_ID, EndNode.value(END_ID, { outputName: "out" })],
  ]);
  const edges = [
    new Edge("__start__->head#0", START_ID, "head", { inputGroup: "x" }),
    new Edge("head->tail#0", "head", "tail", { inputGroup: "r" }),
    new Edge("tail->__end__#0", "tail", END_ID, { inputGroup: "out" }),
  ];
  const wiring = new Map([
    ["head", new Map([["x", "${input.x}"]])],
    ["tail", new Map([["r", "${head.output}"]])],
    [START_ID, new Map([["x", "${input.x}"]])],
    [END_ID, new Map([["out", "${tail.output}"]])],
  ]);
  return new CompiledFlow(nodes, edges, { outputs: [new FlowOutput("out", "${tail.output}")], wiring });
}

/**
 * A parent whose CALL `sp` of `child` reads `${input.x}` and whose `after` reads `${sp.output}`;
 * its call arguments are always `x`.
 */
export function parentWithSpawner(child: CompiledFlow): CompiledFlow {
  const sp = new CallNode("sp", { flowId: "child", child, childInputs: child.nodes.get(child.startId)!.params });
  sp.params = [new Parameter("x")];
  const after = new FuncNode("after", (inputs) => inputs["v"], { reads: { v: "${sp.output}" } });
  const nodes = new Map<string, Node>([
    [START_ID, new StartNode(START_ID, { params: [intParameter("x")] })],
    ["sp", sp],
    ["after", after],
    [END_ID, EndNode.value(END_ID, { outputName: "out" })],
  ]);
  const edges = [
    new Edge("__start__->sp", START_ID, "sp"),
    new Edge("sp->after#0", "sp", "after", { inputGroup: "v" }),
    new Edge("after->__end__#0", "after", END_ID, { inputGroup: "out" }),
  ];
  const wiring = new Map([
    ["sp", new Map([["x", "${input.x}"]])],
    ["after", new Map([["v", "${sp.output}"]])],
    [START_ID, new Map([["x", "${input.x}"]])],
    [END_ID, new Map([["out", "${after.output}"]])],
  ]);
  return new CompiledFlow(nodes, edges, { outputs: [new FlowOutput("out", "${after.output}")], wiring });
}

/** A memory log, holding `prior`'s records, whose append fails before it retains the record. */
export class FailingLog extends MemoryRunLog {
  constructor(runId: string, prior: Iterable<RecordEnvelope> = []) {
    super(runId, { clock: FIXED_CLOCK });
    for (const envelope of prior) super.append(envelope.record);
  }

  override append(_record: RunRecord): RecordEnvelope {
    throw new Error("disk full");
  }
}

/**
 * A minimal custom log that returns a caller-selected append result and never advances. It has
 * run id `RUN_ID` and next sequence 0 unless `options` says otherwise.
 */
export class ReturningLog implements RunLog {
  readonly runId: string;
  readonly path = null;
  readonly nextSequence: number;
  readonly #result: (record: RunRecord) => RecordEnvelope;

  constructor(
    result: (record: RunRecord) => RecordEnvelope,
    options: { runId?: string; nextSequence?: number } = {},
  ) {
    this.#result = result;
    this.runId = options.runId ?? RUN_ID;
    this.nextSequence = options.nextSequence ?? 0;
  }

  [Symbol.iterator](): Iterator<RecordEnvelope> {
    return [][Symbol.iterator]();
  }

  records(): readonly RecordEnvelope[] {
    return [];
  }

  append(record: RunRecord): RecordEnvelope {
    return this.#result(record);
  }

  close(): void {}

  [Symbol.dispose](): void {}
}

// ---- Run-boundary helpers: errors, crashes, recorded prefixes ----

/** The ids of the nodes whose `NodeStarted` the run's events hold, in order. */
export const startedIds = (result: RunResult) =>
  result.events.filter((event) => event instanceof NodeStarted).map((event) => (event as NodeStarted).nodeId);

/** A barrier for `parties` calls: each awaits the returned promise until all have arrived. */
export function barrier(parties: number): () => Promise<void> {
  let arrived = 0;
  let release!: () => void;
  const all = new Promise<void>((resolve) => (release = resolve));
  return () => {
    if (++arrived === parties) release();
    return all;
  };
}

/**
 * Expect running `flow` on `inputs` with a log to throw an `ExpressionError` matching `message`
 * before the run starts: no log file is written.
 */
export async function expectFailsBeforeTheRun(
  flow: ComposedFlow,
  inputs: Readonly<Record<string, unknown>>,
  message: RegExp,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "before-the-run-"));
  try {
    const path = join(dir, "run.jsonl");
    const error = await rejected(runFlow(flow, inputs, { log: path }));
    expect(error).toBeInstanceOf(ExpressionError);
    expect((error as Error).message).toMatch(message);
    expect(existsSync(path)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Leave at `path` the log of an unfinished run of `flow` changed by `edit`, as a run logged before
 * the pre-run checks existed would: run `flow` on `inputs`, stopped by an aborted `signal` once
 * `nodeId` starts, apply `edit` to the loaded flow, and write the changed flow's fingerprint into
 * the log's `RunStarted` (replay checks it by plain equality; the log has no hash chain).
 *
 * @returns The log's text.
 */
export async function stoppedRunLog(
  flow: ComposedFlow,
  inputs: Readonly<Record<string, unknown>>,
  path: string,
  nodeId: string,
  edit: () => void,
): Promise<string> {
  const recorded = flowFingerprint(flow.compiled);
  const host = new AbortController();
  const stop = new Error("host stop");
  const onEvent = (event: unknown) => {
    if (event instanceof NodeStarted && event.nodeId === nodeId) host.abort(stop);
  };
  expect(await rejected(runFlow(flow, inputs, { log: path, signal: host.signal, onEvent }))).toBe(stop);
  edit();
  writeFileSync(path, readFileSync(path, "utf8").replace(recorded, flowFingerprint(flow.compiled)));
  return readFileSync(path, "utf8");
}

/** The error `fn` throws; fails the test when it returns. */
export function thrownBy(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error("expected a throw");
}

/**
 * Rewrite the recorded text of the root flow file in the `RunStarted` line of the log at `log` with
 * `edit`, as if the run had started from the edited file; the line stays canonical.
 */
export function editRecordedFlow(log: string, edit: (text: string) => string): void {
  const lines = readFileSync(log, "utf8").split("\n");
  type Flow = { root: string; files: Record<string, { text: string }> };
  const started = parseJson(lines[0]!, "codec") as { payload: { flow: Flow } };
  const { root, files } = started.payload.flow;
  files[root]!.text = edit(files[root]!.text);
  lines[0] = logJson(started);
  writeFileSync(log, lines.join("\n"));
}

/**
 * Return the typed wire `{kind, value}` the `pool_commit` at `seq` among `envelopes` writes, as a
 * `node_succeeded` naming `seq` accepts it.
 *
 * @throws Error when the record at `seq` isn't a `pool_commit`.
 */
export function committedValue(envelopes: readonly RecordEnvelope[], seq: number): Record<string, unknown> {
  const envelope = envelopes[seq];
  if (envelope?.kind !== "pool_commit") throw new Error(`record ${seq} isn't a pool_commit`);
  return { kind: envelope.payload["kind"], value: envelope.payload["value"] };
}

/** The process-loss marker a frozen log throws. */
export class Crash extends Error {
  override name = "Crash";
}

/**
 * Run `fn` with every durable log it and the async work it starts append to refusing appends once
 * it holds `k` records, as a crash after record `k - 1` would; `fn` must reject with that `Crash`.
 */
export async function crashAfter(k: number, fn: () => Promise<unknown>): Promise<void> {
  const crash = new Crash(`crash after record ${k - 1}`);
  const refuse = (log: RunLog) => {
    if (log.path !== null && log.nextSequence >= k) throw crash;
  };
  expect(await withAppendHook(refuse, () => rejected(fn()))).toBe(crash);
}

/**
 * Commit a canonical RunStarted of `loaded` to the empty `log`, under its run id, for a private
 * graph: START primed with `inputs` and wired to them, the system clock seeded at
 * 2026-08-14T12:00:00Z, and `loaded`'s flow files recorded.
 *
 * @param options.privateFlow The graph to run, a copy of `loaded.compiled` by default.
 * @returns The state after the record.
 */
export function startedRun(
  loaded: ComposedFlow,
  log: RunLog,
  options: {
    inputs?: Record<string, unknown>;
    numWorkers?: number;
    effective?: Record<string, Record<string, unknown>>;
    privateFlow?: CompiledFlow;
  } = {},
): RunState {
  const { inputs = {}, numWorkers = 0, effective = {} } = options;
  const privateFlow = options.privateFlow ?? copyGraph(loaded.compiled);
  const pool = new VariablePool(privateFlow.startId);
  pool.set(privateFlow.startId, structuredClone(inputs));
  seedSystemClock(pool, Date.UTC(2026, 7, 14, 12));
  pool.addSystem("run_id", log.runId);
  const state = new RunState(privateFlow);
  commitPrepared(
    log,
    state,
    prepareRunStarted(state, {
      runId: log.runId,
      flowFingerprint: flowFingerprint(loaded.compiled),
      startWiringOverride: Object.fromEntries(Object.keys(inputs).map((name) => [name, `\${input.${name}}`])),
      effectiveLlmByStaticPath: effective,
      numWorkers,
      // As a real run of `loaded` records it, so resume compiles it.
      flow: loaded.source,
    }),
  );
  commitInitialPool(log, state, pool);
  return state;
}

/**
 * Return `loaded` as loaded before a flow output reading only skippable nodes was made nullable:
 * END's wiring and outputs drop `:-null`, and its edges are required, so a route that skips the
 * only producer of END's output proves END unreachable.
 */
export function requiredEndFlow(loaded: ComposedFlow): ComposedFlow {
  const compiled = loaded.compiled;
  const required = (binding: Binding) =>
    new Binding(String(binding.source).replaceAll(":-null}", "}"), { origin: binding.origin });
  compiled.wiring.set(
    END_ID,
    new Map([...compiled.wiring.get(END_ID)!].map(([key, binding]) => [key, required(binding)])),
  );
  compiled.outputs = compiled.outputs.map((output) => new FlowOutput(output.name, required(output.binding)));
  compiled.edges = compiled.edges.map((edge) =>
    edge.to === END_ID
      ? new Edge(edge.id, edge.from, edge.to, {
          sourceHandle: edge.sourceHandle,
          inputGroup: edge.inputGroup,
          ordering: edge.ordering,
        })
      : edge,
  );
  // The copy rebuilds the edge index from the new edges.
  return new ComposedFlow(copyGraph(compiled), {
    version: loaded.version,
    name: loaded.name,
    description: loaded.description,
    originResolver: loaded.originResolver,
  });
}

/** The progress parts of an `inspectRun` result: its status, nodes in flight and crashed counts. */
export function progressOf({ status, inFlight, crashedAttempts }: RunInspection) {
  return { status, inFlight, crashedAttempts };
}

// ---- Runs of one-AGENT flows over a scripted model, and `yian run` over a fake chat endpoint ----

/** The model config `PLAIN_FLOW` names. */
export const PLAIN_CONFIG = { provider: "openai", model: "test-model" };

/** AGENT `agent` prompted with the run's input `question`, its text output the flow's. */
export const PLAIN_FLOW = `id: plain
name: plain
llm_config: {provider: openai, model: test-model}
input:
  question: !str
nodes:
  agent:
    kind: agent
    prompt: \${question}
    input:
      question: \${input.question}
    output: !str
output: \${agent.output}
`;

/**
 * The flow of the AGENT tests: one AGENT `nodeId` (`agent` by default) prompted with the
 * run's input `question`, its output (of type `output`, text by default) the flow's, its model
 * config `PLAIN_CONFIG`; the other options go to the node.
 */
export function agentFlow(
  options: ConstructorParameters<typeof AgentNode>[1] & { nodeId?: string; output?: Type } = {},
): CompiledFlow {
  const { nodeId = "agent", output, ...rest } = options;
  const node = new AgentNode(nodeId, { prompt: "${question}", llmConfig: PLAIN_CONFIG, ...rest });
  node.params = [new Parameter("question")];
  if (output !== undefined) node.outputContract = new ValueContract(output);
  return graph([node], [[START_ID, nodeId]], {
    wiring: { [nodeId]: { question: "${input.question}" } },
    outputs: [new FlowOutput("result", `\${${nodeId}.output}`)],
  });
}

/**
 * Run `flow` through `FlowEngine`; the options go to `engine`.
 *
 * @returns The run's terminal event.
 * @throws What the run throws, such as a stop's reason.
 */
export async function runAgentFlow(
  flow: CompiledFlow,
  options: Parameters<typeof engine>[1] = {},
): Promise<RunSucceeded | RunFailed> {
  const built = engine(flow, options);
  await built.run();
  return built.state.result as RunSucceeded | RunFailed;
}

/**
 * `runFlow` of `flow` with `inputs`, `model` serving every AGENT, in `NO_ENV`; the other options go
 * to `runFlow`.
 */
export function runWith(
  flow: ComposedFlow,
  inputs: Readonly<Record<string, unknown>>,
  model: ChatModel,
  options: RunFlowOptions = {},
): Promise<RunResult> {
  return runFlow(flow, inputs, { models: serving(model), env: NO_ENV, ...options });
}

/**
 * `advance` of `flow` from `log`, with `runWith`'s `model` and `NO_ENV`; the other options go to
 * `advance`.
 */
export function resumeWith(
  flow: ComposedFlow,
  log: string,
  model: ChatModel,
  options: Omit<AdvanceOptions, "log"> = {},
): Promise<RunResult> {
  return advance({ log, models: serving(model), env: NO_ENV, ...options });
}

/**
 * A `ScriptedModel` that sets `frozen` as it serves request `at` (1-based); `crashes` reads it.
 * Its config is `PLAIN_CONFIG` unless `config` is given.
 */
export class CrashAt extends ScriptedModel {
  readonly at: number;
  frozen = false;

  constructor(replies: ScriptedReply[], at: number, config: { provider?: string; model?: string } = PLAIN_CONFIG) {
    super(replies, config);
    this.at = at;
  }

  override stream(request: Request, options: { signal?: AbortSignal } = {}): EventStream {
    if (this.requests.length === this.at - 1) this.frozen = true;
    return super.stream(request, options);
  }
}

/**
 * Await `run`, which must reject with the `Crash` every durable log it and the async work it
 * starts append to throws once `model` froze them: a process lost while serving request `at`, so
 * no record of its outcome reaches the log.
 */
export async function crashes(model: CrashAt, run: () => Promise<unknown>): Promise<void> {
  const crash = new Crash("process lost");
  const refuse = (log: RunLog) => {
    if (log.path !== null && model.frozen) throw crash;
  };
  expect(await withAppendHook(refuse, () => rejected(run()))).toBe(crash);
}

/** The texts of the messages of `model`'s request `index` (the last by default) after its system prompt. */
export function sentTexts(model: { requests: readonly { messages: readonly Message[] }[] }, index = -1): string[] {
  return model.requests.at(index)!.messages.slice(1).map((message) => message.text());
}

/** A text-only assistant reply. */
export function reply(text: string): Response {
  return new Response({ message: new Message({ role: "assistant", parts: [new TextPart(text)] }) });
}

/** The text of a chat message's `content`, a string or a list of text parts. */
function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  return (content as { text?: string }[]).map((part) => part.text ?? "").join("");
}

/** One message of a chat request the fake endpoint received: its role and its content's text. */
export interface ChatText {
  role: string;
  text: string;
}

/**
 * Run `yian run argv` through `main` in this process, `fetch` answering each chat request as a
 * chat-completions stream of `answer(messages)`. The env holds xAI's key, so the flows name xAI's
 * route; every other name is `NO_ENV`'s.
 *
 * @returns The command's exit code and its output.
 */
export async function runCli(
  argv: readonly string[],
  answer: (messages: readonly ChatText[]) => string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = {
    stdout: { write: async (text) => void out.push(text) },
    stderr: { write: async (text) => void err.push(text) },
    stdin: new PassThrough(),
    stderrStream: new PassThrough(),
    env: (name) => (name === "XAI_API_KEY" ? "test-xai-key" : NO_ENV(name)),
  };
  // The fetch `Request` and `Response`: this module's own names are the LLM message types.
  const fakeFetch = async (input: string | URL | globalThis.Request, init?: RequestInit) => {
    const request = new globalThis.Request(input as string, init);
    const body = (await request.json()) as { messages: { role: string; content: unknown }[] };
    const messages = body.messages.map((message) => ({ role: message.role, text: contentText(message.content) }));
    const stream = chatText(answer(messages)).join("");
    return new globalThis.Response(stream, { headers: { "content-type": "text/event-stream" } });
  };
  const send = globalThis.fetch;
  globalThis.fetch = fakeFetch as typeof fetch;
  try {
    const code = await main(["run", ...argv], io);
    return { code, stdout: out.join(""), stderr: err.join("") };
  } finally {
    globalThis.fetch = send;
  }
}

/**
 * A steer inbox `owner` with no steers, for an AGENT driven without an engine, whose
 * `interrupt(by)` interrupts it as the record at seq `by` (7 by default) would.
 */
export function interruptible(): { steerInbox: SteerInbox; interrupt: (by?: number) => void } {
  const controller = new AbortController();
  let pending: number | null = null;
  return {
    steerInbox: {
      inbox: "owner",
      queuedBesidesActions: () => false,
      read: () => null,
      interrupt: controller.signal,
      interruptedBy: () => pending,
      interruptedSince: () => pending,
      onSend: () => () => {},
    },
    interrupt: (by = 7) => {
      pending = by;
      controller.abort();
    },
  };
}

/**
 * `serving(model, env)` for a `yian chat` run, whose `configs` leave out the models built for the
 * call that names the chat (its AGENT `naming`), so they hold the replies' and compactions'.
 */
export function chatServing(
  model: ChatModel,
  env: Env = NO_ENV,
): ModelAccess & { built: number; configs: Readonly<Record<string, unknown>>[] } {
  const access = serving(model, env);
  const build = access.createModel;
  access.createModel = (...args: Parameters<typeof build>) => {
    const built = build(...args);
    if (args[1].nodeId.endsWith("/naming")) access.configs.pop();
    return built;
  };
  return access;
}

/** Whether `request` is the call that names a `yian chat`. */
export const namingRequest = (request: Request): boolean =>
  request.messages[0]?.text().startsWith("You name conversations") === true;

