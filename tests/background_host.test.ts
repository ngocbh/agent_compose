/** Background tool calls as a host sees them: the checks a run makes of them before it starts. */

import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadFlow } from "../src/compose/loader.ts";
import { ScriptedModel } from "../src/llm/testing.ts";
import { advance, runFlow, send } from "../src/run.ts";
import { DEFAULT_PEOPLE, labelOf, labelStem, toolLabelRefusal } from "../src/tools/background.ts";
import { chatLoop, freshLog, slowTool } from "./helpers/background_flows.ts";
import { hostEnv } from "./helpers/mcp_helpers.ts";
import { serving, userText } from "./helpers/run_state_fixtures.ts";

const dir = mkdtempSync(join(tmpdir(), "yian-background-host-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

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
});

test("labels: a stem, a number added, and the default people", () => {
  expect([labelStem("shell 3"), labelStem("build"), labelOf("build", 2), labelOf("shell 3", 9)]).toEqual([
    "shell",
    "build",
    "build 2",
    "shell 3",
  ]);
  const labels = { people: DEFAULT_PEOPLE, reserved: {} };
  expect(toolLabelRefusal("The User", "t", labels)).toContain("reads as `the user`");
  expect(toolLabelRefusal("the user 2", "t", labels)).toContain("reads as `the user`");
  expect(toolLabelRefusal("yian", "t", labels)).toContain("is reserved: nothing is signed yian or office");
  expect(toolLabelRefusal("build", "t", labels)).toBeNull();
});
