---
name: composing-agents
description: 'Use when writing or editing a yian flow (a YAML file run with `yian run`): wiring agent, code, case, call, map or loop nodes, asking a person, waiting on an inbox or a time, or answering "how do I write a flow that ...". Trigger on "write a flow", "create an agent", "compose a workflow", "add a node to my flow", "how do I branch / loop / call another flow".'
---

# Writing yian flows

A flow is a YAML file that works like a typed function: typed `input:`, a graph of `nodes:` keyed
by id, and an `output:`. A node reads another with `${node.output}`, and that reference is the
edge; yian works out the order. This skill gives the workflow and the rules authors most often get
wrong. The docs at https://yian.readthedocs.io/ have every rule; [reference.md](reference.md) is a
lookup sheet; [templates/](templates/) holds a flow that loads for each common shape.

## Workflow

1. **State the signature.** One line on the job, then the typed inputs and the output. Name
   records, enums and unions under `typedefs:`.
2. **Start from a template** (index in [reference.md](reference.md#templates)). Copy it beside
   your flow and edit it.
3. **Write one node per step.** A model call is an `agent`; deterministic work is `code` (not a
   prompt); a branch is `case`; a child flow or a tool (a host tool, `ask`, `take`, `sleep`) is
   `call`, `map` or `loop`. Prefer several small typed nodes to one large prompt.
4. **Check.** `yian check` loads the flow, checks every type and reference, and runs nothing.
   Each error names its place, and most show the rewrite. Fix and repeat until it prints `ok`.
5. **Run.** Agents need a provider and model: run `yian auth <provider>` once, or pass
   `--provider` and `--model`. A flow with only `code` nodes and tool calls needs neither.

```console
$ yian check flow.yaml
flow.yaml: ok
$ yian run flow.yaml --input topic=tides
$ yian run flow.yaml --inputs inputs.json
```

`--input k=v` is text, converted when the input is an `int`, `float` or `bool`; pass lists,
records and `null` in a JSON file with `--inputs`. See [CLI](https://yian.readthedocs.io/cli/) for every flag.

## A flow

```yaml
id: triage-ticket
name: triage ticket
description: Classify a support ticket, then page someone or draft a reply.
typedefs:
  Severity: Literal(low, high)
input:
  ticket: !str
  team: !str support                  # a default
nodes:
  severity:
    kind: agent
    input:
      ticket: ${input.ticket}         # bind first; the prompt reads the local name
    output: !Severity                 # a non-str type asks for structured output
    prompt: Classify this ticket's severity as low or high. ${ticket}
  route:
    kind: case
    on: ${severity.output}
    cases:
      - when: high
        then: page
      - when: low
        then: reply
  page: !str "Paged the ${input.team} on-call."   # a value entry
  reply:
    kind: agent
    input:
      ticket: ${input.ticket}
    output: !str
    prompt: Write a short, friendly reply to this ticket. ${ticket}
  words:
    kind: code
    input:
      text: ${route.output}           # the output of whichever branch ran
    output: !int
    code: |
      return inputs.text.split(/\s+/).filter(Boolean).length;
output:
  severity: ${severity.output}
  action: ${route.output}
  words: ${words.output}
```

| Kind | Use it for | Page |
|---|---|---|
| `agent` | A model call, with optional tools, skills and steering | [Agents](https://yian.readthedocs.io/agents/) |
| `code` | A TypeScript or JavaScript body, or a `./file.ts:fn` export | [Code and tools](https://yian.readthedocs.io/code-and-tools/) |
| `case` | Take one branch, skip the others | [Control flow](https://yian.readthedocs.io/control-flow/) |
| `call`, `map`, `loop` | Run a child flow or a tool once, per list item, or repeatedly: a host tool, or the built-ins `ask`, `take` and `sleep` (a `map` can't `take`; a `loop` can't `take` or `sleep`) | [Control flow](https://yian.readthedocs.io/control-flow/), [Code and tools](https://yian.readthedocs.io/code-and-tools/#tool-nodes), [Inboxes and waiting](https://yian.readthedocs.io/inboxes/) |
| a tagged entry | A fixed or computed value, such as `count: !int 3` | [Flows and nodes](https://yian.readthedocs.io/flows/#values) |

## Rules that most often go wrong

### Types and tags

- **A `!` marks every type except under `typedefs:`.** A flow input (`qty: !int`), a binding
  (`n: !int ${x.output}`), a value entry, a flow output (`output: !Order ${x.output}`), and the
  `output:` of an `agent` or `code` node or a tool call, compact flows included: `output: !str`,
  or a record as an untagged mapping of tags, `output: {n: !int, note: !Optional(str)}`. Only a
  `typedefs:` entry is plain text. Mixing them up is a load error.
- **Every flow input has a tag**, with an optional default: `lookback: !int 30`,
  `note: !Optional(str)` (omitted is null).
- **A tag ends at the first space and holds no `,`,** so `;` separates a type's arguments:
  `!Literal(buy;sell)`, `!Union(Buy;Sell)`, `!Optional(list(str))`.
- **Quote a type with a `,` inside `{...}`.** YAML splits a flow mapping at each comma, so
  write `Msg: {role: "Literal(user, assistant)", text: str}` or the record in block style.
- **Spellings:** parentheses, not brackets (`Optional(str)`, `int(1..12)`); `Any`, not `any`;
  `Union(A, B)`, not `A | B`; `Optional(Order)`, not `Union(Order, None)`.
- **Union members must differ by a tag field or by shape.** A tag field is the same field as a
  one-value `Literal` in each member, such as `action: Literal(buy)`; shapes such as `{text: str}`
  and `{num: int}` can't overlap. A field only some members have can be read only after narrowing:
  on a `case` branch over the tag, or after `isinstance(x, Buy)` or `x.action == "buy"`. See
  [Narrowing](https://yian.readthedocs.io/types/#narrowing).
- **A tag checks; it never converts.** Unquoted YAML follows the core schema: `yes` is text
  (write `true`), `!str 30` fails (quote it: `!str "30"`), `!int "5"` fails.
- **Tag what can't be inferred**, such as an empty list: `seen: !list(str) []`.

### Wiring and prompts

- **Node ids and flow input names are identifiers**: `fetch_data`, not `fetch-data`; and
  `first_name`, not `first-name`, for an input of a flow, a def or an inline body. `input`,
  `output`, `system`, `item` and the expression keywords are taken as node ids. No node id, input, output or variable name may
  start with `__`: yian generates those.
- **A node's `input:` is a mapping of names.** `input: ${other.output}` is a load error; bind
  each name: `n: ${other.output.n}`.
- **Prompts read local names only.** `prompt:` and `system_prompt:` see the node's own `input:`
  names and `variables:`, bare: bind `topic: ${input.topic}`, then write `${topic}`. Writing
  `${input.topic}` in a prompt is a load error. An `ask` node is the exception: its `prompt:` and
  `questions:` sit in its `input:`, so they read `${draft.output}` directly.
- **A long prompt can live in its own file**: `prompt: !include prompts/answer.md` reads a UTF-8
  file, its path relative to the flow's folder, as if its text were written there quoted (its
  `${...}` checked at load). It works on any text value, never on a key, list or mapping or where
  a type goes (`input:` and `variables:` declarations, a node's `output:`, `typedefs:`).
  `!include(str) file.md` sends the text exactly as written, never as a template (`$$`, `${...}`
  and CRLF stay); so does any `T` whose values are text (`Optional(str)`, a typedef naming `str`).
  It works on any text value but a condition, `asserts:`, `over:`, `times:`/`max:`, `steer_inbox:`
  or a template such as `render:`. `!include(T) file.json` of any other `T` reads a YAML or JSON
  value where a tag goes, as
  `examples: !include(list(str)) examples.json` in `variables:`; write `list(str)`, not
  `list[str]`. See [Agents](https://yian.readthedocs.io/agents/#prompts-in-files).
- **Order without data** with `depends_on: [a]` (skipped when `a` is skipped) or
  `runs_after: [a]` (runs either way). Both take a list.
- **Compact form** (the node's fields at the top level, no `nodes:`) is only for a flow whose
  body is one `agent`, `code` or `call` node; a compact `call` may name a tool. See
  [Compact form](https://yian.readthedocs.io/flows/#compact-form).

### Expressions and null

- **A lone `${...}` is a typed value; inside text it is written as text.** Conditions
  (`when:`, `asserts:`, `while:`, `until:`) are bare expressions: `when: score.output >= 0.5`.
  A `${...}` inside an expression is a load error: write `${a :- b}`, not `${a :- ${b}}`.
- **Quote text in an expression**: `${x :- "none"}`. A bare `none` is null, and other bare
  words read a value by that name.
- **A `.` read on a value that may be null is a load error**: an `Optional` value, or a node a
  `case` may skip. Write `${x?.qty :- 0}`, or check first: `x != null and x.qty > 0`.
- **A null in a prompt fails the node.** Give it a default: `${note :- "none"}`.
- **Arithmetic is numeric.** `+` also joins two texts or two lists; `*` and `%` on text fail
  (put the value in a template instead); `/` always gives a float. Space it: `n / 2`, since
  `n/2` reads as one name.
- **Prompts may call only the builtins that give text**: `join`, `upper`, `lower`,
  `render_as_json`, `str`, `strip`, `lstrip`, `rstrip` and `replace`. Compute `len(...)`,
  `split(...)`, `int(...)`, `isinstance(...)` and constructors in a binding.
- **Quote YAML that YAML would parse itself**: a slice or comprehension
  (`names: "${[m.text for m in input.msgs]}"`), and any `${...}` inside a `{...}` flow mapping
  (`input: {x: "${input.x}"}`). Block style avoids most of this.
- **A child flow or tool call is `call(f, k=v)` as a binding's whole value**, never `${f(...)}`.
  `call(f, ...)` names what `call: f` names, and `call(a.b, ...)` what `call: {a: b}` does. A
  quoted `"call(f)"` is text. See [Expressions](https://yian.readthedocs.io/expressions/).

### Branching with `case`

- **A `case` only routes**: no `input:`, no `output:`. A `then:` or `else:` names a node, a
  value entry (for a fixed result, such as `approve: !str approve`), or an unquoted `call(...)`.
  A literal in a branch is a load error that shows the value entry to write.
- **Read the result with `${route.output}`**, as a whole binding or inside text, not inside an
  expression or condition. Tag it where one type is needed: `output: !Turn ${route.output}`.
- **A `case` whose result is read must be exhaustive**: an `else:`, every tag of a `Literal`
  `on:`, or `when: true` and `when: false` on a `bool`.
- **`on:` holds a reference** (`on: ${input.kind}`), and each `when:` is a literal value of its
  type, never a `${...}`. Without `on:`, each `when:` is a condition and the first true one wins.
- **Skipped branches spread.** A node that reads a skipped node whole is skipped too; inside
  text the value is empty; with `:-` it runs on the default; a flow output reads null. Reading a
  node a `case` may skip where null fails (arithmetic, `len(a.output)`, `x in a.output`,
  `[y for y in a.output]`) is a load error: write `(a.output :- [])`. See
  [When a node is skipped](https://yian.readthedocs.io/flows/#when-a-node-is-skipped).

### Child flows: `call`, `map`, `loop`

- **`call:` names a `defs:` entry first, then a `uses:` alias** (`uses: {summarize:
  child-summarize}` loads `child-summarize.yaml` beside the flow). A ref is a path relative to the
  importing file, without the extension (only `.yaml` files are found); `@<version>` must equal
  the child's quoted `version:` text (`clean: ../common/clean@1`). A def or alias can't be named
  `take`, `sleep`, `ask`, `ask_user`, `load_skill`, `background_list`, `background_wait` or
  `background_cancel`.
- **On a `call`, `map` or `loop` node or in a `call(...)`, a built-in, a module or memory input's
  tool, or a name the file doesn't define is a tool**, called with `input:` as its arguments:
  `call: sleep`, `{crm: lookup}`, `{lessons: append}`, or one of the run's tools (`search`,
  `{github: search}`), looked up when the run starts, so a typo fails then, naming the closest
  name the file defines; `yian check` lists these names after `ok`. The file's own names hide a
  run's tool of that name, and `{clean: x}` with `clean` a flow is a load error. A tool call takes
  `retries:`, `output:` and `asserts:`; a flow call takes neither `retries:` nor `output:`. See
  [Call a tool](https://yian.readthedocs.io/control-flow/#call-a-tool).
- **A library's def is `call: {billing: quote}`** (or `call(billing.quote, k=v)` in a binding),
  on `call`, `map` and `loop`. `call: billing` alone is a load error, and a flow's own `defs:`
  can't be called from outside.
- **Write exactly one of `call:` and an inline body** (`nodes:` plus `output:`). An inline body
  can't see its parent's inputs, nodes or `${item}`: pass them through the node's `input:`, and
  read them inside as `${input.<name>}`.
- **Each argument must fit the child's input type**, checked at load and never converted: a `str`
  doesn't fill an `int`, and an `Optional` value doesn't fill a strict input. Tag a value you
  know is set to check it at run time: `n: !int ${input.n}`.
- **`map`** runs the child per item of `over:` (a list), with the item as `${item}`, and returns
  a list in order. A `map` over a flow can't have `asserts:`. A `map` over a tool calls it per
  item, and its `retries:`, `output:` and `asserts:` apply to each call (an assert reads the
  call's arguments, `id != ''`, not `item`); `call: take` is a load error (take before the map). See
  [Map over a tool](https://yian.readthedocs.io/control-flow/#map-over-a-tool).
- **`loop`** takes exactly one driver: `while:` (checked before each run), `until:` (after each
  run) or `times: N`. `max:` guards `while:` and `until:`, and is a load error with `times:`.
  Reaching `max:` fails the loop, unless `on_max_exceeded: output` ends it with the last record.
  The body reads carried fields as `${input.<name>}`, and the condition reads them bare
  (`while: not done`). Without `max:`, a condition that doesn't end the loop at once must
  read a carried field the body returns. The body returns only carried fields, at least one; a field it leaves out
  keeps its value. See [Repeat with loop](https://yian.readthedocs.io/control-flow/#repeat-with-loop).
  A `loop` over a tool passes it every carried field each turn (the `while:` flag too) and takes
  its result as the fields that change: the whole carried record, checked each turn, unless
  `output:` declares fewer; without `output:` each field keeps its seed's type, so tag a seed the
  tool changes (`cursor: !Optional(str) null`). `retries:` and `output:` apply to each turn's call; `asserts:` check the
  final record. `call: sleep` and `call: take` are load errors there, and a FileMemory or
  VectorDBMemory tool fails on its first turn (it returns fields a loop doesn't carry). See
  [Loop over a tool](https://yian.readthedocs.io/control-flow/#loop-over-a-tool).

### Code nodes

- **Bodies are TypeScript or JavaScript**: the body of an async function that reads `inputs.x`
  and ends with `return`. Return `null` for no value; `undefined` fails the node.
- **A file reference starts with `./` or `../`**: `code: ./text.ts:countWords`, resolved against
  the flow's folder. The file is `.ts`, `.js` or `.mjs`, and the path has no whitespace.
  `module:function` without `./`, or a reference that breaks these rules, fails at load.
- **Only erasable TypeScript**: annotations, `as`, interfaces and type aliases; `enum` and
  `namespace` fail at load. A body runs on a worker thread and is not a sandbox.
- **A tool module is a `uses:` ref to a `.ts`, `.js` or `.mjs` file** whose named exports are
  tools: plain objects of `tool()`'s options (`name` equal to the export's, `description`,
  `parameters`, `execute`), with no runtime import of yian (`import type { ToolOptions } from
  "@ngocbh/yian/tools"`, the whole statement). `crm: ./crm.ts` is a group (`call: {crm:
  lookup}`, `tools: [crm]` shows `crm_lookup`); `quote: ./tools.ts:quote` is one tool (`call:
  quote`). Load and `yian check` never import it; each run start and resume does, on its own
  thread. An error the model should read carries `{[Symbol.for("yian.tool_error")]:
  ["reported"]}`, and `ctx.context` is `undefined`. See
  [Tool modules](https://yian.readthedocs.io/code-and-tools/#tool-modules).

### Agents

- **`output:` defaults to `!str`.** Any other type (a record, `Literal`, list, number) asks the
  model for that type and checks the reply, retrying up to `retries:` (default 2). It can't
  hold `file` or `None`.
- **`tools:` is always a list** of tool or group names, such as an MCP server's name, or
  `{group: [tool, ...]}` for some tools of a group. `ask_user` lets the model ask a person when
  it chooses; for a question that must be asked, use an `ask` node.
- **A group's tools show to the model as `<group>_<tool>`.** A bare tool name finds a group's tool
  only when one group has it; when two do, grant `{github: [search]}`. A tool in two granted
  groups is offered once, under the first grant's name.
- **An agent can grant a flow as a tool**: `tools: [summarize]` naming a `defs:` entry or `uses:`
  alias. The flow needs a `description:` and inputs a model can send (no Inbox, memory or `file`
  input); its inputs are the tool's arguments, and the model reads its output as JSON (text as
  itself), or its failure as the call's error. It runs inside the run, its nodes under
  `<agent>/<flow>#<k>`. A library alias grants its defs: `billing` every def, `{billing: [quote]}`
  the listed ones, each shown as `billing_<def>` and needing a `description:`. See
  [Flows as tools](https://yian.readthedocs.io/agents/#flows-as-tools). A tool module's alias
  grants its tools the same way (`crm`, `{crm: [lookup]}`), or one export by its alias.
- **`background_tools: true` lets an agent's host and module tools that declare `background:` run
  in the background.** It needs a `steer_inbox:` of `Inbox(Message)` (or another type a `Message` fits),
  isn't allowed in a flow granted as a tool, and the run needs a log. The model may pass each such
  tool a `wait` in seconds (0 moves the call at once). A call still running after its `wait`, or
  when a steer or an interrupt lands, moves to the background: the model reads "still running",
  and the call's end comes back later as a message in the steer inbox, signed by the call's label
  (`build 1`), so take that inbox in a loop to read it. A tool may send notes while its call runs;
  a quiet one is an action, so the loop must skip turns of actions only. At most 8 calls are open
  per steer inbox. The agent is also granted `background_list`, `background_wait` and
  `background_cancel`, so it can list, wait on and stop its calls.
  The run's end cancels the calls still running. See
  [Background calls](https://yian.readthedocs.io/agents/#background-calls).
- **An agent a host may interrupt needs an `Optional(...)` output.** An interrupted agent's
  output is null; with `str` or any other type it fails with `agent.interrupted`. This applies
  to every agent with `steer_inbox:`.
- **`llm_config:` holds `provider`, `model` and, on an agent, `inherit:`.** An agent that sets
  only `provider:` drops an outer `model:` chosen for another provider and gets its provider's
  saved model; set `model:` too to pick one. Request settings go in a block named after the
  provider, written as that API's request body: `anthropic: {max_tokens: 8000}`,
  `openai: {reasoning: {effort: high}}`. See [Models and providers](https://yian.readthedocs.io/models/).
- **No `session` memory.** Carry a conversation as a `loop` field and compact it with a `call`;
  see `templates/chat.yaml`.
- **Memory across runs is a flow input** (`lessons: !FileMemory`) that the host binds. Pass it
  whole as an agent input, render `${lessons}` inside `<memory name="lessons">...</memory>` in the
  first user message, and grant only the tools the agent needs: `tools: [{lessons: [read,
  append]}]` shows `lessons_read` and `lessons_append`. A memory takes no default, field read or
  expression. See `templates/memory.yaml` and [Memory](https://yian.readthedocs.io/memory/).
  `yian run` keeps an unbound memory input per project; `--memory NAME=PATH` binds one to a path,
  inputs given one path share it, and a new store needs `--embedding provider/model`.
- **`cases: !VectorDBMemory(Case)` holds items found by meaning**, each a text with `Case` fields.
  Search it in a TOOL node (`call: {cases: search}`, with `query` and `k` in its `input:`) and
  pass the hits to the agent; grant `{cases: [add]}` to keep new items.

### Waiting: `ask`, `take`, `sleep`

- **An inbox is an input typed `!Inbox(T)`**, required, with no default. Read it only whole, as
  `${input.notes}`: in a `take`'s `from:`, an agent's `steer_inbox:`, or an `Inbox` input of a
  `call` or `loop` child. An inbox nothing reads is a load error.
- **`take` and `sleep` have fixed outputs**, so `output:`, `asserts:` and `retries:` on them are
  load errors. A `take` gives `{events: list(T), closed: bool}`.
- **A `take` can read several inboxes**: `from:` as a list of `${input.<name>}` (quote each in
  flow style). It gives `{events: list({inbox, event}), closed, closed_inboxes}`, `inbox` the
  input's name. A queue the agent's steers don't read is a second inbox only this take lists.
- **Durations need a unit**: `90s`, `30m`, `24h`, `2d`. `timeout: 86400` fails.
- **An `ask` with a `timeout:`** gives null when nobody answers in time if its `output:` is
  `Optional(...)`; otherwise it fails with `tool.timeout`.

See [Inboxes and waiting](https://yian.readthedocs.io/inboxes/).

### Secrets

Never put a credential in a flow file or an input: the run log records both. Keep it in the
environment: `yian auth` saves a provider login, an MCP server's config reads `${VAR}`, and a code
node or host tool reads the variable itself. `api_key`, `headers`, `organization` and `project` in
`llm_config:` are load errors, and so is `base_url` outside `provider: azure`.

## Before you hand the flow over

- `yian check` prints `ok`, and each name it lists as checked at run start is a tool the run has.
- Every node reads what it needs through `${...}` in `input:`, and the flow `output:` names the
  results the caller wants.
- Every `case` whose result is read is exhaustive, and every interruptible agent has an
  `Optional(...)` output.
- No secret is in the file.
