/** Flow templates on the command line: `yian run` and `yian check` refuse one, naming its holes, and `yian run` runs a filling. */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";

import { main } from "../../src/cli/index.ts";
import type { CliIo, Writer } from "../../src/cli/utils.ts";
import { FLOW_TEMPLATE } from "../../src/index.ts";
import { NO_ENV } from "../helpers/run_state_fixtures.ts";

let tmp: string;
beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "yian-templates-cli-")));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

/** A `Writer` that keeps what it is given. */
function sink() {
  const chunks: string[] = [];
  const out: Writer = { write: async (text) => void chunks.push(text) };
  return { out, text: () => chunks.join("") };
}

/** A `CliIo` over `env` whose streams are collected, with HOME in the temp folder. */
function testIo(env: Record<string, string> = {}) {
  const out = sink();
  const err = sink();
  const io: CliIo = {
    stdout: out.out,
    stderr: err.out,
    stdin: new PassThrough(),
    stderrStream: new PassThrough(),
    env: (name) => (Object.hasOwn(env, name) ? env[name] : name === "HOME" ? join(tmp, "home") : NO_ENV(name)),
  };
  return { io, stdout: out.text, stderr: err.text };
}

/** A flow template with no agent, so a run needs no model. */
const GREET = 'id: greet\nname: greet\nnodes:\n  msg: !str "Hello {{who}}"\noutput: ${msg.output}\n';

test("yian run refuses a flow template, naming its holes", async () => {
  writeFileSync(join(tmp, "greet.yaml"), GREET);
  const { io, stderr } = testIo();
  expect(await main(["run", join(tmp, "greet.yaml"), "-w", "0", "--log", join(tmp, "run.jsonl")], io)).toBe(1);
  expect(stderr()).toContain("greet.yaml is a flow template; fill who");
  expect(FLOW_TEMPLATE).toBe("compose.flow_template");
});

test("yian check refuses a flow template, naming its holes, with the code hosts tell it by", async () => {
  writeFileSync(join(tmp, "greet.yaml"), GREET);
  const plain = testIo();
  expect(await main(["check", join(tmp, "greet.yaml")], plain.io)).toBe(1);
  expect(plain.stderr() + plain.stdout()).toContain("greet.yaml is a flow template; fill who");
  const json = testIo();
  expect(await main(["check", "--json", join(tmp, "greet.yaml")], json.io)).toBe(1);
  const [diagnostic] = JSON.parse(json.stdout()).flows[0].diagnostics;
  expect([diagnostic.code, diagnostic.message]).toEqual([FLOW_TEMPLATE, "greet.yaml is a flow template; fill who"]);
});

test("yian check --json reports a bad {{ holding a lone surrogate as a clean diagnostic", async () => {
  // `\ud83d` in double quotes decodes to a lone surrogate, which the message shows escaped.
  writeFileSync(join(tmp, "s.yaml"), 'id: s\nname: s\nnodes:\n  v: !str "{{\\ud83d}}"\noutput: ${v.output}\n');
  const { io, stdout } = testIo();
  expect(await main(["check", "--json", join(tmp, "s.yaml")], io)).toBe(1);
  const [diagnostic] = JSON.parse(stdout()).flows[0].diagnostics;
  expect(diagnostic.code).toBe("compose.load");
  expect(diagnostic.message).toStartWith("'{{\\ud83d}}' is not a hole");
});

test("yian run runs a filling that fills every hole, and its log records the chain", async () => {
  writeFileSync(join(tmp, "greet.yaml"), GREET);
  writeFileSync(join(tmp, "ada.yaml"), "id: ada\ntemplate: ./greet\nfill: {who: Ada}\n");
  const { io, stdout, stderr } = testIo();
  const code = await main(["run", join(tmp, "ada.yaml"), "-w", "0", "--log", join(tmp, "run.jsonl")], io);
  expect(code).toBe(0);
  // The filling names no flow, so the run takes the flow template's name.
  expect(stderr()).toContain("Running flow: greet");
  expect(stdout()).toContain("Hello Ada");
  const started = JSON.parse(readFileSync(join(tmp, "run.jsonl"), "utf8").split("\n")[0]!);
  expect(started.payload.flow.files["ada.yaml"].refs).toEqual({ "template:./greet": "greet.yaml" });
});
