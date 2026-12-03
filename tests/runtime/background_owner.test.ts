/**
 * A process's owner of background calls: it adopts a call that moved, and sends its end once as a
 * keyed note signed by the call's label, cut to fit the run's limits, and again while the log is
 * busy, on its own timers.
 */

import { afterAll, expect, test } from "bun:test";
import { appendFileSync, chmodSync, existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Failure } from "../../src/diagnostics.ts";
import type { Message } from "../../src/llm/messages.ts";
import type { AdoptedCall, CallEnd } from "../../src/nodes/base.ts";
import { isLocked, lockFile, type Scheduler, virtualScheduler, withWarnings } from "../../src/platform.ts";
import { BackgroundState } from "../../src/runtime/background.ts";
import { BackgroundCancelled, type BackgroundCancelWhy, BackgroundDetached, BackgroundTimedOut } from "../../src/tools/background.ts";
import { freeLeases, leasePath } from "../../src/runtime/background_lease.ts";
import {
  type BackgroundDeliver,
  BackgroundOwners,
  type BackgroundOwnersOptions,
  type LogOwner,
  type NoteEvent,
  type OwnerSegment,
} from "../../src/runtime/background_owner.ts";
import type { DeliveryOp } from "../../src/runtime/engine.ts";
import {
  BackgroundCancelledRecord,
  BackgroundSettledRecord,
  canonicalTyped,
  encodeRecord,
  InboxWithdrawnRecord,
  InterruptedRecord,
  NodeStepRecord,
  NodeWaitingRecord,
  PoolCommitRecord,
  RecordEnvelope,
  RunCancelledRecord,
  RunFailedRecord,
  type RunRecord,
  SCHEMA_VERSION,
} from "../../src/runtime/log.ts";
import { DeliveryRefused, type DeliveryRefusal } from "../../src/runtime/state.ts";
import { applyWaitsRecord, WaitsState } from "../../src/runtime/waits.ts";
import { settleTicks, until } from "../helpers/background_flows.ts";

/** A call's handle. */
const H = "r/chat/1/0";
/** Three logs, by their real paths. */
const LOG = "/runs/r.jsonl";
const OTHER_LOG = "/runs/q.jsonl";
const LOG2 = "/runs/s.jsonl";
/** The run's recorded limits that cut a note. */
const LIMITS = { noteChars: 16_000, maxEventBytes: 1024 * 1024, maxNotes: 20 };
/** What the segment that moved run `r` gives its owner. */
const SEGMENT: OwnerSegment = { runId: "r", log: LOG, delivery: {}, scheduler: virtualScheduler(0), limits: LIMITS, watchSeconds: 1 };
/** A lease that holds nothing, for logs that aren't files. */
const NO_LEASE = () => ({ release() {} });
/** The handles of this file's calls that `log` still has: it runs them, or still sends their ends. */
const liveOf = (log: LogOwner) => [H, "r/chat/1/1", "r/chat/1/2"].filter((handle) => log.adopted(handle) !== null);
/** A plain end. */
const END: CallEnd = { outcome: "done", text: "exit 0", result: "exit 0" };

/** The call `build 1` of `chat`, which ends when `ended` settles. */
function buildCall(ended: Promise<CallEnd>, startedAt = 0): AdoptedCall {
  return { handle: H, inbox: "m", tool: "build", label: "build 1", node: "chat", startedAt, timeLimitS: null, ended, progress: () => null, abort: () => {} };
}

/**
 * A `BackgroundOwners` whose `deliver` records each op and lands it, unless `options` gives
 * another, with owner ids `o1`, `o2`, … and a virtual scheduler as its timers.
 */
function owners(options: Partial<BackgroundOwnersOptions> = {}) {
  const sent: DeliveryOp[] = [];
  let ids = 0;
  const deliver: BackgroundDeliver = async (_log, op) => {
    sent.push(op);
    return { seq: 20 + sent.length };
  };
  const made = new BackgroundOwners({ deliver, newOwnerId: () => `o${++ids}`, timers: virtualScheduler(0), lease: NO_LEASE, ...options });
  return { owners: made, sent };
}

test("an adopted call's end is sent once, keyed and signed by its label", async () => {
  const { owners: background, sent } = owners();
  const log = background.forLog(LOG, SEGMENT);
  expect([log.owner(), log.owner()]).toEqual(["o1", "o1"]);
  expect(background.forLog(OTHER_LOG, SEGMENT).owner()).toBe("o2");
  expect(background.forLog(LOG, SEGMENT)).toBe(log);
  const ended = Promise.withResolvers<CallEnd>();
  log.adopt(buildCall(ended.promise));
  expect(liveOf(log)).toEqual([H]);
  ended.resolve(END);
  await log.settledAll();
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({
    kind: "send",
    inbox: "m",
    key: `background:${H}:end`,
    background: { handle: H, outcome: "done", result: "exit 0" },
  });
  expect(sent[0]!.by).toEqual({ kind: "tool", name: "build", run: "r", node: "chat" });
  expect((sent[0] as { event: Message }).event).toMatchObject({ role: "user", author: "build 1" });
  expect(liveOf(log)).toEqual([]);
});

test("the owner sends with the delivery options, the clock and the limits of the segment that last moved the run", async () => {
  const seen: [unknown, DeliveryOp][] = [];
  const { owners: background } = owners({
    deliver: async (_log, op, options) => {
      seen.push([options, op]);
      return { seq: 1 };
    },
  });
  const log = background.forLog(LOG, SEGMENT);
  const ended = Promise.withResolvers<CallEnd>();
  log.adopt(buildCall(ended.promise, 1_000));
  const limits = { ...LIMITS, noteChars: 4 };
  background.forLog(LOG, { ...SEGMENT, delivery: { second: true }, scheduler: virtualScheduler(9_000), limits });
  ended.resolve(END);
  await log.settledAll();
  const [[options, op]] = seen as [[unknown, DeliveryOp & { event: { parts: { text: string }[] } }]];
  expect(options).toEqual({ second: true });
  expect(op.event.parts[0]!.text).toBe(`build 1 (handle \`${H}\`) ended after 8 s: done.\n\nexit\n… cut at 4 characters; background_wait with its handle returns all of it`);
});

/** Adopt `build 1` on `log`, ended as `end`, and wait until the owner is done with it. */
async function adoptAndEnd(log: LogOwner, end: CallEnd): Promise<void> {
  log.adopt(buildCall(Promise.resolve(end)));
  await log.settledAll();
}

/** `scheduler`, recording in `sleeps` the milliseconds of each sleep. */
function recordingSleeps(scheduler: Scheduler, sleeps: number[]): Scheduler {
  return { now: () => scheduler.now(), sleep: (ms, signal) => (sleeps.push(ms), scheduler.sleep(ms, signal)) };
}

/** A `deliver` that finds the log busy `times` times, then refuses for `reason`; `calls` counts its calls. */
function refusingAfter(times: number, reason: DeliveryRefusal) {
  const deliver = Object.assign(
    async () => {
      deliver.calls++;
      if (deliver.calls <= times) return { busy: true } as const;
      throw new DeliveryRefused(reason, `refused: ${reason}`);
    },
    { calls: 0 },
  );
  return deliver;
}

test("a note to a busy log is sent again, from 100 ms doubling to 5 s, on the owner's timers", async () => {
  let busy = 7;
  const deliver: BackgroundDeliver = async () => (busy-- > 0 ? { busy: true } : { seq: 30 });
  const sleeps: number[] = [];
  const timers = recordingSleeps(virtualScheduler(0), sleeps);
  const segmentSleeps: number[] = [];
  const scheduler = recordingSleeps(virtualScheduler(0), segmentSleeps);
  const log = new BackgroundOwners({ deliver, newOwnerId: () => "o1", timers, lease: NO_LEASE }).forLog(LOG, { ...SEGMENT, scheduler });
  await adoptAndEnd(log, END);
  expect(sleeps).toEqual([100, 200, 400, 800, 1600, 3200, 5000]);
  // The run's clock never moved for it.
  expect(segmentSleeps).toEqual([]);
  expect(busy).toBe(-1);
  // The run's end stops the retries.
  const stopped = refusingAfter(2, "ended");
  await adoptAndEnd(new BackgroundOwners({ deliver: stopped, newOwnerId: () => "o2", timers: virtualScheduler(0), lease: NO_LEASE }).forLog(LOG2, SEGMENT), END);
  expect(stopped.calls).toBe(3);
});

test.each<[DeliveryRefusal, "dropped" | "settled" | "warned" | "kept"]>([
  ["ended", "dropped"],
  ["settled", "dropped"],
  ["inbox_closed", "settled"],
  ["key_reused", "warned"],
  ["too_large", "kept"],
])("an end note refused %s is dropped at the call's settle, settles refused when it can never go, or stays open; nothing throws out of the owner", async (reason, how) => {
  const warnings: string[] = [];
  const sent: DeliveryOp[] = [];
  const deliver: BackgroundDeliver = async (_log, op) => {
    sent.push(op);
    if (op.kind === "send") throw new DeliveryRefused(reason, `refused: ${reason}`);
    return { seq: 30 };
  };
  const heard: NoteEvent[] = [];
  const log = owners({ deliver, warn: (text) => void warnings.push(text) }).owners.forLog(LOG, { ...SEGMENT, onNote: (note) => void heard.push(note) });
  await adoptAndEnd(log, END);
  const settles = sent.filter((op) => op.kind === "background_settled");
  const settling = how === "settled" || how === "warned";
  expect(settles).toEqual(settling ? [{ kind: "background_settled", handle: H, outcome: "done", delivered: "refused", result: "exit 0" }] : []);
  expect(heard.map((note) => [note.kind, note.seq])).toEqual(settling ? [["refused", 30]] : []);
  const why = `background call build 1 (handle '${H}')'s end note was refused (key_reused), so it settles refused: refused: key_reused`;
  const kept = `background call build 1 (handle '${H}') sent no end note, so it stays open: refused: too_large`;
  expect(warnings).toEqual(how === "warned" ? [why] : how === "kept" ? [kept] : []);
  // The call is no longer this owner's.
  expect(liveOf(log)).toEqual([]);
});

test("an end note refused inbox_closed whose call settled meanwhile settles nothing, warns nothing and tells no one", async () => {
  // C21's re-check: the run refuses the settle `settled`, and the owner drops it.
  const warnings: string[] = [];
  const ops: string[] = [];
  const deliver: BackgroundDeliver = async (_log, op) => {
    ops.push(op.kind);
    throw op.kind === "send" ? new DeliveryRefused("inbox_closed", "closed") : new DeliveryRefused("settled", "already settled");
  };
  const heard: NoteEvent[] = [];
  const log = owners({ deliver, warn: (text) => void warnings.push(text) }).owners.forLog(LOG, { ...SEGMENT, onNote: (note) => void heard.push(note) });
  await adoptAndEnd(log, END);
  expect([ops, warnings, heard, liveOf(log)]).toEqual([["send", "background_settled"], [], [], []]);
});

test("a note or an end whose text can't be made is refused or warned of, and the owner never rejects", async () => {
  const warnings: string[] = [];
  const { owners: background, sent } = owners({ warn: (text) => void warnings.push(text) });
  const log = background.forLog(LOG, SEGMENT);
  const ended = Promise.withResolvers<CallEnd>();
  log.adopt(buildCall(ended.promise));
  // A text that isn't a string, which no window passes: making the note throws.
  const refused = await log.note(H, 1 as never, false);
  expect([refused.sent, typeof refused.reason]).toEqual([false, "string"]);
  ended.resolve({ ...END, text: 1 as never });
  await log.settledAll();
  expect(sent).toEqual([]);
  expect(warnings).toEqual([expect.stringContaining(`background call build 1 (handle '${H}') sent no end note, so it stays open`)]);
});

test("a deliver or an end that fails is warned of, and nothing throws out of the owner", async () => {
  const warnings: string[] = [];
  const { owners: background } = owners({
    deliver: async () => {
      throw new Error("the disk is full");
    },
    warn: (text) => void warnings.push(text),
  });
  const log = background.forLog(LOG, SEGMENT);
  await adoptAndEnd(log, END);
  log.adopt(buildCall(Promise.reject(new Error("no end"))));
  await log.settledAll();
  expect(warnings).toEqual([
    `background call build 1 (handle '${H}') sent no end note, so it stays open: the disk is full`,
    `background call build 1 (handle '${H}') sent no end note, so it stays open: no end`,
  ]);
  expect(liveOf(log)).toEqual([]);
});

test("a warn that throws is caught, so the owner's end still never rejects", async () => {
  const warned: string[] = [];
  const { owners: background } = owners({
    deliver: refusingAfter(0, "inbox_closed"),
    warn: (text) => {
      warned.push(text);
      throw new Error("no sink");
    },
  });
  const log = background.forLog(LOG, SEGMENT);
  await adoptAndEnd(log, END);
  expect(warned).toHaveLength(1);
  expect(liveOf(log)).toEqual([]);
});

test("a call this owner still has is refused a second adoption, and adopted again once it is done", async () => {
  const { owners: background, sent } = owners();
  const log = background.forLog(LOG, SEGMENT);
  const ended = Promise.withResolvers<CallEnd>();
  log.adopt(buildCall(ended.promise));
  expect(() => log.adopt(buildCall(Promise.resolve(END)))).toThrow(new RangeError(`background call '${H}' is already adopted`));
  expect(liveOf(log)).toEqual([H]);
  ended.resolve(END);
  await log.settledAll();
  await adoptAndEnd(log, END);
  expect(sent).toHaveLength(2);
});

/** A run's calls signed `labels`, the first `r/chat/1/0`, all open. */
function mapWith(labels: readonly string[]): BackgroundState {
  const map = new BackgroundState();
  labels.forEach((label, index) => {
    const handle = `r/chat/1/${index}`;
    const call = { handle, inbox: "m", tool: "build", label, node: "chat", owner: "o1", attempt: 1, startedAt: 0, yieldSeq: 9 + index, moved: "window" };
    map.calls.set(handle, { ...call, moved: "window", state: "open", outcome: null, delivered: null, settledAt: null, why: null, notes: 0, sent: [], owed: [], endSent: null });
  });
  return map;
}

/** The labels of a run whose host names no one: `the user`, and no reserved stems. */
const LABELS = { people: ["the user"], reserved: {} };

test("labels are claimed at the yield: concurrent moves get distinct numbers, and a dropped move gives its back", () => {
  const log = owners().owners.forLog(LOG, SEGMENT);
  const map = mapWith(["build 1"]);
  const a = log.claimLabel("build", map, "build", "build", LABELS);
  const b = log.claimLabel("build", map, "build", "build", LABELS); // before a's yield commits
  expect([a.label, b.label]).toEqual(["build 2", "build 3"]);
  a.drop();
  const c = log.claimLabel("build", map, "build", "build", LABELS);
  expect(c.label).toBe("build 2");
  b.committed();
  expect(log.claimLabel("shell", map, "shell", "shell", LABELS).label).toBe("shell 1");
  // A label that ends in a number is claimed as it is.
  expect(log.claimLabel("shell 7", map, "shell", "shell", LABELS).label).toBe("shell 7");
});

test("a numbered label that reads as another call's falls back to the tool's name, numbered past it, with a warning", () => {
  const log = owners().owners.forLog(LOG, SEGMENT);
  const map = mapWith(["build 1"]);
  const warned: string[] = [];
  const labels = withWarnings(
    (message) => void warned.push(message),
    () => [
      log.claimLabel("Build 1", map, "deploy", "Build", LABELS).label,
      log.claimLabel("buiӏd 1", map, "build", "buiӏd", LABELS).label,
      log.claimLabel("ｂｕｉｌｄ 1", map, "build", "ｂｕｉｌｄ", LABELS).label,
    ],
  );
  expect(labels).toEqual(["deploy 1", "build 2", "build 3"]);
  expect(warned).toEqual([
    "a background call's label `Build 1` reads as `build 1`, another call's, so it is signed `deploy 1`",
    "a background call's label `buiӏd 1` reads as `build 1`, another call's, so it is signed `build 2`",
    "a background call's label `ｂｕｉｌｄ 1` reads as `build 1`, another call's, so it is signed `build 3`",
  ]);
});

test("a fallback label is checked against the run's people and reserved stems too", () => {
  const log = owners().owners.forLog(LOG, SEGMENT);
  const map = mapWith(["build 1"]);
  const warned: string[] = [];
  const labels = withWarnings(
    (message) => void warned.push(message),
    () => [
      // `deploy 1` reads as a person, so the fallback numbers past it.
      log.claimLabel("Build 1", map, "deploy", "Build", { people: ["Deploy 1"], reserved: {} }).label,
      // The tool's own name takes a stem kept for another tool, so its declared label signs the fallback.
      log.claimLabel("build 1", map, "shell", "sh", { people: [], reserved: { shell: ["terminal_run"] } }).label,
    ],
  );
  expect(labels).toEqual(["deploy 2", "sh 1"]);
  expect(warned).toEqual([
    "a background call's label `Build 1` reads as `build 1`, another call's, so it is signed `deploy 2`",
    "a background call's label `build 1` is already used, so it is signed `sh 1`",
  ]);
});

test("a label avoids the labels the host's signers give: the next free number, else the tool's name, with a warning", () => {
  const log = owners().owners.forLog(LOG, SEGMENT);
  const map = mapWith(["build 1"]);
  const labels = { ...LABELS, signers: () => ["build 2", "Deploy 1"] };
  const warned: string[] = [];
  const claimed = withWarnings(
    (message) => void warned.push(message),
    () => [
      log.claimLabel("build", map, "build", "build", labels).label,
      log.claimLabel("deploy 1", map, "deploy", "deploy", labels).label,
    ],
  );
  expect(claimed).toEqual(["build 3", "deploy 2"]);
  expect(warned).toEqual([
    "a background call's label `deploy 1` reads as `Deploy 1`, another sender's, so it is signed `deploy 2`",
  ]);
});

test("a stem's numbering skips a label that reads as another call's or a signer's, so the stem stays", () => {
  const log = owners().owners.forLog(LOG, SEGMENT);
  const warned: string[] = [];
  const signers = { ...LABELS, signers: () => ["Deploy 1"] };
  const claimed = withWarnings(
    (message) => void warned.push(message),
    () => [
      log.claimLabel("deploy", mapWith(["Deploy 1"]), "shell", "shell", LABELS).label,
      log.claimLabel("deploy", new BackgroundState(), "shell", "shell", signers).label,
    ],
  );
  expect(claimed).toEqual(["deploy 2", "deploy 3"]);
  expect(warned).toEqual([]);
});

test("warnOnce warns of each topic once per log, in the caller's context", () => {
  const { owners: background } = owners({ warn: () => { throw new Error("not the owner's sink"); } });
  const log = background.forLog(LOG, SEGMENT);
  const warned: string[] = [];
  withWarnings((message) => void warned.push(message), () => {
    log.warnOnce("inbox m", "first");
    log.warnOnce("inbox m", "again");
    log.warnOnce("inbox n", "other");
    background.forLog(LOG, SEGMENT).warnOnce("inbox m", "a later segment");
  });
  expect(warned).toEqual(["first", "other"]);
});

test("onNote hears each note that lands; the last given for the log wins, one left out keeps it, and null clears it", async () => {
  const heard: [string, NoteEvent][] = [];
  const listener = (name: string) => (note: NoteEvent) => void heard.push([name, note]);
  const { owners: background } = owners();
  const end = async (segment: OwnerSegment) => {
    const log = background.forLog(LOG, segment);
    log.adopt(buildCall(Promise.resolve(END)));
    await log.settledAll();
  };
  await end({ ...SEGMENT, onNote: listener("first") });
  await end({ ...SEGMENT, log: "runs/r.jsonl" });
  await end({ ...SEGMENT, onNote: null });
  expect(heard).toEqual([
    ["first", { log: LOG, handle: H, kind: "end", quiet: false, seq: 21, outcome: "done" }],
    ["first", { log: "runs/r.jsonl", handle: H, kind: "end", quiet: false, seq: 22, outcome: "done" }],
  ]);
  // A listener that throws is warned of; the note still landed.
  const warned: string[] = [];
  const loud = owners({ warn: (message) => void warned.push(message) });
  const log = loud.owners.forLog(LOG, { ...SEGMENT, onNote: () => { throw new Error("deaf"); } });
  log.adopt(buildCall(Promise.resolve(END)));
  await log.settledAll();
  expect([loud.sent.length, warned]).toEqual([1, ["a host's onNote for background call build 1 threw: deaf"]]);
});

test("a call the run's end cancelled is aborted, and its end and its notes send nothing", async () => {
  const { owners: background, sent } = owners();
  const log = background.forLog(LOG, SEGMENT);
  const ended = Promise.withResolvers<CallEnd>();
  const reasons: unknown[] = [];
  log.adopt({ ...buildCall(ended.promise), abort: (reason) => void reasons.push(reason) });
  const map = mapWith(["build 1"]);
  log.sawState(map, new WaitsState()); // still open: nothing is aborted
  map.calls.get(H)!.state = "settled";
  map.calls.get(H)!.outcome = "cancelled";
  log.sawState(map, new WaitsState());
  expect(reasons).toEqual([new BackgroundCancelled("run_end")]);
  // A note from its abort's cleanup: the run would refuse it as ended.
  expect(await log.note(H, "cleaning up", false)).toEqual({ sent: false, reason: "the call has ended" });
  ended.resolve(END);
  await log.settledAll();
  expect([sent, liveOf(log)]).toEqual([[], []]);
});

/** `map` with call `handle` settled as `outcome`. */
function settledIn(map: BackgroundState, handle: string, outcome: "cancelled" | "done", why: BackgroundCancelWhy = "host"): BackgroundState {
  const how = outcome === "done" ? { delivered: "held", why: null } : { delivered: "none", why };
  Object.assign(map.calls.get(handle)!, { state: "settled", outcome, settledAt: 30, ...how });
  return map;
}

test("the owner aborts a live call only when a record settles it cancelled, with the record's why, and waits no longer for it", async () => {
  const { owners: background, sent } = owners();
  const log = background.forLog(LOG, SEGMENT);
  const aborts: [string, unknown][] = [];
  const never = (handle: string): AdoptedCall => ({ ...buildCall(new Promise(() => {})), handle, abort: (reason) => void aborts.push([handle, reason]) });
  const [h1, h2, h3] = ["r/chat/1/0", "r/chat/1/1", "r/chat/1/2"];
  for (const handle of [h1, h2, h3]) log.adopt(never(handle));
  const map = mapWith(["build 1", "build 2", "build 3"]);
  log.sawRecord(new BackgroundCancelledRecord({ inbox: "m", handles: [h1], why: "host" }), settledIn(map, h1, "cancelled"));
  log.sawRecord(new BackgroundSettledRecord({ handle: h2, outcome: "done", delivered: "held", result: "x" }), settledIn(map, h2, "done"));
  log.sawRecord(new InterruptedRecord("m", ["chat"]), map);
  log.sawRecord(new InterruptedRecord("m", ["chat"], { cancelBackground: true }), settledIn(map, h3, "cancelled", "interrupt"));
  const whys = aborts.map(([handle, reason]) => [handle, (reason as BackgroundCancelled).why]);
  expect(whys).toEqual([[h1, "host"], [h3, "interrupt"]]);
  // A tool that ignores its abort is dropped at once: its end is never waited for, nor sent.
  await settleTicks();
  expect(liveOf(log)).toEqual([h2]);
  expect(await log.note(h1, "still here", false)).toEqual({ sent: false, reason: "the call has ended" });
  expect(sent).toEqual([]);
});

test("a call past its time limit is aborted on the owner's timers, and its end note says so; null sets no timer", async () => {
  const timers = virtualScheduler(0);
  const run = virtualScheduler(600_000); // the segment's clock, 10 minutes after the calls started: only its now() is read
  const { owners: background, sent } = owners({ timers });
  const log = background.forLog(LOG, { ...SEGMENT, scheduler: run });
  const aborts: [string, unknown][] = [];
  const late = Promise.withResolvers<CallEnd>();
  const call = (handle: string, timeLimitS: number | null, ended: Promise<CallEnd>): AdoptedCall =>
    ({ ...buildCall(ended), handle, timeLimitS, abort: (reason) => void aborts.push([handle, reason]) });
  log.adopt(call(H, 1800, late.promise));
  log.adopt(call("r/chat/1/1", null, new Promise(() => {})));
  await timers.sleep(1_199_000); // what is left of its limit by the run's clock, less a second
  expect(aborts).toEqual([]);
  await timers.sleep(1_000);
  await until(() => sent.length === 1);
  expect(aborts.map(([handle, reason]) => [handle, reason instanceof BackgroundTimedOut && reason.seconds])).toEqual([[H, 1800]]);
  expect(run.now()).toBe(600_000); // the run's clock never moved
  expect(sent[0]).toMatchObject({ key: `background:${H}:end`, background: { handle: H, outcome: "timed_out" } });
  const text = (sent[0] as { event: { parts: { text: string }[] } }).event.parts[0]!.text;
  expect(text).toBe(`build 1 (handle \`${H}\`) ended after 1800 s: timed_out.\n\nIt was stopped at its time limit (30m).`);
  // A tool that ignores its abort is dropped: its late value is never sent.
  late.resolve(END);
  await settleTicks();
  expect([sent.length, liveOf(log)]).toEqual([1, ["r/chat/1/1"]]);
});

test("an onNote that rejects is warned of, never an unhandled rejection", async () => {
  const warned: string[] = [];
  const { owners: background, sent } = owners({ warn: (message) => void warned.push(message) });
  const onNote = async () => {
    throw new Error("the run is busy");
  };
  const log = background.forLog(LOG, { ...SEGMENT, onNote });
  log.adopt(buildCall(Promise.resolve(END)));
  await log.settledAll();
  await new Promise((settle) => setTimeout(settle, 10));
  expect([sent.length, warned]).toEqual([1, ["a host's onNote for background call build 1 threw: the run is busy"]]);
});

// --- holding notes ----------------------------------------------------------- //

/**
 * Owners over a small run: each send lands at the next seq from 20 and stays unread, a withdraw
 * takes every named send still unread, and a send or withdraw `gate` names waits for its opening.
 * `ops` lists each landed op as `<kind> <key or events>`; `texts` each send's text, in order.
 */
function holding() {
  let seq = 20;
  const unread = new Set<number>();
  const ops: string[] = [];
  const texts: string[] = [];
  const gates: { when: (op: DeliveryOp) => boolean; open: Promise<void> }[] = [];
  let refusal: DeliveryRefusal | null = null;
  const deliver: BackgroundDeliver = async (_log, op) => {
    const gate = gates.find(({ when }) => when(op));
    if (gate !== undefined) {
      gates.splice(gates.indexOf(gate), 1);
      await gate.open;
    }
    if (refusal !== null) throw new DeliveryRefused(refusal, `refused: ${refusal}`);
    const at = ++seq;
    if (op.kind === "withdraw") {
      const taken = op.events!.filter((each) => unread.has(each));
      for (const each of taken) unread.delete(each);
      ops.push(`withdraw [${taken.join(", ")}]`);
      return { seq: at, record: taken.length === 0 ? null : new InboxWithdrawnRecord(op.inbox, taken, { by: op.by, chosen: true }) };
    }
    if (op.kind === "send") {
      unread.add(at);
      ops.push(`send ${op.key!.replace(H, "H")}`);
      const part = (op.event as { parts: { text?: string; summary?: string }[] }).parts[0]!;
      texts.push((part.text ?? part.summary!).replace(/^[^\n]*\n\n/, ""));
    } else ops.push(op.kind);
    return { seq: at, record: null };
  };
  const owners = new BackgroundOwners({ deliver, newOwnerId: () => "o1", timers: virtualScheduler(0), lease: NO_LEASE });
  const log = owners.forLog(LOG, SEGMENT);
  const ended = Promise.withResolvers<CallEnd>();
  log.adopt(buildCall(ended.promise));
  return {
    owners,
    log,
    ended,
    ops,
    texts,
    unread,
    /** Hold the next op `when` matches until the returned function is called. */
    gate(when: (op: DeliveryOp) => boolean): () => void {
      const { promise, resolve } = Promise.withResolvers<void>();
      gates.push({ when, open: promise });
      return () => resolve();
    },
    /** Refuse every later op for `reason`. */
    refuse: (reason: DeliveryRefusal) => void (refusal = reason),
  };
}

/** Let pending microtasks and a timer turn run. */
const turn = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
  await new Promise((settle) => setTimeout(settle, 5));
};

test("a note withheld while the last hold is released is sent again once its withdraw lands", async () => {
  const { owners, log, ended, ops, gate } = holding();
  const hold = await owners.hold(LOG);
  const open = gate((op) => op.kind === "withdraw");
  const noting = log.note(H, "50%", false); // lands, then its withhold waits at the gate
  await turn();
  await hold.release(); // nothing is owed yet
  open();
  expect(await noting).toEqual({ sent: true });
  await turn();
  expect(ops).toEqual(["send background:H:1", "withdraw [21]", "send background:H:end:again:21"]);
  ended.resolve(END);
  await log.settledAll();
});

test("owed notes go again in the order they were first owed, a note withheld twice keeping its place", async () => {
  const { owners, log, ended, texts, gate } = holding();
  const first = await owners.hold(LOG);
  await log.note(H, "n1", false); // withheld at once
  await log.note(H, "n2", false);
  const open = gate((op) => op.kind === "send" && op.key!.includes(":again:"));
  const releasing = first.release(); // n1 goes again, held at the gate
  await turn();
  const second = await owners.hold(LOG); // nothing unread yet: n1's resend hasn't landed
  open(); // it lands, and is withheld again, under a later seq than n2's
  await releasing;
  await second.release();
  await turn();
  expect(texts).toEqual(["n1", "n2", "n1", "n1", "n2"]);
  ended.resolve(END);
  await log.settledAll();
});

/** The waits of a run whose take `a` on `m` waits, with the send at seq 21 assigned to it, not yet read. */
function assignedToAWaitingTake(): WaitsState {
  const w = new WaitsState();
  const records: [number, RunRecord][] = [
    [0, new PoolCommitRecord("__start__", "system.run_id", canonicalTyped("r", null)[0])],
    [1, new PoolCommitRecord("__start__", "__start__", canonicalTyped({}, null)[0])],
    [2, new NodeWaitingRecord("a", ["r/a"], { waits: [{ callId: "r/a", tool: "take", inbox: "m", mode: "one", deadline: null }] })],
    [21, new PoolCommitRecord("__start__", "__start__.m", canonicalTyped("50%", null)[0])],
  ];
  for (const [seq, record] of records) applyWaitsRecord(w, { seq, record });
  return w;
}

test("a note a waiting take holds but hasn't read is still withheld by a later hold", async () => {
  const { owners, log, ended, ops } = holding();
  await log.note(H, "50%", false); // seq 21
  log.sawState(new BackgroundState(), assignedToAWaitingTake());
  await (await owners.hold(LOG)).release();
  expect(ops.slice(0, 3)).toEqual(["send background:H:1", "withdraw [21]", "send background:H:end:again:21"]);
  ended.resolve(END);
  await log.settledAll();
});

test("a cancel forgets what the owner owes or may withhold for that call alone", async () => {
  const { owners, log, ops } = holding();
  const other = Promise.withResolvers<CallEnd>();
  log.adopt({ ...buildCall(other.promise), handle: "r/chat/1/1", label: "build 2" });
  const hold = await owners.hold(LOG);
  await log.note(H, "n1", false); // owed
  await log.note("r/chat/1/1", "m1", false); // owed
  const map = mapWith(["build 1", "build 2"]);
  log.sawRecord(new BackgroundCancelledRecord({ inbox: "m", handles: [H], why: "host" }), settledIn(map, H, "cancelled"));
  await hold.release();
  expect(ops).toEqual(["send background:H:1", "withdraw [21]", "send background:r/chat/1/1:1", "withdraw [23]", "send background:r/chat/1/1:end:again:23"]);
  other.resolve(END);
  await log.settledAll();
});

test("the run's end forgets what the owner owes and may withhold, and a refused ended send stops the rest", async () => {
  const cancelled = holding();
  const hold = await cancelled.owners.hold(LOG);
  await cancelled.log.note(H, "n1", false); // owed
  cancelled.log.sawRecord(new RunCancelledRecord(), null);
  await hold.release();
  await (await cancelled.owners.hold(LOG)).release();
  expect(cancelled.ops).toEqual(["send background:H:1", "withdraw [21]"]);
  // Elsewhere: the first owed send is refused `ended`, so the second isn't tried.
  const ended = holding();
  const second = await ended.owners.hold(LOG);
  await ended.log.note(H, "n1", false);
  await ended.log.note(H, "n2", false);
  ended.refuse("ended");
  await second.release();
  await (await ended.owners.hold(LOG)).release();
  expect(ended.ops).toEqual(["send background:H:1", "withdraw [21]", "send background:H:2", "withdraw [23]"]);
});

test("a claim holds back a call's end note, gives the claimer the whole end, and lapses to a note unless shown", async () => {
  const { owners: background, sent } = owners();
  const log = background.forLog(LOG, { ...SEGMENT, limits: { ...LIMITS, noteChars: 4 } });
  const first = Promise.withResolvers<CallEnd>();
  log.adopt(buildCall(first.promise));
  expect(() => log.claim("n", H, "r/chat/2/0")).toThrow(`'${H}' is not a call this process runs on inbox 'n'`);
  expect(() => log.claim("m", "r/chat/1/9", "r/chat/2/0")).toThrow("'r/chat/1/9' is not a call this process runs on inbox 'm'");
  const ended = log.claim("m", H, "r/chat/2/0");
  expect(() => log.claim("m", H, "r/chat/3/0")).toThrow(`background call '${H}' is already claimed`);
  first.resolve(END);
  // Its text is the end note's, uncut: the claimer reads all of it.
  expect(await ended).toEqual({ outcome: "done", text: `build 1 (handle \`${H}\`) ended after 0 s: done.\n\nexit 0` });
  await settleTicks();
  expect(sent).toEqual([]); // no note while the claim stands
  log.lapse("r/chat/2/0", [H]); // its claimer's result showed it
  await log.settledAll();
  expect([sent, liveOf(log)]).toEqual([[], []]);

  // A claim that lapses unshown, before or after the end, lets the end note go once.
  for (const lapseFirst of [true, false]) {
    const second = Promise.withResolvers<CallEnd>();
    log.adopt(buildCall(second.promise));
    void log.claim("m", H, "r/chat/4/0");
    if (lapseFirst) log.lapse("r/chat/4/0", []);
    second.resolve(END);
    await settleTicks();
    if (!lapseFirst) log.lapse("r/chat/4/0", []);
    await log.settledAll();
    expect(sent.map((op) => (op as { key?: string }).key)).toEqual([`background:${H}:end`]);
    sent.length = 0;
  }
});

test("a detach aborts the calls still running, stops a note retrying on a busy log, forgets the log, and warns of nothing", async () => {
  const warned: string[] = [];
  let tries = 0;
  const { owners: background } = owners({ deliver: async () => (tries++, { busy: true }), warn: (message) => void warned.push(message) });
  const log = background.forLog(LOG, SEGMENT);
  const reasons: unknown[] = [];
  const running = Promise.withResolvers<CallEnd>();
  log.adopt({ ...buildCall(Promise.resolve(END)), handle: "r/chat/1/1", abort: (reason) => void reasons.push(reason) });
  log.adopt({ ...buildCall(running.promise), abort: (reason) => void reasons.push(reason) });
  await until(() => tries >= 3); // the first call's note retries
  await background.detach(LOG);
  expect(reasons).toEqual([expect.any(BackgroundDetached)]); // only the call still running
  const tried = tries;
  running.resolve(END);
  await settleTicks();
  expect([tries, liveOf(log), warned]).toEqual([tried, [], []]);
  expect(background.ownerOf(LOG)).toBeUndefined();
  expect(await log.note(H, "50%", false)).toEqual({ sent: false, reason: "the call was detached" });
});

const dir = mkdtempSync(join(tmpdir(), "yian-background-owner-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A real, empty run log in this file's temp folder. */
function realLog(name: string): string {
  const path = join(dir, name);
  writeFileSync(path, "");
  return realpathSync(path);
}

test("an owner holds its lease from its first move to its last settling append, then removes the file", async () => {
  const log = realLog("lease.jsonl");
  const ids = ["o1", "o2"];
  const deliver: BackgroundDeliver = async () => ({ seq: 1 });
  const background = new BackgroundOwners({ deliver, newOwnerId: () => ids.shift()!, timers: virtualScheduler(0) });
  const owner = background.forLog(log, { ...SEGMENT, log });
  expect(owner.owner()).toBe("o1"); // the first move takes it
  expect(isLocked(leasePath(log, "o1"))).toBe(true);
  await adoptAndEnd(owner, END);
  expect(existsSync(leasePath(log, "o1"))).toBe(false);
  expect(owner.owner()).toBe("o2"); // a new taking, a new id
  const other = new BackgroundOwners({ deliver, newOwnerId: () => "p1", timers: virtualScheduler(0) });
  expect(other.forLog(log, { ...SEGMENT, log }).owner()).toBe("p1"); // a second owner of the same run
  expect([isLocked(leasePath(log, "o2")), isLocked(leasePath(log, "p1"))]).toEqual([true, true]);
  // A move that is dropped (its yield's write refused) with nothing else live gives the lease back.
  const third = new BackgroundOwners({ deliver, newOwnerId: () => "q1", timers: virtualScheduler(0) });
  const claim = third.forLog(log, { ...SEGMENT, log }).claimLabel("build", new BackgroundState(), "build", "build", LABELS);
  expect(isLocked(leasePath(log, "q1"))).toBe(true);
  claim.drop();
  expect(existsSync(leasePath(log, "q1"))).toBe(false);
  // A detach gives it back, and the owner forgets the log.
  const fourth = background.forLog(log, { ...SEGMENT, log });
  await background.detach(log);
  expect(existsSync(leasePath(log, "o2"))).toBe(false); // a detach gives it back
  const again = background.forLog(log, { ...SEGMENT, log });
  expect(again).not.toBe(fourth);
  await other.detach(null);
  expect(existsSync(leasePath(log, "p1"))).toBe(false);
});

test("a committed yield whose call is never adopted gives the lease back; a cancel of the last live call does too", async () => {
  const log = realLog("committed.jsonl");
  let ids = 0;
  const background = new BackgroundOwners({ deliver: async () => ({ seq: 1 }), newOwnerId: () => `o${++ids}`, timers: virtualScheduler(0) });
  const owner = background.forLog(log, { ...SEGMENT, log });
  owner.claimLabel("build", new BackgroundState(), "build", "build", LABELS).committed(); // cancelled at its yield
  await settleTicks();
  expect(existsSync(leasePath(log, "o1"))).toBe(false);
  owner.claimLabel("build", new BackgroundState(), "build", "build", LABELS).committed();
  owner.adopt(buildCall(Promise.withResolvers<CallEnd>().promise));
  await settleTicks();
  expect(isLocked(leasePath(log, "o2"))).toBe(true); // adopted: held while it runs
  owner.sawRecord(new RunCancelledRecord(), null);
  expect(existsSync(leasePath(log, "o2"))).toBe(false); // at once, so a terminal result reads it dead
  await owner.settledAll();
});

/** The line of `record` at `seq` of run `r`, as a log holds it. */
function recordLine(seq: number, record: RunRecord): string {
  return `${encodeRecord(new RecordEnvelope(SCHEMA_VERSION, "r", seq, record, "2026-01-01T00:00:00.000Z"))}\n`;
}

/** The yield of call `handle`, `build 1` of agent `chat`, which opens it. */
function yieldOf(handle: string): NodeStepRecord {
  const background = { handle, inbox: "m", tool: "build", label: "build 1", owner: "o1", moved: "at_once", attempt: 1n, cancelled: false };
  return new NodeStepRecord("chat", 2, { kind: "tool_result", call_id: "c1", started_at: "2026-01-01T00:00:00.000Z", output: "Still running.", is_error: false, background });
}

/** A host's cancel of call `handle` of inbox `m`. */
const cancelOf = (handle: string) => new BackgroundCancelledRecord({ inbox: "m", handles: [handle], why: "host" });

/**
 * An owner of the real, empty log `name` whose call `build 1` runs after its segment let go of the
 * run, so its watch runs on `timers`; `seen` lists the records the owner took in, `aborts` the call's
 * abort reasons, and `ended` ends it.
 */
function watchingOwner(name: string, how: { timers: Scheduler; scheduler?: Scheduler }) {
  const log = realLog(name);
  const background = new BackgroundOwners({ deliver: async () => ({ seq: 1 }), newOwnerId: () => "o1", timers: how.timers });
  const owner = background.forLog(log, { ...SEGMENT, log, scheduler: how.scheduler ?? SEGMENT.scheduler });
  const records: RunRecord[] = [];
  const saw = owner.sawRecord.bind(owner);
  owner.sawRecord = (record, calls) => (records.push(record), saw(record, calls));
  const moved = owner.moving();
  const ended = Promise.withResolvers<CallEnd>();
  const aborts: unknown[] = [];
  owner.adopt({ ...buildCall(ended.promise), abort: (reason) => void aborts.push(reason) });
  moved();
  return { log, owner, background, ended, aborts, seen: () => records.map((record) => record.constructor.name) };
}

test("the watch reads records another writer appended, on the owner's timers, and reads a torn tail again next time", async () => {
  const timers = virtualScheduler(0);
  const run = virtualScheduler(0);
  const { log, seen, background } = watchingOwner("watch.jsonl", { timers, scheduler: run });
  appendFileSync(log, recordLine(0, cancelOf("r/other/1/0")));
  const torn = recordLine(1, cancelOf(H));
  appendFileSync(log, torn.slice(0, 20));
  await timers.sleep(1_000);
  expect(seen()).toEqual(["BackgroundCancelledRecord"]);
  appendFileSync(log, torn.slice(20));
  await timers.sleep(1_000);
  expect(seen()).toEqual(["BackgroundCancelledRecord", "BackgroundCancelledRecord"]);
  expect(run.now()).toBe(0); // the run's clock never moved for the watch
  await background.detach(null);
});

test("the watch reads the run's end only once no process holds the log, then aborts the call with run_end", async () => {
  const timers = virtualScheduler(0);
  const { log, background, aborts: reasons } = watchingOwner("ended.jsonl", { timers });
  const writer = lockFile(`${log}.lock`); // the writer that ends the run still holds the log
  appendFileSync(log, recordLine(0, yieldOf(H)));
  appendFileSync(log, recordLine(1, new RunFailedRecord(new Failure({ code: "graph.terminal_unreachable", message: "END is unreachable", nodeId: "chat" }))));
  await timers.sleep(1_000);
  expect(reasons).toEqual([]);
  writer.release();
  await timers.sleep(1_000);
  expect(reasons.map((reason) => (reason as BackgroundCancelled).why)).toEqual(["run_end"]);
  await background.detach(null);
});

/** `scheduler`, counting the sleeps that haven't woken or aborted yet. */
function countingScheduler(scheduler: Scheduler): Scheduler & { pending(): number } {
  let pending = 0;
  return {
    now: () => scheduler.now(),
    sleep: (ms, signal) => {
      pending++;
      return scheduler.sleep(ms, signal).finally(() => void pending--);
    },
    pending: () => pending,
  };
}

test("the watch arms no timer once the owner's last call settles, or once it detaches", async () => {
  const timers = countingScheduler(virtualScheduler(0));
  const { owner, ended, background } = watchingOwner("stops.jsonl", { timers });
  await timers.sleep(1_000).then(() => timers.sleep(1_000)); // the watch looks, and sleeps again
  expect(timers.pending()).toBe(1);
  ended.resolve(END);
  await owner.settledAll();
  await settleTicks();
  expect(timers.pending()).toBe(0);
  const detached = watchingOwner("detached.jsonl", { timers });
  expect(timers.pending()).toBe(1);
  await detached.background.detach(null);
  await settleTicks();
  expect(timers.pending()).toBe(0);
  await background.detach(null);
});

test("a look an abort listener starts within a look does nothing, so each record is taken in once", async () => {
  const timers = virtualScheduler(0);
  const { log, owner, background, seen } = watchingOwner("reenter.jsonl", { timers });
  const moved = owner.moving();
  // A tool whose abort listener reports progress, which looks at the log.
  owner.adopt({ ...buildCall(new Promise(() => {})), handle: "r/chat/1/1", abort: () => owner.look() });
  moved();
  appendFileSync(log, recordLine(0, yieldOf(H)));
  appendFileSync(log, recordLine(1, yieldOf("r/chat/1/1")));
  appendFileSync(log, recordLine(2, cancelOf("r/chat/1/1")));
  appendFileSync(log, recordLine(3, cancelOf(H)));
  await timers.sleep(1_000);
  expect(seen()).toEqual(["NodeStepRecord", "NodeStepRecord", "BackgroundCancelledRecord", "BackgroundCancelledRecord"]);
  await background.detach(null);
});

test("an owner whose last call settled keeps no scan: its next watch reads the log from its start", async () => {
  const timers = virtualScheduler(0);
  const { log, owner, ended, background, seen } = watchingOwner("idle.jsonl", { timers });
  appendFileSync(log, recordLine(0, yieldOf(H)));
  await timers.sleep(1_000);
  expect(seen()).toEqual(["NodeStepRecord"]);
  ended.resolve(END);
  await owner.settledAll();
  const moved = owner.moving();
  owner.adopt({ ...buildCall(new Promise(() => {})), handle: "r/chat/1/1" });
  moved();
  await timers.sleep(1_000);
  expect(seen()).toEqual(["NodeStepRecord", "NodeStepRecord"]);
  await background.detach(null);
});

/** The run's calls of `build` on inbox `m`: each open, or, when it owes notes, settled `held`. */
function runCalls(...each: { handle: string; owner: string; owed?: number[] }[]): BackgroundState {
  const b = new BackgroundState();
  for (const { handle, owner, owed = [] } of each) {
    const settled = owed.length > 0;
    b.calls.set(handle, {
      handle, inbox: "m", tool: "build", label: `build ${b.calls.size + 1}`, node: "chat", owner, attempt: 1, startedAt: 0, yieldSeq: 1,
      moved: "window", state: settled ? "settled" : "open", outcome: settled ? "done" : null, delivered: settled ? "held" : null,
      settledAt: settled ? owed[0]! : null, why: null, notes: 0, sent: [], owed, endSent: null,
    });
  }
  return b;
}

test("reconcile picks up the open calls no live owner runs, and the owed notes no live owner sends", async () => {
  const log = realLog("reconcile.jsonl");
  const alive = lockFile(leasePath(log, "p1")); // another process's owner, alive
  const { owners: background } = owners({ newOwnerId: () => "o1" });
  try {
    const owner = background.forLog(log, { ...SEGMENT, log });
    owner.owner();
    owner.adopt(buildCall(new Promise(() => {})));
    const calls = runCalls(
      { handle: H, owner: "o1" }, // runs here
      { handle: "r/chat/1/1", owner: "o1" }, // this owner's, which it no longer runs: its end note's send failed
      { handle: "r/chat/1/2", owner: "p1" }, // runs in another process
      { handle: "r/chat/1/3", owner: "dead" },
      { handle: "r/chat/1/4", owner: "dead", owed: [7] },
      { handle: "r/chat/1/5", owner: "p1", owed: [8] }, // the other process sends it
      { handle: "r/chat/1/6", owner: "o1", owed: [9] }, // this owner's, which it no longer owes: its resend failed
    );
    expect(owner.loose(calls).map(({ kind, call }) => [call.handle, kind])).toEqual([
      ["r/chat/1/1", "pick_up"],
      ["r/chat/1/3", "pick_up"],
      ["r/chat/1/4", "owed"],
      ["r/chat/1/6", "owed"],
    ]);
    // A lease nobody may read, as another user's would be, reads as held, with one warning.
    const unreadable = leasePath(log, "q1");
    writeFileSync(unreadable, "");
    chmodSync(unreadable, 0o000);
    try {
      const warned: string[] = [];
      const loose = withWarnings((message) => void warned.push(message), () => owner.loose(runCalls({ handle: "r/chat/2/0", owner: "q1" })));
      expect([loose, warned.length]).toEqual([[], 1]);
      expect(warned[0]).toStartWith("can't tell whether the owner q1 of background calls of run log");
    } finally {
      chmodSync(unreadable, 0o600);
    }
  } finally {
    alive.release();
    await background.detach(null);
  }
});

test("reconcile leaves an owed note this owner still holds to it", async () => {
  const { owners: background } = owners({ newOwnerId: () => "o1" });
  const owner = background.forLog(LOG, SEGMENT);
  const hold = await background.hold(LOG);
  owner.owner();
  await adoptAndEnd(owner, END); // ends while held: settled held at seq 21, its end owed here
  expect(owner.loose(runCalls({ handle: H, owner: "o1", owed: [21] }, { handle: "r/chat/1/9", owner: "o1", owed: [30] })).map(({ call }) => call.handle)).toEqual(["r/chat/1/9"]);
  await hold.release();
  await background.detach(null);
});

test("freeLeases removes the unlocked lease files of this log's owners that no call names, and only those", () => {
  const log = realLog("alpha.jsonl");
  const [dead, named, alive, other] = ["dead", "named", "alive", "x.bg-dead"].map((id) => leasePath(log, id)) as [string, string, string, string];
  for (const path of [dead, named, other]) writeFileSync(path, "");
  const lock = lockFile(alive);
  try {
    freeLeases(log, (owner) => owner === "named");
    expect([dead, named, alive, other].map((path) => existsSync(path))).toEqual([false, true, true, true]);
  } finally {
    lock.release();
  }
});
