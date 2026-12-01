/**
 * A flow's inputs as a host sees them before it starts a run: their JSON Schema (`inputSchema`), and
 * `runFlow`'s check of a run's inputs made with no log and no run (`checkInputs`), so a host can
 * refuse a bad start before it makes anything of its own.
 *
 * `checkInputs` takes the inputs as `runFlow` takes them (`boundaryInputs`) and binds them with
 * START's binder as a run's START binds them, so the two can't disagree.
 *
 * Knows about: compile, compose, defaults, diagnostics, nodes, run and typesys.
 */

import { localTypes, poolDeclaredTypes } from "./compile/declared_types.ts";
import { ComposedFlow } from "./compose/build/pipeline.ts";
import { type Env, processEnv, withEnv } from "./defaults.ts";
import { compareCodeUnits, reprText } from "./diagnostics.ts";
import { argumentsSchema } from "./nodes/agent/structured.ts";
import { failureMessage, NodeAssertFailed } from "./nodes/base.ts";
import { BindingError, bindParams } from "./nodes/binding.ts";
import { boundaryInputs, libraryRunMessage, startWiring } from "./run.ts";
import { YianRangeError, YianTypeError } from "./typesys/errors.ts";
import type { JsonObject, JsonValue } from "./typesys/json.ts";
import { VariablePool } from "./typesys/pool.ts";
import { isInboxType, isMemoryType, setField, type Type, type Value, type ValueRecord } from "./typesys/values.ts";

/** One input `checkInputs` refused. */
export interface InputError {
  /** The input's name; `null` for the flow's `asserts:`, which read the inputs together. */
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
}

/**
 * Return the JSON Schema of `flow`'s inputs: a closed object with one property per input, in
 * declaration order, and `required` listing each input that is neither Optional nor defaulted.
 *
 * An input's schema is the one its flow gives a model when an agent grants it as a tool, with its
 * `default` when it has one. A memory input is `{"x-yian-kind": "memory"}`; an inbox input is
 * `{"x-yian-kind": "inbox", "items": ...}`, with its message type's schema, and is never required,
 * since a run takes its messages through `send`. A host binds both itself.
 *
 * @throws TypeError when `flow` isn't a `ComposedFlow`.
 * @throws RangeError when `flow` is a library, or an input's type has no JSON Schema (a `file`, or
 *   a type holding one), naming the input.
 */
export function inputSchema(flow: ComposedFlow): JsonObject {
  checkFlow(flow, "inputSchema");
  const args: { name: string; type: Type; required: boolean }[] = [];
  for (const param of flow.input) {
    const type = param.contract!.type;
    if (isInboxType(type)) args.push({ name: param.name, type: type.element, required: false });
    else if (!isMemoryType(type)) args.push({ name: param.name, type, required: param.required });
  }
  let shown: JsonObject;
  try {
    shown = argumentsSchema(args);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    const arg = args.find((each) => !schemaFits(each));
    if (arg === undefined) throw error;
    throw new YianRangeError(`input ${reprText(arg.name)} has no JSON Schema: ${error.message}`, { cause: error });
  }
  const shownProperties = shown["properties"] as JsonObject;
  const properties: JsonObject = {};
  const required: string[] = [];
  for (const param of flow.input) {
    const type = param.contract!.type;
    let schema = shownProperties[param.name] as JsonObject;
    if (isMemoryType(type)) schema = { "x-yian-kind": "memory" };
    else if (isInboxType(type)) schema = { items: schema, "x-yian-kind": "inbox" };
    // A type with a schema holds no file, so its default is JSON.
    else if (param.hasDefault) schema = sortedKeys({ ...schema, default: param.default as JsonValue });
    setField(properties, param.name, schema);
    if (param.required && !isInboxType(type)) required.push(param.name);
  }
  // Written in the sorted key order `argumentsSchema` writes.
  const schema: JsonObject = {};
  if (shown["$defs"] !== undefined) schema["$defs"] = shown["$defs"];
  schema["additionalProperties"] = false;
  schema["properties"] = properties;
  if (required.length > 0) schema["required"] = required;
  schema["type"] = "object";
  return schema;
}

/** Whether `arg` alone has a JSON Schema. */
function schemaFits(arg: { name: string; type: Type; required: boolean }): boolean {
  try {
    argumentsSchema([arg]);
    return true;
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return false;
  }
}

/** Return `schema` with its keys in code-unit order. */
function sortedKeys(schema: JsonObject): JsonObject {
  return Object.fromEntries(Object.entries(schema).sort(([a], [b]) => compareCodeUnits(a, b)));
}

/**
 * Check `inputs` as `runFlow` would check them as `flow`'s run inputs, with no log and no run:
 * unknown names, an inbox given a value, a memory given anything but an instance (or `null`, for an
 * Optional one), values that aren't yian values or nest too deep, the conversion of text, required
 * inputs, values that don't fit their types, defaults that don't fit theirs, and the flow's
 * `asserts:` on its inputs. Nothing is opened: a memory's instance is checked when a run opens it.
 *
 * @param inputs The object `runFlow` would be given, memory instances included.
 * @param options See `CheckInputsOptions`.
 * @returns `ok` with the inputs as the flow reads them (`input.<name>`): converted, with their
 *   defaults filled, each memory input as given and no inbox; else every input refused, each in the
 *   words `runFlow` would refuse it with, those the run refuses before its log first.
 * @throws TypeError when `flow` isn't a `ComposedFlow`, or `inputs` isn't a record or is a Proxy,
 *   as `runFlow` throws.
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
    const record = bindStart(flow, inputs, taken, refused, errors);
    if (errors.length === 0) await checkAsserts(flow, record, errors);
    if (errors.length > 0) return { ok: false, errors };
    const checked: ValueRecord = {};
    for (const param of flow.input) {
      const type = param.contract?.type;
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
  try {
    return boundaryInputs(flow.input, inputs);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
  }
  // The run takes each input on its own, so taking each alone names every one it refuses.
  const taken: ValueRecord = {};
  for (const name of Object.keys(inputs as object)) {
    // The property as given, so an accessor's getter never runs.
    const alone = Object.defineProperty({}, name, Object.getOwnPropertyDescriptor(inputs, name)!);
    try {
      const one = boundaryInputs(flow.input, alone);
      if (Object.hasOwn(one, name)) setField(taken, name, one[name] as Value);
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      errors.push({ input: name, message: error.message });
    }
  }
  return taken;
}

/**
 * Bind START over the `taken` inputs as a run's START binds them, each input on its own so every
 * one that fails is named, and return the bound record. An input in `refused` isn't bound, nor is a
 * memory input `inputs` gives: the run binds the value it records when it opens the memory.
 */
function bindStart(
  flow: ComposedFlow,
  inputs: Readonly<Record<string, unknown>>,
  taken: Readonly<Record<string, unknown>>,
  refused: ReadonlySet<string | null>,
  errors: InputError[],
): ValueRecord {
  const compiled = flow.compiled;
  const start = compiled.nodes.get(compiled.startId)!;
  // The pool and wiring a run seeds its START with, and the binder's options as the engine sets them.
  const pool = new VariablePool(compiled.startId);
  pool.set(compiled.startId, taken);
  const wiring = new Map(Object.entries(startWiring(flow.input, taken)));
  const options = { types: start.types, labels: start.bindingLabels, declared: poolDeclaredTypes(compiled) };
  const record: ValueRecord = {};
  for (const param of start.params ?? []) {
    if (refused.has(param.name) || (isMemoryType(param.contract?.type) && Object.hasOwn(inputs, param.name))) continue;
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
