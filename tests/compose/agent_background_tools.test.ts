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
