/** Fills in the source layer: a filling parses under its own rules, and lists its fills. */

import { describe, expect, test } from "bun:test";

import { SourceDocument } from "../../src/compose/source/document.ts";
import type { SourceRange } from "../../src/diagnostics.ts";

/** A range's coordinates, for comparing a range of any class. */
const at = (range: SourceRange | null) => (range === null ? null : [range.startLine, range.startCol, range.endLine, range.endCol]);

describe("parseFilling", () => {
  test("a filling reads as plain YAML, its {{ only as the escape", () => {
    const layer = SourceDocument.parseFilling(
      'id: a\ntemplate: ./t\nfill:\n  company: "Acme {{\\"{{\\"}}x}}"\n  llm: {provider: openai}\n',
      "a.yaml",
    );
    expect(layer.root.value).toEqual({ id: "a", template: "./t", fill: { company: "Acme {{x}}", llm: { provider: "openai" } } });
    const fills = layer.fills("fill");
    expect([...fills.keys()]).toEqual(["company", "llm"]);
    expect(at(fills.get("llm")!.at)).toEqual([5, 3, 5, 6]);
    expect(fills.get("llm")!.verbatim).toBe(false);
    expect(layer.fills("fill", { verbatim: true }).get("llm")!.verbatim).toBe(true);
    expect(layer.fills("nodes").size).toBe(0);
  });

  test.each([
    ["a hole", "fill:\n  x: {{y}}\n", "'{{y}}' in a fill: a fill holds no hole"],
    ["a quoted hole", 'fill:\n  x: "a {{y}}"\n', "'{{y}}' in a fill: a fill holds no hole"],
    ["a tag", "fill:\n  x: !str y\n", "a tag (`!str`) can't be used here"],
    ["an anchor", "fill:\n  x: &a y\n", "an anchor (`&a`) can't be used here"],
    ["a merge key", "fill:\n  <<: {x: 1}\n", "a `<<:` merge key can't be used here"],
    ["an !include(T) of a YAML type", "fill:\n  x: !include(list(str)) a.yaml\n", "a filling can't use `!include(list(str))`"],
  ])("a filling refuses %s", (_, text, message) => {
    expect(() => SourceDocument.parseFilling(text, "f.yaml")).toThrow(message);
  });

  test("a filling's !include and !include(str) read as in a flow file", () => {
    const layer = SourceDocument.parseFilling(
      "fill:\n  a: !include a.md\n  b: !include(str) a.md\n",
      "f.yaml",
      new Map([["a.md", "x $$ y\r\n"]]),
    );
    expect(layer.root.value).toEqual({ fill: { a: "x $$ y\n", b: "x $$ y\r\n" } });
    expect(layer.root.child("fill").child("a").included).toBe(true);
    expect(layer.root.child("fill").child("b").verbatim).toBe(true);
  });
});
