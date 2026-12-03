/** The host layer's text: how a host's and a `--fill` value are written, and read back, with no escaping. */

import { describe, expect, test } from "bun:test";

import { LoadError } from "../../src/compose/helpers/errors.ts";
import { SourceDocument } from "../../src/compose/source/document.ts";
import { hostFills, writeHostLayer, writeValue } from "../../src/compose/host_layer.ts";
import { isPlainId, parseLayer, readFilling } from "../../src/compose/template.ts";
import { FileRef, fromHost, type Value } from "../../src/typesys/values.ts";
import { loadError } from "../helpers/declarations.ts";

/** Whether `a` and `b` are the same yian value, a float's sign of zero included. */
function same(a: unknown, b: unknown): boolean {
  if (typeof a === "number" && typeof b === "number") return Object.is(a, b);
  if (typeof a !== typeof b) return false;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((x, i) => same(x, b[i]));
  if (a !== null && typeof a === "object") {
    const ka = Object.keys(a);
    const kb = Object.keys(b as object);
    return ka.length === kb.length && ka.every((k, i) => k === kb[i] && same((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
  }
  return a === b;
}

describe("writeValue", () => {
  test.each([
    ["text", "Acme"],
    ["a price", "costs $5"],
    ["two dollars", "a $$ b"],
    ["an expression", "use ${input.secret}"],
    ["the dollar escape", "$${x}"],
    ["Jinja", "use {{ x }} as Jinja"],
    ["GitHub Actions", "${{ secrets.TOKEN }}"],
    ["the brace escape's text", '{{"{{"}}'],
    ["a key with $ and {{", { "a$b{{c": "${d}" }],
    ["nested", { provider: "openai", model: "gpt-5", n: [1, 2.5, null, true, "$x"] }],
    ["ints and floats", [3, 1.5, 2 ** 53, 1e20, 1e21, 5e-324, Number.MAX_VALUE, Infinity, -Infinity]],
    ["a bigint", 123456789012345678901234567890n],
    ["empties", ["", {}, []]],
    ["keys << and __proto__", JSON.parse('{"<<": 1, "__proto__": 2}')],
    ["controls", "a\t\n\r\u0000\u001f b"],
    ["DEL, C1, NEL", "a\u007f\u0080\u0085\u009f b"],
    ["U+FFFE, U+FFFF", "a\uFFFE\uFFFF b"],
    ["LS, PS, BOM, astral", "a\u2028\u2029\uFEFF\u{1F600} b"],
    ["call(", "call(foo)"],
  ])("%s reads back equal", (_, raw) => {
    const value = fromHost(raw, "fill");
    const document = SourceDocument.parseData(`v: ${writeValue(value)}\n`, "<fill>");
    expect(same((document.root.value as Record<string, unknown>)["v"], value)).toBe(true);
  });

  test("format characters, LS, PS and the BOM are written as escapes, so the recorded layer shows them", () => {
    const value = "a\u00AD\u200B\u2028\u2029\uFEFF\u{E0041}b";
    const written = writeValue(value);
    expect(written).toBe('"a\\xAD\\u200B\\u2028\\u2029\\uFEFF\\U000E0041b"');
    expect(SourceDocument.parseData(`v: ${written}\n`, "<fill>").root.child("v").value).toBe(value);
  });

  test("a value past the limit stops the writer with a load error, which the CLI renders (never a stack trace)", () => {
    const write = () => writeValue(fromHost(["x".repeat(50), "y".repeat(50)], "fill"), 60);
    expect(write).toThrow(LoadError);
    expect(write).toThrow("the host layer's fills are larger than 60 bytes (YIAN_MAX_INCLUDE_BYTES); pass fewer or shorter fills");
  });
});

describe("writeHostLayer", () => {
  const ACME = "llm: {provider: openai, model: gpt-5}   # Acme's model\ntools: [{notes: [read, append]}]\n";

  test("the design's round trip: id, template, verbatim, then the file's text under fill:", () => {
    const text = writeHostLayer(
      { fill: new Map([["company", "Acme ($5 plan, {{ tier }})"]]), fillText: { text: ACME, label: "acme.yaml" }, id: "acme_cli" },
      "triage.yaml",
    );
    expect(text).toBe(
      'id: acme_cli\ntemplate: ./triage\nverbatim:\n  company: "Acme ($5 plan, {{ tier }})"\nfill:\n' +
        "  llm: {provider: openai, model: gpt-5}   # Acme's model\n  tools: [{notes: [read, append]}]\n",
    );
  });

  test.each([
    ["no .yaml", "flow.yml", "template: ./flow.yml\n"],
    ["the default label", "<flow>", "template: ./<flow>\n"],
    // `./true` reads back as the text `./true`, so it is written plain; `./a: b` reads as a mapping.
    ["a name YAML reads as a mapping", "a: b.yaml", 'template: "./a: b"\n'],
  ])("template: holds ./ and the root's name less .yaml (%s)", (_, root, line) => {
    expect(writeHostLayer({ fill: new Map([["x", 1n]]), fillText: null, id: null }, root)).toStartWith(line);
  });

  test("a fill's name is plain where YAML reads it back as that text and as no merge key, else quoted", () => {
    const fill = new Map<string, Value>([["who", 1n], ["<<", 2n], ["true", 3n], ["a b", 4n]]);
    expect(writeHostLayer({ fill, fillText: null, id: null }, "t.yaml")).toBe(
      'template: ./t\nverbatim:\n  who: 1\n  "<<": 2\n  "true": 3\n  a b: 4\n',
    );
  });

  test.each([
    ["flow and plain", "llm: {provider: openai, model: gpt-5}\ncompany: Acme\n"],
    ["block, comments", "# Acme's values\nllm:\n  provider: openai   # the default\n  model: gpt-5\n\ntools:\n  - notes\n"],
    ["literal blocks", "voice: |\n  Short.\n    Indented line.\n\n  Last.\nkeep: |+\n  kept\n\nstrip: >-\n  folded\n  text\nindicator: |2\n    two more\n"],
    ["multi-line plain", "note: first\n  second\n  third\n"],
    ["multi-line double", 'note: "first\n  second \\\n  third"\n'],
    ["call( plain and quoted", 'a: call(foo)\nb: "call(foo)"\n'],
    ["number spellings", "v: 1.10\nw: 1e3\nx: 0010\n"],
    ["the escape and ${}", 'e: "{{\\"{{\\"}} and ${input.x} and $$5"\n'],
    ["CRLF, no final newline", "a: 1\r\nb: |\r\n  x\r\n  y"],
    ["|+ last, two breaks", "a: 1\nb: |+\n  x\n\n"],
    ["a BOM", "\uFEFFa: 1\n"],
  ])("a fill file's text reads back with the same values, styles and raw text (%s)", (_, text) => {
    const own = SourceDocument.parseFilling(text.replace(/^\uFEFF/, ""), "acme.yaml");
    const layer = SourceDocument.parseFilling(
      writeHostLayer({ fill: new Map(), fillText: { text, label: "acme.yaml" }, id: "x" }, "t.yaml"),
      "<fill>",
    );
    const fill = layer.root.child("fill");
    for (const key of Object.keys(own.root.value as object)) {
      expect([fill.child(key).value, fill.child(key).scalarStyle, fill.child(key).scalarText]).toEqual([
        own.root.child(key).value,
        own.root.child(key).scalarStyle,
        own.root.child(key).scalarText,
      ]);
    }
  });
});

describe("isPlainId", () => {
  test.each(["acme", "acme.cli-1", "A_b", "9lives", "x".repeat(100)])("%j is plain", (id) => {
    expect(isPlainId(id)).toBe(true);
  });
  test.each(["", "acme cli", "-a", ".a", "a/b", "café", "x".repeat(101)])("%j is not", (id) => {
    expect(isPlainId(id)).toBe(false);
  });
});

describe("hostFills", () => {
  test("no fill and no id adds no layer, so a host may always pass fill", () => {
    expect(hostFills({})).toBeNull();
    expect(hostFills({ fill: {} })).toBeNull();
  });

  test("a host's fill becomes yian values, in order", () => {
    expect([...hostFills({ fill: { a: 1, b: [2.5, "x"] }, id: "acme.cli-1" })!.fill]).toEqual([["a", 1n], ["b", [2.5, "x"]]]);
  });

  test("fill text with no entry (comments only) adds nothing, so the layer never writes a null fill:", () => {
    const fillText = { text: "# none yet\n", label: "a.yaml" };
    expect(hostFills({ fillText })).toBeNull();
    expect(hostFills({ fill: { a: 1 }, fillText })!.fillText).toBeNull();
  });

  test.each([
    ["a FileRef", { fill: { notes: new FileRef({ uri: "file:///x" }) } }, "fill.notes: a FileRef is not a fill value; a fill is text, a number, a boolean, null, a list or a record"],
    ["an id with no fill", { id: "acme" }, "id names a filled flow; pass fill or fillText with at least one value"],
    ["an id that isn't plain", { fill: { a: 1 }, id: "acme cli" }, "id must be letters, digits, '.', '_' and '-', starting with a letter or digit, at most 100 characters"],
  ])("%s is refused", (_, options, message) => {
    expect(() => hostFills(options)).toThrow(message);
  });

  test.each([
    ["fillText as text", { fillText: "who: A\n" }, "fillText must be {text, label}, each of them text"],
    ["fillText's text a number", { fillText: { text: 5, label: "a.yaml" } }, "fillText must be {text, label}, each of them text"],
    ["fillText with no label", { fillText: { text: "who: A\n" } }, "fillText must be {text, label}, each of them text"],
    ["an id that is a number", { fill: { a: 1 }, id: 5 }, "id must be text"],
  ])("%s is a TypeError, never a crash in the reader", (_, options, message) => {
    const run = () => hostFills(options as Parameters<typeof hostFills>[0]);
    expect(run).toThrow(TypeError);
    expect(run).toThrow(message);
  });

  test.each([
    ["a tag", "a: !include x.md\n", "acme.yaml is plain YAML; `!include` reads a file only in a filling file"],
    ["a document marker", "---\na: 1\n", "acme.yaml is one YAML document, with no `%` directive and no `---` or `...` marker"],
    ["a list", "- a\n", "acme.yaml is a YAML mapping of hole names to values"],
    ["a hole", "a: {{b}}\n", "'{{b}}' in a filling: a filling holds no hole"],
    ["a hole given twice", "who: A\nwho: B\n", "duplicate key 'who' (first at line 1); a YAML mapping's keys must be unique, so remove or rename one"],
  ])("fillText with %s is refused", (_, text, message) => {
    expect(() => hostFills({ fillText: { text, label: "acme.yaml" } })).toThrow(message);
  });

  test("a repeated key in fillText is located at its second copy, in the text's own lines", () => {
    const error = loadError(() => hostFills({ fillText: { text: "who: A\nwho: B\n", label: "acme.yaml" } }));
    expect([error.diagnostic.frames[0]!.label, error.diagnostic.frames[0]!.range.startLine]).toEqual(["acme.yaml", 2]);
  });
});

/** A host layer as `writeHostLayer` writes one: `{{`, `${...}` and `$$` in a verbatim value are data. */
const LAYER = 'template: ./triage\nverbatim:\n  company: "Acme {{café}} ${x} $$"\n  "<<": {k: "{{"}\nfill:\n  llm: {provider: openai}\n';

describe("parsing the host layer", () => {
  test("verbatim: is read with the {{ reader off; fill: keeps the escape-only reader", () => {
    const document = parseLayer(LAYER, "<fill>", undefined, { host: true });
    expect(document.root.child("verbatim").child("company").value).toBe("Acme {{café}} ${x} $$");
    expect(document.root.child("verbatim").child("<<").child("k").value).toBe("{{");
    const holeInFill = LAYER.replace("llm: {provider: openai}", "llm: '{{x}}'");
    expect(() => parseLayer(holeInFill, "<fill>", undefined, { host: true })).toThrow("'{{x}}' in a filling: a filling holds no hole");
  });

  test("off the host layer, a {{ under verbatim: is the reader's error", () => {
    expect(() => parseLayer(LAYER, "a.yaml")).toThrow("'{{café}}' is not a hole");
  });

  test("the host layer's keys are checked once each, as every filling's", () => {
    const twice = 'template: ./t\nverbatim:\n  x: "a"\n  x: "b"\n';
    expect(loadError(() => parseLayer(twice, "<fill>", undefined, { host: true })).message).toStartWith(
      "duplicate key 'x' (first at line 3)",
    );
  });
});

describe("reading the host layer", () => {
  test("the id is optional, verbatim: fills come first and carry the mark, fill: ones don't", () => {
    const filling = readFilling(parseLayer(LAYER, "<fill>", undefined, { host: true }), { host: true });
    expect(filling.id).toBeNull();
    expect([...filling.fills.keys()]).toEqual(["company", "<<", "llm"]);
    expect(filling.fills.get("company")!.verbatim).toBe(true);
    expect(filling.fills.get("llm")!.verbatim).toBe(false);
  });

  test("an authored filling can't hold verbatim:", () => {
    const authored = `id: a\n${LAYER.replace('"Acme {{café}} ${x} $$"', '"Acme"').replace('{k: "{{"}', "{k: x}")}`;
    expect(() => readFilling(parseLayer(authored, "a.yaml"))).toThrow(
      "a filling holds only `id`, `name`, `version`, `template` and `fill`; the key 'verbatim'",
    );
  });

  test("a damaged host layer whose verbatim: isn't a mapping says so", () => {
    const damaged = "template: ./t\nverbatim: 5\n";
    expect(() => readFilling(parseLayer(damaged, "<fill>", undefined, { host: true }), { host: true })).toThrow(
      "the host layer's `verbatim:` is a mapping of hole names to values",
    );
  });

  test("the host layer can't name one hole in both maps", () => {
    const both = 'template: ./t\nverbatim:\n  x: "a"\nfill:\n  x: b\n';
    expect(() => readFilling(parseLayer(both, "<fill>", undefined, { host: true }), { host: true })).toThrow(
      "{{x}} is given both in the host layer's fill: and from code or --fill; give it once",
    );
  });
});
