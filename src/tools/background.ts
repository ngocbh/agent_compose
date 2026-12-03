/**
 * Background tool calls: what a tool declares to let an agent's call to it keep running after
 * the model's turn moves on, the form a run records, the `wait` argument yian gives the model, the
 * two texts a tool may end with, and the reasons a moved call's signal aborts with.
 *
 * Knows about: `tools/context`, `tools/function_tools` (the tool's type), `llm/messages` (the
 * built-ins' specs), labels, defaults, typesys and diagnostics.
 */

import type { Defaults } from "../defaults.ts";
import { getCloseMatches, reprText } from "../diagnostics.ts";
import { labelRefusal, labelsAlike } from "../labels.ts";
import { ToolSpec } from "../llm/messages.ts";
import { YianRangeError, YianTypeError } from "../typesys/errors.ts";
import type { JsonObject } from "../typesys/json.ts";
import { isRecord, jsTypeName } from "../typesys/values.ts";
import type { ToolContext } from "./context.ts";
import type { FunctionTool } from "./function_tools.ts";

/** The built-in that lists an agent's background calls. */
export const BACKGROUND_LIST = "background_list";
/** The built-in that waits for one of an agent's background calls to end. */
export const BACKGROUND_WAIT = "background_wait";
/** The built-in that stops one of an agent's background calls. */
export const BACKGROUND_CANCEL = "background_cancel";
/** The background built-ins' names, which no host tool may take, whatever an agent sets. */
export const BACKGROUND_TOOL_NAMES: ReadonlySet<string> = new Set([BACKGROUND_LIST, BACKGROUND_WAIT, BACKGROUND_CANCEL]);

/**
 * Return the specs of the background built-ins an agent with `background_tools: true` is granted,
 * after its tools: `background_list`, `background_wait`, whose `seconds` go up to `maxWaitS`, and
 * `background_cancel`.
 */
export function builtinSpecs(maxWaitS: number): ToolSpec[] {
  const handle = { type: "string", description: "A call's handle, as its \"still running\" result names it." };
  return [
    new ToolSpec({
      name: BACKGROUND_LIST,
      description:
        "List your background calls still running: each one's handle, tool, label, how long it has run, its latest output, and whether it runs here or in another process.",
      parameters: { type: "object", properties: {} },
    }),
    new ToolSpec({
      name: BACKGROUND_WAIT,
      description:
        "Wait for one of your background calls to end and read its result, or a call that has ended to read all of it. It returns early when a new message comes. A call whose end it returns gets no note.",
      parameters: {
        type: "object",
        properties: {
          handles: { type: "array", items: handle, description: "The calls to wait on; all of your calls still running by default." },
          seconds: { type: "number", minimum: 0, maximum: maxWaitS, description: `The most seconds to wait (default and at most ${maxWaitS}).` },
        },
      },
    }),
    new ToolSpec({
      name: BACKGROUND_CANCEL,
      description: "Stop one of your background calls.",
      parameters: { type: "object", properties: { handle }, required: ["handle"] },
    }),
  ];
}

/** What a tool's `onYield` hook gives when its call moves to the background. */
export interface YieldInfo {
  /** The call's label, in place of the declared one. */
  readonly label?: string;
  /** Text the model reads after yian's "still running", such as the output so far. */
  readonly text?: string;
}

/**
 * The `background:` option of a host tool: it lets an agent with `background_tools: true` move a
 * call to the background. Each number is in seconds.
 */
export interface BackgroundOptions {
  /** How long a call runs before it moves, when the call asks for no wait. */
  wait?: number;
  /** The longest wait a call may ask for. */
  maxWait?: number;
  /** The longest a call runs, from its start; `null` for no limit. */
  timeLimit?: number | null;
  /** The label the call's messages are signed with. */
  label?: string;
  /** Asked when a call moves, for its label and the text the model reads. */
  onYield?: ((args: Record<string, unknown>, ctx: ToolContext<any>) => YieldInfo | PromiseLike<YieldInfo>) | null;
}

/** A tool's checked background options, frozen. An absent number is the setting's. */
export type ToolBackground = Readonly<{
  wait?: number;
  maxWait?: number;
  timeLimit?: number | null;
  label: string | null;
  onYield: NonNullable<BackgroundOptions["onYield"]> | null;
}>;

const OPTION_KEYS: readonly string[] = ["wait", "maxWait", "timeLimit", "label", "onYield"];

/** Return `given` as seconds, finite and 0 or more (above 0 when `positive`); a TypeError or RangeError names `label`. */
export function checkSeconds(given: unknown, label: string, positive: boolean): number {
  if (typeof given !== "number") throw new YianTypeError(`${label} must be a number, got ${jsTypeName(given)}`);
  if (!Number.isFinite(given) || given < 0 || (positive && given === 0)) {
    throw new YianRangeError(`${label} must be ${positive ? "above 0" : "0 or more"}, got ${given}`);
  }
  return given;
}

/** The options this module checked, so a copy of a tool (`withExecute`) keeps them as they are. */
const CHECKED = new WeakSet<ToolBackground>();

/**
 * Check a tool's `background:` option, and return it frozen, or `null` when it is absent.
 *
 * @throws {TypeError} The option isn't a plain object, has an unknown key, or a field has the
 *   wrong type.
 * @throws {RangeError} A number isn't finite, `wait` is negative, `maxWait` or `timeLimit` isn't
 *   positive, `wait` is over `maxWait`, `timeLimit` is under `wait` or `maxWait`, or `label` is
 *   empty.
 */
export function checkBackgroundOptions(value: unknown, prefix: string): ToolBackground | null {
  if (value === undefined || value === null) return null;
  if (CHECKED.has(value as ToolBackground)) return value as ToolBackground;
  const head = `${prefix} background`;
  if (!isRecord(value)) throw new YianTypeError(`${head} must be an object, got ${jsTypeName(value)}`);
  const unknown = Object.keys(value).find((key) => !OPTION_KEYS.includes(key));
  if (unknown !== undefined) {
    const [close] = getCloseMatches(unknown, OPTION_KEYS, 1);
    const hint = close === undefined ? "" : `; did you mean ${reprText(close)}?`;
    throw new YianTypeError(`${prefix} has an unknown background option ${reprText(unknown)}${hint}`);
  }
  const seconds = (name: string, given: unknown, positive: boolean) =>
    given === undefined ? undefined : checkSeconds(given, `${head} ${name}`, positive);
  const wait = seconds("wait", value.wait, false);
  const maxWait = seconds("maxWait", value.maxWait, true);
  if (wait !== undefined && maxWait !== undefined && wait > maxWait) {
    throw new YianRangeError(`${head} wait ${wait} is over its maxWait ${maxWait}`);
  }
  const timeLimit = value.timeLimit === null ? null : seconds("timeLimit", value.timeLimit, true);
  // A call must not reach its limit while it still waits to move.
  for (const [name, given] of [["maxWait", maxWait], ["wait", wait]] as const) {
    if (typeof timeLimit === "number" && given !== undefined && timeLimit < given) {
      throw new YianRangeError(`${head} timeLimit ${timeLimit} is under its ${name} ${given}`);
    }
  }
  const { label = null, onYield = null } = value;
  if (label !== null && typeof label !== "string") {
    throw new YianTypeError(`${head} label must be a string, got ${jsTypeName(label)}`);
  }
  if (label === "") throw new YianRangeError(`${head} label must not be empty`);
  if (onYield !== null && typeof onYield !== "function") {
    throw new YianTypeError(`${head} onYield must be a function, got ${jsTypeName(onYield)}`);
  }
  const checked: ToolBackground = Object.freeze({
    ...(wait === undefined ? {} : { wait }),
    ...(maxWait === undefined ? {} : { maxWait }),
    ...(timeLimit === undefined ? {} : { timeLimit }),
    label,
    onYield: onYield as ToolBackground["onYield"],
  });
  CHECKED.add(checked);
  return checked;
}

/**
 * A tool's background as a run records it, each number in seconds and resolved against the run's
 * settings, so a resume compares what the run started with. A type, not an interface, so it is a
 * `JsonObject` as recorded.
 */
export type RecordedBackground = {
  /** How long a call runs before it moves, when it asks for no wait; never over `max_wait_s`. */
  readonly wait_s: number;
  /** The longest wait a call may ask for; never over `time_limit_s`. */
  readonly max_wait_s: number;
  /** The longest a call runs, from its start; `null` for no limit. */
  readonly time_limit_s: number | null;
  /** The declared label; `null` for the tool's name. */
  readonly label: string | null;
  /** Whether the tool has an `onYield` hook. */
  readonly on_yield: boolean;
};

/**
 * Return `tool`'s background with each unset number taken from `defaults`, or `null` for a tool
 * that declares none. A time limit of -1 in the settings is none. The waits are clamped so a call
 * never reaches its limit while it waits to move, and the default wait never passes the most a
 * call may ask for.
 */
export function recordedBackground(tool: Pick<FunctionTool, "background">, defaults: Defaults): RecordedBackground | null {
  // A tool built by an older copy of yian has no `background` field, and runs in the foreground.
  const background = tool.background ?? null;
  if (background === null) return null;
  const setting = defaults.backgroundTimeLimitSeconds;
  const limit = background.timeLimit !== undefined ? background.timeLimit : setting === -1 ? null : setting;
  const most = background.maxWait ?? defaults.backgroundMaxWaitSeconds;
  const maxWait = limit === null ? most : Math.min(most, limit);
  return {
    wait_s: Math.min(background.wait ?? defaults.backgroundWaitSeconds, maxWait),
    max_wait_s: maxWait,
    time_limit_s: limit,
    label: background.label,
    on_yield: background.onYield !== null,
  };
}

/** The argument yian gives each background tool under `background_tools: true`: how long a call waits before it moves. */
export const WAIT_ARGUMENT = "wait";

/**
 * Return a copy of `parameters`, a tool's JSON Schema, that holds yian's `wait`, described by the
 * tool's `recorded` background, in place of a `wait` the tool declares, and doesn't require it:
 * the schema the model sees under `background_tools: true`.
 */
export function waitSpec(parameters: Readonly<JsonObject>, recorded: RecordedBackground): JsonObject {
  const { wait_s: wait, max_wait_s: most } = recorded;
  const spec = {
    type: "number",
    minimum: 0,
    maximum: most,
    description: `Seconds to wait before moving to the background (default ${wait}, at most ${most}); 0 runs it in the background at once.`,
  };
  const properties = isRecord(parameters["properties"]) ? parameters["properties"] : {};
  const required = parameters["required"];
  return {
    ...parameters,
    properties: { ...properties, [WAIT_ARGUMENT]: spec },
    ...(Array.isArray(required) ? { required: required.filter((name) => name !== WAIT_ARGUMENT) } : {}),
  };
}

/** What the model reads for a call whose `wait` isn't seconds. */
const WAIT_ERROR = `\`${WAIT_ARGUMENT}\` must be seconds, 0 or more`;

/**
 * Read yian's `wait` off a call's arguments `args`, for a tool whose recorded background is
 * `recorded`: when absent, the tool's `wait_s`; a finite number or an int of 0 or more, clamped to
 * `max_wait_s`; anything else is the call's error. The tool gets the other arguments.
 *
 * @returns The seconds the call runs before it moves and the arguments without `wait`, or the
 *   error the model reads.
 */
export function readWait(
  args: Readonly<Record<string, unknown>>,
  recorded: RecordedBackground,
): { readonly waitS: number; readonly args: Record<string, unknown> } | { readonly error: string } {
  const { [WAIT_ARGUMENT]: given, ...rest } = args;
  if (!Object.hasOwn(args, WAIT_ARGUMENT)) return { waitS: recorded.wait_s, args: rest };
  // An int token reads as a bigint; one too large for a number clamps as any long wait does.
  const seconds =
    typeof given === "bigint"
      ? given >= 0n ? Number(given) : null
      : typeof given === "number" && Number.isFinite(given) && given >= 0 ? given : null;
  if (seconds === null) return { error: WAIT_ERROR };
  // `Math.max` reads -0 as 0.
  return { waitS: Math.min(Math.max(0, seconds), recorded.max_wait_s), args: rest };
}

/**
 * Whom a run's background calls may not sign as: its `people`, the label stems it keeps for some
 * tools (`reserved`, by stem: the names, as the model sees them, of the tools that may take it), and
 * the labels others sign its inboxes with now (`signers`, read at each claim; none when absent).
 */
export interface BackgroundLabels {
  readonly people: readonly string[];
  readonly reserved: Readonly<Record<string, readonly string[]>>;
  readonly signers?: (() => readonly string[]) | null;
}

/** The people a run has when its host names none: the person `yian chat` and `yian run` sign as. */
export const DEFAULT_PEOPLE: readonly string[] = Object.freeze(["the user"]);

/** A trailing number, which a call's label carries: `shell 2`. */
const NUMBERED = / \d+$/;

/** Return `label` without its number: `shell` for `shell 3`, and `build` for `build`. */
export function labelStem(label: string): string {
  return label.replace(NUMBERED, "");
}

/**
 * Return why tool `tool` (the name the model sees) can't sign its calls `label`, or `null` when it
 * can: the label or its stem is refused alone (`labelRefusal`) or reads as one of `labels.people`,
 * or the stem reads as a stem `labels.reserved` keeps for other tools.
 */
export function toolLabelRefusal(label: string, tool: string, labels: BackgroundLabels): string | null {
  const stem = labelStem(label);
  const head = `tool \`${tool}\`'s label \`${label}\``;
  for (const text of new Set([label, stem])) {
    const of = text === label ? head : `${head}, whose stem \`${stem}\``;
    const refused = labelRefusal(text);
    if (refused !== null) return `${of} ${refused.reason}`;
    const person = labels.people.find((name) => labelsAlike(text, name) !== null);
    if (person !== undefined) return `${of} reads as \`${person}\`, one of the people`;
  }
  for (const [reserved, tools] of Object.entries(labels.reserved)) {
    if (labelsAlike(stem, reserved) === null || tools.includes(tool)) continue;
    const owners = tools.length === 0 ? "" : ` for ${tools.join(", ")}`;
    return `tool \`${tool}\`'s label stem \`${reserved}\` is reserved${owners}`;
  }
  return null;
}

/** The brand `backgroundEnd()` carries; a registry symbol, so an end from another yian copy counts. */
const END_BRAND: unique symbol = Symbol.for("yian.backgroundEnd") as never;

/** A tool's end in two texts: `reply` when the call ends in its window, `note` once it has moved. */
export interface BackgroundEnd {
  readonly [END_BRAND]: true;
  readonly reply: string;
  readonly note: string;
}

/**
 * Return a tool's end as two texts, of which yian picks one: `reply`, the call's result, when the
 * call ends in its window, and `note`, its end note's text, once it has moved to the background.
 *
 * @throws {TypeError} A text isn't a string.
 * @throws {RangeError} A text is empty.
 */
export function backgroundEnd(texts: { reply: string; note: string }): BackgroundEnd {
  for (const key of ["reply", "note"] as const) {
    const text: unknown = texts[key];
    if (typeof text !== "string") throw new YianTypeError(`backgroundEnd ${key} must be a string, got ${jsTypeName(text)}`);
    if (text === "") throw new YianRangeError(`backgroundEnd ${key} must not be empty`);
  }
  return Object.freeze({ [END_BRAND]: true as const, reply: texts.reply, note: texts.note });
}

/** Whether `value` carries `brand`; never throws. */
function branded(value: unknown, brand: symbol): boolean {
  try {
    return typeof value === "object" && value !== null && (value as Record<symbol, unknown>)[brand] === true;
  } catch {
    // A Proxy whose get trap throws carries nothing.
    return false;
  }
}

/** Whether `value` is a `backgroundEnd()`; never throws. */
export function isBackgroundEnd(value: unknown): value is BackgroundEnd {
  return branded(value, END_BRAND);
}

const CANCELLED_BRAND: unique symbol = Symbol.for("yian.backgroundCancelled") as never;
const TIMED_OUT_BRAND: unique symbol = Symbol.for("yian.backgroundTimedOut") as never;
const DETACHED_BRAND: unique symbol = Symbol.for("yian.backgroundDetached") as never;

/** Who or what cancelled a background call. */
export type BackgroundCancelWhy = "model" | "host" | "interrupt" | "stop" | "run_end";

const CANCELLED_BY: Readonly<Record<BackgroundCancelWhy, string>> = {
  model: "by the model",
  host: "by the host",
  interrupt: "by an interrupt",
  stop: "as the run stopped",
  run_end: "as the run ended",
};

/** A moved call's abort reason: it was cancelled, as `why` says. */
export class BackgroundCancelled extends Error {
  override name = "BackgroundCancelled";
  readonly [CANCELLED_BRAND] = true as const;
  readonly why: BackgroundCancelWhy;

  constructor(why: BackgroundCancelWhy) {
    super(`the background call was cancelled ${CANCELLED_BY[why]}`);
    this.why = why;
  }
}

/** A moved call's abort reason: it ran for its time limit, `seconds` from its start. */
export class BackgroundTimedOut extends Error {
  override name = "BackgroundTimedOut";
  readonly [TIMED_OUT_BRAND] = true as const;
  readonly seconds: number;

  constructor(seconds: number) {
    super(`the background call was stopped at its time limit of ${seconds} s`);
    this.seconds = seconds;
  }
}

/**
 * A moved call's abort reason: its process let it go, and its handle stays open. A resumable tool
 * whose work runs outside the process may leave that work running.
 */
export class BackgroundDetached extends Error {
  override name = "BackgroundDetached";
  readonly [DETACHED_BRAND] = true as const;

  constructor() {
    super("the background call was detached from its process");
  }
}

/** Whether `value` is a `BackgroundCancelled`, from any copy of yian; never throws. */
export function isBackgroundCancelled(value: unknown): value is BackgroundCancelled {
  return branded(value, CANCELLED_BRAND);
}

/** Whether `value` is a `BackgroundTimedOut`, from any copy of yian; never throws. */
export function isBackgroundTimedOut(value: unknown): value is BackgroundTimedOut {
  return branded(value, TIMED_OUT_BRAND);
}

/** Whether `value` is a `BackgroundDetached`, from any copy of yian; never throws. */
export function isBackgroundDetached(value: unknown): value is BackgroundDetached {
  return branded(value, DETACHED_BRAND);
}
