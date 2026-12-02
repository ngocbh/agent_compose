/** A flow imports fillings with `uses:`: each filling its own flow, and the flow template's one record holds every copy's refs. */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";

import { flowFingerprint } from "../../src/compile/manifest.ts";
import type { ComposedFlow } from "../../src/compose/build/pipeline.ts";
import { loadFlow, loadFlowSource } from "../../src/compose/loader.ts";
import { runFlow } from "../../src/run.ts";
import { loadErrorAsync } from "../helpers/declarations.ts";
import { EXAMPLE, writeTree } from "../helpers/fillings_example.ts";
import { NO_ENV } from "../helpers/run_state_fixtures.ts";

let tmp: string;
beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "yian-fillings-import-")));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

/** Write each of `files` under `tmp`. */
const write = (files: Readonly<Record<string, string>>) => writeTree(tmp, files);

/** Load the file at `path` under `tmp` as `yian run` does. */
function load(path: string) {
  const file = join(tmp, path);
  return loadFlow(readFileSync(file, "utf8"), { searchPaths: [dirname(file)], sourceLabel: basename(file), env: NO_ENV });
}

/** Run `flow` with no inputs and return its output. */
async function outputOf(flow: ComposedFlow): Promise<unknown> {
  const result = await runFlow(flow, {}, { env: NO_ENV, numWorkers: 0 });
  expect(result.status, result.failure?.message).toBe("succeeded");
  return result.output;
}

describe("importing fillings", () => {
  test("a flow imports two fillings of one flow template, each with its own fills", async () => {
    write({
      "t/greet.yaml": 'id: greet\nname: greet\nnodes:\n  v: !str "Hello {{who}}"\noutput: ${v.output}\n',
      "f/ada.yaml": "id: ada\ntemplate: ../t/greet\nfill: {who: Ada}\n",
      "f/bob.yaml": "id: bob\ntemplate: ../t/greet\nfill: {who: Bob}\n",
      "f/both.yaml":
        "id: both\nname: both\nuses:\n  a: ./ada\n  b: ./bob\nnodes:\n  x: {kind: call, call: a}\n  y: {kind: call, call: b}\n" +
        'output: {a: "${x.output}", b: "${y.output}"}\n',
    });
    expect(await outputOf(await load("f/both.yaml"))).toEqual({ a: "Hello Ada", b: "Hello Bob" });
  });

  test("an import of a filling that leaves a hole open says to import a filling of it", async () => {
    write({
      ...EXAMPLE,
      "acme/sops/use.yaml":
        "id: use\nname: use\nuses:\n  t: ./triage\nnodes:\n  a: {kind: call, call: t, input: {issue: x}}\noutput: ${a.output}\n",
    });
    expect((await loadErrorAsync(load("acme/sops/use.yaml"))).message).toBe(
      "triage.yaml is a flow template; fill tools; import a filling of it",
    );
  });
});

describe("one flow template, two fillings, one run", () => {
  const PATHS = 'id: paths\nname: paths\nuses:\n  h: "{{helper}}"\nnodes:\n  a: {kind: call, call: h}\noutput: ${a.output}\n';
  const WORD = (word: string) => `id: ${word}\nname: ${word}\nnodes:\n  v: !str ${word}\noutput: \${v.output}\n`;

  test("the flow template's record holds both copies' refs, and the run resumes from it", async () => {
    write({
      "t/paths.yaml": PATHS,
      "t/one.yaml": WORD("one"),
      "t/two.yaml": WORD("two"),
      "f1/run.yaml": "id: run1\ntemplate: ../t/paths\nfill: {helper: ./one}\n",
      "f2/deep/run.yaml": "id: run2\ntemplate: ../../t/paths\nfill: {helper: ./two}\n",
      "both.yaml":
        "id: both\nname: both\nuses:\n  a: ./f1/run\n  b: ./f2/deep/run\nnodes:\n  x: {kind: call, call: a}\n  y: {kind: call, call: b}\n" +
        'output: {a: "${x.output}", b: "${y.output}"}\n',
    });
    const flow = await load("both.yaml");
    expect(await outputOf(flow)).toEqual({ a: "one", b: "two" });
    const source = flow.source!;
    expect(Object.keys(source.files[relative(source.dir, join(tmp, "t/paths.yaml"))]!.refs).sort()).toEqual(["./one", "./two"]);
    rmSync(join(tmp, "t"), { recursive: true });
    const again = await loadFlowSource(source, { env: NO_ENV });
    expect(flowFingerprint(again.compiled)).toBe(flowFingerprint(flow.compiled));
    expect(await outputOf(again)).toEqual({ a: "one", b: "two" });
  });

  test("a library flow template, filled, is a library a flow imports and calls", async () => {
    write({
      "lib/greeter.yaml": "id: greeter\nname: greeter\ndefs:\n  hello:\n    kind: code\n    output: !str\n    code: 'return \"Hello {{who}}\"'\n",
      "acme/greeter.yaml": "id: acme_greeter\ntemplate: ../lib/greeter\nfill: {who: Acme}\n",
      "acme/main.yaml": "id: main\nname: main\nuses:\n  g: ./greeter\nnodes:\n  a: {kind: call, call: {g: hello}}\noutput: ${a.output}\n",
    });
    expect(await outputOf(await load("acme/main.yaml"))).toBe("Hello Acme");
  });
});
