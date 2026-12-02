/**
 * The conformance runner's crash sweep on retried tools, model scripts, memories, holds and items,
 * and background calls. Kept apart from `runner_sweep.test.ts` so that neither file comes near a
 * Node test file's 60 s.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { CaseFailure, checkCase, crashSweep, KINDS as RUNNERS, openBackgroundCuts, prepare, readCase, setUp, sweepable } from "./runner.ts";
import type { Case, CaseContext } from "./runner.ts";
import { openSqlite } from "../../src/platform.ts";
import { backgroundCalls, disposeBackground } from "../../src/run.ts";
import { BackgroundSettledRecord, NodeStepRecord, PoolCommitRecord, readRunLog, type RunRecord, SCHEMA_VERSION } from "../../src/runtime/log.ts";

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

describe("crashSweep: retries, model scripts, memories, holds and items", () => {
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

  /** Return the prepared case `text` and its set-up directory. */
  function sweepCase(text: string): [Case, CaseContext] {
    const case_ = prepare(checkCase(readCase(text)));
    const ctx = setUp(case_, join(CASES, "..", "fixtures"));
    made.push(ctx.dir);
    return [case_, ctx];
  }

  test("a cut after a retried tool's commit resumes from the recorded steps and succeeds", async () => {
    // The flaky tool fails twice, so its node records two steps before the commit. A cut right
    // after the commit runs the node again, replaying those steps: only the entry the last call
    // took goes back, not the two the replayed steps already hold.
    const text = `kind: run
flow: |
  id: t
  name: t
  nodes:
    call:
      kind: call
      call: flaky
      retries: 2
  output: \${call.output}
env:
  YIAN_TOOL_RETRY_DELAY_SECONDS: '1'
run: {run_id: r1, num_workers: 0}
host:
  tools:
    flaky:
      parameters: {type: object, properties: {}}
      results:
      - raise: {class: TimeoutError, message: a}
      - raise: {class: TimeoutError, message: b}
      - return: ok
  jitter: [0.0, 0.0]
expect:
  output: {status: succeeded, output: ok}
`;
    const case_ = prepare(checkCase(readCase(text)));
    const ctx = setUp(case_, join(CASES, "..", "fixtures"));
    made.push(ctx.dir);
    await crashSweep(case_, ctx);
  }, SWEEP);

  test("a host.models case is swept: each cut resumes with the replies after it put back, and passes", async () => {
    // The agent's first reply calls `lookup`, its second answers. A cut after the first model_call
    // replays that reply and takes the second from the script again; a cut before it takes both.
    const text = `kind: run
flow: |
  id: m
  name: m
  nodes:
    research:
      kind: agent
      tools: [lookup]
      output: !str
      llm_config: {provider: openai, model: gpt-5.5}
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
expect:
  output: {status: succeeded, output: found X1}
`;
    const case_ = prepare(checkCase(readCase(text)));
    expect(sweepable(case_)).toBe(true);
    const ctx = setUp(case_, join(CASES, "..", "fixtures"));
    made.push(ctx.dir);
    const cuts: string[] = [];
    await crashSweep(case_, ctx, { beforeResume: (log) => cuts.push(log) });
    expect(cuts.length).toBeGreaterThan(0);
  }, SWEEP);

  /** Return the committed case `id`, prepared, and its set-up directory. */
  function committed(id: string): [Case, CaseContext] {
    return sweepCase(readFileSync(join(CASES, `${id}.yaml`), "utf8"));
  }

  test("a serial run case with `host.memory` expecting output is swept, unless a memory is `held`", () => {
    const [case_] = committed("run-memory/file_memory__an_agent_appends_and_the_tool_result_holds_the_version");
    expect(sweepable(case_)).toBe(true);
    const [held] = committed("run-memory/file_memory__a_busy_memory_reaches_the_model");
    expect(sweepable(held)).toBe(false);
  });

  test("a memory case's sweep resumes every cut on its own folders, each write landing once", async () => {
    const [case_, ctx] = committed("run-memory/file_memory__an_agent_appends_and_the_tool_result_holds_the_version");
    const folders = new Set<string>();
    await crashSweep(case_, ctx, { beforeResume: (_log, memory) => folders.add(memory.get("lessons")!) });
    // One folder per resumed cut: no cut writes where another did.
    expect(folders.size).toBeGreaterThan(1);
  }, SWEEP);

  test("fails a memory case's sweep whose folder changes before the resume, by the expect.memory difference", async () => {
    // The TOOL node's line is gone, or lands alone, so the folder isn't what the case expects.
    const [case_, ctx] = committed("run-memory/file_memory__a_tool_node_appends_once");
    const failure = crashSweep(case_, ctx, { beforeResume: (_log, memory) => rmSync(join(memory.get("lessons")!, "notes.md")) });
    await expect(failure).rejects.toBeInstanceOf(CaseFailure);
    await expect(failure).rejects.toThrow("memory (crash sweep, cut after record 4) differs");
  }, SWEEP);

  test("a VectorDBMemory case's sweep resumes every cut on its own store, the agent's add landing once", async () => {
    const [case_, ctx] = committed("run-memory/vectordb_memory__an_agent_adds_an_item");
    expect(sweepable(case_)).toBe(true);
    const folders = new Set<string>();
    await crashSweep(case_, ctx, { beforeResume: (_log, memory) => folders.add(memory.get("cases")!) });
    expect(folders.size).toBeGreaterThan(1);
    for (const folder of folders) expect(readdirSync(folder)).toContain("store.db");
  }, SWEEP);

  test("fails a VectorDBMemory case's sweep whose store loses its items before the resume", async () => {
    const [case_, ctx] = committed("run-memory/vectordb_memory__an_agent_adds_an_item");
    const emptied = (_log: string, memory: ReadonlyMap<string, string>) => {
      const db = openSqlite(join(memory.get("cases")!, "store.db"));
      try {
        db.exec("DELETE FROM items");
      } finally {
        db.close();
      }
    };
    const failure = crashSweep(case_, ctx, { beforeResume: emptied });
    await expect(failure).rejects.toBeInstanceOf(CaseFailure);
    await expect(failure).rejects.toThrow(/memory \(crash sweep, cut after record \d+\) differs/);
  }, SWEEP);

  // An agent whose one call to `save`, held, runs once a release lets it; the case adds the items.
  const HELD = (sends: string) => `kind: run
flow: |
  id: f
  name: f
  llm_config: {provider: anthropic, model: claude-test}
  nodes:
    agent:
      kind: agent
      tools: [save]
      prompt: hi
      output: !str
  output: \${agent.output}
run: {run_id: r1, num_workers: 0}
host:
  tools:
    save: {parameters: {type: object, properties: {}}, results: [{return: saved}]}
  gate: {save: [{hold: true}]}
  sends: ${sends}
  models:
    agent:
      agent:
      - reply: {format: yian.message.v1, role: assistant, parts: [{type: tool_call, id: c1, name: save, arguments: {}}]}
      - reply: {format: yian.message.v1, role: assistant, parts: [{type: text, text: done}]}
expect:
  output: {status: succeeded, output: done}
`;

  test("a case whose items all wait for the run is swept; one with an `after` or `down` item isn't", () => {
    expect(sweepable(sweepCase(HELD("[{release: r1/agent/1/0}]"))[0])).toBe(true);
    const live = HELD("[{release: r1/agent/1/0, after: {node: agent, model_call: 1}}]");
    expect(sweepable(sweepCase(live)[0])).toBe(false);
    // `down` is a `resume` case's, which no sweep takes; the item alone keeps a run case out too.
    const [down] = sweepCase(HELD("[]"));
    (down["host"] as Case)["sends"] = [{ inbox: "m", event: "a", down: true }];
    expect(sweepable(down)).toBe(false);
  });

  test("a hold released while the run waits is swept: a cut runs the call at most once, and once when before its wake", async () => {
    const [case_, ctx] = sweepCase(HELD("[{release: r1/agent/1/0, note: ok}]"));
    const cuts: string[] = [];
    await crashSweep(case_, ctx, { beforeResume: (log) => cuts.push(log) });
    // 23 records; the 4 cuts inside the run start are refused instead of resumed.
    expect(cuts).toHaveLength(18);
  }, SWEEP);

  test("fails a resume that runs a released call again after its first evaluation", async () => {
    const [case_, ctx] = sweepCase(HELD("[{release: r1/agent/1/0}]"));
    // Cut after the wake (record 14), the cut ran the call; without the wake, the resume runs it again.
    const unwake = (log: string) => {
      const lines = readFileSync(log, "utf8").split("\n");
      if (lines.at(-2)?.includes('"kind":"node_woken"')) writeFileSync(log, [...lines.slice(0, -2), ""].join("\n"));
    };
    await expect(crashSweep(case_, ctx, { beforeResume: unwake })).rejects.toThrow(
      "`save` ran call r1/agent/1/0 2 times across the cut and the resume (crash sweep, cut after record 14)",
    );
  }, SWEEP);

  // `HELD`, with `send` held beside `save`, now resumable, and both released on one wait.
  const PAIR = HELD("[{release: r1/agent/1/0, hold: true}, {release: r1/agent/1/1}]")
    .replace("tools: [save]", "tools: [save, send]")
    .replace(
      "results: [{return: saved}]}",
      "concurrency_safe: true, resumable: true, results: [{return: saved}]}\n" +
        "    send: {parameters: {type: object, properties: {}}, concurrency_safe: true, results: [{return: sent}]}",
    )
    .replace("gate: {save: [{hold: true}]}", "gate: {save: [{hold: true}], send: [{hold: true}]}")
    .replace("name: save, arguments: {}}]", "name: save, arguments: {}}, {type: tool_call, id: c2, name: send, arguments: {}}]");

  /** Append `step` to the log at `log` as agent `agent`'s next step, as the agent would write it. */
  const appendStep = (log: string, step: Record<string, unknown>) => {
    const records = readFileSync(log, "utf8").split("\n").filter((line) => line !== "").map((line) => JSON.parse(line));
    const n = Math.max(...records.filter(({ kind }) => kind === "node_step").map(({ payload }) => payload.n)) + 1;
    const record = { at: records.at(-1).at, kind: "node_step", payload: { n, node_id: "agent", step }, run_id: "r1", schema: SCHEMA_VERSION, seq: records.length };
    writeFileSync(log, `${[...records, record].map((each) => JSON.stringify(each)).join("\n")}\n`);
  };
  /** The last record of the log at `log`, as its JSON. */
  const lastRecord = (log: string) => JSON.parse(readFileSync(log, "utf8").trimEnd().split("\n").at(-1)!);

  test("fails a resume that skips a resumable call the cut cut off, rather than sending it again", async () => {
    const [case_, ctx] = sweepCase(PAIR);
    // Cut after the wake that started both released calls (record 16), the resume finds `save` skipped.
    const skipSave = (log: string) => {
      if (lastRecord(log).kind !== "node_woken") return;
      const output = "Not run: interrupted by the user.";
      appendStep(log, { call_id: "c1", closed: "skipped", is_error: true, kind: "tool_result", output, started_at: null });
    };
    await expect(crashSweep(case_, ctx, { beforeResume: skipSave })).rejects.toThrow(
      "the resume didn't send `save` call r1/agent/1/0 again, which the cut cut off (crash sweep, cut after record 16)",
    );
  }, SWEEP);

  test("fails a resume that ends with an item it didn't skip undelivered, when its course is the uncut run's", async () => {
    const [case_, ctx] = sweepCase(HELD("[{release: r1/agent/1/0}]"));
    // Released behind the sweep's back, the resume runs the call and ends before the release item.
    const release = (log: string) => {
      if (lastRecord(log).payload?.step?.held === true) appendStep(log, { call_id: "r1/agent/1/0", kind: "released" });
    };
    await expect(crashSweep(case_, ctx, { beforeResume: release })).rejects.toThrow(
      "the resume ended with 1 `host.sends` item undelivered (crash sweep, cut after record 10)",
    );
  }, SWEEP);

  test("a sweep still going refuses no other run's appends", async () => {
    const [case_, ctx] = twoNodes();
    // Not awaited yet, as when its test timed out: other runs go on while it cuts.
    let done = false;
    const sweep = crashSweep(case_, ctx).finally(() => {
      done = true;
    });
    let during = 0;
    while (!done) {
      // Each cut writes its own `sweep-<k>.jsonl`; once one exists, the sweep is cutting.
      if (readdirSync(ctx.dir).some((name) => name.startsWith("sweep-"))) during += 1;
      const [other, otherCtx] = twoNodes();
      // Every append outside the sweep's scope goes through, so the case passes.
      await RUNNERS.run!(other, otherCtx);
    }
    await sweep;
    expect(during).toBeGreaterThan(0);
  }, SWEEP);
});

describe("the crash sweep and background calls", () => {
  test("the cuts the sweep reads as a lost note are exactly those whose prefix holds an open background call", async () => {
    const id = "run-agent/background__wait_0_moves_at_once_and_the_note_starts_a_turn";
    const here = dirname(fileURLToPath(import.meta.url));
    const case_ = prepare(checkCase(readCase(readFileSync(join(here, "cases", `${id}.yaml`), "utf8"))));
    const ctx = setUp(case_, join(tmpdir(), "none"));
    try {
      await RUNNERS.run!(case_, ctx);
      const records = readRunLog(join(ctx.dir, "run.jsonl"));
      const seqOf = (found: (record: RunRecord) => boolean) => records.find(({ record }) => found(record))!.seq;
      const y = seqOf((record) => record instanceof NodeStepRecord && Object.hasOwn(record.step, "background"));
      const n = seqOf((record) => record instanceof PoolCommitRecord && record.background !== null);
      expect([y, n]).toEqual([22, 38]);
      expect([...openBackgroundCuts(records).keys()]).toEqual(Array.from({ length: n - y }, (_, k) => y + k));
    } finally {
      rmSync(ctx.dir, { recursive: true, force: true });
    }
  });

  test("a cut detaches the cut run's background calls: each stays open in the log, and nothing of it runs", async () => {
    const id = "run-agent/background__wait_0_moves_at_once_and_the_note_starts_a_turn";
    const here = dirname(fileURLToPath(import.meta.url));
    const case_ = prepare(checkCase(readCase(readFileSync(join(here, "cases", `${id}.yaml`), "utf8"))));
    const ctx = setUp(case_, join(tmpdir(), "none"));
    const seen = new Set<string>();
    try {
      await crashSweep(case_, ctx, {
        beforeResume: (log) => {
          for (const call of backgroundCalls(log)) seen.add(`${call.state} ${call.live}`);
        },
      });
      expect([...seen]).toEqual(["open false"]);
    } finally {
      await disposeBackground();
      rmSync(ctx.dir, { recursive: true, force: true });
    }
  }, SWEEP * 4);

  test("it reads the cuts whose prefix holds an owed note so too: from a held settle to the note sent again", async () => {
    const id = "run-agent/background__a_held_note_is_owed_and_sent_at_release";
    const here = dirname(fileURLToPath(import.meta.url));
    const case_ = prepare(checkCase(readCase(readFileSync(join(here, "cases", `${id}.yaml`), "utf8"))));
    const ctx = setUp(case_, join(tmpdir(), "none"));
    try {
      await RUNNERS.run!(case_, ctx);
      const records = readRunLog(join(ctx.dir, "run.jsonl"));
      const seqOf = (found: (record: RunRecord) => boolean) => records.find(({ record }) => found(record))!.seq;
      const y = seqOf((record) => record instanceof NodeStepRecord && Object.hasOwn(record.step, "background"));
      const held = seqOf((record) => record instanceof BackgroundSettledRecord);
      const again = seqOf((record) => record instanceof PoolCommitRecord && record.background !== null && "again" in record.background);
      expect([y, held, again]).toEqual([22, 38, 39]);
      // Open from the yield to the settle, then owed until the note goes again.
      expect([...openBackgroundCuts(records).keys()]).toEqual(Array.from({ length: again - y }, (_, k) => y + k));
    } finally {
      rmSync(ctx.dir, { recursive: true, force: true });
    }
  });
});
