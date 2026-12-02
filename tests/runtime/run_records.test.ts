/**
 * Run records and their canonical wire codec: record construction and freezing, the seed and
 * typed-value helpers, envelope and payload decoding, and replay of live log lines through the run state.
 */

import { expect, test } from "bun:test";

import { Failure, OriginRef } from "../../src/diagnostics.ts";
import {
  canonicalSeed,
  canonicalTyped,
  decodeRecord,
  encodeRecord,
  InboxClosedRecord,
  InboxWithdrawnRecord,
  InterruptedRecord,
  MemoryRunLog,
  NodeExpandedRecord,
  NodeFailedRecord,
  NodeRoutedRecord,
  NodeStartedRecord,
  NodeStepRecord,
  NodeSucceededRecord,
  NodeWaitingRecord,
  NodeWokenRecord,
  PoolCommitRecord,
  RecordEnvelope,
  RUN_RECORD_TYPES,
  BackgroundAttachedRecord,
  BackgroundCancelledRecord,
  BackgroundSettledRecord,
  RunCancelledRecord,
  RunFailedRecord,
  RUN_STOP_REASONS,
  type RunLog,
  RunLogSchemaError,
  type RunRecord,
  RunResumedRecord,
  type RunStartedFields,
  RunStartedRecord,
  RunStoppedRecord,
  RunWaitingRecord,
  SCHEMA_VERSION,
} from "../../src/runtime/log.ts";
import * as runLog from "../../src/runtime/log.ts";
import {
  commitInitialPool,
  commitPrepared,
  PreparedTransition,
  prepareRecord,
  prepareRunStarted,
  replayRecords,
  requireUnchangedRecord,
  RunState,
} from "../../src/runtime/state.ts";
import {
  FileRef,
  TypeCheckError,
  TypedValue,
  type Value,
  ValueKind,
} from "../../src/typesys/index.ts";
import { JSONDecodeError, type JsonObject, logJson, parseJson } from "../../src/typesys/json.ts";
import { flow, fragmentBuilder, pool, startData, stateSnapshot, untimed } from "../helpers/run_state_fixtures.ts";
import { thrownClass } from "../helpers/own_errors.ts";

/** Assert `fn` throws a `TypeCheckError` with exactly `message` at `path`. */
function expectTypeCheck(fn: () => unknown, message: string, path: readonly (string | number)[]): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(TypeCheckError);
  expect((caught as TypeCheckError).message).toBe(message);
  expect((caught as TypeCheckError).path).toEqual(path);
}

/** Assert `fn` throws an error of exactly class `cls` with exactly `message`, and return it. */
function expectError(fn: () => unknown, cls: new (...args: never[]) => Error, message: string): Error {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect((caught as Error | undefined)?.constructor).toBe(thrownClass(cls));
  expect((caught as Error).message).toBe(message);
  return caught as Error;
}

const TOPOLOGY_DIGEST = "b".repeat(64);

test("a typed object output rejects a non-JSON member", () => {
  expectTypeCheck(
    () => canonicalTyped({ items: [1n, 2n], nested: { at: new Date(Date.UTC(2026, 7, 13)) } }, ValueKind.OBJECT),
    "Date is not a yian value",
    ["nested", "at"],
  );
});

test("a typed object output records a nested file as its mapping", () => {
  const file = new FileRef({ uri: "s3://bucket/report" });

  const [wire, decoded] = canonicalTyped({ items: [1n, 2n], nested: { at: file } }, ValueKind.OBJECT);

  const mapping = { uri: "s3://bucket/report", mime: null, name: null };
  expect(wire).toEqual({ kind: "object", value: { items: [1n, 2n], nested: { at: mapping } } });
  expect(decoded.toObject()).toEqual(wire.value);
});

test("a recorded object past the nesting limit still replays", () => {
  let value: Value = "leaf";
  for (let i = 0; i < 150; i++) value = { a: value };
  const recorded = TypedValue.fromWire({ kind: "object", value });

  const [wire, decoded] = canonicalTyped(recorded, ValueKind.OBJECT);

  expect(wire).toEqual({ kind: "object", value });
  expect(decoded).toEqual(recorded);
});

test("a seed canonicalizes a file ref", () => {
  const seed = { carried: [{ day: "2026-08-13" }, 3n], file: new FileRef({ uri: "memory://answer" }) };

  const [wire, decoded] = canonicalSeed(seed);

  expect(wire).toEqual({
    carried: [{ day: "2026-08-13" }, 3n],
    file: { mime: null, name: null, uri: "memory://answer" },
  });
  expect(Object.keys((wire as Record<string, Record<string, unknown>>)["file"]!)).toEqual(["mime", "name", "uri"]);
  expect(decoded).toEqual(wire);
  expect(canonicalSeed(decoded)[0]).toEqual(wire);
});

test("a seed keeps supported values and independent canonical copies", () => {
  const value = { files: [new FileRef({ uri: "memory://answer" })], count: 4n, ratio: 0.5 };
  const [wire, decoded] = canonicalSeed(value);
  type Seed = { files: { uri: string }[]; count: unknown };
  expect(wire).toEqual(decoded);
  expect(typeof (decoded as Seed).count).toBe("bigint");
  (decoded as Seed).files[0]!.uri = "changed";
  expect((wire as Seed).files[0]!.uri).toBe("memory://answer");
  expect(value.files[0]!.uri).toBe("memory://answer");
});

test("a seed keeps an infinite float", () => {
  const [wire, decoded] = canonicalSeed({ high: Infinity, low: [-Infinity] });
  expect(wire).toEqual({ high: Infinity, low: [-Infinity] });
  expect(decoded).toEqual(wire);
});

test.each<[string, () => unknown, (string | number)[]]>([
  ["raw", () => canonicalSeed(NaN), []],
  ["dict", () => canonicalSeed({ nested: [NaN] }), ["nested", 0]],
  ["typed", () => canonicalTyped(new TypedValue(ValueKind.OBJECT, { nested: NaN }), null), ["nested"]],
])("a seed rejects NaN: %s", (_name, fn, path) => {
  expectTypeCheck(fn, "NaN is not a yian value", path);
});

test("a typed output rejects NaN at its field path", () => {
  expectTypeCheck(() => canonicalTyped({ a: [1.5, NaN] }, null), "NaN is not a yian value", ["a", 1]);
});

test("the canonical helpers reject unordered containers", () => {
  expectTypeCheck(() => canonicalSeed({ values: new Set(["alpha", "beta"]) }), "Set is not a yian value", [
    "values",
  ]);
  expectTypeCheck(
    () => canonicalTyped({ values: new Set(["alpha", "beta"]) }, ValueKind.OBJECT),
    "Set is not a yian value",
    ["values"],
  );
});

test("the canonical helpers reject cyclic node data", () => {
  const cyclic: unknown[] = [];
  cyclic.push(cyclic);

  expectTypeCheck(() => canonicalSeed(cyclic), "value contains itself", [0]);
  expectTypeCheck(() => canonicalTyped(cyclic, null), "value contains itself", [0]);
});

/** A minimal structural implementation that pins the `RunLog` interface. */
class ProtocolLog {
  readonly runId = "run-protocol";
  readonly path: string | null = null;
  nextSequence = 0;
  closeCount = 0;
  #records: RecordEnvelope[] = [];
  #closed = false;

  [Symbol.iterator](): Iterator<RecordEnvelope> {
    return this.#records[Symbol.iterator]();
  }

  records(): readonly RecordEnvelope[] {
    return Object.freeze([...this.#records]);
  }

  append(record: RunRecord): RecordEnvelope {
    const envelope = new RecordEnvelope(SCHEMA_VERSION, this.runId, this.nextSequence, record);
    this.#records.push(envelope);
    this.nextSequence += 1;
    return envelope;
  }

  close(): void {
    if (!this.#closed) {
      this.#closed = true;
      this.closeCount += 1;
    }
  }

  [Symbol.dispose](): void {
    this.close();
  }
}

test("the run log protocol pins iteration, append, close and context management", () => {
  const log = new ProtocolLog();
  {
    const entered: RunLog = log;
    try {
      expect(entered).toBe(log);
      const envelope = log.append(new NodeStartedRecord("work"));
      expect(envelope.seq).toBe(0);
      expect([...log]).toEqual([envelope]);
      expect(log.nextSequence).toBe(1);
    } finally {
      entered[Symbol.dispose]();
    }
  }

  log.close();
  expect(log.closeCount).toBe(1);
});

const FAILURE = new Failure({ code: "node.execute", message: "boom", nodeId: "work" });

/** Return a run-start record with one agent's LLM config and `fields` over it. */
function runStarted(fields: Partial<RunStartedFields> = {}): RunStartedRecord {
  return new RunStartedRecord({
    flowFingerprint: "a".repeat(64),
    startWiringOverride: {},
    effectiveLlmByStaticPath: { agent: { model: "gpt-test" } },
    numWorkers: 0,
    defaults: { MAX_TOTAL_NODES: 5000n },
    ...fields,
  });
}

test.each<[string, () => unknown]>([
  ["run resumed", () => ((new RunResumedRecord(["a"], 1) as { numWorkers: number }).numWorkers = 2)],
  ["run stopped", () => ((new RunStoppedRecord("signal", "stop", []) as { reason: string }).reason = "callback")],
  ["node started", () => ((new NodeStartedRecord("work") as { nodeId: string }).nodeId = "changed")],
  ["node step", () => ((new NodeStepRecord("a", 1, { kind: "test" }) as { nodeId: string }).nodeId = "b")],
  ["node succeeded", () => ((new NodeSucceededRecord("a", 1) as { commit: number }).commit = 2)],
  ["pool commit", () => ((new PoolCommitRecord("a", "a", { kind: "int", value: 1n }) as { key: string }).key = "b")],
  ["node routed", () => ((new NodeRoutedRecord("a", "next") as { handle: string }).handle = "other")],
  [
    "node expanded",
    () => ((new NodeExpandedRecord("grow", [], TOPOLOGY_DIGEST) as { spawnerId: string }).spawnerId = "other"),
  ],
  ["node failed", () => ((new NodeFailedRecord(FAILURE) as { failure: unknown }).failure = null)],
  [
    "the envelope",
    () => ((new RecordEnvelope(SCHEMA_VERSION, "run", 0, new NodeStartedRecord("work")) as { seq: number }).seq = 1),
  ],
  ["run resumed retry ids", () => (new RunResumedRecord(["a"], 1).retryNodeIds as string[]).push("b")],
  ["run resumed closed calls", () => (new RunResumedRecord(["a"], 1, ["c"]).closedCalls as string[]).push("d")],
  ["run stopped node ids", () => (new RunStoppedRecord("signal", "stop", ["a"]).nodeIds as string[]).push("b")],
  ["a nested step value", () => ((new NodeStepRecord("a", 1, { kind: "test", n: { m: 1n } }).step["n"] as { m: unknown }).m = 2n)],
  [
    "a committed value",
    () => ((new PoolCommitRecord("a", "a", { kind: "int", value: 1n }).value as { value: unknown }).value = 2n),
  ],
  ["prune ids", () => (new NodeExpandedRecord("grow", ["a"], TOPOLOGY_DIGEST).pruneIds as string[]).push("b")],
  ["a failure", () => ((new NodeFailedRecord(FAILURE).failure as { message: string }).message = "changed")],
  ["run started", () => ((runStarted() as { numWorkers: number }).numWorkers = 2)],
  [
    "a nested start wiring override",
    () => ((runStarted({ startWiringOverride: { a: [1n] } }).startWiringOverride["a"] as unknown[]).push(2n)),
  ],
  [
    "a nested LLM config",
    () => ((runStarted().effectiveLlmByStaticPath["agent"] as { model: string }).model = "other"),
  ],
  ["run-started defaults", () => ((runStarted().defaults as Record<string, bigint>)["MAX_TOTAL_NODES"] = 1n)],
  [
    "a nested call-time LLM config",
    () =>
      ((runStarted({ callTimeLlm: { selection: {}, agents: { chat: {} } } }).callTimeLlm!["agents"] as {
        chat: unknown;
      }).chat = null),
  ],
])("records and envelopes are frozen: %s", (_name, assign) => {
  expect(assign).toThrow(TypeError);
});

test("the envelope names its record's wire kind", () => {
  expect(new RecordEnvelope(SCHEMA_VERSION, "run", 0, new NodeStartedRecord("work")).kind).toBe("node_started");
});

test("RUN_RECORD_TYPES holds every record class", () => {
  expect(RUN_RECORD_TYPES).toEqual([
    RunStartedRecord,
    RunResumedRecord,
    RunStoppedRecord,
    NodeWaitingRecord,
    NodeWokenRecord,
    RunWaitingRecord,
    InboxClosedRecord,
    InboxWithdrawnRecord,
    InterruptedRecord,
    BackgroundSettledRecord,
    BackgroundCancelledRecord,
    BackgroundAttachedRecord,
    RunCancelledRecord,
    RunFailedRecord,
    NodeStartedRecord,
    NodeStepRecord,
    PoolCommitRecord,
    NodeSucceededRecord,
    NodeRoutedRecord,
    NodeExpandedRecord,
    NodeFailedRecord,
  ]);
  expect(Object.isFrozen(RUN_RECORD_TYPES)).toBe(true);
});

test("records hold frozen copies of their values", () => {
  const terminal = new Failure({ code: "graph.terminal_unreachable", message: "", nodeId: "a" });
  const wire = { kind: "object", value: { b: [1n], a: { file: { uri: "s3://x", mime: null, name: null } } } };

  const committed = new PoolCommitRecord("a", "a", wire as never);
  const routed = new NodeRoutedRecord("a", "next", { terminalFailure: terminal });
  const failed = new NodeFailedRecord(FAILURE);
  wire.value.b.push(2n);

  expect(committed.value).toEqual({ kind: "object", value: { a: { file: wire.value.a.file }, b: [1n] } });
  expect(Object.keys(committed.value!.value as object)).toEqual(["a", "b"]);
  expect(routed.terminalFailure).toEqual(terminal);
  expect(routed.terminalFailure).not.toBe(terminal);
  expect(Object.isFrozen(routed.terminalFailure)).toBe(true);
  expect(failed.failure).toEqual(FAILURE);
  expect(failed.failure).not.toBe(FAILURE);
  expect(Object.isFrozen(failed.failure)).toBe(true);
});

test.each<[string, Readonly<{ kind: string; value: unknown }>, string]>([
  ["an int", { kind: "int", value: 2n }, '"kind":"int","node_id":"a","value":2'],
  ["a float", { kind: "float", value: 2 }, '"kind":"float","node_id":"a","value":2.0'],
  ["an int above 2^53", { kind: "int", value: 2n ** 60n }, `"kind":"int","node_id":"a","value":${2n ** 60n}`],
])("a pool commit encodes flat and decodes back equal: %s", (_name, wire, text) => {
  const record = new PoolCommitRecord("a", "a", wire as never);
  const envelope = new RecordEnvelope(SCHEMA_VERSION, "run", 1, record);
  const encoded = encodeRecord(envelope);
  expect(encoded).toContain(`"payload":{"key":"a",${text}}`);
  const decoded = decodeRecord(encoded);
  expect(decoded).toEqual(envelope);
  expect((decoded.record as PoolCommitRecord).value).toEqual(wire as never);
});

test("a derived pool commit holds from and no value: an object with sorted keys that decodes back to a map", () => {
  const from = new Map([
    ["b", 7],
    ["a", 4],
    ["system.now", 1],
  ]);
  const record = new PoolCommitRecord("e", "e", null, { from });
  expect([...record.from!]).toEqual([
    ["a", 4],
    ["b", 7],
    ["system.now", 1],
  ]);
  expect(record.value).toBeNull();
  expect(Object.isFrozen(record.from)).toBe(true);
  from.set("c", 9);
  expect(record.from!.has("c")).toBe(false);
  const envelope = new RecordEnvelope(SCHEMA_VERSION, "run", 8, record);
  const encoded = encodeRecord(envelope);
  expect(encoded).toContain('"payload":{"from":{"a":4,"b":7,"system.now":1},"key":"e","node_id":"e"}');
  const decoded = decodeRecord(encoded);
  expect(decoded).toEqual(envelope);
  expect([...(decoded.record as PoolCommitRecord).from!]).toEqual([...record.from!]);
  expect(new PoolCommitRecord("e", "e", { kind: "int", value: 2n }).from).toBeNull();
  expect(new PoolCommitRecord("e", "e", null, { from: new Map() }).from!.size).toBe(0);
  for (const [value, both] of [
    [{ kind: "int", value: 2n }, new Map()],
    [null, null],
  ] as const) {
    expectError(
      () => new PoolCommitRecord("e", "e", value as never, { from: both }),
      RangeError,
      "a pool_commit holds exactly one of value, from, take and steps",
    );
  }
});

test.each<[string, unknown, new (...args: never[]) => Error, string]>([
  ["a seq that isn't a positive integer", new Map([["a", 0]]), RangeError, "from seq of 'a' must be a positive integer"],
  ["an empty name", new Map([["", 3]]), RangeError, "from names must be non-empty"],
  ["a plain object", { a: 3 }, TypeError, "from must be a Map or null"],
])("a pool commit refuses a from with %s", (_name, from, cls, message) => {
  expectError(() => new PoolCommitRecord("e", "e", null, { from: from as never }), cls, message);
});

test("a node success names its commit and holds no value", () => {
  const envelope = new RecordEnvelope(SCHEMA_VERSION, "run", 6, new NodeSucceededRecord("a", 5));
  expect(envelope.payload).toEqual({ node_id: "a", commit: 5n, messages: null });
  for (const commit of [0, -1, 1.5, Number.NaN, 2 ** 53, "5"]) {
    expectError(() => new NodeSucceededRecord("a", commit as never), RangeError, "commit must be a positive integer");
  }
});

test.each<[string, string, string]>([
  ["node_succeeded", "value", '{"kind":"int","value":1}'],
  ["node_succeeded", "commit_target", '"a"'],
])("decode rejects a %s payload holding the retired %s", (kind, field, json) => {
  const line =
    `{"at":"2026-01-01T00:00:00.000Z","kind":"${kind}","payload":{"commit":5,` +
    `"messages":null,"node_id":"a","${field}":${json}},"run_id":"run","schema":${SCHEMA_VERSION},"seq":6}`;
  expectError(() => decodeRecord(line), RangeError, `invalid ${kind} payload fields; missing=[], extra=["${field}"]`);
});

test("record constructors validate programmatically constructed values", () => {
  expectError(() => new NodeStartedRecord(3 as never), TypeError, "node_id must be a non-empty string");
  expectError(() => new NodeFailedRecord({} as never), TypeError, "NodeFailedRecord failure must be a Failure");
});

test.each<[string, () => unknown, new (...args: never[]) => Error, string]>([
  [
    "a failure without a node id",
    () => new NodeFailedRecord(new Failure({ code: "node.execute", message: "", nodeId: null })),
    RangeError,
    "NodeFailedRecord failure node_id must be a non-empty string",
  ],
  [
    "a terminal failure without a node id",
    () =>
      new NodeRoutedRecord("a", "next", {
        terminalFailure: new Failure({ code: "graph.terminal_unreachable", message: "", nodeId: "" }),
      }),
    RangeError,
    "NodeRoutedRecord failure node_id must be a non-empty string",
  ],
  ["negative workers", () => new RunResumedRecord([], -1), RangeError, "num_workers must be non-negative"],
  ["fractional workers", () => new RunResumedRecord([], 1.5), TypeError, "num_workers must be an integer"],
  ["bigint workers", () => new RunResumedRecord([], 1n as never), TypeError, "num_workers must be an integer"],
  ["boolean workers", () => new RunResumedRecord([], true as never), TypeError, "num_workers must be an integer"],
  [
    "a non-boolean gated resume",
    () => new RunResumedRecord([], 0, [], { gated: 1 as never }),
    TypeError,
    "RunResumed gated must be a boolean",
  ],
  ["a non-boolean gated start", () => runStarted({ gated: "yes" as never }), TypeError, "RunStarted gated must be a boolean"],
  [
    "a non-text digest",
    () => new NodeExpandedRecord("grow", [], 3 as never),
    TypeError,
    "topology_digest must be a string",
  ],
  [
    "a digest that isn't 64 lowercase hex digits",
    () => new NodeExpandedRecord("grow", [], "B".repeat(64)),
    RangeError,
    "topology_digest must be 64 lowercase hex digits",
  ],
  [
    "an empty commit key",
    () => new PoolCommitRecord("a", "", { kind: "int", value: 1n }),
    RangeError,
    "key must be a non-empty string",
  ],
  ["an empty handle", () => new NodeRoutedRecord("a", ""), RangeError, "handle must be a non-empty string"],
  [
    "an empty spawner id",
    () => new NodeExpandedRecord("", [], TOPOLOGY_DIGEST),
    RangeError,
    "spawner_id must be a non-empty string",
  ],
  [
    "a bad typed-value wire",
    () => new PoolCommitRecord("a", "a", { kind: "int", value: "1" }),
    RangeError,
    'invalid int typed value: expected a bigint, got "1"',
  ],
  [
    "a negative envelope seq",
    () => new RecordEnvelope(SCHEMA_VERSION, "run", -1, new NodeStartedRecord("work")),
    RangeError,
    "run-record envelope seq must be a non-negative integer",
  ],
  [
    "a fractional envelope seq",
    () => new RecordEnvelope(SCHEMA_VERSION, "run", 1.5, new NodeStartedRecord("work")),
    RangeError,
    "run-record envelope seq must be a non-negative integer",
  ],
  ["a non-text stop reason", () => new RunStoppedRecord(3 as never, "stop", []), TypeError, "reason must be a string"],
  [
    "a non-text flow fingerprint",
    () => runStarted({ flowFingerprint: 3 as never }),
    TypeError,
    "flow_fingerprint must be a string",
  ],
  [
    "a flow fingerprint that isn't 64 lowercase hex digits",
    () => runStarted({ flowFingerprint: "A".repeat(64) }),
    RangeError,
    "flow_fingerprint must be 64 lowercase hex digits",
  ],
  ["negative run-start workers", () => runStarted({ numWorkers: -1 }), RangeError, "num_workers must be non-negative"],
  [
    "bigint run-start workers",
    () => runStarted({ numWorkers: 1n as never }),
    TypeError,
    "num_workers must be an integer",
  ],
  [
    "a NaN in the start wiring override",
    () => runStarted({ startWiringOverride: { x: [NaN] } }),
    TypeCheckError,
    "NaN is not a yian value",
  ],
  [
    "a start wiring override that isn't an object",
    () => runStarted({ startWiringOverride: [] as never }),
    TypeError,
    "start_wiring_override must be a mapping",
  ],
  [
    "an agent configuration that isn't an object",
    () => runStarted({ effectiveLlmByStaticPath: "openai" as never }),
    TypeError,
    "effective_llm_by_static_path must be a mapping",
  ],
  [
    "one agent's configuration that isn't an object",
    () => runStarted({ effectiveLlmByStaticPath: { agent: ["openai"] as never } }),
    TypeError,
    "effective_llm_by_static_path value for 'agent' must be a mapping",
  ],
])("record constructors refuse %s", (_name, fn, cls, message) => {
  expectError(fn, cls, message);
});

test.each<[string, () => unknown, string]>([
  ["text retry ids", () => new RunResumedRecord("ab" as never, 1), "retry_node_ids must be an array of strings"],
  [
    "a non-text retry id",
    () => new RunResumedRecord(["a", 2] as never, 1),
    "retry_node_ids must contain only non-empty strings",
  ],
  ["an empty retry id", () => new RunResumedRecord([""], 1), "retry_node_ids must contain only non-empty strings"],
  ["a repeated retry id", () => new RunResumedRecord(["a", "a"], 1), "retry_node_ids must contain unique IDs"],
  ["a repeated closed call", () => new RunResumedRecord(["a"], 1, ["c", "c"]), "closed_calls must contain unique IDs"],
  ["an empty closed call", () => new RunResumedRecord(["a"], 1, [""]), "closed_calls must contain only non-empty strings"],
  [
    "text prune ids",
    () => new NodeExpandedRecord("grow", "ab" as never, TOPOLOGY_DIGEST),
    "prune_ids must be an array of strings",
  ],
  [
    "a non-text prune id",
    () => new NodeExpandedRecord("grow", ["a", 2] as never, TOPOLOGY_DIGEST),
    "prune_ids must contain only non-empty strings",
  ],
  [
    "an empty prune id",
    () => new NodeExpandedRecord("grow", [""], TOPOLOGY_DIGEST),
    "prune_ids must contain only non-empty strings",
  ],
  [
    "a repeated prune id",
    () => new NodeExpandedRecord("grow", ["a", "a"], TOPOLOGY_DIGEST),
    "prune_ids must contain unique IDs",
  ],
  [
    "unsorted prune ids",
    () => new NodeExpandedRecord("grow", ["b", "a"], TOPOLOGY_DIGEST),
    "prune_ids must be sorted",
  ],
])("record constructors reject invalid id arrays: %s", (_name, fn, message) => {
  expectError(fn, RangeError, message);
});

/** The retired TS schemas, 10 up to this one, which a log names instead of reporting as unknown. */
const RETIRED_SCHEMAS = Array.from({ length: SCHEMA_VERSION - 10 }, (_, index) => 10 + index);
/** The error text for the retired TS schema `schema`. */
const retired = (schema: number) => `run log schema ${schema} predates schema ${SCHEMA_VERSION} and is not supported`;

test.each<[string, unknown, string]>([
  ["7", 7, "unsupported run-record schema: 7"],
  ["8", 8, "unsupported run-record schema: 8"],
  ["9", 9, "unsupported run-record schema: 9"],
  ...RETIRED_SCHEMAS.map((schema): [string, unknown, string] => [String(schema), schema, retired(schema)]),
  [String(SCHEMA_VERSION + 1), SCHEMA_VERSION + 1, `unsupported run-record schema: ${SCHEMA_VERSION + 1}`],
  ["true", true, "unsupported run-record schema: true"],
  ["30n", 30n, "unsupported run-record schema: 30n"],
])("the envelope refuses schema %s", (_name, schema, message) => {
  expectError(() => new RecordEnvelope(schema as never, "run", 0, new NodeStartedRecord("work")), RunLogSchemaError, message);
});

test("the envelope checks its schema before any other field", () => {
  expectError(
    () => new RecordEnvelope(9, "", -1, {} as never),
    RunLogSchemaError,
    "unsupported run-record schema: 9",
  );
});

test.each<[string, string, string]>([
  ["empty", "", "run log run_id must be a non-empty string"],
  ["a lone surrogate", "run-\ud800", "Unicode surrogate is not valid canonical JSON"],
])("the envelope refuses a run id: %s", (_name, runId, message) => {
  expectError(() => new RecordEnvelope(SCHEMA_VERSION, runId, 0, new NodeStartedRecord("work")), RangeError, message);
});

test("the envelope refuses an unsupported record", () => {
  expectError(
    () => new RecordEnvelope(SCHEMA_VERSION, "run", 0, {} as never),
    TypeError,
    "unsupported run record: Object",
  );
});

test("the encoder refuses a record of a class that isn't a run-record kind", () => {
  // The constructor refuses such a record, so the envelope is forged to reach the encoder.
  class StrayRecord {}
  const forged = Object.create(RecordEnvelope.prototype, { record: { value: new StrayRecord() } }) as RecordEnvelope;
  expectError(() => forged.payload, TypeError, "unsupported run record: StrayRecord");
});

test("a run-stopped record keeps its reason, message and in-flight node ids", () => {
  const record = new RunStoppedRecord("callback", "the host callback threw", ["b", "a"]);
  expect(RUN_STOP_REASONS).toEqual(["signal", "callback"]);
  expect([record.reason, record.message, record.nodeIds]).toEqual(["callback", "the host callback threw", ["b", "a"]]);
  expect(new RunStoppedRecord("signal", "", []).nodeIds).toEqual([]);
  expect(new RecordEnvelope(SCHEMA_VERSION, "run", 3, record).kind).toBe("run_stopped");
});

test.each<[string, () => unknown, new (...args: never[]) => Error, string]>([
  [
    "an unknown reason",
    () => new RunStoppedRecord("timeout" as never, "stop", []),
    RangeError,
    `reason must be one of ["signal","callback"], got 'timeout'`,
  ],
  [
    "an empty node id",
    () => new RunStoppedRecord("signal", "stop", [""]),
    RangeError,
    "node_ids must contain only non-empty strings",
  ],
  [
    "a repeated node id",
    () => new RunStoppedRecord("signal", "stop", ["a", "a"]),
    RangeError,
    "node_ids must contain unique IDs",
  ],
  ["a non-text message", () => new RunStoppedRecord("signal", 3 as never, []), TypeError, "message must be a string"],
])("a run-stopped record refuses %s", (_name, fn, cls, message) => {
  expectError(fn, cls, message);
});

/** The run-start record of the round trips: a one-entry pool, a wiring override and one agent. */
function roundTripRunStarted(): RunStartedRecord {
  return new RunStartedRecord({
    flowFingerprint: "a".repeat(64),
    startWiringOverride: { name: "Ada" },
    effectiveLlmByStaticPath: { agent: { provider: "openai", model: "gpt-test" } },
    numWorkers: 2,
  });
}

/**
 * A run-start record holding the flow files, skills, tool specs and groups, tool modules, version
 * and parent.
 */
function sourcedRunStarted(): RunStartedRecord {
  return new RunStartedRecord({
    flowFingerprint: "a".repeat(64),
    startWiringOverride: {},
    effectiveLlmByStaticPath: {},
    numWorkers: 0,
    flow: {
      root: "flow.yaml",
      dir: "/x",
      codeRoot: "/x/code",
      files: {
        "flow.yaml": { text: "id: a\n", refs: { "lib/b": "lib/b.yaml" } },
        "lib/b.yaml": { text: "id: b\n", refs: {} },
      },
    },
    skills: { s: { description: "d", instructions: "i" } },
    tools: { t: { name: "t", description: "d", parameters: { type: "object" }, resumable: true, background: null } },
    toolGroups: { g: ["t"] },
    // A list, so an integer-like name keeps its place.
    toolModules: {
      "tools/crm.ts": [
        { name: "b", description: "d", parameters: { type: "object" }, resumable: false, background: null },
        { name: "1", description: "d", parameters: { type: "object" }, resumable: true, background: null },
      ],
    },
    yianVersion: "0.0.0",
  });
}

const ROUND_TRIP_RECORDS: [string, RunRecord][] = [
  ["RunStartedRecord", roundTripRunStarted()],
  ["RunStartedRecord with its sources", sourcedRunStarted()],
  ["RunStartedRecord of a gated run", runStarted({ gated: true })],
  ["RunResumedRecord", new RunResumedRecord(["slow", "later"], 4)],
  ["RunResumedRecord closing calls", new RunResumedRecord(["slow"], 4, ["run/slow/1/0", "run/slow/1/1"])],
  ["RunResumedRecord of a gated run", new RunResumedRecord(["slow"], 4, [], { gated: true })],
  ["RunStoppedRecord", new RunStoppedRecord("callback", "the host callback threw", ["b", "a"])],
  [
    "NodeWaitingRecord",
    new NodeWaitingRecord("heard", ["run/heard/1"], {
      waits: [{ callId: "run/heard/1", tool: "take", inbox: "msgs", mode: "all", deadline: "2026-10-24T09:00:00.000Z" }],
    }),
  ],
  ["NodeWokenRecord", new NodeWokenRecord("heard", ["run/heard/1"])],
  ["RunWaitingRecord", new RunWaitingRecord(["heard", "ask"])],
  ["InboxClosedRecord", new InboxClosedRecord("msgs")],
  ["InboxWithdrawnRecord", new InboxWithdrawnRecord("msgs", [3])],
  ["InterruptedRecord", new InterruptedRecord("owner", ["reply", "side"])],
  ["BackgroundSettledRecord", new BackgroundSettledRecord({ handle: "r/chat/1/0", outcome: "done", delivered: "held", result: "ok" })],
  ["BackgroundSettledRecord with no result", new BackgroundSettledRecord({ handle: "r/chat/1/0", outcome: "failed", delivered: "refused", result: null })],
  ["BackgroundCancelledRecord", new BackgroundCancelledRecord({ inbox: "m", handles: ["r/chat/1/0", "r/chat/1/1"], why: "host" })],
  ["BackgroundCancelledRecord of a stop, with its by", new BackgroundCancelledRecord({ inbox: null, handles: ["r/chat/1/0"], by: { kind: "host", name: "daemon" }, why: "stop" })],
  ["BackgroundCancelledRecord of an interrupt that names none", new BackgroundCancelledRecord({ inbox: "m", handles: [], why: "interrupt" })],
  ["BackgroundAttachedRecord", new BackgroundAttachedRecord({ handle: "r/chat/1/0", owner: "o2", attempt: 2 })],
  ["BackgroundSettledRecord of a lost call", new BackgroundSettledRecord({ handle: "r/chat/1/0", outcome: "lost", delivered: "refused", result: null })],
  ["RunCancelledRecord", new RunCancelledRecord()],
  ["InboxClosedRecord with its by", new InboxClosedRecord("msgs", { by: { kind: "user", name: "Ada" } })],
  ["InboxWithdrawnRecord with its by", new InboxWithdrawnRecord("msgs", [3], { by: { kind: "agent", name: "yian-chat" } })],
  ["InterruptedRecord with its by", new InterruptedRecord("owner", [], { by: { kind: "tool", name: "t", run: "p", node: "n" } })],
  ["RunCancelledRecord with its by", new RunCancelledRecord({ by: { kind: "host", name: "daemon" } })],
  [
    "RunFailedRecord",
    new RunFailedRecord(new Failure({ code: "graph.terminal_unreachable", message: "END is unreachable", nodeId: "choice" })),
  ],
  ["NodeStartedRecord", new NodeStartedRecord("agent")],
  ["NodeStepRecord", new NodeStepRecord("agent", 2, { kind: "tool_attempt", event: "started", attempt: 2n })],
  ["NodeStepRecord with its by", new NodeStepRecord("agent", 2, { kind: "released", call_id: "c" }, { by: { kind: "run", name: "review r1", run: "r1" } })],
  ["PoolCommitRecord", new PoolCommitRecord("agent", "agent", { kind: "str", value: "done" })],
  [
    "PoolCommitRecord, a send with its by",
    new PoolCommitRecord("__start__", "__start__.m", { kind: "str", value: "hi" }, { sendKey: "k", by: { kind: "user", name: "Ada" } }),
  ],
  ["PoolCommitRecord, a take", new PoolCommitRecord("heard", "heard", null, { take: { inbox: "msgs", events: [4, 6], closed: true } })],
  [
    "PoolCommitRecord, a send that ends a background call",
    new PoolCommitRecord("__start__", "__start__.m", { kind: "str", value: "done" }, {
      sendKey: "background:r/chat/1/0:end",
      by: { kind: "tool", name: "build", run: "r", node: "chat" },
      background: { handle: "r/chat/1/0", outcome: "done", result: "ok" },
    }),
  ],
  ["NodeSucceededRecord", new NodeSucceededRecord("agent", 3)],
  ["NodeSucceededRecord with its messages commit", new NodeSucceededRecord("agent", 3, { messages: 4 })],
  ["PoolCommitRecord, a messages commit", new PoolCommitRecord("agent", "agent.new_messages", null, { steps: [2, 3] })],
  ["NodeRoutedRecord", new NodeRoutedRecord("choice", "approved")],
  [
    "NodeExpandedRecord",
    new NodeExpandedRecord("each", ["each#old/end", "each#old/start"], TOPOLOGY_DIGEST),
  ],
  [
    "NodeFailedRecord",
    new NodeFailedRecord(
      new Failure({
        code: "node.execute",
        message: "boom",
        nodeId: "broken",
        trace: [new OriginRef("root/nodes/broken/code")],
        causeType: "ValueError",
        traceback: "Traceback (most recent call last): ...",
      }),
    ),
  ],
];

// A TS record refuses NaN when it is built, so no log ever sees it.
test.each<[string, () => unknown, (string | number)[]]>([
  [
    "a run-start LLM config",
    () => runStarted({ effectiveLlmByStaticPath: { a: { temperature: NaN } } }),
    ["a", "temperature"],
  ],
])("a record holding NaN is refused before it is appended: %s", (_name, build, path) => {
  expectTypeCheck(build, "NaN is not a yian value", path);
});

const RUN_STARTED_WIRE = encodeRecord(new RecordEnvelope(SCHEMA_VERSION, "run", 0, roundTripRunStarted()));

test("run_started records each tool's background and reads it back", () => {
  const background = { wait_s: 5, max_wait_s: 120, time_limit_s: null, label: "build", on_yield: true };
  const build = { name: "build", description: "Build.", parameters: { type: "object" }, resumable: false, background };
  const record = runStarted({ tools: { build } });
  const decoded = decodeRecord(encodeRecord(new RecordEnvelope(SCHEMA_VERSION, "r1", 0, record))).record as RunStartedRecord;
  expect(decoded.tools["build"]!.background).toEqual(background);
  expect(runStarted({ tools: { build: { ...build, background: null } } }).tools["build"]!.background).toBeNull();
  expect(() => runStarted({ tools: { build: { ...build, background: { ...background, wait_s: -1 } } } })).toThrow(RangeError);
  expect(() => runStarted({ tools: { build: { ...build, background: { ...background, wait_s: 200 } } } })).toThrow(
    "wait_s 200 is over max_wait_s 120",
  );
});

test("a send's background round-trips in each form, and only a send holds it", () => {
  const H = "r/chat/1/0";
  const WIRE = { kind: "str", value: "done" } as const;
  const sent = (background: unknown) =>
    new PoolCommitRecord("__start__", "__start__.m", WIRE, { sendKey: `background:${H}:end`, background: background as never });
  for (const background of [{ handle: H, outcome: "failed", result: "" }, { handle: H, note: 2 }, { handle: H, again: 9 }, { handle: H, lost: true }]) {
    const envelope = new RecordEnvelope(SCHEMA_VERSION, "run", 4, sent(background));
    expect(decodeRecord(encodeRecord(envelope))).toEqual(envelope);
    expect((decodeRecord(encodeRecord(envelope)).record as PoolCommitRecord).background).toEqual(background as never);
  }
  expect(encodeRecord(new RecordEnvelope(SCHEMA_VERSION, "run", 4, new PoolCommitRecord("a", "a", WIRE)))).not.toContain("background");
  expect(new PoolCommitRecord("a", "a", WIRE).background).toBeNull();
  expect(() => new PoolCommitRecord("a", "a", WIRE, { background: { handle: H, outcome: "done", result: "ok" } })).toThrow(
    "only a send holds background",
  );
  const refused: [unknown, string][] = [
    [{ handle: H, outcome: "later", result: "ok" }, "background outcome must be one of done, failed, timed_out"],
    [{ handle: H, outcome: "done" }, "background must be {handle, outcome, result}, {handle, note}, {handle, again} or {handle, lost: true}"],
    [{ handle: H, outcome: "done", result: 1 }, "background result must be a string"],
    [{ handle: H, outcome: "done", result: "a\ud800" }, "background result must be well-formed text, with no lone surrogate"],
    [{ handle: "", note: 1 }, "background handle must be a non-empty string"],
    [{ handle: H, note: 0 }, "background note must be a positive int"],
    [{ handle: H, again: 1.5 }, "background again must be a positive int"],
    [{ handle: H, lost: false }, "background must be {handle, outcome, result}, {handle, note}, {handle, again} or {handle, lost: true}"],
    [{ handle: H, note: 1, lost: true }, "background must be {handle, outcome, result}, {handle, note}, {handle, again} or {handle, lost: true}"],
    ["done", "background must be {handle, outcome, result}, {handle, note}, {handle, again} or {handle, lost: true}"],
  ];
  for (const [background, message] of refused) expect(() => sent(background)).toThrow(message);
  const line = encodeRecord(new RecordEnvelope(SCHEMA_VERSION, "run", 4, sent({ handle: H, note: 1 })));
  expect(() => decodeRecord(line.replace('"note":1', '"note":1.5'))).toThrow("pool_commit payload background note must be an integer");
  const again = encodeRecord(new RecordEnvelope(SCHEMA_VERSION, "run", 4, sent({ handle: H, again: 3 })));
  expect(() => decodeRecord(again.replace('"again":3', '"again":"3"'))).toThrow("pool_commit payload background again must be an integer");
  expect(() => decodeRecord(line.replace('"note":1', '"note":1,"extra":true'))).toThrow("background must be {handle, outcome, result}");
});

test.each<[string, (payload: Record<string, unknown>) => void, new (...args: never[]) => Error, string]>([
  [
    "a missing field",
    (payload) => delete payload["defaults"],
    RangeError,
    'invalid run_started payload fields; missing=["defaults"], extra=[]',
  ],
  [
    "a non-text flow fingerprint",
    (payload) => (payload["flow_fingerprint"] = 7n),
    TypeError,
    "run_started payload flow_fingerprint must be a string",
  ],
  [
    "the retired initial_pool",
    (payload) => (payload["initial_pool"] = {}),
    RangeError,
    'invalid run_started payload fields; missing=[], extra=["initial_pool"]',
  ],
  [
    "a float worker count",
    (payload) => (payload["num_workers"] = 2),
    TypeError,
    "run_started payload num_workers must be an integer",
  ],
  [
    "a negative worker count",
    (payload) => (payload["num_workers"] = -1n),
    RangeError,
    "num_workers must be non-negative",
  ],
  [
    "the removed learnable field",
    (payload) => (payload["learnable"] = false),
    RangeError,
    'invalid run_started payload fields; missing=[], extra=["learnable"]',
  ],
  [
    "the removed memories field",
    (payload) => (payload["memories"] = null),
    RangeError,
    'invalid run_started payload fields; missing=[], extra=["memories"]',
  ],
  [
    "defaults that aren't an object",
    (payload) => (payload["defaults"] = []),
    TypeError,
    "run_started payload defaults must be an object",
  ],
  [
    "the removed parent field",
    (payload) => (payload["parent"] = null),
    RangeError,
    'invalid run_started payload fields; missing=[], extra=["parent"]',
  ],
  [
    "a flow missing its root",
    (payload) => (payload["flow"] = { dir: "/x", code_root: null, files: { f: { text: "", refs: {} } } }),
    RangeError,
    'invalid run_started payload flow fields; missing=["root"], extra=[]',
  ],
  [
    "a flow whose files lack its root",
    (payload) => (payload["flow"] = { root: "f", dir: "/x", code_root: null, files: {} }),
    RangeError,
    "RunStarted flow files must hold the root 'f'",
  ],
  [
    "a flow file missing its refs",
    (payload) => (payload["flow"] = { root: "f", dir: "/x", code_root: null, files: { f: { text: "" } } }),
    RangeError,
    `invalid run_started payload flow files['f'] fields; missing=["refs"], extra=[]`,
  ],
  [
    "a ref to a file the flow doesn't hold",
    (payload) =>
      (payload["flow"] = { root: "f", dir: "/x", code_root: null, files: { f: { text: "", refs: { g: "g.yaml" } } } }),
    RangeError,
    `RunStarted flow files['f'] refs['g'] names no recorded file: 'g.yaml'`,
  ],
  [
    "a flow missing its code root",
    (payload) => (payload["flow"] = { root: "f", dir: "/x", files: { f: { text: "", refs: {} } } }),
    RangeError,
    'invalid run_started payload flow fields; missing=["code_root"], extra=[]',
  ],
  [
    "a flow with an empty code root",
    (payload) => (payload["flow"] = { root: "f", dir: "/x", code_root: "", files: { f: { text: "", refs: {} } } }),
    RangeError,
    "RunStarted flow codeRoot must be a non-empty string",
  ],
  [
    "a skill missing its instructions",
    (payload) => (payload["skills"] = { s: { description: "d" } }),
    RangeError,
    `invalid run_started payload skills['s'] fields; missing=["instructions"], extra=[]`,
  ],
  [
    "a tool missing its name",
    (payload) => (payload["tools"] = { t: { description: "d", parameters: {}, resumable: false, background: null } }),
    RangeError,
    `invalid run_started payload tools['t'] fields; missing=["name"], extra=[]`,
  ],
  [
    "a tool missing its resumable flag",
    (payload) => (payload["tools"] = { t: { name: "t", description: "d", parameters: {}, background: null } }),
    RangeError,
    `invalid run_started payload tools['t'] fields; missing=["resumable"], extra=[]`,
  ],
  [
    "a tool whose parameters aren't an object",
    (payload) => (payload["tools"] = { t: { name: "t", description: "d", parameters: [], resumable: false, background: null } }),
    TypeError,
    "RunStarted tools['t'] parameters must be an object",
  ],
  [
    "a tool whose resumable flag isn't a boolean",
    (payload) => (payload["tools"] = { t: { name: "t", description: "d", parameters: {}, resumable: 1n, background: null } }),
    TypeError,
    "RunStarted tools['t'] resumable must be a boolean",
  ],
  [
    "a tool missing its background",
    (payload) => (payload["tools"] = { t: { name: "t", description: "d", parameters: {}, resumable: false } }),
    RangeError,
    `invalid run_started payload tools['t'] fields; missing=["background"], extra=[]`,
  ],
  [
    "a tool whose background misses a field",
    (payload) => {
      const background = { wait_s: 5, max_wait_s: 120, time_limit_s: null, label: null };
      payload["tools"] = { t: { name: "t", description: "d", parameters: {}, resumable: false, background } };
    },
    RangeError,
    `invalid RunStarted tools['t'] background fields; missing=["on_yield"], extra=[]`,
  ],
  [
    "a tool group that isn't a list of names",
    (payload) => (payload["tool_groups"] = { g: "t" }),
    TypeError,
    "RunStarted tool_groups['g'] must be an array of tool names",
  ],
  [
    "an empty tool name in a group",
    (payload) => (payload["tool_groups"] = { g: [""] }),
    RangeError,
    "RunStarted tool_groups['g'][0] must be a non-empty string",
  ],
  [
    "a tool group naming a tool the specs lack",
    (payload) => (payload["tool_groups"] = { g: ["missing"] }),
    RangeError,
    "RunStarted tool_groups['g'] names 'missing', which tools doesn't hold",
  ],
  [
    "tool modules that aren't an object",
    (payload) => (payload["tool_modules"] = []),
    TypeError,
    "run_started payload tool_modules must be an object",
  ],
  [
    "a tool module whose tools aren't a list",
    (payload) => (payload["tool_modules"] = { "crm.ts": {} }),
    TypeError,
    "run_started payload tool_modules['crm.ts'] must be an array",
  ],
  [
    "a tool module's tool missing its resumable flag",
    (payload) => (payload["tool_modules"] = { "crm.ts": [{ name: "t", description: "d", parameters: {}, background: null }] }),
    RangeError,
    `invalid run_started payload tool_modules['crm.ts'] item fields; missing=["resumable"], extra=[]`,
  ],
  [
    "a tool module listing a tool twice",
    (payload) => {
      const tool = { name: "t", description: "d", parameters: {}, resumable: false, background: null };
      payload["tool_modules"] = { "crm.ts": [tool, tool] };
    },
    RangeError,
    "RunStarted tool_modules['crm.ts'] lists 't' twice",
  ],
  [
    "an empty yian version",
    (payload) => (payload["yian_version"] = ""),
    RangeError,
    "RunStarted yian_version must be a non-empty string",
  ],
])("decode rejects a run_started payload with %s", (_name, edit, cls, message) => {
  const wire = parseJson(RUN_STARTED_WIRE, "codec") as { payload: Record<string, unknown> };
  edit(wire.payload);
  expectError(() => decodeRecord(logJson(wire)), cls, message);
});

/** The wire payload `record` encodes to. */
const payloadOf = (record: RunRecord) =>
  (parseJson(encodeRecord(new RecordEnvelope(SCHEMA_VERSION, "run", 0, record)), "codec") as { payload: JsonObject }).payload;

test("a run that isn't gated leaves gated out of run_started and run_resumed", () => {
  const records = [roundTripRunStarted(), new RunResumedRecord([], 0)];
  expect(records.map((record) => Object.hasOwn(payloadOf(record), "gated"))).toEqual([false, false]);
  expect(records.map((record) => record.gated)).toEqual([false, false]);
});

test("a gated run records gated: true in run_started and run_resumed", () => {
  const records = [runStarted({ gated: true }), new RunResumedRecord([], 0, [], { gated: true })];
  expect(records.map((record) => payloadOf(record)["gated"])).toEqual([true, true]);
});

test.each<[string, unknown, new (...args: never[]) => Error, string]>([
  ["run_started", false, RangeError, "run_started payload gated must be true; a run that isn't gated leaves it out"],
  ["run_resumed", false, RangeError, "run_resumed payload gated must be true; a run that isn't gated leaves it out"],
  ["run_started", null, TypeError, "run_started payload gated must be a boolean"],
  ["run_resumed", 1n, TypeError, "run_resumed payload gated must be a boolean"],
])("decode refuses a %s payload whose gated is %p", (kind, value, cls, message) => {
  const record = kind === "run_started" ? roundTripRunStarted() : new RunResumedRecord([], 0);
  const payload = { ...payloadOf(record), gated: value };
  const wire = { schema: BigInt(SCHEMA_VERSION), run_id: "run", seq: 0n, kind, payload };
  expectError(() => decodeRecord(logJson(wire as JsonObject)), cls, message);
});

test("a run-start record with no tool modules leaves tool_modules out", () => {
  const wire = parseJson(RUN_STARTED_WIRE, "codec") as { payload: Record<string, unknown> };
  expect(Object.hasOwn(wire.payload, "tool_modules")).toBe(false);
  expect(roundTripRunStarted().toolModules).toEqual({});
});

test.each(ROUND_TRIP_RECORDS)("every record round trips through a validated envelope: %s", (_name, record) => {
  const envelope = new RecordEnvelope(SCHEMA_VERSION, "run-123", 0, record);

  const encoded = encodeRecord(envelope);
  const decoded = decodeRecord(encoded);

  expect(decoded).toEqual(envelope);
  expect(decoded.record.constructor).toBe(record.constructor);
  expect(encodeRecord(decoded)).toBe(encoded);
  expect(decoded.kind).toBe(envelope.kind);
  expect(decoded.payload).toEqual((parseJson(encoded, "codec") as JsonObject)["payload"] as JsonObject);
  expect(Object.isFrozen(decoded.payload)).toBe(true);
  expect(decodeRecord(new TextEncoder().encode(encoded))).toEqual(envelope);
});

test("the record wire examples cover the closed record inventory", () => {
  expect(new Set(ROUND_TRIP_RECORDS.map(([, record]) => record.constructor))).toEqual(new Set(RUN_RECORD_TYPES));
});

/** `record`'s log line at seq 5. */
const wireLine = (record: RunRecord) => encodeRecord(new RecordEnvelope(SCHEMA_VERSION, "r1", 5, record, "2026-11-22T00:00:00.000Z"));

test("a host call's by is a frozen copy of its own fields, written in the payload and left out when null", () => {
  const record = new InboxClosedRecord("msgs", { by: { kind: "user", name: "Ada", seat: "1" } as never });
  expect([record.by, Object.isFrozen(record.by)]).toEqual([{ kind: "user", name: "Ada" }, true]);
  expect(wireLine(record)).toContain('"payload":{"by":{"kind":"user","name":"Ada"},"inbox":"msgs"}');
  expect(wireLine(new NodeStepRecord("a", 1, { kind: "released", call_id: "c" }, { by: { kind: "agent", name: "o" } }))).toContain(
    '"payload":{"by":{"kind":"agent","name":"o"},"n":1,"node_id":"a","step":{"call_id":"c","kind":"released"}}',
  );
  expect(wireLine(new InboxClosedRecord("msgs"))).toContain('"payload":{"inbox":"msgs"}');
  expect(new RunCancelledRecord({ by: null }).by).toBeNull();
});

test.each<[string, () => unknown, new (...args: never[]) => Error, string]>([
  ["a text", () => new InboxClosedRecord("m", { by: "Ada" as never }), TypeError, "by must be {kind, name, run?, node?} or null"],
  [
    "an unknown kind",
    () => new RunCancelledRecord({ by: { kind: "app", name: "x" } as never }),
    TypeError,
    "by kind must be one of agent, tool, user, host, run",
  ],
  ["an empty name", () => new InterruptedRecord("m", [], { by: { kind: "user", name: "" } }), RangeError, "by name must be a non-empty string"],
  [
    "an empty node",
    () => new InboxWithdrawnRecord("m", [1], { by: { kind: "tool", name: "t", node: "" } }),
    RangeError,
    "by node must be a non-empty string",
  ],
  [
    "on a commit with no value",
    () => new PoolCommitRecord("heard", "heard", null, { take: { inbox: "m", events: [], closed: false }, by: { kind: "user", name: "Ada" } }),
    RangeError,
    "only a pool_commit that holds a value holds by",
  ],
])("a host call's by is refused when it is %s", (_name, build, cls, message) => {
  expectError(build, cls, message);
});

test.each<[string, string, new (...args: never[]) => Error, string]>([
  ["null", '"by":null', TypeError, "inbox_closed payload by must be an object"],
  [
    "an extra field",
    '"by":{"kind":"user","name":"Ada","seat":"1"}',
    RangeError,
    'invalid inbox_closed payload by fields; missing=[], extra=["seat"]',
  ],
  ["no name", '"by":{"kind":"user"}', RangeError, 'invalid inbox_closed payload by fields; missing=["name"], extra=[]'],
  ["an unknown kind", '"by":{"kind":"yian","name":"x"}', TypeError, "inbox_closed payload by kind must be one of agent, tool, user, host, run"],
])("a payload whose by is %s is refused", (_name, by, cls, message) => {
  const line = `{"at":"2026-11-22T00:00:00.000Z","kind":"inbox_closed","payload":{${by},"inbox":"m"},"run_id":"r1","schema":${SCHEMA_VERSION},"seq":5}`;
  expectError(() => decodeRecord(line), cls, message);
});

test.each([
  ["memory_frame_learning_started", { occurrences: [] }],
  ["memory_frame_learned", { mutations: [] }],
  [
    "memory_frame_learning_failed",
    { failure: { stage: "learn", code: "declined", message: "Declined.", retryable: true } },
  ],
])("removed frame-learning wire kinds are rejected: %s", (kind, extra) => {
  const wire = {
    schema: SCHEMA_VERSION,
    run_id: "run",
    seq: 0,
    kind,
    payload: {
      policy_name: "history",
      frame_ref: { root_flow_id: "root", static_path: ["root"], owner: "flow" },
      ...extra,
    },
  };
  const message = `run-record kind '${kind}' is unsupported in schema ${SCHEMA_VERSION}`;
  expectError(() => decodeRecord(JSON.stringify(wire)), RangeError, message);
});

test.each([
  ["conversation_admitted", "ConversationAdmittedRecord"],
  ["conversation_effect_requested", "ConversationEffectRequestedRecord"],
  ["conversation_effect_observed", "ConversationEffectObservedRecord"],
  ["conversation_closed", "ConversationClosedRecord"],
])("removed conversation wire kinds are rejected: %s", (kind, recordName) => {
  const wire = { schema: SCHEMA_VERSION, run_id: "run", seq: 0, kind, payload: { checkpoint: {} } };
  const message = `run-record kind '${kind}' is unsupported in schema ${SCHEMA_VERSION}`;
  expectError(() => decodeRecord(JSON.stringify(wire)), RangeError, message);
  expect(Object.hasOwn(runLog, recordName)).toBe(false);
});

test("record encoding is canonical, newline-free and byte-stable", () => {
  const envelope = new RecordEnvelope(SCHEMA_VERSION, "run-canonical", 0, new NodeStartedRecord("work"));

  const encoded = encodeRecord(envelope);

  expect(encoded).toBe(
    `{"kind":"node_started","payload":{"node_id":"work"},"run_id":"run-canonical","schema":${SCHEMA_VERSION},"seq":0}`,
  );
  expect(encoded.endsWith("\n")).toBe(false);
  expect(encodeRecord(decodeRecord(encoded))).toBe(encoded);
});

test("a node failure encoding nests one canonical failure", () => {
  const envelope = new RecordEnvelope(
    SCHEMA_VERSION,
    "run-failure",
    7,
    new NodeFailedRecord(
      new Failure({
        code: "contract.input",
        message: "bad input",
        nodeId: "__start__",
        trace: [new OriginRef("root/input/window"), new OriginRef("root/type/window")],
        causeType: "TypeCheckError",
        traceback: null,
      }),
    ),
  );

  const encoded = encodeRecord(envelope);

  expect(JSON.parse(encoded)).toEqual({
    schema: SCHEMA_VERSION,
    run_id: "run-failure",
    seq: 7,
    kind: "node_failed",
    payload: {
      call_id: null,
      failure: {
        code: "contract.input",
        message: "bad input",
        node_id: "__start__",
        trace: [{ key: "root/input/window" }, { key: "root/type/window" }],
        cause_type: "TypeCheckError",
        traceback: null,
      },
      scope: null,
    },
  });
  expect(decodeRecord(encoded)).toEqual(envelope);
});

test("a route encoding persists only its optional terminal failure", () => {
  const failure = new Failure({
    code: "graph.terminal_unreachable",
    message: "terminal output 'result' skipped",
    nodeId: "choice",
    trace: [new OriginRef("root/nodes/choice")],
  });
  const causal = new RecordEnvelope(
    SCHEMA_VERSION,
    "run-route",
    3,
    new NodeRoutedRecord("choice", "default", { terminalFailure: failure }),
  );
  const noncausal = new RecordEnvelope(SCHEMA_VERSION, "run-route", 4, new NodeRoutedRecord("other", "yes"));

  expect(JSON.parse(encodeRecord(causal)).payload).toEqual({
    node_id: "choice",
    handle: "default",
    terminal_failure: {
      code: "graph.terminal_unreachable",
      message: "terminal output 'result' skipped",
      node_id: "choice",
      trace: [{ key: "root/nodes/choice" }],
      cause_type: null,
      traceback: null,
    },
  });
  expect(JSON.parse(encodeRecord(noncausal)).payload).toEqual({
    node_id: "other",
    handle: "yes",
    terminal_failure: null,
  });
  expect(decodeRecord(encodeRecord(causal))).toEqual(causal);
  expect(decodeRecord(encodeRecord(noncausal))).toEqual(noncausal);
});

test("decode requires an explicit route terminal failure field", () => {
  const wire = {
    schema: SCHEMA_VERSION,
    run_id: "run",
    seq: 0,
    kind: "node_routed",
    payload: { node_id: "choice", handle: "default" },
  };
  expectError(
    () => decodeRecord(JSON.stringify(wire)),
    RangeError,
    'invalid node_routed payload fields; missing=["terminal_failure"], extra=[]',
  );
});

test("decode rejects an extra nested route terminal failure field", () => {
  const wire = {
    schema: SCHEMA_VERSION,
    run_id: "run",
    seq: 0,
    kind: "node_routed",
    payload: {
      node_id: "choice",
      handle: "default",
      terminal_failure: {
        code: "graph.terminal_unreachable",
        message: "terminal output 'result' skipped",
        node_id: "choice",
        trace: [],
        cause_type: null,
        traceback: null,
        extra: true,
      },
    },
  };
  expectError(
    () => decodeRecord(JSON.stringify(wire)),
    RangeError,
    'invalid node_routed payload terminal_failure fields; missing=[], extra=["extra"]',
  );
});

const NODE_STARTED = '"kind":"node_started","payload":{"node_id":"work"}';

test.each<[string, string, new (...args: never[]) => Error, string]>([
  ["schema 1", `{"schema":1,"run_id":"run","seq":0,${NODE_STARTED}}`, RunLogSchemaError, "unsupported run-record schema: 1"],
  [
    "schema true",
    `{"schema":true,"run_id":"run","seq":0,${NODE_STARTED}}`,
    RunLogSchemaError,
    "unsupported run-record schema: true",
  ],
  // A float token reads as a number, never as a schema; it is shown as the log writes floats.
  [
    `schema ${SCHEMA_VERSION}.0`,
    `{"schema":${SCHEMA_VERSION}.0,"run_id":"run","seq":0,${NODE_STARTED}}`,
    RunLogSchemaError,
    `unsupported run-record schema: ${SCHEMA_VERSION}.0`,
  ],
  [
    "an empty run id",
    `{"schema":${SCHEMA_VERSION},"run_id":"","seq":0,${NODE_STARTED}}`,
    RangeError,
    "run-record envelope run_id must be a non-empty string",
  ],
  [
    "seq -1",
    `{"schema":${SCHEMA_VERSION},"run_id":"run","seq":-1,${NODE_STARTED}}`,
    RangeError,
    "run-record envelope seq must be a non-negative integer",
  ],
  [
    "seq true",
    `{"schema":${SCHEMA_VERSION},"run_id":"run","seq":true,${NODE_STARTED}}`,
    TypeError,
    "run-record envelope seq must be an integer",
  ],
  [
    "an unknown kind",
    `{"schema":${SCHEMA_VERSION},"run_id":"run","seq":0,"kind":"not_a_record","payload":{}}`,
    RangeError,
    `run-record kind 'not_a_record' is unsupported in schema ${SCHEMA_VERSION}`,
  ],
  [
    "an extra key",
    `{"schema":${SCHEMA_VERSION},"run_id":"run","seq":0,${NODE_STARTED},"unexpected":true}`,
    RangeError,
    'invalid run-record envelope fields; missing=[], extra=["unexpected"]',
  ],
  [
    "a missing payload",
    `{"schema":${SCHEMA_VERSION},"run_id":"run","seq":0,"kind":"node_started"}`,
    RangeError,
    'invalid run-record envelope fields; missing=["payload"], extra=[]',
  ],
  [
    "seq 0.0",
    `{"schema":${SCHEMA_VERSION},"run_id":"run","seq":0.0,${NODE_STARTED}}`,
    TypeError,
    "run-record envelope seq must be an integer",
  ],
  [
    "seq past 2^53 - 1",
    `{"schema":${SCHEMA_VERSION},"run_id":"run","seq":9007199254740992,${NODE_STARTED}}`,
    RangeError,
    "run-record envelope seq must be a safe integer",
  ],
  [
    "a non-text run id",
    `{"schema":${SCHEMA_VERSION},"run_id":7,"seq":0,${NODE_STARTED}}`,
    TypeError,
    "run-record envelope run_id must be a non-empty string",
  ],
  [
    "a non-text kind",
    `{"schema":${SCHEMA_VERSION},"run_id":"run","seq":0,"kind":7,"payload":{}}`,
    TypeError,
    "run-record envelope kind must be a string",
  ],
  [
    "a payload that isn't an object",
    `{"schema":${SCHEMA_VERSION},"run_id":"run","seq":0,"kind":"node_started","payload":[]}`,
    TypeError,
    "run-record envelope payload must be an object",
  ],
  ["an envelope that isn't an object", "[10]", TypeError, "run-record envelope must be an object"],
  [
    "a missing schema",
    `{"run_id":"run","seq":0,${NODE_STARTED}}`,
    RangeError,
    'invalid run-record envelope fields; missing=["schema"], extra=[]',
  ],
  [
    "an old schema whatever else the line holds",
    '{"schema":9,"seq":"x","kind":"node_frobbed","extra":1}',
    RunLogSchemaError,
    "unsupported run-record schema: 9",
  ],
])("decode rejects an invalid envelope: %s", (_name, text, cls, message) => {
  expectError(() => decodeRecord(text), cls, message);
});

test.each<[string, string, unknown, new (...args: never[]) => Error, string]>([
  [
    "an unknown node_started field",
    "node_started",
    { node_id: "work", unexpected: true },
    RangeError,
    'invalid node_started payload fields; missing=[], extra=["unexpected"]',
  ],
  [
    "a missing node_started field",
    "node_started",
    {},
    RangeError,
    'invalid node_started payload fields; missing=["node_id"], extra=[]',
  ],
  [
    "a non-text node id",
    "node_started",
    { node_id: 7 },
    TypeError,
    "node_started payload node_id must be a non-empty string",
  ],
  [
    "a node_succeeded payload without its messages field",
    "node_succeeded",
    { node_id: "work", commit: 7 },
    RangeError,
    'invalid node_succeeded payload fields; missing=["messages"], extra=[]',
  ],
  [
    "a legacy node_failed locator",
    "node_failed",
    {
      call_id: null,
      failure: {
        code: "node.execute",
        message: "boom",
        node_id: "work",
        trace: [],
        cause_type: "ValueError",
        traceback: null,
      },
      locator: null,
      scope: null,
    },
    RangeError,
    'invalid node_failed payload fields; missing=[], extra=["locator"]',
  ],
  [
    "an empty node id",
    "node_started",
    { node_id: "" },
    RangeError,
    "node_started payload node_id must be a non-empty string",
  ],
])("decode rejects unknown, missing and wrong payload fields: %s", (_name, kind, payload, cls, message) => {
  const wire = { schema: SCHEMA_VERSION, run_id: "run", seq: 0, kind, payload };
  expectError(() => decodeRecord(JSON.stringify(wire)), cls, message);
});

type FailureWire = {
  schema: number;
  run_id: string;
  seq: number;
  kind: string;
  payload: Record<string, unknown> & { failure: Record<string, unknown> };
};

/** Return one independently mutable valid node-failure wire object. */
function nodeFailureWire(): FailureWire {
  return {
    schema: SCHEMA_VERSION,
    run_id: "run",
    seq: 0,
    kind: "node_failed",
    payload: {
      call_id: null,
      failure: {
        code: "node.execute",
        message: "boom",
        node_id: "work",
        trace: [{ key: "root/nodes/work/code" }],
        cause_type: "ValueError",
        traceback: "trace",
      },
      scope: null,
    },
  };
}

test("a valid node-failure wire decodes", () => {
  const decoded = decodeRecord(JSON.stringify(nodeFailureWire()));
  expect((decoded.record as NodeFailedRecord).failure.trace[0]!.key).toBe("root/nodes/work/code");
});

const FAILURE_LABEL = "node_failed payload failure";

test.each<[string, (payload: FailureWire["payload"]) => void, new (...args: never[]) => Error, string]>([
  [
    "missing-failure",
    (p) => delete (p as Record<string, unknown>)["failure"],
    RangeError,
    'invalid node_failed payload fields; missing=["failure"], extra=[]',
  ],
  [
    "extra-payload",
    (p) => (p["extra"] = true),
    RangeError,
    'invalid node_failed payload fields; missing=[], extra=["extra"]',
  ],
  [
    "missing-code",
    (p) => delete p.failure["code"],
    RangeError,
    `invalid ${FAILURE_LABEL} fields; missing=["code"], extra=[]`,
  ],
  [
    "missing-message",
    (p) => delete p.failure["message"],
    RangeError,
    `invalid ${FAILURE_LABEL} fields; missing=["message"], extra=[]`,
  ],
  [
    "missing-node-id",
    (p) => delete p.failure["node_id"],
    RangeError,
    `invalid ${FAILURE_LABEL} fields; missing=["node_id"], extra=[]`,
  ],
  [
    "missing-trace",
    (p) => delete p.failure["trace"],
    RangeError,
    `invalid ${FAILURE_LABEL} fields; missing=["trace"], extra=[]`,
  ],
  [
    "missing-cause-type",
    (p) => delete p.failure["cause_type"],
    RangeError,
    `invalid ${FAILURE_LABEL} fields; missing=["cause_type"], extra=[]`,
  ],
  [
    "missing-traceback",
    (p) => delete p.failure["traceback"],
    RangeError,
    `invalid ${FAILURE_LABEL} fields; missing=["traceback"], extra=[]`,
  ],
  ["unknown-code", (p) => (p.failure["code"] = "node.unknown"), RangeError, "unknown failure code 'node.unknown'"],
  ["wrong-message", (p) => (p.failure["message"] = 7), TypeError, `${FAILURE_LABEL} message must be a string`],
  [
    "null-node-id",
    (p) => (p.failure["node_id"] = null),
    TypeError,
    `${FAILURE_LABEL} node_id must be a non-empty string`,
  ],
  [
    "empty-node-id",
    (p) => (p.failure["node_id"] = ""),
    RangeError,
    `${FAILURE_LABEL} node_id must be a non-empty string`,
  ],
  [
    "wrong-trace-container",
    (p) => (p.failure["trace"] = "origin"),
    TypeError,
    `${FAILURE_LABEL} trace must be an array`,
  ],
  [
    "missing-origin-key",
    (p) => (p.failure["trace"] = [{}]),
    RangeError,
    `invalid ${FAILURE_LABEL} trace item fields; missing=["key"], extra=[]`,
  ],
  [
    "empty-origin-key",
    (p) => (p.failure["trace"] = [{ key: "" }]),
    RangeError,
    `${FAILURE_LABEL} trace item key must be a non-empty string`,
  ],
  [
    "wrong-origin-key",
    (p) => (p.failure["trace"] = [{ key: 7 }]),
    TypeError,
    `${FAILURE_LABEL} trace item key must be a non-empty string`,
  ],
  [
    "extra-origin-field",
    (p) => (p.failure["trace"] = [{ key: "origin", site: "legacy" }]),
    RangeError,
    `invalid ${FAILURE_LABEL} trace item fields; missing=[], extra=["site"]`,
  ],
  [
    "extra-failure-field",
    (p) => (p.failure["error"] = "legacy"),
    RangeError,
    `invalid ${FAILURE_LABEL} fields; missing=[], extra=["error"]`,
  ],
  [
    "wrong-cause-type",
    (p) => (p.failure["cause_type"] = 7),
    TypeError,
    `${FAILURE_LABEL} cause_type must be a string or null`,
  ],
  [
    "wrong-traceback",
    (p) => (p.failure["traceback"] = []),
    TypeError,
    `${FAILURE_LABEL} traceback must be a string or null`,
  ],
  ["wrong-code", (p) => (p.failure["code"] = 7), TypeError, `${FAILURE_LABEL} code must be a string`],
  ["failure-not-object", (p) => (p.failure = [] as never), TypeError, `${FAILURE_LABEL} must be an object`],
  [
    "origin-not-object",
    (p) => (p.failure["trace"] = ["origin"]),
    TypeError,
    `${FAILURE_LABEL} trace item must be an object`,
  ],
])("decode rejects a malformed nested failure: %s", (_name, mutate, cls, message) => {
  const wire = nodeFailureWire();
  mutate(wire.payload);
  expectError(() => decodeRecord(JSON.stringify(wire)), cls, message);
});

test.each(["locator", "range"])("a node failure rejects the legacy location field %s", (field) => {
  const wire = nodeFailureWire();
  wire.payload[field] = null;
  expectError(
    () => decodeRecord(JSON.stringify(wire)),
    RangeError,
    `invalid node_failed payload fields; missing=[], extra=[${JSON.stringify(field)}]`,
  );
});

test.each([1, 2, 3, 4, 5, 6, 7, 8, 9])("decode rejects old schema %d even with a nested failure", (schema) => {
  const wire = nodeFailureWire();
  wire.schema = schema;
  const message = `unsupported run-record schema: ${schema}`;
  expectError(() => decodeRecord(JSON.stringify(wire)), RunLogSchemaError, message);
});

test("decode rejects flattened failure aliases", () => {
  const wire = nodeFailureWire();
  wire.payload = {
    node_id: "work",
    error: "boom",
    error_type: "ValueError",
    locator: null,
    range: null,
    traceback: "trace",
  } as never;
  expectError(
    () => decodeRecord(JSON.stringify(wire)),
    RangeError,
    'invalid node_failed payload fields; missing=["call_id","failure","scope"], ' +
      'extra=["error","error_type","locator","node_id","range","traceback"]',
  );
});

/** Assert decoding `data` throws RangeError `invalid run-record JSON`; return its cause. */
function invalidJsonCause(data: string | Uint8Array): Error {
  return expectError(() => decodeRecord(data), RangeError, "invalid run-record JSON").cause as Error;
}

test("decode rejects duplicate keys at any object depth", () => {
  const payloadKey = invalidJsonCause(
    `{"schema":${SCHEMA_VERSION},"run_id":"run","seq":0,"kind":"node_started","payload":{"node_id":"first","node_id":"second"}}`,
  );
  expect(payloadKey).toBeInstanceOf(JSONDecodeError);
  expect(payloadKey.message).toStartWith('duplicate JSON object key: "node_id"');

  const originKey = invalidJsonCause(
    `{"schema":${SCHEMA_VERSION},"run_id":"run","seq":0,"kind":"node_failed",` +
      '"payload":{"failure":{"code":"node.execute","message":"boom",' +
      '"node_id":"work","trace":[{"key":"one","key":"two"}],' +
      '"cause_type":null,"traceback":null}}}',
  );
  expect(originKey).toBeInstanceOf(JSONDecodeError);
  expect(originKey.message).toStartWith('duplicate JSON object key: "key"');
});

test("encode validates programmatically constructed envelopes", () => {
  const forged = { schema: SCHEMA_VERSION, runId: "run", seq: 0, record: new NodeStartedRecord("work") };
  expectError(() => encodeRecord(forged as never), TypeError, "encodeRecord expects a RecordEnvelope");
});

test("canonical JSON rejects lone Unicode surrogates", () => {
  const surrogate = "\ud800";

  expectTypeCheck(() => canonicalSeed({ nested: [surrogate] }), "text holding a lone surrogate is not a yian value", [
    "nested",
    0,
  ]);
  expectTypeCheck(
    () => canonicalSeed({ [surrogate]: "nested key" }),
    "text holding a lone surrogate is not a yian value",
    [],
  );
  expectError(
    () => new RecordEnvelope(SCHEMA_VERSION, surrogate, 0, new NodeStartedRecord("work")),
    RangeError,
    "Unicode surrogate is not valid canonical JSON",
  );
  const cause = invalidJsonCause(
    `{"schema":${SCHEMA_VERSION},"run_id":"run","seq":0,"kind":"node_started","payload":{"node_id":"\\ud800"}}`,
  );
  expect(cause).toBeInstanceOf(JSONDecodeError);
  expect(cause.message).toStartWith("string has an unpaired surrogate");
});

test("invalid record JSON keeps its message", () => {
  const cause = invalidJsonCause(new TextEncoder().encode('{"schema": 9, '));
  expect(cause).toBeInstanceOf(JSONDecodeError);
  expect(cause.message).toStartWith("Expecting property name");
});

test("a line with a UTF-8 BOM is invalid record JSON", () => {
  const envelope = new RecordEnvelope(SCHEMA_VERSION, "run", 0, new NodeStartedRecord("work"));
  const encoded = encodeRecord(envelope);
  for (const data of [new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(encoded)]), `\ufeff${encoded}`]) {
    const cause = invalidJsonCause(data);
    expect(cause).toBeInstanceOf(JSONDecodeError);
    expect(cause.message).toStartWith("Unexpected UTF-8 BOM");
  }
});

test("a line that isn't UTF-8 is invalid record JSON", () => {
  const bytes = new TextEncoder().encode(
    `{"schema":${SCHEMA_VERSION},"run_id":"run","seq":0,"kind":"node_started","payload":{"node_id":"x"}}`,
  );
  bytes[bytes.indexOf(0x78)] = 0xff;
  // Only the class is checked: the decoder's message differs between Bun and Node.
  // The decoder's own TypeError.
  expect(invalidJsonCause(bytes).constructor).toBe(TypeError);
});

test("decode refuses data that is neither text nor bytes", () => {
  expectError(() => decodeRecord(7 as never), TypeError, "decodeRecord expects a string or a Uint8Array");
});

test.each<[string, unknown, new (...args: never[]) => Error, string]>([
  [
    "an unknown reason",
    { reason: "timeout", message: "stop", node_ids: [] },
    RangeError,
    `reason must be one of ["signal","callback"], got 'timeout'`,
  ],
  [
    "an extra field",
    { reason: "signal", message: "stop", node_ids: [], extra: true },
    RangeError,
    'invalid run_stopped payload fields; missing=[], extra=["extra"]',
  ],
  [
    "a non-text reason",
    { reason: 7, message: "stop", node_ids: [] },
    TypeError,
    "run_stopped payload reason must be a string",
  ],
  [
    "a non-text node id",
    { reason: "signal", message: "stop", node_ids: [7] },
    TypeError,
    "run_stopped payload node_ids must be an array of strings",
  ],
  [
    "a repeated node id",
    { reason: "signal", message: "stop", node_ids: ["a", "a"] },
    RangeError,
    "node_ids must contain unique IDs",
  ],
])("decode rejects a run_stopped payload with %s", (_name, payload, cls, message) => {
  const wire = { schema: SCHEMA_VERSION, run_id: "run", seq: 0, kind: "run_stopped", payload };
  expectError(() => decodeRecord(JSON.stringify(wire)), cls, message);
});

test.each<[string, string, new (...args: never[]) => Error, string]>([
  [
    "float workers",
    '{"closed_calls":[],"retry_node_ids":[],"num_workers":1.0}',
    TypeError,
    "run_resumed payload num_workers must be an integer",
  ],
  ["negative workers", '{"closed_calls":[],"retry_node_ids":[],"num_workers":-1}', RangeError, "num_workers must be non-negative"],
  [
    "text retry ids",
    '{"closed_calls":[],"retry_node_ids":"ab","num_workers":1}',
    TypeError,
    "run_resumed payload retry_node_ids must be an array of strings",
  ],
  [
    "no closed calls",
    '{"retry_node_ids":[],"num_workers":1}',
    RangeError,
    'invalid run_resumed payload fields; missing=["closed_calls"], extra=[]',
  ],
  [
    "text closed calls",
    '{"closed_calls":"c","retry_node_ids":[],"num_workers":1}',
    TypeError,
    "run_resumed payload closed_calls must be an array of strings",
  ],
])("decode rejects a run_resumed payload with %s", (_name, payload, cls, message) => {
  const text = `{"schema":${SCHEMA_VERSION},"run_id":"run","seq":0,"kind":"run_resumed","payload":${payload}}`;
  expectError(() => decodeRecord(text), cls, message);
});

const TAMPERED = ["payload", "run id", "sequence"];

test.each(TAMPERED)("the prepared record tamper check uses the frozen schema: %s", (change) => {
  const state = new RunState(flow());
  let prepared = prepareRunStarted(state, startData());
  const before = stateSnapshot(state);
  requireUnchangedRecord(prepared, prepared._plan.envelopeJson);
  const { record, expectedRunId, expectedSequence, _plan: plan, observers } = prepared;
  if (change === "payload") {
    const started = record as RunStartedRecord;
    const tampered = new RunStartedRecord({
      ...started,
      startWiringOverride: { ...started.startWiringOverride, new: "tampered" },
    });
    prepared = new PreparedTransition(tampered, expectedRunId, expectedSequence, plan, observers);
  } else if (change === "run id") {
    prepared = new PreparedTransition(record, "other", expectedSequence, plan, observers);
  } else {
    prepared = new PreparedTransition(record, expectedRunId, 1, plan, observers);
  }
  expectError(
    () => requireUnchangedRecord(prepared, prepared._plan.envelopeJson),
    RangeError,
    change === "payload" ? "prepared record changed after validation" : "prepared coordinates changed after validation",
  );
  expect(stateSnapshot(state)).toEqual(before);
});

test("an append result of the wrong schema is a protocol fault", () => {
  /** Retain the record, then return its envelope with schema 9. */
  class WrongSchemaLog extends MemoryRunLog {
    override append(record: RunRecord): RecordEnvelope {
      const accepted = super.append(record);
      expect(accepted.schema).toBe(SCHEMA_VERSION);
      const forged = Object.create(RecordEnvelope.prototype) as RecordEnvelope;
      return Object.assign(forged, { ...accepted, schema: 9 });
    }
  }

  const state = new RunState(flow());
  const prepared = prepareRunStarted(state, startData());
  const before = stateSnapshot(state);
  const log = new WrongSchemaLog(prepared.expectedRunId);
  expectError(
    () => commitPrepared(log, state, prepared),
    RangeError,
    "run-log append result does not match prepared transition",
  );
  expect(stateSnapshot(state)).toEqual(before);
  expect(log.nextSequence).toBe(1);
  expect(untimed(encodeRecord(log.records()[0]!))).toBe(prepared._plan.envelopeJson);
});

test.each(["started", "resumed"])("a historical frontier prepares the recorded schema's line: %s", (kind) => {
  const live = new RunState(flow());
  const data = startData();
  const log = new MemoryRunLog(data.runId);
  commitPrepared(log, live, prepareRunStarted(live, data));
  commitInitialPool(log, live, pool(live.flow));

  const records = log.records();
  const state = replayRecords(new RunState(flow()), records, { growBuilder: fragmentBuilder });
  const record = kind === "resumed" ? new RunResumedRecord([], 0) : new NodeStartedRecord(state.flow.startId);
  const prepared = prepareRecord(state, record);

  const expected = new RecordEnvelope(SCHEMA_VERSION, state.runId!, records.length, record);
  expect(prepared._plan.envelopeJson).toBe(encodeRecord(expected));
  expect(state.nextSequence).toBe(records.length);
});

test("a node failure a flow call takes names the call and its scope", () => {
  const failure = new Failure({ code: "node.execute", message: "boom", nodeId: "helper/shout#0/loud" });
  const record = new NodeFailedRecord(failure, { callId: "r/helper/1/0", scope: "helper/shout#0" });
  const encoded = encodeRecord(new RecordEnvelope(SCHEMA_VERSION, "r", 3, record));
  expect(JSON.parse(encoded).payload).toMatchObject({ call_id: "r/helper/1/0", scope: "helper/shout#0" });
  expect((decodeRecord(encoded).record as NodeFailedRecord).scope).toBe("helper/shout#0");
  expect(() => new NodeFailedRecord(failure, { callId: "r/helper/1/0" })).toThrow(
    new RangeError("a flow call's failure names its call and its scope"),
  );
});
