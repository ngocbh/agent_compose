/**
 * Authoritative mutable run state and append-before-apply transitions.
 *
 * Preparation validates and canonicalizes a transition without touching live state.
 * `commitPrepared` then makes its record durable before applying a frozen plan whose remaining
 * work is limited to total assignments and container operations. The dispatcher is the sole
 * caller that mutates this state while a run is live. The caller supplies a valid private graph
 * and relinquishes direct mutation of its execution fields; chronological reducer transitions are
 * the only topology writers. Everything here is synchronous.
 *
 * Knows about: compile/declared_types, compile/manifest, compile/model, compile/validation,
 *              defaults, diagnostics, events, expr, nodes, runtime/background, runtime/common,
 *              runtime/eval_node, runtime/log, runtime/sources, runtime/waits, skills/tool,
 *              tools/context, tools/gate, tools/grants, typesys.
 */

import { createHash } from "node:crypto";

import { localTypes } from "../compile/declared_types.ts";
import { expansionDigest } from "../compile/manifest.ts";
import { CompiledFlow, copyGraph, Edge, END_ID, Flow, GrowthRejected, START_ID, validateGrowthMetadata } from "../compile/model.ts";
import { classifyPath, typeRelation } from "../compile/validation.ts";
import { BUILTIN, type Defaults, fromRecorded } from "../defaults.ts";
import { compareCodeUnits, Failure, type OriginRef, reprText, sameFailure } from "../diagnostics.ts";
import {
  CallClosed,
  CallHeld,
  InboxSent,
  Interrupted,
  NodeExpanded,
  NodeFailed,
  NodeRouted,
  NodeSkipped,
  NodeStarted,
  NodeSucceeded,
  NodeWaiting,
  NodeWoken,
  RunCancelled,
  RunFailed,
  RunResumed,
  RunStarted,
  type CloseReason,
  type RunEvent,
  RunSucceeded,
  RunWaiting,
} from "../events.ts";
import { ExpressionError } from "../expr/expressions.ts";
import { exprRefsOf } from "../expr/template.ts";
import { type CompleteResult, ELSE_HANDLE, Grow, Node, NodeKind, Output } from "../nodes/base.ts";
import { BindingError, copyValue } from "../nodes/binding.ts";
import { ToolNode } from "../nodes/tool/node.ts";
import {
  type Binding,
  type CallView,
  type EnclosingFlowCall,
  fileFieldsType,
  isExactly,
  iterSourceStrings,
  type OutputContract,
  outputContractFieldError,
  outputContractFileType,
  outputContractOrigin,
  outputContractType,
  Parameter,
  PartialRecordContract,
  sameItems,
  validateOutputContract,
} from "../nodes/contracts.ts";
import type { Author } from "../memory/base.ts";
import { YianRangeError, YianTypeError } from "../typesys/errors.ts";
import { eventBytes, type JsonObject, type JsonValue, logJson } from "../typesys/json.ts";
import { messagesKey, NEW_MESSAGES, referenceRoot, type RootValue, VariablePool } from "../typesys/pool.ts";
import { builtinType, newMessagesType } from "../typesys/types.ts";
import {
  fromHost,
  isInboxType,
  isMemoryType,
  isRecord,
  jsTypeName,
  normalizeTypedFiles,
  rejectDeepNesting,
  renderValuePath,
  Type,
  TypeCheckError,
  TypedValue,
  type Value,
  ValueKind,
  type ValueRecord,
  writeAsText,
} from "../typesys/values.ts";
import {
  applyBackgroundRecord,
  BackgroundState,
  backgroundSendRefusal,
  openOnInbox,
  settleAtEnd,
  shownEnds,
  yieldFacts,
} from "./background.ts";
import { NodeState } from "./common.ts";
import { rebuildDerived } from "./eval_node.ts";
import {
  type BackgroundCancelBy,
  BackgroundAttachedRecord,
  BackgroundCancelledRecord,
  type BackgroundSend,
  BackgroundSettledRecord,
  canonicalSeed,
  canonicalTyped,
  decodeRecord,
  encodeRecord,
  InboxClosedRecord,
  InboxWithdrawnRecord,
  InterruptedRecord,
  NodeExpandedRecord,
  NodeFailedRecord,
  NodeRoutedRecord,
  NodeStartedRecord,
  NodeStepRecord,
  NodeSucceededRecord,
  NodeWaitingRecord,
  NodeWokenRecord,
  PoolCommitRecord,
  RecordEnvelope,
  type FlowSource,
  type RecordedSkill,
  type RecordedTool,
  type RunLog,
  RunCancelledRecord,
  RunFailedRecord,
  type RunRecord,
  RunResumedRecord,
  RunStartedRecord,
  type RunStopReason,
  RunStoppedRecord,
  RunWaitingRecord,
  requireRecordTime,
  SCHEMA_VERSION,
  type TakeCommit,
  type TakeInbox,
  takeInboxes,
  validatedBy,
  type WaitEntry,
} from "./log.ts";
import { decodeTyped, SYSTEM_PREFIX } from "./sources.ts";
import { LOAD_SKILL } from "../skills/tool.ts";
import { ASK, ASK_USER, SLEEP, TAKE, toolCallId } from "../tools/context.ts";
import { checkGateText, isToolSource } from "../tools/gate.ts";
import { visibleToolName } from "../tools/grants.ts";
import {
  applyWaitsRecord,
  availableIn,
  availableUnread,
  awaitsNextMessage,
  type Call,
  type CallStateKind,
  interruptedCalls,
  isWakeable,
  nodeCalls,
  reclaimedTake,
  seqList,
  takenEvents,
  WaitsState,
  wakeableNodes,
  withdrawableEvents,
} from "./waits.ts";

/** The injected kind-aware interpreter from a spawner and its canonical seed to a fragment. */
export type GrowBuilder = (spawner: Node, seed: JsonValue) => Flow;

/** A typed value's wire object `{kind, value}`. */
type TypedWire = ReturnType<TypedValue["toWire"]>;

/** Project a whole-value type while validating the closed contract sum. */
function nodeOutputType(node: Node): Type | null {
  return outputContractType(node.outputContract);
}

/**
 * @internal Canonicalize a live or replayed output through the same contract path: a partial
 * record's contract runs first, then `canonicalTyped` against `declaredType`.
 *
 * @throws TypeCheckError when the output violates the contract or isn't a yian value.
 */
export function canonicalOutputValue(
  output: unknown,
  contract: OutputContract | null,
  declaredType: Type | null,
): [TypedWire, TypedValue] {
  if (isExactly(contract, PartialRecordContract)) output = validateOutputContract(contract, output);
  return canonicalTyped(output, declaredType);
}

/**
 * Return the type a value committed to `node` is read through to restore its files.
 *
 * The node's output contract gives it (`outputContractFileType`); a node without one that commits
 * its input record reads through its typed parameters. The run record stores each file as its
 * JSON form; reading through this type gives a reader a `FileRef` at each position typed `file`,
 * without touching the record text, so live and replayed runs read the same value.
 *
 * @returns The reading type, or `null` when no position may hold a file.
 */
function fileReadingType(node: Node): Type | null {
  if (node.outputContract === null && node.commitsInputRecord) {
    return fileFieldsType(
      (node.params ?? []).flatMap((param) =>
        param.contract === null ? [] : [[param.name, param.contract.type] as const],
      ),
    );
  }
  return outputContractFileType(node.outputContract);
}

/**
 * @internal An outcome-owned value rejected before durability: it fails the node, not the run.
 *
 * It carries the original error's message; `original` is also its `cause`.
 */
export class NodeDataError extends Error {
  override name = "NodeDataError";
  /** The error the value check threw. */
  readonly original: unknown;
  /** The authored origin of the rejected value, if known. */
  readonly origin: OriginRef | null;

  /** Wrap `original`, keeping its message. */
  constructor(original: unknown, origin: OriginRef | null = null) {
    super(original instanceof Error ? original.message : String(original), { cause: original });
    this.original = original;
    this.origin = origin;
  }
}

/** Why a host delivery (a send, withdraw, complete, release, close, interrupt or cancel) was refused. */
export type DeliveryRefusal =
  | "unknown_inbox"
  | "not_started"
  | "ended"
  | "inbox_closed"
  | "invalid_value"
  | "key_reused"
  | "too_large"
  | "unknown_call"
  | "call_settled"
  | "not_host_call"
  | "not_held"
  | "unknown_send"
  | "settled";

/** A send, withdraw, complete, release, close, interrupt or cancel the run refuses; nothing was appended. */
export class DeliveryRefused extends YianRangeError {
  override name = "DeliveryRefused";
  /** Why the delivery was refused. */
  readonly reason: DeliveryRefusal;
  /** The call's state for `call_settled`; `null` otherwise. */
  readonly callState: CallStateKind | null;

  /** Hold `reason` and the message; `options.cause` becomes the error's cause. */
  constructor(
    reason: DeliveryRefusal,
    message: string,
    options: { callState?: CallStateKind | null; cause?: unknown } = {},
  ) {
    super(message, Object.hasOwn(options, "cause") ? { cause: options.cause } : {});
    this.reason = reason;
    this.callState = options.callState ?? null;
  }
}

/**
 * Refuse a delivery to a run that has ended (`ended`) or whose run start is incomplete
 * (`not_started`), in that order.
 */
function requireDeliverable(state: RunState): void {
  if (state.result !== null) throw new DeliveryRefused("ended", "the run has ended");
  if (!state.inputsCommitted) throw new DeliveryRefused("not_started", "the run hasn't started");
}

/** Require a dispatcher worker count: a non-negative safe integer. */
export function requireWorkerCount(numWorkers: number): void {
  if (!Number.isSafeInteger(numWorkers)) throw new YianTypeError("num_workers must be a non-negative integer");
  if (numWorkers < 0) throw new YianRangeError("num_workers must be a non-negative integer");
}

/** Mark one explicit live node-produced growth rejection. */
function raiseGrowthRejected(original: TypeError | RangeError): never {
  throw new GrowthRejected(original);
}

/**
 * Reverse lookups over the live graph that growth checks read instead of scanning.
 *
 * The first growth builds them from the live state. Each growth commit then keeps them current,
 * since growth is the only transition that changes the topology or growth ownership.
 */
export interface GrowthIndex {
  /** Live node id to the node ids it names through its wiring, `commitAs`, `originId` or skipped output target. */
  names: Map<string, readonly string[]>;
  /** Node id to the live nodes that name it, in node order; the inverse of `names`. */
  referrers: Map<string, Set<string>>;
  /** Owner id to the live nodes its accepted growth owns; the inverse of `RunState.growthOwner`. */
  grown: Map<string, Set<string>>;
}

/**
 * All mutable reducer-owned state for one private compiled graph.
 *
 * The supplied graph is already the caller's per-run copy and is adopted rather than copied
 * again. The caller must not mutate that graph's nodes, wiring, edges, boundaries or adjacency
 * directly after adoption; reducer transitions own later topology changes. Initialization starts
 * with no durable sequence applied; `prepareRunStarted` builds the first transition, which
 * installs the canonical pool, identity, configuration and the sole ready START node.
 */
export class RunState {
  /** The private static graph plus any later chronological expansion overlay. */
  flow: CompiledFlow;
  /**
   * The caller-supplied contract the terminal output is read through to restore its files,
   * typically the flow's inferred output contract. Not recorded; `null` returns the output as
   * stored.
   */
  resultContract: OutputContract | null;
  /** Canonical typed values visible to node evaluation. */
  pool: VariablePool;
  /** The disposition of every live node, initially all `UNKNOWN`. */
  nodeState: Map<string, NodeState>;
  /** The disposition of every live edge, initially all `UNKNOWN`. */
  edgeState: Map<string, NodeState>;
  /**
   * The number of `UNKNOWN` incoming edges of each live node that has any. Every commit that
   * settles, adds or retires an edge keeps it in step with `edgeState`, so a replay rebuilds it.
   */
  unknownIncoming = new Map<string, number>();
  /** The dispatcher-owned FIFO of nodes eligible to start. */
  ready: string[] = [];
  /** Durably started nodes without a durable outcome, in start order. */
  inFlight = new Set<string>();
  /** The original accepted start sequence of each unfinished invocation. */
  acceptedStarts = new Map<string, number>();
  /**
   * The number of accepted `NodeStarted` records of each unsettled node, counting starts before
   * and after a resume; a node's entry goes when its outcome is applied.
   */
  nodeStarts = new Map<string, number>();
  /**
   * The seq of each accepted `NodeStarted` record of each unsettled node, in start order; as many
   * as `nodeStarts` counts. A wake records no start. Appended in place, and gone with the node's
   * start count.
   */
  nodeStartSeqs = new Map<string, readonly number[]>();
  /**
   * The seq of each accepted `NodeWoken` record of each unsettled node, in wake order. Appended in
   * place, and gone with the node's start count; with `nodeStartSeqs` it orders the node's
   * evaluations against its steps.
   */
  nodeWakeSeqs = new Map<string, readonly number[]>();
  /**
   * The canonical steps each unsettled node recorded, in record order. They survive a resume and
   * go when the node's outcome is applied. The reducer appends to a node's list in place, so a
   * reader copies it to keep a snapshot.
   */
  nodeSteps = new Map<string, readonly JsonObject[]>();
  /** The seq of each step in `nodeSteps`, by node, index for index; appended in place like it. */
  nodeStepSeqs = new Map<string, readonly number[]>();
  /**
   * The number of accepted starts of each node that a later `RunResumed` retried with no
   * `RunStopped` covering them. Log history by node id: never decremented, and kept after the
   * node's outcome and after a prune.
   */
  crashedAttempts = new Map<string, number>();
  /** The sequence of the last `RunStopped` since the last `RunResumed`, or `null` when none. */
  lastStopSequence: number | null = null;
  /** The sequence of each `RunResumed`, in log order. */
  readonly resumeSequences: number[] = [];
  /** The derived terminal result, or `null` while the run is live. */
  result: RunSucceeded | RunFailed | RunCancelled | null = null;
  /** The inbox and call fold: the waiting set, registered calls, inboxes and records-only status facts. */
  readonly waits = new WaitsState();
  /** The run's background calls by handle, kept for the whole run. */
  readonly background = new BackgroundState();
  /** The model's arguments of each open background call, by handle, which a re-attach after a restart needs; a scan has none. */
  readonly reattach = new Map<string, Readonly<JsonObject>>();
  /** Each send's value by its seq, kept until its consumer settles. */
  readonly inboxEvents = new Map<number, TypedValue>();
  /** Who made each send whose call said, by its seq, kept as `inboxEvents` keeps its value. */
  readonly sendBy = new Map<number, Author>();
  /**
   * The seqs of the run's sends by inbox, then by sender (its `by` as the run log writes it, `null`
   * for none), oldest first, kept for the whole run: a withdraw checks the sends it names here.
   */
  readonly sends = new Map<string, Map<string | null, number[]>>();
  /** The seqs of the sends a withdraw took back, in seq order, kept for the whole run. */
  readonly withdrawnSeqs: number[] = [];
  /** Each keyed send by its key: its seq, inbox and run-log JSON value, kept for the whole run. */
  readonly sendKeys = new Map<string, SentKey>();
  /**
   * The first route-derived proof that the terminal output is unreachable, kept independently of
   * later frontier and topology changes.
   */
  terminalUnreachableFailure: Failure | null = null;
  /** Graph-growth nesting depth by live dynamic node id. */
  depth = new Map<string, number>();
  /**
   * Live dynamic node id to the live node whose accepted growth owns it. Pruning a node also
   * retires the nodes it owns, transitively, once it and all of them are settled. A self-pruning
   * LOOP driver's unsettled nodes move to its nearest surviving owner.
   */
  growthOwner = new Map<string, string>();
  /**
   * Live node ids a growth asked to prune while they or their grown nodes were unfinished; each
   * later growth retires those that have settled.
   */
  deferredPrune: ReadonlySet<string> = new Set();
  /**
   * Each AGENT flow call whose scope has grown, by call id: the scope's callsite
   * (`<agent>/<grant>#<k>`). Log history: kept after the call settles.
   */
  flowScopes = new Map<string, string>();
  /** Each AGENT flow call that failed, by call id: the failure its agent reads. Log history. */
  flowFailures = new Map<string, Failure>();
  /** Per-run wiring by node id, beginning with START's narrowed inputs. */
  wiringOverrides = new Map<string, JsonObject>();
  /** The durable identity once `RunStarted` is applied. */
  runId: string | null = null;
  /** The stable authored-flow digest restored from `RunStarted`. */
  flowFingerprint: string | null = null;
  /** The sequence expected for the next authoritative record. */
  nextSequence = 0;
  /** The active dispatcher worker count; zero selects serial execution. */
  numWorkers = 0;
  /**
   * Whether a host checks each agent tool call before it runs: set by `RunStarted.gated` or any
   * `RunResumed.gated`, and never cleared, so every later segment needs a hook too.
   */
  gated = false;
  /** The canonical caller-supplied START priming record, kept across START's commit. */
  input: JsonObject = {};
  /**
   * Whether the run start is complete: its last commit, the START inputs', is applied. Until then
   * only the run start's commits may follow `RunStarted`, and no node is ready.
   */
  inputsCommitted = false;
  /**
   * The output commit of each in-flight node that no success has accepted yet. The node's
   * `NodeSucceeded` applies it to the pool; a resume drops it, and the node writes a new one.
   */
  pendingCommits = new Map<string, PendingCommit>();
  /**
   * The messages commit of each in-flight node that no success has accepted yet, with its rebuilt
   * value. The node's `NodeSucceeded` applies it with its output; a resume drops it.
   */
  pendingMessages = new Map<string, PendingMessages>();
  /**
   * @internal The number of unadmitted `pendingCommits` that each node must stay in flight for:
   * a commit's spawner, or the node itself. `setPendingCommit` and `deletePendingCommit` keep it.
   */
  unadmittedCommits = new Map<string, number>();
  /**
   * @internal The nodes whose entries in `nodeState` or a per-node inventory (`inFlight`,
   * `acceptedStarts`, `nodeStarts`, `nodeStartSeqs`, `nodeWakeSeqs`, `nodeSteps`, `nodeStepSeqs`,
   * `pendingCommits`, `pendingMessages`, `crashedAttempts`) changed since a transition last
   * checked them. Each write adds its node, and the next transition checks those nodes before its
   * append (`requireTouchedInventories`).
   */
  readonly touched = new Set<string>();
  /**
   * The seq of the accepted `PoolCommitRecord` that last wrote each pool name: a store key, or
   * `system.<name>` for a system value. Set when a commit is applied, deleted with its pool entry,
   * so it holds exactly the pool's names and never grows past them.
   */
  producers = new Map<string, number>();
  /** Run-resolved agent configuration by stable static node path. */
  effectiveLlmByStaticPath: Record<string, JsonObject> = {};
  /**
   * The recorded agents whose configuration resolves only when they run, with the selection they
   * bind from (`RunStartedRecord.callTimeLlm`); `null` when there are none.
   */
  callTimeLlm: JsonObject | null = null;
  /** The skills `RunStarted` recorded, by name, which the request rebuild renders prompts with. */
  recordedSkills: Readonly<Record<string, RecordedSkill>> = {};
  /** The tool specs `RunStarted` recorded, by name, which the request rebuild sends. */
  recordedTools: Readonly<Record<string, RecordedTool>> = {};
  /** The tool groups `RunStarted` recorded, by name, which the request rebuild expands grants with. */
  recordedToolGroups: Readonly<Record<string, readonly string[]>> = {};
  /** The tools of the tool modules `RunStarted` recorded, by module key, which the request rebuild sends. */
  recordedToolModules: Readonly<Record<string, readonly RecordedTool[]>> = {};
  /**
   * The `yian.defaults` values `RunStarted` recorded, the built-in values overlaid with the
   * recorded ones; the reducer reads its limits here, never from the process.
   */
  runDefaults: Defaults = BUILTIN;
  /**
   * The node ids adopted before any runtime expansion. Safe pruning may retire only later
   * dynamic-overlay nodes.
   */
  initialStaticIds: ReadonlySet<string>;
  /**
   * Reverse lookups derived from the live graph, built by the first growth and kept current by
   * growth commits, so a growth looks up the nodes it affects instead of scanning every node.
   */
  growthIndex: GrowthIndex | null = null;

  /**
   * Adopt `flow` and seed empty reducer structures for its current topology.
   *
   * @param flow The caller's private per-run graph.
   * @param options.resultContract The contract the terminal output is read through to restore
   *   its files; `null` (the default) returns the output as stored.
   * @throws TypeError when `flow` isn't a `CompiledFlow`.
   */
  constructor(flow: CompiledFlow, options: { resultContract?: OutputContract | null } = {}) {
    if (!(flow instanceof CompiledFlow)) throw new YianTypeError("RunState expects a CompiledFlow");
    this.flow = flow;
    this.resultContract = options.resultContract ?? null;
    this.pool = new VariablePool(flow.startId);
    this.nodeState = new Map([...flow.nodes.keys()].map((id) => [id, NodeState.UNKNOWN]));
    this.edgeState = new Map(flow.edges.map((edge) => [edge.id, NodeState.UNKNOWN]));
    for (const edge of flow.edges) addUnknownIncoming(this, edge.to);
    this.initialStaticIds = new Set(flow.nodes.keys());
  }
}

/**
 * A commit waiting for the success that accepts it, kept under that node's id: a node's own output
 * commit, or an expansion's commit for a child START (kept under the child START's id).
 */
export interface PendingCommit {
  /** The seq of the `PoolCommitRecord`. */
  readonly seq: number;
  /** The pool key the value is written under. */
  readonly key: string;
  /**
   * The value's canonical typed wire text; `null` for a derived or take commit until the success
   * that accepts it (for an expansion commit, its spawner's `NodeExpanded`) rebuilds the value.
   */
  readonly valueJson: string | null;
  /** A derived commit's sources (`PoolCommitRecord.from`), else `null`. */
  readonly from: ReadonlyMap<string, number> | null;
  /** A take commit's inbox and consumed sends (`PoolCommitRecord.take`), else `null`. */
  readonly take: TakeCommit | null;
  /** The spawner whose expansion wrote this commit for a child START, else `null`. */
  readonly spawner: string | null;
  /**
   * Whether the spawner's `NodeExpanded` admitted this expansion commit; until then the child START
   * doesn't exist yet, and a resume drops the commit with its spawner's retry.
   */
  readonly admitted: boolean;
}

/** A messages commit waiting for its node's success, kept under the node's id. */
export interface PendingMessages {
  /** The seq of the messages `PoolCommitRecord`. */
  readonly seq: number;
  /** The pool key the messages are written under, `messagesKey(<node>)`. */
  readonly key: string;
  /** The rebuilt `list(Message)` value's canonical typed wire text. */
  readonly valueJson: string;
}

/**
 * Read a reference's root in `pool` (`VariablePool.readRoot`) for a derived node's binding, whose
 * commit names the accepted `PoolCommitRecord` (`producers`) that wrote each name it read
 * (`referenceRoot`); a system value's is its run-start commit.
 *
 * @throws RangeError when a name the pool holds has no entry in `producers`, which always names
 *   every pool name.
 */
export function resolveFromPool(
  names: readonly string[],
  pool: VariablePool,
  producers: ReadonlyMap<string, number>,
): RootValue {
  const read = pool.readRoot(names);
  if (!read.present) return read;
  const { name } = referenceRoot(names, pool.startId, (held) => pool.store.has(held));
  if (!producers.has(name!)) {
    throw new YianRangeError(`pool name ${reprText(name!)} has no pool_commit in the producer index`);
  }
  return read;
}

/**
 * Return the resolver the reducer rebuilds derived values with: the typed value pool name `name`
 * holds now, which the commit at `seq` wrote.
 *
 * Sound because records apply in log order: when a derived commit is accepted, the pool holds
 * exactly what its binding read.
 *
 * @throws RangeError (from the resolver) when `seq` isn't the seq of the `pool_commit` that last
 *   wrote `name`: the log and the flow disagree.
 */
export function poolResolver(state: RunState): (name: string, seq: number) => TypedValue {
  return (name, seq) => {
    const producer = state.producers.get(name);
    if (producer !== seq) {
      throw new YianRangeError(
        `from names ${reprText(name)} at seq ${seq}, but its pool_commit is ${producer === undefined ? "(none)" : `seq ${producer}`}`,
      );
    }
    const value = name.startsWith(SYSTEM_PREFIX) ? state.pool.system.get(name.slice(SYSTEM_PREFIX.length)) : state.pool.store.get(name);
    // The producer index names exactly the pool's names.
    if (value === undefined) throw new YianRangeError(`pool name ${reprText(name)} has no value`);
    return value;
  };
}

/**
 * Rebuild `nodeId`'s derived outcome from `from` (`rebuildDerived`), reading the pool through the
 * producer index as its binding read it.
 *
 * With `from` `null` (an expansion that wrote no commits) it binds from the whole pool.
 *
 * @throws as `rebuildDerived`.
 */
function rebuildDerivedRecord(state: RunState, nodeId: string, from: ReadonlyMap<string, number> | null): Output | Grow {
  const node = state.flow.nodes.get(nodeId)!;
  const wiring = state.wiringOverrides.get(nodeId) ?? null;
  return rebuildDerived(node, state.flow, from ?? state.producers, poolResolver(state), wiring);
}

/**
 * Rebuild the value of `nodeId`'s derived commit under `key` from its `from`, reading the pool
 * through the producer index (`poolResolver`), as its binding read it when the commit was accepted.
 *
 * @returns The canonical typed wire text of the value.
 * @throws RangeError when a `from` seq isn't its name's producer, or the node rebuilds to a growth
 *   or under another key; a `BindingError` when its binding no longer evaluates.
 */
export function rebuildCommit(
  state: RunState,
  nodeId: string,
  key: string,
  from: ReadonlyMap<string, number>,
): string {
  const node = state.flow.nodes.get(nodeId)!;
  const outcome = rebuildDerivedRecord(state, nodeId, from);
  if (!(outcome instanceof Output)) {
    throw new YianRangeError(`the derived commit of ${reprText(nodeId)} rebuilds to a growth, not a value`);
  }
  const target = outcome.commitAs ?? node.commitAs ?? nodeId;
  if (target !== key) {
    throw new YianRangeError(`the derived commit of ${reprText(nodeId)} is under ${reprText(key)}, but rebuilds under ${reprText(target)}`);
  }
  return committedText(state, key, outcome.value);
}

/**
 * The canonical typed wire text `value` commits as under `key`, read through its target's
 * contract as a node's commit is.
 *
 * @throws as `canonicalOutputValue` when the target refuses the value.
 */
function committedText(state: RunState, key: string, value: unknown): string {
  const target = state.flow.nodes.get(key)!;
  return logJson(canonicalOutputValue(value, target.outputContract, nodeOutputType(target))[0]);
}

/**
 * Rebuild spawner `spawnerId`'s growth from its expansion commits' `from` (see
 * `rebuildCommit`): its canonical seed, the builder's independent copy of it (as a live growth
 * builds from), and sorted prune ids.
 *
 * With `from` `null` (every child START of the expansion fails to bind, so it wrote no commit),
 * the spawner binds from the whole pool. That is sound for the same reason the commits are: the
 * growth's record applies right after its spawner's evaluation, so the pool holds exactly what the
 * binding read; the topology digest still pins the fragment the seed builds.
 *
 * @throws RangeError when a `from` seq isn't its name's producer, or the spawner rebuilds to a
 *   value; a `BindingError` when its binding no longer evaluates.
 */
export function rebuildGrowth(
  state: RunState,
  spawnerId: string,
  from: ReadonlyMap<string, number> | null,
): { seed: JsonValue; builderSeed: JsonValue; pruneIds: readonly string[] } {
  const outcome = rebuildDerivedRecord(state, spawnerId, from);
  if (!(outcome instanceof Grow)) throw new YianRangeError(`spawner ${reprText(spawnerId)} rebuilds to a value, not a growth`);
  const [seed, builderSeed] = canonicalSeed(outcome.seed);
  return { seed, builderSeed, pruneIds: [...outcome.prune].sort(compareCodeUnits) };
}

/**
 * The values a prepared record accepts, for a reader folding a log (`foldRunLog`), each with the
 * seq of the commit that holds it: a run-start commit's or a send's own value; for a success, its
 * commit's value (rebuilt for a derived or take commit), then its messages commit's value (rebuilt
 * from the node's steps) when it accepts one; none for any other record.
 */
export function acceptedCommits(prepared: PreparedTransition): readonly { seq: number; value: TypedValue }[] {
  const plan = prepared._plan;
  // A run-start commit and a send always hold their values, and apply at once.
  if (plan.kind === "commit" && (plan.commitKind === "initial" || plan.commitKind === "send")) {
    let value = decodeTyped(plan.valueJson!);
    if (plan.commitKind === "initial" && plan.key === plan.startId) {
      value = startInputsRead(plan.originatingFlow, value);
    }
    return [{ seq: prepared.expectedSequence, value }];
  }
  if (plan.kind !== "success") return [];
  const seq = (prepared.record as NodeSucceededRecord).commit;
  const accepted = [{ seq, value: normalizeTypedFiles(plan.files, decodeTyped(plan.delta.valueJson)) }];
  const messages = plan.delta.messages;
  if (messages !== null) {
    accepted.push({ seq: messages.seq, value: normalizeTypedFiles(newMessagesType(), decodeTyped(messages.valueJson)) });
  }
  return accepted;
}

/**
 * Return the START inputs `value`, as the run log holds it, with each memory input's recorded form
 * read back as a `MemoryRef`, which a node then reads as it was bound. It is the one place a run
 * reads a memory value from its own log; a memory input's value came from the runner, and no other
 * key is read this way.
 */
function startInputsRead(flow: CompiledFlow, value: TypedValue): TypedValue {
  const params = flow.nodes.get(flow.startId)?.params ?? [];
  const memories = params.filter((param) => isMemoryType(param.contract?.type));
  if (memories.length === 0) return value;
  const fields = new Map(memories.map((param) => [param.name, param.contract!.type] as const));
  return normalizeTypedFiles(new Type({ kind: ValueKind.OBJECT, fields, required: new Set() }), value);
}

/**
 * Whether `nodeId`'s own commit is derived and holds `from`: its node is `derived` and is neither
 * the top-level START nor END, whose commits keep their values.
 */
export function isDerivedCommit(state: RunState, nodeId: string): boolean {
  return state.flow.nodes.get(nodeId)?.derived === true && nodeId !== state.flow.startId && nodeId !== state.flow.endId;
}

/**
 * Require a child START's evaluated `output` to equal the expansion commit its success names.
 *
 * @throws RangeError naming the node and the commit's seq when they differ.
 */
export function requireExpansionOutput(state: RunState, nodeId: string, output: unknown): void {
  const pending = state.pendingCommits.get(nodeId);
  if (pending === undefined || !pending.admitted) throw new YianRangeError(`node ${reprText(nodeId)} has no expansion commit`);
  requireEvaluated(state, `child START ${reprText(nodeId)}`, pending, pending.valueJson!, output);
}

/**
 * Require `output`, the value a node evaluated to, to commit as `valueJson`, the value `pending`
 * holds or rebuilds to.
 *
 * @throws RangeError naming the node (`what`) and the commit's seq when they differ.
 */
function requireEvaluated(state: RunState, what: string, pending: PendingCommit, valueJson: string, output: unknown): void {
  if (committedText(state, pending.key, output) !== valueJson) {
    throw new YianRangeError(`${what} evaluated to another value than its commit at seq ${pending.seq} holds`);
  }
}

/**
 * The fully resolved configuration `prepareRunStarted` builds the first authoritative record from.
 * The run's inputs and system values follow it as commits (`prepareInitialCommit`).
 */
export interface RunStartData {
  /** The non-empty identity the state and the enclosing log share. */
  runId: string;
  /** The authored flow's SHA-256 identity, 64 lowercase hex digits. */
  flowFingerprint: string;
  /** START's narrowed per-run wiring. */
  startWiringOverride: Readonly<Record<string, unknown>>;
  /** The complete resolved agent configuration by stable static path. */
  effectiveLlmByStaticPath: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  /** The exact non-negative dispatcher worker count. */
  numWorkers: number;
  /**
   * The `yian.defaults` values that differ from the built-in ones, by entry name; empty (the
   * default) means the run uses the built-in values.
   */
  defaults?: Readonly<Record<string, bigint>>;
  /**
   * The agents whose configuration resolves only when they run, as `RunStartedRecord.callTimeLlm`;
   * `null` (the default) when there are none.
   */
  callTimeLlm?: Readonly<Record<string, unknown>> | null;
  /** The flow files the run compiled; `null` (the default) for a flow built in code. */
  flow?: FlowSource | null;
  /** Each skill an AGENT grants, by name; defaults to `{}`. */
  skills?: Readonly<Record<string, RecordedSkill>>;
  /** Each tool an AGENT grants, groups expanded, by name; defaults to `{}`. */
  tools?: Readonly<Record<string, RecordedTool>>;
  /** Each tool group an AGENT grants, by name: its tools' names; defaults to `{}`. */
  toolGroups?: Readonly<Record<string, readonly string[]>>;
  /** The tools of each tool module an AGENT grants, by module key; defaults to `{}`. */
  toolModules?: Readonly<Record<string, readonly RecordedTool[]>>;
  /** The yian version that starts the run; defaults to this one's. */
  yianVersion?: string;
  /** Whether the host checks each agent tool call before it runs; defaults to `false`. */
  gated?: boolean;
}

/**
 * The authority every plan carries: the exact state and flow it was prepared against, the
 * canonical envelope text and the boundary nodes.
 */
interface PlanAnchors {
  readonly originatingState: RunState;
  readonly originatingFlow: CompiledFlow;
  readonly envelopeJson: string;
  readonly startId: string;
  readonly startNode: Node;
  readonly endId: string;
  readonly endNode: Node | null;
}

/** One initialization: the anchors alone, since the envelope text holds every payload. */
interface RunStartedPlan extends PlanAnchors {
  readonly kind: "runStarted";
}

/** Dispatching one ready head. */
interface NodeStartedDelta {
  readonly kind: "started";
  readonly nodeId: string;
}

/** Restoring one retry frontier. */
interface RunResumedDelta {
  readonly kind: "resumed";
  readonly retryNodeIds: readonly string[];
  readonly numWorkers: number;
  readonly closedCalls: readonly string[];
  readonly gated: boolean;
}

/**
 * Appending one canonical step to an in-flight node's steps; `closedCalls` is the host call a
 * `pending` step registers already closed, on a node holding a pending interrupt.
 */
interface NodeStepDelta {
  readonly kind: "step";
  readonly nodeId: string;
  readonly step: Readonly<JsonObject>;
  readonly closedCalls: readonly string[];
}

/** Recording a stop over the in-flight nodes; it changes nothing but the sequence. */
interface RunStoppedDelta {
  readonly kind: "stopped";
  readonly nodeIds: readonly string[];
}

/** Moving an in-flight node to the waiting set. */
interface NodeWaitingDelta {
  readonly kind: "waiting";
  readonly nodeId: string;
}

/** Moving a waiting node back in flight; `closedCalls` are the timed-out host calls it closes. */
interface NodeWokenDelta {
  readonly kind: "woken";
  readonly nodeId: string;
  readonly closedCalls: readonly string[];
}

/** Recording that every unsettled node waits; it changes nothing but the sequence. */
interface RunWaitingDelta {
  readonly kind: "runWaiting";
  readonly nodeIds: readonly string[];
}

/** Closing an inbox; the waits fold applies it. */
interface InboxClosedDelta {
  readonly kind: "inboxClosed";
  readonly inbox: string;
}

/** Withdrawing unread sends from an inbox; the waits fold applies it, and the commit drops their values. */
interface InboxWithdrawnDelta {
  readonly kind: "withdrawn";
  readonly inbox: string;
  readonly events: readonly number[];
}

/** Settling a background call no note goes out for; the background fold applies it. */
interface BackgroundSettledDelta {
  readonly kind: "backgroundSettled";
  readonly handle: string;
}

/** Cancelling background calls; the background fold applies it. */
interface BackgroundCancelledDelta {
  readonly kind: "backgroundCancelled";
  readonly handles: readonly string[];
}

/** A restart's re-attach of a background call; the background fold applies it. */
interface BackgroundAttachedDelta {
  readonly kind: "backgroundAttached";
  readonly handle: string;
}

/** Interrupting steer-inbox readers; the waits fold applies it. `closedCalls` are the host calls it closes. */
interface InterruptedDelta {
  readonly kind: "interrupted";
  readonly nodeIds: readonly string[];
  readonly closedCalls: readonly string[];
  /** The scopes of the interrupted nodes' open flow calls, which end with it. */
  readonly scopes: readonly string[];
}

/**
 * What a pool commit is: a run-start commit (`initial`), which applies at once; a node's own output
 * commit (`node`), which waits for its success; a spawner's commit for a child START (`expansion`),
 * which waits under the START's key; a send to a START inbox (`send`), which applies at once to the
 * inbox store; or a node's messages commit (`messages`), which waits for its success.
 */
type CommitKind = "initial" | "node" | "expansion" | "send" | "messages";

/** One pool commit; `valueJson` is the value's canonical typed wire text. */
interface CommitPlan extends PlanAnchors {
  readonly kind: "commit";
  readonly nodeId: string;
  readonly key: string;
  /** The value's canonical typed wire text, or `null` for a derived or take commit. */
  readonly valueJson: string | null;
  readonly from: ReadonlyMap<string, number> | null;
  readonly take: TakeCommit | null;
  readonly commitKind: CommitKind;
  /** A messages commit's rebuilt value, as canonical typed wire text; `null` for any other commit. */
  readonly messagesJson: string | null;
}

/** One dispatch, resume, step, stop, wait, wake, run wait, inbox close, withdraw or interrupt. */
interface FrontierPlan extends PlanAnchors {
  readonly kind: "frontier";
  readonly delta:
    | NodeStartedDelta
    | RunResumedDelta
    | NodeStepDelta
    | RunStoppedDelta
    | NodeWaitingDelta
    | NodeWokenDelta
    | RunWaitingDelta
    | InboxClosedDelta
    | InboxWithdrawnDelta
    | InterruptedDelta
    | BackgroundSettledDelta
    | BackgroundCancelledDelta
    | BackgroundAttachedDelta;
}

/** The touched coordinates of one successful output commit. */
interface SuccessDelta {
  readonly nodeId: string;
  readonly commitTarget: string;
  readonly valueJson: string;
  readonly outgoingEdgeIds: readonly string[];
  /** The head of each of `outgoingEdgeIds`, in the same order. */
  readonly edgeHeads: readonly string[];
  readonly newlyReadyIds: readonly string[];
  readonly observerCommitAs: string | null;
  /** Whether the node honored an interrupt (its `interrupted` step) before this success. */
  readonly interrupted: boolean;
  /** The sends a take commit consumed, whose values leave the inbox store. */
  readonly consumedEvents: readonly number[];
  /** The node's messages commit this success also accepts, or `null`. */
  readonly messages: PendingMessages | null;
}

/**
 * The derived terminal attached to one causal outcome. `outputJson` is canonical typed log text
 * for success and `null` for failure; `succeeded` tells a typed null output from failure;
 * `failure` is the one source-neutral authority for an unreachable terminal. `files` is the type
 * the output is read through to restore its files, from `RunState.resultContract`.
 */
interface TerminalDelta {
  readonly succeeded: boolean;
  readonly outputJson: string | null;
  readonly failure: Failure | null;
  readonly files: Type | null;
}

/** One successful output; `files` is the type its commit target reads it through. */
interface SuccessPlan extends PlanAnchors {
  readonly kind: "success";
  readonly delta: SuccessDelta;
  readonly terminal: TerminalDelta | null;
  readonly files: Type | null;
}

/** The ordered operations of one route and its skip closure. */
interface RouteDelta {
  readonly nodeId: string;
  readonly handle: string;
  readonly edgeUpdates: readonly (readonly [string, NodeState])[];
  /** The head of each of `edgeUpdates`, in the same order. */
  readonly edgeHeads: readonly string[];
  readonly skippedNodeIds: readonly string[];
  readonly newlyReadyIds: readonly string[];
  readonly terminalUnreachableFailure: Failure | null;
}

/** One route. */
interface RoutePlan extends PlanAnchors {
  readonly kind: "route";
  readonly delta: RouteDelta;
  readonly terminal: TerminalDelta | null;
}

/** One canonical failure; `closedCalls` are the open host calls it closes. */
interface FailurePlan extends PlanAnchors {
  readonly kind: "failure";
  readonly failure: Failure;
  readonly closedCalls: readonly string[];
}

/**
 * A failure a flow call takes: `failure` fails call `callId`, and scope `scope` ends (`retires`,
 * unless the failure is of the agent whose scope couldn't grow). `closedCalls` are the scope's
 * host calls it closes.
 */
interface FlowFailurePlan extends PlanAnchors {
  readonly kind: "flowFailure";
  readonly failure: Failure;
  readonly callId: string;
  readonly scope: string;
  readonly retires: boolean;
  readonly closedCalls: readonly string[];
}

/**
 * A run ending with no completing node: a cancel, or a failure at quiescence with nodes waiting
 * (`failure` set). `closedCalls` are the open host calls it closes.
 */
interface EndingPlan extends PlanAnchors {
  readonly kind: "ending";
  readonly failure: Failure | null;
  readonly closedCalls: readonly string[];
}

/** The scalar authority of one flat deterministic expansion. */
interface GrowthDelta {
  readonly spawnerId: string;
  /** The AGENT flow call this growth is the scope of; `null` for a spawner's expansion. */
  readonly callId: string | null;
  /** The spawner's expansion commits, admitted: each now waits on its child START's success. */
  readonly admitted: readonly PendingCommit[];
  readonly pruneIds: readonly string[];
  readonly retiredIds: readonly string[];
  readonly topologyDigest: string;
  readonly fragmentStartId: string;
  readonly fragmentEndId: string;
  readonly newNodeIds: readonly string[];
  readonly newEdgeIds: readonly string[];
  readonly derivedDepth: number | null;
}

/**
 * A detached topology change: the fragment to add and what retires with it. Commit applies it in
 * place, so a growth costs the fragment plus its prunes rather than a copy of every container.
 */
interface GrowthTopology {
  readonly nodes: readonly (readonly [string, Node])[];
  readonly edges: readonly Edge[];
  readonly wiring: readonly (readonly [string, ReadonlyMap<string, Binding>])[];
  readonly retiredEdges: readonly Edge[];
  readonly depth: readonly (readonly [string, number])[];
  readonly growthOwner: readonly (readonly [string, string | null])[];
  readonly deferredPrune: ReadonlySet<string>;
  readonly names: readonly (readonly [string, readonly string[]])[];
}

/** One fully materialized expansion. */
interface GrowthPlan extends PlanAnchors {
  readonly kind: "growth";
  /** The canonical seed, live or rebuilt; the record holds none. */
  readonly seed: JsonValue;
  readonly delta: GrowthDelta;
  readonly topology: GrowthTopology;
}

/** Every plan kind a `PreparedTransition` carries. */
type PreparedPlan =
  | RunStartedPlan
  | CommitPlan
  | FrontierPlan
  | SuccessPlan
  | RoutePlan
  | FailurePlan
  | FlowFailurePlan
  | EndingPlan
  | GrowthPlan;

/** A keyed send as the run keeps it, to answer a repeat of it. */
export interface SentKey {
  readonly seq: number;
  readonly inbox: string;
  /** The send's typed wire, as the run log writes it. */
  readonly value: string;
  /** Who made the send, as the run log writes it; `null` when its call said no one. */
  readonly by: string | null;
  /** The sha256 of the background call's part the send held, as the run log writes it; `null` for none. */
  readonly background: string | null;
}

/** A send that repeats a keyed send the run holds: it appends nothing, and its seq is that send's. */
export interface RepeatedSend {
  readonly repeatOf: number;
}

/**
 * One canonical record plus its already validated total state-change plan. Frozen.
 *
 * `_plan` is internal: callers may inspect the durable record and the expected authority
 * coordinates, but the reducer's plan isn't a construction surface. The observers are returned
 * only after append and apply both succeed.
 */
export class PreparedTransition {
  /** The canonical record the log will retain. */
  readonly record: RunRecord;
  /** The run id the state and the log must have. */
  readonly expectedRunId: string;
  /** The sequence the state and the log must expect next. */
  readonly expectedSequence: number;
  /** @internal The frozen plan `commitPrepared` checks and applies. */
  readonly _plan: PreparedPlan;
  /** The events the transition publishes once committed. */
  readonly observers: readonly RunEvent[];

  /** Hold the fields as given, with a frozen copy of `observers`. */
  constructor(
    record: RunRecord,
    expectedRunId: string,
    expectedSequence: number,
    plan: PreparedPlan,
    observers: readonly RunEvent[],
  ) {
    this.record = record;
    this.expectedRunId = expectedRunId;
    this.expectedSequence = expectedSequence;
    this._plan = plan;
    this.observers = Object.freeze([...observers]);
    Object.freeze(this);
  }
}

/**
 * @internal The read-only historical authority presented to the live commit reducer.
 *
 * The cursor owns canonical envelope texts and the envelopes decoded from them. Its `append`
 * advances only when the reducer's exact next envelope matches that text; it never writes to or
 * closes the log the prefix came from.
 */
export class HistoricalLogCursor implements RunLog {
  /** The sole historical run id this cursor accepts. */
  readonly runId: string;
  /** Always `null`: the cursor borrows already-read authority. */
  readonly path = null;
  readonly #envelopeJsons: readonly string[];
  readonly #envelopes: readonly RecordEnvelope[];
  readonly #consumed: RecordEnvelope[] = [];

  /**
   * Adopt one validated non-empty canonical prefix at sequence zero: its texts, and the envelope
   * each decodes to.
   */
  constructor(envelopeJsons: readonly string[], envelopes: readonly RecordEnvelope[]) {
    this.#envelopeJsons = envelopeJsons;
    this.#envelopes = envelopes;
    this.runId = envelopes[0]!.runId;
  }

  /** The sequence of the historical envelope the next reducer commit must match. */
  get nextSequence(): number {
    return this.#consumed.length;
  }

  /** Iterate the envelopes consumed so far. */
  [Symbol.iterator](): Iterator<RecordEnvelope> {
    return this.records()[Symbol.iterator]();
  }

  /** Return the envelopes consumed so far, as a fresh frozen array. */
  records(): readonly RecordEnvelope[] {
    return Object.freeze([...this.#consumed]);
  }

  /**
   * Match and consume one historical envelope without writing it again.
   *
   * @throws RangeError when the prefix is exhausted, or `record` isn't the next historical record.
   */
  append(record: RunRecord): RecordEnvelope {
    const sequence = this.nextSequence;
    if (sequence >= this.#envelopeJsons.length) {
      throw new YianRangeError("replay attempted to append beyond the historical prefix");
    }
    const expected = this.#envelopeJsons[sequence]!;
    const envelope = this.#envelopes[sequence]!;
    // The historical time is kept: replay compares records, not when they were appended.
    const candidate = encodeRecord(new RecordEnvelope(envelope.schema, this.runId, sequence, record, envelope.at));
    if (candidate !== expected) throw new YianRangeError("prepared transition does not match the historical run record");
    this.#consumed.push(envelope);
    return envelope;
  }

  /** Do nothing: the cursor owns no resource. */
  close(): void {}

  /** Do nothing: the cursor owns no resource. */
  [Symbol.dispose](): void {}
}

/**
 * Prepare canonical initialization without mutating `state`. The run start then commits the
 * system values and the START inputs (`prepareInitialCommit`); no node is ready before.
 *
 * @param state A pristine state whose private graph holds its synthesized START node.
 * @param data The identity, configuration and worker count of the run.
 * @returns The canonical `RunStartedRecord`, its frozen total plan and its observer.
 * @throws TypeError when `state` isn't exactly a `RunState`, or the worker count isn't a safe
 *   integer.
 * @throws RangeError when the state isn't pristine, START is missing, or a field breaks the
 *   public run-record wire contract.
 */
export function prepareRunStarted(state: RunState, data: RunStartData): PreparedTransition {
  if (!isExactly(state, RunState)) throw new YianTypeError("prepareRunStarted expects a RunState");
  requirePristine(state);
  const startId = state.flow.startId;
  if (!state.flow.nodes.has(startId)) throw new YianRangeError(`flow START node ${reprText(startId)} is missing`);
  requireWorkerCount(data.numWorkers);

  const candidate = new RunStartedRecord({
    flowFingerprint: data.flowFingerprint,
    startWiringOverride: data.startWiringOverride,
    effectiveLlmByStaticPath: data.effectiveLlmByStaticPath,
    numWorkers: data.numWorkers,
    defaults: data.defaults ?? {},
    callTimeLlm: data.callTimeLlm ?? null,
    flow: data.flow ?? null,
    skills: data.skills ?? {},
    tools: data.tools ?? {},
    toolGroups: data.toolGroups ?? {},
    toolModules: data.toolModules ?? {},
    yianVersion: data.yianVersion,
    gated: data.gated ?? false,
  });
  const { envelopeJson, envelope, canonical } = canonicalEnvelope(state, candidate, [RunStartedRecord], "run-start", data.runId);
  const plan: RunStartedPlan = Object.freeze({ kind: "runStarted", ...planAnchors(state, envelopeJson) });
  return new PreparedTransition(canonical, envelope.runId, envelope.seq, plan, [new RunStarted()]);
}

/**
 * Prepare moving the exact ready-head node into ordered in-flight work.
 *
 * @param state An initialized nonterminal state whose ready head is being dispatched.
 * @param nodeId The exact non-empty id at the head of `state.ready`.
 * @returns The canonical `NodeStartedRecord` and a detached append-before-apply plan.
 * @throws TypeError when `state` or `nodeId` has the wrong type.
 * @throws RangeError when the state is uninitialized or terminal, or doesn't expose `nodeId` as
 *   one unknown, non-in-flight ready head.
 */
export function prepareNodeStarted(state: RunState, nodeId: string): PreparedTransition {
  if (!isExactly(state, RunState)) throw new YianTypeError("prepareNodeStarted expects a RunState");
  if (typeof nodeId !== "string") throw new YianTypeError("node_id must be a string");
  return prepareRecord(state, new NodeStartedRecord(nodeId));
}

/**
 * Prepare appending one step an in-flight node recorded while it runs, numbered as the node's
 * next step (`n`, counting the steps of its earlier starts).
 *
 * @param state An initialized nonterminal state in which `nodeId` is in flight.
 * @param nodeId The exact id of the in-flight node recording the step.
 * @param step A JSON object with a string `kind`, at any depth; only the node gives it meaning.
 * @param by Who made the host call that writes the step, recorded beside it; `null` for none.
 * @returns The canonical `NodeStepRecord` and a detached append-before-apply plan, with no
 *   observers.
 * @throws TypeError when `state`, `nodeId`, `step` or `by` has the wrong type, or `step` has no
 *   kind.
 * @throws RangeError when the state is uninitialized or terminal, or `nodeId` isn't in flight.
 * @throws TypeCheckError when `step` isn't a JSON value.
 */
export function prepareNodeStep(state: RunState, nodeId: string, step: unknown, by: Author | null = null): PreparedTransition {
  if (!isExactly(state, RunState)) throw new YianTypeError("prepareNodeStep expects a RunState");
  if (typeof nodeId !== "string") throw new YianTypeError("node_id must be a string");
  if (!isRecord(step)) throw new YianTypeError("node step must be a JSON object");
  // No nesting limit: a step is node detail, not a yian value, and an AGENT's model call step holds
  // a reply whose tool call arguments may themselves sit at the limit.
  // Steps outlive a resume, so `n` keeps counting across the node's starts.
  const n = (state.nodeSteps.get(nodeId)?.length ?? 0) + 1;
  return prepareRecord(state, new NodeStepRecord(nodeId, n, step, { by }));
}

/**
 * Prepare one commit of the run start: a system value (`key` `system.<name>`) or, last, the START
 * inputs (`key` the START's id). It applies at once, and the START inputs' commit makes START
 * ready.
 *
 * @param state An initialized state whose run start is incomplete.
 * @param key `system.<name>`, or the START's id.
 * @param value The value; the START inputs must be a record.
 * @returns The canonical `PoolCommitRecord`, which names the START, and its plan, with no
 *   observers.
 * @throws TypeError when `state` or `key` has the wrong type.
 * @throws RangeError when the run start is complete, `key` is neither form, the system value is
 *   already committed, `system.run_id` isn't the run id, or the START inputs aren't a record or
 *   come before `system.run_id`.
 * @throws TypeCheckError when `value` isn't a yian value.
 */
export function prepareInitialCommit(state: RunState, key: string, value: unknown): PreparedTransition {
  if (!isExactly(state, RunState)) throw new YianTypeError("prepareInitialCommit expects a RunState");
  if (typeof key !== "string") throw new YianTypeError("key must be a string");
  const [wire] = canonicalTyped(value, null);
  return prepareRecord(state, new PoolCommitRecord(state.flow.startId, key, wire));
}

/** The levels a take's output adds around an event it read: its record and its `events` list. */
const TAKE_ENVELOPE_LEVELS = 2;

/**
 * Prepare a host's send of `event` to the top-level inbox `inbox`: a commit by the START under
 * `<START>.<inbox>`, applied at once to the inbox store, never to the pool.
 *
 * With `key`, the send is recorded with it, and a later send with the same key, inbox, value, `by`
 * and `background` is its repeat: it appends nothing and gives the first send's seq, even once the
 * inbox is closed.
 *
 * @param state The run's state.
 * @param inbox The name of one of the START's `Inbox(T)` params.
 * @param event The host value, taken as `fromHost` takes it (a whole number is an int), then
 *   checked against `T`.
 * @param key The send's idempotency key, or `null` for none.
 * @param by Who makes the send, recorded with it; `null` for none.
 * @param background The background call a keyed send speaks for (its owner's), recorded with it;
 *   an end note settles the call. `null` for none.
 * @returns The canonical `PoolCommitRecord` and its plan, with no observers; or, for a repeat of a
 *   keyed send, that send's seq.
 * @throws TypeError when `state` or `inbox` has the wrong type, `key` isn't a string or null, `by`
 *   isn't an author or null, or `background` isn't an object or null.
 * @throws RangeError when a field of `by` is empty, or `background` is no `BackgroundSend` or
 *   comes without `key`.
 * @throws DeliveryRefused, in this order: `ended` once the run has a terminal result;
 *   `not_started` before its run start is complete; `unknown_inbox` when the START declares no
 *   such inbox; `inbox_closed` once it is closed (unless `key` repeats a send); `invalid_value`
 *   when `event` isn't a host value, nests deeper than two levels under the run's
 *   `MAX_VALUE_NESTING` (a take reads it inside `{events: [...]}`), or fails `T` (the
 *   `TypeCheckError` is the cause); for `background`, `unknown_call` when no call of the inbox
 *   has its handle, `settled` once that call settled, and `too_large` when its result is over the
 *   run's `MAX_EVENT_BYTES`; `key_reused` when an earlier send holds `key` with another inbox,
 *   value, `by` or `background`; `too_large` when its run-log JSON is over the run's
 *   `MAX_EVENT_BYTES`.
 */
export function prepareSend(state: RunState, inbox: string, event: unknown): PreparedTransition;
export function prepareSend(
  state: RunState,
  inbox: string,
  event: unknown,
  key: string | null,
  by?: Author | null,
  background?: BackgroundSend | null,
): PreparedTransition | RepeatedSend;
export function prepareSend(
  state: RunState,
  inbox: string,
  event: unknown,
  key: string | null = null,
  by: Author | null = null,
  background: BackgroundSend | null = null,
): PreparedTransition | RepeatedSend {
  if (!isExactly(state, RunState)) throw new YianTypeError("prepareSend expects a RunState");
  if (typeof inbox !== "string") throw new YianTypeError("inbox must be a string");
  if (key !== null && typeof key !== "string") throw new YianTypeError("a send's key must be a string or null");
  const sender = validatedBy(by, "a send's by");
  requireDeliverable(state);
  const element = requireDeclaredInbox(state, inbox);
  const sent = key === null ? undefined : state.sendKeys.get(key);
  if (sent === undefined && state.waits.inboxes.get(inbox)?.closed === true) {
    throw new DeliveryRefused("inbox_closed", `inbox ${reprText(inbox)} is closed`);
  }
  let value: Value;
  try {
    // The host intake every host call shares: a whole JS number is an int, whatever the slot.
    value = fromHost(event, "the event");
  } catch (error) {
    if (!(error instanceof TypeCheckError)) throw error;
    throw new DeliveryRefused("invalid_value", `inbox ${reprText(inbox)} refuses ${error.message}`, { cause: error });
  }
  // Against the run's recorded limit, with room for the take's `{events: [...]}`: an event any
  // take can read whole never fails the run on its depth later.
  const limit = state.runDefaults.maxValueNesting;
  try {
    rejectDeepNesting(value, "the event", { enclosingLevels: TAKE_ENVELOPE_LEVELS, limit });
  } catch (error) {
    if (!(error instanceof TypeCheckError)) throw error;
    const at = error.path.length > 0 ? ` at ${renderValuePath(error.path)}` : "";
    throw new DeliveryRefused(
      "invalid_value",
      `inbox ${reprText(inbox)} refuses the event${at}: it nests deeper than ${limit - TAKE_ENVELOPE_LEVELS} ` +
        `levels; a take hands it to the flow inside {events: [...]}, two levels under the limit of ${limit} ` +
        "for a yian value (YIAN_MAX_VALUE_NESTING)",
      { cause: error },
    );
  }
  let wire: TypedWire;
  try {
    [wire] = canonicalTyped(value, element);
  } catch (error) {
    if (!(error instanceof TypeCheckError)) throw error;
    const at = error.path.length > 0 ? ` at ${renderValuePath(error.path)}` : "";
    throw new DeliveryRefused("invalid_value", `inbox ${reprText(inbox)} refuses the event${at}: ${error.message}`, {
      cause: error,
    });
  }
  const record = new PoolCommitRecord(state.flow.startId, sendKey(state, inbox), wire, { sendKey: key, by: sender, background });
  const same = sent?.inbox === inbox && sent.value === logJson(wire) && sent.by === byJson(sender);
  if (same && sent!.background === backgroundDigest(record.background)) return { repeatOf: sent!.seq };
  const refused = record.background === null ? null : backgroundRefusal(state, inbox, record.background);
  if (refused !== null) throw new DeliveryRefused(refused.reason, refused.message);
  if (sent !== undefined) {
    const what = same ? "a different background" : "another value, inbox or by";
    throw new DeliveryRefused("key_reused", `send key ${reprText(key!)} was used by send ${sent.seq} with ${what}`);
  }
  const size = eventBytes(wire.value);
  if (size > state.runDefaults.maxEventBytes) {
    throw new DeliveryRefused("too_large", eventTooLarge(`the event to inbox ${reprText(inbox)}`, size, state));
  }
  return prepareRecord(state, record);
}

/**
 * The sha256 of a send's `background` as the run log writes it, so two can be compared without the
 * run keeping a result; `null` for none.
 */
function backgroundDigest(background: BackgroundSend | null): string | null {
  return background === null ? null : createHash("sha256").update(logJson(background)).digest("hex");
}

/**
 * Return why the run refuses a send to `inbox` that speaks for `background`'s call, or `null`:
 * `backgroundSendRefusal`'s reasons, or `too_large` for a result over the run's `MAX_EVENT_BYTES`.
 */
function backgroundRefusal(
  state: RunState,
  inbox: string,
  background: BackgroundSend,
): { readonly reason: DeliveryRefusal; readonly message: string } | null {
  const refused = backgroundSendRefusal(state.background, inbox, background);
  if (refused !== null || !("result" in background)) return refused;
  const size = eventBytes(background.result);
  if (size <= state.runDefaults.maxEventBytes) return null;
  return { reason: "too_large", message: eventTooLarge(`the result of background call ${reprText(background.handle)}`, size, state) };
}

/** `by` as the run log writes it, so two can be compared; `null` for none. */
function byJson(by: Author | null): string | null {
  return by === null ? null : logJson(by);
}

/**
 * Return the element type of the START's top-level inbox `inbox`.
 *
 * @throws DeliveryRefused `unknown_inbox` when the START declares no such inbox.
 */
function requireDeclaredInbox(state: RunState, inbox: string): Type {
  const element = inboxElementType(state, inbox);
  if (element === null) throw new DeliveryRefused("unknown_inbox", `the run has no inbox ${reprText(inbox)}`);
  return element;
}

/** The message for a value of `size` bytes over the run's `MAX_EVENT_BYTES`; `what` names it. */
function eventTooLarge(what: string, size: number, state: RunState): string {
  return `${what} is ${size} bytes, over the run's limit of ${state.runDefaults.maxEventBytes} (YIAN_MAX_EVENT_BYTES)`;
}

/** The pool key a send to `inbox` commits under: the START's id, a dot, then the inbox's name. */
function sendKey(state: RunState, inbox: string): string {
  return `${state.flow.startId}.${inbox}`;
}

/** The inbox a send's pool key `key` (`sendKey`) names. */
function sendInbox(state: RunState, key: string): string {
  return key.slice(sendKey(state, "").length);
}

/** The element type `T` of the START's top-level `Inbox(T)` param `name`, or `null` when it declares none. */
export function inboxElementType(state: RunState, name: string): Type | null {
  const start = state.flow.nodes.get(state.flow.startId);
  const type = (start?.params ?? []).find((param) => param.name === name)?.contract?.type;
  return type !== undefined && isInboxType(type) ? type.element : null;
}

/** Whether the START's inbox `name` can hold a `Message`, as a background call's notes are. */
export function inboxHoldsMessages(state: RunState, name: string): boolean {
  const element = inboxElementType(state, name);
  return element !== null && typeRelation(builtinType("Message")!, element) !== "disjoint";
}

/**
 * Prepare a host's close of the top-level inbox `inbox`: later sends are refused, takes still read
 * what is queued, and a take already waiting on it with nothing assigned is answered.
 *
 * @param state The run's state.
 * @param inbox The name of one of the START's `Inbox(T)` params.
 * @param by Who closes it, recorded with the close; `null` for none.
 * @returns The canonical `InboxClosedRecord` and its plan, with no observers; `null` when the
 *   inbox is already closed.
 * @throws TypeError when `state` or `inbox` has the wrong type, or `by` isn't an author or null.
 * @throws DeliveryRefused, in this order: `ended` once the run has a terminal result;
 *   `not_started` before its run start is complete; `unknown_inbox` when the START declares no
 *   such inbox.
 */
export function prepareInboxClosed(state: RunState, inbox: string, by: Author | null = null): PreparedTransition | null {
  if (!isExactly(state, RunState)) throw new YianTypeError("prepareInboxClosed expects a RunState");
  if (typeof inbox !== "string") throw new YianTypeError("inbox must be a string");
  requireDeliverable(state);
  requireDeclaredInbox(state, inbox);
  if (state.waits.inboxes.get(inbox)?.closed === true) return null;
  return prepareRecord(state, new InboxClosedRecord(inbox, { by }));
}

/**
 * Prepare the settle of a background call its owner sends no note for: it ended while notes were
 * held, or the run refused its end note. A settled call that owes notes, which can never go now,
 * may be settled `refused` again with its own outcome: that drops what it owes.
 *
 * @throws DeliveryRefused, in this order: `ended` once the run has a terminal result; `not_started`
 *   before its run start is complete; `unknown_call` when the run has no call of the handle,
 *   `settled` once it settled, `inbox_closed` for a `held` one whose inbox is closed, `too_large`
 *   for a result over the run's `MAX_EVENT_BYTES`.
 * @throws RangeError when `settle` is no `BackgroundSettledRecord`'s fields.
 */
export function prepareBackgroundSettled(
  state: RunState,
  settle: ConstructorParameters<typeof BackgroundSettledRecord>[0],
): PreparedTransition {
  if (!isExactly(state, RunState)) throw new YianTypeError("prepareBackgroundSettled expects a RunState");
  requireDeliverable(state);
  const record = new BackgroundSettledRecord(settle);
  const refused = settleRefusal(state, record);
  if (refused !== null) throw new DeliveryRefused(refused.reason, refused.message);
  return prepareRecord(state, record);
}

/** Why the run refuses `record`: no call has its handle, it settled, or its result is over the run's limit; `null` when it doesn't. */
function settleRefusal(state: RunState, record: BackgroundSettledRecord): { reason: DeliveryRefusal; message: string } | null {
  const call = state.background.calls.get(record.handle);
  const handle = reprText(record.handle);
  if (call === undefined) return { reason: "unknown_call", message: `the run has no background call ${handle}` };
  // Notes a settled call owes that can never go are dropped by a refused one of its own outcome.
  const drops = record.delivered === "refused" && call.owed.length > 0 && record.outcome === call.outcome;
  if (call.state !== "open" && !drops) return { reason: "settled", message: `background call ${handle} already settled` };
  if (record.delivered === "held" && state.waits.inboxes.get(call.inbox)?.closed === true) {
    return { reason: "inbox_closed", message: `inbox ${reprText(call.inbox)} is closed, so no note of background call ${handle} can be held` };
  }
  const size = record.result === null ? 0 : eventBytes(record.result);
  if (size <= state.runDefaults.maxEventBytes) return null;
  return { reason: "too_large", message: eventTooLarge(`the result of background call ${handle}`, size, state) };
}

/**
 * Prepare a restart's re-attach of the open background call `attach.handle`: owner `attach.owner`
 * runs it again as attempt `attach.attempt`, one more than its last.
 *
 * @throws DeliveryRefused, in this order: `ended` once the run has a terminal result; `not_started`
 *   before its run start is complete; `unknown_call` when the run has no call of the handle,
 *   `settled` once it settled.
 * @throws RangeError when `attach` is no `BackgroundAttachedRecord`'s fields, or its attempt isn't
 *   one more than the call's.
 */
export function prepareBackgroundAttached(state: RunState, attach: ConstructorParameters<typeof BackgroundAttachedRecord>[0]): PreparedTransition {
  if (!isExactly(state, RunState)) throw new YianTypeError("prepareBackgroundAttached expects a RunState");
  requireDeliverable(state);
  const record = new BackgroundAttachedRecord(attach);
  const refused = attachRefusal(state, record);
  if (refused === null) return prepareRecord(state, record);
  if (refused.reason === undefined) throw new YianRangeError(refused.message);
  throw new DeliveryRefused(refused.reason, refused.message);
}

/** Why the run refuses `record`: no open call has its handle, or its attempt isn't the next; `null` when it doesn't. */
function attachRefusal(state: RunState, record: BackgroundAttachedRecord): { reason?: DeliveryRefusal; message: string } | null {
  const call = state.background.calls.get(record.handle);
  const handle = reprText(record.handle);
  if (call === undefined) return { reason: "unknown_call", message: `the run has no background call ${handle}` };
  if (call.state !== "open") return { reason: "settled", message: `background call ${handle} already settled` };
  if (record.attempt !== call.attempt + 1) return { message: `background call ${handle} is at attempt ${call.attempt}, not ${record.attempt - 1}` };
  return null;
}

/**
 * Prepare the cancel of background calls of the top-level inbox `inbox`, or of any inbox for a host
 * stop (`inbox` null): those `handles` names, else every one open. A named call that already
 * settled is left out, so a cancel made again appends nothing.
 *
 * @returns The canonical `BackgroundCancelledRecord` and its plan, with no observers; `null` when
 *   none of the calls is open.
 * @throws DeliveryRefused, in this order: `ended` once the run has a terminal result;
 *   `not_started` before its run start is complete; `unknown_inbox` when the START declares no such
 *   inbox; `unknown_call` when a named handle is no call of the inbox.
 */
export function prepareBackgroundCancelled(
  state: RunState,
  cancel: { inbox: string | null; handles: readonly string[] | null; why: BackgroundCancelBy; by?: Author | null },
): PreparedTransition | null {
  if (!isExactly(state, RunState)) throw new YianTypeError("prepareBackgroundCancelled expects a RunState");
  requireDeliverable(state);
  const { inbox, handles, why, by = null } = cancel;
  if (inbox !== null) requireDeclaredInbox(state, inbox);
  const calls = [...state.background.calls.values()].filter((call) => inbox === null || call.inbox === inbox);
  for (const handle of handles ?? []) {
    if (!calls.some((call) => call.handle === handle)) {
      const of = inbox === null ? "" : ` of inbox ${reprText(inbox)}`;
      throw new DeliveryRefused("unknown_call", `the run has no background call ${reprText(handle)}${of}`);
    }
  }
  const open = calls.filter((call) => call.state === "open" && (handles === null || handles.includes(call.handle)));
  if (open.length === 0) return null;
  const sorted = open.map((call) => call.handle).sort(compareCodeUnits);
  return prepareRecord(state, new BackgroundCancelledRecord({ inbox, handles: sorted, by, why }));
}

/** Why the run refuses `record`: a handle it names is no open call of its inbox; `null` when it doesn't. */
function cancelRefusal(state: RunState, record: BackgroundCancelledRecord): string | null {
  if (record.inbox !== null && inboxElementType(state, record.inbox) === null) return `the run has no inbox ${reprText(record.inbox)}`;
  for (const handle of record.handles) {
    const call = state.background.calls.get(handle);
    if (call === undefined || (record.inbox !== null && call.inbox !== record.inbox)) {
      // A stop's names no inbox: it cancels the run's calls, of any.
      return `the run has no background call ${reprText(handle)}${record.inbox === null ? "" : ` of inbox ${reprText(record.inbox)}`}`;
    }
    if (call.state !== "open") return `background call ${reprText(handle)} already settled`;
  }
  return null;
}

/**
 * Prepare a host's withdraw of the unread sends of the top-level inbox `inbox` (`withdrawnSends`):
 * its unread sends and those assigned to a take whose node hasn't woken, every one or only those
 * `events` names, and every sender's or, with `by`, only those `by` made. A take that loses its
 * sends waits again (or, on a closed inbox, is answered by the close), and the sends kept go to
 * the takes that lost theirs, oldest first, as new sends would; a take that lost nothing keeps
 * what it holds. The withdrawn sends' values are dropped.
 *
 * @param state The run's state.
 * @param inbox The name of one of the START's `Inbox(T)` params.
 * @param events The seqs of the sends to take back (`chosenSends`), each a send to `inbox`; those
 *   no longer unread are left out. `null` takes back every unread one.
 * @param by Who withdraws them, recorded with the withdraw, whose own sends alone it takes back;
 *   `null` for none, which takes back every sender's.
 * @returns The canonical `InboxWithdrawnRecord` and its plan, with no observers; `null` when
 *   nothing it would take back is unread.
 * @throws TypeError when `state` or `inbox` has the wrong type, `events` isn't a list of integers
 *   or null, or `by` isn't an author or null.
 * @throws RangeError when `events` is empty or names a seq below 1 or twice.
 * @throws DeliveryRefused, in this order: `ended` once the run has a terminal result;
 *   `not_started` before its run start is complete; `unknown_inbox` when the START declares no
 *   such inbox; `unknown_send` when `events` names a seq that is no send to `inbox` or, with `by`,
 *   one made with another `by`.
 */
export function prepareWithdraw(
  state: RunState,
  inbox: string,
  events: readonly number[] | null = null,
  by: Author | null = null,
): PreparedTransition | null {
  if (!isExactly(state, RunState)) throw new YianTypeError("prepareWithdraw expects a RunState");
  if (typeof inbox !== "string") throw new YianTypeError("inbox must be a string");
  const chosen = events === null ? null : chosenSends(events);
  const sender = validatedBy(by, "a withdraw's by");
  requireDeliverable(state);
  requireDeclaredInbox(state, inbox);
  for (const seq of chosen ?? []) requireSend(state, inbox, seq, sender);
  const taken = withdrawnSends(state, inbox, sender, chosen);
  if (taken.length === 0) return null;
  return prepareRecord(state, new InboxWithdrawnRecord(inbox, taken, { by, chosen: chosen !== null }));
}

/**
 * Return the seqs a withdraw's `events` names, in seq order.
 *
 * @throws TypeError when `events` isn't a list of integers.
 * @throws RangeError when it is empty, or names a seq below 1 or twice.
 */
export function chosenSends(events: unknown): readonly number[] {
  const list = "a withdraw's events must be a list of send seqs";
  if (!Array.isArray(events)) throw new YianTypeError(list);
  // `Array.from` reads a hole as `undefined`, which `every` would skip.
  const items = Array.from(events as unknown[]);
  if (!items.every((seq) => Number.isSafeInteger(seq))) throw new YianTypeError(list);
  if (items.length === 0) throw new YianRangeError("a withdraw's events must name at least one send");
  const seqs = (items as number[]).sort((a, b) => a - b);
  for (const [index, seq] of seqs.entries()) {
    if (seq < 1) throw new YianRangeError(`a withdraw's events must be positive seqs, got ${seq}`);
    if (index > 0 && seqs[index - 1] === seq) throw new YianRangeError(`a withdraw's events name send ${seq} twice`);
  }
  return Object.freeze(seqs);
}

/**
 * Refuse a withdraw naming `seq` unless it is a send to `inbox` and, with `by`, one made with the
 * same `by`, read or not: a send's inbox and sender never change, so only a host's mistake names
 * another.
 *
 * @throws DeliveryRefused `unknown_send` otherwise.
 */
function requireSend(state: RunState, inbox: string, seq: number, by: Author | null): void {
  const sender = senderOf(state, inbox, seq);
  if (sender === undefined) throw new DeliveryRefused("unknown_send", `the run has no send ${seq} to inbox ${reprText(inbox)}`);
  if (by !== null && sender !== byJson(by)) {
    throw new DeliveryRefused("unknown_send", `send ${seq} to inbox ${reprText(inbox)} was made by another sender`);
  }
}

/** The `by` of the send `seq` to `inbox`, as the run log writes it (`null` for none); `undefined` when the run has no such send. */
function senderOf(state: RunState, inbox: string, seq: number): string | null | undefined {
  for (const [sender, seqs] of state.sends.get(inbox) ?? []) if (seqs[seqIndex(seqs, seq)] === seq) return sender;
  return undefined;
}

/** Whether a withdraw took back the send `seq`. */
export function wasWithdrawn(state: RunState, seq: number): boolean {
  return state.withdrawnSeqs[seqIndex(state.withdrawnSeqs, seq)] === seq;
}

/** The index of the first of the sorted `seqs` that isn't below `seq`. */
function seqIndex(seqs: readonly number[], seq: number): number {
  let [low, high] = [0, seqs.length];
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (seqs[middle]! < seq) low = middle + 1;
    else high = middle;
  }
  return low;
}

/**
 * Return the send seqs of inbox `name` a withdraw by `by` takes back, in seq order: every one
 * `withdrawableEvents` gives, or only those `events` names; with `by`, only those whose send
 * recorded the same `by`, every field alike.
 */
export function withdrawnSends(
  state: RunState,
  name: string,
  by: Author | null,
  events: readonly number[] | null = null,
): readonly number[] {
  const chosen = events === null ? null : new Set(events);
  const sender = byJson(by);
  return withdrawableEvents(state.waits, name).filter(
    (seq) => (chosen === null || chosen.has(seq)) && (by === null || byJson(state.sendBy.get(seq) ?? null) === sender),
  );
}

/** Drop the value and sender a send's consumer, or a withdraw, is done with. */
function forgetSend(state: RunState, seq: number): void {
  state.inboxEvents.delete(seq);
  state.sendBy.delete(seq);
}

/**
 * Prepare a host's cancel: `run_cancelled` ends the run, closing its open calls; every later record
 * is refused.
 *
 * @param state The run's state.
 * @param by Who cancels it, recorded with the cancel; `null` for none.
 * @returns The canonical `RunCancelledRecord` and its plan; its observers are `RunCancelled`, then
 *   a `CallClosed` for each open host call (takes and sleeps get none).
 * @throws TypeError when `state` has the wrong type, or `by` isn't an author or null.
 * @throws DeliveryRefused `ended` once the run has a terminal result (a second cancel among them),
 *   then `not_started` before its run start is complete.
 */
export function prepareRunCancelled(state: RunState, by: Author | null = null): PreparedTransition {
  if (!isExactly(state, RunState)) throw new YianTypeError("prepareRunCancelled expects a RunState");
  requireDeliverable(state);
  return prepareRecord(state, new RunCancelledRecord({ by }));
}

/** How long a host's interrupt lasts: the rest of the turn (the default), or only the readers open now. */
export type InterruptUntil = "turn" | "now";

/** The options of `prepareInterrupt`. */
export interface PrepareInterruptOptions {
  /** How long it lasts (`"turn"` by default). */
  readonly until?: InterruptUntil;
  /** The seq of the last record the host had seen; a pickup after it means its turn is over. */
  readonly seen?: number | null;
  /** Whether it also cancels the inbox's background calls. */
  readonly cancelBackground?: boolean;
}

/**
 * Prepare a host's interrupt (a Stop) of `inbox`: an `interrupted` record naming the agents
 * reading it as their steer inbox, `running` (the engine's in-flight readers that opened it, in
 * flight order), then each waiting node whose `node_waiting` named `inbox`, then the other readers
 * bound to it (`boundReaders`), leaving out nodes already being stopped (holding a pending
 * interrupt, or running after honoring one). With no reader it names none and only records the
 * Stop, which the first reader to open the inbox before the next pickup honors. With `until:
 * "now"` it cuts only the readers it names, and with none to name nothing is recorded. With
 * `seen`, a pickup recorded after that seq means the turn the host meant is over: it cuts only
 * that turn's readers (started by `seen`), as `until: "now"` does, and with none nothing is
 * recorded. The record closes the named nodes' open calls, and a waiting node's released calls (`interrupted`, `interruptedCalls`); a closed inbox can still be interrupted,
 * since a reply may still run on what it already read. With `cancelBackground` it also cancels
 * the inbox's background calls; when it would record nothing, a `background_cancelled` by the
 * interrupt cancels them instead, if any is open or a reader is in flight, whose replies may
 * still be moving calls. When `seen` finds the turn over and none of its readers left, a
 * `background_cancelled` by the host cancels only the open ones: the readers in flight belong to
 * the next turn.
 *
 * @param state The run's state.
 * @param inbox The name of one of the START's `Inbox(T)` params.
 * @param running The in-flight nodes that opened `inbox` as their steer inbox, which only the
 *   engine knows; `null` offline, where any in-flight node counts as an open reader for the idle
 *   rule, and the readers bound to it are named.
 * @param by Who makes the Stop, recorded with it, and copied by the record the run applies for
 *   it; `null` for none.
 * @param options See `PrepareInterruptOptions`.
 * @returns The canonical `InterruptedRecord`, its plan and a `CallClosed {reason: "interrupted"}`
 *   per open host call of the named nodes; `null` when `seen` finds the turn over and none of its
 *   readers left, when the run
 *   waits for the inbox's next message (a take of it waits with nothing unread and no reader is
 *   open), when it is already stopping (a Stop on the inbox stands, or every current reader holds
 *   or has honored an interrupt), or, with `until: "now"`, when it would name no reader. With
 *   `cancelBackground`, a `background_cancelled` in place of `null`, as above.
 * @throws TypeError when an argument has the wrong type, or `seen` isn't an integer.
 * @throws RangeError when `until` is neither `"turn"` nor `"now"`, or `seen` is negative; and
 *   when a running node can't be interrupted (see `validateInterrupted`).
 * @throws DeliveryRefused, in this order: `ended` once the run has a terminal result;
 *   `not_started` before its run start is complete; `unknown_inbox` when the START declares no
 *   such inbox.
 */
export function prepareInterrupt(
  state: RunState,
  inbox: string,
  running: readonly string[] | null = null,
  by: Author | null = null,
  options: PrepareInterruptOptions = {},
): PreparedTransition | null {
  if (!isExactly(state, RunState)) throw new YianTypeError("prepareInterrupt expects a RunState");
  if (typeof inbox !== "string") throw new YianTypeError("inbox must be a string");
  if (running !== null && (!Array.isArray(running) || running.some((nodeId) => typeof nodeId !== "string"))) {
    throw new YianTypeError("running must be null or an array of node ids");
  }
  const { until = "turn", seen = null, cancelBackground = false } = options;
  if (until !== "turn" && until !== "now") throw new YianRangeError('until must be "turn" or "now"');
  if (seen !== null && !Number.isSafeInteger(seen)) throw new YianTypeError("seen must be an integer");
  if (seen !== null && seen < 0) throw new YianRangeError("seen must be 0 or more");
  if (typeof cancelBackground !== "boolean") throw new YianTypeError("cancelBackground must be a boolean");
  requireDeliverable(state);
  requireDeclaredInbox(state, inbox);
  // A take since `seen` ended the turn the host meant: only its readers still there are cut.
  const over = pickedUpSince(state, seen);
  const cut = interruptNames(state, inbox, running, until, over ? seen : null);
  if (cut !== null) return prepareRecord(state, new InterruptedRecord(inbox, cut.named, { by, cancelBackground, unopened: cut.unopened }));
  if (!cancelBackground) return null;
  // Background calls outlive turns; only a cut of the turn the host meant would reach their moves.
  if (over) return prepareBackgroundCancelled(state, { inbox, handles: null, why: "host", by });
  const open = openOnInbox(state.background, inbox).map((call) => call.handle).sort(compareCodeUnits);
  // A reader still in flight may be moving calls of a reply an earlier interrupt cut: the record cancels them at their yield.
  if (open.length === 0 && runningReaders(state, running).length === 0) return null;
  return prepareRecord(state, new BackgroundCancelledRecord({ inbox, handles: open, by, why: "interrupt" }));
}

/** The in-flight readers of a steer inbox: `running` live, else every in-flight node that reads one. */
function runningReaders(state: RunState, running: readonly string[] | null): readonly string[] {
  return running ?? [...state.inFlight].filter((nodeId) => state.flow.nodes.get(nodeId)?.readsSteerInbox === true);
}

/** Whether a pickup was recorded after `seen`, the seq the host had seen: the turn it meant is over. */
export function pickedUpSince(state: RunState, seen: number | null): boolean {
  const last = state.waits.lastPickup;
  return seen !== null && last !== null && last > seen;
}

/**
 * The agents a host's interrupt of `inbox` names (`prepareInterrupt`), and those of them that
 * hadn't opened it, or `null` when it records nothing: the run waits for the inbox's next message,
 * is already stopping, or, with `until: "now"`, it would name no reader. It names the readers that
 * opened the inbox (`running`, live), the waiting ones, then the others bound to it
 * (`boundReaders`): live, those that haven't opened it yet, `unopened`, but none with `until:
 * "now"`; offline, those a crash or a stop left, whose evaluations are over. It leaves out those
 * already stopping. With `startedBy`, only the nodes whose first start is at or before that seq
 * count, and it leaves no Stop.
 */
function interruptNames(
  state: RunState,
  inbox: string,
  running: readonly string[] | null,
  until: InterruptUntil,
  startedBy: number | null = null,
): { readonly named: readonly string[]; readonly unopened: readonly string[] } | null {
  const w = state.waits;
  const counts = (nodeId: string): boolean => startedBy === null || firstStart(state, nodeId) <= startedBy;
  const opened = (running ?? []).filter(counts);
  const bound = boundReaders(state, inbox).filter(
    (nodeId) => counts(nodeId) && !opened.includes(nodeId) && (running === null || until === "turn"),
  );
  // Offline no engine says which in-flight node opened the inbox, so any counts as a reader.
  const readersOpen = (running ?? [...state.inFlight]).some(counts) || bound.length > 0;
  if (!readersOpen && awaitsNextMessage(w, inbox)) return null;
  // Already stopping: a second Esc never carries a Stop into the next reply.
  if (w.stops.has(inbox)) return null;
  // Only an interrupt of this inbox makes a reader stopping: one holding it, or, in flight, having
  // honored it.
  const reading = [...opened, ...bound];
  const stopping = (nodeId: string): boolean =>
    w._interruptInboxes.get(nodeId) === inbox &&
    (w.interrupts.has(nodeId) || (reading.includes(nodeId) && w._honored.has(nodeId)));
  const waiting = waitingReaders(state, inbox).filter(counts);
  const readers = [...opened, ...waiting, ...bound];
  if (readers.length > 0 && readers.every(stopping)) return null;
  const named = readers.filter((nodeId) => !stopping(nodeId));
  // Leaving no Stop (until now, or for a turn that is over), an interrupt naming no one would
  // change nothing.
  if ((until === "now" || startedBy !== null) && named.length === 0) return null;
  // A reader a resume queued again starts after the record, so it is named plainly, as offline.
  const unopened = running === null ? [] : named.filter((nodeId) => bound.includes(nodeId) && state.inFlight.has(nodeId));
  return { named, unopened };
}

/** The seq of `nodeId`'s first start, unsettled; `Infinity` when it hasn't started. */
function firstStart(state: RunState, nodeId: string): number {
  return state.nodeStartSeqs.get(nodeId)?.[0] ?? Infinity;
}

/**
 * The readers a cut of `inbox` reaches besides the waiting ones: each node in flight, or queued
 * again by a resume, whose wiring binds `inbox` as its steer inbox, whether or not it has opened
 * it, in start order. Those already stopping are among them; the waiting ones aren't.
 */
function boundReaders(state: RunState, inbox: string): string[] {
  return [...state.inFlight, ...state.ready.filter((nodeId) => retried(state, nodeId))]
    .filter((nodeId) => !state.waits.waiting.has(nodeId) && boundSteerInbox(state, nodeId) === inbox)
    .sort((a, b) => firstStart(state, a) - firstStart(state, b));
}

/** The readers a cut of `inbox` names besides the waiting ones: `boundReaders` holding and having honored no interrupt. */
function freeBoundReaders(state: RunState, inbox: string): string[] {
  return boundReaders(state, inbox).filter((nodeId) => !state.waits.interrupts.has(nodeId) && !state.waits._honored.has(nodeId));
}

/**
 * Prepare the remembered Stop on `inbox` for `nodeId`, which has just opened it as its steer
 * inbox: an `interrupted` record naming it, each waiting reader without a pending interrupt, then
 * the other bound readers (`freeBoundReaders`); it carries the Stop's `by`. The caller checks that
 * a Stop stands and that the node holds and has honored none.
 *
 * @param state The run's state.
 * @param inbox The name of one of the START's `Inbox(T)` params.
 * @param nodeId The in-flight node that opened `inbox`.
 * @returns The canonical `InterruptedRecord`, its plan and a `CallClosed {reason: "interrupted"}`
 *   per open host call of the named nodes.
 * @throws TypeError when an argument has the wrong type.
 * @throws DeliveryRefused as `prepareInterrupt`.
 * @throws RangeError when the node can't be interrupted (see `validateInterrupted`).
 */
export function prepareAppliedStop(state: RunState, inbox: string, nodeId: string): PreparedTransition {
  if (!isExactly(state, RunState)) throw new YianTypeError("prepareAppliedStop expects a RunState");
  if (typeof inbox !== "string") throw new YianTypeError("inbox must be a string");
  if (typeof nodeId !== "string") throw new YianTypeError("nodeId must be a string");
  requireDeliverable(state);
  requireDeclaredInbox(state, inbox);
  const w = state.waits;
  const waiting = waitingReaders(state, inbox).filter((id) => !w.interrupts.has(id));
  // The cut is the turn's: it reaches the readers about to open the inbox too, whatever the timing.
  const bound = freeBoundReaders(state, inbox).filter((id) => id !== nodeId);
  const by = w.stops.get(inbox)?.by ?? null;
  return prepareRecord(state, new InterruptedRecord(inbox, [nodeId, ...waiting, ...bound], { by }));
}

/** The inbox `nodeId`'s wiring binds as its steer inbox in the pool now (`Node.boundSteerInbox`); `null` for none. */
function boundSteerInbox(state: RunState, nodeId: string): string | null {
  const node = state.flow.nodes.get(nodeId);
  if (node?.readsSteerInbox !== true) return null;
  const override = state.wiringOverrides.get(nodeId);
  const wiring = override === undefined ? (state.flow.wiring.get(nodeId) ?? new Map<string, unknown>()) : new Map(Object.entries(override));
  return node.boundSteerInbox(wiring, state.pool);
}

/** The waiting nodes whose `node_waiting` named `inbox` as their steer inbox, in waiting order. */
function waitingReaders(state: RunState, inbox: string): string[] {
  return [...state.waits.waiting].filter(([, node]) => node.steerInbox === inbox).map(([nodeId]) => nodeId);
}

/**
 * Prepare ending the run failed at quiescence with nodes waiting, once a route proved END
 * unreachable: whatever the waiting nodes do, the run can't succeed.
 *
 * @param state The run's state.
 * @returns The canonical `RunFailedRecord` holding the terminal-unreachable failure, and its plan;
 *   its observers are `RunFailed`, then a `CallClosed` for each open host call.
 * @throws TypeError when `state` has the wrong type.
 * @throws RangeError when no route proved END unreachable, or the run isn't quiescent with nodes
 *   waiting and none wakeable.
 */
export function prepareRunFailed(state: RunState): PreparedTransition {
  if (!isExactly(state, RunState)) throw new YianTypeError("prepareRunFailed expects a RunState");
  requireInitializedNonterminal(state);
  const failure = state.terminalUnreachableFailure;
  if (failure === null) throw new YianRangeError("RunFailed requires a route that proved END unreachable");
  return prepareRecord(state, new RunFailedRecord(failure));
}

/**
 * Prepare a host's answer to the pending host call `callId`: the `tool_result` step its node
 * shapes (`Node.waitResultStep`), on that node, whether it waits or still runs.
 *
 * @param state The run's state.
 * @param callId The call's id, as its `pending` step names it.
 * @param result The answer: `{output}` or `{error}`.
 * @param by Who answers it, recorded beside the step; `null` for none.
 * @returns The canonical `NodeStepRecord` and its plan, with no observers; `null` when the call
 *   is already answered with exactly this step and this `by` (a host's repeat).
 * @throws TypeError when `state` or `callId` has the wrong type, or `by` isn't an author or null.
 * @throws RangeError when a field of `by` is empty.
 * @throws DeliveryRefused, in this order: `ended` once the run has a terminal result;
 *   `not_started` before its run start is complete; `unknown_call` when no open or settled call
 *   has the id (its node settled, or its handler hasn't returned `pending()`); `not_host_call` for
 *   a take or sleep; `call_settled` (with the call's state) for an answered, timed-out, closed or
 *   released call, unless it is an identical repeat (the same answer by the same `by`);
 *   `invalid_value` when the node refuses the
 *   answer (the `TypeCheckError` is the cause); `too_large` when the step is over the run's
 *   `MAX_EVENT_BYTES`.
 */
export function prepareComplete(
  state: RunState,
  callId: string,
  result: CompleteResult,
  by: Author | null = null,
): PreparedTransition | null {
  if (!isExactly(state, RunState)) throw new YianTypeError("prepareComplete expects a RunState");
  if (typeof callId !== "string") throw new YianTypeError("call_id must be a string");
  const answerer = validatedBy(by, "a complete's by");
  requireDeliverable(state);
  const call = hostRecordCall(state, callId);
  if (call.tool === TAKE || call.tool === SLEEP) {
    throw new DeliveryRefused("not_host_call", `call ${reprText(callId)} is a ${call.tool}, which the run settles itself`);
  }
  if (call.flow) {
    throw new DeliveryRefused("not_host_call", `call ${reprText(callId)} is a call of flow ${reprText(call.tool)}, which the run answers itself`);
  }
  const node = state.flow.nodes.get(call.nodeId)!;
  const view = callView(state, call);
  if (call.state !== "open") {
    const repeat = call.state === "answered" && sameStep(shapedRepeat(node, view, result), view.result);
    if (repeat && byJson(call.answeredBy) === byJson(answerer)) return null;
    const settled = `call ${reprText(callId)} is already ${settledText(call)}${repeat ? " by someone else" : ""}`;
    throw new DeliveryRefused("call_settled", settled, { callState: call.state });
  }
  let step: JsonObject;
  try {
    step = node.waitResultStep(view, result);
  } catch (error) {
    if (!(error instanceof TypeCheckError)) throw error;
    throw new DeliveryRefused("invalid_value", `call ${reprText(callId)} refuses the answer: ${error.message}`, { cause: error });
  }
  const size = eventBytes(step);
  if (size > state.runDefaults.maxEventBytes) {
    throw new DeliveryRefused("too_large", eventTooLarge(`the answer to ${reprText(callId)}`, size, state));
  }
  return prepareNodeStep(state, call.nodeId, step, answerer);
}

/**
 * Prepare a host's release of the held call `callId`: a `released` step on its node, whether it
 * waits or still runs, holding `note` when given. Its agent runs the call as the model asked it
 * when it next evaluates; nothing runs it now.
 *
 * @param state The run's state.
 * @param callId The call's id, as its hold's `pending` step names it.
 * @param note The host's audit note, stored on the step; the model never reads it.
 * @param by Who releases it, recorded beside the step; `null` for none.
 * @returns The canonical `NodeStepRecord` and its plan, with no observers; `null` when the call was
 *   released before with this `by`, whatever its state now and whatever the note (the first
 *   release and its note stand).
 * @throws TypeError when `state` or `callId` has the wrong type, `note` isn't a string or null, or
 *   `by` isn't an author or null.
 * @throws RangeError when `note` is empty, has a lone surrogate, or is over `GATE_TEXT_MAX_BYTES`,
 *   or a field of `by` is empty.
 * @throws DeliveryRefused, in this order: `ended` once the run has a terminal result;
 *   `not_started` before its run start is complete; `unknown_call` when no open or settled call
 *   has the id; `not_host_call` for a take, a sleep or a flow call; `not_held` for a host call its
 *   handler pended, whose tool ran; `call_settled` (with the call's state) for a hold `complete`
 *   answered or a record closed, or one released before with another `by`.
 */
export function prepareRelease(
  state: RunState,
  callId: string,
  note: string | null = null,
  by: Author | null = null,
): PreparedTransition | null {
  if (!isExactly(state, RunState)) throw new YianTypeError("prepareRelease expects a RunState");
  if (typeof callId !== "string") throw new YianTypeError("call_id must be a string");
  if (note !== null && typeof note !== "string") throw new YianTypeError("note must be a string or null");
  if (note !== null) checkGateText(note, "note");
  const releaser = validatedBy(by, "a release's by");
  requireDeliverable(state);
  const call = hostRecordCall(state, callId);
  if (call.releasedSeq !== null) {
    if (byJson(call.releasedBy) === byJson(releaser)) return null;
    throw new DeliveryRefused("call_settled", `call ${reprText(callId)} was already released by someone else`, { callState: call.state });
  }
  if (call.tool === TAKE || call.tool === SLEEP) {
    throw new DeliveryRefused("not_host_call", `call ${reprText(callId)} is a ${call.tool}, which the run settles itself`);
  }
  if (call.flow) {
    throw new DeliveryRefused("not_host_call", `call ${reprText(callId)} is a call of flow ${reprText(call.tool)}, which the run answers itself`);
  }
  if (!call.held) {
    throw new DeliveryRefused("not_held", `call ${reprText(callId)} wasn't held: its tool ran and pended, so complete answers it`);
  }
  if (call.state !== "open") {
    throw new DeliveryRefused("call_settled", `call ${reprText(callId)} is already ${settledText(call)}`, { callState: call.state });
  }
  const step = note === null ? { kind: "released", call_id: callId } : { kind: "released", call_id: callId, note };
  return prepareNodeStep(state, call.nodeId, step, releaser);
}

/**
 * The registered call `callId` a host's record answers or releases, on its node's steps.
 *
 * @throws DeliveryRefused `unknown_call` when no call has the id, or its node takes no host record
 *   now (`takesHostRecord`).
 */
function hostRecordCall(state: RunState, callId: string): Call {
  const call = state.waits.calls.get(callId);
  if (call === undefined) throw new DeliveryRefused("unknown_call", `the run has no pending call ${reprText(callId)}`);
  if (!takesHostRecord(state, call.nodeId)) {
    throw new DeliveryRefused("unknown_call", `call ${reprText(callId)}'s node ${reprText(call.nodeId)} doesn't run, wait or start again`);
  }
  return call;
}

/**
 * Whether `nodeId` takes a host's record of one of its calls (a `tool_result` answering it, or a
 * `released` step): it runs, waits, or a resume put it back in ready (`retried`).
 */
function takesHostRecord(state: RunState, nodeId: string): boolean {
  return state.inFlight.has(nodeId) || state.waits.waiting.has(nodeId) || retried(state, nodeId);
}

/**
 * Whether a resume put `nodeId` back in ready, not started again yet: it has a recorded start and
 * isn't in flight. Its next start comes after any record made meanwhile, and reads it as a start
 * after a record does.
 */
function retried(state: RunState, nodeId: string): boolean {
  return !state.inFlight.has(nodeId) && state.nodeStarts.has(nodeId) && state.ready.includes(nodeId);
}

/**
 * Whether the head of `state.ready` is a node a resume put back (`retried`). A resume puts them
 * ahead of the rest, in the order they started.
 */
export function retryIsNext(state: RunState): boolean {
  const head = state.ready[0];
  return head !== undefined && retried(state, head);
}

/** How a settled call's state reads in a message: `closed (<reason>)`, `answered`, `timed out` or `released`. */
function settledText(call: Call): string {
  if (call.state === "closed") return `closed (${call.closedReason})`;
  return call.state === "timed_out" ? "timed out" : call.state;
}

/** The step `node` shapes for a repeated answer, or `null` when it refuses the answer. */
function shapedRepeat(node: Node, view: CallView, result: CompleteResult): JsonObject | null {
  try {
    return node.waitResultStep(view, result);
  } catch (error) {
    if (error instanceof TypeCheckError) return null;
    throw error;
  }
}

/** Whether two steps have the same canonical JSON; `null` matches nothing. */
function sameStep(a: Readonly<JsonObject> | null, b: Readonly<JsonObject> | null): boolean {
  return a !== null && b !== null && logJson(canonicalSeed(a)[0]) === logJson(canonicalSeed(b)[0]);
}

/**
 * `call` as its node reads it, frozen: its state, closing reason, answer and deadline, with
 * `result` as its answer (by default the step that answered it, `callResultStep`).
 */
export function callView(
  state: RunState,
  call: Call,
  result: Readonly<JsonObject> | null = callResultStep(state, call.callId),
): CallView {
  return Object.freeze({
    callId: call.callId,
    tool: call.tool,
    resultKey: call.resultKey,
    state: call.state,
    closedReason: call.closedReason,
    result,
    deadline: call.deadline,
    scope: call.scope,
    failure: state.flowFailures.get(call.callId) ?? null,
    held: call.held,
  });
}

/**
 * Return the `tool_result` step that answered the registered call `callId`, as its node recorded
 * it; `null` when the call is unknown or no step answered it (it is open, closed, timed out, or a
 * take answered by its events).
 */
export function callResultStep(state: RunState, callId: string): Readonly<JsonObject> | null {
  const call = state.waits.calls.get(callId);
  if (call === undefined || call.state !== "answered") return null;
  if (call.resultSeq === null) return call.flow ? flowAnswerStep(state, call) : null;
  // The waits fold recorded the answering step's seq.
  return state.nodeSteps.get(call.nodeId)?.[stepIndexAt(state, call.nodeId, call.resultSeq)] ?? null;
}

/**
 * The seq of the record that settled registered call `call`: the record that closed it, the
 * `tool_result` step that answered it, or for a flow call its scope END's commit (the agent's
 * `tool_result` only records that answer); `null` while it is open or released, and for a take or
 * sleep.
 */
export function callSettledAt(state: RunState, call: Call): number | null {
  if (call.state === "closed") return call.closedSeq;
  if (call.state !== "answered") return null;
  return call.scope === null ? call.resultSeq : (state.producers.get(`${call.scope}/${END_ID}`) ?? null);
}

/**
 * The `tool_result` step a flow call's agent writes for the output its scope's END committed
 * (`Node.waitResultStep`, cut to the run's `YIAN_MAX_FLOW_RESULT_CHARS`).
 */
function flowAnswerStep(state: RunState, call: Call): Readonly<JsonObject> {
  const output = state.pool.store.get(`${call.scope!}/${END_ID}`)!.toObject();
  const node = state.flow.nodes.get(call.nodeId)!;
  // The view before its answer: an answered call took no failure.
  const view = callView(state, call, null);
  return node.waitResultStep(view, { output }, { maxFlowResultChars: state.runDefaults.maxFlowResultChars });
}

/**
 * Commit the run start's commits from `pool`, right after `RunStarted`: its system values in key
 * order, then its START inputs.
 *
 * @param log The run's log, which holds `RunStarted` and nothing after it.
 * @param state The state `RunStarted` initialized.
 * @param pool The run's pool: the system values, and the START inputs as its only stored value.
 * @throws RangeError when the pool's START isn't the flow's, it stores another value, or a commit
 *   is refused (see `prepareInitialCommit`).
 */
export function commitInitialPool(log: RunLog, state: RunState, pool: VariablePool): void {
  const startId = state.flow.startId;
  if (pool.startId !== startId || [...pool.store.keys()].some((key) => key !== startId)) {
    throw new YianRangeError(`the initial pool must store only the START inputs, under ${reprText(startId)}`);
  }
  for (const name of [...pool.system.keys()].sort(compareCodeUnits)) {
    commitPrepared(log, state, prepareInitialCommit(state, `${SYSTEM_PREFIX}${name}`, pool.system.get(name)));
  }
  commitPrepared(log, state, prepareInitialCommit(state, startId, pool.store.get(startId) ?? null));
}

/**
 * Prepare one in-flight node's output commit. It waits on the node until the node's success
 * (`prepareNodeSucceeded`) accepts it.
 *
 * @param state An initialized nonterminal state with `nodeId` in flight and no pending commit.
 * @param nodeId The exact id of the executing node that produced `output`.
 * @param output The yian value (or `TypedValue`) to check against the effective target's output
 *   type; the checks and the stored value read it as given.
 * @param options.commitAs The explicit commit target; `null` (the default) falls back to the
 *   executing node's baked target, then to `nodeId` itself.
 * @param options.from A derived commit's sources (see `isDerivedCommit`); `null` by default.
 * @returns The canonical `PoolCommitRecord` and a detached append-before-apply plan, with no
 *   observers.
 * @throws TypeError when `state` or `nodeId` has the wrong type, or the target's contract is
 *   malformed.
 * @throws RangeError when the state, the executing node or its baked target is invalid, the node
 *   already has a pending commit, or `options.from` is set when the node isn't derived or missing
 *   when it is.
 * @throws NodeDataError when `commitAs` or `output` is rejected: the output nests too deep,
 *   violates its target's type, or isn't a yian value. `original` holds the value layer's error.
 */
export function preparePoolCommit(
  state: RunState,
  nodeId: string,
  output: unknown,
  options: { commitAs?: string | null; from?: ReadonlyMap<string, number> | null } = {},
): PreparedTransition {
  if (!isExactly(state, RunState)) throw new YianTypeError("preparePoolCommit expects a RunState");
  if (typeof nodeId !== "string") throw new YianTypeError("node_id must be a string");
  const commitAs: unknown = options.commitAs ?? null;
  if (commitAs !== null && typeof commitAs !== "string") {
    throw new NodeDataError(new YianTypeError("commit_as must be a string or null"));
  }
  if (commitAs === "") throw new NodeDataError(new YianRangeError("commit_as must be non-empty when supplied"));
  requireInitializedNonterminal(state);
  requireCommittingNode(state, nodeId);
  requireValueCommitNode(state, nodeId);
  const from = options.from ?? null;
  requireCommitFrom(state, nodeId, from);

  const node = state.flow.nodes.get(nodeId)!;
  const nodeTarget: unknown = node.commitAs;
  if (nodeTarget !== null && (typeof nodeTarget !== "string" || !nodeTarget)) {
    throw new YianRangeError(`node ${reprText(nodeId)} has an invalid baked commit target`);
  }
  const target = commitAs ?? nodeTarget ?? nodeId;
  const targetNode = state.flow.nodes.get(target);
  if (targetNode === undefined) {
    const error = new YianRangeError(`success commit target ${reprText(target)} does not exist in the flow`);
    throw commitAs !== null ? new NodeDataError(error) : error;
  }
  const declaredType = nodeOutputType(targetNode);
  const outputContract = targetNode.outputContract;
  // Replay (`validateNodeCommit`) skips the nesting check on purpose, so logs recorded before the
  // limit still replay.
  const enclosingLevels = node.commitsInputRecord ? -1 : 0;
  let valueWire: TypedWire;
  try {
    rejectDeepNesting(output, "output", { enclosingLevels });
    try {
      [valueWire] = canonicalOutputValue(output, outputContract, declaredType);
    } catch (error) {
      // The check's reason is bare; name where in the output it failed, as the nesting check does.
      if (!(error instanceof TypeCheckError) || error.path.length === 0) throw error;
      throw new TypeCheckError(`output at ${renderValuePath(error.path)}: ${error.message}`, {
        path: error.path,
        cause: error,
      });
    }
  } catch (error) {
    const path = error instanceof TypeCheckError ? error.path : [];
    throw new NodeDataError(error, outputContractOrigin(outputContract, path));
  }
  // A derived commit records only its sources; its success rebuilds the value, live as on replay.
  const record = from === null ? new PoolCommitRecord(nodeId, target, valueWire) : new PoolCommitRecord(nodeId, target, null, { from });
  return prepareCommitTransition(state, record, "node");
}

/**
 * Prepare an in-flight take node's commit of the events it takes, `commit`, under its target. Its
 * success (`prepareNodeSucceeded`, with no `output`) rebuilds the value `{events, closed}` from
 * the inbox store.
 *
 * @param state An initialized nonterminal state with `nodeId` in flight and no pending commit.
 * @param nodeId The take node.
 * @param commit The inbox, the send seqs it consumes in order, and whether it saw the inbox closed.
 * @returns The canonical `PoolCommitRecord` and its plan, with no observers.
 * @throws TypeError when `state` or `nodeId` has the wrong type.
 * @throws RangeError when the node isn't an in-flight take, or the commit isn't the one the take's
 *   call or the inbox allows (see `validateTakeCommit`).
 */
export function prepareTakeCommit(state: RunState, nodeId: string, commit: TakeCommit): PreparedTransition {
  if (!isExactly(state, RunState)) throw new YianTypeError("prepareTakeCommit expects a RunState");
  if (typeof nodeId !== "string") throw new YianTypeError("node_id must be a string");
  requireInitializedNonterminal(state);
  const node = state.flow.nodes.get(nodeId);
  if (node === undefined) throw new YianRangeError(`take node ${reprText(nodeId)} does not exist in the flow`);
  return prepareRecord(state, new PoolCommitRecord(nodeId, node.commitAs ?? nodeId, null, { take: commit }));
}

/**
 * Prepare accepting an in-flight node's pending commit and its newly ready successors.
 *
 * @param state An initialized nonterminal state with `nodeId` in flight and its commit pending.
 * @param nodeId The exact id of the executing node.
 * @param options.output The value the node evaluated to; required for a derived commit, whose
 *   value rebuilt from its `from` must equal it.
 * @returns The canonical `NodeSucceededRecord`, naming the commit's seq, and a detached
 *   append-before-apply plan.
 * @throws TypeError when a derived commit's `output` is missing.
 * @throws RangeError when the state or the executing node is invalid, the node has no pending
 *   commit, or its derived value doesn't rebuild to `options.output`.
 */
export function prepareNodeSucceeded(
  state: RunState,
  nodeId: string,
  options: { output?: unknown } = {},
): PreparedTransition {
  if (!isExactly(state, RunState)) throw new YianTypeError("prepareNodeSucceeded expects a RunState");
  if (typeof nodeId !== "string") throw new YianTypeError("node_id must be a string");
  requireInitializedNonterminal(state);
  requireOutcomeNode(state, nodeId, "NodeSucceeded");
  const pending = state.pendingCommits.get(nodeId);
  if (pending === undefined) throw new YianRangeError(`NodeSucceeded node ${reprText(nodeId)} has no pending pool_commit`);
  if (pending.valueJson === null && pending.take === null && !Object.hasOwn(options, "output")) {
    throw new YianTypeError(`NodeSucceeded of derived node ${reprText(nodeId)} needs the value it evaluated to (output)`);
  }
  return prepareSuccessTransition(
    state,
    new NodeSucceededRecord(nodeId, pending.seq, { messages: state.pendingMessages.get(nodeId)?.seq ?? null }),
    Object.hasOwn(options, "output") ? { output: options.output } : null,
  );
}

/**
 * Prepare a messages commit: the seqs of the steps `nodeId`'s new messages are made of
 * (`Node.messageSteps`), written after its output commit and before the success that accepts both.
 * The reducer rebuilds the value (`Node.rebuildMessages`) now, so a rebuild that fails appends
 * nothing.
 *
 * @param state An initialized nonterminal state with `nodeId` in flight and its output commit
 *   pending.
 * @param nodeId The exact id of the executing node; its kind produces messages.
 * @returns The canonical `PoolCommitRecord` under `messagesKey(nodeId)` holding `steps`, and its
 *   plan, with no observers.
 * @throws TypeError when `state` or `nodeId` has the wrong type.
 * @throws RangeError as `validateMessagesCommit`.
 */
export function prepareMessagesCommit(state: RunState, nodeId: string): PreparedTransition {
  if (!isExactly(state, RunState)) throw new YianTypeError("prepareMessagesCommit expects a RunState");
  if (typeof nodeId !== "string") throw new YianTypeError("node_id must be a string");
  requireInitializedNonterminal(state);
  if (state.flow.nodes.get(nodeId)?.producesMessages !== true) {
    throw new YianRangeError(`a messages commit by node ${reprText(nodeId)}, which produces no messages`);
  }
  return prepareRecord(state, new PoolCommitRecord(nodeId, messagesKey(nodeId), null, { steps: messageStepSeqs(state, nodeId) }));
}

/**
 * Prepare one selected route and its derived recursive skip closure.
 *
 * @param state An initialized nonterminal state with `nodeId` in flight.
 * @param nodeId The exact non-empty id of the executing router.
 * @param handle The exact non-empty handle the router selected.
 * @returns The canonical `NodeRoutedRecord` and a detached append-before-apply plan.
 * @throws TypeError when `state` or `nodeId` has the wrong type.
 * @throws RangeError when the state, the router or the frontier is invalid.
 * @throws NodeDataError when `handle` isn't a non-empty string or matches no outgoing edge;
 *   `original` holds the `TypeError` or `RangeError`.
 */
export function prepareNodeRouted(state: RunState, nodeId: string, handle: string): PreparedTransition {
  if (!isExactly(state, RunState)) throw new YianTypeError("prepareNodeRouted expects a RunState");
  if (typeof nodeId !== "string") throw new YianTypeError("node_id must be a string");
  if (!nodeId) throw new YianRangeError("node_id must be non-empty");
  if (typeof handle !== "string") throw new NodeDataError(new YianTypeError("handle must be a string"));
  if (!handle) throw new NodeDataError(new YianRangeError("handle must be non-empty"));
  requireInitializedNonterminal(state);
  return prepareRouteTransition(state, new NodeRoutedRecord(nodeId, handle), true);
}

/**
 * Prepare one terminal node failure with its canonical durable authority.
 *
 * @param state An initialized nonterminal state with the failing node in flight.
 * @param failure The semantic failure whose non-empty `nodeId` names the executing node.
 * @returns The canonical `NodeFailedRecord` and a detached append-before-apply plan.
 * @throws TypeError when `state` or `failure` isn't of its exact class.
 * @throws RangeError when the failure has no node id, or the state or the executing node isn't
 *   eligible to fail.
 */
export function prepareNodeFailed(state: RunState, failure: Failure): PreparedTransition {
  if (!isExactly(state, RunState)) throw new YianTypeError("prepareNodeFailed expects a RunState");
  if (!isExactly(failure, Failure)) throw new YianTypeError("prepareNodeFailed expects a Failure");
  requireInitializedNonterminal(state);
  // A node inside a flow call's scope fails the innermost such call, not the run.
  const caught = typeof failure.nodeId === "string" ? enclosingFlowCall(state, failure.nodeId) : null;
  const record = new NodeFailedRecord(failure, caught ?? {});
  return prepareFailureTransition(state, record);
}

/**
 * Prepare the failure of AGENT `nodeId`'s flow call `callId` whose scope can't grow (`failure`,
 * the growth's): the call fails and the agent goes on.
 *
 * @throws RangeError when `callId` isn't an open flow call of `nodeId` whose scope hasn't grown.
 */
export function prepareFlowCallFailed(state: RunState, nodeId: string, callId: string, failure: Failure): PreparedTransition {
  if (!isExactly(state, RunState)) throw new YianTypeError("prepareFlowCallFailed expects a RunState");
  requireInitializedNonterminal(state);
  const call = state.waits.calls.get(callId);
  if (call?.nodeId !== nodeId || !call.flow || call.state !== "open" || state.flowScopes.has(callId)) {
    throw new YianRangeError(`call ${reprText(callId)} is no open flow call of node ${reprText(nodeId)} waiting to grow`);
  }
  return prepareFailureTransition(state, new NodeFailedRecord(failure, { callId, scope: call.scope! }));
}

/**
 * The innermost grown flow call scope holding node `nodeId`, with its call; `null` for a node in
 * no such scope.
 */
function enclosingFlowCall(state: RunState, nodeId: string): EnclosingFlowCall | null {
  return enclosingFlowCalls(state, nodeId).at(-1) ?? null;
}

/**
 * The grown flow call scopes holding node `nodeId`, each with its call, outermost first: each
 * scope's id is a prefix of the next's.
 */
export function enclosingFlowCalls(state: RunState, nodeId: string): EnclosingFlowCall[] {
  const found: EnclosingFlowCall[] = [];
  for (const [callId, scope] of state.flowScopes) {
    if (nodeId.startsWith(`${scope}/`) && state.flow.nodes.has(`${scope}/${START_ID}`)) found.push({ callId, scope });
  }
  return found.sort((a, b) => a.scope.length - b.scope.length);
}

/** The ids of the registered calls whose nodes are in flow call scope `scope`. */
function scopeCalls(state: RunState, scope: string): string[] {
  return [...state.waits.calls.values()].filter((call) => call.nodeId.startsWith(`${scope}/`)).map((call) => call.callId);
}

/**
 * End flow call scope `scope` in place: every live node of it, a nested scope's included, leaves
 * the graph with its edges, values, starts, steps and pending commits. A scope's nodes read nothing
 * outside it and nothing outside reads them, so no other node's edges change; the waits fold ends
 * its waits and calls.
 */
function retireScope(state: RunState, scope: string): void {
  const prefix = `${scope}/`;
  const flow = state.flow;
  const retired = new Set([...flow.nodes.keys()].filter((nodeId) => nodeId.startsWith(prefix)));
  if (retired.size === 0) return;
  const index = state.growthIndex;
  for (const nodeId of retired) {
    if (index === null) break;
    for (const name of index.names.get(nodeId) ?? []) index.referrers.get(name)?.delete(nodeId);
    index.names.delete(nodeId);
    const owner = state.growthOwner.get(nodeId);
    if (owner !== undefined) index.grown.get(owner)?.delete(nodeId);
    index.grown.delete(nodeId);
    index.referrers.delete(nodeId);
  }
  flow.edges = flow.edges.filter((edge) => {
    if (!retired.has(edge.from) && !retired.has(edge.to)) return true;
    state.edgeState.delete(edge.id);
    return false;
  });
  const ready = state.ready.filter((nodeId) => !retired.has(nodeId));
  state.ready.splice(0, state.ready.length, ...ready);
  for (const nodeId of retired) {
    flow.nodes.delete(nodeId);
    flow.wiring.delete(nodeId);
    flow.incomingEdges.delete(nodeId);
    flow.outgoingEdges.delete(nodeId);
    state.nodeState.delete(nodeId);
    state.unknownIncoming.delete(nodeId);
    state.pool.store.delete(nodeId);
    state.producers.delete(nodeId);
    state.pool.store.delete(messagesKey(nodeId));
    state.producers.delete(messagesKey(nodeId));
    state.depth.delete(nodeId);
    state.wiringOverrides.delete(nodeId);
    state.growthOwner.delete(nodeId);
    state.inFlight.delete(nodeId);
    state.acceptedStarts.delete(nodeId);
    deletePendingCommit(state, nodeId);
    state.pendingMessages.delete(nodeId);
    if (state.nodeStarts.has(nodeId)) forgetNodeSteps(state, nodeId);
    state.touched.add(nodeId);
  }
  state.deferredPrune = new Set([...state.deferredPrune].filter((nodeId) => !retired.has(nodeId)));
}

/**
 * Prepare a recovery segment from the state's ordered unfinished starts.
 *
 * The retry list comes only from the insertion-ordered `state.inFlight` (a waiting node isn't in
 * flight, so it isn't retried), and the closed calls are the retried agents' open calls; the
 * caller chooses only the worker count of the new segment, and whether its host checks agent tool
 * calls.
 *
 * @param state An initialized nonterminal state rebuilt through a complete log prefix.
 * @param options.numWorkers The exact non-negative worker count; zero selects serial execution.
 * @param options.gated Whether the segment's host checks each agent tool call before it runs
 *   (default `false`); a gated run's resume must say so.
 * @returns The canonical `RunResumedRecord`, whose retries keep dispatch order, and its observers:
 *   `RunResumed`, then a `CallClosed` for each closed call.
 * @throws TypeError when `state` has the wrong type or the worker count isn't a safe integer.
 * @throws RangeError when the worker count is negative, the state is uninitialized or terminal, or
 *   the run is gated and `gated` isn't `true`.
 */
export function prepareRunResumed(state: RunState, options: { numWorkers: number; gated?: boolean }): PreparedTransition {
  if (!isExactly(state, RunState)) throw new YianTypeError("prepareRunResumed expects a RunState");
  const { numWorkers, gated = false } = options;
  requireWorkerCount(numWorkers);
  requireInitializedNonterminal(state);
  return prepareRecord(state, new RunResumedRecord([...state.inFlight], numWorkers, retriedAgentCalls(state), { gated }));
}

/**
 * Prepare recording that the host stopped the run, naming the in-flight nodes in dispatch order.
 *
 * The record isn't terminal and changes nothing but the sequence: steps may still follow it, and
 * a later `RunResumed` retries the nodes it names.
 *
 * @param state An initialized nonterminal state.
 * @param reason Why the run stopped.
 * @param message The reason's text, such as the callback's error message.
 * @returns The canonical `RunStoppedRecord` and its plan, with no observers.
 * @throws TypeError when `state` has the wrong type or `reason` or `message` isn't a string.
 * @throws RangeError when the state is uninitialized or terminal, or `reason` is unknown.
 */
export function prepareRunStopped(state: RunState, reason: RunStopReason, message: string): PreparedTransition {
  if (!isExactly(state, RunState)) throw new YianTypeError("prepareRunStopped expects a RunState");
  requireInitializedNonterminal(state);
  return prepareRecord(state, new RunStoppedRecord(reason, message, [...state.inFlight]));
}

/**
 * Prepare moving an in-flight node to the waiting set: it holds no worker until `node_woken`.
 *
 * @param state An initialized nonterminal state with `nodeId` in flight and no pending commit.
 * @param nodeId The node whose evaluation ended waiting.
 * @param options.callIds Every call the node waits on: each open call it registered since its
 *   last wake or that was still open at it (a timeout wake leaves the others open), and the call
 *   `waits` registers.
 * @param options.waits The take or sleep call this record registers, at most one; none by default.
 * @param options.steerInbox The steer inbox the node opened, which an interrupt of that inbox
 *   reaches while it waits; none by default.
 * @returns The canonical `NodeWaitingRecord`, its plan and its `NodeWaiting` observer.
 * @throws TypeError when an argument has the wrong type.
 * @throws RangeError when the record breaks a wait rule (see `validateNodeWaiting`).
 */
export function prepareNodeWaiting(
  state: RunState,
  nodeId: string,
  options: { callIds: readonly string[]; waits?: readonly WaitEntry[]; steerInbox?: string | null },
): PreparedTransition {
  if (!isExactly(state, RunState)) throw new YianTypeError("prepareNodeWaiting expects a RunState");
  if (typeof nodeId !== "string") throw new YianTypeError("node_id must be a string");
  const record = new NodeWaitingRecord(nodeId, options.callIds, {
    waits: options.waits ?? [],
    steerInbox: options.steerInbox ?? null,
  });
  return prepareRecord(state, record);
}

/**
 * Prepare moving a waiting node back in flight, timing out `timedOut` (calls whose deadline the
 * engine saw pass; the reducer reads no clock).
 *
 * @param state An initialized nonterminal state in which `nodeId` waits.
 * @param nodeId The waiting node.
 * @param timedOut Open calls of the node with a deadline; none by default.
 * @returns The canonical `NodeWokenRecord`, its plan and its observers: `NodeWoken`, then a
 *   `CallClosed` for each timed-out host call.
 * @throws TypeError when an argument has the wrong type.
 * @throws RangeError when the node isn't waiting, a timed-out id isn't an open call of it with a
 *   deadline, or, with no `timedOut` and no interrupt, it still waits on an open call.
 */
export function prepareNodeWoken(state: RunState, nodeId: string, timedOut: readonly string[] = []): PreparedTransition {
  if (!isExactly(state, RunState)) throw new YianTypeError("prepareNodeWoken expects a RunState");
  if (typeof nodeId !== "string") throw new YianTypeError("node_id must be a string");
  return prepareRecord(state, new NodeWokenRecord(nodeId, timedOut));
}

/**
 * Prepare recording that the run waits: nothing runs or is ready, and every unsettled node waits
 * on an open call.
 *
 * @returns The canonical `RunWaitingRecord` naming the waiting nodes in `node_waiting` order, its
 *   plan and its `RunWaiting` observer.
 * @throws TypeError when `state` has the wrong type.
 * @throws RangeError when a node is in flight or ready, none waits, one is wakeable, or the last
 *   frontier record is already a `run_waiting`.
 */
export function prepareRunWaiting(state: RunState): PreparedTransition {
  if (!isExactly(state, RunState)) throw new YianTypeError("prepareRunWaiting expects a RunState");
  requireInitializedNonterminal(state);
  requireWaitingQuiescence(state, "RunWaiting");
  return prepareRecord(state, new RunWaitingRecord([...state.waits.waiting.keys()]));
}

/** The frontier records `prepareRecord` validates and plans itself. */
const FRONTIER_RECORDS = [
  NodeStartedRecord,
  RunResumedRecord,
  NodeStepRecord,
  RunStoppedRecord,
  NodeWaitingRecord,
  NodeWokenRecord,
  RunWaitingRecord,
  InboxClosedRecord,
  InboxWithdrawnRecord,
  InterruptedRecord,
  BackgroundSettledRecord,
  BackgroundCancelledRecord,
  BackgroundAttachedRecord,
] as const;

/**
 * Validate one supported authoritative record against the current frontier.
 *
 * This is the shared reducer seam for live dispatch and historical replay. Every record requires an
 * initialized nonterminal state.
 *
 * @param state The initialized reducer state immediately before `record`.
 * @param record One supported graph or frontier record.
 * @param options.growBuilder Required only for `NodeExpandedRecord` replay; rebuilds and verifies
 *   the recorded fragment through the same injected path used live.
 * @returns The canonically copied record, its frozen plan and its observers.
 * @throws TypeError when `state` has the wrong type or the record is unsupported here.
 * @throws RangeError when the record isn't the exact next transition for this state.
 */
export function prepareRecord(
  state: RunState,
  record: RunRecord,
  options: { growBuilder?: GrowBuilder | null } = {},
): PreparedTransition {
  if (!isExactly(state, RunState)) throw new YianTypeError("prepareRecord expects a RunState");
  requireInitializedNonterminal(state);

  if (isExactly(record, PoolCommitRecord)) {
    if (!state.inputsCommitted) {
      validateInitialCommit(state, record);
      return prepareCommitTransition(state, record, "initial");
    }
    if (record.steps !== null) {
      return prepareCommitTransition(state, record, "messages", validateMessagesCommit(state, record));
    }
    if (record.take !== null) {
      validateTakeCommit(state, record);
      return prepareCommitTransition(state, record, "node");
    }
    // `<START>.<name>` can't be a node id (ids hold no dot), so the prefix alone picks a send.
    if (record.key.startsWith(sendKey(state, ""))) {
      validateSend(state, record);
      return prepareCommitTransition(state, record, "send");
    }
    if (record.sendKey !== null) throw new YianRangeError("only a send holds a send key");
    if (record.by !== null) throw new YianRangeError("only a send holds by");
    // A key the flow doesn't hold yet is a child START the spawner's expansion is about to add.
    const expansion = !state.flow.nodes.has(record.key) && state.flow.nodes.get(record.nodeId)?.isSpawner === true;
    if (expansion) validateExpansionCommit(state, record);
    else validateNodeCommit(state, record);
    return prepareCommitTransition(state, record, expansion ? "expansion" : "node");
  }
  if (!state.inputsCommitted) {
    throw new YianRangeError("the run start is incomplete: only its pool_commit records may follow RunStarted");
  }
  if (isExactly(record, RunCancelledRecord) || isExactly(record, RunFailedRecord)) {
    return prepareEndingTransition(state, record);
  }
  if (isExactly(record, NodeSucceededRecord)) {
    validateSuccessCommit(state, record);
    return prepareSuccessTransition(state, record);
  }
  if (isExactly(record, NodeRoutedRecord)) {
    return prepareRouteTransition(state, record, false);
  }
  if (isExactly(record, NodeExpandedRecord)) {
    if (typeof options.growBuilder !== "function") {
      throw new YianTypeError("NodeExpandedRecord replay requires a callable grow_builder");
    }
    return prepareGrowthRecord(state, record, options.growBuilder);
  }
  if (isExactly(record, NodeFailedRecord)) return prepareFailureTransition(state, record);
  if (!FRONTIER_RECORDS.some((cls) => isExactly<RunRecord>(record, cls))) {
    const name = (record as { constructor?: { name?: unknown } } | null)?.constructor?.name;
    throw new YianTypeError(`unsupported run record for state preparation: ${String(name)}`);
  }

  const { envelopeJson, envelope, canonical } = canonicalEnvelope(state, record, FRONTIER_RECORDS, "frontier");
  let delta: FrontierPlan["delta"];
  if (isExactly(canonical, NodeStartedRecord)) {
    validateNodeStarted(state, canonical);
    delta = { kind: "started", nodeId: canonical.nodeId };
  } else if (isExactly(canonical, RunResumedRecord)) {
    validateRunResumed(state, canonical);
    delta = {
      kind: "resumed",
      retryNodeIds: canonical.retryNodeIds,
      numWorkers: canonical.numWorkers,
      closedCalls: canonical.closedCalls,
      gated: canonical.gated,
    };
  } else if (isExactly(canonical, NodeStepRecord)) {
    validateNodeStep(state, canonical);
    // The decoded copy keeps the applied step apart from the returned record.
    delta = {
      kind: "step",
      nodeId: canonical.nodeId,
      step: canonicalSeed(canonical.step)[1] as JsonObject,
      closedCalls: bornClosedCalls(state, canonical),
    };
  } else if (isExactly(canonical, RunStoppedRecord)) {
    validateRunStopped(state, canonical);
    delta = { kind: "stopped", nodeIds: canonical.nodeIds };
  } else if (isExactly(canonical, NodeWaitingRecord)) {
    validateNodeWaiting(state, canonical);
    delta = { kind: "waiting", nodeId: canonical.nodeId };
  } else if (isExactly(canonical, NodeWokenRecord)) {
    validateNodeWoken(state, canonical);
    delta = { kind: "woken", nodeId: canonical.nodeId, closedCalls: hostCalls(state, canonical.timedOut) };
  } else if (isExactly(canonical, RunWaitingRecord)) {
    validateRunWaiting(state, canonical);
    delta = { kind: "runWaiting", nodeIds: canonical.nodeIds };
  } else if (isExactly(canonical, InboxWithdrawnRecord)) {
    // Before the close: it has every field a close has, so the close's guard would narrow it away.
    validateInboxWithdrawn(state, canonical);
    delta = { kind: "withdrawn", inbox: canonical.inbox, events: canonical.events };
  } else if (isExactly(canonical, InterruptedRecord)) {
    // Before the close: an interrupt has every field a close has, so the close's guard would narrow it away.
    validateInterrupted(state, canonical);
    const closing = canonical.nodes.flatMap((nodeId) => interruptedCalls(state.waits, nodeId));
    // Only an open flow call has a scope: a released call is a hold's, which grew none.
    const scopes = closing.flatMap((call) => (call.scope === null ? [] : [call.scope]));
    // The host calls of the ended scopes close with the interrupted ones.
    const ended = scopes.flatMap((scope) => scopeCalls(state, scope));
    delta = {
      kind: "interrupted",
      nodeIds: canonical.nodes,
      closedCalls: hostCalls(state, [...closing.map((call) => call.callId), ...ended]),
      scopes,
    };
  } else if (isExactly(canonical, BackgroundSettledRecord)) {
    const refused = settleRefusal(state, canonical);
    if (refused !== null) throw new YianRangeError(refused.message);
    delta = { kind: "backgroundSettled", handle: canonical.handle };
  } else if (isExactly(canonical, BackgroundCancelledRecord)) {
    const refused = cancelRefusal(state, canonical);
    if (refused !== null) throw new YianRangeError(refused);
    delta = { kind: "backgroundCancelled", handles: canonical.handles };
  } else if (isExactly(canonical, BackgroundAttachedRecord)) {
    const refused = attachRefusal(state, canonical);
    if (refused !== null) throw new YianRangeError(refused.message);
    delta = { kind: "backgroundAttached", handle: canonical.handle };
  } else if (isExactly(canonical, InboxClosedRecord)) {
    validateInboxClosed(state, canonical);
    delta = { kind: "inboxClosed", inbox: canonical.inbox };
  } else {
    // `canonicalEnvelope` refused every other class.
    throw new YianTypeError("frontier envelope decoded to a different record kind");
  }

  const plan: FrontierPlan = Object.freeze({
    kind: "frontier",
    ...planAnchors(state, envelopeJson),
    delta: Object.freeze(delta),
  });
  return new PreparedTransition(canonical, envelope.runId, envelope.seq, plan, frontierObservers(canonical, delta));
}

/**
 * The events one frontier record publishes. `record` is the canonical record `delta` was planned
 * from, of the class its kind names.
 */
function frontierObservers(record: RunRecord, delta: FrontierPlan["delta"]): RunEvent[] {
  const closed = (reason: CloseReason) =>
    "closedCalls" in delta ? delta.closedCalls.map((callId) => new CallClosed({ callId, reason })) : [];
  switch (delta.kind) {
    case "started":
      return [new NodeStarted({ nodeId: delta.nodeId })];
    case "resumed":
      return [new RunResumed(), ...closed("crashed")];
    case "step": {
      // A step is node-owned detail; no observer event announces it, except a hold, and a host call
      // registered closed is announced closed.
      const { nodeId, step } = record as NodeStepRecord;
      if (step["kind"] !== "pending" || step["held"] !== true) return closed("interrupted");
      return [new CallHeld({ nodeId, callId: String(step["call_id"]), tool: String(step["tool"]) }), ...closed("interrupted")];
    }
    case "waiting": {
      const { nodeId, callIds } = record as NodeWaitingRecord;
      return [new NodeWaiting({ nodeId, callIds })];
    }
    case "woken": {
      const { nodeId, timedOut } = record as NodeWokenRecord;
      return [new NodeWoken({ nodeId, timedOut }), ...closed("timed_out")];
    }
    case "runWaiting":
      return [new RunWaiting({ nodeIds: delta.nodeIds })];
    case "interrupted": {
      // The scopes the reducer retires, so the event and the state can't disagree.
      const { inbox, nodes } = record as InterruptedRecord;
      return [new Interrupted({ inbox, nodes, scopes: delta.scopes }), ...closed("interrupted")];
    }
    case "stopped":
    case "inboxClosed":
    case "withdrawn":
    case "backgroundSettled":
    case "backgroundCancelled":
    case "backgroundAttached":
      return [];
  }
}

/**
 * Encode `record` as `state`'s next envelope under `runId` (the state's own by default) and decode
 * it back, so the prepared record is exactly what either log will retain. The public envelope
 * codec is the sole payload authority.
 *
 * @param classes The record classes the caller plans; `what` names them in the error.
 * @returns The canonical envelope text, the decoded envelope and its record.
 * @throws RangeError when the state has no run id.
 */
function canonicalEnvelope<C extends abstract new (...args: never[]) => RunRecord>(
  state: RunState,
  record: RunRecord,
  classes: readonly C[],
  what: string,
  runId: string | null = state.runId,
): { envelopeJson: string; envelope: RecordEnvelope; canonical: InstanceType<C> } {
  // Established by the initialized-state check, or by `prepareRunStarted`'s data.
  if (typeof runId !== "string") throw new YianRangeError("run state is not initialized");
  const envelopeJson = encodeRecord(new RecordEnvelope(SCHEMA_VERSION, runId, state.nextSequence, record));
  const envelope = decodeRecord(envelopeJson);
  // An exhaustive codec invariant.
  if (!classes.some((cls) => isExactly(envelope.record, cls))) {
    throw new YianTypeError(`${what} envelope decoded to a different record kind`);
  }
  return { envelopeJson, envelope, canonical: envelope.record as InstanceType<C> };
}

/** The anchors of a plan prepared against `state` for its envelope. */
function planAnchors(state: RunState, envelopeJson: string): PlanAnchors {
  const { startId, endId } = state.flow;
  return {
    originatingState: state,
    originatingFlow: state.flow,
    envelopeJson,
    startId,
    startNode: state.flow.nodes.get(startId)!,
    endId,
    endNode: state.flow.nodes.get(endId) ?? null,
  };
}

/** Freeze one commit's plan and its canonical public record; `messagesJson` is a messages commit's value. */
function prepareCommitTransition(
  state: RunState,
  record: PoolCommitRecord,
  commitKind: CommitKind,
  messagesJson: string | null = null,
): PreparedTransition {
  const { envelopeJson, envelope, canonical } = canonicalEnvelope(state, record, [PoolCommitRecord], "pool-commit");
  const plan: CommitPlan = Object.freeze({
    kind: "commit",
    ...planAnchors(state, envelopeJson),
    nodeId: canonical.nodeId,
    key: canonical.key,
    valueJson: canonical.value === null ? null : logJson(canonical.value),
    from: canonical.from,
    take: canonical.take,
    commitKind,
    messagesJson,
  });
  const observers =
    commitKind === "send" ? [new InboxSent({ inbox: sendInbox(state, canonical.key), seq: envelope.seq, by: canonical.by })] : [];
  return new PreparedTransition(canonical, envelope.runId, envelope.seq, plan, observers);
}

/** Freeze one fully validated success delta and its canonical public record. */
function prepareSuccessTransition(
  state: RunState,
  record: NodeSucceededRecord,
  live: { readonly output: unknown } | null = null,
): PreparedTransition {
  requireFlowNode(state, record.nodeId);
  if (state.flow.nodes.get(record.nodeId)!.producesMessages && !state.pendingMessages.has(record.nodeId)) {
    throw new YianRangeError(`node_succeeded of ${reprText(record.nodeId)} has no messages commit to accept`);
  }
  // The caller checked that the record names the node's pending commit.
  let pending = state.pendingCommits.get(record.nodeId)!;
  if (pending.take !== null) {
    // A take commit holds pointers; its value is the events it consumed, rebuilt from the inbox store.
    pending = { ...pending, valueJson: takeValueJson(state, pending, state.flow.nodes.get(record.nodeId)!) };
  } else if (pending.valueJson === null) {
    // A derived commit: the pool now holds what its binding read.
    const valueJson = rebuildCommit(state, record.nodeId, pending.key, pending.from!);
    // Live, a binding that read a name its `from` missed rebuilds to another value.
    if (live !== null) requireEvaluated(state, `derived node ${reprText(record.nodeId)}`, pending, valueJson, live.output);
    pending = { ...pending, valueJson };
  }
  const delta = prepareSuccessDelta(state, record, pending);
  const terminal = prepareTerminalDelta(state, {
    completingNodeId: delta.nodeId,
    newlyReadyIds: delta.newlyReadyIds,
    pendingCommitTarget: delta.commitTarget,
    pendingValueJson: delta.valueJson,
    terminalUnreachableFailure: state.terminalUnreachableFailure,
  });
  const { envelopeJson, envelope, canonical } = canonicalEnvelope(state, record, [NodeSucceededRecord], "node-success");
  const files = fileReadingType(state.flow.nodes.get(delta.commitTarget)!);
  const plan: SuccessPlan = Object.freeze({
    kind: "success",
    ...planAnchors(state, envelopeJson),
    delta,
    terminal,
    files,
  });
  return new PreparedTransition(canonical, envelope.runId, envelope.seq, plan, materializeSuccess(plan).observers);
}

/**
 * Freeze one fully validated route delta and its canonical public record.
 *
 * `deriveTerminalFailure` is set for a live route, which derives the terminal failure its skip
 * closure first proves; a replayed route checks the one its record carries instead.
 */
function prepareRouteTransition(
  state: RunState,
  record: NodeRoutedRecord,
  deriveTerminalFailure: boolean,
): PreparedTransition {
  validateRouteRecord(state, record);
  requireFlowNode(state, record.nodeId);
  const route = prepareRouteDelta(state, record, deriveTerminalFailure);
  const causalFailure = route.causalFailure;
  let delta = route.delta;
  // The record keeps its terminal failure through `retainFailure`, which rebuilds each origin as a
  // plain `OriginRef`: the wire's single-key identity shape.
  const recordForWire = new NodeRoutedRecord(record.nodeId, record.handle, { terminalFailure: causalFailure });
  const { envelopeJson, envelope, canonical } = canonicalEnvelope(state, recordForWire, [NodeRoutedRecord], "node-route");
  if (causalFailure !== null) {
    if (canonical.terminalFailure === null) throw new YianRangeError("causal route lost its terminal failure");
    delta = Object.freeze({ ...delta, terminalUnreachableFailure: canonical.terminalFailure });
  }
  const terminal = prepareTerminalDelta(state, {
    completingNodeId: delta.nodeId,
    newlyReadyIds: delta.newlyReadyIds,
    pendingCommitTarget: null,
    pendingValueJson: null,
    terminalUnreachableFailure: delta.terminalUnreachableFailure,
  });
  const plan: RoutePlan = Object.freeze({
    kind: "route",
    ...planAnchors(state, envelopeJson),
    delta,
    terminal,
  });
  return new PreparedTransition(canonical, envelope.runId, envelope.seq, plan, materializeRoute(plan).observers);
}

/** Freeze one validated terminal failure and its canonical public record. */
function prepareFailureTransition(state: RunState, record: NodeFailedRecord): PreparedTransition {
  validateFailureRecord(state, record);
  if (record.callId !== null) return prepareFlowFailureTransition(state, record);
  // The record already holds its failure through `retainFailure`, which rebuilds each origin as a
  // plain `OriginRef`: the wire's single-key identity shape.
  const { envelopeJson, envelope, canonical } = canonicalEnvelope(state, record, [NodeFailedRecord], "node-failure");
  const failure = canonical.failure;
  const closedCalls = openHostCalls(state);
  const plan: FailurePlan = Object.freeze({
    kind: "failure",
    ...planAnchors(state, envelopeJson),
    failure,
    closedCalls,
  });
  return new PreparedTransition(canonical, envelope.runId, envelope.seq, plan, failureObservers(failure, closedCalls));
}

/**
 * Freeze one ending record, a cancel or a failure at quiescence with nodes waiting, and its
 * canonical public record.
 */
function prepareEndingTransition(state: RunState, record: RunCancelledRecord | RunFailedRecord): PreparedTransition {
  if (isExactly(record, RunFailedRecord)) validateRunFailed(state, record);
  const { envelopeJson, envelope, canonical } = canonicalEnvelope(state, record, [RunCancelledRecord, RunFailedRecord], "ending");
  const failure = isExactly(canonical, RunFailedRecord) ? canonical.failure : null;
  const closedCalls = openHostCalls(state);
  const plan: EndingPlan = Object.freeze({
    kind: "ending",
    ...planAnchors(state, envelopeJson),
    failure,
    closedCalls,
  });
  return new PreparedTransition(canonical, envelope.runId, envelope.seq, plan, materializeEnding(plan).observers);
}

/** The open host calls of the run, in registration order: those a terminal record closes. */
function openHostCalls(state: RunState): string[] {
  return hostCalls(
    state,
    [...state.waits.calls.values()].filter((call) => call.state === "open").map((call) => call.callId),
  );
}

/**
 * Prepare one canonical flat graph expansion without mutating live state, unplanned: the engine
 * plans every growth (`planExpansion`, then `prepareExpandedFromPlan`); this entry point serves
 * direct reducer callers and tests.
 *
 * @param state An initialized nonterminal state with `nodeId` in flight.
 * @param nodeId The exact executing spawner id, including a dynamic LOOP driver clone id.
 * @param grow The seed-first expansion description and its dynamic-overlay prune set.
 * @param growBuilder The injected compile-owned interpreter from a copy of the spawner and the
 *   canonical seed to one self-contained `Flow` fragment.
 * @returns The canonical `NodeExpandedRecord` and its detached append-before-apply plan.
 * @throws GrowthRejected when the node-produced prune set or seed, the returned fragment, the
 *   growth budget or the requested prune policy is invalid; `original` holds the exact error.
 * @throws TypeError when a carrier or the builder has the wrong type, or the builder doesn't
 *   return a `Flow`.
 * @throws RangeError when the live state, the spawner, the topology or another host invariant is
 *   invalid.
 */
export function prepareExpanded(state: RunState, nodeId: string, grow: Grow, growBuilder: GrowBuilder): PreparedTransition {
  const { seedWire, fragment, validatedFragment } = liveGrowth(state, nodeId, grow, growBuilder);
  // `liveGrowth` checked the spawner, and the record's constructor its carriers.
  requireFlowNode(state, nodeId);
  const pruneIds = [...grow.prune].sort(compareCodeUnits);
  const digest = expansionDigest(fragment);
  return prepareGrowthTransition(state, new NodeExpandedRecord(nodeId, pruneIds, digest), fragment, {
    actualDigest: digest,
    validatedFragment,
    grown: null,
    seed: seedWire,
    commits: null,
  });
}

/**
 * Return the calls of `callIds` that are open AGENT flow calls of `nodeId` whose scope hasn't
 * grown yet, in order: what the engine grows before the node waits.
 */
export function ungrownFlowCalls(state: RunState, nodeId: string, callIds: readonly string[]): string[] {
  return callIds.filter((callId) => {
    const call = state.waits.calls.get(callId);
    return call?.nodeId === nodeId && call.flow && call.state === "open" && !state.flowScopes.has(callId);
  });
}

/**
 * Prepare the growth of AGENT `nodeId`'s flow call `callId`: the called flow's clone at its scope
 * `<agent>/<grant>#<k>`, its START seeded with the call's arguments (`flowToolSubgraph`), the agent
 * staying in flight. The record is a `NodeExpandedRecord` naming the call; its seed is the call's
 * `pending` step, so it writes no expansion commit.
 *
 * @throws GrowthRejected when the scope can't grow: a malformed fragment, or one past the run's
 *   node budget.
 * @throws RangeError when `callId` isn't an open flow call of the in-flight `nodeId` whose scope
 *   hasn't grown.
 */
export function prepareFlowExpanded(
  state: RunState,
  nodeId: string,
  callId: string,
  growBuilder: GrowBuilder,
): PreparedTransition {
  if (!isExactly(state, RunState)) throw new YianTypeError("prepareFlowExpanded expects a RunState");
  requireInitializedNonterminal(state);
  const { seed, fragment } = flowCallGrowth(state, nodeId, callId, growBuilder);
  const validatedFragment = validateGrowthFragment(state, fragment);
  const digest = expansionDigest(fragment);
  const record = new NodeExpandedRecord(nodeId, [], digest, { callId });
  return prepareGrowthTransition(state, record, fragment, {
    actualDigest: digest,
    validatedFragment,
    grown: null,
    seed,
    commits: [],
  });
}

/**
 * Validate AGENT flow call `callId` of `nodeId` for its scope's growth and build that scope from
 * the call's `pending` step: its seed `{tool, arguments, scope}` and its fragment.
 *
 * @throws RangeError when the node isn't in flight, or the call isn't its open flow call, or its
 *   scope has grown.
 * @throws GrowthRejected as the builder rejects the seed.
 */
function flowCallGrowth(
  state: RunState,
  nodeId: string,
  callId: string,
  growBuilder: GrowBuilder,
): { seed: JsonValue; fragment: Flow } {
  if (!state.inFlight.has(nodeId) || state.nodeState.get(nodeId) !== NodeState.UNKNOWN) {
    throw new YianRangeError(`a flow call's scope grows only from its in-flight node, not ${reprText(nodeId)}`);
  }
  requireNoPendingCommit(state, nodeId, "NodeExpanded");
  const call = state.waits.calls.get(callId);
  if (call === undefined || call.nodeId !== nodeId || !call.flow) {
    throw new YianRangeError(`call ${reprText(callId)} is no flow call of node ${reprText(nodeId)}`);
  }
  if (call.state !== "open") throw new YianRangeError(`flow call ${reprText(callId)} is already ${settledText(call)}`);
  if (state.flowScopes.has(callId)) throw new YianRangeError(`flow call ${reprText(callId)}'s scope has grown already`);
  const step = pendingStepOf(state, call)!;
  const seed: JsonValue = { tool: call.tool, arguments: step["arguments"] as JsonObject, scope: call.scope! };
  const [, builderSeed] = canonicalSeed(seed);
  return { seed, fragment: buildGrowthFragment(state.flow.nodes.get(nodeId)!, builderSeed, growBuilder) };
}

/** The scope a flow call's growth spliced: its START's callsite. */
function flowScopeOf(delta: GrowthDelta): string {
  return delta.fragmentStartId.slice(0, -`/${START_ID}`.length);
}

/**
 * Prepare a planned expansion (`planExpansion`) once its expansion commits are written: the growth
 * must equal the one its commits' `from` rebuilds.
 *
 * @param state The state the plan was made against.
 * @param planned The plan.
 * @returns The canonical `NodeExpandedRecord` and its detached append-before-apply plan.
 * @throws RangeError when `state` or its flow isn't the plan's, records other than its expansion
 *   commits followed the plan, the growth differs from its rebuild, or as `prepareExpanded`.
 */
export function prepareExpandedFromPlan(state: RunState, planned: PlannedExpansion): PreparedTransition {
  if (state !== planned.state || state.flow !== planned.flow) {
    throw new YianRangeError(`the planned expansion of ${reprText(planned.spawnerId)} belongs to another run state`);
  }
  // Only its expansion commits may follow the plan, so the spawner and the topology it checked
  // still hold: they change neither.
  if (state.nextSequence !== planned.sequence + planned.commits.length) {
    throw new YianRangeError(`the planned expansion of ${reprText(planned.spawnerId)} is stale`);
  }
  requireFlowNode(state, planned.spawnerId);
  requireRebuiltGrowth(state, planned);
  const { spawnerId, seed, pruneIds, fragment, validatedFragment, grown, digest, commits } = planned;
  return prepareGrowthTransition(state, new NodeExpandedRecord(spawnerId, pruneIds, digest), fragment, {
    actualDigest: digest,
    validatedFragment,
    grown,
    seed,
    commits,
  });
}

/** A live spawner's growth, validated and built once for its expansion commits and its `NodeExpanded`. */
export interface PlannedExpansion {
  /** The state the plan was made against, and its flow; the plan is refused on any other. */
  readonly state: RunState;
  readonly flow: CompiledFlow;
  /** The state's next sequence when planned; only the expansion commits may follow. */
  readonly sequence: number;
  readonly spawnerId: string;
  /** The canonical seed. */
  readonly seed: JsonValue;
  /** The sorted prune ids. */
  readonly pruneIds: readonly string[];
  readonly fragment: Flow;
  readonly validatedFragment: ValidatedFragment;
  /** The topology change the plan checked, which the expansion applies. */
  readonly grown: GrownTopology;
  readonly digest: string;
  /**
   * The commits the expansion writes before its `NodeExpanded`: each START of the fragment (its
   * own, then each child boundary's) whose constant wiring binds, with the value it binds. A START
   * whose wiring doesn't bind gets none; it fails when it runs.
   */
  readonly commits: readonly (readonly [string, TypedWire])[];
}

/**
 * Validate and build a live spawner's growth once, running every check its `NodeExpanded` makes,
 * so a growth rejected after its commits are written can't leave the spawner with commits only its
 * expansion admits. Write `commits` (`prepareExpansionCommit`), then pass the plan to
 * `prepareExpandedFromPlan`.
 *
 * @param state An initialized nonterminal state with `nodeId` in flight.
 * @throws GrowthRejected, TypeError or RangeError as `prepareExpanded`.
 */
export function planExpansion(state: RunState, nodeId: string, grow: Grow, growBuilder: GrowBuilder): PlannedExpansion {
  const { seedWire, fragment, validatedFragment } = liveGrowth(state, nodeId, grow, growBuilder);
  const pruneIds = [...grow.prune].sort(compareCodeUnits);
  const digest = expansionDigest(fragment);
  const grown = prepareGrowthTopology(state, new NodeExpandedRecord(nodeId, pruneIds, digest), fragment, validatedFragment);
  return Object.freeze({
    state,
    flow: state.flow,
    sequence: state.nextSequence,
    grown,
    spawnerId: nodeId,
    seed: seedWire,
    pruneIds: Object.freeze(pruneIds),
    fragment,
    validatedFragment,
    digest,
    commits: Object.freeze(expansionValues(fragment)),
  });
}

/**
 * Require a live growth to equal the one its expansion commits' shared `from` rebuilds (the
 * spawner's binding and pure `forward`, as a replay runs them): its canonical seed and prune ids.
 * A binding that read a name its `from` missed fails here, before anything replays the log.
 *
 * @throws RangeError naming the spawner when they differ.
 */
function requireRebuiltGrowth(state: RunState, planned: PlannedExpansion): void {
  const { spawnerId } = planned;
  const { seed, pruneIds } = rebuildGrowth(state, spawnerId, pendingExpansion(state, spawnerId)[0]?.from ?? null);
  if (logJson(seed) !== logJson(planned.seed) || !sameItems(pruneIds, planned.pruneIds)) {
    throw new YianRangeError(`spawner ${reprText(spawnerId)} grew another seed than its expansion commits' from rebuilds`);
  }
}

/**
 * Prepare one of a spawner's expansion commits (see `planExpansion`): it holds the spawner's
 * `from` and waits under the child START `key` until the spawner's `NodeExpanded` admits it with
 * the START's value, and the child START's success names it.
 *
 * @param from The spawner's sources, as a derived commit holds them.
 * @throws RangeError when the spawner isn't in flight, `key` is already in the flow or has a
 *   pending commit (see `prepareRecord`).
 */
export function prepareExpansionCommit(
  state: RunState,
  spawnerId: string,
  key: string,
  from: ReadonlyMap<string, number>,
): PreparedTransition {
  // The record leaves the value out; the spawner's NodeExpanded rebuilds it, live as on replay.
  return prepareRecord(state, new PoolCommitRecord(spawnerId, key, null, { from }));
}

/** Validate a live spawner's growth and build its fragment, before any record is written. */
function liveGrowth(
  state: RunState,
  nodeId: string,
  grow: Grow,
  growBuilder: GrowBuilder,
): { seedWire: JsonValue; fragment: Flow; validatedFragment: ValidatedFragment } {
  if (!isExactly(state, RunState)) throw new YianTypeError("prepareExpanded expects a RunState");
  if (typeof nodeId !== "string") throw new YianTypeError("node_id must be a string");
  if (!nodeId) throw new YianRangeError("node_id must be non-empty");
  if (!isExactly(grow, Grow)) throw new YianTypeError("grow must be a Grow");
  if (typeof growBuilder !== "function") throw new YianTypeError("grow_builder must be callable");
  // `Grow` always copies `prune` into a new `Set`, so only its items need checking.
  for (const pruneId of grow.prune as ReadonlySet<unknown>) {
    if (typeof pruneId !== "string") raiseGrowthRejected(new YianTypeError("Grow.prune must contain only strings"));
  }
  for (const pruneId of grow.prune) {
    if (!pruneId) raiseGrowthRejected(new YianRangeError("Grow.prune node IDs must be non-empty"));
  }
  requireInitializedNonterminal(state);
  requireExpandingNode(state, nodeId);

  let seedWire: JsonValue;
  let builderSeed: JsonValue;
  try {
    // Live seeds only, like steps: replay folds a recorded seed without the process limit. The
    // bound values a seed carries were checked at binding, and a seed wraps them in at most two
    // containers, so those two levels don't count.
    rejectDeepNesting(grow.seed, "growth seed", { enclosingLevels: -2 });
    [seedWire, builderSeed] = canonicalSeed(grow.seed);
  } catch (error) {
    if (error instanceof TypeError || error instanceof RangeError) raiseGrowthRejected(error);
    throw error;
  }
  const fragment = buildGrowthFragment(state.flow.nodes.get(nodeId)!, builderSeed, growBuilder);
  return { seedWire, fragment, validatedFragment: validateGrowthFragment(state, fragment) };
}

/** Refuse a lookup: a child START binds only its constant wiring. */
function noSources(name: string): TypedValue {
  throw new YianRangeError(`a child START binds only its constant wiring, not ${reprText(name)}`);
}

/**
 * The expansion commits of `fragment`: each derived START of it (its own, then each child
 * boundary's) with the canonical value its constant wiring binds to. A START whose wiring doesn't
 * bind, or whose value its contract refuses, gets none: it runs and fails as any node does.
 */
function expansionValues(fragment: Flow): (readonly [string, TypedWire])[] {
  const values: (readonly [string, TypedWire])[] = [];
  for (const startId of new Set([fragment.startId, ...fragment.childBoundaries.map((boundary) => boundary.startId)])) {
    const node = fragment.nodes.get(startId);
    if (node === undefined || node.derived !== true) continue;
    let outcome: Output | Grow;
    try {
      outcome = rebuildDerived(node, fragment, new Map(), noSources, null);
    } catch (error) {
      if (error instanceof BindingError) continue;
      throw error;
    }
    if (!(outcome instanceof Output)) continue;
    try {
      // The checks a live commit makes (`preparePoolCommit`).
      rejectDeepNesting(outcome.value, "output", { enclosingLevels: node.commitsInputRecord ? -1 : 0 });
      values.push([startId, canonicalOutputValue(outcome.value, node.outputContract, nodeOutputType(node))[0]]);
    } catch {
      // The live commit refuses this value as a node data error, and so does the START when it runs.
    }
  }
  return values;
}

/**
 * Admit the spawner's pending expansion commits for `fragment`: their keys must be exactly its
 * `expansionValues`' STARTs, in order, with one shared `from`. Each gets the value its START binds
 * and then waits on that START's success.
 *
 * @throws RangeError when the commits and the fragment's STARTs disagree.
 */
function admitExpansion(
  state: RunState,
  spawnerId: string,
  fragment: Flow,
  values: PlannedExpansion["commits"] | null,
): readonly PendingCommit[] {
  const expected = values ?? expansionValues(fragment);
  const pending = pendingExpansion(state, spawnerId);
  const keys = pending.map((commit) => commit.key);
  if (!sameItems(keys, expected.map(([key]) => key))) {
    throw new YianRangeError(
      `NodeExpanded of ${reprText(spawnerId)} needs expansion commits for ${writeAsText(expected.map(([key]) => key))}, ` +
        `found ${writeAsText(keys)}`,
    );
  }
  const from = pending.length === 0 ? "" : fromText(pending[0]!.from);
  return Object.freeze(
    pending.map((commit, index) => {
      if (fromText(commit.from) !== from) {
        throw new YianRangeError(`the expansion commits of ${reprText(spawnerId)} must hold the same from`);
      }
      return Object.freeze({ ...commit, valueJson: logJson(expected[index]![1]), admitted: true });
    }),
  );
}

/** A `from` as comparable text. */
function fromText(from: ReadonlyMap<string, number> | null): string {
  return from === null ? "null" : logJson(Object.fromEntries([...from].map(([name, seq]) => [name, BigInt(seq)])));
}

/** The new node ids and the new edge ids of a validated fragment, in fragment order. */
type ValidatedFragment = readonly [readonly string[], readonly string[]];

/** Rebuild and verify one historical expansion through the live builder path. */
function prepareGrowthRecord(
  state: RunState,
  record: NodeExpandedRecord,
  growBuilder: GrowBuilder,
): PreparedTransition {
  if (record.callId !== null) return prepareFlowGrowthRecord(state, record, growBuilder);
  validateGrowthRecord(state, record);
  try {
    // The seed is rebuilt from the expansion commits' shared `from` (checked when they're
    // admitted) before the prune applies, so the names it read are still in the pool.
    const from = pendingExpansion(state, record.spawnerId)[0]?.from ?? null;
    const { seed: seedWire, builderSeed, pruneIds } = rebuildGrowth(state, record.spawnerId, from);
    const fragment = buildGrowthFragment(state.flow.nodes.get(record.spawnerId)!, builderSeed, growBuilder);
    if (!sameItems(pruneIds, record.pruneIds)) {
      throw new YianRangeError(
        `NodeExpandedRecord prune ids ${writeAsText([...record.pruneIds])} differ from the rebuilt ${writeAsText([...pruneIds])}`,
      );
    }
    const validatedFragment = validateGrowthFragment(state, fragment);
    const actualDigest = expansionDigest(fragment);
    if (actualDigest !== record.topologyDigest) {
      throw new YianRangeError(
        "NodeExpandedRecord topology digest mismatch: " +
          `recorded ${reprText(record.topologyDigest)}, rebuilt ${reprText(actualDigest)}`,
      );
    }
    return prepareGrowthTransition(state, record, fragment, {
      actualDigest,
      validatedFragment,
      grown: null,
      seed: seedWire,
      commits: null,
    });
  } catch (error) {
    // A historical record is not a live node outcome: its rejection is a plain corrupt-log error.
    if (error instanceof GrowthRejected) throw error.original;
    throw error;
  }
}

/** Rebuild and verify one historical flow call's scope from its call's `pending` step. */
function prepareFlowGrowthRecord(state: RunState, record: NodeExpandedRecord, growBuilder: GrowBuilder): PreparedTransition {
  if (record.pruneIds.length > 0) throw new YianRangeError("a flow call's NodeExpandedRecord prunes nothing");
  try {
    const { seed, fragment } = flowCallGrowth(state, record.spawnerId, record.callId!, growBuilder);
    const validatedFragment = validateGrowthFragment(state, fragment);
    const actualDigest = expansionDigest(fragment);
    if (actualDigest !== record.topologyDigest) {
      throw new YianRangeError(
        "NodeExpandedRecord topology digest mismatch: " +
          `recorded ${reprText(record.topologyDigest)}, rebuilt ${reprText(actualDigest)}`,
      );
    }
    return prepareGrowthTransition(state, record, fragment, { actualDigest, validatedFragment, grown: null, seed, commits: [] });
  } catch (error) {
    // A historical record is not a live node outcome: its rejection is a plain corrupt-log error.
    if (error instanceof GrowthRejected) throw error.original;
    throw error;
  }
}

/**
 * Freeze one validated fragment, its final topology and the canonical public record. The caller
 * validated the record and its spawner.
 */
function prepareGrowthTransition(
  state: RunState,
  record: NodeExpandedRecord,
  fragment: Flow,
  options: {
    actualDigest: string;
    validatedFragment: ValidatedFragment;
    /** A live plan's checked topology change; `null` checks and builds it here. */
    grown: GrownTopology | null;
    seed: JsonValue;
    /** A live plan's child START values, so they aren't bound again; `null` binds them here. */
    commits: PlannedExpansion["commits"] | null;
  },
): PreparedTransition {
  const { actualDigest: digest, validatedFragment: validated, seed, commits } = options;
  if (digest !== record.topologyDigest) {
    throw new YianRangeError("NodeExpandedRecord topology digest disagrees with its fragment");
  }
  const { delta: grown, topology } = options.grown ?? prepareGrowthTopology(state, record, fragment, validated);
  const delta: GrowthDelta = Object.freeze({ ...grown, admitted: admitExpansion(state, record.spawnerId, fragment, commits) });

  const { envelopeJson, envelope, canonical } = canonicalEnvelope(state, record, [NodeExpandedRecord], "node-expansion");
  const plan: GrowthPlan = Object.freeze({
    kind: "growth",
    ...planAnchors(state, envelopeJson),
    seed,
    delta,
    topology,
  });
  return new PreparedTransition(canonical, envelope.runId, envelope.seq, plan, [growthObserver(canonical, seed)]);
}

/** Every plan kind `commitPrepared` dispatches. */
const PLAN_KINDS: ReadonlySet<string> = new Set([
  "runStarted",
  "commit",
  "frontier",
  "success",
  "route",
  "failure",
  "flowFailure",
  "ending",
  "growth",
]);

/**
 * Append one prepared record, verify the log's result, then apply its total plan and fold the
 * record into the waits and the background calls. The commit that sets the run's result settles
 * every background call still open `cancelled`.
 *
 * A log that durably appends but returns a different envelope has broken the `RunLog` protocol.
 * The live state stays unapplied; the caller must discard it and rebuild from the log's durable
 * prefix. This function can't and doesn't try to roll durable authority back.
 *
 * @param log The borrowed single-run authority; this function never closes it.
 * @param state The live state at the sequence and identity captured during preparation.
 * @param prepared The canonical record and frozen plan prepared against `state`.
 * @returns The observers, made visible only after durable append and total apply.
 * @throws RangeError when the state, the log, the preparation or the log's append result
 *   disagree on identity, sequence or the exact record.
 * @throws TypeError when the transition holds an unsupported plan.
 * @throws the log's append error, unchanged, before any state change.
 */
export function commitPrepared(log: RunLog, state: RunState, prepared: PreparedTransition): readonly RunEvent[] {
  if (!isExactly(state, RunState)) throw new YianTypeError("commitPrepared expects a RunState");
  if (!isExactly(prepared, PreparedTransition)) throw new YianTypeError("commitPrepared expects a PreparedTransition");
  const kind = (prepared._plan as { kind?: unknown } | null)?.kind;
  if (typeof kind !== "string" || !PLAN_KINDS.has(kind)) throw new YianTypeError("unsupported prepared transition plan");
  // The run ends at the commit that sets its result, whatever record that is.
  const ended = state.result !== null;
  let observers: readonly RunEvent[];
  switch (prepared._plan.kind) {
    case "runStarted":
      observers = commitRunStarted(log, state, prepared);
      break;
    case "commit":
      observers = commitPoolCommit(log, state, prepared);
      break;
    case "frontier":
      observers = commitFrontier(log, state, prepared);
      break;
    case "success":
      observers = commitSuccess(log, state, prepared);
      break;
    case "route":
      observers = commitRoute(log, state, prepared);
      break;
    case "failure":
      observers = commitFailure(log, state, prepared);
      break;
    case "flowFailure":
      observers = commitFlowFailure(log, state, prepared);
      break;
    case "ending":
      observers = commitEnding(log, state, prepared);
      break;
    case "growth":
      observers = commitGrowth(log, state, prepared);
      break;
    default:
      throw new YianTypeError("unsupported prepared transition plan");
  }
  const envelope = { seq: prepared.expectedSequence, record: prepared.record };
  applyWaitsRecord(state.waits, envelope);
  applyBackgroundRecord(state.background, envelope);
  keepReattach(state, envelope);
  if (!ended && state.result !== null) settleAtEnd(state.background, envelope.seq);
  return observers;
}

/**
 * Keep, while it is open, the model's arguments of the call the yield `envelope` opened, as the
 * node's latest reply holds them, since a settled node forgets its reply; drop those of a call that
 * settled. A re-attach after a restart reads them.
 */
function keepReattach(state: RunState, { seq, record }: { readonly seq: number; readonly record: RunRecord }): void {
  for (const handle of state.reattach.keys()) if (state.background.calls.get(handle)?.state !== "open") state.reattach.delete(handle);
  if (!(record instanceof NodeStepRecord) || record.step["kind"] !== "tool_result" || !isRecord(record.step["background"])) return;
  const handle = String(record.step["background"]["handle"]);
  const call = state.background.calls.get(handle);
  if (call?.yieldSeq !== seq || call.state !== "open") return;
  const at = latestReply(state, record.nodeId);
  const reply = at === null ? null : state.nodeSteps.get(record.nodeId)?.[at - 1]?.["output"];
  const parts = isRecord(reply) && Array.isArray(reply["parts"]) ? reply["parts"] : [];
  const part = parts.find((each): each is JsonObject => isRecord(each) && each["type"] === "tool_call" && each["id"] === record.step["call_id"]);
  if (part !== undefined && isRecord(part["arguments"])) state.reattach.set(handle, part["arguments"] as JsonObject);
}

/**
 * Silently fold one complete historical prefix through the live reducer path.
 *
 * Every envelope is canonicalized and checked for one contiguous run before any transition is
 * reduced. `commitPrepared` then receives a read-only cursor, so replay runs the same apply
 * functions as live dispatch without appending to historical authority or exposing observers.
 *
 * @param state A pristine state around the graph that authored the run.
 * @param envelopes A non-empty sequence-zero historical prefix beginning with `RunStarted`.
 * @param options.growBuilder The injected builder that rebuilds and verifies growth.
 * @param options.onPrepared Sees each record after its run-start record, prepared and not yet
 *   applied, with the state it applies to (a reader of derived values, a test's check).
 * @returns `state`, after every historical record has been applied.
 * @throws TypeError when an argument has the wrong type.
 * @throws RangeError when the state isn't pristine, the prefix is empty, not contiguous, not one
 *   run, doesn't start with `RunStarted`, or a record isn't the exact next transition; a node-data
 *   rejection throws its original error.
 */
export function replayRecords(
  state: RunState,
  envelopes: readonly RecordEnvelope[],
  options: { growBuilder: GrowBuilder; onPrepared?: ((prepared: PreparedTransition, state: RunState) => void) | null },
): RunState {
  if (!isExactly(state, RunState)) throw new YianTypeError("replayRecords expects a RunState");
  if (!Array.isArray(envelopes) || !envelopes.every((envelope) => envelope instanceof RecordEnvelope)) {
    throw new YianTypeError("replay envelopes must be an array of RecordEnvelope values");
  }
  const growBuilder = options.growBuilder;
  if (typeof growBuilder !== "function") throw new YianTypeError("grow_builder must be callable");
  requirePristine(state);
  if (envelopes.length === 0) throw new YianRangeError("cannot replay an empty run-record prefix");

  const canonical: string[] = [];
  // Each canonical text decoded once: envelopes and records are frozen, so the reducer and the
  // cursor can share them.
  const decoded: RecordEnvelope[] = [];
  let runId: string | null = null;
  for (const [expectedSequence, supplied] of envelopes.entries()) {
    const encoded = encodeRecord(supplied);
    const envelope = decodeRecord(encoded);
    if (envelope.seq !== expectedSequence) {
      throw new YianRangeError(`replay sequence mismatch: expected ${expectedSequence}, found ${envelope.seq}`);
    }
    if (runId === null) {
      runId = envelope.runId;
    } else if (envelope.runId !== runId) {
      throw new YianRangeError(`replay run_id mismatch: expected ${reprText(runId)}, found ${reprText(envelope.runId)}`);
    }
    canonical.push(encoded);
    decoded.push(envelope);
  }

  const first = decoded[0]!;
  const start = first.record;
  if (!(start instanceof RunStartedRecord)) throw new YianRangeError("the first historical run record must be RunStarted");
  const cursor = new HistoricalLogCursor(canonical, decoded);
  const prepared = prepareRunStarted(state, {
    runId: first.runId,
    flowFingerprint: start.flowFingerprint,
    startWiringOverride: start.startWiringOverride,
    effectiveLlmByStaticPath: start.effectiveLlmByStaticPath,
    numWorkers: start.numWorkers,
    defaults: start.defaults,
    callTimeLlm: start.callTimeLlm,
    flow: start.flow,
    skills: start.skills,
    tools: start.tools,
    toolGroups: start.toolGroups,
    toolModules: start.toolModules,
    yianVersion: start.yianVersion,
    gated: start.gated,
  });
  commitPrepared(cursor, state, prepared);

  for (const envelope of decoded.slice(1)) {
    let next: PreparedTransition;
    try {
      next = prepareRecord(state, envelope.record, { growBuilder });
    } catch (error) {
      // A historical record is not a live node outcome: its rejection is a plain corrupt-log error.
      if (error instanceof NodeDataError) throw error.original;
      throw error;
    }
    options.onPrepared?.(next, state);
    commitPrepared(cursor, state, next);
  }

  if (cursor.nextSequence !== canonical.length) {
    throw new YianRangeError("replay did not consume the complete historical prefix");
  }
  requireInventories(state);
  return state;
}

/** Validate, append and install one initialization transition. */
function commitRunStarted(log: RunLog, state: RunState, prepared: PreparedTransition): readonly RunEvent[] {
  const plan = prepared._plan;
  if (plan.kind !== "runStarted") throw new YianTypeError("RunStarted commit requires a RunStarted plan");
  if (!isExactly(prepared.record, RunStartedRecord)) throw new YianTypeError("RunStarted plan requires a RunStartedRecord");
  requirePreparedOrigin(state, plan);
  requirePristine(state);
  requireAuthorityCoordinates(log, state, prepared, false);
  requireUnchangedRecord(prepared, plan.envelopeJson);
  const apply = materializeRunStarted(state, prepared, plan);

  appendAndVerify(log, prepared);
  applyRunStarted(state, apply);
  return apply.observers;
}

/**
 * Validate, append and apply one pool commit: a run-start commit writes the pool at once (the
 * START inputs' also make START ready); a send enters the inbox store at once; a node's waits on
 * the node for its success.
 */
function commitPoolCommit(log: RunLog, state: RunState, prepared: PreparedTransition): readonly RunEvent[] {
  const plan = prepared._plan;
  if (plan.kind !== "commit") throw new YianTypeError("pool-commit commit requires a commit plan");
  if (!isExactly(prepared.record, PoolCommitRecord)) throw new YianTypeError("commit plan requires a PoolCommitRecord");
  requirePreparedOrigin(state, plan);
  requireInitializedNonterminal(state);
  requireAuthorityCoordinates(log, state, prepared, true);
  requireUnchangedRecord(prepared, plan.envelopeJson);
  const initial = plan.commitKind === "initial";
  if (initial === state.inputsCommitted) throw new YianRangeError("pool-commit plan disagrees with the run start");
  // A run-start commit always holds its value.
  const startInputs = initial && plan.key === plan.startId;
  let value = initial ? decodeTyped(plan.valueJson!) : null;
  if (startInputs) value = startInputsRead(state.flow, value!);
  const input = startInputs ? (canonicalSeed(value!.toObject())[1] as JsonObject) : null;

  appendAndVerify(log, prepared);
  if (plan.commitKind === "send") {
    state.inboxEvents.set(prepared.expectedSequence, decodeTyped(plan.valueJson!));
    const { key, sendKey: sent, by } = prepared.record as PoolCommitRecord;
    const inbox = sendInbox(state, key);
    const [senders, sender] = [state.sends.get(inbox) ?? new Map<string | null, number[]>(), byJson(by)];
    state.sends.set(inbox, senders);
    const seqs = senders.get(sender) ?? [];
    senders.set(sender, seqs);
    // Sends commit in seq order, so each list stays sorted.
    seqs.push(prepared.expectedSequence);
    if (by !== null) state.sendBy.set(prepared.expectedSequence, by);
    if (sent !== null) {
      const { background } = prepared.record as PoolCommitRecord;
      state.sendKeys.set(
        sent,
        Object.freeze({
          seq: prepared.expectedSequence,
          inbox,
          value: plan.valueJson!,
          by: byJson(by),
          background: backgroundDigest(background),
        }),
      );
    }
  } else if (plan.commitKind === "messages") {
    const pending: PendingMessages = { seq: prepared.expectedSequence, key: plan.key, valueJson: plan.messagesJson! };
    state.pendingMessages.set(plan.nodeId, Object.freeze(pending));
    state.touched.add(plan.nodeId);
  } else if (!initial) {
    const expansion = plan.commitKind === "expansion";
    const pending: PendingCommit = {
      seq: prepared.expectedSequence,
      key: plan.key,
      valueJson: plan.valueJson,
      from: plan.from,
      take: plan.take,
      spawner: expansion ? plan.nodeId : null,
      admitted: false,
    };
    // An expansion commit waits under the child START it fills, whose success accepts it.
    setPendingCommit(state, expansion ? plan.key : plan.nodeId, Object.freeze(pending));
  } else if (input === null) {
    state.pool.system.set(plan.key.slice(SYSTEM_PREFIX.length), value!);
    state.producers.set(plan.key, prepared.expectedSequence);
  } else {
    state.pool.store.set(plan.key, value!);
    state.producers.set(plan.key, prepared.expectedSequence);
    state.input = input;
    state.ready = [plan.startId];
    state.inputsCommitted = true;
  }
  state.nextSequence = prepared.expectedSequence + 1;
  return prepared.observers;
}

/** Validate, append and apply one sparse dispatch, recovery, step, stop, wait, wake, run-wait or close delta. */
function commitFrontier(log: RunLog, state: RunState, prepared: PreparedTransition): readonly RunEvent[] {
  const plan = prepared._plan;
  if (plan.kind !== "frontier") throw new YianTypeError("frontier commit requires a frontier plan");
  const record = prepared.record;
  requirePreparedOrigin(state, plan);
  requireInitializedNonterminal(state);
  requireAuthorityCoordinates(log, state, prepared, true);
  requireUnchangedRecord(prepared, plan.envelopeJson);
  const delta = plan.delta;
  if (isExactly(record, NodeStartedRecord) && delta.kind === "started") {
    if (delta.nodeId !== record.nodeId) throw new YianRangeError("frontier start delta disagrees with its record");
  } else if (isExactly(record, RunResumedRecord) && delta.kind === "resumed") {
    if (
      !sameItems(delta.retryNodeIds, record.retryNodeIds) ||
      !Number.isSafeInteger(delta.numWorkers) ||
      delta.numWorkers !== record.numWorkers ||
      delta.gated !== record.gated
    ) {
      throw new YianRangeError("frontier resume delta disagrees with its record");
    }
  } else if (isExactly(record, NodeStepRecord) && delta.kind === "step") {
    if (delta.nodeId !== record.nodeId || logJson(delta.step) !== logJson(record.step)) {
      throw new YianRangeError("frontier step delta disagrees with its record");
    }
  } else if (isExactly(record, RunStoppedRecord) && delta.kind === "stopped") {
    if (!sameItems(delta.nodeIds, record.nodeIds)) {
      throw new YianRangeError("frontier stop delta disagrees with its record");
    }
  } else if (isExactly(record, NodeWaitingRecord) && delta.kind === "waiting") {
    if (delta.nodeId !== record.nodeId) throw new YianRangeError("frontier wait delta disagrees with its record");
  } else if (isExactly(record, NodeWokenRecord) && delta.kind === "woken") {
    if (delta.nodeId !== record.nodeId) throw new YianRangeError("frontier wake delta disagrees with its record");
  } else if (isExactly(record, RunWaitingRecord) && delta.kind === "runWaiting") {
    if (!sameItems(delta.nodeIds, record.nodeIds)) throw new YianRangeError("frontier run-wait delta disagrees with its record");
  } else if (isExactly(record, InboxClosedRecord) && delta.kind === "inboxClosed") {
    if (delta.inbox !== record.inbox) throw new YianRangeError("frontier close delta disagrees with its record");
  } else if (isExactly(record, InboxWithdrawnRecord) && delta.kind === "withdrawn") {
    if (delta.inbox !== record.inbox || !sameItems(delta.events, record.events)) {
      throw new YianRangeError("frontier withdraw delta disagrees with its record");
    }
  } else if (isExactly(record, InterruptedRecord) && delta.kind === "interrupted") {
    if (!sameItems(delta.nodeIds, record.nodes)) throw new YianRangeError("frontier interrupt delta disagrees with its record");
  } else if (isExactly(record, BackgroundSettledRecord) && delta.kind === "backgroundSettled") {
    if (delta.handle !== record.handle) throw new YianRangeError("frontier settle delta disagrees with its record");
  } else if (isExactly(record, BackgroundCancelledRecord) && delta.kind === "backgroundCancelled") {
    if (!sameItems(delta.handles, record.handles)) throw new YianRangeError("frontier cancel delta disagrees with its record");
  } else if (isExactly(record, BackgroundAttachedRecord) && delta.kind === "backgroundAttached") {
    if (delta.handle !== record.handle) throw new YianRangeError("frontier re-attach delta disagrees with its record");
  } else {
    throw new YianTypeError("frontier record and prevalidated delta disagree");
  }
  const observers = frontierObservers(record, delta);

  appendAndVerify(log, prepared);
  switch (delta.kind) {
    case "started":
      state.ready.shift();
      state.touched.add(delta.nodeId);
      state.inFlight.add(delta.nodeId);
      state.acceptedStarts.set(delta.nodeId, prepared.expectedSequence);
      state.nodeStarts.set(delta.nodeId, (state.nodeStarts.get(delta.nodeId) ?? 0) + 1);
      appendTo(state.nodeStartSeqs, delta.nodeId, prepared.expectedSequence);
      break;
    case "resumed":
      // The retries are exactly the in-flight nodes, which `acceptedStarts` holds in start order.
      for (const nodeId of state.inFlight) state.touched.add(nodeId);
      addCrashedAttempts(state.crashedAttempts, state.acceptedStarts, state.lastStopSequence);
      state.lastStopSequence = null;
      state.resumeSequences.push(prepared.expectedSequence);
      // Steps and start counts outlive the segment: a retried node reads them back. One `unshift`
      // per id, last first, puts the retries ahead in order without spreading a wide list.
      for (let index = delta.retryNodeIds.length - 1; index >= 0; index--) {
        state.ready.unshift(delta.retryNodeIds[index]!);
      }
      state.inFlight.clear();
      state.acceptedStarts.clear();
      // A retried node runs again and writes a new commit; its orphan stays in the log, unread. An
      // admitted expansion commit stays: its spawner settled, and the child START still names it.
      for (const [nodeId, pending] of state.pendingCommits) {
        if (!pending.admitted) deletePendingCommit(state, nodeId);
      }
      // A retried node writes its messages commit again; the orphan stays in the log, unread.
      for (const nodeId of state.pendingMessages.keys()) state.touched.add(nodeId);
      state.pendingMessages.clear();
      state.numWorkers = delta.numWorkers;
      if (delta.gated) state.gated = true;
      break;
    case "step":
      state.touched.add(delta.nodeId);
      // In place: copying the list per step cost O(steps^2) for a wide reply, live and on fold.
      appendTo(state.nodeSteps, delta.nodeId, delta.step);
      appendTo(state.nodeStepSeqs, delta.nodeId, prepared.expectedSequence);
      break;
    case "stopped":
      state.lastStopSequence = prepared.expectedSequence;
      break;
    case "waiting":
      // The waits fold moves it to the waiting set; its start count, steps and calls stay.
      state.touched.add(delta.nodeId);
      state.inFlight.delete(delta.nodeId);
      state.acceptedStarts.delete(delta.nodeId);
      break;
    case "woken":
      // The wake is the invocation's start from here on, so a later crash counts; the start count
      // doesn't move, since no new start was recorded.
      state.touched.add(delta.nodeId);
      state.inFlight.add(delta.nodeId);
      state.acceptedStarts.set(delta.nodeId, prepared.expectedSequence);
      appendTo(state.nodeWakeSeqs, delta.nodeId, prepared.expectedSequence);
      break;
    case "withdrawn":
      // Withdrawn sends get no reply; nothing reads their values again.
      for (const seq of delta.events) {
        forgetSend(state, seq);
        state.withdrawnSeqs.splice(seqIndex(state.withdrawnSeqs, seq), 0, seq);
      }
      break;
    case "interrupted":
      for (const scope of delta.scopes) retireScope(state, scope);
      break;
    case "runWaiting":
    case "inboxClosed":
    case "backgroundSettled":
    case "backgroundCancelled":
    case "backgroundAttached":
      break;
  }
  state.nextSequence = prepared.expectedSequence + 1;
  return observers;
}

/** Validate, append and install one successful outcome. */
function commitSuccess(log: RunLog, state: RunState, prepared: PreparedTransition): readonly RunEvent[] {
  const plan = prepared._plan;
  if (plan.kind !== "success") throw new YianTypeError("success commit requires a success plan");
  const record = prepared.record;
  if (!isExactly(record, NodeSucceededRecord)) throw new YianTypeError("success plan requires a NodeSucceededRecord");
  requirePreparedOrigin(state, plan);
  requireInitializedNonterminal(state);
  requireAuthorityCoordinates(log, state, prepared, true);
  requireUnchangedRecord(prepared, plan.envelopeJson);
  const delta = plan.delta;
  if (
    record.nodeId !== delta.nodeId ||
    state.pendingCommits.get(record.nodeId)?.seq !== record.commit ||
    (state.pendingMessages.get(record.nodeId)?.seq ?? null) !== record.messages ||
    (delta.messages?.seq ?? null) !== record.messages
  ) {
    throw new YianRangeError("success record and prevalidated delta disagree");
  }
  const apply = materializeSuccess(plan);

  appendAndVerify(log, prepared);
  state.pool.store.set(delta.commitTarget, apply.value);
  state.producers.set(delta.commitTarget, record.commit);
  state.touched.add(delta.nodeId);
  deletePendingCommit(state, delta.nodeId);
  if (delta.messages !== null) {
    state.pool.store.set(delta.messages.key, apply.messagesValue!);
    state.producers.set(delta.messages.key, delta.messages.seq);
    state.pendingMessages.delete(delta.nodeId);
  }
  state.nodeState.set(delta.nodeId, NodeState.TAKEN);
  for (const edgeId of delta.outgoingEdgeIds) state.edgeState.set(edgeId, NodeState.TAKEN);
  for (const nodeId of delta.edgeHeads) dropUnknownIncoming(state, nodeId);
  state.inFlight.delete(delta.nodeId);
  state.acceptedStarts.delete(delta.nodeId);
  forgetNodeSteps(state, delta.nodeId);
  for (const seq of delta.consumedEvents) forgetSend(state, seq);
  for (const nodeId of delta.newlyReadyIds) state.ready.push(nodeId);
  if (apply.terminal !== null) state.result = apply.terminal.result;
  state.nextSequence = prepared.expectedSequence + 1;
  return apply.observers;
}

/** Validate, append and install one route and its derived skip closure. */
function commitRoute(log: RunLog, state: RunState, prepared: PreparedTransition): readonly RunEvent[] {
  const plan = prepared._plan;
  if (plan.kind !== "route") throw new YianTypeError("route commit requires a route plan");
  const record = prepared.record;
  if (!isExactly(record, NodeRoutedRecord)) throw new YianTypeError("route plan requires a NodeRoutedRecord");
  requirePreparedOrigin(state, plan);
  requireInitializedNonterminal(state);
  requireAuthorityCoordinates(log, state, prepared, true);
  requireUnchangedRecord(prepared, plan.envelopeJson);
  const delta = plan.delta;
  if (!(record.nodeId === delta.nodeId && record.handle === delta.handle)) {
    throw new YianRangeError("route record and prevalidated delta disagree");
  }
  if (record.terminalFailure !== null) {
    if (delta.terminalUnreachableFailure !== record.terminalFailure) {
      throw new YianRangeError("route record and terminal-failure delta disagree");
    }
  } else if (delta.terminalUnreachableFailure !== state.terminalUnreachableFailure) {
    throw new YianRangeError("noncausal route changed terminal-failure authority");
  }
  const apply = materializeRoute(plan);

  appendAndVerify(log, prepared);
  state.touched.add(delta.nodeId);
  state.nodeState.set(delta.nodeId, NodeState.TAKEN);
  for (const [edgeId, disposition] of delta.edgeUpdates) state.edgeState.set(edgeId, disposition);
  for (const nodeId of delta.edgeHeads) dropUnknownIncoming(state, nodeId);
  for (const nodeId of delta.skippedNodeIds) {
    state.touched.add(nodeId);
    state.nodeState.set(nodeId, NodeState.SKIPPED);
    // A skipped child START never runs, so no success names its expansion commit.
    deletePendingCommit(state, nodeId);
  }
  state.inFlight.delete(delta.nodeId);
  state.acceptedStarts.delete(delta.nodeId);
  forgetNodeSteps(state, delta.nodeId);
  for (const nodeId of delta.newlyReadyIds) state.ready.push(nodeId);
  state.terminalUnreachableFailure = delta.terminalUnreachableFailure;
  if (apply.terminal !== null) state.result = apply.terminal.result;
  state.nextSequence = prepared.expectedSequence + 1;
  return apply.observers;
}

/** Validate, append and install one immediately terminal node failure. */
function commitFailure(log: RunLog, state: RunState, prepared: PreparedTransition): readonly RunEvent[] {
  const plan = prepared._plan;
  if (plan.kind !== "failure") throw new YianTypeError("failure commit requires a failure plan");
  const record = prepared.record;
  if (!isExactly(record, NodeFailedRecord)) throw new YianTypeError("failure plan requires a NodeFailedRecord");
  requirePreparedOrigin(state, plan);
  requireInitializedNonterminal(state);
  requireAuthorityCoordinates(log, state, prepared, true);
  requireUnchangedRecord(prepared, plan.envelopeJson);
  if (record.failure !== plan.failure) throw new YianRangeError("failure record and prevalidated authority disagree");
  const nodeId: unknown = plan.failure.nodeId;
  if (typeof nodeId !== "string" || !nodeId) throw new YianRangeError("failure plan has no executing node");
  const apply = materializeFailure(plan.failure, plan.closedCalls);

  appendAndVerify(log, prepared);
  state.touched.add(nodeId);
  state.nodeState.set(nodeId, NodeState.TAKEN);
  state.inFlight.delete(nodeId);
  state.acceptedStarts.delete(nodeId);
  deletePendingCommit(state, nodeId);
  forgetNodeSteps(state, nodeId);
  state.result = apply.result;
  state.nextSequence = prepared.expectedSequence + 1;
  return apply.observers;
}

/**
 * Freeze a failure a flow call takes, checked against the state: a node of the innermost live
 * scope holding it, or the agent of a call whose scope hasn't grown.
 */
function prepareFlowFailureTransition(state: RunState, record: NodeFailedRecord): PreparedTransition {
  const { envelopeJson, envelope, canonical } = canonicalEnvelope(state, record, [NodeFailedRecord], "node-failure");
  const failure = canonical.failure;
  const callId = canonical.callId!;
  const scope = canonical.scope!;
  const nodeId = failure.nodeId!;
  const enclosing = enclosingFlowCall(state, nodeId);
  const call = state.waits.calls.get(callId);
  const ungrown = call?.nodeId === nodeId && call.flow && call.state === "open" && !state.flowScopes.has(callId);
  const retires = enclosing !== null && enclosing.callId === callId && enclosing.scope === scope;
  if (!retires && !(ungrown && call!.scope === scope)) {
    throw new YianRangeError(`NodeFailed of ${reprText(nodeId)} names flow call ${reprText(callId)}, which doesn't hold it`);
  }
  const closedCalls = retires ? hostCalls(state, scopeCalls(state, scope)) : [];
  const plan: FlowFailurePlan = Object.freeze({
    kind: "flowFailure",
    ...planAnchors(state, envelopeJson),
    failure,
    callId,
    scope,
    retires,
    closedCalls,
  });
  const observers = [
    new NodeFailed({ failure, callId, scope }),
    ...closedCalls.map((id) => new CallClosed({ callId: id, reason: "failed" })),
  ];
  return new PreparedTransition(canonical, envelope.runId, envelope.seq, plan, observers);
}

/** Validate, append and install a failure a flow call takes: its scope ends and the run goes on. */
function commitFlowFailure(log: RunLog, state: RunState, prepared: PreparedTransition): readonly RunEvent[] {
  const plan = prepared._plan;
  if (plan.kind !== "flowFailure") throw new YianTypeError("flow failure commit requires a flow failure plan");
  const record = prepared.record;
  if (!isExactly(record, NodeFailedRecord)) throw new YianTypeError("flow failure plan requires a NodeFailedRecord");
  requirePreparedOrigin(state, plan);
  requireInitializedNonterminal(state);
  requireAuthorityCoordinates(log, state, prepared, true);
  requireUnchangedRecord(prepared, plan.envelopeJson);
  if (record.failure !== plan.failure) throw new YianRangeError("failure record and prevalidated authority disagree");

  appendAndVerify(log, prepared);
  if (plan.retires) retireScope(state, plan.scope);
  state.flowFailures.set(plan.callId, plan.failure);
  state.nextSequence = prepared.expectedSequence + 1;
  return prepared.observers;
}

/** Validate, append and install one ending record: the run's terminal result. */
function commitEnding(log: RunLog, state: RunState, prepared: PreparedTransition): readonly RunEvent[] {
  const plan = prepared._plan;
  if (plan.kind !== "ending") throw new YianTypeError("ending commit requires an ending plan");
  const record = prepared.record;
  if (!isExactly(record, RunCancelledRecord) && !isExactly(record, RunFailedRecord)) {
    throw new YianTypeError("ending plan requires a RunCancelledRecord or RunFailedRecord");
  }
  requirePreparedOrigin(state, plan);
  requireInitializedNonterminal(state);
  requireAuthorityCoordinates(log, state, prepared, true);
  requireUnchangedRecord(prepared, plan.envelopeJson);
  if ((isExactly(record, RunFailedRecord) ? record.failure : null) !== plan.failure) {
    throw new YianRangeError("ending record and prevalidated failure disagree");
  }
  const apply = materializeEnding(plan);

  appendAndVerify(log, prepared);
  state.result = apply.result;
  state.nextSequence = prepared.expectedSequence + 1;
  return apply.observers;
}

/** Validate, append and install one fully materialized flat expansion. */
function commitGrowth(log: RunLog, state: RunState, prepared: PreparedTransition): readonly RunEvent[] {
  const plan = prepared._plan;
  if (plan.kind !== "growth") throw new YianTypeError("growth commit requires a growth plan");
  const record = prepared.record;
  if (!isExactly(record, NodeExpandedRecord)) throw new YianTypeError("growth plan requires a NodeExpandedRecord");
  requirePreparedOrigin(state, plan);
  requireInitializedNonterminal(state);
  requireAuthorityCoordinates(log, state, prepared, true);
  requireUnchangedRecord(prepared, plan.envelopeJson);
  const delta = plan.delta;
  if (
    !(
      record.spawnerId === delta.spawnerId &&
      record.callId === delta.callId &&
      sameItems(record.pruneIds, delta.pruneIds) &&
      record.topologyDigest === delta.topologyDigest
    )
  ) {
    throw new YianRangeError("growth record and prevalidated delta disagree");
  }
  const apply = materializeGrowth(plan);

  appendAndVerify(log, prepared);
  applyGrowth(state, delta, plan.topology, apply.wiring);
  state.nextSequence = prepared.expectedSequence + 1;
  return apply.observers;
}

/** Require the exact state, adopted flow and boundary nodes of the preparation. */
function requirePreparedOrigin(state: RunState, plan: PreparedPlan): void {
  if (state !== plan.originatingState) {
    throw new YianRangeError("prepared transition belongs to a different originating RunState");
  }
  requireOriginatingFlow(state, plan);
}

/** Require the state, the prepared transition and the log to share identity and sequence. */
function requireAuthorityCoordinates(
  log: RunLog,
  state: RunState,
  prepared: PreparedTransition,
  initialized: boolean,
): void {
  if (prepared.expectedSequence !== state.nextSequence) {
    throw new YianRangeError(
      `run-state sequence mismatch: prepared ${prepared.expectedSequence}, state ${state.nextSequence}`,
    );
  }
  if (prepared.expectedSequence !== log.nextSequence) {
    throw new YianRangeError(`run-log sequence mismatch: prepared ${prepared.expectedSequence}, log ${log.nextSequence}`);
  }
  if (prepared.expectedRunId !== log.runId) {
    throw new YianRangeError(
      `run-log run_id mismatch: prepared ${reprText(prepared.expectedRunId)}, log ${reprText(log.runId)}`,
    );
  }
  if (initialized) {
    if (state.runId !== prepared.expectedRunId) {
      const found = state.runId === null ? writeAsText(null) : reprText(state.runId);
      throw new YianRangeError(`run-state run_id mismatch: prepared ${reprText(prepared.expectedRunId)}, state ${found}`);
    }
  } else if (state.runId !== null) {
    throw new YianRangeError("RunStarted requires state.run_id to be null");
  }
}

/**
 * @internal Add one to `counts` for each in-flight attempt no stop covers: the count a resume
 * records for the nodes it retries, and what a run log reader adds for a run that a resume would
 * pick up. A stop names every in-flight node, and an attempt stays in flight until its outcome or
 * the next resume, so an attempt is covered exactly when it started before the segment's last stop.
 *
 * @param counts The crashed counts by node id, updated in place.
 * @param starts The accepted start sequence of each in-flight node.
 * @param lastStop The sequence of the segment's last `RunStopped`, or `null`.
 */
export function addCrashedAttempts(
  counts: Map<string, number>,
  starts: ReadonlyMap<string, number>,
  lastStop: number | null,
): void {
  for (const [nodeId, start] of starts) {
    if (lastStop === null || start >= lastStop) counts.set(nodeId, (counts.get(nodeId) ?? 0) + 1);
  }
}

/**
 * @internal Reject a changed or mismatched public record carrier: the record and coordinates must
 * encode to `envelopeJson`, the canonical text of the preparation.
 *
 * @throws RangeError when the coordinates or the record changed.
 */
export function requireUnchangedRecord(prepared: PreparedTransition, envelopeJson: string): void {
  const frozen = decodeRecord(envelopeJson);
  if (frozen.runId !== prepared.expectedRunId || frozen.seq !== prepared.expectedSequence) {
    throw new YianRangeError("prepared coordinates changed after validation");
  }
  const current = encodeRecord(
    new RecordEnvelope(frozen.schema, prepared.expectedRunId, prepared.expectedSequence, prepared.record, frozen.at),
  );
  if (current !== envelopeJson) throw new YianRangeError("prepared record changed after validation");
}

/**
 * Append the canonical record and reject any protocol-breaking result. The log stamps the record
 * with its time, which the plan's text doesn't hold, so the compare leaves it out.
 */
function appendAndVerify(log: RunLog, prepared: PreparedTransition): void {
  const envelope: unknown = log.append(prepared.record);
  // The record compare is the envelope text compare: the coordinates already match, and the
  // prepared record encodes to the plan's text (`requireUnchangedRecord`).
  if (
    !isExactly(envelope, RecordEnvelope) ||
    envelope.runId !== prepared.expectedRunId ||
    envelope.seq !== prepared.expectedSequence ||
    envelope.schema !== SCHEMA_VERSION ||
    envelope.at === null ||
    log.nextSequence !== prepared.expectedSequence + 1 ||
    encodeRecord(new RecordEnvelope(envelope.schema, envelope.runId, envelope.seq, envelope.record)) !==
      prepared._plan.envelopeJson
  ) {
    throw new YianRangeError("run-log append result does not match prepared transition");
  }
}

/** Whether every reducer root is the exact container type the constructor creates. */
function hasReducerContainers(state: RunState): boolean {
  return (
    isExactly(state.pool, VariablePool) &&
    isExactly(state.nodeState, Map) &&
    isExactly(state.edgeState, Map) &&
    Array.isArray(state.ready) &&
    isExactly(state.inFlight, Set) &&
    isExactly(state.acceptedStarts, Map) &&
    isExactly(state.nodeStarts, Map) &&
    isExactly(state.nodeStartSeqs, Map) &&
    isExactly(state.nodeWakeSeqs, Map) &&
    isExactly(state.nodeSteps, Map) &&
    isExactly(state.nodeStepSeqs, Map) &&
    isExactly(state.pendingCommits, Map) &&
    isExactly(state.pendingMessages, Map) &&
    isExactly(state.unadmittedCommits, Map) &&
    isExactly(state.touched, Set) &&
    isExactly(state.producers, Map) &&
    isExactly(state.crashedAttempts, Map) &&
    Array.isArray(state.resumeSequences) &&
    isExactly(state.depth, Map) &&
    isExactly(state.growthOwner, Map) &&
    isExactly(state.deferredPrune, Set) &&
    isExactly(state.flowScopes, Map) &&
    isExactly(state.flowFailures, Map) &&
    isExactly(state.wiringOverrides, Map) &&
    isExactly(state.waits, WaitsState) &&
    isExactly(state.background, BackgroundState) &&
    isExactly(state.inboxEvents, Map) &&
    isExactly(state.sendBy, Map) &&
    isExactly(state.sends, Map) &&
    Array.isArray(state.withdrawnSeqs) &&
    isExactly(state.sendKeys, Map) &&
    isRecord(state.input) &&
    isRecord(state.effectiveLlmByStaticPath) &&
    isExactly(state.initialStaticIds, Set)
  );
}

/**
 * Check the initialized reducer roots, and the inventory entries of the nodes written since the
 * last check (`requireTouchedInventories`), in time that doesn't grow with the run: every
 * transition pays it.
 */
function requireInitialized(state: RunState): void {
  if (!hasReducerContainers(state)) throw new YianRangeError("transition requires initialized reducer containers");
  if (typeof state.runId !== "string" || !state.runId) throw new YianRangeError("run state is not initialized");
  if (typeof state.flowFingerprint !== "string" || !state.flowFingerprint) {
    throw new YianRangeError("run state is not initialized with a flow fingerprint");
  }
  if (!Number.isSafeInteger(state.nextSequence) || state.nextSequence < 1) {
    throw new YianRangeError("run state is not initialized with a valid sequence");
  }
  const lastStop = state.lastStopSequence;
  if (lastStop !== null && !(Number.isSafeInteger(lastStop) && 1 <= lastStop && lastStop < state.nextSequence)) {
    throw new YianRangeError("last stop sequence must be null or an earlier accepted sequence");
  }
  if (!Number.isSafeInteger(state.numWorkers) || state.numWorkers < 0) {
    throw new YianRangeError("run state has an invalid worker count");
  }
  const failure = state.terminalUnreachableFailure;
  if (failure !== null) {
    if (!isExactly(failure, Failure)) throw new YianTypeError("terminal-unreachable latch must be a Failure or null");
    if (failure.code !== "graph.terminal_unreachable") {
      throw new YianRangeError("terminal-unreachable latch has the wrong failure code");
    }
    if (typeof failure.nodeId !== "string" || !failure.nodeId) {
      throw new YianRangeError("terminal-unreachable latch requires a causal node ID");
    }
  }
  if (!state.flow.nodes.has(state.flow.startId)) {
    throw new YianRangeError("initialized run state is missing its START boundary");
  }
  if (state.pool.startId !== state.flow.startId) {
    throw new YianRangeError("initialized pool START must match the adopted flow");
  }
  if (!state.initialStaticIds.has(state.flow.startId)) {
    throw new YianRangeError("initialized run state START is not an initial static node");
  }
  requireTouchedInventories(state);
}

/**
 * Why `nodeId`'s entries in the per-node inventories disagree, or `null` when they agree: its
 * accepted start, start count, steps, pending commits, wait, crashed-attempt count and parked start.
 */
function inventoryFault(state: RunState, nodeId: string): string | null {
  const inFlight = state.inFlight.has(nodeId);
  const accepted = state.acceptedStarts.get(nodeId);
  if (
    (accepted !== undefined) !== inFlight ||
    (accepted !== undefined && !(Number.isSafeInteger(accepted) && 0 < accepted && accepted < state.nextSequence))
  ) {
    return "accepted starts must match the unfinished invocation inventory";
  }
  // The checks are per node, not per step: a step is checked once, when its record is validated.
  const starts = state.nodeStarts.get(nodeId);
  const steps = state.nodeSteps.get(nodeId);
  const pending = state.pendingCommits.get(nodeId);
  const output = pending === undefined || pending.admitted ? undefined : pending;
  if (
    (inFlight && starts === undefined) ||
    (starts !== undefined && !(Number.isSafeInteger(starts) && starts >= 1)) ||
    (steps !== undefined && (starts === undefined || !Array.isArray(steps) || steps.length === 0)) ||
    state.nodeStartSeqs.get(nodeId)?.length !== starts ||
    (state.nodeWakeSeqs.has(nodeId) && starts === undefined) ||
    state.nodeStepSeqs.get(nodeId)?.length !== steps?.length ||
    (pending !== undefined &&
      (pending.admitted
        ? state.nodeState.get(nodeId) !== NodeState.UNKNOWN
        : !state.inFlight.has(pending.spawner ?? nodeId))) ||
    // A commit that waits for a node's success goes before that node leaves flight.
    (!inFlight && (state.unadmittedCommits.get(nodeId) ?? 0) > 0) ||
    // A messages commit follows its node's own output commit, which its success accepts with it.
    (state.pendingMessages.has(nodeId) && (!inFlight || output === undefined || output.spawner !== null))
  ) {
    return "node starts, steps and pending commits must match the unsettled invocations";
  }
  if (state.waits.waiting.has(nodeId) && (inFlight || starts === undefined)) {
    return "a waiting node must have a start count and not be in flight";
  }
  const crashed = state.crashedAttempts.get(nodeId);
  if (crashed !== undefined && (typeof nodeId !== "string" || !Number.isSafeInteger(crashed) || crashed < 1)) {
    return "crashed attempt counts must be positive integers by node";
  }
  return null;
}

/**
 * Check the inventories' sizes, then the entries of each node a write touched since the last
 * check (`RunState.touched`), and forget those nodes.
 *
 * Every apply path indexes these maps by node, so a broken map must fail here, before the append,
 * rather than between append and apply. Checking only the touched nodes keeps a transition's cost
 * to what the last ones wrote: scanning every unsettled node cost O(width^2) for a wide MAP.
 *
 * @throws RangeError when an inventory size or a touched node's entries disagree.
 */
function requireTouchedInventories(state: RunState): void {
  if (state.acceptedStarts.size !== state.inFlight.size) {
    throw new YianRangeError("accepted starts must match the unfinished invocation inventory");
  }
  if (state.nodeStepSeqs.size !== state.nodeSteps.size || state.nodeStartSeqs.size !== state.nodeStarts.size) {
    throw new YianRangeError("node starts, steps and pending commits must match the unsettled invocations");
  }
  for (const nodeId of state.touched) {
    const fault = inventoryFault(state, nodeId);
    if (fault !== null) throw new YianRangeError(fault);
  }
  state.touched.clear();
}

/**
 * Check every node's inventory entries (`inventoryFault`) and that no two accepted starts share a
 * sequence. A replay runs it once, when it ends, behind the per-transition checks of the touched
 * nodes.
 *
 * @throws RangeError when they disagree.
 */
function requireInventories(state: RunState): void {
  const sequences = [...state.acceptedStarts.values()];
  if (new Set(sequences).size !== sequences.length) {
    throw new YianRangeError("accepted starts must match the unfinished invocation inventory");
  }
  const nodeIds = new Set<string>([
    ...state.inFlight,
    ...state.acceptedStarts.keys(),
    ...state.nodeStarts.keys(),
    ...state.nodeStartSeqs.keys(),
    ...state.nodeWakeSeqs.keys(),
    ...state.nodeSteps.keys(),
    ...state.nodeStepSeqs.keys(),
    ...state.pendingCommits.keys(),
    ...state.unadmittedCommits.keys(),
    ...state.pendingMessages.keys(),
    ...state.waits.waiting.keys(),
    ...state.crashedAttempts.keys(),
  ]);
  for (const nodeId of nodeIds) {
    const fault = inventoryFault(state, nodeId);
    if (fault !== null) throw new YianRangeError(fault);
  }
}

/** Require an initialized graph state before its primary terminal outcome. */
function requireInitializedNonterminal(state: RunState): void {
  requireInitialized(state);
  if (state.result !== null) throw new YianRangeError("terminal run state cannot prepare another graph transition");
}

/** Require `record` to dispatch exactly one eligible ready-head node. */
function validateNodeStarted(state: RunState, record: NodeStartedRecord): void {
  const nodeId: unknown = record.nodeId;
  if (typeof nodeId !== "string") throw new YianTypeError("NodeStartedRecord node_id must be a string");
  if (state.ready.length === 0 || state.ready[0] !== nodeId) {
    const found = state.ready.length === 0 ? writeAsText(null) : reprText(state.ready[0]!);
    throw new YianRangeError(`NodeStarted requires ready head ${reprText(nodeId)}, found ${found}`);
  }
  if (!state.flow.nodes.has(nodeId)) {
    throw new YianRangeError(`NodeStarted node ${reprText(nodeId)} does not exist in the flow`);
  }
  if (state.nodeState.get(nodeId) !== NodeState.UNKNOWN) {
    throw new YianRangeError(`NodeStarted node ${reprText(nodeId)} must have UNKNOWN disposition`);
  }
  if (state.inFlight.has(nodeId)) throw new YianRangeError(`NodeStarted node ${reprText(nodeId)} is already in-flight`);
}

/** Require a resume record to name the exact ordered unfinished frontier. */
function validateRunResumed(state: RunState, record: RunResumedRecord): void {
  requireWorkerCount(record.numWorkers);
  if (state.gated && record.gated !== true) throw new YianRangeError("a resume of a gated run must record gated: true");
  const retries: unknown = record.retryNodeIds;
  if (!Array.isArray(retries) || retries.some((nodeId) => typeof nodeId !== "string")) {
    throw new YianTypeError("RunResumedRecord retry_node_ids must be an array of strings");
  }
  const expected = [...state.inFlight];
  if (!sameItems(record.retryNodeIds, expected)) {
    throw new YianRangeError(
      "RunResumedRecord retry_node_ids must exactly equal ordered in-flight nodes: " +
        `expected ${writeAsText(expected)}, found ${writeAsText([...record.retryNodeIds])}`,
    );
  }
  for (const nodeId of record.retryNodeIds) {
    if (!state.flow.nodes.has(nodeId)) {
      throw new YianRangeError(`RunResumed retry node ${reprText(nodeId)} does not exist in the flow`);
    }
    if (state.nodeState.get(nodeId) !== NodeState.UNKNOWN) {
      throw new YianRangeError(`RunResumed retry node ${reprText(nodeId)} must have UNKNOWN disposition`);
    }
  }
  const closedCalls = retriedAgentCalls(state);
  if (!sameItems(record.closedCalls, closedCalls)) {
    throw new YianRangeError(
      "RunResumedRecord closed_calls must exactly equal the retried nodes' open calls: " +
        `expected ${writeAsText(closedCalls)}, found ${writeAsText([...record.closedCalls])}`,
    );
  }
}

/**
 * The open calls a resume closes, in registration order: those of retried (in-flight) nodes that
 * make no direct host tool call, the agents'. A TOOL node's re-run reuses its call instead. An
 * agent's call registered before its last wake and still open (a timeout wake left it open) is
 * still pending at the host, not an unknown outcome: the replay waits on it again. So is a flow
 * call, which the run answers: the replay grows its scope if the cut came first. So is a held call,
 * whose tool never ran: the hold waits for the host's answer across the crash.
 */
function retriedAgentCalls(state: RunState): string[] {
  const w = state.waits;
  return [...w.calls.values()]
    .filter((call) => {
      if (call.state !== "open" || call.flow || call.held || !state.inFlight.has(call.nodeId)) return false;
      if (state.flow.nodes.get(call.nodeId)?.kind !== NodeKind.AGENT) return false;
      const lastWoken = w._lastWoken.get(call.nodeId);
      return lastWoken === undefined || call.seq > lastWoken;
    })
    .map((call) => call.callId);
}

/** Require a stop record to name the exact ordered in-flight nodes. */
function validateRunStopped(state: RunState, record: RunStoppedRecord): void {
  const nodeIds: unknown = record.nodeIds;
  if (!Array.isArray(nodeIds) || nodeIds.some((nodeId) => typeof nodeId !== "string")) {
    throw new YianTypeError("RunStoppedRecord node_ids must be an array of strings");
  }
  const expected = [...state.inFlight];
  if (!sameItems(record.nodeIds, expected)) {
    throw new YianRangeError(
      "RunStoppedRecord node_ids must exactly equal ordered in-flight nodes: " +
        `expected ${writeAsText(expected)}, found ${writeAsText([...record.nodeIds])}`,
    );
  }
  for (const nodeId of record.nodeIds) {
    if (!state.flow.nodes.has(nodeId)) {
      throw new YianRangeError(`RunStopped node ${reprText(nodeId)} does not exist in the flow`);
    }
    if (state.nodeState.get(nodeId) !== NodeState.UNKNOWN) {
      throw new YianRangeError(`RunStopped node ${reprText(nodeId)} must have UNKNOWN disposition`);
    }
  }
}

/** The host calls among `callIds`: the registered calls that are neither a take, a sleep nor a flow call, in order. */
function hostCalls(state: RunState, callIds: Iterable<string>): string[] {
  return [...callIds].filter((callId) => {
    const call = state.waits.calls.get(callId);
    return call !== undefined && call.tool !== TAKE && call.tool !== SLEEP && !call.flow;
  });
}

/**
 * Require a wait record to move an in-flight node with no pending commit to the waiting set: its
 * `waits` entry (a take or sleep TOOL node's own call, not yet registered; a take's inbox declared,
 * open and with nothing unread a take may read), and `call_ids` naming exactly calls of the node
 * registered since its latest start or wake or still open at it, not closed, including every open
 * or released one; a released one only when it was released after that start or wake. A
 * `steer_inbox` names a declared top-level inbox, on a node that reads a steer inbox.
 */
function validateNodeWaiting(state: RunState, record: NodeWaitingRecord): void {
  const { nodeId } = record;
  const node = state.flow.nodes.get(nodeId);
  if (node === undefined) throw new YianRangeError(`NodeWaiting node ${reprText(nodeId)} does not exist in the flow`);
  if (state.nodeState.get(nodeId) !== NodeState.UNKNOWN) {
    throw new YianRangeError(`NodeWaiting node ${reprText(nodeId)} must have UNKNOWN disposition`);
  }
  if (!state.inFlight.has(nodeId)) throw new YianRangeError(`NodeWaiting node ${reprText(nodeId)} is not in-flight`);
  requireNoPendingCommit(state, nodeId, "NodeWaiting");
  if (record.steerInbox !== null) {
    if (!node.readsSteerInbox) {
      throw new YianRangeError(`NodeWaiting steer_inbox on node ${reprText(nodeId)}, which reads no steer inbox`);
    }
    if (inboxElementType(state, record.steerInbox) === null) {
      throw new YianRangeError(`NodeWaiting steer_inbox ${reprText(record.steerInbox)} is no inbox the START declares`);
    }
  }
  const w = state.waits;
  const toolId = hostToolName(node);
  for (const entry of record.waits) {
    if (toolId !== TAKE && toolId !== SLEEP) {
      throw new YianRangeError(`NodeWaiting node ${reprText(nodeId)} registers a wait but is neither a take nor a sleep`);
    }
    if (entry.tool !== toolId) {
      throw new YianRangeError(`NodeWaiting wait entry tool ${reprText(entry.tool)} isn't the node's tool ${reprText(toolId)}`);
    }
    if (entry.callId !== toolCallId(state.runId!, nodeId)) {
      throw new YianRangeError(`NodeWaiting wait entry call_id ${reprText(entry.callId)} isn't the node's call id`);
    }
    if (w.calls.has(entry.callId)) {
      throw new YianRangeError(`call ${reprText(entry.callId)} is already registered; it belongs to its node until the node settles`);
    }
    if (entry.inbox !== null) {
      const names = fittedTakeInboxes(state, node, entry.inbox, "NodeWaiting wait entry inbox");
      if (names.every((name) => w.inboxes.get(name)?.closed === true)) {
        throw new YianRangeError(`a take can't wait on closed inbox ${shownTakeInbox(entry.inbox)}`);
      }
      for (const name of names) {
        if (availableUnread(w, name).length > 0) {
          throw new YianRangeError(`a take can't wait while inbox ${reprText(name)} holds unread events it may read`);
        }
      }
      if (reclaimedTake(w, nodeId) !== null) {
        throw new YianRangeError(`take node ${reprText(nodeId)} can't wait: it makes again the take commit a resume dropped`);
      }
    }
  }
  const registering = new Set(record.waits.map((entry) => entry.callId));
  // This evaluation's start or wake: what settled after it, the evaluation may have read open.
  const began = state.acceptedStarts.get(nodeId)!;
  for (const callId of record.callIds) {
    if (registering.has(callId)) continue;
    const call = w.calls.get(callId);
    if (call === undefined) throw new YianRangeError(`NodeWaiting call ${reprText(callId)} is not registered`);
    if (call.nodeId !== nodeId) {
      throw new YianRangeError(`NodeWaiting call ${reprText(callId)} belongs to node ${reprText(call.nodeId)}`);
    }
    // A call registered before the evaluation began may be waited on again only if the evaluation
    // found it open (a timeout wake, or a hold's answer, leaves the node's other calls open): open
    // now, or answered after it began, by a host or a flow call's scope. A closed one is refused
    // below.
    const answeredAt = call.state === "answered" ? callSettledAt(state, call) : null;
    const answeredSince = answeredAt !== null && answeredAt > began;
    const settledBefore = call.seq < began && (call.state === "answered" || call.state === "timed_out") && !answeredSince;
    if (settledBefore) {
      throw new YianRangeError(
        `NodeWaiting call ${reprText(callId)} was registered before the node's latest start or wake and settled before it`,
      );
    }
    // An interrupt can land between an agent's `Pending` and the engine's `node_waiting`; the node
    // is wakeable at once and honors it. So is a flow call that failed after this evaluation
    // began: its scope couldn't grow as the node was about to wait, or failed while the node ran.
    const interrupted = call.closedReason === "interrupted" && w.interrupts.has(nodeId);
    const failedSince = call.flow && call.closedReason === "failed" && call.closedSeq! > began;
    if (call.state === "closed" && !interrupted && !failedSince) {
      throw new YianRangeError(`NodeWaiting call ${reprText(callId)} was closed (${call.closedReason})`);
    }
    // A release that landed after the evaluation began finds the hold pended, and the node wakes
    // at once to run it; a call released before is the evaluation's to run, never to wait on.
    if (call.state === "released" && call.releasedSeq! <= began) {
      throw new YianRangeError(`NodeWaiting call ${reprText(callId)} was released before the node's latest start or wake; its agent runs it`);
    }
  }
  for (const call of nodeCalls(w, nodeId)) {
    if ((call.state === "open" || call.state === "released") && !record.callIds.includes(call.callId)) {
      throw new YianRangeError(`NodeWaiting must name the node's ${call.state} call ${reprText(call.callId)}`);
    }
  }
}

/**
 * Require a wake record to name a waiting node whose `timed_out` calls are open calls of the node
 * with a deadline. A wake with no `timed_out` (by answers) needs the node wakeable: every call it
 * waits on settled, a held one settled, or an interrupt naming the node; a timeout wake may leave
 * the node's other calls open (the reducer reads no clock: the engine decides which calls are due).
 */
function validateNodeWoken(state: RunState, record: NodeWokenRecord): void {
  const { nodeId } = record;
  const w = state.waits;
  const waiting = w.waiting.get(nodeId);
  if (waiting === undefined) throw new YianRangeError(`NodeWoken node ${reprText(nodeId)} is not waiting`);
  for (const callId of record.timedOut) {
    const call = w.calls.get(callId);
    if (call === undefined || call.nodeId !== nodeId || call.state !== "open" || call.deadline === null) {
      throw new YianRangeError(`NodeWoken timed_out ${reprText(callId)} isn't an open call of the node with a deadline`);
    }
  }
  // A wake by answers needs the node wakeable; a timeout wake may leave the node's other calls open.
  if (record.timedOut.length === 0 && !isWakeable(w, nodeId)) {
    const open = waiting.callIds.find((callId) => w.calls.get(callId)?.state === "open");
    throw new YianRangeError(`NodeWoken node ${reprText(nodeId)} still waits on open call ${reprText(open ?? waiting.callIds[0] ?? "")}`);
  }
}

/** Require a close record to name an open inbox the START declares. */
function validateInboxClosed(state: RunState, record: InboxClosedRecord): void {
  if (inboxElementType(state, record.inbox) === null) {
    throw new YianRangeError(`InboxClosed inbox ${reprText(record.inbox)} is no inbox the START declares`);
  }
  if (state.waits.inboxes.get(record.inbox)?.closed === true) {
    throw new YianRangeError(`InboxClosed inbox ${reprText(record.inbox)} is already closed`);
  }
}

/**
 * Require a withdraw record to name a declared inbox and the sends a withdraw by its `by` takes
 * back (`withdrawnSends`), in seq order: the whole unread set, as a steer step names its whole
 * queue, or for chosen sends, only unread ones.
 */
function validateInboxWithdrawn(state: RunState, record: InboxWithdrawnRecord): void {
  if (inboxElementType(state, record.inbox) === null) {
    throw new YianRangeError(`InboxWithdrawn inbox ${reprText(record.inbox)} is no inbox the START declares`);
  }
  const unread = withdrawnSends(state, record.inbox, record.by);
  const named = record.chosen ? record.events.every((seq) => unread.includes(seq)) : sameItems(record.events, unread);
  if (!named) {
    const which = record.chosen ? "may name only the unread sends" : "must name the whole unread set";
    const whose = record.by === null ? "of" : "its by sent on";
    throw new YianRangeError(
      `InboxWithdrawn ${which} [${unread.join(", ")}] ${whose} inbox ${reprText(record.inbox)}, found [${record.events.join(", ")}]`,
    );
  }
}

/**
 * Require an interrupt record to name, once each, nodes reading its declared inbox as their steer
 * inbox: in flight, or queued again by a resume, with `readsSteerInbox` and wiring that binds the
 * inbox (`Node.boundSteerInbox`), or waiting with `node_waiting.steer_inbox` equal to it; none
 * holding a pending interrupt already, and none a resume queued again that has honored one. It may
 * name none only when no reader is there to cut: the Stop is recorded for a reader that opens the
 * inbox later. While a Stop stands on the inbox, only the run applies one, which carries that
 * Stop's `by` and names exactly its cut's readers (`prepareAppliedStop`). When a host may record
 * one (the idle, already-stopping and fence rules) is `prepareInterrupt`'s.
 */
function validateInterrupted(state: RunState, record: InterruptedRecord): void {
  const { inbox, nodes } = record;
  if (inboxElementType(state, inbox) === null) {
    throw new YianRangeError(`Interrupted inbox ${reprText(inbox)} is no inbox the START declares`);
  }
  const stop = state.waits.stops.get(inbox);
  if (stop !== undefined && byJson(stop.by) !== byJson(record.by)) {
    throw new YianRangeError(`Interrupted while a Stop stands on ${reprText(inbox)} must carry that Stop's by`);
  }
  if (new Set(nodes).size !== nodes.length) throw new YianRangeError("Interrupted names each node once");
  const w = state.waits;
  for (const nodeId of nodes) {
    const node = state.flow.nodes.get(nodeId);
    if (node === undefined) throw new YianRangeError(`Interrupted node ${reprText(nodeId)} does not exist in the flow`);
    const waiting = w.waiting.get(nodeId);
    if (waiting !== undefined) {
      if (waiting.steerInbox !== inbox) {
        throw new YianRangeError(`Interrupted node ${reprText(nodeId)} waits without reading steer inbox ${reprText(inbox)}`);
      }
    } else if (!state.inFlight.has(nodeId) && !retried(state, nodeId)) {
      throw new YianRangeError(`Interrupted node ${reprText(nodeId)} is neither in flight nor waiting`);
    } else if (!node.readsSteerInbox) {
      throw new YianRangeError(`Interrupted node ${reprText(nodeId)} reads no steer inbox`);
    } else if (boundSteerInbox(state, nodeId) !== inbox) {
      throw new YianRangeError(`Interrupted node ${reprText(nodeId)} isn't bound to read steer inbox ${reprText(inbox)}`);
    }
    if (w.interrupts.has(nodeId)) throw new YianRangeError(`Interrupted node ${reprText(nodeId)} already holds a pending interrupt`);
    // A node a resume queued again is named only as a cut would: before it ran on, still free.
    if (retried(state, nodeId) && w._honored.has(nodeId)) {
      throw new YianRangeError(`Interrupted node ${reprText(nodeId)}, queued again by a resume, has honored an interrupt`);
    }
  }
  for (const nodeId of record.unopened) {
    // Only a live press lists them: in flight, bound to the inbox (as checked above), not waiting.
    if (!state.inFlight.has(nodeId)) {
      throw new YianRangeError(`Interrupted lists node ${reprText(nodeId)} as unopened, but it isn't in flight`);
    }
  }
  if (stop !== undefined && record.unopened.length > 0) {
    throw new YianRangeError(`Interrupted while a Stop stands on ${reprText(inbox)} lists no unopened node`);
  }
  if (stop === undefined && nodes.length > 0) return;
  const waiting = waitingReaders(state, inbox).filter((nodeId) => !w.interrupts.has(nodeId));
  const cut = [...waiting, ...freeBoundReaders(state, inbox)];
  if (stop === undefined) {
    // A record naming no one says no reader is there to cut.
    if (cut.length === 0) return;
    const what = waiting.length > 0 ? "waiting node" : "node";
    throw new YianRangeError(`Interrupted must name ${what} ${reprText(cut[0]!)}, which reads steer inbox ${reprText(inbox)}`);
  }
  // The run applies a Stop to exactly its cut's readers, the opener among them.
  if (cut.length !== nodes.length || !cut.every((nodeId) => nodes.includes(nodeId))) {
    const names = [...cut].sort(compareCodeUnits).map(reprText).join(", ");
    throw new YianRangeError(`Interrupted while a Stop stands on ${reprText(inbox)} must name exactly its readers ${names}`);
  }
}

/**
 * Require a run failure at quiescence with nodes waiting and none wakeable, holding the failure of
 * the route that proved END unreachable.
 */
function validateRunFailed(state: RunState, record: RunFailedRecord): void {
  requireWaitingQuiescence(state, "RunFailed");
  const latch = state.terminalUnreachableFailure;
  if (latch === null) throw new YianRangeError("RunFailed requires a route that proved END unreachable");
  if (!sameFailure(record.failure, latch)) {
    throw new YianRangeError("RunFailedRecord failure must be the failure of the route that proved END unreachable");
  }
}

/** Require quiescence with nodes waiting: none in flight or ready, at least one waiting, none wakeable. */
function requireWaitingQuiescence(state: RunState, kind: string): void {
  if (state.inFlight.size > 0 || state.ready.length > 0) throw new YianRangeError(`${kind} requires no node in flight or ready`);
  if (state.waits.waiting.size === 0) throw new YianRangeError(`${kind} requires a waiting node`);
  const wakeable = wakeableNodes(state.waits);
  if (wakeable.length > 0) throw new YianRangeError(`${kind} while node ${reprText(wakeable[0]!)} is wakeable`);
}

/**
 * Require a run-wait record at quiescence: nothing in flight or ready, waiting nodes named in
 * `node_waiting` order, none wakeable, and no `run_waiting` as the last frontier record (nothing
 * could have changed since).
 */
function validateRunWaiting(state: RunState, record: RunWaitingRecord): void {
  const w = state.waits;
  requireWaitingQuiescence(state, "RunWaiting");
  const expected = [...w.waiting.keys()];
  if (!sameItems(record.nodeIds, expected)) {
    throw new YianRangeError(
      "RunWaitingRecord node_ids must exactly equal the waiting nodes in order: " +
        `expected ${writeAsText(expected)}, found ${writeAsText([...record.nodeIds])}`,
    );
  }
  if (w.lastFrontier === "run_waiting") throw new YianRangeError("RunWaiting follows a RunWaiting with nothing changed");
}

/**
 * Require a step record to name an existing unknown node, in flight, waiting, or put back in ready
 * by a resume (`retried`), and be its next step. A `pending` step registers a host call; a
 * `tool_result` for a registered call answers it. A node that isn't running records only a host's
 * `tool_result` answering one of its open calls, or a `released` step naming one of its holds. An
 * agent records no `model_call` or honor while one of its calls is released. Only a step a host
 * call writes holds `by` (`hostWritten`).
 */
function validateNodeStep(state: RunState, record: NodeStepRecord): void {
  const nodeId: unknown = record.nodeId;
  if (typeof nodeId !== "string") throw new YianTypeError("NodeStepRecord node_id must be a string");
  if (!state.flow.nodes.has(nodeId)) {
    throw new YianRangeError(`NodeStep node ${reprText(nodeId)} does not exist in the flow`);
  }
  if (state.nodeState.get(nodeId) !== NodeState.UNKNOWN) {
    throw new YianRangeError(`NodeStep node ${reprText(nodeId)} must have UNKNOWN disposition`);
  }
  const idle = !state.inFlight.has(nodeId);
  if (idle && !takesHostRecord(state, nodeId)) throw new YianRangeError(`NodeStep node ${reprText(nodeId)} is not in-flight`);
  const expected = (state.nodeSteps.get(nodeId)?.length ?? 0) + 1;
  if (record.n !== expected) {
    throw new YianRangeError(`node step n is not dense: node ${reprText(nodeId)} step ${record.n}, expected ${expected}`);
  }
  const step = record.step;
  if (step["kind"] === "tool_result") {
    if (Object.hasOwn(step, "background")) validateYieldStep(state, nodeId, step, idle);
    if (Object.hasOwn(step, "shows")) validateShowsStep(state, nodeId, step, idle);
    validateToolResultStep(state, nodeId, step, idle);
  } else if (step["kind"] === "released") {
    validateReleasedStep(state, nodeId, step);
  } else if (idle) {
    throw new YianRangeError(`${idleNode(state, nodeId)} records only a tool_result answering one of its open calls`);
  } else if (step["kind"] === "model_call") {
    // The agent settles every call the host released before it moves on or honors an interrupt.
    requireNoReleased(state, nodeId, "a model_call step");
  } else if (step["kind"] === "interrupted") {
    requireNoReleased(state, nodeId, "an interrupted step");
    validateInterruptedStep(state, nodeId, step);
  } else if (step["kind"] === "pending") {
    validatePendingStep(state, nodeId, step);
  } else if (step["kind"] === "steer") {
    validateSteerStep(state, nodeId, step);
  }
  if (record.by !== null && !hostWritten(state, nodeId, step)) {
    throw new YianRangeError(
      `node step ${record.n} of ${reprText(nodeId)} holds by, which only a released step or a tool_result answering an open host call holds`,
    );
  }
}

/** Whether a host call writes `step` on `nodeId`: a `released` step, or a `tool_result` answering an open host call. */
function hostWritten(state: RunState, nodeId: string, step: Readonly<JsonObject>): boolean {
  if (step["kind"] === "released") return true;
  if (step["kind"] !== "tool_result") return false;
  const call = resultCall(state, nodeId, typeof step["tool_call_id"] === "string" ? step["tool_call_id"] : step["call_id"]);
  return call?.state === "open" && !call.flow;
}

/** How a node that isn't running reads in a message: waiting, or put back in ready by a resume. */
function idleNode(state: RunState, nodeId: string): string {
  return state.waits.waiting.has(nodeId) ? `waiting node ${reprText(nodeId)}` : `node ${reprText(nodeId)}, not started again since its resume,`;
}

/** Refuse `what` on `nodeId` while one of its calls is released: its agent settles each one first. */
function requireNoReleased(state: RunState, nodeId: string, what: string): void {
  const released = nodeCalls(state.waits, nodeId).find((call) => call.state === "released");
  if (released !== undefined) {
    throw new YianRangeError(`${what} on node ${reprText(nodeId)}, whose released call ${reprText(released.callId)} has no result`);
  }
}

/**
 * Require a running node's `interrupted` step, its honor of a host interrupt, to hold only `kind`
 * and `by`, the seq of the `interrupted` record the node holds pending.
 */
function validateInterruptedStep(state: RunState, nodeId: string, step: Readonly<JsonObject>): void {
  const keys = Object.keys(step);
  if (keys.length !== 2 || !Object.hasOwn(step, "by")) throw new YianRangeError("an interrupted step holds only kind and by");
  const pending = state.waits.interrupts.get(nodeId);
  if (pending === undefined) throw new YianRangeError(`an interrupted step on node ${reprText(nodeId)}, which holds no pending interrupt`);
  // An int, so the log writes it as an int.
  const by = typeof step["by"] === "bigint" ? stepInt(step["by"]) : null;
  if (by !== pending) {
    throw new YianRangeError(`node ${reprText(nodeId)}'s interrupted step must name its pending interrupt ${pending}, got ${writeAsText(step["by"] ?? null)}`);
  }
}

/**
 * The host call a `pending` step registers already closed: the node holds a pending interrupt,
 * whose record closed its calls before a tool already running pended. None for any other step.
 */
function bornClosedCalls(state: RunState, record: NodeStepRecord): string[] {
  const { step } = record;
  if (step["kind"] !== "pending" || !state.waits.interrupts.has(record.nodeId) || typeof step["call_id"] !== "string") return [];
  return [step["call_id"]];
}

/** The keys a `steer` step holds. */
const STEER_STEP_KEYS = ["kind", "inbox", "from"] as const;

/**
 * Require a running node's `steer` step to consume the whole unread queue of its one steer inbox:
 * the node reads a steer inbox (`readsSteerInbox`); exactly `kind`, `inbox` and `from`; `inbox` a
 * declared top-level inbox, the one any earlier steer step of the node named; `from` the inbox's
 * unread events a read may take (`availableUnread`), in order, at least one.
 */
function validateSteerStep(state: RunState, nodeId: string, step: Readonly<JsonObject>): void {
  if (!state.flow.nodes.get(nodeId)!.readsSteerInbox) {
    throw new YianRangeError(`a steer step on node ${reprText(nodeId)}, which reads no steer inbox`);
  }
  const keys = Object.keys(step);
  if (keys.length !== STEER_STEP_KEYS.length || !STEER_STEP_KEYS.every((key) => Object.hasOwn(step, key))) {
    throw new YianRangeError("a steer step holds only kind, inbox and from");
  }
  const inbox = step["inbox"];
  if (typeof inbox !== "string" || inboxElementType(state, inbox) === null) {
    throw new YianRangeError(`steer inbox ${typeof inbox === "string" ? reprText(inbox) : writeAsText(inbox ?? null)} is no inbox the START declares`);
  }
  const earlier = (state.nodeSteps.get(nodeId) ?? []).find((prior) => prior["kind"] === "steer");
  if (earlier !== undefined && earlier["inbox"] !== inbox) {
    throw new YianRangeError(
      `node ${reprText(nodeId)} reads steer inbox ${reprText(String(earlier["inbox"]))}, not ${reprText(inbox)}`,
    );
  }
  // Ints, so the log writes them as ints.
  const raw = step["from"];
  const from = Array.isArray(raw) && raw.every((seq) => typeof seq === "bigint") ? seqList(raw) : null;
  if (from === null) throw new YianRangeError("a steer step's from must be a list of send seqs (ints)");
  if (from.length === 0) throw new YianRangeError("a steer step consumes at least one event");
  const queue = availableUnread(state.waits, inbox);
  if (from.length !== queue.length || from.some((seq, index) => seq !== queue[index])) {
    throw new YianRangeError(
      `a steer step must consume the whole unread queue [${queue.join(", ")}], found [${from.join(", ")}]`,
    );
  }
}

/**
 * Require a yield, a `tool_result` whose `background` says its call moved to the background, to be
 * written by a running node that lets its tools run there (`allowsBackgroundTools`), in the shape
 * `yieldFacts` reads: `handle` the call id (`<run>/<node>/<n>/<index>`) its `call_id` has in the
 * node's latest reply, and `tool` the name that call names; `inbox` a top-level inbox whose events
 * can be a `Message`, and the inbox the node's steer steps and earlier yields name. Its handle
 * isn't in the run's map yet, and no call of the run holds its label.
 */
function validateYieldStep(state: RunState, nodeId: string, step: Readonly<JsonObject>, idle: boolean): void {
  if (!state.flow.nodes.get(nodeId)!.allowsBackgroundTools()) {
    throw new YianRangeError(`node ${reprText(nodeId)} doesn't run tools in the background`);
  }
  if (idle) throw new YianRangeError(`${idleNode(state, nodeId)} records no yield; only a running node does`);
  // Its shape, as the run scan's fold reads it.
  const { handle, inbox, tool, label } = yieldFacts(step);
  // An agent's calls are mostly unregistered, so its latest reply is what names them.
  const latest = latestReply(state, nodeId);
  const reply = latest === null ? undefined : state.nodeSteps.get(nodeId)![latest - 1]!["output"];
  const parts = isRecord(reply) && Array.isArray(reply["parts"]) ? reply["parts"] : [];
  const toolCalls = parts.filter((part): part is JsonObject => isRecord(part) && part["type"] === "tool_call");
  const index = toolCalls.findIndex((part) => part["id"] === step["call_id"]);
  const expected = index < 0 ? null : `${state.runId}/${nodeId}/${latest}/${index}`;
  if (handle !== expected) {
    const call = expected === null ? `, which has no call ${writeAsText(step["call_id"] ?? null)}` : `: ${reprText(expected)}`;
    throw new YianRangeError(
      `a yield's handle must be a call of node ${reprText(nodeId)} in its latest reply${call}; found ${reprText(handle)}`,
    );
  }
  const named = toolCalls[index]!["name"];
  if (tool !== named) {
    throw new YianRangeError(`a yield's tool ${reprText(tool)} isn't the tool its call names, ${reprText(String(named))}`);
  }
  if (inboxElementType(state, inbox) === null) {
    throw new YianRangeError(`a yield's inbox ${reprText(inbox)} is no inbox the START declares`);
  }
  // The top-level inbox, which the end note is sent to, whatever a def's input declared it as.
  if (!inboxHoldsMessages(state, inbox)) throw new YianRangeError(`a yield's inbox ${reprText(inbox)} can't hold a Message`);
  const reads = steerInboxOf(state, nodeId);
  if (reads !== undefined && reads !== inbox) {
    throw new YianRangeError(`node ${reprText(nodeId)} reads steer inbox ${reprText(reads)}, not ${reprText(inbox)}`);
  }
  if (state.background.calls.has(handle)) throw new YianRangeError(`call ${reprText(handle)} already moved to the background`);
  if ([...state.background.calls.values()].some((call) => call.label === label)) {
    throw new YianRangeError(`label \`${label}\` is already used in this run`);
  }
}

/** What the state knows of the steer inbox node `nodeId` reads: its steer steps', else its earlier yields'. */
function steerInboxOf(state: RunState, nodeId: string): string | undefined {
  const steer = (state.nodeSteps.get(nodeId) ?? []).find((prior) => prior["kind"] === "steer");
  return steer === undefined ? [...state.background.calls.values()].find((call) => call.node === nodeId)?.inbox : String(steer["inbox"]);
}

/**
 * Require a claimer's `tool_result`, whose `shows` settles background calls `shown`, to be written
 * by a running node that lets its tools run in the background, in the shape `shownEnds` reads, each
 * call it shows open and of the steer inbox the state knows the node reads.
 */
function validateShowsStep(state: RunState, nodeId: string, step: Readonly<JsonObject>, idle: boolean): void {
  if (!state.flow.nodes.get(nodeId)!.allowsBackgroundTools()) {
    throw new YianRangeError(`node ${reprText(nodeId)} doesn't run tools in the background`);
  }
  if (idle) throw new YianRangeError(`${idleNode(state, nodeId)} shows no background call; only a running node does`);
  // What the state knows of the node's steer inbox. A node that has read no steer and moved no call
  // has none it knows, so the check can't refuse its showing another inbox's call; the live loop
  // claims only calls of the agent's own inbox.
  const reads = steerInboxOf(state, nodeId);
  for (const { handle } of shownEnds(step)) {
    const call = state.background.calls.get(handle);
    const shows = `a tool_result shows background call ${reprText(handle)}`;
    if (call?.state !== "open") throw new YianRangeError(`${shows}, which isn't open`);
    if (reads !== undefined && call.inbox !== reads) {
      throw new YianRangeError(`${shows} of inbox ${reprText(call.inbox)}; node ${reprText(nodeId)} reads ${reprText(reads)}`);
    }
  }
}

/** The steps' fields only an AGENT's `pending` step holds. */
const AGENT_PENDING_FIELDS = [
  "tool_call_id", "reply", "index", "flow", "note", "held", "source", "target", "group_end",
] as const;

/** The keys of a held call's `pending` step: the hold, written before its tool runs. */
const HOLD_STEP_KEYS = ["kind", "call_id", "tool", "tool_call_id", "reply", "index", "held", "source", "group_end"] as const;

/**
 * Require a hold's `pending` step to hold exactly `HOLD_STEP_KEYS`, and maybe a `target`: `held:
 * true`, a tool other than the never-gated `ask_user` and `load_skill`, a `ToolSource`, a target
 * as the host's check saw it (a JSON object, bounded with the whole step by the run's event
 * limit), an `index` among the `calls` tool calls of its reply, and a `group_end` (the last call
 * of its concurrency group) from its `index` to the reply's last call. A step holds `source`,
 * `target` and `group_end` only as a hold.
 */
function requireHoldStep(step: Readonly<JsonObject>, index: number, calls: number): void {
  if (!Object.hasOwn(step, "held")) {
    throw new YianRangeError("a pending step holds source, group_end and target only as a hold");
  }
  const keys = Object.keys(step).filter((key) => key !== "target");
  if (keys.length !== HOLD_STEP_KEYS.length || !HOLD_STEP_KEYS.every((key) => Object.hasOwn(step, key))) {
    throw new YianRangeError(
      "a hold's pending step holds exactly kind, call_id, tool, tool_call_id, reply, index, held, source and group_end, " +
        "and may hold target",
    );
  }
  if (Object.hasOwn(step, "target") && !isRecord(step["target"])) throw new YianRangeError("a hold's target must be a JSON object");
  if (step["held"] !== true) throw new YianRangeError("a hold's pending step says held: true");
  if (step["tool"] === ASK_USER || step["tool"] === LOAD_SKILL) {
    throw new YianRangeError(`a hold's tool can't be ${String(step["tool"])}, whose calls are never checked`);
  }
  if (!isToolSource(step["source"])) throw new YianRangeError("a hold's source must be a tool source");
  if (index >= calls) throw new YianRangeError(`a hold's index ${index} is past its reply's last call ${calls - 1}`);
  const end = stepInt(step["group_end"]);
  if (end === null || end < index || end >= calls) {
    throw new YianRangeError(`a hold's group_end must be an int from its index ${index} to its reply's last call ${calls - 1}`);
  }
}

/** The number of tool calls in the reply of `nodeId`'s `model_call` step `reply`. */
function replyCallCount(state: RunState, nodeId: string, reply: number): number {
  const output = state.nodeSteps.get(nodeId)?.[reply - 1]?.["output"];
  const parts = isRecord(output) ? output["parts"] : undefined;
  return Array.isArray(parts) ? parts.filter((part) => isRecord(part) && part["type"] === "tool_call").length : 0;
}

/**
 * Return the name a node's host tool call shows in its steps and waits: the tool id, or
 * `<group>_<tool>` for a group's tool; `null` for a node that calls no host tool.
 */
function hostToolName(node: Node): string | null {
  const call = node.hostToolCall();
  return call === null ? null : visibleToolName(call.group, call.toolId);
}

/**
 * Require a running node's `pending` step to register its own host call. An AGENT's is checked by
 * `validateAgentPendingStep`. Otherwise the node makes a host tool call that isn't a take or
 * sleep, `tool` is its tool, `call_id` its TOOL call id, not yet registered; no agent fields; a
 * `deadline` only on an `ask`, as a record time; `arguments` an object; and the whole step within
 * the run's `MAX_EVENT_BYTES`.
 */
function validatePendingStep(state: RunState, nodeId: string, step: Readonly<JsonObject>): void {
  const node = state.flow.nodes.get(nodeId)!;
  if (node.kind === NodeKind.AGENT) {
    validateAgentPendingStep(state, nodeId, step);
    return;
  }
  const toolId = hostToolName(node);
  if (toolId === null) throw new YianRangeError(`a pending step on node ${reprText(nodeId)}, which calls no host tool`);
  if (toolId === TAKE || toolId === SLEEP) {
    throw new YianRangeError(`a pending step on node ${reprText(nodeId)}, whose ${toolId} the engine decides`);
  }
  const { call_id: callId, tool } = step;
  if (tool !== toolId) throw new YianRangeError(`pending tool ${writeAsText(tool ?? null)} isn't node ${reprText(nodeId)}'s tool ${reprText(toolId)}`);
  if (callId !== toolCallId(state.runId!, nodeId)) {
    throw new YianRangeError(`pending call_id ${writeAsText(callId ?? null)} isn't node ${reprText(nodeId)}'s call id`);
  }
  for (const field of AGENT_PENDING_FIELDS) {
    if (Object.hasOwn(step, field)) throw new YianRangeError(`a TOOL node's pending step holds no ${field}`);
  }
  if (Object.hasOwn(step, "deadline")) {
    if (tool !== ASK) throw new YianRangeError(`a pending ${reprText(tool)} call has no deadline; only ask times out`);
    requirePendingDeadline(step);
  }
  if (!isRecord(step["arguments"])) throw new YianRangeError("pending arguments must be an object");
  if (Object.hasOwn(step, "request") && (tool !== ASK || !isRecord(step["request"]))) {
    throw new YianRangeError("only an ask's pending step holds a request, its question as an object");
  }
  requireNewPendingCall(state, callId, step);
}

/**
 * Require an AGENT's `pending` step to register a call of its latest reply: `tool` a granted
 * tool's name, neither take nor sleep; `tool_call_id` the provider's id; `reply` the `n` of the
 * node's latest `model_call` step and `index` the call's place among its tool calls, which
 * `call_id` (`<run>/<node>/<reply>/<index>`) names; no `arguments` (they are in the reply) but on
 * a call of a flow the node grants, which says `flow: true` and holds its `arguments` as an
 * object; a `deadline` only on `ask_user`, as a record time; a `note` (`checkGateText`) on any
 * tool but `ask_user` and `load_skill`; not yet registered, and within the run's
 * `MAX_EVENT_BYTES`. A hold's fields are `requireHoldStep`'s.
 */
function validateAgentPendingStep(state: RunState, nodeId: string, step: Readonly<JsonObject>): void {
  const { call_id: callId, tool, tool_call_id: toolCallIdOf } = step;
  if (typeof tool !== "string" || tool === "" || tool === TAKE || tool === SLEEP) {
    throw new YianRangeError(`an agent's pending tool must name a host tool, got ${writeAsText(tool ?? null)}`);
  }
  if (typeof toolCallIdOf !== "string" || toolCallIdOf === "") {
    throw new YianRangeError("an agent's pending tool_call_id must be a non-empty string");
  }
  const index = stepInt(step["index"]);
  if (index === null || index < 0) throw new YianRangeError("an agent's pending index must be an int of at least 0");
  const reply = stepInt(step["reply"]);
  const latest = latestReply(state, nodeId);
  if (reply === null || reply !== latest) {
    throw new YianRangeError(
      `an agent's pending reply must be node ${reprText(nodeId)}'s latest model_call step ${latest ?? "(none)"}, ` +
        `got ${writeAsText(step["reply"] ?? null)}`,
    );
  }
  if (callId !== `${state.runId}/${nodeId}/${reply}/${index}`) {
    const which = `call ${index} of node ${reprText(nodeId)}'s reply ${reply}`;
    throw new YianRangeError(`pending call_id ${writeAsText(callId ?? null)} isn't ${which}`);
  }
  if (["held", "source", "target", "group_end"].some((key) => Object.hasOwn(step, key))) {
    requireHoldStep(step, index, replyCallCount(state, nodeId, reply));
  } else if (Object.hasOwn(step, "flow")) {
    const flows = state.flow.nodes.get(nodeId)!.originChildSegments();
    if (step["flow"] !== true || !flows.includes(tool)) {
      throw new YianRangeError(`an agent's pending step says flow: true only for a flow it grants, not ${reprText(tool)}`);
    }
    if (!isRecord(step["arguments"])) throw new YianRangeError("a flow call's pending step holds its arguments as an object");
    // The node's earlier calls of the flow number its scopes from 0.
    const earlier = (state.nodeSteps.get(nodeId) ?? []).filter(
      (other) => other["kind"] === "pending" && other["flow"] === true && other["tool"] === tool,
    ).length;
    const scope = `${nodeId}/${tool}#${earlier}`;
    if (step["scope"] !== scope) {
      throw new YianRangeError(`flow call ${writeAsText(callId ?? null)}'s scope must be ${reprText(scope)}, got ${writeAsText(step["scope"] ?? null)}`);
    }
  } else if (Object.hasOwn(step, "arguments") || Object.hasOwn(step, "scope")) {
    throw new YianRangeError("an agent's pending step holds no arguments or scope; they are in its reply");
  }
  if (Object.hasOwn(step, "deadline")) {
    if (tool !== ASK_USER) throw new YianRangeError(`an agent's pending ${reprText(tool)} call has no deadline; only ask_user times out`);
    requirePendingDeadline(step);
  }
  if (Object.hasOwn(step, "note")) {
    if (tool === ASK_USER || tool === LOAD_SKILL) {
      throw new YianRangeError(`a ${tool} call's pending step holds no note; its calls are never checked`);
    }
    checkGateText(step["note"], "a pending step's note");
  }
  requireNewPendingCall(state, callId, step);
}

/** The keys a `released` step may hold. */
const RELEASED_STEP_KEYS: ReadonlySet<string> = new Set(["kind", "call_id", "note"]);

/**
 * Require an AGENT's `released` step, the host's release of a held call: only `kind`, `call_id`
 * and an optional `note` (`checkGateText`); `call_id` names a call of this node a hold's `pending`
 * step registered, still open, so never released before.
 */
function validateReleasedStep(state: RunState, nodeId: string, step: Readonly<JsonObject>): void {
  if (state.flow.nodes.get(nodeId)!.kind !== NodeKind.AGENT) {
    throw new YianRangeError(`a released step on node ${reprText(nodeId)}, which isn't an agent`);
  }
  if (!Object.hasOwn(step, "call_id") || Object.keys(step).some((key) => !RELEASED_STEP_KEYS.has(key))) {
    throw new YianRangeError("a released step holds only kind, call_id and note");
  }
  const callId = step["call_id"];
  const call = typeof callId === "string" ? state.waits.calls.get(callId) : undefined;
  if (call?.nodeId === nodeId && call.releasedSeq !== null) {
    throw new YianRangeError(`a released step names call ${reprText(call.callId)}, which was released already`);
  }
  if (call === undefined || call.nodeId !== nodeId || pendingStepOf(state, call)?.["held"] !== true) {
    const named = typeof callId === "string" ? reprText(callId) : writeAsText(callId ?? null);
    throw new YianRangeError(`a released step names call ${named}, which isn't a hold of node ${reprText(nodeId)}`);
  }
  if (call.state !== "open") {
    throw new YianRangeError(`a released step names call ${reprText(call.callId)}, which is already ${settledText(call)}`);
  }
  if (Object.hasOwn(step, "note")) checkGateText(step["note"], "a released step's note");
}

/** Require a `pending` step's `deadline` to be a record time. */
function requirePendingDeadline(step: Readonly<JsonObject>): void {
  const deadline = step["deadline"];
  if (typeof deadline !== "string") throw new YianRangeError("pending deadline must be a record time");
  requireRecordTime(deadline, "pending deadline");
}

/**
 * Require a `pending` step within the run's `MAX_EVENT_BYTES` whose call isn't registered yet, or
 * is a released call registering again (its tool pended, or its flow is to grow) under its own
 * tool and tool call id, not as a hold and with no note: the host's note is on its release.
 */
function requireNewPendingCall(state: RunState, callId: string, step: Readonly<JsonObject>): void {
  const size = eventBytes(step);
  if (size > state.runDefaults.maxEventBytes) throw new YianRangeError(eventTooLarge(`the pending step of ${reprText(callId)}`, size, state));
  const registered = state.waits.calls.get(callId);
  if (registered === undefined) return;
  if (registered.state !== "released" || Object.hasOwn(step, "held")) {
    throw new YianRangeError(`call ${reprText(callId)} is already registered; it belongs to its node until the node settles`);
  }
  if (step["tool"] !== registered.tool || step["tool_call_id"] !== registered.resultKey || Object.hasOwn(step, "note")) {
    throw new YianRangeError(
      `released call ${reprText(callId)} registers again only as tool ${reprText(registered.tool)}, ` +
        `call ${reprText(registered.resultKey)}, with no note`,
    );
  }
  if (releasedSince(state, registered)) {
    throw new YianRangeError(
      `released call ${reprText(callId)} was released after its node's latest start or wake; that evaluation never runs it`,
    );
  }
}

/**
 * Whether released call `call` was released after its in-flight node's latest start or wake: that
 * evaluation read the hold open, so it never runs the call.
 */
function releasedSince(state: RunState, call: Call): boolean {
  return call.releasedSeq! > state.acceptedStarts.get(call.nodeId)!;
}

/** A step field's int (a recorded int reads back as a bigint), or `null` when it isn't a safe int. */
function stepInt(value: unknown): number | null {
  const n = typeof value === "bigint" ? Number(value) : value;
  return typeof n === "number" && Number.isSafeInteger(n) ? n : null;
}

/** The `n` of `nodeId`'s latest `model_call` step, or `null` before any. */
function latestReply(state: RunState, nodeId: string): number | null {
  // The waits fold keeps the step's seq; scanning the steps for it cost O(steps) per call result.
  const seq = state.waits._replies.get(nodeId);
  const at = seq === undefined ? -1 : stepIndexAt(state, nodeId, seq);
  return at < 0 ? null : at + 1;
}

/**
 * Require a `tool_result` step for a registered call (its `tool_call_id ?? call_id` is the call's
 * result key) to answer an open host call of this node (never a take or sleep, which the run
 * settles itself), within the run's `MAX_EVENT_BYTES`. A result no call registered (an agent's
 * inline call) is the node's own detail, refused only on a node that isn't running (`idle`).
 *
 * An AGENT's result refers to a registered call only when that call is its own node's and of its
 * latest reply (`resultCall`), since provider ids repeat across replies and nodes. A call closed
 * by record takes one more result on a running AGENT, its closer: `closed` equal to the call's
 * reason, once. A released call takes one result on its running agent: its run's, or `closed:
 * "skipped"` or `"crashed"` for one it didn't run; an evaluation that began before the release
 * writes only `skipped`, for a pending interrupt. No other result carries `closed` for a
 * registered call. A flow call its scope's END answered takes one result on its running agent:
 * exactly the answer that output gives. A refused call's result and a note are
 * `validateGateResult`'s.
 */
function validateToolResultStep(state: RunState, nodeId: string, step: Readonly<JsonObject>, idle: boolean): void {
  const key = typeof step["tool_call_id"] === "string" ? step["tool_call_id"] : step["call_id"];
  const call = resultCall(state, nodeId, key);
  if (step["closed"] === "refused" || Object.hasOwn(step, "note")) validateGateResult(state, nodeId, step, call);
  if (call === undefined) {
    if (idle) {
      throw new YianRangeError(`${idleNode(state, nodeId)} records only a tool_result answering one of its open calls`);
    }
    return;
  }
  if (call.nodeId !== nodeId) {
    throw new YianRangeError(`tool_result for call ${reprText(call.callId)} of node ${reprText(call.nodeId)}, not ${reprText(nodeId)}`);
  }
  if (call.tool === TAKE || call.tool === SLEEP) {
    throw new YianRangeError(`tool_result for call ${reprText(call.callId)}, a ${call.tool}, which the run settles itself`);
  }
  const agent = state.flow.nodes.get(nodeId)!.kind === NodeKind.AGENT;
  const closed = step["closed"];
  if (closed !== undefined && call.state === "open") {
    throw new YianRangeError(`tool_result for open call ${reprText(call.callId)} can't be a closer; only a record closes a call`);
  }
  if (agent && !idle && call.state === "closed" && closed === call.closedReason) {
    if (call.resultSeq !== null) throw new YianRangeError(`call ${reprText(call.callId)} already has its closer`);
  } else if (agent && !idle && call.flow && call.state === "answered" && call.resultSeq === null) {
    // Its scope's END answered it; the agent records the answer it reads, exactly.
    if (!sameStep(step, flowAnswerStep(state, call))) {
      throw new YianRangeError(`tool_result for flow call ${reprText(call.callId)} isn't the output its scope committed`);
    }
  } else if (agent && !idle && call.state === "released") {
    if (closed !== undefined && closed !== "skipped" && closed !== "crashed") {
      throw new YianRangeError(
        `tool_result for released call ${reprText(call.callId)} closes it only skipped or crashed, not ${writeAsText(closed)}`,
      );
    }
    if (releasedSince(state, call) && !(closed === "skipped" && state.waits.interrupts.has(nodeId))) {
      throw new YianRangeError(
        `tool_result for released call ${reprText(call.callId)}, released after its node's latest start or wake; ` +
          "that evaluation pends it again, or skips it for a pending interrupt",
      );
    }
  } else if (call.state !== "open") {
    throw new YianRangeError(`tool_result for call ${reprText(call.callId)}, which is already ${settledText(call)}`);
  }
  const size = eventBytes(step);
  if (size > state.runDefaults.maxEventBytes) throw new YianRangeError(eventTooLarge(`the answer to ${reprText(call.callId)}`, size, state));
}

/**
 * Require a `tool_result` the host's check before a call shaped, a refusal (`closed: "refused"`)
 * or an allowed call's result with a `note`, to be an AGENT's, for a call no `pending` step
 * registered (`call` is `undefined`): the check decides before a call pends, and a call that pends
 * keeps its note on its `pending` step. A refusal never started (`started_at: null`), is an error
 * whose `output` is the refusal text the model reads (`checkGateText`), and holds no note; a note
 * passes `checkGateText`, on a result that is no closer.
 */
function validateGateResult(state: RunState, nodeId: string, step: Readonly<JsonObject>, call: Call | undefined): void {
  const refused = step["closed"] === "refused";
  const what = refused ? "a refused tool_result" : "a tool_result with a note";
  if (state.flow.nodes.get(nodeId)!.kind !== NodeKind.AGENT) {
    throw new YianRangeError(`${what} on node ${reprText(nodeId)}, which isn't an agent`);
  }
  if (call !== undefined) {
    const which = `call ${reprText(call.callId)}, which a pending step registered`;
    throw new YianRangeError(
      refused
        ? `a refused tool_result for ${which}; only a call that never pended is refused`
        : `a tool_result for ${which}, holds no note; its pending step does`,
    );
  }
  if (refused) {
    if (Object.hasOwn(step, "note")) throw new YianRangeError("a refused tool_result holds no note");
    if (step["started_at"] !== null || step["is_error"] !== true) {
      throw new YianRangeError("a refused tool_result has started_at null, is_error true and its text as output");
    }
    checkGateText(step["output"], "a refused tool_result's output");
    return;
  }
  if (Object.hasOwn(step, "closed")) throw new YianRangeError("a tool_result with a note is no closer");
  checkGateText(step["note"], "a tool_result's note");
}

/**
 * The registered call a `tool_result` step on `nodeId` with result key `key` refers to, or
 * `undefined`. A TOOL node's key is a call id, unique in the run, so any node's call may match (and
 * the caller refuses another node's). An AGENT's key is a provider id, which repeats across
 * replies and nodes, so only its own calls of its latest reply match.
 *
 * @throws RangeError when two calls of the latest reply share the key.
 */
function resultCall(state: RunState, nodeId: string, key: unknown): Call | undefined {
  if (state.flow.nodes.get(nodeId)!.kind !== NodeKind.AGENT) {
    return [...state.waits.calls.values()].find((each) => each.resultKey === key);
  }
  const latest = latestReply(state, nodeId);
  const calls = nodeCalls(state.waits, nodeId).filter(
    (each) => each.resultKey === key && stepInt(pendingStepOf(state, each)?.["reply"]) === latest,
  );
  if (calls.length > 1) {
    const ids = writeAsText(calls.map((each) => each.callId));
    throw new YianRangeError(`calls ${ids} of one reply share the tool call id ${reprText(String(key))}`);
  }
  return calls[0];
}

/** The `pending` step that registered `call` on its node, or `undefined` (a take or sleep). */
function pendingStepOf(state: RunState, call: Call): Readonly<JsonObject> | undefined {
  if (call.pendingSeq === null) return undefined;
  return state.nodeSteps.get(call.nodeId)?.[stepIndexAt(state, call.nodeId, call.pendingSeq)];
}

/**
 * Return the index in `nodeId`'s `nodeSteps` of the step it recorded at `seq`, or -1 when none of
 * its steps has that seq.
 */
export function stepIndexAt(state: RunState, nodeId: string, seq: number): number {
  // A node's step seqs only increase, so a binary search finds it.
  const seqs = state.nodeStepSeqs.get(nodeId) ?? [];
  let low = 0;
  let high = seqs.length - 1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    const at = seqs[mid]!;
    if (at === seq) return mid;
    if (at < seq) low = mid + 1;
    else high = mid - 1;
  }
  return -1;
}

/**
 * Set `key`'s pending commit, replacing any, and count it against the node that must stay in
 * flight for it while it is unadmitted (`RunState.unadmittedCommits`).
 */
function setPendingCommit(state: RunState, key: string, pending: PendingCommit): void {
  deletePendingCommit(state, key);
  state.touched.add(key);
  state.pendingCommits.set(key, pending);
  if (!pending.admitted) countUnadmitted(state, pending.spawner ?? key, 1);
}

/** Delete `key`'s pending commit, if any, and its count (`setPendingCommit`). */
function deletePendingCommit(state: RunState, key: string): void {
  const pending = state.pendingCommits.get(key);
  if (pending === undefined) return;
  state.touched.add(key);
  state.pendingCommits.delete(key);
  if (!pending.admitted) countUnadmitted(state, pending.spawner ?? key, -1);
}

/** Add `by` to the unadmitted commits `nodeId` must stay in flight for, dropping a zero count. */
function countUnadmitted(state: RunState, nodeId: string, by: number): void {
  const count = (state.unadmittedCommits.get(nodeId) ?? 0) + by;
  if (count === 0) state.unadmittedCommits.delete(nodeId);
  else state.unadmittedCommits.set(nodeId, count);
}

/** Append `item` to `key`'s list in `lists`, which only the reducer writes, creating the list on the first. */
function appendTo<T>(lists: Map<string, readonly T[]>, key: string, item: T): void {
  const list = lists.get(key) as T[] | undefined;
  if (list === undefined) lists.set(key, [item]);
  else list.push(item);
}

/**
 * Drop a settled node's start count and recorded steps, and the values its steer reads consumed.
 *
 * @throws RangeError when the node has no start count.
 */
function forgetNodeSteps(state: RunState, nodeId: string): void {
  state.touched.add(nodeId);
  if (!state.nodeStarts.delete(nodeId)) throw new YianRangeError(`node ${reprText(nodeId)} has no start count`);
  state.nodeStartSeqs.delete(nodeId);
  state.nodeWakeSeqs.delete(nodeId);
  for (const step of state.nodeSteps.get(nodeId) ?? []) {
    if (step["kind"] === "steer") for (const seq of seqList(step["from"]) ?? []) forgetSend(state, seq);
  }
  state.nodeSteps.delete(nodeId);
  state.nodeStepSeqs.delete(nodeId);
}

/**
 * Return copies of `nodeId`'s recorded steps, each `steer` step's copy given `values`: the
 * consumed sends' values (copies, `copyValue`), in `from` order. The steps the state holds don't
 * change.
 *
 * @throws RangeError when a consumed send's value is gone (the log and the state disagree).
 */
export function stepsWithSteerValues(state: RunState, nodeId: string): ValueRecord[] {
  return (state.nodeSteps.get(nodeId) ?? []).map((step) => stepWithSteerValues(state, nodeId, step));
}

/** A copy of one of `nodeId`'s recorded steps, a `steer` step's given its values (`stepsWithSteerValues`). */
function stepWithSteerValues(state: RunState, nodeId: string, step: Readonly<JsonObject>): ValueRecord {
  const copy = structuredClone(step) as ValueRecord;
  if (step["kind"] !== "steer") return copy;
  copy["values"] = (seqList(step["from"]) ?? []).map((seq) => {
    const value = state.inboxEvents.get(seq);
    if (value === undefined) {
      throw new YianRangeError(`node ${reprText(nodeId)}'s steer step names send ${seq}, which the run doesn't hold`);
    }
    return copyValue(value.toObject());
  });
  return copy;
}

/** Require an existing unknown node in the in-flight frontier, with no pending commit. */
function requireCommittingNode(state: RunState, nodeId: string): void {
  if (!state.flow.nodes.has(nodeId) || state.nodeState.get(nodeId) !== NodeState.UNKNOWN || !state.inFlight.has(nodeId)) {
    throw new YianRangeError(`pool_commit node ${reprText(nodeId)} is not in flight`);
  }
  const pending = state.pendingCommits.get(nodeId);
  if (pending !== undefined) {
    throw new YianRangeError(`pool_commit node ${reprText(nodeId)} already has a pending commit at seq ${pending.seq}`);
  }
  const expansion = pendingExpansion(state, nodeId);
  if (expansion.length > 0) {
    throw new YianRangeError(`pool_commit node ${reprText(nodeId)} has pending expansion commits only its expansion admits`);
  }
}

/**
 * Refuse a value commit by a take node, which commits the events it took (a take commit), or by an
 * agent holding a released call with no result.
 */
function requireValueCommitNode(state: RunState, nodeId: string): void {
  if (hostToolName(state.flow.nodes.get(nodeId)!) === TAKE) {
    throw new YianRangeError(`take node ${reprText(nodeId)} commits the events it took, not a value`);
  }
  requireNoReleased(state, nodeId, "an output commit");
}

/**
 * Return the inboxes a take node's record names, `inbox`, after checking it fits the node: a list
 * as long as its `from:` list, or one inbox for a `from:` of one; each declared by the START.
 *
 * @throws RangeError otherwise; `what` names the record's field.
 */
function fittedTakeInboxes(state: RunState, node: Node, inbox: TakeInbox, what: string): readonly string[] {
  const listed = node instanceof ToolNode ? node.fromNames : null;
  if (typeof inbox === "string" ? listed !== null : inbox.length !== listed?.length) {
    const form = listed === null ? "one inbox" : `a list of ${listed.length}`;
    throw new YianRangeError(`${what} ${shownTakeInbox(inbox)} doesn't fit node ${reprText(node.id)}, whose from: names ${form}`);
  }
  for (const name of takeInboxes(inbox)) {
    if (inboxElementType(state, name) === null) throw new YianRangeError(`${what} ${reprText(name)} is no inbox the START declares`);
  }
  return takeInboxes(inbox);
}

/** Return whether two takes' inboxes are the same: one name, or the same list in the same order. */
function sameTakeInbox(a: TakeInbox, b: TakeInbox): boolean {
  if (typeof a === "string" || typeof b === "string") return a === b;
  return a.length === b.length && a.every((name, index) => name === b[index]);
}

/** Return a take's inbox as messages show it: a name, or the list. */
function shownTakeInbox(inbox: TakeInbox): string {
  return typeof inbox === "string" ? reprText(inbox) : writeAsText([...inbox]);
}

/**
 * Validate a take commit by an in-flight take node with no pending commit, under its target. A node
 * holding its take call commits what the call settled: its assigned events, closed when its inbox is
 * closed with nothing left a take may read; or, timed out, nothing. A node holding none whose take
 * commit a resume dropped commits it again as it was (`reclaimedTake`). Any other node commits
 * inline: the oldest event a take may read (`availableUnread`) or all of them, closed when its
 * inbox is closed and it takes them all; with none available, nothing, closed as its inbox is. An
 * inline commit of nothing on an open inbox is a timeout the reducer can't check, so it is accepted
 * on the engine's word.
 *
 * A take of a list of inboxes reads their events together in seq order, and its `closed` names each
 * listed inbox closed with nothing left a take may read, as its call settled or its events leave
 * it; a timed-out one names them too.
 *
 * @throws RangeError otherwise.
 */
function validateTakeCommit(state: RunState, record: PoolCommitRecord): void {
  const { nodeId } = record;
  const take = record.take!;
  requireCommittingNode(state, nodeId);
  const node = state.flow.nodes.get(nodeId)!;
  if (hostToolName(node) !== TAKE) {
    throw new YianRangeError(`a take commit by node ${reprText(nodeId)}, which is no take`);
  }
  const target = node.commitAs ?? nodeId;
  if (record.key !== target) {
    throw new YianRangeError(`the take commit of ${reprText(nodeId)} is under ${reprText(record.key)}, not ${reprText(target)}`);
  }
  const names = fittedTakeInboxes(state, node, take.inbox, `the take commit of ${reprText(nodeId)} reads`);
  const w = state.waits;
  const isClosed = (name: string) => w.inboxes.get(name)?.closed ?? false;
  const held = w.calls.get(toolCallId(state.runId!, nodeId));
  const back = held === undefined ? reclaimedTake(w, nodeId) : null;
  let events: readonly number[];
  let done: (name: string) => boolean;
  if (held !== undefined) {
    if (!sameTakeInbox(held.inbox!, take.inbox)) {
      throw new YianRangeError(
        `the take commit of ${reprText(nodeId)} reads ${shownTakeInbox(take.inbox)}, but its call reads ${shownTakeInbox(held.inbox!)}`,
      );
    }
    if (held.state === "open" || held.state === "closed") {
      throw new YianRangeError(`take node ${reprText(nodeId)} commits from its call, which is ${held.state}`);
    }
    events = takenEvents(held);
    // A take of one inbox can't time out on a closed one, so it takes the timeout as not closed.
    const counts = held.state === "answered" || typeof take.inbox !== "string";
    done = (name) => counts && isClosed(name) && availableUnread(w, name).length === 0;
  } else if (back !== null) {
    if (!sameTakeInbox(back.inbox, take.inbox)) {
      throw new YianRangeError(
        `the take commit of ${reprText(nodeId)} reads ${shownTakeInbox(take.inbox)}, but the commit a resume dropped read ${shownTakeInbox(back.inbox)}`,
      );
    }
    events = back.events;
    // Closed as the dropped commit was: an inbox closed since was open when the uncut run read.
    const closed = back.closed;
    done = (name) => (typeof closed === "boolean" ? closed : closed.includes(name));
  } else {
    const available = availableIn(w, names);
    const k = take.events.length;
    const counted = available.length === 0 ? k === 0 : k === 1 || k === available.length;
    events = (counted ? available.slice(0, k) : available).map(([seq]) => seq);
    const left = available.slice(k);
    done = (name) => isClosed(name) && !left.some(([, of]) => of === name);
  }
  if (take.events.length !== events.length || take.events.some((seq, index) => seq !== events[index])) {
    throw new YianRangeError(
      `the take commit of ${reprText(nodeId)} must consume ${writeAsText([...events])}` +
        `${held === undefined && back === null ? " (the oldest event a take may read, or all of them)" : ""}, found ${writeAsText([...take.events])}`,
    );
  }
  const expected = typeof take.inbox === "string" ? done(take.inbox) : names.filter(done);
  const shown = (closed: TakeCommit["closed"]) => (typeof closed === "boolean" ? String(closed) : writeAsText([...closed]));
  if (shown(take.closed) !== shown(expected)) {
    throw new YianRangeError(`the take commit of ${reprText(nodeId)} must hold closed ${shown(expected)}`);
  }
}

/**
 * Rebuild a take commit's value, `{events, closed}`, from the inbox store, checked against its
 * target's contract. A take of a list of inboxes by take node `node` names each event's inbox and
 * the closed ones by the input names its `from:` lists: `{events: [{inbox, event}], closed,
 * closed_inboxes}`, `closed` when each of them is.
 *
 * @throws RangeError when a consumed send's value is gone, or the contract refuses the value
 *   (sends are checked against their inbox's type, so this means the flow and the log disagree).
 */
function takeValueJson(state: RunState, pending: PendingCommit, node: Node): string {
  const take = pending.take!;
  const names = takeInboxes(take.inbox);
  const label = (name: string) => (node as ToolNode).fromNames![names.indexOf(name)]!;
  const events = take.events.map((seq) => {
    const value = state.inboxEvents.get(seq);
    if (value === undefined) throw new YianRangeError(`the take commit at seq ${pending.seq} names send ${seq}, which the run doesn't hold`);
    if (typeof take.inbox === "string") return value.toObject();
    // The commit was checked to read only its own inboxes' sends.
    return { inbox: label(names.find((name) => senderOf(state, name, seq) !== undefined)!), event: value.toObject() };
  });
  const closed =
    typeof take.closed === "boolean"
      ? { closed: take.closed }
      : { closed: take.closed.length === names.length, closed_inboxes: take.closed.map(label) };
  try {
    return committedText(state, pending.key, { events, ...closed });
  } catch (error) {
    if (!(error instanceof TypeCheckError)) throw error;
    throw new YianRangeError(`the take commit at seq ${pending.seq} rebuilds to a value its target refuses: ${error.message}`, {
      cause: error,
    });
  }
}

/** The expansion commits `spawnerId` wrote that its `NodeExpanded` hasn't admitted yet, in seq order. */
function pendingExpansion(state: RunState, spawnerId: string): PendingCommit[] {
  return [...state.pendingCommits.values()]
    .filter((pending) => pending.spawner === spawnerId && !pending.admitted)
    .sort((a, b) => a.seq - b.seq);
}

/** Reject an outcome other than success for a node whose commit only its success accepts. */
function requireNoPendingCommit(state: RunState, nodeId: string, kind: string): void {
  // A child START that fails drops its expansion commit: no success will name it.
  if (state.pendingCommits.has(nodeId) && !(kind === "NodeFailed" && state.pendingCommits.get(nodeId)!.admitted)) {
    throw new YianRangeError(`${kind} node ${reprText(nodeId)} has a pending pool_commit only its success accepts`);
  }
  if (kind !== "NodeExpanded" && pendingExpansion(state, nodeId).length > 0) {
    throw new YianRangeError(`${kind} node ${reprText(nodeId)} has pending expansion commits only its expansion admits`);
  }
}

/**
 * Require `nodeId` to name an existing node of `UNKNOWN` disposition in the in-flight frontier, as
 * a `kind` outcome (`NodeSucceeded`, `NodeRouted`, `NodeFailed` or `NodeExpanded`) needs.
 *
 * @returns The node.
 */
function requireOutcomeNode(state: RunState, nodeId: string, kind: string): Node {
  if (!nodeId) throw new YianRangeError(`${kind} node_id must be non-empty`);
  const node = state.flow.nodes.get(nodeId);
  if (node === undefined) throw new YianRangeError(`${kind} node ${reprText(nodeId)} does not exist in the flow`);
  if (state.nodeState.get(nodeId) !== NodeState.UNKNOWN) {
    throw new YianRangeError(`${kind} node ${reprText(nodeId)} must have UNKNOWN disposition`);
  }
  if (!state.inFlight.has(nodeId)) throw new YianRangeError(`${kind} node ${reprText(nodeId)} is not in-flight`);
  return node;
}

/** Require an existing unknown spawner in the in-flight frontier, with no commit pending. */
function requireExpandingNode(state: RunState, nodeId: string): void {
  const node = requireOutcomeNode(state, nodeId, "NodeExpanded");
  if (node.isSpawner !== true) throw new YianRangeError(`NodeExpanded node ${reprText(nodeId)} is not a graph spawner`);
  requireNoPendingCommit(state, nodeId, "NodeExpanded");
}

/** Validate a durable expansion's exact carriers and its executing spawner. */
function validateGrowthRecord(state: RunState, record: NodeExpandedRecord): void {
  const spawnerId: unknown = record.spawnerId;
  const pruneIds: unknown = record.pruneIds;
  const digest: unknown = record.topologyDigest;
  if (typeof spawnerId !== "string") throw new YianTypeError("NodeExpandedRecord spawner_id must be a string");
  if (!spawnerId) throw new YianRangeError("NodeExpandedRecord spawner_id must be non-empty");
  if (!Array.isArray(pruneIds) || pruneIds.some((nodeId) => typeof nodeId !== "string")) {
    throw new YianTypeError("NodeExpandedRecord prune_ids must be an array of strings");
  }
  const ids = pruneIds as string[];
  if (ids.some((nodeId) => !nodeId)) throw new YianRangeError("NodeExpandedRecord prune IDs must be non-empty");
  if (!sameItems(ids, [...new Set(ids)].sort(compareCodeUnits))) {
    throw new YianRangeError("NodeExpandedRecord prune IDs must be sorted and unique");
  }
  if (typeof digest !== "string") throw new YianTypeError("NodeExpandedRecord topology_digest must be a string");
  if (!/^[0-9a-f]{64}$/.test(digest)) {
    throw new YianRangeError("NodeExpandedRecord topology_digest must be lowercase SHA-256");
  }
  requireExpandingNode(state, spawnerId);
  requireFlowNode(state, spawnerId);
}

/** Call the injected builder with a copy of the spawner and return a copy of its fragment. */
function buildGrowthFragment(spawner: Node, builderSeed: JsonValue, growBuilder: GrowBuilder): Flow {
  const built: unknown = growBuilder(copyGraph(spawner), builderSeed);
  if (!(built instanceof Flow)) throw new YianTypeError("grow_builder must return a Flow");
  return copyGraph(built);
}

/** A checked growth's delta, short of its admitted commits, and its topology change. */
type GrownTopology = { readonly delta: Omit<GrowthDelta, "admitted">; readonly topology: GrowthTopology };

/** Validate one growth and build the detached change commit applies in place. */
function prepareGrowthTopology(
  state: RunState,
  record: NodeExpandedRecord,
  fragment: Flow,
  validatedFragment: ValidatedFragment,
): GrownTopology {
  const [newNodeIds, newEdgeIds] = validatedFragment;
  const budget = state.runDefaults.maxTotalNodes;
  if (state.flow.nodes.size + newNodeIds.length > budget) {
    raiseGrowthRejected(
      new YianRangeError(`expansion exceeded node budget (${budget}) at spawner ${reprText(record.spawnerId)}`),
    );
  }
  const derivedDepth = validatedGrowthDepth(state, record.spawnerId);
  const index = growthIndex(state);
  validateGrowthPrune(state, record.spawnerId, record.pruneIds);
  const [retired, deferredPrune] = retiredIds(state, record.spawnerId, record.pruneIds, index);
  validatePruneDependencies(state, fragment, retired, index);

  const sortedRetiredIds = [...retired].sort(compareCodeUnits);
  const retiredEdges = new Map<string, Edge>();
  for (const nodeId of sortedRetiredIds) {
    for (const edge of [...state.flow.outgoing(nodeId), ...state.flow.incoming(nodeId)]) {
      if (!retiredEdges.has(edge.id)) retiredEdges.set(edge.id, edge);
    }
  }
  validateGrowthRedirects(state, fragment, record.spawnerId, retired, new Set(retiredEdges.keys()), index);

  /** Return the nearest owner at or above `owner` that this growth keeps. */
  const survivingOwner = (owner: string | null): string | null => {
    while (owner !== null && retired.has(owner)) owner = state.growthOwner.get(owner) ?? null;
    return owner;
  };

  // A kept subtree under a retired node, and a self-pruning spawner's new nodes, move to the
  // nearest owner that survives this transition.
  const ownerChanges: (readonly [string, string | null])[] = [];
  for (const retiredId of sortedRetiredIds) {
    for (const nodeId of index.grown.get(retiredId) ?? []) {
      if (!retired.has(nodeId)) ownerChanges.push([nodeId, survivingOwner(retiredId)]);
    }
  }
  const newOwner = survivingOwner(record.spawnerId);
  for (const nodeId of newNodeIds) ownerChanges.push([nodeId, newOwner]);

  const depth: (readonly [string, number])[] = [];
  if (derivedDepth !== null) {
    for (const [nodeId, node] of fragment.nodes) {
      if (node.isSpawner === true || node.commitAs === record.spawnerId) depth.push([nodeId, derivedDepth]);
    }
  }

  const delta = Object.freeze({
    spawnerId: record.spawnerId,
    callId: record.callId,
    pruneIds: record.pruneIds,
    retiredIds: Object.freeze(sortedRetiredIds),
    topologyDigest: record.topologyDigest,
    fragmentStartId: fragment.startId,
    fragmentEndId: fragment.endId,
    newNodeIds,
    newEdgeIds,
    derivedDepth,
  });
  const topology: GrowthTopology = Object.freeze({
    nodes: Object.freeze([...fragment.nodes]),
    edges: Object.freeze([...fragment.edges]),
    wiring: Object.freeze([...fragment.wiring].map(([nodeId, wiring]) => [nodeId, new Map(wiring)] as const)),
    retiredEdges: Object.freeze([...retiredEdges.values()]),
    depth: Object.freeze(depth),
    growthOwner: Object.freeze(ownerChanges),
    deferredPrune,
    names: Object.freeze(
      [...fragment.nodes].map(
        ([nodeId, node]) => [nodeId, nodeNames(nodeId, node, fragment.wiring.get(nodeId)!)] as const,
      ),
    ),
  });
  return { delta, topology };
}

/**
 * Require a collision-free, self-contained, acyclic fragment; return its new node and edge ids.
 *
 * The work is proportional to the fragment: live nodes are looked up, not rescanned, and only the
 * live producers the fragment's wiring reads have their output contracts checked. A malformed live
 * contract stays a host invariant error outside `GrowthRejected`.
 */
function validateGrowthFragment(state: RunState, fragment: Flow): ValidatedFragment {
  if (!isExactly(fragment.nodes, Map)) raiseGrowthRejected(new YianTypeError("growth fragment nodes must be a Map"));
  if (!Array.isArray(fragment.edges)) raiseGrowthRejected(new YianTypeError("growth fragment edges must be an array"));
  if (!isExactly(fragment.wiring, Map)) raiseGrowthRejected(new YianTypeError("growth fragment wiring must be a Map"));
  const fragmentStartId: unknown = fragment.startId;
  const fragmentEndId: unknown = fragment.endId;
  if (typeof fragmentStartId !== "string" || !fragmentStartId) {
    raiseGrowthRejected(new YianRangeError("growth fragment start_id must be a non-empty string"));
  }
  if (typeof fragmentEndId !== "string" || !fragmentEndId) {
    raiseGrowthRejected(new YianRangeError("growth fragment end_id must be a non-empty string"));
  }
  if (!fragment.nodes.has(fragmentStartId)) {
    raiseGrowthRejected(new YianRangeError("growth fragment start_id is missing from its nodes"));
  }
  if (!fragment.nodes.has(fragmentEndId)) {
    raiseGrowthRejected(new YianRangeError("growth fragment end_id is missing from its nodes"));
  }

  const newNodeIds: string[] = [];
  for (const [nodeId, node] of fragment.nodes as Map<unknown, unknown>) {
    if (typeof nodeId !== "string") raiseGrowthRejected(new YianTypeError("growth fragment node IDs must be strings"));
    if (!nodeId) raiseGrowthRejected(new YianRangeError("growth fragment node IDs must be non-empty"));
    if (!(node instanceof Node)) {
      raiseGrowthRejected(new YianTypeError(`growth fragment node ${reprText(nodeId)} must be a Node`));
    }
    if (node.id !== nodeId) {
      raiseGrowthRejected(
        new YianRangeError(`growth fragment node key ${reprText(nodeId)} does not equal node.id ${reprValue(node.id)}`),
      );
    }
    if (state.flow.nodes.has(nodeId)) {
      raiseGrowthRejected(new YianRangeError(`growth fragment node ${reprText(nodeId)} collides with live topology`));
    }
    newNodeIds.push(nodeId);
  }

  if (!sameIds(fragment.nodes, fragment.wiring.keys())) {
    raiseGrowthRejected(new YianRangeError("growth fragment wiring keys must exactly equal fragment nodes"));
  }
  try {
    validateGrowthMetadata(fragment);
  } catch (error) {
    if (error instanceof TypeError || error instanceof RangeError) raiseGrowthRejected(error);
    throw error;
  }
  // A lookup over the fragment and live nodes, not a merged copy.
  const combinedNodeIds = { has: (id: string): boolean => fragment.nodes.has(id) || state.flow.nodes.has(id) };
  // A reference may also read an AGENT's new messages, under their pool name `<id>.new_messages`.
  const readableNames = {
    has: (name: string): boolean => {
      if (combinedNodeIds.has(name)) return true;
      if (!name.endsWith(`.${NEW_MESSAGES}`)) return false;
      const owner = name.slice(0, -NEW_MESSAGES.length - 1);
      return (fragment.nodes.get(owner) ?? state.flow.nodes.get(owner))?.producesMessages === true;
    },
  };
  const fragmentProducerContracts = new Map<string, OutputContract>();
  for (const [nodeId, node] of fragment.nodes) {
    const contract = node.outputContract;
    if (contract === null) continue;
    try {
      outputContractType(contract);
    } catch (error) {
      if (error instanceof TypeError || error instanceof RangeError) raiseGrowthRejected(error);
      throw error;
    }
    fragmentProducerContracts.set(nodeId, contract);
  }
  const liveProducerContracts = new Map<string, OutputContract | null>();

  /** Return a producer's output contract, checking a live one on first read. */
  const producerContract = (nodeId: string): OutputContract | null => {
    const fragmentContract = fragmentProducerContracts.get(nodeId);
    if (fragmentContract !== undefined) return fragmentContract;
    const live = state.flow.nodes.get(nodeId);
    if (live === undefined) return null;
    if (!liveProducerContracts.has(nodeId)) {
      const contract = live.outputContract;
      outputContractType(contract);
      liveProducerContracts.set(nodeId, contract);
    }
    return liveProducerContracts.get(nodeId)!;
  };

  for (const [nodeId, node] of fragment.nodes) {
    for (const [attribute, target] of [
      ["commit_as", node.commitAs],
      ["origin_id", node.originId],
    ] as [string, unknown][]) {
      if (target !== null && typeof target !== "string") {
        raiseGrowthRejected(
          new YianTypeError(`growth fragment node ${reprText(nodeId)} ${attribute} must be a string or null`),
        );
      }
      if (target === "") {
        raiseGrowthRejected(new YianRangeError(`growth fragment node ${reprText(nodeId)} ${attribute} must be non-empty`));
      }
      if (target !== null && !combinedNodeIds.has(target)) {
        raiseGrowthRejected(
          new YianRangeError(
            `growth fragment node ${reprText(nodeId)} ${attribute} target ${reprText(target)} does not exist`,
          ),
        );
      }
    }
    const skippedTarget: unknown = node.skippedOutputTarget();
    try {
      validateSkippedOutputTarget(combinedNodeIds, nodeId, skippedTarget);
    } catch (error) {
      if (error instanceof TypeError || error instanceof RangeError) raiseGrowthRejected(error);
      throw error;
    }
    const wiring: unknown = fragment.wiring.get(nodeId);
    if (!isExactly(wiring, Map) || [...wiring.keys()].some((key) => typeof key !== "string")) {
      raiseGrowthRejected(new YianTypeError(`growth fragment wiring for ${reprText(nodeId)} must be a string-keyed Map`));
    }
    const params: unknown = node.params ?? [];
    if (!Array.isArray(params)) {
      raiseGrowthRejected(new YianTypeError(`growth fragment node ${reprText(nodeId)} params must be an array`));
    }
    const declared = new Map<string, boolean>();
    for (const param of params as unknown[]) {
      if (!isExactly(param, Parameter)) {
        raiseGrowthRejected(
          new YianTypeError(
            `growth fragment node ${reprText(nodeId)} params must contain Parameter values, got ${jsTypeName(param)}`,
          ),
        );
      }
      const name: unknown = param.name;
      if (typeof name !== "string" || !name) {
        raiseGrowthRejected(new YianRangeError(`growth fragment node ${reprText(nodeId)} has an invalid param name`));
      }
      if (declared.has(name)) {
        raiseGrowthRejected(
          new YianRangeError(`growth fragment node ${reprText(nodeId)} has duplicate param ${reprText(name)}`),
        );
      }
      declared.set(name, Boolean(param.required));
    }
    const reserved: unknown = node.reservedWiringKeys();
    if (!isExactly(reserved, Set) || [...reserved].some((key) => typeof key !== "string" || !key)) {
      raiseGrowthRejected(new YianTypeError(`growth fragment node ${reprText(nodeId)} reserved wiring keys are invalid`));
    }
    const reservedKeys = reserved as Set<string>;
    const actual = new Set((wiring as Map<string, unknown>).keys());
    const extras = [...actual].filter((key) => !declared.has(key) && !reservedKeys.has(key));
    const missingReserved = [...reservedKeys].filter((key) => !actual.has(key));
    const missingRequired = [...declared]
      .filter(([name, required]) => required && !actual.has(name))
      .map(([name]) => name);
    if (extras.length > 0 || missingReserved.length > 0 || missingRequired.length > 0) {
      raiseGrowthRejected(
        new YianRangeError(
          `growth fragment node ${reprText(nodeId)} wiring parity failed: ` +
            `extra=${writeAsText(extras.sort(compareCodeUnits))}, ` +
            `missing_reserved=${writeAsText(missingReserved.sort(compareCodeUnits))}, ` +
            `missing_required=${writeAsText(missingRequired.sort(compareCodeUnits))}`,
        ),
      );
    }
    validateGrowthWiringRefs(
      nodeId,
      node,
      wiring as Map<string, unknown>,
      readableNames,
      producerContract,
      reservedKeys,
    );
  }

  // Every live edge has a disposition, so the edge-state keys are the live edge ids.
  const newEdgeIds: string[] = [];
  const seenEdgeIds = new Set<string>();
  for (const edge of fragment.edges as unknown[]) {
    if (!isExactly(edge, Edge)) {
      raiseGrowthRejected(new YianTypeError("growth fragment edges must contain only Edge values"));
    }
    const edgeId: unknown = edge.id;
    if (typeof edgeId !== "string" || !edgeId) {
      raiseGrowthRejected(new YianRangeError("growth fragment edge IDs must be non-empty strings"));
    }
    if (seenEdgeIds.has(edgeId)) {
      raiseGrowthRejected(new YianRangeError(`growth fragment edge ID ${reprText(edgeId)} is duplicated`));
    }
    if (state.edgeState.has(edgeId)) {
      raiseGrowthRejected(new YianRangeError(`growth fragment edge ${reprText(edgeId)} collides with live topology`));
    }
    for (const [attribute, value] of [
      ["source_handle", edge.sourceHandle],
      ["input_group", edge.inputGroup],
    ] as [string, unknown][]) {
      if (value !== null && typeof value !== "string") {
        raiseGrowthRejected(
          new YianTypeError(`growth fragment edge ${reprText(edgeId)} ${attribute} must be a string or null`),
        );
      }
      if (value === "") {
        raiseGrowthRejected(new YianRangeError(`growth fragment edge ${reprText(edgeId)} ${attribute} must be non-empty`));
      }
    }
    for (const [attribute, value] of [
      ["optional", edge.optional],
      ["ordering", edge.ordering],
    ] as [string, unknown][]) {
      if (typeof value !== "boolean") {
        raiseGrowthRejected(new YianTypeError(`growth fragment edge ${reprText(edgeId)} ${attribute} must be a bool`));
      }
    }
    const from: unknown = edge.from;
    const to: unknown = edge.to;
    if (typeof from !== "string" || !combinedNodeIds.has(from)) {
      raiseGrowthRejected(
        new YianRangeError(`growth fragment edge ${reprText(edgeId)} has unknown source ${reprValue(from)}`),
      );
    }
    if (typeof to !== "string" || !fragment.nodes.has(to)) {
      raiseGrowthRejected(
        new YianRangeError(`growth fragment edge ${reprText(edgeId)} must target a fragment node, found ${reprValue(to)}`),
      );
    }
    seenEdgeIds.add(edgeId);
    newEdgeIds.push(edgeId);
  }

  validateGrowthReachability(fragment);
  // Fragment edges target only fresh fragment nodes and live edges can't reach them, so any new
  // cycle lies wholly inside the fragment.
  rejectGrowthCycle(new Set(fragment.nodes.keys()), fragment.edges.filter((edge) => fragment.nodes.has(edge.from)));
  return Object.freeze([Object.freeze(newNodeIds), Object.freeze(newEdgeIds)] as const);
}

/** A value as a message names it: quoted text, else the value's string form. */
function reprValue(value: unknown): string {
  return typeof value === "string" ? reprText(value) : String(value);
}

/** Require every fragment node to be driven from its sole scheduled entry. */
function validateGrowthReachability(fragment: Flow): void {
  const adjacency = new Map<string, string[]>([...fragment.nodes.keys()].map((nodeId) => [nodeId, []]));
  for (const edge of fragment.edges) adjacency.get(edge.from)?.push(edge.to);
  const reachable = new Set<string>();
  const pending = [fragment.startId];
  while (pending.length > 0) {
    const nodeId = pending.pop()!;
    if (reachable.has(nodeId)) continue;
    reachable.add(nodeId);
    for (const next of adjacency.get(nodeId)!) pending.push(next);
  }
  const unreachable = [...fragment.nodes.keys()].filter((nodeId) => !reachable.has(nodeId)).sort(compareCodeUnits);
  if (unreachable.length > 0) {
    raiseGrowthRejected(
      new YianRangeError(`growth fragment nodes are unreachable from its start: ${writeAsText(unreachable)}`),
    );
  }
}

/**
 * Apply the closed reference rules to raw or carrier-wrapped fragment wiring. `readableNames` holds
 * the fragment and live node ids, plus `<id>.new_messages` for each AGENT that produces messages.
 */
function validateGrowthWiringRefs(
  nodeId: string,
  node: Node,
  wiring: ReadonlyMap<string, unknown>,
  readableNames: { has(name: string): boolean },
  producerContract: (nodeId: string) => OutputContract | null,
  reserved: ReadonlySet<string>,
): void {
  for (const [param, source] of wiring) {
    let paths: string[];
    try {
      paths = [...sourceRefs(source)];
    } catch (error) {
      if (!(error instanceof ExpressionError)) throw error;
      raiseGrowthRejected(
        new YianRangeError(
          `growth fragment node ${reprText(nodeId)} wiring ${reprText(param)} is invalid: ${error.message}`,
          { cause: error },
        ),
      );
    }
    for (const path of paths) {
      const extraHeads = node.bindsPerItem === true && !reserved.has(param) ? ["item"] : [];
      let error = classifyPath(path, readableNames, new Set(), extraHeads);
      const parts = path.split(".");
      const contract =
        error === null && parts.length >= 2 && parts[1] === "output" ? producerContract(parts[0]!) : null;
      if (contract !== null) {
        // Fragments come from flows the loader already checked, where a CASE branch may narrow a
        // union so that a member-only field read is valid. That narrowing isn't recorded here, so
        // such reads are allowed.
        error = outputContractFieldError(contract, parts.slice(2), path, { partialUnionFields: true });
      }
      if (error !== null) {
        raiseGrowthRejected(
          new YianRangeError(`growth fragment node ${reprText(nodeId)} wiring ${reprText(param)}: ${error}`),
        );
      }
    }
  }
}

/** Reject a cycle among `nodeIds` as node-produced fragment data. */
function rejectGrowthCycle(nodeIds: ReadonlySet<string>, edges: readonly Edge[]): void {
  const adjacency = new Map<string, string[]>([...nodeIds].map((nodeId) => [nodeId, []]));
  const inDegree = new Map<string, number>([...nodeIds].map((nodeId) => [nodeId, 0]));
  for (const edge of edges) {
    if (!nodeIds.has(edge.from) || !nodeIds.has(edge.to)) {
      throw new YianRangeError(`growth edge ${reprText(edge.id)} has an unknown endpoint`);
    }
    adjacency.get(edge.from)!.push(edge.to);
    inDegree.set(edge.to, inDegree.get(edge.to)! + 1);
  }
  const ready = [...inDegree].filter(([, degree]) => degree === 0).map(([nodeId]) => nodeId);
  let visited = 0;
  while (ready.length > 0) {
    const nodeId = ready.pop()!;
    visited += 1;
    for (const successor of adjacency.get(nodeId)!) {
      const degree = inDegree.get(successor)! - 1;
      inDegree.set(successor, degree);
      if (degree === 0) ready.push(successor);
    }
  }
  if (visited !== nodeIds.size) {
    const stuck = [...inDegree].filter(([, degree]) => degree !== 0).map(([nodeId]) => nodeId).sort(compareCodeUnits);
    raiseGrowthRejected(new YianRangeError(`growth fragment creates a cycle involving ${writeAsText(stuck)}`));
  }
}

/** Derive the exact trait-driven growth depth for one expansion. */
function validatedGrowthDepth(state: RunState, spawnerId: string): number | null {
  const delta: unknown = state.flow.nodes.get(spawnerId)!.growDepthDelta;
  if (delta === null) return null;
  if (typeof delta !== "number" || !Number.isSafeInteger(delta) || delta < 0) {
    throw new YianRangeError(`spawner ${reprText(spawnerId)} grow_depth_delta must be null, 0, or a positive integer`);
  }
  const parentDepth: unknown = state.depth.has(spawnerId) ? state.depth.get(spawnerId) : 0;
  if (typeof parentDepth !== "number" || !Number.isSafeInteger(parentDepth) || parentDepth < 0) {
    throw new YianRangeError(`spawner ${reprText(spawnerId)} has an invalid parent depth`);
  }
  return parentDepth + delta;
}

/** Return the node ids one node names through its wiring and redirect fields. */
function nodeNames(nodeId: string, node: Node, wiring: ReadonlyMap<string, unknown>): readonly string[] {
  const names = new Set<string>();
  for (const target of [node.commitAs, node.originId, node.skippedOutputTarget()] as unknown[]) {
    if (typeof target === "string" && target !== nodeId) names.add(target);
  }
  for (const source of wiring.values()) {
    try {
      for (const path of sourceRefs(source)) names.add(refHead(path));
    } catch (error) {
      if (!(error instanceof ExpressionError)) throw error;
      throw new YianRangeError(`node ${reprText(nodeId)} has invalid wiring: ${error.message}`, { cause: error });
    }
  }
  return Object.freeze([...names]);
}

/**
 * Yield each reference path the expressions in one raw or carrier-wrapped wiring source read.
 *
 * @throws ExpressionError when an expression doesn't parse.
 */
function* sourceRefs(source: unknown): Generator<string> {
  for (const [, text] of iterSourceStrings(source)) yield* exprRefsOf(text);
}

/** The name a reference path starts with: a node id, or a reserved head such as `item`. */
function refHead(path: string): string {
  return path.split(".", 1)[0]!;
}

/**
 * Return `state.growthIndex`, building it from the live graph on first use.
 *
 * @internal Exported so tests can compare the kept index with a rebuild.
 */
export function growthIndex(state: RunState): GrowthIndex {
  if (state.growthIndex === null) {
    const names = new Map<string, readonly string[]>();
    for (const [nodeId, node] of state.flow.nodes) {
      names.set(nodeId, nodeNames(nodeId, node, state.flow.wiring.get(nodeId) ?? new Map()));
    }
    const referrers = new Map<string, Set<string>>();
    for (const [nodeId, named] of names) {
      for (const name of named) setDefault(referrers, name, () => new Set()).add(nodeId);
    }
    const grown = new Map<string, Set<string>>();
    for (const [nodeId, owner] of state.growthOwner) setDefault(grown, owner, () => new Set()).add(nodeId);
    state.growthIndex = { names, referrers, grown };
  }
  return state.growthIndex;
}

/** Return `map`'s value at `key`, first storing `make()` when absent. */
function setDefault<V>(map: Map<string, V>, key: string, make: () => V): V {
  let value = map.get(key);
  if (value === undefined) {
    value = make();
    map.set(key, value);
  }
  return value;
}

/**
 * Split the requested and deferred prune ids into those retired now and those kept.
 *
 * Each candidate is a requested prune id or one an earlier growth deferred. It is retired with its
 * whole grown subtree when every node in it is settled (taken, skipped, or expanded; none ready or
 * running). Otherwise it stays live with that subtree and is deferred, so a later growth retires it
 * once settled; a kept node also keeps every candidate it reads. A spawner that asks to prune
 * itself is always retired; its grown nodes go with it only if all are settled, else they move to
 * the nearest surviving owner.
 *
 * The candidates are `pruneIds`, then `state.deferredPrune`, without repeats; the deferred ids keep
 * the order they were found to be kept in.
 *
 * @param state The pre-transition state whose `deferredPrune` names earlier deferred ids.
 * @param spawnerId The spawner whose growth record asks for `pruneIds`.
 * @param pruneIds The node ids the growth record asks to prune.
 * @param index The growth index: each owner's directly grown live nodes, and what each node names.
 * @returns The node ids retired by this growth, and the candidates kept live and deferred to a
 *   later growth.
 */
function retiredIds(
  state: RunState,
  spawnerId: string,
  pruneIds: readonly string[],
  index: GrowthIndex,
): readonly [ReadonlySet<string>, ReadonlySet<string>] {
  const { grown } = index;
  if (pruneIds.length === 0 && state.deferredPrune.size === 0) return [new Set(), new Set()];
  const settled: ReadonlySet<NodeState | undefined> = new Set([
    NodeState.TAKEN,
    NodeState.SKIPPED,
    NodeState.EXPANDED,
  ]);
  const readyIds = new Set(state.ready);
  const isSettled = (nodeId: string): boolean =>
    settled.has(state.nodeState.get(nodeId)) && !state.inFlight.has(nodeId) && !readyIds.has(nodeId);

  const units = new Map<string, string[]>();
  for (const candidate of new Set([...pruneIds, ...state.deferredPrune])) {
    const unit = [candidate];
    const pending = [candidate];
    while (pending.length > 0) {
      for (const nodeId of grown.get(pending.pop()!) ?? []) {
        unit.push(nodeId);
        pending.push(nodeId);
      }
    }
    units.set(candidate, unit);
  }

  const retired = new Set<string>();
  // A deferred spawner growing now is unsettled and kept like any other candidate.
  if (pruneIds.includes(spawnerId)) {
    const spawnerUnit = units.get(spawnerId)!;
    units.delete(spawnerId);
    retired.add(spawnerId);
    const grownIds = spawnerUnit.slice(1);
    if (grownIds.every(isSettled)) for (const nodeId of grownIds) retired.add(nodeId);
  }
  const kept = new Set<string>();
  for (const [candidate, unit] of units) if (!unit.every(isSettled)) kept.add(candidate);
  // A settled node that kept work still reads must stay with it. Units overlap when a deferred id
  // lies under another candidate, so a node can be in several.
  const unitsOf = new Map<string, string[]>();
  for (const [candidate, unit] of units) {
    for (const nodeId of unit) setDefault(unitsOf, nodeId, () => []).push(candidate);
  }
  const pending: string[] = [];
  for (const candidate of kept) for (const nodeId of units.get(candidate)!) pending.push(nodeId);
  while (pending.length > 0) {
    for (const read of readIds(state, index, pending.pop()!)) {
      for (const candidate of unitsOf.get(read) ?? []) {
        if (!kept.has(candidate)) {
          kept.add(candidate);
          for (const nodeId of units.get(candidate)!) pending.push(nodeId);
        }
      }
    }
  }
  for (const [candidate, unit] of units) {
    if (!kept.has(candidate)) for (const nodeId of unit) retired.add(nodeId);
  }
  return [retired, new Set([...kept].filter((candidate) => !retired.has(candidate)))];
}

/**
 * Return the node ids a live node reads: its incoming edges' sources, plus the names it names
 * through its wiring or output targets (`GrowthIndex.names`).
 */
function readIds(state: RunState, index: GrowthIndex, nodeId: string): Set<string> {
  const reads = new Set(state.flow.incoming(nodeId).map((edge) => edge.from));
  for (const name of index.names.get(nodeId) ?? []) reads.add(name);
  return reads;
}

/**
 * Reject requested prune ids that are not dynamic overlay or a self-prunable LOOP clone.
 *
 * Unsettled requested ids are not errors: `retiredIds` keeps them live. A prune id must be live,
 * so it can't name a new fragment node, whose id `validateGrowthFragment` refused if live.
 */
function validateGrowthPrune(
  state: RunState,
  spawnerId: string,
  pruneIds: readonly string[],
): void {
  const spawner = state.flow.nodes.get(spawnerId)!;
  for (const nodeId of pruneIds) {
    if (!state.flow.nodes.has(nodeId)) {
      raiseGrowthRejected(new YianRangeError(`growth prune node ${reprText(nodeId)} does not exist`));
    }
    if (nodeId === state.flow.startId || nodeId === state.flow.endId) {
      raiseGrowthRejected(new YianRangeError(`growth cannot prune top-level boundary ${reprText(nodeId)}`));
    }
    if (state.initialStaticIds.has(nodeId)) {
      raiseGrowthRejected(new YianRangeError(`growth cannot prune initial static node ${reprText(nodeId)}`));
    }
    if (nodeId === spawnerId) {
      const originId: unknown = spawner.originId;
      if (
        !(
          spawner.isLoop === true &&
          typeof originId === "string" &&
          originId &&
          originId !== spawnerId &&
          state.flow.nodes.has(originId) &&
          !pruneIds.includes(originId)
        )
      ) {
        raiseGrowthRejected(new YianRangeError(`growth spawner ${reprText(spawnerId)} is not a self-prunable LOOP clone`));
      }
    }
  }
}

/**
 * Reject future work whose edge, wiring, commit, or origin reads a pruned id.
 *
 * The future work checked is every fragment node plus each unfinished live node that names a
 * pruned id or has an edge from one, found through the growth index and adjacency rather than a
 * scan of every node.
 */
function validatePruneDependencies(
  state: RunState,
  fragment: Flow,
  pruneIds: ReadonlySet<string>,
  index: GrowthIndex,
): void {
  if (pruneIds.size === 0) return;
  const sortedPruneIds = [...pruneIds].sort(compareCodeUnits);
  const candidates = new Set(fragment.nodes.keys());
  for (const nodeId of sortedPruneIds) {
    for (const referrer of index.referrers.get(nodeId) ?? []) candidates.add(referrer);
    for (const edge of state.flow.outgoing(nodeId)) candidates.add(edge.to);
  }
  const dependentIds = [...candidates].filter(
    (nodeId) =>
      fragment.nodes.has(nodeId) || (!pruneIds.has(nodeId) && state.nodeState.get(nodeId) === NodeState.UNKNOWN),
  );
  const dependents = new Set(dependentIds);
  const combinedNode = (nodeId: string): Node => fragment.nodes.get(nodeId) ?? state.flow.nodes.get(nodeId)!;
  const combinedNodeIds = { has: (nodeId: string) => fragment.nodes.has(nodeId) || state.flow.nodes.has(nodeId) };
  const prunedEdges: Edge[] = [];
  for (const nodeId of sortedPruneIds) for (const edge of state.flow.outgoing(nodeId)) prunedEdges.push(edge);
  for (const edge of fragment.edges) if (pruneIds.has(edge.from)) prunedEdges.push(edge);
  for (const edge of prunedEdges) {
    if (dependents.has(edge.to)) {
      raiseGrowthRejected(
        new YianRangeError(`surviving node ${reprText(edge.to)} depends on pruned edge source ${reprText(edge.from)}`),
      );
    }
  }
  for (const nodeId of dependentIds) {
    const node = combinedNode(nodeId);
    if (node.commitAs !== null && pruneIds.has(node.commitAs)) {
      raiseGrowthRejected(
        new YianRangeError(`surviving node ${reprText(nodeId)} commits to pruned node ${reprText(node.commitAs)}`),
      );
    }
    if (node.originId !== null && pruneIds.has(node.originId)) {
      raiseGrowthRejected(
        new YianRangeError(`surviving node ${reprText(nodeId)} has pruned origin ${reprText(node.originId)}`),
      );
    }
    const target: unknown = node.skippedOutputTarget();
    let skippedTarget: string;
    try {
      skippedTarget = validateSkippedOutputTarget(combinedNodeIds, nodeId, target);
    } catch (error) {
      if (error instanceof TypeError || error instanceof RangeError) raiseGrowthRejected(error);
      throw error;
    }
    if (pruneIds.has(skippedTarget)) {
      raiseGrowthRejected(
        new YianRangeError(
          `surviving node ${reprText(nodeId)} has pruned skipped output target ${reprText(skippedTarget)}`,
        ),
      );
    }
    const wiring = fragment.wiring.get(nodeId) ?? state.flow.wiring.get(nodeId) ?? new Map<string, unknown>();
    for (const source of wiring.values()) {
      let paths: string[];
      try {
        paths = [...sourceRefs(source)];
      } catch (error) {
        if (!(error instanceof ExpressionError)) throw error;
        throw new YianRangeError(`surviving node ${reprText(nodeId)} has invalid wiring: ${error.message}`, {
          cause: error,
        });
      }
      if (paths.some((path) => pruneIds.has(refHead(path)))) {
        raiseGrowthRejected(new YianRangeError(`surviving node ${reprText(nodeId)} wiring depends on pruned node`));
      }
    }
  }
}

/** Validate a route's exact scalar carriers and its executing router. */
function validateRouteRecord(state: RunState, record: NodeRoutedRecord): void {
  const nodeId: unknown = record.nodeId;
  const handle: unknown = record.handle;
  if (typeof nodeId !== "string") throw new YianTypeError("NodeRoutedRecord node_id must be a string");
  if (!nodeId) throw new YianRangeError("NodeRoutedRecord node_id must be non-empty");
  if (typeof handle !== "string") throw new YianTypeError("NodeRoutedRecord handle must be a string");
  if (!handle) throw new YianRangeError("NodeRoutedRecord handle must be non-empty");
  if (record.terminalFailure !== null && !isExactly(record.terminalFailure, Failure)) {
    throw new YianTypeError("NodeRoutedRecord terminal failure must be a Failure or null");
  }
  requireOutcomeNode(state, nodeId, "NodeRouted");
  requireNoPendingCommit(state, nodeId, "NodeRouted");
}

/** Whether two sets of ids hold the same ids, in any order. */
function sameIds(a: { readonly size: number; has(id: string): boolean }, b: Iterable<string>): boolean {
  const other = new Set(b);
  return a.size === other.size && [...other].every((id) => a.has(id));
}

/** Require `nodeId` to name a node of the flow. */
function requireFlowNode(state: RunState, nodeId: string): void {
  if (!state.flow.nodes.has(nodeId)) throw new YianRangeError(`node ${reprText(nodeId)} does not exist in the flow`);
}

/** Validate a failure's exact diagnostic carriers and its executing node. */
function validateFailureRecord(state: RunState, record: NodeFailedRecord): void {
  if (!isExactly(record.failure, Failure)) throw new YianTypeError("NodeFailedRecord failure must be a Failure");
  if (record.failure.code === "graph.terminal_unreachable") {
    throw new YianRangeError("graph.terminal_unreachable must be derived from a route record");
  }
  const nodeId: unknown = record.failure.nodeId;
  if (typeof nodeId !== "string") throw new YianTypeError("NodeFailedRecord failure node_id must be a string");
  if (!nodeId) throw new YianRangeError("NodeFailedRecord failure node_id must be non-empty");
  requireOutcomeNode(state, nodeId, "NodeFailed");
  requireNoPendingCommit(state, nodeId, "NodeFailed");
  requireFlowNode(state, nodeId);
}

/**
 * Validate one run-start commit: a system value, or the START inputs after `system.run_id`.
 *
 * @throws RangeError when it names another node than the START, its key is neither form, the
 *   system value is already committed, `system.run_id` isn't the run id, or the START inputs
 *   aren't a record or come before `system.run_id`.
 */
function validateInitialCommit(state: RunState, record: PoolCommitRecord): void {
  const startId = state.flow.startId;
  const { key } = record;
  if (record.nodeId !== startId) {
    throw new YianRangeError(`a run-start pool_commit must name the START ${reprText(startId)}, not ${reprText(record.nodeId)}`);
  }
  if (record.value === null) throw new YianRangeError("a run-start pool_commit holds its value, not from");
  if (record.by !== null) throw new YianRangeError("only a send holds by");
  const value = TypedValue.fromWire(record.value).toObject();
  if (key === startId) {
    if (state.pool.readRoot(["system", "run_id"]).value !== state.runId) {
      throw new YianRangeError("the run start commits system.run_id, equal to the run id, before the START inputs");
    }
    if (!isRecord(value)) throw new YianRangeError("the START inputs' pool_commit must hold a record");
    return;
  }
  const name = key.startsWith(SYSTEM_PREFIX) ? key.slice(SYSTEM_PREFIX.length) : "";
  if (!name) {
    throw new YianRangeError(
      `a run-start pool_commit key must be system.<name> or the START ${reprText(startId)}, got ${reprText(key)}`,
    );
  }
  if (state.pool.system.has(name)) throw new YianRangeError(`the run start commits ${reprText(key)} twice`);
  if (name === "run_id" && value !== state.runId) throw new YianRangeError("system.run_id must equal the run id");
}

/**
 * Validate one replayed node commit against its target exactly once.
 *
 * @throws RangeError when the node isn't in flight or already has a pending commit, or holds a
 *   released call with no result, the target doesn't exist, the commit holds `from` when its node
 *   isn't derived (`isDerivedCommit`) or no `from` when it is, or the value isn't canonical for it.
 */
function validateNodeCommit(state: RunState, record: PoolCommitRecord): void {
  requireCommittingNode(state, record.nodeId);
  requireValueCommitNode(state, record.nodeId);
  const targetNode = state.flow.nodes.get(record.key);
  if (targetNode === undefined) {
    throw new YianRangeError(`success commit target ${reprText(record.key)} does not exist in the flow`);
  }
  requireCommitFrom(state, record.nodeId, record.from);
  // A derived commit's value is rebuilt, and checked, when its success accepts it.
  if (record.value === null) return;
  const typed = TypedValue.fromWire(record.value);
  const [wire] = canonicalOutputValue(typed, targetNode.outputContract, nodeOutputType(targetNode));
  if (logJson(wire) !== logJson(record.value)) {
    throw new YianRangeError("PoolCommitRecord value is not canonical for its target");
  }
}

/**
 * Require a node's own commit to hold `from` exactly when its node is derived (`isDerivedCommit`).
 *
 * @throws RangeError otherwise.
 */
function requireCommitFrom(state: RunState, nodeId: string, from: ReadonlyMap<string, number> | null): void {
  const derived = isDerivedCommit(state, nodeId);
  if (derived && from === null) {
    throw new YianRangeError(`pool_commit of ${reprText(nodeId)} must hold from: its node is derived`);
  }
  if (!derived && from !== null) {
    throw new YianRangeError(`pool_commit of ${reprText(nodeId)} holds from, but its node isn't derived`);
  }
}

/**
 * The `n`s of the steps `nodeId`'s new messages are made of, as its node picks them from its
 * recorded steps (`Node.messageSteps`).
 *
 * @throws RangeError when the node picks a step it didn't record.
 */
function messageStepNumbers(state: RunState, nodeId: string): number[] {
  const steps = state.nodeSteps.get(nodeId) ?? [];
  return state.flow.nodes.get(nodeId)!.messageSteps(steps).map((n) => {
    if (!(Number.isSafeInteger(n) && 1 <= n && n <= steps.length)) {
      throw new YianRangeError(`node ${reprText(nodeId)} picked step ${n}, which it didn't record`);
    }
    return n;
  });
}

/** The seqs of the steps `nodeId`'s new messages are made of (`messageStepNumbers`). */
function messageStepSeqs(state: RunState, nodeId: string): number[] {
  const seqs = state.nodeStepSeqs.get(nodeId) ?? [];
  return messageStepNumbers(state, nodeId).map((n) => seqs[n - 1]!);
}

/**
 * Validate a messages commit and rebuild its value: its node produces messages and is in flight,
 * the key is `messagesKey(<node>)`, it follows the node's own output commit and is the first since,
 * and `steps` are exactly the seqs the node picks (`messageStepSeqs`).
 *
 * @returns The rebuilt `list(Message)` value's canonical typed wire text.
 * @throws RangeError otherwise, or when the picked steps rebuild to a value `list(Message)`
 *   refuses.
 */
function validateMessagesCommit(state: RunState, record: PoolCommitRecord): string {
  const { nodeId } = record;
  const node = state.flow.nodes.get(nodeId);
  if (node?.producesMessages !== true) {
    throw new YianRangeError(`a messages commit by node ${reprText(nodeId)}, which produces no messages`);
  }
  if (state.nodeState.get(nodeId) !== NodeState.UNKNOWN || !state.inFlight.has(nodeId)) {
    throw new YianRangeError(`pool_commit node ${reprText(nodeId)} is not in flight`);
  }
  if (record.key !== messagesKey(nodeId)) {
    throw new YianRangeError(
      `the messages commit of ${reprText(nodeId)} is under ${reprText(record.key)}, not ${reprText(messagesKey(nodeId))}`,
    );
  }
  const output = state.pendingCommits.get(nodeId);
  if (output === undefined || output.spawner !== null || output.take !== null || output.valueJson === null) {
    throw new YianRangeError(`the messages commit of ${reprText(nodeId)} must follow its output commit`);
  }
  const pending = state.pendingMessages.get(nodeId);
  if (pending !== undefined) {
    throw new YianRangeError(`node ${reprText(nodeId)} already has a pending messages commit at seq ${pending.seq}`);
  }
  const numbers = messageStepNumbers(state, nodeId);
  const seqs = state.nodeStepSeqs.get(nodeId) ?? [];
  const expected = numbers.map((n) => seqs[n - 1]!);
  if (!sameItems(record.steps!, expected)) {
    throw new YianRangeError(
      `the messages commit of ${reprText(nodeId)} must name steps [${expected.join(", ")}], found [${record.steps!.join(", ")}]`,
    );
  }
  const steps = state.nodeSteps.get(nodeId) ?? [];
  // A steer step's events are rebuilt into messages, so it needs its values.
  const picked = numbers.map((n) => stepWithSteerValues(state, nodeId, steps[n - 1]!));
  try {
    const value = node.rebuildMessages(picked, decodeTyped(output.valueJson), localTypes(state.flow, node));
    const [wire] = canonicalTyped(value, newMessagesType());
    return logJson(wire);
  } catch (error) {
    if (!(error instanceof TypeCheckError)) throw error;
    throw new YianRangeError(`the messages of ${reprText(nodeId)} rebuild to a value list(Message) refuses: ${error.message}`, {
      cause: error,
    });
  }
}

/**
 * Validate one of a spawner's expansion commits, a commit by a spawner under a key the flow doesn't
 * hold yet: the spawner is in flight with no commit of its own pending, the commit holds `from`,
 * and its child START `key` has no commit pending yet.
 *
 * @throws RangeError otherwise.
 */
function validateExpansionCommit(state: RunState, record: PoolCommitRecord): void {
  const spawnerId = record.nodeId;
  if (state.nodeState.get(spawnerId) !== NodeState.UNKNOWN || !state.inFlight.has(spawnerId)) {
    throw new YianRangeError(`pool_commit node ${reprText(spawnerId)} is not in flight`);
  }
  if (state.pendingCommits.has(spawnerId)) {
    throw new YianRangeError(`pool_commit node ${reprText(spawnerId)} already has a pending commit`);
  }
  if (state.pendingCommits.has(record.key)) {
    throw new YianRangeError(`child START ${reprText(record.key)} already has a pending expansion commit`);
  }
  if (record.from === null) throw new YianRangeError(`the expansion commit for ${reprText(record.key)} holds no from`);
}

/**
 * Validate a send: a commit by the START under `<START>.<name>` for a top-level `Inbox(T)` param,
 * holding a value canonical for `T` and within the run's `MAX_EVENT_BYTES`, to an open inbox.
 *
 * @throws RangeError otherwise (a `TypeCheckError` when the value fails `T`).
 */
function validateSend(state: RunState, record: PoolCommitRecord): void {
  const name = sendInbox(state, record.key);
  if (record.nodeId !== state.flow.startId) {
    throw new YianRangeError(`a send to ${reprText(record.key)} must name the START, not ${reprText(record.nodeId)}`);
  }
  const element = inboxElementType(state, name);
  if (element === null) throw new YianRangeError(`send key ${reprText(record.key)} names no inbox the START declares`);
  if (record.value === null) throw new YianRangeError(`a send to ${reprText(name)} holds its value`);
  if (state.waits.inboxes.get(name)?.closed === true) throw new YianRangeError(`inbox ${reprText(name)} is closed`);
  const [wire] = canonicalTyped(TypedValue.fromWire(record.value), element);
  if (logJson(wire) !== logJson(record.value)) {
    throw new YianRangeError(`the send to ${reprText(name)} isn't canonical for the inbox's type`);
  }
  const size = eventBytes(record.value.value);
  if (size > state.runDefaults.maxEventBytes) throw new YianRangeError(eventTooLarge(`the send to ${reprText(name)}`, size, state));
  const held = record.sendKey === null ? undefined : state.sendKeys.get(record.sendKey);
  if (held !== undefined) throw new YianRangeError(`send key ${reprText(record.sendKey!)} is already held by send ${held.seq}`);
  const refused = record.background === null ? null : backgroundRefusal(state, name, record.background);
  if (refused !== null) throw new YianRangeError(refused.message);
}

/**
 * Require a replayed success to name its node's pending commit.
 *
 * @throws RangeError when the node isn't in flight, or `commit` isn't the seq of its pending
 *   commit.
 */
function validateSuccessCommit(state: RunState, record: NodeSucceededRecord): void {
  requireOutcomeNode(state, record.nodeId, "NodeSucceeded");
  const pending = state.pendingCommits.get(record.nodeId);
  if (pending?.seq !== record.commit) {
    throw new YianRangeError(
      `node_succeeded of ${reprText(record.nodeId)} names commit ${record.commit}, ` +
        `not its pending pool_commit ${pending === undefined ? "(none)" : pending.seq}`,
    );
  }
  const messages = state.pendingMessages.get(record.nodeId)?.seq ?? null;
  if (record.messages !== messages) {
    throw new YianRangeError(
      `node_succeeded of ${reprText(record.nodeId)} names messages ${record.messages ?? "(none)"}, ` +
        `not its pending messages commit ${messages ?? "(none)"}`,
    );
  }
}

/** Validate the touched topology and freeze one sparse successful-output delta. */
function prepareSuccessDelta(state: RunState, record: NodeSucceededRecord, pending: PendingCommit): SuccessDelta {
  if (!isExactly(state.pool.store, Map)) throw new YianRangeError("success requires an exact variable-pool store");
  const target = pending.key;
  const outgoingEdgeIds: string[] = [];
  const edgeHeads: string[] = [];
  const newlyReadyIds: string[] = [];
  const seenOutgoingEdgeIds = new Set<string>();
  const remainingBySuccessor = new Map<string, number>();
  const edgeIdsBySuccessor = new Map<string, string[]>();
  const outgoing = state.flow.outgoing(target);

  for (const edge of outgoing) {
    if (!(edge instanceof Edge) || edge.from !== target) {
      throw new YianRangeError(`success target ${reprText(target)} has an invalid outgoing adjacency`);
    }
    const edgeId: unknown = edge.id;
    if (typeof edgeId !== "string" || !edgeId) throw new YianRangeError("success target has an invalid outgoing edge ID");
    if (seenOutgoingEdgeIds.has(edgeId)) {
      throw new YianRangeError(`success target outgoing edge ${reprText(edgeId)} is duplicated`);
    }
    if (!state.edgeState.has(edgeId)) {
      throw new YianRangeError(`success target outgoing edge ${reprText(edgeId)} has no disposition`);
    }
    if (state.edgeState.get(edgeId) !== NodeState.UNKNOWN) {
      throw new YianRangeError(`success target outgoing edge ${reprText(edgeId)} must be UNKNOWN`);
    }
    if (!state.flow.nodes.has(edge.to) || !state.nodeState.has(edge.to)) {
      throw new YianRangeError(
        `success target outgoing edge ${reprText(edgeId)} has unknown successor ${reprText(edge.to)}`,
      );
    }
    outgoingEdgeIds.push(edgeId);
    edgeHeads.push(edge.to);
    seenOutgoingEdgeIds.add(edgeId);
    remainingBySuccessor.set(edge.to, (remainingBySuccessor.get(edge.to) ?? 0) + 1);
    setDefault(edgeIdsBySuccessor, edge.to, () => []).push(edgeId);
  }

  for (const edge of outgoing) {
    const successor = edge.to;
    const remaining = remainingBySuccessor.get(successor)! - 1;
    remainingBySuccessor.set(successor, remaining);
    if (remaining) continue;
    const settling = edgeIdsBySuccessor.get(successor)!;
    // Another UNKNOWN incoming edge means the join can only be "wait" or "dead", never "ready",
    // and a success skips both. So the running count can skip the scan, which would be quadratic
    // for a wide join. The scan still classifies and validates the join once it can be ready.
    if ((state.unknownIncoming.get(successor) ?? 0) > settling.length) continue;
    const scratch = scanJoin(state, successor);
    for (const edgeId of settling) settleJoinEdge(scratch, edgeId, NodeState.TAKEN, successor);
    if (classifyJoin(scratch) !== "ready") continue;
    if (state.nodeState.get(successor) !== NodeState.UNKNOWN) {
      throw new YianRangeError(`newly-ready successor ${reprText(successor)} must have UNKNOWN disposition`);
    }
    newlyReadyIds.push(successor);
  }

  return Object.freeze({
    nodeId: record.nodeId,
    commitTarget: target,
    // The caller rebuilt a replayed derived value.
    valueJson: pending.valueJson!,
    outgoingEdgeIds: Object.freeze(outgoingEdgeIds),
    edgeHeads: Object.freeze(edgeHeads),
    newlyReadyIds: Object.freeze(newlyReadyIds),
    observerCommitAs: target === record.nodeId ? null : target,
    interrupted: state.waits._honored.has(record.nodeId),
    consumedEvents: pending.take?.events ?? [],
    messages: state.pendingMessages.get(record.nodeId) ?? null,
  });
}

/**
 * Derive an optional terminal result from one predicted post-outcome state.
 *
 * Quiescence depends only on the two frontier roots and the sparse additions of the causal
 * outcome. A successful END write is read from its pending typed text; an already committed END
 * value is re-encoded, so the plan never aliases the live pool.
 */
function prepareTerminalDelta(
  state: RunState,
  outcome: {
    completingNodeId: string;
    newlyReadyIds: readonly string[];
    pendingCommitTarget: string | null;
    pendingValueJson: string | null;
    terminalUnreachableFailure: Failure | null;
  },
): TerminalDelta | null {
  // A waiting node blocks quiescence as an in-flight one does.
  if (
    state.result !== null ||
    state.ready.length > 0 ||
    outcome.newlyReadyIds.length > 0 ||
    state.inFlight.size !== 1 ||
    !state.inFlight.has(outcome.completingNodeId) ||
    state.waits.waiting.size > 0
  ) {
    return null;
  }

  const endId = state.flow.endId;
  const files = outputContractFileType(state.resultContract);
  if (outcome.pendingCommitTarget === endId) {
    if (typeof outcome.pendingValueJson !== "string") {
      throw new YianRangeError("pending END output must be canonical typed text");
    }
    return Object.freeze({ succeeded: true, outputJson: outcome.pendingValueJson, failure: null, files });
  }
  const stored = state.pool.store.get(endId);
  if (stored !== undefined) {
    return Object.freeze({ succeeded: true, outputJson: logJson(stored.toWire()), failure: null, files });
  }
  if (outcome.terminalUnreachableFailure === null) {
    throw new YianRangeError("run quiesced without END output or a causal terminal failure");
  }
  return Object.freeze({
    succeeded: false,
    outputJson: null,
    failure: outcome.terminalUnreachableFailure,
    files: null,
  });
}

/** Every `NodeState` value, for checking a disposition read from a state map. */
const NODE_STATES: ReadonlySet<unknown> = new Set(Object.values(NodeState));

/** Incremental counts for one data-input group of a touched join. */
interface DataGroupScratch {
  readonly optional: boolean;
  total: number;
  skipped: number;
}

/** How one incoming edge counts toward its join's gates, with its data group. */
type EdgeClass = readonly ["control" | "ordering" | "required_ordering" | "data", string | null];

/** One incoming-adjacency scan reduced to constant-time edge updates. */
interface JoinScratch {
  readonly states: Map<string, NodeState>;
  readonly classes: Map<string, EdgeClass>;
  unknown: number;
  controlTotal: number;
  controlSkipped: number;
  requiredDataDead: number;
  requiredOrderingSkipped: number;
  readonly dataGroups: Map<string | null, DataGroupScratch>;
}

/**
 * Return one validated route's frozen skip closure, plus the terminal failure it first
 * proves (`causalFailure`), if any.
 */
function prepareRouteDelta(
  state: RunState,
  record: NodeRoutedRecord,
  deriveTerminalFailure: boolean,
): { delta: RouteDelta; causalFailure: Failure | null } {
  const edgeUpdates = new Map<string, NodeState>();
  const edgeHeads: string[] = [];
  const skippedNodeIds: string[] = [];
  const skippedNodes = new Set<string>();
  const propagatedTargets = new Set<string>([record.nodeId]);
  let redirectOwners: Map<string, string[]> | null = null;
  const newlyReadyIds: string[] = [];
  const newlyReady = new Set<string>();
  const joins = new Map<string, JoinScratch>();

  const rootEdges = routeOutgoing(state, record.nodeId, edgeUpdates);
  // Only branch edges carry a handle. A handle-less edge (a `depends_on`/`runs_after` ordering
  // edge) isn't a branch: the router settled by routing, so it is TAKEN on every route rather than
  // read as the else branch. The reserved else route may have no authored edge: a CASE without
  // `else` selects no branch and skip-floods every branch edge. Any other unknown handle is invalid
  // node-produced data.
  if (!rootEdges.some((edge) => edge.sourceHandle === record.handle) && record.handle !== ELSE_HANDLE) {
    throw new NodeDataError(
      new YianRangeError(
        `NodeRouted handle ${reprText(record.handle)} matches no outgoing edge of ${reprText(record.nodeId)}`,
      ),
    );
  }

  // A LIFO stack with reversed pushes reproduces recursive stored-order DFS exactly, without a
  // recursion limit for deep skip chains.
  const work: (readonly [Edge, NodeState])[] = [];
  for (let index = rootEdges.length - 1; index >= 0; index--) {
    const edge = rootEdges[index]!;
    const taken = edge.sourceHandle === null || edge.sourceHandle === record.handle;
    work.push([edge, taken ? NodeState.TAKEN : NodeState.SKIPPED]);
  }
  while (work.length > 0) {
    const [edge, disposition] = work.pop()!;
    requireRouteEdge(state, edge, edgeUpdates);
    let scratch = joins.get(edge.to);
    if (scratch === undefined) {
      scratch = scanJoin(state, edge.to);
      joins.set(edge.to, scratch);
    }
    settleJoinEdge(scratch, edge.id, disposition, edge.to);
    edgeUpdates.set(edge.id, disposition);
    edgeHeads.push(edge.to);

    const head = edge.to;
    const headDisposition = state.nodeState.get(head);
    if (headDisposition !== NodeState.UNKNOWN && headDisposition !== NodeState.SKIPPED) {
      throw new YianRangeError(`route successor ${reprText(head)} must have UNKNOWN or SKIPPED disposition`);
    }
    if (skippedNodes.has(head) || headDisposition === NodeState.SKIPPED) continue;
    const joinDisposition = classifyJoin(scratch);
    if (joinDisposition === "wait") continue;
    if (joinDisposition === "ready") {
      if (newlyReady.has(head)) throw new YianRangeError(`route successor ${reprText(head)} became ready more than once`);
      newlyReady.add(head);
      newlyReadyIds.push(head);
      continue;
    }

    skippedNodes.add(head);
    skippedNodeIds.push(head);
    const target = skippedOutputTarget(state, head);
    if (target !== head) {
      redirectOwners ??= skippedOutputOwners(state);
      requireUnambiguousRedirect({
        ownerId: head,
        target,
        owners: redirectOwners.get(target) ?? [],
        hasCommittedValue: state.pool.store.has(target),
        disposition: state.nodeState.get(target),
        isExecutable: state.ready.includes(target) || state.inFlight.has(target),
        hasIncoming: state.flow.incoming(target).length > 0,
      });
    }
    if (propagatedTargets.has(target)) continue;
    propagatedTargets.add(target);
    const children = routeOutgoing(state, target, edgeUpdates);
    for (let index = children.length - 1; index >= 0; index--) work.push([children[index]!, NodeState.SKIPPED]);
  }

  let causalFailure: Failure | null = null;
  let terminalUnreachableFailure = state.terminalUnreachableFailure;
  if (terminalUnreachableFailure === null && skippedNodes.has(state.flow.endId)) {
    if (deriveTerminalFailure) {
      if (record.terminalFailure !== null) {
        throw new YianRangeError("live route preparation cannot supply a terminal failure");
      }
      causalFailure = makeTerminalUnreachableFailure(state, record.nodeId, edgeUpdates);
    } else {
      causalFailure = validateRecordedTerminalFailure(state, record, edgeUpdates);
    }
    terminalUnreachableFailure = causalFailure;
  } else if (record.terminalFailure !== null) {
    throw new YianRangeError("NodeRoutedRecord terminal failure is present on a noncausal route");
  }

  const delta: RouteDelta = Object.freeze({
    nodeId: record.nodeId,
    handle: record.handle,
    edgeUpdates: Object.freeze([...edgeUpdates].map((entry) => Object.freeze(entry))),
    edgeHeads: Object.freeze(edgeHeads),
    skippedNodeIds: Object.freeze(skippedNodeIds),
    newlyReadyIds: Object.freeze(newlyReadyIds),
    terminalUnreachableFailure,
  });
  return { delta, causalFailure };
}

/** Build the source-neutral failure of one causal terminal skip. */
function makeTerminalUnreachableFailure(
  state: RunState,
  causalNodeId: string,
  edgeUpdates: ReadonlyMap<string, NodeState>,
): Failure {
  return new Failure({
    code: "graph.terminal_unreachable",
    message: terminalUnreachableMessage(state, edgeUpdates),
    nodeId: causalNodeId,
    trace: state.flow.nodes.get(causalNodeId)!.failureTrace(),
  });
}

/** Validate the persisted authority of one structurally causal route, field by field. */
function validateRecordedTerminalFailure(
  state: RunState,
  record: NodeRoutedRecord,
  edgeUpdates: ReadonlyMap<string, NodeState>,
): Failure {
  const failure = record.terminalFailure;
  if (failure === null) throw new YianRangeError("causal NodeRoutedRecord requires a persisted terminal failure");
  if (!isExactly(failure, Failure)) throw new YianTypeError("NodeRoutedRecord terminal failure must be a Failure");
  const expectedMessage = terminalUnreachableMessage(state, edgeUpdates);
  if (failure.code !== "graph.terminal_unreachable") {
    throw new YianRangeError("route terminal failure has the wrong failure code");
  }
  if (failure.nodeId !== record.nodeId) throw new YianRangeError("route terminal failure has the wrong causal node ID");
  if (failure.message !== expectedMessage) throw new YianRangeError("route terminal failure has the wrong message");
  if (failure.causeType !== null || failure.traceback !== null) {
    throw new YianRangeError("route terminal failure cannot carry exception diagnostics");
  }
  return failure;
}

/** The diagnosis of a skipped END group, naming it quoted, or `null`. */
function terminalUnreachableMessage(state: RunState, edgeUpdates: ReadonlyMap<string, NodeState>): string {
  const name = terminalSkippedOutputName(state, edgeUpdates);
  return `terminal output ${name === null ? writeAsText(null) : reprText(name)} skipped`;
}

/**
 * Return the first required END group, in stored order, that is fully skipped.
 *
 * `edgeUpdates` is the pending route overlay; an edge absent from it reads its live disposition.
 * Group insertion order keeps the first-occurrence rule, including `null` when that is the
 * diagnosed input group's name.
 */
function terminalSkippedOutputName(state: RunState, edgeUpdates: ReadonlyMap<string, NodeState>): string | null {
  const groups = new Map<string | null, readonly [boolean, boolean]>();
  for (const edge of state.flow.incoming(state.flow.endId)) {
    if (edge.sourceHandle !== null || edge.ordering) continue;
    const skipped = (edgeUpdates.get(edge.id) ?? state.edgeState.get(edge.id)) === NodeState.SKIPPED;
    const [optional, allSkipped] = groups.get(edge.inputGroup) ?? [edge.optional, true];
    groups.set(edge.inputGroup, [optional, allSkipped && skipped]);
  }
  for (const [name, [optional, allSkipped]] of groups) {
    if (!optional && allSkipped) return name;
  }
  return null;
}

/**
 * Return one skipped node's validated logical output target.
 *
 * The hook is node-owned, so CALL/MAP's baked completion redirect and LOOP's origin redirect stay
 * outside the kind-blind reducer. Its result is topology authority, not node-produced data, so a
 * malformed setup escapes as a plain host or graph error.
 */
function skippedOutputTarget(state: RunState, nodeId: string): string {
  const target: unknown = state.flow.nodes.get(nodeId)!.skippedOutputTarget();
  return validateSkippedOutputTarget(state.flow.nodes, nodeId, target);
}

/** Validate one hook result against an exact topology node lookup. */
function validateSkippedOutputTarget(nodes: { has(id: string): boolean }, nodeId: string, target: unknown): string {
  if (typeof target !== "string") {
    throw new YianTypeError(`node ${reprText(nodeId)} skipped output target must be a string`);
  }
  if (!target) throw new YianRangeError(`node ${reprText(nodeId)} skipped output target must be non-empty`);
  if (!nodes.has(target)) {
    throw new YianRangeError(`node ${reprText(nodeId)} skipped output target ${reprText(target)} does not exist`);
  }
  return target;
}

/**
 * Require every redirect a growth adds to have one inert logical anchor.
 *
 * Only targets of fragment nodes gain an owner, and the growth only relaxes every other target,
 * so those are the targets checked. Other targets aren't rechecked here: success and route
 * commits only settle nodes and edges, and a route checks each redirect again when it skips
 * through it. Each target is read in the post-growth topology: the live state plus the fragment
 * minus the retired nodes and edges.
 */
function validateGrowthRedirects(
  state: RunState,
  fragment: Flow,
  spawnerId: string,
  retiredIds: ReadonlySet<string>,
  retiredEdgeIds: ReadonlySet<string>,
  index: GrowthIndex,
): void {
  // Membership after the growth, without copying the ids.
  const finalIds = {
    has: (id: string): boolean => fragment.nodes.has(id) || (state.flow.nodes.has(id) && !retiredIds.has(id)),
  };
  const newOwners = new Map<string, string[]>();
  for (const [nodeId, node] of fragment.nodes) {
    let target: string;
    try {
      target = validateSkippedOutputTarget(finalIds, nodeId, node.skippedOutputTarget());
    } catch (error) {
      if (error instanceof TypeError || error instanceof RangeError) raiseGrowthRejected(error);
      throw error;
    }
    if (target === nodeId) continue;
    setDefault(newOwners, target, () => []).push(nodeId);
  }
  if (newOwners.size === 0) return;
  const readyIds = new Set(state.ready);
  const fragmentHeads = new Set(fragment.edges.map((edge) => edge.to));
  for (const [target, fragmentOwnerIds] of newOwners) {
    const ownerIds: string[] = [];
    for (const nodeId of index.referrers.get(target) ?? []) {
      if (
        nodeId !== spawnerId &&
        !retiredIds.has(nodeId) &&
        state.nodeState.get(nodeId) === NodeState.UNKNOWN &&
        state.flow.nodes.get(nodeId)!.skippedOutputTarget() === target
      ) {
        ownerIds.push(nodeId);
      }
    }
    for (const nodeId of fragmentOwnerIds) ownerIds.push(nodeId);
    let disposition: unknown;
    let isExecutable: boolean;
    let hasIncoming: boolean;
    if (fragment.nodes.has(target)) {
      disposition = NodeState.UNKNOWN;
      isExecutable = target === fragment.startId;
      hasIncoming = fragmentHeads.has(target);
    } else {
      disposition = target === spawnerId ? NodeState.EXPANDED : state.nodeState.get(target);
      isExecutable = readyIds.has(target) || (state.inFlight.has(target) && target !== spawnerId);
      hasIncoming = state.flow.incoming(target).some((edge) => !retiredEdgeIds.has(edge.id));
    }
    try {
      requireUnambiguousRedirect({
        ownerId: ownerIds[0]!,
        target,
        owners: ownerIds,
        hasCommittedValue: state.pool.store.has(target),
        disposition,
        isExecutable,
        hasIncoming,
      });
    } catch (error) {
      if (error instanceof RangeError) raiseGrowthRejected(error);
      throw error;
    }
    // New fragment edges start UNKNOWN; only kept live edges can be settled.
    for (const edge of state.flow.outgoing(target)) {
      if (retiredEdgeIds.has(edge.id)) continue;
      if (state.edgeState.get(edge.id) !== NodeState.UNKNOWN) {
        raiseGrowthRejected(
          new YianRangeError(`logical output target ${reprText(target)} has a settled outgoing edge ${reprText(edge.id)}`),
        );
      }
    }
  }
}

/**
 * Index the unfinished logical-output redirects in stable node order.
 *
 * Settled dynamic residue can't produce another value and is ignored. Ordinary nodes target
 * themselves and aren't redirect owners. The scan is paid only when a route skips a redirected
 * completion; it keeps the common sparse skip path unchanged while refusing ambiguous
 * multi-writer topology before any edge settles.
 */
function skippedOutputOwners(state: RunState): Map<string, string[]> {
  const owners = new Map<string, string[]>();
  for (const nodeId of state.flow.nodes.keys()) {
    if (state.nodeState.get(nodeId) !== NodeState.UNKNOWN) continue;
    const target = skippedOutputTarget(state, nodeId);
    if (target === nodeId) continue;
    setDefault(owners, target, () => []).push(nodeId);
  }
  return owners;
}

/**
 * Require one inert logical anchor to have one unfinished redirect owner.
 *
 * A skip means the logical output is absent. That conclusion is sound only when no sibling
 * physical completion or executable anchor can still produce the same value. Supporting several
 * producers would need a distinct OR join and a multi-writer contract; `commitAs` stays a
 * single-owner redirect instead.
 */
function requireUnambiguousRedirect(options: {
  ownerId: string;
  target: string;
  owners: readonly string[];
  hasCommittedValue: boolean;
  disposition: unknown;
  isExecutable: boolean;
  hasIncoming: boolean;
}): void {
  const { ownerId, target, owners, hasCommittedValue, disposition, isExecutable, hasIncoming } = options;
  if (owners.length !== 1 || owners[0] !== ownerId) {
    throw new YianRangeError(
      `logical output target ${reprText(target)} has multiple skipped output owners: ${writeAsText([...owners])}`,
    );
  }
  if (hasCommittedValue) {
    throw new YianRangeError(`logical output target ${reprText(target)} already has a committed value`);
  }
  if (!NODE_STATES.has(disposition)) {
    throw new YianRangeError(`logical output target ${reprText(target)} has an invalid disposition`);
  }
  if (isExecutable) throw new YianRangeError(`logical output target ${reprText(target)} is also executable`);
  if (disposition === NodeState.UNKNOWN) {
    if (hasIncoming) throw new YianRangeError(`logical output target ${reprText(target)} is also executable`);
    return;
  }
  if (disposition !== NodeState.EXPANDED) {
    throw new YianRangeError(
      `logical output target ${reprText(target)} must be an expanded spawner or inert placeholder`,
    );
  }
}

/**
 * Return one node's validated outgoing adjacency in stored order.
 *
 * The adjacency index is the authority here; compile builds it and only growth commits change it,
 * so a route reads its own edges, not every edge in the flow.
 */
function routeOutgoing(state: RunState, nodeId: string, edgeUpdates: ReadonlyMap<string, NodeState>): readonly Edge[] {
  const outgoing: unknown = state.flow.outgoing(nodeId);
  if (!Array.isArray(outgoing)) throw new YianTypeError("compiled flow adjacency must be lists");
  const seen = new Set<string>();
  for (const edge of outgoing as unknown[]) {
    if (!(edge instanceof Edge) || edge.from !== nodeId) {
      throw new YianRangeError(`route node ${reprText(nodeId)} has an invalid outgoing adjacency`);
    }
    const sourceHandle: unknown = edge.sourceHandle;
    if (sourceHandle !== null && typeof sourceHandle !== "string") {
      throw new YianTypeError(`route edge ${reprText(edge.id)} source_handle must be a string or null`);
    }
    if (sourceHandle === "") throw new YianRangeError(`route edge ${reprText(edge.id)} source_handle must be non-empty`);
    const edgeId: unknown = edge.id;
    if (typeof edgeId !== "string" || !edgeId || seen.has(edgeId)) {
      throw new YianRangeError(`route node ${reprText(nodeId)} has invalid outgoing edge IDs`);
    }
    seen.add(edgeId);
    requireRouteEdge(state, edge, edgeUpdates);
    if (!state.flow.nodes.has(edge.to) || !state.nodeState.has(edge.to)) {
      throw new YianRangeError(`route edge ${reprText(edgeId)} has unknown successor ${reprText(edge.to)}`);
    }
  }
  return outgoing as readonly Edge[];
}

/** Recheck a queued edge without scanning any adjacency or the global frontier. */
function requireRouteEdge(state: RunState, edge: Edge, edgeUpdates: ReadonlyMap<string, NodeState>): void {
  if (edgeUpdates.has(edge.id)) throw new YianRangeError(`route edge ${reprText(edge.id)} is reached more than once`);
  if (!state.edgeState.has(edge.id)) throw new YianRangeError(`route edge ${reprText(edge.id)} has no disposition`);
  if (state.edgeState.get(edge.id) !== NodeState.UNKNOWN) {
    throw new YianRangeError(`route edge ${reprText(edge.id)} must be UNKNOWN`);
  }
}

/**
 * Scan one touched head's incoming adjacency into incremental gate counts, the one join rule a
 * success and a route both settle edges through.
 */
function scanJoin(state: RunState, nodeId: string): JoinScratch {
  const incoming = state.flow.incoming(nodeId);
  if (incoming.length === 0) throw new YianRangeError(`successor ${reprText(nodeId)} has no incoming adjacency`);
  const scratch: JoinScratch = {
    states: new Map(),
    classes: new Map(),
    unknown: 0,
    controlTotal: 0,
    controlSkipped: 0,
    requiredDataDead: 0,
    requiredOrderingSkipped: 0,
    dataGroups: new Map(),
  };
  for (const edge of incoming) {
    if (!(edge instanceof Edge) || edge.to !== nodeId) {
      throw new YianRangeError(`successor ${reprText(nodeId)} has invalid incoming adjacency`);
    }
    const edgeId: unknown = edge.id;
    if (typeof edgeId !== "string" || !edgeId || scratch.states.has(edgeId)) {
      throw new YianRangeError(`successor ${reprText(nodeId)} has invalid incoming edge IDs`);
    }
    if (!state.edgeState.has(edgeId)) {
      throw new YianRangeError(`incoming edge ${reprText(edgeId)} has no disposition`);
    }
    const disposition = state.edgeState.get(edgeId)!;
    if (!NODE_STATES.has(disposition)) {
      throw new YianRangeError(`incoming edge ${reprText(edgeId)} has invalid disposition`);
    }
    scratch.states.set(edgeId, disposition);
    if (disposition === NodeState.UNKNOWN) scratch.unknown += 1;
    const skipped = disposition === NodeState.SKIPPED;
    if (edge.sourceHandle !== null) {
      scratch.classes.set(edgeId, ["control", null]);
      scratch.controlTotal += 1;
      if (skipped) scratch.controlSkipped += 1;
    } else if (edge.ordering) {
      scratch.classes.set(edgeId, [edge.optional ? "ordering" : "required_ordering", null]);
      if (!edge.optional && skipped) scratch.requiredOrderingSkipped += 1;
    } else {
      let group = scratch.dataGroups.get(edge.inputGroup);
      if (group === undefined) {
        group = { optional: edge.optional, total: 0, skipped: 0 };
        scratch.dataGroups.set(edge.inputGroup, group);
      }
      group.total += 1;
      if (skipped) group.skipped += 1;
      scratch.classes.set(edgeId, ["data", edge.inputGroup]);
    }
  }
  for (const group of scratch.dataGroups.values()) {
    if (!group.optional && group.skipped === group.total) scratch.requiredDataDead += 1;
  }
  return scratch;
}

/** Apply one UNKNOWN-to-settled update to a cached join in constant time. */
function settleJoinEdge(scratch: JoinScratch, edgeId: string, disposition: NodeState, nodeId: string): void {
  if (!scratch.states.has(edgeId)) {
    throw new YianRangeError(
      `edge ${reprText(edgeId)} is absent from successor ${reprText(nodeId)} incoming adjacency`,
    );
  }
  if (scratch.states.get(edgeId) !== NodeState.UNKNOWN) {
    throw new YianRangeError(`edge ${reprText(edgeId)} must be UNKNOWN in its incoming join`);
  }
  scratch.states.set(edgeId, disposition);
  scratch.unknown -= 1;
  if (disposition !== NodeState.SKIPPED) return;
  const [edgeClass, groupName] = scratch.classes.get(edgeId)!;
  if (edgeClass === "control") {
    scratch.controlSkipped += 1;
  } else if (edgeClass === "required_ordering") {
    scratch.requiredOrderingSkipped += 1;
  } else if (edgeClass === "data") {
    const group = scratch.dataGroups.get(groupName)!;
    group.skipped += 1;
    if (!group.optional && group.skipped === group.total) scratch.requiredDataDead += 1;
  }
}

/** Classify cached gate counts, an eager "dead" before an unresolved "wait". */
function classifyJoin(scratch: JoinScratch): "ready" | "wait" | "dead" {
  if (scratch.controlTotal && scratch.controlSkipped === scratch.controlTotal) return "dead";
  if (scratch.requiredDataDead) return "dead";
  if (scratch.requiredOrderingSkipped) return "dead";
  if (scratch.unknown) return "wait";
  return "ready";
}

/** Count one more `UNKNOWN` incoming edge of `nodeId`. */
function addUnknownIncoming(state: RunState, nodeId: string): void {
  state.unknownIncoming.set(nodeId, (state.unknownIncoming.get(nodeId) ?? 0) + 1);
}

/** Count one fewer `UNKNOWN` incoming edge of `nodeId`, as it settles or retires. */
function dropUnknownIncoming(state: RunState, nodeId: string): void {
  const count = (state.unknownIncoming.get(nodeId) ?? 0) - 1;
  if (count > 0) state.unknownIncoming.set(nodeId, count);
  else state.unknownIncoming.delete(nodeId);
}

/** Reject any state that no longer has its constructor-created empty frontier. */
function requirePristine(state: RunState): void {
  if (!hasReducerContainers(state)) throw new YianRangeError("RunStarted requires pristine reducer container types");
  const flow = state.flow;
  const pristine =
    state.pool.startId === flow.startId &&
    state.pool.store.size === 0 &&
    state.pool.system.size === 0 &&
    sameIds(state.nodeState, flow.nodes.keys()) &&
    [...state.nodeState.values()].every((value) => value === NodeState.UNKNOWN) &&
    sameIds(state.edgeState, flow.edges.map((edge) => edge.id)) &&
    [...state.edgeState.values()].every((value) => value === NodeState.UNKNOWN) &&
    state.ready.length === 0 &&
    state.inFlight.size === 0 &&
    state.acceptedStarts.size === 0 &&
    state.nodeStarts.size === 0 &&
    state.nodeStartSeqs.size === 0 &&
    state.nodeWakeSeqs.size === 0 &&
    state.nodeSteps.size === 0 &&
    state.nodeStepSeqs.size === 0 &&
    state.pendingCommits.size === 0 &&
    state.pendingMessages.size === 0 &&
    state.producers.size === 0 &&
    state.inputsCommitted === false &&
    state.crashedAttempts.size === 0 &&
    state.lastStopSequence === null &&
    state.resumeSequences.length === 0 &&
    state.gated === false &&
    state.result === null &&
    state.terminalUnreachableFailure === null &&
    state.depth.size === 0 &&
    state.growthOwner.size === 0 &&
    state.deferredPrune.size === 0 &&
    state.wiringOverrides.size === 0 &&
    state.inboxEvents.size === 0 &&
    state.sendBy.size === 0 &&
    state.sends.size === 0 &&
    state.withdrawnSeqs.length === 0 &&
    state.sendKeys.size === 0 &&
    state.background.calls.size === 0 &&
    state.reattach.size === 0 &&
    state.waits.waiting.size === 0 &&
    state.waits.calls.size === 0 &&
    state.waits.inboxes.size === 0 &&
    state.waits.interrupts.size === 0 &&
    state.waits.stops.size === 0 &&
    state.waits.lastFrontier === null &&
    !state.waits._inputsCommitted &&
    state.waits._lastWoken.size === 0 &&
    state.waits._pendingTakes.size === 0 &&
    state.runId === null &&
    state.flowFingerprint === null &&
    state.nextSequence === 0 &&
    state.numWorkers === 0 &&
    Object.keys(state.input).length === 0 &&
    Object.keys(state.effectiveLlmByStaticPath).length === 0 &&
    state.callTimeLlm === null &&
    sameIds(state.initialStaticIds, flow.nodes.keys());
  if (!pristine) throw new YianRangeError("RunStarted requires a pristine RunState at sequence 0");
}

/**
 * Reject a replaced adopted flow object or boundary node.
 *
 * The graph is a valid private `CompiledFlow` whose execution fields reducer transitions own. This
 * guard enforces that ownership boundary; it deliberately doesn't pretend to fingerprint arbitrary
 * in-place mutation by external code.
 */
function requireOriginatingFlow(state: RunState, plan: PreparedPlan): void {
  const flow = state.flow;
  if (
    !(
      flow === plan.originatingFlow &&
      flow.startId === plan.startId &&
      flow.nodes.has(plan.startId) &&
      flow.nodes.get(plan.startId) === plan.startNode &&
      flow.endId === plan.endId &&
      (flow.nodes.get(plan.endId) ?? null) === plan.endNode
    )
  ) {
    throw new YianRangeError("transition requires its originating flow and boundary identities");
  }
}

/** The detached values one initialization installs, all built before the durable append. */
interface RunStartedApply {
  nodeState: Map<string, NodeState>;
  edgeState: Map<string, NodeState>;
  ready: string[];
  inFlight: Set<string>;
  acceptedStarts: Map<string, number>;
  terminalUnreachableFailure: Failure | null;
  depth: Map<string, number>;
  growthOwner: Map<string, string>;
  wiringOverrides: Map<string, JsonObject>;
  runId: string;
  flowFingerprint: string;
  nextSequence: number;
  numWorkers: number;
  effectiveLlmByStaticPath: Record<string, JsonObject>;
  callTimeLlm: JsonObject | null;
  recordedSkills: Readonly<Record<string, RecordedSkill>>;
  recordedTools: Readonly<Record<string, RecordedTool>>;
  recordedToolGroups: Readonly<Record<string, readonly string[]>>;
  recordedToolModules: Readonly<Record<string, readonly RecordedTool[]>>;
  runDefaults: Defaults;
  gated: boolean;
  observers: readonly RunEvent[];
}

/** Decode and detach every apply value before the record becomes durable. */
function materializeRunStarted(state: RunState, prepared: PreparedTransition, plan: RunStartedPlan): RunStartedApply {
  const envelope = decodeRecord(plan.envelopeJson);
  const record = envelope.record;
  if (
    !(
      envelope.runId === prepared.expectedRunId &&
      envelope.seq === prepared.expectedSequence &&
      isExactly(record, RunStartedRecord)
    )
  ) {
    throw new YianRangeError("immutable RunStarted plan does not match its transition");
  }

  const startId = plan.startId;
  const wiring = canonicalSeed(record.startWiringOverride)[1];
  const effective = canonicalSeed(record.effectiveLlmByStaticPath)[1];
  if (!isRecord(wiring)) throw new YianTypeError("canonical START wiring is not a dict");
  if (!isRecord(effective)) throw new YianTypeError("canonical effective LLM map is not a dict");

  return {
    nodeState: new Map(state.nodeState),
    edgeState: new Map(state.edgeState),
    // START becomes ready with the run start's last commit, its inputs.
    ready: [],
    inFlight: new Set(),
    acceptedStarts: new Map(),
    terminalUnreachableFailure: null,
    depth: new Map(),
    growthOwner: new Map(),
    wiringOverrides: new Map([[startId, wiring as JsonObject]]),
    runId: envelope.runId,
    flowFingerprint: record.flowFingerprint,
    nextSequence: envelope.seq + 1,
    numWorkers: record.numWorkers,
    effectiveLlmByStaticPath: effective as Record<string, JsonObject>,
    callTimeLlm: record.callTimeLlm === null ? null : (canonicalSeed(record.callTimeLlm)[1] as JsonObject),
    recordedSkills: record.skills,
    recordedTools: record.tools,
    recordedToolGroups: record.toolGroups,
    recordedToolModules: record.toolModules,
    runDefaults: fromRecorded(record.defaults),
    gated: record.gated,
    observers: [new RunStarted()],
  };
}

/** Install the already detached values with total replacement assignments only. */
function applyRunStarted(state: RunState, apply: RunStartedApply): void {
  state.nodeState = apply.nodeState;
  // The constructor's `unknownIncoming` stays valid: RunStarted requires the all-UNKNOWN edge
  // states it was seeded from.
  state.edgeState = apply.edgeState;
  state.ready = apply.ready;
  state.inFlight = apply.inFlight;
  state.acceptedStarts = apply.acceptedStarts;
  state.result = null;
  state.terminalUnreachableFailure = apply.terminalUnreachableFailure;
  state.depth = apply.depth;
  state.growthOwner = apply.growthOwner;
  state.wiringOverrides = apply.wiringOverrides;
  state.runId = apply.runId;
  state.flowFingerprint = apply.flowFingerprint;
  state.numWorkers = apply.numWorkers;
  state.effectiveLlmByStaticPath = apply.effectiveLlmByStaticPath;
  state.callTimeLlm = apply.callTimeLlm;
  state.recordedSkills = apply.recordedSkills;
  state.recordedTools = apply.recordedTools;
  state.recordedToolGroups = apply.recordedToolGroups;
  state.recordedToolModules = apply.recordedToolModules;
  state.runDefaults = apply.runDefaults;
  state.gated = apply.gated;
  state.nextSequence = apply.nextSequence;
}

/** The detached values one success commit installs, all built before the durable append. */
interface SuccessApply {
  value: TypedValue;
  /** The node's new messages, when the success accepts a messages commit. */
  messagesValue: TypedValue | null;
  terminal: TerminalApply | null;
  observers: readonly RunEvent[];
}

/** Decode independent pool, observer and terminal copies before append. */
function materializeSuccess(plan: SuccessPlan): SuccessApply {
  const value = normalizeTypedFiles(plan.files, decodeTyped(plan.delta.valueJson));
  const messages = plan.delta.messages;
  const messagesValue = messages === null ? null : normalizeTypedFiles(newMessagesType(), decodeTyped(messages.valueJson));
  const observerValue = normalizeTypedFiles(plan.files, decodeTyped(plan.delta.valueJson)).toObject();
  const terminal = plan.terminal !== null ? materializeTerminal(plan.terminal) : null;
  const observers: RunEvent[] = [
    new NodeSucceeded({
      nodeId: plan.delta.nodeId,
      output: observerValue,
      commitAs: plan.delta.observerCommitAs,
      interrupted: plan.delta.interrupted,
    }),
  ];
  if (terminal !== null) observers.push(terminal.observer);
  return { value, messagesValue, terminal, observers };
}

/** The detached values one route commit installs, all built before the durable append. */
interface RouteApply {
  terminal: TerminalApply | null;
  observers: readonly RunEvent[];
}

/** Materialize the route observers and independent terminal copies before append. */
function materializeRoute(plan: RoutePlan): RouteApply {
  const terminal = plan.terminal !== null ? materializeTerminal(plan.terminal) : null;
  const observers: RunEvent[] = [
    new NodeRouted({ nodeId: plan.delta.nodeId, handle: plan.delta.handle }),
    ...plan.delta.skippedNodeIds.map((nodeId) => new NodeSkipped({ nodeId })),
  ];
  if (terminal !== null) observers.push(terminal.observer);
  return { terminal, observers };
}

/**
 * Materialize one detached terminal event from immutable plan authority.
 *
 * A success output is read through `delta.files`, so each file the run's result contract types as
 * `file` is a `FileRef`.
 */
function terminalObserver(delta: TerminalDelta): RunSucceeded | RunFailed {
  if (delta.succeeded) {
    if (typeof delta.outputJson !== "string") {
      throw new YianRangeError("successful terminal delta requires typed output text");
    }
    if (delta.failure !== null) throw new YianRangeError("successful terminal delta cannot carry a failure");
    return new RunSucceeded({ output: normalizeTypedFiles(delta.files, decodeTyped(delta.outputJson)).toObject() });
  }
  if (delta.outputJson !== null) throw new YianRangeError("failed terminal delta cannot carry output text");
  if (!isExactly(delta.failure, Failure)) throw new YianRangeError("failed terminal delta requires one Failure");
  return new RunFailed({ failure: delta.failure });
}

/** Independent state and callback terminal values. */
interface TerminalApply {
  result: RunSucceeded | RunFailed;
  observer: RunSucceeded | RunFailed;
}

/** Build independent state and callback terminal values before the durable append. */
function materializeTerminal(delta: TerminalDelta): TerminalApply {
  return { result: terminalObserver(delta), observer: terminalObserver(delta) };
}

/** Build the ordered observers, sharing one immutable failure, then one per closed host call. */
function failureObservers(failure: Failure, closedCalls: readonly string[]): RunEvent[] {
  return [
    new NodeFailed({ failure }),
    new RunFailed({ failure }),
    ...closedCalls.map((callId) => new CallClosed({ callId, reason: "failed" })),
  ];
}

/** The detached values one failure commit installs, all built before the durable append. */
interface FailureApply {
  result: RunFailed;
  observers: readonly RunEvent[];
}

/** Build independent state and callback values before the durable append. */
function materializeFailure(failure: Failure, closedCalls: readonly string[]): FailureApply {
  return { result: new RunFailed({ failure }), observers: failureObservers(failure, closedCalls) };
}

/** The detached values one ending installs, all built before the durable append. */
interface EndingApply {
  result: RunCancelled | RunFailed;
  observers: readonly RunEvent[];
}

/** Build the ending's state result and its observers: the result event, then one per closed host call. */
function materializeEnding(plan: EndingPlan): EndingApply {
  const failure = plan.failure;
  const reason = failure === null ? "cancelled" : "failed";
  const event = () => (failure === null ? new RunCancelled() : new RunFailed({ failure }));
  return {
    result: event(),
    observers: [event(), ...plan.closedCalls.map((callId) => new CallClosed({ callId, reason }))],
  };
}

/** Build one independent canonical expansion observer. */
function growthObserver(record: NodeExpandedRecord, seedWire: JsonValue): NodeExpanded {
  const [, seed] = canonicalSeed(seedWire);
  return new NodeExpanded({ nodeId: record.spawnerId, grow: new Grow(seed, record.pruneIds), callId: record.callId });
}

/** The detached values one growth commit installs, all built before the durable append. */
interface GrowthApply {
  wiring: Map<string, ReadonlyMap<string, Binding>>;
  observers: readonly RunEvent[];
}

/** Build fresh fragment wiring and the observer before the durable append. */
function materializeGrowth(plan: GrowthPlan): GrowthApply {
  const record = decodeRecord(plan.envelopeJson).record;
  if (!isExactly(record, NodeExpandedRecord)) {
    throw new YianTypeError("immutable growth plan does not contain a NodeExpandedRecord");
  }
  if (
    !(
      record.spawnerId === plan.delta.spawnerId &&
      record.callId === plan.delta.callId &&
      sameItems(record.pruneIds, plan.delta.pruneIds) &&
      record.topologyDigest === plan.delta.topologyDigest
    )
  ) {
    throw new YianRangeError("immutable growth plan record and delta disagree");
  }
  return {
    wiring: new Map(plan.topology.wiring.map(([nodeId, wiring]) => [nodeId, new Map(wiring)])),
    observers: [growthObserver(record, plan.seed)],
  };
}

/** Carry one growth into `state.growthIndex` before ownership changes. */
function applyGrowthIndex(state: RunState, delta: GrowthDelta, topology: GrowthTopology): void {
  const index = state.growthIndex;
  // Preparation builds it; there is nothing to keep current otherwise.
  if (index === null) return;
  for (const nodeId of delta.retiredIds) {
    const named = index.names.get(nodeId) ?? [];
    index.names.delete(nodeId);
    for (const name of named) {
      const referrers = index.referrers.get(name);
      if (referrers !== undefined) {
        referrers.delete(nodeId);
        if (referrers.size === 0) index.referrers.delete(name);
      }
    }
    const owner = state.growthOwner.get(nodeId);
    if (owner !== undefined) index.grown.get(owner)?.delete(nodeId);
    index.grown.delete(nodeId);
  }
  for (const [nodeId, named] of topology.names) {
    index.names.set(nodeId, named);
    for (const name of named) setDefault(index.referrers, name, () => new Set()).add(nodeId);
  }
  for (const [nodeId, owner] of topology.growthOwner) {
    const previous = state.growthOwner.get(nodeId);
    if (previous !== undefined) index.grown.get(previous)?.delete(nodeId);
    if (owner !== null) setDefault(index.grown, owner, () => new Set()).add(nodeId);
  }
}

/**
 * Install one prevalidated growth into the live containers in place.
 *
 * Runs after append, so it only does the map and array updates the preparation already proved
 * valid.
 */
function applyGrowth(
  state: RunState,
  delta: GrowthDelta,
  topology: GrowthTopology,
  wiring: ReadonlyMap<string, ReadonlyMap<string, Binding>>,
): void {
  const flow = state.flow;
  const retired = new Set(delta.retiredIds);
  applyGrowthIndex(state, delta, topology);
  if (retired.size > 0) {
    // Edges are appended in growth order and a prune usually retires recent growth, so scan back
    // from the end and stop once every retired edge is found. Sibling growth (other MAP items,
    // say) can sit in between, so the scan may still pass edges the growth doesn't retire.
    const pending = new Set(topology.retiredEdges.map((edge) => edge.id));
    let position = flow.edges.length;
    while (pending.size > 0 && position > 0) {
      position -= 1;
      const edgeId = flow.edges[position]!.id;
      if (pending.has(edgeId)) {
        pending.delete(edgeId);
        flow.edges.splice(position, 1);
      }
    }
    for (const edge of topology.retiredEdges) {
      if (state.edgeState.get(edge.id) === NodeState.UNKNOWN) dropUnknownIncoming(state, edge.to);
      state.edgeState.delete(edge.id);
      for (const [adjacency, nodeId] of [
        [flow.outgoingEdges, edge.from],
        [flow.incomingEdges, edge.to],
      ] as const) {
        const edges = adjacency.get(nodeId);
        if (retired.has(nodeId) || edges === undefined) continue;
        const kept = edges.filter((other) => other !== edge);
        if (kept.length > 0) adjacency.set(nodeId, kept);
        else adjacency.delete(nodeId);
      }
    }
    for (const nodeId of delta.retiredIds) {
      flow.nodes.delete(nodeId);
      flow.wiring.delete(nodeId);
      flow.incomingEdges.delete(nodeId);
      flow.outgoingEdges.delete(nodeId);
      state.nodeState.delete(nodeId);
      state.unknownIncoming.delete(nodeId);
      state.pool.store.delete(nodeId);
      state.producers.delete(nodeId);
      state.pool.store.delete(messagesKey(nodeId));
      state.producers.delete(messagesKey(nodeId));
      state.depth.delete(nodeId);
      state.wiringOverrides.delete(nodeId);
      state.growthOwner.delete(nodeId);
      state.touched.add(nodeId);
      deletePendingCommit(state, nodeId);
    }
  }

  for (const [nodeId, node] of topology.nodes) flow.nodes.set(nodeId, node);
  for (const edge of topology.edges) flow.edges.push(edge);
  for (const [nodeId, nodeWiring] of wiring) flow.wiring.set(nodeId, nodeWiring);
  for (const edge of topology.edges) {
    setDefault(flow.outgoingEdges, edge.from, () => []).push(edge);
    setDefault(flow.incomingEdges, edge.to, () => []).push(edge);
  }
  for (const nodeId of delta.newNodeIds) {
    state.touched.add(nodeId);
    state.nodeState.set(nodeId, NodeState.UNKNOWN);
  }
  state.touched.add(delta.spawnerId);
  // A flow call's scope leaves its agent in flight, about to wait on the call.
  if (delta.callId !== null) state.flowScopes.set(delta.callId, flowScopeOf(delta));
  else if (!retired.has(delta.spawnerId)) state.nodeState.set(delta.spawnerId, NodeState.EXPANDED);
  for (const edgeId of delta.newEdgeIds) state.edgeState.set(edgeId, NodeState.UNKNOWN);
  // `topology.edges` are the edges of `newEdgeIds`, which the delta carries as ids only.
  for (const edge of topology.edges) addUnknownIncoming(state, edge.to);
  for (const commit of delta.admitted) setPendingCommit(state, commit.key, commit);
  if (delta.callId === null) {
    state.inFlight.delete(delta.spawnerId);
    state.acceptedStarts.delete(delta.spawnerId);
    forgetNodeSteps(state, delta.spawnerId);
  }
  state.ready.push(delta.fragmentStartId);
  for (const [nodeId, depth] of topology.depth) state.depth.set(nodeId, depth);
  state.deferredPrune = topology.deferredPrune;
  for (const [nodeId, owner] of topology.growthOwner) {
    if (owner === null) state.growthOwner.delete(nodeId);
    else state.growthOwner.set(nodeId, owner);
  }
}
