/**
 * The serial append-only engine drain. Fake nodes (no models or tools) exercise ordering, fan-out,
 * the exactly-once diamond join, CASE branches and skip floods, outputs before successors, failure
 * and typed output commits.
 */

import { expect, test } from "bun:test";

import { CompiledFlow, Edge, END_ID, FlowOutput, START_ID } from "../../src/compile/model.ts";
import { NodeAttemptResumed, RunFailed, RunSucceeded } from "../../src/events.ts";
import { ELSE_HANDLE, type Node, type NodeBackground, type NodeCaps, type NodeResult } from "../../src/nodes/base.ts";
import { ValueContract } from "../../src/nodes/contracts.ts";
import { EndNode } from "../../src/nodes/end/node.ts";
import { StartNode } from "../../src/nodes/start/node.ts";
import { NodeState } from "../../src/runtime/common.ts";
import { type FlowEngineOptions, resumedAttemptEvents } from "../../src/runtime/engine.ts";
import { type RunResumedRecord } from "../../src/runtime/log.ts";
import {
  commitPrepared,
  prepareNodeStarted,
  prepareRunResumed,
  prepareRunStopped,
} from "../../src/runtime/state.ts";
import { Type, ValueKind } from "../../src/typesys/values.ts";
import {
  BranchNode,
  engine,
  FailNode,
  FuncNode,
  graph,
  prepareOutput,
  RecordNode,
  rejected,
} from "../helpers/run_state_fixtures.ts";
import { MSGS, paramFlow } from "../helpers/waits_fixtures.ts";

/** Return the last event of a run of `flow`. */
async function last(flow: CompiledFlow): Promise<unknown> {
  return (await engine(flow).run()).at(-1);
}

/** Return the output of a run of `flow`, which must succeed. */
async function output(flow: CompiledFlow): Promise<unknown> {
  const event = await last(flow);
  expect(event).toBeInstanceOf(RunSucceeded);
  return (event as RunSucceeded).output;
}

// --- ordering / linear ---

test("linear runs in order", async () => {
  const log: string[] = [];
  const flow = graph([new RecordNode("a", log), new RecordNode("b", log), new RecordNode("c", log)], [
    [START_ID, "a"],
    ["a", "b"],
    ["b", "c"],
    ["c", END_ID],
  ]);
  expect(await last(flow)).toBeInstanceOf(RunSucceeded);
  expect(log).toEqual(["a", "b", "c"]);
});

/** Return `START -> a -> t -> END`, where `t` returns `{output: "final", n: 7}`. */
function terminalFlow(outputs?: readonly FlowOutput[]): CompiledFlow {
  return graph(
    [new FuncNode("a", () => ({})), new FuncNode("t", () => ({ output: "final", n: 7n }))],
    [
      [START_ID, "a"],
      ["a", "t"],
      ["t", END_ID],
    ],
    outputs === undefined ? {} : { outputs },
  );
}

test("end assembles declared output record", async () => {
  // Two outputs bound to the terminal node's value form an object keyed by output name.
  const outputs = [new FlowOutput("output", "${t.output.output}"), new FlowOutput("n", "${t.output.n}")];
  expect(await output(terminalFlow(outputs))).toEqual({ output: "final", n: 7n });
});

test("no declared outputs yields null", async () => {
  expect(await output(terminalFlow())).toBeNull();
});

// --- END output assembly via the binding layer ---

/** Return `START -> <node> -> END` with one output `result` bound to `binding`. */
function oneOutput(node: Node, binding: unknown): CompiledFlow {
  return graph([node], [
    [START_ID, node.id],
    [node.id, END_ID],
  ], { outputs: [new FlowOutput("result", binding)] });
}

test("end output coalesce returns first non null", async () => {
  // Only `b` produced a value (the `a` branch never ran), so the coalesce resolves to it.
  expect(await output(oneOutput(new FuncNode("b", () => "B-RAN"), "${a.output | b.output}"))).toBe("B-RAN");
});

test("end output default when ref null", async () => {
  expect(await output(oneOutput(new FuncNode("a", () => ({})), '${missing.output:-"fallback"}'))).toBe("fallback");
});

test("end output literal string passthrough", async () => {
  expect(await output(oneOutput(new FuncNode("a", () => ({})), "plain literal"))).toBe("plain literal");
});

test("end output literal numeric passthrough", async () => {
  expect(await output(oneOutput(new FuncNode("a", () => ({})), 7n))).toBe(7n);
});

test("end output FlowOutput carrier builds record", async () => {
  const outputs = [new FlowOutput("output", "${t.output.output}"), new FlowOutput("n", "${t.output.n}")];
  expect(await output(terminalFlow(outputs))).toEqual({ output: "final", n: 7n });
});

test("end output whole ref preserves typed value", async () => {
  expect(await output(oneOutput(new FuncNode("t", () => ({ output: "final" })), "${t.output.output}"))).toBe("final");
});

// --- fan-out / fan-in ---

/** Return the diamond `START -> a -> {b, c} -> d -> END`, recording into `log`. */
function diamond(log: string[]): CompiledFlow {
  return graph(["a", "b", "c", "d"].map((id) => new RecordNode(id, log)), [
    [START_ID, "a"],
    ["a", "b"],
    ["a", "c"],
    ["b", "d"],
    ["c", "d"],
    ["d", END_ID],
  ]);
}

test("fan out runs all branches", async () => {
  const log: string[] = [];
  await engine(diamond(log)).run();
  expect(new Set(log)).toEqual(new Set(["a", "b", "c", "d"]));
});

test("multiple roots all start", async () => {
  // Two entry nodes fan out from START (as multi-reviewer flows do).
  const log: string[] = [];
  const flow = graph(["a", "b", "j"].map((id) => new RecordNode(id, log)), [
    [START_ID, "a"],
    [START_ID, "b"],
    ["a", "j"],
    ["b", "j"],
    ["j", END_ID],
  ]);
  const built = engine(flow);
  const events = await built.run();
  expect(new Set(log)).toEqual(new Set(["a", "b", "j"]));
  expect(log.filter((id) => id === "j")).toEqual(["j"]);
  expect(built.state.flow.startId).toBe(START_ID);
  expect(new Set(built.state.flow.outgoing(START_ID).map((edge) => edge.to))).toEqual(new Set(["a", "b"]));
  expect(events.at(-1)).toBeInstanceOf(RunSucceeded);
});

test("diamond join fires exactly once", async () => {
  const log: string[] = [];
  await engine(diamond(log)).run();
  expect(log.filter((id) => id === "d")).toEqual(["d"]);
});

// --- outputs visible to successors ---

test("outputs written before successor runs", async () => {
  const seen: Record<string, unknown> = {};
  const flow = graph(
    [
      new FuncNode("up", () => ({ output: "payload" })),
      new FuncNode(
        "down",
        (inputs) => {
          seen["upstream"] = inputs["upstream"];
          return {};
        },
        { reads: { upstream: "${up.output.output}" } },
      ),
    ],
    [
      [START_ID, "up"],
      ["up", "down"],
      ["down", END_ID],
    ],
  );
  await engine(flow).run();
  expect(seen["upstream"]).toBe("payload");
});

// --- CASE branch and skip ---

/** Return `cond` routing to `handle` between `b` (`yes`) and `c` (else), recording into `log`. */
function caseFlow(handle: string, log: string[]): CompiledFlow {
  return graph([new BranchNode("cond", handle), new RecordNode("b", log), new RecordNode("c", log)], [
    [START_ID, "cond"],
    ["cond", "b", "yes"],
    ["cond", "c", ELSE_HANDLE],
    ["b", END_ID],
    ["c", END_ID],
  ]);
}

test("case takes branch and skips other", async () => {
  const log: string[] = [];
  const built = engine(caseFlow("yes", log));
  const events = await built.run();
  expect(log).toEqual(["b"]);
  expect(built.state.nodeState.get("c")).toBe(NodeState.SKIPPED);
  expect(events.at(-1)).toBeInstanceOf(RunSucceeded);
});

test("case else fallback", async () => {
  const log: string[] = [];
  await engine(caseFlow(ELSE_HANDLE, log)).run();
  expect(log).toEqual(["c"]);
});

test("skip floods through unreachable chain", async () => {
  // cond -else-> b -> c; selecting "yes" (a dead end into END) skips b and c.
  const log: string[] = [];
  const flow = graph([new BranchNode("cond", "yes"), new RecordNode("b", log), new RecordNode("c", log)], [
    [START_ID, "cond"],
    ["cond", "b", ELSE_HANDLE],
    ["cond", END_ID, "yes"],
    ["b", "c"],
    ["c", END_ID],
  ]);
  const built = engine(flow);
  await built.run();
  expect(log).toEqual([]);
  expect(built.state.nodeState.get("b")).toBe(NodeState.SKIPPED);
  expect(built.state.nodeState.get("c")).toBe(NodeState.SKIPPED);
});

test("data edged branch target does not run when skipped", async () => {
  // pro_note and con_note each have a control edge from gate and a data edge from synth, upstream
  // of the gate: routing to pro_note skips con_note although synth -> con_note is taken.
  const log: string[] = [];
  const nodes: [string, Node][] = [
    [START_ID, new StartNode(START_ID, { params: [] })],
    ["synth", new RecordNode("synth", log, "pro")],
    ["gate", new BranchNode("gate", "pro_note")],
    ["pro_note", new RecordNode("pro_note", log, "B")],
    ["con_note", new RecordNode("con_note", log, "b")],
    [END_ID, EndNode.value(END_ID, { outputName: null })],
  ];
  const edges = [
    new Edge("s0", START_ID, "synth"),
    new Edge("synth->gate#0", "synth", "gate", { inputGroup: "cond" }),
    new Edge("gate->pro_note#0", "gate", "pro_note", { sourceHandle: "pro_note" }),
    new Edge("gate->con_note#0", "gate", "con_note", { sourceHandle: "con_note" }),
    new Edge("synth->pro_note#0", "synth", "pro_note", { inputGroup: "base" }),
    new Edge("synth->con_note#0", "synth", "con_note", { inputGroup: "base" }),
    new Edge("pro_note->end", "pro_note", END_ID),
    new Edge("con_note->end", "con_note", END_ID),
  ];
  const built = engine(new CompiledFlow(new Map(nodes), edges));
  const events = await built.run();
  expect(log).toContain("pro_note");
  expect(log).not.toContain("con_note");
  expect(built.state.nodeState.get("pro_note")).toBe(NodeState.TAKEN);
  expect(built.state.nodeState.get("con_note")).toBe(NodeState.SKIPPED);
  expect(events.at(-1)).toBeInstanceOf(RunSucceeded);
});

// --- a co-skipped terminal fails the run ---

/** Return `gate` routing to `a`, so `t` is skipped, with one output bound to `binding`. */
function gateFlow(binding: string): CompiledFlow {
  const log: string[] = [];
  return graph([new BranchNode("gate", "a"), new RecordNode("a", log, "A"), new RecordNode("t", log, "T")], [
    [START_ID, "gate"],
    ["gate", "a", "a"],
    ["gate", "t", "t"],
    ["a", END_ID],
    ["t", END_ID],
  ], { outputs: [new FlowOutput("result", binding)] });
}

test("skipped terminal producer fails run", async () => {
  const event = await last(gateFlow("${t.output}"));
  expect(event).toBeInstanceOf(RunFailed);
  expect((event as RunFailed).failure.message).toContain("skipped");
  expect((event as RunFailed).failure.code).toBe("graph.terminal_unreachable");
});

test("coalesce terminal one branch skipped succeeds", async () => {
  expect(await last(gateFlow("${a.output | t.output}"))).toBeInstanceOf(RunSucceeded);
});

test("does not misfire on optional terminal", async () => {
  expect(await output(gateFlow("${t.output:-null}"))).toBeNull();
});

test("genuine null terminal succeeds", async () => {
  expect(await output(oneOutput(new FuncNode("n", () => null), "${n.output}"))).toBeNull();
});

// --- failure ---

test("node failure produces graph failed", async () => {
  const flow = graph([new FuncNode("a", () => ({})), new FailNode("b", "nope"), new FuncNode("c", () => ({}))], [
    [START_ID, "a"],
    ["a", "b"],
    ["b", "c"],
    ["c", END_ID],
  ]);
  const built = engine(flow);
  const event = (await built.run()).at(-1);
  expect(event).toBeInstanceOf(RunFailed);
  expect((event as RunFailed).failure.message).toBe("nope");
  // A failed run stops: its signal aborts with the default reason.
  expect(built.signal.aborted).toBe(true);
  expect(built.signal.reason).toBeInstanceOf(DOMException);
  expect((built.signal.reason as DOMException).name).toBe("AbortError");
});

// --- write-boundary output enforcement ---

const NUMBER = new ValueContract(Type.scalar(ValueKind.NUMBER));

/** Return `START -> <id> -> END` for a node returning `fn()` under `contract`. */
function contracted(id: string, fn: () => unknown, contract: ValueContract | null): CompiledFlow {
  return graph([new FuncNode(id, fn, { outputContract: contract })], [
    [START_ID, id],
    [id, END_ID],
  ]);
}

test("output enforced rejects type mismatch", async () => {
  expect(await last(contracted("a", () => "oops", NUMBER))).toBeInstanceOf(RunFailed);
});

test("output enforced coerces and types storage", async () => {
  const built = engine(contracted("a", () => 3n, NUMBER));
  expect((await built.run()).at(-1)).toBeInstanceOf(RunSucceeded);
  const stored = built.state.pool.getValue("a")!;
  expect(stored.kind).toBe("int");
  expect(stored.value).toBe(3n);
});

test("multi output record is a closed type", async () => {
  // Two or more declared outputs form a closed record type: every field required, no extras. A
  // missing or extra field fails at success preparation; the exact object is stored whole.
  const record = new ValueContract(
    new Type({
      kind: ValueKind.OBJECT,
      fields: new Map([
        ["a", Type.scalar(ValueKind.STRING)],
        ["b", Type.scalar(ValueKind.STRING)],
      ]),
      required: new Set(["a", "b"]),
    }),
  );
  expect(await last(contracted("n", () => ({ a: "x" }), record))).toBeInstanceOf(RunFailed);
  expect(await last(contracted("n", () => ({ a: "x", b: "y", c: "z" }), record))).toBeInstanceOf(RunFailed);
  const built = engine(contracted("n", () => ({ a: "x", b: "y" }), record));
  expect((await built.run()).at(-1)).toBeInstanceOf(RunSucceeded);
  expect(built.state.pool.get("n")).toEqual({ a: "x", b: "y" });
});

test("unresolvable declared type is not enforced", async () => {
  // The compiler leaves an unresolvable declared type unenforced: no output contract.
  const built = engine(contracted("a", () => ({ k: 1n }), null));
  expect((await built.run()).at(-1)).toBeInstanceOf(RunSucceeded);
  expect(built.state.pool.get("a")).toEqual({ k: 1n });
});

test("undeclared output is not enforced", async () => {
  const built = engine(contracted("a", () => ({ other: "x" }), null));
  expect((await built.run()).at(-1)).toBeInstanceOf(RunSucceeded);
  expect(built.state.pool.get("a")).toEqual({ other: "x" });
});

// --- the num_workers knob ---

test("num workers 0 and 4 same terminal", async () => {
  /** Return the chain `a -> b -> c`, each node appending its id to `log`. */
  const build = (log: string[]): CompiledFlow =>
    graph([new RecordNode("a", log), new RecordNode("b", log), new RecordNode("c", log)], [
      [START_ID, "a"],
      ["a", "b"],
      ["b", "c"],
      ["c", END_ID],
    ]);
  const log0: string[] = [];
  const log4: string[] = [];
  const events0 = await engine(build(log0), { numWorkers: 0 }).run();
  const events4 = await engine(build(log4), { numWorkers: 4 }).run();
  // A chain serializes under either knob.
  expect(log0).toEqual(["a", "b", "c"]);
  expect(new Set(log4)).toEqual(new Set(["a", "b", "c"]));
  expect(events0.at(-1)).toBeInstanceOf(RunSucceeded);
  expect(events4.at(-1)).toBeInstanceOf(RunSucceeded);
});

test("fixture engine defaults serial", () => {
  const built = engine(graph([new RecordNode("a", [])], [
    [START_ID, "a"],
    ["a", END_ID],
  ]));
  expect(built.numWorkers).toBe(0);
});

test("nothing ready before a terminal result is nonterminal quiescence", async () => {
  const built = engine(graph([new RecordNode("a", [])], [
    [START_ID, "a"],
    ["a", END_ID],
  ]));
  built.state.ready.length = 0;
  const error = await rejected(built.run());
  expect(error).toEqual(new Error("FlowEngine reached nonterminal quiescence"));
  expect(built.signal.aborted).toBe(true);
  expect(built.log.nextSequence).toBe(3);
});

// --- NodeAttemptResumed ---

/** Return a live engine over START fanning out to `b` then `a`, with START not yet started. */
function resumable() {
  return engine(graph([new FuncNode("b", () => "b"), new FuncNode("a", () => "a")], [
    [START_ID, "b"],
    [START_ID, "a"],
    ["b", END_ID],
    ["a", END_ID],
  ]));
}

test("resumedAttemptEvents counts a crash as one crashed attempt", () => {
  const { state, log } = resumable();
  commitPrepared(log, state, prepareNodeStarted(state, START_ID));
  const resumed = prepareRunResumed(state, { numWorkers: 0 });
  commitPrepared(log, state, resumed);

  expect(resumedAttemptEvents(state, resumed.record as RunResumedRecord)).toEqual([
    new NodeAttemptResumed({ nodeId: START_ID, crashed: 1 }),
  ]);
});

test("resumedAttemptEvents counts no crashed attempt after a RunStopped", () => {
  const { state, log } = resumable();
  commitPrepared(log, state, prepareNodeStarted(state, START_ID));
  commitPrepared(log, state, prepareRunStopped(state, "signal", "stop now"));
  const resumed = prepareRunResumed(state, { numWorkers: 0 });
  commitPrepared(log, state, resumed);

  expect(resumedAttemptEvents(state, resumed.record as RunResumedRecord)).toEqual([
    new NodeAttemptResumed({ nodeId: START_ID, crashed: 0 }),
  ]);
});

test("resumedAttemptEvents counts two crashes as two crashed attempts", () => {
  const { state, log } = resumable();
  commitPrepared(log, state, prepareNodeStarted(state, START_ID));
  commitPrepared(log, state, prepareRunResumed(state, { numWorkers: 0 }));
  commitPrepared(log, state, prepareNodeStarted(state, START_ID));
  const resumed = prepareRunResumed(state, { numWorkers: 0 });
  commitPrepared(log, state, resumed);

  expect(resumedAttemptEvents(state, resumed.record as RunResumedRecord)).toEqual([
    new NodeAttemptResumed({ nodeId: START_ID, crashed: 2 }),
  ]);
});

test("resumedAttemptEvents follows the record's retryNodeIds", () => {
  const { state, log } = resumable();
  commitPrepared(log, state, prepareNodeStarted(state, START_ID));
  commitPrepared(log, state, prepareOutput(log, state, START_ID, {}));
  commitPrepared(log, state, prepareNodeStarted(state, "b"));
  commitPrepared(log, state, prepareRunResumed(state, { numWorkers: 0 }));
  commitPrepared(log, state, prepareNodeStarted(state, "b"));
  commitPrepared(log, state, prepareNodeStarted(state, "a"));
  const resumed = prepareRunResumed(state, { numWorkers: 0 });
  commitPrepared(log, state, resumed);

  expect((resumed.record as RunResumedRecord).retryNodeIds).toEqual(["b", "a"]);
  expect(resumedAttemptEvents(state, resumed.record as RunResumedRecord)).toEqual([
    new NodeAttemptResumed({ nodeId: "b", crashed: 2 }),
    new NodeAttemptResumed({ nodeId: "a", crashed: 1 }),
  ]);
});

// --- capabilities ---

/** A node that keeps the capabilities it was run with in `seen`, by its id. */
class CapsNode extends FuncNode {
  readonly seen: Map<string, NodeCaps>;
  constructor(nodeId: string, seen: Map<string, NodeCaps>, options: { readsSteerInbox?: boolean } = {}) {
    super(nodeId, () => "ok");
    this.seen = seen;
    this.readsSteerInbox = options.readsSteerInbox ?? false;
  }
  override forward(inputs: Record<string, unknown>, caps: NodeCaps = {}): NodeResult {
    this.seen.set(this.id, caps);
    return super.forward(inputs);
  }
}

/** Run a flow of a steer-inbox reader `chat` and a plain node `code` with `options`; return the capabilities each was run with. */
async function capsSeenByNodes(options: Partial<FlowEngineOptions>): Promise<Map<string, NodeCaps>> {
  const seen = new Map<string, NodeCaps>();
  await engine(paramFlow([MSGS], new CapsNode("chat", seen, { readsSteerInbox: true }), new CapsNode("code", seen)), options).run();
  return seen;
}

test("the engine gives its background capability to steer-inbox readers only", async () => {
  const background: NodeBackground = {
    owner: () => "o1",
    calls: () => [],
    result: () => null,
    openAt: () => [],
    labels: { people: ["the user"], reserved: {} },
    holdsMessages: () => true,
    cancelledSince: () => false,
    claimLabel: (stem) => ({ label: `${stem} 1`, committed: () => {}, drop: () => {} }),
    adopt: () => {},
    look: () => {},
    note: async () => ({ sent: true }),
    claim: () => new Promise(() => {}),
    lapse: () => {},
    cancel: async () => false,
  };
  const seen = await capsSeenByNodes({ background });
  expect(seen.get("chat")!.background!.owner()).toBe("o1");
  expect(seen.get("code")!.background).toBeUndefined();
  expect((await capsSeenByNodes({})).get("chat")!.background).toBeUndefined();
});
