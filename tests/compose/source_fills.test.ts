/**
 * Fills in the source layer: a filling parses under its own rules and lists its fills, and pass 2
 * places them at holes, whole or spliced into text, with their marks, weight and frames.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { LoadError } from "../../src/compose/helpers/errors.ts";
import { parseSourceDocument } from "../../src/compose/parse/file.ts";
import { FillRange } from "../../src/compose/source/common.ts";
import { type Fill, SourceDocument } from "../../src/compose/source/document.ts";
import { BUILTIN, install } from "../../src/defaults.ts";
import { SourceRange } from "../../src/diagnostics.ts";
import { loadError, loadErrorAsync } from "../helpers/declarations.ts";
import { filled, fillsOf, IN_CALL, IN_CODE, IN_DIRECTIVE, IN_USES, loadFilled, P5 } from "../helpers/fills.ts";

/** A range's coordinates, for comparing a range of any class. */
const at = (range: SourceRange | null) => (range === null ? null : [range.startLine, range.startCol, range.endLine, range.endCol]);

describe("marks", () => {
  test("a parsed scalar has no verbatim parts", () => {
    expect(SourceDocument.parse("a: x\n", "t.yaml").root.child("a").verbatimParts).toBeNull();
  });

  test("a FillRange sits at the hole and names where its fill came from", () => {
    const range = new FillRange(new SourceRange(3, 5, 3, 12), [
      { name: "llm", label: "acme.yaml", text: "fill:\n  llm: x\n", range: new SourceRange(2, 8, 2, 9) },
    ]);
    expect(at(range)).toEqual([3, 5, 3, 12]);
    expect(range.fills.map((part) => [part.name, part.label, part.range.startLine])).toEqual([["llm", "acme.yaml", 2]]);
  });
});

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
    ["a hole", "fill:\n  x: {{y}}\n", "'{{y}}' in a filling: a filling holds no hole"],
    ["a quoted hole", 'fill:\n  x: "a {{y}}"\n', "'{{y}}' in a filling: a filling holds no hole"],
    ["a hole outside fill:", "id: '{{y}}'\nfill: {x: 1}\n", "'{{y}}' in a filling: a filling holds no hole"],
    ["a tag", "fill:\n  x: !str y\n", "a tag (`!str`) can't be used here"],
    ["an anchor", "fill:\n  x: &a y\n", "an anchor (`&a`) can't be used here"],
    ["a merge key", "fill:\n  <<: {x: 1}\n", "a `<<:` merge key can't be used here"],
    ["an !include(T) of a YAML type", "fill:\n  x: !include(list(str)) a.yaml\n", "a filling can't use `!include(list(str))`"],
  ])("a filling refuses %s", (_, text, message) => {
    expect(() => SourceDocument.parseFilling(text, "f.yaml")).toThrow(message);
  });

  test.each([
    ["id: !include a.md\nfill: {x: 1}\n", "!include"],
    ["template: !include a.md\nfill: {x: 1}\n", "!include"],
    ["name: !include(str) a.md\nfill: {x: 1}\n", "!include(str)"],
    ["version: !include(list(str)) a.yaml\nfill: {x: 1}\n", "!include(list(str))"],
    ["fill: !include a.md\n", "!include"],
  ])("%j: a filling's !include goes only on a value under fill:", (text, tag) => {
    expect(() => SourceDocument.parseFilling(text, "f.yaml", new Map([["a.md", "x"]]))).toThrow(
      `a filling's \`${tag}\` goes only on a value under \`fill:\`; write this value out here`,
    );
  });

  test("a YAML error by the escape written as is in double quotes says how to write it; no other {{ hint", () => {
    let message = "";
    try {
      SourceDocument.parseFilling('fill:\n  x: "a {{"{{"}} b"\n', "f.yaml");
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toEndWith('\nhint: inside "...", write the escape as {{\\"{{\\"}}');
    expect(() => SourceDocument.parseFilling("fill:\n  x: [{{y}}\n", "f.yaml")).toThrow(/^(?![\s\S]*hint: quote)/);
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

describe("whole-value holes", () => {
  test("a whole-value hole takes a copy of its fill's value, quoted or not", () => {
    const fills = fillsOf("  llm: {provider: openai, model: gpt-5}\n  tools: [notes, {web: [search]}]\n");
    const document = filled('a: {{llm}}\nb: "{{ tools }}"\nc: [{{llm}}]\n', fills);
    expect(document.root.value).toEqual({
      a: { provider: "openai", model: "gpt-5" },
      b: ["notes", { web: ["search"] }],
      c: [{ provider: "openai", model: "gpt-5" }],
    });
    expect(document.holes).toEqual([]);
  });

  test("a copy keeps its fill's style and text, and sits at the hole", () => {
    const root = filled("a: {{n}}\nb: {{s}}\n", fillsOf("  n: 1.10\n  s: 'it''s'\n")).root;
    expect([root.child("a").value, root.child("a").scalarText, root.child("b").scalarStyle]).toEqual([1.1, "1.10", "single"]);
    expect(at(root.child("a").range)).toEqual([1, 4, 1, 9]);
    expect((root.child("a").range as FillRange).fills.map((part) => [part.name, part.label, at(part.range)])).toEqual([
      ["n", "fill.yaml", [2, 6, 2, 10]],
    ]);
  });

  test("a local tag on the hole tags the copy", () => {
    expect(filled("input:\n  issue: !str {{d}}\n", fillsOf("  d: Login fails\n")).root.child("input").child("issue").tag).toBe("str");
  });

  test("a null fill puts null at a whole-value hole", () => {
    expect(filled('a: {{x}}\nb: "{{y}}"\n', fillsOf("  x:\n  y: null\n")).root.value).toEqual({ a: null, b: null });
  });

  test("a hole with no fill stays open", () => {
    expect(filled("a: {{x}}\nb: {{y}}\n", fillsOf("  x: 1\n")).holes.map((hole) => hole.name)).toEqual(["y"]);
  });
});

describe("marks on copies", () => {
  test("a verbatim fill's strings are marked verbatim; an authored fill's are not", () => {
    const lines = "  v: {k: 'a ${x}', n: [1, 'b']}\n";
    const host = filled("a: {{v}}\n", fillsOf(lines, { verbatim: true })).root.child("a");
    expect([host.child("k").verbatim, host.child("n").child(1).verbatim, host.child("n").child(0).verbatim]).toEqual([true, true, false]);
    expect(filled("a: {{v}}\n", fillsOf(lines)).root.child("a").child("k").verbatim).toBe(false);
  });

  test("a verbatim fill's plain strings copy as quoted text; an authored fill keeps its style", () => {
    const style = (verbatim: boolean) => filled("a: {{v}}\n", fillsOf("  v: [x, 1]\n", { verbatim })).root.child("a");
    expect([style(true).child(0).scalarStyle, style(true).child(1).scalarStyle]).toEqual(["double", "plain"]);
    expect(style(false).child(0).scalarStyle).toBe("plain");
  });

  test("an !include(str) fill stays verbatim and untagged; an !include fill stays included", () => {
    const layer = SourceDocument.parseFilling("fill:\n  s: !include(str) a.md\n  t: !include a.md\n", "f.yaml", new Map([["a.md", "x $$ y\n"]]));
    const root = filled("a: {{s}}\nb: {{t}}\n", layer.fills("fill")).root;
    expect([root.child("a").verbatim, root.child("a").tag, root.child("b").included]).toEqual([true, null, true]);
  });
});

describe("text holes", () => {
  test("a text hole takes its fill's text, or a number as its filling writes it", () => {
    const root = filled('p: "Triage ${issue} for {{company}} v{{v}}."\n', fillsOf("  company: Acme\n  v: 1.10\n")).root;
    expect(root.child("p").value).toBe("Triage ${issue} for Acme v1.10.");
    expect(root.child("p").verbatimParts).toBeNull();
    expect((root.child("p").range as FillRange).fills.map((part) => part.name)).toEqual(["company", "v"]);
  });

  test("an authored fill splices in as typed: its ${...} is read where it lands", () => {
    expect(filled('p: "a {{x}} b"\n', fillsOf("  x: '${input.y}'\n")).root.child("p").value).toBe("a ${input.y} b");
  });

  test("a block scalar keeps its line break around a text hole", () => {
    expect(filled("p: |\n  {{x}}\n", fillsOf("  x: hi\n")).root.child("p").value).toBe("hi\n");
  });

  test("a hole left open in text stays as written beside a filled one", () => {
    const document = filled('p: "{{a}} and {{b}}"\n', fillsOf("  a: x\n"));
    expect(document.root.child("p").value).toBe("x and {{b}}");
    expect(document.holes.map((hole) => [hole.name, hole.kind])).toEqual([["b", "text"]]);
  });

  test.each([
    ["null", "  x:\n", "null"],
    ["a boolean", "  x: true\n", "a boolean"],
    ["a mapping", "  x: {a: 1}\n", "a mapping"],
    ["a list", "  x: [1]\n", "a list"],
  ])("a text hole refuses %s, at the hole with a frame at the fill", (_, lines, what) => {
    let error: unknown;
    try {
      filled('p: "a {{x}}"\n', fillsOf(lines));
    } catch (thrown) {
      error = thrown;
    }
    expect(error).toBeInstanceOf(LoadError);
    expect((error as LoadError).message).toBe(`{{x}} sits in text, so its fill must be text or a number, not ${what}`);
    expect((error as LoadError).diagnostic.frames.map((frame) => frame.label)).toEqual(["t.yaml", "fill.yaml"]);
  });
});

/** The refusal of a verbatim fill at `{{c}}` inside `${...}`. */
const IN_EXPRESSION =
  "a verbatim fill (from code, --fill or `!include(str)`) is data, and {{c}} sits inside `${...}` or right after a lone `$`; give the text as typed instead: in a filling file, from --fill-file, or by `!include`";

/** Probe p2 (`plan-review-2/p2_authored_dollar.ts`): a text hole `{{cur}}` right before a text hole `{{amt}}`. */
const PAY = 'p: "Pay {{cur}}{{amt}} now"\n';

/** Fills for `PAY`: `cur` authored (a filling file's) and `amt` verbatim (a host's), each a YAML value as written. */
const payFills = (cur: string, amt: string) => new Map([...fillsOf(`  cur: ${cur}\n`), ...fillsOf(`  amt: ${amt}\n`, { verbatim: true })]);

/** The refusal of the verbatim fill at `{{amt}}`. */
const AMT_IN_EXPRESSION = IN_EXPRESSION.replace("{{c}}", "{{amt}}");

describe("verbatim text holes", () => {
  test("a verbatim fill keeps its text and records where it went", () => {
    const p = filled('p: "Triage ${issue} for {{c}}."\n', fillsOf("  c: 'A $5 ${x}'\n", { verbatim: true })).root.child("p");
    expect(p.value).toBe("Triage ${issue} for A $5 ${x}.");
    expect(p.verbatimParts).toEqual([[20, 29]]);
    expect(p.verbatim).toBe(false);
  });

  test("an !include(str) fill at a text hole is verbatim too", () => {
    const layer = SourceDocument.parseFilling("fill:\n  c: !include(str) c.md\n", "f.yaml", new Map([["c.md", "$$x"]]));
    expect(filled('p: "a {{c}}"\n', layer.fills("fill")).root.child("p").verbatimParts).toEqual([[2, 5]]);
  });

  test("a verbatim fill can't splice into an expression", () => {
    expect(() => filled("p: \"${input.c == '{{c}}'}\"\n", fillsOf("  c: x\n", { verbatim: true }))).toThrow(IN_EXPRESSION);
  });

  test("an authored fill splices into an expression as typed", () => {
    expect(filled("p: \"${input.c == '{{c}}'}\"\n", fillsOf("  c: x\n")).root.child("p").value).toBe("${input.c == 'x'}");
  });

  test("an authored fill ending in a lone $ right before a verbatim fill is refused (probe p2)", () => {
    expect(() => filled(PAY, payFills("'US$'", "'{input.secret}'"))).toThrow(AMT_IN_EXPRESSION);
  });

  test("an authored fill that leaves a ${ open before a verbatim fill is refused (probe p2)", () => {
    expect(() => filled(PAY, payFills(`"\${input.a + '"`, `"' + input.secret}"`))).toThrow(AMT_IN_EXPRESSION);
  });

  test("an authored $$ is a literal $, so a verbatim fill after it stays text", () => {
    const p = filled(PAY, payFills("'US$$'", "'{x}'")).root.child("p");
    expect([p.value, p.verbatimParts]).toEqual(["Pay US$${x} now", [[8, 11]]]);
  });

  test("a verbatim $ before a verbatim {x} stays text: a reader doubles every $ in a verbatim part", () => {
    const fills = new Map([...fillsOf("  cur: '$'\n", { verbatim: true }), ...fillsOf("  amt: '{x}'\n", { verbatim: true })]);
    const p = filled(PAY, fills).root.child("p");
    expect([p.value, p.verbatimParts]).toEqual(["Pay ${x} now", [[4, 5], [5, 8]]]);
  });

  test("an open hole inside a ${ beside a verbatim fill still refuses it", () => {
    expect(() => filled('p: "${ {{a}} {{c}}"\n', fillsOf("  c: x\n", { verbatim: true }))).toThrow(IN_EXPRESSION);
  });
});

describe("verbatim fills in a plain call(...)", () => {
  test.each(["one", "one, b=two", "one) ", "call(helper, a=x)"])("a verbatim %j is refused", (value) => {
    expect(() => filled(P5, fillsOf(`  v: ${JSON.stringify(value)}\n`, { verbatim: true }))).toThrow(IN_DIRECTIVE);
  });

  test("a plain call with a space before its ( is a call too", () => {
    expect(() => filled("p: call ({{v}})\n", fillsOf("  v: x\n", { verbatim: true }))).toThrow(IN_DIRECTIVE);
  });

  test("a verbatim value that makes the text a call(...) is refused too", () => {
    expect(() => filled("id: f\nname: f\nnodes: {}\noutput: c{{v}}\n", fillsOf('  v: "all(helper)"\n', { verbatim: true }))).toThrow(
      IN_DIRECTIVE,
    );
  });

  test("an authored fill is typed in: the call takes its arguments", () => {
    expect(filled(P5, fillsOf('  v: "one, b=two"\n')).root.child("nodes").child("n").child("input").child("x").value).toBe(
      "call(helper, a=one, b=two)",
    );
  });

  test("a quoted call(...) is text, so a verbatim value fills it", () => {
    const quoted = P5.replace("x: call(helper, a={{v}})", 'x: "call(helper, a={{v}})"');
    expect(filled(quoted, fillsOf('  v: "one, b=two"\n', { verbatim: true })).root.child("nodes").child("n").child("input").child("x").value).toBe(
      "call(helper, a=one, b=two)",
    );
  });

  test("plain text that isn't a call takes a verbatim value", () => {
    expect(filled("p: Triage for {{c}}.\n", fillsOf("  c: 'Acme, call(x)'\n", { verbatim: true })).root.child("p").value).toBe(
      "Triage for Acme, call(x).",
    );
  });
});

describe("host values at code: fields", () => {
  /** A code node `c` whose `code:` is `code`, as YAML written after the key. */
  const CODE_NODE = (code: string) => `id: f\nname: f\nnodes:\n  c:\n    kind: code\n    output: !str\n    code: ${code}\noutput: \${c.output}\n`;

  test.each([
    ["a whole code: value", CODE_NODE("{{v}}")],
    ["a code: body spliced into", CODE_NODE(`'return "<{{v}}>"'`)],
    ["a CODE ref's function", CODE_NODE("./x.ts:{{v}}")],
    ["a node whose kind: is a hole", 'id: f\nname: f\nnodes:\n  c:\n    kind: "{{k}}"\n    code: "{{v}}"\n'],
    ["a node in a node", 'id: f\nname: f\nnodes:\n  l:\n    kind: loop\n    nodes:\n      c:\n        code: "{{v}}"\n'],
    ["a single-node def", 'id: f\nname: f\ndefs:\n  d:\n    kind: code\n    code: "{{v}}"\n'],
    ["a def's node", 'id: f\nname: f\ndefs:\n  d:\n    nodes:\n      c:\n        code: "{{v}}"\n'],
    ["a code: an alias reaches", 'id: f\nname: f\nx: &m {kind: code, code: "{{v}}"}\nnodes:\n  c: *m\n'],
    ["the path of a code: !include, which picks the code", "id: f\nname: f\nnodes:\n  c:\n    kind: code\n    code: !include ./{{v}}.ts\n"],
    ["a whole code: !include path", "id: f\nname: f\nnodes:\n  c:\n    kind: code\n    code: !include {{v}}\n"],
  ])("%s refuses a host's value", (_, template) => {
    const fills = new Map([...fillsOf("  v: x\n", { verbatim: true }), ...fillsOf("  k: code\n")]);
    expect(() => filled(template, fills)).toThrow(IN_CODE);
  });

  test("an authored fill gives code, as typed in, and so does an !include(str) one", () => {
    const template = CODE_NODE('"{{v}}"');
    const code = (fills: ReadonlyMap<string, Fill>) => filled(template, fills).root.child("nodes").child("c").child("code").value;
    expect(code(fillsOf("  v: return 1\n"))).toBe("return 1");
    const layer = SourceDocument.parseFilling("fill:\n  v: !include(str) body.ts\n", "f.yaml", new Map([["body.ts", "return 2"]]));
    expect(code(layer.fills("fill"))).toBe("return 2");
  });

  test.each([
    ["a whole uses: entry", 'id: f\nname: f\nuses:\n  t: "{{v}}"\nnodes: {}\noutput: x\n', "  v: ./x.ts\n"],
    ["a uses: entry spliced into", "id: f\nname: f\nuses:\n  t: ./{{v}}.ts\nnodes: {}\noutput: x\n", "  v: x\n"],
  ])("%s refuses a host's value, which would pick the code that runs; an authored fill fills it", (_, template, lines) => {
    expect(() => filled(template, fillsOf(lines, { verbatim: true }))).toThrow(IN_USES);
    expect(filled(template, fillsOf(lines)).root.child("uses").child("t").value).toStartWith("./x");
  });

  test.each([
    ["a call node's whole call:", "nodes:\n  k: {kind: call, call: \"{{v}}\"}\n", "nodes"],
    ["a call: spliced into", "nodes:\n  k: {kind: call, call: \"x{{v}}\"}\n", "nodes"],
    ["a call: mapping's value", "nodes:\n  k: {kind: call, call: {t: \"{{v}}\"}}\n", "nodes"],
    ["a map node's call:", "nodes:\n  m: {kind: map, over: [1], call: \"{{v}}\"}\n", "nodes"],
    ["a loop node's call:", "nodes:\n  l: {kind: loop, times: 1, call: \"{{v}}\"}\n", "nodes"],
    ["a single-node def's call:", "defs:\n  d: {kind: call, call: \"{{v}}\"}\nnodes: {}\n", "defs"],
  ])("%s refuses a host's value, which would pick what runs; an authored fill fills it", (_, body, section) => {
    const template = `id: f\nname: f\n${body}output: x\n`;
    expect(() => filled(template, fillsOf("  v: helper\n", { verbatim: true }))).toThrow(IN_CALL);
    expect(filled(template, fillsOf("  v: helper\n")).root.child(section).value).toBeTruthy();
  });

  test("a field named code in a binding is data, so a host's value fills it", () => {
    const template = 'id: f\nname: f\nnodes:\n  c:\n    kind: code\n    input:\n      code: "{{v}}"\n    output: !str\n    code: return inputs.code\n';
    const input = filled(template, fillsOf("  v: x\n", { verbatim: true })).root.child("nodes").child("c").child("input");
    expect(input.child("code").value).toBe("x");
  });
});

describe("include paths", () => {
  test("a filled !include path is listed and read like any include", () => {
    const fills = fillsOf("  p: brief\n");
    const listed = filled("a: !include {{p}}\nb: !include prompts/{{p}}.md\nc: !include(str) '{{p}}.txt'\n", fills);
    expect(listed.includes.map((site) => [site.path, site.type])).toEqual([
      ["brief", null],
      ["prompts/brief.md", null],
      ["brief.txt", "str"],
    ]);
    expect(listed.holes).toEqual([]);
    const read = parseSourceDocument(
      "a: !include prompts/{{p}}.md\nb: !include(str) {{p}}\n",
      "t.yaml",
      new Map([["prompts/brief.md", "Hi ${x}\r\n"], ["brief", "raw\r\n"]]),
      undefined,
      fills,
    );
    expect(read.root.value).toEqual({ a: "Hi ${x}\n", b: "raw\r\n" });
    expect([read.root.child("a").included, read.root.child("a").scalarText]).toEqual([true, "!include prompts/{{p}}.md"]);
    expect(read.root.child("b").verbatim).toBe(true);
  });

  test("a path with a hole still open stays unread, listing only the open hole", () => {
    const document = filled("a: !include '{{d}}/{{p}}.md'\n", fillsOf("  p: brief\n"));
    expect(document.includes).toEqual([]);
    expect(document.holes.map((hole) => [hole.name, hole.kind])).toEqual([["d", "path"]]);
  });
});

describe("weight", () => {
  afterEach(() => install(BUILTIN));

  test("each hole a fill fills counts as the fill's nodes", () => {
    install({ ...BUILTIN, maxYamlNodes: 50 });
    const fills = fillsOf(`  s: ${JSON.stringify(Array.from({ length: 20 }, (_, i) => i))}\n`);
    expect(filled("a: {{s}}\n", fills).root.child("a").value).toHaveLength(20);
    expect(() => filled("a: {{s}}\nb: {{s}}\nc: {{s}}\n", fills)).toThrow(
      "counting each alias as a copy of what it names, each `!include(T)` as the value it reads and each filled hole as its fill;",
    );
    expect(() => filled('a: "{{s}}"\nb: "{{s}}"\nc: "{{s}}"\n', fills)).toThrow(/holds more than 50 YAML nodes/);
  });

  test("an !include(T) whose path a fill completes counts as the value it reads", () => {
    install({ ...BUILTIN, maxYamlNodes: 50 });
    const rows = SourceDocument.parseData(JSON.stringify(Array.from({ length: 20 }, (_, i) => i)), "rows.yaml");
    const typed = { values: new Map([["rows.yaml", rows]]), textTypes: new Set(["str"]) };
    const parse = (text: string) => parseSourceDocument(text, "t.yaml", undefined, typed, fillsOf("  p: rows\n"));
    expect(parse("a: !include(list(int)) '{{p}}.yaml'\n").root.child("a").value).toHaveLength(20);
    const thrice = "a: !include(list(int)) '{{p}}.yaml'\nb: !include(list(int)) '{{p}}.yaml'\nc: !include(list(int)) '{{p}}.yaml'\n";
    expect(() => parse(thrice)).toThrow(/holds more than 50 YAML nodes/);
  });
});

describe("frames", () => {
  let tmp: string;
  beforeEach(() => {
    tmp = realpathSync(mkdtempSync(join(tmpdir(), "yian-fills-")));
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  test("an error inside a fill shows the hole, then the fill", async () => {
    const fills = fillsOf("  env:\n    max_tool_iterations: x\n", { label: "acme.yaml" });
    const error = await loadErrorAsync(loadFilled("id: t\nname: t\nenv: {{env}}\nnodes: {}\noutput: x\n", fills, tmp));
    expect(error.diagnostic.frames.map((frame) => [frame.label, frame.range.startLine, frame.note])).toEqual([
      ["t.yaml", 3, null],
      ["acme.yaml", 3, "fills {{env}}"],
    ]);
  });

  test("a run-time origin in a fill names the fill in its note", async () => {
    const flow = await loadFilled("id: t\nname: t\ninput:\n  q: !str\nnodes: {}\noutput: {{out}}\n", fillsOf("  out: ${input.q}\n"), tmp);
    const frame = flow.originResolver!.resolve(flow.compiled.outputs[0]!.binding.origin!)!;
    expect([frame.label, frame.range.startLine, frame.note]).toEqual(["t.yaml", 6, "fills {{out}} from fill.yaml:2"]);
  });
});

describe("places in pass 2", () => {
  test.each([
    ["the whole nodes:", "id: f\nname: f\nnodes: {{v}}\noutput: x\n", "  v: {c: {kind: code, code: 'return 1'}}\n", "a hole can't be the whole `nodes:`"],
    ["a whole node", "id: f\nname: f\nnodes:\n  c: {{v}}\noutput: x\n", "  v: {kind: code, code: 'return 1'}\n", "a hole can't be a whole node"],
    ["the whole defs:", "id: f\nname: f\ndefs: {{v}}\nnodes: {}\noutput: x\n", "  v: {d: {kind: code, code: 'return 1'}}\n", "a hole can't be the whole `defs:`"],
    ["id:", "id: {{v}}\nname: f\nnodes: {}\noutput: x\n", "  v: other\n", "`id:` takes no hole"],
    ["a text hole in id:", 'id: "f{{v}}"\nname: f\nnodes: {}\noutput: x\n', "  v: other\n", "`id:` takes no hole"],
    ["system.paths", "id: f\nname: f\nsystem:\n  paths: {{v}}\nnodes: {}\noutput: x\n", "  v: [/]\n", "`system:` takes no hole"],
    ["a compact flow", "id: f\nname: f\nkind: code\ncode: {{v}}\n", "  v: return 1\n", "a compact flow"],
    ["a quoted key", 'nodes:\n  c:\n    kind: code\n    "{{v}}": x\n', "  v: code\n", "a hole can't be a mapping key"],
    ["a key spliced into", 'nodes:\n  c:\n    kind: code\n    "co{{v}}": x\n', "  v: de\n", "a hole can't be a mapping key"],
    ["a filled !include path in id:", "id: !include '{{v}}'\nname: f\nnodes: {}\noutput: x\n", "  v: id.txt\n", "`id:` takes no hole"],
  ])("a hole pass 2 fills is checked for its place: %s", (_, template, lines, message) => {
    for (const verbatim of [true, false]) {
      expect(() => filled(template, fillsOf(lines, { verbatim }))).toThrow(message);
    }
  });

  test("a hole it fills isn't listed; one still open is", () => {
    expect(filled('a: "{{x}} {{y}}"\nb: {{x}}\n', fillsOf("  x: 1\n")).holes.map((hole) => hole.name)).toEqual(["y"]);
  });
});

describe("filled include paths", () => {
  test("a filled !include path sits at the hole and names the fill, as any filled value does", () => {
    const fills = fillsOf("  v: x\n", { verbatim: true, label: "<fill>" });
    const error = loadError(() => filled("id: f\nname: f\nnodes:\n  c:\n    kind: code\n    code: !include ./{{v}}.ts\n", fills));
    expect(error.diagnostic.frames.map((frame) => [frame.label, frame.note])).toEqual([
      ["t.yaml", null],
      ["<fill>", "fills {{v}}"],
    ]);
    expect(filled("a: !include {{p}}\n", fillsOf("  p: brief\n")).root.child("a").range).toBeInstanceOf(FillRange);
  });

  test("an !include(T) path written with the escape counts as the value it reads", () => {
    install({ ...BUILTIN, maxYamlNodes: 50 });
    const rows = SourceDocument.parseData(JSON.stringify(Array.from({ length: 20 }, (_, i) => i)), "d.yaml");
    const typed = { values: new Map([["{{d.yaml", rows]]), textTypes: new Set(["str"]) };
    const one = "!include(list(int)) '{{\"{{\"}}d.yaml'";
    expect(() => SourceDocument.parse(`a: ${one}\nb: ${one}\nc: ${one}\n`, "t.yaml", new Map(), typed)).toThrow(/holds more than 50 YAML nodes/);
  });
});
