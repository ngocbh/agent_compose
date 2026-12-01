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
