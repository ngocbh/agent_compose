/** Fillings: a filling parses and reads under its own rules, its chain is read, and it loads as its flow template filled. */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { diskChain, LoadCtx, loadFlow } from "../../src/compose/loader.ts";
import { SourceDocument } from "../../src/compose/source/document.ts";
import { gatherFills, isFilling, type Layer, parseLayer, readChain, readFilling } from "../../src/compose/template.ts";
import { BUILTIN, install } from "../../src/defaults.ts";
import { loadError, loadErrorAsync } from "../helpers/declarations.ts";
import { ACME, EXAMPLE, KAI, TRIAGE, writeTree } from "../helpers/fillings_example.ts";
import { NO_ENV } from "../helpers/run_state_fixtures.ts";
import type { AgentNode } from "../../src/nodes/agent/node.ts";
import { runFlow } from "../../src/run.ts";

let tmp: string;
beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "yian-fillings-")));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

/** Write each of `files` under `tmp`. */
const write = (files: Readonly<Record<string, string>>) => writeTree(tmp, files);

/** The file at `path` under `tmp` as a chain's first layer, its refs recorded in `file`. */
function rootLayer(path: string, file: { text: string; refs: Map<string, string> } | null = null): Layer {
  const key = join(tmp, path);
  const text = readFileSync(key, "utf8");
  return { key, label: path, text, dir: dirname(key), includes: async () => "", file };
}

describe("readFilling", () => {
  const read = (text: string) => readFilling(parseLayer(text, "f.yaml"));

  test("a filling's identity, ref and fills", () => {
    const filling = read(ACME);
    expect([filling.id, filling.name, filling.version]).toEqual(["acme_triage", "Acme triage", "1"]);
    expect([filling.ref.written, filling.ref.path, filling.ref.version]).toEqual(["../../shared/sops/triage@1", "../../shared/sops/triage", "1"]);
    expect([...filling.fills.keys()]).toEqual(["llm", "company"]);
    expect(isFilling(SourceDocument.parse(ACME, "a.yaml"))).toBe(true);
    expect(isFilling(SourceDocument.parse(TRIAGE, "t.yaml"))).toBe(false);
  });

  const NEEDS_TEMPLATE = "a filling needs `template:`, the flow template it fills, written as a `uses:` ref is";
  test.each([
    [
      "another key",
      "id: a\ntemplate: ./t\nfill: {x: 1}\nnodes: {}\n",
      "a filling holds only `id`, `name`, `version`, `template` and `fill`; the key 'nodes' would change the flow template beyond its holes",
      4,
    ],
    ["no id", "template: ./t\nfill: {x: 1}\n", "a filling needs `id:`: its filled flow runs, and keeps its default memory, under it", 1],
    ["a non-text id", "id: 1\ntemplate: ./t\nfill: {x: 1}\n", "`id:` must be text, but YAML read it as an integer; put it in quotes", 1],
    ["a non-text name", "id: a\nname: [n]\ntemplate: ./t\nfill: {x: 1}\n", "`name:` must be text, but YAML read it as a list; put it in quotes", 2],
    ["a non-text version", "id: a\nversion: 1.0\ntemplate: ./t\nfill: {x: 1}\n", "`version:` must be text, but YAML read it as a float; put it in quotes", 2],
    ["no template:", "id: a\nfill: {x: 1}\n", NEEDS_TEMPLATE, 1],
    ["an empty template:", "id: a\ntemplate:\nfill: {x: 1}\n", NEEDS_TEMPLATE, 2],
    ["template: null", "id: a\ntemplate: null\nfill: {x: 1}\n", NEEDS_TEMPLATE, 2],
    ['template: ""', 'id: a\ntemplate: ""\nfill: {x: 1}\n', NEEDS_TEMPLATE, 2],
    ["template: [a]", "id: a\ntemplate: [a]\nfill: {x: 1}\n", "`template:` must be text, but YAML read it as a list; put it in quotes", 2],
    ["no fill", "id: a\ntemplate: ./t\n", "a filling needs `fill:`, a mapping of hole names to values", 1],
    ["fill: [a]", "id: a\ntemplate: ./t\nfill: [a]\n", "a filling needs `fill:`, a mapping of hole names to values", 3],
    ["an empty fill", "id: a\ntemplate: ./t\nfill: {}\n", "a filling fills at least one hole", 3],
    ["a scheme", "id: a\ntemplate: hub:t\nfill: {x: 1}\n", "`template:` is a local ref, a path without `.yaml`; `hub:` isn't read here", 2],
    ["a tool module", "id: a\ntemplate: ./t.ts\nfill: {x: 1}\n", "`template:` names a flow template, written as a `uses:` ref is, not a tool module", 2],
    ["an empty version", "id: a\ntemplate: ./t@\nfill: {x: 1}\n", "`template:` ref './t@' has an empty version (trailing '@')", 2],
    ["no path", "id: a\ntemplate: '@1'\nfill: {x: 1}\n", "`template:` ref '@1' has no flow path", 2],
    ["an empty document", "", "a filling is a mapping of `id`, `name`, `version`, `template` and `fill`", 1],
    ["a top-level list", "- a\n", "a filling is a mapping of `id`, `name`, `version`, `template` and `fill`", 1],
  ])("%s is refused at its line", (_, text, message, line) => {
    const error = loadError(() => read(text));
    expect(error.message).toBe(message);
    expect([error.diagnostic.frames[0]?.label, error.diagnostic.frames[0]?.range.startLine]).toEqual(["f.yaml", line]);
  });
});

describe("parseLayer", () => {
  test.each([
    ["a hole filled twice", "id: a\ntemplate: ./t\nfill:\n  company: Acme\n  company: Beta\n", "duplicate key 'company' (first at line 4)", 5],
    ["id twice", "id: a\nid: b\ntemplate: ./t\nfill: {x: 1}\n", "duplicate key 'id' (first at line 1)", 2],
  ])("%s is an error at the second key, naming the first's line, never last-wins", (_, text, head, line) => {
    const error = loadError(() => parseLayer(text, "f.yaml"));
    expect(error.message).toBe(`${head}; a YAML mapping's keys must be unique, so remove or rename one`);
    expect([error.diagnostic.frames[0]!.label, error.diagnostic.frames[0]!.range.startLine]).toEqual(["f.yaml", line]);
  });

  test("a key YAML reads as no text is refused", () => {
    expect(loadError(() => parseLayer("id: a\ntemplate: ./t\nfill:\n  1: x\n", "f.yaml")).message).toStartWith(
      "the key `1` was read by YAML as an integer, but names in a flow must be text",
    );
  });

  test("a {{ that isn't the escape is the reader's error; bad YAML is an invalid filling", () => {
    expect(loadError(() => parseLayer("id: a\ntemplate: ./t\nfill:\n  x: '{{y}}'\n", "f.yaml")).message).toStartWith(
      "'{{y}}' in a filling: a filling holds no hole",
    );
    expect(loadError(() => parseLayer("fill: [\n", "f.yaml")).message).toStartWith("invalid filling: ");
  });
});

/** Load the file at `path` under `tmp` as `yian run` does. */
function load(path: string) {
  const file = join(tmp, path);
  return loadFlow(readFileSync(file, "utf8"), { searchPaths: [dirname(file)], sourceLabel: basename(file), env: NO_ENV });
}

/** The chain from the file at `path` under `tmp`, read from disk. */
function chainOf(path: string) {
  const root = rootLayer(path, { text: "", refs: new Map() });
  return readChain(root, diskChain(new LoadCtx(), root.dir));
}

describe("diskChain", () => {
  const fail = (message: string) => new Error(message) as never;

  test("a template: ref resolves from the filling's folder and is recorded as template:<ref>", async () => {
    write(EXAMPLE);
    const file = { text: ACME, refs: new Map<string, string>() };
    const ref = { written: "../../shared/sops/triage@1", path: "../../shared/sops/triage", version: "1", range: null };
    const layer = await diskChain(new LoadCtx(), join(tmp, "acme/sops")).template(rootLayer("acme/sops/triage.yaml", file), ref, fail);
    expect([layer.key, layer.label, layer.dir, layer.text]).toEqual([
      join(tmp, "shared/sops/triage.yaml"),
      "../../shared/sops/triage.yaml",
      join(tmp, "shared/sops"),
      TRIAGE,
    ]);
    expect([...file.refs]).toEqual([["template:../../shared/sops/triage@1", join(tmp, "shared/sops/triage.yaml")]]);
  });

  test("a template: file outside the code root is refused at the ref", async () => {
    write(EXAMPLE);
    const ref = { written: "../../shared/sops/triage", path: "../../shared/sops/triage", version: null, range: null };
    const read = diskChain(new LoadCtx(join(tmp, "acme")), join(tmp, "acme/sops")).template(rootLayer("acme/sops/triage.yaml"), ref, fail);
    await expect(read).rejects.toThrow("`template:` file '../../shared/sops/triage.yaml' is outside the code root; name a file inside it");
  });
});

describe("readChain", () => {
  afterEach(() => install(BUILTIN));

  test("a chain runs from the outermost filling to the base template", async () => {
    write(EXAMPLE);
    const chain = await chainOf("acme/people/kai/sops/triage.yaml");
    expect(chain.fillings.map((entry) => entry.filling.id)).toEqual(["kai_triage", "acme_triage"]);
    expect(chain.base.layer.key).toBe(join(tmp, "shared/sops/triage.yaml"));
    expect(chain.base.document.holes.map((hole) => hole.name)).toEqual(["llm", "tools", "company"]);
  });

  test("a pin checks the version the named file declares, a filling's own", async () => {
    write({ ...EXAMPLE, "acme/sops/triage.yaml": ACME.replace('version: "1"\n', "") });
    const error = await loadErrorAsync(chainOf("acme/people/kai/sops/triage.yaml"));
    expect(error.message).toBe(
      "`template:` pins ../../../sops/triage@1 but ../../../sops/triage.yaml declares version: null " +
        "(chain: acme/people/kai/sops/triage.yaml)",
    );
    expect([error.diagnostic.frames[0]!.label, error.diagnostic.frames[0]!.range.startLine]).toEqual(["acme/people/kai/sops/triage.yaml", 2]);
  });

  test("a pin against a version that isn't text is refused at that version, in its file", async () => {
    write({ ...EXAMPLE, "acme/sops/triage.yaml": ACME.replace('version: "1"', "version: 1.0") });
    const error = await loadErrorAsync(chainOf("acme/people/kai/sops/triage.yaml"));
    expect(error.message).toBe("`version:` must be text, but YAML read it as a float; put it in quotes");
    expect([error.diagnostic.frames[0]!.label, error.diagnostic.frames[0]!.range.startLine]).toEqual(["../../../sops/triage.yaml", 3]);
  });

  test("a chain that comes back is a cycle, shown", async () => {
    write({ "a.yaml": "id: a\ntemplate: ./b\nfill: {x: 1}\n", "b.yaml": "id: b\ntemplate: ./a\nfill: {y: 1}\n" });
    expect((await loadErrorAsync(chainOf("a.yaml"))).message).toBe("`template:` comes back to a.yaml: a cycle (chain: a.yaml -> b.yaml)");
  });

  test("a chain is at most YIAN_MAX_CALL_NESTING files", async () => {
    install({ ...BUILTIN, maxCallNesting: 1 });
    write(EXAMPLE);
    expect((await loadErrorAsync(chainOf("acme/people/kai/sops/triage.yaml"))).message).toBe(
      "the chain of fillings is longer than 1 (YIAN_MAX_CALL_NESTING) (chain: acme/people/kai/sops/triage.yaml -> ../../../sops/triage.yaml)",
    );
  });

  test("a missing flow template shows the chain", async () => {
    write({ "a.yaml": "id: a\ntemplate: ./gone\nfill: {x: 1}\n" });
    // The ref as written, `./gone`, names the file `./gone.yaml` (`parseUsesRef` keeps the `./`).
    expect((await loadErrorAsync(chainOf("a.yaml"))).message).toMatch(
      /^`template:` file '\.\/gone\.yaml' does not exist in '.*'; its path is relative to the filling's folder \(chain: a\.yaml\)$/,
    );
  });

  test("a template: ref written with its extension says to drop it", async () => {
    write({ "a.yaml": "id: a\ntemplate: ./t.yaml\nfill: {x: 1}\n", "t.yaml": "id: t\nname: t\nnodes:\n  v: !str '{{x}}'\noutput: ${v.output}\n" });
    expect((await loadErrorAsync(chainOf("a.yaml"))).message).toEndWith(
      "its path is relative to the filling's folder; write a `template:` ref without its extension (chain: a.yaml)",
    );
  });

  test("a filling's own !include reads from its folder, through its layer's reader", async () => {
    write({ ...EXAMPLE, "acme/sops/triage.yaml": ACME.replace("company: Acme", "company: !include company.md"), "acme/sops/company.md": "Acme Corp" });
    const chain = await chainOf("acme/people/kai/sops/triage.yaml");
    const acme = chain.fillings[1]!;
    expect(acme.document.root.child("fill").get("company")).toBe("Acme Corp");
    expect([...acme.layer.file!.refs.keys()].sort()).toEqual(["include:company.md", "template:../../shared/sops/triage@1"]);
  });

  test("a filling's !include with no path is refused at it", async () => {
    write({ "a.yaml": 'id: a\ntemplate: ./t\nfill:\n  x: !include ""\n' });
    const error = await loadErrorAsync(chainOf("a.yaml"));
    expect(error.message).toBe("`!include` needs a file path, e.g. `prompt: !include prompts/answer.md`");
    expect(error.diagnostic.frames[0]!.range.startLine).toBe(4);
  });
});

describe("gatherFills", () => {
  const KAI_FILE = "acme/people/kai/sops/triage.yaml";
  const gathered = (path = KAI_FILE) => chainOf(path).then(gatherFills);

  test("each layer fills what is still open below it", async () => {
    write(EXAMPLE);
    expect([...(await gathered()).keys()].sort()).toEqual(["company", "llm", "tools"]);
  });

  test("a hole a lower layer filled can't be filled again, and the error names the file and line that filled it", async () => {
    write({ ...EXAMPLE, [KAI_FILE]: KAI.replace("  tools: []\n", "  tools: []\n  company: Kai Inc\n") });
    const error = await loadErrorAsync(gathered());
    expect(error.message).toBe("{{company}} is filled already, at ../../../sops/triage.yaml:7; each hole is filled once");
    expect([error.diagnostic.frames[0]!.label, error.diagnostic.frames[0]!.range.startLine]).toEqual([KAI_FILE, 5]);
  });

  test("a fill for a name that is no hole says which it might be", async () => {
    write({ ...EXAMPLE, [KAI_FILE]: KAI.replace("tools:", "tool:") });
    expect((await loadErrorAsync(gathered())).message).toBe("../../../../shared/sops/triage.yaml has no hole {{tool}}; did you mean {{tools}}?");
    write({ ...EXAMPLE, [KAI_FILE]: KAI.replace("tools:", "'my tools':") });
    expect((await loadErrorAsync(gathered())).message).toBe("../../../../shared/sops/triage.yaml has no hole 'my tools'; did you mean {{tools}}?");
  });

  test("a filling of a flow with no open hole is refused at its template:", async () => {
    write({ ...EXAMPLE, "acme/people/kai/sops/again.yaml": "id: again\ntemplate: ./triage\nfill: {tools: []}\n" });
    const error = await loadErrorAsync(gathered("acme/people/kai/sops/again.yaml"));
    expect(error.message).toBe("triage.yaml has no open hole to fill");
    expect(error.diagnostic.frames[0]!.range.startLine).toBe(2);
  });

  test("a filling of a plain flow is refused: a filling isn't an alias", async () => {
    write({ "flow.yaml": "id: f\nname: f\nnodes:\n  v: !str x\noutput: ${v.output}\n", "f.yaml": "id: a\ntemplate: ./flow\nfill: {x: 1}\n" });
    expect((await loadErrorAsync(gathered("f.yaml"))).message).toBe("flow.yaml has no open hole to fill");
  });
});

describe("loading a filling", () => {
  test("a filling that leaves no hole open loads as the flow template filled", async () => {
    write(EXAMPLE);
    const node = (await load("acme/people/kai/sops/triage.yaml")).compiled.nodes.get("triage") as AgentNode;
    expect(node.llmConfig).toEqual({ provider: "openai", model: "gpt-5" });
    expect(node.prompt).toBe("Triage ${issue} for Acme.");
  });

  test("an !include in a filling reads from the filling's folder", async () => {
    write({ ...EXAMPLE, "acme/sops/triage.yaml": ACME.replace("company: Acme", "company: !include company.md"), "acme/sops/company.md": "Acme Corp" });
    const node = (await load("acme/people/kai/sops/triage.yaml")).compiled.nodes.get("triage") as AgentNode;
    expect(node.prompt).toBe("Triage ${issue} for Acme Corp.");
  });

  test("a filling that leaves a hole open is a flow template: it doesn't load, and the error names the filling", async () => {
    write(EXAMPLE);
    const error = await loadErrorAsync(load("acme/sops/triage.yaml"));
    expect(error.diagnostic.code).toBe("compose.flow_template");
    expect(error.message).toBe("triage.yaml is a flow template; fill tools");
    expect([error.diagnostic.frames[0]!.label, error.diagnostic.frames[0]!.range.startLine]).toEqual(["../../shared/sops/triage.yaml", 12]);
  });

  test("a filling file that fills a hole twice is an error at the second, never last-wins", async () => {
    write({ ...EXAMPLE, "acme/people/kai/sops/triage.yaml": `${KAI}  tools: [web]\n` });
    const error = await loadErrorAsync(load("acme/people/kai/sops/triage.yaml"));
    expect(error.message).toBe("duplicate key 'tools' (first at line 4); a YAML mapping's keys must be unique, so remove or rename one");
    expect(error.diagnostic.frames[0]!.range.startLine).toBe(5);
  });
});

describe("the root's folder", () => {
  const NO_FOLDER =
    "`template:` resolves from baseDir or the first search path, and this load gives neither; pass one " +
    "(a flow template is never read from the working folder) (chain: triage.yaml)";

  test.each([
    ["neither option", {}],
    ["an empty search path", { searchPaths: [] }],
    ["an empty baseDir", { baseDir: "" }],
    ["an empty first search path", { searchPaths: [""] }],
    ["an empty baseDir before a search path", { baseDir: "", searchPaths: ["elsewhere"] }],
  ])("a root filling with %s is refused at its template: value", async (_, options) => {
    const error = await loadErrorAsync(loadFlow(ACME, { sourceLabel: "triage.yaml", env: NO_ENV, ...options }));
    expect(error.message).toBe(NO_FOLDER);
    expect([error.diagnostic.frames[0]!.label, error.diagnostic.frames[0]!.range.startLine]).toEqual(["triage.yaml", 4]);
  });

  test("with baseDir, the template: resolves beside it", async () => {
    write(EXAMPLE);
    const flow = await loadFlow(KAI, { baseDir: join(tmp, "acme/people/kai/sops"), sourceLabel: "triage.yaml", env: NO_ENV });
    expect(flow.compiled.nodes.has("triage")).toBe(true);
  });
});

describe("identity", () => {
  test("the outermost filling's id, the nearest name, the outermost layer's own version, the flow template's description", async () => {
    write({ ...EXAMPLE, "shared/sops/triage.yaml": `description: Triage an issue\n${TRIAGE}` });
    const kai = await load("acme/people/kai/sops/triage.yaml");
    expect([kai.compiled.flowId, kai.name, kai.version, kai.description]).toEqual(["kai_triage", "Acme triage", null, "Triage an issue"]);
  });

  test("a filling that names and versions itself keeps both", async () => {
    write({ ...EXAMPLE, "acme/people/kai/sops/triage.yaml": `name: Kai triage\nversion: "2"\n${KAI}` });
    const kai = await load("acme/people/kai/sops/triage.yaml");
    expect([kai.name, kai.version]).toEqual(["Kai triage", "2"]);
  });
});

describe("the flow template's folder", () => {
  const BASE = 'id: base\nname: base\nuses:\n  h: ./helper\nnodes:\n  a: {kind: call, call: h, input: {x: "{{x}}"}}\noutput: ${a.output}\n';
  const HELPER = (word: string) => `id: helper\nname: helper\ninput:\n  x: !str\nnodes:\n  v: !str "${word} \${input.x}"\noutput: \${v.output}\n`;
  const RUN = "id: run\ntemplate: ../t/base\nfill: {x: hi}\n";
  const output = async (path: string) => (await runFlow(await load(path), {}, { env: NO_ENV, numWorkers: 0 })).output;

  test("a uses: ref resolves beside the flow template, not beside the filling", async () => {
    write({ "t/base.yaml": BASE, "t/helper.yaml": HELPER("template"), "f/helper.yaml": HELPER("filling"), "f/run.yaml": RUN });
    expect(await output("f/run.yaml")).toBe("template hi");
  });

  test("a helper only beside the filling is not found", async () => {
    write({ "t/base.yaml": BASE, "f/helper.yaml": HELPER("filling"), "f/run.yaml": RUN });
    expect((await loadErrorAsync(load("f/run.yaml"))).message).toContain("flow './helper' not found");
  });

  test("a CODE ref resolves from the flow template's folder", async () => {
    const code = 'id: c\nname: c\nnodes:\n  a: {kind: code, code: ./x.ts:f, input: {s: "{{s}}"}, output: !str}\noutput: ${a.output}\n';
    write({ "t/c.yaml": code, "t/x.ts": "export function f(inputs) { return inputs.s + '!'; }\n", "f/run.yaml": "id: run\ntemplate: ../t/c\nfill: {s: ok}\n" });
    expect(await output("f/run.yaml")).toBe("ok!");
  });

  test("a uses: ref and a CODE ref a fill gives resolve beside the flow template, for fillings in any folder", async () => {
    const PATHS =
      'id: paths\nname: paths\nuses:\n  h: "{{helper}}"\nnodes:\n  a: {kind: call, call: h, input: {x: hi}}\n' +
      '  c: {kind: code, code: "{{fn}}", input: {s: "${a.output}"}, output: !str}\noutput: ${c.output}\n';
    const fills = 'fill: {helper: ./helper, fn: "./x.ts:f"}\n';
    write({
      "t/paths.yaml": PATHS,
      "t/helper.yaml": HELPER("template"),
      "t/x.ts": "export function f(inputs) { return inputs.s + '!'; }\n",
      // Decoys beside one filling: a fill's path is typed into the flow template, so they are never read.
      "f1/helper.yaml": HELPER("filling"),
      "f1/x.ts": "export function f() { return 'filling'; }\n",
      "f1/run.yaml": `id: run1\ntemplate: ../t/paths\n${fills}`,
      "f2/deep/run.yaml": `id: run2\ntemplate: ../../t/paths\n${fills}`,
    });
    for (const path of ["f1/run.yaml", "f2/deep/run.yaml"]) expect(await output(path), path).toBe("template hi!");
  });

  test("the other search paths stay, after the flow template's folder", async () => {
    write({ "t/base.yaml": BASE, "lib/helper.yaml": HELPER("lib"), "f/run.yaml": RUN });
    const flow = await loadFlow(RUN, { searchPaths: [join(tmp, "f"), join(tmp, "lib")], sourceLabel: "run.yaml", env: NO_ENV });
    expect((await runFlow(flow, {}, { env: NO_ENV, numWorkers: 0 })).output).toBe("lib hi");
  });
});
