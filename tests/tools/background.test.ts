/** A tool's background options: their check and the form a run records. */

import { expect, test } from "bun:test";

import { checkBackgroundOptions } from "../../src/tools/background.ts";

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
