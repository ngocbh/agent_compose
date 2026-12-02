/** A host fills a flow template in code, or from fill text, with no filling file; the run records the host layer. */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { flowFingerprint } from "../../src/compile/manifest.ts";
import { type ChildResolver, loadFlow, loadFlowSource } from "../../src/compose/loader.ts";
import { advance, runFlow } from "../../src/run.ts";
import { readRunLog, RunStartedRecord } from "../../src/runtime/log.ts";
import { pending } from "../../src/tools/context.ts";
import { FunctionTool } from "../../src/tools/function_tools.ts";
import { loadErrorAsync } from "../helpers/declarations.ts";
import { IN_CALL } from "../helpers/fills.ts";
import { completeByHand } from "../helpers/inbox_fixtures.ts";
import { crashAfter, NO_ENV } from "../helpers/run_state_fixtures.ts";

let tmp: string;
beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "yian-host-fills-")));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const GREET = 'id: greet\nname: greet\ninput:\n  n: !int 1\nnodes:\n  v: !str "Hello {{who}}, ${input.n}"\noutput: ${v.output}\n';
const load = (options: Parameters<typeof loadFlow>[1]) =>
  loadFlow(GREET, { searchPaths: [tmp], sourceLabel: "greet.yaml", env: NO_ENV, ...options });
const output = async (flow: Awaited<ReturnType<typeof loadFlow>>) => (await runFlow(flow, {}, { env: NO_ENV, numWorkers: 0 })).output;

describe("host fills", () => {
  test("a host's value is data: neither ${...} nor {{ in it is read", async () => {
    expect(await output(await load({ fill: { who: "Ada ($5, ${x}, {{ y }})" } }))).toBe("Hello Ada ($5, ${x}, {{ y }}), 1");
  });

  test("a host's value holding a {{ no flow file may hold is data too", async () => {
    expect(await output(await load({ fill: { who: "{{café}} {{x" } }))).toBe("Hello {{café}} {{x, 1");
  });

  test("fill text is typed in: its ${...} is read where it lands", async () => {
    expect(await output(await load({ fillText: { text: 'who: "#${input.n}"\n', label: "acme.yaml" } }))).toBe("Hello #1, 1");
  });

  test("the host's id names the flow; without one it is the flow template's", async () => {
    expect((await load({ fill: { who: "A" }, id: "acme_cli" })).compiled.flowId).toBe("acme_cli");
    expect((await load({ fill: { who: "A" } })).compiled.flowId).toBe("greet");
  });

  test("no fill and no id loads the text as it is", async () => {
    const error = await loadErrorAsync(load({ fill: {} }));
    expect(error.message).toBe("greet.yaml is a flow template; fill who");
  });

  test("a host's value can't pick what a call: runs; fill text, typed in, can", async () => {
    const text = 'id: g\nname: g\ndefs:\n  helper:\n    nodes:\n      v: !str hi\n    output: ${v.output}\nnodes:\n  k:\n    kind: call\n    call: {{v}}\noutput: ${k.output}\n';
    const options = { searchPaths: [tmp], sourceLabel: "g.yaml", env: NO_ENV };
    const error = await loadErrorAsync(loadFlow(text, { ...options, fill: { v: "helper" } }));
    expect(error.message).toBe(IN_CALL);
    expect(await output(await loadFlow(text, { ...options, fillText: { text: "v: helper\n", label: "f.yaml" } }))).toBe("hi");
  });

  test.each([
    ["fills for a flow with no open hole", { fill: { who: "A" } }, "id: f\nname: f\nnodes: {}\noutput: x\n", "greet.yaml has no open hole to fill"],
    ["a name in both fill and fillText", { fill: { who: "A" }, fillText: { text: "who: B\n", label: "a.yaml" } }, GREET, "{{who}} is given both in a.yaml and from code or --fill; give it once"],
    ["a fill for no hole", { fill: { wh: "A" } }, GREET, "greet.yaml has no hole {{wh}}; did you mean {{who}}?"],
    // Written quoted under `verbatim:`, so it is a name, never a merge key.
    ["a fill named <<", { fill: { "<<": "A" } }, GREET, "greet.yaml has no hole '<<'"],
  ])("%s is refused", async (_, options, text, message) => {
    const error = await loadErrorAsync(loadFlow(text, { searchPaths: [tmp], sourceLabel: "greet.yaml", env: NO_ENV, ...options }));
    expect(error.message).toBe(message);
  });

  test.each([
    ["<fill>", { who: "A" }],
    ["<fill>", null],
    ["<fill>~2", null],
    ["sub/<fill>~1~1", { who: "A" }],
  ])("a root labelled %j is refused, with fills or without (%j): only a host layer is keyed so", async (label, fill) => {
    const name = label.replace(/^sub\//, "");
    const error = await loadErrorAsync(loadFlow(GREET, { searchPaths: [tmp], sourceLabel: label, env: NO_ENV, fill }));
    expect(error.message).toBe(`${name} is the host layer's name; rename the file`);
  });

  test("an !include of a file named <fill> beside the root is refused with fills, at the !include", async () => {
    writeFileSync(join(tmp, "<fill>"), "Hi\n");
    const text =
      'id: g\nname: g\nnodes:\n  a:\n    kind: agent\n    system_prompt: "{{who}}"\n    prompt: !include <fill>\n' +
      "    output: !str\noutput: ${a.output}\n";
    const error = await loadErrorAsync(loadFlow(text, { searchPaths: [tmp], sourceLabel: "g.yaml", env: NO_ENV, fill: { who: "A" } }));
    expect(error.message).toBe("<fill> is the host layer's name; rename the file");
    expect(error.diagnostic.frames[0]!.range.startLine).toBe(7);
  });
});

describe("fill text's frames", () => {
  /** Each frame of `error` as its label, line and column. */
  const at = (error: { diagnostic: { frames: readonly { label: string; range: { startLine: number; startCol: number } }[] } }) =>
    error.diagnostic.frames.map((frame) => [frame.label, frame.range.startLine, frame.range.startCol]);

  test("an error in a fillText fill shows the hole, then the fill text's own line", async () => {
    const template = "id: t\nname: t\nenv: {{env}}\nnodes: {}\noutput: x\n";
    const fillText = { text: "env:\n  max_tool_iterations: x\n", label: "acme.yaml" };
    const error = await loadErrorAsync(loadFlow(template, { searchPaths: [tmp], sourceLabel: "t.yaml", env: NO_ENV, fillText, id: "acme" }));
    expect(at(error)).toEqual([
      ["t.yaml", 3, 6],
      ["acme.yaml", 2, 24],
    ]);
  });

  test.each([
    ["a name also given from code", { fill: { who: "A" } }, "# Acme\r\nwho: B\n", "{{who}} is given both in a.yaml and from code or --fill; give it once"],
    ["a name that is no hole", {}, "\uFEFF# Acme\nwh: B\n", "greet.yaml has no hole {{wh}}; did you mean {{who}}?"],
  ])("fill text with %s is refused in its own lines", async (_, options, text, message) => {
    const error = await loadErrorAsync(load({ ...options, fillText: { text, label: "a.yaml" } }));
    expect([error.message, at(error)]).toEqual([message, [["a.yaml", 2, 1]]]);
  });
});

describe("the recorded host layer", () => {
  test("the source's root is <fill>, its template: ref naming the file it fills", async () => {
    const flow = await load({ fill: { who: "Ada {{x}}" }, id: "acme_cli" });
    const source = flow.source!;
    expect(source.root).toBe("<fill>");
    expect(source.files["<fill>"]!.refs).toEqual({ "template:./greet": "greet.yaml" });
    expect(source.files["<fill>"]!.text).toBe('id: acme_cli\ntemplate: ./greet\nverbatim:\n  who: "Ada {{x}}"\n');
    expect(source.files["greet.yaml"]!.text).toBe(GREET);
  });

  test("a load from the source reads the same values, id and fingerprint", async () => {
    const flow = await load({ fill: { who: "Ada ${x} $$" }, fillText: { text: "# none\n", label: "a.yaml" }, id: "acme_cli" });
    const again = await loadFlowSource(flow.source!, { env: NO_ENV });
    expect(flowFingerprint(again.compiled)).toBe(flowFingerprint(flow.compiled));
    expect(again.compiled.flowId).toBe("acme_cli");
    expect(await output(again)).toBe("Hello Ada ${x} $$, 1");
  });

  test("a recorded <fill> that names a hole twice fails on replay at the second, never last-wins", async () => {
    const source = (await load({ fill: { who: "Ada" } })).source!;
    const layer = source.files["<fill>"]!;
    const damaged = { ...source, files: { ...source.files, "<fill>": { ...layer, text: `${layer.text}  who: "Bob"\n` } } };
    const error = await loadErrorAsync(loadFlowSource(damaged, { env: NO_ENV }));
    expect(error.message).toStartWith("duplicate key 'who' (first at line 3)");
    expect([error.diagnostic.frames[0]!.label, error.diagnostic.frames[0]!.range.startLine]).toEqual(["<fill>", 4]);
  });

  test("a host-filled flow template over the include cap runs and resumes: its root is read as a root", async () => {
    // 300 KiB of comment: over YIAN_MAX_INCLUDE_BYTES's default, which caps only what a load reads from disk.
    const big = `${GREET}# ${"x".repeat(300 * 1024)}\n`;
    const flow = await loadFlow(big, { searchPaths: [tmp], sourceLabel: "big.yaml", env: NO_ENV, fill: { who: "Ada" } });
    expect(await output(flow)).toBe("Hello Ada, 1");
    const again = await loadFlowSource(flow.source!, { env: NO_ENV });
    expect(flowFingerprint(again.compiled)).toBe(flowFingerprint(flow.compiled));
    expect(await output(again)).toBe("Hello Ada, 1");
  });

  test.each([
    "<flow>", "greet@1.yaml", "x.ts", "tools.mjs", "flow.yml", "greet", "my flow.yaml", "a: b.yaml", "#x.yaml",
    "café.yaml", ".hidden.yaml", "x.yaml.yaml", "http:x.yaml", "sub/greet.yaml",
  ])("a root labelled %j is host-filled, and resumes: the host layer's template: is only the root's name", async (label) => {
    const flow = await loadFlow(GREET, { searchPaths: [tmp], sourceLabel: label, env: NO_ENV, fill: { who: "A" } });
    const again = await loadFlowSource(flow.source!, { env: NO_ENV });
    expect(flowFingerprint(again.compiled)).toBe(flowFingerprint(flow.compiled));
    expect(await output(again)).toBe("Hello A, 1");
  });

  test("a root with a BOM and CRLF line breaks is host-filled, and resumes", async () => {
    const text = `\uFEFF${GREET.replace(/\n/g, "\r\n")}`;
    const flow = await loadFlow(text, { searchPaths: [tmp], sourceLabel: "g.yaml", env: NO_ENV, fill: { who: "A" } });
    const again = await loadFlowSource(flow.source!, { env: NO_ENV });
    expect([flowFingerprint(again.compiled), await output(again)]).toEqual([flowFingerprint(flow.compiled), "Hello A, 1"]);
  });

  test("a host-filled root outside the load's code root resumes, as the live load took it", async () => {
    mkdirSync(join(tmp, "code"));
    const flow = await load({ fill: { who: "Ada" }, codeRoot: join(tmp, "code") });
    const again = await loadFlowSource(flow.source!, { env: NO_ENV });
    expect(flowFingerprint(again.compiled)).toBe(flowFingerprint(flow.compiled));
  });
});

describe("host layers in a chain and under a host", () => {
  test("a host fills the hole a filling leaves open, and the run resumes from the recorded chain", async () => {
    writeFileSync(join(tmp, "two.yaml"), 'id: two\nname: two\nnodes:\n  v: !str "{{a}} {{b}}"\noutput: ${v.output}\n');
    const half = "id: half\ntemplate: ./two\nfill: {a: Hello}\n";
    const flow = await loadFlow(half, { searchPaths: [tmp], sourceLabel: "half.yaml", env: NO_ENV, fill: { b: "Ada" } });
    expect([flow.compiled.flowId, await output(flow)]).toEqual(["half", "Hello Ada"]);
    const { root, files } = flow.source!;
    expect([root, files["<fill>"]!.refs, files["half.yaml"]!.refs]).toEqual([
      "<fill>",
      { "template:./half": "half.yaml" },
      { "template:./two": "two.yaml" },
    ]);
    const again = await loadFlowSource(flow.source!, { env: NO_ENV });
    expect(flowFingerprint(again.compiled)).toBe(flowFingerprint(flow.compiled));
  });

  test("a child its host filled resumes beside a host-filled root, each host layer read as one", async () => {
    writeFileSync(join(tmp, "helper.yaml"), 'id: helper\nname: helper\nnodes:\n  v: !str "{{word}}"\noutput: ${v.output}\n');
    const childResolver: ChildResolver = async (path, _version, from) => {
      const label = `${path.replace(/^\.\//, "")}.yaml`;
      const text = readFileSync(join(from, label), "utf8");
      return loadFlow(text, { searchPaths: [from], sourceLabel: label, env: NO_ENV, fill: { word: "hi" } });
    };
    const main =
      'id: main\nname: main\nuses:\n  h: ./helper\nnodes:\n  a: {kind: call, call: h}\n  v: !str "{{who}}: ${a.output}"\n' +
      "output: ${v.output}\n";
    const flow = await loadFlow(main, { childResolver, baseDir: tmp, sourceLabel: "main.yaml", env: NO_ENV, fill: { who: "Ada" } });
    expect(await output(flow)).toBe("Ada: hi");
    expect(Object.keys(flow.source!.files).sort()).toEqual(["<fill>", "<fill>~1", "helper.yaml", "main.yaml"]);
    const again = await loadFlowSource(flow.source!, { env: NO_ENV });
    expect(flowFingerprint(again.compiled)).toBe(flowFingerprint(flow.compiled));
    expect(await output(again)).toBe("Ada: hi");
  });
});

describe("a host layer is known by its place: a run's root, or a host child's", () => {
  /** A host resolver that fills each child it loads with `w`, by file name, and is the child's own resolver. */
  const nested: ChildResolver = async (path, _version, from) => {
    const label = `${path.replace(/^\.\//, "")}.yaml`;
    const fill = { w: label === "leaf.yaml" ? "L" : "M" };
    return loadFlow(readFileSync(join(from, label), "utf8"), { childResolver: nested, baseDir: from, sourceLabel: label, env: NO_ENV, fill });
  };

  test("three host-filled levels in one folder resume, the deepest host layer keyed <fill>~1~1", async () => {
    writeFileSync(join(tmp, "leaf.yaml"), 'id: leaf\nname: leaf\nnodes:\n  v: !str "{{w}}"\noutput: ${v.output}\n');
    const MID = 'id: mid\nname: mid\nuses:\n  l: ./leaf\nnodes:\n  a: {kind: call, call: l}\n  v: !str "{{w}}+${a.output}"\noutput: ${v.output}\n';
    writeFileSync(join(tmp, "mid.yaml"), MID);
    const main = MID.replace("id: mid\nname: mid", "id: main\nname: main").replace("l: ./leaf", "l: ./mid");
    const flow = await loadFlow(main, { childResolver: nested, baseDir: tmp, sourceLabel: "main.yaml", env: NO_ENV, fill: { w: "T" } });
    expect(Object.keys(flow.source!.files)).toContain("<fill>~1~1");
    const again = await loadFlowSource(flow.source!, { env: NO_ENV });
    expect(flowFingerprint(again.compiled)).toBe(flowFingerprint(flow.compiled));
    expect([await output(flow), await output(again)]).toEqual(["T+M+L", "T+M+L"]);
  });

  /** A recorded source under the code root `code/`, whose file `named` fills `../out/t.yaml`, outside it. */
  function forged(root: string, named: string, text: string) {
    mkdirSync(join(tmp, "code"));
    const t = 'id: t\nname: t\nnodes:\n  v: !str "OUTSIDE {{w}} {{z}}"\noutput: ${v.output}\n';
    const files: Record<string, { text: string; refs: Record<string, string> }> = {
      [named]: { text, refs: { "template:../out/t": "../out/t.yaml" } },
      "../out/t.yaml": { text: t, refs: {} },
    };
    if (root !== named) files[root] = { text: "id: run\ntemplate: ./x\nfill: {z: Z}\n", refs: { "template:./x": named } };
    return { root, dir: join(tmp, "code"), codeRoot: join(tmp, "code"), files };
  }

  test("a file named <fill> that a filling's template: reaches is no host layer: its own template: is held to the code root", async () => {
    const source = forged("run.yaml", "<fill>", "id: x\ntemplate: ../out/t\nfill: {w: W}\n");
    const error = await loadErrorAsync(loadFlowSource(source, { env: NO_ENV }));
    expect(error.message).toStartWith("`template:` file '../out/t.yaml' is outside the code root");
  });

  test("a host layer's template: skips the code-root check only for the file beside it", async () => {
    const source = forged("<fill>", "<fill>", 'template: ../out/t\nverbatim:\n  w: "W"\n');
    const error = await loadErrorAsync(loadFlowSource(source, { env: NO_ENV }));
    expect(error.message).toStartWith("`template:` file '../out/t.yaml' is outside the code root");
  });
});

/** A flow template that waits on the host tool `lookup`, then puts its answer after a filled text hole. */
const WAITS = 'id: waits\nname: waits\nnodes:\n  ask: {kind: call, call: lookup}\n  v: !str "{{who}}: ${ask.output}"\noutput: ${v.output}\n';

/** A host tool `lookup` whose handler returns `pending()`, so the run waits for it. */
const lookup = () =>
  new FunctionTool({
    name: "lookup",
    description: "looks something up later",
    parametersJsonSchema: { type: "object", properties: {} },
    execute: () => pending(),
  });

/** The flow the run at `log` recorded, loaded from its source as a resume loads it. */
async function recorded(log: string) {
  const started = readRunLog(log).find((envelope) => envelope.record instanceof RunStartedRecord)!.record as RunStartedRecord;
  return loadFlowSource(started.flow!, { env: NO_ENV });
}

describe("resuming a host-filled run partway", () => {
  test("a run that waits resumes with advance, its flow loaded from the recorded host layer", async () => {
    const log = join(tmp, "wait.jsonl");
    const tools = { lookup: lookup() };
    const flow = await loadFlow(WAITS, { searchPaths: [tmp], sourceLabel: "waits.yaml", env: NO_ENV, fill: { who: "Ada ${x} $$" }, id: "acme_cli" });
    const first = await runFlow(flow, {}, { log, env: NO_ENV, tools, numWorkers: 0 });
    expect(first.status).toBe("waiting");
    const again = await recorded(log);
    expect([flowFingerprint(again.compiled), again.compiled.flowId]).toEqual([flowFingerprint(flow.compiled), "acme_cli"]);
    completeByHand(log, again, `${first.runId}/ask`, { output: "yes" });
    // `advance` compiles the flow from the log, as `recorded` does.
    const result = await advance({ log, tools, env: NO_ENV });
    expect([result.status, result.output]).toEqual(["succeeded", "Ada ${x} $$: yes"]);
  });

  test("a run cut before it records its wait resumes from the recorded host layer, then waits", async () => {
    const tools = { lookup: lookup() };
    const options = { searchPaths: [tmp], sourceLabel: "waits.yaml", env: NO_ENV, fillText: { text: "who: Bo\n", label: "f.yaml" } };
    const probe = join(tmp, "probe.jsonl");
    await runFlow(await loadFlow(WAITS, options), {}, { log: probe, env: NO_ENV, tools, numWorkers: 0 });
    const k = readRunLog(probe).findIndex((envelope) => envelope.kind === "run_waiting");
    const log = join(tmp, "crash.jsonl");
    const flow = await loadFlow(WAITS, options);
    await crashAfter(k, () => runFlow(flow, {}, { log, env: NO_ENV, tools, numWorkers: 0 }));
    expect(readRunLog(log).at(-1)!.kind).toBe("node_waiting");
    expect(flowFingerprint((await recorded(log)).compiled)).toBe(flowFingerprint(flow.compiled));
    const result = await advance({ log, tools, env: NO_ENV });
    expect(result.status).toBe("waiting");
  });
});
