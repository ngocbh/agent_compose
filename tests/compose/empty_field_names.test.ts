/**
 * A record type or contract can't name a field `""`. A flow whose output or binding record would
 * build one, which threw a raw `TypeError` at load or when its run started, is refused at load at
 * the empty key: a top-level output name, a record holding a field the load can't prove, a def's
 * output its caller reads, a loop's carried field. An empty key in a record whose type is proven
 * still loads and runs, as it always did.
 */

import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SourceDocument } from "../../src/compose/source/index.ts";
import { runFlow } from "../../src/run.ts";
import { loadConformanceFlow, loadErrorAsync } from "../helpers/declarations.ts";
import { hostEnv } from "../helpers/mcp_helpers.ts";

const dir = mkdtempSync(join(tmpdir(), "yian-empty-field-names-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const env = hostEnv(dir);

const EMPTY_OUTPUT = "flow output names must be non-empty strings";
const EMPTY_KEY = "a record key can't be empty; a written-out record keeps its keys as record fields";

/** Return a flow `f` whose body is `lines`. */
const flow = (...lines: string[]) => ["id: f", "name: f", ...lines].join("\n") + "\n";

/** A node whose output the load can't prove: arithmetic on an `int`. */
const N = "  n: {kind: code, code: return 1, output: !int}";
/** A loop body: one carried field, `n`. */
const BUMP = "  bump: {input: {n: !int}, nodes: {s: !int '${input.n + 1}'}, output: {n: '${s.output}'}}";
/** A def whose output names a field `""`, written as `output`. */
const def = (output: string) => `  d: {nodes: {a: !str y}, output: ${output}}`;
/** A value node, `a`, holding `"y"`. */
const A = "  a: !str y";
/** A flow returning `output`, written beside `A`. */
const outputs = (output: string) => flow("nodes:", A, `output: ${output}`);
/** A code node returning its input `x`, written as `x`. */
const echoX = (x: string) => `  c: {kind: code, code: "return inputs['x']", input: {x: ${x}}, output: !Any}`;

test.each<[string, string, string, (root: ReturnType<typeof SourceDocument.parse>["root"]) => unknown]>([
  [
    "a top-level output name, beside a literal",
    flow("nodes:", "  a: !str y", 'output: {"": 1}'),
    EMPTY_OUTPUT,
    (root) => root.child("output").keyRangeOf(""),
  ],
  [
    "a nested output record holding an unproven field",
    flow("nodes:", N, "output: {r: {\"\": '${n.output + 1}'}}"),
    `flow output 'r': ${EMPTY_KEY}`,
    (root) => root.child("output").child("r").range,
  ],
  [
    "a nested output record beside an unproven field",
    flow("nodes:", N, "output: {r: {\"\": 1, b: '${n.output + 1}'}}"),
    `flow output 'r': ${EMPTY_KEY}`,
    (root) => root.child("output").child("r").range,
  ],
  [
    "a whole `!object` output holding an unproven field",
    flow("input: {x: !float, z: !float}", "nodes:", N, 'output: !object {"": "${input.x / input.z}"}'),
    `flow output: ${EMPTY_KEY}`,
    (root) => root.child("output").range,
  ],
  [
    "a typed output name beside an untyped one",
    flow("nodes:", N, "output:", '  "": !Any 2026-01-01', "  h: ${n.output}"),
    EMPTY_OUTPUT,
    (root) => root.child("output").keyRangeOf(""),
  ],
  [
    "a binding record holding an unproven field",
    flow("nodes:", N, echoX(`{"": ok, b: '\${n.output + 1}'}`), "output: 1"),
    `node 'c' input 'x': ${EMPTY_KEY}`,
    (root) => root.child("nodes").child("c").child("input").child("x").range,
  ],
  [
    "an `ask` question record holding an unproven field",
    flow(
      "nodes:",
      N,
      "  h:",
      "    kind: call",
      "    call: ask",
      "    input: {prompt: Pick, questions: [{\"\": '${n.output + 1}', header: P}]}",
      "output: ${h.output}",
    ),
    `node 'h' input 'questions[0]': ${EMPTY_KEY}`,
    (root) => root.child("nodes").child("h").child("input").child("questions").child(0).range,
  ],
  [
    "a def's output its caller reads",
    flow("defs:", def("{\"\": '${a.output}'}"), "nodes:", "  c: {kind: call, call: d}", "output: ${c.output}"),
    EMPTY_OUTPUT,
    (root) => root.child("defs").child("d").child("output").keyRangeOf(""),
  ],
  [
    "a def's output its caller builds as unproven",
    flow("defs:", def('{"": 1}'), "nodes:", "  c: {kind: call, call: d}", "output: ${c.output}"),
    EMPTY_OUTPUT,
    (root) => root.child("defs").child("d").child("output").keyRangeOf(""),
  ],
  [
    "a loop's carried field",
    flow("defs:", BUMP, "nodes:", '  l: {kind: loop, call: bump, input: {n: 0, "": x}, times: 2}', "output: 1"),
    "loop node 'l' input names must be non-empty strings",
    (root) => root.child("nodes").child("l").child("input").keyRangeOf(""),
  ],
])("%s is refused at load", async (_, text, message, where) => {
  const error = await loadErrorAsync(loadConformanceFlow(text));
  expect(error.message).toBe(message);
  expect(error.diagnostic.frames.at(-1)!.range).toEqual(where(SourceDocument.parse(text).root) as never);
});

test.each<[string, string, unknown]>([
  ["a top-level output name read from a node", outputs("{\"\": '${a.output}'}"), { "": "y" }],
  ["a nested output record of literals", outputs('{r: {"": 1}}'), { r: { "": 1n } }],
  ["a nested output record read from a node", outputs("{r: {\"\": '${a.output}'}}"), { r: { "": "y" } }],
  ["an output list of records", outputs('[{"": 1}]'), [{ "": 1n }]],
  ["a whole `!object` output read from a node", outputs("!object {\"\": '${a.output}'}"), { "": "y" }],
  ["a nested record in a whole `!object` output", outputs('!object {r: {"": 1}}'), { r: { "": 1n } }],
  ["a binding record of literals", flow("nodes:", echoX('{"": 1}'), "output: ${c.output}"), { "": 1n }],
  ["a binding list of records", flow("nodes:", echoX('[{"": 1}]'), "output: ${c.output}"), [{ "": 1n }]],
  ["a binding `!object` record", flow("nodes:", echoX('!object {"": 1}'), "output: ${c.output}"), { "": 1n }],
  [
    "a code node's input named ''",
    flow(
      "nodes:",
      "  c:",
      "    kind: code",
      "    code: return inputs['']",
      '    input: {"": 1}',
      "    output: !int",
      "output: ${c.output}",
    ),
    1n,
  ],
  [
    "a def's output no caller reads",
    flow("defs:", def("{\"\": '${a.output}'}"), "nodes:", A, "output: ${a.output}"),
    "y",
  ],
])("%s loads and runs", async (_, text, output) => {
  const result = await runFlow(await loadConformanceFlow(text), {}, { env });
  expect(result.failure).toBeNull();
  expect(result.output).toStrictEqual(output);
});
