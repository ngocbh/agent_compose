/**
 * The `{{` reader and pass 1: a flow file's `{{name}}` holes, the escape `{{"{{"}}`, the `{{` it
 * refuses, and the places a hole may not stand.
 */

import { afterEach, describe, expect, test } from "bun:test";

import { parseSourceDocument } from "../../src/compose/parse/file.ts";
import { HoleError, SourceSyntaxError } from "../../src/compose/source/common.ts";
import { parseYamlLiteral, SourceDocument } from "../../src/compose/source/document.ts";
import {
  HOLE_ESCAPE,
  holePlaceError,
  type HoleSite,
  codeField,
  readHoles,
  SCAN_MARK,
  verbatimSyntax,
} from "../../src/compose/source/holes.ts";
import { BUILTIN, install } from "../../src/defaults.ts";
import { SourceRange } from "../../src/diagnostics.ts";
import { loadError } from "../helpers/declarations.ts";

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

  test("the reader takes time linear in the text", () => {
    // Many holes on one line, and a long run of spaces inside braces, each read once.
    const start = performance.now();
    expect(readHoles("{{h}} ".repeat(600_000), "holes").holes).toHaveLength(600_000);
    expect(() => readHoles(`{{a${" ".repeat(300_000)}b}}`, "holes")).toThrow(HoleError);
    expect(performance.now() - start).toBeLessThan(5000);
  });

  test("off, nothing is read", () => {
    expect(readHoles("{{café}} {{x", "off").holes).toEqual([]);
  });
});

const ESC = '{{"{{"}}';
const FIX = `write a literal \`{{\` as \`${ESC}\``;
const NAME = "a hole's name is ASCII letters, digits and `_`, not starting with a digit";
const IN_TEMPLATE = "in a text template (a prompt, a binding, the flow's `output:`, `llm_config`)";
const ELSEWHERE = "elsewhere (`code:`, `description:`, a default, `env`)";
const INCLUDE = "or put the text in a file you `!include`";

describe("readHoles refuses", () => {
  test.each([
    ["{{café}}", `'{{café}}' is not a hole: ${NAME}; ${FIX}`],
    ["a {{a.b}} c", `'{{a.b}}' is not a hole: ${NAME}; ${FIX}`],
    ["{{1}}", `'{{1}}' is not a hole: ${NAME}; ${FIX}`],
    ["{{}}", `'{{}}' is not a hole: ${NAME}; ${FIX}`],
    ["run {{x and more", `'{{x and more' is not a hole: close it as \`{{x}}\` on the same line; ${FIX}`],
    ["{{x\n}}", `'{{x' is not a hole: close it as \`{{x}}\` on the same line; ${FIX}`],
    // A lone `$` opens a `${` in a text template, so the two kinds of field write it differently.
    [
      "token: ${{ secrets.TOKEN }}",
      `'\${{ secrets.TOKEN }}' is not a hole: write its \`\${{\` as \`$$${ESC}\` ${IN_TEMPLATE} and as \`$${ESC}\` ${ELSEWHERE}, ${INCLUDE}`,
    ],
    // An even run reads the same either way: `$$` is a literal `$` in a text template, and as written elsewhere.
    ["token: $${{ secrets.TOKEN }}", `'$\${{ secrets.TOKEN }}' is not a hole: write its \`$\${{\` as \`$$${ESC}\`, ${INCLUDE}`],
    [
      "a $$${{ x.y }}",
      `'$$\${{ x.y }}' is not a hole: write its \`$$\${{\` as \`$$$$${ESC}\` ${IN_TEMPLATE} and as \`$$$${ESC}\` ${ELSEWHERE}, ${INCLUDE}`,
    ],
  ])("%j", (text, message) => {
    expect(() => readHoles(text, "holes")).toThrow(message);
  });

  test("in a double-quoted scalar the fix spells the escape as that scalar writes it", () => {
    expect(() => readHoles("{{a.b}}", "holes", true)).toThrow('write a literal `{{` as `{{\\"{{\\"}}`');
  });

  test("a message never splits a character, and escapes a lone surrogate", () => {
    const messageOf = (text: string) => {
      try {
        readHoles(text, "holes");
      } catch (error) {
        return (error as Error).message;
      }
      throw new Error("expected a refusal");
    };
    const long = messageOf(`{{${"a".repeat(36)}\u{1F600}b}}`);
    expect(long.isWellFormed()).toBe(true);
    expect(long).toStartWith(`'{{${"a".repeat(36)}\u{1F600}b}}' is not a hole`);
    const lone = messageOf("{{\ud83d}}");
    expect(lone.isWellFormed()).toBe(true);
    expect(lone).toStartWith("'{{\\ud83d}}' is not a hole");
    expect(messageOf(`{{${"x".repeat(300)}`)).toStartWith(`'{{${"x".repeat(197)}…' is not a hole`);
  });

  test("a hole after a `$` is still a hole", () => {
    expect(readHoles("cost: ${{amount}}", "holes").holes).toEqual([{ name: "amount", start: 7, end: 17 }]);
  });

  test("three braces are no hole", () => {
    expect(() => readHoles("{{{x}}}", "holes")).toThrow(/is not a hole/);
  });

  test("a filling holds no hole; any other {{ in it gets the flow file's message", () => {
    expect(() => readHoles("Acme {{x}}", "escape")).toThrow(`'{{x}}' in a filling: a filling holds no hole; ${FIX}`);
    expect(() => readHoles("{{café}}", "escape")).toThrow(`'{{café}}' is not a hole: ${NAME}; ${FIX}`);
  });

  test("in a filling, a {{ right after a $ gets the flow file's $ advice, a hole's name or not", () => {
    for (const text of ["run ${{ x }}", "run ${{ secrets.T }}"]) {
      expect(() => readHoles(text, "escape")).toThrow(`as \`$$${ESC}\` ${IN_TEMPLATE} and as \`$${ESC}\` ${ELSEWHERE}, ${INCLUDE}`);
    }
  });
});

/** A hole site at `keyPath`. */
const site = (keyPath: (string | number)[], kind: HoleSite["kind"] = "value", tag: string | null = null): HoleSite => ({
  name: "x",
  range: new SourceRange(1, 1, 1, 6),
  keyPath,
  kind,
  tag,
});

/**
 * The document the place tests read: a multi-node def `d`, a single-node def `one`, a node `a`,
 * and a `map` node `l` with an inline body.
 */
const DOC = {
  defs: { d: { nodes: { a: {} } }, one: { kind: "agent" } },
  nodes: { a: { kind: "agent" }, l: { kind: "map", nodes: { b: {} } } },
};

const OUTPUT_TYPE =
  "a node's `output:` is a type written as tags, and a hole can't be a tag; name a typedef and fill that: " +
  "`output: !Verdict` with `typedefs: {Verdict: {{verdict}}}`";

describe("holePlaceError", () => {
  test.each([
    [["llm_config"]],
    [["env"]],
    [["output"]],
    [["description"]],
    [["uses", "helper"]],
    [["typedefs", "Verdict"]],
    [["nodes", "a", "llm_config"]],
    [["nodes", "a", "tools"]],
    [["nodes", "a", "tools", 0]],
    [["nodes", "a", "prompt"]],
    [["nodes", "a", "kind"]],
    [["nodes", "a", "call"]],
    [["nodes", "a", "input", "issue"]],
    [["defs", "d", "nodes", "a", "prompt"]],
    [["nodes", "l", "nodes", "b", "prompt"]],
  ])("a hole may stand at %j", (path) => {
    expect(holePlaceError(site(path), DOC)).toBeNull();
  });

  test("an input default, a variable or a value entry takes a hole after a tag", () => {
    expect(holePlaceError(site(["input", "issue"], "value", "str"), DOC)).toBeNull();
    expect(holePlaceError(site(["nodes", "a", "variables", "tone"], "value", "str"), DOC)).toBeNull();
    expect(holePlaceError(site(["nodes", "v"], "value", "str"), DOC)).toBeNull();
  });

  test.each([
    [[], "value", "a hole can't be the whole document: its keys are the flow's sections"],
    [["id"], "value", "`id:` takes no hole: it sets the flow's identity, and a filling sets its own"],
    [["name"], "text", "`name:` takes no hole: it sets the flow's identity, and a filling sets its own"],
    [["version"], "value", "`version:` takes no hole: it sets the flow's identity, and a filling sets its own"],
    [["system", "paths", 0], "text", "`system:` takes no hole: it decides where the file's `uses:` refs resolve"],
    [["nodes"], "value", "a hole can't be the whole `nodes:`: it is a mapping of names, which a flow template keeps"],
    [["input"], "value", "a hole can't be the whole `input:`: it is a mapping of names, which a flow template keeps"],
    [["uses"], "value", "a hole can't be the whole `uses:`: it is a mapping of names, which a flow template keeps"],
    [["defs"], "value", "a hole can't be the whole `defs:`: it is a mapping of names, which a flow template keeps"],
    [["typedefs"], "value", "a hole can't be the whole `typedefs:`: it is a mapping of names, which a flow template keeps"],
    [["nodes", "a", "input"], "value", "a hole can't be the whole `input:`: it is a mapping of names, which a flow template keeps"],
    [["nodes", "a", "variables"], "value", "a hole can't be the whole `variables:`: it is a mapping of names, which a flow template keeps"],
    [["nodes", "a", "nodes"], "value", "a hole can't be the whole `nodes:`: it is a mapping of names, which a flow template keeps"],
    [["nodes", "a"], "value", "a hole can't be a whole node: it holds `kind:`, `nodes:` and `input:`; put holes in its fields"],
    [["defs", "d"], "value", "a hole can't be a whole `defs:` entry: it holds `kind:`, `nodes:` and `input:`; put holes in its fields"],
    [["input", "tone"], "value", "`input:` entry 'tone' declares its type with a tag, and a fill carries none; put the hole after a tag, one entry at a time: `tone: !str {{tone}}`"],
    [["nodes", "a", "variables", "tone"], "value", "`variables:` entry 'tone' declares its type with a tag, and a fill carries none; put the hole after a tag, one entry at a time: `tone: !str {{tone}}`"],
    [["nodes", "a", "output"], "value", "a node's `output:` is a type written as tags, and a hole can't be a tag; name a typedef and fill that: `output: !Verdict` with `typedefs: {Verdict: {{verdict}}}`"],
    [["nodes", "a", "output", "label"], "text", "a node's `output:` is a type written as tags, and a hole can't be a tag; name a typedef and fill that: `output: !Verdict` with `typedefs: {Verdict: {{verdict}}}`"],
  ])("a hole can't stand at %j", (path, kind, message) => {
    expect(holePlaceError(site(path as (string | number)[], kind as HoleSite["kind"]), DOC)).toBe(message);
  });

  test("a single-node def is a node: its `output:` is a type, and its `input:` and `variables:` declare", () => {
    expect(holePlaceError(site(["defs", "one", "output"]), DOC)).toBe(OUTPUT_TYPE);
    expect(holePlaceError(site(["defs", "one", "output", "b"], "text"), DOC)).toBe(OUTPUT_TYPE);
    expect(holePlaceError(site(["defs", "one", "variables"]), DOC)).toStartWith("a hole can't be the whole `variables:`");
    expect(holePlaceError(site(["defs", "one", "input"]), DOC)).toStartWith("a hole can't be the whole `input:`");
    expect(holePlaceError(site(["defs", "one", "variables", "t"]), DOC)).toStartWith("`variables:` entry 't' declares");
    expect(holePlaceError(site(["defs", "one", "input", "q"]), DOC)).toStartWith("`input:` entry 'q' declares");
    expect(holePlaceError(site(["defs", "one", "variables", "t"], "value", "str"), DOC)).toBeNull();
    expect(holePlaceError(site(["defs", "one", "prompt"], "text"), DOC)).toBeNull();
  });

  test("a multi-node def's `output:` and an inline body's are expressions, which take a hole", () => {
    expect(holePlaceError(site(["defs", "d", "output"]), DOC)).toBeNull();
    expect(holePlaceError(site(["nodes", "l", "output"]), DOC)).toBeNull();
    expect(holePlaceError(site(["nodes", "l", "output"], "text"), DOC)).toBeNull();
    expect(holePlaceError(site(["nodes", "a", "output"]), DOC)).toBe(OUTPUT_TYPE);
  });

  test("a compact flow takes no hole anywhere", () => {
    expect(holePlaceError(site(["prompt"], "text"), { kind: "agent" })).toBe(
      "a compact flow (top-level `kind:` and no `nodes:`) can't hold a hole: its `id:` names its node; write it with `nodes:`",
    );
  });
});

/** A range's coordinates, for comparing a range of any class. */
const at = (range: SourceRange) => [range.startLine, range.startCol, range.endLine, range.endCol];

/** Return the error parsing `text` throws. */
function refusal(text: string): SourceSyntaxError {
  try {
    SourceDocument.parse(text, "t.yaml");
  } catch (error) {
    if (error instanceof SourceSyntaxError) return error;
    throw error;
  }
  throw new Error("expected a refusal");
}

describe("pass 1", () => {
  test("a document with no hole lists none, whichever reader parsed it", () => {
    expect(SourceDocument.parse("a: x\n", "t.yaml").holes).toEqual([]);
    expect(SourceDocument.parseData('a: "{{x}}"\n', "d.yaml").holes).toEqual([]);
  });

  test("parseYamlLiteral reads no {{", () => {
    expect(parseYamlLiteral("{a: '{{café}}'}")).toEqual({ a: "{{café}}" });
  });
});

describe("pass 1, unquoted", () => {
  test("an unquoted hole reads as its text until a fill takes its place", () => {
    expect(SourceDocument.parse("llm_config: {{llm}}\n", "t.yaml").root.value).toEqual({ llm_config: "{{llm}}" });
  });

  test("the unquoted escape reads as {{", () => {
    expect(SourceDocument.parse('a: {{"{{"}}\n', "t.yaml").root.value).toEqual({ a: "{{" });
  });

  test("look-alikes of a hole build no hole", () => {
    expect(refusal("a: { {x} }\n").message).toStartWith("a list or mapping can't be a mapping key");
    expect(refusal("a: {? {x}}\n").message).toStartWith("a list or mapping can't be a mapping key");
  });

  test("an unquoted {{ that isn't a hole fails at its braces", () => {
    const error = refusal("a: {{a.b}}\n");
    expect(error).toBeInstanceOf(HoleError);
    expect(error.message).toStartWith("'{{a.b}}' is not a hole");
    expect(at(error.range!)).toEqual([1, 4, 1, 11]);
  });
});

describe("pass 1, sites", () => {
  test("each unquoted hole is listed: its name, kind, key path, tag and braces", () => {
    const document = SourceDocument.parse("llm_config: {{llm}}\nnodes:\n  a:\n    tools: {{tools}}\n", "t.yaml");
    expect(document.holes.map((h) => [h.name, h.kind, h.keyPath, h.tag, at(h.range)])).toEqual([
      ["llm", "value", ["llm_config"], null, [1, 13, 1, 20]],
      ["tools", "value", ["nodes", "a", "tools"], null, [4, 12, 4, 21]],
    ]);
  });

  test("holes on many lines of a | block are located in time linear in the text", () => {
    const start = performance.now();
    const lines = Array.from({ length: 50_000 }, (_, i) => `  {{h${i}}}\n`).join("");
    expect(SourceDocument.parse(`a: |\n${lines}`, "t.yaml").holes).toHaveLength(50_000);
    expect(performance.now() - start).toBeLessThan(5000);
  });

  test("a hole an alias reaches twice is listed once, at its first path", () => {
    expect(SourceDocument.parse("x: &n {a: {{h}}}\ny: *n\n", "t.yaml").holes.map((h) => [h.name, h.keyPath])).toEqual([
      ["h", ["x", "a"]],
    ]);
  });

  test("a name a scalar holds twice is listed once for it, in a | block as in other text", () => {
    const document = SourceDocument.parse('a: "{{x}} and {{x}}"\nb: |\n  {{y}}\n  {{y}} {{z}}\n', "t.yaml");
    expect(document.holes.map((h) => [h.name, at(h.range)])).toEqual([
      ["x", [1, 4, 1, 21]],
      ["y", [3, 3, 3, 8]],
      ["z", [4, 3, 4, 14]],
    ]);
  });

  test("a hole in a `<<:` merge source's pair that the merging mapping overrides is still listed", () => {
    expect(SourceDocument.parse('m: {<<: {a: "{{x}}"}, a: 1}\n', "t.yaml").holes.map((h) => [h.name, h.keyPath])).toEqual([
      ["x", ["m", "a"]],
    ]);
  });

  test("a core tag on the unquoted escape is refused, not dropped", () => {
    expect(refusal('a: !!int {{"{{"}}\n').message).toBe(
      "a core tag (`!!int`) can't go on the unquoted escape, which YAML reads as a mapping; quote it, as in `'{{\"{{\"}}'`",
    );
  });
});

describe("pass 1, scalars", () => {
  test("a scalar that is one hole is a whole-value hole; holes inside text are text holes", () => {
    const document = SourceDocument.parse('a: "{{ x }}"\nb: Triage for {{company}}.\nc: |\n  Hello\n  {{name}}\n', "t.yaml");
    expect(document.holes.map((h) => [h.name, h.kind, h.keyPath, at(h.range)])).toEqual([
      ["x", "value", ["a"], [1, 4, 1, 13]],
      ["company", "text", ["b"], [2, 4, 2, 27]],
      ["name", "text", ["c"], [5, 3, 5, 11]],
    ]);
    expect(document.root.value).toEqual({ a: "{{ x }}", b: "Triage for {{company}}.", c: "Hello\n{{name}}\n" });
  });

  test("an escape in a scalar reads as {{", () => {
    expect(SourceDocument.parse('a: "x {{\\"{{\\"}} y"\n', "t.yaml").root.value).toEqual({ a: "x {{ y" });
    expect(SourceDocument.parse('a: "x {{\\"{{\\"}} y"\n', "t.yaml").holes).toEqual([]);
  });

  test("a key holding a hole is refused; a key holding the escape reads as {{", () => {
    expect(refusal('"{{k}}": 1\n').message).toBe(
      "a hole can't be a mapping key: a flow template's keys are fixed; write the key and fill its value",
    );
    expect(SourceDocument.parse('"{{\\"{{\\"}}k": 1\n', "t.yaml").root.value).toEqual({ "{{k": 1n });
  });

  test.each([
    ['a: &h "{{x}}"\n', "an anchor can't go on a hole"],
    ["a: &h {{x}}\n", "an anchor can't go on a hole"],
    ['a: !!str "{{x}}"\n', "a core tag (`!!str`) can't go on a hole"],
    ["a: !!str {{x}}\n", "a core tag (`!!str`) can't go on a hole"],
    ["a: &h !include prompts/{{x}}.md\n", "an anchor can't go on a hole"],
  ])("%j is refused", (text, message) => {
    expect(refusal(text).message).toStartWith(message);
  });
});

describe("pass 1, keys and merges", () => {
  test.each(["{{k}}: 1\n", "a: [{{k}}: 1]\n", "nodes:\n  {{node}}: !str x\n"])("%j: a hole as a key", (text) => {
    expect(refusal(text).message).toStartWith("a hole can't be a mapping key");
  });

  test.each(["a:\n  <<: {{base}}\n", "a:\n  <<: [{{base}}]\n"])("%j: a hole as a merge source", (text) => {
    expect(refusal(text).message).toBe("a hole can't be a `<<:` merge source: it merges keys, which a flow template keeps");
  });

  test("an alias to a hole deeper than the merge is refused", () => {
    // The anchor on the hole or the merge of it, whichever the walk meets first.
    expect(refusal("d:\n  e:\n    x: &h {{base}}\nm: {<<: *h}\n").message).toMatch(/hole/);
  });

  // Only a hole gets the hole's error: a bad `{{` keeps the reader's, and the escape is a mapping as written.
  test.each(["{{a.b}}: 1\n", "a:\n  <<: {{a.b}}\n"])("%j: a bad {{ keeps the reader's message", (text) => {
    expect(refusal(text).message).toStartWith("'{{a.b}}' is not a hole");
  });

  test('an unquoted escape as a key is a mapping, as written; quoted it is the text "{{"', () => {
    expect(refusal('{{"{{"}}: 1\n').message).toStartWith("a list or mapping can't be a mapping key");
    expect(SourceDocument.parse('"{{\\"{{\\"}}": 1\n', "t.yaml").root.value).toEqual({ "{{": 1n });
  });
});

describe("pass 1, places", () => {
  afterEach(() => install(BUILTIN));

  test("a hole in a refused place fails at the hole", () => {
    const error = refusal("id: t\nname: t\nnodes: {{nodes}}\n");
    expect(error.message).toStartWith("a hole can't be the whole `nodes:`");
    expect(at(error.range!)).toEqual([3, 8, 3, 17]);
  });

  test("a place reached through an alias is checked too", () => {
    expect(refusal("x: &n {a: {{body}}}\nnodes: *n\n").message).toStartWith("a hole can't be a whole node");
  });

  test("a place reached through a merge is checked too", () => {
    expect(refusal("d: &d {output: {{o}}}\nnodes:\n  a:\n    <<: *d\n").message).toStartWith("a node's `output:`");
  });

  test("a defs entry without `nodes:` is a node; a node with `nodes:` has an expression for `output:`", () => {
    const H = "id: f\nname: f\n";
    const one = "defs:\n  d:\n    kind: agent\n";
    expect(refusal(`${H}${one}    output: {{o}}\n`).message).toStartWith("a node's `output:`");
    expect(refusal(`${H}${one}    variables: {{v}}\n`).message).toStartWith("a hole can't be the whole `variables:`");
    expect(refusal(`${H}${one}    variables:\n      t: {{t}}\n`).message).toStartWith("`variables:` entry 't' declares");
    const many = "defs:\n  d:\n    nodes:\n      s: !str x\n    output: ${s.output} {{tail}}\n";
    expect(SourceDocument.parse(H + many, "t.yaml").holes.map((h) => h.keyPath)).toEqual([["defs", "d", "output"]]);
    const inline = "nodes:\n  l:\n    kind: call\n    nodes:\n      s: !str x\n    output: {{out}}\n";
    expect(SourceDocument.parse(H + inline, "t.yaml").holes.map((h) => h.keyPath)).toEqual([["nodes", "l", "output"]]);
  });

  test("a compact flow takes no hole", () => {
    expect(refusal('id: t\nname: t\nkind: agent\nprompt: "{{p}}"\noutput: !str\n').message).toStartWith(
      "a compact flow (top-level `kind:` and no `nodes:`) can't hold a hole",
    );
  });

  test("two holes parse: the repeated-key walk treats a hole as a leaf", () => {
    expect(SourceDocument.parse("a: {{x}}\nb: {{y}}\n", "t.yaml").holes.map((h) => h.name)).toEqual(["x", "y"]);
  });

  test("the YAML limits count an unquoted hole as one leaf", () => {
    install({ ...BUILTIN, maxYamlNodes: 3 });
    expect(SourceDocument.parse("a: {{x}}\n", "t.yaml").holes).toHaveLength(1);
  });
});

test("!include on a hole, or a path holding one, makes a path hole the parse doesn't read", () => {
  const document = SourceDocument.parse(
    "a: !include {{p}}\nb: !include prompts/{{p}}.md\nc: !include(str) x.md\n",
    "t.yaml",
  );
  expect(document.holes.map((h) => [h.name, h.kind, h.keyPath])).toEqual([
    ["p", "path", ["a"]],
    ["p", "path", ["b"]],
  ]);
  expect(document.includes.map((site) => site.path)).toEqual(["x.md"]);
  // The escape is no hole: quoted it names the file `{{`; unquoted it is a mapping, which `!include` refuses.
  expect(SourceDocument.parse(`a: !include '${HOLE_ESCAPE}'\n`, "t.yaml").includes.map((site) => site.path)).toEqual(["{{"]);
  expect(refusal(`a: !include ${HOLE_ESCAPE}\n`).message).toStartWith("`!include` reads a file's text into a string");
});

describe("pass 1, messages", () => {
  test.each(["p: {{x}} rocks\n", "p: [a {{x}}]\n"])("%j: YAML's error adds the quoting hint", (text) => {
    expect(refusal(text).message).toEndWith(
      'hint: quote text that starts with a hole or sits inside [...] or {...}, as in "{{company}} triage"',
    );
  });

  test("the escape a refusal shows is spelled as the scalar writes it", () => {
    expect(refusal('p: "a {{a.b}}"\n').message).toEndWith('write a literal `{{` as `{{\\"{{\\"}}`');
    expect(refusal("p: 'a {{a.b}}'\n").message).toEndWith('write a literal `{{` as `{{"{{"}}`');
    expect(refusal('"{{a.b}}": 1\n').message).toEndWith('write a literal `{{` as `{{\\"{{\\"}}`');
    expect(refusal('a: !include "p/{{a.b}}"\n').message).toEndWith('write a literal `{{` as `{{\\"{{\\"}}`');
    expect(SourceDocument.parse('p: "Use {{\\"{{\\"}} user.name }}"\n', "t.yaml").root.value).toEqual({ p: "Use {{ user.name }}" });
  });

  test("the escape written as is inside double quotes gets the hint to write it as they need", () => {
    const message = refusal('p: "Use {{"{{"}} user.name }} here"\n').message;
    expect(message).toEndWith('hint: inside "...", write the escape as {{\\"{{\\"}}');
    expect(message).not.toContain("hint: quote text");
  });

  test("a hole error is the flow template's, not invalid YAML", () => {
    const error = loadError(() => parseSourceDocument("id: t\nname: t\nnodes: {{n}}\n", "t.yaml"));
    expect(error.message).toStartWith("a hole can't be the whole `nodes:`");
    expect(error.diagnostic.frames[0]!.label).toBe("t.yaml");
  });
});

/**
 * Return `text` as `spliceFills` scans it for a verbatim fill at `{{c}}` while every other hole is
 * open: each hole one `SCAN_MARK`, with the offset of `{{c}}`'s.
 */
function scanOf(text: string): [scan: string, at: number] {
  const read = readHoles(text, "holes");
  let scan = "";
  let from = 0;
  let at = -1;
  for (const hole of read.holes) {
    scan += read.text.slice(from, hole.start);
    if (hole.name === "c") at = scan.length;
    scan += SCAN_MARK;
    from = hole.end;
  }
  return [scan + read.text.slice(from), at];
}

describe("verbatimSyntax", () => {
  /** What a verbatim value at `{{c}}` in `text` would be read as: part of an expression, or text (null). */
  const readAs = (text: string) => verbatimSyntax(...scanOf(text));
  test.each(["${input.c == '{{c}}'}", "a ${{c}}", "a $$${{c}}", "${x} ${'}' + '{{c}}'}", "a ${unclosed {{c}}", "{{x}}${ {{c}}"])(
    "%j joins an expression",
    (text) => {
      expect(readAs(text)).toBe("expression");
    },
  );
  test.each(["$${q} {{c}}", "a ${q} {{c}}", "a $ {{c}}", "a $${{c}}", "{{c}}${q}"])("%j stays text", (text) => {
    expect(readAs(text)).toBeNull();
  });
  test("the scan reads an authored fill as written: a lone $ it ends in, or a ${ it leaves open, joins", () => {
    expect(verbatimSyntax(`Pay US$${SCAN_MARK} now`, 7)).toBe("expression");
    expect(verbatimSyntax(`Pay \${input.a + '${SCAN_MARK} now`, 17)).toBe("expression");
    expect(verbatimSyntax(`Pay US$$${SCAN_MARK} now`, 8)).toBeNull();
  });
});

describe("verbatimSyntax, directives", () => {
  /** What a verbatim value at `{{c}}` reads as, `spliced` being the plain scalar's text once filled. */
  const readAs = (text: string, spliced: string | null) => verbatimSyntax(...scanOf(text), spliced);
  test("a plain scalar that reads as a call(...) once filled is a directive", () => {
    expect(readAs("call(helper, a={{c}})", "call(helper, a=one, b=two)")).toBe("directive");
    expect(readAs("c{{c}}", "call(helper)")).toBe("directive");
    expect(readAs("  call ({{c}})", "  call (x)")).toBe("directive");
  });
  test("text that isn't a call, or no plain text at all (null), stays text", () => {
    expect(readAs("Triage for {{c}}.", "Triage for call(x).")).toBeNull();
    expect(readAs("call(helper, a={{c}})", null)).toBeNull();
  });
});

describe("codeField", () => {
  test.each([
    [["nodes", "c", "code"], "code"],
    [["nodes", "l", "nodes", "c", "code"], "code"],
    [["defs", "d", "code"], "code"],
    [["defs", "d", "nodes", "c", "code"], "code"],
    [["uses", "t"], "uses"],
    [["uses", "t", "path"], "uses"],
    [["defs", "d", "uses", "t"], "uses"],
    [["nodes", "c", "uses", "t"], null],
    [["nodes", "c", "input", "code"], null],
    [["nodes", "c", "env", "code"], null],
    [["typedefs", "T", "code"], null],
    [["nodes", "c", "prompt"], null],
    [["nodes", "c", "tools", 0], null],
  ] as [(string | number)[], "code" | "uses" | null][])("%j: %p", (path, want) => {
    expect(codeField(path)).toBe(want);
  });
});
