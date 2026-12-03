---
title: "Agents"
description: "Agent nodes: prompts, models, tools, structured output and steering."
---

This page explains `agent` nodes, the steps that call a model. You write the prompt and the
output type; yian builds the request, runs any tool calls the model makes, and checks the reply.
To choose the provider and model, see [Models and providers](/models/).

## A first agent

<!-- yian-test {"replies": ["The customer is happy with the fast delivery."]} -->

```yaml title="summarize.yaml" check=runnable
id: summarize
name: summarize
input:
  review: !str
nodes:
  summary:
    kind: agent
    input:
      review: ${input.review}
    output: !str
    prompt: Summarize this review in one sentence. ${review}
output: ${summary.output}
```

```console
$ yian run summarize.yaml --input review="Arrived in two days, works great."
The customer is happy with the fast delivery.
```

An agent without `tools:` or `skills:` makes one model call, plus one for each reply it
corrects. With them, it runs a tool loop: the model calls tools, reads their results, and calls
again until it gives a final answer.

A reply the provider cut off at the output token limit is no answer: the node fails with
`agent.output_truncated`, whose message names the setting that raises the limit, such as
`openai.max_output_tokens`. A cut reply that still holds a tool call whose arguments parsed runs
it, and the loop goes on.

| Field | What it holds |
|---|---|
| `input` | The values the prompts read, as bindings |
| `prompt` | The user message: a template, or a list of messages |
| `system_prompt` | The system message; replaces yian's default instruction |
| `variables` | Typed local values the prompts read |
| `output` | The reply's type (default `str`) |
| `retries` | Extra attempts to correct a reply that doesn't fit `output:` (default 2) |
| `asserts` | Checks on the result (see [Expressions](/expressions/)) |
| `tools` | The tools the model may call: tools, tool groups, [flows](#flows-as-tools) and [memory](/memory/) inputs by name, or `{group: [tool, ...]}` |
| `skills` | Skill names, or `all` |
| `steer_inbox` | An `Inbox` input whose messages steer the agent while it runs |
| `llm_config` | Provider, model and request settings (see [Models and providers](/models/)) |
| `env` | `max_tool_iterations`, the cap on the tool loop's rounds |

## Prompts

`prompt:` and `system_prompt:` are templates. They read the node's own `input:` names and
`variables:` by bare name, as `${review}`, never `${input.review}`; the [Expressions](/expressions/)
page covers what goes inside `${...}`. An unknown name fails at load.

```yaml
id: brief
name: brief
input:
  topic: !str
nodes:
  writer:
    kind: agent
    input:
      topic: ${input.topic}
    variables:
      sentences: !int(1..12) 3
      tone: !str plain
    system_prompt: You write short briefs for busy readers.
    prompt: Write ${sentences} ${tone} sentences about ${topic}.
    output: !str
output: ${writer.output}
```

- `system_prompt:` replaces yian's default instruction; it doesn't add to it. Every model call
  of the node starts with it.
- Each `variables:` entry is a type tag and a value, checked at load, or an `!include(T)` that
  reads both from a file (see [Prompts in files](#prompts-in-files)). Variables can't share a
  name with an input or start with `__`.

### Prompts in files

To keep a long prompt in its own file, read it with `!include` and a path relative to the flow
file's folder.

```md title="prompts/writer.md"
Write ${sentences} ${tone} sentences about ${topic}.
```

```yaml title="brief_file.yaml"
id: brief_file
name: brief_file
input:
  topic: !str
nodes:
  writer:
    kind: agent
    input:
      topic: ${input.topic}
    variables:
      sentences: !int(1..12) 3
      tone: !str plain
    system_prompt: You write short briefs for busy readers.
    prompt: !include prompts/writer.md
    output: !str
output: ${writer.output}
```

- The file's text is the value, as if written there in quotes: a `${...}` in it is checked at
  load, and its final newline is kept. Its line endings read as LF. The text isn't YAML, so an
  included file can't include another.
- `!include` works on any text value. It fails at load on a key, a list or a mapping, and where
  a type goes: `input:` and `variables:` declarations, a node's `output:` and `typedefs:`.
- The file must be UTF-8 text of at most `YIAN_MAX_INCLUDE_BYTES` (see
  [Reference](/reference/#all-defaults-and-limits)), and a load with a root folder, such as
  `yian check --root`, refuses one outside it. A missing or unreadable file fails at load, at the
  `!include`.
- A run records the text, so a resume uses the text the run started with, whatever the file
  holds by then.

To send a file exactly as written, read it with `!include(str)`. Its text is never a template:
`$$`, `${...}` and its line endings stay as they are, so a prompt an optimizer rewrites, or one
that writes math or shell, reaches the model unchanged. `!include(T)` reads a file as a value of
type `T` wherever a tag goes, as if `!T` and the value were written there. That reads few-shot
examples or a table into a variable:

```md title="prompts/tutor.md"
Write math as $$x^2$$. Shell paths start at ${HOME}.
```

```json title="examples.json"
["Q: 2+2? A: 4", "Q: 3+3? A: 6"]
```

```yaml title="tutor.yaml"
id: tutor
name: tutor
input:
  question: !str
nodes:
  tutor:
    kind: agent
    input:
      question: ${input.question}
    variables:
      examples: !include(list(str)) examples.json
    system_prompt: !include(str) prompts/tutor.md
    prompt: "Examples:\n${join(examples, '\n')}\n\nQ: ${question}"
    output: !str
output: ${tutor.output}
```

- A `T` whose every value but null is text reads the file's text, as `str` does: a typedef
  naming `str`, `Optional(str)` or a `Literal`. The text is then checked against `T`.
- Any other `T` reads the file as one YAML value, so JSON works too. It can't hold a tag, so it
  can't include another file, nor an anchor, an alias, a `<<:` merge key or a repeated key. Its
  strings are never templates.
- The value is checked against `T` at load, as a literal after `!T` is. A file that doesn't hold
  one such value, or holds one that doesn't fit, fails at the tag; the error names the file, the
  line in it and the place in the value, such as `examples[2]`.
- `${examples}` writes a variable's value as it is, without reading it as a template again.
- A `T` that reads text works on any text value, as `!include` does, and gives the text exactly:
  `prompt:`, `system_prompt:`, a list prompt's messages, `code:`, `description:` and the like.
  It fails at load where the flow writes a condition, an expression or a template of its own:
  `when:`, `on:`, `while:`, `until:`, `times:`, `max:`, `asserts:`, a map's `over:`,
  `steer_inbox:` and its `render:`, and an ask's `adaptive_questions.prompt`. A case's `then:` or
  `else:` takes it in its own entry in `nodes:`.
- A `T` that reads YAML goes only where a tag goes.
- Its path, the root folder, the size cap and the record work as for `!include`.

To build a system prompt from several files, read each into a variable and join them in the
prompt; `rstrip` drops a file's final newline. The files' `$$` and `${...}` reach the model as
written:

```yaml check=fragment
variables:
  system_md: !include(str) prompts/system.md
  skill_main: !include(str) skills/main.md
system_prompt: "${rstrip(system_md)}\n\n## Skill: main\n\n${skill_main}"
```

### A list prompt

To send a conversation as real turns, give `prompt:` a list. Each item is either `${name}`
alone, naming an input that holds a message or a list of messages, or a one-key `user:` or
`assistant:` message whose text is a template.

```yaml
id: reply
name: reply
input:
  history: !list(Message)
  message: !str
nodes:
  answer:
    kind: agent
    input:
      history: ${input.history}
      message: ${input.message}
    output: !str
    prompt:
      - ${history}
      - user: ${message}
output: ${answer.output}
```

`Message` is the built-in message type (see [Types](/types/)); a record with `role` (`user` or
`assistant`) and `text` works too. The last item must be a user message. An agent's `${answer.new_messages}` holds the
messages its call added (replies, tool calls and their results), so a chat loop can append them
to its history, and a `case` can route on them.

## Structured output

An `output:` of `!str` or `!Optional(str)` keeps the reply as free text. Any other type, such as
a record (`{name: !str, score: !int}`), a list, a number or a `Literal(...)`, asks the model for a
value of that type and checks the reply against it.

<!-- yian-test {"replies": ["{\"name\": \"Ada\", \"score\": 9}"]} -->

```yaml title="extract.yaml" check=runnable
id: extract
name: extract
input:
  text: !str
output:
  name: !str
  score: !int(0..10)
kind: agent
prompt: Give the person's name and a 0-10 score for how happy they sound. ${text}
```

```console
$ yian run extract.yaml --input text="Ada loved the new release."
{"name":"Ada","score":9}
```

- yian uses the provider's structured output (a tool or a JSON-schema format). For a model that
  can't call tools, such as some self-hosted ones, set `structured_output: prompt` in
  `llm_config:`: the schema then goes in the prompt as a JSON instruction.
- A `date` or `datetime` field tells the model the [form](/types/) yian accepts, such as
  `2026-10-14` or `2026-10-14T10:30:00Z`.
- A reply that doesn't fit stays in the conversation, followed by a correction naming the
  problem, and the model tries again, up to `retries:` times. Then the node fails with
  `agent.output_invalid`, or with `agent.output_truncated` when the provider cut the last reply
  off at the output token limit.
- An `int` takes a whole number the model writes as a float, such as `2.0`.
- A record reply keeps only the fields its type declares, and drops any other field without a
  correction. A [union](/types/#unions) member is stricter: a field it, or a record inside it,
  doesn't declare gets a correction and another try.
- `output:` can't hold `file` or `None`, and nests at most 16 levels. Build such a value in a
  [CODE node](/code-and-tools/).

## Tools

`tools:` grants tools by name. The model sees each tool's name, description and argument schema,
and decides when to call it.

```yaml check=fragment
researcher:
  kind: agent
  input:
    question: ${input.question}
  tools: [github, ask_user]
  env:
    max_tool_iterations: 20
  prompt: Answer ${question}. Ask the user only if a detail is missing.
  output: !str
```

`tools:` is always a list. A **tool group** holds several tools, such as all the tools of one MCP
server. Each entry grants one of these:

| Entry | Grants | The model sees |
|---|---|---|
| `ask_user` | One tool | `ask_user` |
| `github` | A whole group | `github_search`, `github_create_issue`, ... |
| `{github: [search]}` | Some tools of a group | `github_search` |

- A group's tools show as `<group>_<tool>`, so two groups may each have a `search`.
- A bare tool name, such as `search`, finds a group's tool when only one group has it, and keeps
  its own name. When two groups have one, grant it as `{github: [search]}`.
- A tool in two granted groups is offered once, under the first grant's name.
- The run fails before it starts when a granted name is missing or held by two groups, a group
  lacks a listed tool, or two granted tools would show one name.

| Where tools come from | How |
|---|---|
| `ask_user` | Built in. The model asks the person running the flow a question, with optional answer choices. `yian run` asks in the terminal; a host must pass an `ask` handler in its tools |
| MCP servers | `yian run` reads them from config files (below). Each server is a tool group named after it |
| Host tools | A program passes them to the run (below) |
| Flows | A `defs:` entry or `uses:` alias of the agent's file, granted by its name, or a library's defs (below) |
| [Tool modules](/code-and-tools/#tool-modules) | A `uses:` alias of a `.ts`, `.js` or `.mjs` file: `crm: ./crm.ts` grants its tools as a group (`crm_lookup`, ...), and `quote: ./tools.ts:quote` one export as the tool `quote` |

- The calls in one reply run one at a time, except that consecutive calls to tools marked safe to
  run together start together: a host or module tool's `isConcurrencySafe`, or an MCP server's
  `concurrencySafe`. Results reach the model in call order.
- A tool that throws `ReportedToolError` doesn't fail the node: the model reads the message as
  the call's result and carries on. MCP tool errors work this way. Any other error fails the node.
- A host program can check each call before it runs, and run, refuse or hold it (see
  [Gate tool calls](/embedding/#gate-tool-calls)). The model reads a refusal as the call's error.
- `max_tool_iterations` caps the tool loop's rounds. The default is 50, and `-1` means no cap. At the
  cap, a reply that still asks for tools runs none of them, and the model answers once more. Set
  it in the node's `env:` or the flow's `env:`.

These mistakes of the model, and the cap, don't fail the node. The call never reaches a tool,
and the model reads an error result instead:

| The model | It reads |
|---|---|
| Sends arguments that aren't valid JSON, or that hold more than `YIAN_MAX_RECEIVED_JSON_VALUES` values | `Arguments for <tool> are not valid JSON; send them as one JSON object.` |
| Calls a tool it wasn't granted | `Unavailable tool: <tool>` |
| Sends arguments the tool's schema or validator refuses | The check's message |
| Still calls tools at `max_tool_iterations: N` | `Tool-call limit reached (N turns). No more tool calls will run; give your final answer now.` |

The model's reply after the cap is the last. If it still calls tools, they get the same result,
and its text is the output. A structured agent then makes its structured call.

A reply that gives two tool calls the same id, or whose arguments nest deeper than
`YIAN_MAX_VALUE_NESTING`, however deep, still fails the node. So do arguments that nest too deep
before they pass `YIAN_MAX_RECEIVED_JSON_VALUES` values.

### MCP servers

`yian run` reads `~/.yian/mcp.json` when it exists, then each `--mcp-config FILE`. A later
file's entry replaces an earlier one of the same name. Its commands run as you, so `yian run`
refuses `~/.yian/mcp.json` unless you own it and no one else can write it
(`chmod go-w ~/.yian/mcp.json` fixes that); `--mcp-config` files aren't checked.

```sh
yian run research.yaml --mcp-config ./mcp.json --input question="Which issues are stale?"
```

The file uses the `mcpServers` format other MCP clients use:

```json
{
  "mcpServers": {
    "files": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "${HOME}/notes"]
    },
    "github": {
      "url": "https://mcp.example.com/github",
      "headers": { "Authorization": "Bearer ${GITHUB_TOKEN}" }
    }
  }
}
```

| Key | Meaning |
|---|---|
| `command`, `args`, `env`, `cwd` | A stdio server started as a subprocess |
| `url`, `headers` | A streamable HTTP server |
| `type` | Optional: `stdio`, `http` or `streamable-http`; must match `command` or `url` |
| `disabled` | `true` turns the server off, even one an earlier file defines |
| `concurrencySafe` | `true`, or a list of tool names: those tools' calls in one reply may run together (default `false`) |

- An entry has exactly one of `command` and `url`. SSE servers aren't supported.
- A `url` must use `https`. Plain `http` works only for `localhost`, `127.0.0.1` and `[::1]`,
  as for a provider's `base_url`, so headers and tokens never cross the network in cleartext.
- A key set to `null` counts as absent.
- A server can't share a name with a registered tool or a built-in: `take`, `sleep`, `ask`,
  `ask_user`, `load_skill`, `background_list`, `background_wait`, `background_cancel`.
- A server may share its name with one of its own tools, as a server keyed `fetch` that lists
  `fetch` does. `tools: [fetch]` then grants the whole server, `{fetch: [fetch]}` just the tool,
  and a TOOL node's `call: fetch` calls the tool.
- A model sees a server's tools as `<server>_<tool>`, so name servers with letters, digits, `_`
  and `-`. The run fails before it starts on a name a model can't call, or one past 64 characters.
- In `command`, `args`, `cwd`, `url` and the values of `env` and `headers`, `${VAR}` reads an
  environment variable, `${VAR:-default}` gives a fallback, and `$$` is a literal `$`. An unset
  variable with no fallback is an error, so keep tokens in the environment, not the file.
- A stdio server gets only a minimal environment (`PATH`, `HOME` and a few more) plus its `env`.
- A result's text that holds half a character, as text cut inside an emoji does, reaches the model
  with `�` in its place. Structured content that isn't a yian value is reported as a failed call.
- A server starts when the flow names it: a grant of `github` or `{github: [search]}`, or a TOOL
  node's `call: {github: search}`. A bare tool name, as `call: search` or a grant of
  `search`, starts the servers in file order until one lists it, then stops those the flow
  doesn't use, so name the server when one is slow to start or does something when it starts.
- The run's servers start together and stop together when it ends. The config files are read
  only when the flow names a tool yian doesn't already have.
- If a server dies mid-run, the next call starts it again (over HTTP, opens a new session), once.
  A call it was running fails with its exit code and last stderr lines, and isn't sent again.
- MCP needs the optional package `@modelcontextprotocol/client` 2.3.1 installed beside yian.

### Host tools

A program that runs flows passes its own tools in `runFlow`'s `tools` option. Build a tool with
`tool()` from a JSON Schema or a Standard Schema validator (zod, valibot, ArkType):

```ts
import { loadFlow, runFlow, tool } from "@ngocbh/yian";

const search = tool({
  name: "search",
  description: "Search the docs and return the best matching passage.",
  parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
  isConcurrencySafe: () => true,
  execute: async ({ query }) => lookup(String(query)),
});

const result = await runFlow(flow, { question }, { tools: { search, toolbox: [a, b] } });
```

`isConcurrencySafe` lets the model's calls to `search` in one reply run together. It gets the
checked arguments and must return `true` at once; without it, or when it throws or returns a
Promise, the call runs alone. Mark only tools whose calls don't depend on each other.

A tool's validators and `isConcurrencySafe` run before the host's
[`beforeToolCall`](/embedding/#gate-tool-calls) check, which reads the model's arguments, not the
validator's output. Keep both free of effects: a checked call may be refused and never run.

A tool that passes `ctx.callId` to its service as an idempotency key can set `resumable: true`.
When a crash or a stop cuts off an agent's call to it before the result is recorded, the resumed
agent sends the call again, with the same `ctx.callId`, instead of telling the model the outcome
is unknown. A call of it in the background re-attaches after a restart the same way; work it keeps
outside the process may run on when the call is aborted with `BackgroundDetached`, to be found
again by `ctx.callId` (see [Background calls' lifetime](/embedding/#background-calls-lifetime)).
Leave it unset (`false`) for any tool that could act twice.

Two options serve the host's check:

- `gateTarget(args, ctx)` says what a call acts on, such as the held call an `approve` tool would
  release. It gets what `execute` gets and returns `null` or a JSON object, which the hook reads
  as `call.target` and a held call keeps, never cut short. It runs only when the hook is asked,
  after the validators: make it quick and free of effects. When it throws, gives anything else,
  or gives a target whose hold would be over the run's `YIAN_MAX_EVENT_BYTES`, the call is
  refused without asking the hook.
- `refuseUngated: "<text>"` keeps the tool from ever running unchecked, anywhere. In a run
  without the hook, an agent's call to it reads the text as its error, as does a call whose
  target failed; a TOOL node's call to it, which nothing checks, fails, gated or not. So a flow
  wrapping the tool can't reach it either.

A key holding one tool must match its name; a key holding a list is a tool group. Two groups may
hold tools of one name, but two tools that could show one name, such as a tool `github_search` and
group `github`'s `search`, are refused. The `tools` option replaces the run's tools, so pass
everything the flow names. See
[Embedding yian](/embedding/) for tool context, pending calls and MCP from a program.

### Flows as tools

An agent can grant a flow its file names, a `defs:` entry or a [`uses:`](/control-flow/#import-a-flow-from-another-file-with-uses)
alias, as one tool. The model decides when to call it, as for any tool:

<!-- yian-test {"replies": ["The flow said HI!"]} -->

```yaml title="helper.yaml" check=runnable
id: helper
name: helper
defs:
  shout:
    description: Shout a text back in capitals.
    input:
      text: !str
    nodes:
      loud:
        kind: code
        input:
          text: ${input.text}
        output: !str
        code: return inputs.text.toUpperCase() + "!"
    output: ${loud.output}
nodes:
  helper:
    kind: agent
    tools: [shout]
    prompt: Shout hi, then say what came back.
    output: !str
output: ${helper.output}
```

```console
$ yian run helper.yaml
The flow said HI!
```

- The model sees the flow's name, its `description:` and its inputs as the arguments: each input
  is a property, required unless it has a default or is `Optional`.
- A call runs the flow inside the run, as a `call` node runs a child: its nodes join the graph
  under the agent, as `helper/shout#0/loud` for the agent's first call of `shout`, and every step
  is in the run log. A crash inside it resumes inside it, and a question it asks waits like any
  other: the host answers its `ask` node's call, not the flow call.
- The model reads the flow's output: text as itself, any other value as JSON, cut to
  `YIAN_MAX_FLOW_RESULT_CHARS` characters (20,000 by default). The run log holds the whole value.
- A reply's flow calls start once its other calls have run, and run together, up to the worker
  count, as `map` items do. Each counts as one tool call of its reply.
- A failure inside the flow is the call's error result, and the agent goes on: the model reads
  `Flow shout failed at node loud (node.execute): <message>`. The flow's other unfinished nodes end
  with it, its open questions included. A call whose flow would grow the run's graph past
  `YIAN_MAX_TOTAL_NODES` doesn't start, and the model reads why.
- A host interrupt of the agent's `steer_inbox` ends its running flow calls where they are, open
  questions included, and the model reads them as interrupted, as for a pending `ask_user`.
- A granted flow needs a `description:`, and inputs a model can send: an `Inbox`, memory or `file`
  input is a load error. So is the group form `{shout: [x]}`, a flow or library named like a
  built-in tool or a memory input, and a flow that grants itself, directly or through another
  flow.
- A granted library def or module tool that would show under a built-in's name, such as `load`'s
  `skill` as `load_skill`, is refused: at load, or at run start for a whole module grant, whose
  tools are listed then.
- A run is refused before it starts when a granted flow, library or tool module has the name of
  one of its host tools or tool groups, or when a granted flow or module tool and a granted host
  tool would show one name. This holds for every agent of the flow, even one that never runs.
- A host never sees a flow call once its flow runs: `pendingCalls` and a run's `waits` leave it
  out, and `complete` refuses it (`not_host_call`). A host's
  [`beforeToolCall`](/embedding/#gate-tool-calls) checks it first, and the flow of a call it holds
  runs only once released; `complete` answers a held call without running the flow.

A [library](/flows/#library-files) alias grants its defs, each shown as `<alias>_<def>`:

| Entry | Grants | The model sees |
|---|---|---|
| `billing` | Every def of the library | `billing_quote`, `billing_refund`, ... |
| `{billing: [quote]}` | The listed defs | `billing_quote` |

- Each def runs as a granted flow does, under its shown name: `helper/billing_quote#0/...`.
- A def granted twice, as in `[billing, {billing: [quote]}]`, is offered once.
- Each granted def needs a `description:`. When a whole grant includes a def without one, the load
  error names the def.
- A bare `quote` never names a library's def. A flow's own `defs:` are private, so
  `{clean: [trim]}` on a flow alias is a load error.

### Background calls

A host tool can declare `background:` (see [Embedding yian](/embedding/#tools-and-skills)), and
so can a [tool module](/code-and-tools/#tool-modules)'s: its calls may then keep running in the
background while the agent goes on. An agent lets its tools do
so with `background_tools: true`. A call's end comes back as a message, so the agent works in a
loop that takes its steer inbox:

```yaml
id: builder
name: builder
input:
  m: !Inbox(Message)
nodes:
  turns:
    kind: loop
    input:
      m: ${input.m}
      said: !Optional(str) null
    times: 10
    nodes:
      heard: {kind: call, call: take, input: {from: "${input.m}", take: all}}
      worker:
        kind: agent
        input: {got: "${heard.output.events}"}
        prompt: "New messages: ${got}"
        steer_inbox: ${input.m}
        background_tools: true
        tools: [build]
        output: !Optional(str)
    output:
      said: ${worker.output}
output: ${turns.output.said}
```

- `background_tools:` is `true` or `false`, the default. With `false`, every call runs to its end.
- With `true`, the agent needs a `steer_inbox:` whose events can be a `Message`, such as
  `Inbox(Message)`: a background call reports there. Without one, or with an
  `Inbox(str)`, the flow doesn't load. Nor does an agent with `true` in a flow granted as a tool.
- A run with such an agent needs a run log, and each of its granted tools that declares
  `background:` signs with its label, else the name the model sees. The run throws a
  `RangeError` before it starts when that label, or the part before its number, fails
  `labelRefusal` or reads as one of the host's people or a label stem it keeps for other tools
  (the [`background`](/embedding/#runflow-options) option).
- yian reserves the names `background_list`, `background_wait` and `background_cancel`: no tool,
  group's tool, library def or module tool may show under them.
- The model sees yian's `wait` argument on each such tool, in place of one the tool declares:
  ``Seconds to wait before moving to the background (default 5, at most 120); 0 runs it in the
  background at once.``, with the tool's own `wait` and `maxWait`. A `wait` that isn't seconds of 0
  or more is the call's error, `` `wait` must be seconds, 0 or more ``, and a longer one is cut to
  `maxWait`. The tool never gets it; the host's
  [`beforeToolCall`](/embedding/#gate-tool-calls) sees it among the model's arguments.
- At most `YIAN_BACKGROUND_MAX_OPEN` calls (8) are open per run and steer inbox, so per agent
  across turns. A reply's call counts the calls that had moved and were still open when the reply
  came, and the reply's earlier calls that moved or are still in their window. So agents sharing
  an inbox see each other's calls only once they move, and a held call doesn't count until its
  release. Past the cap a call is refused before
  [`beforeToolCall`](/embedding/#gate-tool-calls) is asked, and the model reads `8 background
  calls are open: wait on one with background_wait, or stop one with background_cancel.` A call
  the host released after a hold isn't refused again.
- The agent is also granted three **built-ins**, after its tools and never asked about by
  `beforeToolCall`. Each acts on the calls of its run and steer inbox, so on the calls its earlier
  turns made too. The model gets no reminder of its calls each turn; it asks.
  - `background_list` lists the calls still running: ``- build 1 (handle `…`), build, running
    12 s, here, last output: 40%``, or `in another process`. It may run beside other calls.
  - `background_wait(handles?, seconds?)` waits on the calls named, by default all of them, and
    returns at the first end, which its result shows in full in place of the end note, at a new
    message, or after `seconds` (at most and by default `YIAN_BACKGROUND_MAX_WAIT_SECONDS`, 120).
    Named calls that have ended return their whole results at once, read from the log, with the
    others still running listed. A call it can't wait on, as one that runs in another process or
    that another agent's wait waits on, is named with why, and the wait still waits: its note
    comes as a new message. One a cancel ends while it waits reads that it was cancelled. An
    interrupt ends it as it ends any call.
  - `background_cancel(handle)` cancels the call: `Cancelled build 1.`, or how it ended when it
    already had.

A call of such a tool, a released one included, runs in a **window** of its `wait` (5 s unless
the tool or `YIAN_BACKGROUND_WAIT_SECONDS` says otherwise). A call that ends in it is an ordinary
result. One still running when the window ends, at once for a `wait` of 0, when a steer lands (a
message besides a person's action), or when the host interrupts the agent, **moves to the
background**:

- The model reads, as the call's result: ``Still running in the background as `build 1` (handle
  `<run>/<node>/<n>/<index>`, 5 s so far). You'll be told when it ends; don't poll it.``, then
  why it moved early, if it did, and the text of the tool's `onYield` hook, else the call's last
  progress. The agent goes on.
- The label comes from the tool's [`onYield`](/embedding/#tools-and-skills) hook, else its declared
  `label`, else the name the model sees. One that ends in a number is kept; any other is numbered
  across the run (`build 1`, `build 2`), skipping a number whose label reads as another call's
  (`build 2` beside `Build 1`) or as one of the host's [`signers`](/embedding/#runflow-options),
  such as a child run's. A kept label in use, or one that reads as another call's (`Build 1`
  beside `build 1`) or a signer's, and a label that reads as one of the host's people or a stem it
  keeps for other tools, is signed `<tool> <k>` instead, with a warning. So is the call of a hook that throws,
  answers past `YIAN_BACKGROUND_YIELD_GRACE_SECONDS` (2 s) or gives anything but `{label?,
  text?}`. Nothing fails.
- A call that ends while its hook is asked ends in its window after all: its value is its result,
  and what it throws fails the node, as in the foreground. Without a hook the same throw comes
  after the move, and the end note says the call `failed`.
- When the call ends, its **end note** reaches the agent's steer inbox: a message signed by the
  label, such as `build 1 (handle …) ended after 40 s: done.` and then the result, cut at
  `YIAN_BACKGROUND_NOTE_CHARS` characters (the cut says `background_wait` with the call's handle
  returns all of it). It steers the agent if it is running. Else it waits in the inbox until the
  host moves the run, as an [`onNote`](/embedding/#runflow-options) that calls `advance` does;
  then the loop's take reads it and starts a turn, an ordinary one, held to the agent's caps.
- While it runs in the background, a call may send **notes** with
  [`ctx.background.note()`](/embedding/#tools-and-skills), at most `YIAN_BACKGROUND_MAX_NOTES` (20).
  A loud one, `build 1 (handle …) is still running.` and then the text, reaches the agent as the
  end note does, and as a steer it moves the agent's other calls still in their window. A quiet
  one is an action signed by the label: it joins the agent's next model call and starts none. A
  loop that takes the steer inbox must skip a turn whose messages are all actions and keep them
  for the next one, as `yian chat`'s `noted` does (see
  [Steering and interrupts](#steering-and-interrupts)); otherwise a quiet note left unread starts a
  turn, or, skipped and not kept, never reaches the agent.
- When the run refuses an end note because the steer inbox is closed, or a host's send took its
  key, the call settles `refused`: a `background_settled` record keeps its result, and `onNote`
  hears of it. A taken key is warned of too. (A note refused because the run ended, or the call
  settled some other way, is dropped; an end refused for any other reason is warned of, and the call
  stays open until a reconcile takes it up.)
- A call runs at most its **time limit** from its start: its tool's `timeLimit`, else
  `YIAN_BACKGROUND_TIME_LIMIT_SECONDS` (30 minutes); `timeLimit: null`, or a setting of -1, sets
  none. Past it, yian stops the call and sends its end note at once, `… ended after 1800 s:
  timed_out.` then `It was stopped at its time limit (30m).`; a value it gives later is dropped. A
  call a crash cut off before it moved, sent again, starts its limit over.
- The host can cancel calls with `cancelBackground` or an interrupt that cancels them (see
  [Interrupt and cancel](/embedding/#interrupt-and-cancel)): they settle `cancelled`, and no note
  follows. A call that interrupt's reply was still moving is cancelled as it moves: the model reads
  `Cancelled by the interrupt after 3 s.`
- The run's end (success, failure or cancel) and a host stop settle the calls still running
  `cancelled`, and no note follows; the run's result lists the calls its end cancelled
  ([`RunResult.background`](/embedding/#runresult)). So a flow whose answer ends the run gains
  nothing from `background_tools`. The process that runs a call stops it once it reads such a
  record: at once when it lands there, else within `YIAN_BACKGROUND_WATCH_SECONDS` (1 s), the
  watch on the log. Until then the call runs on, and its note is dropped.
- A moved call runs beside the model's later calls, even for a tool whose calls never run together:
  such a tool must order its own work.
- An agent whose steer inbox can't hold a `Message` (a def's `Inbox(Any)` given the run's
  `Inbox(str)`) runs its calls to their end, with one warning.
- A call still running when its process exits, or that its host
  [detaches](/embedding/#background-calls-lifetime), stops there. Once its owner's lease is free,
  the run's next `advance` [reconciles](/embedding/#after-a-restart) it first: the agent gets a
  quiet lost note, ``build 1 (handle `…`) is run by no process any more: outcome unknown; check
  before retrying.``, which settles the call `lost`. So does a call whose end note couldn't be sent at
  all (a disk error, say). A resumable tool's call re-attaches instead: it runs again under its
  handle and label, its time limit counted from its first start. The notes a dead process's
  [hold](/embedding/#hold-background-notes) withheld go again then.

## Skills

A skill is a folder holding a `SKILL.md` file: YAML front matter with a `description` and an optional
`name` (default: the folder's name), then Markdown instructions. Other files in the folder come with it. This is the format Claude
Code and Codex use.

```yaml check=fragment
reviewer:
  kind: agent
  skills: [code-review, release-notes]
  input:
    diff: ${input.diff}
  prompt: Review this change. ${diff}
  output: !str
```

The model sees only each skill's name and description. When it needs one, it calls the built-in
`load_skill` tool, which returns the instructions, or a file in the skill's folder such as
`references/checklist.md`. Files must be UTF-8 text of at most 256 KiB; paths outside the folder
and hidden files are refused, including through symlinks. A refused call doesn't fail the node:
the model gets the error and carries on.

- `skills: [name, ...]` grants those skills; `skills: all` grants every skill the run has.
- Names use lowercase letters, digits and single hyphens, up to 64 characters.
- The run fails before it starts when a granted skill is missing.

`yian run` reads skills from these folders; the first folder with a name wins:

1. `~/.claude/skills`, then `~/.agents/skills`;
2. `.claude/skills`, then `.agents/skills`, in the current directory, then in each parent up to
   the git root (outside a git repo, the current directory only).

A broken skill is skipped with a warning. Check a skill folder with `yian skills check`:

```console
$ yian skills check skills/brief
skills/brief: ok (brief)
```

A host passes skills in `runFlow`'s `skills` option, a map built with `loadSkills(roots)` from
`@ngocbh/yian/skills`.

## Steering and interrupts

`steer_inbox:` lets someone add to an agent's task while it runs, like typing a follow-up to a
coding agent. It names one of the flow's `Inbox` inputs:

```yaml
id: researcher
name: researcher
input:
  question: !str
  notes: !Inbox(str)
nodes:
  worker:
    kind: agent
    input:
      question: ${input.question}
    steer_inbox: ${input.notes}
    prompt: Research ${question} and answer it.
    output: !Optional(str)
output: ${worker.output :- "(stopped)"}
```

- **Steers.** Before each model call, the agent reads everything queued in the inbox and sends it
  with that request as a user message. A steer that arrives during the final answer gets one more
  model call, within `max_tool_iterations`. An agent with
  [structured output](/agents/#structured-output) and no tools or skills reads its steers once,
  before its only call.
- **Waiting tools.** A tool call that waits, such as a long command, can end early when a steer
  arrives, so the agent reads it at its next step, once the reply's other calls end: the tool
  watches [`ctx.steered`](/embedding/#tools-and-skills), which is already aborted when the steer
  came during the model call. An action, or a message to a queue, doesn't abort it.
- **Render.** `steer_inbox: {from: ${input.notes}, render: "From the owner: ${event}"}` wraps each
  message in a template. The template reads only `${event}`. A `Message` with an `author` keeps it:
  the model reads the rendered text inside that author's
  [label](/embedding/#label-speakers-for-an-outside-agent), as it reads an unrendered one.
- **A queue.** A message meant for the next turn goes to a second inbox, which only the `take`
  that starts a turn reads; see [A queue the steers don't read](/inboxes/#a-queue-the-steers-dont-read).
- **Actions.** A `Message` whose parts are all `action` parts records something a person did with
  one of the agent's tools (see [Embedding yian](/embedding/#record-a-persons-action)). It joins
  the next model call, signed by its `author`, but never causes one: one queued at the final answer
  stays unread for the next reader. It skips `render:`. A `take` still wakes for it, so a chat loop
  keeps it for the next turn instead of answering it. A background call's quiet note is one too.
  This condition tells one apart:
  `len(m.parts) > 0 and all([p.type == "action" for p in m.parts])`.
- **Interrupts.** A host can interrupt every agent reading an inbox, or, when none is, the first
  to open it before the next take (see [Turns and interrupts](/inboxes/#turns-and-interrupts)).
  The agent stops at its next safe point: before a model call, while it waits for a reply, between
  streamed chunks, at the end of the stream (a reply whose text had all arrived is still cut), or
  before a tool call. A running tool call finishes, early when its tool watches
  [`ctx.interrupted`](/embedding/#tools-and-skills), and an MCP server's call is cancelled. A call
  in [background mode](#background-calls) still in its window moves to the background instead, and
  its end note starts a turn as any does. A running [flow call](#flows-as-tools) ends where it is.
  In `yian run`'s chat, Ctrl-C or Esc during a turn does this.
- **The result.** An interrupted agent's output is null. With an `Optional(...)` output it
  succeeds, so the flow can route on null as above. Any other output fails the node with
  `agent.interrupted`.

The host sends steers and interrupts through the run log; see [Inboxes and waiting](/inboxes/)
and [Embedding yian](/embedding/).

## Memory

An agent keeps notes across runs in a memory, a flow input such as `lessons: !FileMemory`.
`${lessons}` in a prompt renders its recall, and `tools: [{lessons: [read, append]}]` grants its
tools, which the model sees as `lessons_read` and `lessons_append`. See [Memory](/memory/).
