/**
 * Reject a written-out value that nests deeper than a yian value may, or holds a lone
 * surrogate, as a load error; and find an empty key in a record written out.
 *
 * A value written in a flow file is checked at load with the counting the run-time check
 * applies to it (`rejectDeepNesting`), so it fails before any recursive load walker reads it,
 * even when YAML aliases build its depth while the text stays shallow. `${...}` text counts as
 * a scalar; the run-time check still covers computed values. Text or a record key holding a
 * lone surrogate (only a double-quoted `\uD800` escape can write one) is refused too, since it
 * is not a yian value. An `env:` value that holds itself through a recursive alias is rejected
 * the same way, since the run's fingerprint cannot encode it.
 */

import { reprText, type SourceRange } from "../../diagnostics.ts";
import type { ValuePath } from "../../nodes/contracts.ts";
import type { SourceCursor } from "../source/index.ts";
import { type TypeRegistry, typeFor } from "../../typesys/types.ts";
import {
  isList,
  isRecord,
  recursiveEntryPath,
  rejectDeepNesting,
  rejectLoneSurrogates,
  renderValuePath,
  TypeCheckError,
  ValueKind,
  type ValueRecord,
} from "../../typesys/values.ts";
import type { LoadDiagnostics, LoadError } from "./errors.ts";

/**
 * Reject `value` if it nests deeper than `current().maxValueNesting` levels, or if text or a
 * record key in it holds a lone surrogate (checked after the depth).
 *
 * @param where Names the site for the message, e.g. `"node 'use' input 'topic'"`.
 * @param range Where the error points.
 * @param options.enclosingLevels Levels the value sits in at run time, as for
 *   `rejectDeepNesting` (default 0).
 * @throws LoadError at `range` with the run-time message, its `TypeCheckError` as `cause`.
 */
export function checkWrittenValue(
  value: unknown,
  where: string,
  range: SourceRange | null,
  diagnostics: LoadDiagnostics,
  options: { enclosingLevels?: number } = {},
): void {
  try {
    rejectDeepNesting(value, where, { enclosingLevels: options.enclosingLevels ?? 0 });
    rejectLoneSurrogates(value, where);
  } catch (error) {
    if (error instanceof TypeCheckError) throw diagnostics.error(error.message, { range, cause: error });
    throw error;
  }
}

/**
 * Reject an `env:` key holding a lone surrogate, or a value that nests too deep, holds a lone
 * surrogate, or holds itself through an alias, checked in that order per entry.
 *
 * @param prefix Starts the message before `env '<key>'`, e.g. `"flow "`.
 * @param envCursor Cursor over the `env:` mapping, for ranges.
 * @throws LoadError at the entry's key (else at `env:`) when the key holds a lone surrogate:
 *   `<prefix>env '<key>': text holding a lone surrogate is not a yian value`.
 * @throws LoadError at the entry's value (else at `env:`) as `checkWrittenValue` throws it, or
 *   when an entry in the value refers back to a container enclosing it: `<prefix>env '<key>' at
 *   <path>: cannot descend through a recursive alias occurrence`.
 */
export function checkEnvValues(
  env: ValueRecord,
  prefix: string,
  envCursor: SourceCursor | null,
  diagnostics: LoadDiagnostics,
): void {
  for (const [key, value] of Object.entries(env)) {
    const where = `${prefix}env ${reprText(key)}`;
    // The key is text, so this checks only its lone surrogates.
    checkWrittenValue(key, where, envCursor?.keyRangeOf(key) ?? envCursor?.range ?? null, diagnostics);
    const range = envCursor?.rangeOf(key) ?? envCursor?.range ?? null;
    checkWrittenValue(value, where, range, diagnostics);
    const path = recursiveEntryPath(value);
    if (path !== null) {
      throw diagnostics.error(
        `${where} at ${renderValuePath(path)}: cannot descend through a recursive alias occurrence`,
        { range },
      );
    }
  }
}

/** Why a record written out in a flow can't hold an empty key. */
const EMPTY_RECORD_KEY = "a record key can't be empty; a written-out record keeps its keys as record fields";

/**
 * Return the error for the first empty key in the record written at `cursor`, or in a record nested
 * in it outside any nested tag, which types its own value; `null` when there is none, or when the
 * value holds itself through a recursive alias, which the pass that names its site reports.
 *
 * @param cursor The written value; its own tag is the caller's to judge.
 * @param label Names the record holding the empty key, given its path in the value.
 * @param diagnostics Factory for located load errors.
 * @returns A LoadError at that record: `<label>: a record key can't be empty; ...`.
 */
export function emptyRecordKeyError(
  cursor: SourceCursor,
  label: (path: ValuePath) => string,
  diagnostics: LoadDiagnostics,
): LoadError | null {
  const value = cursor.value;
  if (recursiveEntryPath(value) !== null) return null;
  const found = emptyKeyIn(value, cursor, []);
  if (found === null) return null;
  const [record, path] = found;
  return diagnostics.error(`${label(path)}: ${EMPTY_RECORD_KEY}`, { range: record.range });
}

/** Return the record in `value`, written at `cursor` and at `path`, that holds an empty key, and its path. */
function emptyKeyIn(value: unknown, cursor: SourceCursor, path: ValuePath): [SourceCursor, ValuePath] | null {
  let entries: [string | number, unknown][];
  if (isRecord(value)) {
    if (Object.hasOwn(value, "")) return [cursor, path];
    entries = Object.entries(value);
  } else if (isList(value)) {
    entries = value.map((item, index) => [index, item]);
  } else {
    return null;
  }
  for (const [key, item] of entries) {
    const child = cursor.child(key);
    if (child.tag !== null) continue;
    const found = emptyKeyIn(item, child, [...path, key]);
    if (found !== null) return found;
  }
  return null;
}

/**
 * Whether `tag` names a bare, non-optional `object`, whose written-out record keeps its keys as
 * record fields; a tag that names no type is the tag reader's to report.
 */
export function namesBareObject(tag: string, registry: TypeRegistry): boolean {
  try {
    const typ = typeFor(tag, registry);
    return typ.kind === ValueKind.OBJECT && typ.fields === undefined && !typ.nullable;
  } catch (error) {
    if (error instanceof TypeCheckError) return false;
    throw error;
  }
}
