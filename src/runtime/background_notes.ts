/**
 * The texts of a background call's notes: its end note, and the notes it sends while it runs, each
 * cut to fit the run's recorded limits.
 *
 * Knows about: nodes/base (`AdoptedCall`, `CallEnd`), typesys.
 */

import type { AdoptedCall, CallEnd } from "../nodes/base.ts";
import { eventBytes } from "../typesys/json.ts";
import { codePointCount } from "../typesys/values.ts";

/** The run's recorded limits on a call's notes. */
export interface NoteLimits {
  /** `YIAN_BACKGROUND_NOTE_CHARS`: the most characters of a call's text the agent reads. */
  readonly noteChars: number;
  /** `YIAN_MAX_EVENT_BYTES`: the largest event the run's inboxes take. */
  readonly maxEventBytes: number;
  /** `YIAN_BACKGROUND_MAX_NOTES`: the most notes a call sends while it runs, besides its end note. */
  readonly maxNotes: number;
}

/** The limits that cut a note's text. */
type Cut = Pick<NoteLimits, "noteChars" | "maxEventBytes">;

/**
 * Return the end of a call its owner stopped at its time limit of `seconds`: its note says so, with
 * the limit in its largest whole unit (`30m`).
 */
export function timedOutEnd(seconds: number): CallEnd {
  const [unit, size] = ([["d", 86_400], ["h", 3_600], ["m", 60]] as const).find(([, size]) => seconds % size === 0) ?? ["s", 1];
  const text = `It was stopped at its time limit (${seconds / size}${unit}).`;
  return { outcome: "timed_out", text, result: text };
}

/** A call's end note: the text its agent reads, the message that carries it, and the result to record. */
export interface EndNote {
  readonly text: string;
  /** A user message signed by the call's label, as an `Inbox(Message)` takes it. */
  readonly message: { readonly role: "user"; readonly author: string; readonly parts: readonly [{ type: "text"; text: string }] };
  /** The call's whole result, cut only to fit `YIAN_MAX_EVENT_BYTES`. */
  readonly result: string;
}

/**
 * Return the end note of `call`, which ended as `end` at `limits.now` (the run's clock): a head
 * naming its label, handle, outcome and how long it ran (left out when `now` is `null`, unknown),
 * then the agent's text. The text is cut at
 * `limits.noteChars` characters (code points), then further until the message fits
 * `limits.maxEventBytes`; a head that alone is over it is cut too. The result is cut only to fit
 * `maxEventBytes`. A cut text ends with where it was cut, and a cut of the agent's text says that
 * `background_wait` with the call's handle returns all of it. A lone surrogate in the text or the
 * result is replaced by U+FFFD.
 */
export function endNote(
  call: Pick<AdoptedCall, "label" | "handle" | "startedAt">,
  end: CallEnd,
  limits: Cut & { readonly now: number | null },
): EndNote {
  const after = limits.now === null ? "" : ` after ${Math.max(0, Math.round((limits.now - call.startedAt) / 1000))} s`;
  const head = `${call.label} (handle \`${call.handle}\`) ended${after}: ${end.outcome}.\n\n`;
  const message = (text: string) => ({ role: "user", author: call.label, parts: [{ type: "text", text }] }) as const;
  const text = noteText(head, end.text, limits, message, "; background_wait with its handle returns all of it");
  // A lone surrogate can't be written to the log, so it reads as U+FFFD.
  const result = fitted(end.result.toWellFormed(), Number.POSITIVE_INFINITY, (cut) => eventBytes(cut) <= limits.maxEventBytes);
  return { text, message: message(text), result };
}

/**
 * Return the message of a note `call` sends while it runs, cut as an end note is: a loud one is
 * signed by its label and names its handle; a quiet one is an action of the tool `background`,
 * whose summary is `text` and whose arguments name the call's handle and tool.
 */
export function runningNote(call: Pick<AdoptedCall, "label" | "handle" | "tool">, text: string, quiet: boolean, limits: Cut): object {
  if (!quiet) {
    const message = (said: string) => ({ role: "user", author: call.label, parts: [{ type: "text", text: said }] });
    return message(noteText(`${call.label} (handle \`${call.handle}\`) is still running.\n\n`, text, limits, message));
  }
  const action = (summary: string) => ({
    role: "user",
    author: call.label,
    parts: [{ type: "action", tool: "background", summary, arguments: { handle: call.handle, tool: call.tool } }],
  });
  return action(noteText("", text, limits, action));
}

/**
 * Return `head`, then `said` cut at `limits.noteChars` characters (code points) and further until
 * `message` of the text fits `limits.maxEventBytes`; a head that alone is over it is cut too. A cut
 * text ends with where it was cut, and a cut of `said` with `more`. A lone surrogate in `said` is
 * replaced by U+FFFD.
 */
function noteText(head: string, said: string, limits: Cut, message: (text: string) => unknown, more = ""): string {
  const fits = (text: string) => eventBytes(message(text)) <= limits.maxEventBytes;
  // A lone surrogate can't be written to the log, so it reads as U+FFFD.
  const whole = said.toWellFormed();
  const body = fitted(whole, limits.noteChars, (cut) => fits(head + cut), more);
  return fits(head + body) ? head + body : fitted(head + whole, Number.POSITIVE_INFINITY, fits);
}

/** `text` cut after its first `chars` characters (code points), with a line saying so, then `more`. */
function cutAt(text: string, chars: number, more: string): string {
  let index = 0;
  for (let count = 0; count < chars; count++) index += text.codePointAt(index)! > 0xffff ? 2 : 1;
  return `${text.slice(0, index)}\n… cut at ${chars} characters${more}`;
}

/**
 * Return `text` when it has at most `most` characters and `fits` holds for it; else the longest
 * `cutAt(text, k, more)`, `k` at most `most` and under its length, that fits, or `cutAt(text, 0,
 * more)` when none does.
 */
function fitted(text: string, most: number, fits: (text: string) => boolean, more = ""): string {
  const chars = codePointCount(text);
  if ((chars <= most && fits(text)) || chars === 0) return text;
  // A cut of more characters is never shorter, so the cuts that fit are the first ones.
  let [low, high] = [0, Math.min(most, chars - 1)];
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(cutAt(text, mid, more))) low = mid;
    else high = mid - 1;
  }
  return cutAt(text, low, more);
}
