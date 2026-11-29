/** A tool's background options: their check and the form a run records. */

import { expect, test } from "bun:test";

import { BUILTIN } from "../../src/defaults.ts";
import { checkBackgroundOptions, recordedBackground } from "../../src/tools/background.ts";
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
