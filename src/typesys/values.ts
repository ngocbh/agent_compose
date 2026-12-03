/**
 * The typed value system: yian's values, their typed carriers and wire form, the write
 * boundary that checks a value against a declared type, host value intake, and the type
 * vocabulary those checks use.
 *
 * A value is plain JS data (`Value`): `null`, a `boolean`, a `bigint` int, a `number` float, a
 * `string`, a `FileRef`, an array or a plain record. A `TypedValue` pairs a value with its
 * storage kind; the kind tag keeps an int an int and a float a float through the run log's
 * JSON, so the log can rebuild the same pool on replay. The write boundary wraps a value in
 * its natural kind or checks it against a declared `Type`; host intake reads a value a host
 * hands in (a tool or CODE result, an input) into a fresh yian value. Messages show a value
 * with `valueRepr`, cut to the shown-value cap; write-check and decode messages spell a float
 * with its fraction digit (`2.0`), so it reads apart from an int.
 *
 * `ValueKind` is the closed set of storage tags, and `Type` the resolved structure of a
 * declared type (records, `Literal` tags, typed lists, numeric ranges and unions), with its
 * canonical labels, union member order and overlap check.
 */

import { types } from "node:util";

import { current } from "../defaults.ts";
import { compareCodeUnits, reprText } from "../diagnostics.ts";
import { EmptyFieldNameError, YianRangeError, YianTypeError } from "./errors.ts";
import { freezeParsed, type JsonObject, logJson, parseJson } from "./json.ts";
import type { Recall, RecordedMemoryTool } from "./memory.ts";
import { parseDate, parseDatetime } from "./temporal.ts";

/**
 * A value violates a declared type at one source-neutral structural path.
 *
 * `path` is relative to the checked type: strings name record fields and numbers are
 * actual list indices. Type-language errors and root mismatches use the empty path.
 */
export class TypeCheckError extends YianRangeError {
  override name = "TypeCheckError";
  /** The frozen record-field/list-index path to the rejected value. */
  readonly path: ValuePath;

  constructor(message?: string, options: ErrorOptions & { path?: ValuePath } = {}) {
    super(message, options);
    this.path = Object.freeze([...(options.path ?? [])]);
  }
}

/** A record-field/list-index path to a value, as `TypeCheckError.path` holds it. */
type ValuePath = readonly (string | number)[];

/** Return `text` with each lone surrogate replaced by `?`, so it can be written as JSON. */
export function jsonSafeText(text: string): string {
  return text.replace(/\p{Cs}/gu, "?");
}

/** The number of code points in `text`: a surrogate pair counts as one, a lone surrogate as one. */
export function codePointCount(text: string): number {
  let count = 0;
  for (let index = 0; index < text.length; index += text.codePointAt(index)! > 0xffff ? 2 : 1) count++;
  return count;
}

/**
 * Cut text to `YIAN_MAX_SHOWN_VALUE_CHARS` (200 by default) for a message, counting code points.
 *
 * Returns `text` when it fits; else its first cap - 1 code points and `…`. A surrogate pair
 * is never split.
 *
 * Example: `shownText("x".repeat(500))` gives 199 x's then `…`.
 */
export function shownText(text: string): string {
  const cap = current().maxShownValueChars;
  // A string has at least as many code units as code points.
  if (text.length <= cap) return text;
  let index = 0;
  let cut = 0;
  for (let count = 0; count < cap; count++) {
    if (index >= text.length) return text;
    if (count === cap - 1) cut = index;
    index += text.codePointAt(index)! > 0xffff ? 2 : 1;
  }
  return index >= text.length ? text : text.slice(0, cut) + "…";
}

/**
 * Cut text to its first `cap` code points, followed by `… (N more characters)` naming how many
 * code points the cut left out.
 *
 * Returns `text` when it fits. A surrogate pair is never split.
 *
 * Example: `cutText("abcdef", 4)` gives `abcd… (2 more characters)`.
 */
export function cutText(text: string, cap: number): string {
  // A string has at least as many code units as code points.
  if (text.length <= cap) return text;
  let index = 0;
  for (let count = 0; count < cap && index < text.length; count++) {
    index += text.codePointAt(index)! > 0xffff ? 2 : 1;
  }
  let dropped = 0;
  for (let rest = index; rest < text.length; rest += text.codePointAt(rest)! > 0xffff ? 2 : 1) dropped++;
  return dropped === 0 ? text : `${text.slice(0, index)}… (${dropped} more characters)`;
}

/**
 * Return `names` JSON-quoted in a compact JSON list for a message, the list's text cut by
 * `shownText`. A cut list is followed by how many names it doesn't show in full.
 *
 * Example: `shownNames(["a", "b"])` gives `["a","b"]`, and the 5000 names `f0` to `f4999` give
 * `["f0","f1",…,"f34"…] (4965 more)`.
 */
export function shownNames(names: readonly string[]): string {
  const quoted = names.map((name) => JSON.stringify(name));
  const joined = quoted.join(",");
  const shown = shownText(joined);
  if (shown === joined) return `[${joined}]`;
  // The cut keeps the code units before its one-unit `…`.
  const kept = shown.length - 1;
  let whole = 0;
  for (let end = -1; whole < quoted.length; whole++) {
    end += quoted[whole]!.length + 1;
    if (end > kept) break;
  }
  return `[${shown}] (${quoted.length - whole} more)`;
}

/**
 * Return a value's text form for a message, cut to the shown-value cap (see `shownText`).
 *
 * The text form is compact JSON with JS number spelling: `true`, `null`, `2.5`, `2` for the
 * float 2, `Infinity`, an int's digits, text JSON-quoted, a `FileRef` as its mapping
 * `{"uri":…,"mime":…,"name":…}`, an `InboxRef` as `{"inbox":…}`, a `MemoryRef` as
 * `<memory identity>`, records in JS property order. A part that isn't a yian value (a `Date`, a
 * `Map`, a class instance, a symbol, a function, `undefined`) shows as `<Name object>`, and an int
 * the runtime can't stringify as `<int too large to display>`.
 * The value never makes it throw: when a getter or proxy trap throws, the whole value shows as
 * `<Name object>`. The writer stops once it has more than the cap can show, so a long list,
 * a deep value or a cyclic one costs time bounded by the cap.
 *
 * @throws DefaultsError when a `YIAN_*` variable holds a value its entry does not accept.
 */
export function valueRepr(value: unknown): string {
  return shownForm(value, String);
}

/**
 * Return a value's text form for a message as `valueRepr` does, but with every float spelled
 * by `floatText` (`2.0` for the float 2), so an int and a float with the same digits read
 * apart. Write-check and wire-decode messages show the value they refuse this way.
 *
 * @throws DefaultsError when a `YIAN_*` variable holds a value its entry does not accept.
 */
function floatSpelledRepr(value: unknown): string {
  return shownForm(value, floatText);
}

/** Return `valueRepr`'s cut text form of `value`, spelling each float with `spellFloat`. */
function shownForm(value: unknown, spellFloat: (x: number) => string): string {
  // Read before the `try`, so a bad `YIAN_*` value is thrown, not turned into a placeholder.
  const cap = current().maxShownValueChars;
  let text: string;
  try {
    text = textForm(value, 2 * cap + 2, spellFloat);
  } catch {
    // A getter or proxy trap is user code; a broken one must not crash the message.
    try {
      return `<${jsTypeName(value)} object>`;
    } catch {
      return "<object object>";
    }
  }
  return shownText(text);
}

/** An open container while writing: its keys (`null` for an array) and the next index. */
interface TextCursor {
  readonly container: object;
  readonly keys: readonly string[] | null;
  index: number;
}

/**
 * Return the text form of `root` (see `valueRepr`), spelling each float with `spellFloat` and
 * stopping once it holds at least `budget` code units. The walk uses an explicit stack and
 * reads an array's items as it writes them.
 */
function textForm(root: unknown, budget: number, spellFloat: (x: number) => string): string {
  let out = "";
  const stack: ({ value: unknown } | TextCursor)[] = [{ value: root }];
  while (stack.length > 0 && out.length < budget) {
    const step = stack[stack.length - 1]!;
    if ("container" in step) {
      const size =
        step.keys === null ? (step.container as readonly unknown[]).length : step.keys.length;
      if (step.index === size) {
        stack.pop();
        out += step.keys === null ? "]" : "}";
        continue;
      }
      const index = step.index++;
      if (index > 0) out += ",";
      if (step.keys === null) {
        stack.push({ value: (step.container as readonly unknown[])[index] });
      } else {
        const key = step.keys[index]!;
        out += quoteHead(key, budget) + ":";
        stack.push({ value: (step.container as { readonly [key: string]: unknown })[key] });
      }
      continue;
    }
    stack.pop();
    const value = step.value;
    if (value === null || typeof value === "boolean") {
      out += String(value);
    } else if (typeof value === "number") {
      out += spellFloat(value);
    } else if (typeof value === "bigint") {
      out += bigintText(value);
    } else if (typeof value === "string") {
      out += quoteHead(value, budget);
    } else if (MemoryRef.isMemoryRef(value)) {
      out += `<memory ${quoteHead(value.identity, budget).slice(1, -1)}>`;
    } else if (FileRef.isFileRef(value) || InboxRef.isInboxRef(value)) {
      out += "{";
      const keys = FileRef.isFileRef(value) ? FILE_FIELDS : INBOX_FIELDS;
      stack.push({ container: value, keys, index: 0 });
    } else if (isList(value)) {
      out += "[";
      stack.push({ container: value, keys: null, index: 0 });
    } else if (isRecord(value)) {
      out += "{";
      stack.push({ container: value, keys: Object.keys(value), index: 0 });
    } else {
      out += `<${jsTypeName(value)} object>`;
    }
  }
  return out;
}

/** Return `text` JSON-quoted, quoting only its first `budget` code units when it is longer. */
function quoteHead(text: string, budget: number): string {
  // The rendering is cut far before `budget` code units, so the rest can't show.
  return JSON.stringify(text.length > budget ? text.slice(0, budget) : text);
}

/** Return an int's digits, or a placeholder when the runtime can't stringify it. */
function bigintText(value: bigint): string {
  try {
    return value.toString();
  } catch (error) {
    // JavaScriptCore reports a bigint too large to stringify as a RangeError.
    if (error instanceof RangeError) return "<int too large to display>";
    throw error;
  }
}

/**
 * Name a JS value's type for a message: the name of its prototype's own `constructor`
 * (`Date`, `Map`, `Foo`; not `value.constructor`, which the value can fake), else its
 * `typeof` (`symbol`, `function`, `undefined`), else `object`. A `Proxy` names `Proxy`, and a
 * prototype or constructor that is a `Proxy` names `object`, so naming a value runs none of
 * its traps.
 */
export function jsTypeName(value: unknown): string {
  if (types.isProxy(value)) return "Proxy";
  if (typeof value !== "object" || value === null) return typeof value;
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto === null || types.isProxy(proto)) return "object";
  const constructor: unknown = Object.getOwnPropertyDescriptor(proto, "constructor")?.value;
  if (typeof constructor !== "function" || types.isProxy(constructor)) return "object";
  const name: unknown = Object.getOwnPropertyDescriptor(constructor, "name")?.value;
  return typeof name === "string" && name !== "" ? name : "object";
}

// The writers below give a yian value's whole text, for a template or builtin to embed. They
// are separate from `textForm`, which writes any JS value for a message and stops at the cap.

/**
 * Return a value's text form: text as itself, anything else as `writeAsJson`'s compact JSON.
 *
 * @throws TypeError as `writeAsJson` does.
 */
export function writeAsText(value: Value): string {
  return typeof value === "string" ? value : writeAsJson(value);
}

/**
 * Return a value as JSON text, compact or indented by `indent`.
 *
 * With no `indent` the JSON is compact (`,` and `:`, no spaces). With an int `indent` of 0 or
 * more, each item sits on its own line indented by `indent` spaces per level, items end with
 * `,`, and a key is followed by `": "`; an empty list or record is `[]` or `{}`. Text is
 * JSON-quoted with non-ASCII kept, an int is its digits, a float its JS spelling (`1` for the
 * float 1, bare `Infinity`), a `FileRef` its mapping `{"uri", "mime", "name"}`, an
 * `InboxRef` its mapping `{"inbox"}`, and a `MemoryRef` its mapping `{"memory"}`; records keep JS
 * property order.
 *
 * @throws TypeError `integer is too large for this runtime` when the runtime can't stringify an
 *   int, or `text is too long for this runtime` when the text passes the engine's string limit.
 */
export function writeAsJson(value: Value, indent: number | null = null): string {
  try {
    return jsonText(value, indent, 0);
  } catch (error) {
    // Bun and Node word an over-long string differently; both throw a RangeError.
    if (error instanceof RangeError) throw new YianTypeError("text is too long for this runtime");
    throw error;
  }
}

/** Write `value` at nesting `level` (see `writeAsJson`). */
function jsonText(value: Value, indent: number | null, level: number): string {
  if (value === null || typeof value === "boolean" || typeof value === "number") return String(value);
  if (typeof value === "bigint") {
    try {
      return value.toString();
    } catch (error) {
      // JavaScriptCore reports a bigint too large to stringify as a RangeError.
      if (error instanceof RangeError) throw new YianTypeError("integer is too large for this runtime");
      throw error;
    }
  }
  if (typeof value === "string") return JSON.stringify(value);
  if (MemoryRef.isMemoryRef(value)) return jsonText(memoryForm(value), indent, level);
  const [open, close] = Array.isArray(value) ? (["[", "]"] as const) : (["{", "}"] as const);
  let items: string[];
  if (Array.isArray(value)) {
    items = value.map((item) => jsonText(item, indent, level + 1));
  } else {
    const record = value as ValueRecord;
    const keys = FileRef.isFileRef(value)
      ? FILE_FIELDS
      : InboxRef.isInboxRef(value)
        ? INBOX_FIELDS
        : Object.keys(record);
    const colon = indent === null ? ":" : ": ";
    items = keys.map((key) => JSON.stringify(key) + colon + jsonText(record[key] as Value, indent, level + 1));
  }
  if (items.length === 0) return open + close;
  if (indent === null) return open + items.join(",") + close;
  const inner = "\n" + " ".repeat(indent * (level + 1));
  return open + inner + items.join("," + inner) + "\n" + " ".repeat(indent * level) + close;
}

/**
 * Return how many characters (code points) `writeAsJson(value, indent)` writes, without writing
 * them, so a caller can refuse a text too long to build. A part the value holds more than once
 * is counted once per nesting level it sits at, so a value that shares its parts is counted in
 * time linear in its distinct parts, however long its text.
 */
export function writtenJsonChars(value: Value, indent: number | null = null): number {
  return jsonChars(value, indent, 0, new Map());
}

/** Count `value` at nesting `level` as `jsonText` writes it; `seen` holds each container's count by level. */
function jsonChars(value: Value, indent: number | null, level: number, seen: Map<object, Map<number, number>>): number {
  if (value === null || typeof value === "boolean" || typeof value === "number") return String(value).length;
  if (typeof value === "bigint") return value.toString().length;
  if (typeof value === "string") return quotedChars(value);
  if (MemoryRef.isMemoryRef(value)) return jsonChars(memoryForm(value), indent, level, seen);
  // A compact text doesn't depend on the level.
  const at = indent === null ? 0 : level;
  const known = seen.get(value)?.get(at);
  if (known !== undefined) return known;
  let total = 0;
  let count: number;
  if (Array.isArray(value)) {
    for (const item of value) total += jsonChars(item, indent, level + 1, seen);
    count = value.length;
  } else {
    const record = value as ValueRecord;
    const keys = FileRef.isFileRef(value)
      ? FILE_FIELDS
      : InboxRef.isInboxRef(value)
        ? INBOX_FIELDS
        : Object.keys(record);
    const colon = indent === null ? 1 : 2;
    for (const key of keys) total += quotedChars(key) + colon + jsonChars(record[key] as Value, indent, level + 1, seen);
    count = keys.length;
  }
  // The brackets and the commas, and with an indent each item's line and the closing line.
  let chars = count === 0 ? 2 : 2 + total + (count - 1);
  if (count > 0 && indent !== null) chars += count * (1 + indent * (level + 1)) + 1 + indent * level;
  if (!seen.has(value)) seen.set(value, new Map());
  seen.get(value)!.set(at, chars);
  return chars;
}

/** Count the characters `JSON.stringify(text)` writes: the quotes, two for a short escape, six for `\u` ones. */
function quotedChars(text: string): number {
  let chars = 2;
  for (let index = 0; index < text.length; index++) {
    const unit = text.charCodeAt(index);
    if (unit === 0x22 || unit === 0x5c || unit === 0x08 || unit === 0x09 || unit === 0x0a || unit === 0x0c || unit === 0x0d) {
      chars += 2;
    } else if (unit < 0x20) {
      chars += 6;
    } else if (unit >= 0xd800 && unit <= 0xdbff && (text.charCodeAt(index + 1) & 0xfc00) === 0xdc00) {
      // A surrogate pair is one character.
      chars += 1;
      index += 1;
    } else {
      // A lone surrogate is escaped as `\uXXXX`.
      chars += unit >= 0xd800 && unit <= 0xdfff ? 6 : 1;
    }
  }
  return chars;
}

/**
 * Render a value path as `a[1].b`, quoting a key that isn't an identifier as `["my key"]`.
 *
 * Each key is cut with `shownText`, and a rendering longer than four times the shown-value
 * cap keeps its start and end around `…` (counting code points).
 */
export function renderValuePath(path: readonly (string | number)[]): string {
  const parts: string[] = [];
  for (const segment of path) {
    if (typeof segment === "number") {
      parts.push(`[${segment}]`);
    } else if (IDENTIFIER.test(segment)) {
      const shown = shownText(segment);
      parts.push(parts.length > 0 ? `.${shown}` : shown);
    } else {
      parts.push(`[${shownText(JSON.stringify(segment))}]`);
    }
  }
  const text = parts.join("");
  const limit = 4 * current().maxShownValueChars;
  if (text.length <= limit) return text;
  const points = Array.from(text);
  if (points.length <= limit) return text;
  const head = Math.floor(limit / 2);
  const tail = points.slice(points.length - (limit - head - 1));
  return points.slice(0, head).join("") + "…" + tail.join("");
}

/**
 * Throw if a value nests deeper than `YIAN_MAX_VALUE_NESTING` levels (100 by default).
 *
 * Each array, record, `FileRef` and `InboxRef` is one level; a `TypedValue` is unwrapped and
 * adds none.
 * The walk is depth first and in order. A container already on the current path is skipped;
 * the codecs refuse cycles.
 *
 * @param value The value to check.
 * @param where Names the boundary for the message, e.g. `"output"`.
 * @param options.enclosingLevels Levels counted around the value (default 0); -1 lets the
 *   value itself go one level over, as for a START's input record.
 * @param options.limit The limit, such as the one a run recorded (default
 *   `current().maxValueNesting`).
 * @throws TypeCheckError at the first container past the limit, reading `<where>[ at <path>]:
 *   value nests deeper than <limit> levels, the limit for a yian value (each record and list
 *   is a level)`.
 */
export function rejectDeepNesting(
  value: unknown,
  where: string,
  { enclosingLevels = 0, limit = current().maxValueNesting }: { enclosingLevels?: number; limit?: number } = {},
): void {
  if (1 + enclosingLevels > limit && isNestingLevel(unwrapTyped(value))) {
    throw tooDeep(where, [], limit);
  }
  for (const [stack, key, , descends] of walkNesting(value)) {
    if (descends && stack.length + 1 + enclosingLevels > limit) {
      throw tooDeep(where, [...framePath(stack), key], limit);
    }
  }
}

/**
 * Return the path of the first entry that refers back to a container enclosing it.
 *
 * Walks the containers `rejectDeepNesting` walks, depth first and in order, and unwraps a
 * `TypedValue`. A container repeated outside its own path does not count.
 *
 * Returns the entry's path from `value`, or `null` if no entry holds a container enclosing it.
 */
export function recursiveEntryPath(value: unknown): ValuePath | null {
  for (const [stack, key, child, descends] of walkNesting(value)) {
    if (!descends && isNestingLevel(child)) return [...framePath(stack), key];
  }
  return null;
}

/**
 * Throw if text in a value, or a record key, holds a lone surrogate. Root text is checked
 * itself; inside containers the walk is `walkNesting`'s, depth first and in order.
 *
 * @throws TypeCheckError `<where>[ at <path>]: text holding a lone surrogate is not a yian value`
 *   (a key: at its record's path, as `fromHost` reports it), with `path`.
 */
export function rejectLoneSurrogates(value: unknown, where: string): void {
  const root = unwrapTyped(value);
  if (typeof root === "string" && !root.isWellFormed()) {
    throw locatedError(where, [], LONE_SURROGATE_REASON);
  }
  for (const [stack, key, child] of walkNesting(value)) {
    if (typeof key === "string" && !key.isWellFormed()) {
      throw locatedError(where, framePath(stack), LONE_SURROGATE_REASON);
    }
    if (typeof child === "string" && !child.isWellFormed()) {
      throw locatedError(where, [...framePath(stack), key], LONE_SURROGATE_REASON);
    }
  }
}

/** An open container in the nesting walk. */
interface NestingFrame {
  readonly container: object;
  /** The keys of a record, `FileRef` or `InboxRef`, or `null` for an array, read up to its end. */
  readonly keys: readonly string[] | null;
  /** The container's key or index in its parent (`null` for the root). */
  readonly key: string | number | null;
  index: number;
}

/**
 * One entry of the nesting walk: the frames of the containers on the current path, root
 * first, with the entry's container last; the entry's key in that container; its value,
 * unwrapped; and whether the walk goes into the entry next.
 */
type NestingEntry = [
  stack: readonly NestingFrame[],
  key: string | number,
  child: unknown,
  descends: boolean,
];

/**
 * Yield each entry of a value's containers, depth first and in order.
 *
 * Unwraps a `TypedValue` wherever it sits. The walk goes into an entry that is an array,
 * record, `FileRef` or `InboxRef` not already on the path. A caller reads the stack before
 * resuming the walk, which changes it. A leaf yields nothing.
 */
function* walkNesting(value: unknown): Generator<NestingEntry> {
  const root = unwrapTyped(value);
  if (!isNestingLevel(root)) return;
  // An explicit stack, not recursion, so any depth works.
  const stack: NestingFrame[] = [nestingFrame(root, null)];
  const active = new Set<object>([root]);
  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!;
    const container = frame.container as Record<string | number, unknown>;
    const size = frame.keys === null ? (frame.container as unknown[]).length : frame.keys.length;
    if (frame.index >= size) {
      stack.pop();
      active.delete(frame.container);
      continue;
    }
    const index = frame.index++;
    const key = frame.keys === null ? index : frame.keys[index]!;
    const child = unwrapTyped(container[key]);
    const descends = isNestingLevel(child) && !active.has(child);
    yield [stack, key, child, descends];
    if (descends) {
      stack.push(nestingFrame(child, key));
      active.add(child);
    }
  }
}

/** Return the open frame of `container`, an array, record, `FileRef` or `InboxRef`, at `key`. */
function nestingFrame(container: object, key: string | number | null): NestingFrame {
  let keys: readonly string[] | null = null;
  if (FileRef.isFileRef(container)) keys = FILE_FIELDS;
  else if (InboxRef.isInboxRef(container)) keys = INBOX_FIELDS;
  else if (!isList(container)) keys = Object.keys(container);
  return { container, keys, key, index: 0 };
}

/** Return the path from the root to the last frame's container; each frame holds its key. */
function framePath(
  stack: readonly { readonly key: string | number | null }[],
): (string | number)[] {
  return stack.slice(1).map((frame) => frame.key!);
}

/** Whether `value` is a nesting level: an array, a record, a `FileRef` or an `InboxRef`. */
function isNestingLevel(value: unknown): value is object {
  return isList(value) || isRecord(value) || FileRef.isFileRef(value) || InboxRef.isInboxRef(value);
}

/** Return `value` with any `TypedValue` wrapping it removed. */
function unwrapTyped(value: unknown): unknown {
  while (value instanceof TypedValue) value = value.value;
  return value;
}

/** Build the error for a container past the nesting limit at `path`. */
function tooDeep(where: string, path: ValuePath, limit: number): TypeCheckError {
  return locatedError(
    where,
    path,
    `value nests deeper than ${limit} levels, ` +
      "the limit for a yian value (each record and list is a level)",
  );
}

/** Build the `TypeCheckError` reading `<where>[ at <path>]: <reason>`, with `path`. */
function locatedError(where: string, path: ValuePath, reason: string): TypeCheckError {
  const location = path.length > 0 ? `${where} at ${renderValuePath(path)}` : where;
  return new TypeCheckError(`${location}: ${reason}`, { path });
}

/** Why text or a record key holding a lone surrogate is not a yian value. */
const LONE_SURROGATE_REASON = "text holding a lone surrogate is not a yian value";

/**
 * Return why `value`, a part `fromHost` or `jsonPart` refuses, is not a yian value, in the one
 * wording both use: `undefined` (an array hole too) gets the hint to use null, NaN and text holding
 * a lone surrogate are named, and anything else (a `Date`, a `Map`, a class instance, a `Proxy`, a
 * symbol, a function) is named by its type.
 */
function notAValueReason(value: unknown): string {
  if (value === undefined) return "undefined is not a yian value; use null";
  return nonValueReason(value) ?? `${jsTypeName(value)} is not a yian value`;
}

/** An open array or record in host intake, with the fresh copy being filled. */
interface HostFrame {
  readonly source: Record<string | number, unknown>;
  /** The record's keys, or `null` for an array. */
  readonly keys: readonly string[] | null;
  /** The number of entries: the array's length or the record's key count, read once. */
  readonly size: number;
  /** The container's key or index in its parent (`null` for the root). */
  readonly key: string | number | null;
  readonly copy: Value[] | ValueRecord;
  index: number;
}

/**
 * Return a host value (a tool's result, a CODE body's return value) as a fresh yian value.
 *
 * `null`, a boolean, well-formed text, a `bigint`, a `FileRef`, an `InboxRef` and a `MemoryRef`
 * are taken as they are. A
 * `number` that is an integer within ±(2^53−1) becomes an int (`-0` becomes `0n`); any other
 * number but NaN (`±Infinity`, `1e20`, `2.5`, `9007199254740992`) is a float. A plain array
 * (prototype `Array.prototype`) and a plain record (prototype `Object.prototype` or `null`)
 * become a fresh array and record, their entries taken the same way; like `JSON.stringify`,
 * symbol keys, non-enumerable keys and extra array properties are skipped. A record key is
 * set as an own data property, so a `__proto__` key stays data.
 *
 * Intake reads only own data properties, each once, and refuses accessors and Proxies, so no
 * host code runs while it reads a value and the value checked is the value recorded. A value
 * shared by two parents is copied once, so sharing is kept and a diamond costs linear time.
 * The walk uses an explicit stack, so any depth works; depth is left to `rejectDeepNesting`.
 *
 * Example: `fromHost({a: [1, 2.5]}, "output")` gives `{a: [1n, 2.5]}`.
 *
 * @throws TypeCheckError at the first bad part, depth first and in order, reading `<where>[ at
 *   <path>]: <reason>`: `undefined` or an array hole is `undefined is not a yian value; use
 *   null`; NaN is `NaN is not a yian value`; text or a record key holding a lone surrogate
 *   (a key: at its record's path) is `text holding a lone surrogate is not a yian value`; a
 *   container inside itself is `value contains itself` at the entry holding it; an accessor
 *   property (a getter or a setter) on a record key or array index is `accessor property is
 *   not a yian value` at that entry; a `Proxy` is `Proxy is not a yian value`; anything else
 *   (a `Date`, a `Map`, a class instance, a `TypedValue`, a symbol, a function) is
 *   `<Name> is not a yian value`.
 */
export function fromHost(value: unknown, where: string): Value {
  const stack: HostFrame[] = [];
  const active = new Set<object>();
  const copies = new Map<object, Value[] | ValueRecord>();
  /** Throw `reason` at the top frame's entry `keys` (none: the top frame itself). */
  const fail = (reason: string, ...keys: (string | number)[]): never => {
    // The path is built only on a throw.
    throw locatedError(where, [...framePath(stack), ...keys], reason);
  };

  /** Return `source`'s own data property `key` (`undefined` for a hole); refuse an accessor. */
  const dataProperty = (source: object, key: string | number): unknown => {
    const descriptor = Object.getOwnPropertyDescriptor(source, key);
    if (descriptor === undefined || "value" in descriptor) return descriptor?.value;
    return fail("accessor property is not a yian value", key);
  };

  /** Return what `item`, the top frame's entry `key`, stores as; push a new container's frame. */
  const enter = (item: unknown, key: string | number | null): Value => {
    const at = key === null ? [] : [key];
    switch (typeof item) {
      case "boolean":
      case "bigint":
        return item;
      case "string":
        return item.isWellFormed() ? item : fail(notAValueReason(item), ...at);
      case "number":
        if (Number.isNaN(item)) fail(notAValueReason(item), ...at);
        return Number.isSafeInteger(item) ? BigInt(item) : item;
      case "undefined":
        return fail(notAValueReason(item), ...at);
    }
    // Checked first: every later check (FileRef.isFileRef, isList, isRecord, jsTypeName) could
    // run a trap.
    if (types.isProxy(item)) fail(notAValueReason(item), ...at);
    if (item === null || FileRef.isFileRef(item) || InboxRef.isInboxRef(item) || MemoryRef.isMemoryRef(item)) {
      return item;
    }
    const list = isList(item);
    if (list || isRecord(item)) {
      if (active.has(item)) fail("value contains itself", ...at);
      const shared = copies.get(item);
      if (shared !== undefined) return shared;
      const source = item as Record<string | number, unknown>;
      const keys = list ? null : Object.keys(item);
      const size = keys === null ? (item as unknown[]).length : keys.length;
      const copy: Value[] | ValueRecord = list ? [] : {};
      copies.set(item, copy);
      active.add(item);
      stack.push({ source, keys, size, key, copy, index: 0 });
      return copy;
    }
    return fail(notAValueReason(item), ...at);
  };

  const root = enter(value, null);
  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!;
    if (frame.index === frame.size) {
      stack.pop();
      active.delete(frame.source);
      continue;
    }
    const index = frame.index++;
    if (frame.keys === null) {
      (frame.copy as Value[]).push(enter(dataProperty(frame.source, index), index));
    } else {
      const key = frame.keys[index]!;
      if (!key.isWellFormed()) fail(LONE_SURROGATE_REASON);
      setField(frame.copy as ValueRecord, key, enter(dataProperty(frame.source, key), key));
    }
  }
  return root;
}

/** An open array or record in `toHost`, with the fresh copy being filled. */
interface ToHostFrame {
  readonly source: Value[] | ValueRecord;
  /** The record's keys, or `null` for an array. */
  readonly keys: readonly string[] | null;
  /** The number of entries: the array's length or the record's key count, read once. */
  readonly size: number;
  readonly copy: Value[] | ValueRecord;
  index: number;
}

/**
 * Return a yian value as a fresh host value.
 *
 * An int within ±(2^53−1) becomes a `number`; a bigger one stays a `bigint`. A float
 * (`±Infinity` included), text, a boolean, `null`, a `FileRef`, an `InboxRef` and a `MemoryRef`
 * are handed over as they are.
 * Arrays and records become fresh arrays and records, their entries taken the same way; a
 * record key is set as an own data property, so a `__proto__` key stays data. A value shared
 * by two parents is copied once, and the walk uses an explicit stack, so any depth works.
 *
 * Example: `toHost({a: [1n, 2.5]})` gives `{a: [1, 2.5]}`.
 */
export function toHost(value: Value): unknown {
  const stack: ToHostFrame[] = [];
  const copies = new Map<object, Value[] | ValueRecord>();

  /** Return what `item` is handed over as; push a new container's frame. */
  const enter = (item: Value): Value => {
    if (typeof item === "bigint") {
      const n = Number(item);
      return Number.isSafeInteger(n) ? n : item;
    }
    if (
      item === null ||
      typeof item !== "object" ||
      FileRef.isFileRef(item) ||
      InboxRef.isInboxRef(item) ||
      MemoryRef.isMemoryRef(item)
    ) {
      return item;
    }
    const shared = copies.get(item);
    if (shared !== undefined) return shared;
    const keys = Array.isArray(item) ? null : Object.keys(item);
    const size = keys === null ? (item as Value[]).length : keys.length;
    const copy: Value[] | ValueRecord = keys === null ? [] : {};
    copies.set(item, copy);
    stack.push({ source: item, keys, size, copy, index: 0 });
    return copy;
  };

  const root = enter(value);
  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!;
    if (frame.index === frame.size) {
      stack.pop();
      continue;
    }
    const index = frame.index++;
    if (frame.keys === null) {
      (frame.copy as Value[]).push(enter((frame.source as Value[])[index]!));
    } else {
      const key = frame.keys[index]!;
      setField(frame.copy as ValueRecord, key, enter((frame.source as ValueRecord)[key]!));
    }
  }
  return root;
}

// --------------------------------------------------------------------------------------- //
// Type vocabulary
// --------------------------------------------------------------------------------------- //

/**
 * Closed type vocabulary for runtime values.
 *
 * A scalar kind's value is at once the serialized discriminator tag, the author-written
 * `type:` token and the displayed name (`str`, never `string`). The list kinds keep the
 * bracket storage spelling (`list[str]`); type labels spell them `list(str)`.
 *
 * Every kind but `ANY` is a storage tag and wire discriminator. `ANY` is type-only: no
 * carrier stores it, and an `Any` value persists under its natural kind (`str`,
 * `object`, `list[Any]`, ...). `date` and `datetime` are stored as strings and never
 * inferred. `file` holds a `FileRef`. `inbox` is a handle on a top-level inbox, an `Inbox(T)`
 * input's value; never inferred from a record. `memory` is a memory input's value.
 */
export const ValueKind = {
  NONE: "None",
  STRING: "str",
  INTEGER: "int",
  NUMBER: "float",
  DATE: "date",
  DATETIME: "datetime",
  BOOLEAN: "bool",
  OBJECT: "object",
  FILE: "file",
  INBOX: "inbox",
  MEMORY: "memory",
  ANY: "Any",
  LIST_ANY: "list[Any]",
  LIST_STRING: "list[str]",
  LIST_INTEGER: "list[int]",
  LIST_NUMBER: "list[float]",
  LIST_BOOLEAN: "list[bool]",
  LIST_OBJECT: "list[object]",
} as const;

export type ValueKind = (typeof ValueKind)[keyof typeof ValueKind];

const VALUE_KINDS: ReadonlySet<string> = new Set(Object.values(ValueKind));

/** A kind a value is stored under: every `ValueKind` but the type-only `Any`. */
export type StorageKind = Exclude<ValueKind, typeof ValueKind.ANY>;

const STORAGE_KINDS: ReadonlySet<string> = new Set(
  Object.values(ValueKind).filter((kind) => kind !== ValueKind.ANY),
);

/**
 * A yian value as JS holds it: `null`, a `boolean`, an int as a `bigint`, a float as a
 * `number` (never NaN), a `string` (well-formed), a `FileRef`, an `InboxRef`, a `MemoryRef`, an
 * array or a `ValueRecord`.
 */
export type Value =
  | null
  | boolean
  | bigint
  | number
  | string
  | FileRef
  | InboxRef
  | MemoryRef
  | Value[]
  | ValueRecord;

/**
 * A record: a plain object (prototype `Object.prototype` or `null`) whose own enumerable
 * string keys are its fields. A record yian builds sets a `__proto__` key with
 * `Object.defineProperty`, so it stays data.
 */
export interface ValueRecord {
  [key: string]: Value;
}

/** Return whether `kind` is one of the six `list[...]` kinds. */
export function isListKind(kind: ValueKind): boolean {
  return LIST_ELEMENT_KIND.has(kind);
}

/** Return the scalar element kind of a list kind (`null` for `LIST_ANY` and scalars). */
export function listElementKind(kind: ValueKind): ValueKind | null {
  return LIST_ELEMENT_KIND.get(kind) ?? null;
}

// --------------------------------------------------------------------------------------- //
// File references
// --------------------------------------------------------------------------------------- //

/** The fields a `FileRef` is built from; `mime` and `name` default to `null`. */
interface FileRefInit {
  readonly uri: string;
  readonly mime?: string | null;
  readonly name?: string | null;
}

/**
 * A minimal, opaque file reference: the value of a `file` slot.
 *
 * Carries only what is needed to round-trip through the typed-value wire form. Its JSON
 * form is the mapping `{"uri": ..., "mime": ..., "name": ...}`: a `file` slot reads that
 * mapping as a `FileRef`, and an `object` slot reads a nested `FileRef` as that mapping.
 * Storage, transfer, size and markdown rendering are absent until file handling is built.
 * A `FileRef` is frozen.
 */
export class FileRef {
  readonly uri: string;
  readonly mime: string | null;
  readonly name: string | null;
  // Set only by the constructor, so an object merely given this prototype isn't a FileRef.
  readonly #built = true;

  /** Whether `value` is a `FileRef` its constructor built (not one forged from its prototype). */
  static isFileRef(value: unknown): value is FileRef {
    return typeof value === "object" && value !== null && #built in value;
  }

  /**
   * Build a file reference from its fields.
   *
   * @throws RangeError when `uri` isn't text, or `mime` or `name` isn't text or null, or a
   *   field holds a lone surrogate.
   */
  constructor({ uri, mime = null, name = null }: FileRefInit) {
    checkFileField("uri", uri, false);
    checkFileField("mime", mime, true);
    checkFileField("name", name, true);
    this.uri = uri;
    this.mime = mime;
    this.name = name;
    Object.freeze(this);
  }
}

/** Require file field `field` to be well-formed text, or null when `nullable`. */
function checkFileField(field: string, value: unknown, nullable: boolean): void {
  if (nullable && value === null) return;
  if (typeof value !== "string") {
    const expected = nullable ? "text or null" : "text";
    throw new YianRangeError(`file ${field} must be ${expected}, got ${valueRepr(value)}`);
  }
  if (!value.isWellFormed()) {
    throw new YianRangeError(`file ${field} holds a lone surrogate`);
  }
}

/** A file's fields: the keys of its JSON form and the only names a dotted read gives. */
const FILE_FIELDS: readonly ("uri" | "mime" | "name")[] = ["uri", "mime", "name"];

/** An inbox handle's one field: the key of its JSON form. */
const INBOX_FIELDS: readonly "inbox"[] = ["inbox"];

/**
 * A handle on a top-level inbox: the value of an `Inbox(T)` input. Its JSON form is the mapping
 * `{"inbox": <name>}`; an `Inbox(T)` slot reads that mapping as an `InboxRef`. Frozen.
 */
export class InboxRef {
  readonly inbox: string;
  // Set only by the constructor, so an object merely given this prototype isn't an InboxRef.
  readonly #built = true;

  /** Whether `value` is an `InboxRef` its constructor built. */
  static isInboxRef(value: unknown): value is InboxRef {
    return typeof value === "object" && value !== null && #built in value;
  }

  /**
   * Build a handle on the top-level inbox `inbox`.
   *
   * @throws RangeError when `inbox` isn't non-empty text or holds a lone surrogate.
   */
  constructor(inbox: string) {
    if (typeof inbox !== "string" || inbox === "") {
      throw new YianRangeError(`inbox name must be non-empty text, got ${valueRepr(inbox)}`);
    }
    if (!inbox.isWellFormed()) throw new YianRangeError("inbox name holds a lone surrogate");
    this.inbox = inbox;
    Object.freeze(this);
  }
}

/** Whether `value` is an inbox handle's JSON form: a record with exactly a usable `inbox` name. */
function isInboxForm(value: unknown): value is { inbox: string } {
  if (!isRecord(value) || Object.keys(value).length !== 1) return false;
  const inbox = value["inbox"];
  return typeof inbox === "string" && inbox !== "" && inbox.isWellFormed();
}

/** Return the inbox name an `InboxRef` or its JSON form holds, else `null`. */
export function inboxName(value: unknown): string | null {
  if (InboxRef.isInboxRef(value)) return value.inbox;
  return isInboxForm(value) ? value.inbox : null;
}

/** The fields a `MemoryRef` is built from. */
export interface MemoryRefInit {
  readonly identity: string;
  readonly type: string;
  readonly settings: JsonObject;
  readonly version: string;
  readonly recall: Recall;
  readonly tools: readonly RecordedMemoryTool[];
}

/** A memory value's fields: the keys under its JSON form's `memory`. */
const MEMORY_FIELDS: readonly (keyof MemoryRefInit)[] = ["identity", "type", "settings", "version", "recall", "tools"];
const RECALL_FIELDS: readonly string[] = ["text", "cut", "hint"];
const HINT_FIELDS: readonly string[] = ["tool", "text"];
const TOOL_FIELDS: readonly string[] = ["name", "write", "description", "parameters"];

/**
 * A memory input's value: what a run records, when it starts, of the memory bound to the input.
 *
 * It holds the memory's identity, contract type and settings (never a location or a credential),
 * the version and recall read at the run's start, and its tools' specs in the type's spec order.
 * Its JSON form is the mapping `{"memory": {identity, type, settings, version, recall, tools}}`,
 * which is read back as a `MemoryRef` only where yian reads its own JSON at a memory position
 * (`normalizeFiles`); a memory slot refuses it. It is frozen to the leaves, and its `settings`
 * and tool `parameters` are copies in the form the run log reads back.
 */
export class MemoryRef {
  readonly identity: string;
  readonly type: string;
  readonly settings: JsonObject;
  readonly version: string;
  readonly recall: Recall;
  readonly tools: readonly RecordedMemoryTool[];
  // Set only by the constructor, so an object merely given this prototype isn't a MemoryRef.
  readonly #built = true;

  /** Whether `value` is a `MemoryRef` its constructor built. */
  static isMemoryRef(value: unknown): value is MemoryRef {
    return typeof value === "object" && value !== null && #built in value;
  }

  /**
   * Build a memory value from its fields.
   *
   * @throws RangeError when a field is missing or malformed: `identity`, `type` and a tool's or
   *   hint's `tool` name must be non-empty text, `version`, the recall's `text` and a tool's
   *   `description` text, the recall's `cut` text or null and its `hint` null or exactly
   *   `{tool, text}`, each tool exactly `{name, write, description, parameters}` with a boolean
   *   `write`, no name listed twice, and `settings` and `parameters` JSON records. Text must not
   *   hold a lone surrogate.
   */
  constructor(init: MemoryRefInit) {
    this.identity = memoryText("identity", init.identity, true);
    this.type = memoryText("type", init.type, true);
    this.settings = memoryJson("settings", init.settings);
    this.version = memoryText("version", init.version, false);
    this.recall = memoryRecall(init.recall);
    this.tools = memoryTools(init.tools);
    Object.freeze(this);
  }
}

/** Return `value`, a memory field `field` that must be text (non-empty when `nonEmpty`). */
function memoryText(field: string, value: unknown, nonEmpty: boolean): string {
  if (typeof value !== "string" || (nonEmpty && value === "")) {
    const expected = nonEmpty ? "non-empty text" : "text";
    throw new YianRangeError(`memory ${field} must be ${expected}, got ${valueRepr(value)}`);
  }
  if (!value.isWellFormed()) throw new YianRangeError(`memory ${field} holds a lone surrogate`);
  return value;
}

/** Return a frozen copy of the JSON record `value`, memory field `field`, as the run log reads it back. */
function memoryJson(field: string, value: unknown): JsonObject {
  if (!isRecord(value)) throw new YianRangeError(`memory ${field} must be a JSON object, got ${valueRepr(value)}`);
  let text: string;
  try {
    text = logJson(jsonPart(value, [], "refuse"));
  } catch (error) {
    if (!(error instanceof RangeError || error instanceof TypeError)) throw error;
    throw new YianRangeError(`memory ${field} must be JSON: ${error.message}`, { cause: error });
  }
  return freezeParsed(parseJson(text, "codec") as JsonObject);
}

/** Return a frozen copy of the recall `value`. */
function memoryRecall(value: unknown): Recall {
  if (!isRecord(value)) throw new YianRangeError(`memory recall must be a JSON object, got ${valueRepr(value)}`);
  requireFields(value, RECALL_FIELDS, "memory recall");
  const cut = value["cut"] === null ? null : memoryText("recall cut", value["cut"], false);
  const hint = value["hint"];
  let copy: Recall["hint"] = null;
  if (hint !== null) {
    if (!isRecord(hint)) {
      throw new YianRangeError(`memory recall hint must be a JSON object or null, got ${valueRepr(hint)}`);
    }
    requireFields(hint, HINT_FIELDS, "memory recall hint");
    const tool = memoryText("hint tool", hint["tool"], true);
    copy = Object.freeze({ tool, text: memoryText("hint text", hint["text"], false) });
  }
  return Object.freeze({ text: memoryText("recall text", value["text"], false), cut, hint: copy });
}

/** Return a frozen copy of the tool specs `value`, in their order. */
function memoryTools(value: unknown): readonly RecordedMemoryTool[] {
  if (!isList(value)) throw new YianRangeError(`memory tools must be a list, got ${valueRepr(value)}`);
  const names = new Set<string>();
  const tools = value.map((tool): RecordedMemoryTool => {
    if (!isRecord(tool)) throw new YianRangeError(`memory tool must be a JSON object, got ${valueRepr(tool)}`);
    requireFields(tool, TOOL_FIELDS, "memory tool");
    const name = memoryText("tool name", tool["name"], true);
    if (names.has(name)) throw new YianRangeError(`memory tool ${reprText(name)} is listed twice`);
    names.add(name);
    if (typeof tool["write"] !== "boolean") {
      throw new YianRangeError(`memory tool ${reprText(name)} write must be a bool, got ${valueRepr(tool["write"])}`);
    }
    return Object.freeze({
      name,
      write: tool["write"],
      description: memoryText("tool description", tool["description"], false),
      parameters: memoryJson("tool parameters", tool["parameters"]),
    });
  });
  return Object.freeze(tools);
}

/** Return a memory value's JSON form, `{"memory": {...}}`. */
function memoryForm(memory: MemoryRef): ValueRecord {
  const fields: ValueRecord = {};
  for (const field of MEMORY_FIELDS) fields[field] = memory[field] as Value;
  return { memory: fields };
}

/**
 * Return the `MemoryRef` a memory value's JSON form `value` holds: a record with exactly
 * `memory`, holding exactly a `MemoryRef`'s fields, that build one. Anything else gives `null`.
 */
function memoryFromForm(value: unknown): MemoryRef | null {
  if (!isRecord(value) || Object.keys(value).length !== 1) return null;
  const fields = value["memory"];
  if (!isRecord(fields)) return null;
  const keys = Object.keys(fields);
  if (keys.length !== MEMORY_FIELDS.length || !MEMORY_FIELDS.every((field) => Object.hasOwn(fields, field))) {
    return null;
  }
  try {
    return new MemoryRef(fields as unknown as MemoryRefInit);
  } catch (error) {
    if (error instanceof RangeError) return null;
    throw error;
  }
}

/**
 * Read field `name` of `value`, as a dotted `${x.name}` read sees it.
 *
 * A record gives its own key `name`; a `FileRef` gives its `uri`, `mime` or `name`. Nothing
 * else is read, so a dotted read never reaches an inherited property such as `constructor`,
 * `toString` or `__proto__` (unless the record holds it as an own key).
 *
 * Returns `[true, field value]` when `value` has the field, else `[false, null]`. A present
 * field may hold `null`, as a file's unset `mime` does.
 *
 * Example: `fieldOf(new FileRef({uri: "a"}), "uri")` gives `[true, "a"]`;
 * `fieldOf({a: 1n}, "constructor")` gives `[false, null]`.
 */
export function fieldOf(value: Value, name: string): [present: boolean, value: Value] {
  if (isRecord(value)) return Object.hasOwn(value, name) ? [true, value[name] as Value] : [false, null];
  if (FileRef.isFileRef(value)) {
    const field = FILE_FIELDS.find((candidate) => candidate === name);
    if (field !== undefined) return [true, value[field]];
  }
  return [false, null];
}

/**
 * Return the type of reading field `name` on a `file`, as load checks it.
 *
 * `uri` is `str`; `mime` and `name` are `Optional(str)`, since a file may leave them unset. A
 * file has no other field, so any other name gives `null`.
 *
 * Example: `fileFieldType("uri")` gives `Type.scalar(ValueKind.STRING)`;
 * `fileFieldType("size")` gives `null`.
 */
export function fileFieldType(name: string): Type | null {
  return FILE_FORM.fields!.get(name) ?? null;
}

/**
 * Whether `value` is a record: a plain object with prototype `Object.prototype` or `null`. An
 * array is never a record, whatever its prototype.
 */
export function isRecord(value: unknown): value is ValueRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Whether `value` is a list: a plain array (prototype `Array.prototype`). */
export function isList(value: unknown): value is unknown[] {
  return Array.isArray(value) && Object.getPrototypeOf(value) === Array.prototype;
}

// --------------------------------------------------------------------------------------- //
// Typed values
// --------------------------------------------------------------------------------------- //

/** What a typed value of each storage kind holds, for the decoder's messages. */
const KIND_HOLDS: ReadonlyMap<StorageKind, string> = new Map([
  [ValueKind.NONE, "null"],
  [ValueKind.STRING, "a string"],
  [ValueKind.INTEGER, "a bigint"],
  [ValueKind.NUMBER, "a number other than NaN"],
  [ValueKind.DATE, "a string"],
  [ValueKind.DATETIME, "a string"],
  [ValueKind.BOOLEAN, "a boolean"],
  [ValueKind.OBJECT, "a plain record"],
  [ValueKind.LIST_ANY, "an array"],
  [ValueKind.LIST_STRING, "an array of strings or null"],
  [ValueKind.LIST_INTEGER, "an array of bigints or null"],
  [ValueKind.LIST_NUMBER, "an array of bigints, numbers other than NaN, or null"],
  [ValueKind.LIST_BOOLEAN, "an array of booleans or null"],
  [ValueKind.LIST_OBJECT, "an array of plain records or null"],
  [ValueKind.INBOX, "an inbox handle {inbox}"],
  [ValueKind.MEMORY, "a memory value {memory}"],
]);

/**
 * Whether `value` is a scalar of storage kind `kind` (`None`, `str`, `int`, `float`, `bool`,
 * `object`); `false` for any other kind.
 */
function holdsScalar(kind: ValueKind, value: unknown): boolean {
  switch (kind) {
    case ValueKind.NONE:
      return value === null;
    case ValueKind.STRING:
      return typeof value === "string";
    case ValueKind.INTEGER:
      return typeof value === "bigint";
    case ValueKind.NUMBER:
      return typeof value === "number" && !Number.isNaN(value);
    case ValueKind.BOOLEAN:
      return typeof value === "boolean";
    case ValueKind.OBJECT:
      return isRecord(value);
    default:
      return false;
  }
}

/**
 * A value tagged with the storage kind it persists as; frozen.
 *
 * The tag is what makes the run log lossless: on a JSON round trip `fromWire` reads it back,
 * so an int stays an int and a float a float whatever JSON's number spelling. The constructor
 * doesn't check that `value` fits `kind`; the write boundary and `fromWire` are the checked
 * ways to build one.
 */
export class TypedValue {
  readonly kind: StorageKind;
  readonly value: Value;

  /** Pair `value` with `kind` as given, unchecked. */
  constructor(kind: StorageKind, value: Value) {
    this.kind = kind;
    this.value = value;
    Object.freeze(this);
  }

  /** Return the plain value (what expressions and node code see). */
  toObject(): Value {
    return this.value;
  }

  /**
   * Return the wire form `{kind, value}`, with every `FileRef`, `InboxRef` and `MemoryRef` in the
   * value (the root or nested) written as its mapping, as the run log's encoder takes it. The
   * value is copied only on the paths to its files, handles and memories.
   *
   * @throws TypeCheckError when the value isn't a JSON value (see `jsonPart`): a non-JSON part,
   *   NaN, text holding a lone surrogate, or a container inside itself. The unchecked
   *   constructor can hold such a value.
   */
  toWire(): { kind: StorageKind; value: Value } {
    return { kind: this.kind, value: jsonPart(this.value, [], "mapping") };
  }

  /**
   * Decode a typed value's wire form strictly.
   *
   * `data` must be a plain record with exactly `kind` and `value`; `kind` a storage kind (not
   * `Any`); and `value` of that kind: `None` null, `str` a string, `int` a `bigint`, `float` a
   * `number` other than NaN (an int is refused: a `float` slot given an int stores kind
   * `int`), `date` and `datetime` text in their grammar, `bool` a boolean, `object` a plain
   * record, `file` a file's mapping with exactly `uri`, `mime` and `name` (read as a
   * `FileRef`), `inbox` a handle's mapping with exactly `inbox` (read as an `InboxRef`), `memory`
   * a memory value's mapping with exactly `memory` (read as a `MemoryRef`), `list[Any]` an array,
   * and `list[X]` an array of `X` or null, where a
   * `list[float]` item may also be a `bigint` (a `list(float)` slot keeps its int items).
   * Contents aren't walked: the lossless reader made the data.
   *
   * @throws RangeError naming the kind when `data` isn't such a wire form.
   */
  static fromWire(data: unknown): TypedValue {
    if (!isRecord(data)) throw new YianRangeError("typed-value wire must be a JSON object");
    requireFields(data, ["kind", "value"], "typed value");
    const kind: unknown = data["kind"];
    if (typeof kind !== "string" || !STORAGE_KINDS.has(kind)) {
      throw new YianRangeError(`typed-value kind must be a storage kind, got ${valueRepr(kind)}`);
    }
    const storage = kind as StorageKind;
    const value = data["value"] as Value;
    if (storage === ValueKind.FILE) {
      if (!isRecord(value)) throw new YianRangeError("file typed value must contain a JSON object");
      requireFields(value, FILE_FIELDS, "file reference");
      // The constructor checks each field's type.
      const fields = value as { uri: string; mime: string | null; name: string | null };
      return decodedAs("file", () => new TypedValue(storage, new FileRef(fields)));
    }
    if (storage === ValueKind.INBOX && isRecord(value)) {
      requireFields(value, INBOX_FIELDS, "inbox handle");
      return decodedAs("inbox", () => new TypedValue(storage, new InboxRef(value["inbox"] as string)));
    }
    if (storage === ValueKind.MEMORY && isRecord(value)) {
      requireFields(value, ["memory"], "memory value");
      const fields = value["memory"];
      if (!isRecord(fields)) throw new YianRangeError("invalid memory typed value: memory must be a JSON object");
      requireFields(fields, MEMORY_FIELDS, "memory");
      return decodedAs("memory", () => new TypedValue(storage, new MemoryRef(fields as unknown as MemoryRefInit)));
    }
    if (storage === ValueKind.DATE || storage === ValueKind.DATETIME) {
      if (typeof value === "string") {
        decodedAs(storage, () => (storage === ValueKind.DATE ? parseDate(value) : parseDatetime(value)));
        return new TypedValue(storage, value);
      }
    } else if (holdsScalar(storage, value)) {
      return new TypedValue(storage, value);
    } else if (isListKind(storage) && isList(value)) {
      const element = listElementKind(storage);
      // An index loop, not `every`, so a hole is checked as `undefined`.
      let holds = true;
      for (let index = 0; holds && element !== null && index < value.length; index++) {
        const item = value[index];
        holds =
          item === null ||
          holdsScalar(element, item) ||
          (element === ValueKind.NUMBER && typeof item === "bigint");
      }
      if (holds) return new TypedValue(storage, value);
    }
    const expected = KIND_HOLDS.get(storage)!;
    // A number is named by its kind, since `expected` speaks of bigints and numbers.
    const got =
      typeof value === "bigint"
        ? `int ${bigintText(value)}`
        : typeof value === "number"
          ? `float ${floatText(value)}`
          : floatSpelledRepr(value);
    throw new YianRangeError(`invalid ${storage} typed value: expected ${expected}, got ${got}`);
  }
}

/** Return `build()`, prefixing a `RangeError` it throws with `invalid <label> typed value: `. */
function decodedAs<T>(label: string, build: () => T): T {
  try {
    return build();
  } catch (error) {
    if (error instanceof RangeError) {
      throw new YianRangeError(`invalid ${label} typed value: ${error.message}`);
    }
    throw error;
  }
}

/**
 * Require `record`'s own keys to be exactly `expected`.
 *
 * @throws RangeError listing the missing and extra keys, each sorted and cut by `shownNames`.
 */
export function requireFields(
  record: ValueRecord,
  expected: readonly string[],
  label: string,
): void {
  const actual = Object.keys(record);
  const missing = expected.filter((key) => !Object.hasOwn(record, key)).sort(compareCodeUnits);
  const extra = actual.filter((key) => !expected.includes(key)).sort(compareCodeUnits);
  if (missing.length > 0 || extra.length > 0) {
    throw new YianRangeError(`invalid ${label} fields; missing=${shownNames(missing)}, extra=${shownNames(extra)}`);
  }
}

/** Set `record[key]` as an own data property, so a `__proto__` key stays data. */
export function setField(record: ValueRecord, key: string, value: Value): void {
  if (key === "__proto__") {
    Object.defineProperty(record, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  } else {
    record[key] = value;
  }
}

// --------------------------------------------------------------------------------------- //
// Lookup tables
// --------------------------------------------------------------------------------------- //

const LIST_ELEMENT_KIND: ReadonlyMap<ValueKind, ValueKind | null> = new Map([
  [ValueKind.LIST_ANY, null],
  [ValueKind.LIST_STRING, ValueKind.STRING],
  [ValueKind.LIST_INTEGER, ValueKind.INTEGER],
  [ValueKind.LIST_NUMBER, ValueKind.NUMBER],
  [ValueKind.LIST_BOOLEAN, ValueKind.BOOLEAN],
  [ValueKind.LIST_OBJECT, ValueKind.OBJECT],
]);

// --------------------------------------------------------------------------------------- //
// Structural type (records / Literal tags / typed lists / unions)
// --------------------------------------------------------------------------------------- //

/** One inclusive numeric range end: a `bigint` or `number`, or `null` for an open end. */
export type Bound = bigint | number | null;

/** A numeric type's inclusive `[minimum, maximum]`. */
export type Bounds = readonly [Bound, Bound];

/**
 * The properties a `Type` is built from. An absent refinement is left out (`undefined`), never
 * `null`: decode a JSON `null` to `undefined` before building a `Type`.
 */
export interface TypeInit {
  readonly kind: ValueKind;
  readonly fields?: ReadonlyMap<string, Type> | undefined;
  readonly required?: ReadonlySet<string> | undefined;
  readonly tags?: ReadonlySet<string> | undefined;
  readonly element?: Type | undefined;
  readonly nullable?: boolean | undefined;
  readonly bounds?: Bounds | undefined;
  readonly members?: readonly Type[] | undefined;
  readonly memory?: string | undefined;
}

/**
 * Resolved runtime structure of a declared type; drives the write-boundary check.
 *
 * `kind` is the storage tag (what the value persists as). The optional properties
 * refine validation beyond the bare tag:
 *   - record:  kind=OBJECT, fields={name: Type}, required={names}
 *   - variant: kind=STRING, tags={labels} (a `Literal(...)` of strings)
 *   - list:    kind=LIST_*, element=<element Type>
 *   - dict:    kind=OBJECT, element=<value Type> (a `dict(str, V)`; its keys are always text)
 *   - number:  kind=INTEGER/NUMBER, bounds=[inclusive minimum, maximum]; `null` for an
 *              open end
 *   - union:   kind=OBJECT, members=[record member, ...] (a `Union(...)` of records)
 *   - memory:  kind=MEMORY, memory=<the memory type's name>, element=<its item record, if any>
 * A refined specialized list uses the element's matching storage tag; `LIST_ANY` is the
 * generic carrier and may refine any element type. A plain scalar or flat list uses only
 * `kind` (see `Type.scalar`). A `LIST_ANY` with no `element` is a list whose items
 * weren't proven (a tool's untyped array, a mixed or empty literal); it is labelled
 * `list(Optional(Any))` and its items read as `Optional(Any)`. `kind=ANY` is type-only:
 * an `Any` value is stored under its natural kind.
 * Union members are non-nullable records; a nullable union sets `nullable` on the
 * union itself. `nullable` marks an `Optional(X)` slot, which accepts null.
 * A `Type` must not be changed after it is built (its `fields` map included), so copies
 * of a flow share it. Digests also keep a type's canonical text by identity
 * (`compile/manifest.ts`), so a `Type` changed in place after a digest would keep its old text
 * in that process.
 */
export class Type {
  readonly kind: ValueKind;
  readonly fields: ReadonlyMap<string, Type> | undefined;
  readonly required: ReadonlySet<string> | undefined;
  readonly tags: ReadonlySet<string> | undefined;
  readonly element: Type | undefined;
  readonly nullable: boolean;
  readonly bounds: Bounds | undefined;
  readonly members: readonly Type[] | undefined;
  readonly memory: string | undefined;

  /** Build a type from `init` as given; `validateShape` checks it. */
  constructor(init: TypeInit) {
    this.kind = init.kind;
    this.fields = init.fields;
    this.required = init.required;
    this.tags = init.tags;
    this.element = init.element;
    // Not `??`: a forged `null` must reach validateShape's bool check.
    this.nullable = init.nullable === undefined ? false : init.nullable;
    this.bounds = init.bounds;
    this.members = init.members;
    this.memory = init.memory;
  }

  /** Build a plain `Type` carrying only a storage tag, without refinements. */
  static scalar(kind: ValueKind): Type {
    return new Type({ kind });
  }

  /** Return a new `Type` with the properties in `changes` replaced. */
  replace(changes: Partial<TypeInit>): Type {
    return new Type({ ...this, ...changes });
  }

  /**
   * Require recursively well-formed structural type metadata.
   *
   * This is an execution-boundary invariant check, not value validation. It catches a
   * corrupted or manually assembled type before value rejection is classified against
   * that contract.
   *
   * @throws TypeError when a property or nested carrier has the wrong runtime type.
   * @throws RangeError when refinements conflict, cannot be canonicalized, name an
   *   absent record field, use incompatible storage, or form a cycle.
   */
  validateShape(): void {
    validateTypeShape(this, new Set(), new Set());
  }
}

/** Return the type `Inbox(element)`: kind `inbox`, never nullable. */
export function inboxType(element: Type): Type {
  return new Type({ kind: ValueKind.INBOX, element });
}

/** Whether `typ` is an `Inbox(...)` type, which always has an element type. */
export function isInboxType(typ: Type | null | undefined): typ is Type & { readonly element: Type } {
  return typ != null && typ.kind === ValueKind.INBOX;
}

/**
 * Return the memory type `name` (`FileMemory`, `VectorDBMemory` or a host's own). `item` is the
 * record type of its items; pass `null` for a memory without typed items.
 */
export function memoryType(name: string, item: Type | null): Type {
  return new Type({ kind: ValueKind.MEMORY, memory: name, element: item ?? undefined });
}

/** Whether `typ` is a memory type, which always names its memory type. */
export function isMemoryType(typ: Type | null | undefined): typ is Type & { readonly memory: string } {
  return typ != null && typ.kind === ValueKind.MEMORY;
}

/** Return the type `dict(str, value)`: kind `object`, with `value` as its element. */
export function dictType(value: Type): Type {
  return new Type({ kind: ValueKind.OBJECT, element: value });
}

/** Whether `typ` is a `dict(str, V)` type, whose element is `V`. */
export function isDictType(typ: Type | null | undefined): typ is Type & { readonly element: Type } {
  return typ != null && typ.kind === ValueKind.OBJECT && typ.element !== undefined;
}

/**
 * Return how many record, dict and list levels a type nests.
 *
 * Each record (a type with `fields`), dict and list kind is one level, on top of the
 * deepest type inside it; a union counts as its deepest member and a scalar as 0. The
 * walk uses an explicit stack, so a deep type needs no recursion, and measures a `Type`
 * shared by several fields once. `typ`'s graph must be acyclic.
 *
 * Example: 0 for `int`, 1 for `list(int)`, 2 for a record holding a record.
 */
export function typeLevels(typ: Type): number {
  const levels = new Map<Type, number>();
  const stack: [Type, boolean][] = [[typ, false]];
  while (stack.length > 0) {
    const [node, expanded] = stack.pop()!;
    if (levels.has(node)) continue;
    const children = [
      ...(node.fields?.values() ?? []),
      ...(node.element !== undefined ? [node.element] : []),
      ...(node.members ?? []),
    ];
    if (!expanded) {
      stack.push([node, true]);
      for (const child of children) if (!levels.has(child)) stack.push([child, false]);
      continue;
    }
    const own = node.fields !== undefined || isListKind(node.kind) || isDictType(node) ? 1 : 0;
    let deepest = 0;
    for (const child of children) deepest = Math.max(deepest, levels.get(child)!);
    levels.set(node, own + deepest);
  }
  return levels.get(typ)!;
}

/** Validate one recursive type graph while permitting shared child objects. */
function validateTypeShape(typ: unknown, active: Set<Type>, validated: Set<Type>): void {
  if (!(typ instanceof Type)) throw new YianTypeError("nested type must be a Type");
  if (active.has(typ)) throw new YianRangeError("type refinements must form an acyclic graph");
  if (validated.has(typ)) return;
  if (!VALUE_KINDS.has(typ.kind)) throw new YianTypeError("type kind must be a ValueKind");
  if (typeof typ.nullable !== "boolean") throw new YianTypeError("type nullable must be a bool");
  if (typ.bounds !== undefined) validateNumericBounds(typ.kind, typ.bounds);

  active.add(typ);
  try {
    const fields = typ.fields;
    if (fields !== undefined) {
      if (!(fields instanceof Map)) throw new YianTypeError("type fields must be a Map or undefined");
      if (typ.kind !== ValueKind.OBJECT) {
        throw new YianRangeError("only object types may declare record fields");
      }
      for (const [name, fieldType] of fields) {
        if (!isNonEmptyString(name)) {
          const Refusal = name === "" ? EmptyFieldNameError : YianTypeError;
          throw new Refusal("type field names must be non-empty strings");
        }
        validateTypeMetadataString(name);
        validateTypeShape(fieldType, active, validated);
      }
    }

    const required = typ.required;
    if (required !== undefined) {
      if (!(required instanceof Set) || ![...required].every(isNonEmptyString)) {
        throw new YianTypeError(
          "type required fields must be a Set of non-empty strings or undefined",
        );
      }
      for (const name of required) validateTypeMetadataString(name);
      if (fields === undefined) {
        throw new YianRangeError("type required fields need a record field mapping");
      }
      const unknown = [...required].filter((name) => !fields.has(name)).sort(compareCodeUnits);
      if (unknown.length > 0) {
        throw new YianRangeError(`type requires unknown record fields: ${JSON.stringify(unknown)}`);
      }
    }

    const tags = typ.tags;
    if (tags !== undefined) {
      if (!(tags instanceof Set) || ![...tags].every(isNonEmptyString)) {
        throw new YianTypeError("type tags must be a Set of non-empty strings or undefined");
      }
      for (const tag of tags) validateTypeMetadataString(tag);
      if (typ.kind !== ValueKind.STRING) {
        throw new YianRangeError("only string types may declare variant tags");
      }
    }

    const element = typ.element;
    if (typ.kind === ValueKind.MEMORY) {
      if (!isNonEmptyString(typ.memory)) throw new YianRangeError("a memory type needs its name");
      validateTypeMetadataString(typ.memory);
      if (element !== undefined) {
        validateTypeShape(element, active, validated);
        if (element.fields === undefined || element.nullable) {
          throw new YianRangeError("a memory's item type must be a record");
        }
      }
    } else if (typ.memory !== undefined) {
      throw new YianRangeError("only memory types may name a memory type");
    } else if (typ.kind === ValueKind.INBOX) {
      if (element === undefined) throw new YianRangeError("an inbox type needs an element type");
      if (typ.nullable) throw new YianRangeError("an inbox is never optional");
      validateTypeShape(element, active, validated);
      if (element.kind === ValueKind.INBOX) throw new YianRangeError("an inbox holds values, not inboxes");
    } else if (element !== undefined && typ.kind === ValueKind.OBJECT) {
      validateTypeShape(element, active, validated);
      if (element.kind === ValueKind.INBOX || element.kind === ValueKind.MEMORY) {
        throw new YianRangeError("a dict's values are never inboxes or memories");
      }
    } else if (element !== undefined) {
      if (!isListKind(typ.kind)) {
        throw new YianRangeError("only list and dict types may declare an element type");
      }
      validateTypeShape(element, active, validated);
      const expectedKind = listKindForElement(element);
      if (typ.kind !== ValueKind.LIST_ANY && typ.kind !== expectedKind) {
        throw new YianRangeError(
          `list storage kind ${reprText(typ.kind)} does not match ` +
            `element type; expected ${reprText(expectedKind)}`,
        );
      }
    }

    const members = typ.members;
    if (members !== undefined) {
      if (!Array.isArray(members)) {
        throw new YianTypeError("type members must be an array or undefined");
      }
      if (typ.kind !== ValueKind.OBJECT) {
        throw new YianRangeError("only object types may declare union members");
      }
      if (members.length < 2) throw new YianRangeError("a union needs at least two members");
      for (const member of members) {
        validateTypeShape(member, active, validated);
        if (member.fields === undefined) {
          throw new YianRangeError("every union member must be a record type");
        }
        if (member.nullable) throw new YianRangeError("union members must not be nullable");
      }
    }

    const refinements = [fields, tags, element, typ.bounds, members].filter(
      (value) => value !== undefined,
    ).length;
    if (refinements > 1) {
      throw new YianRangeError("a type may declare only one structural refinement");
    }
  } finally {
    active.delete(typ);
  }
  validated.add(typ);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

/**
 * Require inclusive bounds with at least one end; `null` is an open end.
 *
 * Present ends must be exact numbers (`bigint` for `int`; `bigint` or `number` for
 * `float`, lossless and finite as a float), and ordered when both are present.
 *
 * @throws TypeError when `bounds` is not a two-item array or an end has the wrong type.
 * @throws RangeError when `kind` takes no bounds, both ends are open, a float end is not
 *   finite or lossless, or the ends are out of order.
 */
export function validateNumericBounds(kind: ValueKind, bounds: Bounds): void {
  if (kind !== ValueKind.INTEGER && kind !== ValueKind.NUMBER) {
    throw new YianRangeError("only int and float types may declare bounds");
  }
  if (!Array.isArray(bounds) || bounds.length !== 2) {
    throw new YianTypeError("type bounds must be a two-item array");
  }
  const endpoints = bounds.filter((endpoint) => endpoint !== null);
  if (endpoints.length === 0) throw new YianRangeError("type bounds need at least one endpoint");
  const exact = (endpoint: unknown) =>
    typeof endpoint === "bigint" || (kind === ValueKind.NUMBER && typeof endpoint === "number");
  if (!endpoints.every(exact)) {
    throw new YianTypeError(`${kind} bounds require exact numeric endpoints, excluding bool`);
  }
  if (kind === ValueKind.NUMBER) {
    for (const endpoint of endpoints) {
      const represented = Number(endpoint);
      if (!Number.isFinite(represented)) {
        throw new YianRangeError("float bounds require finite endpoints");
      }
      if (typeof endpoint === "bigint" && BigInt(represented) !== endpoint) {
        throw new YianRangeError("float bounds require lossless float endpoints");
      }
    }
  }
  // `>` compares a bigint with a number exactly.
  if (endpoints.length === 2 && endpoints[0]! > endpoints[1]!) {
    throw new YianRangeError("type bounds must be ordered from minimum to maximum");
  }
}

/** Require a type-owned name to be representable in canonical JSON. */
function validateTypeMetadataString(value: string): void {
  if (!value.isWellFormed()) {
    throw new YianRangeError("type metadata contains a Unicode surrogate");
  }
}

/**
 * Return the list storage kind the type resolver picks for an element type.
 *
 * A `Literal` element stores as `list[str]`, a record or union element as
 * `list[object]`, a scalar element as its own list kind, and anything else (`Any` and
 * `Optional(Any)` included) as `list[Any]`.
 */
export function listKindForElement(element: Type): ValueKind {
  let semanticKind = element.kind;
  if (element.tags !== undefined) {
    semanticKind = ValueKind.STRING;
  } else if (element.fields !== undefined || element.members !== undefined) {
    semanticKind = ValueKind.OBJECT;
  }
  for (const [listKind, elementKind] of LIST_ELEMENT_KIND) {
    if (elementKind === semanticKind) return listKind;
  }
  return ValueKind.LIST_ANY;
}

/**
 * Return the join of `types` when they are equal up to `Optional`: that type, nullable when any
 * of them is. Return `null` when they differ otherwise, or when `types` is empty.
 */
export function joinedType(types: readonly Type[]): Type | null {
  if (types.length === 0) return null;
  const bare = types.map((typ) => typ.replace({ nullable: false }));
  if (bare.slice(1).some((typ) => !typeEquals(typ, bare[0]!))) return null;
  return bare[0]!.replace({ nullable: types.some((typ) => typ.nullable) });
}

/**
 * Return whether two types are structurally equal:
 * maps and sets by content (a record's field order doesn't count), bounds by
 * numeric value (`1n` equals `1`), union members in order.
 */
export function typeEquals(a: Type, b: Type): boolean {
  if (a === b) return true;
  return (
    a.kind === b.kind &&
    a.nullable === b.nullable &&
    optionalEquals(a.fields, b.fields, mapEquals) &&
    optionalEquals(a.required, b.required, setEquals) &&
    optionalEquals(a.tags, b.tags, setEquals) &&
    optionalEquals(a.element, b.element, typeEquals) &&
    a.memory === b.memory &&
    optionalEquals(
      a.bounds,
      b.bounds,
      (x, y) => boundEquals(x[0], y[0]) && boundEquals(x[1], y[1]),
    ) &&
    optionalEquals(
      a.members,
      b.members,
      (x, y) => x.length === y.length && x.every((member, i) => typeEquals(member, y[i]!)),
    )
  );
}

/** Return whether `a` and `b` are both absent, or both present and `equals`. */
function optionalEquals<T>(
  a: T | undefined,
  b: T | undefined,
  equals: (a: T, b: T) => boolean,
): boolean {
  return a === undefined || b === undefined ? a === b : equals(a, b);
}

function mapEquals(a: ReadonlyMap<string, Type>, b: ReadonlyMap<string, Type>): boolean {
  if (a.size !== b.size) return false;
  for (const [name, typ] of a) {
    const other = b.get(name);
    if (other === undefined || !typeEquals(typ, other)) return false;
  }
  return true;
}

function setEquals(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  return a.size === b.size && [...a].every((item) => b.has(item));
}

function boundEquals(a: Bound, b: Bound): boolean {
  // Loose `==` compares a bigint with a number by value; `null` equals only `null` here.
  return a === null || b === null ? a === b : a == b;
}

// --------------------------------------------------------------------------------------- //
// Type labels
// --------------------------------------------------------------------------------------- //

/**
 * Render one deterministic, unambiguous label for a structural type.
 *
 * Record keys use compact JSON quoting; variant tags print bare when they read back as
 * names, else JSON-quoted (`Literal(go, "no go")`). Structurally refined lists and dicts
 * render from their element (`dict(str,int)`); a valid flat-list type renders from its storage kind
 * (`list(str)`), and a `LIST_ANY` with no element as `list(Optional(Any))`. A union
 * lists its members in canonical order.
 *
 * Example: `Optional(int(1..12))`.
 *
 * @throws RangeError or TypeError when a numeric range's bounds are malformed.
 */
export function canonicalTypeLabel(typ: Type): string {
  return labels(typ)[0];
}

/**
 * Return `[label, order key]` for `typ`.
 *
 * The label is the parenthesized spelling; its variant tags print bare when they read
 * back as names, else JSON-quoted. The order key is the same type in the older bracket
 * spelling (`Optional[int[1,12]]`, `Literal["go","no_go"]`); union members sort by it,
 * so member order, JSON Schema `anyOf` order and manifest fingerprints did not move
 * when the spelling changed. Both come from one walk so nested unions stay linear.
 */
function labels(typ: Type): [string, string] {
  const [label, key] = canonicalNonnullableLabel(typ);
  return typ.nullable ? [`Optional(${label})`, `Optional[${key}]`] : [label, key];
}

/** Return `[label, order key]` for `typ` without its outer nullable wrapper. */
function canonicalNonnullableLabel(typ: Type): [string, string] {
  if (typ.members !== undefined) {
    const ordered = orderedMemberLabels(typ.members);
    return [
      "Union(" + ordered.map(([, label]) => label).join(",") + ")",
      "Union[" + ordered.map(([, , key]) => key).join(",") + "]",
    ];
  }

  if (typ.fields !== undefined) {
    const fields = typ.fields;
    const pairs = [...fields.keys()]
      .sort(compareCodeUnits)
      .map((name) => [JSON.stringify(name), labels(fields.get(name)!)] as const);
    return [
      "{" + pairs.map(([name, [label]]) => `${name}:${label}`).join(",") + "}",
      "{" + pairs.map(([name, [, key]]) => `${name}:${key}`).join(",") + "}",
    ];
  }

  if (typ.tags !== undefined) {
    const tags = [...typ.tags].sort(compareCodeUnits);
    const key = "Literal[" + tags.map((tag) => JSON.stringify(tag)).join(",") + "]";
    return [literalLabel(tags), key];
  }

  if (typ.kind === ValueKind.INBOX) {
    const [label, key] = labels(typ.element!);
    return [`Inbox(${label})`, `Inbox[${key}]`];
  }

  if (typ.kind === ValueKind.MEMORY) {
    if (typ.element === undefined) return [typ.memory!, typ.memory!];
    const [label, key] = labels(typ.element);
    return [`${typ.memory}(${label})`, `${typ.memory}[${key}]`];
  }

  if (isDictType(typ)) {
    const [label, key] = labels(typ.element);
    return [`dict(str,${label})`, `dict[str,${key}]`];
  }

  if (isListKind(typ.kind)) {
    if (typ.element === undefined) {
      if (typ.kind === ValueKind.LIST_ANY) {
        // Items not proven may be any JSON value, null included.
        return ["list(Optional(Any))", "list[Optional[Any]]"];
      }
      return [kindLabel(typ.kind), typ.kind];
    }
    const [label, key] = labels(typ.element);
    return [`list(${label})`, `list[${key}]`];
  }

  if (typ.bounds !== undefined) {
    validateNumericBounds(typ.kind, typ.bounds);
    // An open end renders empty in the label (`int(0..)`) and as null in the key.
    const [low, high] = typ.bounds;
    const keyEnd = (end: Bound) => (end === null ? "null" : boundText(end));
    return [
      `${typ.kind}(${boundText(low)}..${boundText(high)})`,
      `${typ.kind}[${keyEnd(low)},${keyEnd(high)}]`,
    ];
  }

  return [typ.kind, typ.kind];
}

/**
 * Spell a list storage kind as a type for messages, e.g. `list(str)` for `LIST_STRING`.
 *
 * `LIST_ANY` reads `list(Optional(Any))`, since its items may be any JSON value.
 */
function kindLabel(kind: ValueKind): string {
  const element = listElementKind(kind);
  return `list(${element === null ? "Optional(Any)" : element})`;
}

/**
 * Spell one numeric range end as type text: a `bigint` as its digits, a `number` in
 * its shortest form with a fraction digit or exponent (`1.0`, `1e-05`), and an open end as `""`.
 *
 * Example: `boundText(1n)` is `1`, `boundText(1e16)` is `1e+16`.
 */
export function boundText(end: Bound): string {
  if (end === null) return "";
  return typeof end === "bigint" ? end.toString() : floatText(end);
}

/**
 * Return the shortest text that reads back as the float `x`, keeping `.0` on whole numbers:
 * positional when the decimal exponent is in `-4..15`, else exponent form with at least two
 * exponent digits (`1e-05`, `1.5e+16`). A non-finite value prints as JavaScript spells it.
 */
export function floatText(x: number): string {
  if (!Number.isFinite(x)) return String(x);
  if (x === 0) return Object.is(x, -0) ? "-0.0" : "0.0";
  // `toExponential()` with no argument gives the shortest digits that round-trip.
  const [mantissa, exponentText] = Math.abs(x).toExponential().split("e") as [string, string];
  const exponent = Number(exponentText);
  const digits = mantissa.replace(".", "");
  const sign = x < 0 ? "-" : "";
  if (exponent < -4 || exponent > 15) {
    const exponentDigits = String(Math.abs(exponent)).padStart(2, "0");
    return `${sign}${mantissa}e${exponent < 0 ? "-" : "+"}${exponentDigits}`;
  }
  if (exponent < 0) return `${sign}0.${"0".repeat(-exponent - 1)}${digits}`;
  const whole = digits.slice(0, exponent + 1).padEnd(exponent + 1, "0");
  return `${sign}${whole}.${digits.slice(exponent + 1) || "0"}`;
}

/**
 * The type tokenizer's NAME token, in Unicode properties; a
 * `Literal` member printed bare must match it. Use it with the `u` flag.
 */
export const NAME_PATTERN = "[\\p{L}\\p{Nl}\\p{No}_][\\p{L}\\p{N}_]*";
const NAME_TOKEN = new RegExp(`^(?:${NAME_PATTERN})$`, "u");
/** An identifier: an XID_Start character or `_`, then XID_Continue characters; use the `u` flag. */
export const IDENTIFIER_PATTERN = "[\\p{XID_Start}_]\\p{XID_Continue}*";
const IDENTIFIER = new RegExp(`^(?:${IDENTIFIER_PATTERN})$`, "u");

/** Names the type parser reads as constants, never as `Literal` members. */
export const BUILTIN_CONSTANTS: ReadonlySet<string> = new Set(["True", "False", "None"]);

/**
 * Spell a `Literal` type from its members, in the given order.
 *
 * A member prints bare when it reads back as a name, else JSON-quoted; members are
 * separated by `", "`. The type parser reads the result back.
 *
 * Example: `literalLabel(["go", "no go", "True"])` gives `Literal(go, "no go", "True")`.
 */
export function literalLabel(tags: Iterable<string>): string {
  return "Literal(" + Array.from(tags, literalMember).join(", ") + ")";
}

/** Spell one `Literal` member bare when it reads back as a name, else quoted. */
function literalMember(tag: string): string {
  // The tokenizer's NAME and `str.isidentifier` disagree on a few Unicode characters;
  // a bare member must pass both to read back as the same single name.
  if (NAME_TOKEN.test(tag) && IDENTIFIER.test(tag) && !BUILTIN_CONSTANTS.has(tag)) {
    return tag;
  }
  return JSON.stringify(tag);
}

// --------------------------------------------------------------------------------------- //
// Unions of records
// --------------------------------------------------------------------------------------- //

/**
 * Every union member has the field; `type` is what a read gives, or `null` when the members'
 * types differ and the read is untyped.
 */
export interface FieldRead {
  readonly kind: "read";
  readonly type: Type | null;
}

/** Only some union members have the field: `members`, in the union's member order. */
export interface FieldPartial {
  readonly kind: "partial";
  readonly members: readonly Type[];
}

/** No union member has the field. */
export interface FieldAbsent {
  readonly kind: "absent";
}

/** Return the one value of a single-value `Literal`, else `null`. */
function singleTag(typ: Type): string | null {
  if (typ.tags === undefined || typ.tags.size !== 1) return null;
  return typ.tags.values().next().value!;
}

/** A union's tag fields, and per tag field the member index each tag value selects. */
interface TagInfo {
  readonly fields: readonly string[];
  readonly byTag: Map<string, Map<string, number>>;
}

// A `Type` is not changed once built, so a union's `members` array always gives the same tag
// fields; caching them keeps checking each value from scanning every member again.
const TAG_INFO = new WeakMap<readonly Type[], TagInfo>();

/** Return the cached `TagInfo` of `members`, working it out on first use. */
function tagInfo(members: readonly Type[]): TagInfo {
  let info = TAG_INFO.get(members);
  if (info === undefined) {
    info = { fields: Object.freeze(computeTagFields(members)), byTag: new Map() };
    TAG_INFO.set(members, info);
  }
  return info;
}

/** Return the tag fields shared by `members`, sorted by name. */
function membersTagFields(members: readonly Type[]): readonly string[] {
  // A forged type's `members` may be no array at all; `validateShape` refuses it later.
  if (typeof members !== "object" || members === null) return computeTagFields(members);
  return tagInfo(members).fields;
}

/** Work out the tag fields shared by `members`, sorted by name, without the cache. */
function computeTagFields(members: readonly Type[]): string[] {
  const first = members[0];
  if (first?.fields === undefined || members.some((member) => member.fields === undefined)) {
    return [];
  }
  const qualifying: string[] = [];
  for (const name of [...first.fields.keys()].sort(compareCodeUnits)) {
    const values = new Set<string>();
    const isTag = members.every((member) => {
      const fieldType = member.fields!.get(name);
      if (fieldType === undefined || fieldType.nullable || !member.required?.has(name)) {
        return false;
      }
      const tag = singleTag(fieldType);
      if (tag === null) return false;
      values.add(tag);
      return true;
    });
    if (isTag && values.size === members.length) qualifying.push(name);
  }
  return qualifying;
}

/**
 * Return the fields that tell a union's members apart, sorted by name.
 *
 * A field is a tag when every member declares it as required, not nullable, and a
 * single-value `Literal`, and the values are pairwise distinct. Any tag field selects
 * the same member. A type that is not a union has no tag fields.
 *
 * Example: a union of `{action: Literal(buy), qty: int}` and
 * `{action: Literal(sell), price: float}` gives `["action"]`.
 */
export function unionTagFields(typ: Type): readonly string[] {
  if (typ.members === undefined) return [];
  return membersTagFields(typ.members);
}

/**
 * Return union members in canonical order.
 *
 * Members with a tag field sort by the value of the first tag field by name; otherwise
 * they sort by their canonical label in the bracket spelling (`Optional[int]`), which
 * predates the parenthesized one.
 */
export function canonicalUnionOrder(members: Iterable<Type>): Type[] {
  const all = [...members];
  // `all` is a scratch array, so caching its tag fields would only add a throwaway entry.
  const tagFields = computeTagFields(all);
  if (tagFields.length > 0) {
    // Tag order reads best in labels and manifests, and needs no member labels.
    const field = tagFields[0]!;
    return all.sort((a, b) => compareCodeUnits(memberTag(a, field), memberTag(b, field)));
  }
  return orderedMemberLabels(all).map(([member]) => member);
}

/** Return the single tag a tagged union member holds in `field`. */
function memberTag(member: Type, field: string): string {
  return singleTag(member.fields!.get(field)!)!;
}

/**
 * Return `[member, label, order key]` triples in canonical order, labelling each member
 * once.
 *
 * Labelling once keeps nested untagged unions linear: their order depends on the labels,
 * so ordering and rendering share them. Untagged members sort by their bracket-spelled
 * order key (see `labels`).
 */
function orderedMemberLabels(members: readonly Type[]): [Type, string, string][] {
  const labelled = members.map((member): [Type, string, string] => [member, ...labels(member)]);
  const tagFields = computeTagFields(members);
  if (tagFields.length > 0) {
    const field = tagFields[0]!;
    return labelled.sort(([a], [b]) => compareCodeUnits(memberTag(a, field), memberTag(b, field)));
  }
  return labelled.sort(([, , a], [, , b]) => compareCodeUnits(a, b));
}

/**
 * Pick a union's tag field: `field` when given, else the first by name.
 *
 * @throws RangeError when `typ` is not a tagged union, or `field` is not one of its tag fields.
 */
function tagField(typ: Type, field: string | undefined): string {
  const tagFields = unionTagFields(typ);
  if (tagFields.length === 0) throw new YianRangeError("the type is not a tagged union");
  if (field === undefined) return tagFields[0]!;
  if (!tagFields.includes(field)) {
    throw new YianRangeError(`${reprText(field)} is not a tag field of the union`);
  }
  return field;
}

/**
 * Return the member of the tagged union `typ` whose tag field equals `tag`, or `null` when no
 * member has that tag (a non-string `tag` included). `field` is the tag field to match on; by
 * default the first tag field by name.
 *
 * @throws RangeError when `typ` is not a tagged union, or `field` is not one of its tag fields.
 */
export function unionMemberForTag(typ: Type, tag: unknown, field?: string): Type | null {
  return memberWithTag(typ.members!, tagField(typ, field), tag);
}

/** Return the member whose single-value tag field `field` equals `tag`, or `null`. */
function memberWithTag(members: readonly Type[], field: string, tag: unknown): Type | null {
  const index = tagIndex(members, field, tag);
  return index === null ? null : members[index]!;
}

/**
 * Return the index of the member whose tag field `field` equals `tag`, or `null`; a non-string
 * tag finds no member.
 */
function tagIndex(members: readonly Type[], field: string, tag: unknown): number | null {
  if (typeof tag !== "string") return null;
  const { byTag } = tagInfo(members);
  let indexes = byTag.get(field);
  if (indexes === undefined) {
    indexes = new Map();
    for (const [index, member] of members.entries()) {
      const value = singleTag(member.fields!.get(field)!)!;
      // The first member with a tag wins, as a scan from the front would find it.
      if (!indexes.has(value)) indexes.set(value, index);
    }
    byTag.set(field, indexes);
  }
  return indexes.get(tag) ?? null;
}

/**
 * Return the part of the union `typ` that `keep` selects, keeping its nullability.
 *
 * Each item of `keep` names a member by its tag value (tagged unions only) or is a member
 * `Type` (compared with `typeEquals`); `field` is the tag field tag values refer to, by
 * default the first by name. One selected member gives that member record; several give a
 * smaller union with its members in canonical order. Either is nullable when `typ` is.
 *
 * Example: restricting `Union(Buy, Hold, Sell)` to `["buy", "sell"]` gives `Union(Buy, Sell)`.
 *
 * @throws TypeError when `keep` is a bare string rather than a collection of tags.
 * @throws RangeError when `typ` is not a union, `keep` is empty, or an item is neither a tag
 *   nor a member of `typ`.
 */
export function restrictUnion(typ: Type, keep: Iterable<string | Type>, field?: string): Type {
  if (typeof keep === "string") {
    throw new YianTypeError("restrictUnion keeps a collection of tags, not a bare string");
  }
  if (typ.members === undefined) throw new YianRangeError("only a union can be restricted");
  const members = typ.members;
  let selectedField: string | null = null;
  const selected = new Set<number>();
  for (const item of keep) {
    let index: number | null;
    if (item instanceof Type) {
      index = members.findIndex((member) => typeEquals(member, item));
      if (index === -1) {
        throw new YianRangeError("restrictUnion got a type that is not a union member");
      }
    } else {
      selectedField ??= tagField(typ, field);
      index = tagIndex(members, selectedField, item);
      if (index === null) throw new YianRangeError(`${reprText(item)} is not a tag of the union`);
    }
    selected.add(index);
  }
  if (selected.size === 0) throw new YianRangeError("restrictUnion needs at least one member");
  const indexes = [...selected].sort((a, b) => a - b);
  if (indexes.length === 1) return members[indexes[0]!]!.replace({ nullable: typ.nullable });
  const kept = canonicalUnionOrder(indexes.map((index) => members[index]!));
  return new Type({ kind: ValueKind.OBJECT, members: kept, nullable: typ.nullable });
}

/**
 * Describe reading field `name` on a value of the union type `typ`.
 *
 * When every member has the field, the read's type is the members' type if they are equal
 * ignoring `nullable`, the merged `Literal` if they are all string `Literal`s, and untyped
 * otherwise. It is nullable when any member's field is `Optional` or not required.
 *
 * @returns A `FieldRead` when every member has the field, a `FieldPartial` with the members
 *   that have it when only some do, and a `FieldAbsent` when none do.
 * @throws RangeError when `typ` is not a union.
 */
export function unionField(typ: Type, name: string): FieldRead | FieldPartial | FieldAbsent {
  if (typ.members === undefined) throw new YianRangeError("unionField needs a union type");
  const having = typ.members.filter((member) => member.fields!.has(name));
  if (having.length === 0) return { kind: "absent" };
  if (having.length < typ.members.length) return { kind: "partial", members: having };
  const fieldTypes = having.map((member) => member.fields!.get(name)!);
  const nullable = having.some(
    (member, i) => fieldTypes[i]!.nullable || !member.required?.has(name),
  );
  const strict = fieldTypes.map((fieldType) => fieldType.replace({ nullable: false }));
  if (strict.every((fieldType) => typeEquals(fieldType, strict[0]!))) {
    return { kind: "read", type: strict[0]!.replace({ nullable }) };
  }
  if (strict.every((fieldType) => fieldType.tags !== undefined)) {
    const merged = new Set(strict.flatMap((fieldType) => [...fieldType.tags!]));
    return { kind: "read", type: new Type({ kind: ValueKind.STRING, tags: merged, nullable }) };
  }
  return { kind: "read", type: null };
}

/** Whether `null` satisfies `typ`. */
function admitsNone(typ: Type): boolean {
  return typ.nullable || typ.kind === ValueKind.NONE;
}

/**
 * Whether `file`, `Inbox(T)` or a memory appears anywhere in `typ`: itself, a field, the element,
 * or a member, so some value of `typ` may hold a file, an inbox handle or a memory value, a value
 * that isn't plain JSON. A type without any holds only JSON values, so every value of it is an
 * `Any` value.
 */
export function hasFile(typ: Type): boolean {
  if (typ.kind === ValueKind.FILE || typ.kind === ValueKind.INBOX || typ.kind === ValueKind.MEMORY) return true;
  if (typ.element !== undefined && hasFile(typ.element)) return true;
  if (typ.fields !== undefined && [...typ.fields.values()].some(hasFile)) return true;
  return typ.members !== undefined && typ.members.some(hasFile);
}

/**
 * Whether every non-null value of `typ` holds a file, an inbox handle or a memory value, a value
 * that isn't plain JSON, so none is an `Any` value. An `Inbox(T)` and a memory always count.
 *
 * A list counts when its element is a non-nullable type that requires a file: the empty list
 * is shared by every list type and is not counted as a shared value. A record counts when a
 * required, non-nullable field requires a file; a union when every member does. Load treats
 * such a type as disjoint from `Any`, although a `file` slot reads a file's JSON form (an
 * `Any` value) at runtime, where load can't tell.
 */
export function requiresFile(typ: Type): boolean {
  if (typ.kind === ValueKind.FILE || typ.kind === ValueKind.INBOX || typ.kind === ValueKind.MEMORY) return true;
  if (typ.members !== undefined) return typ.members.every(requiresFile);
  if (isListKind(typ.kind)) {
    const element = typ.element;
    return element !== undefined && !element.nullable && requiresFile(element);
  }
  if (typ.fields !== undefined) {
    return [...typ.fields].some(
      ([name, field]) => typ.required?.has(name) === true && !field.nullable && requiresFile(field),
    );
  }
  return false;
}

/** Whether `typ` is plain `object`: no record, union or dict refinement. */
export function isPlainObject(typ: Type): boolean {
  return (
    typ.kind === ValueKind.OBJECT &&
    typ.fields === undefined &&
    typ.members === undefined &&
    typ.element === undefined
  );
}

/** Whether two closed records can match the same value. */
function recordsOverlap(a: Type, b: Type): boolean {
  const aFields = a.fields!;
  const bFields = b.fields!;
  const aRequired = a.required ?? new Set<string>();
  const bRequired = b.required ?? new Set<string>();
  if (![...aRequired].every((name) => bFields.has(name))) return false;
  if (![...bRequired].every((name) => aFields.has(name))) return false;
  return [...new Set([...aRequired, ...bRequired])].every((name) =>
    typesOverlap(aFields.get(name)!, bFields.get(name)!),
  );
}

/** Whether two numeric types' inclusive intervals share a point; `null` is an open end. */
function boundsIntersect(a: Type, b: Type): boolean {
  const [aLow, aHigh] = a.bounds ?? [null, null];
  const [bLow, bHigh] = b.bounds ?? [null, null];
  // `<=` compares a bigint with a number exactly.
  return (
    (aLow === null || bHigh === null || aLow <= bHigh) &&
    (bLow === null || aHigh === null || bLow <= aHigh)
  );
}

const TEXT_KINDS: ReadonlySet<ValueKind> = new Set([
  ValueKind.STRING,
  ValueKind.DATE,
  ValueKind.DATETIME,
]);
const NUMERIC_KINDS: ReadonlySet<ValueKind> = new Set([ValueKind.INTEGER, ValueKind.NUMBER]);
const OPTIONAL_STR = new Type({ kind: ValueKind.STRING, nullable: true });

/**
 * The record a file's JSON form satisfies; a record overlapping it overlaps `file`. Its
 * fields also type a file's dotted reads.
 */
const FILE_FORM = new Type({
  kind: ValueKind.OBJECT,
  fields: new Map([
    ["uri", Type.scalar(ValueKind.STRING)],
    ["mime", OPTIONAL_STR],
    ["name", OPTIONAL_STR],
  ]),
  required: new Set(["uri", "mime", "name"]),
});

/**
 * Whether some value could satisfy both `a` and `b`.
 *
 * The check is conservative: it may say two types overlap when no value satisfies both,
 * but never the reverse. It decides whether an untagged union's members can be told
 * apart from the data alone. `Any` overlaps every type except `None`, `Inbox(T)` and a memory;
 * an inbox overlaps only another inbox, and a memory only a memory of its type (or null, when
 * both admit it). A dict overlaps every dict, record and plain `object`, as any two lists
 * overlap. Since a `file` slot reads a file's JSON form `{uri, mime, name}`, `file` overlaps
 * plain `object`, `Any`, every dict, and every record that admits that mapping.
 *
 * Example: `{action: Literal(buy), qty: int}` and `{action: Literal(sell), price: float}`
 * do not overlap; `{conviction: float}` overlaps itself.
 */
export function typesOverlap(a: Type, b: Type): boolean {
  if (a.kind === ValueKind.INBOX || b.kind === ValueKind.INBOX) return a.kind === b.kind;
  if (admitsNone(a) && admitsNone(b)) return true;
  if (a.kind === ValueKind.MEMORY || b.kind === ValueKind.MEMORY) return a.kind === b.kind && a.memory === b.memory;
  if (a.kind === ValueKind.ANY || b.kind === ValueKind.ANY) {
    const other = a.kind === ValueKind.ANY ? b : a;
    return other.kind !== ValueKind.NONE;
  }
  if (a.members !== undefined) return a.members.some((member) => typesOverlap(member, b));
  if (b.members !== undefined) return b.members.some((member) => typesOverlap(a, member));
  if (a.fields !== undefined && b.fields !== undefined) return recordsOverlap(a, b);
  if (a.kind === ValueKind.OBJECT && b.kind === ValueKind.OBJECT) {
    // Plain `object` or a dict remains on at least one side. Plain `object` accepts any record,
    // and a dict is taken to overlap every object type, as a list does every list type.
    return isPlainObject(a) || isPlainObject(b) || isDictType(a) || isDictType(b);
  }
  if (isListKind(a.kind) && isListKind(b.kind)) return true;
  if (a.tags !== undefined && b.tags !== undefined) {
    return [...a.tags].some((tag) => b.tags!.has(tag));
  }
  if (a.tags !== undefined || b.tags !== undefined) {
    const [literal, other] = a.tags !== undefined ? [a, b] : [b, a];
    if (other.kind === ValueKind.STRING) return true;
    if (other.kind === ValueKind.DATE || other.kind === ValueKind.DATETIME) {
      return [...literal.tags!].some((tag) => scalarMatches(other.kind, tag));
    }
    return false;
  }
  if (NUMERIC_KINDS.has(a.kind) && NUMERIC_KINDS.has(b.kind)) return boundsIntersect(a, b);
  if (TEXT_KINDS.has(a.kind) && TEXT_KINDS.has(b.kind)) {
    return a.kind === b.kind || a.kind === ValueKind.STRING || b.kind === ValueKind.STRING;
  }
  if ((a.kind === ValueKind.FILE || b.kind === ValueKind.FILE) && a.kind !== b.kind) {
    const other = a.kind === ValueKind.FILE ? b : a;
    // `dict(str, Optional(str))` holds a file's JSON form, and every dict is taken to.
    if (isPlainObject(other) || isDictType(other)) return true;
    return other.fields !== undefined && recordsOverlap(other, FILE_FORM);
  }
  return a.kind === b.kind;
}

// --------------------------------------------------------------------------------------- //
// Scalar type checks / coercion
// --------------------------------------------------------------------------------------- //

/**
 * Return the storage kind a scalar, file, inbox handle, memory value or record infers as, or
 * `null` for anything else.
 */
function inferScalarKind(value: unknown): StorageKind | null {
  if (value === null) return ValueKind.NONE;
  if (typeof value === "boolean") return ValueKind.BOOLEAN;
  if (typeof value === "bigint") return ValueKind.INTEGER;
  if (typeof value === "number") return ValueKind.NUMBER;
  if (typeof value === "string") return ValueKind.STRING;
  if (FileRef.isFileRef(value)) return ValueKind.FILE;
  if (InboxRef.isInboxRef(value)) return ValueKind.INBOX;
  if (MemoryRef.isMemoryRef(value)) return ValueKind.MEMORY;
  if (isRecord(value)) return ValueKind.OBJECT;
  return null;
}

/**
 * Return why `value` is not a valid `declared` (`date` or `datetime`) string, or `null` when
 * it parses.
 */
function temporalError(declared: ValueKind, value: string): string | null {
  try {
    if (declared === ValueKind.DATE) parseDate(value);
    else parseDatetime(value);
  } catch (error) {
    if (error instanceof RangeError) return error.message;
    throw error;
  }
  return null;
}

/**
 * Whether `value` fits the scalar kind `declared`. A `float` slot takes an int (which stays
 * an int); a `file` slot takes a `FileRef` or a file's JSON form, and an `inbox` slot an
 * `InboxRef` or its JSON form.
 */
function scalarMatches(declared: ValueKind, value: unknown): boolean {
  switch (declared) {
    case ValueKind.NONE:
      return value === null;
    case ValueKind.STRING:
      return typeof value === "string";
    case ValueKind.BOOLEAN:
      return typeof value === "boolean";
    case ValueKind.INTEGER:
      return typeof value === "bigint";
    case ValueKind.NUMBER:
      return typeof value === "bigint" || typeof value === "number";
    case ValueKind.DATE:
    case ValueKind.DATETIME:
      return typeof value === "string" && temporalError(declared, value) === null;
    case ValueKind.OBJECT:
      return isRecord(value);
    case ValueKind.FILE:
      return FileRef.isFileRef(value) || isFileForm(value);
    case ValueKind.INBOX:
      return InboxRef.isInboxRef(value) || isInboxForm(value);
    default:
      return false;
  }
}

/**
 * Return `value` as a `declared` slot stores it: `-0` in a `float` slot becomes `0`; a file's
 * JSON form in a `file` slot becomes a `FileRef`, and an inbox handle's in an `inbox` slot an
 * `InboxRef`. Any other value (an int in a `float` slot too) is returned unchanged.
 *
 * @throws TypeCheckError at `path` when a file form's text holds a lone surrogate.
 */
function coerceScalar(declared: ValueKind, value: unknown, path: ValuePath): unknown {
  if (declared === ValueKind.NUMBER && Object.is(value, -0)) return 0;
  if (declared === ValueKind.FILE && isFileForm(value)) {
    for (const field of FILE_FIELDS) rejectNonValue(value[field], [...path, field]);
    return new FileRef(value);
  }
  if (declared === ValueKind.INBOX && isInboxForm(value)) return new InboxRef(value.inbox);
  return value;
}

/**
 * Whether `value` is a file's JSON form: a record with exactly the keys `uri` (text), `mime`
 * and `name` (each text or null).
 */
function isFileForm(value: unknown): value is ValueRecord & FileRefInit {
  if (!isRecord(value) || Object.keys(value).length !== FILE_FIELDS.length) return false;
  if (!FILE_FIELDS.every((field) => Object.hasOwn(value, field))) return false;
  const { uri, mime, name } = value;
  return (
    typeof uri === "string" &&
    (mime === null || typeof mime === "string") &&
    (name === null || typeof name === "string")
  );
}

/**
 * Return why `value` itself can't be a yian value (NaN, or text holding a lone surrogate), or
 * `null`. A container's contents aren't looked at.
 */
function nonValueReason(value: unknown): string | null {
  if (typeof value === "number" && Number.isNaN(value)) return "NaN is not a yian value";
  if (typeof value === "string" && !value.isWellFormed()) {
    return LONE_SURROGATE_REASON;
  }
  return null;
}

/** Refuse NaN or text holding a lone surrogate at `path`; a container passes. */
function rejectNonValue(value: unknown, path: ValuePath): void {
  const reason = nonValueReason(value);
  if (reason !== null) throw new TypeCheckError(reason, { path });
}

/**
 * What the JSON walk does with a `FileRef`, an `InboxRef` or a `MemoryRef`: keep it, write it as
 * its mapping, or refuse it. `object` writes a file or handle as its mapping and refuses a memory,
 * as an `object` slot stores a value: it reads every field, which a memory's recall must not reach.
 */
type FileMode = "keep" | "mapping" | "object" | "refuse";

/** An open list or record in the JSON walk. */
interface JsonFrame {
  readonly container: unknown[] | ValueRecord;
  /** The record's keys, or `null` for a list. */
  readonly keys: readonly string[] | null;
  /** The container's key or index in its parent (`null` for the root). */
  readonly key: string | number | null;
  index: number;
  /** The copy holding the entries read so far, made at the first entry that changes. */
  copy: Value[] | ValueRecord | null;
}

/**
 * Return `root` as a JSON value: `null`, a boolean, a `bigint`, a `number`, text, and lists and
 * records of those, with `FileRef`s, `InboxRef`s and `MemoryRef`s handled as `files` says.
 *
 * `root` is a yian value: one `fromHost` took in, or one yian built. The walk reads entries as
 * plain properties, so a host value with a getter or a `Proxy` must go through `fromHost` first.
 *
 * `-0` becomes `0`, and under `"mapping"` each `FileRef` (the root too) becomes its mapping
 * `{uri, mime, name}`, each `InboxRef` its mapping `{inbox}` and each `MemoryRef` its mapping
 * `{memory}`; `"object"` maps files and handles but refuses a `MemoryRef`. Only the containers on the
 * path to a change are copied; `root` itself is returned when nothing changes, and a container
 * shared by two parents is walked once. The walk uses an explicit stack, so any depth works;
 * nesting depth is left to the boundaries.
 *
 * @throws TypeCheckError at the bad part's path, the first depth-first in order, with the reason
 *   `fromHost` gives: `undefined` or a list hole is `undefined is not a yian value; use null`, NaN
 *   or text holding a lone surrogate (a key: at its record's path) is not a yian value, and so is
 *   anything else (a `Date`, a `Map`, a class instance: `<Name> is not a yian value`); a container
 *   inside itself is `value contains itself` at the entry holding it; a `FileRef`, `InboxRef` or
 *   `MemoryRef` under `"refuse"` is `<valueRepr> is not a JSON value`.
 */
export function jsonPart(root: unknown, path: ValuePath, files: FileMode): Value {
  const stack: JsonFrame[] = [];
  const active = new Set<object>();
  const done = new Map<object, Value>();
  const pathTo = (...keys: (string | number)[]): ValuePath => [
    ...path,
    ...framePath(stack),
    ...keys,
  ];
  /** Throw `message` at the entry `key` of the top frame (`null`: the root). */
  const fail = (key: string | number | null, message: string): never => {
    // The path is built only on a throw.
    throw new TypeCheckError(message, { path: key === null ? path : pathTo(key) });
  };

  /** Return what `value` stores as, or `undefined` once its container's frame is pushed. */
  const enter = (value: unknown, key: string | number | null): Value | undefined => {
    const reason = nonValueReason(value);
    if (reason !== null) fail(key, reason);
    if (value === null || typeof value === "boolean" || typeof value === "bigint") return value;
    if (typeof value === "string") return value;
    if (typeof value === "number") return Object.is(value, -0) ? 0 : value;
    if (FileRef.isFileRef(value)) {
      if (files === "keep") return value;
      if (files === "mapping" || files === "object") return { uri: value.uri, mime: value.mime, name: value.name };
      return fail(key, `${valueRepr(value)} is not a JSON value`);
    }
    if (InboxRef.isInboxRef(value)) {
      if (files === "keep") return value;
      if (files === "mapping" || files === "object") return { inbox: value.inbox };
      return fail(key, `${valueRepr(value)} is not a JSON value`);
    }
    if (MemoryRef.isMemoryRef(value)) {
      if (files === "keep") return value;
      if (files === "mapping") return memoryForm(value);
      return fail(key, `${valueRepr(value)} is not a JSON value`);
    }
    if (isList(value) || isRecord(value)) {
      if (active.has(value)) fail(key, "value contains itself");
      const finished = done.get(value);
      if (finished !== undefined) return finished;
      const keys = isList(value) ? null : Object.keys(value);
      stack.push({ container: value, keys, key, index: 0, copy: null });
      active.add(value);
      return undefined;
    }
    return fail(key, notAValueReason(value));
  };

  /** Record that `frame`'s last-read entry, holding `original`, stores `stored`. */
  const settle = (frame: JsonFrame, original: unknown, stored: Value): void => {
    const index = frame.index - 1;
    if (frame.copy === null) {
      if (Object.is(stored, original)) return;
      if (frame.keys === null) {
        frame.copy = (frame.container as Value[]).slice(0, index);
      } else {
        const copy: ValueRecord = {};
        const container = frame.container as ValueRecord;
        for (const name of frame.keys.slice(0, index)) setField(copy, name, container[name]!);
        frame.copy = copy;
      }
    }
    if (Array.isArray(frame.copy)) frame.copy.push(stored);
    else setField(frame.copy, frame.keys![index]!, stored);
  };

  const rootValue = enter(root, null);
  if (rootValue !== undefined) return rootValue;
  for (;;) {
    const frame = stack[stack.length - 1]!;
    const size = frame.keys === null ? (frame.container as unknown[]).length : frame.keys.length;
    if (frame.index < size) {
      const index = frame.index++;
      const key = frame.keys === null ? index : frame.keys[index]!;
      if (typeof key === "string" && !key.isWellFormed()) {
        throw new TypeCheckError(LONE_SURROGATE_REASON, { path: pathTo() });
      }
      const child = (frame.container as Record<string | number, unknown>)[key];
      const stored = enter(child, key);
      if (stored !== undefined) settle(frame, child, stored);
      continue;
    }
    stack.pop();
    active.delete(frame.container);
    const result = frame.copy ?? (frame.container as Value);
    done.set(frame.container, result);
    const parent = stack[stack.length - 1];
    if (parent === undefined) return result;
    settle(parent, frame.container, result);
  }
}

// --------------------------------------------------------------------------------------- //
// Constructors
// --------------------------------------------------------------------------------------- //

/**
 * Wrap a value in the `TypedValue` of its natural kind, inferring the kind.
 *
 * A `TypedValue` is returned as is, so the call is idempotent. Any other value is first walked
 * as a JSON value with files kept (see `jsonPart`): `-0` becomes `0` at any depth, and a part
 * that isn't a yian JSON value is refused. `file` is never inferred from a record or text;
 * only a `FileRef` is a file, and likewise only an `InboxRef` is an `inbox`. A list of text,
 * bools, ints or records infers its list kind, a list of ints and floats is `list[float]` (each
 * int stays an int), and an empty or mixed list is `list[Any]`.
 *
 * Example: `buildValue([1n, 2.5])` gives a `list[float]` holding `[1n, 2.5]`.
 *
 * @throws TypeCheckError when the value is not a scalar, `FileRef`, list or record (`cannot
 *   wrap value of type 'Date'`), or a part of it is not a JSON value.
 */
export function buildValue(value: unknown): TypedValue {
  if (value instanceof TypedValue) return value;
  if (inferScalarKind(value) === null && !isList(value)) {
    throw new TypeCheckError(`cannot wrap value of type ${reprText(jsTypeName(value))}`);
  }
  const json = jsonPart(value, [], "keep");
  const kind = inferScalarKind(json);
  return kind === null ? inferList(json as Value[]) : new TypedValue(kind, json);
}

/** Wrap a list in the list kind its items infer (see `buildValue`). */
function inferList(items: Value[]): TypedValue {
  if (items.length === 0) return new TypedValue(ValueKind.LIST_ANY, items);
  const kinds = new Set(items.map(inferScalarKind));
  const only = (kind: StorageKind) => kinds.size === 1 && kinds.has(kind);
  if (kinds.has(null)) return new TypedValue(ValueKind.LIST_ANY, items);
  if (only(ValueKind.STRING)) return new TypedValue(ValueKind.LIST_STRING, items);
  if (only(ValueKind.BOOLEAN)) return new TypedValue(ValueKind.LIST_BOOLEAN, items);
  if (only(ValueKind.INTEGER)) return new TypedValue(ValueKind.LIST_INTEGER, items);
  if ([...kinds].every((kind) => kind === ValueKind.INTEGER || kind === ValueKind.NUMBER)) {
    return new TypedValue(ValueKind.LIST_NUMBER, items);
  }
  if (only(ValueKind.OBJECT)) return new TypedValue(ValueKind.LIST_OBJECT, items);
  return new TypedValue(ValueKind.LIST_ANY, items);
}

/**
 * Wrap `value` as a `TypedValue` of `declared`, throwing on a type mismatch.
 *
 * This is the write-boundary check against each declared type, so a node returning the wrong
 * type fails at the write rather than downstream. NaN and text holding a lone surrogate are
 * refused at any depth. An int filling a `float` slot stays an int at any depth: a `float`
 * slot given an int stores kind `int`, a `list(float)` keeps its int items, and a record's
 * `float` field keeps the int. Conversions apply at any depth (a record field, a list item):
 * `-0` in a `float` slot becomes `0`; a file's JSON form `{uri, mime, name}` (exactly those
 * keys) filling a `file` slot becomes a `FileRef`; an inbox handle's JSON form `{inbox}`
 * (exactly that key) filling an `Inbox(T)` slot becomes an `InboxRef`; and a `FileRef` nested
 * in an `object` value or `list(object)` item becomes that mapping, copying only the
 * containers on its path.
 *
 * `Any` accepts any non-null JSON value and stores it in its natural kind (a list as
 * `list[Any]`); its one conversion is `-0` to `0` at any depth, as in an `object` value. An
 * `object` value, a `list(object)` item and a `list[Any]` item must be JSON values (see
 * `jsonPart`); a `FileRef` or `InboxRef` is not one, so it fails anywhere in an `Any` or
 * `list[Any]` value, and a bare handle fails an `object` slot.
 * A record keeps the value's key order.
 *
 * `declared` is a `Type`, or a bare `ValueKind` for a scalar or flat list. A `TypedValue`
 * input is unwrapped to its value first.
 *
 * Example: `buildValueAs(ValueKind.NUMBER, 7n)` gives an `int` holding `7n`.
 *
 * @throws TypeCheckError at the failing value's path when the value does not satisfy
 *   `declared`: a wrong scalar, a value outside a `Literal`, an out-of-range number, a record
 *   with missing or unknown fields, a union value with a missing or unknown tag or matching no
 *   member, a bad list element, or a part that is not a JSON value where one is required.
 */
export function buildValueAs(declared: ValueKind | Type, value: unknown): TypedValue {
  const typ = declared instanceof Type ? declared : Type.scalar(declared);
  return buildForType(typ, value instanceof TypedValue ? value.value : value, []);
}

/**
 * Check `value` against `typ` at `path` (relative to the checked root) and return it as `typ`
 * stores it.
 *
 * @throws TypeCheckError at `path` or the failing descendant's path.
 */
function buildForType(typ: Type, value: unknown, path: ValuePath): TypedValue {
  rejectNonValue(value, path);
  if (typ.bounds !== undefined) {
    validateNumericBounds(typ.kind, typ.bounds);
    const [low, high] = typ.bounds;
    // `<` and `>` compare a bigint with a number exactly; an open end admits its infinity.
    if (scalarMatches(typ.kind, value)) {
      const number = value as bigint | number;
      const below = low !== null && number < low;
      const above = high !== null && number > high;
      if (below || above) {
        let message: string;
        if (low !== null && high !== null) {
          const bounds = `(${boundText(low)}, ${boundText(high)})`;
          message = `is outside inclusive ${typ.kind} bounds ${bounds}`;
        } else if (below) {
          message = `is below the inclusive ${typ.kind} minimum ${boundText(low)}`;
        } else {
          message = `is above the inclusive ${typ.kind} maximum ${boundText(high)}`;
        }
        throw new TypeCheckError(`${floatSpelledRepr(value)} ${message}`, { path });
      }
    }
  }

  if (value === null && typ.nullable) return new TypedValue(ValueKind.NONE, null);

  if (typ.members !== undefined) return buildForUnion(typ, value, path);

  if (typ.tags !== undefined) {
    if (typeof value !== "string" || !typ.tags.has(value)) {
      const label = literalLabel([...typ.tags].sort(compareCodeUnits));
      throw new TypeCheckError(`${floatSpelledRepr(value)} is not one of ${label}`, { path });
    }
    return new TypedValue(ValueKind.STRING, value);
  }

  if (typ.fields !== undefined) {
    const fields = typ.fields;
    if (!isRecord(value)) {
      throw new TypeCheckError(`${floatSpelledRepr(value)} is not an object for a record type`, {
        path,
      });
    }
    const missing = [...(typ.required ?? [])]
      .filter((name) => !Object.hasOwn(value, name))
      .sort(compareCodeUnits);
    if (missing.length > 0) {
      throw new TypeCheckError(`record missing required fields: ${shownNames(missing)}`, {
        path: [...path, missing[0]!],
      });
    }
    const names = Object.keys(value);
    const unknown = names.filter((name) => !fields.has(name)).sort(compareCodeUnits);
    if (unknown.length > 0) {
      throw new TypeCheckError(`record has unknown fields: ${shownNames(unknown)}`, {
        path: [...path, unknown[0]!],
      });
    }
    // Each field stores its checked value, so a nested slot converts as a top one does.
    const record: ValueRecord = {};
    for (const name of names) {
      setField(record, name, buildForType(fields.get(name)!, value[name], [...path, name]).value);
    }
    return new TypedValue(ValueKind.OBJECT, record);
  }

  if (isListKind(typ.kind) && typ.element !== undefined) {
    if (!isList(value)) {
      const label = canonicalTypeLabel(typ);
      throw new TypeCheckError(`${floatSpelledRepr(value)} is not a list for declared ${label}`, {
        path,
      });
    }
    const items: Value[] = [];
    // An index loop, not `map`, so a hole is checked as `undefined`.
    for (let index = 0; index < value.length; index++) {
      items.push(buildForType(typ.element, value[index], [...path, index]).value);
    }
    return new TypedValue(typ.kind as StorageKind, items);
  }

  if (typ.kind === ValueKind.ANY) {
    if (value === null) {
      throw new TypeCheckError("null does not match declared type Any", { path });
    }
    const json = jsonPart(value, path, "refuse");
    return new TypedValue(isList(json) ? ValueKind.LIST_ANY : inferScalarKind(json)!, json);
  }

  if (typ.kind === ValueKind.MEMORY) return buildMemory(typ, value, path);

  // Named by its label, since the bare kind `inbox` isn't a type an author can write.
  if (typ.kind === ValueKind.INBOX && !scalarMatches(typ.kind, value)) {
    const label = canonicalTypeLabel(typ);
    throw new TypeCheckError(`${floatSpelledRepr(value)} does not match declared type ${label}`, {
      path,
    });
  }

  return buildScalarOrList(typ.kind, value, path);
}

/**
 * Check `value` against the memory type `typ` at `path`: a `MemoryRef` whose contract type is
 * `typ`'s. Its JSON form is refused: only a read of yian's own JSON turns one back into a memory
 * (`normalizeFiles` at a memory position), where a run reads its START inputs commit, a loop's
 * carried record, or a call, map or loop child's seed, so no value a node computes can forge one.
 *
 * The message names the types only, never the value, which may hold a memory's recall.
 *
 * @throws RangeError when `typ` names no memory type.
 * @throws TypeCheckError naming the declared type, and the value's own memory type when only that
 *   differs.
 */
function buildMemory(typ: Type, value: unknown, path: ValuePath): TypedValue {
  typ.validateShape();
  const declared = `declared type ${canonicalTypeLabel(typ)}`;
  if (!MemoryRef.isMemoryRef(value)) {
    throw new TypeCheckError(`a value that isn't a memory does not match ${declared}`, { path });
  }
  if (value.type !== typ.memory) {
    throw new TypeCheckError(`a ${value.type} memory does not match ${declared}`, { path });
  }
  return new TypedValue(ValueKind.MEMORY, value);
}

/**
 * Check `value` against the member of the union `typ` it belongs to, at `path`, and return it
 * stored as an object.
 *
 * A tagged union selects the member by its first tag field; an untagged union takes the first
 * member the value satisfies.
 *
 * @throws TypeCheckError when the value is not a record, its tag is missing or unknown, or it
 *   fails the selected member (or every member, a `NoUnionMember`).
 */
function buildForUnion(typ: Type, value: unknown, path: ValuePath): TypedValue {
  if (!isRecord(value)) {
    throw new TypeCheckError(`${floatSpelledRepr(value)} is not an object for a union type`, {
      path,
    });
  }
  const members = typ.members!;
  const tagged = taggedMember(members, value);
  if (tagged !== null) {
    const [field, member] = tagged;
    if (!Object.hasOwn(value, field)) {
      const expected = writeAsText(tagValues(members, field));
      throw new TypeCheckError(
        `missing tag field ${reprText(field)} (expected one of ${expected})`,
        { path: [...path, field] },
      );
    }
    if (member === null) {
      const expected = writeAsText(tagValues(members, field));
      throw new TypeCheckError(
        `${floatSpelledRepr(value[field])} is not a tag of the union (expected one of ${expected})`,
        { path: [...path, field] },
      );
    }
    return buildForType(member, value, path);
  }
  const reasons: string[] = [];
  for (const member of members) {
    try {
      return buildForType(member, value, path);
    } catch (error) {
      if (!(error instanceof TypeCheckError)) throw error;
      // A nested union contributes its summary and each label is cut, so the message grows only
      // with the number of members.
      const reason = error instanceof NoUnionMember ? error.summary : error.message;
      reasons.push(`${shownLabel(member)}: ${reason}`);
    }
  }
  const summary = `value matches no member of ${shownLabel(typ)}`;
  throw new NoUnionMember(`${summary}: ${reasons.join("; ")}`, summary, path);
}

/** Return `typ`'s canonical label for a message, cut to the shown-value cap by `cutText`. */
function shownLabel(typ: Type): string {
  return cutText(canonicalTypeLabel(typ), current().maxShownValueChars);
}

/**
 * Return a tagged union's first tag field and the member `value`'s tag selects (`null` when
 * that field is missing or holds an unknown tag), or `null` when the members share no tag
 * field (an untagged union).
 */
function taggedMember(
  members: readonly Type[],
  value: ValueRecord,
): [string, Type | null] | null {
  const tagFields = membersTagFields(members);
  if (tagFields.length === 0) return null;
  const field = tagFields[0]!;
  const member = Object.hasOwn(value, field) ? memberWithTag(members, field, value[field]) : null;
  return [field, member];
}

/** Return the sorted values of one tag field across union members. */
function tagValues(members: readonly Type[], field: string): string[] {
  return members.map((member) => singleTag(member.fields!.get(field)!)!).sort(compareCodeUnits);
}

/**
 * A value matches no member of an untagged union; `summary` is the message without the
 * per-member reasons. Its `name` stays `TypeCheckError`, so it reads as that class.
 */
class NoUnionMember extends TypeCheckError {
  readonly summary: string;

  constructor(message: string, summary: string, path: ValuePath) {
    super(message, { path });
    this.summary = summary;
  }
}

/**
 * Check `value` against the plain scalar or flat-list kind `declared` at `path` and return it
 * as `declared` stores it.
 *
 * @throws TypeCheckError at `path`, or at an element's index for a flat-list element.
 */
function buildScalarOrList(declared: ValueKind, value: unknown, path: ValuePath): TypedValue {
  if (isListKind(declared)) {
    const label = kindLabel(declared);
    if (!isList(value)) {
      throw new TypeCheckError(`${floatSpelledRepr(value)} is not a list for declared ${label}`, {
        path,
      });
    }
    const kind = declared as StorageKind;
    const element = listElementKind(declared);
    if (element === null) return new TypedValue(kind, jsonPart(value, path, "refuse"));
    const items: unknown[] = [];
    for (let index = 0; index < value.length; index++) {
      let item = value[index];
      rejectNonValue(item, [...path, index]);
      if (!scalarMatches(element, item)) {
        throw new TypeCheckError(
          `list element ${floatSpelledRepr(item)} is not ${element} (declared ${label})`,
          { path: [...path, index] },
        );
      }
      if (element === ValueKind.OBJECT) item = jsonPart(item, [...path, index], "object");
      items.push(item);
    }
    // Converting in a second pass checks every item first.
    const coerced = items.map((item, index) => coerceScalar(element, item, [...path, index]));
    return new TypedValue(kind, coerced as Value[]);
  }

  if (!scalarMatches(declared, value)) {
    let message = `${floatSpelledRepr(value)} does not match declared type ${declared}`;
    const temporal = declared === ValueKind.DATE || declared === ValueKind.DATETIME;
    if (temporal && typeof value === "string") message += `: ${temporalError(declared, value)}`;
    throw new TypeCheckError(message, { path });
  }
  // The stored kind follows the value, so a `float` carrier never holds a bigint.
  if (declared === ValueKind.NUMBER && typeof value === "bigint") {
    return new TypedValue(ValueKind.INTEGER, value);
  }
  const stored = declared === ValueKind.OBJECT ? jsonPart(value, path, "object") : value;
  return new TypedValue(declared as StorageKind, coerceScalar(declared, stored, path) as Value);
}

/**
 * Return `value` with only its file and object representation read as `typ` reads it.
 *
 * At a `file` position a file's JSON form becomes a `FileRef`, at an `Inbox(T)` position an inbox
 * handle's JSON form becomes an `InboxRef`, and at a memory position a memory value's JSON form
 * becomes a `MemoryRef`, which only a read of yian's own run log may ask; at an `object` position (a plain `object`
 * value, a `list(object)` item, an `object` record field) each nested `FileRef` becomes its
 * mapping. Nothing else converts: an int at a `float` position stays an int, and a
 * value that doesn't fit `typ` is walked as far as it fits and otherwise kept. A union member
 * is picked as `buildValueAs` picks it: by its tag, else the first member the value
 * satisfies. Only the containers on the path to a change are copied; `value` itself is
 * returned when nothing changes (always so when `typ` has no `file` and no `object` position).
 *
 * An `object` position reads its value with the write check's JSON walk, so a `-0` there
 * becomes `0` as the write check stores it, and a value there that isn't a JSON value (NaN, a
 * container inside itself, a non-JSON part) is kept whole.
 *
 * Example: with `Rec` the record `{f: file, n: float}`,
 * `normalizeFiles(Rec, {f: {uri: "a", mime: null, name: null}, n: 1n})` gives
 * `{f: new FileRef({uri: "a"}), n: 1n}`.
 */
export function normalizeFiles(typ: Type, value: Value): Value {
  if (value === null || !readsFiles(typ)) return value;
  if (typ.members !== undefined) {
    const member = unionMemberOf(typ, value);
    return member === null ? value : normalizeFiles(member, value);
  }
  if (typ.fields !== undefined) {
    if (!isRecord(value)) return value;
    const changed = new Map<string, Value>();
    for (const [name, field] of typ.fields) {
      if (!Object.hasOwn(value, name)) continue;
      const normalized = normalizeFiles(field, value[name]!);
      if (!Object.is(normalized, value[name])) changed.set(name, normalized);
    }
    if (changed.size === 0) return value;
    const copy: ValueRecord = {};
    for (const name of Object.keys(value)) {
      setField(copy, name, changed.has(name) ? changed.get(name)! : value[name]!);
    }
    return copy;
  }
  if (isListKind(typ.kind)) {
    if (!isList(value)) return value;
    // `readsFiles` admits a list only with an element type or as a flat `list(object)`.
    const element = typ.element ?? Type.scalar(ValueKind.OBJECT);
    const items = (value as Value[]).map((item) => normalizeFiles(element, item));
    return items.every((item, index) => Object.is(item, value[index])) ? value : items;
  }
  if (typ.kind === ValueKind.FILE) {
    if (!isFileForm(value)) return value;
    // A form whose text holds a lone surrogate isn't a yian value, so it is kept.
    const fits = FILE_FIELDS.every((name) => nonValueReason(value[name]) === null);
    return fits ? new FileRef(value) : value;
  }
  if (typ.kind === ValueKind.INBOX) return isInboxForm(value) ? new InboxRef(value.inbox) : value;
  if (typ.kind === ValueKind.MEMORY) return memoryFromForm(value) ?? value;
  if (typ.kind === ValueKind.OBJECT && (isList(value) || isRecord(value))) {
    try {
      return jsonPart(value, [], "object");
    } catch (error) {
      if (error instanceof TypeCheckError) return value;
      throw error;
    }
  }
  return value;
}

/**
 * Return `typed` with its value read through `typ` by `normalizeFiles`; a `null` `typ` reads
 * nothing.
 *
 * A decoded value holds each file as its JSON form unless its whole kind is `file`; reading it
 * through the type it was written as turns each one back into a `FileRef`. The result keeps
 * `typed`'s kind and writes the same wire form. `typed` itself is returned when nothing
 * changes.
 *
 * Example: with `typ` the type `list(file)` and `form` a file's JSON form,
 * `normalizeTypedFiles(typ, new TypedValue("list[Any]", [form]))` holds `[new FileRef(form)]`.
 */
export function normalizeTypedFiles(typ: Type | null, typed: TypedValue): TypedValue {
  if (typ === null) return typed;
  const value = normalizeFiles(typ, typed.value);
  return Object.is(value, typed.value) ? typed : new TypedValue(typed.kind, value);
}

const READS_FILES = new WeakMap<Type, boolean>();

/**
 * Whether `typ` has a `file`, `Inbox(T)`, memory, unrefined `object` or dict position at any depth,
 * so reading a value through it may change how a file, inbox handle or memory value is held. Unlike
 * `hasFile`, it also counts plain `object`, a dict and flat `list(object)`, whose nested `FileRef`s
 * are read as mappings.
 */
function readsFiles(typ: Type): boolean {
  // `normalizeFiles` asks this of the same types for every item, so the answer is kept per type.
  let reads = READS_FILES.get(typ);
  if (reads === undefined) {
    reads = computeReadsFiles(typ);
    READS_FILES.set(typ, reads);
  }
  return reads;
}

/** `readsFiles` without the cache for `typ` itself. */
function computeReadsFiles(typ: Type): boolean {
  if (typ.kind === ValueKind.FILE || typ.kind === ValueKind.INBOX || typ.kind === ValueKind.MEMORY) return true;
  // A dict's values are read as plain `object`'s are: nested files as their mappings.
  if (isPlainObject(typ) || isDictType(typ)) return true;
  if (typ.kind === ValueKind.LIST_OBJECT && typ.element === undefined) return true;
  if (typ.element !== undefined && readsFiles(typ.element)) return true;
  if (typ.fields !== undefined && [...typ.fields.values()].some(readsFiles)) return true;
  return typ.members !== undefined && typ.members.some(readsFiles);
}

/**
 * Return the member of the union `typ` that `buildValueAs` checks `value` against, or `null`
 * when the value is not a record, has a missing or unknown tag, or matches no member.
 *
 * A tagged union's member comes from `taggedMember`, as in `buildForUnion`. For an untagged
 * union it builds the value against each member again, deliberately: the first member it
 * satisfies is the one the write check took.
 */
function unionMemberOf(typ: Type, value: Value): Type | null {
  if (!isRecord(value)) return null;
  const tagged = taggedMember(typ.members!, value);
  if (tagged !== null) return tagged[1];
  for (const member of typ.members!) {
    try {
      buildForType(member, value, []);
    } catch (error) {
      if (error instanceof TypeCheckError) continue;
      throw error;
    }
    return member;
  }
  return null;
}
