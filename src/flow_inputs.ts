/**
 * A flow's inputs as a host sees them before it starts a run: their JSON Schema (`inputSchema`),
 * `runFlow`'s check of a run's inputs made with no log and no run (`checkInputs`), so a host can
 * refuse a bad start before it makes anything of its own, and the memory tools the flow can call on
 * each memory input (`memoryUses`), so a host can hold a flow to its own policy on a memory.
 *
 * `checkInputs` takes the inputs as `runFlow` takes them (`boundaryInputs`), checks the memory
 * instances as a run does before it opens them (`checkBindings`), and binds the inputs with START's
 * binder as a run's START binds them, so the two can't disagree. A flow input is always typed, so
 * its `contract` is never null.
 *
 * Knows about: compile, compose, defaults, diagnostics, memory, nodes, run, runtime and typesys.
 */

import { localTypes, poolDeclaredTypes } from "./compile/declared_types.ts";
import { type Flow, nodeChildren, nodesWithFlowInputs } from "./compile/model.ts";
import { directReferencePathParts } from "./compile/output_contracts.ts";
import { ComposedFlow } from "./compose/build/pipeline.ts";
import { memoryGrantTools, memoryTypeTools } from "./compose/helpers/memory.ts";
import { type Env, processEnv, withEnv } from "./defaults.ts";
import { compareCodeUnits, reprText } from "./diagnostics.ts";
import type { MemoryContract } from "./memory/base.ts";
import { FileMemory } from "./memory/file.ts";
import { VectorDBMemory } from "./memory/vectordb.ts";
import { argumentsSchema } from "./nodes/agent/structured.ts";
import { failureMessage, NodeAssertFailed } from "./nodes/base.ts";
import { BindingError, bindParams, copyValue } from "./nodes/binding.ts";
import { boundaryInputs, libraryRunMessage, startWiring } from "./run.ts";
import { canonicalTyped } from "./runtime/log.ts";
import { checkBindings, type MemoryBinding, memoryBindings } from "./runtime/memories.ts";
import { YianRangeError, YianTypeError } from "./typesys/errors.ts";
import type { JsonObject, JsonValue } from "./typesys/json.ts";
import { VariablePool } from "./typesys/pool.ts";
import {
  isInboxType,
  isMemoryType,
  setField,
  Type,
  type Value,
  type ValueRecord,
  ValueKind,
} from "./typesys/values.ts";

/** One input `checkInputs` refused. */
export interface InputError {
  /**
   * The input's name; `null` for the flow's `asserts:`, which read the inputs together, or for a
   * refusal of the inputs as a whole that no one input brings about.
   */
  readonly input: string | null;
  /** Why, as `runFlow` refuses it or fails its START with it. */
  readonly message: string;
}

/** What `checkInputs` found: the inputs as the flow reads them, or each input it refused. */
export type InputCheck =
  | { readonly ok: true; readonly inputs: Record<string, unknown> }
  | { readonly ok: false; readonly errors: readonly InputError[] };

/** `checkInputs` options. */
export interface CheckInputsOptions {
  /** The environment whose `YIAN_*` values the check reads, as `runFlow`'s `env`. */
  env?: Env | null;
  /**
   * `true` when the host binds the flow's memory inputs after the check: a memory input left out
   * counts as bound, as one given does, so it isn't refused as unbound and the asserts still run.
   * Default `false`.
   */
  memoriesBoundLater?: boolean;
}

/**
 * Return the JSON Schema of `flow`'s inputs: a closed object with one property per input, in
 * declaration order, and `required` listing each input that is neither Optional nor defaulted.
 *
 * An input's schema is the one its flow gives a model when an agent grants it as a tool, with a
 * copy of its `default` when it has one that JSON can write (no infinity); ints are `bigint`s. A
 * `file` slot, at any depth, is the file's JSON form, `{uri, mime, name}` with every key present,
 * marked `"x-yian-kind": "file"`. A memory input is `{"x-yian-kind": "memory", "x-yian-memory":
 * <its type>}`, with its item type's schema as `items` when it has one. An inbox input is
 * `{"x-yian-kind": "inbox", "items": <its message type's schema>}`, and is never in `required`,
 * since a run takes its messages through `send`. A host binds memories and inboxes itself.
 *
 * @throws TypeError when `flow` isn't a `ComposedFlow`.
 * @throws RangeError when `flow` is a library, or an input's type has no JSON Schema (one holding
 *   `None`), naming the input.
 */
export function inputSchema(flow: ComposedFlow): JsonObject {
  checkFlow(flow, "inputSchema");
  // Each input is an argument, so `argumentsSchema` writes the properties in order and `required`;
  // an inbox's argument is its message type, and a memory's its item type, or `Any` in its place.
  const args = flow.input.map((param) => {
    const { name, required } = param;
    const type = param.contract!.type;
    if (isInboxType(type)) return { name, type: type.element, required: false };
    if (isMemoryType(type)) return { name, type: type.element ?? Type.scalar(ValueKind.ANY), required };
    return { name, type, required };
  });
  let schema: JsonObject;
  try {
    schema = argumentsSchema(args, { file: fileSchema });
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    const arg = args.find((each) => !schemaFits(each));
    if (arg === undefined) throw error;
    throw new YianRangeError(`input ${reprText(arg.name)} has no JSON Schema: ${error.message}`, { cause: error });
  }
  const shown = schema["properties"] as Record<string, JsonObject>;
  const properties: JsonObject = {};
  for (const param of flow.input) {
    const type = param.contract!.type;
    let property = shown[param.name]!;
    if (isInboxType(type)) {
      property = { items: untitled(property), "x-yian-kind": "inbox" };
    } else if (isMemoryType(type)) {
      const items: JsonObject = type.element === undefined ? {} : { items: untitled(property) };
      property = { ...items, "x-yian-kind": "memory", "x-yian-memory": type.memory };
    } else if (param.hasDefault && finite(param.default)) {
      // A default is a yian value with no file in it (a file default is its JSON form), so JSON.
      const fallback = copyValue(param.default as Value) as JsonValue;
      property = sortedKeys({ ...property, default: fallback });
    }
    setField(properties, param.name, property);
  }
  return { ...schema, properties };
}

/** The schema of a `file` slot: the file's JSON form, every key present, marked as a file. */
function fileSchema(): JsonObject {
  const text = (): JsonObject => ({ anyOf: [{ type: "string" }, { type: "null" }] });
  return {
    additionalProperties: false,
    properties: { uri: { type: "string" }, mime: text(), name: text() },
    required: ["uri", "mime", "name"],
    type: "object",
    "x-yian-kind": "file",
  };
}

/** Whether `arg` alone has a JSON Schema. */
function schemaFits(arg: { name: string; type: Type; required: boolean }): boolean {
  try {
    argumentsSchema([arg], { file: fileSchema });
    return true;
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return false;
  }
}

/** Return `schema` without the `title` `argumentsSchema` gives an argument. */
function untitled(schema: JsonObject): JsonObject {
  const { title: _, ...rest } = schema;
  return rest;
}

/** Whether `value` holds no infinity, which JSON can't write. */
function finite(value: unknown): boolean {
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "object" || value === null) return true;
  return Object.values(value).every(finite);
}

/** Return `schema` with its keys in code-unit order. */
function sortedKeys(schema: JsonObject): JsonObject {
  return Object.fromEntries(Object.entries(schema).sort(([a], [b]) => compareCodeUnits(a, b)));
}

/**
 * Check `inputs` as `runFlow` would check them as `flow`'s run inputs, with no log and no run:
 * unknown names, an inbox given a value, a memory given anything but an instance (or `null`, for an
 * Optional one), values that aren't yian values or nest too deep, the conversion of text, each
 * memory instance as a run checks it before it opens it (its type, and one item type for one
 * instance), required inputs, values that don't fit their types, defaults that don't fit theirs,
 * and the flow's `asserts:` on its inputs. Nothing is opened, so two instances with one identity
 * are left to the run. With `options.memoriesBoundLater`, a memory input left out isn't refused.
 *
 * @param inputs The object `runFlow` would be given, memory instances included.
 * @param options See `CheckInputsOptions`.
 * @returns `ok` with the inputs as the flow reads them (`input.<name>`): converted, with their
 *   defaults filled, each memory input as given and no inbox; else every input refused, each in the
 *   words `runFlow` would refuse it with, those the run refuses before its log first.
 * @throws TypeError when `flow` isn't a `ComposedFlow`, `inputs` isn't a record or is a Proxy, or a
 *   memory's class declares a malformed contract, as `runFlow` throws.
 * @throws RangeError when `flow` is a library.
 * @throws DefaultsError when a `YIAN_<NAME>` variable in `env` holds a value its entry doesn't accept.
 */
export async function checkInputs(
  flow: ComposedFlow,
  inputs: Readonly<Record<string, unknown>>,
  options: CheckInputsOptions = {},
): Promise<InputCheck> {
  checkFlow(flow, "checkInputs");
  return withEnv(options.env ?? processEnv, async () => {
    const errors: InputError[] = [];
    const taken = takeInputs(flow, inputs, errors);
    const refused = new Set(errors.map((error) => error.input));
    checkMemories(flow, inputs, refused, errors);
    const later = options.memoriesBoundLater ?? false;
    const record = bindStart(flow, inputs, taken, refused, later, errors);
    if (errors.length === 0) await checkAsserts(flow, record, errors);
    if (errors.length > 0) return { ok: false, errors };
    const checked: ValueRecord = {};
    for (const param of flow.input) {
      const type = param.contract!.type;
      if (isMemoryType(type) && Object.hasOwn(inputs, param.name)) {
        // The cast only satisfies `setField`: a memory's instance isn't a value.
        setField(checked, param.name, inputs[param.name] as Value);
      } else if (!isInboxType(type) && Object.hasOwn(record, param.name)) {
        setField(checked, param.name, record[param.name]!);
      }
    }
    return { ok: true, inputs: checked };
  });
}

/**
 * Throw when `flow` can't run.
 *
 * @param caller The function that checks it, for the message.
 * @throws TypeError when `flow` isn't a `ComposedFlow`.
 * @throws RangeError when it is a library.
 */
function checkFlow(flow: ComposedFlow, caller: string): void {
  if (!(flow instanceof ComposedFlow)) throw new YianTypeError(`${caller} expects a ComposedFlow`);
  if (flow.library !== null) throw new YianRangeError(libraryRunMessage(flow));
}

/**
 * Return `inputs` as a run takes them (`boundaryInputs`), less each input it refuses, whose error
 * goes to `errors`. A memory input is left out, as the run leaves it out.
 *
 * @throws TypeError when `inputs` isn't a record or is a Proxy.
 */
function takeInputs(flow: ComposedFlow, inputs: unknown, errors: InputError[]): Record<string, unknown> {
  let whole: RangeError;
  try {
    return boundaryInputs(flow.input, inputs);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    whole = error;
  }
  // The run takes each input on its own, so taking each alone names every one it refuses: each own
  // property, since the run reads an inbox's or a memory's even when it isn't enumerable.
  const taken: ValueRecord = {};
  let named = false;
  for (const name of Object.getOwnPropertyNames(inputs)) {
    // The property as given, so an accessor's getter never runs.
    const alone = Object.defineProperty({}, name, Object.getOwnPropertyDescriptor(inputs, name)!);
    try {
      const one = boundaryInputs(flow.input, alone);
      if (Object.hasOwn(one, name)) setField(taken, name, one[name] as Value);
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      errors.push({ input: name, message: error.message });
      named = true;
    }
  }
  if (!named) errors.push({ input: null, message: whole.message });
  return taken;
}

/**
 * Check each memory instance `inputs` gives as a run checks them before it opens them
 * (`checkBindings`), each with the ones before it that passed, so a refusal names its input and
 * goes to `errors`. An input in `refused` isn't checked.
 *
 * @throws TypeError when a memory's class declares a malformed contract, as `runFlow` throws.
 */
function checkMemories(
  flow: ComposedFlow,
  inputs: Readonly<Record<string, unknown>>,
  refused: ReadonlySet<string | null>,
  errors: InputError[],
): void {
  const hostTypes = memoryTypeTools(flow.memoryTypes);
  const passed: MemoryBinding[] = [];
  for (const binding of memoryBindings(flow.input.filter((param) => !refused.has(param.name)), inputs)) {
    try {
      checkBindings([...passed, binding], hostTypes);
      passed.push(binding);
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      errors.push({ input: binding.input, message: error.message });
    }
  }
}

/**
 * Bind START over the `taken` inputs as a run's START binds them, each input on its own so every
 * one that fails is named, and return the bound record. An input in `refused` isn't bound, nor is a
 * memory input `inputs` gives, or any memory input when the host binds them `later`: the run binds
 * the value it records when it opens the memory.
 */
function bindStart(
  flow: ComposedFlow,
  inputs: Readonly<Record<string, unknown>>,
  taken: Readonly<Record<string, unknown>>,
  refused: ReadonlySet<string | null>,
  later: boolean,
  errors: InputError[],
): ValueRecord {
  const compiled = flow.compiled;
  const start = compiled.nodes.get(compiled.startId)!;
  // The pool a run's START reads: the inputs as the run commits them, records' keys in order.
  const pool = new VariablePool(compiled.startId);
  pool.store.set(compiled.startId, canonicalTyped(taken, null)[1]);
  const wiring = new Map(Object.entries(startWiring(flow.input, taken)));
  // The options the engine binds a node's params with (`bindNode` in runtime/eval_node.ts); START
  // reads no reference through a resolver.
  const options = { types: start.types, labels: start.bindingLabels, declared: poolDeclaredTypes(compiled) };
  const record: ValueRecord = {};
  for (const param of start.params ?? []) {
    const memory = isMemoryType(param.contract!.type);
    if (refused.has(param.name) || (memory && (later || Object.hasOwn(inputs, param.name)))) continue;
    try {
      const bound = bindParams([param], wiring, pool, options);
      if (Object.hasOwn(bound, param.name)) setField(record, param.name, bound[param.name]!);
    } catch (error) {
      if (!(error instanceof BindingError)) throw error;
      errors.push({ input: param.name, message: failureMessage(error) });
    }
  }
  return record;
}

/** Check the flow's `asserts:` on its inputs against START's bound `record`, as its START does. */
async function checkAsserts(flow: ComposedFlow, record: ValueRecord, errors: InputError[]): Promise<void> {
  const compiled = flow.compiled;
  const start = compiled.nodes.get(compiled.startId)!;
  try {
    await start.run(record, { localTypes: localTypes(compiled, start) });
  } catch (error) {
    if (!(error instanceof NodeAssertFailed)) throw error;
    errors.push({ input: null, message: failureMessage(error) });
  }
}

/** What a flow can do with one of its memory inputs. */
export interface MemoryUse {
  /** The memory tools a node can call on it, by their own names (`read`, `append`), sorted, each once. */
  readonly tools: readonly string[];
  /** Whether one of them writes: a contract an input of its type can be bound to marks it `write`. */
  readonly writes: boolean;
}

/**
 * Return what `flow` can do with each of its memory inputs, in declaration order, with nothing run
 * and nothing opened: the memory tools an AGENT or TOOL node can call on it, in the flow or in any
 * child flow a `call`, `loop` or `map` wires it into, under the child's own name for it, and
 * whether one of them writes. A tool writes when any class of the input's type the flow can bind
 * marks it `write`: the built-in contract, or one of `flow.memoryTypes`. A library's def counts
 * once a flow calls it; a flow granted as a tool takes no memory, so it adds none. An input no node
 * calls a tool on lists none.
 *
 * @throws TypeError when `flow` isn't a `ComposedFlow`.
 * @throws RangeError when `flow` is a library, or a node calls a tool on a memory input whose type
 *   the flow wasn't loaded with, as a recorded flow's host type is.
 */
export function memoryUses(flow: ComposedFlow): Record<string, MemoryUse> {
  checkFlow(flow, "memoryUses");
  const reach = memoryReach(flow);
  const uses: [string, MemoryUse][] = [];
  for (const param of flow.input) {
    const type = param.contract!.type;
    if (!isMemoryType(type)) continue;
    // Each child input this one reaches, once: a graph built in code may hold a cycle.
    const tools = new Set<string>();
    let granted = false;
    const seen = new Map<Flow, Set<string>>();
    const stack: [Flow, string][] = [[flow.compiled, param.name]];
    while (stack.length > 0) {
      const [graph, input] = stack.pop()!;
      let done = seen.get(graph);
      if (done === undefined) seen.set(graph, (done = new Set()));
      if (done.has(input)) continue;
      done.add(input);
      const found = reach.get(graph)?.get(input);
      if (found === undefined) continue;
      for (const tool of found.tools) tools.add(tool);
      granted ||= found.granted;
      stack.push(...found.into);
    }
    const contracts = memoryContracts(flow, type.memory);
    if (granted && contracts.length === 0) {
      throw new YianRangeError(
        `memory input ${reprText(param.name)} is a ${type.memory}, a type this flow wasn't loaded with; load the ` +
          "flow with loadFlow and pass its class in memoryTypes",
      );
    }
    const writes = contracts.some((contract) => contract.tools.some((spec) => spec.write && tools.has(spec.name)));
    uses.push([param.name, { tools: [...tools].sort(compareCodeUnits), writes }]);
  }
  return Object.fromEntries(uses);
}

/**
 * One memory input of one flow: the tools its own nodes call on it, whether one grants it at all
 * (a whole grant of a type the load doesn't know names no tool), and the child inputs it is wired to.
 */
interface MemoryReach {
  readonly tools: Set<string>;
  granted: boolean;
  readonly into: [Flow, string][];
}

/**
 * Return each memory input of `flow` and of each child flow it holds, by flow and then input: the
 * tools the flow's own nodes call on it, whether one grants it, and each child flow's memory input
 * a node wires it to.
 */
function memoryReach(flow: ComposedFlow): Map<Flow, Map<string, MemoryReach>> {
  const hostTools = memoryTypeTools(flow.memoryTypes);
  const reach = new Map<Flow, Map<string, MemoryReach>>();
  const at = (graph: Flow, input: string): MemoryReach => {
    let inputs = reach.get(graph);
    if (inputs === undefined) reach.set(graph, (inputs = new Map()));
    let found = inputs.get(input);
    if (found === undefined) inputs.set(input, (found = { tools: new Set(), granted: false, into: [] }));
    return found;
  };
  for (const { node, inputs, flow: graph } of nodesWithFlowInputs(flow.compiled)) {
    for (const grant of node.memoryGrants()) {
      const found = at(graph, grant.input);
      found.granted = true;
      for (const tool of memoryGrantTools(grant, inputs, hostTools)) found.tools.add(tool);
    }
    const wiring = graph.wiring.get(node.id);
    for (const child of nodeChildren(node)) {
      for (const param of child.flow.nodes.get(child.flow.startId)?.params ?? []) {
        if (!isMemoryType(param.contract?.type)) continue;
        // A memory passes to a child only whole, as the lone `${input.<name>}` of a memory input.
        const parts = directReferencePathParts(wiring?.get(param.name));
        if (parts?.length !== 2 || parts[0] !== "input" || !isMemoryType(inputs.get(parts[1]!))) continue;
        at(graph, parts[1]!).into.push([child.flow, param.name]);
      }
    }
  }
  return reach;
}

/**
 * Return the contracts of memory type `type` that a `flow` input of that type may be bound to: the
 * built-in one, and each of the classes `flow` was loaded with that declares it; none for a type
 * the flow doesn't know.
 */
function memoryContracts(flow: ComposedFlow, type: string): MemoryContract[] {
  const contracts = [FileMemory.contract, VectorDBMemory.contract, ...flow.memoryTypes.map((cls) => cls.contract)];
  return contracts.filter((contract) => contract.type === type);
}
