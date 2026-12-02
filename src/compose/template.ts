/**
 * Flow templates: a flow file with `{{name}}` holes, which never loads as a flow, and the
 * fillings that fill them.
 *
 * Knows about: compose's source layer, parse, nodes and helpers, defaults, diagnostics, typesys.
 */

import { current } from "../defaults.ts";
import { compareCodeUnits, getCloseMatches, reprText, SourceRange } from "../diagnostics.ts";
import { isRecord, type ValueRecord } from "../typesys/values.ts";
import { LoadDiagnostics, LoadError } from "./helpers/errors.ts";
import { type IncludeReader, readIncluded, type ReadFile } from "./helpers/includes.ts";
import { moduleRefParts, parseUsesRef, type UsesRef } from "./helpers/uses.ts";
import { notTextError } from "./nodes/base.ts";
import { type FlowIdentity, keyProblem, parseSourceDocument } from "./parse/file.ts";
import { type Fill, fillSite, HoleError, SourceDocument, SourceSyntaxError } from "./source/index.ts";

/** The diagnostic code of a load refused because the flow is a flow template: a hole is still open. */
export const FLOW_TEMPLATE = "compose.flow_template";

/** The fix an import of a flow template needs. */
const IMPORT_FIX = "; import a filling of it";

/**
 * Return the error for `document`, whose holes no layer filled: it names the flow by `label` (the
 * outermost filling's, for a filled flow) and each open hole once, in code-unit order, located at
 * the first in the document.
 */
export function templateError(document: SourceDocument, label = document.label): LoadError {
  const names = [...new Set(document.holes.map((hole) => hole.name))].sort(compareCodeUnits);
  return LoadDiagnostics.fromDocument(document).error(
    `${label} is a flow template; fill ${names.join(", ")}`,
    { range: document.holes[0]!.range, code: FLOW_TEMPLATE },
  );
}

/** The `refs` key prefix of a filling's `template:` ref; a local `uses:` ref never has a scheme. */
export const TEMPLATE_REF = "template:";

/** Return how messages name the file a `template:` ref's `path` names. */
export function templateFile(path: string): string {
  return `\`template:\` file ${reprText(`${path}.yaml`)}`;
}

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
  /** Whether it is the host layer (`FILL_LAYER`), read by that layer's rules. */
  readonly host?: boolean;
  /** The fill text the host layer took, on a live load: frames in its `fill:` show this text's lines. */
  readonly fillText?: { readonly text: string; readonly label: string };
}

/** Reads the file a layer's `template:` ref names. */
export interface ChainReader {
  /** Read the file `ref` names, from layer `from`'s folder; `fail` makes an error at the ref. */
  template(from: Layer, ref: TemplateRef, fail: (message: string) => LoadError): Promise<Layer>;
}

/**
 * Return the message a `uses:` import gives `error`, its child's: a flow template's refusal adds
 * the fix an import needs, once however deep the imports, whichever resolver loaded the child.
 */
export function importedMessage(error: LoadError): string {
  const { code, message } = error.diagnostic;
  return code === FLOW_TEMPLATE && !message.endsWith(IMPORT_FIX) ? message + IMPORT_FIX : message;
}

/** The keys a filling may hold. */
const FILLING_KEYS: readonly string[] = ["id", "name", "version", "template", "fill"];

/** The keys a filling may hold, as messages list them. */
const FILLING_KEYS_SHOWN = "`id`, `name`, `version`, `template` and `fill`";

/** The keys the host layer may hold, and as messages list them. */
const HOST_KEYS: readonly string[] = ["id", "template", "verbatim", "fill"];
const HOST_KEYS_SHOWN = "`id`, `template`, `verbatim` and `fill`";

/** Return how messages show the hole a fill names: in braces when it reads as a hole's name, else quoted. */
function holeShown(name: string): string {
  return /^[A-Za-z_]\w*$/.test(name) ? `{{${name}}}` : reprText(name);
}

/** Return the error `message` at fill `fill`'s name, where it was given (`fillSite`). */
function fillError(fill: Fill, message: string): LoadError {
  const { label, text, range } = fillSite(fill);
  return new LoadDiagnostics(label, text).error(message, { range });
}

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
 * this. `host` reads the host layer: its `verbatim:` map with the `{{` reader off; `fills` reads a
 * `fill:` mapping's own text, as a host's fill text is.
 *
 * @throws LoadError located in the text: a `{{` that isn't the escape is the reader's message,
 *   other bad YAML `invalid filling: ...`, and a key problem `keyProblem`'s message.
 */
export function parseLayer(
  text: string,
  label: string,
  included?: ReadonlyMap<string, string>,
  options: { host?: boolean; fills?: boolean } = {},
): SourceDocument {
  let document: SourceDocument;
  try {
    document = SourceDocument.parseFilling(text, label, included, options);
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
 * least one entry), and no other key: a filling changes nothing beyond the holes. With `host`, it
 * is the host layer: `id` (optional), `template` (the root's name, read as written, with no
 * `@version`), and the fills of `verbatim:`, marked verbatim, then `fill:`, each map optional and
 * at least one entry between them, no name in both. `fillText`, the text the host layer's `fill:`
 * holds on a live load, is where frames show its fills.
 *
 * @throws LoadError at the first problem.
 */
export function readFilling(
  document: SourceDocument,
  options: { host?: boolean; fillText?: { readonly text: string; readonly label: string } | undefined } = {},
): Filling {
  const host = options.host === true;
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
    if (!(host ? HOST_KEYS : FILLING_KEYS).includes(key)) {
      const holder = host ? "the host layer" : "a filling";
      throw diagnostics.error(
        `${holder} holds only ${host ? HOST_KEYS_SHOWN : FILLING_KEYS_SHOWN}; the key ${reprText(key)} would change ` +
          "the flow template beyond its holes",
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
  if (id === null && !host) {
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
  // A filling needs `fill:`; the host layer's `verbatim:` and `fill:` are each optional.
  for (const key of host ? ["verbatim", "fill"] : ["fill"]) {
    if ((host && !Object.hasOwn(top, key)) || isRecord(top[key])) continue;
    const needs = host ? `the host layer's \`${key}:\` is` : "a filling needs `fill:`,";
    throw diagnostics.error(`${needs} a mapping of hole names to values`, {
      range: Object.hasOwn(top, key) ? root.rangeOf(key) : root.range,
    });
  }
  const fills = host ? document.fills("verbatim", { verbatim: true }) : new Map<string, Fill>();
  const { fillText } = options;
  // The host layer holds the fill text two spaces in, from the line after `fill:`.
  const lines = fillText === undefined ? 0 : root.keyRangeOf("fill")!.startLine;
  const shown = fillText === undefined ? null : { ...fillText, lines, columns: 2 };
  for (const [name, fill] of document.fills("fill", { shown })) {
    if (fills.has(name)) {
      const where = fillText?.label ?? "the host layer's fill:";
      throw fillError(fill, `${holeShown(name)} is given both in ${where} and from code or --fill; give it once`);
    }
    fills.set(name, fill);
  }
  if (fills.size === 0) {
    throw diagnostics.error("a filling fills at least one hole", {
      range: Object.hasOwn(top, "fill") ? root.rangeOf("fill") : root.range,
    });
  }
  return {
    id,
    name: text("name"),
    version: text("version"),
    // The host layer's `template:` names only the root `loadFlow` was given, whatever its name.
    ref: host
      ? Object.freeze({ written, path: written, version: null, range: root.rangeOf("template") })
      : templateRef(written, root.rangeOf("template"), diagnostics),
    fills,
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

/** One filling of a chain: its layer, its document (its includes read), and what it holds. */
export interface ChainFilling {
  readonly layer: Layer;
  readonly document: SourceDocument;
  readonly filling: Filling;
}

/** A chain: its fillings, outermost first, and its base template with its pass-1 document. */
export interface Chain {
  readonly fillings: readonly ChainFilling[];
  readonly base: { readonly layer: Layer; readonly document: SourceDocument };
}

/**
 * Read the chain from `root`, a filling, to its base template, the first file that is no filling,
 * through `reader`. A pin checks the `version:` the named file declares; a file that comes back
 * is a cycle; the chain holds at most `YIAN_MAX_CALL_NESTING` fillings. Errors sit at the
 * `template:` value and show the chain.
 *
 * @throws LoadError for a filling that doesn't read, or a `template:` that doesn't resolve.
 */
export async function readChain(root: Layer, reader: ChainReader): Promise<Chain> {
  const fillings: ChainFilling[] = [];
  for (let layer = root; ; ) {
    const document = await parseFillingText(layer);
    const filling = readFilling(document, { host: layer.host, fillText: layer.fillText });
    fillings.push({ layer, document, filling });
    const diagnostics = LoadDiagnostics.fromDocument(document);
    const shown = fillings.map((entry) => entry.layer.label).join(" -> ");
    const fail = (message: string) => diagnostics.error(`${message} (chain: ${shown})`, { range: filling.ref.range });
    const limit = current().maxCallNesting;
    // Checked before the next read, so a long chain is never read past the cap.
    if (fillings.length > limit) throw fail(`the chain of fillings is longer than ${limit} (YIAN_MAX_CALL_NESTING)`);
    const next = await reader.template(layer, filling.ref, fail);
    if (fillings.some((entry) => entry.layer.key === next.key)) {
      throw fail(`\`template:\` comes back to ${next.label}: a cycle`);
    }
    const named = parseSourceDocument(next.text, next.label);
    const top = named.root._valueView();
    const declared = isRecord(top) && Object.hasOwn(top, "version") ? top["version"]! : null;
    if (filling.ref.version !== null && declared !== filling.ref.version) {
      // A version YAML read as no text is the named file's error, as its own reader would give it.
      if (declared !== null && typeof declared !== "string") {
        const range = named.root.rangeOf("version");
        throw LoadDiagnostics.fromDocument(named).error(notTextError("version", declared), { range });
      }
      const shownVersion = declared === null ? "null" : reprText(declared);
      throw fail(`\`template:\` pins ${filling.ref.written} but ${next.label} declares version: ${shownVersion}`);
    }
    if (!isFilling(named)) return { fillings, base: { layer: next, document: named } };
    layer = next;
  }
}

/**
 * Return the fills `chain` gives its base template, by hole name. The layers fill from the base
 * outward: each must fill at least one hole still open below it, each name must be a hole of the
 * base, and each hole is filled once.
 *
 * @throws LoadError at the fill, or at a `template:` that names a flow with no hole open.
 */
export function gatherFills(chain: Chain): Map<string, Fill> {
  const holes = new Set(chain.base.document.holes.map((hole) => hole.name));
  const filled = new Map<string, { fill: Fill; by: Layer }>();
  for (let i = chain.fillings.length - 1; i >= 0; i--) {
    const { layer, document, filling } = chain.fillings[i]!;
    const diagnostics = LoadDiagnostics.fromDocument(document);
    const named = (chain.fillings[i + 1]?.layer ?? chain.base.layer).label;
    const open = [...holes].filter((name) => !filled.has(name));
    if (open.length === 0) throw diagnostics.error(`${named} has no open hole to fill`, { range: filling.ref.range });
    for (const [name, fill] of filling.fills) {
      if (!holes.has(name)) {
        // A fill's key may be any text; only a hole's name is shown in braces.
        const [close] = getCloseMatches(name, open, 1);
        const hint = close === undefined ? "" : `; did you mean {{${close}}}?`;
        throw fillError(fill, `${chain.base.layer.label} has no hole ${holeShown(name)}${hint}`);
      }
      const first = filled.get(name);
      if (first !== undefined) {
        const at = `${first.by.label}:${first.fill.at?.startLine ?? 1}`;
        throw fillError(fill, `{{${name}}} is filled already, at ${at}; each hole is filled once`);
      }
      filled.set(name, { fill, by: layer });
    }
  }
  return new Map([...filled].map(([name, { fill }]) => [name, fill]));
}

/**
 * Return the identity `chain`'s filled flow takes: the first id from the outermost filling down,
 * the nearest name (either, when no filling gives one, the flow template's), and the outermost
 * filling's own version, never inherited.
 */
export function chainIdentity(chain: Chain): FlowIdentity {
  const first = (pick: (filling: Filling) => string | null) =>
    chain.fillings.map((entry) => pick(entry.filling)).find((value) => value !== null) ?? null;
  const { version } = chain.fillings[0]!.filling;
  return { id: first((filling) => filling.id), name: first((filling) => filling.name), version };
}

/**
 * Parse `layer` as a filling through `parseLayer`, its `!include` files read through
 * `layer.includes`, from the filling's own folder. A live load and a replay both read every
 * filling here.
 *
 * @throws LoadError, located in the filling, for text that doesn't parse, a key problem, or an
 *   `!include` with no path or a NUL in it, or whose file can't be read.
 */
async function parseFillingText(layer: Layer): Promise<SourceDocument> {
  const options = { host: layer.host };
  const first = parseLayer(layer.text, layer.label, undefined, options);
  if (first.includes.length === 0) return first;
  const diagnostics = LoadDiagnostics.fromDocument(first);
  const texts = new Map<string, string>();
  for (const site of first.includes) {
    if (texts.has(site.path)) continue;
    const fail = (message: string) => diagnostics.error(message, { range: site.range });
    texts.set(site.path, await readIncluded(site, layer.includes, fail));
  }
  return parseLayer(layer.text, layer.label, texts, options);
}

/** A plain id's characters: letters, digits, `.`, `_` and `-`, starting with a letter or digit. */
const PLAIN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** The longest plain id, so a default memory's folder, named by it, stays within the OS's limit. */
const PLAIN_ID_CHARS = 100;

/** The plain-id rule, as messages state it. */
export const PLAIN_ID_RULE =
  `letters, digits, '.', '_' and '-', starting with a letter or digit, at most ${PLAIN_ID_CHARS} characters`;

/**
 * Say whether `id` is a plain id: letters, digits, `.`, `_` and `-`, starting with a letter or
 * digit, at most 100 characters. A flow's id must be one for its memories to get a default
 * identity, and the id a host or `--fill-id` gives a filled flow is held to it.
 */
export function isPlainId(id: string): boolean {
  return id.length <= PLAIN_ID_CHARS && PLAIN_ID.test(id);
}
