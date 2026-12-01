/**
 * The per-call context yian passes to a host tool, what a call in background mode gets, the
 * reserved handler ids and the pending marker.
 */

/** The reserved id of a run's `ask_user` handler. */
export const ASK_USER = "ask_user";

/** The built-in `take` tool: read an inbox. */
export const TAKE = "take";
/** The built-in `sleep` tool: wait until a time. */
export const SLEEP = "sleep";
/** The host-implemented `ask` tool: ask a person. */
export const ASK = "ask";
/** A built-in tool id. */
export type BuiltinToolId = typeof TAKE | typeof SLEEP | typeof ASK;
/** The built-in tool ids, which a TOOL node reaches with `call:`. */
export const BUILTIN_TOOL_IDS: ReadonlySet<BuiltinToolId> = new Set<BuiltinToolId>([TAKE, SLEEP, ASK]);

/** A TOOL node's call id: the same on every attempt and start of the node. */
export function toolCallId(runId: string, nodeId: string): string {
  return `${runId}/${nodeId}`;
}

/** The brand `pending()` carries; a registry symbol, so a marker from another yian copy counts. */
export const PENDING_BRAND: unique symbol = Symbol.for("yian.pending") as never;

/** What a host handler returns to say "the answer comes later, through complete()". */
export interface PendingMarker {
  readonly [PENDING_BRAND]: true;
}

const PENDING: PendingMarker = Object.freeze({ [PENDING_BRAND]: true as const });

/** Return the pending marker. A handler returns it; yian records the call and the node waits. */
export function pending(): PendingMarker {
  return PENDING;
}

/** Whether `value` is a pending marker; never throws. */
export function isPending(value: unknown): value is PendingMarker {
  try {
    return typeof value === "object" && value !== null && (value as Record<symbol, unknown>)[PENDING_BRAND] === true;
  } catch {
    // A Proxy whose get trap throws isn't a marker.
    return false;
  }
}

/**
 * What a call in background mode gets: its tool declares `background:` and its agent sets
 * `background_tools: true`. The call runs in its window first, and may move to the background.
 */
export interface BackgroundContext {
  /** The call's handle: its call id. */
  readonly handle: string;
  /** Aborted when the call starts to move to the background; a tool may then stop streaming, say. */
  readonly moved: AbortSignal;
  /** Report the call's latest output, which "still running" and `background_list` show. */
  progress(text: string): void;
  /**
   * Send `text` to the agent while the call runs in the background, signed by its label and keyed
   * by its number; say whether it was sent, and why not. A loud note steers the agent or starts a
   * turn, as the end note does; a quiet one (`quiet: true`) is an action, which the agent reads with
   * its next turn. It resolves once the note lands, which waits while another writer holds the
   * log. It is refused before the call moved, after it ended, past `YIAN_BACKGROUND_MAX_NOTES`
   * notes, and when the run refuses the send (a closed inbox, a key a host took).
   */
  note(text: string, options?: { quiet?: boolean }): Promise<{ sent: boolean; reason?: string }>;
}

/** One of an agent's background calls still running, as `BackgroundCallsContext.list` gives it. */
export interface ListedBackgroundCall {
  /** Its handle: its call id. */
  readonly handle: string;
  /** Its tool's name, as the model sees it. */
  readonly tool: string;
  /** The label its messages are signed with, such as `build 1`. */
  readonly label: string;
  /** When it started, by the run's clock (epoch milliseconds). */
  readonly startedAt: number;
  /** Whether this process runs it, or gives or sends its end; else another process runs it. */
  readonly here: boolean;
  /** Its latest progress (`BackgroundContext.progress`), when `here`; else `null`. */
  readonly progress: string | null;
  /** Whether a host's hold keeps its note, when `here`. */
  readonly held: boolean;
}

/** A claim on the end of one of an agent's background calls (`BackgroundCallsContext.claim`). */
export interface BackgroundClaim {
  /**
   * Resolves once the call ends, with how it ended and its end note's text, uncut; or once a record
   * cancels it, with `cancelled`. Never rejects.
   */
  readonly ended: Promise<{ readonly outcome: "done" | "failed" | "timed_out" | "cancelled"; readonly text: string }>;
  /**
   * Mark the end as shown: return its text in this call's result, then `show()`, and the result
   * settles the call `shown`, so no note of it goes. It does nothing once this call has settled or
   * moved to the background.
   *
   * @throws RangeError before `ended` resolved, or for a call that was cancelled.
   */
  show(): void;
}

/**
 * The background calls of the agent making a call, the calls of its run and steer inbox, as a host
 * tool's call of an agent with `background_tools: true` reaches them.
 */
export interface BackgroundCallsContext {
  /** The calls still running, in the order they moved. */
  list(): readonly ListedBackgroundCall[];
  /**
   * Claim the end of call `handle`, which this process runs: while the claim stands no note of it
   * goes. Without `show()`, the claim lapses when this call settles, and the end goes as a note.
   *
   * @throws RangeError when this process doesn't run the call, another claim holds it, or this
   *   call has settled.
   */
  claim(handle: string): BackgroundClaim;
}

/**
 * Who is calling a tool, the host's app object, the call's abort signal, its interrupt signal, its
 * steer signal, and what a call in background mode gets.
 *
 * @example
 * const place = (args: { symbol: string }, ctx: ToolContext<Broker>) =>
 *   ctx.context.submit(args.symbol, { idempotencyKey: ctx.callId, signal: ctx.signal });
 */
export class ToolContext<T = unknown> {
  /**
   * An opaque id for this call. For a TOOL node it is `toolCallId(runId, node)`, the run id plus the
   * expanded node path, for example `run-7f3a/loop#3/place`, and stays the same on every attempt
   * and when a resumed run re-runs the same call.
   * For a call from an AGENT's tool loop it is `<run>/<node>/<n>/<index>` (the reply's `model_call`
   * step and the call's place in the reply), stable across resume. Outside a run (an unbound tool
   * set) each call gets a fresh id.
   */
  readonly callId: string;
  /**
   * The attempt number, starting at 1. For a TOOL node it counts the attempts at the same call: 2
   * on its first retry, and the next number when a resumed run re-runs an unfinished attempt.
   * For a call from an AGENT's tool loop it is 1 plus the number of times a crash or a stop cut the
   * node off after the call became runnable: after the reply's `model_call` step, or after the
   * host answered or released a held call it waited for (a held call's own release included). It
   * is above 1 only for a resumable tool's call sent again. Every other call sees 1.
   */
  readonly attempt: number;
  /** The tool's own name: its id, or a group's tool's name without its group. */
  readonly toolName: string;
  /** The run's id, or `""` outside a run. */
  readonly runId: string;
  /**
   * The expanded id of the calling node, or `""` when the caller names none. A node called
   * directly, outside a run, still passes its id.
   */
  readonly node: string;
  /** The host's app object given to the run, or to its resume. It is never recorded. */
  readonly context: T;
  /**
   * Aborted when the call must end early: the run stops, a sibling call fails the node, or the
   * flow call the calling node runs in ends (a failure inside it, or an interrupt of the agent that
   * called the flow). A tool that waits should pass it on or watch it. A call in background mode
   * has it so until it moves; then it has its own, whose reason says why it ended:
   * `BackgroundCancelled`, `BackgroundTimedOut` or `BackgroundDetached`.
   */
  readonly signal: AbortSignal;
  /**
   * Aborted when the agent making the call takes a host interrupt (`interrupt(run, inbox)` of its
   * own steer inbox) while the call runs; already aborted for a call a resume sends again while the
   * agent holds one. A tool that watches it may return early with its own result, or reject with
   * its abort, which the model reads as a call the user interrupted; either is recorded as the
   * call's result, and the agent then ends interrupted. It never aborts for a call from a TOOL node, from an agent without a
   * steer inbox, or from inside a flow call (the interrupt ends that flow call: `signal`), nor once
   * the call returned; and that agent's interrupt never aborts `signal`. It never aborts for a call
   * in background mode either: an interrupt moves that call to the background. Its abort listeners
   * run inside the host's `interrupt` call, so they must not throw.
   */
  readonly interrupted: AbortSignal;
  /**
   * Aborted once a steer waits for the agent making the call: a message besides an action, sent to
   * its own steer inbox, that its next model call reads. Already aborted for a call that starts
   * with one queued, such as one sent during the model call. A tool that waits may end early and
   * return what it has; the model reads the steer after the result. Like any abort it stays
   * aborted, even when the steer is then withdrawn; one withdrawn before the call started never
   * aborts it. It never aborts for a send to another inbox, for a call from a TOOL node, from an
   * agent without a steer inbox, or from inside a flow call the agent made, nor once the call
   * returned, nor for a call in background mode: a steer moves that call to the background. A tool
   * may reject with its abort instead, as a timer, `fetch` or `spawn` given the signal does; the
   * model reads that a new message stopped the call. Its abort listeners run inside the host's
   * `send` call, so they must not throw.
   */
  readonly steered: AbortSignal;
  /** What a call in background mode gets; `null` for every other call. */
  readonly background: BackgroundContext | null;
  /**
   * The agent's background calls, for a host tool's call of an agent with `background_tools: true`;
   * else `null`, a tool module's call included.
   */
  readonly backgroundCalls: BackgroundCallsContext | null;

  /**
   * Build a frozen context from its fields; without `interrupted` or `steered`, a signal that never
   * aborts, and without `background` or `backgroundCalls`, `null`.
   */
  constructor(fields: {
    callId: string;
    attempt: number;
    toolName: string;
    runId: string;
    node: string;
    context: T;
    signal: AbortSignal;
    interrupted?: AbortSignal;
    steered?: AbortSignal;
    background?: BackgroundContext | null;
    backgroundCalls?: BackgroundCallsContext | null;
  }) {
    this.callId = fields.callId;
    this.attempt = fields.attempt;
    this.toolName = fields.toolName;
    this.runId = fields.runId;
    this.node = fields.node;
    this.context = fields.context;
    this.signal = fields.signal;
    this.interrupted = fields.interrupted ?? new AbortController().signal;
    this.steered = fields.steered ?? new AbortController().signal;
    this.background = fields.background ?? null;
    this.backgroundCalls = fields.backgroundCalls ?? null;
    Object.freeze(this);
  }
}
