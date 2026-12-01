/**
 * Fillings under a host's child resolver: a flow template's refs go to it with `from`, the
 * flow template's folder; a host child is recorded under the file that named it; a flow template's
 * `system.paths` is refused; a host child's `template:` refs are held to the code root.
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type ChildResolver, loadFlow } from "../../src/compose/loader.ts";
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
