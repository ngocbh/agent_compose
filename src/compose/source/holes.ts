/**
 * The `{{` reader of a flow file: a flow template's holes, `{{name}}`, and the escape
 * `{{"{{"}}`, which reads as `{{`; and the places a hole may not stand.
 *
 * Knows about: diagnostics, expr (`findSpanEnd`), typesys.
 */

import { reprText, type SourceRange } from "../../diagnostics.ts";
import { findSpanEnd } from "../../expr/grammar.ts";
import { isList, isRecord, type Value, type ValueRecord } from "../../typesys/index.ts";
import { shownText } from "../../typesys/values.ts";
import { HoleError } from "./common.ts";

/**
 * How a parse reads `{{`: holes and the escape (a flow file), the escape alone (a filling), or not
 * at all (a data file or a literal).
 */
export type HoleMode = "holes" | "escape" | "off";

/** The escape as written: `{{"{{"}}` reads as `{{`. */
export const HOLE_ESCAPE = '{{"{{"}}';

/** The escape as a double-quoted scalar writes it. */
const QUOTED_ESCAPE = '{{\\"{{\\"}}';

/** The hint YAML's error gets on a line holding `{{`: an unquoted hole that starts text, or sits in `[...]` or `{...}`, breaks the YAML. */
export const QUOTE_HINT = 'hint: quote text that starts with a hole or sits inside [...] or {...}, as in "{{company}} triage"';

/** The hint YAML's error gets on a line where the escape, written as is, ends a double-quoted scalar. */
export const QUOTED_ESCAPE_HINT = `hint: inside "...", write the escape as ${QUOTED_ESCAPE}`;

/** A hole's name follows the input-name rule: ASCII letters, digits and `_`, not starting with a digit. */
const HOLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** One hole as written, alone: `{{name}}`, spaces padding the name. */
const ONE_HOLE = /^\{\{ *([A-Za-z_][A-Za-z0-9_]*) *\}\}$/;

/** One hole in a scalar's read text: its name, and its offsets in that text. */
export interface TextHole {
  readonly name: string;
  readonly start: number;
  readonly end: number;
}

/** A scalar's text as the reader reads it. */
export interface ReadHoles {
  /** The text with each escape read as `{{`; holes stay as written. */
  readonly text: string;
  /** Each hole in it, in order. */
  readonly holes: readonly TextHole[];
  /** Whether the text is exactly one hole: a whole-value hole. */
  readonly whole: boolean;
}

/** Return the name of the hole `text` is, exactly and alone (`{{ llm }}` gives `llm`), else null. */
export function holeName(text: string): string | null {
  return ONE_HOLE.exec(text)?.[1] ?? null;
}

/**
 * Read a scalar's decoded `text` for `{{`: each escape reads as `{{`, and each `{{name}}` whose
 * braces and name sit on one line is a hole. Mode `escape` reads the escape alone, and mode `off`
 * nothing. `doubleQuoted` says the scalar is written in double quotes, where a refusal spells the
 * escape `{{\"{{\"}}`.
 *
 * @throws HoleError, with no range, at the first `{{` that is neither the escape nor, in mode
 *   `holes`, a hole.
 */
export function readHoles(text: string, mode: HoleMode, doubleQuoted = false): ReadHoles {
  if (mode === "off" || !text.includes("{{")) return { text, holes: [], whole: false };
  let out = "";
  const holes: TextHole[] = [];
  let from = 0;
  for (let at = text.indexOf("{{"); at >= 0; at = text.indexOf("{{", from)) {
    out += text.slice(from, at);
    if (text.startsWith(HOLE_ESCAPE, at)) {
      out += "{{";
      from = at + HOLE_ESCAPE.length;
      continue;
    }
    // Each scan stays between this `{{` and its `}}`, which the next search starts after, so the
    // read is linear in the text.
    const close = text.indexOf("}}", at + 2);
    const closed = close >= 0 && !text.slice(at, close).includes("\n");
    let first = at + 2;
    let last = closed ? close : first;
    while (first < last && text[first] === " ") first++;
    while (last > first && text[last - 1] === " ") last--;
    const name = text.slice(first, last);
    const escape = doubleQuoted ? QUOTED_ESCAPE : HOLE_ESCAPE;
    // In a filling, a `{{` right after a `$` gets the `$` advice a flow file's would.
    if (!closed || !HOLE_NAME.test(name) || (mode === "escape" && text[at - 1] === "$")) {
      throw new HoleError(notAHole(text, at, closed ? close + 2 : -1, escape));
    }
    if (mode === "escape") {
      throw new HoleError(`${shown(text, at, close + 2)} in a filling: a filling holds no hole; ${literalFix(escape)}`);
    }
    holes.push(Object.freeze({ name, start: out.length, end: out.length + close + 2 - at }));
    out += text.slice(at, close + 2);
    from = close + 2;
  }
  out += text.slice(from);
  const whole = holes.length === 1 && holes[0]!.start === 0 && holes[0]!.end === out.length;
  return { text: out, holes: Object.freeze(holes), whole };
}

/** The fix for a `{{` that is no hole: the escape, as `escape` spells it. */
function literalFix(escape: string): string {
  return `write a literal \`{{\` as \`${escape}\``;
}

/**
 * The message for the `{{` at `at` in `text`, which ends before `end` (`-1`: not closed on its
 * line); `escape` is the escape as the scalar writes it.
 */
function notAHole(text: string, at: number, end: number, escape: string): string {
  const fix = literalFix(escape);
  if (text[at - 1] === "$") {
    // GitHub Actions' `${{ ... }}`. In a text template `$$` reads as `$`, so the run of `$` before
    // the escape must be even there, or its last `$` opens a `${` once the escape reads as `{{`;
    // any other field reads each `$` as written.
    let from = at;
    while (from > 0 && text[from - 1] === "$") from--;
    const run = at - from;
    const head = `${"$".repeat(run)}{{`;
    const inTemplate = `${"$".repeat(run + (run % 2))}${escape}`;
    const asWritten = `${"$".repeat(run)}${escape}`;
    const write =
      inTemplate === asWritten
        ? `write its \`${head}\` as \`${inTemplate}\``
        : `write its \`${head}\` as \`${inTemplate}\` in a text template (a prompt, a binding, the flow's ` +
          `\`output:\`, \`llm_config\`) and as \`${asWritten}\` elsewhere (\`code:\`, \`description:\`, a default, \`env\`)`;
    return `${shown(text, from, end)} is not a hole: ${write}, or put the text in a file you \`!include\``;
  }
  if (end < 0) return `${shown(text, at, end)} is not a hole: close it as \`{{x}}\` on the same line; ${fix}`;
  return (
    `${shown(text, at, end)} is not a hole: a hole's name is ASCII letters, digits and \`_\`, not ` +
    `starting with a digit; ${fix}`
  );
}

/** Return `text` from `at` to `end` (`-1`: to the end of its line), cut by `shownText` and quoted by `reprText`. */
function shown(text: string, at: number, end: number): string {
  const lineEnd = text.indexOf("\n", at);
  return reprText(shownText(text.slice(at, end >= 0 ? end : lineEnd >= 0 ? lineEnd : text.length)));
}

/** What the loader would read a verbatim value at a text hole as, where it may not stand. */
export type VerbatimSyntax = "expression" | "directive";

/** The fix for a verbatim fill where the loader reads syntax: the text typed in, which a filling or `!include` gives. */
export const AS_TYPED = "give the text as typed instead: in a filling file, from --fill-file, or by `!include`";

/** Stands for a verbatim fill or an open hole in the text `verbatimSyntax` scans: one plain character. */
export const SCAN_MARK = "\u0000";

/**
 * Say what the verbatim fill at offset `at` of `scan` would be part of, or null where it stays
 * text. `scan` is a scalar's text as spliced: the flow template's own text and each authored fill
 * as written (an authored fill is typed in), and each verbatim fill and open hole as one
 * `SCAN_MARK`. The fill is part of an `expression` inside a `${...}` span (an unclosed one runs to
 * the end), or right after an odd run of `$`, where a value starting with `{` would open one. `$$`
 * is a literal `$`, as the text-template scanner reads it. Outside one, it is part of a `directive`
 * when `directive` says the scalar, every fill in, is a plain `call(...)`: its arguments are flow
 * syntax the value would write.
 */
export function verbatimSyntax(scan: string, at: number, directive = false): VerbatimSyntax | null {
  for (let i = 0; i < at; ) {
    if (scan[i] === "$" && scan[i + 1] === "$") {
      i += 2;
    } else if (scan[i] === "$" && scan[i + 1] === "{") {
      const end = findSpanEnd(scan, i + 2);
      if (end === null || end > at) return "expression";
      i = end + 1;
    } else if (scan[i] === "$" && i + 1 === at) {
      return "expression";
    } else {
      i += 1;
    }
  }
  return directive ? "directive" : null;
}

/** The refusal of a verbatim fill at hole `name`, which the loader would read as `why`. */
export function verbatimSyntaxError(name: string, why: VerbatimSyntax): string {
  const head = `a verbatim fill (from code, --fill or \`!include(str)\`) is data, and {{${name}}}`;
  if (why === "directive") {
    const fix = `${AS_TYPED}, or quote the text if it isn't a call`;
    return `${head} sits in an unquoted \`call(...)\`, whose arguments are flow syntax; ${fix}`;
  }
  return `${head} sits inside \`\${...}\` or right after a lone \`$\`; ${AS_TYPED}`;
}

/**
 * Say which field that holds or picks code `keyPath` reaches, or null for none: `code`, a `code:`
 * whose key follows a node (an entry of a `nodes:` mapping, in a flow body or in a node, at any
 * depth) or a flow body (the top level, or a `defs:` entry, which may be a single-node def);
 * `uses`, anywhere in an entry of a flow body's `uses:`; or `call`, anywhere in such a node's or
 * body's `call:`, which picks the def, flow or tool a `call`, `map` or `loop` node runs. It reads
 * keys only, never `kind:`, which may itself be a hole.
 */
export function codeField(keyPath: readonly (string | number)[]): "code" | "uses" | "call" | null {
  let place: "body" | "node" | "nodes" | "defs" = "body";
  for (const [index, step] of keyPath.entries()) {
    if (place === "nodes" || place === "defs") {
      place = place === "nodes" ? "node" : "body";
      continue;
    }
    if (typeof step !== "string") return null;
    const last = index === keyPath.length - 1;
    // The whole `uses:` is a mapping of names, which a hole's place check refuses.
    if (step === "uses" && place === "body") return last ? null : "uses";
    if (step === "call") return "call";
    if (last) return step === "code" ? "code" : null;
    if (step === "nodes") place = "nodes";
    else if (step === "defs" && place === "body") place = "defs";
    else return null;
  }
  return null;
}

/** The refusal of a host's value at hole `name` in `field`, a `code:` field, a `uses:` entry or a `call:` target. */
export function hostCodeError(name: string, field: "code" | "uses" | "call"): string {
  const where = {
    code: "a `code:` field, which runs as code",
    uses: "a `uses:` entry, which picks the flow or tool module that runs",
    call: "a `call:` target, which picks the def, flow or tool that runs",
  }[field];
  return `a fill from code or --fill is data, and {{${name}}} is in ${where}; fill it from a filling file or --fill-file`;
}

/** A hole as pass 1 finds it. */
export interface HoleSite {
  readonly name: string;
  /** The hole's braces, or its scalar, or (a text hole in a `|` block) its line. */
  readonly range: SourceRange;
  /** The authored key path to it: keys as written, item indexes as numbers. */
  readonly keyPath: readonly (string | number)[];
  /** `value`: a scalar's whole text; `text`: inside other text; `path`: in an `!include` path. */
  readonly kind: "value" | "text" | "path";
  /** The local tag on a whole-value hole, without its `!`; null when it has none. */
  readonly tag: string | null;
}

/** The sections of a flow body (the top level or a multi-node `defs:` entry) whose whole value is a mapping of names. */
const BODY_NAMES: readonly string[] = ["nodes", "input", "uses", "defs", "typedefs"];

/** The fields of a node whose whole value is a mapping of names. */
const NODE_NAMES: readonly string[] = ["nodes", "input", "variables"];

const OUTPUT_TYPE =
  "a node's `output:` is a type written as tags, and a hole can't be a tag; name a typedef and fill that: " +
  "`output: !Verdict` with `typedefs: {Verdict: {{verdict}}}`";

/**
 * Return why `site` can't stand where it is, with its fix, or null where a hole may go; `top` is
 * the document's value. The checks go by key path, and by which keys a mapping on it holds, so
 * they hold whatever `kind:` says:
 * - a flow body is the top level or a `defs:` entry with `nodes:`;
 * - a node is an entry of a `nodes:` mapping, or a `defs:` entry without `nodes:` (a single-node
 *   def, whose `input:` declares its inputs as a flow body's does);
 * - a node's `output:` is a type, but one beside an inline body (`nodes:`) is that body's output,
 *   as a flow body's is.
 */
export function holePlaceError(site: HoleSite, top: Value): string | null {
  const { keyPath: path, kind, tag } = site;
  if (isRecord(top) && Object.hasOwn(top, "kind") && !Object.hasOwn(top, "nodes")) {
    return "a compact flow (top-level `kind:` and no `nodes:`) can't hold a hole: its `id:` names its node; write it with `nodes:`";
  }
  if (path.length === 0) return "a hole can't be the whole document: its keys are the flow's sections";
  if (path[0] === "system") return "`system:` takes no hole: it decides where the file's `uses:` refs resolve";
  if (path.length === 1 && (path[0] === "id" || path[0] === "name" || path[0] === "version")) {
    return `\`${path[0]}:\` takes no hole: it sets the flow's identity, and a filling sets its own`;
  }
  const whole = kind === "value";
  let place: "body" | "node" | "def node" | "nodes" | "defs" | "declarations" = "body";
  let section = "";
  let value: Value | undefined = top;
  for (const [index, step] of path.entries()) {
    const last = index === path.length - 1;
    const holder: Value | undefined = value;
    value = (isRecord(holder) || isList(holder)) && Object.hasOwn(holder, step) ? (holder as ValueRecord)[step] : undefined;
    if (place === "body" || place === "node" || place === "def node") {
      if (typeof step !== "string") return null;
      if (last && whole && (place === "body" ? BODY_NAMES : NODE_NAMES).includes(step)) {
        return `a hole can't be the whole \`${step}:\`: it is a mapping of names, which a flow template keeps`;
      }
      if (place !== "body" && step === "output" && !(isRecord(holder) && Object.hasOwn(holder, "nodes"))) return OUTPUT_TYPE;
      if (step === "nodes") place = "nodes";
      else if (step === "defs" && place === "body") place = "defs";
      else if ((step === "input" && place !== "node") || (step === "variables" && place !== "body")) {
        place = "declarations";
        section = step;
      } else return null;
    } else if (place === "nodes" || place === "defs") {
      // A tagged hole at a node's place is a value entry, which holds no `kind:` or `nodes:`.
      if (last && whole && !(place === "nodes" && tag !== null)) {
        const what = place === "nodes" ? "a whole node" : "a whole `defs:` entry";
        return `a hole can't be ${what}: it holds \`kind:\`, \`nodes:\` and \`input:\`; put holes in its fields`;
      }
      place = place === "nodes" ? "node" : isRecord(value) && Object.hasOwn(value, "nodes") ? "body" : "def node";
    } else {
      if (last && whole && tag === null) {
        return (
          `\`${section}:\` entry ${reprText(String(step))} declares its type with a tag, and a fill carries none; put ` +
          "the hole after a tag, one entry at a time: `tone: !str {{tone}}`"
        );
      }
      return null;
    }
  }
  return null;
}
