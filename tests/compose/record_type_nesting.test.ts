/**
 * A record type in `output:` counts its levels against the type nesting limit at load.
 *
 * A record written as a mapping in a node's `output:` is one level, and so is every record
 * inside it. A field's type text adds the levels of its resolved type; the total must stay
 * within `MAX_TYPE_NESTING` (100 by default), however YAML text or aliases built the record,
 * so a 1000-link alias chain is a located load error (under a raised `YIAN_MAX_YAML_NODES`: at
 * the default, the chain's anchors exceed the node limit first).
 */

import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BUILTIN, forget, install } from "../../src/defaults.ts";
import { RunResult, runFlow } from "../../src/run.ts";
import { hostEnv } from "../helpers/mcp_helpers.ts";
import { loadConformanceFlow, loadErrorAsync } from "../helpers/declarations.ts";

const dir = mkdtempSync(join(tmpdir(), "yian-record-type-nesting-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const env = hostEnv(dir);

const MAX_TYPE_NESTING = BUILTIN.maxTypeNesting;

const LIMIT = `nests deeper than ${MAX_TYPE_NESTING} levels, the limit for a type`;

// A listed chain's anchors cost quadratically many nodes: a 1000-link chain holds over 500,000,
// past the default YIAN_MAX_YAML_NODES. These rows exercise the nesting checks behind the node
// limit, so they raise it; yaml_node_limit.test.ts covers the default.
beforeEach(() => install({ ...BUILTIN, maxYamlNodes: 10_000_000 }));
afterEach(() => forget());

const ECHO = "    kind: code\n    code: ./fixtures/compose_codefns.ts:echo\n";

/** A typedef 99 lists deep. */
const T99 = "list(".repeat(99) + "int" + ")".repeat(99);

// ---------- record forms: each returns `[header, value]`, where `header` holds the top-level
// `x-anchors:` line the value's aliases name (empty for written-out text) ----------

/**
 * A record nesting exactly `levels` records, the innermost field typed `leaf`.
 *
 * `levels = 1` is `{k: <leaf>}`. Past 10 levels the record is built over an alias chain.
 */
function records(levels: number, leaf: string): [string, string] {
  if (levels <= 10) return ["", "{k: ".repeat(levels) + `!${leaf}` + "}".repeat(levels)];
  const items = [`&m0 {k: !${leaf}}`];
  for (let i = 1; i < levels - 1; i++) items.push(`&m${i} {k: *m${i - 1}}`);
  return [`x-anchors: [${items.join(", ")}]\n`, `{k: *m${levels - 2}}`];
}

// ---------- flows: each puts `value` at one node's `output:` ----------

/** A flow whose CODE node `use` declares `output: value`. */
const code = (header: string, value: string, typedefs = "") =>
  `${header}id: f\nname: f\n${typedefs}nodes:\n  use:\n${ECHO}` +
  `    input:\n      topic: x\n    output: ${value}\noutput: \${use.output}\n`;

/** A flow whose AGENT node `use` declares `output: value`. */
const agent = (header: string, value: string) =>
  `${header}id: f\nname: f\nnodes:\n  use:\n    kind: agent\n    prompt: hi\n` +
  `    output: ${value}\noutput: \${use.output}\n`;

/** A flow whose `ask` node `use` declares `output: value`. */
const ask = (header: string, value: string) =>
  `${header}id: f\nname: f\nnodes:\n  use:\n    kind: call\n    call: ask\n` +
  `    input:\n      prompt: hi\n    output: ${value}\noutput: \${use.output}\n`;

/** A flow whose TOOL node `use` declares `output: value`. */
const toolSite = (header: string, value: string) =>
  `${header}id: f\nname: f\nnodes:\n  use:\n    kind: call\n    call: http_get\n` +
  `    input:\n      url: x\n    output: ${value}\noutput: \${use.output}\n`;

/** A compact (single-node) flow declaring `output: value`. */
const compact = (header: string, value: string) =>
  `${header}id: f\nname: f\nkind: code\ncode: ./fixtures/compose_codefns.ts:echo\n` +
  `input:\n  topic: !str\noutput: ${value}\n`;

const CALL = "nodes:\n  use:\n    kind: call\n    call: d\n    input:\n      topic: x\noutput: ${use.output}\n";

/** A flow calling single-node def `d`, which declares `output: value`. */
const singleDef = (header: string, value: string) =>
  `${header}id: f\nname: f\ndefs:\n  d:\n${ECHO}    input:\n      topic: !str\n` +
  `    output: ${value}\n${CALL}`;

/** A flow calling multi-node def `d`, whose node `u` declares `output: value`. */
const multiDef = (header: string, value: string) =>
  `${header}id: f\nname: f\ndefs:\n  d:\n    input:\n      topic: !str\n` +
  "    nodes:\n      u:\n        kind: code\n" +
  "        code: ./fixtures/compose_codefns.ts:echo\n" +
  `        input:\n          topic: x\n        output: ${value}\n` +
  `    output: \${u.output}\n${CALL}`;

const SITES: Record<string, (header: string, value: string) => string> = {
  code,
  agent,
  ask,
  tool: toolSite,
  compact,
  "single-node-def": singleDef,
  "multi-node-def": multiDef,
};

/** Assert loading `text` fails with a located limit error, and return its message. */
async function limitError(text: string, limit = LIMIT): Promise<string> {
  const error = await loadErrorAsync(loadConformanceFlow(text));
  const message = error.diagnostic.message;
  expect(message).toContain(limit);
  expect(error.diagnostic.frames.length).toBeGreaterThan(0);
  return message;
}

// ---------- a 1000-link alias chain ----------

test.each(Object.keys(SITES))(
  "a record output over a 1000-link alias chain is a located load error (%s)",
  async (site) => {
    await limitError(SITES[site]!(...records(1000, "str")));
  },
);

// ---------- records and field types counted together ----------

test("one record past the limit is a load error", async () => {
  const message = await limitError(code(...records(MAX_TYPE_NESTING + 1, "str")));

  expect(message).toContain(`type at ${Array(MAX_TYPE_NESTING).fill("k").join(".")} nests`);
  expect(message).not.toContain("its type");
});

test("a field type counts its lists", async () => {
  const message = await limitError(code(...records(99, "list(list(int))")));

  expect(message).toEndWith("(each record, dict and list is a level); its type 'list(list(int))' adds 2");
});

test("records and a deep list field are counted together", async () => {
  const leaf = "list(".repeat(50) + "int" + ")".repeat(50);

  await limitError(code(...records(51, leaf)));
});

// ---------- guards ----------

test("a record at the limit loads and runs", async () => {
  const result = await runFlow(await loadConformanceFlow(code(...records(MAX_TYPE_NESTING, "str"))), {}, { env });

  expect(result).toBeInstanceOf(RunResult);
});

test("types at the limit load", async () => {
  await loadConformanceFlow(code(...records(98, "list(list(int))")));
  await loadConformanceFlow(code(...records(50, "list(".repeat(50) + "int" + ")".repeat(50))));
  await loadConformanceFlow(code(...records(1, "T"), `typedefs:\n  T: "${T99}"\n`));
});

test("a record at the highest configurable limit loads and runs", async () => {
  install({ ...BUILTIN, maxYamlNodes: 10_000_000, maxTypeNesting: 125 });

  const result = await runFlow(await loadConformanceFlow(code(...records(125, "str"))), {}, { env });

  expect(result).toBeInstanceOf(RunResult);
});

test.each([
  ["&R {a: *R}", "cannot descend through a recursive alias occurrence"],
  ["&R {a: {b: *R}}", "cannot descend through a recursive alias occurrence"],
  // A list is refused before its items are walked.
  ["&R [{a: *R}]", "`output:` declares a type, which can't be a YAML list"],
])("a recursive record alias keeps its error (%s)", async (output, message) => {
  const error = await loadErrorAsync(loadConformanceFlow(code("", output)));
  expect(error.message).toContain(message);
});
