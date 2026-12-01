/**
 * Flow templates: a flow file with `{{name}}` holes, which never loads as a flow, and the
 * fillings that fill them.
 *
 * Knows about: compose's source layer, parse, nodes and helpers, the loader's file types,
 * diagnostics, typesys.
 */

import { compareCodeUnits, reprText, SourceRange } from "../diagnostics.ts";
import { isRecord, type ValueRecord } from "../typesys/values.ts";
import { LoadDiagnostics, LoadError } from "./helpers/errors.ts";
import { moduleRefParts, parseUsesRef, type UsesRef } from "./helpers/uses.ts";
import type { IncludeReader, ReadFile } from "./loader.ts";
import { notTextError } from "./nodes/base.ts";
import { keyProblem } from "./parse/file.ts";
import { type Fill, HoleError, SourceDocument, SourceSyntaxError } from "./source/index.ts";

/** The diagnostic code of a load refused because the flow is a flow template: a hole is still open. */
export const FLOW_TEMPLATE = "compose.flow_template";

/**
 * Return the error for `document`, whose holes no layer filled: it names the flow by the
 * document's label and each open hole once, in code-unit order, located at the first in the
 * document. `imported` adds the fix an import needs.
 */
export function templateError(document: SourceDocument, options: { imported?: boolean } = {}): LoadError {
  const names = [...new Set(document.holes.map((hole) => hole.name))].sort(compareCodeUnits);
  const tail = options.imported === true ? "; import a filling of it" : "";
  return LoadDiagnostics.fromDocument(document).error(
    `${document.label} is a flow template; fill ${names.join(", ")}${tail}`,
    { range: document.holes[0]!.range, code: FLOW_TEMPLATE },
  );
}

/** The `refs` key prefix of a filling's `template:` ref; a local `uses:` ref never has a scheme. */
export const TEMPLATE_REF = "template:";

/** One file of a chain: a filling, or the base template it ends at. */
export interface Layer {
  /** Its real path, or its key in a recorded source. */
  readonly key: string;
  /** How messages name it. */
  readonly label: string;
  /** Its text, line endings as LF. */
  readonly text: string;
  /** The folder its own paths resolve against: its `template:` ref and `!include`s, and (the base) its refs. */
  readonly dir: string;
  /** Reads the files its `!include` paths name. */
  readonly includes: IncludeReader;
  /** The record of where its refs went, on a live load; null on a replay. */
  readonly file: ReadFile | null;
}

/** Reads the file a layer's `template:` ref names. */
export interface ChainReader {
  /** Read the file `ref` names, from layer `from`'s folder; `fail` makes an error at the ref. */
  template(from: Layer, ref: TemplateRef, fail: (message: string) => LoadError): Promise<Layer>;
}

/** The keys a filling may hold. */
const FILLING_KEYS: readonly string[] = ["id", "name", "version", "template", "fill"];

/** The keys a filling may hold, as messages list them. */
const FILLING_KEYS_SHOWN = "`id`, `name`, `version`, `template` and `fill`";

/** A filling's `template:` ref: as written, its path, its `@version`, and where it is. */
export interface TemplateRef {
  readonly written: string;
  readonly path: string;
  readonly version: string | null;
  readonly range: SourceRange | null;
}

/** A filling read: its own identity, its `template:` ref, and its fills by hole name. */
export interface Filling {
  /** The filled flow's id; null only for a host layer. */
  readonly id: string | null;
  readonly name: string | null;
  readonly version: string | null;
  readonly ref: TemplateRef;
  readonly fills: ReadonlyMap<string, Fill>;
}

/** Say whether `document` is a filling: its top level is a mapping with a `template:` key. */
export function isFilling(document: SourceDocument): boolean {
  const top = document.root._valueView();
  return isRecord(top) && Object.hasOwn(top, "template");
}

/**
 * Parse `text`, a filling labelled `label`, as `SourceDocument.parseFilling` does (`included` maps
 * each `!include` path to its text), then check its keys as a flow file's are: a key YAML reads as
 * no text, or a key written twice, is an error at that key, so no fill, `id` or `template` is
 * ever given twice and the last silently kept. Every reader of a filling's text parses through
 * this.
 *
 * @throws LoadError located in the text: a `{{` that isn't the escape is the reader's message,
 *   other bad YAML `invalid filling: ...`, and a key problem `keyProblem`'s message.
 */
export function parseLayer(text: string, label: string, included?: ReadonlyMap<string, string>): SourceDocument {
  let document: SourceDocument;
  try {
    document = SourceDocument.parseFilling(text, label, included);
  } catch (error) {
    if (!(error instanceof SourceSyntaxError)) throw error;
    const message = error instanceof HoleError ? error.message : `invalid filling: ${error.message}`;
    throw new LoadDiagnostics(label, text).error(message, { range: error.range, cause: error });
  }
  const problem = keyProblem(document);
  if (problem !== null) throw new LoadDiagnostics(label, text).error(problem.message, { range: problem.range });
  return document;
}

/**
 * Read `document`, parsed by `parseLayer`, as a filling: `id` (required), `name` and `version`
 * (optional), `template` (a local ref, written as a `uses:` ref is) and `fill` (a mapping with at
 * least one entry), and no other key: a filling changes nothing beyond the holes.
 *
 * @throws LoadError at the first problem.
 */
export function readFilling(document: SourceDocument): Filling {
  const diagnostics = LoadDiagnostics.fromDocument(document);
  const root = document.root;
  const value = root._valueView();
  if (!isRecord(value)) {
    // An empty document has no range; its refusal still names the file's first line.
    const range = root.range ?? new SourceRange(1, 1, 1, 1);
    throw diagnostics.error(`a filling is a mapping of ${FILLING_KEYS_SHOWN}`, { range });
  }
  const top: ValueRecord = value;
  for (const key of Object.keys(top)) {
    if (!FILLING_KEYS.includes(key)) {
      throw diagnostics.error(
        `a filling holds only ${FILLING_KEYS_SHOWN}; the key ${reprText(key)} would change the flow template ` +
          "beyond its holes",
        { range: root.keyRangeOf(key) },
      );
    }
  }
  const text = (key: string): string | null => {
    if (!Object.hasOwn(top, key) || top[key] === null) return null;
    const value = top[key]!;
    if (typeof value !== "string") throw diagnostics.error(notTextError(key, value), { range: root.rangeOf(key) });
    return value;
  };
  const id = text("id");
  if (id === null) {
    throw diagnostics.error("a filling needs `id:`: its filled flow runs, and keeps its default memory, under it", {
      range: root.range,
    });
  }
  const written = text("template");
  // `isFilling` saw the key; with no text after it (`template:`, `null`, `""`) it names nothing.
  if (written === null || written.trim() === "") {
    throw diagnostics.error("a filling needs `template:`, the flow template it fills, written as a `uses:` ref is", {
      range: Object.hasOwn(top, "template") ? root.rangeOf("template") : root.range,
    });
  }
  if (!Object.hasOwn(top, "fill") || !isRecord(top["fill"])) {
    throw diagnostics.error("a filling needs `fill:`, a mapping of hole names to values", {
      range: Object.hasOwn(top, "fill") ? root.rangeOf("fill") : root.range,
    });
  }
  if (Object.keys(top["fill"]).length === 0) {
    throw diagnostics.error("a filling fills at least one hole", { range: root.rangeOf("fill") });
  }
  return {
    id,
    name: text("name"),
    version: text("version"),
    ref: templateRef(written, root.rangeOf("template"), diagnostics),
    fills: document.fills("fill"),
  };
}

/**
 * Read a `template:` ref: a local path without `.yaml`, with an optional `@version`.
 *
 * @throws LoadError for a tool module, a scheme, or a malformed ref.
 */
function templateRef(written: string, range: SourceRange | null, diagnostics: LoadDiagnostics): TemplateRef {
  if (moduleRefParts(written) !== null) {
    throw diagnostics.error("`template:` names a flow template, written as a `uses:` ref is, not a tool module", { range });
  }
  let ref: UsesRef;
  try {
    ref = parseUsesRef(written);
  } catch (error) {
    if (!(error instanceof LoadError)) throw error;
    // Its message names a `uses:` ref, which `template:` is written as.
    throw diagnostics.error(error.message.replace(/^uses: ref/, "`template:` ref"), { range, cause: error });
  }
  if (ref.scheme !== null) {
    throw diagnostics.error(`\`template:\` is a local ref, a path without \`.yaml\`; \`${ref.scheme}:\` isn't read here`, {
      range,
    });
  }
  return Object.freeze({ written, path: ref.path, version: ref.version, range });
}
