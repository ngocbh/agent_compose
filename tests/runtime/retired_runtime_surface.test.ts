/**
 * Retired authoring fields stay rejected at load, retired events and engine methods stay absent,
 * and the package root and `yian/run` export exactly their documented names.
 */

import { expect, test } from "bun:test";

import { buildGrow } from "../../src/compile/expand.ts";
import { CompiledFlow, GrowthRejected } from "../../src/compile/model.ts";
import { FlowValidationError } from "../../src/compile/validation.ts";
import { ComposedFlow } from "../../src/compose/build/pipeline.ts";
import { LoadError } from "../../src/compose/helpers/errors.ts";
import { inspectTemplate, loadFlow } from "../../src/compose/loader.ts";
import { FLOW_TEMPLATE } from "../../src/compose/template.ts";
import { Diagnostic, Failure } from "../../src/diagnostics.ts";
import * as events from "../../src/events.ts";
import { registerTemplateFn } from "../../src/expr/builtins.ts";
import { ExpressionError, evaluateWhen } from "../../src/expr/expressions.ts";
import { checkInputs, inputSchema, memoryUses } from "../../src/flow_inputs.ts";
import * as yian from "../../src/index.ts";
import { authoredText, escapeAuthorTags } from "../../src/llm/body.ts";
import {
  ChangeIdReusedError,
  isMemory,
  MemoryBase,
  MemoryBusyError,
  memoryErrorKind,
  MemoryMissingError,
} from "../../src/memory/base.ts";
import { FileMemory } from "../../src/memory/file.ts";
import { VectorDBMemory } from "../../src/memory/vectordb.ts";
import { checkConversation, checkMessage, ConversationError } from "../../src/nodes/agent/messages.ts";
import { AgentNode } from "../../src/nodes/agent/node.ts";
import * as base from "../../src/nodes/base.ts";
import { ToolAttemptsFailed } from "../../src/nodes/tool/node.ts";
import * as run from "../../src/run.ts";
import { FlowEngine } from "../../src/runtime/engine.ts";
import {
  BackgroundCancelled,
  BackgroundDetached,
  backgroundEnd,
  BackgroundTimedOut,
  isBackgroundCancelled,
  isBackgroundDetached,
  isBackgroundEnd,
  isBackgroundTimedOut,
} from "../../src/tools/background.ts";
import { pending, ToolContext } from "../../src/tools/context.ts";
import { PermanentToolError, ReportedToolError, TransientToolError } from "../../src/tools/errors.ts";
import { FunctionTool, tool } from "../../src/tools/function_tools.ts";
import { VariablePool } from "../../src/typesys/pool.ts";
import { InboxRef, MemoryRef } from "../../src/typesys/values.ts";
import { assembleText, loadError } from "../helpers/declarations.ts";

test.each(["entry", "controls"])("retired agent authoring field %s is rejected", (field) => {
  const text = `
id: retired-agent-${field}
name: retired_agent_${field}
input: {}
nodes:
  agent:
    kind: agent
    prompt: hi
    output: !str
    ${field}: retired
output: \${agent.output}
`;

  expect(loadError(() => assembleText(text)).message).toContain(`field '${field}' is not allowed`);
});

test("buildGrow grows an AGENT only for a flow call: agent continuations are gone", () => {
  expect(() => buildGrow(new AgentNode("agent"), {})).toThrow(GrowthRejected);
  expect(() => buildGrow(new AgentNode("agent"), { tool: "f", arguments: {}, scope: "agent/f#0" })).toThrow(GrowthRejected);
});

test("only the final log-only runtime and run API remain", () => {
  for (const name of ["PauseRequested", "RunPaused", "RunAborted", "NodeStreamEvent"]) {
    expect(name in events).toBe(false);
  }
  expect("Pause" in base).toBe(false);

  for (const method of ["snapshot", "restore", "resume", "requestAbort", "request_abort"]) {
    expect(method in FlowEngine.prototype).toBe(false);
  }
  expect("FlowEngine" in yian).toBe(false);

  expect("resumeCommand" in run).toBe(false);
  expect("resumeFlow" in run).toBe(false);
  expect("resumeFlow" in yian).toBe(false);
  // The options' keys, exactly: a missing or extra key fails `tsc`.
  const options: Record<keyof run.RunFlowOptions, true> = {
    log: true,
    runId: true,
    numWorkers: true,
    onEvent: true,
    onStream: true,
    onConsole: true,
    live: true,
    llmConfig: true,
    tools: true,
    skills: true,
    context: true,
    completesCalls: true,
    beforeToolCall: true,
    signal: true,
    env: true,
    scheduler: true,
    random: true,
    models: true,
    background: true,
  };
  expect(Object.keys(options)).toHaveLength(19);
  expect(run.runFlow.length).toBe(2);
  const advanceOptions: Record<keyof run.AdvanceOptions, true> = {
    log: true,
    flow: true,
    codeRoot: true,
    numWorkers: true,
    onEvent: true,
    onStream: true,
    onConsole: true,
    live: true,
    tools: true,
    skills: true,
    apiKey: true,
    headers: true,
    context: true,
    completesCalls: true,
    beforeToolCall: true,
    memory: true,
    signal: true,
    env: true,
    scheduler: true,
    random: true,
    models: true,
    background: true,
    checkLlmConfigs: true,
  };
  expect(Object.keys(advanceOptions)).toHaveLength(23);
  expect(run.advance.length).toBe(1);

  const result = new run.RunResult({ input: {}, status: "succeeded", runId: "r1", log: null });
  expect(Object.keys(result)).toEqual([
    "input",
    "status",
    "runId",
    "log",
    "output",
    "failure",
    "events",
    "crashedAttempts",
    "memoryDrift",
    "waits",
    "unread",
    "background",
  ]);
  expect(Object.getOwnPropertyNames(run.RunResult.prototype)).toEqual(["constructor"]);
});

test("the package root exports exactly its documented root list plus ToolAttemptsFailed, pending, the message names, InboxRef, the host calls, nodeView, the input checks, the memory names and the author label", () => {
  const expected: Record<string, unknown> = {
    loadFlow,
    FLOW_TEMPLATE,
    inspectTemplate,
    runFlow: run.runFlow,
    inputSchema,
    checkInputs,
    memoryUses,
    advance: run.advance,
    send: run.send,
    withdraw: run.withdraw,
    complete: run.complete,
    release: run.release,
    close: run.close,
    interrupt: run.interrupt,
    cancel: run.cancel,
    pendingCalls: run.pendingCalls,
    nodeView: run.nodeView,
    RunBusyError: run.RunBusyError,
    DeliveryRefused: run.DeliveryRefused,
    Failure,
    Diagnostic,
    ComposedFlow,
    CompiledFlow,
    VariablePool,
    evaluateWhen,
    LoadError,
    FlowValidationError,
    ExpressionError,
    ToolContext,
    pending,
    FunctionTool,
    tool,
    PermanentToolError,
    TransientToolError,
    ReportedToolError,
    registerTemplateFn,
    ToolAttemptsFailed,
    checkMessage,
    checkConversation,
    ConversationError,
    InboxRef,
    MemoryBase,
    FileMemory,
    VectorDBMemory,
    isMemory,
    MemoryBusyError,
    ChangeIdReusedError,
    MemoryMissingError,
    memoryErrorKind,
    MemoryRef,
    authoredText,
    escapeAuthorTags,
    backgroundEnd,
    isBackgroundEnd,
    BackgroundCancelled,
    BackgroundTimedOut,
    BackgroundDetached,
    isBackgroundCancelled,
    isBackgroundTimedOut,
    isBackgroundDetached,
  };
  expect(Object.keys(yian).sort()).toEqual(Object.keys(expected).sort());
  const exported = yian as Record<string, unknown>;
  expect(Object.keys(expected).filter((name) => exported[name] !== expected[name])).toEqual([]);
  // The type exports, checked by `tsc`.
  const m: yian.Message = { role: "user", parts: [] };
  expect(m.parts).toEqual([]);
  const options: yian.VectorDBMemoryOptions = { path: "cases.db" };
  expect(options.path).toBe("cases.db");
});

test("yian/run has no BackwardOutcome; Steering is gone, replaced by interrupt(run, inbox)", () => {
  expect("BackwardOutcome" in run).toBe(false);
  // `Steering` was a type, so its removal is checked by `tsc`: nothing here may name it.
  expect(typeof run.interrupt).toBe("function");
});
