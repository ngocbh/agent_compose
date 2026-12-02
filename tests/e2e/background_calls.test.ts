/**
 * Background tool calls end to end, through `runFlow` and `advance` on real run logs with a
 * scripted model: a host tool and a tool module's tool that declare `background:`, granted to an
 * agent with `background_tools: true` in a chat loop that takes its steer inbox and skips a turn of
 * actions only, as `yian chat` does. After each step the run's result, `inspectRun` with and
 * without the flow, and `backgroundCalls` agree on the run's calls.
 */

import { afterAll, afterEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ActionPart, TextPart } from "../../src/llm/messages.ts";
import { ScriptedModel, type ScriptedReply } from "../../src/llm/testing.ts";
import { type ComposedFlow, isBackgroundDetached, isBackgroundTimedOut, loadFlow } from "../../src/index.ts";
import {
  advance,
  type BackgroundCallInfo,
  backgroundCalls,
  cancelBackground,
  disposeBackground,
  holdNotes,
  inspectRun,
  interrupt,
  type NoteEvent,
  type RunResult,
  runFlow,
  send,
  withdraw,
} from "../../src/run_entry.ts";
import { BackgroundAttachedRecord, BackgroundSettledRecord, readRunLog } from "../../src/runtime/log.ts";
import type { ToolEntry } from "../../src/tools/registry.ts";
import { backgroundModule } from "../helpers/background_module.ts";
import { resultText, sendsOf, settled, settleTicks, slowTool, spawnChild, stepsOf, toolResultText, until } from "../helpers/background_flows.ts";
import { hostEnv } from "../helpers/mcp_helpers.ts";
import { callReply, serving, textReply, userText } from "../helpers/run_state_fixtures.ts";

const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "yian-bg-e2e-")));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));
// No test leaves a call running, or a module thread kept for one, into the next.
afterEach(() => disposeBackground());

const CONFIG = { provider: "openai", model: "test-model" };
/** Each test waits on real time (windows, a time limit, a module's poll, another process), so loaded runners get room. */
const TIMEOUT = 30_000;

/**
 * A chat loop of `times` turns on inbox `m`: each takes all of `m`, skips the agent when every
 * message is an action and keeps them for the next turn, as `yian chat`'s `noted` does; else
 * `chat` answers, granted `tools`, among them `build` from the tool module `./build.ts`.
 */
const chatFlow = (tools: readonly string[], times: number) => `
id: bg-e2e
name: bg_e2e
llm_config: {provider: openai, model: test-model}
input:
  m: !Inbox(Message)
uses:
  build: ./build.ts:build
nodes:
  loop:
    kind: loop
    input:
      m: \${input.m}
      noted: !list(Message) []
      said: !Optional(str) null
    times: ${times}
    nodes:
      heard: {kind: call, call: take, input: {from: "\${input.m}", take: all}}
      route:
        kind: case
        cases:
          - when: \${not all([len(e.parts) > 0 and all([p.type == "action" for p in e.parts]) for e in heard.output.events])}
            then: chat
      chat:
        kind: agent
        input: {noted: "\${input.noted}", got: "\${heard.output.events}"}
        prompt:
          - \${noted}
          - \${got}
        tools: [${tools.join(", ")}]
        steer_inbox: \${input.m}
        background_tools: true
        output: !Optional(str)
    output:
      noted: \${input.noted + heard.output.events if chat.output == null else []}
      said: \${chat.output}
output: \${loop.output.said}
`;

/** One run of `chatFlow` on a fresh log: what drives it, its model, and the notes its host heard. */
interface Run {
  readonly dir: string;
  readonly log: string;
  readonly flow: ComposedFlow;
  readonly env: (name: string) => string | undefined;
  readonly model: ScriptedModel;
  /** The file whose creation ends the module tool's call. */
  readonly flag: string;
  /** Each note's `onNote`, in order. */
  readonly notes: NoteEvent[];
  /** The options of each `advance`. */
  readonly drive: Parameters<typeof advance>[0];
}

/**
 * Start `chatFlow(granted, times)` as run `r` on a fresh log, with host `tools`, the module tool
 * `build` written as `backgroundModule` writes it (ending once `flag` exists), and a model that
 * answers with `replies`. The run waits at its first take.
 */
async function start(
  tools: Readonly<Record<string, ToolEntry>>,
  granted: readonly string[],
  replies: readonly ScriptedReply[],
  times: number,
): Promise<Run> {
  const dir = mkdtempSync(join(ROOT, "run-"));
  const flag = join(dir, "built");
  writeFileSync(join(dir, "build.ts"), backgroundModule(flag));
  const flow = await loadFlow(chatFlow(granted, times), { searchPaths: [dir] });
  const log = join(dir, "run.jsonl");
  const env = hostEnv(dir);
  const model = new ScriptedModel(replies, CONFIG);
  const notes: NoteEvent[] = [];
  const drive = { log, env, tools, models: serving(model), background: { onNote: (note: NoteEvent) => void notes.push(note) } };
  expect((await runFlow(flow, {}, { ...drive, runId: "r" })).status).toBe("waiting");
  return { dir, log, flow, env, model, flag, notes, drive };
}

/** Send `text` to the run's inbox `m` as the user, then advance it. */
async function say(run: Run, text: string): Promise<RunResult> {
  await send(run.log, "m", userText(text), { env: run.env });
  return await advance(run.drive);
}

/** The statuses a run ends with. */
const ENDED = ["succeeded", "failed", "cancelled"];

/**
 * The run's background calls as `inspectRun` reads them from the records, checked against the
 * other views while nothing moves the run: a replay of the log with the flow reads the same,
 * `backgroundCalls` lists those a host must still mind (none once the run ended), and `result`, the
 * run call's result when given, lists a waiting run's open calls, or an ended run's calls as the
 * records read them.
 */
function views(run: Run, result?: RunResult): readonly BackgroundCallInfo[] {
  const scanned = inspectRun(run.log);
  const replayed = inspectRun(run.log, { flow: run.flow, env: run.env });
  expect([replayed.status, replayed.background]).toEqual([scanned.status, scanned.background]);
  const ended = ENDED.includes(scanned.status);
  const minded = scanned.background.filter((call) => ["open", "owed", "withdrawn"].includes(call.state));
  expect(backgroundCalls(run.log)).toEqual(ended ? [] : minded);
  if (result !== undefined) {
    expect(scanned.status).toBe(result.status);
    const listed = (call: BackgroundCallInfo) =>
      result.status === "waiting" ? call.state === "open" : result.background.some((each) => each.handle === call.handle);
    expect(result.background).toEqual(scanned.background.filter(listed));
  }
  return scanned.background;
}

/** `calls` as `[handle, state, outcome, delivered, live]`, to compare at a glance. */
const brief = (calls: readonly BackgroundCallInfo[]) => calls.map((call) => [call.handle, call.state, call.outcome, call.delivered, call.live]);

/**
 * The last `count` messages of the model's request `n` (from 0), each as `[author, text]`; an
 * action reads as its summary.
 */
const lastRead = (run: Run, n: number, count: number) =>
  run.model.requests[n]!.messages.slice(-count).map((message) => [
    message.author,
    timeless(message.parts.map((part) => (part instanceof ActionPart ? part.summary : part instanceof TextPart ? part.text : "")).join("")),
  ]);

/** `text` with each count of seconds a call ran read as `N`, since the runs keep real time. */
const timeless = (text: string | undefined) => text?.replace(/\b\d+ s\b/g, "N s");

/** What the model reads as the result of a call that moved (`timeless`): yian's text, then `more`. */
const stillRunning = (label: string, handle: string, more = "") =>
  `Still running in the background as \`${label}\` (handle \`${handle}\`, N s so far). You'll be told when it ends; don't poll it.${more}`;

/** The lease files beside the run's log, by name. */
const leases = (run: Run) => readdirSync(run.dir).filter((name) => name.includes(".bg-")).sort();

/** The background sends of the run, as `[key, background]`. */
const backgroundSends = (run: Run) => sendsOf(run.log).flatMap((sent) => (sent.key?.startsWith("background:") ? [[sent.key, sent.background]] : []));

test("a host tool's call moves after its window; its end note starts a turn when the agent is idle, steers it when it runs, and the run's end cancels the rest", async () => {
  const crawl = slowTool({ wait: 0.2 }, {}, { name: "crawl" });
  const lookup = slowTool(null, {}, { name: "lookup" });
  const replies = [
    callReply(["crawl", {}, "c1"]), textReply("started"), // turn 1: "go"
    callReply(["crawl", {}, "c2"], ["lookup", {}, "l1"]), textReply("both done"), // turn 2: c1's end note
    callReply(["crawl", { wait: 0 }, "c3"]), textReply("bye"), // turn 3: "bye", the last
  ];
  const run = await start({ crawl: crawl.tool, lookup: lookup.tool }, ["crawl", "lookup"], replies, 3);
  const [H1, H2, H3] = ["r/loop#0/chat/1/0", "r/loop#1/chat/1/0", "r/loop#2/chat/1/0"];

  // Turn 1: the call outlasts its window and moves, and the model reads that it still runs.
  const first = await say(run, "go");
  expect(first.status).toBe("waiting");
  expect(timeless(toolResultText(run.model.requests[1]!, "c1"))).toBe(stillRunning("crawl 1", H1));
  expect(brief(views(run, first))).toEqual([[H1, "open", null, null, true]]);
  expect(first.background[0]).toMatchObject({ inbox: "m", tool: "crawl", label: "crawl 1", node: "loop#0/chat" });

  // Its end lands while the agent is idle, as a note signed by its label, which the host hears.
  crawl.finish("exit 0");
  await until(() => run.notes.length === 1);
  expect(run.notes).toEqual([{ log: run.log, handle: H1, kind: "end", quiet: false, seq: sendsOf(run.log).at(-1)!.seq, outcome: "done" }]);
  expect(backgroundSends(run)).toEqual([[`background:${H1}:end`, { handle: H1, outcome: "done", result: "exit 0" }]]);
  expect(brief(views(run))).toEqual([[H1, "settled", "done", "note", false]]);

  // The host advances, and the note starts a turn. There c2 moves, then lookup runs, and c2's end
  // lands meanwhile: a steer, which the model reads after lookup's result.
  const going = advance(run.drive);
  await until(() => lookup.calls.length === 1);
  crawl.finish("exit 1");
  await until(() => settled(run.log, H2));
  lookup.finish("found");
  const second = await going;
  expect(lastRead(run, 2, 1)).toEqual([["crawl 1", `crawl 1 (handle \`${H1}\`) ended after N s: done.\n\nexit 0`]]);
  expect(timeless(toolResultText(run.model.requests[3]!, "c2"))).toBe(stillRunning("crawl 2", H2));
  expect(toolResultText(run.model.requests[3]!, "l1")).toBe("found");
  expect(lastRead(run, 3, 1)).toEqual([["crawl 2", `crawl 2 (handle \`${H2}\`) ended after N s: done.\n\nexit 1`]]);
  expect(run.model.requests).toHaveLength(4); // the steer started no turn of its own
  expect(second.status).toBe("waiting");
  expect(brief(views(run, second))).toEqual([
    [H1, "settled", "done", "note", false],
    [H2, "settled", "done", "note", false],
  ]);

  // The last turn moves c3 at once, by the model's own wait of 0, and the run's end cancels it.
  const last = await say(run, "bye");
  expect([last.status, last.output]).toEqual(["succeeded", "bye"]);
  expect(brief(last.background)).toEqual([[H3, "settled", "cancelled", "none", false]]);
  expect(brief(views(run, last))).toEqual([
    [H1, "settled", "done", "note", false],
    [H2, "settled", "done", "note", false],
    [H3, "settled", "cancelled", "none", false],
  ]);
  expect(crawl.calls[2]!.ctx.signal.reason).toMatchObject({ name: "BackgroundCancelled", why: "run_end" });
  expect(crawl.calls[2]!.args).toEqual({}); // yian's wait never reaches the tool
  expect(leases(run)).toEqual([]);
}, TIMEOUT);

test("a module tool's call moves at once; loud and quiet notes, a host's withdraw, hold and release, and a detach the next advance reconciles", async () => {
  const crawl = slowTool({ wait: 0 }, {}, { name: "crawl" });
  const replies = [
    callReply(["crawl", {}, "c1"], ["build", {}, "c2"]), textReply("started"), // turn 1: "go"
    textReply("at 40%"), // turn 2: the loud note
    textReply("built"), // turn 3: build's end, held and released, and the kept quiet note
    textReply("crawl is lost"), // turn 4: "status?", and the lost note
  ];
  const run = await start({ crawl: crawl.tool }, ["crawl", "build"], replies, 5);
  const [H1, H2] = ["r/loop#0/chat/1/0", "r/loop#0/chat/1/1"];

  // Both move at once; the module's hook adds its text to what the model reads of its call.
  const first = await say(run, "go");
  expect(timeless(toolResultText(run.model.requests[1]!, "c1"))).toBe(stillRunning("crawl 1", H1));
  expect(timeless(toolResultText(run.model.requests[1]!, "c2"))).toBe(stillRunning("build 1", H2, "\n\nbuilding"));
  expect(brief(views(run, first))).toEqual([[H1, "open", null, null, true], [H2, "open", null, null, true]]);

  // A loud note reaches the idle agent as the end note would, and starts a turn.
  const ctx = crawl.calls[0]!.ctx;
  expect(await ctx.background!.note("40%")).toEqual({ sent: true });
  await until(() => run.notes.length === 1);
  expect(run.notes[0]).toMatchObject({ handle: H1, kind: "note", quiet: false, outcome: null });
  expect(brief(views(run, await advance(run.drive)))).toEqual([[H1, "open", null, null, true], [H2, "open", null, null, true]]);
  expect(lastRead(run, 2, 1)).toEqual([["crawl 1", `crawl 1 (handle \`${H1}\`) is still running.\n\n40%`]]);

  // A quiet one is an action signed by the label: the turn that takes it skips the agent.
  expect(await ctx.background!.note("checkpoint saved", { quiet: true })).toEqual({ sent: true });
  await until(() => run.notes.length === 2);
  expect(run.notes[1]).toMatchObject({ handle: H1, kind: "note", quiet: true });
  expect((await advance(run.drive)).status).toBe("waiting");
  expect(run.model.requests).toHaveLength(3);

  // A host's withdraw takes a loud note for good: no turn reads it, and yian never sends it again.
  expect(await ctx.background!.note("60%")).toEqual({ sent: true });
  await until(() => run.notes.length === 3);
  const taken = await withdraw(run.log, "m", { env: run.env });
  expect(taken.map((event) => event.value)).toMatchObject([{ author: "crawl 1", parts: [{ text: `crawl 1 (handle \`${H1}\`) is still running.\n\n60%` }] }]);
  await until(() => run.notes.length === 4);
  expect(run.notes[3]).toMatchObject({ handle: H1, kind: "taken", quiet: false, outcome: null });

  // Under the host's hold, build's end sends no note: it settles held and owes it.
  const hold = await holdNotes(run.log);
  writeFileSync(run.flag, "");
  await until(() => run.notes.length === 5);
  expect(run.notes[4]).toMatchObject({ handle: H2, kind: "held", quiet: false, outcome: "done" });
  expect(brief(views(run))).toEqual([[H1, "open", null, null, true], [H2, "owed", "done", "held", true]]);
  expect(backgroundSends(run).map(([key]) => key)).toEqual([`background:${H1}:1`, `background:${H1}:2`, `background:${H1}:3`]);

  // The release sends it again; the next turn reads it after the quiet note it kept.
  await hold.release();
  await until(() => run.notes.length === 6);
  const heldAt = readRunLog(run.log).find(({ record }) => record instanceof BackgroundSettledRecord)!.seq;
  expect(backgroundSends(run).at(-1)).toEqual([`background:${H2}:end:again:${heldAt}`, { handle: H2, again: heldAt }]);
  expect(run.notes[5]).toMatchObject({ handle: H2, kind: "end", quiet: false, outcome: "done" });
  // Both calls' owner is this process, whose lease crawl still holds.
  expect(brief(views(run))).toEqual([[H1, "open", null, null, true], [H2, "held", "done", "held", true]]);
  await advance(run.drive);
  expect(lastRead(run, 3, 2)).toEqual([
    ["crawl 1", "checkpoint saved"],
    ["build 1", `build 1 (handle \`${H2}\`) ended after N s: done.\n\nbuilt`],
  ]);
  expect(JSON.stringify(run.model.requests[3])).not.toContain("60%");

  // A detach aborts crawl, leaves it open and lets the lease go; its late end sends nothing.
  await disposeBackground(run.log);
  expect(isBackgroundDetached(ctx.signal.reason)).toBe(true);
  expect(brief(views(run))).toEqual([[H1, "open", null, null, false], [H2, "held", "done", "held", false]]);
  expect(leases(run)).toEqual([]);
  crawl.finish("too late");
  await settleTicks();
  const sent = backgroundSends(run).length;

  // The next advance reconciles it first: a quiet lost note, which this turn reads beside "status?".
  const last = await say(run, "status?");
  expect(backgroundSends(run).slice(sent)).toEqual([[`background:${H1}:lost`, { handle: H1, lost: true }]]);
  expect(lastRead(run, 4, 2)).toEqual([
    [null, "status?"],
    ["crawl 1", `crawl 1 (handle \`${H1}\`) is run by no process any more: outcome unknown; check before retrying.`],
  ]);
  expect(brief(views(run, last))).toEqual([[H1, "settled", "lost", "note", false], [H2, "held", "done", "held", false]]);
}, TIMEOUT);

test("the model lists its calls, waits on one, whose end its wait shows in place of a note, and cancels another", async () => {
  const crawl = slowTool({ wait: 0 }, {}, { name: "crawl" });
  const [H1, H2] = ["r/loop#0/chat/1/0", "r/loop#0/chat/1/1"];
  const replies = [
    callReply(["crawl", {}, "c1"], ["build", {}, "c2"]), textReply("started"), // turn 1: "go"
    callReply(["background_list", {}, "b1"]), // turn 2: "how is it going?"
    callReply(["background_wait", { handles: [H1], seconds: 60 }, "b2"]),
    callReply(["background_cancel", { handle: H2 }, "b3"]),
    textReply("crawled, and build cancelled"),
  ];
  const run = await start({ crawl: crawl.tool }, ["crawl", "build"], replies, 2);
  await say(run, "go");

  // crawl ends once the model's wait has claimed it: the wait claims its calls as it starts.
  const onEvent = (event: { type?: string; name?: string }) => {
    if (event.type === "ToolCallStarted" && event.name === "background_wait") setTimeout(() => crawl.finish("exit 0"), 0);
  };
  await send(run.log, "m", userText("how is it going?"), { env: run.env });
  const result = await advance({ ...run.drive, onEvent });
  expect(timeless(toolResultText(run.model.requests[3]!, "b1"))).toBe(
    `2 background calls are open:\n- crawl 1 (handle \`${H1}\`), crawl, running N s, here\n- build 1 (handle \`${H2}\`), build, running N s, here`,
  );
  expect(timeless(toolResultText(run.model.requests[4]!, "b2"))).toBe(`crawl 1 (handle \`${H1}\`) ended after N s: done.\n\nexit 0`);
  expect(toolResultText(run.model.requests[5]!, "b3")).toBe("Cancelled build 1.");
  expect(backgroundSends(run)).toEqual([]); // the wait showed crawl's end, so no note went
  expect([result.status, result.output, result.background]).toEqual(["succeeded", "crawled, and build cancelled", []]);
  expect(brief(views(run, result))).toEqual([[H1, "settled", "done", "shown", false], [H2, "settled", "cancelled", "none", false]]);
}, TIMEOUT);

test("Esc moves a call still in its window, whose end note then starts a turn; an Esc that cancels, and cancelBackground, cancel calls; a call past its time limit is stopped", async () => {
  const crawl = slowTool({ wait: 30 }, {}, { name: "crawl" });
  const probe = slowTool({ wait: 0, timeLimit: 3 }, {}, { name: "probe" });
  const replies = [
    callReply(["crawl", {}, "c1"]), // turn 1: "go", which Esc cuts
    callReply(["crawl", { wait: 0 }, "c2"]), textReply("started again"), // turn 2: c1's end note
    callReply(["crawl", {}, "c3"]), // turn 3: "more", which an Esc that cancels cuts
    callReply(["crawl", { wait: 0 }, "c4"], ["probe", {}, "p1"]), textReply("started"), // turn 4: "go on"
    textReply("probe ran out of time"), // turn 5: probe's end note
  ];
  const run = await start({ crawl: crawl.tool, probe: probe.tool }, ["crawl", "probe"], replies, 5);
  const [H1, H2, H3, H4, P1] = ["r/loop#0/chat/1/0", "r/loop#1/chat/1/0", "r/loop#2/chat/1/0", "r/loop#3/chat/1/0", "r/loop#3/chat/1/1"];

  /** Send `text`, and press Esc (`options`) once the turn's crawl call, the `n`th, runs in its window. */
  const cut = async (text: string, n: number, options: { cancelBackground?: boolean } = {}) => {
    await send(run.log, "m", userText(text), { env: run.env });
    const going = advance(run.drive);
    await until(() => crawl.calls.length === n);
    const pressed = await interrupt(run.log, "m", { env: run.env, ...options });
    return { pressed, result: await going };
  };

  // Esc while c1 is in its 30 s window moves it, and the turn ends cut, with no answer.
  const first = await cut("go", 1);
  expect(first.pressed.nodes).toEqual(["loop#0/chat"]);
  expect(timeless(resultText(stepsOf(run.log, "loop#0/chat"), "c1"))).toBe(stillRunning("crawl 1", H1, " The interrupt moved it to the background."));
  expect([crawl.calls[0]!.ctx.signal.aborted, crawl.calls[0]!.ctx.interrupted.aborted]).toEqual([false, false]);
  expect(run.model.requests).toHaveLength(1);
  expect(brief(views(run, first.result))).toEqual([[H1, "open", null, null, true]]);

  // Its end note is loud, and starts a turn as soon as it comes, with nothing held after the Esc.
  crawl.finish("exit 0");
  await until(() => run.notes.length === 1);
  const second = await advance(run.drive);
  expect(lastRead(run, 1, 1)).toEqual([["crawl 1", `crawl 1 (handle \`${H1}\`) ended after N s: done.\n\nexit 0`]]);
  // The lease c1 was run under went with its last call; c2's owner takes it afresh.
  expect(brief(views(run, second))).toEqual([[H1, "settled", "done", "note", false], [H2, "open", null, null, true]]);

  // An Esc that cancels settles c2 cancelled, and cancels c3, still in its window, as it moves.
  const third = await cut("more", 3, { cancelBackground: true });
  expect(third.pressed.cancelled).toEqual([H2]);
  expect(timeless(resultText(stepsOf(run.log, "loop#2/chat"), "c3"))).toBe("Cancelled by the interrupt after N s.");
  expect(crawl.calls.slice(1).map((call) => (call.ctx.signal.reason as { why?: string } | undefined)?.why)).toEqual(["interrupt", "interrupt"]);
  expect(brief(views(run, third.result)).slice(1)).toEqual([
    [H2, "settled", "cancelled", "none", false],
    [H3, "settled", "cancelled", "none", false],
  ]);

  // cancelBackground cancels c4 alone; probe runs on to its 3 s time limit, and its note says so.
  const fourth = await say(run, "go on");
  expect(brief(views(run, fourth)).slice(3)).toEqual([[H4, "open", null, null, true], [P1, "open", null, null, true]]);
  expect(await cancelBackground(run.log, "m", { env: run.env, handles: [H4] })).toEqual({ seq: expect.any(Number), handles: [H4] });
  expect(crawl.calls[3]!.ctx.signal.reason).toMatchObject({ name: "BackgroundCancelled", why: "host" });
  await until(() => run.notes.length === 2);
  expect(isBackgroundTimedOut(probe.calls[0]!.ctx.signal.reason)).toBe(true);
  expect(run.notes[1]).toEqual({ log: run.log, handle: P1, kind: "end", quiet: false, seq: sendsOf(run.log).at(-1)!.seq, outcome: "timed_out" });
  const last = await advance(run.drive);
  // A timed-out call's note reads its limit as its time.
  const note = run.model.requests[6]!.messages.at(-1)!;
  expect([note.author, note.text()]).toEqual(["probe 1", `probe 1 (handle \`${P1}\`) ended after 3 s: timed_out.\n\nIt was stopped at its time limit (3s).`]);
  expect([last.status, last.output, last.background]).toEqual(["succeeded", "probe ran out of time", []]);
  expect(brief(views(run, last))).toEqual([
    [H1, "settled", "done", "note", false],
    [H2, "settled", "cancelled", "none", false],
    [H3, "settled", "cancelled", "none", false],
    [H4, "settled", "cancelled", "none", false],
    [P1, "settled", "timed_out", "note", false],
  ]);
}, TIMEOUT);

test("a process that exits leaves its calls open; the next advance reconciles them: a lost note for one that can't resume, a re-attach for one that can", async () => {
  // The other process runs the run's first turn, whose calls of crawl and build move, and exits.
  const dir = mkdtempSync(join(ROOT, "restart-"));
  const flag = join(dir, "built");
  writeFileSync(join(dir, "build.ts"), backgroundModule(flag, { resumable: true }));
  writeFileSync(join(dir, "flow.yaml"), chatFlow(["crawl", "build"], 4));
  const log = join(dir, "run.jsonl");
  const child = spawnChild("yian-background-child.ts", [log, "move-and-exit"]);
  try {
    expect(await child.line()).toBe("moved");
    expect(await child.exited).toBe(0);
  } finally {
    child.kill();
  }
  const flow = await loadFlow(readFileSync(join(dir, "flow.yaml"), "utf8"), { searchPaths: [dir] });
  const env = hostEnv(dir);
  const model = new ScriptedModel([textReply("crawl is lost, build is built"), textReply("bye")], CONFIG);
  const notes: NoteEvent[] = [];
  const crawl = slowTool({ wait: 0 }, {}, { name: "crawl" });
  const drive = { log, env, tools: { crawl: crawl.tool }, models: serving(model), background: { onNote: (note: NoteEvent) => void notes.push(note) } };
  const run: Run = { dir, log, flow, env, model, flag, notes, drive };
  const [H1, H2] = ["r/loop#0/chat/1/0", "r/loop#0/chat/1/1"];

  // Both calls are open, and their owner's lease, which its file still names, is free.
  const exited = views(run);
  expect(brief(exited)).toEqual([[H1, "open", null, null, false], [H2, "open", null, null, false]]);
  const { owner } = exited[0]!;
  expect(inspectRun(log).status).toBe("waiting");
  expect(leases(run)).toEqual([`run.jsonl.bg-${owner}.lock`]);

  // The next advance takes them up first. crawl isn't resumable: a quiet lost note settles it, and
  // the turn that takes the note alone skips the agent. build is: it runs again here, at attempt 2.
  const first = await advance(drive);
  expect(backgroundSends(run)).toEqual([[`background:${H1}:lost`, { handle: H1, lost: true }]]);
  expect(notes).toEqual([{ log, handle: H1, kind: "end", quiet: true, seq: sendsOf(log).at(-1)!.seq, outcome: "lost" }]);
  const attached = readRunLog(log).flatMap(({ record }) => (record instanceof BackgroundAttachedRecord ? [record] : []));
  expect(attached).toMatchObject([{ handle: H2, attempt: 2 }]);
  expect(crawl.calls).toEqual([]);
  expect(model.requests).toEqual([]);
  const calls = views(run, first);
  expect(brief(calls)).toEqual([[H1, "settled", "lost", "note", false], [H2, "open", null, null, true]]);
  expect(calls[1]!.owner).not.toBe(owner);
  expect(leases(run)).toEqual([`run.jsonl.bg-${calls[1]!.owner}.lock`]); // the dead owner's file is gone

  // The re-attached call ends here; its end note starts a turn, which reads the kept lost note first.
  writeFileSync(flag, "");
  await until(() => notes.length === 2);
  expect(notes[1]).toMatchObject({ handle: H2, kind: "end", quiet: false, outcome: "done" });
  const second = await advance(drive);
  expect(lastRead(run, 0, 2)).toEqual([
    ["crawl 1", `crawl 1 (handle \`${H1}\`) is run by no process any more: outcome unknown; check before retrying.`],
    ["build 1", `build 1 (handle \`${H2}\`) ended after N s: done.\n\nbuilt`],
  ]);
  expect(brief(views(run, second))).toEqual([[H1, "settled", "lost", "note", false], [H2, "settled", "done", "note", false]]);

  const last = await say(run, "bye");
  expect([last.status, last.output, last.background]).toEqual(["succeeded", "bye", []]);
  expect(brief(views(run, last))).toEqual([[H1, "settled", "lost", "note", false], [H2, "settled", "done", "note", false]]);
  expect(leases(run)).toEqual([]);
}, TIMEOUT);
