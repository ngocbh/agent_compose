/**
 * A record a flow writes untagged in an `output:` or a binding names the fields of its type, so
 * an empty key is a load error at that key. Left to load, it failed when the run started, or at
 * load with a raw `TypeError` when a caller read the record's fields.
 */

import { expect, test } from "bun:test";

import { SourceDocument } from "../../src/compose/source/index.ts";
import type { SourceRange } from "../../src/diagnostics.ts";
import { loadConformanceFlow, loadErrorAsync } from "../helpers/declarations.ts";

const EMPTY_OUTPUT = "flow output names must be non-empty strings";
const EMPTY_INPUT = "node 'n' input names must be non-empty strings";
const EMPTY_KEY = "a record key can't be empty, since a written-out record's keys are its fields";

/** Return a flow `f` whose body is `lines`. */
const flow = (...lines: string[]) => ["id: f", "name: f", ...lines].join("\n") + "\n";

/** Expect loading `text` to fail with a message ending in `message`, located at `range`. */
async function expectRefused(text: string, message: string, range: SourceRange | null): Promise<void> {
  expect(range).not.toBeNull();
  const error = await loadErrorAsync(loadConformanceFlow(text));
  expect(error.message).toEndWith(message);
  expect(error.diagnostic.frames.at(-1)!.range).toEqual(range!);
}

test.each([
  ["a literal", "1"],
  ["a reference", "'${a.output}'"],
])("a flow output named '' is refused at its key: %s", async (_, value) => {
  const text = flow("nodes:", "  a: !str y", `output: {"": ${value}}`);
  await expectRefused(text, EMPTY_OUTPUT, SourceDocument.parse(text).root.child("output").keyRangeOf(""));
});

test("a def's output named '' is refused at its key, before its caller reads it", async () => {
  const text = flow(
    "defs:",
    "  d:",
    "    nodes: {a: !str y}",
    `    output: {"": '\${a.output}'}`,
    "nodes:",
    "  c: {kind: call, call: d}",
    "output: ${c.output}",
  );
  const output = SourceDocument.parse(text).root.child("defs").child("d").child("output");
  await expectRefused(text, `defs entry 'd': ${EMPTY_OUTPUT}`, output.keyRangeOf(""));
});

test.each([
  ["a code node's", '  n: {kind: code, code: return 1, input: {"": 1}, output: !int}'],
  ["a loop's carried field, a field of its output, as an", '  n: {kind: loop, call: bump, input: {"": x}, times: 2}'],
])("%s input named '' is refused at its key", async (_, node) => {
  const bump = "  bump: {input: {n: !int}, nodes: {s: !int '${input.n + 1}'}, output: {n: '${s.output}'}}";
  const text = flow("defs:", bump, "nodes:", node, "output: ${n.output}");
  const input = SourceDocument.parse(text).root.child("nodes").child("n").child("input");
  await expectRefused(text, EMPTY_INPUT, input.keyRangeOf(""));
});

test("a record with an empty key in a binding is refused at the key", async () => {
  const text = flow(
    "nodes:",
    "  n: {kind: code, code: return 1, output: !int}",
    "  c:",
    "    kind: code",
    "    code: return 1",
    "    input:",
    `      x: {"": ok, b: '\${n.output + 1}'}`,
    "    output: !int",
    "output: ${c.output}",
  );
  const input = SourceDocument.parse(text).root.child("nodes").child("c").child("input");
  await expectRefused(text, `node 'c' input 'x': ${EMPTY_KEY}`, input.child("x").keyRangeOf(""));
});

test("a record with an empty key nested in a flow output is refused at the key, with its path", async () => {
  const text = flow("nodes:", "  a: !str y", "output:", `  r: {k: [{"": '\${a.output}'}]}`);
  const record = SourceDocument.parse(text).root.child("output").child("r").child("k").child(0);
  await expectRefused(text, `flow output 'r' at k[0]: ${EMPTY_KEY}`, record.keyRangeOf(""));
});

test.each<[string, string, string[]]>([
  ["the flow's whole output", flow("nodes:", "  a: !str y", 'output: !object {"": \'${a.output}\'}'), ["output"]],
  [
    "a binding",
    flow("nodes:", '  c: {kind: code, code: return 1, input: {x: !object {"": 1}}, output: !int}', "output: 1"),
    ["nodes", "c", "input", "x"],
  ],
])("a bare `!object` keeps its record's keys as fields, so an empty one is refused in %s", async (_, text, path) => {
  const record = path.reduce((cursor, key) => cursor.child(key), SourceDocument.parse(text).root);
  await expectRefused(text, EMPTY_KEY, record.keyRangeOf(""));
});

test("an empty key under another tag is the tag's to check", async () => {
  const text = flow("nodes:", '  c: {kind: code, code: return 1, input: {x: !Any {"": 1}}, output: !int}', "output: 1");
  await loadConformanceFlow(text);
});
