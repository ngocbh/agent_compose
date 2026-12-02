/**
 * The start-up steps `yian run` and `yian chat` share before a run begins: reading and loading
 * the flow file (`readFlowText`, also for `--inputs`) with the fill flags, the `--provider`/`--model` layer, the key
 * preflight (`ensureProviderKeys` over the connections `agentConnections` finds) and a fresh run's
 * log path under `defaultRunsDir`.
 *
 * Knows about: compose, the run boundary's input and LLM-cascade helpers, connections and saved
 * logins, run ids, the platform's home and folder helpers, the CLI's rendering and key prompt.
 */

import { chmodSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { knownCallTimeBaseUrls, knownCallTimeProviders } from "../compile/llm_cascade.ts";
import { copyGraph } from "../compile/model.ts";
import type { ComposedFlow } from "../compose/build/pipeline.ts";
import { LoadError } from "../compose/helpers/errors.ts";
import { loadFlow, type LoadOptions } from "../compose/loader.ts";
import { hostFills } from "../compose/host_layer.ts";
import { isPlainId } from "../compose/template.ts";
import { current, type Env, withEnv } from "../defaults.ts";
import { Diagnostic, reprText } from "../diagnostics.ts";
import { AuthError } from "../llm_clients/auth/index.ts";
import { type Connection, connectionCredentials, connectionSnapshot } from "../llm_clients/connection.ts";
import { coerceInputs } from "../nodes/binding.ts";
import { homeDir, isSystemError, readRegularFile, type RegularFileHead, syncFolder } from "../platform.ts";
import { hostInputs, libraryRunMessage, runLogPath, runStartLlm } from "../run.ts";
import { defaultRunId } from "../typesys/seeding.ts";
import { printStyled, renderDiagnostic, writeEngineTrace } from "./render.ts";
import { type CliIo, ensureEnvKey, MissingKeyError, type PromptContext, UsageError } from "./utils.ts";

/** The fill flags of `yian run`: `--fill` pairs, `--fill-file` and `--fill-id`. */
export interface CliFills {
  readonly fill?: readonly string[] | undefined;
  readonly fillFile?: string | undefined;
  readonly fillId?: string | undefined;
}

/** No fill flags. */
export const NO_FILLS: CliFills = {};

/**
 * Return the `k=v` pairs of the repeatable `flag` (`--input`, `--fill`) as text by name: the name
 * stripped, the value everything after the first `=`, taken as given. A later pair wins over an
 * earlier one of the same name; with `unique`, a name given twice is refused.
 *
 * @throws {UsageError} For a pair without `=`, or with `unique`, a name given twice.
 */
export function parseKv(pairs: readonly string[], flag = "--input", { unique = false } = {}): Record<string, string> {
  // A null prototype, so a name `__proto__` is an ordinary key.
  const out: Record<string, string> = Object.create(null);
  for (const pair of pairs) {
    const at = pair.indexOf("=");
    if (at === -1) throw new UsageError(`Invalid value: ${flag} must be k=v (got ${reprText(pair)})`);
    const name = pair.slice(0, at).trim();
    if (unique && Object.hasOwn(out, name)) {
      throw new UsageError(`Invalid value: ${flag} gives ${reprText(name)} twice`);
    }
    out[name] = pair.slice(at + 1);
  }
  return out;
}

/**
 * Refuse a `--fill` that isn't `k=v` or names a hole twice, a `--fill-id` that isn't a plain id,
 * and a fresh run's `--fill-id` with no fill, before anything loads. A resume refuses `--fill` and
 * `--fill-file` (`validateRunLogOptions`) and checks `--fill-id` against the log.
 *
 * @throws {UsageError} For any of them, naming the flag.
 */
export function validateFillOptions(options: CliFills & { resume?: string | undefined }): void {
  const { fill = [], fillFile, fillId, resume } = options;
  checkFillId(fillId);
  if (resume !== undefined) return;
  parseKv(fill, "--fill", { unique: true });
  if (fillId !== undefined && fill.length === 0 && fillFile === undefined) {
    throw new UsageError("Invalid value: --fill-id names a filled flow; give --fill or --fill-file too");
  }
}

/**
 * Refuse a `--fill-id` that isn't a plain id (`isPlainId`), naming the flag.
 *
 * @throws {UsageError} For such an id.
 */
export function checkFillId(fillId: string | undefined): void {
  if (fillId !== undefined && !isPlainId(fillId)) {
    throw new UsageError(
      `Invalid value for --fill-id: ${reprText(fillId)} isn't a plain id: letters, digits, '.', '_' and '-', ` +
        "starting with a letter or digit, at most 100 characters",
    );
  }
}

/**
 * Return `loadFlow`'s fill options for the flags: `--fill` as text by name, `--fill-file`'s text
 * labelled with its path as given, and `--fill-id`. The file is read as an `!include`'s is: a
 * regular file, never waited on, of at most `YIAN_MAX_INCLUDE_BYTES` (read under `env`), as
 * UTF-8 text. Like a filling, it must fill at least one hole.
 *
 * @throws {UsageError} For a `--fill-file` that can't be read, isn't a regular file, is larger than
 *   the cap, isn't UTF-8 text, or fills no hole.
 * @throws {LoadError} For a `--fill-file` that isn't one plain YAML mapping of fills.
 */
export async function fillOptions(fills: CliFills, env: Env): Promise<Pick<LoadOptions, "fill" | "fillText" | "id">> {
  const pairs = fills.fill ?? [];
  let fillText: { text: string; label: string } | null = null;
  const path = fills.fillFile;
  if (path !== undefined) {
    const refused = (why: string) => new UsageError(`Invalid value for --fill-file: ${reprText(path)} ${why}`);
    const limit = withEnv(env, () => current().maxIncludeBytes);
    let head: RegularFileHead | null;
    try {
      head = await readRegularFile(path, limit);
    } catch (error) {
      if (!isSystemError(error)) throw error;
      throw refused(`can't be read (${error.code})`);
    }
    if (head === null) throw refused("is not a regular file");
    if (head.bytes.length > limit) throw refused(`is larger than ${limit} bytes (YIAN_MAX_INCLUDE_BYTES)`);
    try {
      fillText = { text: decodeFlowText(head.bytes, path), label: path };
    } catch (error) {
      if (!(error instanceof NotUtf8Error)) throw error;
      throw refused("is not UTF-8 text");
    }
    if (hostFills({ fillText }) === null) throw refused("fills no hole; give at least one fill");
  }
  const fill = pairs.length === 0 ? null : parseKv(pairs, "--fill", { unique: true });
  return { fill, fillText, id: fills.fillId ?? null };
}

/**
 * Return why `--fill-id` `fillId` can't resume a run whose recorded flow is `flow`, or null: the
 * resume runs the recorded flow, so the id must be the one it recorded.
 */
export function resumedFillId(fillId: string | undefined, flow: ComposedFlow): string | null {
  const id = flow.compiled.flowId;
  if (fillId === undefined || fillId === id) return null;
  return `--fill-id ${fillId} doesn't match this run's flow id ${id}; leave out --fill-id`;
}

/**
 * Read the flow file at `path` and load it to run it, with the fill flags `fills`, returning the
 * flow; or, for a file that isn't UTF-8, a flow that doesn't load or a library, write why to
 * `io.stderr` and return its `Diagnostic` (the command then exits 1). A load error is its located
 * diagnostic; with `engineTrace`, the error's stack follows it, boxed. A library is `run.setup`.
 *
 * @throws {UsageError} As `fillOptions` does.
 * @throws {Error} A system error when the file can't be read.
 */
export async function loadFlowFile(
  path: string,
  io: CliIo,
  { engineTrace, fills = NO_FILLS }: { engineTrace: boolean; fills?: CliFills },
): Promise<ComposedFlow | Diagnostic> {
  let text: string;
  try {
    text = readFlowText(path);
  } catch (error) {
    if (!(error instanceof NotUtf8Error)) throw error;
    const message = `can't read ${path}: not UTF-8 text`;
    await printStyled(io, message, "red");
    return new Diagnostic({ code: "compose.load", message });
  }
  let flow: ComposedFlow;
  try {
    flow = await loadFlowAt(path, text, io.env, fills);
  } catch (error) {
    if (!(error instanceof LoadError)) throw error;
    // Where in the `.yaml` the flow broke, not the engine's internals, unless asked for.
    await renderDiagnostic(error.diagnostic, io.stderr, io.env);
    await writeEngineTrace(error, engineTrace, io);
    return error.diagnostic;
  }
  if (flow.library === null) return flow;
  // `runFlow` refuses it too, but only after the command has printed its banner and log.
  const message = libraryRunMessage(flow);
  await printStyled(io, message, "red");
  return new Diagnostic({ code: "run.setup", message });
}

/**
 * Load `text`, the flow file at `path`, as `yian run` and `yian check` load it: labelled with its
 * file name, its `uses:` refs and `system.paths` resolved from the file's real folder, symlinks
 * followed, as a child flow's and `yian check --root`'s are, and filled by `fills`.
 *
 * @throws {LoadError} For a flow that doesn't load.
 * @throws {UsageError} As `fillOptions` does.
 * @throws {Error} A system error when `path` can't be resolved.
 */
export async function loadFlowAt(
  path: string,
  text: string,
  env: Env,
  fills: CliFills = NO_FILLS,
): Promise<ComposedFlow> {
  const searchPaths = [dirname(realpathSync(path))];
  return loadFlow(text, { searchPaths, sourceLabel: basename(path), env, ...(await fillOptions(fills, env)) });
}

/**
 * Return the LLM config layer `--provider` and `--model` supply: only the flags that are set. It is
 * the cascade's outermost layer (it fills the gap, not an override): an agent's own `llm_config`
 * and the flow's still win.
 */
export function cliLayer(flags: { provider?: string | undefined; model?: string | undefined }): Record<string, string> {
  const layer: Record<string, string> = {};
  if (flags.provider) layer["provider"] = flags.provider;
  if (flags.model) layer["model"] = flags.model;
  return layer;
}

/**
 * Check that every provider `flow`'s agents use under `layer` and the `supplied` inputs has its
 * key (`ensureProviderKeys`, which prompts at `context.terminal`), returning `null`; or, for a
 * missing key or a failed saved login, write the message to `io.stderr` and return it as a
 * `run.setup` `Diagnostic` (the command then exits 1).
 *
 * @throws `context.signal`'s reason once it aborted: a key prompt the stop closed is the stop, not
 *   a missing key.
 * @throws Any other error `ensureProviderKeys` throws.
 */
export async function preflightKeys(
  flow: ComposedFlow,
  layer: Readonly<Record<string, string>>,
  supplied: Readonly<Record<string, unknown>>,
  io: CliIo,
  context: PromptContext & { signal?: AbortSignal },
): Promise<Diagnostic | null> {
  try {
    await ensureProviderKeys(flow, layer, supplied, context);
    return null;
  } catch (error) {
    context.signal?.throwIfAborted();
    if (!(error instanceof MissingKeyError || error instanceof AuthError)) throw error;
    await printStyled(io, error.message, "red");
    return new Diagnostic({ code: "run.setup", message: error.message });
  }
}

/** A new run's id and log path, and the run folder made for it (`null` for a given log). */
export interface FreshLog {
  runId: string;
  path: string;
  runDir: string | null;
}

/**
 * Return a new run id and its log path: `log` when given, else `log.jsonl` in a new run folder
 * under `~/.yian/runs` (`defaultRunLogPath`, `HOME` read from `env`), returned as `runDir` so the
 * command can remove it when the run never created its log there.
 */
export function freshLog(log: string | undefined, env: Env): FreshLog {
  const runId = defaultRunId();
  if (log !== undefined) return { runId, path: log, runDir: null };
  const path = defaultRunLogPath(runId, env);
  return { runId, path, runDir: dirname(path) };
}

/** @internal A flow or inputs file holding bytes that aren't UTF-8. */
export class NotUtf8Error extends Error {
  override name = "NotUtf8Error";
}

/**
 * @internal Read the flow or inputs file at `path` as strict UTF-8, a BOM kept, `\r\n` and `\r` read as `\n`.
 *
 * @throws {NotUtf8Error} When the file isn't UTF-8 text.
 * @throws {Error} A system error when the file can't be read.
 */
export function readFlowText(path: string): string {
  return decodeFlowText(readFileSync(path), path);
}

/**
 * @internal Decode `bytes`, read from `path`, as `readFlowText` reads a file.
 *
 * @throws {NotUtf8Error} When the bytes aren't UTF-8 text.
 */
export function decodeFlowText(bytes: Uint8Array, path: string): string {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch (error) {
    if (error instanceof TypeError) throw new NotUtf8Error(path);
    throw error;
  }
  return text.replace(/\r\n?/g, "\n");
}

/**
 * Create the private CLI directories and the run's folder, and return a fresh run's default log
 * path, `~/.yian/runs/<runId>/log.jsonl` (`runLogPath` under `~/.yian/runs`), with `HOME` from
 * `env` (the account's home directory when it is unset or empty).
 *
 * `~/.yian` and `~/.yian/runs` are created with mode 0700, or set to it if they exist; the run's
 * folder must be new and is created with mode 0700. The folder above each one created is synced.
 * The file itself is not created: the run log creates it exclusively, owner-only.
 *
 * @throws {Error} When a directory can't be created, changed or synced, a non-directory holds the
 *   path of `~/.yian` or `~/.yian/runs`, or anything holds the run folder's path.
 */
export function defaultRunLogPath(runId: string, env: Env): string {
  const runsDir = defaultRunsDir(env);
  for (const dir of [dirname(runsDir), runsDir]) {
    let made = true;
    try {
      mkdirSync(dir, { mode: 0o700 });
    } catch (error) {
      const taken = (error as NodeJS.ErrnoException).code === "EEXIST";
      if (!taken || !statSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw error;
      made = false;
    }
    chmodSync(dir, 0o700);
    if (made) syncFolder(dirname(dir));
  }
  return runLogPath(runsDir, runId);
}

/** Return the CLI's runs folder, `~/.yian/runs`, with `HOME` from `env` as `defaultRunLogPath` reads it. */
export function defaultRunsDir(env: Env): string {
  return join(homeDir(env), ".yian", "runs");
}

/**
 * @internal Return the distinct provider and connection of every agent in `flow`, as a fresh run
 * would bind them.
 *
 * Snapshots the provider and model defaults and the connections once, resolves the `llm_config`
 * cascade as a fresh run would (`cliCfg` its outermost gap-fill layer, values read from `inputs`)
 * on a throwaway copy of the compiled flow, and binds each agent's connection as a fresh run would.
 * An agent whose config resolves only when it runs counts when its provider is already known, an
 * Azure one with the `base_url` its layers set; otherwise its key is checked at its model call.
 *
 * @param cliCfg The `--provider`/`--model` layer, possibly empty.
 * @param inputs The run's supplied inputs, before coercion; absent supplies none.
 * @returns The distinct `[provider, connection]` pairs in first-seen order, the connection `null`
 *   for a provider without one (`ollama`).
 * @throws {RangeError} If no layer gives an agent a provider and model, a supplied input can't be
 *   coerced, an input or a value the `llm_config` reads is invalid, or the saved logins or the
 *   default-provider environment are invalid.
 * @throws {TypeError} As `hostInputs` and `coerceInputs` do.
 */
export function agentConnections(
  flow: ComposedFlow,
  cliCfg: Readonly<Record<string, string>>,
  { inputs = {}, env }: { inputs?: Readonly<Record<string, unknown>>; env: Env },
): [string, Connection | null][] {
  const probe = copyGraph(flow.compiled);
  const snapshot = connectionSnapshot({ env });
  // Coerced as `runFlow` coerces, so an input selects the provider the run will use.
  const coerced = coerceInputs(flow.input, hostInputs(flow.input, inputs));
  const runLlm = runStartLlm(probe, coerced, { ...cliCfg }, snapshot);
  // A call-time agent whose provider no value can change needs its key as surely as a static
  // agent; finding out at its model call would waste the nodes before it.
  const known = knownCallTimeProviders(probe, runLlm.callTime, snapshot.defaults);
  const baseUrls = knownCallTimeBaseUrls(probe, runLlm.callTime);
  const effective: Record<string, Record<string, unknown>> = { ...runLlm.effective };
  for (const [path, provider] of known) {
    if (!provider) continue;
    effective[path] = { provider };
    // A saved Azure key covers only its own resource, so the endpoint picks the key.
    const baseUrl = baseUrls.get(path);
    if (provider === "azure" && baseUrl !== undefined) effective[path]["base_url"] = baseUrl;
  }
  const seen: [string, Connection | null][] = [];
  for (const config of Object.values(snapshot.bind(effective))) {
    const connection = (config["_connection"] as Connection | undefined) ?? null;
    const pair: [string, Connection | null] = [config["provider"] as string, connection];
    if (!seen.some((other) => isDeepStrictEqual(other, pair))) seen.push(pair);
  }
  return seen;
}

/**
 * @internal Check every key `flow`'s agents will need before the run starts, prompting at
 * `context.terminal` if one is missing.
 *
 * Each distinct agent connection (`agentConnections`) is checked once: a saved login resolves its
 * stored credential without a prompt; any other agent needs its provider's key variable, through
 * `ensureEnvKey`, which skips keyless and unknown providers and an unset optional key. An Azure
 * agent whose `base_url` names another resource than the saved login needs `AZURE_OPENAI_API_KEY`.
 * A prompted key is `set` in `context.env`.
 *
 * @param cliCfg The `--provider`/`--model` layer, possibly empty.
 * @param supplied The run's supplied inputs, which `llm_config` values may read to select a
 *   provider.
 * @throws {MissingKeyError} As `ensureEnvKey` does, for a required key that is missing.
 * @throws {AuthError} If a saved login can't be resolved.
 * @throws {RangeError} As `agentConnections` and `connectionCredentials` do.
 * @throws {TypeError} As `agentConnections` does, for inputs that can't be coerced.
 * @throws {Error} A system error when a saved login can't be read.
 */
export async function ensureProviderKeys(
  flow: ComposedFlow,
  cliCfg: Readonly<Record<string, string>>,
  supplied: Readonly<Record<string, unknown>>,
  context: PromptContext,
): Promise<void> {
  const env = context.env.read;
  for (const [provider, connection] of agentConnections(flow, cliCfg, { inputs: supplied, env })) {
    if (connection !== null && connection.source === "store") {
      await connectionCredentials(connection, provider, { env });
    } else {
      await ensureEnvKey(provider, context);
    }
  }
}
