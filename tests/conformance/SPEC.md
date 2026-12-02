# The conformance case format

The format of the cases under `cases/`, and the contract of their runner,
`tests/conformance/runner.ts`. A case states its expectations as data: load diagnostics, the run's
output, its run log projected to a *trace*, observer events, and so on. The runner turns a case
into calls on yian and compares the results.

## Layout

```
tests/conformance/
  README.md                       # what the suite is and how to run it
  SPEC.md                         # this file: the case format and the runner contract
  runner.ts                       # the runner
  runner.test.ts                  # the runner's own tests
  cases/<group>/<name>.yaml       # one case per file; its id is <group>/<name>
  cases/<group>/<name>.log.jsonl  # optional golden run log (see Running the suite)
  fixtures/                       # files cases share: CODE helpers, golden profiles, stub data
  schema/                         # JSON Schemas of the documents yian gives hosts
```

## Reading a case file

A case file is YAML 1.2 core schema: `true`/`false`, `null`/`~`, integers (decimal, `0o` octal,
`0x` hex), floats, and text. Nothing else is implicit: a date is text, and there are no merge
keys or `yes`/`no` booleans. A tag (`!!str`, `!!timestamp`, `!x` or a bare `!`) is an error. A
duplicate key or a mapping key that isn't text is an error. `1` is an int and `1.0` a float.

Values in a case (everything except the text of `flow`, `other`, `files`, `stdin` and `read`, and
`http`) are read in yian's JSON codec form: `{$float: inf}` and `{$float: -inf}` are the floats
infinity and minus infinity, and `{$record: X}` is the record `X`. A record that is exactly
`{$float: inf}` or `{$float: -inf}`, or whose only key is `$record`, is written inside `$record`. A
bare `.inf` or `.nan` in a value is an error.

The format is closed: a key this file doesn't define is an error. The format changes only by
additions to this file.

## The case file

```yaml
kind: run                  # load | run | resume | expr | value | defaults | fingerprint | cli | json
pending: "<reason>"        # the runner expects this case to fail until the reason is fixed
flow: |                    # the flow
  id: greet
  ...
files: {}                  # more files in the case directory: relative path -> text
env: {}                    # environment variables: name -> text
inputs: {name: Ada}        # run inputs
run: {}                    # host arguments of the run
host: {}                   # the host, as data
expect: {}                 # the expected results
```

Each kind adds a few keys of its own (below). `kind` and `expect` are required, and so are the
keys and results each kind requires (Kinds, below).

The runner runs `flow` and checks `expect`. With `pending`, it reports the case as an expected
failure, and fails if the case passes, so the marker is removed in the change that makes it
pass.

## The case directory and environment

Every case runs in a new temporary directory, the *case directory*:

- `flow` is written to `flow.yaml`, and each `files` entry to
  its relative path with mode 0600; `fixtures/` is a copy of `tests/conformance/fixtures/`. The case
  directory, and every directory the runner makes for `files`, is 0700 (yian's auth store refuses
  anything others can read; its own checks are pinned by unit tests, not by cases). A CODE
  reference resolves relative to the file that holds it, so `flow.yaml`, or a
  `files` entry at the top of the case directory, names a shared helper `./fixtures/<file>.ts:<fn>`.
- The flow is loaded from the text of `flow.yaml` with the source label `flow.yaml`, resolving
  `uses:` and `call:` paths in the case directory. Frame labels are what the loader gives:
  `flow.yaml` for the case's flow, and a `uses:` child's file name (`child.yaml` for
  `lib/child.yaml`).
- yian's own variables come only from `env` (every kind but `cli`, below): every `YIAN_*`
  variable and every variable whose name ends in `_API_KEY`, `_BASE_URL`, `_ENDPOINT` or
  `_API_VERSION` is unset first, and `YIAN_AUTH_FILE` names a file in the case directory that
  doesn't exist, unless `env` sets them. Values in `env` are text.
- **Values keep their kinds.** A runner hands case values to yian as yian values
  with the kinds the case file gives them: `inputs`, stub tool results, human answers,
  `value`, `values` and `item`. yian takes `inputs`, a tool result and an answer through host
  intake, as it takes any host's, so a whole float reaches it as an int: `2.0` is the int `2`
  (`2.5` stays a float).
- **Secrets** are written as `<key:N>` (N a number) in `run`, `resume`, `env`, `host`, `stdin` and
  `http`. The runner replaces each with the text `sk-conformance-N` and fails the case
  if one appears in the trace, events, stream, tool calls, output, the raised error's message,
  stdout, stderr or a run log file.
- **Time.** The runner's runs use a virtual clock that starts at the real current time and
  moves only by the waits, so waits take no time.

## Kinds

Keys marked required must be present. In a `load`, `expr`, `value`, `defaults`, `fingerprint` or
`json` case, `expect` holds the results under Checks: exactly one group where
it says "or". A `run` or `resume` case's `expect` has exactly one of `raises` and `output`.

| Kind | Keys | Checks |
|---|---|---|
| `load` | `flow` (required), `files`, `env`, `memory_types` | `expect.load` |
| `run` | `flow` (required), `files`, `env`, `inputs`, `run`, `host` | `expect.raises`, or `expect.output`; then `trace`, `events`, `stream`, `tool_calls`, `gate_calls`, `memory`, `background` when present |
| `resume` | as `run`, plus `host.crash_after_record` or `host.stop`, and `resume` | as `run`, for the resumed run, plus `memory_drift` when present |
| `expr` | exactly one of `expr` and `template` (required), `values`, `item`, `mode`, `typedefs`, `env` | `expect.value` or `expect.raises` |
| `value` | `type` and `value` (required), `typedefs`, `env` | `expect.value` and `expect.kind`, or `expect.raises` |
| `defaults` | `env` | `expect.defaults` or `expect.raises` |
| `fingerprint` | `flow` and `other` (required), `files`, `env` | `expect.fingerprint` |
| `cli` | `flow`, `files`, `env`, `args`, `stdin`, `signal`, `http` | `expect.exit`, then `stdout`, `stderr`, `json`, `json_lines`, `exists` when present |
| `json` | exactly one of `read` (with `mode`) and `write` (with `form`) | `expect.value` (a read), `expect.text` (a write), or `expect.raises` |

### `load`

Loads the flow. `expect.load` is `ok`, or `{diagnostics: [<diagnostic>, ...]}` in order.
`memory_types` maps each host memory type the load is given (`memoryTypes`) to its tool names, in
order.

### `run`

Loads the flow and runs it with `inputs` (absent: `{}`), the `run` arguments and the host. The
runner always gives the run a log file in the case directory, and projects it to the trace.

| `run` key | Meaning | Absent |
|---|---|---|
| `run_id` | the run id | yian makes one (a placeholder in expectations) |
| `num_workers` | the worker bound; `0` is serial | yian's default, 8 |
| `llm_config` | the run's `llm_config` layer (its `headers` included) | none |
| `context` | `present`: tools get a host context object | none |

`expect.output` is `{status: succeeded, output: <value>}`, the output in data form (a file as
`{uri, mime, name}`), or `{status: failed, failure: <failure>}`. `expect.raises` is the host
error the run raised instead (the log may not exist), with the case directory in its message
written `<tmp>`. When the run raised before creating its log, its trace is `[]`.

`expect.background` is the last run call's `RunResult.background`: a waiting run's open background
calls, or the calls a run's end cancelled, in yield order, each `{handle, inbox, tool, label, node,
state, outcome, delivered}` in data form (its owner id, start time and `live` change from run to
run). The crash sweep doesn't compare it.

### `resume`

For serial runs (`num_workers: 0`). A `resume` case gives one of `host.crash_after_record`, a
record number or `end`, and `host.stop` (below). A number `k` cuts the first run after record `k`
(0-based, so records `0`..`k` are kept): every later append is refused without writing, the run is
abandoned, and the runner checks that the cut happened. The cut still runs the run's own cleanup
(closing the log, and MCP close calls), which a real crash would not. `end` lets the
first run run to its end (a first run that raises fails the case), so the resume is a finished
run's, read-only. With `host.stop`, the first run must reject with the stop, and the resume
continues the stopped run. Then the flow is resumed from the log with the `resume` arguments
`num_workers` (absent: the recorded value), `api_key`, `headers`, `context` (`context` as in
`run`), `memory` (below) and `gate`: `gate: null` resumes without the hook `host.gate` gave the
first run, and scripts as `host.gate`'s (labelled `resume.gate.<tool>`) give the resume a hook of
its own. The expectations are for the resumed run: its output, the trace of
the whole log, the events and stream of the resume call, `tool_calls` and `gate_calls` over both
runs, the memory folders after the resume, and `memory_drift`, the inputs, in order, whose memory
the resume call reports moved while the run was down (`RunResult.memoryDrift`).

The resume binds each `host.memory` input to a new instance on the same folder, except as
`resume.memory` says, by input: `null` binds nothing, and `{id: <identity>}` binds a memory of that
identity and the entry's type (a FileMemory for an input with no entry) in a folder of its own,
made before the resume.

### `expr`

Evaluates one expression, or one template.

| Key | Meaning |
|---|---|
| `expr` | an expression as written inside `${...}` |
| `template` | instead of `expr`: a template with `${...}` spans |
| `values` | the names in scope; a dotted reference walks into them |
| `item` | the MAP item in scope (`item`, `item.path`), when present (not with a strict `template`) |
| `mode` | `binding` (the default): a missing root is null, and a template is a binding value (one whole span gives its value; embedded spans give text, null as empty); `condition`: the `expr` is evaluated as a `when:` condition (either spelling, `a > 1` or `${a > 1}`) and gives a bool, with no `item`; `strict`: a missing root is an error, and a template is a prompt rendered with the AGENT prompt rules. In every mode, a `.` field read on null, on a missing root, or of a key the declared type doesn't declare raises (`?.` reads null) |
| `typedefs` | a `typedefs:` mapping as in a flow, for `isinstance` and constructors (not with a strict `template`) |

`expect.value` is the result; `expect.raises` the error.

### `value`

Checks a value against a type at a write boundary. `type` is type text as in a flow (`list(int)`,
`float(0.0..)`), `typedefs` the flow's `typedefs:`, `value` the value. `expect.value` is the
stored value and `expect.kind` its storage kind (`int`, `list[str]`, `object`, ...); or
`expect.raises`, with its `path`.

### `defaults`

Reads yian's defaults from `env`. `expect.defaults` maps entry names (as in `src/defaults.ts`,
`MAX_TOTAL_NODES`) to their values; entries not listed aren't compared, and an entry
yian doesn't define fails the case. `expect.raises` is the error for a bad variable.

### `fingerprint`

Loads `flow` twice and `other` once. The two loads of `flow` must have the same fingerprint, and
`expect.fingerprint` says whether `other`'s is the `same` or `different`. A case never states a
hash.

### `cli`

Runs the `yian` command with `args` (the arguments after `yian`) in the case directory, with
`HOME` set to an empty `home/` directory there, `PATH`, `COLUMNS=1000`, the `env` variables
and no other variables (the runner doesn't set `YIAN_AUTH_FILE`, so unless `env` does, its
default under `HOME` applies), and `stdin` (absent:
empty; never a terminal). `expect.exit` is the exit code. In stdout and stderr the case
directory's path, and its resolved real path, are
replaced by `<tmp>`, and spaces at line ends are removed; then `stdout` and `stderr` are
compared exactly when present. `json` is stdout read as one JSON document, and `json_lines`
stdout read as one JSON document per non-empty line, both in codec form. A command that names a
generated path (`yian run` names its new run log on stderr) is checked without `stderr`, or
given the path (`--log`).

A `json` document, and each `json_lines` line, is checked as parsed (before the codec decoding)
against `tests/conformance/schema/cli.schema.json` before it is compared; a document that doesn't
match fails the case. The runner validates with `tests/helpers/schema.ts`, a small JSON Schema 2020-12
validator that implements the keywords these schemas use.

`expect.exists` maps relative paths under the case directory (not absolute, no `..` part) to
`true` or `false`: whether each exists after the command (a dangling symlink exists).

`signal: {name: SIGINT, after: <text>}` interrupts the command: the runner starts it, sends the
signal once `after` appears in what it has written to stdout or stderr so far, then waits for it
to exit. `name` is `SIGINT` or `SIGTERM`. The case fails if the command exits before `after`
appears, if 60 seconds pass first, or if the command dies from the signal instead of exiting
(yian handles both and exits 130).

`http` is a stub HTTP server: a list of exchanges, answered in order.

```yaml
http:
  - request: {method: POST, url: "https://auth.openai.com/api/accounts/deviceauth/usercode",
              json: {client_id: app_EMoamEEZ73f0CkXaXp7hrann}}
    response: {status: 200, json: {device_auth_id: dev-1, user_code: ABCD-1234, interval: 1}}
  - request: {method: GET, url: "https://gateway.example/v1/models",
              headers: {authorization: "Bearer <key:1>"}}
    response: {status: 200, json: {data: [{id: b}, {id: a}]}, delay: 0.0}
    repeat: true        # only on the last exchange: it answers zero or more requests
```

- `request` takes `method` and `url` (required; the full URL, query included), `headers` (names
  compared case-insensitively; each listed one must be sent with that value, others are
  ignored) and at most one of `json` (the body read as JSON, compared exactly) and `form` (the
  urlencoded body as a mapping of text, compared exactly). `response` takes `status`
  (required, an int from 100 to 599), `json` (absent: an empty body) and `delay` (seconds
  before answering, a finite int or float ≥ 0, cut short when the runner stops the server).
  `repeat: true` is allowed only on the last exchange.
- `http` is plain JSON: the runner doesn't decode it (a `$float` or `$record` mapping is just a
  mapping), but it fills its secrets, so the secret check covers stub tokens and device ids
  written as `<key:N>`.
- A `cli` case makes no HTTP request beyond those its `http` lists. The runner checks every
  request yian's auth and model-listing transport makes against `http` (an empty list when the
  case has none): it starts one server on 127.0.0.1 for every `cli` case and routes each such
  request to it, whatever its origin: the command first imports a module that wraps
  `globalThis.fetch`, sending each request to the stub with the original URL in an
  `x-conformance-url` header, which the request check ignores.
- An exchange counts as requested once its request has been read, before its `delay`. A request
  that doesn't match the next exchange, or comes after the last one (unless that one has
  `repeat`), is answered 500 with no body and fails the case whatever the exit code; the failure
  names what differs, with filled secrets written `<key:N>`. After the command exits, the runner
  stops the server and waits for its handlers, then fails the case if an exchange without
  `repeat` was never requested.

### `json`

Reads JSON text with yian's lossless reader, or writes a value with one of yian's canonical
encoders. `read` is the JSON text and `mode` is
`codec` (yian's codec form is decoded: data yian wrote) or `plain` (nothing is decoded: model
replies, tool arguments, `--inputs`); `expect.value` is the value read. `write` is a value
(in codec form, like every case value) and `form` is `canonical` (RFC 8785, for
fingerprints) or `log` (a run-log line); `expect.text` is the text written. A `log` text is
also read back in `codec` mode and must give `write` again. `expect.raises` is the error
instead. In `codec` mode a bare `{"$record": X}` whose `X` isn't an object (e.g.
`{"$record": 5}`) reads as a record holding that one key.

## The host, as data

A case can't hold code, so its host is declared under `host`.

- **`tools`**: stub tools by name, each `{parameters: <JSON Schema>, description: <text>,
  concurrency_safe: <bool>, resumable: <bool>, background: <options>, results: <script>}`
  (`description`, `concurrency_safe`, `resumable` and `background` optional). `background:
  {wait, max_wait, time_limit, label, on_yield}` (each optional; seconds, `time_limit: null` for
  none) is the tool's `background:` option, as `wait`, `maxWait`, `timeLimit`, `label` and
  `onYield`. `on_yield` is `{label, text}` (each optional), which the hook gives, `{late: true}`, a
  hook that never answers, or `{throw: <text>}`, one that throws an `Error` with that message. With
  `concurrency_safe: true`, the tool's `isConcurrencySafe` returns true for every call, so an
  AGENT may run its calls together. With `resumable: true`, the tool is resumable, so a resumed
  AGENT sends a call a crash or a stop cut off again; the stub answers a call id it answered before with the same entry and takes none, as
  an idempotent tool would. That memo is keyed by `ctx.callId`, so a TOOL node with `retries:` on a
  resumable stub gets its first answer again on each retry, a raise included. A script is a list of entries, taken one per call
  in order, or a mapping from node id to such a list, taken by the calling node (for tools that
  several nodes call at once). An entry is `{return: <value>}` or `{raise: {class: <name>,
  message: <text>, retry_after: <seconds>}}` (`retry_after`, a finite non-negative number of
  seconds, only for `TransientToolError`). Either may add `ends: waiting` on a stub that declares
  `background`: the call then goes on until the run next returns `waiting` with its yield in the
  log, and ends then, with that return or raise; a call that never moved, or whose signal aborts,
  ends with the abort. Such an entry may add `notes: [{text, quiet?}, ...]`, on a stub with no
  `on_yield`: right after the call moves, it sends each with `ctx.background.note(text, {quiet})`,
  in order, and its end waits for them. The runner waits for the call's end, its end note or a
  settle that held it or that the run refused, not for these. An entry may add `ends: never`
  instead: the call never ends on its own, only when its signal aborts (a cancel, a stop, the run's
  end, its time limit). Or it may add `ends: {after: <seconds>}`: the call ends that long after it
  starts, on the run's clock, unless its signal aborts first. For a stub that declares
  `time_limit`, the runner, while the run waits, waits for such a call's end note, which its time
  limit sends. The classes are `PermanentToolError`,
  `TransientToolError`, `ReportedToolError`, `ToolCheckError`, `TimeoutError` and
  `ConnectionError`; any other name raises a plain error with that class name.
  A call after the last entry fails the case before any result is compared, since it is the
  case's own error; an entry left unused fails it after the comparisons. In place of `results`, a
  tool may have `pending: true`: each call's handler
  returns `pending()`, so the call waits until a `host.sends` `{complete}` item answers it. A tool
  takes `results` or `pending: true`, not both.
  An entry `{group: {<tool>: <stub>, ...}}` is a tool group instead: each member is a stub tool
  as above, its scripts at `host.tools.<group>.group.<tool>.results`, or `{same_as:
  <group>.<tool>}`, which puts an earlier group's stub tool, the same object, in this group too.
  `tool_calls` lists a group tool's calls under its record name `<group>_<tool>`, a `same_as`
  member's under the tool it names.
- **`human`**: `{<node id>: [<answer>, ...]}`, the answers the run's ask handler gives to the
  calling node, in order; the same rules when they run out or are left over. The one handler
  answers a TOOL `ask` and an agent's `ask_user` tool. It declares, as extra inputs,
  every input the flow's TOOL `ask` nodes pass beyond `prompt`, `questions` and `timeout` (such
  as an `adaptive_questions:` brief's context). A case with `human` doesn't declare a tool named
  `ask` or `ask_user`.
- **`sends`**: a list of `{inbox: <name>, event:
  <value>}`, `{close: <name>}`, `{withdraw: <name>}`, `{interrupt: <name>}`, `{complete:
  <call id>, output: <value>}` or `{complete: <call id>, error: <text>}`, and `{release: <call
  id>, note: <text>}` (`note` optional) items. Each time the run ends `waiting`, the runner first
  ends the calls of `ends: waiting` entries whose yields the log holds; when any ended, or an `ends:
  never` call waits for its time limit, it waits for their notes to land (`onNote`) and moves the
  run on. Otherwise, while items are left, the runner delivers the next one (`send`, `close`,
  `withdraw`, `interrupt`, `cancelBackground`, `complete` or `release`) and moves the run on with `advance`, with the same host, clock and observers, so
  `events` and `stream` cover the whole run. An item with `hold: true` is delivered with no
  `advance` after it, so the next item lands on the same waiting run. Any item may say who makes
  it, `by: {kind, name, run?, node?}`, which the runner passes as the call's `by`. A run still
  waiting when the items run out fails the case. More forms of a send item:
  - `{hold_notes: true}` calls `holdNotes(log)` and keeps the hold; `{release_notes: true}`
    releases the last hold kept, so its owed notes are sent. Both are sent while the run waits.
  - `{touch: <file name>}` (a plain name, not `.` or `..`) creates that empty file in the case's
    folder, beside the run's log, while the run waits, as an outside event a tool module's tool
    may wait for. When a background call of the run runs in the runner's process, the runner then
    waits for the next note to land before it moves the run on. Each run of the case, the uncut and cut runs of a sweep and each resume included, starts
    with the case's `touch` files deleted, so no run finds another's.
  - `{withdraw: <name>, sends: [<n>, ...]}` calls `withdraw(log, inbox, {events})` with the seqs
    of the run's sends at those places: the sends to any inbox, in log order, `0` the first (a
    place past them fails the case). So a crash sweep's resume, which moves the seqs, withdraws
    the same sends. It is sent while the run waits, never with `after`. The runner checks what
    `withdraw` returns against the log: the sends the records it appended name were withdrawn,
    the named sends an earlier `inbox_withdrawn` names were already withdrawn, and the rest were
    already read; any other report fails the case.
  - `{inbox, event, after: {node: <node id>, <point>}}` is sent while the run is live, when it
    reaches the point (see [points](#points) below), through the run's engine, as a host's `send`
    does. A steer to an AGENT's `steer_inbox` is such an item: sent at `{tool_call: i}`, it joins
    the next model call after the reply's results. An item whose point is never reached fails the
    case after the comparisons.
  - `{interrupt, after: {node: <node id>, <point>}}` calls `interrupt(log, inbox)` while the run
    is live, when it reaches the point; the delivery lands in the same tick, through the run's
    engine. It interrupts every AGENT reading that inbox as its `steer_inbox:`, running or
    waiting.
  - `{interrupt, until: now}`, with or without `after`, calls `interrupt(log, inbox,
    {until: "now"})`, which cuts only the AGENTs reading the inbox then and leaves no Stop.
  - `{interrupt, cancel_background: true}`, with or without `after`, calls `interrupt(log, inbox,
    {cancelBackground: true})`.
  - `{cancel_background: <name>}` calls `cancelBackground(log, inbox)`, while the run waits; with
    `handles: [<n>, ...]`, it names the run's yields at those places, in log order, `0` the first
    (a place past them fails the case).
  - `{withdraw, after: {node: <node id>, <point>}}` calls `withdraw(log, inbox)` while the run is
    live, when it reaches the point, through the run's engine.
  - `{release, note, after: {node: <node id>, <point>}}` calls `release(log, callId, {note})`
    while the run is live, when it reaches the point, through the run's engine: a release in
    flight.
  - `{inbox, event, down: true}`, `resume` cases only, is sent after the cut and before the
    resume, as a host does while the run is down.
- **`gate`**: the run's `beforeToolCall` hook, as scripts by the checked call's visible tool name,
  each a list of entries or a mapping from node id to such a list, taken by the calling node.
  Each check takes its script's next entry: `{run: true}` runs the call, `{run: true, note:
  <text>}` runs it with the note, `{refuse: <text>}` refuses it with the text, `{hold: true}` holds
  it (`pending()`), and `{throw: <text>}` throws an error with that message. With `later: true`
  the decision comes back through a Promise (a rejection, for `throw`), which settles after the
  check's point (below). The texts are handed to the hook as written, so an empty one is a fault.
  A check past a script's end and an entry left unused fail the case as tool scripts do, so a
  replay that asks again fails; a call sent again after a cut (`attempt` above 1) gets the entry
  it got before and takes none. A check of the run's `ask_user` or `load_skill` fails the case.
  Without `gate`, the run has no hook. The host has no MCP server and grants no skills, so no case
  checks an MCP tool's source, or that `load_skill` goes unchecked.
- **`background`**: `{people: [<name>, ...], reserved: {<stem>: [<tool>, ...]}}` (each optional),
  the `background` option of the run and of each `advance`: the names no background call's label
  may read as, and the label stems kept for the tools listed.
- **`resumable_tools`**: the visible names of the run's resumable tools that aren't stubs (a tool
  module's export whose tool says `resumable: true`). The crash sweep reads it, and a stub's own
  `resumable`, to know which cut calls a resume sends again.
- **`jitter`**: the random draws in `[0, 1)` retry backoffs take, TOOL retries and AGENT model
  retries alike, in the order they are drawn: one per retry that waits a backoff, even a zero one,
  and none for a `retry_after` wait (a provider's retry-after, for a model retry). The same rules
  apply.
  Without `jitter`, draws are yian's own, and the case doesn't depend on them.
- **`models`**: scripted model calls, `{<node id>: {<consumer>: [<entry>, ...]}}`; each call takes
  the next entry of its node and consumer. The consumers are `agent` (an AGENT's calls),
  `structured_retry` (a structured call's attempts after its first, which keeps the outer
  consumer), `compose` (the calls of the synthetic composer AGENT `<gate>__compose`, under that
  node id) and `summary` (the AGENT's history summaries, under the AGENT's node id). An entry is `{reply: <message>}`, a yian.message.v1
  assistant message, with an optional `usage`; or `{chunks: [<chunk>, ...]}` whose last chunk is
  `{finish: <reason or null>}`; or `{chunks: [...], raise: {class, message, status}}` for a failure
  after the chunks (`chunks: []`: before any output; `status` optional, the provider's HTTP
  status). The call fails with an error of class `class` and message `message`: as for a stub tool,
  `TimeoutError` and `ConnectionError` are those classes, and any other name is a plain error with
  that class name. A `raise` with `status` is the provider error an HTTP reply with that status and
  body would give (its kind read from the status and the message, as `kindForStatus` reads a body);
  its class name is yian's own, so a case with such a raise doesn't pin `ModelCallFinished.error`.
  Without `status`, it is a plain error named `class`, never retried. The runner seats a call from
  the call itself, since its model is built per node: the node id is the one the model was built
  for, and the consumer is `summary` when the request's first message is a system message
  starting `Summarize the historical conversation` (the AGENT's summary prompt), else `structured_retry` when the request's last message is a user message
  starting `Your previous output was invalid:` (the correction a structured call adds after an
  invalid reply), else `compose` for a node id ending in `__compose` and `agent` for any other.
  Every model call streams, so no `chunks` entry is summed; the text chunks of an entry build one
  text part, ahead of its tool calls. Any entry may add `request: {messages: [<message>, ...],
  tools: [<tool spec>, ...], schema: <JSON Schema>}`, which the runner compares exactly with the
  call's, failing the case when they differ (`tools` absent: none bound; `schema` present: the call
  asked for output matching it). `schema` is the native structured output's schema, a structured
  call lowered to a tool binds that tool in `tools`, and numbers compare by value, since a JS
  number doesn't keep `1` and `1.0` apart. A tool spec is `{name, description, parameters}`, in the
  bound order. A reply to a `schema` call is one text part holding the JSON value in the schema's
  carrier form (a wrapped scalar is `{"value": ...}`, a list `{"items": ...}`). A chunk is `{text:
  <delta>}`, `{tool_call: {index, id, name, arguments}}` (`id` and `name` when the delta carries
  them; `arguments` is text), `{usage: <usage>}` or `{finish: <reason or null>}`. A usage is
  `{input_tokens, output_tokens, total_tokens}` plus optional `cache_read_tokens`,
  `cache_creation_tokens` and `reasoning_tokens`. A `reply` served to a streamed call streams as
  one chunk; a `chunks` entry served to an unstreamed call is summed. The script replaces the
  provider below config resolution: the runner still resolves and checks each call's config, so a
  `models` case needs no provider key unless it tests credentials. In `run` and `resume` cases
  every model call is scripted, so a call with no script fails the case at once instead of
  reaching a provider; calls that run out and leftovers fail as above.
- **`stop`**: `{<node id>: {after: <point>}}`, a stop of the run. The [points](#points) and their
  counting are a `sends` item's, and `after` is required. When the run reaches the point, the
  runner aborts the run's `signal` with a `ConformanceStop` error, so the run rejects with it: a
  `run` case expects `raises: {class: ConformanceStop, message: conformance stop}`, and its trace
  ends with `run_stopped`, then, when background calls were open, the stop's `background_cancelled`. A stop whose point is never reached fails the case after the
  comparisons, like a leftover entry.
- **`memory`**: memories the host binds to the flow's memory inputs, by input name. An entry is
  `{type: FileMemory, id: <identity>, files: {<path>: <text>}, held: {node: <node id>, <point>}}`
  (`type` required): a FileMemory with that `id` on the folder `memory/<input>` in the case
  directory, which holds `files` before the run (absent: there is no folder). Its defaults come
  from `env`, as the run's do. With `held`, once the run reaches the [point](#points), the runner
  takes the memory's lock and holds it until the run ends, as another writer would. An entry
  `{type: VectorDBMemory, id: <identity>, embedding: {provider, model}, items: [{text, fields}],
  recall_recent: <n>}` (`embedding` required) is a VectorDBMemory with that `id`, embedding model
  and `recall_recent`, on the store `memory/<input>/store.db`. With `items`, the runner makes the
  store before the run, typed by the input's item type, and adds each item in order as a host
  (absent: there is no store). Its embedder is the runner's own: each text's vector counts the
  words `alpha`, `bravo`, `charlie`, `delta`, `echo`, `foxtrot`, `golf` and `hotel` in it, one
  dimension each, so no case calls an embeddings API. An entry
  `{same_as: <input>}` binds the instance of another entry, so both inputs are one memory. A memory
  input is bound by `memory`, never by `inputs`. Each run and each `advance` gets new instances on
  the same folders, as a host restarted between them would. The run's log, output, events and
  errors must never hold a memory's folder, as given or with symlinks resolved; the runner fails
  the case if one does.
- **`crash_after_record`**: `resume` cases only (above).

`expect.gate_calls` lists the hook's checks in order, each `{tool, call_id, node, source,
arguments, attempt, scopes}`: the visible tool name, the call id, the agent's node id, the tool's
source (`{kind: host, group, tool}`, `{kind: mcp, server, tool}`, `{kind: module, alias, ref,
export}`, `{kind: memory, input, tool}` or `{kind: flow, flow, library}`), the model's arguments,
the attempt, and the flow calls enclosing the agent, outermost first, each `{scope, call_id}`.

`expect.tool_calls` lists, per tool that was called, each call in order as `{args, call_id,
attempt, node}`. A memory's tools aren't host tools, so their calls aren't listed.
Calls answered from `human` are listed too, under the name they were made by (`ask` for a
TOOL `ask`, `ask_user` for an agent's call); their `args` are the request in
data form (`question`, `questions`, `answer_schema`, `title`, `node_id`, `options`, `deadline`
and the host's extras; nulls left out).
A TOOL `ask` never sends `options`; a model's `ask_user` call can.

`expect.memory` maps `host.memory` inputs to their contents after the run: for a FileMemory, each
file in its folder outside `.yian/`, by its `/`-separated path, to its text; for a VectorDBMemory,
its items in id order, each `{id, text, fields, retired}` (`fields` absent for an item of text only,
`retired` absent while it is live, else why it was retired). `null` when there is no folder or
store.

The format reserves the host key `skills` (skill directories, given as `files`); a case that
uses it fails.

### Points

A `sends` item's `after: {node: <node id>, <point>}`, and a `stop`'s `{<node id>: {after:
<point>}}`, name a point in an AGENT's run. The node id is the occurrence id, as in `tool_calls`'
`node` (`loop#0/chat` inside a LOOP or MAP). The points:

- `{model_call: n}`: once the node's `n`th `agent` model call has finished (its last chunk
  taken); not when the call raises;
- `{model_call: n, chunk: k}`: once chunk `k` of that call has been delivered; `k` counts the
  entry's `chunks` list, text or not (a `reply` streams as one chunk). `chunk: 0` is as the call's
  first chunk is asked for, before the model sends it;
- `{tool_call: i}`: once the node's `i`th tool call in call order has returned or raised,
  counted as in `expect.tool_calls` (`ask_user` included). Stub tools return at once, so calls
  finish in call order;
- `{gate_call: i}`: once the hook has been asked its `i`th check of the node, before its decision
  reaches the agent; for a `later` entry, after the hook handed back its Promise;
- `{refusal: i}`: once the run has published, from `onEvent`, the `ToolCallFinished` of the node's
  `i`th call the hook refused; that is while the gate writes its group's decisions, before any
  of the group starts.

Counts start at 1. In a `resume` case they run across the cut run and the resume, as the
scripts do. A resumed AGENT replays its recorded calls, steers and
`interrupted` step (`resume/run_log__*`); an interrupt recorded before the cut and not yet
honored is honored on the resume.

The AGENT reads its steer inbox at the top of each loop iteration (just before a model call),
and checks for an interrupt there, while a model call waits for its first chunk, before each later
chunk of a streamed reply and before each tool call. A host can't act "before" a point, so:

- a steer before model call `n` is a `sends` item `after: {node, model_call: n-1}` (or
  `{tool_call: i}` for a call of reply `n-1`);
- an interrupt before tool call `i` is `after: {tool_call: i-1}`, or `after: {model_call: n}`
  for the first call of reply `n`. This holds only when call `i` isn't in the same group as call
  `i-1`: the calls of `concurrency_safe` stub tools run together, so a group's later calls have
  already started when an earlier one returns, and they finish;
- an interrupt after chunk `k` is `after: {model_call: n, chunk: k}`; one before the first chunk
  is `after: {model_call: n, chunk: 0}`.

An interrupt while a call waits for its first chunk aborts the call: its `model_call` step
records an empty reply. After the first chunk, yian checks for an interrupt before each later
**text** chunk, once more when the stream ends, before each tool call's check, before each group,
and before failing at a call whose check failed. So a case that cuts mid-stream needs a text chunk
after its point. An interrupt after the last text chunk, or at `{model_call: n}`, cuts a reply
without tool calls with all its text; a reply with tool calls stays whole, and its calls are
skipped with brackets.

An interrupted AGENT records the cut reply in its `model_call` step (finish `interrupted`; a cut
stream ends with a final `""` chunk), writes each skipped tool call as a `skipped` result
(ToolCallFinished error `interrupted`) and each pending call as an `interrupted` closer, then
writes `interrupted {by}` and outputs null. An `Optional(...)` output succeeds null; any other
output fails `agent.interrupted`.

## Forms

**Comparison** is exact and kind-strict: `true`, `1`, `1.0` and `"1"` all differ; mappings are
compared by keys and values, ignoring key order; lists in order. One exception: in values a host
receives (`expect.output`'s `output`, event data, stream chunks and `tool_calls`), an int and a
float compare by value (`2` equals `2.0`), because a host receives both as a JS `number`. The
trace keeps the kinds. Kinds are about yian values: the format's own numbers (ranges, paths,
attempts, sequence numbers, `defaults` values, `exit`) are ints, and `retry_in` is a float.

**Sorting**, wherever this file sorts, is by UTF-16 code units.

**Diagnostic**: `{code, message, frames, notes}`. A frame is `{label, range: [start_line,
start_col, end_line, end_col], note}`, 1-based with an exclusive end column. `notes`, `frames`
and a frame's `note` are left out when empty.

**Messages.** In `expect.load` diagnostics and in `cli` `json`/`json_lines` documents, an expected
mapping that leaves out `message` doesn't compare it. Cases use this for text the YAML parser
writes (a syntax error), for text yian doesn't write (a validation library's message, a CODE
syntax error the runtime reports), and for `cli` documents, whose message text isn't part of
the contract.

**Failure**: a node or run failure in diagnostic form, as `diagnose(failure)` resolves it, plus
the failing node: `{code, message, node, frames, notes}`, with `node` null for a run-level
failure.

**Raises**: `{class, message}`, plus `path` for a `TypeCheckError` (a list of field names and
list indexes, `[]` at the root). `class` is the error's class name.

**Error classes.** A case names an error by its class as thrown (`error.name`), in `raises`
and in the error type of TOOL steps: `RangeError`, `TypeError`, `RunLogSchemaError` and the
like, a stub's declared class included. There is no mapping table.

**Data form** of an event, stream chunk or `ask_user` request: a mapping of its fields by their
snake_case names, at every depth of yian's own structures (never inside a value the flow
produced, such as an output or an answer); fields that are null are left out at the top level
only; lists and tuples as lists, sets as sorted lists, a failure in failure form, a file as
`{uri, mime, name}`.
The `started_at` of `ModelCallStarted` is left out (a time). A model call event and an AGENT's
stream chunk name the step their record becomes by `n` (with `node_id`), and a chunk's `index`
counts that step's chunks from 0.

- An **event** is `[<EventName>]` or `[<EventName>, <data form>]`, for example
  `[NodeSucceeded, {node_id: hello, output: hi Ada, interrupted: false}]` and `[RunStarted]`.
- A **stream chunk** is its data form.

## The trace

The trace is the run log projected to what a case compares. Each record
becomes one entry `[<kind>, <node>, <payload>]`, in log order. `node` is null for a run-level
record. In a payload, a top-level field that is null is left out (nested values are kept as
they are, except as the rules below say), and an empty payload is left out.

| Record | Node | Payload fields |
|---|---|---|
| `run_started` | null | `num_workers`, `defaults`, `effective_llm_by_static_path`, `call_time_llm`, `gated` |
| `run_resumed` | null | `retry_node_ids`, `num_workers`, `closed_calls`, `gated` |
| `run_stopped` | null | `reason` (the reason's kind), `node_ids` |
| `node_waiting` | `node_id` | `call_ids`, `waits`, `steer_inbox` |
| `node_woken` | `node_id` | `timed_out` |
| `run_waiting` | null | `node_ids` |
| `inbox_closed` | null | `inbox`, `by` |
| `inbox_withdrawn` | null | `inbox`, `events`, `by`, `chosen` |
| `interrupted` | null | `inbox`, `nodes` (may be empty), `by`, `cancel_background`, `unopened` |
| `background_settled` | null | `handle`, `outcome`, `delivered`, `result` |
| `background_cancelled` | null | `inbox` (left out for a stop's), `handles`, `by`, `why` |
| `background_attached` | null | `handle`, `owner` (as a yield's), `attempt` |
| `run_cancelled` | null | `by` |
| `run_failed` | null | `failure` |
| `node_started` | `node_id` | none |
| `node_step` | `node_id` | `n` (the step's number within the node), `step`, `by` |
| `pool_commit` | `node_id` | `key` (only when it differs from the node), `value` (left out for `system.now` and `system.today`), `from` (a derived commit's sources), `inbox`, `events`, `closed` (a take commit's), `steps` (a messages commit's), `by` (a send's), `background` (a background call's note's) |
| `node_succeeded` | `node_id` | `commit` (the seq of the `pool_commit` it accepts), `messages` (the seq of its messages commit) |
| `node_routed` | `node_id` | `handle`, `terminal_failure` |
| `node_expanded` | `spawner_id` | `prune_ids` |
| `node_failed` | the failure's node | `failure` |

For example:

```yaml
- [run_started, null, {num_workers: 0, defaults: {MAX_TOTAL_NODES: 20000}}]
- [pool_commit, __start__, {key: system.now}]
- [pool_commit, __start__, {key: system.run_id, value: r1}]
- [pool_commit, __start__, {key: system.today}]
- [pool_commit, __start__, {value: {q: x}}]
- [node_started, fetch]
- [node_step, fetch, {n: 1, step: {kind: tool_attempt, event: failed, attempt: 1, error: {type: TransientToolError, message: busy}, retry_in: 0.5}}]
- [pool_commit, fetch, {value: F1}]
- [node_succeeded, fetch, {commit: 7}]
- [node_failed, place, {failure: {code: node.execute, message: rejected, node: place, frames: [{label: flow.yaml, range: [12, 3, 12, 8]}]}}]
```

- Every write to the variable pool is a `pool_commit`: the run start writes the
  system values (keys `system.now`, `system.run_id`, `system.today`, in key order) and then the
  START inputs right after `run_started`, and a node's output is a `pool_commit` before the
  `node_succeeded` that names its seq. A commit no success names (a crash between the two) stays
  in the log and its node reran. The run start's times (`system.now`, `system.today`) leave out
  their `value`.
- A derived commit holds no `value` but `from`: each pool name its binding read, to the seq of the
  `pool_commit` that wrote it; replay rebuilds the value. Derived commits are a non-top
  `__end__`'s, the stopping LOOP driver's, and the expansion's: before `node_expanded`, the spawner
  writes one per START of the fragment (its own, then each child flow's), keyed by the child START,
  with the spawner's `from`. A child START's `node_succeeded` names its expansion commit; it writes
  none of its own.
- Values are plain values: a `pool_commit`'s `value` is recorded typed (`kind` and `value`), and
  is written without the kind tag (a file as `{uri, mime, name}`); every other value is recorded
  plain already.
- A messages commit holds no `value` but `steps`: the seqs of the AGENT's steps
  its success rebuilds `<node>.new_messages` from (each chat reply that arrived, every tool
  result, and a structured agent's accepted call). An AGENT writes it right after its output
  commit, and `node_succeeded.messages` names it.
- A take commit holds no `value` but `inbox`, `events` (the seqs of the send
  commits it consumed, in order) and `closed` (whether it saw the inbox closed); its node's
  success rebuilds the value from those sends. A take of several inboxes holds their list as
  `inbox`, and as `closed` the listed inboxes it saw closed with nothing left.
- `defaults`, `effective_llm_by_static_path`, `call_time_llm`, `waits`, `timed_out` and
  `closed_calls` are left out when empty or absent.
- `by` is who made the host call that wrote the record (`{kind, name, run?, node?}`), present only
  when the call said one: on a send, the `node_step` of a `complete` or `release`, a close, a
  withdraw, an interrupt (and the record the run applies for its Stop) and a cancel.
- Deadlines are times: a `node_waiting` wait entry's `deadline` and a `pending` step's
  `deadline` are left out.
- Dropped: the envelope (`schema`, `run_id`, `seq`); a `pool_commit`'s `kind`; from
  `run_started`, `flow_fingerprint`, `start_wiring_override`, and the bulky `flow` (the flow
  files), `skills`, `tools` and `yian_version`; and `node_expanded`'s `topology_digest`.
- Failures: `node_failed.failure`, `node_routed.terminal_failure` and `run_failed.failure` are in
  failure form. Nothing else is removed, and values the flow produced or received are never
  rewritten, except by placeholders.
- An agent's LLM config (each value of `run_started.effective_llm_by_static_path` and of
  `run_started.call_time_llm.agents`, and the config of an `effective_llm_config` step) keeps its
  `llm_config` fields (keys not starting with `_`), `_header_names`, `_host_key`, and `_connection`
  cut to `method`, `source` and `endpoint` (key hashes and store paths are dropped); any other `_`
  key is dropped.
- `call_time_llm` keeps only `agents`: its `selection` is dropped, because its fields are
  internal and its effect is recorded in each call-time agent's `effective_llm_config` step.
- A step shows its `n` and every field as written, its `kind` included: a TOOL's
  `tool_attempt`, a call-time agent's `llm_config`, an AGENT's `model_call` and `tool_result`
  (`closed: skipped` for a call a host interrupt skipped, `closed: crashed` for one a resume
  closed because its run was cut off before its result, `closed: refused` for one the hook
  refused, and the hook's `note` on an allowed call's first record), its `pending` step (`held`,
  `source`, `group_end` and the tool's `target`, when it gave one, for a call the hook held) and
  its `released` step. Its times (`started_at`, `first_token_at`) are left out.
- In TOOL steps, `retry_in` is a float. A `failed` step's error type and a failed `model_call`'s
  error `kind` stay as recorded: a class name (as under Error classes), or a provider error's
  kind such as `rate_limit`.

**Placeholders.** A run id the case didn't give is made up, and replaced by `<id:1>` in every
projection. Every occurrence inside a text value is replaced, so a call id `<run id>/fetch`
becomes `<id:1>/fetch`; mapping keys are left alone. Since replacement is textual, the run id is
one that can't occur in other text (a UUID, for example). A `raises` expectation is compared as
is; a case whose error names the run id gives `run_id`.

**Pooled runs.** When the run's `num_workers` isn't 0, the trace, events, stream and each tool's
calls are first grouped: run-level entries first, then each node's entries, nodes in sorted
order, each group keeping its order, each `node_succeeded` leaves out its `commit` and `messages`
(the seqs of the `pool_commit`s just before it in its node's group) and each messages commit its
`steps`, since those seqs depend on how the parallel nodes interleave, and each derived commit's
`from` seq is named by the kind and node of the record it names (`pool_commit prepare`), which
must be the `pool_commit` of its name (its `key`, else its node). A seq the log doesn't hold
fails the case.
Placeholders are numbered and lists compared after that.
Expectations are written grouped. A `resume` case's results are grouped by the resumed run's
`num_workers` (`resume.num_workers`, else the recorded one).
An entry's node is its trace `node`; an event's `node_id` (a `NodeFailed`'s failure node; run
events are run-level); a chunk's `node_id`; a tool call's `node`.

## Groups

A case's group is its directory under `cases/`.

| Group | Kind(s) | Covers |
|---|---|---|
| `defaults` | defaults | the defaults table, parse rules, messages |
| `json` | json | lossless reader, canonical encoders, RFC 8785 vectors, log number form |
| `values` | value | building values, kinds, files, infinity and NaN, nesting, surrogates, `-0`, host intake |
| `types` | value, load | type text, ranges, typedefs, type nesting |
| `yaml` | load | YAML 1.2 scalars, dates, merge keys, non-text keys, limits, syntax errors, line breaks |
| `expr` | expr | parsing, nesting, arithmetic, comparison, membership, truthiness |
| `templates` | expr | the scanner, `$$`, the text form, builtins, prompt strictness |
| `load-core` | load | flow shape, references, wiring, outputs, compact mode, `uses:`/imports |
| `load-types` | load | tags, typed bindings, constructors, `isinstance`, narrowing |
| `load-case` | load | CASE branches, exhaustiveness, value entries, skips |
| `load-loop` | load | LOOP seeds, predicates, partial updates |
| `load-map-call` | load | CALL, MAP, inline bodies, inline `call(...)`, call nesting |
| `load-agent` | load | AGENT fields, the `llm_config` cascade, provider blocks, skills |
| `load-leaves` | load | TOOL (`ask`, `sleep`), CODE, asserts |
| `fingerprint` | fingerprint | same and different pairs, determinism |
| `run-core` | run | START and END, bindings, outputs, failures, events, stops |
| `run-case`, `run-loop`, `run-map-call` | run | control flow and growth |
| `run-leaves` | run | TOOL (retries, call ids, `ask`, `sleep`), CODE |
| `run-agent` | run | AGENT with scripted models: plain, structured, tool loop, steers, interrupts, retries |
| `run-memory` | run | FileMemory and VectorDBMemory inputs: recall, grants, memory tools in agents and TOOL nodes, errors the model sees, sharing |
| `resume` | resume | recovery, TOOL attempts across a resume, crashed-attempt counts, re-supplied keys, re-bound memories |
| `cli` | cli | non-interactive `yian run`, the `--json` commands, `yian status --json` |

## Running the suite

The runner's selection flags, each repeatable, are `--group`, `--kind`, `--case <group>/<name>` and
`--diagnostic-code`; `bun run build && node dist/tests/conformance.js` runs it on Node. It prints
one `FAIL` line per failing case and a summary, counts a failing `pending` case as expected, and
exits 1 when any case fails. On every `run` and `resume` case with a log it also checks the log's
invariants (in-flight nodes within `num_workers`, no record after the terminal outcome, only node
steps and the stop's `background_cancelled` after a `run_stopped` until a `run_resumed`,
`inspectRun` agreeing with a replay, a finished log resumed read-only).
`--crash-sweep` also cuts each serial `run` case that expects `output`, isn't `pending`, and has no
`host.stop`, no `host.sends` item sent at a point or while down (`after`, `down`), and no `held`
memory after every record but the last, resumes it (passing the
run's `context`, `llm_config.api_key` and `llm_config.headers` again), and checks the invariants,
plus the output and node outcomes when the case has no `host.human` or `host.jitter` and its tool
scripts only return. What a run took from the host scripts after the cut (tool results, model
replies, backoff draws) goes back; what it took before stays taken, since the resume replays the
steps that hold it (an AGENT replays its recorded model calls and tool results rather than making
them again). A resume adds records, so in those outcomes a success's `commit` is compared by the
trace fields of the `pool_commit` it names (a `from` seq by the kind and node of the record it
names, and a take commit's `events` by the send commits' trace entries). A node
cut right after its `pool_commit` runs again, so what it took from the host scripts goes back from
its last record before the commit (its steps replay). A cut inside the run start (before the START
inputs' commit) can't be resumed: the sweep expects `inspectRun`, with and without the flow, to read
it `unstarted`, and the resume to refuse it (`run log <path> ends inside its run start, before its
inputs were recorded; delete it and start the run again`) and leave the log as it is. Each resume is held to
the host scripts as the uncut run is: a model request that differs from its entry's `request`, a
call past a script's end, or an entry left unused fails the sweep. An AGENT tool call whose reply
is in the cut log, but not its result, and that the uncut run made (it reached a stub, or was sent
to a tool module's thread) is closed `crashed`, not made again (`closed: crashed` above): the
resume must close exactly those calls, by node and call id (a call the agent never makes, such as
an ungranted tool's, has nothing to cut off). A resumable stub's or module tool's cut call (one
`host.resumable_tools` names) is sent again instead, so it is never closed and gets none of the
allowances below; an answer the stub gave after the cut goes back with its entry. So is a cut call of
a background built-in (`background_list`, `background_wait`, `background_cancel`). For each closed
call, the script it took from (`host.tools` or `host.human`) may keep one entry, since what the call took
stays taken; its agent's `host.models` script may run out, since the agent reads the closer and
may make a model call more; and the agent's later scripted requests are compared with that call's
result read as the closer (`content` the closer text, `is_error: true`). A filled secret in the
uncut run's log or in a resumed log fails the sweep too, as does a memory's folder.

A cut detaches the cut run's background calls (`disposeBackground`), as a dead process would:
they stop, and their handles stay open in the log. A hold the host took stays, as the host would
take it again. A cut whose prefix of the uncut log holds an open background call (a yield not yet
settled, by the run scan's fold) is a **restart**: the resume's reconcile re-attaches each open call
of a resumable stub, which answers its call id again as before, and gives any other a quiet lost
note, at most one, where the uncut run sent the end note. The course changes from there, as below:
the model entries the uncut run took before that end note must be taken, and the resume may end as
the uncut run did, or `waiting` only at takes with no background call open. A cut whose prefix holds
only owed notes (ones a hold withheld, not yet sent again) keeps the strong oracle: the reconcile
sends them again, a held end with no time ("ended:", which the oracle reads so on both sides), and
a release item the cut run made may go undelivered. Each call the cut left open or owing settles
or runs again, and owes nothing more unless a hold still stands or the run ended. The results the
resume writes of a reply the cut cut through, but a closed call's or a background built-in's, are
the uncut run's (output, error, label). A cut that cuts off a call whose first result in the uncut run is a
yield is a **lost move**. A resumable call is sent again, moves again, and the strong oracle holds.
Any other is closed `crashed` and never moves, so its note and the turns it started never come: as
for a closed call the uncut run waited on, the course changes. Still, the cut agents' model entries
the uncut run took before that note must be taken, and the resume may end `waiting` only at takes,
with no background call open. The runner prints how many cuts it read as a restart, how many of
those re-attached a call, how many had only owed notes, and how many it read as a lost move.

Every run of a sweep delivers the case's `host.sends` items as the run waits. The uncut run's
record count after each delivery says which items a cut log holds: the cut run delivers those, and
the resume the rest, in order, those of a wait the cut log already waits on (the rest of a
`hold: true` chain) before it advances, and each later one as the run waits, as the uncut run did.
An item that names a call the resume closed `crashed` (`complete`, `release`) is skipped. The uncut
run must deliver every item, and the resume every item it doesn't skip, unless its course changed
(below). `host.gate` entries taken after the cut go back with the other scripts', and a call sent
again gets the entry it got before.

A held call's tool hasn't run, so holds narrow the calls a cut cuts off, as the log shows them. A
held call may have started only once the cut log holds a start or wake of its node after its
release, and no interrupt after the hold. A call behind a hold of its reply (in a later group) may
have started only once every such hold has its record (the host's answer, or the released call's
result) and the cut log holds a start or wake after the last of their answers and releases. A call
a `pending` step registered is cut off only when the cut leaves its node in flight and the step
came after the node's last wake; else it waits for the host's answer. A call the hook was asked
about counts as made, as does one that waited behind a hold (but `ask_user`, `load_skill`, and a
call refused before its tool: its result has no `started_at` and no `closed`), and a memory or flow
tool's call is sent again. A resumable call is sent again and checked again, unless the uncut run
held it and the cut log lacks that hold: a call sent again can't be held, so the resume closes it
`crashed`. For each call closed `crashed`, its tool's `host.gate` script may keep one entry too.

Four checks hold at every cut:
- no non-resumable stub runs an AGENT call twice across the cut run and the resume;
- a released call whose hold the cut log holds, but not its node's first start or wake after the
  release, runs exactly once;
- each resumable call the cut cut off, and the resume doesn't close `crashed`, is sent again: the
  resume calls its stub or tool module with the call's id and an attempt above 1, or the hook
  checks it so. A released memory or flow call reaches neither, so the resume's result for it must
  not be a `skipped` closer;
- a stub runs a held call only once the log holds a `released` step for it, which the uncut run
  must keep too.

A resume reads `crashed`, or sends a resumable call again, though the call never ran, in these
accepted windows (the design's Open list):

- **A lost decision.** The hook's decisions are recorded only with the calls' first records, so a
  cut between a reply and those records, a hold's step among them, loses them: the resume treats
  each unrecorded call of the reply as one that may have run. When the lost record is a hold, the
  resume may check calls the uncut run never checked (those behind it), so every `host.gate`
  script may run out.
- **A release's first evaluation.** Once the cut log holds a start or wake of the node after the
  release, the resume can't tell whether it started the released call, so it closes it `crashed`
  or sends a resumable one again, even when the cut came before the start. A stop there does the
  same.
- **A Stop applied at the agent's start (#1789).** An interrupt delivered while the run is down is
  recorded after the agent's next `node_started`; a crash at that record, or before the released
  call's skip, leaves the next start reading the call as maybe started, so a resumable one is sent
  again after the Stop and any other reads `crashed`, not `skipped`. The sweep delivers items only
  while the run waits, never while it is down, so no case it sweeps records such a Stop.

A sweep cuts each run once, so it can't reach a fault that only a second crash, inside the resume,
shows. One such: when an evaluation runs a reply's released calls, some fresh (its first after
their release) and some stale, it starts the fresh ones before it writes any record of that run,
such as a stale call's `crashed` closer or a skip. An agent that wrote a record first would lose a
fresh call to a crash at that record, since the next start would read the call as maybe started.
`tests/nodes/agent_release.test.ts` cuts its runs twice and covers it.

A closed call that the uncut run waited on after the cut changes the run's course: the cut log lacks
the call's `pending` step (a host's `pending()` registration or a hold), or holds one still open at
the cut. The resumed agent goes on at once with the closer, rather than waiting. A released call
isn't waited on, so closing it changes nothing but the result the model reads. A changed course is
held to the invariants, the four checks, the calls it closes, its secrets and its folders, and to
the uncut run's status, though it may fail where an allowed `host.models` script runs out. It isn't
held to the uncut run's output, node outcomes or memory contents, nor to the items left undelivered;
its `host.models`, `host.human` and `host.gate` scripts may keep entries, and a stub script may keep
one entry for each call the uncut run ran that the resume skips or never reaches.

Each cut run binds its `host.memory` memories in new folders, seeded from `files` or `items`, and
its resume binds new instances on that cut's folders. A memory tool is resumable, so the resume
sends a call the cut cut off again, never closing it `crashed`, with no allowance. After each
resume, the cut's memories must hold what `expect.memory` says, so each write landed once. The resume's drift isn't
checked: a cut after a write always shows drift.

A `run` or `resume` case may have a **golden log**, `<name>.log.jsonl` beside it: the run log the
case writes (for a `resume` case, the whole log after the resume), pinned byte for byte. Before
the comparison, every `traceback` value, each record's time (`at`), the seeded clock values
(the `value` of the `system.now` and `system.today` commits), a step's times (`started_at` and
`first_token_at`, when set), a set `deadline` of a `node_waiting` wait entry or a `pending` step,
the recorded flow's folder (`run_started`'s
`flow.dir`) and the yian version (`yian_version`) are replaced by `"<masked>"`, since the times
come from the virtual clock, which starts at the real time, the folder is the case's temporary one,
and the version changes with each release. A yield's or a re-attach's `owner`, a random id, is written `o<k>`, `k`
its order of first appearance in the log, in the golden log and the trace alike. Each line is then
written again with the log's own
encoder, which gives back the line as written. When the log format changes, regenerate the
golden logs with `--write-logs`, naming each case that has one, and check the diff holds only the
change. Bun and Node write the same bytes. A golden log goes
with a serial case that sets `run.run_id`, makes no random ids (an AGENT case only when its
scripted replies give every tool call id), and holds no file paths; the error texts in it are
a stub's or the runner's own (the stop's `conformance stop`).
`--write-logs` (for development; it needs `--case`) writes the golden log of each selected `run`
and `resume` case instead of comparing it.

`--write-expect` reruns each selected `run` and `resume` case and, for each of `trace`,
`events`, `stream` and `tool_calls` that the case already has and whose computed value differs,
writes the computed value back into `expect`. It prints a `wrote <id>: <keys>` line for each case
it changes. Values are written in the codec form above, after placeholders, so a float keeps its
fraction (`2.0`), an int stays exact at any size, and a made-up id stays `<id:N>`. Only the lines
of `expect` change, and in them the parts that already held their value keep their text, comments
included. It never writes `output`, `raises`, `flow` or `host`, or any other key: a case whose
`output` or `raises` differs (or that fails another way) is reported as a failure and left as it
is, and a `pending` case is never written. Review the diff like a golden log: every changed line
holds only the change that made the expectation differ.
