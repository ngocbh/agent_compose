/**
 * Structured AGENT output: derive the JSON Schema of a declared `output:` Type and generate a
 * value that conforms to it.
 *
 * An AGENT declares `output:` as a typed `Type`. For an untagged `str`, nullable or not (`str`,
 * `Optional(str)`), the agent stays a text producer: `typeToSchema` returns `null` and the AGENT
 * loop takes the plain-text path. For any constrained or richer type (a `Literal(...)` variant,
 * record, union, scalar `int`/`float`/`bool`, or list) it returns the JSON Schema the model is
 * asked to fill, with ints as `bigint`; a `date` or `datetime` slot is a string whose
 * description gives the form the value check accepts.
 *
 * Scalars and lists can't be a top-level schema on their own, so they are wrapped in a
 * single-field object (`ScalarWrapper` with `value`, `ListWrapper` with `items`), and so is a
 * union. A record maps one property per declared field. A nested record goes to `$defs` under
 * its position name (`meta`, `item`, `lines_item`; `Record` for a nullable root record) and is
 * referenced by `$ref`. A union is an `anyOf` of its members' `$ref`s, each member named by its
 * tag or numbered (`buy`, `item_Member1`); members and every record inside them are closed
 * (`additionalProperties: false`), so a reply can't match a member by ignoring fields.
 *
 * A `$defs` key is the position name with every code point outside `[A-Za-z0-9_-]` replaced by
 * `_`; the definition's `title` stays the raw name. Different definitions that want one key get
 * `<key>__1`, `<key>__2`, ... in definition order, skipping any key another definition wants;
 * identical ones share it.
 *
 * Keys are sorted at every level but a `properties` map, which follows JS key order, so
 * integer-like field names come first, then the others in field order. Fields starting with `_`
 * are kept, `__proto__` included.
 *
 * `generateStructured` sends the schema the way `planStructured` picks for the model, and checks
 * the parsed reply with yian's value check (`checkReply`): the wrapper is stripped, and the value
 * keeps the declared type's shape (an open record drops unknown fields, an absent
 * optional field reads `null`, records follow the declared field order). An invalid reply is
 * corrected under `retries:`; once they are spent the node fails with `OutputInvalidError`, whose
 * `path` locates the last error inside the output when it can, or with `OutputTruncatedError` when
 * the provider cut the last reply off at the token limit.
 *
 * Knows about: defaults, diagnostics, llm, nodes/base (types), nodes/contracts, typesys, peer
 *              AGENT modules.
 */

import { current } from "../../defaults.ts";
import { compareCodeUnits } from "../../diagnostics.ts";
import type { ChatModel } from "../../llm/events.ts";
import { Message, Request, type Response, TextPart, ToolCallPart, ToolResultPart } from "../../llm/messages.ts";
import { PROTOCOL as RESPONSES_PROTOCOL } from "../../llm/protocols/openai_responses.ts";
import { planStructured, StructuredOutputError, type StructuredTarget, structuredTarget } from "../../llm/structured.ts";
import { YianRangeError } from "../../typesys/errors.ts";
import { type JsonObject, type JsonValue, logJson } from "../../typesys/json.ts";
import {
  type Bounds,
  buildValueAs,
  IDENTIFIER_PATTERN,
  isListKind,
  isRecord as isValueRecord,
  listElementKind,
  rejectDeepNesting,
  renderValuePath,
  setField,
  type Type,
  TypeCheckError,
  unionMemberForTag,
  unionTagFields,
  type Value,
  type ValueRecord,
  ValueKind,
} from "../../typesys/values.ts";
import type { RebuiltRequest } from "../base.ts";
import type { ValuePath } from "../contracts.ts";
import {
  type AgentSteps,
  interruptRequested,
  recordedResponse,
  RequestDigest,
  type RetrySettings,
} from "./context.ts";
import { ReplyInterrupted } from "./interrupts.ts";
import { callModel, type LiveSinks } from "./live.ts";

// ValueKind -> JSON Schema type of a scalar slot. date and datetime persist as ISO strings.
const SCALAR_TYPES: ReadonlyMap<ValueKind, string> = new Map([
  [ValueKind.STRING, "string"],
  [ValueKind.INTEGER, "integer"],
  [ValueKind.NUMBER, "number"],
  [ValueKind.BOOLEAN, "boolean"],
  [ValueKind.DATE, "string"],
  [ValueKind.DATETIME, "string"],
]);

// The form yian's value check accepts for a date or datetime slot, told to the model since a
// string schema says nothing of it. Only `date` gets a `format`: JSON Schema's `date-time`
// requires seconds and an offset, so a grammar-constrained provider couldn't return a datetime
// without an offset, which yian accepts and keeps apart from one with an offset.
const DATE_HINTS: ReadonlyMap<ValueKind, JsonObject> = new Map<ValueKind, JsonObject>([
  [ValueKind.DATE, { description: "A date: YYYY-MM-DD, such as 2026-05-21.", format: "date" }],
  [
    ValueKind.DATETIME,
    {
      description:
        "A date and time: YYYY-MM-DDTHH:MM[:SS[.ffffff]][Z|+HH:MM|-HH:MM], such as 2026-05-21T14:30:00Z. " +
        "Seconds, a fraction of one to six digits and the offset are optional.",
    },
  ],
]);

// An identifier: an XID_Start character or `_`, then XID_Continue characters.
const IDENTIFIER = new RegExp(`^(?:${IDENTIFIER_PATTERN})$`, "u");

/**
 * A nested record's definition, collected while one schema is built: the `$defs` key it wants,
 * its schema (and that schema's text, to find an identical one), and the `$ref`s to it, which
 * get the final key once every definition is known.
 */
interface Definition {
  key: string;
  schema: JsonObject;
  text: string;
  refs: JsonObject[];
}

/**
 * The definitions of one schema, in the order they are made (a record after those inside it), and
 * the schema a `file` slot gets, which `argumentsSchema` may be given; without one a file has none.
 */
type Defs = Definition[] & { file?: () => JsonObject };

/** Return an open object's schema: any mapping. */
function openObject(): JsonObject {
  return { additionalProperties: true, type: "object" };
}

/** Return a bare list's schema: any items. */
function bareList(): JsonObject {
  return { items: {}, type: "array" };
}

/** Return `Any`'s schema: any non-null JSON value, one arm per JSON type. */
function anySchema(): JsonObject {
  return {
    anyOf: [
      { type: "boolean" },
      { type: "integer" },
      { type: "number" },
      { type: "string" },
      openObject(),
      bareList(),
    ],
  };
}

/**
 * Return the schema of a value of `typ` at `position`; a nullable `typ` also accepts null.
 *
 * A `STRING` with `tags` is a `const` or `enum`; a nested `OBJECT` with `fields` goes to `defs`
 * under its position name and is referenced by `$ref`; a union is an `anyOf` of `$ref`s to its
 * closed members, in member order; a `LIST_*` is an array of its element schema; `Any` is an
 * `anyOf` of the JSON types; a `FILE` is the schema `defs.file` gives, when it has one.
 *
 * @param position The slot's position name, built by `nested`; `""` is the schema root.
 * @param closed Whether records reject unknown fields. Union members and everything inside
 *   them are always closed.
 * @throws RangeError when `typ` has no structured mapping (`NONE`, or `FILE` without
 *   `defs.file`), so a new `ValueKind` is loud, or a scalar's bounds are malformed.
 */
function schemaFor(typ: Type, defs: Defs, position: string, closed = false): JsonObject {
  const schema = nonNullSchema(typ, defs, position, closed);
  return typ.nullable ? orNull(schema) : schema;
}

/** `schemaFor` without the nullable widening. */
function nonNullSchema(typ: Type, defs: Defs, position: string, closed: boolean): JsonObject {
  const kind = typ.kind;
  if (kind === ValueKind.ANY) return anySchema();
  if (kind === ValueKind.STRING && typ.tags !== undefined && typ.tags.size > 0) {
    const tags = [...typ.tags].sort(compareCodeUnits);
    return tags.length === 1 ? { const: tags[0]!, type: "string" } : { enum: tags, type: "string" };
  }
  if (SCALAR_TYPES.has(kind)) {
    if (typ.bounds !== undefined) typ.validateShape();
    return scalarSchema(kind, typ.bounds);
  }
  if (kind === ValueKind.OBJECT && typ.members !== undefined) {
    const names = memberNames(typ, position);
    return {
      anyOf: typ.members.map((member, index) => {
        const name = names[index]!;
        return define(defs, name, recordSchema(member, defs, name, true));
      }),
    };
  }
  if (kind === ValueKind.OBJECT) {
    if (!isRecord(typ)) return openObject();
    return define(defs, position, recordSchema(typ, defs, position, closed));
  }
  if (kind === ValueKind.LIST_ANY && typ.element === undefined) return bareList();
  if (isListKind(kind)) {
    if (typ.element !== undefined) {
      const items = schemaFor(typ.element, defs, nested(position, "item"), closed);
      return { items, type: "array" };
    }
    const scalar = listElementKind(kind);
    if (scalar === null || !SCALAR_TYPES.has(scalar)) return bareList();
    return { items: scalarSchema(scalar, undefined), type: "array" };
  }
  if (kind === ValueKind.FILE && defs.file !== undefined) return defs.file();
  throw new YianRangeError(`type_to_schema: no structured mapping for segment type ${kind}`);
}

/**
 * Return the schema of a scalar slot of `kind`, within inclusive `bounds`.
 *
 * A `date` or `datetime` slot describes its accepted form, and a `date` also has
 * `format: "date"`. An open (`null`) end has no limit, so the schema omits that end's `minimum`
 * or `maximum`. A bound keeps the form the type stores it in (`bigint` or `number`); a `-0`
 * bound becomes `0`.
 */
function scalarSchema(kind: ValueKind, bounds: Bounds | undefined): JsonObject {
  const schema: JsonObject = { ...DATE_HINTS.get(kind), type: SCALAR_TYPES.get(kind)! };
  const [minimum, maximum] = bounds ?? [null, null];
  // `define` compares schemas by their `logJson` text, which throws on `-0`; only a hand-built
  // Type has one. `-0 === 0`, so the ternary writes `0`, and a `bigint` passes through.
  if (minimum !== null) schema.minimum = minimum === 0 ? 0 : minimum;
  if (maximum !== null) schema.maximum = maximum === 0 ? 0 : maximum;
  return schema;
}

/** Return `schema` widened to accept null; the null arm joins an `anyOf` rather than nesting it. */
function orNull(schema: JsonObject): JsonObject {
  const arms = schema.anyOf;
  if (!Array.isArray(arms)) return { anyOf: [schema, { type: "null" }] };
  if (arms.some((arm) => (arm as JsonObject).type === "null")) return schema;
  return { ...schema, anyOf: [...arms, { type: "null" }] };
}

/** Return the position name of `segment` (a field, `item`, or a member) inside `position`. */
function nested(position: string, segment: string): string {
  return position ? `${position}_${segment}` : segment;
}

/**
 * Return the position names of the members of the union `typ` at `position`, in member order.
 *
 * A tagged union whose tag values are all identifiers names
 * each member after its tag (`buy`, `sell`); otherwise the members are `Member1`, `Member2`, ...
 */
function memberNames(typ: Type, position: string): string[] {
  const [tagField] = unionTagFields(typ);
  const tags = typ.members!.map((member) =>
    tagField === undefined ? undefined : [...member.fields!.get(tagField)!.tags!][0]!,
  );
  const named = tags.every((tag) => tag !== undefined && IDENTIFIER.test(tag));
  return tags.map((tag, index) => nested(position, named ? tag! : `Member${index + 1}`));
}

/** Return the name of the record at `position`: its title, and its `$defs` key unnormalized. */
function recordName(position: string): string {
  return position || "Record";
}

/** Whether `typ` is a record with fields, whose schema is a `$ref` to its own definition. */
function isRecord(typ: Type): boolean {
  return (
    typ.kind === ValueKind.OBJECT &&
    typ.members === undefined &&
    typ.fields !== undefined &&
    typ.fields.size > 0
  );
}

/**
 * Return the object schema of the record `typ` at `position`.
 *
 * Each field is a property, required iff named in `required` and not nullable; any other
 * field also accepts null and defaults to it. A field holding a record carries no `title`,
 * since its definition has one.
 *
 * @param position The record's position name, which is its title and prefixes the records
 *   inside it; `""` is the schema root, titled `Record`.
 * @param closed Whether the record and the records inside it reject unknown fields.
 */
function recordSchema(typ: Type, defs: Defs, position: string, closed = false): JsonObject {
  const properties: JsonObject = {};
  const required: string[] = [];
  for (const [name, sub] of typ.fields ?? []) {
    let schema = schemaFor(sub, defs, nested(position, name), closed);
    if (typ.required?.has(name) && !sub.nullable) {
      required.push(name);
    } else {
      schema = { ...orNull(schema), default: null };
    }
    setField(properties, name, titled(schema, name, sub));
  }
  const schema: JsonObject = { properties, title: recordName(position), type: "object" };
  if (required.length > 0) schema.required = required;
  if (closed) schema.additionalProperties = false;
  return schema;
}

/**
 * Add the record `schema` at `position` to `defs` and return a `$ref` to it. An identical
 * definition that wants the same key is shared.
 */
function define(defs: Defs, position: string, schema: JsonObject): JsonObject {
  const key = recordName(position).replace(/[^A-Za-z0-9_-]/gu, "_");
  // Key order doesn't matter; the text sorts keys. An int and a float bound of equal value
  // differ here, which only costs a separate definition.
  const text = logJson(schema);
  let index = defs.findIndex((definition) => definition.key === key && definition.text === text);
  if (index < 0) index = defs.push({ key, schema, text, refs: [] }) - 1;
  // The index stands in for the key until `definitions` knows every clash; it also keeps the
  // text of records referring to different definitions apart.
  const ref: JsonObject = { $ref: `#/$defs/${index}` };
  defs[index]!.refs.push(ref);
  return ref;
}

/**
 * Return the `$defs` map of `defs`, pointing every `$ref` at its definition's final key.
 *
 * A key wanted by one definition is used as is; definitions sharing a key get `<key>__1`,
 * `<key>__2`, ... in order, skipping any key some definition wants or already got.
 */
function definitions(defs: Defs): JsonObject {
  const counts = new Map<string, number>();
  for (const { key } of defs) counts.set(key, (counts.get(key) ?? 0) + 1);
  const taken = new Set(counts.keys());
  const suffixes = new Map<string, number>();
  const $defs: JsonObject = {};
  for (const definition of defs) {
    const wanted = definition.key;
    let key = wanted;
    if (counts.get(wanted)! > 1) {
      let suffix = suffixes.get(wanted) ?? 0;
      do {
        suffix += 1;
        key = `${wanted}__${suffix}`;
      } while (taken.has(key));
      suffixes.set(wanted, suffix);
      taken.add(key);
    }
    for (const ref of definition.refs) ref.$ref = `#/$defs/${key}`;
    setField($defs, key, definition.schema);
  }
  return $defs;
}

/** Return the property schema of field `name` of type `sub`: `schema` with the field's title. */
function titled(schema: JsonObject, name: string, sub: Type): JsonObject {
  return isRecord(sub) ? schema : { ...schema, title: fieldTitle(name) };
}

/** Return a root schema wrapping `typ` as its one required property `field`. */
function wrapper(title: string, field: string, typ: Type, defs: Defs): JsonObject {
  const properties: JsonObject = {};
  setField(properties, field, titled(schemaFor(typ, defs, ""), field, typ));
  return { properties, required: [field], title, type: "object" };
}

/**
 * Return the JSON Schema of a value of `typ`, or `null` when the agent should stay a text
 * producer (an untagged `str`, nullable or not).
 *
 * A non-nullable record (`OBJECT` with `fields`) maps directly to an object schema titled
 * `Record`. A scalar, a union, a list, or a nullable record can't be a standalone schema, so it
 * is wrapped in a single required property: `items` for a list (`ListWrapper`), else `value`
 * (`ScalarWrapper`). Nested records are collected under `$defs`.
 *
 * @throws RangeError when `typ` holds a kind with no structured mapping (`file`, `None`) or a
 *   scalar with malformed bounds.
 */
export function typeToSchema(typ: Type): JsonObject | null {
  if (typ.kind === ValueKind.STRING && (typ.tags === undefined || typ.tags.size === 0)) {
    return null; // unconstrained text stays on the ordinary generation path
  }
  const defs: Defs = [];
  let schema: JsonObject;
  if (isBareRecord(typ)) {
    schema = recordSchema(typ, defs, "");
  } else if (isListKind(typ.kind)) {
    schema = wrapper("ListWrapper", "items", typ, defs);
  } else {
    schema = wrapper("ScalarWrapper", "value", typ, defs);
  }
  if (defs.length > 0) schema.$defs = definitions(defs);
  return sortKeys(schema);
}

/**
 * Return the JSON Schema of a tool's arguments: a closed object with one property per argument, in
 * order, required as `required` says. An argument's schema is its type's, as a structured reply's
 * field is, records inside closed; one left out of `required` is simply optional, so it doesn't
 * accept null unless its type does.
 *
 * @param options.file Returns the schema of a `file` slot; without it a file has no schema.
 * @throws RangeError when a type holds a kind with no structured mapping (`None`, or `file`
 *   without `options.file`) or a scalar with malformed bounds.
 */
export function argumentsSchema(
  args: readonly { readonly name: string; readonly type: Type; readonly required: boolean }[],
  options: { file?: () => JsonObject } = {},
): JsonObject {
  const defs: Defs = Object.assign([], { file: options.file });
  const properties: JsonObject = {};
  const required: string[] = [];
  for (const { name, type, required: needed } of args) {
    setField(properties, name, titled(schemaFor(type, defs, name, true), name, type));
    if (needed) required.push(name);
  }
  const schema: JsonObject = { additionalProperties: false, properties, type: "object" };
  if (required.length > 0) schema.required = required;
  if (defs.length > 0) schema.$defs = definitions(defs);
  return sortKeys(schema);
}

/**
 * Return a copy of `schema` with its keys in code-unit order at every level but a `properties`
 * map, which keeps its order. Entries are written with `setField`, so a `__proto__` name stays
 * data.
 */
function sortKeys(schema: JsonObject): JsonObject {
  const sorted: JsonObject = {};
  for (const key of Object.keys(schema).sort(compareCodeUnits)) {
    const value = schema[key]!;
    if (key === "properties") {
      setField(sorted, key, sortSchemas(value as JsonObject, Object.keys(value as JsonObject)));
    } else if (key === "$defs") {
      // Its keys are names, not keywords: a definition named `properties` is a schema.
      const names = Object.keys(value as JsonObject).sort(compareCodeUnits);
      setField(sorted, key, sortSchemas(value as JsonObject, names));
    } else {
      setField(sorted, key, sortValue(value));
    }
  }
  return sorted;
}

/** Return a copy of the map `schemas` (name to schema) with its `names` in order, each sorted. */
function sortSchemas(schemas: JsonObject, names: string[]): JsonObject {
  const sorted: JsonObject = {};
  for (const name of names) setField(sorted, name, sortKeys(schemas[name] as JsonObject));
  return sorted;
}

/** Return `value` with every schema inside it key-sorted by `sortKeys`. */
function sortValue(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map(sortValue);
  if (typeof value === "object" && value !== null) return sortKeys(value);
  return value;
}

// --------------------------------------------------------------------------------------- //
// Generation: the structured call, its corrections and the reply check
// --------------------------------------------------------------------------------------- //

/**
 * A structured reply was still invalid once the `retries:` corrections were spent. The message is
 * the last error's, and that error is the `cause`.
 */
export class OutputInvalidError extends Error {
  override name = "OutputInvalidError";
  /**
   * Where inside the output the last error is, relative to the output contract (`[]` is its root);
   * `null` when the error isn't the value check's or has no place in the contract.
   */
  readonly path: ValuePath | null;

  constructor(message: string, options: { cause: unknown; path: ValuePath | null }) {
    super(message, { cause: options.cause });
    this.path = options.path === null ? null : Object.freeze([...options.path]);
  }
}

/**
 * The model's reply was cut off at the output token limit: an answer with no runnable call, or the
 * last invalid structured reply. The message names the setting that raises the limit when the
 * model's route takes one (`outputLimitSetting`).
 */
export class OutputTruncatedError extends Error {
  override name = "OutputTruncatedError";

  constructor(model: ChatModel, options: { cause?: unknown } = {}) {
    const setting = outputLimitSetting(model);
    const raise = setting === null ? "" : `; raise the limit in the agent's llm_config (${setting})`;
    super(`the reply was cut off at the output token limit before it finished${raise}`, options);
  }
}

/**
 * Return the `llm_config` setting that raises `model`'s output token limit, or `null` when its
 * route takes none: the ChatGPT subscription refuses it, and Azure or a Chat Completions vendor
 * sends a call to the Responses API with an empty block.
 */
export function outputLimitSetting(model: ChatModel): string | null {
  const { provider, protocol, subscription } = structuredTarget(model);
  if (subscription) return null;
  if (provider === "openai") return "openai.max_output_tokens";
  if (provider === "anthropic") return "anthropic.max_tokens";
  if (provider === "google") return "google.generationConfig.maxOutputTokens";
  if (provider === "ollama") return "ollama.options.num_predict";
  return protocol === RESPONSES_PROTOCOL ? null : `${provider}.max_tokens`;
}

/**
 * A reply's value failed the value check; its `path` is relative to the output type. Distinct from
 * the nesting check's `TypeCheckError`, so `outputPath` locates only value-check errors.
 */
class ReplyCheckError extends TypeCheckError {}

/** Return a user message holding `text`. */
export function userMessage(text: string): Message {
  return new Message({ role: "user", parts: [new TextPart(text)] });
}

/**
 * Return the messages an invalid structured `reply` adds before the next call: the reply, then
 * `correction`, as the error result of each of its tool calls (a provider refuses a call left
 * unanswered) or, with none, as a user message. An empty reply adds only the correction.
 */
function correctionTurns(reply: Message, correction: string): Message[] {
  const calls = reply.parts.filter((part): part is ToolCallPart => part instanceof ToolCallPart);
  if (calls.length === 0) return [...(reply.parts.length > 0 ? [reply] : []), userMessage(correction)];
  const results = calls.map(
    (call) => new ToolResultPart({ callId: call.id, name: call.name, content: correction, isError: true }),
  );
  return [reply, ...results.map((part) => new Message({ role: "tool", parts: [part] }))];
}

/**
 * The conversation one structured generation of `typ` sends: `generateStructured` runs it and
 * `rebuildStructuredRequests` rebuilds it, so the rebuilt requests' digests match the ones sent.
 */
interface StructuredConversation {
  /** Whether the schema goes in the prompt (`plan.instruction()` as a user message). */
  readonly prompted: boolean;
  /** The purpose each call records: `structured_fallback` for the prompt strategy, else `structured_native`. */
  readonly purpose: "structured_fallback" | "structured_native";
  /** Return the next call's request. */
  request(): Request;
  /**
   * Return the reply's checked value (`checkReply`), or, for a reply holding no valid answer or
   * failing the check, its error, after adding the reply and the correction naming the error to
   * the conversation (`correctionTurns`).
   *
   * @throws Any other error parsing or checking the reply, unchanged.
   */
  check(response: Response): { value: Value } | { invalid: StructuredOutputError | TypeCheckError };
}

/**
 * Start the structured conversation (`StructuredConversation`) for `typ` with the model `target`
 * describes after `messages`: the schema is sent the way `planStructured` picks for it, and the
 * prompt strategy appends its instruction as a user message. An invalid reply is kept: the next
 * request has the earlier messages, the reply and the correction.
 */
function structuredConversation(
  target: StructuredTarget,
  messages: readonly Message[],
  typ: Type,
): StructuredConversation {
  const plan = planStructured(target, typeToSchema(typ)!);
  const prompted = plan.strategy === "prompt";
  let conversation = [...messages, ...(prompted ? [userMessage(plan.instruction())] : [])];
  return {
    prompted,
    purpose: prompted ? "structured_fallback" : "structured_native",
    request: () => plan.apply(new Request({ messages: conversation })),
    check(response) {
      try {
        return { value: checkReply(plan.parse(response), typ) };
      } catch (error) {
        if (!(error instanceof StructuredOutputError || error instanceof TypeCheckError)) throw error;
        conversation = [...conversation, ...correctionTurns(response.message, plan.correction(error.message))];
        return { invalid: error };
      }
    },
  };
}

/**
 * Generate a value of `typ` with `model`, correcting an invalid reply up to `retries` times.
 *
 * The schema is sent the way `planStructured` picks for the model; the prompt strategy appends its
 * instruction as a user message. Each call goes through `callModel` with purpose
 * `structured_fallback` for the prompt strategy, else `structured_native`. A reply
 * holding no valid answer (`StructuredOutputError`) or failing `checkReply` stays in the
 * conversation: the next call gets the earlier messages, the reply and a correction naming the
 * error (`correctionTurns`).
 *
 * @param messages The conversation so far; not changed.
 * @param typ The declared output type; `typeToSchema` must give it a schema.
 * @param options `retries` defaults to `YIAN_AGENT_RETRIES`; `live` gets the call events;
 *   `signal` stops the run before each call and wins over the reply of a call it stopped during;
 *   `interrupt` is the host's interrupt signal, which cuts a call as `callModel` does and, once
 *   replay is over, ends the calls before the next one starts, as an honor step an earlier start
 *   recorded in `steps` does; `retry` is each call's retry settings; with `steps`, each call is
 *   written as a `model_call` step (`callModel`) with its request's digest (`RequestDigest`).
 * @returns The checked value, unwrapped.
 * @throws OutputInvalidError once `retries + 1` replies were invalid; `OutputTruncatedError` when
 *   the last of them was cut off at the token limit.
 * @throws ReplyInterrupted when a host interrupt cut a call, or was set or recorded honored before
 *   one (an empty reply).
 * @throws Whatever a model call throws (a provider error, a stop's reason), unchanged.
 */
export async function generateStructured(
  model: ChatModel,
  messages: readonly Message[],
  typ: Type,
  options: {
    retries?: number;
    live?: LiveSinks | null;
    signal?: AbortSignal;
    interrupt?: AbortSignal;
    retry?: RetrySettings;
    steps?: AgentSteps;
  } = {},
): Promise<Value> {
  const { live = null, signal, interrupt, retry, steps } = options;
  const retries = options.retries ?? current().agentRetries;
  const conversation = structuredConversation(structuredTarget(model), messages, typ);
  const digests = new RequestDigest();
  for (let call = 0; ; call++) {
    signal?.throwIfAborted();
    // No model call starts after an interrupt, or once replay passed an earlier start's honor; a
    // replaying call already happened.
    const interrupted = steps === undefined ? interrupt?.aborted === true : interruptRequested(interrupt, steps);
    if (interrupted) throw new ReplyInterrupted(new Message({ role: "assistant", parts: [] }));
    const request = conversation.request();
    const { response } = await callModel(live, model, request, {
      purpose: conversation.purpose,
      signal,
      interrupt,
      retry,
      // A structured call reads the steers already in `messages`.
      record: steps === undefined ? undefined : { steps, digest: digests.digest(request) },
    });
    // A stop that lands during the call wins over its reply.
    signal?.throwIfAborted();
    const checked = conversation.check(response);
    if ("value" in checked) return checked.value;
    if (call >= retries) {
      const error = checked.invalid;
      if (response.finishReason === "length") throw new OutputTruncatedError(model, { cause: error });
      throw new OutputInvalidError(error.message, { cause: error, path: outputPath(error, typ) });
    }
  }
}

/**
 * Rebuild each request `generateStructured(model, messages, typ)` sent from its recorded
 * `model_call` steps, in order: an invalid reply adds itself and the correction the next request
 * carries.
 *
 * @param target What the model reads structured output with: `structuredTarget(model)`.
 * @param steps The structured calls' `model_call` steps.
 * @returns Each step's rebuilt request and whether the step recorded its purpose and digest, index
 *   for index; and whether every step did.
 */
export function rebuildStructuredRequests(
  target: StructuredTarget,
  messages: readonly Message[],
  typ: Type,
  steps: readonly ValueRecord[],
): { requests: RebuiltRequest[]; digestOk: boolean } {
  const conversation = structuredConversation(target, messages, typ);
  const { purpose } = conversation;
  const requests: RebuiltRequest[] = [];
  const digests = new RequestDigest();
  for (const step of steps) {
    const request = conversation.request();
    const digest = digests.digest(request);
    requests.push({ request, digestOk: step["purpose"] === purpose && step["request_sha256"] === digest });
    // A cut reply was never output, so the next request carries no correction for it.
    if (Object.hasOwn(step, "error") || step["finish"] === "interrupted") continue;
    conversation.check(recordedResponse(step));
  }
  return { requests, digestOk: requests.every((each) => each.digestOk) };
}

/** Whether `typ` is a non-nullable record, whose schema is not wrapped. */
function isBareRecord(typ: Type): boolean {
  return isRecord(typ) && !typ.nullable;
}

/**
 * Return the value the parsed structured reply `data` carries for `typ`, checked and in the shape
 * downstream nodes read.
 *
 * A bare record (`isBareRecord`) is `data` itself; any other type is `data`'s wrapper field
 * (`items` for a list, else `value`). The value must not nest past `YIAN_MAX_VALUE_NESTING`; it is
 * then normalized to the declared type's shape (`normalize`) and checked with
 * `buildValueAs`.
 *
 * @throws TypeCheckError reading `structured output[ at <path>]: <reason>`, `path` inside the
 *   value; a missing wrapper field is refused at the root.
 */
export function checkReply(data: JsonObject, typ: Type): Value {
  let value: Value = data;
  if (!isBareRecord(typ)) {
    const field = isListKind(typ.kind) ? "items" : "value";
    if (!Object.hasOwn(data, field)) {
      throw new ReplyCheckError(`structured output: record missing required fields: ["${field}"]`);
    }
    value = data[field]!;
  }
  rejectDeepNesting(value, "structured output");
  try {
    return buildValueAs(typ, normalize(value, typ)).value;
  } catch (error) {
    if (!(error instanceof TypeCheckError)) throw error;
    const at = error.path.length > 0 ? ` at ${renderValuePath(error.path)}` : "";
    throw new ReplyCheckError(`structured output${at}: ${error.message}`, { path: error.path });
  }
}

/**
 * Return `value` in the shape of `typ`, for `buildValueAs` to check.
 *
 * A record is rebuilt in its declared field order: an absent nullable field becomes `null`, and
 * an unknown field is dropped from an open record but kept in a closed one, so the check refuses
 * it. Union members and everything inside them are closed; a tagged union reads the member its tag
 * names, an untagged one the first member whose normalized value passes the check. An `int`
 * slot reads a float with no fraction, within `Number.MAX_SAFE_INTEGER`, as that int. `Any`, a
 * field-less `object`, a flat list and a value of the wrong shape are kept as given.
 */
function normalize(value: Value, typ: Type, closed = false): Value {
  if (typ.members !== undefined) return isValueRecord(value) ? normalizeUnion(value, typ) : value;
  if (isRecord(typ)) {
    if (!isValueRecord(value)) return value;
    const fields = typ.fields!;
    const record: ValueRecord = {};
    for (const [name, field] of fields) {
      if (Object.hasOwn(value, name)) {
        setField(record, name, normalize(value[name]!, field, closed));
      } else if (field.nullable) {
        // A field that is only not required stays absent: `null` would break its type.
        setField(record, name, null);
      }
    }
    if (closed) {
      for (const name of Object.keys(value)) if (!fields.has(name)) setField(record, name, value[name]!);
    }
    return record;
  }
  if (isListKind(typ.kind) && typ.element !== undefined && Array.isArray(value)) {
    return value.map((item) => normalize(item, typ.element!, closed));
  }
  // The JSON Schema `integer` the model was sent admits 2.0, which the reply's JSON reads as a float.
  if (typ.kind === ValueKind.INTEGER && typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
  return value;
}

/** `normalize` for a record `value` of the union `typ`; `value` itself when no member fits. */
function normalizeUnion(value: ValueRecord, typ: Type): Value {
  const members = typ.members!;
  const [tagField] = unionTagFields(typ);
  if (tagField !== undefined) {
    const member = unionMemberForTag(typ, value[tagField], tagField);
    return member === null ? value : normalize(value, member, true);
  }
  for (const member of members) {
    const normalized = normalize(value, member, true);
    try {
      buildValueAs(member, normalized);
    } catch (error) {
      if (error instanceof TypeCheckError) continue;
      throw error;
    }
    return normalized;
  }
  return value;
}

/**
 * Return where inside the output of `typ` the generation error `error` is, relative to the output
 * contract.
 *
 * Only the value check's errors have a place: the error's path when it is a contract path, else
 * its parent when that is one (in practice an unknown field of a closed union member, which
 * belongs to the record refusing it), else `null`.
 */
function outputPath(error: Error, typ: Type): ValuePath | null {
  if (!(error instanceof ReplyCheckError)) return null;
  const path = error.path;
  if (isContractPath(path, typ)) return path;
  const parent = path.slice(0, -1);
  return path.length > 0 && isContractPath(parent, typ) ? parent : null;
}

/**
 * Whether `path` names a position of the output contract of `typ`: declared record fields,
 * non-negative list indices, through any union member.
 */
export function isContractPath(path: ValuePath, typ: Type): boolean {
  if (path.length === 0) return true;
  if (typ.members !== undefined) return typ.members.some((member) => isContractPath(path, member));
  const [head, ...tail] = path;
  if (isRecord(typ)) {
    const field = typeof head === "string" ? typ.fields!.get(head) : undefined;
    return field !== undefined && isContractPath(tail, field);
  }
  if (isListKind(typ.kind)) {
    if (typeof head !== "number" || !Number.isInteger(head) || head < 0) return false;
    return typ.element === undefined ? tail.length === 0 : isContractPath(tail, typ.element);
  }
  return false;
}

// --------------------------------------------------------------------------------------- //
// Field titles: title case, `_` to a space, then trimmed
// --------------------------------------------------------------------------------------- //

const CASED = /\p{Cased}/u;

// The titlecase letters (`\p{Lt}`), keyed by their lowercase form: a digraph or a Greek letter
// with ypogegrammeni title-cases to one of these, not to its uppercase.
const TITLE_LETTERS: ReadonlyMap<string, string> = new Map(
  [..."ǅǈǋǲᾈᾉᾊᾋᾌᾍᾎᾏᾘᾙᾚᾛᾜᾝᾞᾟᾨᾩᾪᾫᾬᾭᾮᾯᾼῌῼ"].map((letter) => [letter.toLowerCase(), letter]),
);

// Georgian Mkhedruli letters are their own title case, though they upper-case to Mtavruli.
const GEORGIAN_LOWER = /^[\u10D0-\u10FA\u10FD-\u10FF]$/u;

// Unicode whitespace: the characters this strips from both ends of a title.
const STRIP_SPACE =
  "\\t-\\r\\x1c-\\x20\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const STRIP_RE = new RegExp(`^[${STRIP_SPACE}]+|[${STRIP_SPACE}]+$`, "gu");

/**
 * Return the title of field `name`: title case (a cased letter after an uncased character goes
 * to title case, every other cased letter to lower case), then `_` to a space, then trimmed.
 * Example: `lesson_id` gives `Lesson Id`, `_x` gives `X`.
 */
function fieldTitle(name: string): string {
  let title = "";
  let previousCased = false;
  let index = 0;
  for (const ch of name) {
    title += previousCased ? lowerCase(ch, name, index) : titleCase(ch);
    previousCased = CASED.test(ch);
    index += ch.length;
  }
  return title.replaceAll("_", " ").replace(STRIP_RE, "");
}

/** Return the full title case of the character `ch`, which may be more than one character. */
function titleCase(ch: string): string {
  const letter = TITLE_LETTERS.get(ch.toLowerCase());
  if (letter !== undefined) return letter;
  if (GEORGIAN_LOWER.test(ch)) return ch;
  const upper = ch.toUpperCase();
  // A Greek letter with ypogegrammeni keeps it in title case; uppercase spells it as Ι.
  if (ch !== "\u0345" && ch.normalize("NFD").endsWith("\u0345")) {
    return `${upper.slice(0, -1)}\u0345`;
  }
  // A multi-character uppercase (`ß` -> `SS`, `ŉ` -> `ʼN`) stays upper only up to its first
  // cased character.
  const parts = /^(\P{Cased}*\p{Cased})(.*)$/su.exec(upper);
  return parts === null ? upper : parts[1]! + parts[2]!.toLowerCase();
}

/** Return the full lower case of `ch` at `index` of `text`, with the final-sigma rule. */
function lowerCase(ch: string, text: string, index: number): string {
  if (ch !== "Σ") return ch.toLowerCase();
  // Skip case-ignorable characters on both sides, then ask whether a cased one precedes and
  // none follows.
  const before = text.slice(0, index).replace(/\p{Case_Ignorable}*$/u, "");
  const after = text.slice(index + 1).replace(/^\p{Case_Ignorable}*/u, "");
  return /\p{Cased}$/u.test(before) && !/^\p{Cased}/u.test(after) ? "ς" : "σ";
}
