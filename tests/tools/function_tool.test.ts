/**
 * `FunctionTool` construction, `tool()` and its `ToolOptions`, the types `toolTypes` reads from a
 * tool's JSON Schemas, and a `FunctionTool` in a `ToolSet` and the registry. The library matrix
 * builds one `place` tool with zod, valibot (with a JSON Schema beside it, and through its Standard
 * JSON Schema interface), ArkType and a raw JSON Schema. With `YIAN_TEST_NODE` set to a Node
 * binary, the built tools code runs on Node, beside a second copy of its leaves, and a zod `tool()`
 * there.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { toJsonSchema, toStandardJsonSchema } from "@valibot/to-json-schema";
import { type } from "arktype";
import * as v from "valibot";
import { z } from "zod";

import { ToolContext } from "../../src/tools/context.ts";
import { isToolCheckError, ToolCheckError } from "../../src/tools/errors.ts";
import {
  FunctionTool,
  isFunctionTool,
  type StandardResult,
  type StandardSchemaV1,
  tool,
  withExecute,
} from "../../src/tools/function_tools.ts";
import type { JsonObject as EntryJsonObject, ToolOptions } from "../../src/tools/index.ts";
import { registeredTools, registerTool, TOOL_REGISTRY, ToolSet } from "../../src/tools/registry.ts";
import { toolTypes } from "../../src/tools/types.ts";
import { type JsonObject, parseJson } from "../../src/typesys/json.ts";
import { canonicalTypeLabel, Type, TypeCheckError, typeEquals, ValueKind } from "../../src/typesys/values.ts";
import { testNode } from "../helpers/test_node.ts";
import { thrownClass } from "../helpers/own_errors.ts";

const ECHO_SCHEMA: JsonObject = {
  type: "object",
  properties: { text: { type: "string" } },
  required: ["text"],
};

const FIELDS = {
  name: "echo",
  description: "Echo.",
  parametersJsonSchema: ECHO_SCHEMA,
  execute: () => null,
};

/** Build a `FunctionTool` from the echo fields with `changes` applied. */
function build(changes: Record<string, unknown>): FunctionTool {
  return new FunctionTool({ ...FIELDS, ...changes } as ConstructorParameters<typeof FunctionTool>[0]);
}

/** Return the canonical label of each input type, `null` for an unchecked one. */
function inputLabels(tool: FunctionTool): Record<string, string | null> | null {
  const { inputs } = toolTypes(tool);
  if (inputs === null) return null;
  return Object.fromEntries(
    [...inputs].map(([name, typ]) => [name, typ === null ? null : canonicalTypeLabel(typ)]),
  );
}

/** Return the error `promise` rejects with, after checking its class. */
async function rejection(promise: Promise<unknown>, kind: abstract new (...args: never[]) => Error): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    expect((error as Error).constructor).toBe(thrownClass(kind));
    return error as Error;
  }
  throw new Error("expected a rejection");
}

/** Parameters yian's check accepts where the validator refines, fills a default or transforms. */
const CHECKED_PARAMETERS = z.object({
  sym: z.string().refine((s) => s === s.toUpperCase(), "must be upper case"),
  qty: z.number().int().min(1).default(1),
  note: z
    .string()
    .transform((s) => s.trim())
    .optional(),
});

/** What `CHECKED_PARAMETERS` gives `execute`. */
type Checked = z.output<typeof CHECKED_PARAMETERS>;

/** A call `checkedPlace`'s `execute` saw: its arguments and context. */
type SeenCall = [Checked, ToolContext<any>];

/**
 * Build the `place` tool on `CHECKED_PARAMETERS` behind a hand-built async validator that counts
 * its calls in `count` and runs `during` while it validates. `execute` records each call in `seen`.
 */
function checkedPlace(
  options: { during?: () => void; isConcurrencySafe?: (args: Checked) => boolean } = {},
): { placed: FunctionTool; seen: SeenCall[]; count: { calls: number } } {
  const seen: SeenCall[] = [];
  const count = { calls: 0 };
  const zod = CHECKED_PARAMETERS["~standard"];
  const validator: StandardSchemaV1<unknown, Checked> = {
    "~standard": {
      version: 1,
      vendor: "hand",
      validate: async (value) => {
        count.calls++;
        options.during?.();
        await Promise.resolve();
        return (await zod.validate(value)) as StandardResult<Checked>;
      },
    },
  };
  const placed = tool({
    name: "place",
    description: "Place an order.",
    parameters: validator,
    parametersJsonSchema: zod.jsonSchema.input({ target: "draft-2020-12" }) as JsonObject,
    execute: (args, ctx) => {
      seen.push([args, ctx]);
      return `${args.sym}:${args.qty}`;
    },
    isConcurrencySafe: options.isConcurrencySafe,
  });
  return { placed, seen, count };
}

describe("FunctionTool construction", () => {
  const ROWS: [string, Record<string, unknown>, typeof TypeError | typeof RangeError, string][] = [
    ["an empty name", { name: "" }, RangeError, "FunctionTool name must not be empty"],
    ["a non-string name", { name: 3 }, TypeError, "FunctionTool name must be a string, got number"],
    [
      "a non-string description",
      { description: null },
      TypeError,
      "FunctionTool 'echo' description must be a string, got object",
    ],
    [
      "a non-object schema",
      { parametersJsonSchema: [1] },
      TypeError,
      "FunctionTool 'echo' parametersJsonSchema must be an object, got Array",
    ],
    [
      "a schema of another type",
      { parametersJsonSchema: { type: "string" } },
      RangeError,
      "FunctionTool 'echo' parametersJsonSchema must have type 'object'",
    ],
    [
      "a schema with no type",
      { parametersJsonSchema: { properties: {} } },
      RangeError,
      "FunctionTool 'echo' parametersJsonSchema must have type 'object'",
    ],
    [
      "a non-function execute",
      { execute: "not callable" },
      TypeError,
      "FunctionTool 'echo' execute must be a function",
    ],
    [
      "an infinite number in the schema",
      { parametersJsonSchema: { type: "object", properties: { x: { type: "number", maximum: Infinity } } } },
      TypeError,
      "FunctionTool 'echo' parametersJsonSchema.properties.x.maximum: float is not finite",
    ],
    [
      "a non-function isConcurrencySafe",
      { isConcurrencySafe: true },
      TypeError,
      "FunctionTool 'echo' isConcurrencySafe must be a function",
    ],
    [
      "a non-boolean resumable",
      { resumable: "yes" },
      TypeError,
      "FunctionTool 'echo' resumable must be a boolean, got string",
    ],
    [
      "a non-object output schema",
      { outputJsonSchema: [1] },
      TypeError,
      "FunctionTool 'echo' outputJsonSchema must be an object, got Array",
    ],
    [
      "an infinite number in the output schema",
      { outputJsonSchema: { maximum: Infinity } },
      TypeError,
      "FunctionTool 'echo' outputJsonSchema.maximum: float is not finite",
    ],
  ];

  for (const [what, changes, error, message] of ROWS) {
    test(`refuses ${what}`, () => {
      let thrown: unknown;
      try {
        build(changes);
      } catch (caught) {
        thrown = caught;
      }
      expect(thrown).toBeInstanceOf(error);
      expect((thrown as Error).message).toBe(message);
    });
  }

  for (const option of ["parametersValidator", "outputValidator"]) {
    const bad: [string, unknown][] = [
      ["an object with no ~standard", {}],
      ["a version 2 ~standard", { "~standard": { version: 2, validate() {} } }],
      ["a ~standard with no validate", { "~standard": { version: 1 } }],
      ["a string", "zod"],
    ];
    for (const [what, validator] of bad) {
      test(`refuses ${what} as ${option}`, () => {
        expect(() => build({ [option]: validator })).toThrow(
          new TypeError(`FunctionTool 'echo' ${option} must be a Standard Schema v1 validator`),
        );
      });
    }
  }

  test("accepts a callable validator, as ArkType's types are", () => {
    const validator = Object.assign(() => null, {
      "~standard": { version: 1 as const, vendor: "fn", validate: (value: unknown) => ({ value }) },
    });
    expect(build({ parametersValidator: validator }).parametersValidator).toBe(validator);
  });

  test("its validator and output fields are null by default, and it stays frozen", () => {
    const tool = build({});
    expect(tool.parametersValidator).toBeNull();
    expect(tool.outputJsonSchema).toBeNull();
    expect(tool.outputValidator).toBeNull();
    const nulls = build({ parametersValidator: null, outputJsonSchema: null, outputValidator: null });
    expect(nulls.outputJsonSchema).toBeNull();
    expect(Object.isFrozen(tool)).toBe(true);
  });

  test("stores a frozen copy of the output schema", () => {
    const schema = { type: "object", properties: { n: { type: "integer" } } };
    const tool = build({ outputJsonSchema: schema });
    schema.properties.n.type = "string";
    expect(tool.outputJsonSchema).toEqual({ type: "object", properties: { n: { type: "integer" } } });
    const properties = tool.outputJsonSchema!.properties as Record<string, JsonObject>;
    expect(() => {
      properties.n!.type = "string";
    }).toThrow(TypeError);
    expect(Object.isFrozen(tool.outputJsonSchema)).toBe(true);
  });

  test("refuses a Date in the schema", () => {
    const schema = { type: "object", properties: { x: { type: "string", default: new Date(0) } } };
    expect(() => build({ parametersJsonSchema: schema })).toThrow(TypeError);
    expect(() => build({ parametersJsonSchema: schema })).toThrow(
      /^FunctionTool 'echo' parametersJsonSchema\.properties\.x\.default: /,
    );
  });

  test("refuses a schema nested past the value nesting limit", () => {
    // A tool's schema must be JSON the model can see.
    let deep: JsonObject = { type: "integer" };
    for (let i = 0; i < 150; i++) deep = { type: "array", items: deep };
    const schema = { type: "object", properties: { x: deep, y: { type: "string" } } };
    expect(() => build({ parametersJsonSchema: schema })).toThrow(TypeError);
    expect(() => build({ parametersJsonSchema: schema })).toThrow(/value nests deeper than 100 levels/);
  });

  test("keeps its fields", () => {
    const execute = (args: Record<string, unknown>) => args.text;
    const isConcurrencySafe = () => true;
    const tool = new FunctionTool({
      name: "echo",
      description: "Echo.",
      parametersJsonSchema: ECHO_SCHEMA,
      execute,
      isConcurrencySafe,
    });
    expect(tool.name).toBe("echo");
    expect(tool.description).toBe("Echo.");
    expect(tool.parametersJsonSchema).toEqual(ECHO_SCHEMA);
    expect(tool.execute).toBe(execute);
    expect(tool.isConcurrencySafe).toBe(isConcurrencySafe);
    expect(build({}).isConcurrencySafe).toBeNull();
    expect(build({ isConcurrencySafe: null }).isConcurrencySafe).toBeNull();
  });

  test("accepts an async execute", () => {
    const execute = async () => "done";
    expect(build({ execute }).execute).toBe(execute);
  });

  test("stores a copy of the schema", () => {
    const schema = { type: "object", properties: { text: { type: "string" } } };
    const tool = build({ parametersJsonSchema: schema });
    schema.properties.text.type = "integer";
    expect(tool.parametersJsonSchema).not.toBe(schema);
    expect(tool.parametersJsonSchema).toEqual({ type: "object", properties: { text: { type: "string" } } });
  });

  test("freezes its schema copy", () => {
    const tool = build({ parametersJsonSchema: { type: "object", properties: { text: { type: "string" } } } });
    const properties = tool.parametersJsonSchema.properties as Record<string, JsonObject>;
    expect(() => {
      properties.text!.type = "integer";
    }).toThrow(TypeError);
    expect(() => {
      properties.extra = { type: "string" };
    }).toThrow(TypeError);
    expect(tool.parametersJsonSchema).toEqual({ type: "object", properties: { text: { type: "string" } } });
  });

  test("a second module copy's FunctionTool passes isFunctionTool", async () => {
    // A computed specifier, so `tsc` doesn't resolve it. Bun shares one instance for a `file:` URL
    // whatever its query, but loads a second instance for a relative specifier with a query.
    const specifier = "../../src/tools/function_tools.ts?copy=2";
    const copy = (await import(specifier)) as typeof import("../../src/tools/function_tools.ts");
    expect(copy.FunctionTool).not.toBe(FunctionTool);
    const tool = new copy.FunctionTool(FIELDS);
    expect(tool).not.toBeInstanceOf(FunctionTool);
    expect(isFunctionTool(tool)).toBe(true);
    expect(isFunctionTool(build({}))).toBe(true);
    expect(isFunctionTool({ ...FIELDS })).toBe(false);
    expect(isFunctionTool(null)).toBe(false);
  });
});

describe("withExecute", () => {
  test("keeps every field but the call", async () => {
    const validator = z.object({ n: z.number() });
    const original = tool({
      name: "t",
      description: "d",
      parameters: validator,
      output: z.string(),
      isConcurrencySafe: () => true,
      execute: () => "old",
    });
    const copy = withExecute(original, () => "new");
    expect(copy).toBeInstanceOf(FunctionTool);
    for (const field of [
      "name",
      "description",
      "parametersJsonSchema",
      "isConcurrencySafe",
      "parametersValidator",
      "outputJsonSchema",
      "outputValidator",
    ] as const) {
      expect(copy[field]).toEqual(original[field]);
    }
    expect(copy.execute({}, undefined as never)).toBe("new");
  });

  test("a tool's background is checked and kept, and withExecute keeps it", () => {
    const parameters = { type: "object", properties: {} } as const;
    const build = tool({ name: "build", description: "Build.", parameters, execute: () => "ok", background: { wait: 1 } });
    expect(build.background).toEqual({ wait: 1, label: null, onYield: null });
    expect(withExecute(build, () => "again").background).toBe(build.background);
    const plain = new FunctionTool({ name: "t", description: "", parametersJsonSchema: { type: "object" }, execute: () => 1 });
    expect(plain.background).toBeNull();
    expect(() =>
      tool({ name: "b", description: "", parameters, execute: () => 1, background: { wait: "5" } as never }),
    ).toThrow(TypeError);
  });

  test("a tool is resumable only when it says so, and keeps the flag through withExecute", () => {
    const base = { name: "t", description: "d", parameters: { type: "object", properties: {} }, execute: () => "x" };
    expect(tool(base).resumable).toBe(false);
    const kept = tool({ ...base, resumable: true });
    expect(kept.resumable).toBe(true);
    expect(withExecute(kept, () => "y").resumable).toBe(true);
    expect(() => tool({ ...base, resumable: "yes" as never })).toThrow("FunctionTool 't' resumable must be a boolean");
  });

  test("a tool's gateTarget and refuseUngated are checked, absent by default, and kept through withExecute", () => {
    const base = { name: "t", description: "d", parameters: { type: "object", properties: {} }, execute: () => "x" };
    expect([tool(base).gateTarget, tool(base).refuseUngated]).toEqual([null, null]);
    const gateTarget = () => ({ on: "x" });
    const kept = withExecute(tool({ ...base, gateTarget, refuseUngated: "Ask the user." }), () => "y");
    expect([kept.gateTarget, kept.refuseUngated]).toEqual([gateTarget, "Ask the user."]);
    expect(() => tool({ ...base, gateTarget: 1 as never })).toThrow(new TypeError("FunctionTool 't' gateTarget must be a function, got number"));
    expect(() => tool({ ...base, refuseUngated: 5 as never })).toThrow(new TypeError("FunctionTool 't' refuseUngated must be a string"));
    expect(() => tool({ ...base, refuseUngated: "" })).toThrow(new RangeError("FunctionTool 't' refuseUngated must be a non-empty string"));
    expect(() => tool({ ...base, refuseUngated: "x".repeat(4097) })).toThrow(
      new RangeError("FunctionTool 't' refuseUngated is 4097 UTF-8 bytes, over the limit of 4096"),
    );
  });
});

describe("toolTypes", () => {
  test("reads a FunctionTool's JSON Schema", () => {
    const types = toolTypes(build({}));
    expect([...types.inputs!.keys()]).toEqual(["text"]);
    expect(typeEquals(types.inputs!.get("text")!, Type.scalar(ValueKind.STRING))).toBe(true);
    expect(types.required).toEqual(new Set(["text"]));
    expect(types.output).toBeNull();
  });

  test("translates the inputs of a JSON Schema with a $defs ref and bounds", () => {
    const tool = build({
      name: "json_schema_tool",
      parametersJsonSchema: {
        type: "object",
        $defs: { Mode: { enum: ["x", "y"], type: "string" } },
        properties: {
          value: { type: "integer", minimum: 0, maximum: 5 },
          mode: { $ref: "#/$defs/Mode" },
        },
        required: ["value"],
        additionalProperties: false,
      },
    });
    const types = toolTypes(tool);
    expect(inputLabels(tool)).toEqual({ value: "int(0..5)", mode: "Literal(x, y)" });
    expect(types.required).toEqual(new Set(["value"]));
    expect(types.output).toBeNull();
  });

  test("reads no inputs when properties is not an object", () => {
    const types = toolTypes(build({ parametersJsonSchema: { type: "object", properties: [1] } }));
    expect(types.inputs).toBeNull();
    expect(types.required).toEqual(new Set());
  });

  test("leaves the ask_user handler's options unchecked", () => {
    // The run cleans `options` before checking it, so any shape is accepted.
    const tool = build({
      name: "ask_user",
      parametersJsonSchema: {
        type: "object",
        properties: { question: { type: "string" }, options: { type: "array", items: { type: "string" } } },
        required: ["question"],
      },
    });
    expect(inputLabels(tool)).toEqual({ question: "str", options: null });
    expect(toolTypes(tool).required).toEqual(new Set(["question"]));
  });
});

describe("FunctionTool in a ToolSet and the registry", () => {
  let saved: [string, FunctionTool][] = [];

  // Keep process-global registrations isolated between tests.
  beforeEach(() => {
    saved = [...TOOL_REGISTRY];
  });
  afterEach(() => {
    TOOL_REGISTRY.clear();
    for (const [id, tool] of saved) TOOL_REGISTRY.set(id, tool);
  });

  test("its key must match its name", () => {
    expect(() => new ToolSet({ other: build({}) })).toThrow(
      new RangeError("tool 'other' is a FunctionTool named 'echo'; its name must match its key"),
    );
  });

  test("a group item is named by its name", () => {
    const tool = build({});
    const tools = new ToolSet({ box: [tool] });
    expect(tools.scope().group("box")).toEqual(["echo"]);
    expect(tools.resolve(["echo"])).toEqual([tool]);
  });

  test("it can't be the ask_user handler", () => {
    expect(() => new ToolSet({ ask_user: build({ name: "ask_user" }) as never })).toThrow(
      new TypeError('tools["ask_user"] must be a handler function or {handler, inputs, required?}; yian supplies the base schema'),
    );
  });

  test("a hostile object or a branded object of the wrong shape gets the registry's own TypeError", () => {
    const hostile = new Proxy(
      {},
      {
        get() {
          throw new Error("trap");
        },
      },
    );
    expect(isFunctionTool(hostile)).toBe(false);
    expect(() => new ToolSet({ x: hostile as never })).toThrow(
      new TypeError('tools["x"] must be a FunctionTool, an MCP server, or an array of FunctionTools, got Proxy'),
    );
    expect(() => registerTool("x", hostile as never)).toThrow(
      new TypeError(
        "registerTool('x') got a Proxy; it accepts a FunctionTool. " +
          "Pass anything else in the run's tools mapping instead",
      ),
    );
    const brand = Symbol.for("yian.function_tool");
    const good = { name: "x", description: "X.", parametersJsonSchema: { type: "object" }, execute: () => null };
    expect(isFunctionTool({ ...good, [brand]: true })).toBe(true);
    for (const forged of [
      { ...good, name: 3 },
      { ...good, execute: "run" },
      { ...good, parametersJsonSchema: null },
      { [brand]: true },
    ]) {
      const branded = { ...forged, [brand]: true };
      expect(isFunctionTool(branded)).toBe(false);
      expect(() => new ToolSet({ box: [branded as never] })).toThrow(
        new TypeError('tools["box"][0] must be a FunctionTool, got Object'),
      );
    }
  });

  test("registerTool registers it and returns it unchanged", () => {
    const tool = build({});
    expect(registerTool("echo", tool)).toBe(tool);
    expect(TOOL_REGISTRY.get("echo")).toBe(tool);
    expect(new ToolSet().resolve(["echo"])).toEqual([tool]);
  });

  test("registerTool rejects it under another name", () => {
    expect(() => registerTool("other", build({}))).toThrow(
      new RangeError("tool id 'other' names a FunctionTool named 'echo'; its name must match its id"),
    );
    expect(TOOL_REGISTRY.has("other")).toBe(false);
  });

  test("registerTool stores the description override on a copy", () => {
    const tool = build({});
    expect(registerTool("echo", tool, { descriptionOverride: "New." })).toBe(tool);
    const stored = TOOL_REGISTRY.get("echo")!;
    expect(stored).not.toBe(tool);
    expect(isFunctionTool(stored)).toBe(true);
    expect(stored.description).toBe("New.");
    expect(stored.name).toBe("echo");
    expect(stored.execute).toBe(tool.execute);
    expect(stored.parametersJsonSchema).toEqual(tool.parametersJsonSchema);
    expect(tool.description).toBe("Echo.");
  });

  test("registerTool's description override keeps the resumable flag, the gate target and the ungated refusal", () => {
    const gateTarget = () => null;
    registerTool("echo", build({ resumable: true, gateTarget, refuseUngated: "No." }), { descriptionOverride: "New." });
    const { resumable, gateTarget: kept, refuseUngated } = TOOL_REGISTRY.get("echo")!;
    expect([resumable, kept, refuseUngated]).toEqual([true, gateTarget, "No."]);
  });
});

describe("FunctionTool invocation", () => {
  let saved: [string, FunctionTool][] = [];

  // Keep process-global registrations isolated between tests.
  beforeEach(() => {
    saved = [...TOOL_REGISTRY];
  });
  afterEach(() => {
    TOOL_REGISTRY.clear();
    for (const [id, tool] of saved) TOOL_REGISTRY.set(id, tool);
  });

  /** Build an echo tool with `schema` that records each call, and the list it records into. */
  function echo(
    schema: JsonObject = ECHO_SCHEMA,
    name = "echo",
  ): [FunctionTool, [ToolContext<any>, Record<string, unknown>][]] {
    const seen: [ToolContext<any>, Record<string, unknown>][] = [];
    const tool = new FunctionTool({
      name,
      description: "Echo.",
      parametersJsonSchema: schema,
      execute: (args, ctx) => {
        seen.push([ctx, args]);
        return "done";
      },
    });
    return [tool, seen];
  }

  test("function tool is invoked with a context and its arguments", async () => {
    const [ft, seen] = echo();
    const inputs = { text: "hi" };

    expect(await new ToolSet({ echo: ft }).forRun("r").invoke("echo", inputs, { node: "n" })).toBe("done");

    expect(seen).toHaveLength(1);
    const [ctx, args] = seen[0]!;
    expect(ctx).toBeInstanceOf(ToolContext);
    expect(ctx.toolName).toBe("echo");
    expect(ctx.node).toBe("n");
    expect(ctx.callId).toBe("r/n");
    expect(args).toEqual({ text: "hi" });
    expect(Object.getPrototypeOf(args)).toBe(Object.prototype);
    expect(args).not.toBe(inputs);
  });

  test("function tool rejects an unknown argument before execute", async () => {
    const [ft, seen] = echo();

    const error = await rejection(new ToolSet({ echo: ft }).invoke("echo", { text: "hi", extra: 1 }), RangeError);
    expect(error.message).toBe('tool \'echo\' received unsupported argument(s) ["extra"]; allowed: ["text"]');
    expect(seen).toEqual([]);
  });

  test("an inherited property name is an unknown argument", async () => {
    const [ft, seen] = echo();

    const error = await rejection(new ToolSet({ echo: ft }).invoke("echo", { text: "hi", toString: 1 }), RangeError);
    expect(error.message).toBe('tool \'echo\' received unsupported argument(s) ["toString"]; allowed: ["text"]');
    expect(seen).toEqual([]);
  });

  for (const extra of [true, { type: "integer" }]) {
    const label = JSON.stringify(extra);
    test(`test_function_tool_accepts_unknown_arguments_when_the_schema_allows_them[${label}]`, async () => {
      const [ft, seen] = echo({ ...ECHO_SCHEMA, additionalProperties: extra });

      await new ToolSet({ echo: ft }).invoke("echo", { text: "hi", extra: 1 });

      expect(seen[0]![1]).toEqual({ text: "hi", extra: 1 });
    });
  }

  test("function tool checks extra arguments against an additional properties schema", async () => {
    const [ft, seen] = echo({ ...ECHO_SCHEMA, additionalProperties: { type: "integer" } });

    const error = await rejection(new ToolSet({ echo: ft }).invoke("echo", { text: "hi", extra: "x" }), TypeCheckError);
    expect(error.message).toStartWith("tool 'echo' argument 'extra': ");
    expect((error as TypeCheckError).path).toEqual(["extra"]);
    expect(seen).toEqual([]);
  });

  test("function tool rejects a missing required argument", async () => {
    const [ft, seen] = echo();

    const error = await rejection(new ToolSet({ echo: ft }).invoke("echo", {}), RangeError);
    expect(error.message).toBe('tool \'echo\' is missing required argument(s) ["text"]');
    expect(seen).toEqual([]);
  });

  test("missing required arguments keep the schema's order", async () => {
    const [ft] = echo({
      type: "object",
      properties: { a: { type: "string" }, b: { type: "string" }, c: { type: "string" } },
      required: ["c", "a", "b"],
    });

    const error = await rejection(new ToolSet({ echo: ft }).invoke("echo", { a: "x" }), RangeError);
    expect(error.message).toBe('tool \'echo\' is missing required argument(s) ["c","b"]');
  });

  test("function tool rejects a value of the wrong type", async () => {
    const [ft, seen] = echo();

    const error = await rejection(new ToolSet({ echo: ft }).invoke("echo", { text: 3 }), TypeCheckError);
    expect(error.message).toStartWith("tool 'echo' argument 'text': ");
    expect((error as TypeCheckError).path).toEqual(["text"]);
    expect(error.cause).toBeInstanceOf(TypeCheckError);
    expect(seen).toEqual([]);
  });

  test("function tool passes an untranslatable property through unchecked", async () => {
    const [ft, seen] = echo({
      type: "object",
      properties: { v: { anyOf: [{ type: "string" }, { type: "integer" }] } },
    });

    await new ToolSet({ echo: ft }).invoke("echo", { v: [1, 2] });

    expect(seen[0]![1]).toEqual({ v: [1, 2] });
  });

  test("function tool accepts an integral float for an integer as given", async () => {
    const [ft, seen] = echo({ type: "object", properties: { n: { type: "integer", minimum: 1 } } });
    const tools = new ToolSet({ echo: ft });

    await tools.invoke("echo", parseJson('{"n": 3.0}', "plain") as Record<string, unknown>);

    expect(seen[0]![1]).toEqual({ n: 3 });
    await rejection(tools.invoke("echo", { n: 3.5 }), TypeCheckError);
    await rejection(tools.invoke("echo", { n: 0 }), TypeCheckError);
  });

  test("function tool trusted invocation validates the same way", async () => {
    const [ft] = echo();
    const tools = new ToolSet({ echo: ft });

    expect(await tools.invokeTrusted("echo", { text: "hi" })).toBe("done");
    const error = await rejection(tools.invokeTrusted("echo", { text: "hi", extra: 1 }), RangeError);
    expect(error.message).toBe('tool \'echo\' received unsupported argument(s) ["extra"]; allowed: ["text"]');
  });

  test("a schema with a $ref checks the referenced type and is kept as given", async () => {
    const schema: JsonObject = {
      type: "object",
      title: "Order",
      $defs: { Side: { type: "string", enum: ["buy", "sell"], title: "Side" } },
      properties: { side: { $ref: "#/$defs/Side" }, qty: { type: "integer" } },
      required: ["side"],
    };
    const [ft] = echo(schema, "order");
    const tools = new ToolSet({ order: ft });

    expect(tools.resolve(["order"])[0]!.parametersJsonSchema).toEqual(schema);
    await tools.invoke("order", { side: "buy" });
    await rejection(tools.invoke("order", { side: "hold" }), TypeCheckError);
  });

  test("execute gets a deep copy of the arguments", async () => {
    const ft = new FunctionTool({
      name: "grow",
      description: "",
      parametersJsonSchema: { type: "object", properties: { items: { type: "array" } } },
      execute: (args) => {
        (args.items as unknown[]).push("added");
        args.new = 1;
        return (args.items as unknown[]).length;
      },
    });
    const items = ["a"];
    const inputs = { items };

    expect(await new ToolSet({ grow: ft }).invoke("grow", inputs)).toBe(2);
    expect(items).toEqual(["a"]);
    expect(inputs).toEqual({ items: ["a"] });
  });

  test("function tool accepts integral floats in an integer array as given", async () => {
    const [ft, seen] = echo({ type: "object", properties: { ns: { type: "array", items: { type: "integer" } } } });
    const tools = new ToolSet({ echo: ft });

    await tools.invoke("echo", parseJson('{"ns": [1.0, 2]}', "plain") as Record<string, unknown>);

    expect(seen[0]![1]).toEqual({ ns: [1, 2] });
    await rejection(tools.invoke("echo", { ns: [1.5] }), TypeCheckError);
  });

  test("function tool accepts integral floats in a closed record", async () => {
    const [ft, seen] = echo({
      type: "object",
      properties: {
        pos: {
          type: "object",
          properties: { x: { type: "integer" } },
          required: ["x"],
          additionalProperties: false,
        },
      },
    });
    const tools = new ToolSet({ echo: ft });

    await tools.invoke("echo", parseJson('{"pos": {"x": 4.0}}', "plain") as Record<string, unknown>);

    expect(seen[0]![1]).toEqual({ pos: { x: 4 } });
    const error = await rejection(tools.invoke("echo", { pos: { x: 4.5 } }), TypeCheckError);
    expect((error as TypeCheckError).path).toEqual(["pos", "x"]);
  });

  test("the tool receives the host form of its arguments", async () => {
    const [ft, seen] = echo({ type: "object", properties: {}, additionalProperties: true });

    await new ToolSet({ echo: ft }).invoke("echo", { small: 2n, big: 2n ** 60n, inf: Infinity });

    expect(seen[0]![1]).toEqual({ small: 2, big: 2n ** 60n, inf: Infinity });
  });

  test("a non-yian value in the arguments is refused", async () => {
    const [ft, seen] = echo();

    const error = await rejection(new ToolSet({ echo: ft }).invoke("echo", { text: undefined }), TypeCheckError);
    expect(error.message).toBe("tool 'echo' arguments at text: undefined is not a yian value; use null");
    expect(seen).toEqual([]);
  });

  test("an async execute is awaited and an undefined result is null", async () => {
    const run = (execute: () => unknown) =>
      new ToolSet({ echo: new FunctionTool({ ...FIELDS, execute }) }).invoke("echo", { text: "hi" });

    expect(await run(async () => "later")).toBe("later");
    expect(await run(() => undefined)).toBeNull();
    expect(await run(async () => undefined)).toBeNull();
  });

  test("a sync throw and a rejection both reject invoke, unchanged", async () => {
    const boom = new Error("boom");
    for (const execute of [
      () => {
        throw boom;
      },
      async () => {
        throw boom;
      },
    ]) {
      const tools = new ToolSet({ echo: new FunctionTool({ ...FIELDS, execute }) });
      const promise = tools.invoke("echo", { text: "hi" });
      expect(promise).toBeInstanceOf(Promise);
      expect(await rejection(promise, Error)).toBe(boom);
    }
  });
});

describe("tool()", () => {
  let saved: [string, FunctionTool][] = [];

  // Keep process-global registrations isolated between tests.
  beforeEach(() => {
    saved = [...TOOL_REGISTRY];
  });
  afterEach(() => {
    TOOL_REGISTRY.clear();
    for (const [id, tool] of saved) TOOL_REGISTRY.set(id, tool);
  });

  const PLACE_PARAMETERS = z.object({
    sym: z.string().describe("The ticker."),
    qty: z.number().int().min(1),
    mode: z.enum(["a", "b"]).optional(),
  });
  // Strict, so its JSON Schema is closed and the output reads as a record.
  const FILLED = z.strictObject({ filled: z.number().int() });

  /** Build the zod `place` tool. */
  function place(): FunctionTool {
    return tool({
      name: "place",
      description: "Place an order.",
      parameters: PLACE_PARAMETERS,
      output: FILLED,
      execute: (args) => ({ filled: args.qty }),
    });
  }

  /** Check `place`'s types as `toolTypes` reads them. */
  function expectPlaceTypes(placed: FunctionTool): void {
    const types = toolTypes(placed);
    expect(inputLabels(placed)).toEqual({ sym: "str", qty: "int(1..9007199254740991)", mode: "Literal(a, b)" });
    expect(types.required).toEqual(new Set(["sym", "qty"]));
    const filled = new Type({
      kind: ValueKind.OBJECT,
      fields: new Map([
        ["filled", new Type({ kind: ValueKind.INTEGER, bounds: [-9007199254740991n, 9007199254740991n] })],
      ]),
      required: new Set(["filled"]),
    });
    expect(types.output).not.toBeNull();
    expect(typeEquals(types.output!, filled)).toBe(true);
  }

  /** Return the error `build` throws, after checking its class. */
  function thrown(build: () => unknown, kind: abstract new (...args: never[]) => Error): Error {
    try {
      build();
    } catch (error) {
      expect((error as Error).constructor).toBe(thrownClass(kind));
      return error as Error;
    }
    throw new Error("expected a throw");
  }

  test("tool() builds a function tool", () => {
    const placed = place();

    expect(isFunctionTool(placed)).toBe(true);
    expect(placed.name).toBe("place");
    expect(placed.description).toBe("Place an order.");
    expect(placed.parametersJsonSchema).toEqual(
      PLACE_PARAMETERS["~standard"].jsonSchema.input({ target: "draft-2020-12" }) as JsonObject,
    );
    expect(placed.parametersValidator).toBe(PLACE_PARAMETERS);
    expect(placed.outputJsonSchema).toEqual(
      FILLED["~standard"].jsonSchema.input({ target: "draft-2020-12" }) as JsonObject,
    );
    expect(placed.outputValidator).toBe(FILLED);
  });

  test("a description in the validator reaches the JSON Schema", () => {
    const properties = place().parametersJsonSchema.properties as Record<string, JsonObject>;
    expect(properties.sym!.description).toBe("The ticker.");
  });

  test("test_function_tool_result_binds_and_reads_types_like_a_function, test_function_tool_types", () => {
    expectPlaceTypes(place());
  });

  test("test_function_tool_registers_with_register_tool: registry, mapping and group read the same types", () => {
    const placed = place();
    registerTool("place", placed);

    expectPlaceTypes(TOOL_REGISTRY.get("place")!);
    expectPlaceTypes(new ToolSet().resolve(["place"])[0]!);
    expectPlaceTypes(new ToolSet({ place: placed }).resolve(["place"])[0]!);
    expectPlaceTypes(new ToolSet({ g: [placed] }).resolve(["place"])[0]!);
  });

  test("registerTool's description override on a tool() tool", async () => {
    const placed = place();
    registerTool("place", placed, { descriptionOverride: "Buy." });

    const stored = TOOL_REGISTRY.get("place")!;
    expect(stored).not.toBe(placed);
    expect(stored.description).toBe("Buy.");
    expect(stored.parametersValidator).toBe(PLACE_PARAMETERS);
    expect(stored.outputValidator).toBe(FILLED);
    expect(stored.outputJsonSchema).toEqual(placed.outputJsonSchema!);
    expectPlaceTypes(stored);

    // The copy carries the validator, so a call through the registry runs it.
    TOOL_REGISTRY.delete("place");
    const { placed: checked, seen } = checkedPlace();
    registerTool("place", checked, { descriptionOverride: "Buy." });
    const error = await rejection(new ToolSet().invoke("place", { sym: "abc" }), ToolCheckError);
    expect(error.message).toBe("tool 'place' arguments failed its validator: sym: must be upper case");
    expect(await new ToolSet().invoke("place", { sym: "X" })).toBe("X:1");
    expect(seen.map(([args]) => args)).toEqual([{ sym: "X", qty: 1 }]);
  });

  test("registered tools copy keeps the output type", () => {
    registerTool("place", place());

    expectPlaceTypes(new ToolSet(registeredTools()).resolve(["place"])[0]!);
  });

  test("a raw JSON Schema has no validators and its output type is read", () => {
    const echoed = tool({
      name: "echo",
      description: "Echo.",
      parameters: ECHO_SCHEMA,
      output: { type: "string" },
      execute: (args) => String(args.text),
    });

    expect(echoed.parametersJsonSchema).toEqual(ECHO_SCHEMA);
    expect(echoed.parametersValidator).toBeNull();
    expect(echoed.outputValidator).toBeNull();
    expect(echoed.outputJsonSchema).toEqual({ type: "string" });
    expect(typeEquals(toolTypes(echoed).output!, Type.scalar(ValueKind.STRING))).toBe(true);
    const plain = tool({ name: "echo", description: "", parameters: ECHO_SCHEMA, execute: () => null });
    expect(plain.outputJsonSchema).toBeNull();
  });

  test("an explicit null output is the null kind", () => {
    const nothing = tool({
      name: "echo",
      description: "",
      parameters: ECHO_SCHEMA,
      output: { type: "null" },
      execute: () => null,
    });

    expect(typeEquals(toolTypes(nothing).output!, Type.scalar(ValueKind.NONE))).toBe(true);
  });

  for (const output of [{}, { allOf: [{ type: "string" }, { minLength: 1 }] }] as JsonObject[]) {
    test(`test_return_without_a_json_like_type_has_no_output[${JSON.stringify(output)}]`, () => {
      const untyped = tool({ name: "echo", description: "", parameters: ECHO_SCHEMA, output, execute: () => null });

      expect(untyped.outputJsonSchema).toEqual(output);
      expect(toolTypes(untyped).output).toBeNull();
    });
  }

  test("a validator with no Standard JSON Schema needs parametersJsonSchema", () => {
    const hand: StandardSchemaV1 = { "~standard": { version: 1, vendor: "hand", validate: (value) => ({ value }) } };

    const error = thrown(() => tool({ name: "x", description: "", parameters: hand, execute: () => null }), TypeError);
    expect(error.message).toBe(
      "tool 'x' parameters: the hand validator has no Standard JSON Schema (~standard.jsonSchema); " +
        "pass parametersJsonSchema too",
    );
    const built = tool({
      name: "x",
      description: "",
      parameters: hand,
      parametersJsonSchema: ECHO_SCHEMA,
      execute: () => null,
    });
    expect(built.parametersJsonSchema).toEqual(ECHO_SCHEMA);
    expect(built.parametersValidator).toBe(hand);

    const outputError = thrown(
      () => tool({ name: "x", description: "", parameters: ECHO_SCHEMA, output: hand, execute: () => null }),
      TypeError,
    );
    expect(outputError.message).toBe(
      "tool 'x' output: the hand validator has no Standard JSON Schema (~standard.jsonSchema); " +
        "pass outputJsonSchema too",
    );
    const withOutput = tool({
      name: "x",
      description: "",
      parameters: ECHO_SCHEMA,
      output: hand,
      outputJsonSchema: { type: "string" },
      execute: () => null,
    });
    expect(withOutput.outputJsonSchema).toEqual({ type: "string" });
    expect(withOutput.outputValidator).toBe(hand);
  });

  for (const [what, bad] of [
    ["a non-object ~standard", { "~standard": 5 }],
    ["a version 2 ~standard", { "~standard": { version: 2, validate() {} } }],
  ] as unknown as [string, StandardSchemaV1][]) {
    test(`refuses ${what} as parameters`, () => {
      expect(() => tool({ name: "x", description: "", parameters: bad, execute: () => null })).toThrow(
        new TypeError("tool 'x' parameters must be a Standard Schema v1 validator"),
      );
      // Refused up front, even with a JSON Schema beside it.
      expect(() =>
        tool({ name: "x", description: "", parameters: bad, parametersJsonSchema: ECHO_SCHEMA, execute: () => null }),
      ).toThrow(new TypeError("tool 'x' parameters must be a Standard Schema v1 validator"));
    });
  }

  test("refuses a non-v1 validator as output", () => {
    const bad = { "~standard": { version: 2, validate() {} } } as unknown as StandardSchemaV1;
    expect(() =>
      tool({ name: "x", description: "", parameters: ECHO_SCHEMA, output: bad, execute: () => null }),
    ).toThrow(new TypeError("tool 'x' output must be a Standard Schema v1 validator"));
  });

  test("a plain valibot schema needs parametersJsonSchema", () => {
    const error = thrown(
      () => tool({ name: "x", description: "", parameters: v.object({ symbol: v.string() }), execute: () => null }),
      TypeError,
    );
    expect(error.message).toBe(
      "tool 'x' parameters: the valibot validator has no Standard JSON Schema (~standard.jsonSchema); " +
        "pass parametersJsonSchema too",
    );
  });

  test("function tool names the tool when an argument has no json schema", () => {
    const error = thrown(
      () =>
        tool({ name: "when", description: "", parameters: z.object({ when: z.coerce.date() }), execute: () => null }),
      TypeError,
    );
    expect(error.message).toBe(
      "tool 'when' has an argument type with no JSON Schema: Date cannot be represented in JSON Schema",
    );
    expect(error.cause).toBeInstanceOf(Error);

    const outputError = thrown(
      () => tool({ name: "x", description: "", parameters: ECHO_SCHEMA, output: z.date(), execute: () => new Date(0) }),
      TypeError,
    );
    expect(outputError.message).toBe(
      "tool 'x' has an output type with no JSON Schema: Date cannot be represented in JSON Schema",
    );
  });

  test("parametersJsonSchema and outputJsonSchema are only for a validator", () => {
    expect(() =>
      tool({
        name: "x",
        description: "",
        parameters: ECHO_SCHEMA,
        parametersJsonSchema: ECHO_SCHEMA,
        execute: () => null,
      }),
    ).toThrow(new TypeError("tool 'x' parametersJsonSchema is only for a validator"));
    expect(() =>
      tool({
        name: "x",
        description: "",
        parameters: ECHO_SCHEMA,
        output: { type: "string" },
        outputJsonSchema: { type: "string" },
        execute: () => null,
      }),
    ).toThrow(new TypeError("tool 'x' outputJsonSchema is only for a validator"));
  });

  test.each<[string, "parameters" | "output", unknown]>([
    ["parameters missing", "parameters", undefined],
    ["parameters as a string", "parameters", "object"],
    ["parameters as an array", "parameters", []],
    ["output as a string", "output", "string"],
  ])("%s: neither a JSON Schema object nor a validator", (_label, role, value) => {
    const options = { name: "x", description: "", parameters: ECHO_SCHEMA, execute: () => null, [role]: value };
    expect(() => tool(options as Parameters<typeof tool>[0])).toThrow(
      new TypeError(`tool 'x' ${role} must be a JSON Schema object or a Standard Schema v1 validator`),
    );
  });

  test("outputJsonSchema needs an output validator", () => {
    expect(() =>
      tool({ name: "x", description: "", parameters: ECHO_SCHEMA, outputJsonSchema: ECHO_SCHEMA, execute: () => null }),
    ).toThrow(new TypeError("tool 'x' outputJsonSchema needs an output validator"));
  });

  test("parametersJsonSchema given with a zod validator replaces zod's schema", () => {
    const built = tool({
      name: "x",
      description: "",
      parameters: PLACE_PARAMETERS,
      parametersJsonSchema: ECHO_SCHEMA,
      execute: () => null,
    });

    expect(built.parametersJsonSchema).toEqual(ECHO_SCHEMA);
    expect(built.parametersValidator).toBe(PLACE_PARAMETERS);
  });

  test("a zod parameter that isn't an object gets FunctionTool's check", () => {
    expect(() => tool({ name: "x", description: "", parameters: z.string(), execute: () => null })).toThrow(
      new RangeError("FunctionTool 'x' parametersJsonSchema must have type 'object'"),
    );
  });

  test("execute and isConcurrencySafe get the validator's output type", () => {
    const counted = tool({
      name: "count",
      description: "Count.",
      parameters: z.object({ n: z.number() }),
      output: z.number(),
      execute: (args) => {
        // @ts-expect-error `missing` is not a parameter.
        void args.missing;
        return args.n + 1;
      },
      isConcurrencySafe: (args) => args.n > 0,
    });
    expect(counted.isConcurrencySafe!({ n: 1 })).toBe(true);
    // @ts-expect-error a string is not the output type.
    tool({ name: "bad", description: "", parameters: ECHO_SCHEMA, output: z.number(), execute: () => "no" });
  });
});

describe("ToolOptions", () => {
  test("types a tool's options as plain objects tool() takes, schemas typing the call", async () => {
    // A JSON Schema gives a plain record of arguments, and `ctx` is typed.
    const lookup = {
      name: "lookup",
      description: "Find a customer by id.",
      parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      isConcurrencySafe: () => true,
      execute: async (args, ctx) => `${String(args.id)}:${ctx.callId}`,
    } satisfies ToolOptions;
    const Create = z.object({ name: z.string(), tier: z.number().int() });
    const create = {
      name: "create",
      description: "Create a customer.",
      parameters: Create,
      execute: (args) => {
        // @ts-expect-error `nope` is not a parameter.
        void args.nope;
        return `${args.name}:${args.tier + 1}`;
      },
    } satisfies ToolOptions<typeof Create>;
    const Out = z.object({ total: z.number() });
    const quote = {
      name: "quote",
      description: "Price an order.",
      parameters: { type: "object" },
      output: Out,
      execute: () => ({ total: 2 }),
    } satisfies ToolOptions<EntryJsonObject, typeof Out>;
    // @ts-expect-error a misspelt option is refused.
    void ({ name: "x", description: "", parameters: {}, resumeable: true, execute: () => 1 } satisfies ToolOptions);
    // @ts-expect-error a result that doesn't fit the output validator is refused.
    void ({ name: "x", description: "", parameters: {}, output: Out, execute: () => ({ total: "x" }) } satisfies ToolOptions<EntryJsonObject, typeof Out>);

    const signal = new AbortController().signal;
    const fields = { attempt: 1, toolName: "lookup", runId: "r", node: "n", context: null, signal };
    const ctx = new ToolContext({ callId: "r/n", ...fields });
    expect(await tool(lookup).execute({ id: "c1" }, ctx)).toBe("c1:r/n");
    expect(tool(create).execute({ name: "a", tier: 1 }, ctx)).toBe("a:2");
    expect(tool(quote).outputValidator).toBe(Out);
  });
});

describe("tool() checking order", () => {
  /** Build a tool `x` on the echo schema whose validator is `validate`. */
  function handTool(validate: StandardSchemaV1["~standard"]["validate"]): FunctionTool {
    return tool({
      name: "x",
      description: "",
      parameters: { "~standard": { version: 1, vendor: "hand", validate } },
      parametersJsonSchema: ECHO_SCHEMA,
      execute: (args) => args,
    });
  }

  test("yian's check runs first and the validator is never called", async () => {
    const { placed, seen, count } = checkedPlace();
    const tools = new ToolSet({ place: placed });

    const unknown = await rejection(tools.validate("place", { sym: "X", ctx: "forged" }), RangeError);
    expect(unknown.message).toBe(
      'tool \'place\' received unsupported argument(s) ["ctx"]; allowed: ["note","qty","sym"]',
    );
    await rejection(tools.invoke("place", { sym: "X", qty: "2" }), TypeCheckError);
    expect(count.calls).toBe(0);
    expect(seen).toEqual([]);
  });

  test("the validator's issues fail the call as a ToolCheckError", async () => {
    const { placed, seen } = checkedPlace();

    const error = await rejection(new ToolSet({ place: placed }).invoke("place", { sym: "abc" }), ToolCheckError);
    expect(isToolCheckError(error)).toBe(true);
    expect(error.message).toBe("tool 'place' arguments failed its validator: sym: must be upper case");
    expect(seen).toEqual([]);
  });

  test("each issue is shown with its path, when it has one", async () => {
    const issues = [
      { message: "no path" },
      { message: "empty path", path: [] },
      { message: "keyed", path: ["a", { key: 0 }, { key: "b" }] },
      { message: "symbol", path: [Symbol("s")] },
    ];
    const tools = new ToolSet({ x: handTool(() => ({ issues })) });

    const error = await rejection(tools.validate("x", { text: "hi" }), ToolCheckError);
    expect(error.message).toBe(
      'tool \'x\' arguments failed its validator: no path; empty path; a[0].b: keyed; ["Symbol(s)"]: symbol',
    );
    const empty = new ToolSet({ x: handTool(() => ({ issues: [] })) });
    const none = await rejection(empty.validate("x", { text: "hi" }), ToolCheckError);
    expect(none.message).toBe("tool 'x' arguments failed its validator");
  });

  test("the validator runs once in validate and every attempt gets its output", async () => {
    const { placed, seen, count } = checkedPlace();
    const tools = new ToolSet({ place: placed });

    const call = await tools.validate("place", { sym: "X", note: " hi " });
    expect(count.calls).toBe(1);
    for (const attempt of [1, 2, 3]) expect(await tools.invoke(call, { attempt })).toBe("X:1");

    expect(count.calls).toBe(1);
    expect(seen.map(([, ctx]) => ctx.attempt)).toEqual([1, 2, 3]);
    expect(seen[0]![0]).toEqual({ sym: "X", qty: 1, note: "hi" });
    expect(seen[1]![0]).toBe(seen[0]![0]);
    expect(seen[2]![0]).toBe(seen[0]![0]);
  });

  test("a one-shot invoke runs the validator once per call", async () => {
    const { placed, count } = checkedPlace();
    const tools = new ToolSet({ place: placed });

    await tools.invoke("place", { sym: "X" });
    await tools.invoke("place", { sym: "Y", qty: 2 });

    expect(count.calls).toBe(2);
  });

  test("an async validator is awaited, and a throwing one propagates unchanged", async () => {
    const delayed = handTool(async (value) => {
      await Promise.resolve();
      return { value: { ...(value as object), late: true } };
    });
    expect(await new ToolSet({ x: delayed }).invoke("x", { text: "hi" })).toEqual({ text: "hi", late: true });

    const boom = new Error("boom");
    const throwing = handTool(() => {
      throw boom;
    });
    expect(await rejection(new ToolSet({ x: throwing }).validate("x", { text: "hi" }), Error)).toBe(boom);
  });

  test.each<[string, unknown, string]>([
    ["undefined", undefined, "undefined"],
    ["an object with neither issues nor value", {}, "Object"],
    ["issues that aren't an array", { issues: 5 }, "Object"],
    ["null issues", { issues: null }, "Object"],
  ])("a validator that returns %s is a TypeError", async (_label, result, name) => {
    const tools = new ToolSet({ x: handTool(() => result as never) });

    const error = await rejection(tools.validate("x", { text: "hi" }), TypeError);
    expect(error.message).toBe(`tool 'x' arguments: the validator returned ${name}, not a Standard Schema result`);
  });

  test("an already-aborted signal stops validate before the validator runs", async () => {
    const { placed, count } = checkedPlace();
    const controller = new AbortController();
    const reason = new Error("stopped");
    controller.abort(reason);

    const tools = new ToolSet({ place: placed });
    await expect(tools.validate("place", { sym: "X" }, { signal: controller.signal })).rejects.toBe(reason);
    expect(count.calls).toBe(0);
    // With no signal passed, the one `forRun` bound is used.
    await expect(tools.forRun("r", { signal: controller.signal }).validate("place", { sym: "X" })).rejects.toBe(reason);
    await expect(tools.forRun("r", { signal: controller.signal }).invoke("place", { sym: "X" })).rejects.toBe(reason);
    expect(count.calls).toBe(0);
  });

  test("a stop while the validator runs rejects after it returns", async () => {
    const controller = new AbortController();
    const reason = new Error("stopped");
    const { placed, seen, count } = checkedPlace({ during: () => controller.abort(reason) });

    const tools = new ToolSet({ place: placed });
    await expect(tools.invoke("place", { sym: "X" }, { signal: controller.signal })).rejects.toBe(reason);
    expect(count.calls).toBe(1);
    expect(seen).toEqual([]);
  });

  test("isConcurrencySafe receives the object execute gets", async () => {
    const safe: Checked[] = [];
    const { placed, seen } = checkedPlace({
      isConcurrencySafe: (args) => {
        safe.push(args);
        return true;
      },
    });
    const tools = new ToolSet({ place: placed });
    const call = await tools.validate("place", { sym: "X" });

    expect(tools.isConcurrencySafe(call)).toBe(true);
    await tools.invoke(call);

    expect(safe[0]).toEqual({ sym: "X", qty: 1 });
    expect(seen[0]![0]).toBe(safe[0]!);
  });

  test("invokeTrusted runs the validator too", async () => {
    const { placed, count } = checkedPlace();
    const tools = new ToolSet({ place: placed });

    await rejection(tools.invokeTrusted("place", { sym: "abc" }), ToolCheckError);
    expect(await tools.invokeTrusted("place", { sym: "X" })).toBe("X:1");
    expect(count.calls).toBe(2);
  });

  test("function tool result validates like a function and passes the context", async () => {
    const app = { name: "broker" };
    const { placed, seen } = checkedPlace();
    const tools = new ToolSet({ place: placed }, { context: app }).forRun("r");

    expect(await tools.invoke("place", { sym: "X", qty: 2 }, { node: "n" })).toBe("X:2");

    const [args, ctx] = seen[0]!;
    expect(args).toEqual({ sym: "X", qty: 2 });
    expect(ctx.callId).toBe("r/n");
    expect(ctx.context).toBe(app);
    await rejection(tools.invoke("place", { sym: "X", ctx: "forged" }), RangeError);
    await rejection(tools.invoke("place", { sym: "X", qty: "many" }), TypeCheckError);
  });

  test("function tool without context gets its validated arguments", async () => {
    const add = tool({
      name: "add",
      description: "Add two integers.",
      parameters: z.object({ a: z.number().int(), b: z.number().int().default(4) }),
      execute: (args) => args.a + args.b,
    });

    expect(await new ToolSet({ add }).invoke("add", { a: 3 })).toBe(7);
  });
});

describe("tool() results", () => {
  /** Call a tool `name` with no arguments, whose `execute` returns `result`, declaring `output`. */
  function returning(
    output: StandardSchemaV1 | JsonObject | undefined,
    result: unknown,
    name = "x",
  ): Promise<unknown> {
    const made = tool({
      name,
      description: "",
      parameters: { type: "object", properties: {} },
      output,
      // Each row returns what its check must see, whatever the output type says.
      execute: () => result as never,
    });
    return new ToolSet({ [name]: made }).invoke(name, {});
  }

  /** Return the `ToolCheckError` `promise` rejects with, after checking the TOOL node won't retry it. */
  async function checkFailure(promise: Promise<unknown>): Promise<Error> {
    const error = await rejection(promise, ToolCheckError);
    expect(isToolCheckError(error)).toBe(true);
    return error;
  }

  const OBJECT_SCHEMA: JsonObject = {
    type: "object",
    properties: { filled: { type: "integer" } },
    required: ["filled"],
  };

  test("a raw JSON Schema output checks the result's yian type", async () => {
    const integer: JsonObject = { type: "integer" };

    const fraction = await checkFailure(returning(integer, 2.5, "count"));
    expect(fraction.message).toStartWith("tool 'count' result: ");
    expect(fraction.cause).toBeInstanceOf(TypeCheckError);
    const nan = await checkFailure(returning(integer, NaN, "count"));
    expect(nan.message).toBe("tool 'count' result: NaN is not a yian value");
    expect(nan.cause).toBeInstanceOf(TypeCheckError);
    expect(await returning(integer, 3, "count")).toBe(3);
    expect(await returning(integer, 2n ** 70n, "count")).toBe(2n ** 70n);
  });

  test("a zod output passes yian's open check, then its validator checks and strips", async () => {
    const output = z.object({ filled: z.number() });

    const error = await checkFailure(returning(output, { filled: "x" }, "place"));
    expect(error.message).toBe(
      "tool 'place' result failed its output validator: filled: Invalid input: expected number, received string",
    );
    expect(await returning(output, { filled: 1, extra: "x" }, "place")).toEqual({ filled: 1 });
  });

  test("an open object schema checks only that the result is an object", async () => {
    expect(await returning(OBJECT_SCHEMA, { filled: "x" })).toEqual({ filled: "x" });
    const list = await checkFailure(returning(OBJECT_SCHEMA, []));
    expect(list.message).toBe("tool 'x' result: [] does not match declared type object");
  });

  test("a closed object schema and an array schema check inside, at a path", async () => {
    const closed = await checkFailure(returning({ ...OBJECT_SCHEMA, additionalProperties: false }, { filled: "x" }));
    expect(closed.message).toBe('tool \'x\' result at filled: "x" does not match declared type int');
    expect(closed.cause).toBeInstanceOf(TypeCheckError);
    const items = await checkFailure(returning({ type: "array", items: { type: "integer" } }, [1, 2.5]));
    expect(items.message).toBe("tool 'x' result at [1]: 2.5 does not match declared type int");
  });

  test("a validator's issues on the result fail the call", async () => {
    const error = await checkFailure(returning(z.string().regex(/^ok/), "no"));
    expect(error.message).toStartWith("tool 'x' result failed its output validator: ");
  });

  test("the validator's output passes intake again and is what invoke returns", async () => {
    const dated = await checkFailure(returning(z.string().transform((s) => new Date(s)), "2026-01-01"));
    expect(dated.message).toBe("tool 'x' result: Date is not a yian value");
    expect(dated.cause).toBeInstanceOf(TypeCheckError);
    expect(await returning(z.string().transform((s) => s.trim()), " a ")).toBe("a");
  });

  test("a throw from the output validator is a ToolCheckError, its cause the original", async () => {
    const boom = new Error("boom");
    const output = z.string().transform(() => {
      throw boom;
    });

    const error = await checkFailure(returning(output, "a"));
    expect(error.message).toBe("tool 'x' result: the output validator threw: boom");
    expect(error.cause).toBe(boom);
  });

  test("an output validator that throws a non-Error or returns no result fails as a ToolCheckError", async () => {
    /** Call a tool whose output validator is `validate`. */
    const handReturning = (validate: () => unknown): Promise<unknown> => {
      const made = tool({
        name: "x",
        description: "",
        parameters: { type: "object", properties: {} },
        output: { "~standard": { version: 1, vendor: "hand", validate: validate as never } },
        outputJsonSchema: { type: "string" },
        execute: () => "a",
      });
      return new ToolSet({ x: made }).invoke("x", {});
    };

    const thrown = await checkFailure(
      handReturning(() => {
        throw "bad";
      }),
    );
    expect(thrown.message).toBe("tool 'x' result: the output validator threw: bad");
    expect(thrown.cause).toBe("bad");
    // A thrown value `String` can't convert is named by its type.
    const bare = Object.create(null) as object;
    const opaque = await checkFailure(
      handReturning(() => {
        throw bare;
      }),
    );
    expect(opaque.message).toBe("tool 'x' result: the output validator threw: object");
    expect(opaque.cause).toBe(bare);
    // A thrown Proxy runs no trap, and an `Error` whose message isn't text still gives a message.
    const trapped = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error("trap");
        },
      },
    );
    const proxy = await checkFailure(
      handReturning(() => {
        throw trapped;
      }),
    );
    expect(proxy.message).toBe("tool 'x' result: the output validator threw: Proxy");
    expect(proxy.cause).toBe(trapped);
    const symbolMessage = Object.assign(new Error(), { message: Symbol("s") as unknown as string });
    const symbol = await checkFailure(
      handReturning(() => {
        throw symbolMessage;
      }),
    );
    expect(symbol.message).toBe("tool 'x' result: the output validator threw: Symbol(s)");
    expect(symbol.cause).toBe(symbolMessage);
    const none = await checkFailure(handReturning(() => undefined));
    expect(none.message).toBe("tool 'x' result: the output validator returned undefined, not a Standard Schema result");
  });

  test("an ArkType issue at the root has no path", async () => {
    const made = tool({
      name: "x",
      description: "",
      parameters: { type: "object", properties: {} },
      // A string pattern yian's check doesn't carry, so the validator sees the value.
      output: type(/^ok/),
      execute: () => "s",
    });
    const error = await checkFailure(new ToolSet({ x: made }).invoke("x", {}));
    expect(error.message).toBe('tool \'x\' result failed its output validator: must be matched by ^ok (was "s")');
  });

  test("an untranslatable output schema still runs intake", async () => {
    const nan = await checkFailure(returning({}, NaN));
    expect(nan.message).toBe("tool 'x' result: NaN is not a yian value");
    expect(await returning({}, { a: [1, "b"] })).toEqual({ a: [1, "b"] });
  });

  test("a tool without an output returns its raw result", async () => {
    const date = new Date(0);
    expect(await returning(undefined, date)).toBe(date);
  });
});

describe("Standard Schema libraries", () => {
  /** `place`'s arguments in valibot: a `symbol` of 3 or more characters and an integer `qty` that defaults to 1. */
  const VALIBOT_PLACE = v.object({
    symbol: v.pipe(v.string(), v.minLength(3)),
    qty: v.optional(v.pipe(v.number(), v.integer()), 1),
  });

  /** Build `place` on `parameters`, with `parametersJsonSchema` when given; `execute` returns its arguments. */
  function libraryPlace(parameters: StandardSchemaV1 | JsonObject, parametersJsonSchema?: JsonObject): FunctionTool {
    return tool({
      name: "place",
      description: "Place an order.",
      parameters,
      parametersJsonSchema,
      execute: (args) => args,
    });
  }

  /**
   * Check `placed`: its input types (`symbol` a `str`, `qty` labelled `qtyLabel`) and required
   * `symbol`; a good call reaches `execute` as `good`; yian's check refuses `symbol: 1`; and
   * `symbol: "ab"` fails the validator with `refused`, or, with no validator (`null`), reaches
   * `execute` as given.
   */
  async function expectPlace(
    placed: FunctionTool,
    qtyLabel: string,
    good: Record<string, unknown>,
    refused: string | null,
  ): Promise<void> {
    expect(inputLabels(placed)).toEqual({ symbol: "str", qty: qtyLabel });
    expect(toolTypes(placed).required).toEqual(new Set(["symbol"]));
    const tools = new ToolSet({ place: placed });
    expect(await tools.invoke(await tools.validate("place", { symbol: "abc" }))).toStrictEqual(good);
    // yian's message, not the validator's: its check refused the value before the validator ran.
    const wrong = await rejection(tools.invoke("place", { symbol: 1 }), TypeCheckError);
    expect(wrong.message).toBe("tool 'place' argument 'symbol': 1 does not match declared type str");
    if (refused === null) {
      expect(await tools.invoke("place", { symbol: "ab" })).toStrictEqual({ symbol: "ab" });
      return;
    }
    const error = await rejection(tools.invoke("place", { symbol: "ab" }), ToolCheckError);
    expect(error.message).toBe(`tool 'place' arguments failed its validator: symbol: ${refused}`);
  }

  test("zod 4", async () => {
    const parameters = z.object({ symbol: z.string().refine((s) => s.length > 2), qty: z.number().int().default(1) });

    await expectPlace(
      libraryPlace(parameters),
      "int(-9007199254740991..9007199254740991)",
      { symbol: "abc", qty: 1 },
      "Invalid input",
    );
  });

  test("valibot with parametersJsonSchema", async () => {
    const placed = libraryPlace(VALIBOT_PLACE, toJsonSchema(VALIBOT_PLACE) as JsonObject);

    expect(placed.parametersJsonSchema.$schema).toBe("http://json-schema.org/draft-07/schema#");
    await expectPlace(placed, "int", { symbol: "abc", qty: 1 }, "Invalid length: Expected >=3 but received 2");
  });

  test("valibot through its Standard JSON Schema interface", async () => {
    const placed = libraryPlace(toStandardJsonSchema(VALIBOT_PLACE));

    expect(placed.parametersJsonSchema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    await expectPlace(placed, "int", { symbol: "abc", qty: 1 }, "Invalid length: Expected >=3 but received 2");
  });

  test("ArkType", async () => {
    const placed = libraryPlace(type({ symbol: "string > 2", qty: "number.integer = 1" }));

    await expectPlace(placed, "int", { symbol: "abc", qty: 1 }, "symbol must be at least length 3 (was 2)");
  });

  test("raw JSON Schema", async () => {
    const placed = libraryPlace({
      type: "object",
      properties: { symbol: { type: "string" }, qty: { type: "integer", default: 1 } },
      required: ["symbol"],
    });

    expect(placed.parametersValidator).toBeNull();
    await expectPlace(placed, "int", { symbol: "abc" }, null);
  });
});

/** The package root. */
const ROOT = resolve(import.meta.dirname, "../..");
const BUILT = join(ROOT, "dist/src/tools/index.js");

const NODE = testNode(BUILT);

test.skipIf(!NODE)(
  "the built tools code runs on Node beside a second copy of its leaves, and a zod tool() there",
  () => {
    const url = (file: string) => JSON.stringify(pathToFileURL(join(ROOT, file)).href);
    // Node keys modules by full URL, so a query loads a second instance of that module. Copying
    // `index.js` would re-run only `index.js` and share its leaves, so the leaves are copied.
    const script = `
      import assert from "node:assert/strict";

      const tools = await import(${url("dist/src/tools/index.js")});
      const copyErrors = await import(${url("dist/src/tools/errors.js")} + "?copy=2");
      const copyTools = await import(${url("dist/src/tools/function_tools.js")} + "?copy=2");

      const schema = { type: "object", properties: { n: { type: "integer" } }, required: ["n"] };
      const count = new tools.FunctionTool({
        name: "count",
        description: "Count.",
        parametersJsonSchema: schema,
        execute: (args) => args.n,
      });
      const set = new tools.ToolSet({ count });
      assert.equal(await set.invoke("count", { n: 3 }), 3);
      assert.equal(await set.invoke("count", { n: 3n }), 3);
      assert.equal(await set.invoke("count", { n: 2n ** 70n }), 2n ** 70n);
      await assert.rejects(set.invoke("count", { n: 2.5 }), { name: "TypeCheckError" });

      assert.notEqual(copyErrors.PermanentToolError, tools.PermanentToolError);
      assert.notEqual(copyTools.FunctionTool, tools.FunctionTool);
      const permanent = new copyErrors.PermanentToolError("no");
      assert.ok(!(permanent instanceof tools.PermanentToolError));
      assert.ok(tools.isPermanentToolError(permanent));
      const reported = new copyErrors.ReportedToolError("x", { permanent: true });
      assert.deepEqual(tools.toolErrorKinds(reported), ["reported", "permanent"]);

      const echo = new copyTools.FunctionTool({
        name: "echo",
        description: "Echo.",
        parametersJsonSchema: { type: "object", properties: { text: { type: "string" } } },
        execute: (args, ctx) => args.text + " from " + ctx.toolName,
      });
      assert.ok(!(echo instanceof tools.FunctionTool));
      assert.equal(await new tools.ToolSet({ echo }).invoke("echo", { text: "hi" }), "hi from echo");

      const { z } = await import("zod");
      const place = tools.tool({
        name: "place",
        description: "Place an order.",
        parameters: z.object({ symbol: z.string().refine((s) => s.length > 2), qty: z.number().int().default(1) }),
        execute: (args) => args,
      });
      const placeSet = new tools.ToolSet({ place });
      const call = await placeSet.validate("place", { symbol: "abc" });
      assert.deepEqual(await placeSet.invoke(call), { symbol: "abc", qty: 1 });
      await assert.rejects(placeSet.invoke("place", { symbol: "ab" }), { name: "ToolCheckError" });
      console.log("ok");
    `;
    // From the package root, so the script's bare "zod" import resolves from its `node_modules`.
    const output = execFileSync(NODE!, ["--input-type=module", "-e", script], { cwd: ROOT, encoding: "utf8" });
    expect(output).toBe("ok\n");
  },
  30_000,
);
