/**
 * Every example on the docs site is checked against the code: each YAML block loads with the real
 * loader (or fails to with the error its page shows, or is only parsed, as its `check=` says),
 * each `check=runnable` block runs on a scripted model and prints the output its page shows, and
 * each `yian` line in an sh or console block is one the CLI's command table takes. `docs/STYLE.md`
 * says how writers mark blocks.
 */

import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { parseDocument } from "yaml";

import { loadConfined } from "../../src/cli/confined_load.ts";
import { parseKv } from "../../src/cli/startup.ts";
import type { ComposedFlow } from "../../src/compose/build/pipeline.ts";
import { LoadError } from "../../src/compose/helpers/errors.ts";
import { loadFlow } from "../../src/compose/loader.ts";
import { FLOW_TEMPLATE } from "../../src/compose/template.ts";
import { ScriptedModel } from "../../src/llm/testing.ts";
import { runFlow } from "../../src/run.ts";
import { type Value, writeAsText } from "../../src/typesys/values.ts";
import { NO_ENV, serving, textReply } from "../helpers/run_state_fixtures.ts";
import {
  type Block,
  checkOf,
  cliProblem,
  parseYian,
  readBlocks,
  readCommands,
  readDocs,
  readInvocations,
  writePageFiles,
} from "./doc_blocks.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const DOCS = join(ROOT, "docs", "src", "content", "docs");
const EXAMPLES = join(ROOT, "examples");
const PAGE_BLOCKS = readDocs(DOCS);
// The root README is the npm page, so its examples are checked like a page's.
const README_BLOCKS = readBlocks(readFileSync(join(ROOT, "README.md"), "utf8"), "README.md");
const BLOCKS = [...PAGE_BLOCKS, ...README_BLOCKS];
// A `source=` block shows a file of examples/ whole.
const SOURCE = /^examples\/[\w.-]+\.yaml$/;
const YAML_BLOCKS = BLOCKS.filter((block) => block.lang === "yaml");
// Commands go in sh blocks, or console blocks when they show output; never in these.
const OTHER_SHELLS = new Set(["bash", "shell", "zsh"]);
// A shell line that runs the CLI, directly or through npx or bunx.
const STRAY = /^\s*(?:\$\s+)?(?:yian\b|(?:npx|bunx)\s+(?:-\S+\s+)*@ngocbh\/yian\b)/;
// Any provider and model: the scripted model answers whichever the flow asks for.
const LLM_CONFIG = { provider: "anthropic", model: "claude-test" };

// Each page's titled blocks are files in their own folder, so a `uses:` ref finds another
// titled block of its page before a flow of examples/, and an `!include` finds a titled prompt.
const PAGES_DIR = mkdtempSync(join(tmpdir(), "yian-docs-"));
afterAll(() => rmSync(PAGES_DIR, { recursive: true, force: true }));
const PAGE_FILES = new Map(
  [...Map.groupBy(BLOCKS, (block) => block.file)].flatMap(([file, blocks]) => [
    ...writePageFiles(blocks, join(PAGES_DIR, file)),
  ]),
);

const where = (block: Block) => `${block.file}:${block.line}`;

/** The CLI lines of `blocks`' sh and console blocks, each with a `<file>:<line> <command>` label. */
const yianLines = (blocks: readonly Block[]) =>
  blocks
    .filter((block) => block.lang === "sh" || block.lang === "console")
    .flatMap((block) =>
      readInvocations(block).map(({ line, argv }) => [`${block.file}:${line} ${argv.join(" ")}`, argv] as const),
    );

const YIAN_LINES = yianLines(BLOCKS);

// Counted apart, so the README's examples can't stand in for the pages' or hide an empty set.
test("the pages have YAML examples and yian lines", () => {
  expect(PAGE_BLOCKS.filter((block) => block.lang === "yaml").length).toBeGreaterThan(0);
  expect(yianLines(PAGE_BLOCKS).length).toBeGreaterThan(0);
});

test("the README has a YAML example and yian lines", () => {
  expect(README_BLOCKS.filter((block) => block.lang === "yaml").length).toBeGreaterThan(0);
  expect(yianLines(README_BLOCKS).length).toBeGreaterThan(0);
});

test("the Examples page shows every flow in examples/", () => {
  const shown = YAML_BLOCKS.filter((block) => block.file === "examples.md")
    .flatMap((block) => block.meta["source"] ?? [])
    .sort();
  const flows = readdirSync(EXAMPLES)
    .filter((name) => name.endsWith(".yaml"))
    .map((name) => `examples/${name}`)
    .sort();
  expect(shown).toEqual(flows);
});

test("YAML blocks are tagged yaml, not yml", () => {
  expect(BLOCKS.filter((block) => block.lang === "yml").map(where)).toEqual([]);
});

test.each(YAML_BLOCKS.map((block) => [where(block), block] as const))("%s", async (label, block) => {
  const source = block.meta["source"];
  if (source !== undefined) {
    if (!SOURCE.test(source)) throw new Error(`${label}: source=${source} is not examples/<name>.yaml`);
    expect(block.text).toBe(readFileSync(join(ROOT, source), "utf8"));
  }
  const check = checkOf(block);
  if (check === "fragment") {
    expect(parseDocument(block.text).errors.map(String)).toEqual([]);
    return;
  }
  const path = PAGE_FILES.get(block);
  const searchPaths = path === undefined ? [EXAMPLES] : [dirname(path), EXAMPLES];
  const load = () => loadFlow(block.text, { sourceLabel: label, searchPaths });
  if (check === "fails") {
    await expectShownError(block, load);
    return;
  }
  if (check === "template") {
    // Compared by code: the message starts with the block's location, which moves with every edit above it.
    const error = await load().catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(LoadError);
    expect((error as LoadError).diagnostic.code).toBe(FLOW_TEMPLATE);
    return;
  }
  const flow = await load();
  if (check === "runnable") await expectShownOutput(block, flow);
});

/**
 * Expect `load` to fail with a `LoadError` whose message ends with the line the `text` block after
 * `block` shows, so a typo in the example can't pass as the error the page explains.
 */
async function expectShownError(block: Block, load: () => Promise<ComposedFlow>): Promise<void> {
  const next = BLOCKS[BLOCKS.indexOf(block) + 1];
  if (next?.file !== block.file || next.lang !== "text") {
    throw new Error(`${where(block)}: a fails block is followed by a text block holding its error`);
  }
  const error = await load().catch((thrown: unknown) => thrown);
  expect(error).toBeInstanceOf(LoadError);
  // The page's text is what's expected; the loader's last message line is what's received.
  expect((error as LoadError).message.trimEnd().split("\n").at(-1)).toBe(next.text.trimEnd());
}

/**
 * Run `flow` the way the console block after `block` shows (`$ yian run <title> --input k=v ...`),
 * the model answering with the block's `replies` note, and expect the output the page shows.
 */
async function expectShownOutput(block: Block, flow: ComposedFlow): Promise<void> {
  const next = BLOCKS[BLOCKS.indexOf(block) + 1];
  if (next?.file !== block.file || next.lang !== "console") {
    throw new Error(`${where(block)}: a runnable block is followed by a console block`);
  }
  const [shown] = readCommands(next);
  const command = shown && parseYian(shown.argv);
  if (!command || command.key !== "run") throw new Error(`${where(next)}: starts with a $ yian run line`);
  expect(command.parsed.args["flow"]).toBe(block.meta["title"]);
  const replies = (block.note?.["replies"] ?? []) as string[];
  const model = new ScriptedModel(replies.map(textReply));
  const inputs = parseKv(command.parsed.options["input"] as string[]);
  const result = await runFlow(flow, inputs, { env: NO_ENV, numWorkers: 0, models: serving(model), llmConfig: LLM_CONFIG });
  expect(result.failure).toBeNull();
  // The page's text is what's expected; the run's output is what's received.
  expect(writeAsText(result.output as Value)).toBe(shown!.output);
  expect(model.requests).toHaveLength(replies.length);
}

test.each(YIAN_LINES)("%s", (_label, argv) => {
  expect(cliProblem(argv)).toBeNull();
});

test("yian lines are in sh or console blocks", () => {
  const stray = BLOCKS.filter((block) => OTHER_SHELLS.has(block.lang)).flatMap((block) =>
    block.text
      .split("\n")
      .filter((line) => STRAY.test(line))
      .map((line) => `${where(block)}: ${line}`),
  );
  expect(stray).toEqual([]);
});

// The copy button copies a `$ ` prompt too, so a command shown without output has none.
test("a console block shows a command's output, and an sh block has no $ prompt", () => {
  const silent = BLOCKS.filter(
    (block) => block.lang === "console" && readCommands(block).every((command) => command.output === ""),
  );
  const prompted = BLOCKS.filter(
    (block) => block.lang === "sh" && block.text.split("\n").some((line) => line.startsWith("$ ")),
  );
  expect([...silent, ...prompted].map(where)).toEqual([]);
});

// control-flow.md says a `../` ref loads under `yian check --root` when the root holds its file.
test("control-flow.md's uses: example loads confined to its page folder, but not to app/", async () => {
  const report = [...PAGE_FILES].find(([block]) => block.file === "control-flow.md" && block.meta["title"] === "app/report.yaml");
  if (report === undefined) throw new Error("control-flow.md has no app/report.yaml block");
  const [, path] = report;
  const page = realpathSync(join(PAGES_DIR, "control-flow.md"));
  expect((await loadConfined(page, path, new Set(), NO_ENV)).name).toBe("report");
  const error = await loadConfined(join(page, "app"), path, new Set(), NO_ENV).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(LoadError);
  expect((error as LoadError).diagnostic.message).toContain("../common/clean.yaml is outside the root");
});
