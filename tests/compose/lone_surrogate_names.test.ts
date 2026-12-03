/**
 * A mapping key can hold a lone surrogate (YAML's `"\ud83d"` escape writes one). A load message
 * that shows such a key, or the node id or name it becomes, escapes it as `reprText` does, so the
 * diagnostic is well-formed text that `yian check --json` can write. A node input or flow output
 * named so is refused at its key, since a run log can't write the name.
 */

import { expect, test } from "bun:test";

import { loadConformanceFlow, loadErrorAsync } from "../helpers/declarations.ts";

/** The key every case writes, as YAML text. */
const KEY = '"\\ud83d"';
/** That key as a message shows it. */
const SHOWN = "\\ud83d";

/** Return a flow `f` whose body is `lines`, each `@` written as the key. */
const flow = (...lines: string[]) => ["id: f", "name: f", ...lines].join("\n").replaceAll("@", KEY) + "\n";

/** Return a flow whose agent declares the key as a variable, written as `written`. */
const variable = (written: string) =>
  flow("nodes:", `  a: {kind: agent, prompt: Go., variables: {@: ${written}}}`, "output: ${a.output}");

const NOT_A_VALUE = `'${SHOWN}': text holding a lone surrogate is not a yian value`;

test.each([
  ["a node id", flow("nodes:", "  @: !str y", "output: null"), `\${${SHOWN}.output}`],
  ["a flow input", flow("input:", "  @: !str", "nodes:", "  a: !str y", "output: ${a.output}"), `\${input.${SHOWN}}`],
  [
    "a node input",
    flow("nodes:", "  c: {kind: code, code: return 1, input: {@: 1}, output: !int}", "output: ${c.output}"),
    `node 'c' input ${NOT_A_VALUE}`,
  ],
  [
    "a loop's carried field",
    flow(
      "defs:",
      "  bump: {input: {n: !int}, nodes: {s: !int '${input.n + 1}'}, output: {n: '${s.output}'}}",
      "nodes:",
      "  l: {kind: loop, call: bump, input: {n: 0, @: x}, times: 2}",
      "output: ${l.output}",
    ),
    `node 'l' input ${NOT_A_VALUE}`,
  ],
  ["a flow output", flow("nodes:", "  a: !str y", "output: {@: '${a.output}'}"), `flow output ${NOT_A_VALUE}`],
  ["a variable's quoting hint", variable("!str 30"), `\`${SHOWN}: !str "30"\``],
  ["a variable's null hint", variable("!Any null"), `\`${SHOWN}: !Optional(Any) null\``],
  ["a path inside a variable's value", variable("!list(bool) [true, no]"), `\`${SHOWN}[1]\``],
  ["a variable's spaced tag", variable("!str (x) y"), `\`${SHOWN}: !str "(x) y"\``],
  ["a variable with no default", variable("!int"), `\`${SHOWN}: !int <default>\``],
  ["an untagged variable", variable("4"), `\`${SHOWN}: !int 4\``],
  ["an untagged record variable", variable("{a: 1}"), `\`${SHOWN}: !`],
  [
    "an untagged node output field",
    flow("nodes:", "  c: {kind: code, code: return 1, output: {@: str}}", "output: ${c.output}"),
    `\`${SHOWN}: !str\``,
  ],
  [
    "an empty tool group grant",
    flow("nodes:", "  a: {kind: agent, prompt: Go., tools: [{@: []}]}", "output: ${a.output}"),
    `{${SHOWN}: [read]}`,
  ],
  [
    "a call group with a list",
    flow("nodes:", "  a: {kind: call, call: {@: [search]}}", "output: ${a.output}"),
    `\`call: {${SHOWN}: ...}\``,
  ],
  [
    "a call group naming a built-in",
    flow("nodes:", "  a: {kind: call, call: {@: take}}", "output: ${a.output}"),
    `\`call: {${SHOWN}: take}\``,
  ],
  [
    "a map's call group naming take",
    flow(
      "input:",
      "  ib: !Inbox(str)",
      "nodes:",
      "  a: {kind: map, over: [1], call: {@: take}, input: {from: '${input.ib}'}}",
      "output: ${a.output}",
    ),
    `\`call: {${SHOWN}: take}\``,
  ],
  [
    "a def a call group names",
    flow(
      "defs:",
      "  @: {nodes: {x: !str y}, output: '${x.output}'}",
      "nodes:",
      "  a: {kind: call, call: {@: read}}",
      "output: ${a.output}",
    ),
    `\`${SHOWN}\` is a flow, not a library`,
  ],
  [
    "a map call group that isn't text",
    flow("nodes:", "  a: {kind: map, over: [1], call: {@: 1}}", "output: ${a.output}"),
    `\`call: {${SHOWN}: ...}\``,
  ],
  [
    "a case value in an llm_config field",
    flow(
      "input:",
      "  big: !bool",
      "nodes:",
      "  gate: {kind: case, cases: [{when: input.big, then: slow}], else: fast}",
      "  slow: !str big",
      "  fast: !str small",
      "  a:",
      "    kind: agent",
      "    prompt: Go.",
      "    llm_config:",
      "      provider: openai",
      `      @: !str '\${gate.output :- "m"}'`,
      "output: ${a.output}",
    ),
    `llm_config.${SHOWN}: `,
  ],
  [
    "an unknown llm_config key",
    flow("llm_config: {provider: openai, @: 1}", "nodes:", "  a: {kind: agent, prompt: Go.}", "output: ${a.output}"),
    `\n${SHOWN}\n`,
  ],
  [
    "an unknown llm_config block field",
    flow("llm_config: {provider: openai, openai: {@: 1}}", "nodes:", "  a: {kind: agent, prompt: Go.}", "output: 1"),
    `\`openai.${SHOWN}\``,
  ],
])("%s", async (_, text, shown) => {
  const { diagnostic } = await loadErrorAsync(loadConformanceFlow(text));
  const texts = [diagnostic.message, ...diagnostic.notes];
  for (const each of texts) expect(each.isWellFormed()).toBe(true);
  expect(texts.join("\n")).toContain(shown);
});
