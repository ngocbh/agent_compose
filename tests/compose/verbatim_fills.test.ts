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
import { SourceDocument } from "../../src/compose/source/document.ts";
import { ScriptedModel } from "../../src/llm/testing.ts";
import type { AgentNode } from "../../src/nodes/agent/node.ts";
import type { CodeNode } from "../../src/nodes/code/node.ts";
import { runFlow } from "../../src/run.ts";
import { loadErrorAsync } from "../helpers/declarations.ts";
import { fillsOf, IN_CODE, IN_DIRECTIVE, loadFilled, P5 } from "../helpers/fills.ts";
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

  test("a host's text spliced into an untagged binding is text, with or without a $", async () => {
    const flow = await loadFilled(code("    input:\n      x: int{{v}}\n", "inputs.x"), host("  v: ' = 5'\n"), tmp);
    expect(await outputOf(flow, { q: "Q" })).toBe("int = 5");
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
  const REFUSED = "a verbatim fill (from code, --fill or `!include(str)`) can't give it; give the text as typed instead: in a filling file, from --fill-file, or by `!include`";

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

describe("every fillable field", () => {
  const V = "VB a $$ b $${x}";
  const HOST_V = host("  v: 'VB a $$ b $${x}'\n");

  /** The text of the last message `f`'s agent sent. */
  const lastSent = async (f: ComposedFlow) => (await sent(f)).at(-1)![1];
  /** The text of the first message `f`'s agent sent: its system prompt. */
  const firstSent = async (f: ComposedFlow) => (await sent(f))[0]![1];
  /** `f`'s output, run with `q: Q`. */
  const output = (f: ComposedFlow) => outputOf(f, { q: "Q" });
  /** `f`'s output, run with no input. */
  const bare = (f: ComposedFlow) => outputOf(f);
  /** Field `k` of `f`'s output, a record. */
  const outputK = async (f: ComposedFlow) => ((await outputOf(f)) as { k: string }).k;
  /** The first item of `f`'s output, a list. */
  const firstOutput = async (f: ComposedFlow) => ((await outputOf(f, { q: "Q" })) as string[])[0];
  /** The model `f`'s agent `a` is configured with. */
  const model = (f: ComposedFlow) => (f.compiled.nodes.get("a") as AgentNode).llmConfig?.["model"];
  /** The code node `c` of `f`. */
  const codeNode = (f: ComposedFlow) => f.compiled.nodes.get("c") as CodeNode;

  /**
   * A flow whose map node `m` calls the def `echo` once, its `input:` binding `x` written `binding`;
   * its output is the list of what `echo` returns. A map reads its `input:` the same way whichever
   * callable it runs, a tool or a def.
   */
  const mapped = (binding: string) =>
    "id: f\nname: f\ninput:\n  q: !str\ndefs:\n  echo:\n    input:\n      x: !str\n    nodes:\n      v:\n        kind: code\n" +
    "        input:\n          x: ${input.x}\n        output: !str\n        code: return inputs.x\n    output: ${v.output}\n" +
    `nodes:\n  m:\n    kind: map\n    over: [1]\n    call: echo\n    input:\n      x: ${binding}\noutput: \${m.output}\n`;

  test.each([
    ["prompt", agent("    prompt: {{v}}\n"), lastSent, V],
    ["prompt, spliced", agent('    prompt: "<{{v}}>"\n'), lastSent, `<${V}>`],
    ["system_prompt", agent("    system_prompt: {{v}}\n    prompt: hi\n"), firstSent, V],
    ["system_prompt, spliced", agent('    system_prompt: "<{{v}}>"\n    prompt: hi\n'), firstSent, `<${V}>`],
    ["a list prompt's user:", agent("    prompt:\n      - user: {{v}}\n"), lastSent, V],
    ["a list prompt's user:, spliced", agent('    prompt:\n      - user: "<{{v}}>"\n'), lastSent, `<${V}>`],
    ["a binding", code("    input:\n      x: {{v}}\n", "inputs.x"), output, V],
    ["a binding, spliced", code('    input:\n      x: "<{{v}}>"\n', "inputs.x"), output, `<${V}>`],
    ["a tagged binding", code("    input:\n      x: !str {{v}}\n", "inputs.x"), output, V],
    ["a tagged binding, spliced", code('    input:\n      x: !str "<{{v}}>"\n', "inputs.x"), output, `<${V}>`],
    ["a map node's input:", mapped("{{v}}"), firstOutput, V],
    ["a map node's input:, spliced", mapped('"<{{v}}>"'), firstOutput, `<${V}>`],
    ["the flow's output", "id: f\nname: f\nnodes: {}\noutput: {{v}}\n", bare, V],
    ["the flow's output, spliced", 'id: f\nname: f\nnodes: {}\noutput: "<{{v}}>"\n', bare, `<${V}>`],
    ["a field of the flow's output:", "id: f\nname: f\nnodes: {}\noutput: {k: {{v}}}\n", outputK, V],
    ["a field of the flow's output:, spliced", 'id: f\nname: f\nnodes: {}\noutput: {k: "<{{v}}>"}\n', outputK, `<${V}>`],
    ["a value entry", "id: f\nname: f\nnodes:\n  e: !str {{v}}\noutput: ${e.output}\n", bare, V],
    ["a value entry, spliced", 'id: f\nname: f\nnodes:\n  e: !str "<{{v}}>"\noutput: ${e.output}\n', bare, `<${V}>`],
    ["an llm_config field", agent("    llm_config: {provider: openai, model: {{v}}}\n    prompt: hi\n"), model, V],
    ["an llm_config field, spliced", agent('    llm_config: {provider: openai, model: "<{{v}}>"}\n    prompt: hi\n'), model, `<${V}>`],
    ["an env value", code("    env: {note: {{v}}}\n", '"x"'), (f: ComposedFlow) => codeNode(f).env?.["note"], V],
    ["an env value, spliced", code('    env: {note: "<{{v}}>"}\n', '"x"'), (f: ComposedFlow) => codeNode(f).env?.["note"], `<${V}>`],
    ["description", "id: f\nname: f\ndescription: {{v}}\nnodes: {}\noutput: x\n", (f: ComposedFlow) => f.description, V],
    ["description, spliced", 'id: f\nname: f\ndescription: "<{{v}}>"\nnodes: {}\noutput: x\n', (f: ComposedFlow) => f.description, `<${V}>`],
    ["an input default", "id: f\nname: f\ninput:\n  x: !str {{v}}\nnodes: {}\noutput: ${input.x}\n", bare, V],
    ["an input default, spliced", 'id: f\nname: f\ninput:\n  x: !str "<{{v}}>"\nnodes: {}\noutput: ${input.x}\n', bare, `<${V}>`],
    ["a variable", agent("    variables:\n      w: !str {{v}}\n    prompt: ${w}\n"), lastSent, V],
    ["a variable, spliced", agent('    variables:\n      w: !str "<{{v}}>"\n    prompt: ${w}\n'), lastSent, `<${V}>`],
    ["node_name", code("    node_name: {{v}}\n", '"x"'), (f: ComposedFlow) => codeNode(f).title, V],
    ["node_name, spliced", code('    node_name: "<{{v}}>"\n', '"x"'), (f: ComposedFlow) => codeNode(f).title, `<${V}>`],
  ] as [string, string, (f: ComposedFlow) => unknown, string][])("%s reads a host's value as given", async (_, template, read, want) => {
    expect(await read(await loadFilled(template, HOST_V, tmp))).toBe(want);
  });

  test.each([
    ["code, whole", "id: f\nname: f\nnodes:\n  c:\n    kind: code\n    output: !str\n    code: {{v}}\noutput: ${c.output}\n"],
    ["code, spliced", "id: f\nname: f\nnodes:\n  c:\n    kind: code\n    output: !str\n    code: 'return \"<{{v}}>\"'\noutput: ${c.output}\n"],
  ])("%s refuses a host's value: host data never becomes code", async (_, template) => {
    expect((await loadErrorAsync(loadFilled(template, HOST_V, tmp))).message).toBe(IN_CODE);
  });
});

describe("probe p5: a plain call(...) with a text hole", () => {
  test("a host's value is refused at load; it never writes the call's arguments", async () => {
    expect((await loadErrorAsync(loadFilled(P5, host('  v: "one, b=two"\n'), tmp))).message).toBe(IN_DIRECTIVE);
  });

  test("an authored fill is typed in, so it does write them, as the flow author's own text", async () => {
    expect(await outputOf(await loadFilled(P5, fillsOf('  v: "one, b=two"\n'), tmp))).toBe("a=one b=two");
  });

  test("quoted, the call is text, and a host's value fills it as text", async () => {
    const quoted = P5.replace("x: call(helper, a={{v}})", 'x: "call(helper, a={{v}})"');
    expect(await outputOf(await loadFilled(quoted, host('  v: "one, b=two"\n'), tmp))).toBe("call(helper, a=one, b=two)");
  });
});

describe("case branches", () => {
  /** A flow whose case `g` runs the def `helper` or the value entry `n`, its `then:` written `branch`. */
  const routed = (branch: string) =>
    "id: f\nname: f\ninput:\n  flag: !bool\ndefs:\n  helper:\n    input:\n      a: !str ''\n    nodes:\n      v:\n" +
    "        kind: code\n        input:\n          a: ${input.a}\n        output: !str\n        code: return 'HELPER a=' + inputs.a\n" +
    `    output: \${v.output}\nnodes:\n  g:\n    kind: case\n    cases:\n      - when: \${input.flag}\n        then: ${branch}\n` +
    "    else: n\n  n: !str no\noutput: ${g.output}\n";
  const BRANCH = "case node 'g' then: a branch names a node or makes a `call(...)`; put the value in an entry in `nodes:` and name that entry";

  test.each([
    ["a call(...)", "{{v}}", "  v: call(helper, a=injected)\n"],
    ["a node's name", "{{v}}", "  v: n\n"],
    ["a node's name, spliced", "x{{v}}", "  v: n\n"],
  ])("a host's value at then: is text, never %s", async (_, branch, lines) => {
    const template = routed(branch).replace("  n: !str no\n", "  n: !str no\n  xn: !str xno\n");
    expect((await loadErrorAsync(loadFilled(template, host(lines), tmp))).message).toBe(BRANCH);
  });

  test("an authored fill at then: is typed in, so it makes the call", async () => {
    const flow = await loadFilled(routed("{{v}}"), fillsOf("  v: call(helper, a=authored)\n"), tmp);
    expect(await outputOf(flow, { flag: true })).toBe("HELPER a=authored");
  });
});

describe("!include fills at tagged holes", () => {
  /** The fills an `!include` in a filling gives, `n` reading `text`. */
  const included = (text: string) =>
    SourceDocument.parseFilling("fill:\n  n: !include n.md\n", "f.yaml", new Map([["n.md", text]])).fills("fill");

  test.each([
    ["a flow input's default", "id: f\nname: f\ninput:\n  w: !str {{n}}\nnodes: {}\noutput: ${input.w}\n"],
    ["a value entry", "id: f\nname: f\nnodes:\n  e: !str {{n}}\noutput: ${e.output}\n"],
  ])("%s takes the included text as the tag's value", async (_, template) => {
    expect(await outputOf(await loadFilled(template, included("Ada"), tmp))).toBe("Ada");
  });

  test("an agent variable takes the included text", async () => {
    const flow = await loadFilled(agent("    variables:\n      company: !str {{n}}\n    prompt: for ${company}\n"), included("Acme"), tmp);
    expect((await sent(flow)).at(-1)).toEqual(["user", "for Acme"]);
  });

  test("an !include gives text, so a tag that isn't text refuses it, naming the !include", async () => {
    const error = await loadErrorAsync(loadFilled("id: f\nname: f\nnodes:\n  n: !int {{n}}\noutput: ${n.output}\n", included("2"), tmp));
    expect(error.message).toBe("'n': `!include n.md` gives text, which is not a valid int; write the value in the filling instead");
  });
});
