/**
 * Background tool calls as a host sees them: the checks a run makes of them before it starts, and
 * the calls `src/run.ts` hosts. This process's owner adopts a call that moved and sends its end to
 * the agent's steer inbox as a note signed by the call's label. Runs use the shared chat loop on
 * temp logs, with scripted models.
 */

import { afterAll, afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { loadFlow } from "../src/compose/loader.ts";
import { ToolCallStarted } from "../src/events.ts";
import type { ChatModel } from "../src/llm/events.ts";
import { type ScriptedReply, ScriptedModel } from "../src/llm/testing.ts";
import { toolLimitText } from "../src/nodes/agent/results.ts";
import { isLocked, virtualScheduler, withWarnings } from "../src/platform.ts";
import { isActionMessage } from "../src/nodes/base.ts";
import {
  advance,
  backgroundCalls,
  cancel,
  cancelBackground,
  close,
  disposeBackground,
  holdNotes,
  inspectRun,
  interrupt,
  loadRecordedFlow,
  type NoteEvent,
  pendingCalls,
  release,
  replayRunLog,
  runFlow,
  send,
  withdraw,
} from "../src/run.ts";
import { leasePath } from "../src/runtime/background_lease.ts";
import { type DeliveryOp, prepareDelivery } from "../src/runtime/engine.ts";
import {
  BackgroundAttachedRecord,
  BackgroundCancelledRecord,
  BackgroundSettledRecord,
  InboxWithdrawnRecord,
  InterruptedRecord,
  JsonlRunLog,
  NodeStepRecord,
  readRunLog,
  type RunLog,
} from "../src/runtime/log.ts";
import { commitPrepared, DeliveryRefused, type PreparedTransition } from "../src/runtime/state.ts";
import { type BackgroundClaim, pending, type ToolContext } from "../src/tools/context.ts";
import { ReportedToolError } from "../src/tools/errors.ts";
import { tool } from "../src/tools/function_tools.ts";
import type { GatedCall } from "../src/tools/gate.ts";
import type { ToolEntry } from "../src/tools/registry.ts";
import type { JsonObject } from "../src/typesys/json.ts";
import {
  type BackgroundCancelled,
  BackgroundDetached,
  type BackgroundOptions,
  BackgroundTimedOut,
  DEFAULT_PEOPLE,
  isBackgroundCancelled,
  labelStem,
  toolLabelRefusal,
} from "../src/tools/background.ts";
import { withAppendHook } from "./helpers/append_hook.ts";
import {
  backgroundOfLog,
  callOf,
  chat,
  chatLoop,
  freshLog,
  handleOf,
  replayLog,
  resultOf,
  sendsOf,
  settled,
  settleTicks,
  slowTool,
  spawnChild,
  stepsOf,
  resultText,
  toolResultText,
  until,
  yieldOf,
} from "./helpers/background_flows.ts";
import { hostEnv } from "./helpers/mcp_helpers.ts";
import { callReply, rejected, serving, textReply, userText } from "./helpers/run_state_fixtures.ts";

const dir = mkdtempSync(join(tmpdir(), "yian-background-host-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
// No test leaves a call running into the next.
afterEach(() => disposeBackground());

const env = hostEnv(dir);
const model = new ScriptedModel([], { provider: "openai", model: "test-model" });

test("background_tools needs a run log", async () => {
  const flow = await loadFlow(chatLoop());
  await expect(runFlow(flow, {}, { env, tools: { build: slowTool().tool }, models: serving(model) })).rejects.toThrow(
    "background_tools needs a run log",
  );
  // Before any tool module starts: this one's import would fail the run otherwise.
  writeFileSync(join(dir, "broken.ts"), 'throw new Error("boom");\n');
  const text = chatLoop({ tools: ["build", "broken"] }).replace("nodes:\n", "uses:\n  broken: ./broken.ts\nnodes:\n");
  const modules = await loadFlow(text, { searchPaths: [dir] });
  await expect(runFlow(modules, {}, { env, tools: { build: slowTool().tool }, models: serving(model) })).rejects.toThrow(
    "node 'loop/chat': background_tools needs a run log; pass runFlow a log",
  );
  // An agent that runs every call to its end needs none.
  const plain = await loadFlow(chatLoop({ background: false }));
  const result = await runFlow(plain, {}, { env, tools: { build: slowTool().tool }, models: serving(model) });
  expect(result.status).toBe("waiting");
});

test("a label that reads as a person, or a reserved stem, refuses the run at start", async () => {
  const flow = await loadFlow(chatLoop());
  const log = freshLog();
  const options = { env, log, tools: { build: slowTool().tool }, models: serving(model) };
  await expect(runFlow(flow, {}, { ...options, background: { people: ["Build"] } })).rejects.toThrow(
    "tool `build`'s label `build` reads as `Build`, one of the people",
  );
  const shell = slowTool({ label: "shell" }).tool;
  await expect(
    runFlow(flow, {}, { ...options, log: freshLog(), tools: { build: shell }, background: { reserved: { shell: ["terminal_run"] } } }),
  ).rejects.toThrow("label stem `shell` is reserved for terminal_run");
  expect(existsSync(log)).toBe(false); // refused before the run start
  // The tool a reserved stem is for may take it, and a tool that declares no background is never checked.
  const allowed = { reserved: { shell: ["build"] }, people: ["Build"] };
  await expect(runFlow(flow, {}, { ...options, tools: { build: shell }, background: allowed })).resolves.toMatchObject({
    status: "waiting",
  });
  const plain = { build: slowTool(null).tool };
  await expect(
    runFlow(flow, {}, { ...options, log: freshLog(), tools: plain, background: { people: ["Build"] } }),
  ).resolves.toMatchObject({ status: "waiting" });
});

test("a resume checks the labels with its own people, before it appends", async () => {
  const flow = await loadFlow(chatLoop());
  const log = freshLog();
  const tools = { build: slowTool().tool };
  await runFlow(flow, {}, { env, log, tools, models: serving(model) });
  await send(log, "m", userText("go"), { env });
  const before = statSync(log).size;
  await expect(advance({ log, env, tools, models: serving(model), background: { people: ["Build"] } })).rejects.toThrow(
    "tool `build`'s label `build` reads as `Build`, one of the people",
  );
  expect(statSync(log).size).toBe(before);
});

test("background options are checked", async () => {
  const flow = await loadFlow(chatLoop());
  const options = { env, log: freshLog(), tools: { build: slowTool().tool }, models: serving(model) };
  await expect(runFlow(flow, {}, { ...options, background: { people: "Ada" } as never })).rejects.toThrow(
    "background.people must be a list of names",
  );
  await expect(runFlow(flow, {}, { ...options, background: { later: true } as never })).rejects.toThrow(
    "background has an unknown option 'later'",
  );
  await expect(runFlow(flow, {}, { ...options, background: { reserved: { shell: "run" } } as never })).rejects.toThrow(
    "background.reserved['shell'] must be a list of tool names",
  );
  await expect(runFlow(flow, {}, { ...options, background: { onNote: "later" } as never })).rejects.toThrow(
    "background.onNote must be a function or null",
  );
  await expect(runFlow(flow, {}, { ...options, background: { signers: ["build 1"] } as never })).rejects.toThrow(
    "background.signers must be a function or null",
  );
});

test("labels: a stem, and the default people", () => {
  expect([labelStem("shell 3"), labelStem("build"), labelStem("shell 3a")]).toEqual(["shell", "build", "shell 3a"]);
  const labels = { people: DEFAULT_PEOPLE, reserved: {} };
  expect(toolLabelRefusal("The User", "t", labels)).toContain("reads as `the user`");
  expect(toolLabelRefusal("the user 2", "t", labels)).toContain("reads as `the user`");
  expect(toolLabelRefusal("yian", "t", labels)).toContain("is reserved: nothing is signed yian or office");
  expect(toolLabelRefusal("build", "t", labels)).toBeNull();
});

// --- the calls a run hosts ---------------------------------------------------- //

const CONFIG = { provider: "openai", model: "test-model" };

/** The seq of the log's first agent `model_call` step, or `Infinity` while there is none. */
function replySeq(log: string): number {
  const reply = readRunLog(log).find(({ record }) => record instanceof NodeStepRecord && record.step["kind"] === "model_call");
  return reply?.seq ?? Infinity;
}

test("a run's moved call is adopted by this process, and its end note reaches the agent's inbox", async () => {
  const scheduler = virtualScheduler(Date.parse("2026-01-01T00:00:00Z"));
  const build = slowTool({ wait: 0 });
  const model = new ScriptedModel([callReply(["build", {}, "c1"]), textReply("started")], CONFIG);
  const { log, result } = await chat(chatLoop({ times: 2 }), { tools: { build: build.tool }, models: serving(model), scheduler }, "go");
  expect(result.status).toBe("waiting");
  const handle = yieldOf(stepsOf(log, "loop#0/chat"), "c1")!["handle"] as string;
  build.finish("exit 0");
  await until(() => settled(log, handle));
  expect(sendsOf(log).at(-1)).toMatchObject({
    key: `background:${handle}:end`,
    value: { author: "build 1" },
    by: { kind: "tool", name: "build", node: "loop#0/chat" },
    background: { handle, outcome: "done", result: "exit 0" },
  });
  expect(build.calls[0]!.ctx.signal.aborted).toBe(false); // its own end aborts nothing
});

test("signers that throw, or give no list, are a host's bug: the claim warns, avoids none, and the run goes on", async () => {
  const broken = [
    [() => { throw new Error("host bug"); }, "a host's background.signers threw (host bug)"],
    [() => new Set(["build 1"]), "a host's background.signers must give a list of labels, got Set"],
  ] as const;
  for (const [signers, why] of broken) {
    const build = slowTool({ wait: 0 });
    const model = new ScriptedModel([callReply(["build", {}, "c1"]), textReply("started"), textReply("heard")], CONFIG);
    const warned: string[] = [];
    const options = { tools: { build: build.tool }, models: serving(model), background: { signers: signers as () => string[] } };
    const { log, drive, result } = await withWarnings(
      (message) => void warned.push(message),
      () => chat(chatLoop({ times: 3 }), options, "go"),
    );
    expect(result.status).toBe("waiting");
    const handle = yieldOf(stepsOf(log, "loop#0/chat"), "c1")!["handle"] as string;
    expect(yieldOf(stepsOf(log, "loop#0/chat"), "c1")).toMatchObject({ label: "build 1" });
    expect(warned).toEqual([`${why}, so the call's label avoids no signer's`]);
    // The run resumes: the end note's turn runs.
    build.finish("exit 0");
    await until(() => settled(log, handle));
    expect((await advance(drive)).status).toBe("waiting");
    expect(model.requests).toHaveLength(3);
  }
});

test("a yield the log refuses gives its label back, so a resume in this process numbers from 1", async () => {
  // As the crash sweep cuts: the cut run and its resume share this process's owner of the log.
  const flow = await loadFlow(chatLoop({ times: 2 }));
  const log = freshLog();
  const env = hostEnv(dirname(log));
  const build = slowTool({ wait: 0 }, {}, { resumable: true });
  const first = { env, log, tools: { build: build.tool }, models: serving(new ScriptedModel([callReply(["build", {}, "c1"])], CONFIG)) };
  // After the reply's model_call: the yield's append is refused.
  const cut = (runLog: RunLog) => {
    if (runLog.nextSequence > replySeq(log)) throw new Error("cut");
  };
  await withAppendHook(cut, async () => {
    await runFlow(flow, {}, first);
    await send(log, "m", userText("go"), { env });
    await expect(advance(first)).rejects.toThrow("cut");
  });
  expect(yieldOf(stepsOf(log, "loop#0/chat"), "c1")).toBeUndefined();
  await advance({ log, env, tools: { build: build.tool }, models: serving(new ScriptedModel([textReply("started")], CONFIG)) });
  // Sent again at attempt 2, and moved again.
  expect(build.calls.map((call) => call.ctx.attempt)).toEqual([1, 2]);
  expect(yieldOf(stepsOf(log, "loop#0/chat"), "c1")).toMatchObject({ label: "build 1" });
});

test("an agent whose steer inbox can't hold a Message runs its calls to their end, with one warning", async () => {
  // A def's agent reads its `Inbox(Any)` input as its steer inbox, given the run's `Inbox(str)`.
  const flow = await loadFlow(`
id: through-a-def
name: through_a_def
llm_config: {provider: openai, model: test-model}
input:
  m: !Inbox(str)
defs:
  turn:
    input:
      m: !Inbox(Any)
    nodes:
      chat:
        kind: agent
        prompt: build it
        tools: [build]
        steer_inbox: \${input.m}
        background_tools: true
        output: !str
    output: \${chat.output}
nodes:
  step: {kind: call, call: turn, input: {m: "\${input.m}"}}
output: \${step.output}
`);
  const log = freshLog();
  const build = slowTool({ wait: 0 }, {}, { endsAtOnce: true });
  const model = new ScriptedModel([callReply(["build", {}, "c1"], ["build", {}, "c2"]), textReply("built it")], CONFIG);
  const warned: string[] = [];
  const options = { env: hostEnv(dirname(log)), log, tools: { build: build.tool }, models: serving(model) };
  const result = await withWarnings((message) => void warned.push(message), () => runFlow(flow, {}, options));
  expect(result.output).toBe("built it");
  expect(build.calls.map((call) => call.ctx.background)).toEqual([null, null]);
  expect(warned).toEqual(["calls on steer inbox 'm' run to their end: its events can't be a Message, which a background call's notes are"]);
});

test("a waiting run lists its open background calls, and onNote fires once the note lands", async () => {
  const build = slowTool({ wait: 0 });
  const notes: NoteEvent[] = [];
  const model = new ScriptedModel([callReply(["build", {}, "c1"]), textReply("started"), textReply("it built")], CONFIG);
  const options = { tools: { build: build.tool }, models: serving(model), background: { onNote: (note: NoteEvent) => void notes.push(note) } };
  const { log, drive, result } = await chat(chatLoop({ times: 2 }), options, "go");
  const handle = handleOf(log, "c1");
  expect(result.background).toEqual([
    {
      handle,
      inbox: "m",
      tool: "build",
      label: "build 1",
      node: "loop#0/chat",
      owner: yieldOf(stepsOf(log, "loop#0/chat"), "c1")!["owner"] as string,
      startedAt: callOf(log, handle)!.startedAt,
      state: "open",
      outcome: null,
      delivered: null,
      live: true,
    },
  ]);
  build.finish("exit 0");
  await until(() => notes.length === 1);
  expect(notes).toEqual([{ log, handle, kind: "end", quiet: false, seq: sendsOf(log).at(-1)!.seq, outcome: "done" }]);
  const next = await advance(drive);
  expect([next.status, next.background]).toEqual(["succeeded", []]);
  expect(model.requests[2]!.messages.at(-1)!.text()).toContain("build 1 (handle `");
});

test("a note's turn is held to the agent's tool-iteration cap, and counts toward the loop's times", async () => {
  const flowText = chatLoop({ times: 2, tools: ["build", "lookup"] }).replace(
    "        background_tools: true\n",
    "        background_tools: true\n        env: {max_tool_iterations: 2}\n",
  );
  const build = slowTool({ wait: 0 });
  const lookup = slowTool(null, {}, { endsAtOnce: true, name: "lookup" });
  const model = new ScriptedModel(
    [
      callReply(["build", {}, "c1"]), textReply("started"), // turn 1
      callReply(["lookup", {}, "l1"]), callReply(["lookup", {}, "l2"]), textReply("it built"), // the note's turn
    ],
    CONFIG,
  );
  const { log, drive } = await chat(flowText, { tools: { build: build.tool, lookup: lookup.tool }, models: serving(model) }, "go");
  build.finish("exit 0");
  await until(() => settled(log, handleOf(log, "c1")));
  const result = await advance(drive);
  expect(lookup.calls).toHaveLength(1); // the second call met the cap
  expect(toolResultText(model.requests[4]!, "l2")).toBe(toolLimitText(2));
  expect(result.status).toBe("succeeded"); // the note's turn was the loop's second, and last
});

test("the run's end cancels a background call still running, and aborts it", async () => {
  const build = slowTool({ wait: 0 });
  const model = new ScriptedModel([callReply(["build", {}, "c1"]), textReply("done")], CONFIG);
  const { log, result } = await chat(chatLoop({ times: 1 }), { tools: { build: build.tool }, models: serving(model) }, "go");
  expect(result.status).toBe("succeeded");
  expect(callOf(log, handleOf(log, "c1"))).toMatchObject({ state: "settled", outcome: "cancelled", delivered: "none" });
  const reason = build.calls[0]!.ctx.signal.reason;
  expect([isBackgroundCancelled(reason), (reason as BackgroundCancelled).why]).toEqual([true, "run_end"]);
  build.finish("late");
  await settleTicks();
  expect(sendsOf(log).filter((sent) => sent.key?.startsWith("background:"))).toEqual([]); // refused ended, dropped
});

test("cancel(log) from this process ends the run and aborts its calls", async () => {
  const build = slowTool({ wait: 0 });
  const model = new ScriptedModel([callReply(["build", {}, "c1"]), textReply("started")], CONFIG);
  const { log, env, result } = await chat(chatLoop({ times: 2 }), { tools: { build: build.tool }, models: serving(model) }, "go");
  expect(result.status).toBe("waiting");
  expect(build.calls[0]!.ctx.signal.aborted).toBe(false);
  await cancel(log, { env });
  expect((build.calls[0]!.ctx.signal.reason as BackgroundCancelled).why).toBe("run_end");
});

test("cancelBackground cancels one, some, or all of the inbox's calls, and the owner aborts them", async () => {
  const build = slowTool({ wait: 0 });
  const model = new ScriptedModel([callReply(["build", {}, "c1"], ["build", {}, "c2"]), textReply("started")], CONFIG);
  const { log, env } = await chat(chatLoop({ times: 2 }), { tools: { build: build.tool }, models: serving(model) }, "go");
  const [h1, h2] = [handleOf(log, "c1"), handleOf(log, "c2")];
  const { seq, handles } = await cancelBackground(log, "m", { env, handles: [h1] });
  expect(handles).toEqual([h1]);
  expect(readRunLog(log).find((envelope) => envelope.seq === seq)!.record).toMatchObject({ inbox: "m", handles: [h1], by: null, why: "host" });
  expect((build.calls[0]!.ctx.signal.reason as BackgroundCancelled).why).toBe("host");
  expect(build.calls[1]!.ctx.signal.aborted).toBe(false);
  // A settled call is left out, so nothing is appended.
  expect(await cancelBackground(log, "m", { env, handles: [h1] })).toEqual({ seq: null, handles: [] });
  const by = { kind: "user", name: "Ada" } as const;
  expect((await cancelBackground(log, "m", { env, by })).handles).toEqual([h2]);
  expect(readRunLog(log).at(-1)!.record).toMatchObject({ handles: [h2], by });
  await expect(cancelBackground(log, "m", { env, handles: ["r/nope/1/0"] })).rejects.toThrow(DeliveryRefused);
  await expect(cancelBackground(log, "m", { env, handles: [] })).rejects.toThrow("handles must name at least one call");
  await expect(cancelBackground(log, "m", { env, handles: [1] as never })).rejects.toThrow("handles must be a list of call handles");
  build.finish("late");
  build.finish("late");
  await settleTicks();
  expect(sendsOf(log).filter((sent) => sent.key?.startsWith("background:"))).toEqual([]);
  expect(backgroundOfLog(log).map((call) => [call.outcome, call.delivered])).toEqual([["cancelled", "none"], ["cancelled", "none"]]);
});

/**
 * Run the chat loop with `build` on a fresh log and send "go", all under an append hook that
 * refuses every append once the log holds an interrupt that cancels background calls. Once `build`
 * has started, interrupt with `cancelBackground`: that record lands, the yield after it is refused,
 * and the run raises. Returns the cut log and what `advance` takes.
 */
async function cutRightAfterInterruptCancel(build: ReturnType<typeof slowTool>) {
  const flow = await loadFlow(chatLoop({ times: 2 }));
  const log = freshLog();
  const env = hostEnv(dirname(log));
  const opts = { env, tools: { build: build.tool }, models: serving(new ScriptedModel([callReply(["build", {}, "c1"])], CONFIG)) };
  const cut = () => {
    if (readRunLog(log).some(({ record }) => record instanceof InterruptedRecord && record.cancelBackground)) throw new Error("cut");
  };
  await withAppendHook(cut, async () => {
    await runFlow(flow, {}, { ...opts, log });
    await send(log, "m", userText("go"), { env });
    const running = advance({ ...opts, log });
    await until(() => build.calls.length === 1);
    await interrupt(log, "m", { env, cancelBackground: true });
    await expect(running).rejects.toThrow("cut");
  });
  return { log, opts };
}

test("a crash between an interrupt-cancel and the yield of a call it moved: the resend is cancelled at its yield", async () => {
  const build = slowTool({ wait: 5 }, {}, { resumable: true });
  const { log, opts } = await cutRightAfterInterruptCancel(build);
  expect(readRunLog(log).at(-1)!.record).toMatchObject({ inbox: "m", cancelBackground: true });
  expect(yieldOf(stepsOf(log, "loop#0/chat"), "c1")).toBeUndefined();
  await advance({ log, ...opts, models: serving(new ScriptedModel([], CONFIG)) }); // the resume sends build again
  const resent = build.calls.at(-1)!;
  expect(resent.ctx.attempt).toBe(2);
  expect(yieldOf(stepsOf(log, "loop#0/chat"), "c1")).toMatchObject({ moved: "interrupt", cancelled: true });
  expect((resent.ctx.signal.reason as BackgroundCancelled).why).toBe("interrupt");
  expect(backgroundOfLog(log).map((call) => [call.state, call.outcome])).toEqual([["settled", "cancelled"]]);
  build.finish("late");
  build.finish("late");
  await settleTicks();
  expect(sendsOf(log).filter((sent) => sent.key?.startsWith("background:"))).toEqual([]); // nothing was adopted
});

test("a cancel press while an earlier interrupt's move is still committing cancels it at its yield, though no call is open yet", async () => {
  const hold = Promise.withResolvers<void>();
  const build = slowTool({ wait: 5, onYield: () => hold.promise.then(() => ({})) });
  const flow = await loadFlow(chatLoop({ times: 2 }));
  const log = freshLog();
  const env = hostEnv(dirname(log));
  const opts = { env, log, tools: { build: build.tool }, models: serving(new ScriptedModel([callReply(["build", {}, "c1"])], CONFIG)) };
  await runFlow(flow, {}, opts);
  await send(log, "m", userText("go"), { env });
  const running = advance(opts);
  await until(() => build.calls.length === 1);
  await interrupt(log, "m", { env }); // moves the call, whose hook holds its yield
  const press = await interrupt(log, "m", { env, cancelBackground: true }); // the agent is already stopping
  expect(readRunLog(log).at(-1)!.record).toEqual(new BackgroundCancelledRecord({ inbox: "m", handles: [], why: "interrupt" }));
  expect(press.cancelled).toEqual([]);
  hold.resolve();
  expect((await running).status).toBe("waiting");
  expect(yieldOf(stepsOf(log, "loop#0/chat"), "c1")).toMatchObject({ moved: "interrupt", cancelled: true });
  expect((build.calls[0]!.ctx.signal.reason as BackgroundCancelled).why).toBe("interrupt");
});

test("a press whose turn is over cancels the open calls only: the next turn's reader isn't cut, and a call it moves isn't cancelled", async () => {
  const build = slowTool({ wait: 0 });
  const hold = Promise.withResolvers<void>();
  const stall = slowTool({ wait: 0, onYield: () => hold.promise.then(() => ({})) }, {}, { name: "stall" });
  const model = new ScriptedModel(
    [callReply(["build", {}, "c1"]), textReply("started"), callReply(["stall", {}, "c2"]), textReply("stalled")],
    CONFIG,
  );
  const flow = await loadFlow(chatLoop({ tools: ["build", "stall"], times: 2 }));
  const log = freshLog();
  const env = hostEnv(dirname(log));
  const opts = { env, log, tools: { build: build.tool, stall: stall.tool }, models: serving(model) };
  await runFlow(flow, {}, opts);
  await send(log, "m", userText("go"), { env });
  expect((await advance(opts)).status).toBe("waiting");
  // The person presses as turn 1 shows; the press lands once turn 2 has taken the next message.
  const seen = readRunLog(log).at(-1)!.seq;
  await send(log, "m", userText("next"), { env });
  const running = advance(opts);
  await until(() => stall.calls.length === 1); // moving, its yield held
  const press = await interrupt(log, "m", { env, seen, cancelBackground: true });
  const h1 = handleOf(log, "c1");
  expect(readRunLog(log).at(-1)!.record).toEqual(new BackgroundCancelledRecord({ inbox: "m", handles: [h1], why: "host" }));
  expect([press.turnOver, press.nodes, press.cancelled]).toEqual([true, [], [h1]]);
  hold.resolve();
  const done = await running;
  expect([done.status, done.output]).toEqual(["succeeded", "stalled"]);
  expect(yieldOf(stepsOf(log, "loop#1/chat"), "c2")).toMatchObject({ moved: "at_once", cancelled: false });
  expect((build.calls[0]!.ctx.signal.reason as BackgroundCancelled).why).toBe("host");
});

/** `a` and, once `heard` takes from `q`, `b`: both read `m` as their steer inbox, with `background_tools`. */
const OLD_AND_NEW = `
id: old_and_new
name: old_and_new
llm_config: {provider: openai, model: test-model}
input:
  m: !Inbox(Message)
  q: !Inbox(Message)
nodes:
  a:
    kind: agent
    prompt: go
    tools: [buildA]
    steer_inbox: \${input.m}
    background_tools: true
    output: !Optional(str)
  heard: {kind: call, call: take, input: {from: "\${input.q}", take: one}}
  b:
    kind: agent
    input: {got: "\${heard.output.events}"}
    prompt: "heard \${got}"
    tools: [buildB]
    steer_inbox: \${input.m}
    background_tools: true
    output: !Optional(str)
output: '\${(a.output :- "-") + "/" + (b.output :- "-")}'
`;

test("a press that cuts only the turn shown cancels at their yield the calls of the readers it names, not the next turn's", async () => {
  const holds = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const buildA = slowTool({ wait: 0, onYield: () => holds[0]!.promise.then(() => ({})) }, {}, { name: "buildA" });
  const buildB = slowTool({ wait: 0, onYield: () => holds[1]!.promise.then(() => ({})) }, {}, { name: "buildB" });
  const model = new ScriptedModel([callReply(["buildA", {}, "c1"]), callReply(["buildB", {}, "c2"]), textReply("b done")], CONFIG);
  const log = freshLog();
  const env = hostEnv(dirname(log));
  const opts = { env, log, tools: { buildA: buildA.tool, buildB: buildB.tool }, models: serving(model), numWorkers: 4 };
  const running = runFlow(await loadFlow(OLD_AND_NEW), {}, opts);
  await until(() => buildA.calls.length === 1); // a's call moves, its yield held
  // The person presses as a's reply shows; a take on the other branch, and b, come before it lands.
  const seen = readRunLog(log).at(-1)!.seq;
  await send(log, "q", userText("go"), { env });
  await until(() => buildB.calls.length === 1);
  const press = await interrupt(log, "m", { env, seen, cancelBackground: true });
  expect(readRunLog(log).find((e) => e.seq === press.seq)!.record).toMatchObject({ nodes: ["a"], cancelBackground: true });
  for (const hold of holds) hold.resolve();
  const done = await running;
  expect([done.status, done.output]).toEqual(["succeeded", "-/b done"]);
  expect(yieldOf(stepsOf(log, "a"), "c1")).toMatchObject({ cancelled: true });
  expect(yieldOf(stepsOf(log, "b"), "c2")).toMatchObject({ cancelled: false });
});

test("an unfenced press that cancels background calls cancels at its yield a call of the reader an earlier press cut too", async () => {
  const holds = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const buildA = slowTool({ wait: 0, onYield: () => holds[0]!.promise.then(() => ({})) }, {}, { name: "buildA" });
  const buildB = slowTool({ wait: 0, onYield: () => holds[1]!.promise.then(() => ({})) }, {}, { name: "buildB" });
  const model = new ScriptedModel([callReply(["buildA", {}, "c1"]), callReply(["buildB", {}, "c2"])], CONFIG);
  const log = freshLog();
  const env = hostEnv(dirname(log));
  const opts = { env, log, tools: { buildA: buildA.tool, buildB: buildB.tool }, models: serving(model), numWorkers: 4 };
  const running = runFlow(await loadFlow(OLD_AND_NEW), {}, opts);
  await until(() => buildA.calls.length === 1); // a's call moves, its yield held
  expect(await interrupt(log, "m", { env })).toMatchObject({ nodes: ["a"] });
  await send(log, "q", userText("go"), { env });
  await until(() => buildB.calls.length === 1);
  const press = await interrupt(log, "m", { env, cancelBackground: true });
  expect(readRunLog(log).find((e) => e.seq === press.seq)!.record).toMatchObject({ nodes: ["b"], cancelBackground: true });
  for (const hold of holds) hold.resolve();
  const done = await running;
  expect([done.status, done.output]).toEqual(["succeeded", "-/-"]);
  expect(yieldOf(stepsOf(log, "a"), "c1")).toMatchObject({ cancelled: true });
  expect(yieldOf(stepsOf(log, "b"), "c2")).toMatchObject({ cancelled: true });
});

test("an offline press that cancels background calls of a crashed run cancels the call it resends at its yield", async () => {
  const build = slowTool({ wait: 1 }, {}, { resumable: true });
  const flow = await loadFlow(chatLoop({ times: 2 }));
  const log = freshLog();
  const env = hostEnv(dirname(log));
  const opts = { env, tools: { build: build.tool }, models: serving(new ScriptedModel([callReply(["build", {}, "c1"])], CONFIG)) };
  await runFlow(flow, {}, { ...opts, log });
  await send(log, "m", userText("go"), { env });
  // The process dies as the call would move: its yield never lands.
  const cut = () => {
    if (build.calls.length > 0) throw new Error("cut");
  };
  await withAppendHook(cut, () => expect(advance({ ...opts, log })).rejects.toThrow("cut"));
  const press = await interrupt(log, "m", { env, cancelBackground: true });
  expect(readRunLog(log).at(-1)!.record).toMatchObject({ nodes: ["loop#0/chat"], cancelBackground: true });
  expect(press.cancelled).toEqual([]);
  await advance({ ...opts, log, models: serving(new ScriptedModel([], CONFIG)) }); // the resume sends build again
  expect(build.calls.at(-1)!.ctx.attempt).toBe(2);
  expect(yieldOf(stepsOf(log, "loop#0/chat"), "c1")).toMatchObject({ cancelled: true });
  expect((build.calls.at(-1)!.ctx.signal.reason as BackgroundCancelled).why).toBe("interrupt");
});

/**
 * Advance the chat loop under a host stop: its reply moves `build` (wait 0), then the next one runs
 * `stall`, which ends only when its signal aborts; once `stall` has started, the stop aborts.
 * Returns the log, `build`, and the run's rejection.
 */
async function stoppedRunWithMovedCall() {
  const build = slowTool({ wait: 0 });
  let stalled = false;
  const stall = tool({
    name: "stall",
    description: "Stall.",
    parameters: { type: "object" },
    execute: (_args, ctx) => ((stalled = true), new Promise((_resolve, reject) => ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason)))),
  });
  const flow = await loadFlow(chatLoop({ tools: ["build", "stall"], times: 2 }));
  const log = freshLog();
  const env = hostEnv(dirname(log));
  const model = new ScriptedModel([callReply(["build", {}, "c1"]), callReply(["stall", {}, "s1"])], CONFIG);
  const stop = new AbortController();
  const opts = { env, log, tools: { build: build.tool, stall }, models: serving(model) };
  await runFlow(flow, {}, opts);
  await send(log, "m", userText("go"), { env });
  const running = advance({ ...opts, signal: stop.signal });
  await until(() => stalled);
  stop.abort(new Error("stop"));
  return { log, build, raised: await rejected(running) };
}

test("a host stop records the end of the run's background calls before the segment lets go of the log", async () => {
  const { log, raised } = await stoppedRunWithMovedCall();
  expect((raised as Error).message).toBe("stop");
  expect(readRunLog(log).slice(-2).map((envelope) => envelope.kind)).toEqual(["run_stopped", "background_cancelled"]);
  expect(readRunLog(log).at(-1)!.record).toEqual(new BackgroundCancelledRecord({ inbox: null, handles: [handleOf(log, "c1")], why: "stop" }));
  expect(backgroundOfLog(log).map((call) => [call.state, call.outcome])).toEqual([["settled", "cancelled"]]);
});

test("a host stop while an advance sets up its segment records the end of the run's background calls too", async () => {
  const build = slowTool({ wait: 0 });
  const model = new ScriptedModel([callReply(["build", {}, "c1"]), textReply("started")], CONFIG);
  const { log, env, drive } = await chat(chatLoop({ times: 2 }), { tools: { build: build.tool }, models: serving(model) }, "go");
  await send(log, "m", userText("again"), { env });
  const stop = new AbortController();
  // The check runs while the log is held, before the segment's engine runs: the stop lands there.
  const checkLlmConfigs = async () => stop.abort(new Error("stop"));
  expect(((await rejected(advance({ ...drive, signal: stop.signal, checkLlmConfigs }))) as Error).message).toBe("stop");
  expect(readRunLog(log).at(-1)!.record).toEqual(new BackgroundCancelledRecord({ inbox: null, handles: [handleOf(log, "c1")], why: "stop" }));
  expect((build.calls[0]!.ctx.signal.reason as BackgroundCancelled).why).toBe("stop");
});

test("a host stop aborts this process's calls; a crash before its record leaves the handles open", async () => {
  const stopped = await stoppedRunWithMovedCall();
  expect((stopped.build.calls[0]!.ctx.signal.reason as BackgroundCancelled).why).toBe("stop");
  const crash = (_log: RunLog, record: unknown) => {
    if (record instanceof BackgroundCancelledRecord) throw new Error("crash");
  };
  const crashed = await withAppendHook(crash, () => stoppedRunWithMovedCall());
  expect((crashed.raised as Error).message).toBe("stop");
  expect(backgroundOfLog(crashed.log).map((call) => call.state)).toEqual(["open"]);
  expect(crashed.build.calls[0]!.ctx.signal.aborted).toBe(false); // left to the restart rule
});

test("a note owed under a hold isn't sent after its call is cancelled", async () => {
  const build = slowTool({ wait: 0 });
  const model = new ScriptedModel([callReply(["build", {}, "c1"]), textReply("started")], CONFIG);
  const { log, env } = await chat(chatLoop({ times: 2 }), { tools: { build: build.tool }, models: serving(model) }, "go");
  const handle = handleOf(log, "c1");
  const hold = await holdNotes(log);
  expect(await build.calls[0]!.ctx.background!.note("50%")).toEqual({ sent: true }); // withheld at once, so owed
  expect(callOf(log, handle)!.owed).toHaveLength(1);
  const { seq } = await cancelBackground(log, "m", { env });
  expect(callOf(log, handle)).toMatchObject({ outcome: "cancelled", owed: [] });
  await hold.release();
  await settleTicks();
  expect(sendsOf(log).filter((sent) => sent.seq > seq!)).toEqual([]);
});

/** Deliver `op` to the waiting run of `flowText` at `log` as another process would: this process's owner never sees it. */
async function deliverElsewhere(log: string, flowText: string, op: DeliveryOp): Promise<void> {
  const authority = JsonlRunLog.resume(log);
  try {
    const state = replayRunLog(await loadFlow(flowText), authority);
    commitPrepared(authority, state, prepareDelivery(state, op) as PreparedTransition);
  } finally {
    authority.close();
  }
}

test("a call another process cancelled is stopped, with the cancel's reason, at this process's next advance of the run, if its watch hasn't yet", async () => {
  const flowText = chatLoop({ times: 3 });
  const moved = async () => {
    const build = slowTool({ wait: 0 });
    const model = new ScriptedModel([callReply(["build", {}, "c1"]), textReply("started"), textReply("again")], CONFIG);
    return { build, ...(await chat(flowText, { tools: { build: build.tool }, models: serving(model) }, "go")) };
  };
  const cancelled = await moved();
  await deliverElsewhere(cancelled.log, flowText, { kind: "background_cancel", inbox: "m", why: "host" });
  await send(cancelled.log, "m", userText("again"), { env: cancelled.env });
  await advance(cancelled.drive);
  expect((cancelled.build.calls[0]!.ctx.signal.reason as BackgroundCancelled).why).toBe("host");
  // A run another process ended: this process's advance finds it over, and stops the call then.
  const ended = await moved();
  await deliverElsewhere(ended.log, flowText, { kind: "cancel" });
  expect((await advance(ended.drive)).status).toBe("cancelled");
  expect((ended.build.calls[0]!.ctx.signal.reason as BackgroundCancelled).why).toBe("run_end");
});

test("a call that moves in a run's first segment sends its note with the run's id and recorded limits", async () => {
  // The agent runs in `runFlow`'s own segment, then the run waits at a take.
  const flow = await loadFlow(`
id: first
name: first
llm_config: {provider: openai, model: test-model}
input:
  m: !Inbox(Message)
nodes:
  chat:
    kind: agent
    prompt: build it
    tools: [build]
    steer_inbox: \${input.m}
    background_tools: true
    output: !str
  heard: {kind: call, call: take, depends_on: [chat], input: {from: "\${input.m}", take: all}}
output: \${chat.output}
`);
  const log = freshLog();
  const build = slowTool({ wait: 0 });
  const model = new ScriptedModel([callReply(["build", {}, "c1"]), textReply("started")], CONFIG);
  const env = hostEnv(dirname(log), { YIAN_BACKGROUND_NOTE_CHARS: "3" });
  // The run's clock, so the note's "ended after 0 s" holds however slowly the test runs.
  const scheduler = virtualScheduler(0);
  const result = await runFlow(flow, {}, { env, log, runId: "r", tools: { build: build.tool }, models: serving(model), scheduler });
  expect(result.status).toBe("waiting");
  build.finish("exit 0");
  await until(() => settled(log, "r/chat/1/0"));
  expect(sendsOf(log).at(-1)).toMatchObject({ by: { kind: "tool", name: "build", run: "r", node: "chat" } });
  expect(sendsOf(log).at(-1)!.value).toMatchObject({ parts: [{ text: "build 1 (handle `r/chat/1/0`) ended after 0 s: done.\n\nexi\n… cut at 3 characters; background_wait with its handle returns all of it" }] });
});

test.each(["a new listener", "null"] as const)("an advance that can't move the run still takes its onNote (%s)", async (second) => {
  const build = slowTool({ wait: 0 });
  const heard: string[] = [];
  const model = new ScriptedModel([callReply(["build", {}, "c1"]), textReply("started")], CONFIG);
  const first = { tools: { build: build.tool }, models: serving(model), background: { onNote: () => void heard.push("first") } };
  const { log, env: runEnv, result } = await chat(chatLoop({ times: 2 }), first, "go");
  // Nothing can move, so this advance returns at once.
  const onNote = second === "null" ? null : () => void heard.push("second");
  const again = await advance({ log, env: runEnv, tools: { build: build.tool }, models: serving(model), background: { onNote } });
  expect([result.status, again.status]).toEqual(["waiting", "waiting"]);
  build.finish("exit 0");
  await until(() => settled(log, handleOf(log, "c1")));
  await settleTicks();
  expect(heard).toEqual(second === "null" ? [] : ["second"]);
});

test("a call the default interrupt moved still starts a turn when its note lands", async () => {
  const build = slowTool({ wait: 30 });
  const model = new ScriptedModel([callReply(["build", {}, "c1"]), textReply("it built")], CONFIG);
  const log = freshLog();
  const runEnv = hostEnv(dirname(log));
  const drive = { env: runEnv, log, tools: { build: build.tool }, models: serving(model) };
  await runFlow(await loadFlow(chatLoop({ times: 2 })), {}, drive);
  await send(log, "m", userText("go"), { env: runEnv });
  const running = advance(drive);
  await until(() => build.calls.length === 1);
  await interrupt(log, "m", { env: runEnv }); // the cut uses the turn's Stop up
  expect((await running).status).toBe("waiting");
  expect(yieldOf(stepsOf(log, "loop#0/chat"), "c1")).toMatchObject({ moved: "interrupt" });
  expect(build.calls[0]!.ctx.signal.aborted).toBe(false);
  build.finish("exit 0");
  await until(() => settled(log, handleOf(log, "c1")));
  const next = await advance(drive);
  expect([next.status, next.output]).toEqual(["succeeded", "it built"]);
  expect(model.requests[1]!.messages.at(-1)!.text()).toContain("build 1 (handle `");
});

test("a released call gets the window and moves like any call, an interrupt included", async () => {
  const build = slowTool({ wait: 30 });
  const model = new ScriptedModel([callReply(["build", {}, "c1"])], CONFIG);
  const options = { tools: { build: build.tool }, models: serving(model), beforeToolCall: () => pending() };
  const { log, env: runEnv, drive } = await chat(chatLoop({ times: 2 }), options, "go");
  const [held] = pendingCalls(log);
  await release(log, held!.callId, { env: runEnv });
  const running = advance(drive);
  await until(() => build.calls.length === 1);
  await interrupt(log, "m", { env: runEnv, until: "now" });
  expect((await running).status).toBe("waiting");
  expect(yieldOf(stepsOf(log, "loop#0/chat"), "c1")).toMatchObject({ handle: held!.callId, moved: "interrupt" });
  // Moved, never cut: the release keeps an interrupt from cutting a call it ran.
  expect([build.calls[0]!.ctx.signal.aborted, build.calls[0]!.ctx.interrupted.aborted]).toEqual([false, false]);
});

/** Agents `a`, then `b`, both reading `m` as their steer inbox with `background_tools`; then the run waits at a take. */
const TWO_AGENTS_ONE_INBOX = `
id: two
name: two
llm_config: {provider: openai, model: test-model}
input:
  m: !Inbox(Message)
nodes:
  heard: {kind: call, call: take, input: {from: "\${input.m}", take: all}}
  a:
    kind: agent
    input: {got: "\${heard.output.events}"}
    prompt: "heard \${got}"
    tools: [build]
    steer_inbox: \${input.m}
    background_tools: true
    output: !Optional(str)
  b:
    kind: agent
    depends_on: [a]
    prompt: go on
    tools: [build]
    steer_inbox: \${input.m}
    background_tools: true
    output: !Optional(str)
  rest: {kind: call, call: take, depends_on: [b], input: {from: "\${input.m}", take: all}}
output: \${b.output}
`;

test("two agents on one steer inbox share its calls and its cap", async () => {
  const build = slowTool({ wait: 0 });
  const model = new ScriptedModel(
    [callReply(["build", {}, "c1"]), textReply("a started"), callReply(["build", {}, "c1"]), textReply("b waits")],
    CONFIG,
  );
  const options = { tools: { build: build.tool }, models: serving(model), env: hostEnv(dir, { YIAN_BACKGROUND_MAX_OPEN: "1" }) };
  const { log } = await chat(TWO_AGENTS_ONE_INBOX, options, "go");
  expect(resultText(stepsOf(log, "b"), "c1")).toBe("1 background call is open: wait on one with background_wait, or stop one with background_cancel.");
  expect(backgroundOfLog(log).map((call) => [call.node, call.inbox, call.state])).toEqual([["a", "m", "open"]]);
  expect(build.calls).toHaveLength(1);
});

test("a released call isn't capped again: it passed the cap at its check, before the hold", async () => {
  // `a` and `b` read `m` side by side; the host holds `a`'s call, and `b`'s moves meanwhile.
  const flow = TWO_AGENTS_ONE_INBOX.replace("    depends_on: [a]\n", "    depends_on: [heard]\n").replace("depends_on: [b]", "depends_on: [a, b]");
  const build = slowTool({ wait: 0 });
  const model = new ScriptedModel([callReply(["build", {}, "c1"]), callReply(["build", {}, "c1"]), textReply("ok"), textReply("ok")], CONFIG);
  // `b`'s call runs only once `a`'s is held, so `a`'s passed the cap with none open.
  let held = () => {};
  const aHeld = new Promise<void>((resolve) => (held = resolve));
  const beforeToolCall = (call: GatedCall) => (call.node === "a" ? (held(), pending()) : aHeld.then(() => undefined));
  const options = { tools: { build: build.tool }, models: serving(model), beforeToolCall, env: hostEnv(dir, { YIAN_BACKGROUND_MAX_OPEN: "1" }) };
  const { log, drive } = await chat(flow, options, "go");
  expect(backgroundOfLog(log).map((call) => call.node)).toEqual(["b"]);
  await release(log, pendingCalls(log)[0]!.callId, { env: options.env });
  await advance(drive);
  expect(yieldOf(stepsOf(log, "a"), "c1")).toMatchObject({ moved: "at_once" });
  expect(backgroundOfLog(log).map((call) => call.node).sort()).toEqual(["a", "b"]);
});

test("the cap counts another reply's calls as they stood at the reply, so a resume after a cut refuses as the live check did", async () => {
  // Turn 1 moves A. Turn 2's first call moves when A's note lands, then its second is checked:
  // A was open at the reply, so with the first call two are open.
  const build = slowTool({ wait: 30 }, {}, { resumable: true });
  const model = new ScriptedModel(
    [
      callReply(["build", { wait: 0n }, "c1"]), textReply("started"),
      callReply(["build", { wait: 5n }, "c1"], ["build", { wait: 0n }, "c2"]), textReply("one more"),
    ],
    CONFIG,
  );
  const log = freshLog();
  const runEnv = hostEnv(dirname(log), { YIAN_BACKGROUND_MAX_OPEN: "2" });
  const drive = { env: runEnv, log, tools: { build: build.tool }, models: serving(model) };
  await runFlow(await loadFlow(chatLoop({ times: 3 })), {}, drive);
  await send(log, "m", userText("go"), { env: runEnv });
  await advance(drive);
  await send(log, "m", userText("more"), { env: runEnv });
  const running = advance(drive);
  await until(() => build.calls.length === 2);
  build.finish("A done"); // its note steers turn 2's first call, which moves
  await running;
  const refusal = "2 background calls are open: wait on one with background_wait, or stop one with background_cancel.";
  expect(resultText(stepsOf(log, "loop#1/chat"), "c2")).toBe(refusal);
  // Cut after the first call's yield, before the refusal: a resume checks the second call again.
  const lines = readFileSync(log, "utf8").split("\n").filter((line) => line !== "");
  const cut = lines.findIndex((line) => line.includes('"loop#1/chat"') && line.includes('"background":{'));
  const copy = join(mkdtempSync(join(dirname(log), "cut-")), "run.jsonl");
  writeFileSync(copy, `${lines.slice(0, cut + 1).join("\n")}\n`);
  const again = slowTool({ wait: 30 }, {}, { resumable: true });
  await advance({ env: runEnv, log: copy, tools: { build: again.tool }, models: serving(new ScriptedModel([textReply("one more")], CONFIG)) });
  expect(resultText(stepsOf(copy, "loop#1/chat"), "c2")).toBe(refusal);
  // Only the moved call, which no process runs at the copy, re-attaches: the refused one isn't sent.
  expect(again.calls.map(({ ctx }) => [ctx.callId?.endsWith("/loop#1/chat/1/0"), ctx.attempt])).toEqual([[true, 2]]);
});

// --- notes ---------------------------------------------------------------------- //

test("a loud note is numbered, keyed and signed, and refused before the move, after the end and past the cap", async () => {
  const replies: unknown[] = [];
  const build = slowTool({ wait: 0 }, {}, { onStart: async (ctx) => void replies.push(await ctx.background!.note("early")) });
  const model = new ScriptedModel([callReply(["build", {}, "c1"]), textReply("started")], CONFIG);
  const options = { tools: { build: build.tool }, models: serving(model), env: hostEnv(dir, { YIAN_BACKGROUND_MAX_NOTES: "2" }) };
  const { log } = await chat(chatLoop({ times: 3 }), options, "go");
  const ctx = build.calls[0]!.ctx;
  const handle = ctx.background!.handle;
  expect(replies).toEqual([{ sent: false, reason: "the call hasn't moved to the background yet" }]);
  expect(await ctx.background!.note("50%")).toEqual({ sent: true });
  expect(await ctx.background!.note("90%")).toEqual({ sent: true });
  expect(await ctx.background!.note("95%")).toEqual({ sent: false, reason: "a call sends at most 2 notes" });
  const notes = sendsOf(log).filter((sent) => sent.key !== null);
  expect(notes.map((sent) => [sent.key, sent.background])).toEqual([
    [`background:${handle}:1`, { handle, note: 1 }],
    [`background:${handle}:2`, { handle, note: 2 }],
  ]);
  expect(notes[0]).toMatchObject({
    value: { author: "build 1", parts: [{ type: "text", text: `build 1 (handle \`${handle}\`) is still running.\n\n50%` }] },
    by: { kind: "tool", name: "build", node: "loop#0/chat" },
  });
  expect(callOf(log, handle)).toMatchObject({ state: "open", notes: 2 });
  build.finish("done");
  await until(() => settled(log, handle));
  expect(await ctx.background!.note("late")).toEqual({ sent: false, reason: "the call has ended" });
});

/**
 * A chat loop of three turns that skips a turn whose messages are all actions and keeps them for
 * the next one, as `yian chat`'s `noted` does: `chat` reads the kept actions, then the new messages.
 */
const SKIPS_ACTION_ONLY_TURNS = `
id: bg
name: bg
llm_config: {provider: openai, model: test-model}
input:
  m: !Inbox(Message)
nodes:
  loop:
    kind: loop
    input:
      m: \${input.m}
      noted: !list(Message) []
      said: !Optional(str) null
    times: 3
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
        tools: [build]
        steer_inbox: \${input.m}
        background_tools: true
        output: !Optional(str)
    output:
      noted: \${input.noted + heard.output.events if chat.output == null else []}
      said: \${chat.output}
output: \${loop.output.said}
`;

test("a quiet note is an action signed by the label, and an action-only turn is skipped", async () => {
  const build = slowTool({ wait: 0 });
  const model = new ScriptedModel([callReply(["build", {}, "c1"]), textReply("started")], CONFIG);
  const { log, drive } = await chat(SKIPS_ACTION_ONLY_TURNS, { tools: { build: build.tool }, models: serving(model) }, "go");
  const ctx = build.calls[0]!.ctx;
  const handle = ctx.background!.handle;
  expect(await ctx.background!.note("checkpoint saved", { quiet: true })).toEqual({ sent: true });
  const value = sendsOf(log).at(-1)!.value;
  expect(value).toMatchObject({
    role: "user",
    author: "build 1",
    parts: [{ type: "action", tool: "background", summary: "checkpoint saved", arguments: { handle, tool: "build" } }],
  });
  expect(isActionMessage(value)).toBe(true);
  // The loop's take reads it, and the turn skips the agent: no model call.
  expect((await advance(drive)).status).toBe("waiting");
  expect(model.requests).toHaveLength(2);
});

test.each([
  ["a loud note moves", false, "steer"],
  ["a quiet note never moves", true, "window"],
] as const)("%s the agent's other calls still in their window", async (_name, quiet, moved) => {
  // `a` moves at once and sends a note just after; `b`, beside it, is still in its 1 s window.
  const noteOnMove = (ctx: ToolContext) =>
    ctx.background!.moved.addEventListener("abort", () => queueMicrotask(() => void ctx.background!.note("half way", { quiet })), { once: true });
  const a = slowTool({ wait: 0 }, {}, { name: "a", safe: true, onStart: noteOnMove });
  const b = slowTool({ wait: 1 }, {}, { name: "b", safe: true });
  const model = new ScriptedModel([callReply(["a", {}, "c1"], ["b", {}, "c2"]), textReply("started")], CONFIG);
  const { log } = await chat(chatLoop({ times: 2, tools: ["a", "b"] }), { tools: { a: a.tool, b: b.tool }, models: serving(model) }, "go");
  expect(sendsOf(log).at(-1)).toMatchObject({ key: `background:${handleOf(log, "c1")}:1` });
  // An action is no steer: `b` runs out its window.
  expect(yieldOf(stepsOf(log, "loop#0/chat"), "c2")).toMatchObject({ label: "b 1", moved });
  expect(resultText(stepsOf(log, "loop#0/chat"), "c2")!.includes("A new message came, so it moved early.")).toBe(!quiet);
});

test("a quiet note a skipped turn read is kept, and the next turn's request holds it", async () => {
  const build = slowTool({ wait: 0 });
  const model = new ScriptedModel([callReply(["build", {}, "c1"]), textReply("started"), textReply("nothing new")], CONFIG);
  const { log, env, drive } = await chat(SKIPS_ACTION_ONLY_TURNS, { tools: { build: build.tool }, models: serving(model) }, "go");
  expect(await build.calls[0]!.ctx.background!.note("checkpoint saved", { quiet: true })).toEqual({ sent: true });
  expect((await advance(drive)).status).toBe("waiting"); // the take reads it; the turn is skipped
  await send(log, "m", userText("anything new?"), { env });
  await advance(drive);
  expect(model.requests).toHaveLength(3);
  const request = JSON.stringify(model.requests[2]);
  expect([request.includes("checkpoint saved"), request.includes("anything new?")]).toEqual([true, true]);
});

/**
 * A chat whose `build` call moved at once and still runs, while the run waits at its take; `notes`
 * hears each note's `onNote`, and the model answers each later turn.
 */
async function movedCallWithNotes(times = 3) {
  const build = slowTool({ wait: 0 });
  const notes: NoteEvent[] = [];
  const model = new ScriptedModel([callReply(["build", {}, "c1"]), textReply("started"), ...Array.from({ length: times }, () => textReply("heard"))], CONFIG);
  const options = { tools: { build: build.tool }, models: serving(model), background: { onNote: (note: NoteEvent) => void notes.push(note) } };
  const { log, env, drive } = await chat(chatLoop({ times }), options, "go");
  const ctx = build.calls[0]!.ctx;
  return { log, env, drive, build, notes, model, ctx, H: ctx.background!.handle };
}

/** Run `body`, collecting the process's warnings, which the owner of background calls raises. */
async function processWarnings(body: (warned: string[]) => Promise<void>): Promise<string[]> {
  const warned: string[] = [];
  const listen = (warning: Error) => void warned.push(warning.message);
  process.on("warning", listen);
  try {
    await body(warned);
  } finally {
    process.off("warning", listen);
  }
  return warned;
}

test("a closed inbox settles the call refused, with its result, and the host hears of it", async () => {
  const { log, env, build, notes, H } = await movedCallWithNotes();
  await close(log, "m", { env });
  build.finish("late");
  await until(() => settled(log, H));
  expect(readRunLog(log).at(-1)!.record).toBeInstanceOf(BackgroundSettledRecord);
  expect(callOf(log, H)).toMatchObject({ outcome: "done", delivered: "refused" });
  expect(resultOf(log, H)).toBe("late");
  await until(() => notes.length > 0);
  expect(notes).toEqual([{ log, handle: H, kind: "refused", quiet: false, seq: readRunLog(log).at(-1)!.seq, outcome: "done" }]);
});

test("an end note refused key_reused settles refused, so the handle never stays open, with a warning", async () => {
  const { log, env, build, H } = await movedCallWithNotes();
  await send(log, "m", userText("mine"), { env, key: `background:${H}:end` }); // a host took the key first
  const warned = await processWarnings(async (seen) => {
    build.finish("done");
    await until(() => settled(log, H) && seen.length > 0);
  });
  expect(callOf(log, H)).toMatchObject({ state: "settled", delivered: "refused" });
  expect(warned).toEqual([expect.stringContaining("was refused (key_reused), so it settles refused")]);
});

test("while notes are held, an end settles held with its result, and no note goes out", async () => {
  const { log, build, notes, H } = await movedCallWithNotes();
  const hold = await holdNotes(log);
  build.finish("done");
  await until(() => settled(log, H));
  expect(callOf(log, H)).toMatchObject({ outcome: "done", delivered: "held" });
  expect(resultOf(log, H)).toBe("done");
  expect(sendsOf(log).filter((send) => send.key === `background:${H}:end`)).toEqual([]);
  await until(() => notes.length > 0);
  expect(notes).toEqual([{ log, handle: H, kind: "held", quiet: false, seq: readRunLog(log).at(-1)!.seq, outcome: "done" }]);
  await hold.release();
});

test("a hold withholds each unread note by its seq and its own by, and one that lands while held; the call owes them", async () => {
  const { log, drive, ctx, H } = await movedCallWithNotes();
  await ctx.background!.note("40%");
  await advance(drive); // the next turn reads it
  await ctx.background!.note("50%"); // sent, unread: the run waits at its take
  const noteSeq = sendsOf(log).at(-1)!.seq;
  const hold = await holdNotes(log);
  expect(readRunLog(log).at(-1)!.record).toMatchObject({ inbox: "m", events: [noteSeq], by: { kind: "tool", name: "build", node: "loop#0/chat" } });
  expect(callOf(log, H)).toMatchObject({ state: "open", owed: [noteSeq] });
  expect(await ctx.background!.note("60%")).toEqual({ sent: true });
  const later = sendsOf(log).at(-1)!.seq;
  expect(readRunLog(log).at(-1)!.record).toMatchObject({ events: [later] });
  expect(callOf(log, H)!.owed).toEqual([noteSeq, later]);
  await hold.release();
});

test("the last release sends each owed note again, once; a held end goes as its end note", async () => {
  const { log, ctx, build, notes, H } = await movedCallWithNotes();
  await ctx.background!.note("50%");
  const noteSeq = sendsOf(log).at(-1)!.seq;
  const [outer, inner] = [await holdNotes(log), await holdNotes(log)];
  build.finish("done");
  await until(() => settled(log, H));
  const endSeq = readRunLog(log).at(-1)!.seq; // background_settled{held}
  await inner.release(); // the outer hold still stands
  expect(sendsOf(log).at(-1)!.seq).toBe(noteSeq);
  await outer.release();
  const again = sendsOf(log).slice(-2);
  expect(again.map((send) => [send.key, send.background])).toEqual([
    [`background:${H}:end:again:${noteSeq}`, { handle: H, again: noteSeq }],
    [`background:${H}:end:again:${endSeq}`, { handle: H, again: endSeq }],
  ]);
  expect(again[0]!.value).toMatchObject({ parts: [{ text: `build 1 (handle \`${H}\`) is still running.\n\n50%` }] });
  expect(again[1]!.value).toMatchObject({ parts: [{ text: expect.stringContaining(`build 1 (handle \`${H}\`) ended after`) }] });
  expect(callOf(log, H)!.owed).toEqual([]);
  expect(notes.map((note) => [note.kind, note.seq])).toEqual([["note", noteSeq], ["held", endSeq], ["note", again[0]!.seq], ["end", again[1]!.seq]]);
  const count = sendsOf(log).length;
  await outer.release();
  expect(sendsOf(log)).toHaveLength(count);
});

test("a host withdraw that takes a call's end note leaves it withdrawn, and yian never sends it again", async () => {
  const { log, env, build, notes, H } = await movedCallWithNotes();
  build.finish("done");
  await until(() => settled(log, H) && notes.length === 1);
  const endSeq = callOf(log, H)!.settledAt!;
  const taken = await withdraw(log, "m", { env }); // no by: every unread send
  expect(taken.map((event) => [event.seq, event.by])).toEqual([[endSeq, { kind: "tool", name: "build", run: expect.any(String), node: "loop#0/chat" }]]);
  expect(callOf(log, H)).toMatchObject({ delivered: "withdrawn", owed: [] });
  expect(backgroundCalls(log).map((call) => [call.handle, call.state])).toEqual([[H, "withdrawn"]]);
  expect(notes.at(-1)).toEqual({ log, handle: H, kind: "taken", quiet: false, seq: endSeq, outcome: "done" });
  // A hold has nothing left to withhold, and its release nothing to send.
  const records = readRunLog(log).length;
  await (await holdNotes(log)).release();
  expect(readRunLog(log)).toHaveLength(records);
});

test("a host withdraw through the engine moving the run takes a note too, and the host hears of it", async () => {
  const build = slowTool({ wait: 0 });
  const notes: NoteEvent[] = [];
  let log = "";
  let runEnv = env;
  // Runs after `build` moved: its end note lands while the agent runs, and the host takes it back.
  const lookup = tool({
    name: "lookup",
    description: "Look.",
    parameters: { type: "object" },
    execute: async () => {
      const handle = build.calls[0]!.ctx.background!.handle;
      build.finish("done");
      await until(() => notes.length === 1);
      await withdraw(log, "m", { env: runEnv, events: [callOf(log, handle)!.settledAt!] });
      return "found";
    },
  });
  const model = new ScriptedModel([callReply(["build", {}, "c1"], ["lookup", {}, "c2"]), textReply("started")], CONFIG);
  const flow = await loadFlow(chatLoop({ times: 2, tools: ["build", "lookup"] }));
  log = freshLog();
  runEnv = hostEnv(dirname(log));
  const drive = { env: runEnv, log, tools: { build: build.tool, lookup }, models: serving(model), background: { onNote: (note: NoteEvent) => void notes.push(note) } };
  await runFlow(flow, {}, drive);
  await send(log, "m", userText("go"), { env: runEnv });
  expect((await advance(drive)).status).toBe("waiting");
  const handle = handleOf(log, "c1");
  expect(notes.map((note) => note.kind)).toEqual(["end", "taken"]);
  expect(callOf(log, handle)).toMatchObject({ delivered: "withdrawn" });
  // The agent never read it.
  expect(model.requests[1]!.messages.some((message) => message.text().includes("ended after"))).toBe(false);
});

test("onNote runs in the owner's process for each note; an advance that omits it keeps it, null clears it, and one that throws is warned of", async () => {
  const { drive, ctx, notes } = await movedCallWithNotes(10);
  expect(await ctx.background!.note("first")).toEqual({ sent: true });
  await advance({ ...drive, background: {} }); // a turn reads it
  expect(await ctx.background!.note("still here")).toEqual({ sent: true });
  expect(notes.map((note) => [note.kind, note.quiet, note.outcome])).toEqual([["note", false, null], ["note", false, null]]);
  await advance({ ...drive, background: { onNote: null } });
  expect(await ctx.background!.note("unheard")).toEqual({ sent: true });
  expect(notes).toHaveLength(2);
  const throwing = () => {
    throw new Error("host bug");
  };
  const warned = await processWarnings(async (seen) => {
    await advance({ ...drive, background: { onNote: throwing } });
    expect(await ctx.background!.note("warned")).toEqual({ sent: true }); // never fatal
    await until(() => seen.length > 0);
  });
  expect(warned).toEqual(["a host's onNote for background call build 1 threw: host bug"]);
});

test("a note withheld while the host lets the notes go is sent again, and the agent reads it once", async () => {
  const { log, drive, ctx, build, H, model } = await movedCallWithNotes();
  const hold = await holdNotes(log);
  // The host releases as the withhold's withdraw is about to land.
  const sent = await withAppendHook(
    (_log, record) => void (record instanceof InboxWithdrawnRecord && hold.release()),
    () => ctx.background!.note("50%"),
  );
  expect(sent).toEqual({ sent: true });
  await until(() => sendsOf(log).some((send) => send.key?.startsWith(`background:${H}:end:again:`) === true));
  expect(callOf(log, H)!.owed).toEqual([]);
  build.finish("done");
  await until(() => settled(log, H));
  await advance(drive);
  const reads = model.requests.filter((request) => JSON.stringify(request).includes("50%"));
  expect(reads.length).toBeGreaterThan(0);
  expect(sendsOf(log).filter((send) => JSON.stringify(send.value).includes("50%"))).toHaveLength(2); // the note and its resend
});

test("an end withheld twice, whose second resend a host takes, reads withdrawn", async () => {
  const { log, env, build, notes, H } = await movedCallWithNotes();
  build.finish("done");
  await until(() => settled(log, H) && notes.length === 1);
  await (await holdNotes(log)).release();
  const first = sendsOf(log).at(-1)!;
  await (await holdNotes(log)).release();
  const second = sendsOf(log).at(-1)!;
  expect(second.key).toBe(`background:${H}:end:again:${first.seq}`);
  const taken = await withdraw(log, "m", { env });
  expect(taken.map((event) => event.seq)).toEqual([second.seq]);
  expect(callOf(log, H)).toMatchObject({ delivered: "withdrawn", endSent: second.seq });
  // The run's own fold, on replay, reads the same.
  expect(replayLog(log, await loadFlow(chatLoop({ times: 3 }))).background.calls.get(H)).toEqual(callOf(log, H));
  expect(notes.at(-1)).toMatchObject({ kind: "taken", seq: second.seq });
});

test("a withdraw by the call's own by outside a hold owes the note, and it goes again at once", async () => {
  const { log, env, ctx, H } = await movedCallWithNotes();
  await ctx.background!.note("50%");
  const note = sendsOf(log).at(-1)!;
  const taken = await withdraw(log, "m", { env, by: note.by });
  expect(taken.map((event) => event.seq)).toEqual([note.seq]);
  await until(() => sendsOf(log).at(-1)!.key === `background:${H}:end:again:${note.seq}`);
  expect(callOf(log, H)!.owed).toEqual([]);
});

test("a claimed end is shown in the claimer's result, which settles the call shown, and no note goes", async () => {
  const build = slowTool({ wait: 0 });
  const read = tool({
    name: "read",
    description: "Read a build's end.",
    parameters: { type: "object" },
    execute: async (_args, ctx) => {
      const claim = ctx.backgroundCalls!.claim(ctx.backgroundCalls!.list()[0]!.handle);
      build.finish("exit 0");
      const { text } = await claim.ended;
      claim.show();
      return `read: ${text}`;
    },
  });
  const handle = "r/loop#0/chat/1/0";
  const replies = [callReply(["build", {}, "c1"]), callReply(["read", {}, "c2"]), callReply(["background_wait", { handles: [handle] }, "c3"])];
  const model = new ScriptedModel([...replies, textReply("done")], CONFIG);
  const flow = chatLoop({ times: 2, tools: ["build", "read"] });
  const { log } = await chat(flow, { runId: "r", tools: { build: build.tool, read }, models: serving(model) }, "go");
  expect(handleOf(log, "c1")).toBe(handle);
  const step = stepsOf(log, "loop#0/chat").find((each) => each["call_id"] === "c2")!;
  expect(step["shows"]).toEqual([{ handle, outcome: "done" }]);
  expect(step["output"]).toBe(`read: build 1 (handle \`${handle}\`) ended after 0 s: done.\n\nexit 0`);
  const seq = readRunLog(log).find(({ record }) => record instanceof NodeStepRecord && record.step["call_id"] === "c2")!.seq;
  expect(callOf(log, handle)).toMatchObject({ state: "settled", outcome: "done", delivered: "shown", settledAt: seq });
  await settleTicks();
  expect(sendsOf(log).filter((sent) => sent.key?.startsWith("background:"))).toEqual([]);
  // background_wait reads the output that showed it from the log.
  expect(resultText(stepsOf(log, "loop#0/chat"), "c3")).toBe(`build 1 (handle \`${handle}\`) has ended: done.\n\n${step["output"]}`);
});

test("background_wait reads an end note's whole result from the run log", async () => {
  const build = slowTool({ wait: 0 });
  const handle = "r/loop#0/chat/1/0";
  const model = new ScriptedModel(
    [callReply(["build", {}, "c1"]), textReply("started"), callReply(["background_wait", { handles: [handle] }, "w1"]), textReply("read it")],
    CONFIG,
  );
  // Its note is cut at 5 characters.
  const env = hostEnv(dir, { YIAN_BACKGROUND_NOTE_CHARS: "5" });
  const { log, drive } = await chat(chatLoop({ times: 2 }), { runId: "r", tools: { build: build.tool }, models: serving(model), env }, "go");
  build.finish("x".repeat(20));
  await until(() => settled(log, handle));
  expect(sendsOf(log).at(-1)!.value).toMatchObject({ parts: [{ text: expect.stringContaining("… cut at 5 characters; background_wait with its handle returns all of it") }] });
  await advance(drive);
  expect(resultText(stepsOf(log, "loop#1/chat"), "w1")).toBe(`build 1 (handle \`${handle}\`) has ended: done.\n\n${"x".repeat(20)}`);
});

test("a claim lapses when its claimer settles without showing it, an error result included, and the end goes as a note once", async () => {
  const build = slowTool({ wait: 0 }, {}, { safe: true });
  // `peek` claims build 1 and returns at once; `fumble` claims build 2, ends both, shows build 2, then reports an error.
  const peek = tool({ name: "peek", description: "Peek.", parameters: { type: "object" }, execute: (_args, ctx) => {
    ctx.backgroundCalls!.claim(ctx.backgroundCalls!.list()[0]!.handle);
    return "peeked";
  } });
  const fumble = tool({ name: "fumble", description: "Fumble.", parameters: { type: "object" }, execute: async (_args, ctx) => {
    const claim = ctx.backgroundCalls!.claim(ctx.backgroundCalls!.list()[1]!.handle);
    build.finish("one");
    build.finish("two");
    await claim.ended;
    claim.show();
    throw new ReportedToolError("dropped it");
  } });
  const model = new ScriptedModel(
    [callReply(["build", {}, "c1"], ["build", {}, "c2"]), callReply(["peek", {}, "c3"]), callReply(["fumble", {}, "c4"]), textReply("done")],
    CONFIG,
  );
  const flow = chatLoop({ times: 2, tools: ["build", "peek", "fumble"] });
  const { log } = await chat(flow, { tools: { build: build.tool, peek, fumble }, models: serving(model) }, "go");
  const [h1, h2] = [handleOf(log, "c1"), handleOf(log, "c2")];
  await until(() => settled(log, h1) && settled(log, h2));
  await settleTicks();
  expect(stepsOf(log, "loop#0/chat").find((step) => step["call_id"] === "c4")).not.toHaveProperty("shows");
  expect(sendsOf(log).filter((sent) => sent.key?.endsWith(":end")).map((sent) => sent.key)).toEqual([`background:${h1}:end`, `background:${h2}:end`]);
  expect([callOf(log, h1)!.delivered, callOf(log, h2)!.delivered]).toEqual(["note", "note"]);
});

/** The keys of the run log's background sends: end notes, notes and owed notes. */
const backgroundKeys = (log: string) => sendsOf(log).flatMap((sent) => (sent.key?.startsWith("background:") ? [sent.key] : []));

/** Start a two-turn chat loop granting `tools` on a fresh log, with `replies`, and send `go`; the caller advances it. */
async function waitingChat(tools: Record<string, ToolEntry>, replies: ScriptedReply[]) {
  const log = freshLog();
  const env = hostEnv(dirname(log));
  const drive = { env, log, tools, models: serving(new ScriptedModel(replies, CONFIG)) };
  await runFlow(await loadFlow(chatLoop({ times: 2, tools: Object.keys(tools) })), {}, drive);
  await send(log, "m", userText("go"), { env });
  return { log, env, drive };
}

/** A tool `read` that claims the agent's first open call and hands its claim to `use`, returning what `use` returns. */
const reader = (use: (claim: BackgroundClaim, ctx: ToolContext) => Promise<string>, background: BackgroundOptions | null = null) =>
  tool({
    name: "read",
    description: "Read a build's end.",
    parameters: { type: "object" },
    background,
    execute: (_args, ctx) => use(ctx.backgroundCalls!.claim(ctx.backgroundCalls!.list()[0]!.handle), ctx),
  });

test("a claimer that moves to the background lets its claim go: the end goes as a note, and its ended still resolves", async () => {
  const build = slowTool({ wait: 0 });
  const claimed = Promise.withResolvers<void>();
  const seen = Promise.withResolvers<{ outcome: string }>();
  const read = reader(async (claim) => {
    claimed.resolve();
    seen.resolve(await claim.ended);
    claim.show(); // does nothing: the claimer moved
    return "read";
  }, { wait: 30 });
  const { log, env, drive } = await waitingChat({ build: build.tool, read }, [callReply(["build", {}, "c1"]), callReply(["read", {}, "c2"]), textReply("ok")]);
  const running = advance(drive);
  await claimed.promise;
  await interrupt(log, "m", { env }); // moves `read` to the background
  await running;
  build.finish("exit 0");
  expect(await seen.promise).toMatchObject({ outcome: "done" });
  const h1 = handleOf(log, "c1");
  await until(() => settled(log, h1));
  expect(callOf(log, h1)!.delivered).toBe("note");
  expect(backgroundKeys(log).filter((key) => key.startsWith(`background:${h1}`))).toEqual([`background:${h1}:end`]);
});

test("a claimed call a host cancels resolves its claimer's ended as cancelled, which show() refuses", async () => {
  const build = slowTool({ wait: 0 });
  const claimed = Promise.withResolvers<void>();
  const refused: string[] = [];
  const read = reader(async (claim) => {
    claimed.resolve();
    const end = await claim.ended;
    try {
      claim.show();
    } catch (error) {
      refused.push((error as Error).message);
    }
    return `read: ${end.outcome}, ${end.text}`;
  });
  const { log, env, drive } = await waitingChat({ build: build.tool, read }, [callReply(["build", {}, "c1"]), callReply(["read", {}, "c2"]), textReply("ok")]);
  const running = advance(drive);
  await claimed.promise;
  const h1 = handleOf(log, "c1");
  await cancelBackground(log, "m", { env, handles: [h1] });
  await running;
  expect(resultText(stepsOf(log, "loop#0/chat"), "c2")).toBe(`read: cancelled, build 1 (handle \`${h1}\`) was cancelled.`);
  expect(refused).toEqual(["the call was cancelled, so its end can't be shown"]);
  expect(callOf(log, h1)).toMatchObject({ outcome: "cancelled", delivered: "none" });
});

test("a call cancelled after its end reached its claimer, before show(), shows nothing and sends no note", async () => {
  const build = slowTool({ wait: 0 });
  const got = Promise.withResolvers<void>();
  const go = Promise.withResolvers<void>();
  const read = reader(async (claim) => {
    build.finish("exit 0");
    const { text } = await claim.ended;
    got.resolve();
    await go.promise;
    claim.show();
    return `read: ${text}`;
  });
  const warnings: string[] = [];
  const { log, env, drive } = await waitingChat({ build: build.tool, read }, [callReply(["build", {}, "c1"]), callReply(["read", {}, "c2"]), textReply("ok")]);
  await withWarnings((message) => void warnings.push(message), async () => {
    const running = advance(drive);
    await got.promise;
    await cancelBackground(log, "m", { env, handles: [handleOf(log, "c1")] });
    go.resolve();
    await running;
    await settleTicks();
  });
  expect(stepsOf(log, "loop#0/chat").find((step) => step["call_id"] === "c2")).not.toHaveProperty("shows");
  expect(callOf(log, handleOf(log, "c1"))).toMatchObject({ outcome: "cancelled", delivered: "none" });
  expect([backgroundKeys(log), warnings]).toEqual([[], []]);
});

test("under a host's hold a shown end is shown, and an unshown one settles held and goes once at the release", async () => {
  for (const show of [true, false]) {
    const build = slowTool({ wait: 0 });
    const read = reader(async (claim) => {
      build.finish("exit 0");
      await claim.ended;
      if (show) claim.show();
      return "read";
    });
    const { log, drive } = await waitingChat({ build: build.tool, read }, [callReply(["build", {}, "c1"]), callReply(["read", {}, "c2"]), textReply("ok")]);
    const hold = await holdNotes(log);
    await advance(drive);
    const h1 = handleOf(log, "c1");
    await until(() => settled(log, h1));
    await hold.release();
    await settleTicks();
    expect(callOf(log, h1)!.delivered).toBe(show ? "shown" : "held");
    expect(backgroundKeys(log)).toHaveLength(show ? 0 : 1);
  }
});

test("a cut right after the claimer's result that shows an end: the resume replays it, and no note goes", async () => {
  const build = slowTool({ wait: 0 });
  const read = reader(async (claim) => {
    build.finish("exit 0");
    const { text } = await claim.ended;
    claim.show();
    return `read: ${text}`;
  });
  const { log, drive } = await waitingChat({ build: build.tool, read }, [callReply(["build", {}, "c1"]), callReply(["read", {}, "c2"])]);
  const shown = () => readRunLog(log).some(({ record }) => record instanceof NodeStepRecord && Object.hasOwn(record.step, "shows"));
  // The first append after the shows step is refused.
  const cut = () => {
    if (shown()) throw new Error("cut");
  };
  await withAppendHook(cut, () => expect(advance(drive)).rejects.toThrow("cut"));
  await advance({ ...drive, models: serving(new ScriptedModel([textReply("ok")], CONFIG)) });
  await settleTicks();
  const h1 = handleOf(log, "c1");
  expect([callOf(log, h1)!.delivered, backgroundKeys(log)]).toEqual(["shown", []]);
  const records = readRunLog(log);
  const flow = await loadFlow(chatLoop({ times: 2, tools: ["build", "read"] }));
  expect(replayLog(log, flow).background.calls.get(h1)).toEqual(backgroundOfLog(log).find((call) => call.handle === h1));
  expect(records.at(-1)!.seq).toBeGreaterThan(0);
});

test("a host stop while a claimer holds a claim settles the call once, whether its end came or not", async () => {
  for (const ended of [true, false]) {
    const build = slowTool({ wait: 0 });
    const waiting = Promise.withResolvers<void>();
    const read = reader(async (claim, ctx) => {
      if (ended) {
        build.finish("exit 0");
        await claim.ended;
      }
      waiting.resolve();
      return await new Promise((_resolve, reject) => ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason)));
    });
    const stop = new AbortController();
    const { log, drive } = await waitingChat({ build: build.tool, read }, [callReply(["build", {}, "c1"]), callReply(["read", {}, "c2"])]);
    const running = advance({ ...drive, signal: stop.signal });
    await waiting.promise;
    stop.abort(new Error("stop"));
    await expect(running).rejects.toThrow("stop");
    if (!ended) build.finish("late");
    await settleTicks();
    const h1 = handleOf(log, "c1");
    expect(callOf(log, h1)!.state).toBe("settled");
    expect(backgroundKeys(log).length).toBeLessThanOrEqual(1);
  }
});

test("list() reads a claimed call whose end came here as here, until its claimer settles", async () => {
  const build = slowTool({ wait: 0 }, {}, { onStart: (ctx) => ctx.background?.progress("90%") });
  let listed: unknown = null;
  const read = reader(async (claim, ctx) => {
    build.finish("exit 0");
    await claim.ended;
    const { here, progress, held } = ctx.backgroundCalls!.list()[0]!;
    listed = { here, progress, held };
    claim.show();
    return "read";
  });
  const { drive } = await waitingChat({ build: build.tool, read }, [callReply(["build", {}, "c1"]), callReply(["read", {}, "c2"]), textReply("ok")]);
  await advance(drive);
  expect(listed).toEqual({ here: true, progress: "90%", held: false });
});

test("a crash between background_cancel's record and its result: the resend finds the call cancelled and says so", async () => {
  const flow = await loadFlow(chatLoop({ times: 2 }));
  const log = freshLog();
  const env = hostEnv(dirname(log));
  const build = slowTool({ wait: 0 });
  const handle = "r/loop#0/chat/1/0";
  const replies = [callReply(["build", {}, "c1"]), callReply(["background_cancel", { handle }, "x1"])];
  const first = { env, log, tools: { build: build.tool }, models: serving(new ScriptedModel(replies, CONFIG)) };
  // The cancel's result is refused, as a crash right after its record would leave it.
  const cut = (_log: RunLog, record: unknown) => {
    if (record instanceof NodeStepRecord && record.step["call_id"] === "x1") throw new Error("cut");
  };
  await withAppendHook(cut, async () => {
    await runFlow(flow, {}, { ...first, runId: "r" });
    await send(log, "m", userText("go"), { env });
    await expect(advance(first)).rejects.toThrow("cut");
  });
  expect(readRunLog(log).filter(({ record }) => record instanceof BackgroundCancelledRecord)).toHaveLength(1);
  await advance({ env, log, tools: { build: build.tool }, models: serving(new ScriptedModel([textReply("done")], CONFIG)) });
  expect(resultText(stepsOf(log, "loop#0/chat"), "x1")).toBe("build 1 has already ended: cancelled.");
  expect(readRunLog(log).filter(({ record }) => record instanceof BackgroundCancelledRecord)).toHaveLength(1);
});

test("background_wait on a call a host cancels while it waits reads that it was cancelled, and shows nothing", async () => {
  const build = slowTool({ wait: 0 });
  const { log, env, drive } = await waitingChat(
    { build: build.tool },
    [callReply(["build", {}, "c1"]), callReply(["background_wait", { seconds: 30 }, "w1"]), textReply("ok")],
  );
  const running = advance(drive);
  const waits = () => stepsOf(log, "loop#0/chat").some((step) => JSON.stringify(step["output"] ?? null).includes("background_wait"));
  await until(waits);
  await settleTicks();
  await cancelBackground(log, "m", { env, handles: [handleOf(log, "c1")] });
  await running;
  const step = stepsOf(log, "loop#0/chat").find((each) => each["call_id"] === "w1")!;
  expect([step["output"], step["shows"] ?? null]).toEqual([`build 1 (handle \`${handleOf(log, "c1")}\`) was cancelled.`, null]);
});

test("two agents on one steer inbox wait on one call: the second reads that another call waits on it", async () => {
  const build = slowTool({ wait: 0 });
  // `b` starts beside `a`, and waits until `a`'s background_wait holds the call's claim: the call
  // claims as it starts.
  const started: string[] = [];
  const onEvent = (event: unknown) => void (event instanceof ToolCallStarted && started.push(event.toolCallId));
  const holding = () => started.includes("w1");
  const gatekeep = tool({
    name: "gatekeep",
    description: "Wait for a.",
    parameters: { type: "object" },
    execute: async () => {
      await until(holding);
      await settleTicks();
      return "go";
    },
  });
  const a = new ScriptedModel([callReply(["build", {}, "c1"]), callReply(["background_wait", { seconds: 30 }, "w1"]), textReply("a done")], CONFIG);
  const b = new ScriptedModel([callReply(["gatekeep", {}, "g1"]), callReply(["background_wait", { seconds: 1 }, "w2"]), textReply("b done")], CONFIG);
  // Each agent's requests go to its own script: `b`'s prompt is "go on".
  const model: ChatModel = {
    provider: "openai",
    model: "test-model",
    stream: (request, options) => (JSON.stringify(request.messages).includes("go on") ? b : a).stream(request, options),
  };
  const flow = TWO_AGENTS_ONE_INBOX.replace("    depends_on: [a]\n", "    depends_on: [heard]\n")
    .replace("    tools: [build]\n    steer_inbox: ${input.m}\n    background_tools: true\n    output: !Optional(str)\n  rest", "    tools: [gatekeep]\n    steer_inbox: ${input.m}\n    background_tools: true\n    output: !Optional(str)\n  rest")
    .replace("depends_on: [b]", "depends_on: [a, b]");
  const log = freshLog();
  const env = hostEnv(dirname(log));
  const drive = { env, log, tools: { build: build.tool, gatekeep }, models: serving(model), onEvent };
  await runFlow(await loadFlow(flow), {}, { ...drive, runId: "r" });
  await send(log, "m", userText("go"), { env });
  const running = advance(drive);
  await until(() => stepsOf(log, "b").some((step) => step["call_id"] === "w2"));
  build.finish("built");
  await running;
  const handle = "r/a/1/0";
  expect(resultText(stepsOf(log, "b"), "w2")).toBe(
    `Still running after 1 s: build 1.\nbuild 1 (handle \`${handle}\`) is still running; another call is waiting on it.`,
  );
  expect(resultText(stepsOf(log, "a"), "w1")).toStartWith(`build 1 (handle \`${handle}\`) ended after`);
  expect(callOf(log, handle)!.delivered).toBe("shown");
});

test("a cut end note says background_wait with the call's handle returns all of it; a wait with none finds nothing open", async () => {
  const build = slowTool({ wait: 0 });
  const handle = "r/loop#0/chat/1/0";
  const replies = [callReply(["build", {}, "c1"]), textReply("started"), callReply(["background_wait", {}, "w1"]), textReply("read it")];
  const env = hostEnv(dir, { YIAN_BACKGROUND_NOTE_CHARS: "5" });
  const { log, drive } = await chat(chatLoop({ times: 2 }), { runId: "r", tools: { build: build.tool }, models: serving(new ScriptedModel(replies, CONFIG)), env }, "go");
  build.finish("x".repeat(20));
  await until(() => settled(log, handle));
  expect((sendsOf(log).at(-1)!.value["parts"] as { text: string }[])[0]!.text).toEndWith("… cut at 5 characters; background_wait with its handle returns all of it");
  await advance(drive);
  expect(resultText(stepsOf(log, "loop#1/chat"), "w1")).toBe("No background calls are open.");
});

test("disposeBackground detaches: the calls abort with BackgroundDetached and their handles stay open", async () => {
  const { log, build } = await movedCallWithNotes();
  await disposeBackground(log);
  expect(build.calls[0]!.ctx.signal.reason).toBeInstanceOf(BackgroundDetached);
  expect(backgroundOfLog(log).map((call) => call.state)).toEqual(["open"]);
  build.finish("too late");
  await settleTicks();
  expect(sendsOf(log).filter((send) => send.key?.startsWith("background:"))).toEqual([]);
  await disposeBackground(); // every log; nothing left, no throw
});

test("an owner learns of a cancel made by another process and aborts its call", async () => {
  const log = freshLog();
  const child = spawnChild("yian-background-child.ts", [log, "move-and-wait"]);
  try {
    expect(await child.line()).toBe("moved");
    await cancelBackground(log, "m", { env: hostEnv(dirname(log)) });
    expect(await child.line()).toBe("aborted: BackgroundCancelled host");
    expect(await child.exited).toBe(0);
    expect(readdirSync(dirname(log)).filter((name) => name.includes(".bg-"))).toEqual([]); // it let its lease go
  } finally {
    child.kill();
  }
}, 30_000);

test("an owner learns that another process ended the run, once the log is at rest, and aborts its call", async () => {
  const log = freshLog();
  const env = hostEnv(dirname(log));
  const child = spawnChild("yian-background-child.ts", [log, "move-and-wait"]);
  try {
    expect(await child.line()).toBe("moved");
    await send(log, "m", userText("last"), { env });
    const models = serving(new ScriptedModel([textReply("bye")], CONFIG));
    // The loop's second turn answers, which ends the run here, in this process.
    expect((await advance({ log, env, tools: { build: slowTool({ wait: 0 }).tool }, models })).status).toBe("succeeded");
    expect(await child.line()).toBe("aborted: BackgroundCancelled run_end");
    expect(await child.exited).toBe(0);
    expect(readdirSync(dirname(log)).filter((name) => name.includes(".bg-"))).toEqual([]);
  } finally {
    child.kill();
  }
}, 30_000);

test("a run that ends lists the background calls its end cancelled, and inspectRun shows them", async () => {
  const { log, env, drive, H } = await movedCallWithNotes(2);
  await send(log, "m", userText("last"), { env });
  const result = await advance(drive); // the turn's answer ends the run
  expect(result.status).toBe("succeeded");
  expect(result.background.map((call) => [call.handle, call.outcome, call.state, call.delivered, call.live])).toEqual([[H, "cancelled", "settled", "none", false]]);
  expect(inspectRun(log).background.map((call) => [call.state, call.outcome])).toEqual([["settled", "cancelled"]]);
  expect(inspectRun(log, { flow: await loadRecordedFlow(log, { env }), env }).background.map((call) => call.state)).toEqual(["settled"]);
  expect((await advance(drive)).background.map((call) => call.handle)).toEqual([H]); // an ended run's result, again
});

test("a cancelled run lists the background calls its end cancelled; a waiting run's open calls read live", async () => {
  const { log, env, drive, H } = await movedCallWithNotes();
  expect(inspectRun(log).background.map((call) => [call.state, call.live])).toEqual([["open", true]]);
  await cancel(log, { env });
  const result = await advance(drive);
  expect([result.status, result.background.map((call) => [call.handle, call.outcome, call.live])]).toEqual(["cancelled", [[H, "cancelled", false]]]);
});

test("backgroundCalls lists open and owed calls, and whether each owner's lease is held; a held end that went is no longer listed", async () => {
  const build = slowTool({ wait: 0 });
  const model = new ScriptedModel([callReply(["build", {}, "c1"], ["build", {}, "c2"]), textReply("started")], CONFIG);
  const { log } = await chat(chatLoop({ times: 2 }), { tools: { build: build.tool }, models: serving(model) }, "go");
  const [H1, H2] = [handleOf(log, "c1"), handleOf(log, "c2")];
  const hold = await holdNotes(log);
  build.finish("built"); // the first call ends while held: it settles held, its end owed
  await until(() => settled(log, H1));
  expect(backgroundCalls(log).map((call) => [call.handle, call.state, call.live])).toEqual([[H1, "owed", true], [H2, "open", true]]);
  await hold.release();
  await until(() => inspectRun(log).background[0]!.state === "held"); // its held end went after all
  expect(backgroundCalls(log).map((call) => [call.handle, call.state])).toEqual([[H2, "open"]]);
  await disposeBackground(log);
  expect(inspectRun(log).background.map((call) => [call.state, call.live])).toEqual([["held", false], ["open", false]]);
  expect(readdirSync(dirname(log)).filter((name) => name.includes(".bg-"))).toEqual([]); // nothing left behind
});

test("a call that moves after its host detached the run, while a segment of it runs here, is detached at once", async () => {
  const build = slowTool({ wait: 1 });
  const log = freshLog();
  const env = hostEnv(dirname(log));
  const options = { log, env, tools: { build: build.tool }, models: serving(new ScriptedModel([callReply(["build", {}, "c1"]), textReply("started")], CONFIG)) };
  await runFlow(await loadFlow(chatLoop({ times: 2 })), {}, options);
  await send(log, "m", userText("go"), { env });
  const going = advance(options);
  await until(() => build.calls.length === 1);
  await disposeBackground(); // the call is still in its 1 s window
  const result = await going;
  expect(build.calls[0]!.ctx.signal.reason).toBeInstanceOf(BackgroundDetached);
  expect(result.background.map((call) => [call.state, call.live])).toEqual([["open", false]]);
  expect(readdirSync(dirname(log)).filter((name) => name.includes(".bg-"))).toEqual([]);
  build.finish("too late");
  await settleTicks();
  expect(sendsOf(log).filter((sent) => sent.key?.startsWith("background:"))).toEqual([]);
});

test("an owner keeps its lease while it owes a note: a lone call that ended under a hold reads owed and live", async () => {
  const build = slowTool({ wait: 0 });
  const model = new ScriptedModel([callReply(["build", {}, "c1"]), textReply("started")], CONFIG);
  const { log } = await chat(chatLoop({ times: 2 }), { tools: { build: build.tool }, models: serving(model) }, "go");
  const H = handleOf(log, "c1");
  const hold = await holdNotes(log);
  build.finish("built");
  await until(() => settled(log, H));
  await settleTicks();
  expect(backgroundCalls(log).map((call) => [call.state, call.live])).toEqual([["owed", true]]);
  await hold.release(); // its end goes, and the owner owes nothing more
  await until(() => inspectRun(log).background[0]!.state === "held");
  expect(inspectRun(log).background.map((call) => [call.state, call.live])).toEqual([["held", false]]);
  expect(readdirSync(dirname(log)).filter((name) => name.includes(".bg-"))).toEqual([]);
});

test("once the run ends, a call that still owes its note reads held, and backgroundCalls lists nothing", async () => {
  const build = slowTool({ wait: 0 });
  const model = new ScriptedModel([callReply(["build", {}, "c1"]), textReply("started"), textReply("bye")], CONFIG);
  const { log, env, drive } = await chat(chatLoop({ times: 2 }), { tools: { build: build.tool }, models: serving(model) }, "go");
  const H = handleOf(log, "c1");
  const hold = await holdNotes(log);
  build.finish("built"); // it ends under the hold: settled held, its end owed
  await until(() => settled(log, H));
  expect(backgroundCalls(log).map((call) => call.state)).toEqual(["owed"]);
  await send(log, "m", userText("last"), { env });
  const result = await advance(drive); // the hold still stands as the run ends
  expect([result.status, result.background]).toEqual(["succeeded", []]);
  expect(inspectRun(log).background.map((call) => [call.state, call.delivered])).toEqual([["held", "held"]]);
  const flow = await loadRecordedFlow(log, { env });
  expect(inspectRun(log, { flow, env }).background.map((call) => call.state)).toEqual(["held"]);
  expect(backgroundCalls(log)).toEqual([]); // an ended run has nothing left to mind
  await hold.release(); // its note can never go now
  await until(() => readdirSync(dirname(log)).every((name) => !name.includes(".bg-")));
});

test("a lease that can't be probed reads its owner as not alive, with one warning, and never costs the result", async () => {
  const { log, drive, H } = await movedCallWithNotes();
  await disposeBackground(log);
  const owner = callOf(log, H)!.owner;
  // A lease file nobody may read, as another user's would be.
  const lease = `${realpathSync(log)}.bg-${owner}.lock`;
  writeFileSync(lease, "");
  chmodSync(lease, 0o000);
  try {
    const warned: string[] = [];
    const listed = withWarnings((message) => void warned.push(message), () => backgroundCalls(log));
    expect(listed.map((call) => [call.handle, call.live])).toEqual([[H, false]]);
    expect(warned).toHaveLength(1);
    expect(warned[0]).toStartWith(`can't tell whether the owner of background call ${H} is alive: `);
    const result = await withWarnings(() => {}, () => advance(drive));
    expect([result.status, result.background.map((call) => call.live)]).toEqual(["waiting", [false]]);
  } finally {
    chmodSync(lease, 0o600);
  }
});

test("disposeBackground of a log that is gone detaches its calls all the same, and of one never owned, or one no file can be, does nothing", async () => {
  const { log, build } = await movedCallWithNotes();
  rmSync(log);
  await disposeBackground(log);
  expect(build.calls[0]!.ctx.signal.reason).toBeInstanceOf(BackgroundDetached);
  await disposeBackground(join(dirname(log), "never.jsonl"));
  await disposeBackground(join(dirname(log), `${"n".repeat(300)}.jsonl`));
});

/** The background sends of the run log at `log`, as `[key, background]`. */
const backgroundSends = (log: string) => sendsOf(log).flatMap((sent) => (sent.key?.startsWith("background:") ? [[sent.key, sent.background]] : []));

test("after a restart, a call whose tool isn't resumable gets a quiet lost note, and its dead owner's lease file goes", async () => {
  const { log, drive, notes, H } = await movedCallWithNotes();
  const owner = callOf(log, H)!.owner;
  await disposeBackground(log); // the process that owned it is gone
  // A crash leaves its lease file behind, unlocked.
  const lease = `${realpathSync(log)}.bg-${owner}.lock`;
  writeFileSync(lease, "");
  await advance(drive);
  const lost = sendsOf(log).find((sent) => sent.key === `background:${H}:lost`)!;
  expect(lost.background).toEqual({ handle: H, lost: true });
  expect(lost.value).toMatchObject({
    author: "build 1",
    parts: [{ type: "action", tool: "background", summary: expect.stringContaining("outcome unknown; check before retrying"), arguments: { handle: H, tool: "build" } }],
  });
  expect(callOf(log, H)).toMatchObject({ state: "settled", outcome: "lost", delivered: "note", settledAt: lost.seq });
  expect(notes.at(-1)).toEqual({ log, handle: H, kind: "end", quiet: true, seq: lost.seq, outcome: "lost" });
  expect(existsSync(lease)).toBe(false);
  expect(backgroundCalls(log)).toEqual([]);
  // A second advance finds nothing to take up.
  const count = sendsOf(log).length;
  await advance(drive);
  expect(sendsOf(log)).toHaveLength(count);
});

test("a call another live process runs is left to it; once that process is killed, the next advance finds it lost", async () => {
  const log = freshLog();
  const env = hostEnv(dirname(log));
  const child = spawnChild("yian-background-child.ts", [log, "move-and-wait"]);
  try {
    expect(await child.line()).toBe("moved");
    const [H] = backgroundOfLog(log).map((call) => call.handle) as [string];
    const models = serving(new ScriptedModel([textReply("heard")], CONFIG));
    const drive = { log, env, tools: { build: slowTool({ wait: 0 }).tool }, models };
    expect((await advance(drive)).status).toBe("waiting");
    expect(backgroundSends(log)).toEqual([]);
    expect(readdirSync(dirname(log)).filter((name) => name.includes(".bg-"))).toHaveLength(1); // its lease stays
    child.kill(); // as a crash: its lease file stays behind, unlocked
    expect(await child.exited).toBeNull();
    await advance(drive);
    expect(backgroundSends(log)).toEqual([[`background:${H}:lost`, { handle: H, lost: true }]]);
    expect(readdirSync(dirname(log)).filter((name) => name.includes(".bg-"))).toEqual([]);
  } finally {
    child.kill();
  }
}, 30_000);

/**
 * A chat whose resumable `build` calls (`ids`, `c1` by default) moved at once and still run, while
 * the run, started at `START`, waits at its take; `notes` hears each note's `onNote`.
 */
async function movedResumable(options: { ids?: string[]; background?: BackgroundOptions; gate?: boolean } = {}) {
  const ids = options.ids ?? ["c1"];
  const build = slowTool({ wait: 0, ...options.background }, { target: { type: "string" } }, { resumable: true });
  const notes: NoteEvent[] = [];
  const replies = [callReply(...ids.map((id): [string, JsonObject, string] => ["build", { target: id, wait: 0 }, id])), textReply("started"), textReply("heard"), textReply("heard")];
  const scheduler = virtualScheduler(START);
  const run = { tools: { build: build.tool }, models: serving(new ScriptedModel(replies, CONFIG)), scheduler, ...(options.gate ? { beforeToolCall: () => undefined } : {}) };
  const { log, env, drive } = await chat(chatLoop(), { ...run, background: { onNote: (note: NoteEvent) => void notes.push(note) } }, "go");
  return { log, env, drive, build, notes, handles: ids.map((id) => handleOf(log, id)) };
}

/** When `movedResumable`'s runs start. */
const START = Date.parse("2026-01-01T00:00:00Z");

test("after a restart, a resumable call re-attaches under its handle at attempt 2, its label, start and note numbers kept", async () => {
  const { log, drive, build, handles } = await movedResumable();
  const H = handles[0]!;
  const first = build.calls[0]!.ctx;
  expect(await first.background!.note("40%")).toEqual({ sent: true }); // note 1
  const { owner, startedAt } = callOf(log, H)!;
  await disposeBackground(log);
  const again = slowTool({ wait: 0 }, { target: { type: "string" } }, { resumable: true });
  await advance({ ...drive, tools: { build: again.tool } });
  const attached = readRunLog(log).find(({ record }) => record instanceof BackgroundAttachedRecord)!.record as BackgroundAttachedRecord;
  expect([attached.handle, attached.attempt, attached.owner === owner]).toEqual([H, 2, false]);
  expect(callOf(log, H)).toMatchObject({ state: "open", owner: attached.owner, attempt: 2, startedAt });
  const [{ args, ctx }] = again.calls as [{ args: Record<string, unknown>; ctx: ToolContext }];
  expect(args).toEqual({ target: "c1" }); // yian's wait left out
  expect([ctx.callId, ctx.attempt, ctx.background!.moved.aborted, ctx.background!.handle]).toEqual([H, 2, true, H]);
  expect(await ctx.background!.note("60%")).toEqual({ sent: true });
  expect(sendsOf(log).at(-1)!.key).toBe(`background:${H}:2`); // numbered on from the first process's
  expect(backgroundCalls(log).map((call) => [call.handle, call.live])).toEqual([[H, true]]);
  again.finish("done");
  await until(() => settled(log, H));
  expect(sendsOf(log).at(-1)).toMatchObject({ key: `background:${H}:end`, value: { author: "build 1" }, background: { handle: H, outcome: "done" } });
});

test("a re-attached call keeps its first start: past its time limit by the run's clock, it is stopped at once", async () => {
  const { log, drive, handles } = await movedResumable({ background: { timeLimit: 60 } });
  const H = handles[0]!;
  await disposeBackground(log);
  const again = slowTool({ wait: 0, timeLimit: 60 }, { target: { type: "string" } }, { resumable: true });
  await advance({ ...drive, tools: { build: again.tool }, scheduler: virtualScheduler(START + 120_000) });
  await until(() => settled(log, H));
  expect(callOf(log, H)).toMatchObject({ attempt: 2, outcome: "timed_out" });
  expect(again.calls[0]!.ctx.signal.reason).toBeInstanceOf(BackgroundTimedOut);
});

test("a re-attach the gate refuses fails loudly; one it holds gets a lost note; onNote tells the host of both", async () => {
  const { log, drive, notes, handles } = await movedResumable({ ids: ["c1", "c2"], gate: true });
  const [H1, H2] = handles as [string, string];
  await disposeBackground(log);
  const asked: GatedCall[] = [];
  const gate = (call: GatedCall) => (asked.push(call), call.callId === H1 ? { refuse: "not now" } : pending());
  const again = slowTool({ wait: 0 }, { target: { type: "string" } }, { resumable: true });
  await advance({ ...drive, tools: { build: again.tool }, beforeToolCall: gate });
  expect(asked.map(({ callId, tool, attempt, arguments: args, scopes }) => [callId, tool, attempt, args, scopes])).toEqual([
    [H1, "build", 2, { target: "c1", wait: 0 }, []],
    [H2, "build", 2, { target: "c2", wait: 0 }, []],
  ]);
  expect(again.calls).toEqual([]);
  expect(callOf(log, H1)).toMatchObject({ outcome: "failed", delivered: "note" });
  const failed = sendsOf(log).find((sent) => sent.key === `background:${H1}:end`)!;
  expect(failed.value).toMatchObject({
    author: "build 1",
    parts: [{ text: expect.stringContaining("The host refused to resume it after a restart: not now. How its first run ended is unknown; check before retrying.") }],
  });
  expect(callOf(log, H2)).toMatchObject({ outcome: "lost", delivered: "note" });
  expect(notes.filter((note) => [H1, H2].includes(note.handle)).map((note) => [note.handle, note.kind, note.outcome, note.reattach])).toEqual([
    [H1, "refused", "failed", true],
    [H2, "held", "lost", true],
  ]);
});

test("reconcile sends a dead owner's owed note unless a hold stands here; the hold's release sends it", async () => {
  const { log, drive, build, H } = await movedCallWithNotes();
  const first = await holdNotes(log);
  build.finish("done"); // it ends while held: settled held, its end owed
  await until(() => settled(log, H));
  const [seq] = callOf(log, H)!.owed as [number];
  const lease = leasePath(realpathSync(log), callOf(log, H)!.owner);
  await disposeBackground(log); // the process that owed it is gone
  await first.release();
  const hold = await holdNotes(log);
  await advance(drive);
  expect(callOf(log, H)!.owed).toEqual([seq]); // the hold stands here
  // This process holds the dead owner's lease while it owes its note, so no other process sends it.
  expect(backgroundCalls(log).map((call) => [call.handle, call.state, call.live])).toEqual([[H, "owed", true]]);
  expect(isLocked(lease)).toBe(true);
  await hold.release();
  // Its end, written again, gives no time: when it ended is unknown here.
  expect(sendsOf(log).at(-1)).toMatchObject({
    key: `background:${H}:end:again:${seq}`,
    value: { author: "build 1", parts: [{ text: `build 1 (handle \`${H}\`) ended: done.\n\ndone` }] },
  });
  expect(callOf(log, H)!.owed).toEqual([]);
  expect(existsSync(lease)).toBe(false); // given back once the note went
});

test("under a hold here, a lost call on a closed inbox settles refused, and the advance goes on", async () => {
  const { log, env, drive, notes, H } = await movedCallWithNotes();
  await close(log, "m", { env });
  await disposeBackground(log);
  const hold = await holdNotes(log);
  try {
    await advance(drive);
    expect(callOf(log, H)).toMatchObject({ outcome: "lost", delivered: "refused", owed: [] });
    expect(notes.at(-1)).toMatchObject({ handle: H, kind: "refused", quiet: false, outcome: "lost" });
  } finally {
    await hold.release();
  }
  // With no hold, once.
  const second = await movedCallWithNotes();
  await close(second.log, "m", { env: second.env });
  await disposeBackground(second.log);
  await advance(second.drive);
  expect(callOf(second.log, second.H)).toMatchObject({ outcome: "lost", delivered: "refused" });
  expect(readRunLog(second.log).filter(({ record }) => record instanceof BackgroundSettledRecord)).toHaveLength(1);
  expect(second.notes.at(-1)).toMatchObject({ kind: "refused", quiet: false });
});

test("one rule for a refused note: a running note is dropped, an end settles refused, and an end that reached the agent stays delivered", async () => {
  // In the owner: an open call's withheld running note, refused once the inbox closed, is dropped; the call runs on.
  const one = await movedCallWithNotes();
  await one.ctx.background!.note("50%");
  const hold = await holdNotes(one.log);
  await close(one.log, "m", { env: one.env });
  await hold.release();
  expect(callOf(one.log, one.H)).toMatchObject({ state: "open" });
  one.build.finish("done"); // its end note is refused: it settles refused, owing nothing
  await until(() => settled(one.log, one.H));
  expect(callOf(one.log, one.H)).toMatchObject({ delivered: "refused", owed: [] });
  // In a reconcile: a dead owner's withheld note and end, refused there: the end, which reached the agent, stays delivered.
  const two = await movedCallWithNotes();
  await two.ctx.background!.note("50%");
  two.build.finish("done");
  await until(() => settled(two.log, two.H));
  const held = await holdNotes(two.log); // withholds both, unread
  expect(callOf(two.log, two.H)!.owed).toHaveLength(2);
  await disposeBackground(two.log);
  await held.release();
  await close(two.log, "m", { env: two.env });
  await advance(two.drive);
  expect(callOf(two.log, two.H)).toMatchObject({ outcome: "done", delivered: "note", owed: [] });
  expect(readRunLog(two.log).filter(({ record }) => record instanceof BackgroundSettledRecord)).toHaveLength(1);
});

test("a stale lease file stays until a reconcile takes up a call; an id outside the id alphabet is no lease of this log", async () => {
  const { log, drive } = await movedCallWithNotes();
  await disposeBackground(log);
  const stale = `${realpathSync(log)}.bg-deadbeef.lock`;
  const other = `${realpathSync(log)}.bg-x.bg-deadbeef.lock`; // the lease of another log, `run.jsonl.bg-x`
  writeFileSync(stale, "");
  writeFileSync(other, "");
  await advance(drive); // takes up the lost call
  expect([existsSync(stale), existsSync(other)]).toEqual([false, true]);
  writeFileSync(stale, "");
  await advance(drive); // nothing to take up
  expect(existsSync(stale)).toBe(true);
});

test("without a hold, reconcile sends a dead owner's owed notes at once, in order; ones that can never go settle refused", async () => {
  const { log, env, drive, build, ctx, H } = await movedCallWithNotes();
  await ctx.background!.note("50%");
  const noteSeq = sendsOf(log).at(-1)!.seq;
  const hold = await holdNotes(log); // withholds the note, then holds the end
  build.finish("done");
  await until(() => settled(log, H));
  const owed = callOf(log, H)!.owed;
  expect(owed).toHaveLength(2);
  await disposeBackground(log); // the process that owed them is gone, its hold with it
  await hold.release();
  await advance(drive);
  expect(sendsOf(log).filter((sent) => sent.background !== null && "again" in sent.background).map((sent) => sent.key)).toEqual(
    owed.map((seq) => `background:${H}:end:again:${seq}`),
  );
  expect(sendsOf(log).find((sent) => sent.key === `background:${H}:end:again:${noteSeq}`)!.value).toMatchObject({
    parts: [{ text: `build 1 (handle \`${H}\`) is still running.\n\n50%` }],
  });
  expect(callOf(log, H)!.owed).toEqual([]);
  // An owed note whose inbox closed can never go: the call settles refused, which drops it.
  const second = await movedCallWithNotes();
  const held = await holdNotes(second.log);
  second.build.finish("done");
  await until(() => settled(second.log, second.H));
  await disposeBackground(second.log);
  await held.release();
  await close(second.log, "m", { env });
  await advance(second.drive);
  expect(callOf(second.log, second.H)).toMatchObject({ delivered: "refused", owed: [] });
  expect(readRunLog(second.log).some(({ record }) => record instanceof BackgroundSettledRecord && record.delivered === "refused")).toBe(true);
});

test("a call that ends while held on a closed inbox settles refused, and owes nothing", async () => {
  const { log, env, build, notes, H } = await movedCallWithNotes();
  await close(log, "m", { env });
  const hold = await holdNotes(log);
  build.finish("late");
  await until(() => settled(log, H));
  expect(callOf(log, H)).toMatchObject({ outcome: "done", delivered: "refused", owed: [] });
  await until(() => notes.length > 0);
  expect(notes.map((note) => note.kind)).toEqual(["refused"]);
  await hold.release();
  expect(backgroundCalls(log)).toEqual([]);
});

test("a re-attach without a hook honours the tool's refuseUngated: it is refused, never run unchecked", async () => {
  const { log, drive, handles } = await movedResumable();
  const H = handles[0]!;
  await disposeBackground(log);
  const calls: unknown[] = [];
  const guarded = tool({
    name: "build",
    description: "Build.",
    parameters: { type: "object", properties: { target: { type: "string" } } },
    background: { wait: 0 },
    resumable: true,
    refuseUngated: "never run unchecked",
    execute: (args) => (calls.push(args), new Promise(() => {})),
  });
  await advance({ ...drive, tools: { build: guarded } });
  expect(calls).toEqual([]);
  expect(callOf(log, H)).toMatchObject({ outcome: "failed" });
  expect(sendsOf(log).find((sent) => sent.key === `background:${H}:end`)!.value).toMatchObject({ parts: [{ text: expect.stringContaining("never run unchecked") }] });
});

test("a hook that fails refuses a re-attach with the loop's text, and a host stop while it is asked is the stop", async () => {
  const one = await movedResumable({ gate: true });
  await disposeBackground(one.log);
  const again = slowTool({ wait: 0 }, { target: { type: "string" } }, { resumable: true });
  await withWarnings(() => {}, () => advance({ ...one.drive, tools: { build: again.tool }, beforeToolCall: () => { throw new Error("hook bug"); } }));
  expect(sendsOf(one.log).find((sent) => sent.key === `background:${one.handles[0]}:end`)!.value).toMatchObject({
    parts: [{ text: expect.stringContaining("The host's permission check failed; the call didn't run.") }],
  });
  // A stop while the hook decides, even one that never answers, ends the advance with the stop.
  const two = await movedResumable({ gate: true });
  await disposeBackground(two.log);
  const stop = new AbortController();
  const asking = Promise.withResolvers<void>();
  const never = () => (asking.resolve(), new Promise<undefined>(() => {}));
  const going = advance({ ...two.drive, tools: { build: again.tool }, beforeToolCall: never, signal: stop.signal });
  await asking.promise;
  stop.abort(new Error("host stop"));
  await expect(going).rejects.toThrow("host stop");
  expect(again.calls).toEqual([]);
  expect(callOf(two.log, two.handles[0]!)).not.toMatchObject({ outcome: "failed" });
});

test("a call resent after a crash and moved again re-attaches at the attempt after the one that moved", async () => {
  const { log, env, drive } = await movedResumable();
  // A copy cut after the reply that called c1, before its yield: the resume sends it again, at attempt 2.
  const lines = readFileSync(log, "utf8").split("\n").filter((line) => line !== "");
  const reply = lines.findIndex((line) => line.includes('"model_call"') && line.includes('"c1"'));
  const copy = join(mkdtempSync(join(dirname(log), "cut-")), "run.jsonl");
  writeFileSync(copy, `${lines.slice(0, reply + 1).join("\n")}\n`);
  const again = slowTool({ wait: 0 }, { target: { type: "string" } }, { resumable: true });
  await advance({ ...drive, log: copy, env, tools: { build: again.tool }, models: serving(new ScriptedModel([textReply("started"), textReply("heard")], CONFIG)) });
  const H = handleOf(copy, "c1");
  expect(callOf(copy, H)).toMatchObject({ state: "open", attempt: 2 });
  await disposeBackground(copy);
  await advance({ ...drive, log: copy, env, tools: { build: again.tool }, models: serving(new ScriptedModel([textReply("x")], CONFIG)) });
  expect(again.calls.map(({ ctx }) => [ctx.callId === H, ctx.attempt])).toEqual([[true, 2], [true, 3]]);
});

test("a host that detaches while a re-attach is asked about leaves the call open, and no lease behind", async () => {
  const { log, drive, handles } = await movedResumable({ gate: true });
  const H = handles[0]!;
  await disposeBackground(log);
  const gate = async () => {
    await disposeBackground(log); // a shutdown, meanwhile
    return undefined;
  };
  const again = slowTool({ wait: 0 }, { target: { type: "string" } }, { resumable: true });
  await advance({ ...drive, tools: { build: again.tool }, beforeToolCall: gate });
  expect(again.calls).toEqual([]);
  expect(callOf(log, H)).toMatchObject({ state: "open", attempt: 1 });
  expect(readdirSync(dirname(log)).filter((name) => name.includes(".bg-"))).toEqual([]);
});

test("a re-attached call's owed notes go first, at its re-attach", async () => {
  const { log, drive, build, handles } = await movedResumable();
  const H = handles[0]!;
  const hold = await holdNotes(log);
  await build.calls[0]!.ctx.background!.note("40%"); // withheld while it runs: owed
  const [owed] = callOf(log, H)!.owed as [number];
  await disposeBackground(log);
  await hold.release();
  const again = slowTool({ wait: 0 }, { target: { type: "string" } }, { resumable: true });
  await advance({ ...drive, tools: { build: again.tool } });
  expect(callOf(log, H)).toMatchObject({ state: "open", attempt: 2, owed: [] });
  const keys = sendsOf(log).filter((sent) => sent.key?.startsWith(`background:${H}:`)).map((sent) => sent.key);
  expect(keys).toEqual([`background:${H}:1`, `background:${H}:end:again:${owed}`]);
});

test("background_attached is in the log before the re-attached tool starts", async () => {
  const { log, drive, handles } = await movedResumable();
  const H = handles[0]!;
  await disposeBackground(log);
  let seen = false;
  const again = slowTool({ wait: 0 }, { target: { type: "string" } }, {
    resumable: true,
    onStart: () => void (seen = readRunLog(log).some(({ record }) => record instanceof BackgroundAttachedRecord && record.handle === H)),
  });
  await advance({ ...drive, tools: { build: again.tool } });
  expect(seen).toBe(true);
});
