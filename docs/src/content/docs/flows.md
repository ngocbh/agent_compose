---
title: "Flows and nodes"
description: "The shape of a flow file: inputs, outputs, nodes and how they are ordered."
---

A flow is a YAML file that works like a function: it takes typed inputs, runs a graph of nodes,
and returns an output. This page explains the shape of the file and how its nodes fit together.

## A first flow

This flow adds tax to a price. The `total` node runs a line of code; `summary` is a value that
reads it.

```yaml title="order-total.yaml" check=runnable
id: order-total
name: Order total
description: Add tax to a price and describe the result.
input:
  price: !float
  rate: !float 0.2
nodes:
  total:
    kind: code
    input:
      price: ${input.price}
      rate: ${input.rate}
    output: !float
    code: |
      return inputs.price * (1 + inputs.rate);
  summary: !str "Total with tax: ${total.output}"
output:
  total: ${total.output}
  summary: ${summary.output}
```

```console
$ yian run order-total.yaml --input price=10
{"summary":"Total with tax: 12","total":12}
```

There is no list of edges. `summary` reads `${total.output}`, so yian runs `total` first.

## The file shape

A flow file is a mapping of these top-level keys:

| Key | Required | What it holds |
|---|---|---|
| `id` | yes | A stable identifier for the flow |
| `name` | yes | A display name |
| `description` | no | One line on what the flow does |
| `version` | no | Any version text, such as `v2` |
| `input` | no | The flow's inputs, each with a type (see [Inputs](#inputs)) |
| `nodes` | yes, except in a [library](#library-files) | The body: nodes and values, keyed by id (see [Nodes](#nodes)) |
| `output` | no | What the flow returns (see [Outputs](#outputs)) |
| `asserts` | no | Conditions on inputs and results (see [Asserts](#asserts)) |
| `typedefs` | no | Named types (see [Types](/types/)) |
| `defs` | no | Child flows defined in this file (see [Control flow](/control-flow/)) |
| `uses` | no | Child flows, libraries and [tool modules](/code-and-tools/#tool-modules) from other files, by alias (see [Import a flow](/control-flow/#import-a-flow-from-another-file-with-uses)) |
| `system` | no | `paths:`, a list of folders, relative to this file, where `uses:` also looks after this file's folder |
| `llm_config` | no | Model defaults for every agent (see [Models and providers](/models/)) |
| `env` | no | Settings for every node in this flow, such as an agent's `max_tool_iterations`; a child flow doesn't inherit them (see [Agents](/agents/)) |

Any other key is a load error, so a typo such as `nodez:` fails loudly. Keys that start with
`x-` are the exception: yian ignores them, so use them for notes or to hold YAML anchors.
Run `yian check flow.yaml` to see a flow's load errors without running it.

The paths a flow file names (`uses:` refs, `system.paths`, CODE files, tool modules and `!include` files)
resolve from the file's real folder, symlinks followed: a flow run through a symlink, or from a
symlinked folder, uses the files beside its target, not beside the link.

```yaml
id: weekly-report
name: Weekly report
x-owner: data-team
nodes:
  title: !str Weekly report
output: ${title.output}
```

Every mapping key in the file must be text. Quote a key YAML would read as a boolean, number or
null (`"true":`). A mapping can't repeat a key, and a repeated node id is a load error.

Names that start with `__` belong to yian, which generates them. A node id, an input of a flow or
a node, a flow output or an agent variable can't start with `__`.

## Inputs

Each input is a name and a [YAML tag](/types/#yaml-tags) that gives its type, with an optional
default after it. The name is an identifier, as a [node id](#node-ids) is: ASCII letters, digits
and `_`, not starting with a digit, so `${input.<name>}` can read it. Write `first_name`, not
`first-name`; any other name is a load error, in a child flow too.

```yaml
id: inputs-demo
name: inputs demo
input:
  qty: !int                  # required
  tags: !list(str) []        # optional; defaults to []
  note: !Optional(str)       # optional; null when omitted
nodes:
  count: !int ${input.qty}
output: ${count.output}
```

| You write | Meaning |
|---|---|
| `qty: !int` | Required |
| `qty: !int 5` | Optional. An omitted `qty` is `5` |
| `note: !Optional(str)` | Optional. An omitted `note` is null |
| `note: !Optional(str) null` | The same, with the null written out |

A default is a literal, checked against the type when the flow loads. A `${...}` inside a
default stays text. A null default needs an `Optional` type.

Nodes read an input as `${input.qty}`. From the command line, pass inputs with
`--input qty=3` or a JSON file with `--inputs`:

```sh
yian run report.yaml --input qty=3 --input note="first run"
yian run report.yaml --inputs inputs.json
```

Text from `--input` becomes an `int`, `float` or `bool` when the input has that type (see
[Types](/types/#inputs-from-the-command-line)).

Two kinds of input take no value. An inbox (`notes: !Inbox(str)`) gets messages while the run
goes on (see [Inboxes and waiting](/inboxes/)). A memory (`lessons: !FileMemory`) is bound by
`yian run`, to one it keeps per project, or by the program that runs the flow (see
[Memory](/memory/#bind-a-memory)).

## Nodes

Each entry under `nodes:` is either a node (a mapping with `kind:`) or a value (a tagged YAML
value). Its key is its id.

### Node ids

A node id is an identifier: ASCII letters, digits and `_`, not starting with a digit. Write
`fetch_data`, not `fetch-data`, so that `${fetch_data.output}` can read it. These ids are taken:

- `input`, `output`, `system` and `item`, which begin `${...}` paths;
- `inputs` and `outputs`, and any name starting with `__`;
- the expression keywords `and`, `or`, `not`, `in`, `true`, `false`, `null`, `none` and `inf`.

### Node kinds

| Kind | What it does | Page |
|---|---|---|
| `agent` | Asks a model, which may call tools | [Agents](/agents/) |
| `code` | Runs a TypeScript function | [Code and tools](/code-and-tools/) |
| `case` | Sends the run down one branch | [Control flow](/control-flow/) |
| `call` | Runs a child flow once, or calls a tool, such as a host tool or `ask`, `take` or `sleep` | [Control flow](/control-flow/), [Code and tools](/code-and-tools/#tool-nodes), [Inboxes and waiting](/inboxes/) |
| `map` | Runs a child flow or a tool once per list item | [Control flow](/control-flow/) |
| `loop` | Runs a child flow or a tool again and again | [Control flow](/control-flow/) |

### Common fields

| Field | Kinds | Meaning |
|---|---|---|
| `kind` | all | The node kind |
| `input` | all but `case` | A mapping of names to the values the node reads |
| `output` | `agent`, `code`, and a `call`, `map` or `loop` naming a tool | The type of the node's result, written as a type with no tag |
| `asserts` | all but `case`, and a `map` over a flow | Conditions on the node's inputs and result (see [Asserts](#asserts)) |
| `depends_on` | all | Node ids to run after; this node is skipped when one is skipped |
| `runs_after` | all | Node ids to run after; this node still runs when one is skipped |
| `node_name` | all | A display title for the node |
| `env` | all | Settings for this node; they override the flow's `env:` key by key |

A node's `input:` is a mapping. Each value is a literal, a `${...}` expression, text with
`${...}` inside it, or a record or list that holds any of these:

```yaml
id: inputs-shapes
name: inputs shapes
input:
  topic: !str
nodes:
  brief:
    kind: code
    input:
      topic: ${input.topic}                 # one value, typed
      heading: "Notes on ${input.topic}"    # text
      limit: 3                              # a literal
      options: {tone: plain, tags: ["${input.topic}", draft]}
    output: !str
    code: |
      return `${inputs.heading} (${inputs.limit})`;
output: ${brief.output}
```

`input: ${other.output}` is a load error: bind each name you need, such as
`n: ${other.output.n}`.

### Values

A tagged entry is a value. Other nodes read it as `${id.output}`, like a node's result:

```yaml
id: values-demo
name: values demo
input:
  name: !str
nodes:
  count: !int 3
  greeting: !str Hello, ${input.name}
  doubled: !int ${count.output * 2}
  settings: !object {retries: 2, verbose: false}
output:
  greeting: ${greeting.output}
  doubled: ${doubled.output}
  retries: ${settings.output.retries}
```

The tag is the value's type: a literal is checked when the flow loads, and a computed value
when it runs. An entry with neither `kind:` nor a tag is a load error that shows the tag to add.

## Outputs

`output:` says what the flow returns.

| You write | The flow returns |
|---|---|
| `output: ${total.output}` | That one value |
| `output: {total: "${total.output}", note: "${note.output}"}` | A record with those fields (quote each `${...}` inside `{...}`) |
| `output: !float ${total.output}` | One value, checked against the type |
| `output: 5` | The literal as written |
| no `output:` | null |

A field of a record output may carry a tag too, such as `size: !Size ${size.output}`. A caller
reads a field of a child's record output as `${child.output.total}`.

## Compact form

A flow whose body is one `agent`, `code` or `call` node can drop `nodes:` and put the
node's fields at the top level. Only `id`, `name`, `description`, `version` and `typedefs` stay
with the flow; every other key, `asserts:` included, belongs to the node:

<!-- yian-test {"replies": ["Hello, Ada! Lovely to meet you."]} -->
```yaml title="hello.yaml" check=runnable
id: hello
name: hello
input:
  name: !str
output: !str
kind: agent
prompt: Write a short, warm greeting for ${name}.
```

```console
$ yian run hello.yaml --input name=Ada
Hello, Ada! Lovely to meet you.
```

- The flow `id:` also names the node, so it must be an identifier.
- Each flow input is passed to the node under its own name, so the prompt reads `${name}`.
- `output:` is the node's output type, a tag as on any node (`output: !str`), and the flow
  returns the node's result.
- `case`, `map` and `loop` need the full `nodes:` form, and so do `uses:` and `defs:`. So a
  compact `call` names a [tool](/control-flow/#call-a-tool).

## Library files

A file with `defs:` and no `nodes:` is a library: child flows for other flows to import with
[`uses:`](/control-flow/#import-a-flow-from-another-file-with-uses). Each def sees the library's
`typedefs:`, its `uses:` and the other defs.

```yaml title="billing.yaml"
id: billing
name: billing
version: "2"
typedefs:
  Quote: {total: float, currency: str}
defs:
  quote:
    description: Price an order.
    input:
      qty: !int
    kind: code
    code: 'return {total: inputs.qty * 2.5, currency: "EUR"}'
    output: !Quote
```

- A library takes `id` and `name`, and optionally `description`, `version`, `typedefs`, `uses`
  and `system`.
- `input`, `output`, `asserts`, `env` and `llm_config` are load errors there: a def doesn't
  inherit them, so set them on each def.
- A flow calls a def with `call: {billing: quote}`, or `call(billing.quote, ...)` in a binding (see
  [Call a library's def](/control-flow/#call-a-librarys-def)). An agent grants defs as tools with
  `tools: [billing]` or `{billing: [quote]}` (see [Flows as tools](/agents/#flows-as-tools)).
- `yian check billing.yaml` loads every def. `yian run billing.yaml` fails before anything runs.
- A file with neither `nodes:` nor `defs:` doesn't load.

## Flow templates

A **flow template** is a flow file with `{{name}}` holes. It can't run until every hole is
filled: a [filling](#fillings) fills it.

```yaml title="shared/sops/triage.yaml" check=template
id: triage
name: Triage
version: "1"
input:
  issue: !str
  notes: !FileMemory
nodes:
  triage:
    kind: agent
    llm_config: {{llm}}
    input:
      issue: ${input.issue}
      notes: ${input.notes}
    tools: {{tools}}
    prompt: "Triage ${issue} for {{company}}."
    output: !str
output: ${triage.output}
```

- A hole is `{{name}}`: ASCII letters, digits and `_`, not starting with a digit. Spaces may pad
  the name. `{{llm}}` and `"{{llm}}"` are the same hole.
- A hole that is a whole value takes its fill as a value: text, a number, a mapping, a list or
  null. A hole inside text takes its fill spliced in, which must be text or a number.
- Every place a hole appears takes the same fill.
- Loading a flow template fails with `compose.flow_template`, naming every open hole.
- Text an `!include` or `!include(T)` reads is never read for holes.

Quote text that starts with a hole or sits inside `[...]` or `{...}`: `"{{company}} triage"`.
YAML refuses the unquoted forms, and yian's error says to quote.

A hole goes anywhere a value goes, except:

| Not here | Why |
|---|---|
| A mapping key | A flow template's keys (node ids, input names) are fixed |
| `id:`, `name:`, `version:` at the top | They are the flow's identity; a filling sets its own |
| The whole `nodes:`, `input:`, `uses:`, `defs:` or `typedefs:`; a node's whole `input:` or `variables:`; a whole node or `defs:` entry | They are mappings of names |
| `system:` | It decides where the file's `uses:` refs resolve |
| An `input:` or `variables:` entry's whole value, untagged | Put it after a tag: `tone: !str {{tone}}` |
| A node's `output:`, unless the node holds an inline body (`nodes:`) | It is a type; name a typedef there and put the hole in the typedef: `output: !Verdict` with `typedefs: {Verdict: {{verdict}}}` |
| A `<<:` merge source; a compact flow | They change the flow's shape |
| With an anchor | Repeat the hole instead |
| With a core tag (`!!str`) | Use a local tag: `!str {{x}}` |

A `defs:` entry without `nodes:` counts as a node: its `output:` is a type, and its `input:` and
`variables:` entries take a hole after a tag.

Any `{{` in a flow file is a hole or an error. Write a literal `{{` as `{{"{{"}}`, or as
`{{\"{{\"}}` inside a double-quoted string. GitHub Actions' `${{ secrets.TOKEN }}` is
`$${{"{{"}} secrets.TOKEN }}` in a text template (a prompt, a binding, the flow's `output:`,
`llm_config`), where `$$` reads as `$`, and `${{"{{"}} secrets.TOKEN }}` elsewhere (`code:`,
`description:`, a default, `env`). Or put such text in a file you `!include`.

### Fillings

A **filling** names a flow template and fills its holes. The company's filling fills two holes
and leaves `tools` open, so it is a flow template too. The person's filling fills the last hole,
so it runs:

```yaml title="acme/sops/triage.yaml" check=template
id: acme_triage
name: Acme triage
version: "1"
template: ../../shared/sops/triage@1
fill:
  llm: {provider: openai, model: gpt-5}
  company: Acme
```

```yaml title="acme/people/kai/sops/triage.yaml"
id: kai_triage
template: ../../../sops/triage@1
fill:
  tools: [{notes: [read, append]}]
```

- A filling holds `id` (required), `name`, `version`, `template` and `fill`, each once, and
  nothing else: it changes nothing beyond the holes.
- `template:` is written as a `uses:` ref, from the filling's folder. Its `@version` checks the
  `version:` the named file declares.
- `fill:` maps hole names to values, at least one. Values are plain YAML; `!include` and
  `!include(str)` read a file from the filling's folder.
- A fill counts as typed into the flow template at the hole: a `${...}` in it is read where it
  lands, and a path in it (a `uses:` ref, a `./file.ts:fn` reference) resolves from the flow
  template's folder, as the flow template's own refs do.
- A `{{` in a fill is written `{{"{{"}}`.

### Layers

A filling that leaves a hole open is a flow template, and another filling fills the rest. Each
hole is filled once: filling it again is an error naming the file and line that filled it first.
Each filling fills at least one hole, so `template:` names a flow template with a hole open. A
chain holds at most `YIAN_MAX_CALL_NESTING` fillings.

| The filled flow's | Comes from |
|---|---|
| `id` | the outermost filling |
| `name` | the nearest `name:`, from the outermost filling down to the flow template |
| `version` | the outermost filling's own `version:`, or none |
| everything else | the flow template |

So the person's filling runs as `kai_triage`, named `Acme triage`, with no version, and `yian run`
gives it its own default [memory](/memory/#bind-a-memory), keyed by `kai_triage`.

### Long prompts

Text an `!include` reads is never read for holes, so a hole feeds a variable the included prompt
reads:

```yaml title="shared/sops/brief.yaml" check=template
id: brief
name: Brief
input:
  topic: !str
nodes:
  writer:
    kind: agent
    llm_config: {{llm}}
    input:
      topic: ${input.topic}
    variables:
      company: !str {{company}}
    prompt: !include prompts/brief.md
    output: !str
output: ${writer.output}
```

```md title="shared/sops/prompts/brief.md"
Write a one-page brief on ${topic} for ${company}.
```

### Running and importing a filling

A filling that fills every hole runs like any flow:

```sh
yian run acme/people/kai/sops/triage.yaml
```

The run records every file of the chain, so a resume reads the files the run started with.

`uses:` naming a filling imports its filled flow, and two fillings of one flow template are two
flows. A flow template can't be imported: the error says to import a filling of it.

A host or `yian run --fill` can fill a flow template without a filling file: see
[Fill a flow template](/embedding/#fill-a-flow-template) and
[Filling a flow template](/cli/#filling-a-flow-template).

## Dependencies and ordering

yian works out the order from the data. A node that reads `${total.output}` runs after `total`,
and nodes that don't read each other may run at the same time. A cycle, such as two nodes that
read each other, is a load error.

To order nodes without passing data, list ids in `depends_on:` or `runs_after:`.

### When a node is skipped

A `case` runs only one branch, so the nodes on the other branches are skipped. What happens to a
node that reads a skipped one depends on how it reads it:

| The reader | Result |
|---|---|
| Reads it as a whole value, `${a.output}` | Skipped too |
| Reads it inside text, `"got ${a.output}"` | Runs; the skipped value is empty text |
| Reads it with a default, `${a.output :- "none"}` | Runs with the default |
| Reads it where null fails, without a default: arithmetic, a builtin's argument, the right side of `in`, a comprehension's list (`${len(a.output)}`) | Load error |
| Lists it in `depends_on:` | Skipped too |
| Lists it in `runs_after:` | Runs |
| Is the flow's `output:` | Reads null |

```yaml title="skips.yaml" check=runnable
id: skips
name: skips
input:
  go: !bool
nodes:
  gate:
    kind: case
    cases:
      - when: input.go
        then: a
  a: !str ran
  whole: !str ${a.output}
  text: !str "got ${a.output}"
  fallback: !str ${a.output :- "default"}
  after:
    kind: code
    runs_after: [a]
    output: !str
    code: |
      return "after ran";
output:
  a: ${a.output}
  whole: ${whole.output}
  text: ${text.output}
  fallback: ${fallback.output}
  after: ${after.output}
```

```console
$ yian run skips.yaml --input go=false
{"a":null,"after":"after ran","fallback":"default","text":"got ","whole":null}
```

## Asserts

An assert is a condition that must hold; a false one fails the run with `assertion.failed`.
Write it as a bare [expression](/expressions/).

A flow's `asserts:` read its inputs, checked before any node runs, or node results, checked at
the end. A lone input name is short for `input.<name>`, so `qty > 0` means `input.qty > 0`;
write `input.order.qty` for a field.

A node's `asserts:` read its own input names, checked before it runs, or `output`, checked after:

```yaml
id: asserts-demo
name: asserts demo
input:
  qty: !int
asserts:
  - qty > 0
nodes:
  double:
    kind: code
    input:
      n: ${input.qty}
    output: !int
    code: |
      return inputs.n * 2;
    asserts:
      - n < 1000
      - output > n
output: ${double.output}
```

- A `map` node over a flow can't have asserts; put them in its child flow. On a
  [map over a tool](/control-flow/#map-over-a-tool), they check each item's call.
- A flow's asserts can't read `system.today` or other `system` values; check those in a node.
- A flow assert that reads a node a `case` skipped sees null.
