/**
 * Fillings under a host's child resolver: a flow template's refs go to it with `from`, the
 * flow template's folder; a host child is recorded under the file that named it; a flow template's
 * `system.paths` is refused; a host child's `template:` refs are held to the code root.
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import { flowFingerprint } from "../../src/compile/manifest.ts";
import { type ChildResolver, loadFlow, loadFlowSource } from "../../src/compose/loader.ts";
import { loadErrorAsync } from "../helpers/declarations.ts";
import { writeTree } from "../helpers/fillings_example.ts";
import { NO_ENV } from "../helpers/run_state_fixtures.ts";

let tmp: string;
beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "yian-fillings-hosts-")));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

/** Write each of `files` under `tmp`. */
const write = (files: Readonly<Record<string, string>>) => writeTree(tmp, files);

const HELPER = 'id: helper\nname: helper\ninput:\n  x: !str\nnodes:\n  v: !str "${input.x}"\noutput: ${v.output}\n';
const BASE = 'id: base\nname: base\nuses:\n  h: ./helper\nnodes:\n  a: {kind: call, call: h, input: {x: "{{x}}"}}\noutput: ${a.output}\n';
const RUN = "id: run\ntemplate: ../t/base\nfill: {x: hi}\n";

/** A host resolver that loads each child from `from`, as a host adopting `from` does, and the calls it got. */
function hostResolver() {
  const seen: [string, string | null, string][] = [];
  const childResolver: ChildResolver = async (path, version, from) => {
    seen.push([path, version, from]);
    const label = `${path.replace(/^\.\//, "")}.yaml`;
    return loadFlow(readFileSync(join(from, label), "utf8"), { searchPaths: [from], sourceLabel: label, env: NO_ENV });
  };
  return { childResolver, seen };
}

/** Load `text` (default `RUN`) as the file `f/run.yaml` under `childResolver`. */
const loadRun = (childResolver: ChildResolver, text = RUN) =>
  loadFlow(text, { childResolver, baseDir: join(tmp, "f"), sourceLabel: "run.yaml", env: NO_ENV });

test("a flow template's ref reaches the host's resolver with the flow template's real folder", async () => {
  write({ "t/base.yaml": BASE, "t/helper.yaml": HELPER, "f/.keep": "" });
  const { childResolver, seen } = hostResolver();
  await loadRun(childResolver);
  expect(seen).toEqual([["./helper", null, join(tmp, "t")]]);
});

test("a plain flow's ref reaches the host's resolver with the flow's own folder", async () => {
  write({ "f/helper.yaml": HELPER });
  const { childResolver, seen } = hostResolver();
  await loadRun(childResolver, BASE.replace('"{{x}}"', "hi"));
  expect(seen).toEqual([["./helper", null, join(tmp, "f")]]);
});

test("a host child is recorded under the flow template that named it, and a resume finds it there", async () => {
  write({ "t/base.yaml": BASE, "t/helper.yaml": HELPER, "f/.keep": "" });
  const flow = await loadRun(hostResolver().childResolver);
  const source = flow.source!;
  const template = relative(source.dir, join(tmp, "t/base.yaml"));
  expect(Object.keys(source.files[source.root]!.refs)).toEqual(["template:../t/base"]);
  expect(Object.keys(source.files[template]!.refs)).toEqual(["./helper"]);
  // The resume has no resolver: it reads the child from the flow template's own refs.
  const again = await loadFlowSource(source, { env: NO_ENV });
  expect(flowFingerprint(again.compiled)).toBe(flowFingerprint(flow.compiled));
});

test("a flow template's system.paths is refused under a host resolver, at system.paths", async () => {
  write({ "t/base.yaml": `system:\n  paths: [lib]\n${BASE}`, "f/.keep": "" });
  const error = await loadErrorAsync(loadRun(async () => { throw new Error("unused"); }));
  expect(error.message).toBe(
    "a flow template's `system.paths` isn't searched under a host's child resolver; write its uses: refs relative to the flow template",
  );
  expect([error.diagnostic.frames[0]!.label, error.diagnostic.frames[0]!.range.startLine]).toEqual(["../t/base.yaml", 2]);
});

test("a host child whose flow template is outside the code root is refused", async () => {
  write({
    "root/main.yaml": "id: main\nname: main\nuses:\n  k: ./kid\nnodes:\n  a: {kind: call, call: k}\noutput: ${a.output}\n",
    "root/kid.yaml": "id: kid\ntemplate: ../out/greet\nfill: {who: Ada}\n",
    "out/greet.yaml": 'id: greet\nname: greet\nnodes:\n  v: !str "Hello {{who}}"\noutput: ${v.output}\n',
  });
  // The host loads its child under no root, so only the parent's check sees where its flow template is.
  const root = join(tmp, "root");
  const main = readFileSync(join(root, "main.yaml"), "utf8");
  const error = await loadErrorAsync(
    loadFlow(main, { childResolver: hostResolver().childResolver, baseDir: root, codeRoot: root, sourceLabel: "main.yaml", env: NO_ENV }),
  );
  expect(error.message).toBe("kid.yaml: `template:` file '../out/greet.yaml' is outside the code root; include a file inside it");
});

test("a host child that leaves a hole open says to import a filling of it", async () => {
  write({
    "f/kid.yaml": "id: kid\ntemplate: ./greet\nfill: {who: Ada}\n",
    "f/greet.yaml": 'id: greet\nname: greet\nnodes:\n  v: !str "Hello {{who}} {{x}}"\noutput: ${v.output}\n',
  });
  const main = "id: main\nname: main\nuses:\n  k: ./kid\nnodes:\n  a: {kind: call, call: k}\noutput: ${a.output}\n";
  const error = await loadErrorAsync(loadRun(hostResolver().childResolver, main));
  expect([error.diagnostic.code, error.message]).toEqual(["compose.flow_template", "kid.yaml is a flow template; fill x; import a filling of it"]);
});
