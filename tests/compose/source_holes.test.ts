/**
 * The `{{` reader and pass 1: a flow file's `{{name}}` holes, the escape `{{"{{"}}`, the `{{` it
 * refuses, and the places a hole may not stand.
 */

import { describe, expect, test } from "bun:test";

import { HoleError } from "../../src/compose/source/common.ts";
import { HOLE_ESCAPE, readHoles } from "../../src/compose/source/holes.ts";

describe("readHoles", () => {
  test("text with no {{ reads as it is, in every mode", () => {
    for (const mode of ["holes", "escape", "off"] as const) {
      expect(readHoles("Triage ${issue}.", mode)).toEqual({ text: "Triage ${issue}.", holes: [], whole: false });
    }
  });

  test("a hole that is the whole text is a whole-value hole; spaces may pad its name", () => {
    expect(readHoles("{{llm}}", "holes")).toEqual({ text: "{{llm}}", holes: [{ name: "llm", start: 0, end: 7 }], whole: true });
    expect(readHoles("{{ llm }}", "holes").whole).toBe(true);
    // A double-quoted `"{{\n  x}}"` folds to this: braces and name on one line of the read text.
    expect(readHoles("{{ x}}", "holes").whole).toBe(true);
  });

  test("holes inside other text are text holes, located in the read text", () => {
    expect(readHoles("Triage ${issue} for {{company}} ({{ tier }}).", "holes")).toEqual({
      text: "Triage ${issue} for {{company}} ({{ tier }}).",
      holes: [
        { name: "company", start: 20, end: 31 },
        { name: "tier", start: 33, end: 43 },
      ],
      whole: false,
    });
  });

  test("the escape reads as {{ and is no hole", () => {
    expect(readHoles(`a ${HOLE_ESCAPE} b {{x}}`, "holes")).toEqual({
      text: "a {{ b {{x}}",
      holes: [{ name: "x", start: 7, end: 12 }],
      whole: false,
    });
    expect(readHoles(HOLE_ESCAPE, "escape")).toEqual({ text: "{{", holes: [], whole: false });
  });

  test("in escape mode a hole is refused; off, nothing is read", () => {
    expect(() => readHoles("{{x}}", "escape")).toThrow(HoleError);
    expect(readHoles("{{café}} {{x", "off").holes).toEqual([]);
  });
});

const ESC = '{{"{{"}}';
const FIX = `write a literal \`{{\` as \`${ESC}\``;

describe("readHoles refuses", () => {
  test.each([
    ["{{café}}", `\`{{café}}\` is not a hole: a hole's name is ASCII letters, digits and \`_\`, not starting with a digit; ${FIX}`],
    ["a {{a.b}} c", `\`{{a.b}}\` is not a hole: a hole's name is ASCII letters, digits and \`_\`, not starting with a digit; ${FIX}`],
    ["{{1}}", `\`{{1}}\` is not a hole: a hole's name is ASCII letters, digits and \`_\`, not starting with a digit; ${FIX}`],
    ["{{}}", `\`{{}}\` is not a hole: a hole's name is ASCII letters, digits and \`_\`, not starting with a digit; ${FIX}`],
    ["run {{x and more", `\`{{x and more\` is not a hole: close it as \`{{x}}\` on the same line; ${FIX}`],
    ["{{x\n}}", `\`{{x\` is not a hole: close it as \`{{x}}\` on the same line; ${FIX}`],
    [
      "token: ${{ secrets.TOKEN }}",
      `\`\${{ secrets.TOKEN }}\` is not a hole: write \`$$${ESC} secrets.TOKEN }}\`, or put the text in a file you \`!include\``,
    ],
    // Already escaped for `${`: shown as written, and the fix keeps its `$$`.
    [
      "token: $${{ secrets.TOKEN }}",
      `\`$\${{ secrets.TOKEN }}\` is not a hole: write \`$$${ESC} secrets.TOKEN }}\`, or put the text in a file you \`!include\``,
    ],
    // An odd run: the fix makes it even, so no `$` before the escape opens a `${`.
    ["a $$${{ x.y }}", `\`$$\${{ x.y }}\` is not a hole: write \`$$$$${ESC} x.y }}\`, or put the text in a file you \`!include\``],
  ])("%j", (text, message) => {
    expect(() => readHoles(text, "holes")).toThrow(message);
  });

  test("a hole after a `$` is still a hole", () => {
    expect(readHoles("cost: ${{amount}}", "holes").holes).toEqual([{ name: "amount", start: 7, end: 17 }]);
  });

  test("a fill holds no hole", () => {
    expect(() => readHoles("Acme {{x}}", "escape")).toThrow(`\`{{x}}\` in a fill: a fill holds no hole; ${FIX}`);
  });

  test("three braces are no hole", () => {
    expect(() => readHoles("{{{x}}}", "holes")).toThrow(/is not a hole/);
  });
});
