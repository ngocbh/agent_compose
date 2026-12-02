/**
 * A flow's inputs as a host sees them before it starts a run: `inputSchema` writes them as JSON
 * Schema, the one a flow granted as a tool gets, and `checkInputs` checks a candidate input object
 * as `runFlow` would, with no log and no run, passing exactly when the run would start.
 */

import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ComposedFlow } from "../src/compose/build/pipeline.ts";
import { loadFlow } from "../src/compose/loader.ts";
import { checkInputs, inputSchema } from "../src/flow_inputs.ts";
import type { AgentNode } from "../src/nodes/agent/node.ts";
import { VectorDBMemory } from "../src/memory/vectordb.ts";
import { runFlow } from "../src/run.ts";
import type { JsonObject } from "../src/typesys/json.ts";
import { FileRef } from "../src/typesys/values.ts";
import { FakeMemory } from "./helpers/memory_fakes.ts";
import { NO_ENV } from "./helpers/run_state_fixtures.ts";

const dir = mkdtempSync(join(tmpdir(), "yian-flow-inputs-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A body that runs at once: one CODE node. */
const BODY = `nodes:
  echo:
    kind: code
    input:
      n: 1
    output: !int
    code: return inputs["n"]
output: \${echo.output}
`;

const SCALARS = `id: scalars
name: scalars
input:
  n: !int
  rate: !float 1.5
  on: !bool false
  mode: !Literal(fast;slow) fast
  tags: !list(str) []
  note: !Optional(str)
asserts:
  - n > 0
${BODY}`;

const BOUND = `id: bound
name: bound
typedefs:
  Note:
    text: str
    urgent: bool
input:
  q: !str
  notes: !Inbox(Note)
  lessons: !FileMemory
  extra: !Optional(FileMemory)
  first: !Optional(Note)
  found: !Optional(VectorDBMemory(Note))
  loose: !Optional(VectorDBMemory)
nodes:
  heard:
    kind: call
    call: take
    input:
      from: \${input.notes}
output: \${heard.output.events}
`;

const FILES = `id: files
name: files
input:
  doc: !file
  maybe: !Optional(file)
  docs: !list(file) []
${BODY}`;

/** A fake memory of the `VectorDBMemory` type, whose sessions a run would refuse: never open one. */
class FakeVectors extends FakeMemory {
  static override readonly contract = VectorDBMemory.contract;
}

/** A library of two defs, which a flow grants as tools. */
writeFileSync(
  join(dir, "lib.yaml"),
  `id: lib
name: lib
typedefs:
  Ticket: {title: str, tags: list(str)}
defs:
  quote:
    description: Price an order.
    input:
      qty: !int(1..100)
      price: !float 2.5
      code: !Optional(str)
    nodes:
      total: !float \${input.price}
    output: \${total.output}
  classify:
    description: Sort tickets.
    input:
      tickets: !list(Ticket)
      mode: !Literal(fast;slow) fast
      ticket: !Optional(Ticket)
    nodes:
      pick: !str bug
    output: \${pick.output}
`,
);

/** The library `lib.yaml`, loaded as a flow. */
function loadLib(): Promise<ComposedFlow> {
  return loadFlow(readFileSync(join(dir, "lib.yaml"), "utf8"), { searchPaths: [dir] });
}

test("inputSchema gives each input its schema and default, and requires the inputs with no default", async () => {
  expect(inputSchema(await loadFlow(SCALARS))).toEqual({
    additionalProperties: false,
    properties: {
      n: { title: "N", type: "integer" },
      rate: { default: 1.5, title: "Rate", type: "number" },
      on: { default: false, title: "On", type: "boolean" },
      mode: { default: "fast", enum: ["fast", "slow"], title: "Mode", type: "string" },
      tags: { default: [], items: { type: "string" }, title: "Tags", type: "array" },
      note: { anyOf: [{ type: "string" }, { type: "null" }], title: "Note" },
    },
    required: ["n"],
    type: "object",
  });
});

test("inputSchema marks memory and inbox inputs, with an inbox's message type as its items", async () => {
  const note = {
    additionalProperties: false,
    properties: { text: { title: "Text", type: "string" }, urgent: { title: "Urgent", type: "boolean" } },
    required: ["text", "urgent"],
    type: "object",
  };
  expect(inputSchema(await loadFlow(BOUND))).toEqual({
    $defs: {
      first: { ...note, title: "first" },
      found: { ...note, title: "found" },
      notes: { ...note, title: "notes" },
    },
    additionalProperties: false,
    properties: {
      q: { title: "Q", type: "string" },
      notes: { items: { $ref: "#/$defs/notes" }, "x-yian-kind": "inbox" },
      lessons: { "x-yian-kind": "memory", "x-yian-memory": "FileMemory" },
      extra: { "x-yian-kind": "memory", "x-yian-memory": "FileMemory" },
      first: { anyOf: [{ $ref: "#/$defs/first" }, { type: "null" }] },
      found: { items: { $ref: "#/$defs/found" }, "x-yian-kind": "memory", "x-yian-memory": "VectorDBMemory" },
      loose: { "x-yian-kind": "memory", "x-yian-memory": "VectorDBMemory" },
    },
    required: ["q", "lessons"],
    type: "object",
  });
  const scalar = await loadFlow(BOUND.replace("notes: !Inbox(Note)", "notes: !Inbox(str)"));
  const notes = (inputSchema(scalar)["properties"] as JsonObject)["notes"];
  expect(notes).toEqual({ items: { type: "string" }, "x-yian-kind": "inbox" });
});

test("inputSchema gives each file slot the file's JSON form, marked as a file", async () => {
  const text = { anyOf: [{ type: "string" }, { type: "null" }] };
  const file = {
    additionalProperties: false,
    properties: { uri: { type: "string" }, mime: text, name: text },
    required: ["uri", "mime", "name"],
    type: "object",
    "x-yian-kind": "file",
  };
  expect(inputSchema(await loadFlow(FILES))).toEqual({
    additionalProperties: false,
    properties: {
      doc: { ...file, title: "Doc" },
      maybe: { anyOf: [file, { type: "null" }], title: "Maybe" },
      docs: { default: [], items: file, title: "Docs", type: "array" },
    },
    required: ["doc"],
    type: "object",
  });
});

test("inputSchema's defaults are copies, and a default JSON can't write is left out", async () => {
  const flow = await loadFlow(`id: d
name: d
typedefs:
  Note: {text: str}
input:
  tags: !list(str) [a]
  note: !Note {text: hi}
  top: !float .inf
  tops: !list(float) [1.5, -.inf]
  n: !int 3
${BODY}`);
  const properties = inputSchema(flow)["properties"] as Record<string, JsonObject>;
  (properties["tags"]!["default"] as string[]).push("b");
  (properties["note"]!["default"] as Record<string, string>)["text"] = "changed";
  expect(inputSchema(flow)["properties"]).toMatchObject({
    tags: { default: ["a"] },
    note: { default: { text: "hi" } },
  });
  expect(await checkInputs(flow, {})).toMatchObject({ ok: true, inputs: { tags: ["a"], note: { text: "hi" } } });
  expect(properties["top"]).toEqual({ title: "Top", type: "number" });
  expect(properties["tops"]).toEqual({ items: { type: "number" }, title: "Tops", type: "array" });
  expect(properties["n"]).toEqual({ default: 3n, title: "N", type: "integer" });
});

test("inputSchema agrees with the schema a flow granted as a tool gives the model", async () => {
  const lib = await loadLib();
  const parent = await loadFlow(
    `id: p
name: p
uses: {lib: lib}
nodes:
  helper:
    kind: agent
    prompt: Help.
    output: !str
    tools: [lib]
output: \${helper.output}
`,
    { searchPaths: [dir] },
  );
  const tools = (parent.compiled.nodes.get("helper") as AgentNode).flowTools;
  expect(tools.map((tool) => tool.name)).toEqual(["lib_quote", "lib_classify"]);
  for (const tool of tools) {
    const def = lib.library!.get(tool.library!.def)!;
    expect(withoutDefaults(inputSchema(def))).toEqual(tool.parameters);
  }
});

test("inputSchema refuses an input with no JSON Schema, a library and a value that isn't a flow", async () => {
  const none = await loadFlow(`id: f\nname: f\ninput:\n  x: !None\n  n: !int\n${BODY}`);
  expect(() => inputSchema(none)).toThrow(RangeError);
  expect(() => inputSchema(none)).toThrow(
    "input 'x' has no JSON Schema: type_to_schema: no structured mapping for segment type None",
  );
  const lib = await loadLib();
  expect(() => inputSchema(lib)).toThrow(RangeError);
  expect(() => inputSchema({} as ComposedFlow)).toThrow(new TypeError("inputSchema expects a ComposedFlow"));
});

test("checkInputs returns the inputs as the flow reads them: coerced, with the defaults filled", async () => {
  const flow = await loadFlow(SCALARS);
  expect(await checkInputs(flow, { n: "3", on: "yes", note: null })).toEqual({
    ok: true,
    inputs: { n: 3n, rate: 1.5, on: true, mode: "fast", tags: [], note: null },
  });
});

test("checkInputs names every input it refuses, as the run would refuse it", async () => {
  const flow = await loadFlow(SCALARS);
  expect(await checkInputs(flow, { zap: 1, n: "x", tags: [1], on: NaN })).toEqual({
    ok: false,
    errors: [
      { input: "zap", message: 'unknown input "zap"; declared inputs: n, rate, on, mode, tags, note' },
      { input: "on", message: "input 'on': NaN is not a yian value" },
      { input: "n", message: "input 'n': \"x\" does not match declared type int" },
      { input: "tags", message: "input 'tags' at [0]: 1 does not match declared type str" },
    ],
  });
  expect(await checkInputs(flow, {})).toEqual({
    ok: false,
    errors: [{ input: "n", message: "required input 'n' is unbound" }],
  });
});

test("checkInputs checks the flow's asserts once every input binds, naming no input", async () => {
  const flow = await loadFlow(SCALARS);
  expect(await checkInputs(flow, { n: "0" })).toEqual({
    ok: false,
    errors: [{ input: null, message: "node '__start__' post-assert failed: n > 0" }],
  });
});

test("checkInputs keeps a memory's instance as given and opens nothing; an inbox takes no input", async () => {
  const flow = await loadFlow(BOUND);
  const lessons = new FakeMemory();
  expect(await checkInputs(flow, { q: "hi", lessons, extra: null })).toEqual({
    ok: true,
    inputs: { q: "hi", lessons, extra: null },
  });
  expect(lessons.opens).toBe(0);
  expect(await checkInputs(flow, { q: "hi", notes: [], lessons: "notes.md" })).toEqual({
    ok: false,
    errors: [
      { input: "notes", message: "inbox `notes` receives events through send(); it takes no run input" },
      { input: "lessons", message: "memory `lessons` is bound to a MemoryBase instance, not a value" },
    ],
  });
  expect(await checkInputs(flow, { q: "hi" })).toEqual({
    ok: false,
    errors: [{ input: "lessons", message: "required input 'lessons' is unbound" }],
  });
});

test("checkInputs with memoriesBoundLater takes a memory left out as bound, so the asserts still run", async () => {
  const flow = await loadFlow(`id: later
name: later
input:
  lessons: !FileMemory
  n: !int
asserts:
  - n > 0
${BODY}`);
  const later = { memoriesBoundLater: true, env: NO_ENV };
  expect(await checkInputs(flow, { n: "1" }, later)).toEqual({ ok: true, inputs: { n: 1n } });
  const assert = { input: null, message: "node '__start__' post-assert failed: n > 0" };
  expect(await checkInputs(flow, { n: 0 }, later)).toEqual({ ok: false, errors: [assert] });
  // The run, with the instance its host binds, starts and fails alike.
  expect(await runOutcome(flow, { n: 1, lessons: new FakeMemory() }, {})).toMatchObject({ started: true });
  expect(await runOutcome(flow, { n: 0, lessons: new FakeMemory() }, {})).toMatchObject({ reason: assert.message });
  // A memory given is checked as before, and one left out without the option is unbound.
  expect(await checkInputs(flow, { n: 1, lessons: "notes.md" }, later)).toEqual({
    ok: false,
    errors: [{ input: "lessons", message: "memory `lessons` is bound to a MemoryBase instance, not a value" }],
  });
  expect(await checkInputs(flow, { n: 0 })).toEqual({
    ok: false,
    errors: [{ input: "lessons", message: "required input 'lessons' is unbound" }],
  });
});

test("checkInputs reads a record's keys in the order the run does", async () => {
  const flow = await loadFlow(`id: order
name: order
input:
  obj: !object
  n: !Optional(int)
asserts:
  - startswith(str(obj), '{"a"')
${BODY}`);
  const check = await checkInputs(flow, { obj: { b: 1, a: 2 } });
  expect(check).toEqual({ ok: true, inputs: { obj: { a: 2n, b: 1n } } });
  expect(check.ok && Object.keys(check.inputs["obj"] as object)).toEqual(["a", "b"]);
  expect(await checkInputs(flow, { obj: { b: 1 }, n: { z: 1, a: 2 } })).toEqual({
    ok: false,
    errors: [{ input: "n", message: 'input \'n\': {"a":2,"z":1} does not match declared type int' }],
  });
});

test("checkInputs checks a memory's instance as the run does before it opens it", async () => {
  const flow = await loadFlow(BOUND);
  expect(await checkInputs(flow, { q: "hi", lessons: new FakeVectors() })).toEqual({
    ok: false,
    errors: [{ input: "lessons", message: "`lessons` is `FileMemory`, but its instance is `VectorDBMemory`" }],
  });
  const vectors = new FakeVectors();
  expect(await checkInputs(flow, { q: "hi", lessons: new FakeMemory(), found: vectors, loose: vectors })).toEqual({
    ok: false,
    errors: [
      {
        input: "loose",
        message: "memory inputs `found` and `loose` share one instance but declare different item types",
      },
    ],
  });
  expect(vectors.opens).toBe(0);
});

test("checkInputs names an inbox or a memory given as a property that isn't enumerable", async () => {
  const flow = await loadFlow(BOUND);
  const inputs = { q: "hi", lessons: new FakeMemory() };
  expect(await checkInputs(flow, Object.defineProperty({ ...inputs }, "notes", { value: [] }))).toEqual({
    ok: false,
    errors: [{ input: "notes", message: "inbox `notes` receives events through send(); it takes no run input" }],
  });
  expect(await checkInputs(flow, Object.defineProperty({ q: "hi" }, "lessons", { value: "notes.md" }))).toEqual({
    ok: false,
    errors: [{ input: "lessons", message: "memory `lessons` is bound to a MemoryBase instance, not a value" }],
  });
});

test("checkInputs refuses a library and a value that isn't a flow", async () => {
  const lib = await loadLib();
  await expect(checkInputs(lib, {})).rejects.toThrow(RangeError);
  await expect(checkInputs({} as ComposedFlow, {})).rejects.toThrow(
    new TypeError("checkInputs expects a ComposedFlow"),
  );
});

/** A flow, the env both calls take, and candidate inputs, each a thunk so a memory is fresh. */
interface Case {
  flow: string;
  env?: Readonly<Record<string, string>>;
  candidates: (() => unknown)[];
}

/** An object whose input `n` is a getter, which neither call may run. */
function accessor(): Record<string, unknown> {
  return Object.defineProperty({}, "n", {
    enumerable: true,
    get: () => {
      throw new Error("the getter ran");
    },
  });
}

const CASES: Case[] = [
  {
    flow: SCALARS,
    candidates: [
      () => ({ n: 3 }),
      () => ({ n: "3" }),
      () => ({ n: " 42 " }),
      () => ({ n: "99999999999999999999999" }),
      () => ({ n: 2, rate: "inf", on: "off", mode: "slow", tags: ["a"], note: "x" }),
      () => ({ n: 2, rate: "1e400" }),
      () => ({ n: "x" }),
      () => ({ n: "0" }),
      () => ({ n: -1 }),
      () => ({ n: null }),
      () => ({ n: 2, on: "maybe" }),
      () => ({ n: 2, mode: "medium" }),
      () => ({ n: 2, tags: "a" }),
      () => ({ n: 2, tags: [1] }),
      () => ({ n: 2, zap: 1 }),
      () => ({ n: 2, rate: NaN }),
      () => ({ n: 2, note: new Date(0) }),
      () => ({}),
      () => ({ rate: 1 }),
      () => ({ n: "x", tags: [1], zap: 1 }),
      accessor,
      () => Object.freeze({ n: 2 }),
      () => Object.assign(Object.create(null), { n: 2 }),
      () => null,
      () => ["n"],
      () => new Proxy({ n: 2 }, {}),
    ],
  },
  {
    flow: `id: nest\nname: nest\ninput:\n  grid: !list(list(list(int))) []\n${BODY}`,
    env: { YIAN_MAX_VALUE_NESTING: "3" },
    candidates: [() => ({}), () => ({ grid: [[[1]]] }), () => ({ grid: [[[[1]]]] }), () => ({ grid: [[["1"]]] })],
  },
  {
    // The default loads, but nests deeper than the run allows.
    flow: `id: deep\nname: deep\ninput:\n  grid: !list(list(int)) [[1]]\n${BODY}`,
    env: { YIAN_MAX_VALUE_NESTING: "1" },
    candidates: [() => ({}), () => ({ grid: [] }), () => ({ grid: [[1]] })],
  },
  {
    flow: BOUND,
    candidates: [
      () => ({ q: "hi", lessons: new FakeMemory() }),
      () => {
        const lessons = new FakeMemory();
        return { q: "hi", lessons, extra: lessons, first: { text: "t", urgent: "no" } };
      },
      () => ({ q: "hi", lessons: new FakeMemory(), first: { text: "t", urgent: "no", more: 1 } }),
      () => ({ q: "hi", lessons: new FakeMemory(), first: { text: "t" } }),
      () => ({ q: "hi", lessons: new FakeMemory(), extra: null, first: null }),
      () => ({ q: "hi", lessons: null }),
      () => ({ q: "hi", lessons: "notes.md" }),
      () => ({ q: "hi", lessons: new FakeMemory(), notes: [] }),
      () => ({ q: 1, lessons: new FakeMemory() }),
      () => ({ q: "hi" }),
      () => ({ lessons: new FakeMemory() }),
      () => ({ q: "hi", lessons: new FakeVectors() }),
      () => {
        const vectors = new FakeVectors();
        return { q: "hi", lessons: new FakeMemory(), found: vectors, loose: vectors };
      },
      () => Object.defineProperty({ q: "hi", lessons: new FakeMemory() }, "notes", { value: [] }),
      () => Object.defineProperty({ q: "hi" }, "lessons", { value: "notes.md" }),
      () => Object.defineProperty({ q: "hi" }, "lessons", { value: new FakeMemory() }),
    ],
  },
  {
    flow: `id: order
name: order
input:
  obj: !object
  n: !Optional(int)
asserts:
  - startswith(str(obj), '{"b"')
${BODY}`,
    candidates: [
      () => ({ obj: { b: 1, a: 2 } }),
      () => ({ obj: { b: 1 } }),
      () => ({ obj: { b: 1 }, n: { z: 1, a: 2 } }),
    ],
  },
  {
    flow: FILES,
    candidates: [
      () => ({ doc: { uri: "file:///a.txt", mime: null, name: null } }),
      () => ({ doc: new FileRef({ uri: "file:///a.txt" }), maybe: null }),
      () => ({
        doc: { name: null, uri: "file:///a.txt", mime: "text/plain" },
        docs: [{ uri: "u", mime: null, name: "n" }],
      }),
      () => ({ doc: { uri: "file:///a.txt", mime: null } }),
      () => ({ doc: "file:///a.txt" }),
      () => ({ maybe: null }),
    ],
  },
];

/**
 * What `runFlow` did with `inputs`: started (whatever came of the run after START), or refused them,
 * throwing before the log or failing its START, with the reason it gave.
 */
async function runOutcome(flow: ComposedFlow, inputs: unknown, env: Readonly<Record<string, string>>) {
  try {
    const result = await runFlow(flow, inputs as Record<string, unknown>, { env: envOf(env) });
    if (result.status === "failed" && result.failure!.nodeId === "__start__") {
      return { started: false, reason: result.failure!.message, thrown: null };
    }
    return { started: true, reason: null, thrown: null };
  } catch (error) {
    return { started: false, reason: (error as Error).message, thrown: (error as Error).name };
  }
}

test("checkInputs passes exactly the inputs runFlow starts a run with, and fails with runFlow's reason", async () => {
  for (const { flow: text, env = {}, candidates } of CASES) {
    const flow = await loadFlow(text);
    const started = new Set<boolean>();
    for (const candidate of candidates) {
      const run = await runOutcome(flow, candidate(), env);
      started.add(run.started);
      const label = `${text.split("\n")[0]}: ${String(candidate)}`;
      let check;
      try {
        check = await checkInputs(flow, candidate() as Record<string, unknown>, { env: envOf(env) });
      } catch (error) {
        // Inputs that aren't a record: both throw the same error.
        expect([label, (error as Error).name, (error as Error).message]).toEqual([label, run.thrown!, run.reason!]);
        continue;
      }
      expect([label, check.ok]).toEqual([label, run.started]);
      if (check.ok) {
        // The checked inputs start the run too.
        expect([label, (await runOutcome(flow, check.inputs, env)).started]).toEqual([label, true]);
      } else {
        const reasons = check.errors.map((each) => each.message);
        expect([label, reasons]).toEqual([label, expect.arrayContaining([run.reason])]);
      }
    }
    // Each flow's candidates both start a run and fail to.
    expect([text.split("\n")[0], [...started].sort()]).toEqual([text.split("\n")[0], [false, true]]);
  }
});

/** The env of `values`, with nothing else set. */
function envOf(values: Readonly<Record<string, string>>): (name: string) => string | undefined {
  return (name) => values[name] ?? NO_ENV(name);
}

/** Return `schema` without its properties' `default` keys. */
function withoutDefaults(schema: JsonObject): JsonObject {
  const properties = schema["properties"] as Record<string, JsonObject>;
  const bare = Object.fromEntries(Object.entries(properties).map(([name, { default: _, ...rest }]) => [name, rest]));
  return { ...schema, properties: bare };
}
