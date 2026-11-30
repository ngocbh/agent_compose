/** A tool's background options: their check and the form a run records. */

import { expect, test } from "bun:test";

import { BUILTIN } from "../../src/defaults.ts";
import {
  BackgroundCancelled,
  BackgroundDetached,
  backgroundEnd,
  BackgroundTimedOut,
  checkBackgroundOptions,
  isBackgroundCancelled,
  isBackgroundDetached,
  isBackgroundEnd,
  isBackgroundTimedOut,
  recordedBackground,
} from "../../src/tools/background.ts";
import { tool } from "../../src/tools/function_tools.ts";

test("background options are checked and frozen", () => {
  const checked = checkBackgroundOptions({ wait: 2, maxWait: 30, timeLimit: null, label: "shell" }, "tool 'run'")!;
  expect(checked).toEqual({ wait: 2, maxWait: 30, timeLimit: null, label: "shell", onYield: null });
  expect(Object.isFrozen(checked)).toBe(true);
  expect(checkBackgroundOptions(undefined, "tool 'run'")).toBeNull();
  expect(checkBackgroundOptions({}, "tool 'run'")).toEqual({ label: null, onYield: null });
  expect(() => checkBackgroundOptions({ wait: -1 }, "tool 'run'")).toThrow(RangeError);
  expect(() => checkBackgroundOptions({ wait: 10, maxWait: 5 }, "tool 'run'")).toThrow(
    "tool 'run' background wait 10 is over its maxWait 5",
  );
  expect(() => checkBackgroundOptions({ timeLimit: 0 }, "tool 'run'")).toThrow(RangeError);
  expect(() => checkBackgroundOptions({ timeLimit: 10, maxWait: 30 }, "tool 'run'")).toThrow(
    "tool 'run' background timeLimit 10 is under its maxWait 30",
  );
  expect(() => checkBackgroundOptions({ timeLimit: 3, wait: 5 }, "tool 'run'")).toThrow(
    "tool 'run' background timeLimit 3 is under its wait 5",
  );
  expect(() => checkBackgroundOptions({ onYield: 1 }, "tool 'run'")).toThrow(TypeError);
  expect(() => checkBackgroundOptions({ later: true }, "tool 'run'")).toThrow("unknown background option 'later'");
});

test("the recorded background resolves the settings, and a lower time-limit setting clamps the waits", () => {
  const parameters = { type: "object" } as const;
  const build = tool({ name: "build", description: "", parameters, execute: () => 1, background: { maxWait: 120 } });
  expect(recordedBackground(build, BUILTIN)).toEqual({
    wait_s: 5,
    max_wait_s: 120,
    time_limit_s: 1800,
    label: null,
    on_yield: false,
  });
  expect(recordedBackground(build, { ...BUILTIN, backgroundTimeLimitSeconds: 60 })).toMatchObject({
    wait_s: 5,
    max_wait_s: 60,
    time_limit_s: 60,
  });
  expect(recordedBackground(build, { ...BUILTIN, backgroundTimeLimitSeconds: -1 })).toMatchObject({
    time_limit_s: null,
    max_wait_s: 120,
  });
  const short = tool({ name: "short", description: "", parameters, execute: () => 1, background: { maxWait: 2, timeLimit: null } });
  // `wait_s` is clamped to `max_wait_s` even with no time limit.
  expect(recordedBackground(short, BUILTIN)).toMatchObject({ wait_s: 2, max_wait_s: 2, time_limit_s: null });
  const plain = tool({ name: "plain", description: "", parameters, execute: () => 1 });
  expect(recordedBackground(plain, BUILTIN)).toBeNull();
  const hooked = tool({ name: "hooked", description: "", parameters, execute: () => 1, background: { onYield: () => ({}) } });
  expect(recordedBackground(hooked, BUILTIN)!.on_yield).toBe(true);
});

test("backgroundEnd carries a reply and a note, and the abort reasons say why, across copies", () => {
  const end = backgroundEnd({ reply: "exit 0", note: "exit 0 after 40s" });
  expect([isBackgroundEnd(end), isBackgroundEnd({ reply: "x", note: "y" }), end.reply, end.note]).toEqual([true, false, "exit 0", "exit 0 after 40s"]);
  expect(Object.isFrozen(end)).toBe(true);
  expect(() => backgroundEnd({ reply: "", note: "n" })).toThrow(RangeError);
  expect(() => backgroundEnd({ reply: "r", note: 1 } as never)).toThrow(TypeError);
  expect(new BackgroundCancelled("model").why).toBe("model");
  expect([new BackgroundTimedOut(1800).name, new BackgroundDetached().name]).toEqual(["BackgroundTimedOut", "BackgroundDetached"]);
  expect(new BackgroundTimedOut(1800).seconds).toBe(1800);
  expect(isBackgroundDetached(Object.assign(new Error("x"), { [Symbol.for("yian.backgroundDetached")]: true }))).toBe(true);
  // Each reason is told apart from the others, and from a plain error.
  const reasons = [new BackgroundCancelled("run_end"), new BackgroundTimedOut(5), new BackgroundDetached(), new Error("x"), null];
  expect(reasons.map((reason) => [isBackgroundCancelled(reason), isBackgroundTimedOut(reason), isBackgroundDetached(reason)])).toEqual([
    [true, false, false],
    [false, true, false],
    [false, false, true],
    [false, false, false],
    [false, false, false],
  ]);
  expect(reasons.slice(0, 3).every((reason) => reason instanceof Error)).toBe(true);
});

test("the root entry exports the background tool API", async () => {
  const root = await import("../../src/index.ts");
  const values = [root.backgroundEnd, root.isBackgroundEnd, root.BackgroundCancelled, root.BackgroundTimedOut, root.BackgroundDetached];
  expect(values.map((value) => typeof value)).toEqual(["function", "function", "function", "function", "function"]);
  const readers = [root.isBackgroundCancelled, root.isBackgroundTimedOut, root.isBackgroundDetached];
  expect(readers.map((reader) => reader(new root.BackgroundCancelled("model")))).toEqual([true, false, false]);
  expect(root.isBackgroundEnd(root.backgroundEnd({ reply: "r", note: "n" }))).toBe(true);
});
