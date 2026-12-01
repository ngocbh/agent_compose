/** A filled flow's source records every file of its chain under `template:<ref>`, and a load from the source compiles the same flow without reading disk. */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";

import { flowFingerprint } from "../../src/compile/manifest.ts";
import { loadFlow, loadFlowSource } from "../../src/compose/loader.ts";
import type { AgentNode } from "../../src/nodes/agent/node.ts";
import { loadErrorAsync } from "../helpers/declarations.ts";
import { ACME, EXAMPLE, TRIAGE, writeTree } from "../helpers/fillings_example.ts";
import { NO_ENV } from "../helpers/run_state_fixtures.ts";

let tmp: string;
beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "yian-fillings-replay-")));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

/** Write each of `files` under `tmp`. */
const write = (files: Readonly<Record<string, string>>) => writeTree(tmp, files);

/** Load the person's filling, `acme/people/kai/sops/triage.yaml`, as `yian run` does. */
function loadKai() {
  const path = join(tmp, "acme/people/kai/sops/triage.yaml");
  return loadFlow(readFileSync(path, "utf8"), { searchPaths: [dirname(path)], sourceLabel: "triage.yaml", env: NO_ENV });
}

test("the source holds the chain, each filling's template: ref pointing at the next file", async () => {
  write(EXAMPLE);
  const source = (await loadKai()).source!;
  const key = (file: string) => relative(source.dir, join(tmp, file));
  expect(source.files[source.root]!.refs).toEqual({ "template:../../../sops/triage@1": key("acme/sops/triage.yaml") });
  expect(source.files[key("acme/sops/triage.yaml")]!.refs).toEqual({ "template:../../shared/sops/triage@1": key("shared/sops/triage.yaml") });
  expect(source.files[key("shared/sops/triage.yaml")]!.text).toBe(TRIAGE);
});

test("a load from the source compiles the same fingerprint, with the files gone from disk", async () => {
  write(EXAMPLE);
  const flow = await loadKai();
  rmSync(join(tmp, "shared"), { recursive: true });
  const again = await loadFlowSource(flow.source!, { env: NO_ENV });
  expect(flowFingerprint(again.compiled)).toBe(flowFingerprint(flow.compiled));
  expect([again.compiled.flowId, again.name, again.version]).toEqual(["kai_triage", "Acme triage", null]);
});

test("a filling's own !include is recorded in its refs, and a resume reads it from the run", async () => {
  write({ ...EXAMPLE, "acme/sops/triage.yaml": ACME.replace("company: Acme", "company: !include company.md"), "acme/sops/company.md": "Acme Corp" });
  const flow = await loadKai();
  const source = flow.source!;
  const key = (file: string) => relative(source.dir, join(tmp, file));
  expect(source.files[key("acme/sops/triage.yaml")]!.refs).toEqual({
    "include:company.md": key("acme/sops/company.md"),
    "template:../../shared/sops/triage@1": key("shared/sops/triage.yaml"),
  });
  rmSync(join(tmp, "acme"), { recursive: true });
  const again = await loadFlowSource(source, { env: NO_ENV });
  expect(flowFingerprint(again.compiled)).toBe(flowFingerprint(flow.compiled));
  expect((again.compiled.nodes.get("triage") as AgentNode).prompt).toBe("Triage ${issue} for Acme Corp.");
});

test("a template: ref a source doesn't record is refused at it", async () => {
  write(EXAMPLE);
  const source = (await loadKai()).source!;
  const files = { ...source.files, [source.root]: { ...source.files[source.root]!, refs: {} } };
  const error = await loadErrorAsync(loadFlowSource({ ...source, files }, { env: NO_ENV }));
  expect(error.message).toBe(
    "`template:` file '../../../sops/triage.yaml' is not among the recorded files; record it under the including " +
      "file's `template:../../../sops/triage@1` ref (chain: triage.yaml)",
  );
});
