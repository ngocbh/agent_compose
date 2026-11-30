/**
 * The conformance runner's crash sweep: it cuts a case's run after each record, resumes it, and
 * checks the resume. Kept apart from `runner.test.ts`, as are the sweeps of retries, model
 * scripts, memories, holds and background calls (`runner_sweep_more.test.ts`), so that no file
 * comes near a Node test file's 60 s.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { CaseFailure, checkCase, crashSweep, prepare, readCase, setUp, sweepable } from "./runner.ts";
import type { Case, CaseContext } from "./runner.ts";

const CASES = fileURLToPath(new URL("./cases/", import.meta.url));
// A crash sweep runs its case about once per record: under 1 s alone on a fast host, several
// times that on a slow or busy one, past bun's 5 s default.
const SWEEP = 30_000;

const TWO_NODES = `kind: run
flow: |
  id: two
  name: two
  nodes:
    a: {kind: code, code: return "x", output: !str}
    b: {kind: code, code: return inputs.v + "y", input: {v: "\${a.output}"}, output: !str}
  output: \${b.output}
run: {run_id: r1, num_workers: 0}
expect:
  output: {status: succeeded, output: xy}
`;

describe("crashSweep", () => {
  const made: string[] = [];
  afterEach(() => {
    for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /** Return the prepared `TWO_NODES` case and its set-up directory. */
  function twoNodes(): [Case, CaseContext] {
    const case_ = prepare(checkCase(readCase(TWO_NODES)));
    const ctx = setUp(case_, join(CASES, "..", "fixtures"));
    made.push(ctx.dir);
    return [case_, ctx];
  }

  test("resumes every cut and passes", async () => {
    const [case_, ctx] = twoNodes();
    const cuts: string[] = [];
    await crashSweep(case_, ctx, { beforeResume: (log) => cuts.push(log) });
    // 16 cuts; the 4 inside the run start are refused instead of resumed.
    expect(cuts).toHaveLength(12);
  }, SWEEP);

  test("fails a resume that drops a record", async () => {
    const [case_, ctx] = twoNodes();
    const dropSecond = (log: string) => {
      const lines = readFileSync(log, "utf8").split("\n");
      if (lines.length > 3) writeFileSync(log, [lines[0], ...lines.slice(2)].join("\n"));
    };
    const failure = crashSweep(case_, ctx, { beforeResume: dropSecond });
    await expect(failure).rejects.toBeInstanceOf(CaseFailure);
    await expect(failure).rejects.toThrow("the resume raised (crash sweep, cut after record 4)");
  }, SWEEP);

  /** Return the prepared case `text` and its set-up directory. */
  function sweepCase(text: string): [Case, CaseContext] {
    const case_ = prepare(checkCase(readCase(text)));
    const ctx = setUp(case_, join(CASES, "..", "fixtures"));
    made.push(ctx.dir);
    return [case_, ctx];
  }

  // An agent that calls `lookup` once and answers, its second request scripted.
  const LOOKUP = `kind: run
flow: |
  id: m
  name: m
  nodes:
    research:
      kind: agent
      tools: [lookup]
      output: !str
      llm_config: {provider: openai, model: gpt-5.5}
      system_prompt: Help.
      prompt: "Look up x."
  output: \${research.output}
env: {OPENAI_API_KEY: "<key:1>"}
run: {run_id: r1, num_workers: 0}
host:
  tools:
    lookup:
      parameters: {type: object, properties: {q: {type: string}}, required: [q]}
      results:
      - return: X1
  models:
    research:
      agent:
      - reply:
          format: yian.message.v1
          role: assistant
          parts: [{type: tool_call, id: c1, name: lookup, arguments: {q: x}}]
      - reply: {format: yian.message.v1, role: assistant, parts: [{type: text, text: found X1}]}
        request:
          messages:
          - {format: yian.message.v1, role: system, parts: [{type: text, text: Help.}]}
          - {format: yian.message.v1, role: user, parts: [{type: text, text: Look up x.}]}
          - format: yian.message.v1
            role: assistant
            parts: [{type: tool_call, id: c1, name: lookup, arguments: {q: x}}]
          - format: yian.message.v1
            role: tool
            parts: [{type: tool_result, call_id: c1, name: lookup, content: X1}]
          tools:
          - name: lookup
            description: ""
            parameters: {type: object, properties: {q: {type: string}}, required: [q]}
expect:
  output: {status: succeeded, output: found X1}
`;

  test("a cut between a reply and its tool results expects the crashed closer in the next request", async () => {
    // Cut after the reply (record 9), the resume closes `lookup`'s call `crashed` instead of
    // calling it: its entry stays unused, and the next request reads the closer for its result.
    const [case_, ctx] = sweepCase(LOOKUP);
    const cuts: string[] = [];
    await crashSweep(case_, ctx, { beforeResume: (log) => cuts.push(log) });
    expect(cuts.length).toBeGreaterThan(0);
  }, SWEEP);

  test("fails a resume whose replayed reply changed, though the call it made closes crashed", async () => {
    const [case_, ctx] = sweepCase(LOOKUP);
    const damage = (log: string) => {
      writeFileSync(log, readFileSync(log, "utf8").replace('"arguments":{"q":"x"}', '"arguments":{"q":"DAMAGED"}'));
    };
    const failure = crashSweep(case_, ctx, { beforeResume: damage });
    await expect(failure).rejects.toThrow(
      "the resume's host calls differ from the script (crash sweep, cut after record 9)\n" +
        "`host.models.research.agent[1].request` differs",
    );
  }, SWEEP);

  test("fails a resume that closes other calls crashed than the cut cut off", async () => {
    const [case_, ctx] = sweepCase(LOOKUP);
    const rename = (log: string) => {
      writeFileSync(log, readFileSync(log, "utf8").replace('"id":"c1"', '"id":"c2"'));
    };
    const failure = crashSweep(case_, ctx, { beforeResume: rename });
    await expect(failure).rejects.toThrow(
      "the resume closed [research c2] crashed, but the cut cut off [research c1] (crash sweep, cut after record 9)",
    );
  }, SWEEP);

  test.each([
    ["isn't resumable: the resume closes it crashed", false],
    ["is resumable: the resume sends it again", true],
  ])("a module tool's call that a cut cut off %s", async (_, resumable) => {
    // `crm_lookup` runs on its module's thread, which no stub sees; the sweep counts its call, and
    // reads that it is resumable from `host.resumable_tools`.
    const [case_, ctx] = sweepCase(`kind: run
flow: |
  id: m
  name: m
  llm_config: {provider: openai, model: gpt-5.5}
  uses:
    crm: ./crm.ts
  nodes:
    clerk:
      kind: agent
      tools: [crm]
      system_prompt: Help.
      prompt: Find 7.
      output: !str
  output: \${clerk.output}
files:
  crm.ts: |
    export const lookup = {
      name: "lookup",
      description: "Find a customer by id.",
      parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      resumable: ${resumable},
      execute: (args) => ({ id: args.id, name: "Ada" }),
    };
run: {run_id: r1, num_workers: 0}
host:
  resumable_tools: [${resumable ? "crm_lookup" : ""}]
  models:
    clerk:
      agent:
      - reply:
          format: yian.message.v1
          role: assistant
          parts: [{type: tool_call, id: c1, name: crm_lookup, arguments: {id: "7"}}]
      - reply: {format: yian.message.v1, role: assistant, parts: [{type: text, text: Ada}]}
expect:
  output: {status: succeeded, output: Ada}
`);
    const cuts: string[] = [];
    await crashSweep(case_, ctx, { beforeResume: (log) => cuts.push(log) });
    expect(cuts.length).toBeGreaterThan(0);
  }, SWEEP);

  test("fails a resume whose model request differs from its scripted one, though its reply is the same", async () => {
    // The agent's second request carries lookup's result. A cut right after that result is
    // recorded makes the resume send the request again, now with the rewritten result; the
    // scripted reply hides it from the output and the node outcomes.
    const [case_, ctx] = sweepCase(LOOKUP);
    const rewrite = (log: string) => {
      writeFileSync(log, readFileSync(log, "utf8").replace('"output":"X1"', '"output":"X9"'));
    };
    const failure = crashSweep(case_, ctx, { beforeResume: rewrite });
    await expect(failure).rejects.toBeInstanceOf(CaseFailure);
    await expect(failure).rejects.toThrow(
      "the resume's host calls differ from the script (crash sweep, cut after record 10)\n" +
        "`host.models.research.agent[1].request` differs",
    );
  }, SWEEP);

  test("fails a resume that leaves a script entry unused", async () => {
    // An entry nothing calls: the uncut run leaves it too, so each resume must report it.
    const spare = "host:\n  tools:\n    spare:\n      parameters: {type: object, properties: {}}\n      results: [{return: s}]\n";
    const case_ = prepare(checkCase(readCase(TWO_NODES.replace("expect:", `${spare}expect:`))));
    const ctx = setUp(case_, join(CASES, "..", "fixtures"));
    made.push(ctx.dir);
    const failure = crashSweep(case_, ctx);
    await expect(failure).rejects.toThrow("`host.tools.spare.results` has 1 entry left (crash sweep, cut after record 4)");
  }, SWEEP);

  test("fails a filled secret in a sweep's run log", async () => {
    const case_ = prepare(checkCase(readCase(TWO_NODES.replace("expect:", 'env: {OPENAI_API_KEY: "<key:1>"}\nexpect:'))));
    const ctx = setUp(case_, join(CASES, "..", "fixtures"));
    made.push(ctx.dir);
    const leak = (log: string) => {
      writeFileSync(log, readFileSync(log, "utf8").replace('"value":"x"', '"value":"sk-conformance-1"'));
    };
    const failure = crashSweep(case_, ctx, { beforeResume: leak });
    await expect(failure).rejects.toThrow("secret sk-conformance-1 appears in the run log (crash sweep, cut after record 9)");
  }, SWEEP);

  test("fails the strong oracle when a recorded value changes before the resume", async () => {
    const [case_, ctx] = twoNodes();
    const rewrite = (log: string) => {
      const text = readFileSync(log, "utf8");
      const recorded = '"kind":"str","node_id":"a","value":"x"';
      writeFileSync(log, text.replace(recorded, recorded.replace('"x"', '"z"')));
    };
    const failure = crashSweep(case_, ctx, { beforeResume: rewrite });
    await expect(failure).rejects.toBeInstanceOf(CaseFailure);
    await expect(failure).rejects.toThrow("output (crash sweep, cut after record 10) differs");
  }, SWEEP);
});
