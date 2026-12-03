/**
 * The host layer: the fills a host passes `loadFlow` in code (`fill`, `fillText`, `id`), checked,
 * and written once as the text of one more filling, the outermost, which a run records as its
 * source's root (`<fill>`) and a resume reads back; and the file such a root fills (`filledRoot`).
 *
 * Knows about: compose's flow templates, helpers and source layer, defaults, typesys, and the
 * `FlowSource` type of `runtime/log`.
 */

import { current } from "../defaults.ts";
import type { FlowSource } from "../runtime/log.ts";
import { YianRangeError, YianTypeError } from "../typesys/errors.ts";
import {
  FileRef,
  fromHost,
  InboxRef,
  isList,
  isRecord,
  MemoryRef,
  type Value,
  type ValueRecord,
} from "../typesys/values.ts";
import { LoadDiagnostics } from "./helpers/errors.ts";
import { parseYamlLiteral } from "./source/index.ts";
import { isPlainId, parseLayer, PLAIN_ID_RULE, TEMPLATE_REF } from "./template.ts";

/** A byte order mark at the start of a text. */
const BOM = /^\uFEFF/;

/** The host layer's name: its key in a run's recorded source, and how messages name it. */
export const FILL_LAYER = "<fill>";

/**
 * Return the key of the file `source`'s root fills when the root is a host layer, the file a host
 * or a person named; else the root's own key.
 */
export function filledRoot(source: FlowSource): string {
  if (source.root !== FILL_LAYER) return source.root;
  const refs = Object.entries(source.files[FILL_LAYER]?.refs ?? {});
  return refs.find(([ref]) => ref.startsWith(TEMPLATE_REF))?.[1] ?? source.root;
}

/** What a host fills a flow with: `loadFlow`'s `fill` as yian values, its `fillText`, and its `id`. */
export interface HostFills {
  readonly fill: ReadonlyMap<string, Value>;
  /** `fillText`, its BOM dropped and its line breaks LF, as the host layer holds it. */
  readonly fillText: { readonly text: string; readonly label: string } | null;
  readonly id: string | null;
}

/**
 * Return what `loadFlow`'s `fill`, `fillText` and `id` give, checked, or null when they add no
 * layer. `fill` is a record of plain values, each taken as `fromHost` takes a value; `fillText` is
 * one YAML document, a mapping, read under a filling's rules with no tag. Fill text with no entry
 * (empty, or comments only) fills nothing.
 *
 * @throws TypeError for a fill value that is a file, inbox or memory ref, or no plain value; for
 *   `fillText` that isn't `{text, label}`, both text; or for an id that isn't text.
 * @throws RangeError for an id that isn't plain (`isPlainId`), or one with no fill.
 * @throws LoadError, located in `fillText`, for text that isn't one plain YAML mapping of fills.
 */
export function hostFills(options: {
  fill?: Readonly<Record<string, unknown>> | null;
  fillText?: { readonly text: string; readonly label: string } | null;
  id?: string | null;
}): HostFills | null {
  const fill = new Map<string, Value>();
  if (options.fill != null) {
    const record = fromHost(options.fill, "fill");
    if (!isRecord(record)) throw new YianTypeError("fill must be a record of hole names to values");
    for (const [name, value] of Object.entries(record)) {
      refuseRefs(value, `fill.${name}`);
      fill.set(name, value);
    }
  }
  let fillText = options.fillText ?? null;
  if (fillText !== null) {
    const { text, label } = typeof fillText === "object" ? fillText : { text: null, label: null };
    if (typeof text !== "string" || typeof label !== "string") {
      throw new YianTypeError("fillText must be {text, label}, each of them text");
    }
    fillText = { text: text.replace(BOM, "").replace(/\r\n?/g, "\n"), label };
    if (Object.keys(checkFillText(fillText)).length === 0) fillText = null;
  }
  const id = options.id ?? null;
  if (id !== null && typeof id !== "string") throw new YianTypeError("id must be text");
  const empty = fill.size === 0 && fillText === null;
  if (id !== null) {
    if (!isPlainId(id)) {
      throw new YianRangeError(
        `id must be ${PLAIN_ID_RULE}`,
      );
    }
    if (empty) throw new YianRangeError("id names a filled flow; pass fill or fillText with at least one value");
  }
  return empty && id === null ? null : { fill, fillText, id };
}

/**
 * Throw for a file, inbox or memory ref anywhere in `value`, the fill `where` names: a fill is
 * written into the host layer's text as plain data.
 */
function refuseRefs(value: Value, where: string): void {
  const stack = [value];
  while (stack.length > 0) {
    const next = stack.pop()!;
    const kind = FileRef.isFileRef(next)
      ? "FileRef"
      : InboxRef.isInboxRef(next)
        ? "InboxRef"
        : MemoryRef.isMemoryRef(next)
          ? "MemoryRef"
          : null;
    if (kind !== null) {
      const fix = "a fill is text, a number, a boolean, null, a list or a record";
      throw new YianTypeError(`${where}: a ${kind} is not a fill value; ${fix}`);
    }
    if (isList(next)) stack.push(...(next as Value[]));
    else if (isRecord(next)) stack.push(...Object.values(next));
  }
}

/**
 * Check `fillText` is one YAML document with no directive or document marker, a mapping, read
 * under a filling's rules through `parseLayer` (a `{{` only as the escape, each key once) with no
 * tag at all, and return its fills by name (none for no YAML node).
 *
 * @throws LoadError located in the text.
 */
function checkFillText(fillText: { readonly text: string; readonly label: string }): ValueRecord {
  const { label, text } = fillText;
  const diagnostics = new LoadDiagnostics(label, text);
  // Named by its label, `--fill-file`'s path on the command line.
  if (/^(%|---(\s|$)|\.\.\.(\s|$))/m.test(text)) {
    throw diagnostics.error(`${label} is one YAML document, with no \`%\` directive and no \`---\` or \`...\` marker`);
  }
  // A key given twice is an error here, never last-wins: `fillText` is `--fill-file`'s text.
  const document = parseLayer(text, label, undefined, { fills: true });
  if (document.includes.length > 0) {
    const message = `${label} is plain YAML; \`!include\` reads a file only in a filling file`;
    throw diagnostics.error(message, { range: document.includes[0]!.range });
  }
  const value = document.root._valueView();
  if (value !== null && !isRecord(value)) {
    throw diagnostics.error(`${label} is a YAML mapping of hole names to values`, { range: document.root.range });
  }
  return value ?? {};
}

/**
 * Write the host layer's text, which a live load reads back and a run records, so a resume reads
 * the same values: `id:` (with an id); `template:`, `./` and `rootName` less a final `.yaml`, bound
 * to the root's text and never read from disk; `verbatim:`, one line per `fill` entry in order;
 * then `fill:`, `fillText`'s own text with its BOM dropped, its line breaks LF and each line two
 * spaces in, its ending kept.
 *
 * @throws LoadError, unlocated, when the text would pass `YIAN_MAX_INCLUDE_BYTES`.
 */
export function writeHostLayer(fills: HostFills, rootName: string): string {
  const limit = current().maxIncludeBytes;
  const lines: string[] = [];
  if (fills.id !== null) lines.push(`id: ${plainOrQuoted(fills.id)}`);
  lines.push(`template: ${plainOrQuoted(`./${rootName.replace(/\.yaml$/, "")}`)}`);
  if (fills.fill.size > 0) {
    lines.push("verbatim:");
    // A plain `<<` is a merge key, which a filling refuses; quoted, it is a name with no hole.
    for (const [name, value] of fills.fill) {
      lines.push(`  ${name === "<<" ? quoted(name) : plainOrQuoted(name)}: ${writeValue(value, limit)}`);
    }
  }
  let text = `${lines.join("\n")}\n`;
  if (fills.fillText !== null) text += `fill:\n${indented(fills.fillText.text)}`;
  if (new TextEncoder().encode(text).length > limit) throw new LoadDiagnostics().error(tooManyFills(limit));
  return text;
}

/** The refusal of a host layer whose text passes `limit` bytes. */
function tooManyFills(limit: number): string {
  return `the host layer's fills are larger than ${limit} bytes (YIAN_MAX_INCLUDE_BYTES); pass fewer or shorter fills`;
}

/** `text` two spaces in, its BOM dropped and its line breaks LF; a blank line stays blank, and its ending is kept. */
function indented(text: string): string {
  return text
    .replace(BOM, "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => (line === "" ? "" : `  ${line}`))
    .join("\n");
}

/** Write `text` plain when YAML reads it back as the same text, else quoted. */
function plainOrQuoted(text: string): string {
  try {
    if (text !== "" && text.trim() === text && parseYamlLiteral(text) === text) return text;
  } catch {
    // Not one plain YAML scalar: quote it.
  }
  return quoted(text);
}

/**
 * Quote `text` as YAML reads it back exactly: JSON's quoting, which YAML's double quotes read the
 * same, with YAML escapes for what JSON leaves raw and a flow file refuses (DEL, the C1 controls,
 * U+FFFE and U+FFFF) or a reader of the recorded layer wouldn't see (format characters, the BOM
 * among them, and the line and paragraph separators).
 */
function quoted(text: string): string {
  return JSON.stringify(text).replace(/[\u007F-\u009F\u2028\u2029\uFFFE\uFFFF\p{Cf}]/gu, (char) => {
    const code = char.codePointAt(0)!;
    const hex = code.toString(16).toUpperCase();
    if (code <= 0xff) return `\\x${hex.padStart(2, "0")}`;
    return code <= 0xffff ? `\\u${hex.padStart(4, "0")}` : `\\U${hex.padStart(8, "0")}`;
  });
}

/**
 * Write `value`, a host's value (`fromHost`), as one line of YAML that reads back as the same
 * value: text double-quoted, lists and records written `[...]` and `{...}`, a record's keys quoted,
 * a float with a `.` or an exponent. Nothing in it is escaped for yian: the host layer's
 * `verbatim:` map is read with the `{{` reader off, and its strings are never text templates. An
 * explicit stack, so any depth writes.
 *
 * @throws LoadError, unlocated, once the line passes `limit` characters (a UTF-8 byte count is
 *   never smaller).
 */
export function writeValue(value: Value, limit = Number.POSITIVE_INFINITY): string {
  let text = "";
  const stack: (string | { readonly value: Value })[] = [{ value }];
  while (stack.length > 0) {
    const next = stack.pop()!;
    if (typeof next === "string") {
      text += next;
    } else if (isList(next.value)) {
      const items = next.value as Value[];
      stack.push("]");
      for (let i = items.length - 1; i >= 0; i--) {
        stack.push({ value: items[i]! });
        if (i > 0) stack.push(", ");
      }
      stack.push("[");
    } else if (isRecord(next.value)) {
      const entries = Object.entries(next.value);
      stack.push("}");
      for (let i = entries.length - 1; i >= 0; i--) {
        // Pushed value first, so the key pops before it.
        stack.push({ value: entries[i]![1] }, `${quoted(entries[i]![0])}: `);
        if (i > 0) stack.push(", ");
      }
      stack.push("{");
    } else if (typeof next.value === "number") {
      const number = next.value;
      const shown = number === Infinity ? ".inf" : number === -Infinity ? "-.inf" : String(number);
      text += /[.e]/.test(shown) ? shown : `${shown}.0`;
    } else {
      text += typeof next.value === "string" ? quoted(next.value) : String(next.value);
    }
    if (text.length > limit) throw new LoadDiagnostics().error(tooManyFills(limit));
  }
  return text;
}
