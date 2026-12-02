/** Flow templates on the command line: `yian run` and `yian check` refuse one, naming its holes, and `yian run` runs a filling. */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";

import { EventEmitter } from "node:events";

import { runOrChat, type RunOrChatOptions } from "../../src/cli/inbox_chat.ts";
import { main } from "../../src/cli/index.ts";
import { defaultIdentity, defaultLocation, projectFolder } from "../../src/cli/memory_bind.ts";
import type { CliIo, Writer } from "../../src/cli/utils.ts";
import { FLOW_TEMPLATE } from "../../src/index.ts";
import { virtualScheduler } from "../../src/platform.ts";
import { NO_ENV } from "../helpers/run_state_fixtures.ts";
import { ENTER, FakeInput, FakeOutput } from "./terminal_both_runtimes.ts";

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

/** Run `greet.yaml` (written fresh) quietly with `args`, each run to its own log, under `env`. */
async function runWith(env: Record<string, string>, ...args: string[]) {
  writeFileSync(join(tmp, "greet.yaml"), GREET);
  const { io, stdout, stderr } = testIo(env);
  const code = await main(["run", join(tmp, "greet.yaml"), "-q", "-w", "0", "--log", join(tmp, `r${Math.random()}.jsonl`), ...args], io);
  return { code, stdout: stdout(), stderr: stderr() };
}

/** `runWith` under no extra env. */
const run = (...args: string[]) => runWith({}, ...args);

/** The rule a `--fill-id` breaks, after its value. */
const NOT_PLAIN = "isn't a plain id: letters, digits, '.', '_' and '-', starting with a letter or digit, at most 100 characters";

describe("the fill flags", () => {
  test.each([
    [["--fill", "who"], "Invalid value: --fill must be k=v (got 'who')"],
    [["--fill", "who=A", "--fill", "who=B"], "Invalid value: --fill gives 'who' twice"],
    [["--fill-id", "acme"], "Invalid value: --fill-id names a filled flow; give --fill or --fill-file too"],
    [["--fill", "who=A", "--fill-id", "acme cli"], `Invalid value for --fill-id: 'acme cli' ${NOT_PLAIN}`],
    [["--fill", "who=A", "--fill-id", "x".repeat(101)], `Invalid value for --fill-id: '${"x".repeat(101)}' ${NOT_PLAIN}`],
  ])("%j is a usage error at its flag, never a stack trace", async (args, message) => {
    const { code, stderr } = await run(...args);
    expect(code).toBe(2);
    expect(stderr).toContain(message);
    expect(stderr).not.toContain("    at ");
  });

  test.each([[[]], [["--fill-id", "acme"]], [["--fill", "who=A"]]])(
    "a --fill-file that fills nothing (comments only) is a usage error at its flag, with %j too",
    async (more) => {
      writeFileSync(join(tmp, "none.yaml"), "# no fills yet\n");
      const { code, stderr } = await run("--fill-file", join(tmp, "none.yaml"), ...more);
      expect(code).toBe(2);
      expect(stderr).toContain(`Invalid value for --fill-file: '${join(tmp, "none.yaml")}' fills no hole; give at least one fill`);
      expect(stderr).not.toContain("    at ");
    },
  );

  test("a --fill-file that is no regular file is a usage error, read without waiting on it", async () => {
    execFileSync("mkfifo", [join(tmp, "fifo")]);
    for (const path of [join(tmp, "fifo"), "/dev/zero"]) {
      const { code, stderr } = await run("--fill-file", path);
      expect(code).toBe(2);
      expect(stderr).toContain(`Invalid value for --fill-file: '${path}' is not a regular file`);
    }
  });
});

describe("yian run with fills", () => {
  const ok = async (...args: string[]) => {
    const { code, stdout, stderr } = await run("--json", ...args);
    expect(code, stderr).toBe(0);
    return JSON.parse(stdout).output;
  };

  test("--fill k=v is text, taken as given", async () => {
    expect(await ok("--fill", "who=Ada ($5, ${x})")).toBe("Hello Ada ($5, ${x})");
  });

  test("--fill-file is YAML typed in", async () => {
    writeFileSync(join(tmp, "acme.yaml"), "who: Acme\n");
    expect(await ok("--fill-file", join(tmp, "acme.yaml"))).toBe("Hello Acme");
  });

  test("a --fill-file that isn't UTF-8 is a usage error", async () => {
    writeFileSync(join(tmp, "bad.yaml"), new Uint8Array([0xff, 0xfe, 0x00]));
    const { code, stderr } = await run("--fill-file", join(tmp, "bad.yaml"));
    expect(code).toBe(2);
    expect(stderr).toContain(`Invalid value for --fill-file: '${join(tmp, "bad.yaml")}' is not UTF-8 text`);
  });

  test("a --fill-file over YIAN_MAX_INCLUDE_BYTES is a usage error at its flag, never a stack trace", async () => {
    writeFileSync(join(tmp, "big.yaml"), `who: ${"x".repeat(40)}\n`);
    const { code, stderr } = await runWith({ YIAN_MAX_INCLUDE_BYTES: "16" }, "--fill-file", join(tmp, "big.yaml"));
    expect(code).toBe(2);
    expect(stderr).toContain(`Invalid value for --fill-file: '${join(tmp, "big.yaml")}' is larger than 16 bytes (YIAN_MAX_INCLUDE_BYTES)`);
    expect(stderr).not.toContain("    at ");
  });

  test("a --fill-file that names a hole twice fails at the second, never last-wins", async () => {
    writeFileSync(join(tmp, "dup.yaml"), "who: A\nwho: B\n");
    const { code, stderr } = await run("--fill-file", join(tmp, "dup.yaml"));
    expect(code).toBe(1);
    expect(stderr).toContain("duplicate key 'who' (first at line 1)");
  });

  test("--fill values past YIAN_MAX_INCLUDE_BYTES are a load error, rendered, never a stack trace", async () => {
    const { code, stderr } = await runWith({ YIAN_MAX_INCLUDE_BYTES: "40" }, "--fill", `who=${"x".repeat(60)}`);
    expect(code).toBe(1);
    expect(stderr).toContain("the host layer's fills are larger than 40 bytes (YIAN_MAX_INCLUDE_BYTES)");
    expect(stderr).not.toContain("    at ");
  });
});

describe("resuming a filled run", () => {
  test("--resume refuses --fill and --fill-file, and checks --fill-id against the run's id", async () => {
    writeFileSync(join(tmp, "greet.yaml"), GREET);
    writeFileSync(join(tmp, "acme.yaml"), "who: Acme\n");
    const log = join(tmp, "filled.jsonl");
    const first = testIo();
    expect(await main(["run", join(tmp, "greet.yaml"), "-w", "0", "--log", log, "--fill", "who=A", "--fill-id", "acme_cli"], first.io)).toBe(0);

    const refused = testIo();
    expect(await main(["run", "--resume", log, "--fill", "who=B", "--fill-file", join(tmp, "acme.yaml")], refused.io)).toBe(2);
    expect(refused.stderr()).toContain("Invalid value: --resume cannot be combined with --fill, --fill-file");

    const other = testIo();
    expect(await main(["run", "--resume", log, "--fill-id", "other"], other.io)).toBe(1);
    expect(other.stderr()).toContain("resume failed: --fill-id other doesn't match this run's flow id acme_cli; leave out --fill-id");

    const same = testIo();
    expect(await main(["run", "--resume", log, "--fill-id", "acme_cli"], same.io), same.stderr()).toBe(0);
    expect(same.stdout()).toContain("Hello A");
  });
});

test("--fill-id names the default memory folder", async () => {
  const path = join(tmp, "notes.yaml");
  writeFileSync(path, 'id: notes\nname: notes\ninput:\n  notes: !FileMemory\nnodes:\n  v: !str "{{who}}"\noutput: ${v.output}\n');
  const { io, stderr } = testIo();
  expect(await main(["run", path, "-w", "0", "--log", join(tmp, "m.jsonl"), "--fill", "who=A", "--fill-id", "acme_cli"], io), stderr()).toBe(0);
  const location = defaultLocation(join(tmp, "home"), defaultIdentity(projectFolder(path), "acme_cli", "notes", false), "FileMemory");
  expect(existsSync(location), stderr()).toBe(true);
});

test("yian memory erase lists a --fill run among the runs that used the memory", async () => {
  const path = join(tmp, "notes.yaml");
  writeFileSync(
    path,
    "id: notes\nname: notes\ninput:\n  notes: !FileMemory\nnodes:\n  add:\n    kind: call\n    call: {notes: append}\n" +
      '    input: {path: MEMORY.md, text: "{{line}}"}\noutput: ${add.output.path}\n',
  );
  mkdirSync(join(tmp, "home"));
  const run = testIo();
  expect(await main(["run", path, "-w", "0", "--quiet", "--fill", "line=my PIN 4321"], run.io), run.stderr()).toBe(0);
  const location = defaultLocation(join(tmp, "home"), defaultIdentity(projectFolder(path), "notes", "notes", false), "FileMemory");
  const erase = testIo();
  expect(await main(["memory", "erase", "--at", location, "MEMORY.md", "--yes", "--json"], erase.io), erase.stderr()).toBe(0);
  expect(JSON.parse(erase.stdout()).runs).toEqual([expect.objectContaining({ status: "succeeded" })]);
});

describe("yian run's chat with fills", () => {
  /** A chat flow template: each turn replies `{{greeting}}: ` and the lines it took. */
  const CHAT =
    "id: echo_chat\nname: echo_chat\ninput:\n  messages: !Inbox(str)\ndefs:\n  turn:\n    input:\n      said: !list(str)\n" +
    "      closed: !bool\n      messages: !Inbox(str)\n    nodes:\n      heard:\n        kind: call\n        call: take\n" +
    "        input:\n          from: ${input.messages}\n          take: all\n      prefix: !str \"{{greeting}}\"\n" +
    "      reply:\n        kind: code\n        input:\n          events: ${heard.output.events}\n          prefix: ${prefix.output}\n" +
    '        output: !str\n        code: |\n          return inputs["prefix"] + ": " + inputs["events"].join(" | ");\n' +
    "    output:\n      said: ${input.said + heard.output.events}\n      closed: ${heard.output.closed}\n" +
    "nodes:\n  chat:\n    kind: loop\n    call: turn\n    input:\n      said: []\n      closed: false\n" +
    "      messages: ${input.messages}\n    while: not closed\noutput: ${chat.output.said}\n";
  const BYE = `hi${ENTER}/exit${ENTER}`;
  const signals = new EventEmitter();
  let stdin: FakeInput | undefined;
  afterEach(() => {
    stdin?.end();
    signals.removeAllListeners();
  });

  /** Run `yian run`'s chat (`runOrChat`) on `flow` with `options`, typing `typed`, at a terminal when `tty`. */
  async function chat(flow: string | undefined, options: Partial<RunOrChatOptions>, typed = BYE, tty = true) {
    stdin = new FakeInput({ tty });
    const out = sink();
    const err = sink();
    const io: CliIo = {
      stdout: { ...out.out, isTTY: false },
      stderr: { ...err.out, isTTY: false },
      stdin,
      stderrStream: new FakeOutput({ tty }),
      env: (name) => (name === "HOME" ? join(tmp, "home") : NO_ENV(name)),
    };
    stdin.write(typed);
    const base = { inputValues: [], quiet: true, verbose: false, engineTrace: false, mcpConfig: [], memory: [], json: false };
    const scheduler = virtualScheduler(Date.parse("2026-01-01T00:00:00Z"));
    const code = await runOrChat(flow, { ...base, ...options }, io, { scheduler, signals });
    return { code, stdout: out.text(), stderr: err.text() };
  }

  test("a fresh chat loads with --fill and --fill-file", async () => {
    writeFileSync(join(tmp, "chat.yaml"), CHAT);
    writeFileSync(join(tmp, "f.yaml"), "greeting: Hey\n");
    const filled = await chat(join(tmp, "chat.yaml"), { log: join(tmp, "a.jsonl"), fill: ["greeting=Yo $5 ${x}"], fillId: "acme_chat" });
    expect(filled.code, filled.stderr).toBe(0);
    expect(filled.stdout).toContain("Yo $5 ${x}: hi");
    const fromFile = await chat(join(tmp, "chat.yaml"), { log: join(tmp, "b.jsonl"), fillFile: join(tmp, "f.yaml") });
    expect(fromFile.code, fromFile.stderr).toBe(0);
    expect(fromFile.stdout).toContain("Hey: hi");
  }, 20_000);

  test("a chat's resume checks --fill-id, and the fill flags go to yian run, which refuses them", async () => {
    writeFileSync(join(tmp, "chat.yaml"), CHAT);
    const log = join(tmp, "w.jsonl");
    // Off a terminal the run waits on its inbox, so the log holds a chat a resume goes on with.
    await chat(join(tmp, "chat.yaml"), { log, fill: ["greeting=Yo"], fillId: "acme_chat" }, "", false);
    const other = await chat(undefined, { resume: log, fillId: "other" });
    expect(other.code).toBe(1);
    expect(other.stderr).toContain("chat failed: --fill-id other doesn't match this run's flow id acme_chat; leave out --fill-id");
    await expect(chat(undefined, { resume: log, fill: ["greeting=B"] })).rejects.toThrow(
      "Invalid value: --resume cannot be combined with --fill",
    );
    const same = await chat(undefined, { resume: log, fillId: "acme_chat" });
    expect(same.code, same.stderr).toBe(0);
    expect(same.stdout).toContain("Yo: hi");
  }, 30_000);
});
