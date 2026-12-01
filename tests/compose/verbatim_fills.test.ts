/**
 * A verbatim fill (a host's value, a `--fill` value, an `!include(str)` fill) is never read as a
 * text template, in any field, whole or spliced into text; a field that holds an expression
 * written in the flow refuses it.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ComposedFlow } from "../../src/compose/build/pipeline.ts";
import { ScriptedModel } from "../../src/llm/testing.ts";
import { runFlow } from "../../src/run.ts";
import { loadErrorAsync } from "../helpers/declarations.ts";
import { fillsOf, loadFilled } from "../helpers/fills.ts";
import { NO_ENV, serving, textReply } from "../helpers/run_state_fixtures.ts";

let tmp: string;
beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "yian-verbatim-")));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

/** `lines` (entries under `fill:`) as a host's fills. */
const host = (lines: string) => fillsOf(lines, { verbatim: true });

/** Run `flow` on `inputs` and return its output. */
async function outputOf(flow: ComposedFlow, inputs: Record<string, unknown> = {}): Promise<unknown> {
  const result = await runFlow(flow, inputs, { env: NO_ENV, numWorkers: 0 });
  expect(result.status, result.failure?.message).toBe("succeeded");
  return result.output;
}

/** Run `flow`'s agent with `q: Q` and return each message's role and text it sent. */
async function sent(flow: ComposedFlow): Promise<[string, string][]> {
  const model = new ScriptedModel([textReply("ok")], { provider: "openai", model: "gpt-test" });
  const result = await runFlow(flow, { q: "Q" }, { env: NO_ENV, numWorkers: 0, models: serving(model) });
  expect(result.status, result.failure?.message).toBe("succeeded");
  return model.requests[0]!.messages.map((message) => [message.role, message.text()]);
}

/** A flow whose agent `a` reads `q`, with `body` (YAML lines) under the node. */
const agent = (body: string) =>
  "id: f\nname: f\nllm_config: {provider: openai, model: gpt-test}\ninput:\n  q: !str\nnodes:\n  a:\n    kind: agent\n" +
  `    input:\n      q: \${input.q}\n${body}    output: !str\noutput: \${a.output}\n`;

/** A flow whose code node `c` returns `ret`, with `body` (YAML lines) under the node. */
const code = (body: string, ret: string) =>
  `id: f\nname: f\ninput:\n  q: !str\nnodes:\n  c:\n    kind: code\n${body}    output: !str\n    code: return ${ret}\noutput: \${c.output}\n`;

describe("spliced verbatim parts", () => {
  test("a prompt sends a verbatim part as given, and reads its own spans", async () => {
    const flow = await loadFilled(agent('    prompt: "Ask {{c}} about ${q}"\n'), host("  c: 'A $$ ${q}'\n"), tmp);
    expect((await sent(flow)).at(-1)).toEqual(["user", "Ask A $$ ${q} about Q"]);
  });

  test("a list prompt's message sends a verbatim part as given", async () => {
    const flow = await loadFilled(agent('    prompt:\n      - user: "Ask {{c}} about ${q}"\n'), host("  c: '$${x}'\n"), tmp);
    expect((await sent(flow)).at(-1)).toEqual(["user", "Ask $${x} about Q"]);
  });

  test("a mapping binding reads a verbatim part as given", async () => {
    const flow = await loadFilled(code('    input:\n      x: {k: "v {{c}} ${input.q}"}\n', "inputs.x.k"), host("  c: '$${y}'\n"), tmp);
    expect(await outputOf(flow, { q: "Q" })).toBe("v $${y} Q");
  });

  test("a span-free mapping binding reads a verbatim part as given", async () => {
    const flow = await loadFilled(code('    input:\n      x: {k: "v {{c}}"}\n', "inputs.x.k"), host("  c: 'a $$ b'\n"), tmp);
    expect(await outputOf(flow, { q: "Q" })).toBe("v a $$ b");
  });
});

describe("untagged bindings and outputs", () => {
  test("an untagged binding a host fills whole is text", async () => {
    const flow = await loadFilled(code("    input:\n      x: {{v}}\n", "inputs.x"), host("  v: 'a $$ ${input.q}'\n"), tmp);
    expect(await outputOf(flow, { q: "Q" })).toBe("a $$ ${input.q}");
  });

  test("an untagged binding reads a spliced verbatim part as given", async () => {
    const flow = await loadFilled(code('    input:\n      x: "{{v}} ${input.q}"\n', "inputs.x"), host("  v: '$${y}'\n"), tmp);
    expect(await outputOf(flow, { q: "Q" })).toBe("$${y} Q");
  });

  test("a host's text shaped like the retired `Type = value` form is text", async () => {
    const flow = await loadFilled(code("    input:\n      x: {{v}}\n", "inputs.x"), host("  v: int = 5\n"), tmp);
    expect(await outputOf(flow, { q: "Q" })).toBe("int = 5");
  });

  test("the flow's output, whole or a field, a host fills is text", async () => {
    const whole = await loadFilled("id: f\nname: f\ninput:\n  q: !str\nnodes: {}\noutput: {{v}}\n", host("  v: '${input.q}'\n"), tmp);
    expect(await outputOf(whole, { q: "Q" })).toBe("${input.q}");
    const field = await loadFilled("id: f\nname: f\ninput:\n  q: !str\nnodes: {}\noutput: {k: {{v}}}\n", host("  v: '${input.q}'\n"), tmp);
    expect(await outputOf(field, { q: "Q" })).toEqual({ k: "${input.q}" });
  });
});

describe("expression fields", () => {
  const REFUSED = "a verbatim fill (from code, --fill or `!include(str)`) can't give it; fill it from a filling file or --fill-file";

  test.each([
    ["a flow assert", "id: f\nname: f\ninput:\n  flag: !bool\nnodes: {}\nasserts: [{{a}}]\noutput: x\n", "`asserts:` holds assertions, written in the flow"],
    [
      "a case's when:",
      "id: f\nname: f\ninput:\n  flag: !bool\nnodes:\n  gate:\n    kind: case\n    cases:\n      - when: {{a}}\n        then: y\n    else: n\n  y: !str yes\n  n: !str no\noutput: ${gate.output}\n",
      "`when:` holds a condition, written in the flow",
    ],
    [
      "a case's when: with a spliced part",
      "id: f\nname: f\ninput:\n  flag: !bool\nnodes:\n  gate:\n    kind: case\n    cases:\n      - when: \"{{a}} and ${input.flag}\"\n        then: y\n    else: n\n  y: !str yes\n  n: !str no\noutput: ${gate.output}\n",
      "`when:` holds a condition, written in the flow",
    ],
  ])("%s refuses a verbatim fill", async (_, template, head) => {
    const error = await loadErrorAsync(loadFilled(template, host("  a: '${input.flag}'\n"), tmp));
    expect(error.message).toBe(`${head}; ${REFUSED}`);
  });

  test("a number fill isn't text and carries no mark, so a case's when: takes it", async () => {
    const template =
      "id: f\nname: f\ninput:\n  n: !int\nnodes:\n  gate:\n    kind: case\n    on: ${input.n}\n    cases:\n      - when: {{a}}\n" +
      "        then: y\n    else: z\n  y: !str yes\n  z: !str no\noutput: ${gate.output}\n";
    expect(await outputOf(await loadFilled(template, host("  a: 2\n"), tmp), { n: 2n })).toBe("yes");
  });

  test("a lone list prompt item a host gives names the fix without !include", async () => {
    const error = await loadErrorAsync(loadFilled(agent("    prompt: [{{m}}]\n"), host("  m: hi\n"), tmp));
    expect(error.message).toContain("put the text under `user:`");
  });
});
