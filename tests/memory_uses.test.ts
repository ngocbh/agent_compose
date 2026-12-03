/**
 * `memoryUses` reads, from a loaded flow and with nothing run, the memory tools a flow can call on
 * each memory input: its own agents' and TOOL nodes', and those of every child flow a `call`,
 * `loop` or `map` wires the memory into, under the child's own name for it.
 */

import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Flow } from "../src/compile/model.ts";
import type { ComposedFlow } from "../src/compose/build/pipeline.ts";
import { loadFlow, loadFlowSource } from "../src/compose/loader.ts";
import { memoryUses } from "../src/flow_inputs.ts";
import { MemoryBase, type MemoryContract, type MemorySession } from "../src/memory/base.ts";

const dir = mkdtempSync(join(tmpdir(), "yian-memory-uses-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Every FileMemory tool, sorted. */
const FILE_TOOLS = ["append", "create", "delete", "edit", "list", "read", "rewrite", "search"];

/** A host's own memory type: one write tool and one read tool. */
class Journal extends MemoryBase {
  static override readonly contract: MemoryContract = {
    type: "Journal",
    tools: [
      { name: "record", write: true, description: "Record a trade.", parameters: { type: "object" } },
      { name: "recall", write: false, description: "Read the trades.", parameters: { type: "object" } },
    ],
  };
  override open(): Promise<MemorySession> {
    throw new Error("never opened");
  }
  override async reset(): Promise<void> {}
}

test("memoryUses lists, by memory input in order, the tools its agents and TOOL nodes call, sorted, and whether one writes", async () => {
  const flow = await loadFlow(`id: direct
name: direct
input:
  q: !str
  notes: !FileMemory
  lessons: !FileMemory
  cases: !VectorDBMemory
  extra: !Optional(FileMemory)
  idle: !FileMemory
defs:
  shout:
    description: Shout a text back.
    input:
      text: !str
    nodes:
      loud: !str \${input.text}
    output: \${loud.output}
nodes:
  look:
    kind: call
    call: {notes: search}
    input: {query: "\${input.q}"}
  answer:
    kind: agent
    input: {q: "\${input.q}", found: "\${look.output}"}
    tools: [{notes: [read, list]}, lessons, {cases: [search, add]}, {extra: [list]}, shout]
    prompt: "\${q} \${found}"
    output: !str
output: \${answer.output}
`);
  const uses = memoryUses(flow);
  expect(uses).toEqual({
    notes: { tools: ["list", "read", "search"], writes: false },
    lessons: { tools: FILE_TOOLS, writes: true },
    cases: { tools: ["add", "search"], writes: true },
    extra: { tools: ["list"], writes: false },
    idle: { tools: [], writes: false },
  });
  expect(Object.keys(uses)).toEqual(["notes", "lessons", "cases", "extra", "idle"]);
});

test("memoryUses follows a memory into each call, loop and map child it is wired into, under the child's own name", async () => {
  const flow = await loadFlow(`id: parent
name: parent
input:
  notes: !FileMemory
  other: !FileMemory
  items: !list(str)
defs:
  keep:
    input:
      m: !FileMemory
      n: !FileMemory
    nodes:
      add:
        kind: call
        call: {n: append}
        input: {path: a.md, text: hi}
      deeper:
        kind: call
        call: peek
        input:
          p: \${input.m}
    output: \${add.output}
  peek:
    input:
      p: !FileMemory
    nodes:
      look:
        kind: call
        call: {p: read}
        input: {path: a.md}
    output: \${look.output}
nodes:
  first:
    kind: call
    call: keep
    input:
      m: \${input.other}
      n: \${input.notes}
  turns:
    kind: loop
    times: 2
    input:
      mm: \${input.notes}
      said: !str ""
    nodes:
      talk:
        kind: agent
        input: {mm: "\${input.mm}"}
        tools: [{mm: [edit]}]
        prompt: Tidy.
        output: !str
    output:
      said: \${talk.output}
  each:
    kind: map
    over: \${input.items}
    call: {other: search}
    input: {query: "\${item}"}
output: \${first.output}
`);
  // `notes` is `keep`'s `n` and the loop body's `mm`; `other` is `keep`'s `m`, which `peek` reads as `p`.
  expect(memoryUses(flow)).toEqual({
    notes: { tools: ["append", "edit"], writes: true },
    other: { tools: ["read", "search"], writes: false },
  });
});

test("memoryUses lists a tool once when a memory reaches one child twice: at two call sites, or as two of its inputs", async () => {
  const flow = await loadFlow(`id: twice
name: twice
input:
  notes: !FileMemory
defs:
  keep:
    input:
      m: !FileMemory
      n: !FileMemory
    nodes:
      look:
        kind: call
        call: {m: read}
        input: {path: a.md}
      ask:
        kind: agent
        input: {seen: "\${look.output}"}
        tools: [{n: [read, append]}]
        prompt: "\${seen}"
        output: !str
    output: \${ask.output}
nodes:
  first:
    kind: call
    call: keep
    input:
      m: \${input.notes}
      n: \${input.notes}
  again:
    kind: call
    call: keep
    input:
      m: \${input.notes}
      n: \${input.notes}
output: \${again.output}
`);
  expect(memoryUses(flow)).toEqual({ notes: { tools: ["append", "read"], writes: true } });
});

test("memoryUses counts a library's defs as a flow reaches them, and only those", async () => {
  writeFileSync(
    join(dir, "notebook.yaml"),
    `id: notebook
name: notebook
defs:
  reader:
    input:
      m: !FileMemory
    nodes:
      look:
        kind: call
        call: {m: read}
        input: {path: a.md}
    output: \${look.output}
  writer:
    input:
      m: !FileMemory
    nodes:
      add:
        kind: call
        call: {m: append}
        input: {path: a.md, text: hi}
    output: \${add.output}
`,
  );
  const flow = await loadFlow(
    `id: reads
name: reads
input:
  notes: !FileMemory
uses:
  notebook: ./notebook
nodes:
  look:
    kind: call
    call: {notebook: reader}
    input:
      m: \${input.notes}
output: \${look.output}
`,
    { searchPaths: [dir] },
  );
  expect(memoryUses(flow)).toEqual({ notes: { tools: ["read"], writes: false } });
});

test("memoryUses reads a filled flow template: the template's memory inputs, with the tools a fill grants", async () => {
  const template = `id: triage
name: Triage
input:
  issue: !str
  notes: !FileMemory
  profile: !FileMemory
nodes:
  triage:
    kind: agent
    input:
      issue: \${input.issue}
      profile: \${input.profile}
    tools: {{tools}}
    prompt: "Triage \${issue} for \${profile}."
    output: !str
output: \${triage.output}
`;
  writeFileSync(join(dir, "triage.yaml"), template);
  const filling = `id: kai_triage
template: ./triage
fill:
  tools: [{notes: [read, append]}, {profile: [read]}]
`;
  const expected = {
    notes: { tools: ["append", "read"], writes: true },
    profile: { tools: ["read"], writes: false },
  };
  expect(memoryUses(await loadFlow(filling, { searchPaths: [dir] }))).toEqual(expected);
  const filled = await loadFlow(template, {
    searchPaths: [dir],
    fill: { tools: [{ notes: ["read", "append"] }, { profile: ["read"] }] },
  });
  expect(memoryUses(filled)).toEqual(expected);
});

test("memoryUses reads a host memory type's tools and their write flags from its class", async () => {
  const text = `id: trades
name: trades
input:
  j: !Journal
  k: !Journal
nodes:
  trade:
    kind: agent
    tools: [j, {k: [recall]}]
    prompt: Trade.
    output: !str
output: \${trade.output}
`;
  const flow = await loadFlow(text, { memoryTypes: [Journal] });
  expect(memoryUses(flow)).toEqual({
    j: { tools: ["recall", "record"], writes: true },
    k: { tools: ["recall"], writes: false },
  });
  // A recorded flow is compiled again without its host's classes, so their tools are unknown.
  const recorded = await loadFlowSource(flow.source!);
  expect(() => memoryUses(recorded)).toThrow(RangeError);
  expect(() => memoryUses(recorded)).toThrow(
    "memory input 'j' is a Journal, a type this flow wasn't loaded with; pass its class in memoryTypes",
  );
});

test("memoryUses ends on a cycle of child flows, which only a graph built in code can hold: a load refuses recursion", async () => {
  const flow = await loadFlow(`id: cycle
name: cycle
input:
  notes: !FileMemory
defs:
  again:
    input:
      m: !FileMemory
    nodes:
      add:
        kind: call
        call: {m: append}
        input: {path: a.md, text: hi}
      more:
        kind: call
        call: stop
        input:
          m: \${input.m}
    output: \${add.output}
  stop:
    input:
      m: !FileMemory
    nodes:
      look:
        kind: call
        call: {m: read}
        input: {path: a.md}
    output: \${look.output}
nodes:
  first:
    kind: call
    call: again
    input:
      m: \${input.notes}
output: \${first.output}
`);
  expect(memoryUses(flow)).toEqual({ notes: { tools: ["append", "read"], writes: true } });
  // `again`'s `more` now runs `again` itself, in place of `stop`.
  const again = flow.compiled.nodes.get("first")!.originChildren()[0] as Flow;
  again.nodes.get("more")!.setOriginChildren([again]);
  expect(memoryUses(flow)).toEqual({ notes: { tools: ["append"], writes: true } });
});

test("memoryUses refuses a library and a value that isn't a flow", async () => {
  const lib = await loadFlow(`id: lib
name: lib
defs:
  one:
    input:
      m: !FileMemory
    nodes:
      look:
        kind: call
        call: {m: read}
        input: {path: a.md}
    output: \${look.output}
`);
  expect(() => memoryUses(lib)).toThrow(RangeError);
  expect(() => memoryUses({} as ComposedFlow)).toThrow(new TypeError("memoryUses expects a ComposedFlow"));
});
