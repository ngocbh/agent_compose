/** `inspectTemplate` reads a flow template's chain without compiling it: its layers, id, inputs, holes and who filled each, and the filled top level. */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { inspectTemplate, liveTop, type LoadOptions } from "../../src/compose/loader.ts";
import { inspectTemplate as publicInspect, loadFlow, type TemplateReport } from "../../src/index.ts";
import { loadErrorAsync } from "../helpers/declarations.ts";
import { ACME, EXAMPLE, writeTree } from "../helpers/fillings_example.ts";
import { NO_ENV } from "../helpers/run_state_fixtures.ts";

let tmp: string;
beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "yian-inspect-")));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

/** A flow template with no agent, its one hole `who`. */
const GREET = 'id: greet\nname: greet\nnodes:\n  v: !str "Hello {{who}}"\noutput: ${v.output}\n';

/** The `template:` ref `./<name>`, as `readFilling` reads one. */
const refTo = (name: string) => ({ written: `./${name}`, path: `./${name}`, version: null, range: null });

/** A chain reader's `fail`: the message as a plain error. */
const fail = (message: string) => new Error(message) as never;

describe("liveTop", () => {
  test("a flow is its own top layer, read from its folder", async () => {
    const { root, top } = await liveTop(GREET, { searchPaths: [tmp], sourceLabel: "greet.yaml", env: NO_ENV });
    expect([top === root, top.label, top.dir, top.host === true]).toEqual([true, "greet.yaml", tmp, false]);
  });

  test("a host's fills put the host layer on top, its template: naming the text given", async () => {
    const { root, top, reader } = await liveTop(GREET, { searchPaths: [tmp], sourceLabel: "greet.yaml", env: NO_ENV, fill: { who: "A" } });
    expect([top.label, top.host, top.text]).toEqual(["<fill>", true, 'template: ./greet\nverbatim:\n  who: "A"\n']);
    expect(await reader.template(top, refTo("greet"), fail)).toBe(root);
  });

  test("a root filling with no folder is refused at its template:, before any disk read", async () => {
    const { root, reader } = await liveTop(ACME, { sourceLabel: "triage.yaml", env: NO_ENV });
    await expect(reader.template(root, refTo("x"), fail)).rejects.toThrow("`template:` resolves from baseDir or the first search path");
  });
});

/** Write each of `files` under `tmp`. */
const write = (files: Readonly<Record<string, string>>) => writeTree(tmp, files);

/** Inspect the file at `path` under `tmp` as `yian check` does. */
const inspect = (path: string, options: LoadOptions = {}) => {
  const file = join(tmp, path);
  return inspectTemplate(readFileSync(file, "utf8"), { searchPaths: [dirname(file)], sourceLabel: basename(file), env: NO_ENV, ...options });
};

/** The `tools` field of a report's filled top level. */
const toolsOf = (value: unknown) => (value as { nodes: { triage: { tools: unknown } } }).nodes.triage.tools;

describe("inspectTemplate", () => {
  test("a flow template: its holes open in document order, its inputs with their tags, its own id", async () => {
    write(EXAMPLE);
    const report = await inspect("shared/sops/triage.yaml");
    expect([report.chain, report.id, report.inputs]).toEqual([["triage.yaml"], "triage", [{ name: "issue", tag: "str" }]]);
    expect(report.holes.map((hole) => [hole.name, hole.at.line, hole.filledBy])).toEqual([
      ["llm", 9, null],
      ["tools", 12, null],
      ["company", 13, null],
    ]);
    expect(toolsOf(report.value)).toBe("{{tools}}");
  });

  test("a hole used twice is listed once, at its first place", async () => {
    write({ "t.yaml": 'id: t\nname: t\nnodes:\n  a: !str "{{x}}"\n  b: !str "{{x}} {{y}}"\noutput: ${b.output}\n' });
    // A hole in a quoted scalar is placed at its scalar.
    expect((await inspect("t.yaml")).holes.map((hole) => [hole.name, hole.at.line, hole.at.column])).toEqual([
      ["x", 4, 6],
      ["y", 5, 6],
    ]);
  });

  test("a plain flow has no holes", async () => {
    write({ "f.yaml": "id: f\nname: f\nnodes: {}\noutput: x\n" });
    expect((await inspect("f.yaml")).holes).toEqual([]);
  });

  test("a root filling with no folder is refused, as loadFlow refuses it", async () => {
    const error = await loadErrorAsync(inspectTemplate(ACME, { sourceLabel: "triage.yaml", env: NO_ENV }));
    expect(error.message).toStartWith("`template:` resolves from baseDir or the first search path");
  });

  test("a hole in a refused place is refused, as yian check refuses it", async () => {
    write({ "bad.yaml": "id: b\nname: b\nnodes: {{n}}\n" });
    expect((await loadErrorAsync(inspect("bad.yaml"))).message).toStartWith("a hole can't be the whole `nodes:`");
  });
});

describe("inspectTemplate, fillings", () => {
  test("a filling's chain lists who filled each hole, and the id the filled flow runs under", async () => {
    write(EXAMPLE);
    const report = await inspect("acme/people/kai/sops/triage.yaml");
    expect(report.chain).toEqual(["triage.yaml", "../../../sops/triage.yaml", "../../../../shared/sops/triage.yaml"]);
    expect(report.id).toBe("kai_triage");
    expect(report.holes.map((hole) => [hole.name, hole.filledBy?.label, hole.filledBy?.line])).toEqual([
      ["llm", "../../../sops/triage.yaml", 6],
      ["tools", "triage.yaml", 4],
      ["company", "../../../sops/triage.yaml", 7],
    ]);
    expect(toolsOf(report.value)).toEqual([]);
  });

  test("a filling that leaves a hole open reads it as {{name}}, filled by no one", async () => {
    write(EXAMPLE);
    const report = await inspect("acme/sops/triage.yaml");
    expect(report.holes.find((hole) => hole.name === "tools")!.filledBy).toBeNull();
    expect(toolsOf(report.value)).toBe("{{tools}}");
  });

  test("a hole filled twice is refused, as a load refuses it", async () => {
    write({ ...EXAMPLE, "acme/people/kai/sops/triage.yaml": "id: kai\ntemplate: ../../../sops/triage\nfill:\n  company: Kai\n" });
    const error = await loadErrorAsync(inspect("acme/people/kai/sops/triage.yaml"));
    expect(error.message).toBe("{{company}} is filled already, at ../../../sops/triage.yaml:7; each hole is filled once");
  });
});

describe("inspectTemplate, host fills", () => {
  test("a host's fill from code is the host layer's, and its id names the flow", async () => {
    write(EXAMPLE);
    const report = await inspect("acme/sops/triage.yaml", { fill: { tools: [] }, id: "acme_cli" });
    expect([report.chain[0], report.id, report.holes.find((hole) => hole.name === "tools")!.filledBy!.label]).toEqual([
      "<fill>",
      "acme_cli",
      "<fill>",
    ]);
  });

  test("a fillText fill is placed in the fill text's own lines", async () => {
    write(EXAMPLE);
    const report = await inspect("acme/sops/triage.yaml", { fillText: { text: "# Acme's tools\ntools: []\n", label: "v.yaml" } });
    const tools = report.holes.find((hole) => hole.name === "tools")!;
    expect(tools.filledBy).toEqual({ layer: 0, label: "v.yaml", line: 2, column: 1 });
  });
});

describe("inspectTemplate, a recorded source", () => {
  test("a loaded flow's source inspects as its load read it, the host layer first", async () => {
    write(EXAMPLE);
    const file = join(tmp, "acme/sops/triage.yaml");
    const options = { searchPaths: [dirname(file)], sourceLabel: "triage.yaml", env: NO_ENV, fill: { tools: [] } };
    const flow = await loadFlow(readFileSync(file, "utf8"), options);
    const report: TemplateReport = await publicInspect(flow.source!);
    expect(report.chain).toEqual(["<fill>", "triage.yaml", "../../shared/sops/triage.yaml"]);
    expect(report.holes.every((hole) => hole.filledBy !== null)).toBe(true);
    expect(toolsOf(report.value)).toEqual([]);
  });

  test("a host-filled flow template over the include cap inspects from its source, as it resumes", async () => {
    // The file a host layer fills is a root, read uncapped on a resume and by an inspect.
    const big = `${GREET}# ${"x".repeat(300 * 1024)}\n`;
    const flow = await loadFlow(big, { searchPaths: [tmp], sourceLabel: "big.yaml", env: NO_ENV, fill: { who: "Ada" } });
    const report = await publicInspect(flow.source!);
    expect([report.chain, report.holes.map((hole) => [hole.name, hole.filledBy?.label])]).toEqual([
      ["<fill>", "big.yaml"],
      [["who", "<fill>"]],
    ]);
  });
});

describe("inspectTemplate, places by position", () => {
  test("each place holds its layer's index in chain, so a reader never maps a place by its label", async () => {
    write(EXAMPLE);
    const report = await inspect("acme/people/kai/sops/triage.yaml");
    expect(report.host).toBe(false);
    expect(report.holes.map((hole) => [hole.name, hole.at.layer, hole.filledBy?.layer, hole.verbatim])).toEqual([
      ["llm", 2, 1, false],
      ["tools", 2, 0, false],
      ["company", 2, 1, false],
    ]);
  });

  test("a host's fills are layer 0, the host layer's; a value from code is verbatim, fill text is not", async () => {
    write(EXAMPLE);
    const fillText = { text: "# Acme's company\ncompany: Acme\n", label: "<fill>" };
    const report = await inspect("shared/sops/triage.yaml", { fill: { tools: [] }, fillText, id: "acme" });
    expect(report.host).toBe(true);
    const filled = report.holes.filter((hole) => hole.name !== "llm");
    expect(filled.map((hole) => [hole.name, hole.filledBy, hole.verbatim])).toEqual([
      ["tools", { label: "<fill>", line: 4, column: 3, layer: 0 }, true],
      // A fill text labelled as the host layer is still told apart: it isn't verbatim.
      ["company", { label: "<fill>", line: 2, column: 1, layer: 0 }, false],
    ]);
  });
});

describe("inspectTemplate, a recorded source under the host's env", () => {
  test("a source is read under the env the host passes, as loadFlowSource reads it", async () => {
    write({ "a/greet.yaml": `${GREET}# ${"x".repeat(2000)}\n` });
    const filling = "id: ada\ntemplate: ./greet\nfill:\n  who: Ada\n";
    const flow = await loadFlow(filling, { searchPaths: [join(tmp, "a")], sourceLabel: "ada.yaml", env: NO_ENV });
    const capped = (name: string) => (name === "YIAN_MAX_INCLUDE_BYTES" ? "1024" : undefined);
    const error = await loadErrorAsync(publicInspect(flow.source!, { env: capped }));
    expect(error.message).toContain("is larger than 1024 bytes (YIAN_MAX_INCLUDE_BYTES)");
    expect((await publicInspect(flow.source!, { env: NO_ENV })).holes[0]!.filledBy!.label).toBe("ada.yaml");
  });

  test("from a source, a fillText value is placed in the host layer's lines", async () => {
    write(EXAMPLE);
    const file = join(tmp, "acme/sops/triage.yaml");
    const fillText = { text: "# Acme's tools\ntools: []\n", label: "v.yaml" };
    const flow = await loadFlow(readFileSync(file, "utf8"), { searchPaths: [dirname(file)], sourceLabel: "triage.yaml", env: NO_ENV, fillText });
    const tools = (await publicInspect(flow.source!, { env: NO_ENV })).holes.find((hole) => hole.name === "tools")!;
    expect(tools.filledBy).toEqual({ layer: 0, label: "<fill>", line: 4, column: 3 });
  });

  test("a filling's !include fill reads as its file's text; the flow template's own !include as its path", async () => {
    write({
      "g.yaml": 'id: g\nname: g\nnodes:\n  v: !str "{{who}}"\n  p: !include p.md\noutput: ${v.output}\n',
      "p.md": "prompt\n",
      "who.md": "Ada\n",
      "f.yaml": "id: f\ntemplate: ./g\nfill:\n  who: !include who.md\n",
    });
    expect((await inspect("f.yaml")).value).toMatchObject({ nodes: { v: "Ada\n", p: "p.md" } });
  });
});
