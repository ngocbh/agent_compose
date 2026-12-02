/**
 * Node evaluation at the engine's pure read/execution boundary.
 *
 * A node is a pure function of its bound input record; the engine owns both boundaries: the read
 * (bind the inputs from the pool) and the write (the dispatcher stores `Output`). `evalNode` is
 * the append-only dispatcher's evaluation seam: it binds the record, pre-resolves reserved keys,
 * builds the trait-gated capabilities, runs the node through its assert-owning template,
 * and resolves to an `EvaluatedOutcome` holding exactly `Output | Route | Grow | Pending |
 * EvaluationFailure` plus optional input capture. It publishes no observers; durable
 * observer order belongs to the dispatcher.
 *
 * An expected rejection is classified where its operation occurs: binding evaluation, supplied
 * input contracts, template assertions, node execution, or node-result validation. A stop (the
 * node's aborted signal), host capability faults, unexpected binder faults, and malformed compiled
 * or setup state reject `evalNode` instead of becoming an `EvaluationFailure`.
 *
 * Knows about: compile/model (types), compile/declared_types (the declared types reads go
 *              through), compile/output_contracts (a binding's lone reference, to name an
 *              authored root), diagnostics, expr grammar, llm_clients (types), nodes,
 *              platform, runtime sources, skills, tools, typesys.
 */

import { itemDeclaredType, localTypes, poolDeclaredTypes } from "../compile/declared_types.ts";
import { directReferenceParts, loneSpanTree } from "../compile/output_contracts.ts";
import { Tree } from "../expr/grammar.ts";
import type { CompiledFlow, Flow } from "../compile/model.ts";
import { Failure, type FailureCode, type OriginRef, reprText } from "../diagnostics.ts";
import type { ModelAccess } from "../llm_clients/factory.ts";
import {
  AssertionStageError,
  BindingStageError,
  CapabilityFault,
  DeferredBindingFault,
  failureMessage,
  Grow,
  type Node,
  type NodeBackground,
  NodeBodyError,
  type NodeCaps,
  type NodeMemories,
  type NodeResult,
  Output,
  Pending,
  Route,
  type SteerInbox,
  tracebackText,
} from "../nodes/base.ts";
import {
  applyDefaults,
  BindingError,
  bindParams,
  type ReservedBinder,
  resolveSource,
  type SourceResolver,
} from "../nodes/binding.ts";
import type { NodeSteps } from "../nodes/contracts.ts";
import type { Scheduler } from "../platform.ts";
import type { Skill } from "../skills/catalog.ts";
import { ToolSet } from "../tools/registry.ts";
import { YianRangeError, YianTypeError } from "../typesys/errors.ts";
import type { JsonObject } from "../typesys/json.ts";
import { VariablePool } from "../typesys/pool.ts";
import { jsTypeName, setField, type TypedValue, type Value, type ValueRecord } from "../typesys/values.ts";
import { SYSTEM_PREFIX } from "./sources.ts";

/**
 * One raw node-evaluation failure for durable dispatcher preparation. Frozen.
 *
 * `failure` is the sole semantic and presentation authority.
 */
export class EvaluationFailure {
  readonly failure: Failure;

  constructor(failure: Failure) {
    this.failure = failure;
    Object.freeze(this);
  }
}

/**
 * @internal Build one failure of `node` from a thrown value: its message, the `Error`'s `name`
 * (else the value's type name) as the cause type, and the `Error`'s stack followed by its string
 * `notes`, one per line, as the traceback. The message and the traceback are each cut to
 * `YIAN_MAX_FAILURE_CHARS`. The engine uses it for its contract failures.
 *
 * @param origin The failing operation's authored origin; `null` falls back to the node's origin.
 */
export function evaluationFailure(
  node: Node,
  code: FailureCode,
  error: unknown,
  origin: OriginRef | null = null,
): EvaluationFailure {
  return new EvaluationFailure(
    new Failure({
      code,
      message: failureMessage(error),
      nodeId: node.id,
      trace: node.failureTrace(origin),
      causeType: error instanceof Error ? error.name : jsTypeName(error),
      traceback: tracebackText(error),
    }),
  );
}

// A local the loader binds for the author: a searched CASE's hoisted root, or a flow assert's END param.
const SYNTH_LOCAL = /\b__(?:r[0-9]+|assert_\w+)\b/g;
// A cloned child START's output, `<callsite>/__start__.output`, which the child wrote as `input`.
const CHILD_INPUT = /(?<![\w#~/])(?:[\w#~]+\/)+__start__\.output\b/g;

/**
 * Return `failed` with the rewritten roots in its message written as the author wrote them, so a
 * read that fails names what the author wrote: a synthesized local (a searched CASE's `__rN`, a
 * flow assert's `__assert_*`) as the root its binding reads (`x.output` for `${x.output :- null}`),
 * and a cloned CALL, LOOP or MAP child's `<callsite>/__start__.output` as `input`.
 */
function withAuthoredRoots(failed: EvaluationFailure, wiring: ReadonlyMap<string, unknown>): EvaluationFailure {
  const { failure } = failed;
  const message = failure.message
    .replace(SYNTH_LOCAL, (local) => {
      if (!wiring.has(local)) return local;
      let tree = loneSpanTree(wiring.get(local));
      if (tree instanceof Tree && tree.data === "default_expr") tree = tree.children[0]!;
      return (tree !== null ? directReferenceParts(tree)?.join(".") : undefined) ?? local;
    })
    .replace(CHILD_INPUT, "input");
  if (message === failure.message) return failed;
  const { code, nodeId, trace, causeType, traceback } = failure;
  return new EvaluationFailure(new Failure({ code, message, nodeId, trace, causeType, traceback }));
}

/** Return `error` as a capability fault: a `CapabilityFault` as it is, anything else wrapped. */
function capabilityFault(error: unknown): CapabilityFault {
  return error instanceof CapabilityFault ? error : new CapabilityFault(error);
}

/**
 * Carry a host observer fault out of a node body as a capability fault, so a failing
 * `onStream`/`onEvent` stays a host fault, never a node failure. `onFault` sees each fault before
 * it is thrown. Once `isClosed()` is true the sink drops what it gets.
 */
function observerSink<T>(
  sink: (item: T) => unknown,
  onFault: (fault: CapabilityFault) => void,
  isClosed: () => boolean,
): (item: T) => void {
  return (item) => {
    if (isClosed()) return;
    try {
      sink(item);
    } catch (error) {
      const fault = capabilityFault(error);
      onFault(fault);
      throw fault;
    }
  };
}

/**
 * Wrap the engine's steer inbox opener for one evaluation: once the evaluation ended, opening and
 * each `queuedBesidesActions`, `read`, `interruptedBy`, `interruptedSince` or `onSend` throw a
 * `CapabilityFault`; a `CapabilityFault` the engine throws reaches `onFault` before it is rethrown,
 * so a node that catches it can't hide it.
 */
function steerInboxCapability(
  open: (inbox: string) => SteerInbox,
  onFault: (fault: CapabilityFault) => void,
  isClosed: () => boolean,
): (inbox: string) => SteerInbox {
  const guarded = <T>(run: () => T): T => {
    if (isClosed()) throw new CapabilityFault(new Error("steer inbox capability is closed"));
    try {
      return run();
    } catch (error) {
      if (error instanceof CapabilityFault) onFault(error);
      throw error;
    }
  };
  return (inbox) => {
    const opened = guarded(() => open(inbox));
    return {
      inbox: opened.inbox,
      queuedBesidesActions: () => guarded(() => opened.queuedBesidesActions()),
      read: () => guarded(() => opened.read()),
      interrupt: opened.interrupt,
      interruptedBy: () => guarded(() => opened.interruptedBy()),
      interruptedSince: () => guarded(() => opened.interruptedSince()),
      onSend: (listener) => guarded(() => opened.onSend(listener)),
    };
  };
}

/**
 * Wrap the engine's background capability for one evaluation: once the evaluation ended,
 * `claimLabel` and `adopt` throw a `CapabilityFault`; whatever either throws reaches `onFault` as a
 * capability fault before it is thrown, so a node that catches it can't hide it. The rest stays
 * open: a moved call sends notes after its node settled, and a claimer's claims lapse as it settles.
 */
function backgroundCapability(
  background: NodeBackground,
  onFault: (fault: CapabilityFault) => void,
  isClosed: () => boolean,
): NodeBackground {
  const guarded = <T>(run: () => T): T => {
    if (isClosed()) throw new CapabilityFault(new Error("background capability is closed"));
    try {
      return run();
    } catch (error) {
      const fault = capabilityFault(error);
      onFault(fault);
      throw fault;
    }
  };
  return {
    owner: () => background.owner(),
    calls: (inbox) => background.calls(inbox),
    result: (handle) => background.result(handle),
    openAt: (inbox, seq) => background.openAt(inbox, seq),
    labels: background.labels,
    holdsMessages: (inbox) => background.holdsMessages(inbox),
    cancelledSince: (inbox, node, seq) => background.cancelledSince(inbox, node, seq),
    claimLabel: (label, tool, stem, failed) => guarded(() => background.claimLabel(label, tool, stem, failed)),
    adopt: (call) => guarded(() => background.adopt(call)),
    look: () => background.look(),
    note: (handle, text, quiet) => background.note(handle, text, quiet),
    claim: (inbox, handle, claimer) => background.claim(inbox, handle, claimer),
    lapse: (claimer, shown) => background.lapse(claimer, shown),
    cancel: (inbox, handle, node) => background.cancel(inbox, handle, node),
  };
}

/** The closed raw worker result the append-only dispatcher consumes. */
export type WorkerOutcome = Output | Route | Grow | Pending | EvaluationFailure;

/**
 * One raw worker outcome, which isn't accepted history until the dispatcher records it. Frozen.
 */
export class EvaluatedOutcome {
  readonly outcome: WorkerOutcome;

  constructor(outcome: WorkerOutcome) {
    this.outcome = outcome;
    Object.freeze(this);
  }
}

/** The optional inputs of one `evalNode` call; each defaults to `null` or `false`. */
export interface EvalNodeOptions {
  /**
   * The per-run wiring for this node in place of the compiled `flow.wiring.get(node.id)`: the
   * engine narrows top-level START's `${input.X}` sources to the passed run arguments, so an
   * omitted input binds absent and START fills its declared default, without changing the shared
   * compiled flow.
   */
  wiringOverride?: JsonObject | null;
  /** The node's own abort signal, given to it as `caps.signal`; a fresh un-aborted one when omitted. */
  signal?: AbortSignal | null;
  /** The clock and cancellable sleep node waits run on; every node gets it as `caps.scheduler`. */
  scheduler?: Scheduler | null;
  /** A draw in [0, 1) for backoff jitter; every node gets it as `caps.random`. */
  random?: (() => number) | null;
  /** The run's folder, where the run's files go; every node gets it as `caps.runDir`. */
  runDir?: string | null;
  /** The run's code root; every node gets it as `caps.codeRoot`. */
  codeRoot?: string | null;
  /** Takes the lines the node's code prints; every node gets it as `caps.console`. */
  console?: NodeCaps["console"] | null;
  /**
   * The transient stream sink a node declaring `needsLiveEvents` receives; closed, dropping what
   * it gets, once the outcome is decided.
   */
  emitStream?: NodeCaps["emitStream"] | null;
  /** The transient model and tool call observer sink, received and closed as `emitStream` is. */
  emitEvent?: NodeCaps["emitEvent"] | null;
  /** The run's host-supplied skills, delivered only to a node declaring `needsSkills`. */
  skills?: ReadonlyMap<string, Skill> | null;
  /** Reads each reference root the node's binding reads, in place of the pool. */
  sourceResolver?: SourceResolver | null;
  /** The run's tool set, delivered only to a node declaring `needsTools`. */
  tools?: ToolSet | null;
  /** The run's memory sessions, delivered only to a node declaring `needsMemories`. */
  memories?: NodeMemories | null;
  /** The run's environment and model builder, delivered only to a node declaring `needsModels`. */
  models?: ModelAccess | null;
  /**
   * This start's steps from the engine, delivered only to a node declaring `needsSteps` as a
   * `NodeSteps` over the same `starts`, `prior`, `calls` and `maxEventBytes`; a `CapabilityFault`
   * its `record` throws is a capability fault of this evaluation. The node's `record` closes when
   * the outcome is decided.
   */
  steps?: NodeSteps | null;
  /**
   * Opens the node's steer inbox, from the engine, delivered only to a node declaring
   * `readsSteerInbox` as `caps.openSteerInbox`; a `CapabilityFault` it or a read throws is a
   * capability fault of this evaluation. It closes when the outcome is decided.
   */
  steerInbox?: ((inbox: string) => SteerInbox) | null;
  /** What a steer-inbox reader's calls in background mode reach, delivered only to a node declaring `readsSteerInbox`. */
  background?: NodeBackground | null;
  /**
   * Sees the original error of the evaluation's first capability fault when it is raised, before
   * the node settles, so a host can end its run even when the node catches the fault.
   */
  onFault?: ((original: unknown) => void) | null;
}

/**
 * Evaluate one node into a wrapped worker result.
 *
 * Binding precedes node-owned setup validation, so an unreachable MAP with a bad `over` reports
 * that binding rejection before its missing compiled child. An expected rejection resolves to an
 * `EvaluationFailure`; a stop, host fault or malformed setup rejects.
 *
 * @param node The node to evaluate.
 * @param flow The flow whose wiring holds the node's sources; `null` is empty wiring.
 * @param pool The pool the sources read.
 * @param options The capabilities; see `EvalNodeOptions`.
 * @returns The outcome.
 * @throws The original error of the first capability fault (a failing stream or event sink, a
 *   `CapabilityFault` from `steps.record` or the steer inbox), whatever the node then returned or
 *   threw.
 * @throws The signal's reason when the signal is already aborted, before binding, or when the node
 *   rejects after it aborted.
 * @throws RangeError when a node reading its steps fails to bind its reserved keys after an earlier
 *   start recorded steps.
 * @throws The original error of an unexpected per-item binder fault, or malformed node setup (a
 *   missing reserved wiring key, malformed `params`, no `forward`).
 */
export async function evalNode(
  node: Node,
  flow: CompiledFlow | null,
  pool: VariablePool,
  options: EvalNodeOptions = {},
): Promise<EvaluatedOutcome> {
  const {
    wiringOverride = null,
    emitStream = null,
    emitEvent = null,
    skills = null,
    sourceResolver = null,
    tools = null,
    memories = null,
    models = null,
    steps = null,
    steerInbox = null,
    background = null,
    onFault = null,
    scheduler = null,
    random = null,
    runDir = null,
    codeRoot = null,
    console = null,
  } = options;
  const signal = options.signal ?? new AbortController().signal;
  signal.throwIfAborted();
  const outcome = await evaluateNode(node, flow, pool, {
    wiringOverride,
    signal,
    scheduler,
    random,
    runDir,
    codeRoot,
    console,
    sourceResolver,
    emitStream,
    emitEvent,
    skills,
    tools,
    memories,
    models,
    steps,
    steerInbox,
    background,
    onFault,
  });
  return new EvaluatedOutcome(outcome);
}

/** Bind and run one node, resolving to one normalized result. */
async function evaluateNode(
  node: Node,
  flow: CompiledFlow | null,
  pool: VariablePool,
  context: {
    wiringOverride: JsonObject | null;
    signal: AbortSignal;
    scheduler: Scheduler | null;
    random: (() => number) | null;
    runDir: string | null;
    codeRoot: string | null;
    console: NonNullable<NodeCaps["console"]> | null;
    sourceResolver: SourceResolver | null;
    emitStream: NonNullable<NodeCaps["emitStream"]> | null;
    emitEvent: NonNullable<NodeCaps["emitEvent"]> | null;
    skills: ReadonlyMap<string, Skill> | null;
    tools: ToolSet | null;
    memories: NodeMemories | null;
    models: ModelAccess | null;
    steps: NodeSteps | null;
    steerInbox: ((inbox: string) => SteerInbox) | null;
    background: NodeBackground | null;
    /** Sees the original of the first capability fault when it is raised. */
    onFault: ((original: unknown) => void) | null;
  },
): Promise<WorkerOutcome> {
  const { wiringOverride, signal, sourceResolver } = context;
  const { emitStream, emitEvent, skills, tools, memories, models, steps, steerInbox, scheduler, random, runDir } = context;
  const { console, codeRoot } = context;
  // The flow owns every source. A missing trait-declared reserved key is a malformed compiled
  // graph and deliberately escapes the expected binder catch.
  const nodeWiring = wiringFor(node, flow, wiringOverride);
  let bound: BoundNode;
  try {
    bound = bindNode(node, flow, nodeWiring, pool, {
      sourceResolver,
      bindReserved: (bind) => {
        try {
          return node.bindReserved(nodeWiring, pool, { bind });
        } catch (error) {
          if (error instanceof BindingError && steps !== null && node.needsSteps === true && steps.prior.length > 0) {
            // A start records steps only after binding, and resume restores the pool, so the code
            // that resolves these keys changed since then.
            throw new YianRangeError(
              `${error.message}; an earlier start of this node resolved it, so resume the run with the flow and ` +
                "yian version that started it",
            );
          }
          throw error;
        }
      },
    });
  } catch (error) {
    if (!(error instanceof BindingError)) throw error;
    return withAuthoredRoots(evaluationFailure(node, error.failureCode, error, error.origin), nodeWiring);
  }
  const { record } = bound;

  // The first fault any capability raised. A node can catch the fault it was thrown, so the
  // evaluator keeps it to throw when the node settles.
  const faults: { first: CapabilityFault | null } = { first: null };
  const onFault = (fault: CapabilityFault): void => {
    if (faults.first !== null) return;
    faults.first = fault;
    context.onFault?.(fault.original);
  };

  // Every node gets its signal and the given scheduler, random draw, run folder and console; the rest are
  // node-owned and trait-gated. The deferred per-item binder throws the same binder-owned marker
  // from inside the body, and the classification below keeps it.
  const caps: { -readonly [K in keyof NodeCaps]: NodeCaps[K] } = { signal };
  if (flow !== null) caps.localTypes = localTypes(flow, node);
  if (scheduler !== null) caps.scheduler = scheduler;
  if (random !== null) caps.random = random;
  if (runDir !== null) caps.runDir = runDir;
  if (codeRoot !== null) caps.codeRoot = codeRoot;
  if (console !== null) caps.console = console;
  const { bindItem } = bound;
  if (bindItem !== null) {
    caps.bindItem = (element, index) => {
      try {
        return bindItem(element, index);
      } catch (error) {
        if (error instanceof BindingError) throw new BindingStageError(error);
        throw new DeferredBindingFault(error);
      }
    };
  }
  if (node.needsTools === true) caps.tools = tools ?? new ToolSet();
  if (memories !== null && node.needsMemories === true) caps.memories = memories;
  // Closed once the node settles, so a step, event or steer read the node's dropped code makes after
  // the outcome is decided is refused or dropped rather than reaching the run with no evaluation
  // left to fail.
  let closed = false;
  const isClosed = (): boolean => closed;
  if (node.needsLiveEvents === true) {
    if (emitStream !== null) caps.emitStream = observerSink(emitStream, onFault, isClosed);
    if (emitEvent !== null) caps.emitEvent = observerSink(emitEvent, onFault, isClosed);
  }
  if (skills !== null && node.needsSkills === true) caps.skills = skills;
  if (models !== null && node.needsModels === true) caps.models = models;
  if (steps !== null && node.needsSteps === true) {
    // The engine's recorder throws its faults as capability faults; a node can catch one, so the
    // evaluator keeps it as it keeps the other capabilities' faults.
    const recordStep: NodeSteps["record"] = (step, options) => {
      if (closed) throw new CapabilityFault(new Error("node steps capability is closed"));
      try {
        return steps.record(step, options);
      } catch (error) {
        if (error instanceof CapabilityFault) onFault(error);
        throw error;
      }
    };
    caps.steps = steps.withRecord(recordStep);
  }
  if (steerInbox !== null && node.readsSteerInbox === true) {
    caps.openSteerInbox = steerInboxCapability(steerInbox, onFault, isClosed);
  }
  if (context.background !== null && node.readsSteerInbox === true) {
    caps.background = backgroundCapability(context.background, onFault, isClosed);
  }

  let result: unknown;
  let rejection: { error: unknown } | null = null;
  try {
    result = await node.runForEvaluator(record, caps);
  } catch (error) {
    rejection = { error };
  }
  closed = true;

  // A host capability fault, then a stop, is control flow outside the node-result sum, whatever
  // the node returned or rejected with.
  if (faults.first !== null) throw faults.first.original;
  if (rejection !== null && signal.aborted) throw signal.reason;
  if (rejection !== null) {
    return withAuthoredRoots(stageFailure(node, rejection.error), nodeWiring);
  }
  const contractError = resultContractError(node, result);
  if (contractError !== null) return evaluationFailure(node, "contract.node_result", contractError);
  return result as NodeResult;
}

/** Return the error of a result outside `NodeResult` or a `Grow` from a non-spawner, else `null`. */
function resultContractError(node: Node, result: unknown): Error | null {
  if (!(result instanceof Output || result instanceof Route || result instanceof Grow || result instanceof Pending)) {
    return new Error(`node ${reprText(node.id)} run() returned ${jsTypeName(result)}, not a NodeResult`);
  }
  if (result instanceof Grow && !node.isSpawner) {
    // The kind is diagnostic text only; the spawner trait owns this gate.
    return new Error(
      `node ${reprText(node.id)} (kind ${node.kind}) returned a Grow but is not a spawner (CALL/MAP/LOOP); ` +
        "only spawner kinds may grow the graph",
    );
  }
  return null;
}

/**
 * Classify one rejection of a node's run by the template stage that threw it.
 *
 * @throws The original of a capability or deferred binder fault, and any error outside the
 *   template's stages (malformed setup).
 */
function stageFailure(node: Node, error: unknown): EvaluationFailure {
  if (error instanceof DeferredBindingFault || error instanceof CapabilityFault) throw error.original;
  if (error instanceof BindingStageError) {
    const { original } = error;
    return evaluationFailure(node, original.failureCode, original, original.origin);
  }
  if (error instanceof AssertionStageError) {
    const { original } = error;
    return evaluationFailure(node, original.failureCode, original, original.assertion?.origin ?? null);
  }
  if (error instanceof NodeBodyError) {
    const { original } = error;
    return evaluationFailure(node, node.exceptionCode(original), original, node.exceptionOrigin(original));
  }
  throw error;
}

/** The bound inputs and capabilities a derived node's rebuild runs `forward` with. */
interface Rebound {
  inputs: Record<string, unknown>;
  caps: NodeCaps;
}

/** Bind `node` from `sources` as the evaluator does, with defaults filled. */
function bindFrom(
  node: Node,
  flow: Flow,
  sources: ReadonlyMap<string, number>,
  resolve: (name: string, seq: number) => TypedValue,
  wiringOverride: JsonObject | null,
): Rebound {
  const pool = new VariablePool(flow.startId);
  for (const [name, seq] of sources) {
    const value = resolve(name, seq);
    if (name.startsWith(SYSTEM_PREFIX)) pool.system.set(name.slice(SYSTEM_PREFIX.length), value);
    else pool.store.set(name, value);
  }
  return bindPool(node, flow, pool, wiringOverride);
}

/**
 * Bind `node` from the run's `pool` as the evaluator binds it when the node starts, with defaults
 * filled, capturing nothing.
 *
 * @param wiringOverride The wiring the run gave the node in place of the flow's (a growth's), or
 *   `null`.
 * @param options.reserved Whether to bind the node's reserved values too (default `true`); without
 *   them, nothing an AGENT's call-time config or memory grants need is read.
 * @returns The bound inputs.
 * @throws BindingError when a source doesn't evaluate, and the node's `bindReserved` errors.
 */
export function bindStarted(
  node: Node,
  flow: Flow,
  pool: VariablePool,
  wiringOverride: JsonObject | null,
  options: { reserved?: boolean } = {},
): Record<string, unknown> {
  return bindPool(node, flow, pool, wiringOverride, options.reserved ?? true).inputs;
}

/** `bindFrom`'s binding over a built `pool`, its reserved values only when `reserved`. */
function bindPool(
  node: Node,
  flow: Flow,
  pool: VariablePool,
  wiringOverride: JsonObject | null,
  reserved = true,
): Rebound {
  const nodeWiring = wiringFor(node, flow, wiringOverride);
  const { record, bindItem } = bindNode(node, flow, nodeWiring, pool, {
    sourceResolver: null,
    bindReserved: reserved ? null : () => ({}),
  });
  const inputs = applyDefaults(node.params ?? [], record);
  const caps: { -readonly [K in keyof NodeCaps]: NodeCaps[K] } = {
    signal: new AbortController().signal,
    localTypes: localTypes(flow, node),
  };
  if (bindItem !== null) caps.bindItem = bindItem;
  return { inputs, caps };
}

/** The wiring `node` binds from: `wiringOverride` when given, else the flow's; `null` flow is empty. */
function wiringFor(node: Node, flow: Flow | null, wiringOverride: JsonObject | null): ReadonlyMap<string, unknown> {
  return wiringOverride !== null ? new Map(Object.entries(wiringOverride)) : (flow?.wiring.get(node.id) ?? new Map());
}

/** One node's bound record and per-item binder (`bindNode`). */
interface BoundNode {
  /** The bound params (none for a node that binds per item) and reserved values, defaults not filled. */
  readonly record: ValueRecord;
  /** Binds one element's record for a node that binds per item, else `null`. */
  readonly bindItem: ((element: Value, index: number) => ValueRecord) | null;
}

/**
 * Bind `node`'s params and reserved values from `pool` through `wiring`: the one binding both the
 * evaluator and the run reducer's rebuild run, so a rebuilt value is the one the evaluator bound.
 * With a `sourceResolver`, every reference root, the reserved values' included, is read through
 * it. Defaults aren't filled.
 *
 * @param flow The flow whose declared types the reads go through; `null` declares none.
 * @param options.bindReserved Gives the reserved values from the binder (`null` without a
 *   `sourceResolver`) in place of `node.bindReserved(wiring, pool, { bind })`.
 * @returns The record, and a per-item binder that throws what binding an item throws.
 * @throws BindingError when a source doesn't evaluate, and what the reserved hook throws.
 */
function bindNode(
  node: Node,
  flow: Flow | null,
  wiring: ReadonlyMap<string, unknown>,
  pool: VariablePool,
  options: {
    sourceResolver: SourceResolver | null;
    bindReserved?: ((bind: ReservedBinder | null) => Record<string, unknown>) | null;
  },
): BoundNode {
  const { sourceResolver, bindReserved = null } = options;
  const params = node.params ?? [];
  // The declared types field reads go through: a declared field that is absent reads null.
  const declared = flow !== null ? poolDeclaredTypes(flow) : null;
  const itemType = flow !== null && node.itemSourceKey !== null ? itemDeclaredType(flow, node) : null;
  const bindOptions = { sourceResolver, types: node.types, labels: node.bindingLabels, declared };
  const record = node.bindsPerItem
    ? {}
    : bindParams(params, wiring, pool, bindOptions);
  // A source resolver reads each reserved value too, so a derived node's commit names it.
  const binder: ReservedBinder | null =
    sourceResolver === null
      ? null
      : (name, source, normalize) => normalize(resolveSource(source, pool, { name, sourceResolver }));
  const reserved = bindReserved !== null ? bindReserved(binder) : node.bindReserved(wiring, pool, { bind: binder });
  for (const name of Object.keys(reserved)) setField(record, name, reserved[name] as Value);
  if (!node.bindsPerItem) return { record, bindItem: null };
  const bindItem = (element: Value): ValueRecord =>
    bindParams(params, wiring, pool, { ...bindOptions, item: element, itemType });
  return { record, bindItem };
}

/**
 * Rebuild a derived node's outcome: bind it from `from` as the evaluator does, then run its pure,
 * synchronous `forward`. With `from` empty (a child START over its constant wiring), it binds from
 * constants only.
 *
 * @returns The outcome.
 * @throws TypeError when `node` isn't derived, or its `forward` returns a promise or a route.
 * @throws BindingError when a source doesn't evaluate, and whatever `resolve` throws.
 */
export function rebuildDerived(
  node: Node,
  flow: Flow,
  from: ReadonlyMap<string, number>,
  resolve: (name: string, seq: number) => TypedValue,
  wiringOverride: JsonObject | null,
): Output | Grow {
  if (node.derived !== true) throw new YianTypeError(`node ${reprText(node.id)} is not derived`);
  const { inputs, caps } = bindFrom(node, flow, from, resolve, wiringOverride);
  const outcome: unknown = node.forward(inputs, caps);
  if (!(outcome instanceof Output || outcome instanceof Grow)) {
    throw new YianTypeError(`derived node ${reprText(node.id)} forward returned ${jsTypeName(outcome)}, not an Output or Grow`);
  }
  return outcome;
}
