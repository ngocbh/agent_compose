/**
 * The `{{` reader of a flow file: a flow template's holes, `{{name}}`, and the escape
 * `{{"{{"}}`, which reads as `{{`; and the places a hole may not stand.
 *
 * Knows about: diagnostics.
 */

import { HoleError } from "./common.ts";

/** How a parse reads `{{`: holes and the escape (a flow file), the escape alone (a filling), or not at all (a data file). */
export type HoleMode = "holes" | "escape" | "off";

/** The escape as written: `{{"{{"}}` reads as `{{`. */
export const HOLE_ESCAPE = '{{"{{"}}';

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
 * Read a scalar's decoded `text` for `{{`: each escape reads as `{{`, and in mode `holes` each
 * `{{name}}` whose braces and name sit on one line is a hole. Mode `off` reads nothing.
 *
 * @throws HoleError, with no range, at the first `{{` that is neither the escape nor, in mode
 *   `holes`, a hole.
 */
export function readHoles(text: string, mode: HoleMode): ReadHoles {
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
    const close = text.indexOf("}}", at + 2);
    const lineEnd = text.indexOf("\n", at);
    const closed = close >= 0 && (lineEnd < 0 || close < lineEnd);
    const name = closed ? text.slice(at + 2, close).replace(/^ +| +$/g, "") : "";
    if (mode === "escape" || !closed || !HOLE_NAME.test(name)) {
      throw new HoleError(notAHole(text, at, closed ? close + 2 : -1, mode));
    }
    holes.push(Object.freeze({ name, start: out.length, end: out.length + close + 2 - at }));
    out += text.slice(at, close + 2);
    from = close + 2;
  }
  out += text.slice(from);
  return { text: out, holes: Object.freeze(holes), whole: holes.length === 1 && holeName(out) !== null };
}

/** The message for the `{{` at `at` in `text`, which ends before `end` (`-1`: not closed on its line). */
function notAHole(text: string, at: number, end: number, mode: HoleMode): string {
  const fix = `write a literal \`{{\` as \`${HOLE_ESCAPE}\``;
  if (mode === "escape") return `\`${shown(text, at, end)}\` in a fill: a fill holds no hole; ${fix}`;
  if (text[at - 1] === "$") {
    // GitHub Actions' `${{ ... }}` (or `$${{ ... }}`, already escaped for `${`): shown with its
    // run of `$` as written. The fix keeps the run even, each `$$` a literal `$`, so no `$` left
    // before the escape opens a `${` once the escape reads as `{{`.
    let from = at;
    while (from > 0 && text[from - 1] === "$") from--;
    const run = at - from;
    const fixed = `${"$".repeat(run + (run % 2))}${HOLE_ESCAPE}${shown(text, at + 2, end)}`;
    return `\`${shown(text, from, end)}\` is not a hole: write \`${fixed}\`, or put the text in a file you \`!include\``;
  }
  if (end < 0) return `\`${shown(text, at, end)}\` is not a hole: close it as \`{{x}}\` on the same line; ${fix}`;
  return (
    `\`${shown(text, at, end)}\` is not a hole: a hole's name is ASCII letters, digits and \`_\`, not ` +
    `starting with a digit; ${fix}`
  );
}

/** Return `text` from `at` to `end` (`-1`: to the end of its line), cut at 40 characters. */
function shown(text: string, at: number, end: number): string {
  const whole = end < 0 ? text.slice(at).split("\n", 1)[0]! : text.slice(at, end);
  return whole.length > 40 ? `${whole.slice(0, 39)}…` : whole;
}
