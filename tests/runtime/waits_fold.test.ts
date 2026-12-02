/**
 * The waits fold (`applyWaitsRecord`) over records alone, no reducer: sends, absorbing takes,
 * inline take commits, host calls, wakes, closes and settles; its queries; `decideWait`; and its
 * JSON form, which resumes the fold at any cut.
 */
import { expect, test } from "bun:test";
import { Failure } from "../../src/diagnostics.ts";
import type { WaitRequest } from "../../src/nodes/base.ts";
import { logJson, parseJson } from "../../src/typesys/json.ts";
import { runStart, WAIT_LOGS } from "./wait_logs.ts";
import {
  canonicalTyped,
  InboxClosedRecord,
  InboxWithdrawnRecord,
  NodeFailedRecord,
  NodeRoutedRecord,
  NodeStartedRecord,
  NodeStepRecord,
  NodeSucceededRecord,
  NodeWaitingRecord,
  NodeWokenRecord,
  PoolCommitRecord,
  RunCancelledRecord,
  RunFailedRecord,
  type RunRecord,
  RunResumedRecord,
  RunStoppedRecord,
  RunWaitingRecord,
} from "../../src/runtime/log.ts";
import {
  applyWaitsRecord,
  availableUnread,
  decideWait,
  dueTimeouts,
  isWakeable,
  nodeCalls,
  unreadEvents,
  wakeableNodes,
  wakeAt,
  waitInfos,
  WaitsState,
  withdrawableEvents,
} from "../../src/runtime/waits.ts";

const commit = (node: string, key: string, value: unknown) => new PoolCommitRecord(node, key, canonicalTyped(value, null)[0]);
const send = (inbox: string, value: unknown) => commit("__start__", `__start__.${inbox}`, value);
const takeWait = (node: string, mode: "one" | "all", inbox = "msgs", deadline: string | null = null) =>
  new NodeWaitingRecord(node, [`r/${node}`], { waits: [{ callId: `r/${node}`, tool: "take", inbox, mode, deadline }] });
const sleepWait = (node: string, deadline: string) =>
  new NodeWaitingRecord(node, [`r/${node}`], { waits: [{ callId: `r/${node}`, tool: "sleep", inbox: null, mode: null, deadline }] });
const pending = (node: string, n: number, callId: string, extra: Record<string, unknown> = {}) =>
  new NodeStepRecord(node, n, { kind: "pending", call_id: callId, tool: "ask", arguments: { q: "ok?" }, ...extra });
const answer = (node: string, n: number, callId: string) =>
  new NodeStepRecord(node, n, { kind: "tool_result", call_id: callId, output: { kind: "str", value: "yes" } });
const takeCommit = (node: string, events: number[], closed = false) =>
  new PoolCommitRecord(node, node, null, { take: { inbox: "msgs", events, closed } });
const failure = (node: string) => new Failure({ code: "node.execute", message: "boom", nodeId: node });

/** Fold `records` at seqs 0, 1, ... into a fresh state. */
function fold(...records: RunRecord[]): WaitsState {
  const w = new WaitsState();
  records.forEach((record, seq) => applyWaitsRecord(w, { seq, record }));
  return w;
}

/** The run start's commits: a system value, then the START inputs (seqs 0 and 1). */
const START = [commit("__start__", "system.run_id", "r"), commit("__start__", "__start__", {})];

test("a send before the run start is ignored; after it, unread", () => {
  const w = fold(send("msgs", "early"), ...START, send("msgs", "hi"));
  expect(unreadEvents(w)).toEqual(new Map([["msgs", [3]]]));
});

test("a commit that isn't a send leaves the inboxes alone", () => {
  const w = fold(...START, commit("work", "work", 1), commit("each#0/__start__", "each#0/__start__", {}));
  expect(w.inboxes.size).toBe(0);
});

test("two takes on one inbox: first node_waiting first; one stops at one", () => {
  const w = fold(...START, takeWait("a", "one"), takeWait("b", "all"), send("msgs", "x"), send("msgs", "y"), send("msgs", "z"));
  expect(nodeCalls(w, "a")[0]).toMatchObject({ state: "answered", assigned: [4] });
  expect(nodeCalls(w, "b")[0]).toMatchObject({ state: "answered", assigned: [5, 6] });
  expect(w.inboxes.get("msgs")!.absorbing).toEqual(["r/b"]);
  expect(wakeableNodes(w)).toEqual(["a", "b"]);
});

test("a (all) then b (one): after node_woken a, the next send goes to b, not unread", () => {
  const w = fold(...START, takeWait("a", "all"), takeWait("b", "one"), send("msgs", "x"), new NodeWokenRecord("a"), send("msgs", "y"));
  expect(nodeCalls(w, "a")[0]!.assigned).toEqual([4]);
  expect(nodeCalls(w, "b")[0]!.assigned).toEqual([6]);
  expect(unreadEvents(w).get("msgs") ?? []).toEqual([]);
});

test("frontier records set lastFrontier; others don't", () => {
  const kinds: [RunRecord, string][] = [
    [new NodeStartedRecord("heard"), "node_started"],
    [takeWait("heard", "one"), "node_waiting"],
    [new RunWaitingRecord(["heard"]), "run_waiting"],
    [send("msgs", "x"), "run_waiting"],
    [new NodeWokenRecord("heard"), "node_woken"],
    [new RunStoppedRecord("callback", "", ["heard"]), "run_stopped"],
    [new RunResumedRecord(["heard"], 2), "run_resumed"],
    [new NodeSucceededRecord("heard", 3), "node_succeeded"],
  ];
  const w = fold(...START);
  expect(w.lastFrontier).toBeNull();
  kinds.forEach(([record, kind], index) => {
    applyWaitsRecord(w, { seq: index + 2, record });
    expect(w.lastFrontier).toBe(kind);
  });
});

test("inbox_closed answers an absorbing take with nothing assigned and keeps a take:all's events", () => {
  const w = fold(...START, takeWait("a", "all"), send("msgs", "x"), takeWait("b", "one", "other"), new InboxClosedRecord("msgs"));
  expect(nodeCalls(w, "a")[0]).toMatchObject({ state: "answered", assigned: [3], closedInbox: false });
  expect(w.inboxes.get("msgs")).toEqual({ unread: [], closed: true, absorbing: [] });
  const empty = fold(...START, takeWait("a", "one"), new InboxClosedRecord("msgs"));
  expect(nodeCalls(empty, "a")[0]).toMatchObject({ state: "answered", assigned: [], closedInbox: true });
  expect(isWakeable(empty, "a")).toBe(true);
  expect(fold(...START, new InboxClosedRecord("msgs")).inboxes.get("msgs")).toEqual({ unread: [], closed: true, absorbing: [] });
});

test("an inline take holds its events until its success removes them from unread", () => {
  const records = [...START, send("msgs", "x"), send("msgs", "y"), new NodeStartedRecord("heard"), takeCommit("heard", [2])];
  const w = fold(...records);
  expect(unreadEvents(w).get("msgs")).toEqual([2, 3]);
  expect(availableUnread(w, "msgs")).toEqual([3]);
  applyWaitsRecord(w, { seq: 6, record: new NodeSucceededRecord("heard", 5) });
  expect(unreadEvents(w).get("msgs")).toEqual([3]);
  expect(availableUnread(w, "msgs")).toEqual([3]);
  expect(w._pendingTakes.size).toBe(0);
});

test("a steer step removes its from from unread", () => {
  const steer = (from: bigint[]) => new NodeStepRecord("chat", 1, { kind: "steer", inbox: "msgs", from });
  const w = fold(...START, send("msgs", "a"), send("msgs", "b"), new NodeStartedRecord("chat"), steer([2n, 3n]));
  expect(unreadEvents(w)).toEqual(new Map());
  expect(availableUnread(w, "msgs")).toEqual([]);
  applyWaitsRecord(w, { seq: 6, record: send("msgs", "c") });
  expect(unreadEvents(w).get("msgs")).toEqual([6]);
  // The fold trusts the reducer: a steer naming only one event removes only it.
  const partial = fold(...START, send("msgs", "a"), send("msgs", "b"), new NodeStartedRecord("chat"), steer([2n]));
  expect(unreadEvents(partial).get("msgs")).toEqual([3]);
});

test("an orphan take commit then run_resumed leaves its events unread, for its node alone", () => {
  const w = fold(...START, send("msgs", "x"), new NodeStartedRecord("heard"), takeCommit("heard", [2]), new RunResumedRecord(["heard"], 2));
  expect(unreadEvents(w).get("msgs")).toEqual([2]);
  expect([availableUnread(w, "msgs"), withdrawableEvents(w, "msgs")]).toEqual([[], []]);
  expect(decideWait(w, "heard", "r/heard", takeAll(), AT9)).toEqual({ kind: "take", commit: { inbox: "msgs", events: [2], closed: false } });
  expect(decideWait(w, "other", "r/other", takeOne(), AT9)).toMatchObject({ kind: "wait" });
  // A close since leaves the commit as it was: the uncut run read [2] with the inbox open.
  applyWaitsRecord(w, { seq: 6, record: new InboxClosedRecord("msgs") });
  expect(decideWait(w, "heard", "r/heard", takeAll(), AT9)).toEqual({ kind: "take", commit: { inbox: "msgs", events: [2], closed: false } });
});

test("an orphan take commit that read nothing is its node's claim too: a resumed take reads nothing sent since", () => {
  // seq 2: heard starts; 3: its zero-timeout take of nothing; 4: a send while the process is down; 5: the resume.
  const w = fold(...START, new NodeStartedRecord("heard"), takeCommit("heard", []), send("msgs", "x"), new RunResumedRecord(["heard"], 0));
  expect(decideWait(w, "heard", "r/heard", takeOne(0), AT9)).toEqual({ kind: "take", commit: { inbox: "msgs", events: [], closed: false } });
  expect(availableUnread(w, "msgs")).toEqual([4]);
});

test("a waiting take's success retires its call and touches no unread event", () => {
  const w = fold(
    ...START,
    new NodeStartedRecord("heard"),
    takeWait("heard", "one"),
    send("msgs", "x"),
    new NodeWokenRecord("heard"),
    send("msgs", "y"),
    takeCommit("heard", [4]),
    new NodeSucceededRecord("heard", 7),
  );
  expect(nodeCalls(w, "heard")).toEqual([]);
  expect(unreadEvents(w).get("msgs")).toEqual([6]);
});

test("a pending step registers a host call; its tool_result answers it", () => {
  const w = fold(...START, new NodeStartedRecord("ask"), pending("ask", 1, "r/ask/1", { deadline: "2026-10-24T09:00:00.000Z" }));
  expect(nodeCalls(w, "ask")).toEqual([
    {
      callId: "r/ask/1",
      nodeId: "ask",
      tool: "ask",
      resultKey: "r/ask/1",
      inbox: null,
      mode: null,
      deadline: "2026-10-24T09:00:00.000Z",
      seq: 3,
      pendingSeq: 3,
      state: "open",
      resultSeq: null,
      assigned: [],
      assignedInboxes: [],
      closedInbox: false,
      closedReason: null,
      closedSeq: null,
      releasedSeq: null,
      releasedBy: null,
      answeredBy: null,
      flow: false,
      scope: null,
      held: false,
    },
  ]);
  applyWaitsRecord(w, { seq: 4, record: new NodeWaitingRecord("ask", ["r/ask/1"]) });
  expect(isWakeable(w, "ask")).toBe(false);
  applyWaitsRecord(w, { seq: 5, record: answer("ask", 2, "r/ask/1") });
  expect(nodeCalls(w, "ask")[0]).toMatchObject({ state: "answered", resultSeq: 5 });
  expect(isWakeable(w, "ask")).toBe(true);
});

test("a result answers only a call of its node's latest reply: a later reply's call under the same provider id answers no released call", () => {
  const w = fold(
    ...START,
    new NodeStartedRecord("agent"),
    new NodeStepRecord("agent", 1, { kind: "model_call" }),
    pending("agent", 2, "r/agent/1/0", { tool_call_id: "c0", held: true }),
    new NodeStepRecord("agent", 3, { kind: "released", call_id: "r/agent/1/0" }),
    new NodeStepRecord("agent", 4, { kind: "model_call" }),
    new NodeStepRecord("agent", 5, { kind: "tool_result", tool_call_id: "c0", output: "inline" }),
  );
  expect(nodeCalls(w, "agent")[0]).toMatchObject({ state: "released", releasedSeq: 5, resultSeq: null });
});

test("a call keeps the by of the released step that released it and of the tool_result that answered it", () => {
  const ada = { kind: "user", name: "Ada" } as const;
  const owner = { kind: "agent", name: "yian-chat" } as const;
  const w = fold(
    ...START,
    new NodeStartedRecord("agent"),
    new NodeStepRecord("agent", 1, { kind: "model_call" }),
    pending("agent", 2, "r/agent/1/0", { tool_call_id: "c0", held: true }),
    pending("agent", 3, "r/agent/1/1", { tool_call_id: "c1" }),
    new NodeStepRecord("agent", 4, { kind: "released", call_id: "r/agent/1/0" }, { by: owner }),
    new NodeStepRecord("agent", 5, { kind: "tool_result", tool_call_id: "c1", output: "yes" }, { by: ada }),
  );
  expect(nodeCalls(w, "agent").map((call) => [call.state, call.releasedBy, call.answeredBy])).toEqual([
    ["released", owner, null],
    ["answered", null, ada],
  ]);
  const back = WaitsState.fromJSON(JSON.parse(JSON.stringify(w.toJSON())));
  expect([...back.calls]).toEqual([...w.calls]);
  applyWaitsRecord(w, { seq: 9, record: new NodeStepRecord("agent", 6, { kind: "tool_result", tool_call_id: "c0", output: "ran" }) });
  expect(nodeCalls(w, "agent")[0]).toMatchObject({ state: "answered", releasedBy: owner, answeredBy: null });
});

test("an agent's pending call is answered by the tool_result naming its tool_call_id", () => {
  const w = fold(
    ...START,
    new NodeStartedRecord("agent"),
    pending("agent", 1, "r/agent/1/0", { tool_call_id: "call_abc" }),
    new NodeStepRecord("agent", 2, { kind: "tool_result", tool_call_id: "call_abc", output: "yes" }),
  );
  expect(nodeCalls(w, "agent")[0]).toMatchObject({ resultKey: "call_abc", state: "answered", resultSeq: 4 });
});

test("an unregistered tool_result changes nothing", () => {
  const before = fold(...START, new NodeStartedRecord("agent"), pending("agent", 1, "r/agent/1"));
  const after = fold(
    ...START,
    new NodeStartedRecord("agent"),
    pending("agent", 1, "r/agent/1"),
    new NodeStepRecord("agent", 2, { kind: "tool_result", tool_call_id: "call_provider", output: "x" }),
    new NodeStepRecord("agent", 3, { kind: "tool_result", call_id: "r/agent/9", closed: "skipped" }),
    new NodeStepRecord("agent", 4, { kind: "model_call", attempt: 1n }),
  );
  expect(nodeCalls(after, "agent")).toEqual(nodeCalls(before, "agent"));
});

test("a second tool_result for an answered call keeps the first", () => {
  const w = fold(...START, new NodeStartedRecord("ask"), pending("ask", 1, "r/ask/1"), answer("ask", 2, "r/ask/1"), answer("ask", 3, "r/ask/1"));
  expect(nodeCalls(w, "ask")[0]).toMatchObject({ state: "answered", resultSeq: 4 });
});

test("node_woken times out takes and sleeps, closes host calls timed_out, and ends absorbing", () => {
  const w = fold(
    ...START,
    takeWait("heard", "all", "msgs", "2026-10-24T09:00:00.000Z"),
    sleepWait("nap", "2026-10-24T09:00:00.000Z"),
    pending("ask", 1, "r/ask/1", { deadline: "2026-10-24T09:00:00.000Z" }),
    new NodeWaitingRecord("ask", ["r/ask/1"]),
    new NodeWokenRecord("heard", ["r/heard"]),
    new NodeWokenRecord("nap", ["r/nap"]),
    new NodeWokenRecord("ask", ["r/ask/1"]),
  );
  expect(nodeCalls(w, "heard")[0]).toMatchObject({ state: "timed_out", closedReason: null });
  expect(nodeCalls(w, "nap")[0]).toMatchObject({ state: "timed_out" });
  expect(nodeCalls(w, "ask")[0]).toMatchObject({ state: "closed", closedReason: "timed_out", closedSeq: 8 });
  expect(w.inboxes.get("msgs")!.absorbing).toEqual([]);
  expect(w.waiting.size).toBe(0);
  expect(w._lastWoken).toEqual(new Map([["heard", 6], ["nap", 7], ["ask", 8]]));
});

test("an outcome settles the node's calls and bookkeeping", () => {
  for (const outcome of [
    new NodeSucceededRecord("ask", 9),
    new NodeRoutedRecord("ask", "yes"),
    new NodeFailedRecord(failure("ask")),
  ]) {
    const w = fold(...START, pending("ask", 1, "r/ask/1"), new NodeWaitingRecord("ask", ["r/ask/1"]), answer("ask", 2, "r/ask/1"), new NodeWokenRecord("ask"), outcome);
    expect(nodeCalls(w, "ask")).toEqual([]);
    expect(w._lastWoken.size).toBe(0);
  }
});

test("node_failed closes every other open call failed", () => {
  const w = fold(...START, pending("ask", 1, "r/ask/1"), new NodeWaitingRecord("ask", ["r/ask/1"]), takeWait("heard", "one"), new NodeFailedRecord(failure("work")));
  expect(nodeCalls(w, "ask")[0]).toMatchObject({ state: "closed", closedReason: "failed", closedSeq: 5 });
  expect(nodeCalls(w, "heard")[0]).toMatchObject({ state: "closed", closedReason: "failed", closedSeq: 5 });
});

test("run_cancelled closes open calls cancelled and run_failed closes them failed; answered calls stay", () => {
  const records = [...START, pending("ask", 1, "r/ask/1"), answer("ask", 2, "r/ask/1"), takeWait("heard", "one")];
  const cancelled = fold(...records, new RunCancelledRecord());
  expect(nodeCalls(cancelled, "ask")[0]!.state).toBe("answered");
  expect(nodeCalls(cancelled, "heard")[0]).toMatchObject({ state: "closed", closedReason: "cancelled", closedSeq: 5 });
  const unreachable = new Failure({ code: "graph.terminal_unreachable", message: "END is unreachable", nodeId: "choice" });
  const failed = fold(...records, new RunFailedRecord(unreachable));
  expect(nodeCalls(failed, "heard")[0]).toMatchObject({ state: "closed", closedReason: "failed", closedSeq: 5 });
});

test("run_resumed closes its closed_calls crashed and drops pending take commits", () => {
  const w = fold(
    ...START,
    new NodeStartedRecord("agent"),
    pending("agent", 1, "r/agent/1/0", { tool_call_id: "c1" }),
    new RunResumedRecord(["agent"], 2, ["r/agent/1/0"]),
  );
  expect(nodeCalls(w, "agent")[0]).toMatchObject({ state: "closed", closedReason: "crashed", closedSeq: 4 });
});

test("a node waiting on two host calls is wakeable only when both settle", () => {
  const w = fold(
    ...START,
    pending("agent", 1, "r/a/0"),
    pending("agent", 2, "r/a/1"),
    new NodeWaitingRecord("agent", ["r/a/0", "r/a/1"]),
    answer("agent", 3, "r/a/0"),
  );
  expect(isWakeable(w, "agent")).toBe(false);
  expect(wakeableNodes(w)).toEqual([]);
  applyWaitsRecord(w, { seq: 6, record: answer("agent", 4, "r/a/1") });
  expect(isWakeable(w, "agent")).toBe(true);
  expect(isWakeable(w, "nobody")).toBe(false);
});

const T9 = "2026-10-24T09:00:00.000Z";
const T10 = "2026-10-24T10:00:00.000Z";
const NOW = Date.UTC(2026, 9, 24, 9, 30);

test("dueTimeouts names the waiting nodes a timeout would make wakeable", () => {
  const w = fold(
    ...START,
    sleepWait("nap", T9),
    sleepWait("later", T10),
    takeWait("heard", "one", "msgs", T9),
    send("msgs", "x"),
    pending("agent", 1, "r/a/0", { deadline: T9 }),
    pending("agent", 2, "r/a/1"),
    new NodeWaitingRecord("agent", ["r/a/0", "r/a/1"]),
    pending("ask", 1, "r/ask/1", { deadline: T9 }),
    new NodeWaitingRecord("ask", ["r/ask/1"]),
  );
  // heard has an assigned event, so it is answered, never due; agent's r/a/0 is past due, and its
  // other open call doesn't hold the wake back.
  const due = new Map([["nap", ["r/nap"]], ["agent", ["r/a/0"]], ["ask", ["r/ask/1"]]]);
  expect(dueTimeouts(w, NOW)).toEqual(due);
  expect(dueTimeouts(w, Date.UTC(2026, 9, 24, 8))).toEqual(new Map());
  expect(dueTimeouts(w, Date.parse(T9))).toEqual(due);
});

test("wakeAt is the earliest open deadline of a waiting node", () => {
  expect(wakeAt(fold(...START))).toBeNull();
  expect(wakeAt(fold(...START, takeWait("heard", "one")))).toBeNull();
  expect(wakeAt(fold(...START, sleepWait("later", T10), sleepWait("nap", T9)))).toBe(T9);
  // An answered take's deadline no longer counts, nor a running node's call.
  expect(wakeAt(fold(...START, takeWait("heard", "one", "msgs", T9), send("msgs", "x"), sleepWait("later", T10)))).toBe(T10);
  expect(wakeAt(fold(...START, new NodeStartedRecord("ask"), pending("ask", 1, "r/ask/1", { deadline: T9 })))).toBeNull();
  expect(wakeAt(fold(...START, sleepWait("nap", T9), new NodeWokenRecord("nap", ["r/nap"])))).toBeNull();
});

test("wakeAt of a waiting run's WaitInfos is the state's", () => {
  const cases = [
    fold(...START),
    fold(...START, sleepWait("later", T10), sleepWait("nap", T9)),
    fold(...START, takeWait("heard", "one", "msgs", T9), send("msgs", "x"), sleepWait("later", T10)),
    fold(...START, new NodeStartedRecord("ask"), pending("ask", 1, "r/ask/1", { deadline: T9 })),
  ];
  expect(cases.map((w) => wakeAt(waitInfos(w)))).toEqual([null, T9, T10, null]);
  expect(cases.map((w) => wakeAt(waitInfos(w)))).toEqual(cases.map((w) => wakeAt(w)));
});

test("waitInfos lists each waiting node's calls, settled or not", () => {
  const w = fold(...START, takeWait("heard", "one"), sleepWait("nap", T9), send("msgs", "x"), pending("ask", 1, "r/ask/1"), new NodeWaitingRecord("ask", ["r/ask/1"]));
  expect(waitInfos(w)).toEqual([
    { node: "heard", callId: "r/heard", tool: "take", inbox: "msgs", deadline: null, settled: true, held: false },
    { node: "nap", callId: "r/nap", tool: "sleep", inbox: null, deadline: T9, settled: false, held: false },
    { node: "ask", callId: "r/ask/1", tool: "ask", inbox: null, deadline: null, settled: false, held: false },
  ]);
  expect(waitInfos(fold(...START))).toEqual([]);
});

const AT9 = Date.UTC(2026, 9, 24, 9);
const takeOne = (timeoutSeconds: number | null = null): WaitRequest => ({ tool: "take", inbox: "msgs", mode: "one", timeoutSeconds });
const takeAll = (timeoutSeconds: number | null = null): WaitRequest => ({ tool: "take", inbox: "msgs", mode: "all", timeoutSeconds });
const sleepFor = (forSeconds: number): WaitRequest => ({ tool: "sleep", until: null, forSeconds });
const sleepUntil = (until: string): WaitRequest => ({ tool: "sleep", until, forSeconds: null });

test.each<[string, RunRecord[], WaitRequest, unknown]>([
  ["unread x, y; take one", [send("msgs", "x"), send("msgs", "y")], takeOne(), { kind: "take", commit: { inbox: "msgs", events: [2], closed: false } }],
  ["unread x, y; take all", [send("msgs", "x"), send("msgs", "y")], takeAll(), { kind: "take", commit: { inbox: "msgs", events: [2, 3], closed: false } }],
  ["unread x on a closed inbox; take all", [send("msgs", "x"), new InboxClosedRecord("msgs")], takeAll(), { kind: "take", commit: { inbox: "msgs", events: [2], closed: true } }],
  [
    "unread x, y on a closed inbox; take one",
    [send("msgs", "x"), send("msgs", "y"), new InboxClosedRecord("msgs")],
    takeOne(),
    { kind: "take", commit: { inbox: "msgs", events: [2], closed: false } },
  ],
  ["a closed empty inbox; take one with a timeout", [new InboxClosedRecord("msgs")], takeOne(60), { kind: "take", commit: { inbox: "msgs", events: [], closed: true } }],
  ["an empty inbox; timeout 0", [], takeOne(0), { kind: "take", commit: { inbox: "msgs", events: [], closed: false } }],
  [
    "an empty inbox; take all for 1800 s",
    [],
    takeAll(1800),
    { kind: "wait", entry: { callId: "r/heard", tool: "take", inbox: "msgs", mode: "all", deadline: "2026-10-24T09:30:00.000Z" } },
  ],
  [
    "an empty inbox; take one, no timeout",
    [],
    takeOne(),
    { kind: "wait", entry: { callId: "r/heard", tool: "take", inbox: "msgs", mode: "one", deadline: null } },
  ],
  [
    "unread x held by another pending take commit",
    [send("msgs", "x"), new NodeStartedRecord("other"), takeCommit("other", [2])],
    takeOne(),
    { kind: "wait", entry: { callId: "r/heard", tool: "take", inbox: "msgs", mode: "one", deadline: null } },
  ],
  [
    "sleep for 90 s",
    [],
    sleepFor(90),
    { kind: "wait", entry: { callId: "r/heard", tool: "sleep", inbox: null, mode: null, deadline: "2026-10-24T09:01:30.000Z" } },
  ],
  [
    "sleep until tomorrow",
    [],
    sleepUntil("2026-10-25T00:00:00.000Z"),
    { kind: "wait", entry: { callId: "r/heard", tool: "sleep", inbox: null, mode: null, deadline: "2026-10-25T00:00:00.000Z" } },
  ],
  ["sleep until a past time", [], sleepUntil("2026-10-24T08:00:00.000Z"), { kind: "slept" }],
  ["sleep until now", [], sleepUntil("2026-10-24T09:00:00.000Z"), { kind: "slept" }],
  ["sleep for 0 s", [], sleepFor(0), { kind: "slept" }],
])("decideWait: %s", (_name, records, request, decision) => {
  const w = fold(...START, ...records);
  expect(decideWait(w, "heard", "r/heard", request, AT9)).toEqual(decision as never);
});

test("decideWait refuses a sleep until a time that isn't a record time", () => {
  expect(() => decideWait(fold(...START), "nap", "r/nap", sleepUntil("tomorrow"), AT9)).toThrow(
    "sleep until must be a UTC time such as 2026-10-20T14:02:11.123Z, found 'tomorrow'",
  );
});

test("decideWait reuses a held take or sleep call", () => {
  const answered = fold(...START, takeWait("heard", "one"), send("msgs", "x"), new NodeWokenRecord("heard"));
  expect(decideWait(answered, "heard", "r/heard", takeOne(), AT9)).toEqual({ kind: "take", commit: { inbox: "msgs", events: [3], closed: false } });
  const all = fold(...START, takeWait("heard", "all"), send("msgs", "x"), send("msgs", "y"), new InboxClosedRecord("msgs"), new NodeWokenRecord("heard"));
  expect(decideWait(all, "heard", "r/heard", takeAll(), AT9)).toEqual({ kind: "take", commit: { inbox: "msgs", events: [3, 4], closed: true } });
  // take: one with a later unread event: the inbox is closed, but not drained.
  const later = fold(...START, takeWait("heard", "one"), send("msgs", "x"), send("msgs", "y"), new InboxClosedRecord("msgs"), new NodeWokenRecord("heard"));
  expect(decideWait(later, "heard", "r/heard", takeOne(), AT9)).toEqual({ kind: "take", commit: { inbox: "msgs", events: [3], closed: false } });
  const byClose = fold(...START, takeWait("heard", "one"), new InboxClosedRecord("msgs"), new NodeWokenRecord("heard"));
  expect(decideWait(byClose, "heard", "r/heard", takeOne(), AT9)).toEqual({ kind: "take", commit: { inbox: "msgs", events: [], closed: true } });
  const timedOut = fold(...START, takeWait("heard", "one", "msgs", T9), new NodeWokenRecord("heard", ["r/heard"]), send("msgs", "x"));
  expect(decideWait(timedOut, "heard", "r/heard", takeOne(60), AT9)).toEqual({ kind: "take", commit: { inbox: "msgs", events: [], closed: false } });
  const slept = fold(...START, sleepWait("heard", T9), new NodeWokenRecord("heard", ["r/heard"]));
  expect(decideWait(slept, "heard", "r/heard", sleepFor(60), AT9)).toEqual({ kind: "slept" });
});

test("decideWait refuses a call still open or one that isn't a take or sleep", () => {
  expect(() => decideWait(fold(...START, takeWait("heard", "one")), "heard", "r/heard", takeOne(), AT9)).toThrow(
    "call 'r/heard' is still open; its node can't decide its wait",
  );
  const ask = fold(...START, pending("heard", 1, "r/heard"));
  expect(() => decideWait(ask, "heard", "r/heard", takeOne(), AT9)).toThrow("call 'r/heard' isn't a take or sleep (tool 'ask')");
  const cancelled = fold(...START, takeWait("heard", "one"), new RunCancelledRecord());
  expect(() => decideWait(cancelled, "heard", "r/heard", takeOne(), AT9)).toThrow("call 'r/heard' was closed (cancelled)");
});

test.each(Object.entries(WAIT_LOGS))("the fold resumes from its JSON form at every cut: %s", (_name, scenario) => {
  const records = [...runStart(), ...scenario];
  const whole = JSON.stringify(fold(...records));
  for (let k = 1; k < records.length; k++) {
    const head = fold(...records.slice(0, k));
    const resumed = WaitsState.fromJSON(parseJson(logJson(head.toJSON()), "plain") as never);
    records.slice(k).forEach((record, index) => applyWaitsRecord(resumed, { seq: k + index, record }));
    expect(JSON.stringify(resumed)).toBe(whole);
  }
});

test.each<[string, unknown, string]>([
  ["not an object", [], "waits JSON must be an object"],
  ["a missing key", { ...new WaitsState().toJSON(), calls: undefined }, "waits JSON must hold exactly waiting, calls, inboxes, interrupts, stops, lastPickup, lastFrontier, inputsCommitted, lastWoken, pendingTakes, replies, honored, interruptInboxes and appliedStops"],
  ["an extra key", { ...new WaitsState().toJSON(), starts: [] }, "waits JSON must hold exactly waiting, calls, inboxes, interrupts, stops, lastPickup, lastFrontier, inputsCommitted, lastWoken, pendingTakes, replies, honored, interruptInboxes and appliedStops"],
  ["a map that isn't entries", { ...new WaitsState().toJSON(), calls: {} }, "waits JSON calls must be an array of [key, value] entries"],
  ["an entry with a non-text key", { ...new WaitsState().toJSON(), interrupts: [[1, 2]] }, "waits JSON interrupts must be an array of [key, value] entries"],
  ["a seq that isn't an integer", { ...new WaitsState().toJSON(), lastWoken: [["a", "3"]] }, "waits JSON lastWoken 'a' must be an integer"],
  ["honored that isn't node ids", { ...new WaitsState().toJSON(), honored: [1] }, "waits JSON honored must be an array of node ids"],
  ["an interrupt inbox that isn't a name", { ...new WaitsState().toJSON(), interruptInboxes: [["a", 1]] }, "waits JSON interruptInboxes 'a' must be an inbox name"],
  ["an applied Stop that isn't a seq", { ...new WaitsState().toJSON(), appliedStops: [["a", "m"]] }, "waits JSON appliedStops 'a' must be an integer"],
  ["a call that isn't an object", { ...new WaitsState().toJSON(), calls: [["r/a", 1]] }, "waits JSON calls 'r/a' must be a call"],
  ["a call with an unknown state", { ...new WaitsState().toJSON(), calls: [["r/a", { ...callJson(), state: "lost" }]] }, "waits JSON calls 'r/a' must be a call"],
  [
    "a closed call that doesn't say which record closed it",
    { ...new WaitsState().toJSON(), calls: [["r/a", { ...callJson(), state: "closed", closedReason: "cancelled", closedSeq: null }]] },
    "waits JSON calls 'r/a' must be a call",
  ],
  ["an inbox without its queue", { ...new WaitsState().toJSON(), inboxes: [["msgs", { closed: false, absorbing: [] }]] }, "waits JSON inboxes 'msgs' must be an inbox"],
  ["a waiting node without call ids", { ...new WaitsState().toJSON(), waiting: [["a", { seq: 3, steerInbox: null }]] }, "waits JSON waiting 'a' must be a waiting node"],
  ["a pending take without events", { ...new WaitsState().toJSON(), pendingTakes: [["a", { seq: 3, inbox: "msgs", closed: false }]] }, "waits JSON pendingTakes 'a' must be a take commit"],
  ["a non-text frontier", { ...new WaitsState().toJSON(), lastFrontier: 3 }, "waits JSON lastFrontier must be a string or null"],
  ["a non-boolean flag", { ...new WaitsState().toJSON(), inputsCommitted: "yes" }, "waits JSON inputsCommitted must be a boolean"],
])("WaitsState.fromJSON refuses %s", (_name, json, message) => {
  expect(() => WaitsState.fromJSON(json as never)).toThrow(new RangeError(message));
});

/** A registered call's JSON form. */
function callJson(): Record<string, unknown> {
  return JSON.parse(JSON.stringify(nodeCalls(fold(...START, takeWait("a", "one")), "a")[0]));
}

test("wakeAt is the earliest of a take's timeout, a sleep and an ask's timeout", () => {
  const take = "2026-10-24T09:05:00.000Z";
  const sleep = "2026-10-24T09:03:00.000Z";
  const ask = "2026-10-24T09:04:00.000Z";
  const w = fold(
    ...START,
    takeWait("heard", "one", "msgs", take),
    sleepWait("nap", sleep),
    pending("ask", 1, "r/ask/1", { deadline: ask }),
    new NodeWaitingRecord("ask", ["r/ask/1"]),
  );
  expect(wakeAt(w)).toBe(sleep);
  applyWaitsRecord(w, { seq: 6, record: new NodeWokenRecord("nap", ["r/nap"]) });
  expect(wakeAt(w)).toBe(ask);
  applyWaitsRecord(w, { seq: 7, record: answer("ask", 2, "r/ask/1") });
  expect(wakeAt(w)).toBe(take);
  // Across a year and a month boundary, text order is still time order.
  const early = fold(...START, sleepWait("a", "2026-12-31T23:59:59.999Z"), sleepWait("b", "2027-01-01T00:00:00.000Z"));
  expect(wakeAt(early)).toBe("2026-12-31T23:59:59.999Z");
});

test.each<[unknown, typeof RangeError | typeof TypeError]>([
  ["tomorrow", RangeError],
  ["2026-10-24T09:00:00Z", RangeError],
  ["2026-02-30T00:00:00.000Z", RangeError],
  [5n, TypeError],
])("a pending step's deadline that isn't a record time is refused: %p", (deadline, cls) => {
  expect(() => fold(...START, pending("ask", 1, "r/ask/1", { deadline }))).toThrow(cls);
});

test("a pending step without a deadline, or with a null one, has none", () => {
  const w = fold(...START, pending("ask", 1, "r/ask/1"), pending("ask", 2, "r/ask/2", { deadline: null }));
  expect(nodeCalls(w, "ask").map((call) => call.deadline)).toEqual([null, null]);
});

test("a resume keeps an orphan take commit's events from the takes already waiting; its node takes them back", () => {
  // seq 2: s; 3: a starts; 4: a's inline commit holds s; 5, 6: b and c wait, nothing left to read;
  // 7: the resume keeps s for a, which reads it again, as without the crash; 8: a later send goes to b.
  const records = [
    ...START,
    send("msgs", "s"),
    new NodeStartedRecord("a"),
    takeCommit("a", [2]),
    takeWait("b", "one"),
    takeWait("c", "one"),
    new RunResumedRecord(["a"], 0),
  ];
  const w = fold(...records, send("msgs", "t"));
  expect([w.calls.get("r/b")!.assigned, w.calls.get("r/c")!.assigned, unreadEvents(w).get("msgs")]).toEqual([[8], [], [2]]);
  expect(decideWait(w, "a", "r/a", takeOne(), AT9)).toEqual({ kind: "take", commit: { inbox: "msgs", events: [2], closed: false } });
  // Settled without them, the node frees them for the takes waiting, oldest wait first.
  const settled = fold(...records, new NodeRoutedRecord("a", "go"));
  expect([settled.calls.get("r/b")!.assigned, settled.calls.get("r/c")!.assigned, unreadEvents(settled)]).toEqual([[2], [], new Map()]);
});

test("events freed when a take's node settles without its commit go to waiting takes", () => {
  const w = fold(
    ...START,
    send("msgs", "s"),
    send("msgs", "t"),
    new NodeStartedRecord("a"),
    takeCommit("a", [2, 3]),
    takeWait("b", "all"),
    new NodeRoutedRecord("a", "go"),
  );
  expect(w.calls.get("r/b")!.assigned).toEqual([2, 3]);
  expect(unreadEvents(w)).toEqual(new Map());
});

/** A take of inboxes `msgs` and `queue`, in that order. */
const BOTH = ["msgs", "queue"] as const;
const bothWait = (node: string, mode: "one" | "all", deadline: string | null = null) =>
  new NodeWaitingRecord(node, [`r/${node}`], { waits: [{ callId: `r/${node}`, tool: "take", inbox: BOTH, mode, deadline }] });
const bothRequest = (mode: "one" | "all", timeoutSeconds: number | null = null): WaitRequest => ({
  tool: "take",
  inbox: BOTH,
  mode,
  timeoutSeconds,
});

test("a take of two inboxes wakes for a send to either; take: one leaves both after one", () => {
  // seq 2: the wait; 3: to queue, taken; 4: to msgs, unread.
  const w = fold(...START, bothWait("a", "one"), send("queue", "q"), send("msgs", "m"));
  expect(nodeCalls(w, "a")[0]).toMatchObject({ state: "answered", assigned: [3], assignedInboxes: ["queue"] });
  expect(unreadEvents(w)).toEqual(new Map([["msgs", [4]]]));
  expect([w.inboxes.get("msgs")!.absorbing, w.inboxes.get("queue")!.absorbing]).toEqual([[], []]);
  expect(decideWait(w, "a", "r/a", bothRequest("one"), AT9)).toEqual({ kind: "take", commit: { inbox: BOTH, events: [3], closed: [] } });
});

test("a take of two inboxes, take: all, takes every send of both in seq order", () => {
  const w = fold(...START, bothWait("a", "all"), send("msgs", "m1"), send("queue", "q"), send("msgs", "m2"));
  expect(nodeCalls(w, "a")[0]).toMatchObject({ assigned: [3, 4, 5], assignedInboxes: ["msgs", "queue", "msgs"] });
  expect(withdrawableEvents(w, "msgs")).toEqual([3, 5]);
  expect(withdrawableEvents(w, "queue")).toEqual([4]);
});

test("a new take of two inboxes reads the oldest unread send of either, or all of them in seq order", () => {
  const w = fold(...START, send("queue", "q"), send("msgs", "m"), new InboxClosedRecord("queue"));
  expect(decideWait(w, "a", "r/a", bothRequest("one"), AT9)).toEqual({ kind: "take", commit: { inbox: BOTH, events: [2], closed: ["queue"] } });
  expect(decideWait(w, "a", "r/a", bothRequest("all"), AT9)).toEqual({ kind: "take", commit: { inbox: BOTH, events: [2, 3], closed: ["queue"] } });
  // Nothing to read: it waits on the open inbox, and takes nothing at once only when both are closed.
  const empty = fold(...START, new InboxClosedRecord("queue"));
  expect(decideWait(empty, "a", "r/a", bothRequest("one"), AT9)).toMatchObject({ kind: "wait", entry: { inbox: BOTH } });
  expect(decideWait(empty, "a", "r/a", bothRequest("one", 0), AT9)).toEqual({ kind: "take", commit: { inbox: BOTH, events: [], closed: ["queue"] } });
  applyWaitsRecord(empty, { seq: 3, record: new InboxClosedRecord("msgs") });
  expect(decideWait(empty, "a", "r/a", bothRequest("one"), AT9)).toEqual({ kind: "take", commit: { inbox: BOTH, events: [], closed: BOTH } });
});

test("a close answers a waiting take of two inboxes only once both are closed", () => {
  const w = fold(...START, bothWait("a", "one"), new InboxClosedRecord("msgs"));
  expect(isWakeable(w, "a")).toBe(false);
  expect(w.inboxes.get("queue")!.absorbing).toEqual(["r/a"]);
  applyWaitsRecord(w, { seq: 4, record: new InboxClosedRecord("queue") });
  expect(nodeCalls(w, "a")[0]).toMatchObject({ state: "answered", closedInbox: true });
  expect(decideWait(w, "a", "r/a", bothRequest("one"), AT9)).toEqual({ kind: "take", commit: { inbox: BOTH, events: [], closed: BOTH } });
});

test("a take of two inboxes waiting while one is closed absorbs from the other only", () => {
  const w = fold(...START, new InboxClosedRecord("msgs"), bothWait("a", "all"));
  expect([w.inboxes.get("msgs")!.absorbing, w.inboxes.get("queue")!.absorbing]).toEqual([[], ["r/a"]]);
});

test("a timed-out take of two inboxes takes nothing and names the closed one", () => {
  const w = fold(...START, bothWait("a", "one", T9), new InboxClosedRecord("msgs"), new NodeWokenRecord("a", ["r/a"]));
  expect(w.inboxes.get("queue")!.absorbing).toEqual([]);
  expect(decideWait(w, "a", "r/a", bothRequest("one"), AT9)).toEqual({ kind: "take", commit: { inbox: BOTH, events: [], closed: ["msgs"] } });
});

test("a withdraw from one inbox leaves a take of two the other's send; left with none, it reads the oldest unread", () => {
  // seq 2: the wait (all); 3: to msgs; 4: to queue; 5: msgs's send taken back.
  const kept = fold(...START, bothWait("a", "all"), send("msgs", "m"), send("queue", "q"), new InboxWithdrawnRecord("msgs", [3]));
  expect(nodeCalls(kept, "a")[0]).toMatchObject({ state: "answered", assigned: [4], assignedInboxes: ["queue"] });
  // seq 3: to queue, taken (one); 4: to msgs, unread; 5: queue's send taken back, so it reads 4.
  const reread = fold(...START, bothWait("a", "one"), send("queue", "q"), send("msgs", "m"), new InboxWithdrawnRecord("queue", [3]));
  expect(nodeCalls(reread, "a")[0]).toMatchObject({ state: "answered", assigned: [4], assignedInboxes: ["msgs"] });
  expect(unreadEvents(reread)).toEqual(new Map());
  // With nothing else to read it waits again on both.
  const again = fold(...START, bothWait("a", "one"), send("queue", "q"), new InboxWithdrawnRecord("queue", [3]));
  expect(nodeCalls(again, "a")[0]).toMatchObject({ state: "open", assigned: [] });
  expect([again.inboxes.get("msgs")!.absorbing, again.inboxes.get("queue")!.absorbing]).toEqual([["r/a"], ["r/a"]]);
});

test("after a withdraw, a take of two inboxes gives up what it kept, and the take that waited first is first in line", () => {
  // seq 2: b waits on msgs (one); 3: a on both (all); 4: m1 to b; 5, 6: m2 and m3 to a; 7: m1 and m2
  // taken back, so a gives up m3, which goes to b; 8: m4 goes to a.
  const w = fold(...START, takeWait("b", "one"), bothWait("a", "all"), send("msgs", "m1"), send("msgs", "m2"), send("msgs", "m3"));
  applyWaitsRecord(w, { seq: 7, record: new InboxWithdrawnRecord("msgs", [4, 5]) });
  expect(nodeCalls(w, "b")[0]).toMatchObject({ state: "answered", assigned: [6] });
  expect(nodeCalls(w, "a")[0]).toMatchObject({ state: "open", assigned: [] });
  applyWaitsRecord(w, { seq: 8, record: send("msgs", "m4") });
  expect(nodeCalls(w, "a")[0]).toMatchObject({ state: "answered", assigned: [8], assignedInboxes: ["msgs"] });
});

test("after a withdraw, a take of two inboxes keeps what it holds from a closed one", () => {
  // seq 3: q to queue; 4: m to msgs, both to a; 5: queue closes; 6: m taken back.
  const w = fold(...START, bothWait("a", "all"), send("queue", "q"), send("msgs", "m"), new InboxClosedRecord("queue"));
  applyWaitsRecord(w, { seq: 6, record: new InboxWithdrawnRecord("msgs", [4]) });
  expect(nodeCalls(w, "a")[0]).toMatchObject({ state: "answered", assigned: [3], assignedInboxes: ["queue"] });
  expect(w.inboxes.get("msgs")!.absorbing).toEqual(["r/a"]);
});

test("an inline take of two inboxes holds its events until its success removes them from each", () => {
  const records = [
    ...START,
    send("msgs", "m"),
    send("queue", "q"),
    new NodeStartedRecord("heard"),
    new PoolCommitRecord("heard", "heard", null, { take: { inbox: BOTH, events: [2, 3], closed: [] } }),
  ];
  const w = fold(...records);
  expect([availableUnread(w, "msgs"), availableUnread(w, "queue")]).toEqual([[], []]);
  applyWaitsRecord(w, { seq: 6, record: new NodeSucceededRecord("heard", 5) });
  expect(unreadEvents(w)).toEqual(new Map());
});

test("a resume keeps an inline take of two inboxes for its node: no withdraw reaches its events, and the take waiting reads neither", () => {
  // seq 2: m; 3: q; 4: a starts; 5: a's commit holds both; 6: b waits on both; 7: the resume.
  const w = fold(
    ...START,
    send("msgs", "m"),
    send("queue", "q"),
    new NodeStartedRecord("a"),
    new PoolCommitRecord("a", "a", null, { take: { inbox: BOTH, events: [2, 3], closed: [] } }),
    bothWait("b", "one"),
    new RunResumedRecord(["a"], 2),
  );
  expect([withdrawableEvents(w, "msgs"), withdrawableEvents(w, "queue")]).toEqual([[], []]);
  expect(nodeCalls(w, "b")[0]).toMatchObject({ state: "open", assigned: [] });
  expect(decideWait(w, "a", "r/a", bothRequest("all"), AT9)).toEqual({ kind: "take", commit: { inbox: BOTH, events: [2, 3], closed: [] } });
});

test("the JSON form keeps a take of two inboxes and its assignments", () => {
  const w = fold(...START, bothWait("a", "all"), send("queue", "q"), new NodeStartedRecord("b"));
  applyWaitsRecord(w, { seq: 5, record: new PoolCommitRecord("b", "b", null, { take: { inbox: BOTH, events: [], closed: [] } }) });
  const back = WaitsState.fromJSON(JSON.parse(JSON.stringify(w.toJSON())));
  expect(back.toJSON()).toEqual(w.toJSON());
  expect(back.calls.get("r/a")).toMatchObject({ inbox: BOTH, assigned: [3], assignedInboxes: ["queue"] });
});
