/**
 * An AGENT's calls in background mode: its tool declares `background:`, the agent sets
 * `background_tools: true`, and the run gives it a `NodeBackground` and a steer inbox that holds
 * `Message`s. The model sees yian's `wait` on such a tool, and such a call runs in a window of its
 * `wait`, past the cap of open calls refused. One that ends in it is an ordinary result. One still
 * running when the window ends, or when a steer or an interrupt lands, moves to the background:
 * its yield, a `tool_result` the model reads as "still running", is recorded under a label its
 * tool's `onYield` hook may name, and the process adopts it, with its end as the agent renders it
 * for the end note. The model's built-ins list, wait on and cancel the agent's calls, and any
 * call of such an agent lists them and claims their ends (`ctx.backgroundCalls`).
 *
 * Knows about: defaults, platform (`Scheduler`, `warn`), llm (`ToolSpec`), tools (background,
 * context, errors, function tools), typesys, nodes/base, and the peer AGENT modules context,
 * flow_tools, live and results.
 */

import { AsyncLocalStorage } from "node:async_hooks";

import { current } from "../../defaults.ts";
import { realScheduler, type Scheduler, warn } from "../../platform.ts";
import type { ToolSpec } from "../../llm/messages.ts";
import {
  BACKGROUND_CANCEL,
  BACKGROUND_LIST,
  BACKGROUND_WAIT,
  BackgroundCancelled,
  builtinSpecs,
  isBackgroundEnd,
  type RecordedBackground,
  recordedBackground,
  waitSpec,
  type YieldInfo,
} from "../../tools/background.ts";
import { type BackgroundCallsContext, type BackgroundClaim, type BackgroundContext, isPending } from "../../tools/context.ts";
import { ReportedToolError } from "../../tools/errors.ts";
import type { FunctionTool } from "../../tools/function_tools.ts";
import { YianRangeError } from "../../typesys/errors.ts";
import type { JsonObject } from "../../typesys/json.ts";
import { isRecord } from "../../typesys/values.ts";
import type { BackgroundCallFacts, BackgroundMove, CallEnd, ClaimedEnd, LabelClaim, NodeBackground, ShownEnd } from "../base.ts";
import type { AgentRunContext, YieldFields } from "./context.ts";
import { isFlowCall } from "./flow_tools.ts";
import { errorName } from "./live.ts";
import { reportedText, toolText } from "./results.ts";

/**
 * Return `tool`'s recorded background when the model sees yian's `wait` for it: the tool declares
 * `background:` and the agent sets `background_tools: true`; else `null`.
 */
export function shownBackground(ctx: AgentRunContext, tool: FunctionTool): RecordedBackground | null {
  return ctx.backgroundTools === true ? recordedBackground(tool, current()) : null;
}

/** Return the background built-ins' specs the agent is granted: all three under `background_tools: true`, else none. */
export function shownBuiltins(ctx: AgentRunContext): ToolSpec[] {
  return ctx.backgroundTools === true ? builtinSpecs(current().backgroundMaxWaitSeconds) : [];
}

/** Return the parameters the model sees for `tool`: its own, with yian's `wait` when `shownBackground` has one. */
export function shownParameters(ctx: AgentRunContext, tool: FunctionTool): JsonObject {
  const recorded = shownBackground(ctx, tool);
  return recorded === null ? tool.parametersJsonSchema : waitSpec(tool.parametersJsonSchema, recorded);
}

/** What a background built-in's call runs with. */
export interface BuiltinPorts {
  /** The agent's background calls as the call reaches them; `null` without. */
  readonly claims: CallClaims | null;
  /** Its group's signal: a stop, or a sibling's failure. */
  readonly signal: AbortSignal;
  /** Aborted once the agent's steer inbox holds a steer. */
  readonly steered: AbortSignal;
  /** Aborted once the agent takes a host interrupt. */
  readonly interrupted: AbortSignal;
}

/**
 * Run the background built-in `name` (`background_list`, `background_wait` or `background_cancel`)
 * with the model's `args`, on the agent's own calls: those of its run and steer inbox. Resolve
 * with the text the model reads.
 */
export async function runBuiltin(ctx: AgentRunContext, name: string, args: Record<string, unknown>, ports: BuiltinPorts): Promise<string> {
  const { background, steerInbox } = ctx;
  const { claims } = ports;
  // Without the run's background, a steer inbox or claims, the agent has no background calls.
  const own = background === undefined || steerInbox === undefined || claims === null ? null : { background, inbox: steerInbox.inbox, claims };
  const calls = own === null ? [] : own.background.calls(own.inbox);
  const scheduler = ctx.scheduler ?? realScheduler;
  if (name === BACKGROUND_LIST) return listText(calls.filter((call) => call.state === "open"), scheduler.now());
  if (name === BACKGROUND_WAIT) return await waitBuiltin(own, calls, args, scheduler, ports);
  return await cancelBuiltin(own, calls, args, ctx.nodeId);
}

/** The agent's background calls as a built-in reaches them: the run's, on its steer inbox, and its call's claims. */
interface OwnCalls {
  readonly background: NodeBackground;
  readonly inbox: string;
  readonly claims: CallClaims;
}

/** The call of `calls` whose handle is `handle`, given by the model. @throws ReportedToolError when none is. */
function yours(calls: readonly BackgroundCallFacts[], handle: string): BackgroundCallFacts {
  const call = calls.find((each) => each.handle === handle);
  if (call === undefined) throw new ReportedToolError(`${handle} is not one of your background calls.`);
  return call;
}

/** `count` calls, as a sentence's subject: `1 background call is`, `2 background calls are`. */
const callsAre = (count: number) => `${count} background ${count === 1 ? "call is" : "calls are"}`;

/** Why `background_wait` claims no end of an open call: its end came here, another call waits on it, or another process runs it. */
const UNCLAIMED = {
  ended: "has ended; its note will come",
  claimed: "is still running; another call is waiting on it",
  elsewhere: "is running in another process; its note will come",
} as const;

/**
 * What `background_wait` reads. For calls `args.handles` names that have ended, each one's whole
 * result, from the log, at once, then each named call still running. Else it claims each call it
 * may (by default of all the agent's open calls) and returns at the first end, which it shows, at a
 * steer, or after `args.seconds`, at most `YIAN_BACKGROUND_MAX_WAIT_SECONDS`, the default; with
 * nothing to claim it waits all the same, since the calls' notes come as steers. It says why it
 * claims the others. An interrupt or a stop rejects with its abort.
 *
 * @throws ReportedToolError for arguments it refuses, or a handle of none of the agent's calls.
 */
async function waitBuiltin(
  own: OwnCalls | null,
  calls: readonly BackgroundCallFacts[],
  args: Record<string, unknown>,
  scheduler: Scheduler,
  ports: BuiltinPorts,
): Promise<string> {
  const most = current().backgroundMaxWaitSeconds;
  const given = typeof args["seconds"] === "bigint" ? Number(args["seconds"]) : (args["seconds"] ?? most);
  if (typeof given !== "number" || !(given >= 0)) throw new ReportedToolError("`seconds` must be seconds, 0 or more");
  const seconds = Math.min(given, most);
  const listed = args["handles"] ?? null;
  if (listed !== null && (!Array.isArray(listed) || !listed.every((handle) => typeof handle === "string"))) {
    throw new ReportedToolError("`handles` must be a list of call handles");
  }
  if (listed?.length === 0) throw new ReportedToolError("`handles` must name at least one call");
  const named = listed === null ? calls.filter((call) => call.state === "open") : [...new Set(listed)].map((handle) => yours(calls, handle));
  const open = named.filter((call) => call.state === "open");
  const ended = named.filter((call) => call.state === "settled");
  if (ended.length > 0) {
    const texts = ended.map((call) => [`${nameOf(call)} has ended: ${call.outcome}.`, own?.background.result(call.handle) ?? null]);
    const results = texts.map((parts) => parts.filter((part) => part !== null).join("\n\n"));
    return [...results, ...open.map((call) => `${nameOf(call)} is still running.`)].join("\n\n");
  }
  if (own === null || open.length === 0) return NONE_OPEN;
  const claims: BackgroundClaim[] = [];
  const unclaimed: string[] = [];
  for (const call of open) {
    if (call.claim === "free") claims.push(own.claims.claim(call.handle));
    else unclaimed.push(`${nameOf(call)} ${UNCLAIMED[call.claim ?? "elsewhere"]}.`);
  }
  const running = open.filter((call) => call.claim !== "ended");
  const done = new AbortController();
  /** Resolve once `signal` aborts; never once the wait is done. */
  const aborted = (signal: AbortSignal) =>
    new Promise<void>((resolve) => (signal.aborted ? resolve() : signal.addEventListener("abort", () => resolve(), { once: true, signal: done.signal })));
  try {
    const first = await Promise.race([
      ...claims.map((claim) => claim.ended.then((end) => ({ claim, end }))),
      aborted(ports.steered).then(() => "steer" as const),
      ...[ports.interrupted, ports.signal].map((signal) => aborted(signal).then(() => Promise.reject(signal.reason))),
      scheduler.sleep(seconds * 1000, done.signal).then(() => "time" as const),
    ]);
    if (first === "steer") {
      const came = running.length === 0 ? "A new message came." : `A new message came; ${callsAre(running.length)} still running.`;
      return [came, ...unclaimed].join("\n");
    }
    if (first === "time") {
      const still = running.length === 0 ? [] : [`Still running after ${seconds} s: ${running.map((call) => call.label).join(", ")}.`];
      return [...still, ...unclaimed].join("\n");
    }
    // A cancelled call's end can't be shown: the cancel settled it.
    if (first.end.outcome !== "cancelled") first.claim.show();
    return first.end.text;
  } finally {
    done.abort();
  }
}

/**
 * What `background_cancel` reads: it cancels the agent's call `args.handle` for the model of agent
 * `node`, or says how the call ended when it had.
 *
 * @throws ReportedToolError for a handle that isn't text, or of none of the agent's calls.
 */
async function cancelBuiltin(own: OwnCalls | null, calls: readonly BackgroundCallFacts[], args: Record<string, unknown>, node: string): Promise<string> {
  const { handle } = args;
  if (typeof handle !== "string") throw new ReportedToolError("`handle` must be a call's handle");
  const call = yours(calls, handle);
  // A cancel the run finds settled, whoever settled it first, says how the call ended.
  if (own !== null && call.state === "open" && (await own.background.cancel(own.inbox, handle, node))) return `Cancelled ${call.label}.`;
  const now = own?.background.calls(own.inbox).find((each) => each.handle === handle) ?? call;
  return `${call.label} has already ended: ${now.outcome}.`;
}

/** What the model reads when none of its background calls is open. */
const NONE_OPEN = "No background calls are open.";

/** A call as the built-ins name it: its label and handle. */
const nameOf = (call: BackgroundCallFacts) => `${call.label} (handle \`${call.handle}\`)`;

/** What `background_list` reads: each `open` call, how long it has run by `now`, where it runs, and its last output. */
function listText(open: readonly BackgroundCallFacts[], now: number): string {
  if (open.length === 0) return NONE_OPEN;
  const lines = open.map((call) => {
    const seconds = Math.max(0, Math.round((now - call.startedAt) / 1000));
    const output = call.progress === null || call.progress === "" ? "" : `, last output: ${call.progress}`;
    const where = call.here ? `here${call.held ? " (its note held)" : ""}${output}` : "in another process";
    return `- ${nameOf(call)}, ${call.tool}, running ${seconds} s, ${where}`;
  });
  return `${callsAre(open.length)} open:\n${lines.join("\n")}`;
}

/** The agent's background calls as one of its calls reaches them, and the ends that call showed. */
export interface CallClaims extends BackgroundCallsContext {
  /** The ends this call showed of calls still open, for its result's `shows`. */
  shows(): readonly ShownEnd[];
  /** This call settled or moved, its result showing `shown`: its other claims lapse, and it claims no more. */
  settle(shown: readonly ShownEnd[]): void;
}

/**
 * Return the agent's background calls as its call `claimer` reaches them (`ToolContext.backgroundCalls`),
 * or `null` for an agent without `background_tools`, a `NodeBackground` or a steer inbox.
 */
export function backgroundCallsOf(ctx: AgentRunContext, claimer: string): CallClaims | null {
  const { background, steerInbox } = ctx;
  if (ctx.backgroundTools !== true || background === undefined || steerInbox === undefined) return null;
  const { inbox } = steerInbox;
  const shown: ShownEnd[] = [];
  let settled = false;
  return {
    list: () => background.calls(inbox).filter((call) => call.state === "open"),
    claim: (handle) => {
      if (settled) throw new YianRangeError("a call claims background calls only until it settles or moves to the background");
      let end: ClaimedEnd | null = null;
      const ended = background.claim(inbox, handle, claimer).then((given) => (end = given));
      // Once this call settled or moved, its result is written: a show comes too late to count.
      const show = () => {
        if (end === null) throw new YianRangeError("show() comes after the call has ended");
        if (end.outcome === "cancelled") throw new YianRangeError("the call was cancelled, so its end can't be shown");
        if (!settled && !shown.some((each) => each.handle === handle)) shown.push({ handle, outcome: end.outcome });
      };
      return { ended, show };
    },
    // A call a record settled meanwhile, a cancel say, can't be shown.
    shows: () => shown.filter((each) => background.calls(inbox).some((call) => call.handle === each.handle && call.state === "open")),
    settle: (written) => {
      settled = true;
      background.lapse(claimer, written.map((each) => each.handle));
    },
  };
}

/** A call in background mode, as its check plans it. */
export interface WindowPlan {
  /** Its label's stem: the tool's declared label, else the name the model sees. */
  readonly stem: string;
  /** How long it runs before it moves, in milliseconds: its `wait`, or its tool's. */
  readonly waitMs: number;
  /**
   * Ask its tool's `onYield` hook, with the call's arguments and its context as it runs under
   * `signal`; `null` for a tool without one.
   */
  readonly ask: ((signal: AbortSignal, context: BackgroundContext) => unknown) | null;
  /** How long its move waits for the hook's answer, in milliseconds. */
  readonly graceMs: number;
  /** Its recorded time limit in seconds, from its start; `null` for none. */
  readonly timeLimitS: number | null;
}

/**
 * Return how call `callId` of `tool`, shown to the model as `visible`, runs in background mode
 * after its `wait` of `waitS` seconds (`readWait`), its tool's hook asked through `ask`, or `null`
 * when it runs in the foreground: the model saw no `wait` for it (`waitS` is `null`), or the run
 * gives it no `NodeBackground`, steer inbox, steps or call id, or a steer inbox that can't hold a
 * call's notes.
 */
export function windowPlan(
  ctx: AgentRunContext,
  tool: FunctionTool,
  visible: string,
  callId: string | undefined,
  waitS: number | null,
  ask: NonNullable<WindowPlan["ask"]>,
): WindowPlan | null {
  const { background, steerInbox, steps } = ctx;
  if (waitS === null || background === undefined || steerInbox === undefined) return null;
  if (steps === undefined || callId === undefined || !background.holdsMessages(steerInbox.inbox)) return null;
  const { label, onYield } = tool.background!;
  const graceMs = current().backgroundYieldGraceSeconds * 1000;
  const timeLimitS = shownBackground(ctx, tool)!.time_limit_s;
  return { stem: label ?? visible, waitMs: waitS * 1000, ask: onYield === null ? null : ask, graceMs, timeLimitS };
}

/**
 * Return what the model reads for a call in background mode checked with `open` calls open, which
 * reach `YIAN_BACKGROUND_MAX_OPEN`, so it is refused: it points to the built-ins; `null` under the cap.
 */
export function capRefusal(open: number): string | null {
  const most = current().backgroundMaxOpen;
  if (open < most) return null;
  return `${callsAre(most)} open: wait on one with ${BACKGROUND_WAIT}, or stop one with ${BACKGROUND_CANCEL}.`;
}

/**
 * Abort `to` with `from`'s reason once `from` aborts, at once when it has; return a function that
 * unlinks them, so `to` never learns of a later abort. Without `from` it does nothing.
 */
export function link(from: AbortSignal | undefined, to: AbortController): () => void {
  if (from === undefined) return () => {};
  const relay = () => to.abort(from.reason);
  if (from.aborted) relay();
  else from.addEventListener("abort", relay, { once: true });
  return () => from.removeEventListener("abort", relay);
}

/** A call in background mode, starting. */
export interface WindowedCall {
  /** Its attempt: 1, or more for a call sent again after a cut. */
  readonly attempt: number;
  readonly plan: WindowPlan;
  /** Its call id, `<run>/<node>/<n>/<index>`. */
  readonly handle: string;
  /** Its tool's name, as the model sees it. */
  readonly tool: string;
  /** The steer inbox its notes go to. */
  readonly inbox: string;
  /** The agent that made it. */
  readonly node: string;
  /** The seq of its reply's `model_call` step: an interrupt-cancel after it cancels the call at its yield. */
  readonly replySeq: number;
  /** When it started, by the run's clock (epoch milliseconds). */
  readonly startedAt: number;
  /** Aborted once its agent's steer inbox holds a steer, which moves it. */
  readonly steered: AbortSignal;
  /** Aborted once its agent takes a host interrupt, which moves it too. */
  readonly interrupted: AbortSignal;
}

/** What a call in background mode runs through. */
export interface WindowPorts {
  readonly background: NodeBackground;
  /** The run's clock, which the window sleeps on. */
  readonly scheduler: Scheduler;
  /** Run the call under `signal`, with `context` as its `ToolContext.background`. */
  readonly invoke: (signal: AbortSignal, context: BackgroundContext) => Promise<unknown>;
  /** Write the call's yield step, whose output is `text`; it throws as the node's steps do. */
  readonly write: (text: string, fields: YieldFields) => void;
}

/** A moved call's outcome in its group: what the model reads, the yield already written. */
export class Moved {
  readonly text: string;

  constructor(text: string) {
    this.text = text;
  }
}

/** What `note` answers for a call that hasn't moved. */
const NOT_MOVED = "the call hasn't moved to the background yet";

/** What the model reads after "still running" for a call that moved early, by what moved it. */
const EARLY: Partial<Record<BackgroundMove, string>> = {
  steer: "A new message came, so it moved early.",
  interrupt: "The interrupt moved it to the background.",
};

/**
 * Run `call` in its window: under a signal of its own, which follows `group`'s, with its
 * `ToolContext.background`. Resolve with its value when it ends in the window (a `backgroundEnd`'s
 * `reply`), or reject with what it throws.
 *
 * When the window ends first (at once for a wait of 0), or a steer or an interrupt lands, the call
 * moves, never stopped: `moved` aborts, its tool's `onYield` hook is asked for its label and text
 * for up to the plan's grace, then a label is claimed and the yield is written, with nothing
 * awaited between. The call either ends in its window or moves, once: one that ends before its
 * yield is written, the grace included, ends in the foreground. A steer or an interrupt lands
 * inside its host's call, so its move runs a microtask later, in the window's own async context.
 * Only once the yield is written does the call's signal stop following `group`'s, so a call that
 * didn't move dies with its group. Then the process adopts it, its end rendered by `callEnd`, and
 * this resolves with `Moved`. A call with an interrupt-cancel of its agent, or of its inbox,
 * recorded after its reply (`NodeBackground.cancelledSince`), whatever moved it, is cancelled at its
 * yield instead: the yield records `cancelled`, the model reads that the interrupt cancelled it,
 * and the call is aborted and never adopted. A call whose signal aborted (a stop, or a sibling's failure) before
 * its yield doesn't move. A label claim, an owner id or a yield write that throws gives the label
 * back and stops the window, and this rejects with what it threw, the call still in its group; an
 * adoption that throws aborts the call and rejects too.
 */
export function windowed(call: WindowedCall, group: AbortSignal, ports: WindowPorts): Promise<unknown> {
  const own = new AbortController();
  const unlink = link(group, own);
  const inWindow = AsyncLocalStorage.snapshot();
  const moved = new AbortController();
  const timer = new AbortController();
  let progress: string | null = null;
  let warned = false;
  const context: BackgroundContext = {
    handle: call.handle,
    moved: moved.signal,
    progress: (text) => {
      const shown = String(text);
      // The yield records it, and a log holds only well-formed text.
      if (shown.isWellFormed()) progress = shown;
      else if (!warned) {
        warned = true;
        warn(`tool \`${call.tool}\`'s progress isn't well-formed text, so it is left out`);
      }
      // A moved call's progress is a time to learn of a cancel made elsewhere.
      if (state === "moved") ports.background.look();
    },
    // A note before the yield is written is refused; once moved, the process sends it.
    note: async (text, options) => {
      if (state !== "moved") return { sent: false, reason: state === "over" ? "the call has ended" : NOT_MOVED };
      return ports.background.note(call.handle, String(text), options?.quiet === true);
    },
  };
  let state: "window" | "moving" | "moved" | "over" = "window";
  /** Settles the adopted call's end, once it moved. */
  let end: (outcome: Outcome) => void = () => {};
  const ended = new Promise<CallEnd>((settle) => (end = (outcome) => settle(callEnd(call.tool, outcome))));
  return new Promise((resolve, reject) => {
    /** End the call in its window as `finish` does. */
    const over = (finish: () => void) => {
      state = "over";
      timer.abort();
      unlink();
      finish();
    };
    /** Write the yield of a call that moved for `how`, with its hook's `answer` (`hookAnswer`), and hand it over. */
    const commit = (how: BackgroundMove, answer: YieldInfo | string | null) => {
      const { background } = ports;
      const failed = typeof answer === "string" ? answer : null;
      const given = typeof answer === "string" ? null : answer;
      let claim: LabelClaim | null = null;
      let fields: YieldFields;
      let text: string;
      try {
        // A hook that failed leaves the label to the tool's name, and the claim warns of it.
        const label = failed === null ? (given?.label ?? call.plan.stem) : call.tool;
        claim = background.claimLabel(label, call.tool, call.plan.stem, failed);
        const { handle, inbox, tool } = call;
        const cancelled = background.cancelledSince(inbox, call.node, call.replySeq);
        fields = { handle, inbox, tool, label: claim.label, owner: background.owner(), moved: how, cancelled, attempt: call.attempt };
        const seconds = Math.max(0, Math.round((ports.scheduler.now() - call.startedAt) / 1000));
        text = cancelled
          ? `Cancelled by the interrupt after ${seconds} s.`
          : yieldText(fields, seconds, given?.text ?? progress, EARLY[how] ?? null);
        ports.write(text, fields);
      } catch (error) {
        // The call never moved, so it stays in its group, whose failure this is.
        claim?.drop();
        state = "over";
        timer.abort();
        reject(error);
        return;
      }
      claim.committed();
      state = "moved";
      timer.abort();
      unlink();
      if (fields.cancelled) {
        own.abort(new BackgroundCancelled("interrupt"));
        resolve(new Moved(text));
        return;
      }
      try {
        const { node, startedAt } = call;
        background.adopt({
          ...fields,
          node,
          startedAt,
          timeLimitS: call.plan.timeLimitS,
          ended,
          progress: () => progress,
          abort: (reason) => own.abort(reason),
        });
      } catch (error) {
        own.abort(error);
        reject(error);
        return;
      }
      resolve(new Moved(text));
    };
    const move = (how: BackgroundMove) => {
      if (state !== "window" || own.signal.aborted) return;
      // Before `moved` aborts: a listener of the tool's that steers its own agent moves nothing more.
      state = "moving";
      moved.abort();
      const { ask, graceMs } = call.plan;
      if (ask === null) return commit(how, null);
      void hookAnswer(() => ask(own.signal, context), call.tool, ports.scheduler, graceMs, timer.signal).then((answer) => {
        // A call that ended meanwhile ended in the foreground; one whose group stopped or failed ends with it.
        if (state === "moving" && !own.signal.aborted) commit(how, answer);
      });
    };
    let running: Promise<unknown>;
    try {
      running = ports.invoke(own.signal, context);
    } catch (error) {
      running = Promise.reject(error);
    }
    running.then(
      (value) => {
        if (state === "moved") end({ value });
        else if (state !== "over") over(() => resolve(isBackgroundEnd(value) ? value.reply : value));
      },
      (error) => {
        if (state === "moved") end({ error });
        else if (state !== "over") over(() => reject(error));
      },
    );
    // A wait of 0, or an interrupt or a steer pending as the call starts, moves it before the
    // tool's first await.
    if (call.plan.waitMs === 0) move("at_once");
    else if (call.interrupted.aborted) move("interrupt");
    else if (call.steered.aborted) move("steer");
    else {
      for (const [signal, how] of [[call.interrupted, "interrupt"], [call.steered, "steer"]] as const) {
        signal.addEventListener("abort", () => queueMicrotask(() => inWindow(() => move(how))), { once: true });
      }
      ports.scheduler.sleep(call.plan.waitMs, timer.signal).then(() => move("window"), () => {});
    }
  });
}

/**
 * Ask a tool's `onYield` hook (`ask`) for its moving call's label and text, for up to `graceMs` on
 * `scheduler` and until `stop` aborts. Resolve with what it gives, or with why it gave nothing
 * usable: it threw or rejected, answered late, or gave anything but `{label?, text?}`, each
 * well-formed text, the label not empty. Never rejects.
 */
async function hookAnswer(
  ask: () => unknown,
  tool: string,
  scheduler: Scheduler,
  graceMs: number,
  stop: AbortSignal,
): Promise<YieldInfo | string> {
  const hook = `tool \`${tool}\`'s onYield`;
  const late = Symbol("late");
  try {
    const answer = await Promise.race([Promise.resolve(ask()), scheduler.sleep(graceMs, stop).then(() => late)]);
    if (answer === late) return `${hook} gave no answer within ${graceMs / 1000} s`;
    return yieldInfo(answer) ?? `${hook} must give {label?, text?}, each well-formed text`;
  } catch (error) {
    let why: string;
    try {
      why = error instanceof Error ? error.message : String(error);
    } catch {
      why = typeof error;
    }
    return `${hook} failed (${why})`;
  }
}

/** Return `value` as a hook's answer, `undefined` as an empty one; `null` when it is neither. */
function yieldInfo(value: unknown): YieldInfo | null {
  if (value === undefined) return {};
  if (!isRecord(value) || Object.keys(value).some((key) => key !== "label" && key !== "text")) return null;
  const { label, text } = value;
  // The yield records both, and a log holds only well-formed text.
  const fits = (given: unknown): given is string | undefined =>
    given === undefined || (typeof given === "string" && given.isWellFormed());
  if (!fits(label) || label === "" || !fits(text)) return null;
  return { ...(label === undefined ? {} : { label }), ...(text === undefined ? {} : { text }) };
}

/** How a call ended: its value, or what it threw. */
type Outcome = { readonly value: unknown } | { readonly error: unknown };

/**
 * Return the end of a moved call of `tool` that ended as `outcome`, as its note reads it: a value
 * as the model would read it (`toolText`), a `backgroundEnd`'s `note`, or what it threw. A value only
 * the foreground can honour, `pending()` or a flow call, fails it. Never throws.
 */
export function callEnd(tool: string, outcome: Outcome): CallEnd {
  const failed = (text: string): CallEnd => ({ outcome: "failed", text, result: text });
  try {
    if ("error" in outcome) return failed(reportedText(tool, outcome.error));
    const { value } = outcome;
    if (isPending(value)) return failed("a call in the background can't pend");
    if (isFlowCall(value)) return failed("a call in the background can't run a flow");
    const text = isBackgroundEnd(value) ? value.note : toolText(tool, value);
    return { outcome: "done", text, result: text };
  } catch (error) {
    // A result no text can carry, as `toolText` refuses it.
    return failed(`the call's result can't be read: ${errorName(error)}`);
  }
}

/**
 * The text the model reads for a call that moved: yian's fixed text, why it moved early when it
 * did, then its hook's text, else the call's last progress.
 */
function yieldText(fields: YieldFields, seconds: number, shown: string | null, why: string | null): string {
  const fixed =
    `Still running in the background as \`${fields.label}\` (handle \`${fields.handle}\`, ${seconds} s so far). ` +
    `You'll be told when it ends; don't poll it.${why === null ? "" : ` ${why}`}`;
  return shown === null || shown === "" ? fixed : `${fixed}\n\n${shown}`;
}
