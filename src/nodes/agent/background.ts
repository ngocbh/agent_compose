/**
 * An AGENT's calls in background mode: its tool declares `background:`, the agent sets
 * `background_tools: true`, and the run gives it a `NodeBackground` and a steer inbox that holds
 * `Message`s. Such a call runs in a window of its tool's `wait`. One that ends in it is an
 * ordinary result.
 *
 * Knows about: defaults, nodes/base, nodes/agent (its context), platform (`Scheduler`), tools.
 */

import { current } from "../../defaults.ts";
import type { Scheduler } from "../../platform.ts";
import { isBackgroundEnd, recordedBackground } from "../../tools/background.ts";
import type { BackgroundContext } from "../../tools/context.ts";
import type { FunctionTool } from "../../tools/function_tools.ts";
import type { AgentRunContext } from "./context.ts";

/** A call in background mode, as its check plans it. */
export interface WindowPlan {
  /** Its label's stem: the tool's declared label, else the name the model sees. */
  readonly stem: string;
  /** How long it runs before it moves, in milliseconds: its tool's recorded wait. */
  readonly waitMs: number;
}

/**
 * Return how call `callId` of `tool`, shown to the model as `visible`, runs in background mode, or
 * `null` when it runs in the foreground: the tool declares no `background:`, the agent doesn't
 * set `background_tools`, or the run gives it no `NodeBackground`, steer inbox, steps or call id,
 * or a steer inbox that can't hold a call's notes.
 */
export function windowPlan(ctx: AgentRunContext, tool: FunctionTool, visible: string, callId: string | undefined): WindowPlan | null {
  // A tool built by an older copy of yian has no `background` field.
  const declared = tool.background ?? null;
  const { background, steerInbox, steps } = ctx;
  if (declared === null || ctx.backgroundTools !== true || background === undefined || steerInbox === undefined) return null;
  if (steps === undefined || callId === undefined || !background.holdsMessages(steerInbox.inbox)) return null;
  return { stem: declared.label ?? visible, waitMs: recordedBackground(tool, current())!.wait_s * 1000 };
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
  readonly plan: WindowPlan;
  readonly handle: string;
}

/** What a call in background mode runs through. */
export interface WindowPorts {
  readonly scheduler: Scheduler;
  /** Run the call under `signal`, with `context` as its `ToolContext.background`. */
  readonly invoke: (signal: AbortSignal, context: BackgroundContext) => Promise<unknown>;
}

/** What `note` answers until a call can send notes. */
const NO_NOTES = "a background call can't send notes in this version of yian";

/**
 * Run `call` in its window: under a signal of its own, which follows `group`'s, with its
 * `ToolContext.background`. Resolve with its value when it ends in the window, a `backgroundEnd`'s
 * `reply`, or reject with what it throws.
 */
export function windowed(call: WindowedCall, group: AbortSignal, ports: WindowPorts): Promise<unknown> {
  const own = new AbortController();
  const unlink = link(group, own);
  const moved = new AbortController();
  const context: BackgroundContext = {
    handle: call.handle,
    moved: moved.signal,
    progress: () => {},
    note: async () => ({ sent: false, reason: NO_NOTES }),
  };
  let running: Promise<unknown>;
  try {
    running = ports.invoke(own.signal, context);
  } catch (error) {
    running = Promise.reject(error);
  }
  return running.then(
    (value) => {
      unlink();
      return isBackgroundEnd(value) ? value.reply : value;
    },
    (error) => {
      unlink();
      throw error;
    },
  );
}
