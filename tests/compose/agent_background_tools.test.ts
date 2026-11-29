/** An AGENT's `background_tools:` field: how it loads, its place in the fingerprint and its load errors. */

import { expect, test } from "bun:test";

import { flowFingerprint } from "../../src/compile/manifest.ts";
import { loadFlow } from "../../src/compose/loader.ts";
import type { AgentNode } from "../../src/nodes/agent/node.ts";
import { staticNodes } from "../../src/run.ts";
import { chatLoop } from "../helpers/background_flows.ts";

test("the chat loop loads, carrying what the agent said and passing the inbox to each turn", async () => {
  const flow = await loadFlow(chatLoop());
  expect(staticNodes(flow).map(([id]) => id)).toContain("loop");
});

test("background_tools loads as a bool, defaults to false, and changes the fingerprint", async () => {
  const on = await loadFlow(chatLoop({ background: true }));
  const off = await loadFlow(chatLoop({ background: false }));
  const node = (flow: typeof on) => staticNodes(flow).find(([id]) => id.endsWith("chat"))![1] as AgentNode;
  expect([node(on).backgroundTools, node(off).backgroundTools]).toEqual([true, false]);
  expect(flowFingerprint(on.compiled)).not.toBe(flowFingerprint(off.compiled));
  const unset = await loadFlow(chatLoop().replace("        background_tools: true\n", ""));
  expect(flowFingerprint(unset.compiled)).toBe(flowFingerprint(off.compiled)); // only `true` is in the manifest
  await expect(loadFlow(chatLoop({ background: "yes" as never }))).rejects.toThrow(
    "`background_tools:` must be true or false",
  );
});

test("background_tools needs a steer_inbox whose events can be a Message", async () => {
  await expect(loadFlow(chatLoop().replace("        steer_inbox: ${input.m}\n", ""))).rejects.toThrow(
    "background_tools needs a steer_inbox",
  );
  await expect(loadFlow(chatLoop().replaceAll("Inbox(Message)", "Inbox(str)"))).rejects.toThrow(
    "background_tools needs a steer_inbox whose events can be a Message, such as `Inbox(Message)`",
  );
  for (const element of ["Any", "Optional(Message)"]) {
    await loadFlow(chatLoop().replaceAll("Inbox(Message)", `Inbox(${element})`));
  }
});

test("a steer_inbox that isn't an inbox gets the reference error, not the Message one", async () => {
  const flow = chatLoop().replace("  m: !Inbox(Message)\n", "  m: !list(str)\n").replace(
    '      heard: {kind: call, call: take, input: {from: "${input.m}", take: all}}\n',
    '      heard: !list(str) []\n',
  ).replace("${heard.output.events}", "${heard.output}");
  const error = loadFlow(flow);
  await expect(error).rejects.toThrow("flow has unresolved references");
  await expect(error).rejects.toThrow("`steer_inbox:` names an Inbox input");
});

/** A def `inner` whose agent sets `background_tools: true`, granted to the outer agent as a tool. */
const GRANTED_FLOW_WITH_A_BACKGROUND_AGENT = `
id: outer
name: outer
llm_config: {provider: openai, model: test-model}
defs:
  inner:
    description: Work in the background.
    input:
      m: !Inbox(Message)
    nodes:
      work:
        kind: agent
        prompt: work
        tools: [build]
        steer_inbox: \${input.m}
        background_tools: true
        output: !Optional(str)
    output: \${work.output}
nodes:
  helper:
    kind: agent
    prompt: Help.
    tools: [inner]
    output: !Optional(str)
output: \${helper.output}
`;

test("background_tools inside a flow granted as a tool is refused by name", async () => {
  await expect(loadFlow(GRANTED_FLOW_WITH_A_BACKGROUND_AGENT)).rejects.toThrow(
    "flow `inner` has an agent with background_tools, which isn't allowed in a flow granted as a tool",
  );
  // The def itself loads, and runs as a call.
  const called = GRANTED_FLOW_WITH_A_BACKGROUND_AGENT.replace(
    "    kind: agent\n    prompt: Help.\n    tools: [inner]\n    output: !Optional(str)\n",
    "    kind: call\n    call: inner\n    input: {m: \"${input.m}\"}\n",
  ).replace("nodes:\n  helper:", "input:\n  m: !Inbox(Message)\nnodes:\n  helper:");
  await loadFlow(called);
});
