/** The texts of a background call's notes, cut to fit the run's limits. */

import { expect, test } from "bun:test";

import { endNote } from "../../src/runtime/background_notes.ts";
import { canonicalTyped } from "../../src/runtime/log.ts";
import { eventBytes } from "../../src/typesys/json.ts";
import { builtinType } from "../../src/typesys/types.ts";
import { fromHost } from "../../src/typesys/values.ts";

/** A call's handle. */
const H = "r/chat/1/0";

/** The run-log bytes of `message` as an event to an `Inbox(Message)`, as a send sizes it. */
function eventSize(message: unknown): number {
  const [wire] = canonicalTyped(fromHost(message, "the event"), builtinType("Message")!);
  return eventBytes(wire.value);
}

test("the end note names its label, handle, outcome and time, and is cut to fit both limits", () => {
  const call = { label: "build 1", handle: H, startedAt: 0 };
  const limits = { now: 40_000, noteChars: 16_000, maxEventBytes: 1024 * 1024 };
  const ok = endNote(call, { outcome: "done", text: "ok", result: "ok" }, limits);
  expect(ok.text).toBe(`build 1 (handle \`${H}\`) ended after 40 s: done.\n\nok`);
  expect(ok.message).toEqual({ role: "user", author: "build 1", parts: [{ type: "text", text: ok.text }] });
  expect(endNote(call, { outcome: "failed", text: "boom", result: "boom" }, limits).text).toContain("ended after 40 s: failed.\n\nboom");
  // Cut at the note's characters, which a surrogate pair counts as one; the result stays whole.
  const cut = endNote(call, { outcome: "done", text: "x".repeat(20), result: "x".repeat(20) }, { ...limits, noteChars: 10 });
  // The cut points to background_wait, which returns the whole result.
  expect(cut.text.endsWith("\n\nxxxxxxxxxx\n… cut at 10 characters; background_wait with its handle returns all of it")).toBe(true);
  expect(cut.result).toBe("x".repeat(20));
  const faces = endNote(call, { outcome: "done", text: "😀".repeat(20), result: "😀" }, { ...limits, noteChars: 10 });
  expect(faces.text.endsWith(`\n\n${"😀".repeat(10)}\n… cut at 10 characters; background_wait with its handle returns all of it`)).toBe(true);
  // Cut further until the message fits the run's events, as long as fits; the result too.
  const wide = endNote(call, { outcome: "done", text: "é".repeat(5000), result: "é".repeat(5000) }, { ...limits, maxEventBytes: 2_000 });
  expect(eventSize(wide.message)).toBeLessThanOrEqual(2_000);
  const kept = Number(/… cut at (\d+) characters; background_wait with its handle returns all of it$/.exec(wide.text)![1]);
  const head = wide.text.slice(0, wide.text.indexOf("é"));
  const cutAfter = (chars: number) => `${head}${"é".repeat(chars)}\n… cut at ${chars} characters; background_wait with its handle returns all of it`;
  expect(wide.text).toBe(cutAfter(kept));
  expect(eventSize({ ...wide.message, parts: [{ type: "text", text: cutAfter(kept + 1) }] })).toBeGreaterThan(2_000);
  expect(wide.result.length).toBeLessThan(5000);
  expect(eventBytes(wide.result)).toBeLessThanOrEqual(2_000);
  expect(wide.result.endsWith(" characters")).toBe(true);
  // A head over the limit is cut too.
  const tight = endNote(call, { outcome: "done", text: "ok", result: "ok" }, { ...limits, maxEventBytes: 120 });
  expect(eventSize(tight.message)).toBeLessThanOrEqual(120);
  expect(tight.text).toMatch(/^build 1 \(handle .*\n… cut at \d+ characters$/s);
});

test("a lone surrogate in a call's text or result is made U+FFFD, so the note can be written", () => {
  const call = { label: "build 1", handle: H, startedAt: 0 };
  const note = endNote(call, { outcome: "done", text: "a\ud800b", result: "c\udc00" }, { noteChars: 16_000, maxEventBytes: 1024 * 1024, now: 0 });
  expect(note.text.endsWith("\n\na�b")).toBe(true);
  expect(note.result).toBe("c�");
  expect(eventSize(note.message)).toBeGreaterThan(0);
});
