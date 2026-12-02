/**
 * The package root: the names a host needs to load, run and extend a flow, each re-exported
 * from the module that defines it:
 *
 * - loading: `loadFlow` (`compose/loader`), `LoadError` (`compose/helpers/errors`),
 *   `ComposedFlow` (`compose/build/pipeline`) and `FLOW_TEMPLATE` (`compose/template`), the code
 *   of a load refused because the flow is a flow template; `inspectTemplate`, with its `Place`,
 *   `TemplateHole` and `TemplateReport` (`compose/loader`), which lists a flow template's holes and
 *   who filled each;
 * - running: `runFlow` and `advance` (`run`), and the types of their `beforeToolCall` hook,
 *   `BeforeToolCall`, `GatedCall`, `GateContext`, `GateDecision`, `ToolSource` and `FlowCallScope`
 *   (`tools/gate`);
 * - a flow's inputs before a run: `inputSchema` and `checkInputs`, with `CheckInputsOptions`,
 *   `InputCheck` and `InputError`, and `memoryUses`, with `MemoryUse` (`flow_inputs`);
 * - `Failure` and `Diagnostic` (`diagnostics`), `CompiledFlow` (`compile/model`),
 *   `FlowValidationError` (`compile/validation`) and `VariablePool` (`typesys/pool`);
 * - `evaluateWhen` and `ExpressionError` (`expr/expressions`), and `registerTemplateFn`
 *   (`expr/builtins`);
 * - tools: `ToolContext` and `pending` (`tools/context`), the marker a host tool returns when its
 *   answer comes later, `BackgroundContext`, what a call in the background gets, and
 *   `BackgroundCallsContext`, `ListedBackgroundCall` and `BackgroundClaim`, an agent's calls there;
 *   `backgroundEnd`, `isBackgroundEnd`, the abort reasons `BackgroundCancelled`,
 *   `BackgroundTimedOut` and `BackgroundDetached` with their `is…` readers, and the types
 *   `BackgroundOptions`, `BackgroundEnd` and `YieldInfo` (`tools/background`); `FunctionTool` and
 *   `tool` (`tools/function_tools`); `PermanentToolError`,
 *   `TransientToolError` and `ReportedToolError` (`tools/errors`), and `ToolAttemptsFailed`
 *   (`nodes/tool/node`);
 * - the host calls on a run log, `send`, `withdraw` (with `WithdrawOptions`, `Withdrawal` and
 *   `WithdrawnEvent`), `complete`, `release` (with `ReleaseOptions`), `close`, `interrupt` (with
 *   `InterruptOptions`), `cancel` and `pendingCalls`, their `DeliveryOptions`, and their errors
 *   `RunBusyError` and `DeliveryRefused` (`run`);
 * - `nodeView` (`run`), which reads one node attempt of a run log, with its types `NodeView`,
 *   `NodeValue` and `NodeStatus`;
 * - memory: `MemoryBase`, `isMemory`, the session's errors `MemoryBusyError`,
 *   `ChangeIdReusedError` and `MemoryMissingError`, `memoryErrorKind`, and the contract and
 *   session types (`memory/base`); `FileMemory` and `FileMemoryOptions` (`memory/file`);
 *   `VectorDBMemory` and `VectorDBMemoryOptions` (`memory/vectordb`), whose embedder a host builds
 *   with `defaultEmbed` from `yian/llm_clients`; and `MemoryRef` (`typesys/values`), the value a
 *   memory input records when a run starts;
 * - labelling text for an agent outside yian as yian labels a message's author: `authoredText`
 *   and `escapeAuthorTags` (`llm/body`).
 *
 * `RunResult` is on `yian/run` (`run.ts`), with `MemoryDrift`, a memory a crash resume found
 * changed. `Message`, `MessagePart`, `checkMessage`, `checkConversation` and `ConversationError`
 * (`nodes/agent/messages`), the built-in message value and the conversation a model route can
 * send, are also on `yian/run`. `InboxRef` (`typesys/values`), the handle an `Inbox(T)` input
 * holds, is on both, as are `MemoryRef` and `RecordedMemoryTool`.
 *
 * Knows about: compile, compose, diagnostics, expr, flow inputs, llm, memory, nodes, `run`, tools
 * and typesys.
 * Nothing in the package imports this module.
 */

export { CompiledFlow } from "./compile/model.ts";
export { FlowValidationError } from "./compile/validation.ts";
export { ComposedFlow } from "./compose/build/pipeline.ts";
export { LoadError } from "./compose/helpers/errors.ts";
export { inspectTemplate, loadFlow, type Place, type TemplateHole, type TemplateReport } from "./compose/loader.ts";
export { FLOW_TEMPLATE } from "./compose/template.ts";
export { Diagnostic, Failure } from "./diagnostics.ts";
export { registerTemplateFn } from "./expr/builtins.ts";
export { ExpressionError, evaluateWhen } from "./expr/expressions.ts";
export {
  checkInputs,
  type CheckInputsOptions,
  type InputCheck,
  type InputError,
  inputSchema,
  type MemoryUse,
  memoryUses,
} from "./flow_inputs.ts";
export { authoredText, escapeAuthorTags } from "./llm/body.ts";
export {
  type Applied,
  type Author,
  type ChangeEntry,
  ChangeIdReusedError,
  type Erased,
  isMemory,
  MemoryBase,
  MemoryBusyError,
  type MemoryContract,
  type MemoryErrorKind,
  memoryErrorKind,
  type MemoryInfo,
  MemoryMissingError,
  type MemorySession,
  type MemoryToolSpec,
  type Recall,
  type RecordedMemoryTool,
} from "./memory/base.ts";
export { FileMemory, type FileMemoryOptions } from "./memory/file.ts";
export { VectorDBMemory, type VectorDBMemoryOptions } from "./memory/vectordb.ts";
export {
  checkConversation,
  checkMessage,
  ConversationError,
  type Message,
  type MessagePart,
} from "./nodes/agent/messages.ts";
export { ToolAttemptsFailed } from "./nodes/tool/node.ts";
export {
  advance,
  cancel,
  close,
  complete,
  type DeliveryOptions,
  DeliveryRefused,
  interrupt,
  type InterruptOptions,
  type NodeStatus,
  type NodeValue,
  type NodeView,
  nodeView,
  pendingCalls,
  release,
  type ReleaseOptions,
  RunBusyError,
  runFlow,
  send,
  withdraw,
  type Withdrawal,
  type WithdrawnEvent,
  type WithdrawOptions,
} from "./run.ts";
export {
  BackgroundCancelled,
  BackgroundDetached,
  type BackgroundEnd,
  backgroundEnd,
  type BackgroundOptions,
  BackgroundTimedOut,
  isBackgroundCancelled,
  isBackgroundDetached,
  isBackgroundEnd,
  isBackgroundTimedOut,
  type YieldInfo,
} from "./tools/background.ts";
export {
  type BackgroundCallsContext,
  type BackgroundClaim,
  type BackgroundContext,
  type ListedBackgroundCall,
  pending,
  ToolContext,
} from "./tools/context.ts";
export { PermanentToolError, ReportedToolError, TransientToolError } from "./tools/errors.ts";
export { FunctionTool, tool } from "./tools/function_tools.ts";
export type {
  BeforeToolCall,
  FlowCallScope,
  GateContext,
  GatedCall,
  GateDecision,
  ToolSource,
} from "./tools/gate.ts";
export { VariablePool } from "./typesys/pool.ts";
export { InboxRef, MemoryRef } from "./typesys/values.ts";
