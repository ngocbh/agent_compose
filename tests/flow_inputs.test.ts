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
import { runFlow } from "../src/run.ts";
import type { JsonObject } from "../src/typesys/json.ts";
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
nodes:
  heard:
    kind: call
    call: take
    input:
      from: \${input.notes}
output: \${heard.output.events}
`;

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
    $defs: { first: { ...note, title: "first" }, notes: { ...note, title: "notes" } },
    additionalProperties: false,
    properties: {
      q: { title: "Q", type: "string" },
      notes: { items: { $ref: "#/$defs/notes" }, "x-yian-kind": "inbox" },
      lessons: { "x-yian-kind": "memory" },
      extra: { "x-yian-kind": "memory" },
      first: { anyOf: [{ $ref: "#/$defs/first" }, { type: "null" }] },
    },
    required: ["q", "lessons"],
    type: "object",
  });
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
  const file = await loadFlow(`id: f\nname: f\ninput:\n  doc: !file\n  n: !int\n${BODY}`);
  expect(() => inputSchema(file)).toThrow(RangeError);
  expect(() => inputSchema(file)).toThrow(
    "input 'doc' has no JSON Schema: type_to_schema: no structured mapping for segment type file",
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
