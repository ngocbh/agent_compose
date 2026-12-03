# Architecture

yian turns a YAML flow into a fixed graph, runs the graph, and writes every step of the run to an
append-only log. This file maps that pipeline onto `src/` and lists the rules the code relies on.
For what a run log holds and how a resume works, from a user's side, read the
[How yian works](https://yian.readthedocs.io/how-it-works/) page.

## The pipeline

```mermaid
flowchart LR
    yaml["flow YAML"] --> load["load<br/>compose/"]
    load --> compile["compile<br/>compile/"]
    compile --> run["run<br/>run.ts, runtime/"]
    run -->|"append, then apply"| log[("run log<br/>runtime/log.ts")]
    log -->|"replay on resume"| run
```

1. **Load.** `loadFlow` (`compose/loader.ts`) parses the YAML, desugars it, builds each node and
   checks types, expressions and wiring. Any error is a `LoadError`, and nothing runs.
2. **Compile.** `compile/` turns the result into a `CompiledFlow`: the graph, the output
   contracts, the LLM config cascade and a fingerprint. It also builds the
   fragments `call`, `map`, `loop` and an agent's flow tools grow into at run time.
3. **Run.** `runFlow` and `advance` (`run.ts`) start or continue a run. `FlowEngine`
   (`runtime/engine.ts`) picks ready nodes, evaluates them (`runtime/eval_node.ts`), and turns
   each outcome into records through `RunState` (`runtime/state.ts`).
4. **Log.** Each record is appended to the run log, a JSON Lines file, before the state changes.
   `inspectRun`, the run index and resumes all read the log.

## `src/`

| Entry | What it holds |
|---|---|
| `index.ts` | The package root: what a host needs to load, run and extend a flow |
| `run.ts` | The run boundary: `runFlow`, `advance`, `inspectRun`, and the host calls on a log (`send`, `complete`, `close`, `withdraw`, `interrupt`, `cancel`) |
| `run_entry.ts` | The `yian/run` entry: every name `run.ts`, the input checks, the child-flow toolkit and the label checks export, re-exported by name |
| `flow_inputs.ts` | A flow's inputs before a run: their JSON Schema (`inputSchema`), `runFlow`'s check of them with no log and no run (`checkInputs`), which takes them as the run does and binds them with START's binder, and the memory tools the flow and its child flows can call on each memory input (`memoryUses`) |
| `child_flows.ts` | The child flows runs start and own: their driver (`ChildFlows`), which takes what its host decides through hooks; an owner's hold on its children (`ChildFlowOwner`); the tool group its model drives them with (`childFlows`), whose `start` asks its host which flow a call names and whether it may start; and a child's status as that model reads it (`shownStatus`, `childEvent`) |
| `compose/` | The YAML loader: source reading (`source/`, `parse/`), desugaring, per-kind node builders (`nodes/`), edges and validation |
| `compile/` | The compiled flow, its validation, growth (`expand.ts`), origins and the fingerprint |
| `nodes/` | One folder per node kind (`agent`, `call`, `case`, `code`, `end`, `loop`, `map`, `start`, `tool`) and the node base contract (`base.ts`) |
| `runtime/` | The engine, run state and its reducer, the record vocabulary and codec (`log.ts`), waits, the run index, and a run's sessions on its memories (`memories.ts`) |
| `expr/` | The `${...}` expression engine, templates and built-in functions |
| `typesys/` | Typed values, the type language, the variable pool, the JSON codec, the plain shapes a memory value records (`memory.ts`), and how values and throws cross a worker thread (`crossing.ts`) |
| `diagnostics.ts` | Failures, diagnostics and the closed list of failure codes (`FAILURE_CODES`) |
| `confusables.ts` | Unicode's confusables (UTS #39), which `tests/fixtures/confusables.py` generates and `labels.ts` compares labels by |
| `labels.ts` | The checks of the labels that name who speaks, which the child-flow toolkit refuses labels by and a host checks its own names with before a run: a label alone (`labelRefusal`), two labels that read alike (`labelsAlike`), and each label of a list that reads as an earlier one (`labelClashes`) |
| `events.ts` | The observer events a run emits |
| `defaults.ts` | Every default and limit, each overridable by a `YIAN_*` variable; an internal wait no one needs to tune, such as the 1 s the CLI waits for the run index's lock, stays in its module |
| `llm/` | Provider-neutral messages, wire protocols, the HTTP transport and structured output |
| `llm_clients/` | `LLMConfig`, provider blocks, connections and saved logins, the model catalog |
| `tools/` | The tool registry, the context a tool gets, MCP tools, the `pending` marker, tool grants (`grants.ts`: parsing `tools:`, the `<group>_<tool>` names a model sees, and their expansion), the host's check before each agent tool call (`gate.ts`), and tool modules (their `uses:` refs in `modules.ts`, the thread each runs in in `module_thread.ts`, and that thread's job in `module_worker.ts`) |
| `skills/` | Host-supplied skills and the AGENT's built-in skill tool |
| `memory/` | The memory a host binds to a flow input: the contract `MemoryBase`, its session and errors (`base.ts`), recall rendering (`render.ts`), `FileMemory` (`file.ts`) and its journal (`file_journal.ts`), `VectorDBMemory` (`vectordb.ts`), what the memory types share (`common.ts`: this process's queue on a memory's lock, argument checks and message text), and a memory's tools as `FunctionTool`s (`tools.ts`) |
| `platform.ts` | The only module that uses Bun- or Node-specific APIs (SQLite, file locks, `fetch`, timers, the hook holding a thread's imports to a code root) |
| `cli/` | The `yian` command: the bin (`bin.ts`), which checks the runtime floor first, the command table (`index.ts`), its handlers in `run.ts` (`run`, `check`, `status`, `skills check`), `inbox_chat.ts` (the inbox chat `run` hands a terminal chat to), `chat.ts` (`chat`, which runs the bundled assistant flow in `flows/` through the inbox chat) and `auth.ts` (`auth`, `providers`, `models`, `config check`), and their helpers, among them the start-up `run` and `chat` share (`startup.ts`), the rendering of diagnostics and boxes (`render.ts`), the cells text takes on a terminal (`cells.ts`, with the wide characters `tests/fixtures/wide_cells.py` writes to `wide_cells.ts`), the sanitizing of text printed on the terminal (`sanitize.ts`), loading a flow confined to a root folder (`confined_load.ts`, for `check --root` and the chat's tools), the chat assistant's file tools (`chat_tools.ts`) and run tools (`chat_run_tools.ts`: the hooks its child runs' driver takes, and the `flows` group with the chat's start hooks), the diff its approval card shows (`diff.ts`), its look on a terminal (`chat_view.ts`) and the live rows it and the prompts repaint in place (`live_rows.ts`) and the Markdown it draws replies in (`markdown.ts`), the earlier chats `/resume` goes on from (`chat_sessions.ts`) and shows on a screen of their own (`run_view.ts`), the issue reports it helps the user file (`report_issue.ts`, for the bundled `flows/report_issue.yaml`), and what the chat carries inside the CLI: the generated `bundled.ts` (its flows, the `composing-agents` skill and the docs pages) and the skill's cache folder (`bundled_skill.ts`) |

## Rules that must not break

**The run log is the source of truth.** A transition is prepared and validated, appended to the
log, and only then applied to `RunState` through the reducer. If the append fails, the state
doesn't change and no event goes out. Everything else (`inspectRun`, the run index, a resumed run)
is rebuilt from the log. Records are never changed or removed.

**Replay is deterministic.** A resume folds the log through the same reducer that wrote it, and
must reach the same state. Anything that can differ between runs (model replies, tool results,
times, random draws, ids) is recorded once and read back on replay, never recomputed. The recovery
tests (`tests/runtime/run_recovery_*.test.ts`) and the conformance runner's `--crash-sweep` check
this.

**The author fixes the graph.** A running flow never rewrites itself and a model never chooses the
graph. Growth only instantiates child flows the author wrote, through `call`, `map` and `loop`, or
a flow an agent grants as a tool, whose calls the model chooses among the flows granted.

**Nodes are pure at the graph boundary.** A node gets its bound inputs and returns one of
`Output`, `Route`, `Grow` or `Pending` (`nodes/base.ts`). It never writes the variable pool; the
engine records and binds the result.

**The engine is kind-blind.** `runtime/engine.ts` and `runtime/eval_node.ts` never branch on a
node's kind; kind-specific work lives in `nodes/`. `tests/repo/kind_census.test.ts` holds the
count at zero.

**Imports go one way.** `diagnostics`, `defaults`, `typesys`, `platform`, `confusables` and
`labels` sit at the bottom; `events`, `expr`, `llm`, `llm_clients`, `tools`, `skills` and `memory`
above them; then `nodes`, then `compile`, then `compose` and `runtime`; then `run.ts`; then
`flow_inputs.ts`; then `child_flows.ts`; then `index.ts`, `run_entry.ts` and `cli/`. A module
never imports one above it. `tests/repo/layer_direction.test.ts` holds this order, failing on a
new `src/` entry until it has a layer, and also that only `platform.ts` touches Bun or `fetch` and
only `defaults.ts` reads the environment.

**Failure codes are a closed list.** `failure.code` is how a host tells failures apart. A new code
needs a distinct host reaction, a test, a conformance case and its entry on the docs Reference
page. A code is never renamed or reused.

## Where tests live

`tests/` mirrors `src/`: a test of `src/<dir>/<file>.ts` goes in `tests/<dir>/`, and a test of a
`src/*.ts` file at the `tests/` root. `tests/repo/layout.test.ts` keeps the top level to these:

| Path | What it holds |
|---|---|
| `tests/*.test.ts` | Tests of `src/*.ts` (`run.ts`, `defaults.ts`, `events.ts`, `platform.ts`, ...) |
| `tests/<dir>/` | Tests of `src/<dir>/`, one folder per `src/` folder |
| `tests/e2e/` | Whole flows across areas, and the CLI with run logs |
| `tests/repo/` | The repository: packaging, licenses, the defaults table, import layers |
| `tests/docs/`, `tests/examples/` | Every code block on the docs site and in the README, and `examples/` |
| `tests/helpers/`, `tests/fixtures/` | Helpers shared across folders, and fixture files |
| `tests/conformance/` | 2,000-odd cases written as data (`cases/`) and their runner, `runner.ts` (see [`tests/conformance/README.md`](tests/conformance/README.md)) |

`tests/conftest.ts` is the preload: each test starts with built-in defaults, an empty auth store
and an empty home. `tests/node_runner.ts` runs the same `bun:test` files on Node.
