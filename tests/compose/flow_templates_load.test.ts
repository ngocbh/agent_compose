/** A flow template never loads as a flow: `loadFlow` and an import refuse it, naming every open hole. */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadFlow } from "../../src/compose/loader.ts";
import { FLOW_TEMPLATE } from "../../src/compose/template.ts";
import { loadErrorAsync } from "../helpers/declarations.ts";
import { TRIAGE } from "../helpers/fillings_example.ts";
import { NO_ENV } from "../helpers/run_state_fixtures.ts";

let tmp: string;
beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "yian-templates-")));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

test("a flow template doesn't load, and the error names every open hole", async () => {
  const error = await loadErrorAsync(loadFlow(TRIAGE, { sourceLabel: "triage.yaml", env: NO_ENV }));
  expect(error.diagnostic.code).toBe(FLOW_TEMPLATE);
  expect(error.message).toBe("triage.yaml is a flow template; fill company, llm, tools");
  const frame = error.diagnostic.frames[0]!;
  expect([frame.label, frame.range.startLine, frame.range.startCol]).toEqual(["triage.yaml", 9, 17]);
});

test("an import of a flow template says to import a filling of it", async () => {
  writeFileSync(join(tmp, "triage.yaml"), TRIAGE);
  const parent = "id: p\nname: p\nuses:\n  t: ./triage\nnodes:\n  a: {kind: call, call: t, input: {issue: x}}\noutput: ${a.output}\n";
  const error = await loadErrorAsync(loadFlow(parent, { searchPaths: [tmp], sourceLabel: "p.yaml", env: NO_ENV }));
  expect(error.diagnostic.code).toBe(FLOW_TEMPLATE);
  expect(error.message).toBe("triage.yaml is a flow template; fill company, llm, tools; import a filling of it");
});

test("an import of a flow template through another import says so once", async () => {
  writeFileSync(join(tmp, "triage.yaml"), TRIAGE);
  const call = (ref: string) => `id: p\nname: p\nuses:\n  t: ${ref}\nnodes:\n  a: {kind: call, call: t, input: {issue: x}}\noutput: \${a.output}\n`;
  writeFileSync(join(tmp, "middle.yaml"), call("./triage").replace("id: p\nname: p", "id: m\nname: m\ninput:\n  issue: !str"));
  const error = await loadErrorAsync(loadFlow(call("./middle"), { searchPaths: [tmp], sourceLabel: "p.yaml", env: NO_ENV }));
  expect(error.message).toBe("triage.yaml is a flow template; fill company, llm, tools; import a filling of it");
  expect(error.diagnostic.frames.map((frame) => frame.label)).toEqual(["p.yaml", "middle.yaml", "triage.yaml"]);
});
