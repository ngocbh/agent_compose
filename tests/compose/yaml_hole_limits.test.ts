/** A hole's braces are its spelling: for the YAML limits it is one leaf. */

import { afterEach, expect, test } from "bun:test";
import type { YAMLMap } from "yaml";

import { composeFlowDocument } from "../../src/compose/source/scalars.ts";
import { BUILTIN, install } from "../../src/defaults.ts";

afterEach(() => install(BUILTIN));

/** Every unquoted `{...}` mapping counts as a hole here; the source layer's own test is in pass 1. */
const anyFlowMap = (node: YAMLMap.Parsed) => node.flow === true;

test("a hole is a leaf for the nesting limit", () => {
  install({ ...BUILTIN, maxYamlNesting: 2 });
  expect(() => composeFlowDocument("a:\n  b: {{x}}\n")).toThrow(/nests deeper than 2 levels/);
  expect(() => composeFlowDocument("a:\n  b: {{x}}\n", {}, null, anyFlowMap)).not.toThrow();
});

test("a hole counts as one node", () => {
  install({ ...BUILTIN, maxYamlNodes: 3 });
  expect(() => composeFlowDocument("a: {{x}}\n")).toThrow(/holds more than 3 YAML nodes/);
  expect(() => composeFlowDocument("a: {{x}}\n", {}, null, anyFlowMap)).not.toThrow();
});
