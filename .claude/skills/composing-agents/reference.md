# Reference: writing yian flows

A lookup sheet for [SKILL.md](SKILL.md). Each section links the docs page with the full rules.

## Templates

Each file in [templates/](templates/) loads with `yian check`. Copy one and edit it.

| Template | Shape |
|---|---|
| [minimal.yaml](templates/minimal.yaml) | One agent, text in and out |
| [compact.yaml](templates/compact.yaml) | The same flow in compact form, with no `nodes:` |
| [typed_output.yaml](templates/typed_output.yaml) | An agent with a record `output:` (structured output, `retries:`) |
| [pipeline.yaml](templates/pipeline.yaml) | An agent drafts text; a code node parses it into a record |
| [inline-code.yaml](templates/inline-code.yaml) | An inline TypeScript `code:` body |
| [branching.yaml](templates/branching.yaml) | Classify, route with `case`, read `${route.output}` |
| [tool-use.yaml](templates/tool-use.yaml) | A host tool node feeding an agent |
| [human-in-loop.yaml](templates/human-in-loop.yaml) | An `ask` node with a typed answer |
| [human-questions.yaml](templates/human-questions.yaml) | An `ask` with `questions:` and `adaptive_questions:` |
| [sleep-until.yaml](templates/sleep-until.yaml) | A `sleep` until a time, then a node ordered after it |
| [child-summarize.yaml](templates/child-summarize.yaml) | A child flow that the next two call |
| [call-child.yaml](templates/call-child.yaml) | `call` a sibling file once through `uses:` |
| [map-fanout.yaml](templates/map-fanout.yaml) | `map` a sibling file over a list |
| [expr-and-call.yaml](templates/expr-and-call.yaml) | Arithmetic in a binding, and an inline `call(...)` of a `defs:` entry |
| [inline-composites.yaml](templates/inline-composites.yaml) | Inline `call`, `map` and `loop` bodies, no model |
| [loop.yaml](templates/loop.yaml) | A `loop` that asks a person each turn until `bye` |
| [chat.yaml](templates/chat.yaml) | A chat on an `Inbox(Message)`: `take`, a steerable reply, a history compacted each turn |
| [compact_history.yaml](templates/compact_history.yaml) | Fold older turns into a rolling summary once the history passes a budget |
| [memory.yaml](templates/memory.yaml) | An agent that reads a memory's recall and appends what it learns |
| [llm-config-cascade.yaml](templates/llm-config-cascade.yaml) | Flow `llm_config:`, a node override, a value, `inherit: false` |
| [node-env-config.yaml](templates/node-env-config.yaml) | Flow `env:` with a node override (`max_tool_iterations`) |

`call-child.yaml`, `map-fanout.yaml` and `chat.yaml` load their `uses:` siblings from the same
folder, so copy those too.

## The file

Top-level keys ([Flows and nodes](https://yian.readthedocs.io/flows/#the-file-shape)): `id` and
`name` (required), `description`, `version`, `typedefs`, `input`, `nodes` (required), `output`,
`asserts`, `defs`, `uses` (flows, libraries and `./file.ts` tool modules), `system` (`paths:` for
`uses:`), `llm_config`, `env`. Any other key is a load error, except `x-` keys, which yian
ignores.

A file with `defs:` and no `nodes:` is a library ([Library
files](https://yian.readthedocs.io/flows/#library-files)): defs for other flows to import with
`uses:`, each seeing its `typedefs:`, `uses:` and sibling defs. It can't set `input`, `output`,
`asserts`, `env` or `llm_config` (set them on each def), and `yian run` refuses it. A flow calls
a def with `call: {billing: quote}` on a `call`, `map` or `loop` node, or with
`call(billing.quote, qty=3)` in a binding ([Call a library's
def](https://yian.readthedocs.io/control-flow/#call-a-librarys-def)); an agent grants its defs
with `tools: [billing]` or `{billing: [quote]}`.

| Flow `output:` | Returns |
|---|---|
| `${total.output}` | That value |
| `{total: "${total.output}", note: "${note.output}"}` | A record (quote each `${...}` in a `{...}`) |
| `!float ${total.output}` | One value, checked against the type |
| none | null |

Fields every node takes: `kind`, `input` (not on `case`), `asserts` (not on `case`, or a `map`
over a flow), `depends_on`, `runs_after`, `node_name`, `env`. `output` is a type on `agent`, `code` and a tool call,
written as a tag (`output: !str`), or for a record as an untagged mapping of tags
(`output: {n: !int}`).

## Flow templates

A flow file with `{{name}}` holes is a flow template ([Flow
templates](https://yian.readthedocs.io/flows/#flow-templates)).

- A hole is `{{name}}` (ASCII letters, digits and `_`, not starting with a digit). It goes
  anywhere a value goes, but never as a key, in `id`/`name`/`version`, in `system:` or a node's
  `output:` type, as a whole `nodes:`, `input:`, node or `defs:` entry, or untagged as an input's
  or variable's whole value (`tone: !str {{tone}}`).
- Quote text that starts with a hole or sits in `[...]` or `{...}`: `"{{company}} triage"`.
- Any other `{{` is an error: write a literal `{{` as `{{"{{"}}` (`{{\"{{\"}}` in double quotes).
- A hole that is a whole value takes its fill as a value; a hole in text takes text or a number.
- A filling fills holes and nothing else: `id`, optional `name` and `version`, `template:` (a
  `uses:`-style ref from the filling's folder; `@version` checks the named file's `version:`) and
  `fill: {hole: value}`. `!include` in a fill reads from the filling's folder; every other path
  in a fill, and `${...}`, reads as if typed into the flow template.
- A filling that leaves a hole open is a flow template that another filling completes. Each hole
  is filled once, and each filling fills at least one.
- The filled flow runs as the outermost filling's `id`, the nearest `name`, and the outermost
  filling's own `version`: `yian run kai.yaml` runs it.
- A flow template can't run until every hole is filled: loading one fails with
  `compose.flow_template`, naming its open holes.

## Node fields

**agent** ([Agents](https://yian.readthedocs.io/agents/)): `input`, `prompt` (a template, or a
list of messages; `!include <file>` reads a template from a file, `!include(str) <file>` text sent
as written), `system_prompt` (replaces the default instruction), `variables` (tagged values the
prompts read, such as `tone: !str plain`, or `examples: !include(list(str)) examples.json`),
`output`, `retries`, `tools` (tool, group, flow and memory input names, or `{group: [tool, ...]}`;
a group's tools show as `<group>_<tool>`; a `defs:` entry or `uses:` alias is a flow tool, which
needs a `description:`; a library alias grants its defs, `billing` or `{billing: [quote]}`, shown
as `billing_<def>`; a tool module alias grants its tools, `crm` or `{crm: [lookup]}`, shown as
`crm_<tool>`), `skills` (names or `all`), `steer_inbox`, `background_tools` (`true` lets granted
tools that declare `background:` run in the background, their ends coming back as messages in the
steer inbox; needs a `steer_inbox` of `Message`s),
`llm_config`, `env` (`max_tool_iterations`).

**code** ([Code and tools](https://yian.readthedocs.io/code-and-tools/)): `code` (an inline body
or `./file.ts:fn`), `input`, `output`. The body reads `inputs.<name>` and returns a value.

**tool call** ([Code and tools](https://yian.readthedocs.io/code-and-tools/#tool-nodes)): `kind: call`, `call`
(a tool name or `{group: tool}`; a [tool module](https://yian.readthedocs.io/code-and-tools/#tool-modules)'s
tool as `{crm: lookup}`, or `quote` for a one-export alias), `input` (the tool's own argument names), `output`, `retries`
(default 0). The run fails before it starts when the tool is missing or an argument can never
fit. `kind: tool` with `tool_id:` for `call:` was the old spelling; it no longer loads.

**case** ([Control flow](https://yian.readthedocs.io/control-flow/#branch-with-case)): `on`
(optional), `cases` (a list of `{when, then}`), `else`. A `when:` or `on:` may read an agent's
`new_messages` (`when: ${len(reply.new_messages) > 1}`).

**call / map / loop** ([Control flow](https://yian.readthedocs.io/control-flow/)): `call` or
inline `nodes` plus `output`; `input` (the child's arguments, or the loop's seed record); `map`
adds `over`; `loop` adds one of `while`, `until`, `times`, and optional `max` and
`on_max_exceeded` (`fail` or `output`). A `call` node whose `call` names a tool (a built-in, a
module's or memory's tool, or a name the file doesn't define) takes the **tool call** fields
instead; a `map` or `loop` naming one takes them too, applied to each item's or turn's call (a
map not `call: take`, a loop not `take` or `sleep`; a loop's `asserts` check its final record).

**ask** ([Inboxes and waiting](https://yian.readthedocs.io/inboxes/#ask-a-person)):
`call: ask`, `input` with one of `prompt` or `questions` (1 to 4, each with `question`, a
unique `header`, optional `options` (labels unique within the question) and `multi_select`),
optional `timeout`; or
`adaptive_questions: {prompt: ...}` beside `input`. A `questions:` answer is a record keyed by
`header`. Other inputs reach the host's handler, which must declare them.

**take**: `call: take`, `input` with `from: ${input.<inbox>}` (or a list of them, of one type),
optional `take:` (`one`, the default, or `all`) and optional `timeout:`.
**sleep**: `call: sleep`, `input` with exactly one of `until:` (a date or datetime, UTC when
it has no offset) or `for:` (a duration). Its output is null.

## References

[Expressions](https://yian.readthedocs.io/expressions/#references)

| Write | Reads |
|---|---|
| `input.qty` | A flow input |
| `total.output`, `total.output.amount` | A node's result, a field of it |
| `route.output` | The branch of `case` `route` that ran |
| `item` | The current item, inside a `map` body's arguments |
| `draft.new_messages` | The messages agent `draft` added: replies, tool calls and results |
| `system.today`, `system.now`, `system.run_id` | The run's date, time (UTC) and id |
| `qty` (bare) | A node's own input, in its prompts and asserts |
| `output` | A node's own result, in its asserts |

## Operators and null

From loosest to tightest: `a if c else b`, `a | b | c` (first non-null), `a :- b` (default),
`a :? "msg"` (fail with `msg` when null), `or`, `and`, `not`, comparisons (`== != < <= > >= in`,
`not in`), `+ -`, `* / %`, unary `-`, `**`, then `xs[i]`, `xs[a:b]`, calls and `.field`.
Comparisons don't chain.

| Write | Gives |
|---|---|
| `x?.name` | `x.name`, or null when `x` is null |
| `x :- "none"` | `x`, or `"none"` when `x` is null |
| `(order.output?.qty :- 0) + 1` | Arithmetic on a node a `case` may skip |
| `"big" if n > 9 else "small"` | A conditional; only the picked branch runs |
| `xs[0]`, `s[-1]`, `xs[0].name` | An item or a character; out of range fails unless defaulted: `xs[0] :- ""` |
| `xs[1:]`, `s[:-2]` | A slice of a list or a text; no step |
| `[m.text for m in ms if m.role == "user"]` | A comprehension; more `for` and `if` may follow |
| `isinstance(x, Buy)` | Whether `x` is a valid `Buy`; narrows the reads after it |
| `Buy(x)`, `Buy(action="buy", qty=2)` | `x` checked as a `Buy`; a new `Buy` record |
| `$$` | A literal `$` |

False values are `false`, `null`, `0`, `0.0`, `""`, `[]` and an empty record. Builtins that give
text, which prompts may call too: `upper`, `lower`, `join(value, sep="\n")`,
`render_as_json(value, indent=2)`, `str`, `strip(s, chars=null)`, `lstrip`, `rstrip`,
`replace(s, old, new)`. In bindings and conditions only: `len`, `split(s, sep=null)`,
`startswith`, `endswith`, `int`, `float`, `round(x, n=null)`, `abs`, `min`, `max`, `sum`, `any`,
`all`, `sorted(xs, by=null, reverse=false)`, `parse_json(s)` (untyped: check it with a constructor,
`Finding(parse_json(s))`), `keys`, `values` and `items` of a record, in key order, and in UTC
`add_days(d, n)` and `days_between(a, b)` (`${add_days(system.today, -7)}`). They give Python's results, but with ASCII digits only, no `nan` and no digit limit, and
`str(x)` is the text `${x}` writes. A null argument fails the call: `${upper(name :- "")}`. See
[Builtins](https://yian.readthedocs.io/expressions/#builtins).

## Types

[Types](https://yian.readthedocs.io/types/)

| Type | Notes |
|---|---|
| `str`, `int`, `float`, `bool` | `int` is any size; an int fits a `float` |
| `date`, `datetime` | Text such as `2026-10-14`, `2026-10-14T10:30:00Z` |
| `int(1..12)`, `int(0..)`, `float(0.0..1.0)` | Inclusive ranges; one end may be open |
| `object` | Any JSON object |
| `dict(str, V)` | A JSON object whose keys are text and whose values are `V`s (any type but an inbox or a memory); `str` is the only key type |
| `Any` | Any JSON value but null; fills only an `Any` slot unless tagged or narrowed |
| `None`, `Optional(X)` | Null; `X` or null |
| `list(X)` | Holds null only if `X` does: `list(Optional(int))` |
| `Literal(a, b)` | One of these texts |
| `Union(A, B)` | One of these records, told apart by a tag field or by shape |
| `file` | Fields `uri`, `mime`, `name` |
| `Message` | Built in: `role` (`user`, `assistant`, `tool`) and `parts` (text, tool calls, a person's `action`s, ...) |
| `Inbox(X)` | A flow input whose events arrive while the run goes on |
| `FileMemory` | A flow input the host binds to a memory; see [Memory](https://yian.readthedocs.io/memory/) |
| `VectorDBMemory(T)` | A flow input the host binds to a memory of items with `T` fields, searched by meaning |

In a tag, `;` separates a type's arguments: `!Literal(a;b)`, `!dict(str;int)`. Under
`typedefs:` a type is plain text, and `,` or `;` works.

Records are closed: an extra field fails the check (an agent's record reply drops it instead; a
union member's reply gets a correction). Every field is required except an `Optional(...)` one.
A typedef can't take a built-in name such as `Message`.

```yaml
typedefs:
  Buy:
    action: Literal(buy)
    qty: int
  Sell:
    action: Literal(sell)
    price: float
  Order: Union(Buy, Sell)
```

Into a child's input (`call`, `map`, `loop`), `list(int)` fits `list(Optional(int))`, a record
fits `object`, and `Literal(small)` fits `Literal(small, large)`. `str` doesn't fit a `Literal`,
`Optional(str)` doesn't fit `str`, and a union doesn't fit one of its members: tag the binding to
check it at run time, or narrow it first. A tagged loop seed allows only an added `null`: under
`acc: !int 0` the body may return `Optional(int)`, and a `null` fails the next run of the body.
Any other wider return (`str` over `!Mode a`) is a load error, tagged or not.

## Models

[Models and providers](https://yian.readthedocs.io/models/). Each agent field takes the first
value set: the agent's `llm_config:`, then each enclosing flow's outward, then
`--provider`/`--model` (or the host's), then `YIAN_DEFAULT_PROVIDER` or the saved default
login. `inherit: false` on an agent skips the flow and CLI layers.

```yaml
llm_config:
  provider: anthropic
  model: claude-sonnet-4-5
  anthropic: {max_tokens: 8000, thinking: {type: adaptive}}
  openai: {reasoning: {effort: high}}   # used only by agents that resolve to openai
```

A field may come from a value (`model: ${input.model}`); null leaves it unset. A value that an
agent in a child flow would inherit must read the root flow's inputs; otherwise pass it down as
an input.

`structured_output: prompt` sends an agent's `output:` schema as an instruction in the prompt,
for a model that can't call tools; the default, `native`, uses the provider's structured output.
`api: responses` or `api: chat` picks the API of an Azure or Chat Completions provider's calls;
unset, the model's name picks it (a `codex` or `gpt-5-pro` model goes to Responses).

## Chat pattern

`templates/chat.yaml` is the shape for a conversation. The flow takes
`owner_messages: !Inbox(Message)`, and a `loop` carries `{summary, history, closed}` plus the
inbox. Each turn:

1. `heard`, a `take: all` on the inbox, waits for the next messages; beside it, `compacted`
   calls `compact_history.yaml`, which folds older turns into the summary once the history
   passes a budget.
2. A condition `case` sends a non-empty `events` to `answered`, a `call` of `respond`.
3. In `respond`, the agent `reply` reads the history as a list `prompt:`, takes the inbox as
   `steer_inbox:` and has `output: !Optional(str)`; the def's `output:` is
   `${[input.said + reply.new_messages]}`, this turn as one list.
4. The turn returns `history: ${compacted.output.history + (answered.output :- [])}` and
   `closed: ${heard.output.closed}`; the loop runs `while: not closed`.

The host ends the chat by closing the inbox (`/exit` in `yian run`'s chat). Try it with
`yian run chat.yaml` from the templates folder.

## Where to look next

| Need | Page |
|---|---|
| Every default and limit, failure codes | [Reference](https://yian.readthedocs.io/reference/) |
| Running from TypeScript, host tools, pending calls | [Embedding yian](https://yian.readthedocs.io/embedding/) |
| Run logs, resume, replay | [How yian works](https://yian.readthedocs.io/how-it-works/) |
| Runnable example flows | [Examples](https://yian.readthedocs.io/examples/) |
