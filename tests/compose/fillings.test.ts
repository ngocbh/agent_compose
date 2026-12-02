/** Fillings: a filling parses and reads under its own rules. */

import { describe, expect, test } from "bun:test";

import { SourceDocument } from "../../src/compose/source/document.ts";
import { isFilling, parseLayer, readFilling } from "../../src/compose/template.ts";
import { loadError } from "../helpers/declarations.ts";
import { ACME, TRIAGE } from "../helpers/fillings_example.ts";

describe("readFilling", () => {
  const read = (text: string) => readFilling(parseLayer(text, "f.yaml"));

  test("a filling's identity, ref and fills", () => {
    const filling = read(ACME);
    expect([filling.id, filling.name, filling.version]).toEqual(["acme_triage", "Acme triage", "1"]);
    expect([filling.ref.written, filling.ref.path, filling.ref.version]).toEqual(["../../shared/sops/triage@1", "../../shared/sops/triage", "1"]);
    expect([...filling.fills.keys()]).toEqual(["llm", "company"]);
    expect(isFilling(SourceDocument.parse(ACME, "a.yaml"))).toBe(true);
    expect(isFilling(SourceDocument.parse(TRIAGE, "t.yaml"))).toBe(false);
  });

  const NEEDS_TEMPLATE = "a filling needs `template:`, the flow template it fills, written as a `uses:` ref is";
  test.each([
    [
      "another key",
      "id: a\ntemplate: ./t\nfill: {x: 1}\nnodes: {}\n",
      "a filling holds only `id`, `name`, `version`, `template` and `fill`; the key 'nodes' would change the flow template beyond its holes",
      4,
    ],
    ["no id", "template: ./t\nfill: {x: 1}\n", "a filling needs `id:`: its filled flow runs, and keeps its default memory, under it", 1],
    ["a non-text id", "id: 1\ntemplate: ./t\nfill: {x: 1}\n", "`id:` must be text, but YAML read it as an integer; put it in quotes", 1],
    ["a non-text name", "id: a\nname: [n]\ntemplate: ./t\nfill: {x: 1}\n", "`name:` must be text, but YAML read it as a list; put it in quotes", 2],
    ["a non-text version", "id: a\nversion: 1.0\ntemplate: ./t\nfill: {x: 1}\n", "`version:` must be text, but YAML read it as a float; put it in quotes", 2],
    ["no template:", "id: a\nfill: {x: 1}\n", NEEDS_TEMPLATE, 1],
    ["an empty template:", "id: a\ntemplate:\nfill: {x: 1}\n", NEEDS_TEMPLATE, 2],
    ["template: null", "id: a\ntemplate: null\nfill: {x: 1}\n", NEEDS_TEMPLATE, 2],
    ['template: ""', 'id: a\ntemplate: ""\nfill: {x: 1}\n', NEEDS_TEMPLATE, 2],
    ["template: [a]", "id: a\ntemplate: [a]\nfill: {x: 1}\n", "`template:` must be text, but YAML read it as a list; put it in quotes", 2],
    ["no fill", "id: a\ntemplate: ./t\n", "a filling needs `fill:`, a mapping of hole names to values", 1],
    ["fill: [a]", "id: a\ntemplate: ./t\nfill: [a]\n", "a filling needs `fill:`, a mapping of hole names to values", 3],
    ["an empty fill", "id: a\ntemplate: ./t\nfill: {}\n", "a filling fills at least one hole", 3],
    ["a scheme", "id: a\ntemplate: hub:t\nfill: {x: 1}\n", "`template:` is a local ref, a path without `.yaml`; `hub:` isn't read here", 2],
    ["a tool module", "id: a\ntemplate: ./t.ts\nfill: {x: 1}\n", "`template:` names a flow template, written as a `uses:` ref is, not a tool module", 2],
    ["an empty version", "id: a\ntemplate: ./t@\nfill: {x: 1}\n", "`template:` ref './t@' has an empty version (trailing '@')", 2],
    ["no path", "id: a\ntemplate: '@1'\nfill: {x: 1}\n", "`template:` ref '@1' has no flow path", 2],
    ["an empty document", "", "a filling is a mapping of `id`, `name`, `version`, `template` and `fill`", 1],
    ["a top-level list", "- a\n", "a filling is a mapping of `id`, `name`, `version`, `template` and `fill`", 1],
  ])("%s is refused at its line", (_, text, message, line) => {
    const error = loadError(() => read(text));
    expect(error.message).toBe(message);
    expect([error.diagnostic.frames[0]?.label, error.diagnostic.frames[0]?.range.startLine]).toEqual(["f.yaml", line]);
  });
});

describe("parseLayer", () => {
  test.each([
    ["a hole filled twice", "id: a\ntemplate: ./t\nfill:\n  company: Acme\n  company: Beta\n", "duplicate key 'company' (first at line 4)", 5],
    ["id twice", "id: a\nid: b\ntemplate: ./t\nfill: {x: 1}\n", "duplicate key 'id' (first at line 1)", 2],
  ])("%s is an error at the second key, naming the first's line, never last-wins", (_, text, head, line) => {
    const error = loadError(() => parseLayer(text, "f.yaml"));
    expect(error.message).toBe(`${head}; a YAML mapping's keys must be unique, so remove or rename one`);
    expect([error.diagnostic.frames[0]!.label, error.diagnostic.frames[0]!.range.startLine]).toEqual(["f.yaml", line]);
  });

  test("a key YAML reads as no text is refused", () => {
    expect(loadError(() => parseLayer("id: a\ntemplate: ./t\nfill:\n  1: x\n", "f.yaml")).message).toStartWith(
      "the key `1` was read by YAML as an integer, but names in a flow must be text",
    );
  });

  test("a {{ that isn't the escape is the reader's error; bad YAML is an invalid filling", () => {
    expect(loadError(() => parseLayer("id: a\ntemplate: ./t\nfill:\n  x: '{{y}}'\n", "f.yaml")).message).toStartWith(
      "'{{y}}' in a filling: a filling holds no hole",
    );
    expect(loadError(() => parseLayer("fill: [\n", "f.yaml")).message).toStartWith("invalid filling: ");
  });
});
