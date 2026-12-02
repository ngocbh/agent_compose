/** `inspectTemplate` reads a flow template's chain without compiling it: its layers, id, inputs, holes and who filled each, and the filled top level. */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { liveTop } from "../../src/compose/loader.ts";
import { ACME } from "../helpers/fillings_example.ts";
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
