/**
 * Closed run-record vocabulary and canonical JSON codecs.
 *
 * The engine and the host deliveries build these durable records, and each
 * one reaches a log through `RunLog.append`. Records contain only transition data; their enclosing
 * `RecordEnvelope` owns run identity, schema version, sequence and the time the log appended the
 * record. This module deliberately knows nothing about the scheduler or
 * reducer, so the same validated carriers can back memory and JSONL logs without creating an
 * authority cycle.
 *
 * Knows about: diagnostics, memory/base (`Author`), nodes/base, nodes/contracts, platform,
 * tools/background (`RecordedBackground` and its seconds check), typesys.
 */

import fs from "node:fs";
import os from "node:os";
import { dirname } from "node:path";

import { compareCodeUnits, Failure, OriginRef, reprText } from "../diagnostics.ts";
import { AUTHOR_KINDS, type Author, isAuthorKind } from "../memory/base.ts";
import { retainFailure } from "../nodes/base.ts";
import { type FileLock, FileLockError, isLocked, lockFile, syncFolder, VERSION } from "../platform.ts";
import { checkSeconds, type RecordedBackground } from "../tools/background.ts";
import { isExactly } from "../nodes/contracts.ts";
import { YianRangeError, YianTypeError } from "../typesys/errors.ts";
import {
  freezeIfCanonical,
  freezeParsed,
  JSONDecodeError,
  type JsonObject,
  type JsonValue,
  logJson,
  parseJson,
} from "../typesys/json.ts";
import {
  buildValue,
  buildValueAs,
  type Type,
  TypedValue,
  ValueKind,
} from "../typesys/index.ts";
import { formatRecordTime as recordTimeText, RECORD_TIME } from "../typesys/temporal.ts";
import { isList, isRecord, jsonPart, requireFields, valueRepr, writeAsText } from "../typesys/values.ts";

/** The only run-record schema that this version writes and reads. */
export const SCHEMA_VERSION = 42;

/** Older TS schemas, which this version names instead of reporting as unknown. */
const RETIRED_SCHEMAS: ReadonlySet<number> = new Set([
  10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34,
  35, 36, 37, 38, 39, 40, 41,
]);

/** A typed value's wire object `{kind, value}`. */
type TypedWire = ReturnType<TypedValue["toWire"]>;

/**
 * Canonicalize a node value through its durable typed JSON representation.
 *
 * `value` is a live node output, or an existing `TypedValue`. `declared` is the target output
 * type (checked with `buildValueAs`), or `null` to infer the natural storage type
 * (`buildValue`).
 *
 * Returns the canonical typed wire object (a fresh JSON copy, keys in code-unit order, each
 * `FileRef` as its mapping) and the value decoded from an independent copy of that exact
 * object.
 *
 * @throws TypeCheckError at the rejected value's path when the value doesn't satisfy
 *   `declared`, or isn't made of JSON values and `FileRef`s (NaN, text holding a lone surrogate,
 *   a container inside itself, a `Date`, a `Set`, ...).
 */
export function canonicalTyped(value: unknown, declared: ValueKind | Type | null): [TypedWire, TypedValue] {
  const typed = declared === null ? buildValue(value) : buildValueAs(declared, value);
  const text = logJson(typed.toWire());
  return [parseJson(text, "codec") as TypedWire, TypedValue.fromWire(parseJson(text, "codec"))];
}

/**
 * Canonicalize a seed value (builder input or invocation data) as JSON.
 *
 * Returns independent, mutable canonical JSON copies, the wire and the decoded value, keys in
 * code-unit order; each `FileRef` becomes its mapping and `±Infinity` stays a float. Live
 * expansion building must consume the decoded second value.
 *
 * @throws TypeCheckError at the rejected value's path when the value isn't a JSON value (see
 *   `jsonPart`): NaN, text holding a lone surrogate, a container inside itself, a `Date`, ...
 */
export function canonicalSeed(value: unknown): [JsonValue, JsonValue] {
  const text = logJson(jsonPart(value, [], "mapping"));
  return [parseJson(text, "codec"), parseJson(text, "codec")];
}

/**
 * Return a fresh canonical copy of `value`, keys in code-unit order, as the run log reads it back.
 *
 * @throws TypeError when `value` isn't canonical JSON (the writer's error).
 */
function canonicalCopy(value: unknown): JsonValue {
  return parseJson(logJson(value), "codec");
}

/**
 * The typed wires and steps a record decoder built from a line it just parsed: fresh trees no one
 * else holds, which a record may freeze and keep in place of a canonical copy.
 */
const FRESH = new WeakSet<object>();

/**
 * Freeze `value` in place and return it when a decoder just parsed it (`FRESH`) and its objects
 * hold their keys in code-unit order, as a canonical copy would; else return `null`.
 */
function freshCanonical<T extends JsonObject>(value: T): T | null {
  return FRESH.has(value) && freezeIfCanonical(value) ? value : null;
}

/**
 * Why a run stopped before it finished: `signal` when the host's abort signal fired (the CLI's
 * SIGINT, SIGTERM and SIGHUP included), `callback` when a host callback threw or rejected.
 */
export const RUN_STOP_REASONS = Object.freeze(["signal", "callback"] as const);

/** One of `RUN_STOP_REASONS`. */
export type RunStopReason = (typeof RUN_STOP_REASONS)[number];

/**
 * One file a load read, a flow or a text file one includes: its text, and where each `uses:` ref
 * and `!include` path written in it resolved. A type, not an interface, so it is a `JsonObject` as
 * recorded.
 */
export type FlowSourceFile = {
  readonly text: string;
  /**
   * Each `uses:` ref (its path, with `@<version>` when pinned), each `!include` path (as
   * `include:<path>`) and a filling's `template:` ref (as `template:<ref>`), mapped to the key of
   * its file.
   */
  readonly refs: Readonly<Record<string, string>>;
};

/**
 * The flow files a loaded flow was compiled from, as `ComposedFlow.source` holds them and
 * `RunStarted.flow` records them; frozen. Each file is keyed by its real path relative to `dir`
 * (`..` for a file outside it); a file is labelled with its key's file name, and its CODE
 * references resolve in its key's folder. Two different files claiming one path (texts a host
 * resolver gave) get keys of their own, `<key>~1`, ... A load from the source follows `refs`
 * and reads no flow file, and no file a flow includes, from disk.
 */
export interface FlowSource {
  /**
   * The root file's key in `files`: the file name of the label it was loaded under, or `<flow>`
   * when that label has none (`""`, `.`, `..`, `/`). When a host filled the flow, the root is the
   * host layer, `<fill>`, whose `template:` ref names the file the host gave.
   */
  readonly root: string;
  /** The real path of the folder the root was loaded from. */
  readonly dir: string;
  /**
   * The real path of the folder every CODE reference's file had to resolve inside (the load's
   * `codeRoot`), which a load from the source holds them to again; `null` for none.
   */
  readonly codeRoot: string | null;
  /** Each flow file the load read, and each file one included, by key. */
  readonly files: Readonly<Record<string, FlowSourceFile>>;
}

/**
 * A tool an AGENT of the run grants, or a tool of a group or tool module one grants, as the model
 * is told about it. The run keys a host tool by its record name: a top-level tool's name, or
 * `<group>_<tool>` under the first group holding it; and lists a module's tools under the module's
 * key, each by its export name. A type, not an interface, so it is a `JsonObject` as recorded.
 */
export type RecordedTool = {
  /** The tool's own name. */
  readonly name: string;
  /** The tool's description. */
  readonly description: string;
  /** The tool's parameters, a JSON Schema object. */
  readonly parameters: Readonly<JsonObject>;
  /** Whether a resume sends a call to the tool that a crash or a stop cut off again. */
  readonly resumable: boolean;
  /** How the tool's calls may run in the background, resolved; `null` for a tool that declares none. */
  readonly background: RecordedBackground | null;
};

/** A skill an AGENT of the run grants. A type, not an interface, so it is a `JsonObject` as recorded. */
export type RecordedSkill = {
  /** When to use the skill. */
  readonly description: string;
  /** The `SKILL.md` body after the frontmatter. */
  readonly instructions: string;
};

/** The fields of a `RunStartedRecord`. */
export interface RunStartedFields {
  /** The authored flow's SHA-256 identity, 64 lowercase hex digits. */
  flowFingerprint: string;
  /** The per-run wiring override of the synthesized START node. */
  startWiringOverride: Readonly<Record<string, unknown>>;
  /** The complete resolved agent configuration, keyed by stable static node path. */
  effectiveLlmByStaticPath: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  /** The initial dispatcher worker count; zero selects serial execution. */
  numWorkers: number;
  /** The `yian.defaults` values that differ from the built-in ones, by entry name; defaults to `{}`. */
  defaults?: Readonly<Record<string, bigint>>;
  /**
   * The agents whose configuration resolves only when they run, `{selection, agents}`: `agents`
   * maps each one's static path to its base layer, and `selection` holds the connection selection
   * they bind from. `null` (the default) when the run has no such agent.
   */
  callTimeLlm?: Readonly<Record<string, unknown>> | null;
  /** The flow files the run compiled; `null` (the default) for a flow built in code. */
  flow?: FlowSource | null;
  /** Each skill an AGENT grants, by name; defaults to `{}`. */
  skills?: Readonly<Record<string, RecordedSkill>>;
  /**
   * Each tool an AGENT grants and each tool of a group one reaches, by record name; defaults to
   * `{}`.
   */
  tools?: Readonly<Record<string, RecordedTool>>;
  /**
   * Each tool group an AGENT reaches, by name: its tools' record names in group order; defaults
   * to `{}`.
   */
  toolGroups?: Readonly<Record<string, readonly string[]>>;
  /**
   * The tools of each tool module an AGENT grants, by module key, in export-name order: every tool
   * of a module an alias grants whole, else the exports one-export aliases name; defaults to `{}`.
   */
  toolModules?: Readonly<Record<string, readonly RecordedTool[]>>;
  /** The yian version that started the run; defaults to this one's `VERSION`. */
  yianVersion?: string;
  /** Whether a host checks each agent tool call before it runs (`beforeToolCall`); defaults to `false`. */
  gated?: boolean;
}

/**
 * Initialize a run from its resolved configuration. Frozen. The run's inputs and system values
 * follow it as `PoolCommitRecord`s.
 */
export class RunStartedRecord {
  /** The authored flow's SHA-256 identity, 64 lowercase hex digits. */
  readonly flowFingerprint: string;
  /** The deep-frozen canonical START wiring override; a `FileRef` is held as its mapping. */
  readonly startWiringOverride: Readonly<JsonObject>;
  /** The deep-frozen canonical agent configuration by static path; a `FileRef` is held as its mapping. */
  readonly effectiveLlmByStaticPath: Readonly<Record<string, Readonly<JsonObject>>>;
  /** The initial dispatcher worker count; zero selects serial execution. */
  readonly numWorkers: number;
  /** The non-built-in `yian.defaults` values by entry name; empty means all built-in values. */
  readonly defaults: Readonly<Record<string, bigint>>;
  /** The deep-frozen canonical call-time agents `{selection, agents}`, or `null` when there are none. */
  readonly callTimeLlm: Readonly<JsonObject> | null;
  /** The deep-frozen flow files the run compiled, or `null` for a flow built in code. */
  readonly flow: FlowSource | null;
  /** The deep-frozen skills the AGENTs grant, by name. */
  readonly skills: Readonly<Record<string, RecordedSkill>>;
  /** The deep-frozen tools the AGENTs grant or reach through a group, by record name. */
  readonly tools: Readonly<Record<string, RecordedTool>>;
  /**
   * The frozen tool groups the AGENTs reach, by name: each group's tools' record names, in group
   * order.
   */
  readonly toolGroups: Readonly<Record<string, readonly string[]>>;
  /** The deep-frozen tools of the tool modules the AGENTs grant, by module key, in export-name order. */
  readonly toolModules: Readonly<Record<string, readonly RecordedTool[]>>;
  /** The yian version that started the run. */
  readonly yianVersion: string;
  /** Whether a host checks each agent tool call before it runs; a resume of a gated run needs one too. */
  readonly gated: boolean;

  /**
   * JSON fields keep `±Infinity` and read `-0` back as `0`.
   *
   * @throws TypeError when the fingerprint isn't a string, the wiring override, the agent
   *   configuration or one agent's configuration isn't a JSON object, `numWorkers` isn't a safe
   *   integer, `defaults` isn't a plain object of `bigint`s, `callTimeLlm` or one of its parts
   *   isn't a plain object, a part of `flow`, `skills`, `tools`, `toolModules` or `yianVersion` has
   *   the wrong type, or `gated` isn't a boolean.
   * @throws RangeError when the fingerprint isn't 64 lowercase hex digits, `numWorkers` is
   *   negative, a defaults name is empty, `callTimeLlm` has
   *   missing or extra fields, no agent, an empty agent path or a non-JSON value, `flow.files`
   *   lacks `flow.root` or a file its refs name, a name, the flow's root or folder or the version
   *   is empty, a tool's parameters aren't JSON, a tool group names a tool `tools` lacks, a tool
   *   module lists a tool twice.
   * @throws TypeCheckError at the bad part's path when the wiring override or the agent
   *   configuration holds NaN or another non-JSON value (see `jsonPart`).
   */
  constructor(fields: RunStartedFields) {
    const {
      defaults = {},
      callTimeLlm = null,
      flow = null,
      skills = {},
      tools = {},
      toolGroups = {},
      toolModules = {},
      yianVersion = VERSION,
      gated = false,
    } = fields;
    this.flowFingerprint = requireSha256(fields.flowFingerprint, "flow_fingerprint");
    const wiring = canonicalCopy(jsonPart(fields.startWiringOverride, [], "mapping"));
    if (!isRecord(wiring)) throw new YianTypeError("start_wiring_override must be a mapping");
    this.startWiringOverride = freezeParsed(wiring);
    const llm = canonicalCopy(jsonPart(fields.effectiveLlmByStaticPath, [], "mapping"));
    if (!isRecord(llm)) throw new YianTypeError("effective_llm_by_static_path must be a mapping");
    for (const [path, config] of Object.entries(llm)) {
      if (!isRecord(config)) {
        throw new YianTypeError(`effective_llm_by_static_path value for ${reprText(path)} must be a mapping`);
      }
    }
    this.effectiveLlmByStaticPath = freezeParsed(llm) as Readonly<Record<string, Readonly<JsonObject>>>;
    this.numWorkers = validatedCount(fields.numWorkers, "num_workers");
    this.defaults = validatedDefaults(defaults);
    this.callTimeLlm = callTimeLlm === null ? null : validatedCallTimeLlm(callTimeLlm);
    this.flow = flow === null ? null : validatedFlowSource(flow);
    this.skills = validatedEntries(skills, "skills", (skill, label) => ({
      description: requireText(skill["description"], `${label} description`),
      instructions: requireText(skill["instructions"], `${label} instructions`),
    }));
    this.tools = validatedEntries(tools, "tools", validatedTool);
    this.toolGroups = validatedToolGroups(toolGroups, this.tools);
    this.toolModules = validatedToolModules(toolModules);
    this.yianVersion = requireName(yianVersion, "RunStarted yian_version");
    this.gated = wireBool(gated, "RunStarted gated");
    Object.freeze(this);
  }
}

/**
 * Return `value` when it is a string.
 *
 * @throws TypeError otherwise.
 */
function requireText(value: unknown, label: string): string {
  if (typeof value !== "string") throw new YianTypeError(`${label} must be a string`);
  return value;
}

/**
 * Return `value` when it is a non-empty string.
 *
 * @throws TypeError when it isn't a string.
 * @throws RangeError when it is empty.
 */
function requireName(value: unknown, label: string): string {
  if (typeof value !== "string") throw new YianTypeError(`${label} must be a non-empty string`);
  if (value === "") throw new YianRangeError(`${label} must be a non-empty string`);
  return value;
}

/**
 * Return a frozen copy of who made a host call: its `kind` and `name`, and `run` and `node` when
 * set; `null` for `null` or `undefined`. Other fields are left out. `label` names it in errors.
 * Stricter than a memory change's author (`checkAuthor`), which may hold empty texts: a record
 * names who made the call, so each text it keeps is non-empty.
 *
 * @throws TypeError when it isn't an object, its kind isn't one of `AUTHOR_KINDS`, or a field
 *   isn't a string.
 * @throws RangeError when a field is empty.
 */
export function validatedBy(by: unknown, label: string): Author | null {
  if (by === null || by === undefined) return null;
  if (!isRecord(by)) throw new YianTypeError(`${label} must be {kind, name, run?, node?} or null`);
  const { kind, name, run, node } = by;
  if (!isAuthorKind(kind)) throw new YianTypeError(`${label} kind must be one of ${AUTHOR_KINDS.join(", ")}`);
  const copy: Author = { kind, name: requireName(name, `${label} name`) };
  if (run !== undefined) copy.run = requireName(run, `${label} run`);
  if (node !== undefined) copy.node = requireName(node, `${label} node`);
  return Object.freeze(copy);
}

/**
 * Return a frozen copy of `RunStarted.tool_groups`: each group's tools' record names as a frozen
 * array.
 *
 * @throws TypeError when `groups` isn't a plain object or a group isn't an array of strings.
 * @throws RangeError when a group or tool name is empty, or a group names a tool `tools` lacks.
 */
function validatedToolGroups(
  groups: unknown,
  tools: Readonly<Record<string, RecordedTool>>,
): Readonly<Record<string, readonly string[]>> {
  if (!isRecord(groups)) throw new YianTypeError("RunStarted tool_groups must be an object");
  const entries = Object.entries(groups).map(([name, members]): [string, readonly string[]] => {
    const label = `RunStarted tool_groups[${reprText(name)}]`;
    if (!name) throw new YianRangeError("RunStarted tool_groups names must be non-empty strings");
    if (!Array.isArray(members)) throw new YianTypeError(`${label} must be an array of tool names`);
    const names = members.map((member, index) => requireName(member, `${label}[${index}]`));
    for (const member of names) {
      if (!Object.hasOwn(tools, member)) throw new YianRangeError(`${label} names ${reprText(member)}, which tools doesn't hold`);
    }
    return [name, Object.freeze(names)];
  });
  // `Object.fromEntries` defines own data properties, so a `__proto__` name stays a key.
  return Object.freeze(Object.fromEntries(entries));
}

/**
 * Return a copy of a recorded tool, its parameters and background deep-frozen; `label` names it in
 * errors.
 *
 * @throws TypeError when a field has the wrong type.
 * @throws RangeError when the name is empty, the parameters aren't JSON, or the background is
 *   out of range (`validatedBackground`).
 */
function validatedTool(tool: Readonly<Record<string, unknown>>, label: string): RecordedTool {
  if (!isRecord(tool["parameters"])) throw new YianTypeError(`${label} parameters must be an object`);
  return {
    name: requireName(tool["name"], `${label} name`),
    description: requireText(tool["description"], `${label} description`),
    parameters: freezeParsed(canonicalCopy(jsonPart(tool["parameters"], [], "refuse")) as JsonObject),
    resumable: wireBool(tool["resumable"], `${label} resumable`),
    background: validatedBackground(tool["background"], `${label} background`),
  };
}

/**
 * Return a frozen copy of a recorded tool's background, or `null` for none.
 *
 * @throws TypeError when it is neither `null` nor an object, or a field has the wrong type.
 * @throws RangeError for its missing or extra fields, a negative wait, a non-positive `max_wait_s`
 *   or `time_limit_s`, or a `wait_s` over `max_wait_s`.
 */
function validatedBackground(value: unknown, label: string): RecordedBackground | null {
  if (value === null) return null;
  if (!isRecord(value)) throw new YianTypeError(`${label} must be null or an object`);
  requireFields(value, RECORDED_BACKGROUND_FIELDS, label);
  const seconds = (field: string, positive: boolean) => checkSeconds(value[field], `${label} ${field}`, positive);
  const wait = seconds("wait_s", false);
  const maxWait = seconds("max_wait_s", true);
  if (wait > maxWait) throw new YianRangeError(`${label} wait_s ${wait} is over max_wait_s ${maxWait}`);
  return Object.freeze({
    wait_s: wait,
    max_wait_s: maxWait,
    time_limit_s: value["time_limit_s"] === null ? null : seconds("time_limit_s", true),
    label: wireNullableText(value["label"], `${label} label`),
    on_yield: wireBool(value["on_yield"], `${label} on_yield`),
  });
}

/**
 * Return a frozen copy of `RunStarted.tool_modules`: each module's tools as a frozen list of frozen
 * tools, by module key.
 *
 * @throws TypeError when `modules` isn't a plain object, a module's tools aren't an array, or a
 *   tool has the wrong type.
 * @throws RangeError when a key or tool name is empty, a module lists a tool twice, or a tool's
 *   parameters aren't JSON.
 */
function validatedToolModules(modules: unknown): Readonly<Record<string, readonly RecordedTool[]>> {
  if (!isRecord(modules)) throw new YianTypeError("RunStarted tool_modules must be an object");
  const entries = Object.entries(modules).map(([key, tools]): [string, readonly RecordedTool[]] => {
    const label = `RunStarted tool_modules[${reprText(key)}]`;
    if (!key) throw new YianRangeError("RunStarted tool_modules keys must be non-empty strings");
    if (!Array.isArray(tools)) throw new YianTypeError(`${label} must be an array of tools`);
    const names = new Set<string>();
    const copies = tools.map((tool: unknown, index) => {
      if (!isRecord(tool)) throw new YianTypeError(`${label}[${index}] must be an object`);
      const copy = Object.freeze(validatedTool(tool, `${label}[${index}]`));
      if (names.has(copy.name)) throw new YianRangeError(`${label} lists ${reprText(copy.name)} twice`);
      names.add(copy.name);
      return copy;
    });
    return [key, Object.freeze(copies)];
  });
  // `Object.fromEntries` defines own data properties, so a `__proto__` key stays a key.
  return Object.freeze(Object.fromEntries(entries));
}

/**
 * Return a frozen copy of a `RunStarted.flow` value.
 *
 * @throws TypeError when a part has the wrong type.
 * @throws RangeError when the root, folder or code root is empty, or `files` doesn't hold the root
 *   or a file a ref names.
 */
function validatedFlowSource(flow: FlowSource): FlowSource {
  if (!isRecord(flow)) throw new YianTypeError("RunStarted flow must be an object or null");
  const root = requireName(flow.root, "RunStarted flow root");
  const dir = requireName(flow.dir, "RunStarted flow dir");
  const codeRoot = flow.codeRoot === null ? null : requireName(flow.codeRoot, "RunStarted flow codeRoot");
  const files = validatedEntries(flow.files, "flow files", (file, label) => {
    const refs = file["refs"];
    if (!isRecord(refs)) throw new YianTypeError(`${label} refs must be an object`);
    for (const [path, target] of Object.entries(refs)) {
      const key = requireText(target, `${label} refs[${reprText(path)}]`);
      if (!Object.hasOwn(flow.files, key)) {
        throw new YianRangeError(`${label} refs[${reprText(path)}] names no recorded file: ${reprText(key)}`);
      }
    }
    const text = requireText(file["text"], `${label} text`);
    return { text, refs: freezeParsed(canonicalCopy(refs)) as Record<string, string> };
  });
  if (!Object.hasOwn(files, root)) throw new YianRangeError(`RunStarted flow files must hold the root ${reprText(root)}`);
  return Object.freeze({ root, dir, codeRoot, files });
}

/**
 * Return a frozen copy of a by-name record, each entry checked and copied by `entry`.
 *
 * @throws TypeError when `value` or an entry isn't a plain object, besides `entry`'s errors.
 * @throws RangeError when a name is empty.
 */
function validatedEntries<T>(
  value: unknown,
  field: string,
  entry: (item: Readonly<Record<string, unknown>>, label: string) => T,
): Readonly<Record<string, T>> {
  if (!isRecord(value)) throw new YianTypeError(`RunStarted ${field} must be an object`);
  const entries = Object.entries(value).map(([name, item]): [string, T] => {
    const label = `RunStarted ${field}[${reprText(name)}]`;
    if (!name) throw new YianRangeError(`RunStarted ${field} names must be non-empty strings`);
    if (!isRecord(item)) throw new YianTypeError(`${label} must be an object`);
    return [name, Object.freeze(entry(item, label))];
  });
  // `Object.fromEntries` defines own data properties, so a `__proto__` name stays a key.
  return Object.freeze(Object.fromEntries(entries));
}

/**
 * Return a deep-frozen canonical copy of a `RunStarted.callTimeLlm` value after checking its
 * shape: `{selection: {...}, agents: {path: {...}, ...}}` with at least one agent. The contents
 * are checked when the run applies them.
 *
 * @throws TypeError when the value or one of its parts isn't a plain object.
 * @throws RangeError when a field is missing or extra, `agents` is empty or has an empty path,
 *   or a value isn't JSON (NaN, a `FileRef`, ...).
 */
function validatedCallTimeLlm(value: unknown): Readonly<JsonObject> {
  if (!isRecord(value)) throw new YianTypeError("RunStarted call_time_llm must be a dict");
  const keys = Object.keys(value);
  if (keys.length !== 2 || !Object.hasOwn(value, "selection") || !Object.hasOwn(value, "agents")) {
    throw new YianRangeError("RunStarted call_time_llm must have exactly selection and agents");
  }
  if (!isRecord(value["selection"])) throw new YianTypeError("RunStarted call_time_llm selection must be a dict");
  const agents = value["agents"];
  if (!isRecord(agents)) throw new YianTypeError("RunStarted call_time_llm agents must be a dict");
  if (Object.keys(agents).length === 0) throw new YianRangeError("RunStarted call_time_llm agents must not be empty");
  for (const [path, base] of Object.entries(agents)) {
    if (!path) throw new YianRangeError("RunStarted call_time_llm agent paths must be non-empty strings");
    if (!isRecord(base)) throw new YianTypeError(`RunStarted call_time_llm base for ${reprText(path)} must be a dict`);
  }
  let copy: JsonObject;
  try {
    copy = canonicalCopy(jsonPart(value, [], "refuse")) as JsonObject;
  } catch (error) {
    throw new YianRangeError(`RunStarted call_time_llm: ${(error as Error).message}`, { cause: error });
  }
  return freezeParsed(copy);
}

/**
 * Return a frozen copy of recorded defaults: non-empty entry names mapped to `bigint`s.
 *
 * @throws TypeError when `recorded` isn't a plain object or a value isn't a `bigint`.
 * @throws RangeError when a name is empty.
 */
function validatedDefaults(recorded: unknown): Readonly<Record<string, bigint>> {
  if (!isRecord(recorded)) throw new YianTypeError("RunStarted defaults must be a mapping");
  const entries = Object.entries(recorded);
  for (const [name, value] of entries) {
    if (!name) throw new YianRangeError("RunStarted defaults names must be non-empty strings");
    if (typeof value !== "bigint") {
      throw new YianTypeError(`RunStarted defaults value for ${reprText(name)} must be an int`);
    }
  }
  // `Object.fromEntries` defines own data properties, so a `__proto__` name stays a key.
  return Object.freeze(Object.fromEntries(entries) as Record<string, bigint>);
}

/**
 * Start a recovery segment with ordered unfinished work and a worker count, closing the open calls
 * of the nodes it retries, and saying whether its host checks agent tool calls. Frozen.
 */
export class RunResumedRecord {
  /** Unfinished node ids to retry, in order; unique and non-empty. */
  readonly retryNodeIds: readonly string[];
  /** The worker count of the recovery segment. */
  readonly numWorkers: number;
  /** The open calls of retried nodes this resume closes, in order; unique and non-empty, possibly none. */
  readonly closedCalls: readonly string[];
  /**
   * Whether the segment's host checks each agent tool call before it runs. Once one segment of a
   * run is gated, every later one is.
   */
  readonly gated: boolean;

  /**
   * @param options.gated Whether the segment's host checks each agent tool call (default `false`).
   * @throws RangeError when `retryNodeIds` or `closedCalls` isn't an array of unique non-empty
   *   strings, or `numWorkers` is negative.
   * @throws TypeError when `numWorkers` isn't a safe integer, or `gated` isn't a boolean.
   */
  constructor(
    retryNodeIds: readonly string[],
    numWorkers: number,
    closedCalls: readonly string[] = [],
    options: { gated?: boolean } = {},
  ) {
    this.retryNodeIds = validatedIdArray(retryNodeIds, "retry_node_ids");
    this.numWorkers = validatedCount(numWorkers, "num_workers");
    this.closedCalls = validatedIdArray(closedCalls, "closed_calls");
    this.gated = wireBool(options.gated ?? false, "RunResumed gated");
    Object.freeze(this);
  }
}

/** Record that the host stopped the run while nodes were in flight. Not terminal. Frozen. */
export class RunStoppedRecord {
  /** Why the run stopped. */
  readonly reason: RunStopReason;
  /** The reason's text, such as the callback's error message; any string, a lone surrogate replaced with U+FFFD. */
  readonly message: string;
  /** The in-flight node ids in dispatcher order; unique and non-empty, possibly none. */
  readonly nodeIds: readonly string[];

  /**
   * @throws TypeError when `reason` or `message` isn't a string.
   * @throws RangeError for an unknown reason, or node ids that aren't an array of unique
   *   non-empty strings.
   */
  constructor(reason: RunStopReason, message: string, nodeIds: readonly string[]) {
    if (typeof reason !== "string") throw new YianTypeError("reason must be a string");
    if (!(RUN_STOP_REASONS as readonly string[]).includes(reason)) {
      throw new YianRangeError(`reason must be one of ${writeAsText([...RUN_STOP_REASONS])}, got ${reprText(reason)}`);
    }
    if (typeof message !== "string") throw new YianTypeError("message must be a string");
    this.reason = reason;
    // The text often comes from a host's error, which may hold a lone surrogate the log can't write.
    this.message = message.toWellFormed();
    this.nodeIds = validatedIdArray(nodeIds, "node_ids");
    Object.freeze(this);
  }
}

/** The tools a wait entry can register. */
const WAIT_TOOLS: readonly string[] = Object.freeze(["take", "sleep"]);

/** The take modes a wait entry can hold. */
const TAKE_MODES: readonly string[] = Object.freeze(["one", "all"]);

/** The inbox a take reads, or the inboxes a `from:` list names, in its order. */
export type TakeInbox = string | readonly string[];

/** Return the inboxes `inbox` names: the one, or each one of its list, in order. */
export function takeInboxes(inbox: TakeInbox): readonly string[] {
  return typeof inbox === "string" ? [inbox] : inbox;
}

/**
 * Return a take's inbox: a non-empty string, or a frozen copy of a non-empty list of unique ones.
 *
 * @throws TypeError when it is neither a string nor a list.
 * @throws RangeError when it is empty, or a list holds an empty, repeated or non-string name.
 */
function validatedTakeInbox(value: unknown, label: string): TakeInbox {
  if (!isList(value)) return requireName(value, label);
  if (value.length === 0) throw new YianRangeError(`${label} must list at least one inbox`);
  return validatedIdArray(value, label);
}

/** One take or sleep call a `node_waiting` registers. Frozen. */
export interface WaitEntry {
  /** The node's TOOL call id; one of the record's `callIds`. */
  readonly callId: string;
  /** The waiting tool. */
  readonly tool: "take" | "sleep";
  /** The inbox a take reads, or the list its `from:` names; `null` for a sleep. */
  readonly inbox: TakeInbox | null;
  /** A take's mode; `null` for a sleep. */
  readonly mode: "one" | "all" | null;
  /** When the call times out, as a record time; required for a sleep, optional for a take. */
  readonly deadline: string | null;
}

/**
 * Return a frozen copy of a wait entry holding exactly its five fields.
 *
 * @throws TypeError when `entry` isn't an object, or a field has the wrong type.
 * @throws RangeError when the call id or inbox is empty, the tool or mode is unknown, the fields
 *   don't fit the tool, or the deadline isn't a record time.
 */
function validatedWaitEntry(entry: unknown): WaitEntry {
  if (!isRecord(entry)) throw new YianTypeError("wait entry must be an object");
  const callId = requireName(entry["callId"], "wait entry call_id");
  const { tool, inbox, mode, deadline } = entry;
  if (typeof tool !== "string" || !WAIT_TOOLS.includes(tool)) throw new YianRangeError("wait entry tool must be take or sleep");
  let take: TakeInbox | null = null;
  if (tool === "take") {
    if (inbox == null || mode == null) throw new YianRangeError("a take wait entry needs inbox and mode");
    take = validatedTakeInbox(inbox, "wait entry inbox");
    if (typeof mode !== "string" || !TAKE_MODES.includes(mode)) throw new YianRangeError("wait entry mode must be one or all");
  } else {
    if (inbox != null || mode != null) throw new YianRangeError("a sleep wait entry takes no inbox or mode");
    if (deadline == null) throw new YianRangeError("a sleep wait entry needs a deadline");
  }
  return Object.freeze({
    callId,
    tool: tool as WaitEntry["tool"],
    inbox: take,
    mode: (mode ?? null) as WaitEntry["mode"],
    deadline: deadline == null ? null : requireRecordTime(deadline, "wait entry deadline"),
  });
}

/**
 * Move an in-flight node to the waiting set, registering the calls it waits on. Frozen.
 *
 * `callIds` names every call the node waits on: host calls registered by their `pending` steps,
 * and the take or sleep call `waits` registers.
 */
export class NodeWaitingRecord {
  /** The waiting node's non-empty id. */
  readonly nodeId: string;
  /** The call ids the node waits on; unique, non-empty, at least one. */
  readonly callIds: readonly string[];
  /** The take or sleep call this record registers, if any: at most one entry. */
  readonly waits: readonly WaitEntry[];
  /**
   * The steer inbox the waiting node opened, which an interrupt of that inbox reaches while it
   * waits; `null` when it opened none.
   */
  readonly steerInbox: string | null;

  /**
   * @throws TypeError when an id isn't a string, or a wait entry isn't an object.
   * @throws RangeError when `callIds` is empty or isn't an array of unique non-empty strings,
   *   `waits` holds more than one entry, an entry's call isn't in `callIds`, an entry breaks the
   *   wait entry rules, or the node id or steer inbox is empty.
   */
  constructor(
    nodeId: string,
    callIds: readonly string[],
    options: { waits?: readonly WaitEntry[]; steerInbox?: string | null } = {},
  ) {
    this.nodeId = requireName(nodeId, "node_id");
    this.callIds = validatedIdArray(callIds, "call_ids");
    if (this.callIds.length === 0) throw new YianRangeError("call_ids must be non-empty");
    const waits = (options.waits ?? []).map(validatedWaitEntry);
    if (waits.length > 1) throw new YianRangeError("waits holds at most one entry");
    for (const entry of waits) {
      if (!this.callIds.includes(entry.callId)) {
        throw new YianRangeError(`wait entry call_id ${reprText(entry.callId)} is not in call_ids`);
      }
    }
    this.waits = Object.freeze(waits);
    this.steerInbox = options.steerInbox == null ? null : requireName(options.steerInbox, "steer_inbox");
    Object.freeze(this);
  }
}

/** Move a waiting node back in flight, naming the calls that timed out. Frozen. */
export class NodeWokenRecord {
  /** The woken node's non-empty id. */
  readonly nodeId: string;
  /** The ids of the node's calls that timed out; unique and non-empty, possibly none. */
  readonly timedOut: readonly string[];

  /**
   * @throws TypeError when `nodeId` isn't a string.
   * @throws RangeError when it is empty, or `timedOut` isn't an array of unique non-empty strings.
   */
  constructor(nodeId: string, timedOut: readonly string[] = []) {
    this.nodeId = requireName(nodeId, "node_id");
    this.timedOut = validatedIdArray(timedOut, "timed_out");
    Object.freeze(this);
  }
}

/** Record that the run holds no worker: every unsettled node waits. Not terminal. Frozen. */
export class RunWaitingRecord {
  /** The waiting node ids, in `node_waiting` order; unique, non-empty, at least one. */
  readonly nodeIds: readonly string[];

  /** @throws RangeError when `nodeIds` is empty or isn't an array of unique non-empty strings. */
  constructor(nodeIds: readonly string[]) {
    this.nodeIds = validatedIdArray(nodeIds, "node_ids");
    if (this.nodeIds.length === 0) throw new YianRangeError("node_ids must be non-empty");
    Object.freeze(this);
  }
}

/** Close an inbox: no later send is accepted, and takes on it see the close. Frozen. */
export class InboxClosedRecord {
  /** The closed inbox's non-empty name. */
  readonly inbox: string;
  /** Who closed it, as the host's call said (`validatedBy`); `null` when it said no one. */
  readonly by: Author | null;

  /**
   * @throws TypeError when `inbox` isn't a string, or `by` isn't an author or null.
   * @throws RangeError when `inbox` or a field of `by` is empty.
   */
  constructor(inbox: string, options: { by?: Author | null } = {}) {
    this.inbox = requireName(inbox, "inbox");
    this.by = validatedBy(options.by, "by");
    Object.freeze(this);
  }
}

/**
 * Withdraw unread sends from an inbox: they leave its queue, and a take they were assigned to that
 * hasn't woken waits again. Frozen.
 */
export class InboxWithdrawnRecord {
  /** The inbox the sends are withdrawn from; non-empty. */
  readonly inbox: string;
  /** The withdrawn sends' seqs; strictly increasing positive integers, at least one. */
  readonly events: readonly number[];
  /** Who withdrew them, as the host's call said (`validatedBy`); `null` when it said no one. */
  readonly by: Author | null;
  /**
   * Whether the host named the sends: then `events` holds those still unread. Otherwise it is every
   * unread send (with `by`, every one `by` sent).
   */
  readonly chosen: boolean;

  /**
   * @throws TypeError when `inbox` isn't a string, `by` isn't an author or null, or `chosen` isn't
   *   a boolean.
   * @throws RangeError when `inbox` or a field of `by` is empty, or `events` is empty or isn't a
   *   list of strictly increasing positive safe integers.
   */
  constructor(inbox: string, events: readonly number[], options: { by?: Author | null; chosen?: boolean } = {}) {
    this.inbox = requireName(inbox, "inbox");
    const seqs = validatedEventSeqs(events, "events");
    if (seqs.length === 0) throw new YianRangeError("events must be non-empty");
    this.events = Object.freeze(seqs);
    this.by = validatedBy(options.by, "by");
    const chosen = options.chosen ?? false;
    if (typeof chosen !== "boolean") throw new YianTypeError("chosen must be a boolean");
    this.chosen = chosen;
    Object.freeze(this);
  }
}

/**
 * Interrupt the agents reading an inbox as their steer inbox: each named node's open calls close
 * with reason `interrupted`, and it holds a pending interrupt until it honors it or settles. With
 * no node named, it records a Stop instead, which the first reader to open the inbox in the same
 * turn honors. With `cancelBackground` it also cancels the inbox's background calls. Frozen.
 */
export class InterruptedRecord {
  /** The steer inbox the interrupt arrived on; non-empty. */
  readonly inbox: string;
  /**
   * The interrupted node ids; unique non-empty strings; empty when no agent read the inbox as the
   * Stop was recorded.
   */
  readonly nodes: readonly string[];
  /**
   * Who made the Stop, as the host's call said (`validatedBy`); the record the run applies for a
   * remembered Stop copies that Stop's. `null` when it said no one.
   */
  readonly by: Author | null;
  /**
   * Whether it also cancels the inbox's background calls: those open settle `cancelled`, and those
   * its agents' replies were moving as it landed are cancelled at their yield.
   */
  readonly cancelBackground: boolean;
  /**
   * The named nodes, in their order, that were in flight bound to the inbox but hadn't opened it
   * yet: each takes the interrupt as it opens it, before it can start a call.
   */
  readonly unopened: readonly string[];

  /**
   * @throws TypeError when `inbox` isn't a string, `by` isn't an author or null, or
   *   `cancelBackground` isn't a boolean.
   * @throws RangeError when `inbox` or a field of `by` is empty, `nodes` or `unopened` isn't an
   *   array of unique non-empty strings, or `unopened` names a node `nodes` doesn't.
   */
  constructor(
    inbox: string,
    nodes: readonly string[],
    options: { by?: Author | null; cancelBackground?: boolean; unopened?: readonly string[] } = {},
  ) {
    this.inbox = requireName(inbox, "inbox");
    this.nodes = validatedIdArray(nodes, "nodes");
    this.by = validatedBy(options.by, "by");
    const cancelBackground = options.cancelBackground ?? false;
    if (typeof cancelBackground !== "boolean") throw new YianTypeError("cancelBackground must be a boolean");
    this.cancelBackground = cancelBackground;
    this.unopened = validatedIdArray(options.unopened ?? [], "unopened");
    if (!this.unopened.every((nodeId) => this.nodes.includes(nodeId))) throw new YianRangeError("unopened must name only nodes it names");
    Object.freeze(this);
  }
}

/** End the run because its host cancelled it. Terminal. Frozen. */
export class RunCancelledRecord {
  /** Who cancelled it, as the host's call said (`validatedBy`); `null` when it said no one. */
  readonly by: Author | null;

  /**
   * @throws TypeError when `by` isn't an author or null.
   * @throws RangeError when a field of `by` is empty.
   */
  constructor(options: { by?: Author | null } = {}) {
    this.by = validatedBy(options.by, "by");
    Object.freeze(this);
  }
}

/**
 * End the run failed when its terminal output became unreachable while nodes wait, so no
 * completing node carries the failure. Terminal. Frozen.
 */
export class RunFailedRecord {
  /** The run's failure, kept through `retainFailure`. */
  readonly failure: Failure;

  /**
   * @throws TypeError when `failure` isn't exactly a `Failure`, or its fields have wrong types.
   * @throws RangeError when its fields break the failure contract, or it has no node id.
   */
  constructor(failure: Failure) {
    this.failure = retainedFailure(failure, "RunFailedRecord");
    Object.freeze(this);
  }
}

/** Move the exact ready-head node into the ordered in-flight set. Frozen. */
export class NodeStartedRecord {
  /** The started node's non-empty id. */
  readonly nodeId: string;

  /**
   * @throws TypeError when `nodeId` isn't a string.
   * @throws RangeError when it is empty.
   */
  constructor(nodeId: string) {
    this.nodeId = requireName(nodeId, "node_id");
    Object.freeze(this);
  }
}

/**
 * Append one step an in-flight node recorded while it runs. Frozen.
 *
 * The step is a JSON object with a string `kind`; the node that writes it gives it meaning, and a
 * later evaluation of the same node reads its recorded steps back. `n` numbers the node's steps
 * from 1 across its starts, so `node_id` + `n` names the step.
 */
export class NodeStepRecord {
  /** Non-empty id of the in-flight node that recorded the step. */
  readonly nodeId: string;
  /** The step's number among the node's steps, from 1. */
  readonly n: number;
  /** A deep-frozen canonical copy of the step, keys in code-unit order. */
  readonly step: Readonly<JsonObject>;
  /**
   * Who made the host call that wrote the step (a `complete` or a `release`), as it said
   * (`validatedBy`); kept beside the step, which the node reads, never in it. `null` for a step
   * the node wrote, or a call that said no one.
   */
  readonly by: Author | null;

  /**
   * @param step A JSON object with a non-empty string `kind`; `-0` is kept as `0` and
   *   `±Infinity` as is.
   * @throws TypeError when `nodeId` isn't a string, `n` isn't a safe integer, `step` isn't a
   *   plain object, its `kind` isn't a non-empty string, or `by` isn't an author or null.
   * @throws RangeError when `nodeId` or a field of `by` is empty, or `n` is less than 1.
   * @throws TypeCheckError at the bad part's path when the step holds NaN, a `FileRef` or
   *   another non-JSON value (see `jsonPart`).
   */
  constructor(nodeId: string, n: number, step: Readonly<Record<string, unknown>>, options: { by?: Author | null } = {}) {
    this.nodeId = requireName(nodeId, "node_id");
    if (typeof n !== "number" || !Number.isSafeInteger(n)) throw new YianTypeError("node step n must be an int");
    if (n < 1) throw new YianRangeError("node step n must be at least 1");
    this.n = n;
    if (!isRecord(step)) throw new YianTypeError("node step must be a JSON object");
    // A parsed step holds only JSON, which `jsonPart` takes unchanged.
    this.step =
      freshCanonical(step as JsonObject) ?? freezeParsed(canonicalCopy(jsonPart(step, [], "refuse")) as JsonObject);
    const kind = this.step["kind"];
    if (typeof kind !== "string" || kind === "") throw new YianTypeError("node step kind must be a non-empty string");
    this.by = validatedBy(options.by, "by");
    Object.freeze(this);
  }
}

/** How a background call ended, as its end note says: it returned, it threw, or it ran out of time. */
export type BackgroundEndOutcome = "done" | "failed" | "timed_out";

const BACKGROUND_END_OUTCOMES: readonly BackgroundEndOutcome[] = ["done", "failed", "timed_out"];

/**
 * The background call a send speaks for: its end note (`outcome`, with the call's whole `result`),
 * which settles it; a note `n` it sent while it ran; a note it owed under seq `again`, sent again;
 * or the note that it was lost.
 */
export type BackgroundSend =
  | { readonly handle: string; readonly outcome: BackgroundEndOutcome; readonly result: string }
  | { readonly handle: string; readonly note: number }
  | { readonly handle: string; readonly again: number }
  | { readonly handle: string; readonly lost: true };

/** The keys of each form of `BackgroundSend`, sorted. */
const BACKGROUND_SEND_FORMS = [["handle", "outcome", "result"], ["handle", "note"], ["again", "handle"], ["handle", "lost"]] as const;

/**
 * Return a frozen copy of a send's `background`, or `null` for `null` or `undefined`.
 *
 * @throws TypeError when it isn't an object, or its result isn't a string.
 * @throws RangeError when it holds no form's keys, its handle is empty, its outcome is unknown, its
 *   result holds a lone surrogate, its note or `again` isn't a positive int, or its `lost` isn't `true`.
 */
function validatedBackgroundSend(value: unknown): BackgroundSend | null {
  if (value === null || value === undefined) return null;
  const shape = "background must be {handle, outcome, result}, {handle, note}, {handle, again} or {handle, lost: true}";
  if (!isRecord(value)) throw new YianTypeError(shape);
  const keys = Object.keys(value).sort(compareCodeUnits);
  const form = BACKGROUND_SEND_FORMS.find((names) => names.length === keys.length && names.every((name, at) => name === keys[at]));
  if (form === undefined || (form[1] === "lost" && value["lost"] !== true)) throw new YianRangeError(shape);
  const handle = requireName(value["handle"], "background handle");
  const counted = form.find((name) => name === "note" || name === "again");
  if (counted !== undefined) {
    const n = value[counted];
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1) throw new YianRangeError(`background ${counted} must be a positive int`);
    return Object.freeze({ handle, [counted]: n } as BackgroundSend);
  }
  if (form[1] === "lost") return Object.freeze({ handle, lost: true });
  const { outcome, result } = value;
  if (!BACKGROUND_END_OUTCOMES.includes(outcome as BackgroundEndOutcome)) {
    throw new YianRangeError(`background outcome must be one of ${BACKGROUND_END_OUTCOMES.join(", ")}`);
  }
  if (typeof result !== "string") throw new YianTypeError("background result must be a string");
  if (!result.isWellFormed()) throw new YianRangeError("background result must be well-formed text, with no lone surrogate");
  return Object.freeze({ handle, outcome: outcome as BackgroundEndOutcome, result });
}

/** Why no note went out for a call a `background_settled` settles. */
export type BackgroundSettledDelivery = "held" | "refused" | "none";

const SETTLED_DELIVERIES: readonly BackgroundSettledDelivery[] = ["held", "refused", "none"];

/** How a call a `background_settled` settles ended: as an end note says, or `lost` with its process. */
export type BackgroundSettledOutcome = BackgroundEndOutcome | "lost";

const SETTLED_OUTCOMES: readonly BackgroundSettledOutcome[] = [...BACKGROUND_END_OUTCOMES, "lost"];

/**
 * A background call's end, settled with no note sent for it: it ended while the host held notes
 * (`held`), or the run refused its end note (`refused`); `none` is kept for an end no note is
 * meant for. A `refused` one also settles what a call owes when its notes can never go. Frozen.
 */
export class BackgroundSettledRecord {
  /** The call's handle; non-empty. */
  readonly handle: string;
  readonly outcome: BackgroundSettledOutcome;
  readonly delivered: BackgroundSettledDelivery;
  /** The call's whole result, well-formed text; `null` for none. */
  readonly result: string | null;

  /**
   * @throws TypeError when the result isn't a string or null.
   * @throws RangeError when the handle is empty, the outcome or `delivered` is unknown, or the
   *   result holds a lone surrogate.
   */
  constructor(fields: { handle: string; outcome: BackgroundSettledOutcome; delivered: BackgroundSettledDelivery; result: string | null }) {
    this.handle = requireName(fields.handle, "handle");
    if (!SETTLED_OUTCOMES.includes(fields.outcome)) throw new YianRangeError(`background outcome must be one of ${SETTLED_OUTCOMES.join(", ")}`);
    if (!SETTLED_DELIVERIES.includes(fields.delivered)) throw new YianRangeError(`delivered must be one of ${SETTLED_DELIVERIES.join(", ")}`);
    if (fields.result !== null && typeof fields.result !== "string") throw new YianTypeError("background result must be a string or null");
    if (fields.result?.isWellFormed() === false) throw new YianRangeError("background result must be well-formed text, with no lone surrogate");
    this.outcome = fields.outcome;
    this.delivered = fields.delivered;
    this.result = fields.result;
    Object.freeze(this);
  }
}

/** Who cancelled the background calls a `background_cancelled` settles. */
export type BackgroundCancelBy = "model" | "host" | "interrupt" | "stop";

const CANCEL_BYS: readonly BackgroundCancelBy[] = ["model", "host", "interrupt", "stop"];

/**
 * Cancel background calls, in one record: each handle it names settles `cancelled`, and its process
 * stops the call once it sees the record. A host stop's names every open call of the run and no
 * inbox; any other names calls of its inbox. Only an interrupt's may name none: it still cancels
 * the calls its agents' replies were moving as it landed. Frozen.
 */
export class BackgroundCancelledRecord {
  /** The steer inbox whose calls it cancels; `null` for a host stop's, which cancels the run's. */
  readonly inbox: string | null;
  /** The handles it settles; unique, sorted in code-unit order. */
  readonly handles: readonly string[];
  /** Who made the call, as the host's call said (`validatedBy`); `null` when it said no one. */
  readonly by: Author | null;
  readonly why: BackgroundCancelBy;

  /**
   * @throws TypeError when `by` isn't an author or null.
   * @throws RangeError when `inbox` is empty, or null for anything but a stop or given for one;
   *   `handles` isn't sorted unique non-empty strings, or is empty for anything but an interrupt;
   *   `why` is unknown; or a field of `by` is empty.
   */
  constructor(fields: { inbox: string | null; handles: readonly string[]; by?: Author | null; why: BackgroundCancelBy }) {
    if (!CANCEL_BYS.includes(fields.why)) throw new YianRangeError(`why must be one of ${CANCEL_BYS.join(", ")}`);
    if ((fields.inbox === null) !== (fields.why === "stop")) {
      throw new YianRangeError(fields.inbox === null ? "only a stop's cancel names no inbox" : "a stop's cancel names no inbox");
    }
    this.inbox = fields.inbox === null ? null : requireName(fields.inbox, "inbox");
    this.handles = validatedIdArray(fields.handles, "handles", true);
    if (this.handles.length === 0 && fields.why !== "interrupt") throw new YianRangeError("only an interrupt's cancel may name no handle");
    this.by = validatedBy(fields.by, "by");
    this.why = fields.why;
    Object.freeze(this);
  }
}

/**
 * A restart's re-attach of an open background call: the process of owner `owner` runs it again, as
 * attempt `attempt` (one more than its last). Frozen.
 */
export class BackgroundAttachedRecord {
  /** The call's handle; non-empty. */
  readonly handle: string;
  /** The id of the owner that runs it now; non-empty. */
  readonly owner: string;
  /** At least 2. */
  readonly attempt: number;

  /** @throws RangeError when the handle or owner is empty, or `attempt` isn't an int of at least 2. */
  constructor(fields: { handle: string; owner: string; attempt: number }) {
    this.handle = requireName(fields.handle, "handle");
    this.owner = requireName(fields.owner, "owner");
    if (!Number.isSafeInteger(fields.attempt) || fields.attempt < 2) throw new YianRangeError("a re-attach's attempt must be an int of at least 2");
    this.attempt = fields.attempt;
    Object.freeze(this);
  }
}

/**
 * Write one value to the variable pool under `key`. Frozen.
 *
 * The run start writes the system values (`system.<name>`) and the START inputs this way; a node's
 * output waits on its node until the node's `NodeSucceededRecord` names this record's seq. A
 * derived commit (one a derived node writes, or an expansion writes for a child START) holds no
 * value but `from`: the seq of the `pool_commit` that wrote each pool name its binding read, from
 * which a replay rebuilds the value. A take commit holds neither but `take`: the inbox, the seqs
 * of the send commits it consumed, and whether it saw the inbox closed. A messages commit (an
 * AGENT's) holds only `steps`: the seqs of the node steps its success rebuilds `<node>.new_messages`
 * from.
 */
export class PoolCommitRecord {
  /** The writing node's non-empty id: the node whose output this is, or the START for the run start. */
  readonly nodeId: string;
  /** The non-empty pool key the value is written under: a node id, or `system.<name>`. */
  readonly key: string;
  /** The value's deep-frozen canonical typed wire `{kind, value}`, or `null` for a derived commit. */
  readonly value: Readonly<TypedWire> | null;
  /**
   * A derived commit's sources, sorted by name: each pool name its binding read, to the seq of the
   * `pool_commit` that wrote it; `null` for any other commit. Frozen.
   */
  readonly from: ReadonlyMap<string, number> | null;
  /** A take commit's inbox, consumed send seqs and close flag; `null` for any other commit. Frozen. */
  readonly take: TakeCommit | null;
  /** A messages commit's step seqs, ascending; `null` for any other commit. Frozen. */
  readonly steps: readonly number[] | null;
  /** A send's idempotency key, which no other send of the run holds; `null` for any other commit. */
  readonly sendKey: string | null;
  /** Who made a send, as the host's call said (`validatedBy`); `null` for any other commit. */
  readonly by: Author | null;
  /** The background call a keyed send speaks for, frozen; `null` for any other commit. */
  readonly background: BackgroundSend | null;

  /**
   * @param value A typed value's wire form (see `TypedValue.fromWire`), or `null` with `from`,
   *   `take` or `steps`.
   * @param options.from A derived commit's sources; copied in name order.
   * @param options.take A take commit's pointer form.
   * @param options.steps A messages commit's step seqs.
   * @param options.sendKey A send's idempotency key, with `value`.
   * @param options.by Who made a send, with `value`.
   * @param options.background The background call a send speaks for, with `sendKey`.
   * @throws TypeError when an id or the send key isn't a string, `from` isn't a `Map` or `null`,
   *   `take` isn't an object or has a field of the wrong type, `by` isn't an author or null, or
   *   `background` isn't an object.
   * @throws RangeError when an id is empty, `value` isn't a typed-value wire form, a `from` name is
   *   empty or its seq isn't a positive safe integer, `take` breaks the take commit rules, `steps`
   *   aren't strictly increasing positive safe integers, the commit doesn't hold exactly one of
   *   `value`, `from`, `take` and `steps`, a send key is empty or given without `value`, `by`
   *   has an empty field or is given without `value`, or `background` isn't a `BackgroundSend` or
   *   is given without `sendKey`.
   * @throws TypeCheckError when the value holds NaN or another non-JSON value.
   */
  constructor(
    nodeId: string,
    key: string,
    value: TypedWire | null,
    options: {
      from?: ReadonlyMap<string, number> | null;
      take?: TakeCommit | null;
      steps?: readonly number[] | null;
      sendKey?: string | null;
      by?: Author | null;
      background?: BackgroundSend | null;
    } = {},
  ) {
    this.nodeId = requireName(nodeId, "node_id");
    this.key = requireName(key, "key");
    this.value = value === null ? null : committedWire(value);
    this.from = validatedFrom(options.from ?? null);
    this.take = options.take == null ? null : validatedTake(options.take);
    this.steps = options.steps == null ? null : validatedSteps(options.steps);
    if ([this.value, this.from, this.take, this.steps].filter((form) => form !== null).length !== 1) {
      throw new YianRangeError("a pool_commit holds exactly one of value, from, take and steps");
    }
    this.sendKey = options.sendKey == null ? null : requireName(options.sendKey, "send_key");
    if (this.sendKey !== null && this.value === null) {
      throw new YianRangeError("only a pool_commit that holds a value holds a send key");
    }
    this.by = validatedBy(options.by, "by");
    if (this.by !== null && this.value === null) throw new YianRangeError("only a pool_commit that holds a value holds by");
    this.background = validatedBackgroundSend(options.background);
    if (this.background !== null && this.sendKey === null) throw new YianRangeError("only a send holds background");
    Object.freeze(this);
  }
}

/** The kinds whose decoded value is a reference object, which a wire holds as its mapping. */
const REF_KINDS: ReadonlySet<string> = new Set([ValueKind.FILE, ValueKind.INBOX, ValueKind.MEMORY]);

/**
 * Return `value`'s deep-frozen canonical typed wire, after checking it holds its kind. A wire a
 * decoder just parsed is kept in place, unless it holds a reference or keys out of order.
 *
 * @throws RangeError when `value` isn't a typed-value wire form.
 * @throws TypeCheckError when the value holds NaN or another non-JSON value.
 */
function committedWire(value: TypedWire): TypedWire {
  const typed = TypedValue.fromWire(value);
  if (!REF_KINDS.has(typed.kind)) {
    const kept = freshCanonical(value as unknown as JsonObject);
    if (kept !== null) return kept as unknown as TypedWire;
  }
  return freezeParsed(canonicalCopy(typed.toWire())) as TypedWire;
}

/** A take commit's pointer form: the events it consumed from its inbox or inboxes. Frozen. */
export interface TakeCommit {
  /** The inbox the take read, or the list its `from:` names. */
  readonly inbox: TakeInbox;
  /** The seqs of the send `pool_commit`s consumed, in seq order; possibly none. */
  readonly events: readonly number[];
  /**
   * Whether the take saw its inbox closed with nothing left; for a list, the listed inboxes it saw
   * so, in list order.
   */
  readonly closed: boolean | readonly string[];
}

/**
 * Return a frozen copy of a take commit holding exactly its three fields.
 *
 * @throws TypeError when `take` isn't an object, the inbox isn't a string or a list, or `closed`
 *   isn't a boolean for one inbox or a list for a list.
 * @throws RangeError when an inbox is empty or repeated, the events aren't strictly increasing
 *   positive safe integers, or `closed` names an inbox outside the list or out of its order.
 */
function validatedTake(take: unknown): TakeCommit {
  if (!isRecord(take)) throw new YianTypeError("take must be an object");
  const inbox = validatedTakeInbox(take["inbox"], "take inbox");
  const seqs = validatedEventSeqs(take["events"], "take events");
  let closed: TakeCommit["closed"];
  if (typeof inbox === "string") {
    if (typeof take["closed"] !== "boolean") throw new YianTypeError("take closed must be a boolean");
    closed = take["closed"];
  } else {
    if (!isList(take["closed"])) throw new YianTypeError("the closed of a take of a list must be a list");
    closed = validatedIdArray(take["closed"], "take closed");
    const order = closed.map((name) => inbox.indexOf(name));
    if (order.some((at, index) => at < 0 || (index > 0 && order[index - 1]! > at))) {
      throw new YianRangeError("take closed must name listed inboxes, in list order");
    }
  }
  return Object.freeze({ inbox, events: Object.freeze(seqs), closed });
}

/**
 * Return a copy of `events` when it is a list of strictly increasing positive safe integers;
 * `label` names it in errors.
 *
 * @throws RangeError otherwise.
 */
function validatedEventSeqs(events: unknown, label: string): number[] {
  if (!isList(events) || ![...events].every((seq) => typeof seq === "number" && Number.isSafeInteger(seq) && seq >= 1)) {
    throw new YianRangeError(`${label} must be positive integers`);
  }
  const seqs = [...events] as number[];
  if (seqs.some((seq, index) => index > 0 && seqs[index - 1]! >= seq)) {
    throw new YianRangeError(`${label} must be strictly increasing`);
  }
  return seqs;
}

/**
 * Return a frozen copy of a messages commit's step seqs.
 *
 * @throws RangeError when `steps` isn't a list of strictly increasing positive safe integers.
 */
function validatedSteps(steps: unknown): readonly number[] {
  return Object.freeze(validatedEventSeqs(steps, "steps"));
}

/**
 * Return a frozen copy of a derived commit's `from` in name order, or `null`.
 *
 * @throws TypeError when `from` isn't a `Map` or `null`.
 * @throws RangeError when a name is empty or a seq isn't a positive safe integer.
 */
function validatedFrom(from: unknown): ReadonlyMap<string, number> | null {
  if (from === null) return null;
  if (!(from instanceof Map)) throw new YianTypeError("from must be a Map or null");
  const entries: [string, number][] = [];
  for (const [name, seq] of from as Map<unknown, unknown>) {
    if (typeof name !== "string") throw new YianTypeError("from names must be strings");
    if (!name) throw new YianRangeError("from names must be non-empty");
    if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 1) {
      throw new YianRangeError(`from seq of ${reprText(name)} must be a positive integer`);
    }
    entries.push([name, seq]);
  }
  entries.sort(([a], [b]) => compareCodeUnits(a, b));
  return Object.freeze(new Map(entries));
}

/**
 * Accept a node's success: its pending `PoolCommitRecord`, named by seq, and its pending messages
 * commit, if any. Frozen.
 */
export class NodeSucceededRecord {
  /** The succeeded node's non-empty id. */
  readonly nodeId: string;
  /** The seq of the node's `PoolCommitRecord` this success accepts. */
  readonly commit: number;
  /** The seq of the node's messages commit this success also accepts, or `null`. */
  readonly messages: number | null;

  /**
   * @param options.messages The seq of the node's messages commit; defaults to `null`.
   * @throws TypeError when the id isn't a string.
   * @throws RangeError when the id is empty, or `commit` or `messages` isn't a positive safe
   *   integer.
   */
  constructor(nodeId: string, commit: number, options: { messages?: number | null } = {}) {
    const { messages = null } = options;
    this.nodeId = requireName(nodeId, "node_id");
    if (!Number.isSafeInteger(commit) || commit < 1) throw new YianRangeError("commit must be a positive integer");
    this.commit = commit;
    if (messages !== null && (!Number.isSafeInteger(messages) || messages < 1)) {
      throw new YianRangeError("messages must be a positive integer");
    }
    this.messages = messages;
    Object.freeze(this);
  }
}

/** Select one route and retain any terminal failure it first proves. Frozen. */
export class NodeRoutedRecord {
  /** The routing node's non-empty id. */
  readonly nodeId: string;
  /** The selected non-empty route handle. */
  readonly handle: string;
  /** The terminal-unreachable failure this route first proves, if any. */
  readonly terminalFailure: Failure | null;

  /**
   * A terminal failure is kept through `retainFailure`.
   *
   * @throws TypeError when an id isn't a string, or the failure is of another class.
   * @throws RangeError when an id is empty, or the failure has no node id.
   */
  constructor(nodeId: string, handle: string, options: { terminalFailure?: Failure | null } = {}) {
    const { terminalFailure = null } = options;
    this.nodeId = requireName(nodeId, "node_id");
    this.handle = requireName(handle, "handle");
    this.terminalFailure = terminalFailure === null ? null : retainedFailure(terminalFailure, "NodeRoutedRecord");
    Object.freeze(this);
  }
}

/**
 * Splice one deterministic expansion, checked by its digest. Frozen.
 *
 * A spawner's (CALL, MAP, LOOP) expansion settles it; its seed isn't recorded: a replay rebuilds
 * it from the spawner's expansion commits' `from`. An AGENT's flow call (`callId`) grows the
 * called flow's scope while the agent stays in flight; its seed is the call's `pending` step.
 */
export class NodeExpandedRecord {
  /** The spawner's non-empty id: the CALL, MAP or LOOP node, or the AGENT making a flow call. */
  readonly spawnerId: string;
  /** Node ids the expansion prunes: sorted, unique and non-empty. */
  readonly pruneIds: readonly string[];
  /** The expanded topology's SHA-256 digest, 64 lowercase hex digits. */
  readonly topologyDigest: string;
  /** The AGENT flow call whose scope this grows; `null` for a spawner's expansion. */
  readonly callId: string | null;

  /**
   * @throws TypeError when an id or the digest isn't a string.
   * @throws RangeError when the spawner id or call id is empty, the prune ids aren't a sorted
   *   array of unique non-empty strings, or the digest isn't 64 lowercase hex digits.
   */
  constructor(
    spawnerId: string,
    pruneIds: readonly string[],
    topologyDigest: string,
    options: { callId?: string | null } = {},
  ) {
    this.spawnerId = requireName(spawnerId, "spawner_id");
    this.pruneIds = validatedIdArray(pruneIds, "prune_ids", true);
    this.topologyDigest = requireSha256(topologyDigest, "topology_digest");
    this.callId = options.callId == null ? null : requireName(options.callId, "call_id");
    Object.freeze(this);
  }
}

/**
 * Record a node's failure. Frozen. It makes the run terminal-failed, unless the node is inside the
 * scope of an AGENT's flow call (`callId`): then the call fails, the scope's other unfinished nodes
 * end with it, and the run goes on.
 */
export class NodeFailedRecord {
  /** The failure, kept through `retainFailure`; its node id is non-empty. */
  readonly failure: Failure;
  /**
   * The flow call whose scope holds the failed node (the AGENT itself when the scope couldn't
   * grow), which takes the failure; `null` when it fails the run.
   */
  readonly callId: string | null;
  /** That call's scope, `<agent>/<flow>#<k>`, whose unfinished nodes end; `null` with no call. */
  readonly scope: string | null;

  /**
   * @throws TypeError when the failure is of another class.
   * @throws RangeError when the failure has no node id, the call id or scope is empty, or just one
   *   of them is given.
   */
  constructor(failure: Failure, options: { callId?: string | null; scope?: string | null } = {}) {
    this.failure = retainedFailure(failure, "NodeFailedRecord");
    this.callId = options.callId == null ? null : requireName(options.callId, "call_id");
    this.scope = options.scope == null ? null : requireName(options.scope, "scope");
    if ((this.callId === null) !== (this.scope === null)) throw new YianRangeError("a flow call's failure names its call and its scope");
    Object.freeze(this);
  }
}

/** One durable run transition. */
export type RunRecord =
  | RunStartedRecord
  | RunResumedRecord
  | RunStoppedRecord
  | NodeWaitingRecord
  | NodeWokenRecord
  | RunWaitingRecord
  | InboxClosedRecord
  | InboxWithdrawnRecord
  | InterruptedRecord
  | BackgroundSettledRecord
  | BackgroundCancelledRecord
  | BackgroundAttachedRecord
  | RunCancelledRecord
  | RunFailedRecord
  | NodeStartedRecord
  | NodeStepRecord
  | PoolCommitRecord
  | NodeSucceededRecord
  | NodeRoutedRecord
  | NodeExpandedRecord
  | NodeFailedRecord;

/** A run-record class. */
type RunRecordClass = new (...args: never[]) => RunRecord;

/**
 * Return `value` when it is a SHA-256 hex digest: 64 lowercase hex digits.
 *
 * @throws TypeError when it isn't a string.
 * @throws RangeError when it isn't such a digest.
 */
function requireSha256(value: unknown, name: string): string {
  if (typeof value !== "string") throw new YianTypeError(`${name} must be a string`);
  if (!/^[0-9a-f]{64}$/.test(value)) throw new YianRangeError(`${name} must be 64 lowercase hex digits`);
  return value;
}

/**
 * Return `value` when it is a non-negative safe integer.
 *
 * @throws TypeError when it isn't a safe integer `number`.
 * @throws RangeError when it is negative.
 */
function validatedCount(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) throw new YianTypeError(`${name} must be an integer`);
  if (value < 0) throw new YianRangeError(`${name} must be non-negative`);
  return value;
}

/**
 * Return a frozen copy of a record's failure (see `retainFailure`); `carrier` names the record.
 *
 * @throws TypeError when `failure` isn't exactly a `Failure`, or its fields have wrong types.
 * @throws RangeError when its fields break the failure contract, or its node id is null or empty.
 */
function retainedFailure(failure: unknown, carrier: string): Failure {
  if (!isExactly(failure, Failure)) throw new YianTypeError(`${carrier} failure must be a Failure`);
  const retained = retainFailure(failure);
  if (!retained.nodeId) throw new YianRangeError(`${carrier} failure node_id must be a non-empty string`);
  return retained;
}

/**
 * Return a frozen copy of an ordered id array: unique non-empty strings, and sorted in
 * code-unit order when `requireSorted` is set.
 *
 * @throws RangeError when `value` isn't such an array.
 */
function validatedIdArray(value: unknown, label: string, requireSorted = false): readonly string[] {
  if (!isList(value)) throw new YianRangeError(`${label} must be an array of strings`);
  // Spread, so a hole of a sparse array reads as `undefined` and is refused.
  const ids = [...value];
  if (!ids.every((id): id is string => typeof id === "string" && id !== "")) {
    throw new YianRangeError(`${label} must contain only non-empty strings`);
  }
  if (new Set(ids).size !== ids.length) throw new YianRangeError(`${label} must contain unique IDs`);
  if (requireSorted && ids.some((id, index) => index > 0 && compareCodeUnits(ids[index - 1]!, id) > 0)) {
    throw new YianRangeError(`${label} must be sorted`);
  }
  return Object.freeze(ids);
}

/**
 * A run record names a schema this version can't read. Hosts tell it apart from a damaged log by
 * its class (`name` `RunLogSchemaError`); a `RangeError`, so code that catches those catches it.
 */
export class RunLogSchemaError extends YianRangeError {
  override name = "RunLogSchemaError";
  /** The schema number the record names, or `null` when its schema isn't an integer. */
  readonly schema: number | null;

  constructor(message: string, schema: number | null, options?: ErrorOptions) {
    super(message, options);
    this.schema = schema;
  }
}

/**
 * A run log no longer holds what an earlier read of it saw: it is shorter than where the reader
 * got to, or the records after a saved offset don't continue the ones read before it. The file
 * was truncated (a writer rolls back a failed append) or replaced; read it again from the start.
 * A `RangeError`.
 */
export class RunLogChangedError extends YianRangeError {
  override name = "RunLogChangedError";
}

/**
 * A run-log line is longer than the `maxLineBytes` a reader was given, so it wasn't parsed. It
 * names where the line sits and what a bounded scan of its bytes read of its envelope, so a host
 * can index the record and read on from `end`. A `RangeError`.
 */
export class RunLogLineTooLongError extends YianRangeError {
  override name = "RunLogLineTooLongError";
  /** The byte offset where the line starts. */
  readonly offset: number;
  /** The byte offset just past the line's newline, where a reader can go on. */
  readonly end: number;
  /** The line's length in bytes, without its newline. */
  readonly length: number;
  /** The `maxLineBytes` the line is over. */
  readonly limit: number;
  /** The line's `seq`, or `null` when the scan didn't find a non-negative integer. */
  readonly seq: number | null;
  /** The line's `run_id`, or `null` when the scan didn't find a non-empty string. */
  readonly runId: string | null;
  /** The line's wire kind, or `null` when the scan didn't find a known kind. */
  readonly kind: string | null;
  /** The node the record is about, as `RunLogEntry.nodeId`; `null` too when the scan didn't find it. */
  readonly nodeId: string | null;

  constructor(
    message: string,
    fields: {
      offset: number;
      end: number;
      length: number;
      limit: number;
      seq: number | null;
      runId: string | null;
      kind: string | null;
      nodeId: string | null;
    },
  ) {
    super(message);
    this.offset = fields.offset;
    this.end = fields.end;
    this.length = fields.length;
    this.limit = fields.limit;
    this.seq = fields.seq;
    this.runId = fields.runId;
    this.kind = fields.kind;
    this.nodeId = fields.nodeId;
  }
}

/** The error for a retired schema. */
function retiredSchema(schema: number): RunLogSchemaError {
  return new RunLogSchemaError(`run log schema ${schema} predates schema ${SCHEMA_VERSION} and is not supported`, schema);
}

/**
 * Return epoch milliseconds `ms`, a log clock's reading, as a record time such as
 * `2026-10-20T14:02:11.123Z`; a fraction of a millisecond is dropped.
 *
 * @throws RangeError when `ms` isn't a finite number or falls outside the years 0000 to 9999.
 */
export function formatRecordTime(ms: unknown): string {
  if (typeof ms !== "number" || !Number.isFinite(ms)) {
    throw new YianRangeError(`run-log clock must return finite epoch milliseconds, got ${valueRepr(ms)}`);
  }
  return recordTimeText(ms);
}

/**
 * Check a record time: a UTC RFC 3339 time with milliseconds, written as `formatRecordTime` writes
 * it, so the line stays canonical. `label` names the time in errors.
 *
 * @throws TypeError when `at` isn't a string.
 * @throws RangeError when it isn't such a time.
 */
export function requireRecordTime(at: unknown, label = "run-record envelope at"): string {
  recordTimeMs(at, label);
  return at as string;
}

/**
 * Return the record time `at` (see `requireRecordTime`) in epoch milliseconds. `label` names the
 * time in errors.
 *
 * @throws TypeError when `at` isn't a string.
 * @throws RangeError when it isn't a record time.
 */
export function recordTimeMs(at: unknown, label = "run-record envelope at"): number {
  if (typeof at !== "string") throw new YianTypeError(`${label} must be a string`);
  const parts = RECORD_TIME.exec(at)?.slice(1).map(Number);
  // Built field by field (`Date.parse` differs between engines); an out-of-range field rolls
  // over, so the time doesn't write back as `at`.
  const date = new Date(0);
  if (parts !== undefined) {
    const [year, month, day, hours, minutes, seconds, ms] = parts as [number, number, number, number, number, number, number];
    date.setUTCFullYear(year, month - 1, day);
    date.setUTCHours(hours, minutes, seconds, ms);
  }
  if (parts === undefined || date.toISOString() !== at) {
    throw new YianRangeError(`${label} must be a UTC time such as 2026-10-20T14:02:11.123Z, found ${reprText(at)}`);
  }
  return date.getTime();
}

/**
 * Check an envelope's schema version.
 *
 * @throws RunLogSchemaError when it isn't `SCHEMA_VERSION`, naming a retired TS schema (one of
 *   `RETIRED_SCHEMAS`) as retired.
 */
function requireSchema(schema: unknown): void {
  if (schema === SCHEMA_VERSION) return;
  if (typeof schema === "number" && RETIRED_SCHEMAS.has(schema)) throw retiredSchema(schema);
  // `valueRepr` prints a bigint like a number, so `10n` would read as the supported schema.
  const shown = typeof schema === "bigint" ? `${schema}n` : valueRepr(schema);
  const number = Number.isSafeInteger(schema) ? (schema as number) : null;
  throw new RunLogSchemaError(`unsupported run-record schema: ${shown}`, number);
}

/**
 * Check a decoded envelope's `schema` member.
 *
 * @throws RunLogSchemaError when it isn't the int token `SCHEMA_VERSION`, naming a retired TS
 *   schema (one of `RETIRED_SCHEMAS`) as retired.
 */
function requireWireSchema(schema: unknown): void {
  if (schema === BigInt(SCHEMA_VERSION)) return;
  if (typeof schema === "bigint" && RETIRED_SCHEMAS.has(Number(schema))) throw retiredSchema(Number(schema));
  // Only an int token (a `bigint`) names a schema; a float token reads as a number, shown as the
  // log writes floats (`10.0`), so it doesn't read as a supported schema.
  const shown = typeof schema === "number" ? logJson(schema) : valueRepr(schema);
  const number = typeof schema === "bigint" && Number.isSafeInteger(Number(schema)) ? Number(schema) : null;
  throw new RunLogSchemaError(`unsupported run-record schema: ${shown}`, number);
}

/**
 * Return the codec of a record's kind.
 *
 * @throws TypeError when `record` isn't exactly one of `RUN_RECORD_TYPES`.
 */
function codecForRecord(record: unknown): RecordCodec {
  if (typeof record === "object" && record !== null) {
    const codec = CODEC_BY_PROTOTYPE.get(Object.getPrototypeOf(record));
    if (codec !== undefined) return codec;
  }
  const name = record === null || record === undefined ? String(record) : Object(record).constructor?.name;
  throw new YianTypeError(`unsupported run record: ${name}`);
}

/**
 * Bind one validated run record to its schema, run id, zero-based sequence and append time. Frozen.
 *
 * The envelope holds the frozen record; its `kind` is the record's stable snake_case wire name.
 * `at` is metadata: replay, the reducer and recovery compare records without it.
 */
export class RecordEnvelope {
  /** The run-record schema version, `SCHEMA_VERSION`. */
  readonly schema: number;
  /** The run's non-empty id. */
  readonly runId: string;
  /** The record's zero-based position in the log. */
  readonly seq: number;
  /** The record. */
  readonly record: RunRecord;
  /**
   * When the log appended the record: a UTC RFC 3339 time with milliseconds, such as
   * `2026-10-20T14:02:11.123Z`, read from the log's clock. Every envelope a log holds or a reader
   * returns has one; `null` only on an envelope no log has appended yet, such as one the engine
   * prepares. Times aren't guaranteed to increase, since the clock can move; `seq` is the order.
   */
  readonly at: string | null;

  /**
   * The schema is checked first, so an older log's schema is named whatever its other fields
   * hold.
   *
   * @throws RunLogSchemaError when the schema isn't `SCHEMA_VERSION`.
   * @throws RangeError when the run id is empty or holds a lone surrogate, `seq` isn't a
   *   non-negative safe integer, or `at` isn't a UTC time in `formatRecordTime`'s form.
   * @throws TypeError when `record` isn't exactly one of `RUN_RECORD_TYPES`, or `at` is neither a
   *   string nor `null`.
   */
  constructor(schema: number, runId: string, seq: number, record: RunRecord, at: string | null = null) {
    requireSchema(schema);
    validatedRunId(runId);
    if (!Number.isSafeInteger(seq) || seq < 0) {
      throw new YianRangeError("run-record envelope seq must be a non-negative integer");
    }
    codecForRecord(record);
    this.schema = schema;
    this.runId = runId;
    this.seq = seq;
    this.record = record;
    this.at = at === null ? null : requireRecordTime(at);
    Object.freeze(this);
  }

  /** The record's stable snake_case wire kind, such as `node_started`. */
  get kind(): string {
    return codecForRecord(this.record).kind;
  }

  /** The record's deep-frozen canonical JSON payload, counters as `bigint`s. */
  get payload(): Readonly<JsonObject> {
    return freezeParsed(canonicalCopy(codecForRecord(this.record).encode(this.record)) as JsonObject);
  }
}

/**
 * The envelope a log built for its last append, with the line it encoded it from. A live channel
 * encodes each envelope an append returns, so `encodeRecord` gives back that line instead of
 * encoding the record again. One slot, so a log's records don't each keep their text.
 */
let lastAppended: { readonly envelope: RecordEnvelope; readonly line: string } | null = null;

/**
 * Encode one envelope as its canonical run-log line: compact JSON, keys in code-unit order, no
 * trailing newline (a JSONL log adds it). The frozen record is trusted as constructed. An
 * envelope without a time encodes without `at`: that text is a prepared transition's, not a
 * run-log line.
 *
 * @throws TypeError when `envelope` isn't exactly a `RecordEnvelope`.
 */
export function encodeRecord(envelope: RecordEnvelope): string {
  if (!isExactly(envelope, RecordEnvelope)) throw new YianTypeError("encodeRecord expects a RecordEnvelope");
  if (envelope === lastAppended?.envelope) return lastAppended.line;
  const codec = codecForRecord(envelope.record);
  return logJson({
    schema: BigInt(envelope.schema),
    run_id: envelope.runId,
    seq: BigInt(envelope.seq),
    ...(envelope.at === null ? {} : { at: envelope.at }),
    kind: codec.kind,
    payload: codec.encode(envelope.record),
  });
}

const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** A run-log line's members. */
const ENVELOPE_FIELDS = ["schema", "run_id", "seq", "at", "kind", "payload"];
/** A prepared transition's members: a line's without `at`. */
const PREPARED_FIELDS = ["schema", "run_id", "seq", "kind", "payload"];

/**
 * Decode one run-log line into a validated envelope.
 *
 * `data` is one complete JSON object, as text or UTF-8 bytes, without a trailing newline. The
 * envelope's `schema` is checked before anything else, so an older log is named whatever else
 * the line holds; the record is built through its constructor, so its checks apply. A line
 * without `at` (the text of an envelope no log has appended, which the engine prepares) reads
 * with `at: null`; the log readers refuse it.
 *
 * @throws RunLogSchemaError when the schema isn't `SCHEMA_VERSION`.
 * @throws RangeError when the line isn't JSON yian reads (`invalid run-record JSON`, with the
 *   reader's error as `cause`), the kind is unknown, an object has missing or extra fields, a
 *   string is empty, a counter isn't a safe integer, or `at` isn't a UTC time in the form a log
 *   writes.
 * @throws TypeError when `data` is neither text nor bytes, or a field has the wrong JSON type.
 * @throws JSONDecodeError, the reader's error unchanged, when a route's embedded `value_json`
 *   isn't JSON yian reads.
 */
export function decodeRecord(data: string | Uint8Array): RecordEnvelope {
  return decodeLine(data, false);
}

/**
 * Decode one line as `decodeRecord` does; with `requireAt`, as a log reader does, refusing a line
 * without `at`.
 *
 * @throws as `decodeRecord`.
 */
function decodeLine(data: string | Uint8Array, requireAt: boolean): RecordEnvelope {
  const { runId, seq, at, kind, payload } = decodeWire(data, requireAt);
  return new RecordEnvelope(SCHEMA_VERSION, runId, seq, recordFromPayload(kind, payload), at);
}

/** A run-log line's envelope members, checked; the payload is unchecked. */
type WireEnvelope = { runId: string; seq: number; at: string | null; kind: string; payload: JsonObject };

/**
 * Decode one run-log line's envelope without building its record: `decodeRecord`'s checks on
 * everything but the payload's contents. `requireAt` false reads a missing `at` as `null`.
 *
 * @throws RunLogSchemaError, RangeError, TypeError as `decodeRecord` does for the envelope.
 */
function decodeWire(data: string | Uint8Array, requireAt: boolean): WireEnvelope {
  let text: string;
  if (typeof data === "string") {
    text = data;
  } else if (data instanceof Uint8Array) {
    try {
      // The BOM is kept, so the reader refuses it.
      text = UTF8.decode(data);
    } catch (error) {
      throw new YianRangeError("invalid run-record JSON", { cause: error });
    }
  } else {
    throw new YianTypeError("decodeRecord expects a string or a Uint8Array");
  }
  let raw: JsonValue;
  try {
    raw = parseJson(text, "codec");
  } catch (error) {
    if (error instanceof JSONDecodeError) throw new YianRangeError("invalid run-record JSON", { cause: error });
    throw error;
  }
  const envelope = wireObject(raw, "run-record envelope");
  if (Object.hasOwn(envelope, "schema")) requireWireSchema(envelope["schema"]);
  const timed = requireAt || Object.hasOwn(envelope, "at");
  requireFields(envelope, timed ? ENVELOPE_FIELDS : PREPARED_FIELDS, "run-record envelope");
  const runId = requireName(envelope["run_id"], "run-record envelope run_id");
  const seq = wireInt(envelope["seq"], "run-record envelope seq");
  const at = timed ? requireRecordTime(envelope["at"]) : null;
  const kind = requireText(envelope["kind"], "run-record envelope kind");
  if (!CODEC_BY_KIND.has(kind)) {
    throw new YianRangeError(`run-record kind ${reprText(kind)} is unsupported in schema ${SCHEMA_VERSION}`);
  }
  const payload = wireObject(envelope["payload"], "run-record envelope payload");
  return { runId, seq, at, kind, payload };
}

/**
 * Return the node a record of wire kind `kind` is about: its `node_id`, a growth's `spawner_id`
 * or a failure's `node_id`; `null` for a record about no one node.
 *
 * @throws TypeError, RangeError when that id isn't a non-empty string.
 */
function wireNodeId(kind: string, payload: JsonObject): string | null {
  return CODEC_BY_KIND.get(kind)?.nodeId?.(payload, `${kind} payload`) ?? null;
}

/** What `decodeRecordHeader` reads of a run-log line. */
export interface RecordHeader {
  /** The record's sequence number. */
  readonly seq: number;
  /** The record's wire kind, such as `node_step`. */
  readonly kind: string;
  /** A `node_step`'s node and step number; `null` for every other kind. */
  readonly step: { readonly node: string; readonly n: number } | null;
  /** A `node_failed`'s flow call scope, which the failure ends; `null` when it fails the run, and for every other kind. */
  readonly scope: string | null;
}

/**
 * Read one run-log line's seq and kind, a step's node and number, and a failure's flow call
 * scope, without building its record: the envelope is checked as `decodeRecord` checks it, and of
 * the payload only what is read.
 *
 * @throws RunLogSchemaError, RangeError, TypeError as `decodeRecord` does for the envelope, and
 *   when a step's node id or number, or a failure's scope, isn't valid.
 */
export function decodeRecordHeader(data: string | Uint8Array): RecordHeader {
  const { seq, kind, payload } = decodeWire(data, false);
  if (kind === "node_failed") {
    const scope = payload["scope"] ?? null;
    return { seq, kind, step: null, scope: scope === null ? null : requireName(scope, "node_failed payload scope") };
  }
  if (kind !== "node_step") return { seq, kind, step: null, scope: null };
  const label = "node_step payload";
  return { seq, kind, step: { node: payloadNodeId(payload, label), n: wireInt(payload["n"], `${label} n`) }, scope: null };
}

/**
 * An ordered, append-only owner of validated record envelopes for one run.
 *
 * `close` must be idempotent. An engine borrows a log and never closes it; the run boundary or
 * the direct caller owns it (`using`).
 */
export interface RunLog {
  /** The sole non-empty run id this log accepts. */
  readonly runId: string;
  /** The durable JSONL path, or `null` for a process-local log. */
  readonly path: string | null;
  /** The zero-based sequence the next successful append receives. */
  readonly nextSequence: number;
  /** Iterate the validated envelopes in contiguous sequence order. */
  [Symbol.iterator](): Iterator<RecordEnvelope>;
  /** Return the validated envelopes in sequence order, as a fresh frozen array. */
  records(): readonly RecordEnvelope[];
  /**
   * Validate `record`, append it under `nextSequence` with the time the log's clock reads, and
   * return its retained envelope.
   */
  append(record: RunRecord): RecordEnvelope;
  /** Release owned resources; repeated calls do nothing. */
  close(): void;
  /** Close the log. */
  [Symbol.dispose](): void;
}

/** Whether `log` has the `RunLog` members the engine reads. */
export function isRunLog(log: unknown): log is RunLog {
  const candidate = log as Partial<RunLog> | null;
  return (
    typeof candidate === "object" &&
    candidate !== null &&
    typeof candidate.append === "function" &&
    typeof candidate.runId === "string" &&
    typeof candidate.nextSequence === "number"
  );
}

/** How a run log stamps its records. */
export interface RunLogOptions {
  /**
   * The clock each append reads its record's `at` from, in epoch milliseconds; `Date.now` by
   * default. Tests and the run boundary inject theirs.
   */
  clock?: (() => number) | null;
}

/**
 * Return `options.clock`, or `Date.now` without one.
 *
 * @throws TypeError when the clock isn't a function.
 */
function logClock(options: RunLogOptions): () => number {
  const clock = options.clock ?? Date.now;
  if (typeof clock !== "function") throw new YianTypeError("run log clock must be a function or null");
  return clock;
}

/**
 * A process-local, ordered authority for one run's canonical records.
 *
 * The log retains the codec round trip of every appended record. Closing refuses later appends
 * but keeps the records iterable, so a caller can inspect a completed result after disposing it.
 */
export class MemoryRunLog implements RunLog {
  /** The sole run id this log accepts. */
  readonly runId: string;
  /** Always `null`: this log has no durable file. */
  readonly path = null;
  readonly #clock: () => number;
  #records: RecordEnvelope[] = [];
  #closed = false;

  /**
   * Create an empty, zero-based log for one run id.
   *
   * @param options.clock The clock appends read their times from (default `Date.now`).
   * @throws RangeError when `runId` isn't a non-empty string or holds a lone surrogate.
   * @throws TypeError when the clock isn't a function.
   */
  constructor(runId: string, options: RunLogOptions = {}) {
    this.runId = validatedRunId(runId);
    this.#clock = logClock(options);
  }

  /**
   * Reopen a detached canonical prefix without renumbering its records; the next append gets
   * the sequence after the last record.
   *
   * @param options.clock The clock later appends read their times from (default `Date.now`).
   * @throws RangeError when `records` isn't a non-empty array, an envelope has no `at`, or the
   *   envelopes don't share one run id with contiguous sequences from 0.
   * @throws TypeError when an item isn't exactly a `RecordEnvelope`, or the clock isn't a function.
   */
  static fromRecords(records: readonly RecordEnvelope[], options: RunLogOptions = {}): MemoryRunLog {
    if (!Array.isArray(records) || records.length === 0) {
      throw new YianRangeError("reopening requires a nonempty record array");
    }
    if (!records.every((envelope) => isExactly(envelope, RecordEnvelope))) {
      throw new YianTypeError("reopening requires exact RecordEnvelope values");
    }
    // Every record a log holds was stamped when a log appended it.
    const canonical = records.map((envelope) => decodeLine(encodeRecord(envelope), true));
    const runId = canonical[0]!.runId;
    if (canonical.some((envelope, sequence) => envelope.runId !== runId || envelope.seq !== sequence)) {
      throw new YianRangeError("reopened prefix must have one run and contiguous sequences");
    }
    const log = new MemoryRunLog(runId, options);
    log.#records = canonical;
    return log;
  }

  /** The sequence the next successful append receives. */
  get nextSequence(): number {
    return this.#records.length;
  }

  /** Iterate the records retained when the iteration starts. */
  [Symbol.iterator](): Iterator<RecordEnvelope> {
    return [...this.#records][Symbol.iterator]();
  }

  records(): readonly RecordEnvelope[] {
    return Object.freeze([...this.#records]);
  }

  /**
   * Append `record` under `nextSequence`, stamped with the clock's time, and return its retained
   * envelope.
   *
   * @throws Error when the log is closed.
   * @throws RangeError, TypeError the envelope's and the codec's errors, and a clock reading that
   *   isn't a time (`formatRecordTime`); the log is unchanged.
   */
  append(record: RunRecord): RecordEnvelope {
    if (this.#closed) throw new Error("run log is closed");
    const [, retained] = canonicalEnvelope(record, this.runId, this.nextSequence, this.#clock);
    this.#records.push(retained);
    return retained;
  }

  close(): void {
    this.#closed = true;
  }

  [Symbol.dispose](): void {
    this.close();
  }
}

const UTF8_ENCODER = new TextEncoder();

/**
 * What a caller kept of a log it closed, so `JsonlRunLog.resume` can reopen the file without reading
 * it while the file is still the one it left: its first record, the seq of its last, and the
 * file's size, device, inode and mtime (ns) at close.
 */
export interface KnownRunLog {
  readonly first: RecordEnvelope;
  readonly lastSeq: number;
  readonly size: bigint;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly mtimeNs: bigint;
}

/**
 * An exclusively locked, append-and-fsync JSONL log for one run.
 *
 * Built only by `create` or `resume`. The log holds the non-blocking exclusive lock on its
 * sibling `<path>.lock` for its whole life, and keeps its validated records in memory, so they
 * stay iterable after `close`; but one resumed from a known prefix reads that prefix only when
 * its records are first read, which must be before `close`.
 */
export class JsonlRunLog implements RunLog {
  /** The sole run id this log accepts. */
  readonly runId: string;
  /** The JSONL path, as given to `create` or `resume`. */
  readonly path: string;
  readonly #fd: number;
  readonly #lock: FileLock;
  readonly #clock: () => number;
  /** The records read or appended; after `#unread`'s records, while those aren't read yet. */
  #records: RecordEnvelope[];
  /** A known prefix not read yet: its first record, its record count and its size in bytes. */
  #unread: { first: RecordEnvelope; count: number; size: number } | null = null;
  #prefixSize: number;
  #closed = false;
  /**
   * The error of the failed append that poisoned the log, or `null`. The error is wrapped as
   * `{ error }` so even a thrown `undefined` poisons the log.
   */
  #failure: { error: unknown } | null = null;

  /** Adopt a locked descriptor and its validated complete prefix of `prefixSize` bytes. */
  private constructor(
    path: string,
    runId: string,
    fd: number,
    lock: FileLock,
    clock: () => number,
    records: RecordEnvelope[],
    prefixSize: number,
  ) {
    this.path = path;
    this.runId = runId;
    this.#fd = fd;
    this.#lock = lock;
    this.#clock = clock;
    this.#records = records;
    this.#prefixSize = prefixSize;
  }

  /**
   * Create a new owner-only (0600) log at `path`, lock it, and sync its folder so the new file
   * survives a power loss. An existing path is never replaced. A failure after the file is created
   * closes it and releases the lock; the empty file stays.
   *
   * @param options.clock The clock appends read their times from (default `Date.now`).
   * @throws RangeError when `runId` isn't a non-empty string or holds a lone surrogate; nothing
   *   is created then.
   * @throws TypeError when the clock isn't a function; nothing is created then.
   * @throws Error `run log <path> is locked by another writer (is the run still active?)`, with
   *   the busy `FileLockError` as `cause`.
   * @throws the `fs` error (`code` `EEXIST` for an existing path, or the folder sync's), and other
   *   `lockFile` errors.
   */
  static create(path: string, runId: string, options: RunLogOptions = {}): JsonlRunLog {
    const canonicalRunId = validatedRunId(runId);
    const clock = logClock(options);
    const { O_CREAT, O_EXCL, O_RDWR } = fs.constants;
    const fd = fs.openSync(path, O_RDWR | O_CREAT | O_EXCL, 0o600);
    let lock: FileLock | undefined;
    try {
      // The open's mode is masked by the umask.
      fs.fchmodSync(fd, 0o600);
      lock = lockRunLog(path, fd);
      syncFolder(dirname(path));
      return new JsonlRunLog(path, canonicalRunId, fd, lock, clock, [], 0);
    } catch (error) {
      releaseAfterFailure(fd, lock);
      throw error;
    }
  }

  /**
   * Lock, repair and reopen the existing log at `path`.
   *
   * The lock is taken before the first read. Bytes after the last newline are never records,
   * even when they form valid JSON; they are truncated and synced only after the complete lines
   * decode as a non-empty log, so a rejected file is left unchanged. Any failure closes the file
   * and releases the lock.
   *
   * With `known`, a file whose size, device, inode and mtime still match it isn't read: the log
   * continues after `known.lastSeq`, and its records are read and checked as above only when
   * something first reads them. A file that doesn't match is read as without it.
   *
   * @param options.clock The clock appends read their times from (default `Date.now`). The
   *   records read keep the times they were written with.
   * @param options.known What the caller kept of the log when it last closed it.
   * @throws RangeError when the file holds no complete line (`cannot resume an empty run log:
   *   <path>`) or a complete line isn't a valid record, or the records don't share one run id with
   *   contiguous sequences from 0 (the message names `path`, the line and its seq).
   * @throws TypeError when the clock isn't a function; the file isn't opened then.
   * @throws Error the busy message, as `create`; `run log <path> was replaced while being opened`
   *   when `path` stops naming the opened file before the lock is taken.
   * @throws Error (code `EINVAL`, `EINVAL: not a regular file, open '<path>'`) when `path` is a
   *   symlink, a FIFO or a device, or (`EINVAL: has more than one link, open '<path>'`) when the
   *   file has another link; it is never read, and no lock file is created.
   * @throws the `fs` error (`code` `ENOENT` for a missing log, `EISDIR` for a folder, neither of
   *   which creates a lock file) and other `lockFile` errors.
   */
  static resume(path: string, options: RunLogOptions & { known?: KnownRunLog | null } = {}): JsonlRunLog {
    const clock = logClock(options);
    // Checked before the lock, so a symlink, a FIFO or a device gets no lock file beside it.
    const fd = openRegular(path, fs.constants.O_RDWR);
    let lock: FileLock | undefined;
    try {
      lock = lockRunLog(path, fd);
      const known = options.known ?? null;
      if (known !== null) {
        const stat = fs.fstatSync(fd, { bigint: true });
        if (stat.size === known.size && stat.dev === known.dev && stat.ino === known.ino && stat.mtimeNs === known.mtimeNs) {
          const size = Number(stat.size);
          const log = new JsonlRunLog(path, known.first.runId, fd, lock, clock, [], size);
          log.#unread = { first: known.first, count: known.lastSeq + 1, size };
          return log;
        }
      }
      const data = fs.readFileSync(fd);
      const completeEnd = data.lastIndexOf(0x0a) + 1;
      const records = decodeCompletePrefix(data.subarray(0, completeEnd), path);
      if (records.length === 0) throw new YianRangeError(`cannot resume an empty run log: ${path}`);
      if (completeEnd !== data.length) {
        fs.ftruncateSync(fd, completeEnd);
        fs.fsyncSync(fd);
      }
      return new JsonlRunLog(path, records[0]!.runId, fd, lock, clock, records, completeEnd);
    } catch (error) {
      releaseAfterFailure(fd, lock);
      throw error;
    }
  }

  /** The sequence the next successful append receives. */
  get nextSequence(): number {
    return (this.#unread?.count ?? 0) + this.#records.length;
  }

  /** The log's first record, read without reading the others. */
  first(): RecordEnvelope | undefined {
    return this.#unread?.first ?? this.#records[0];
  }

  /** Iterate the records retained when the iteration starts. */
  [Symbol.iterator](): Iterator<RecordEnvelope> {
    return [...this.#read()][Symbol.iterator]();
  }

  records(): readonly RecordEnvelope[] {
    return Object.freeze([...this.#read()]);
  }

  /**
   * Return every record, reading the known prefix first if it isn't read yet.
   *
   * @throws Error when the log closed before its prefix was read.
   * @throws RangeError as `resume` does for a line it can't read, and when the prefix holds
   *   another number of records than it was known to.
   */
  #read(): RecordEnvelope[] {
    const unread = this.#unread;
    if (unread === null) return this.#records;
    if (this.#closed) throw new Error(`run log ${this.path} closed before its records were read`);
    const data = Buffer.alloc(unread.size);
    for (let at = 0; at < unread.size; ) {
      const count = fs.readSync(this.#fd, data, at, unread.size - at, at);
      if (count === 0) throw new YianRangeError(`run log ${this.path} is shorter than its known ${unread.size} bytes`);
      at += count;
    }
    const prefix = decodeCompletePrefix(data, this.path);
    if (prefix.length !== unread.count || prefix[0]!.runId !== this.runId) {
      throw new YianRangeError(`run log ${this.path} doesn't hold the ${unread.count} records it was known to`);
    }
    this.#records = [...prefix, ...this.#records];
    this.#unread = null;
    return this.#records;
  }

  /**
   * Append `record` as one complete line under `nextSequence`, and retain it only after the
   * file is synced.
   *
   * A failed write or sync truncates the file back to the prior complete prefix and syncs it,
   * and poisons the log: every later append throws, and the lock stays held until `close`.
   *
   * @throws Error `run log is closed`; `run log <path> refuses appends after a failed append`,
   *   with the failed append's error as `cause`; `short run-log write: wrote K of N bytes` when
   *   a write makes no progress.
   * @throws RangeError, TypeError the envelope's and the codec's errors, and a clock reading that
   *   isn't a time (`formatRecordTime`), before anything is written; they don't poison the log.
   * @throws the `fs` error of a failed write or sync, or, when the rollback fails too,
   *   `AggregateError` `run log <path> append failed and its rollback also failed` holding that
   *   error and the rollback's errors.
   */
  append(record: RunRecord): RecordEnvelope {
    if (this.#closed) throw new Error("run log is closed");
    if (this.#failure !== null) {
      throw new Error(`run log ${this.path} refuses appends after a failed append`, { cause: this.#failure.error });
    }
    const [line, retained] = canonicalEnvelope(record, this.runId, this.nextSequence, this.#clock);
    const bytes = UTF8_ENCODER.encode(`${line}\n`);
    try {
      for (let written = 0; written < bytes.length; ) {
        const count = fs.writeSync(this.#fd, bytes, written, bytes.length - written, this.#prefixSize + written);
        // A write that makes no progress would loop forever.
        if (count === 0) throw new Error(`short run-log write: wrote ${written} of ${bytes.length} bytes`);
        written += count;
      }
      fs.fsyncSync(this.#fd);
    } catch (error) {
      // Poisoned even after a clean rollback: the failed append ends the run as a host error.
      // A failed rollback can leave the line on disk: a resume drops a partial line but keeps a
      // complete one, even though its fsync failed.
      this.#failure = { error };
      const rollbackErrors = rollbackAppend(this.#fd, this.#prefixSize);
      if (rollbackErrors.length > 0) {
        throw new AggregateError(
          [error, ...rollbackErrors],
          `run log ${this.path} append failed and its rollback also failed`,
        );
      }
      throw error;
    }
    this.#records.push(retained);
    this.#prefixSize += bytes.length;
    return retained;
  }

  /** Close the file and release the lock once; the records stay iterable. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    release(this.#fd, this.#lock);
  }

  [Symbol.dispose](): void {
    this.close();
  }
}

/**
 * Read a run log's complete prefix: every newline-terminated record, without taking the writer's
 * lock and without changing the file. An incomplete last line is ignored; an empty file or one
 * without a complete line gives no records.
 *
 * @param options.maxLineBytes The most bytes a line may hold, as `iterRunRecords` takes it.
 * @throws RunLogSchemaError when a record's schema isn't `SCHEMA_VERSION`.
 * @throws RunLogChangedError when the file shrank while it was read.
 * @throws RunLogLineTooLongError when a complete line is longer than `maxLineBytes`.
 * @throws RangeError when a complete line isn't a valid record, or the records don't share one
 *   run id with contiguous sequences from 0; the message names `path`, the line and its seq.
 */
export function readRunLog(path: string, options: Pick<IterRunRecordsOptions, "maxLineBytes"> = {}): RecordEnvelope[] {
  return Array.from(iterRunRecords(path, { maxLineBytes: options.maxLineBytes ?? null }), (entry) => entry.envelope);
}

/** The bytes `iterRunRecords` asks for in one read. */
const READ_CHUNK_BYTES = 1 << 16;

/** One record `iterRunRecords` read, and where its line sits in the file. */
export interface RunLogEntry<E extends RecordEnvelope | null = RecordEnvelope> {
  /** The record's sequence number. */
  readonly seq: number;
  /** The byte offset where the record's line starts; pass it as `beforeOffset` to read the records before it. */
  readonly offset: number;
  /** The byte offset just past the line's newline; pass it as `afterOffset` to read on from it. */
  readonly end: number;
  /** The run id the envelope names. */
  readonly runId: string;
  /**
   * When the log appended the record, as `RecordEnvelope.at`: a UTC RFC 3339 time with
   * milliseconds. Times aren't guaranteed to increase; `seq` is the order.
   */
  readonly at: string;
  /** The record's wire kind, such as `node_started`. */
  readonly kind: string;
  /**
   * The node the record is about: the `node_id` of a node's start, step, pool commit, success,
   * route, wait or wake, the spawner of a growth, the node of a failure; `null` for a run or stop
   * record, and for a `run_failed` even though its failure names a node.
   */
  readonly nodeId: string | null;
  /** The validated envelope; `null` when read with `payloads: false`. */
  readonly envelope: E;
}

/** How `iterRunRecords` reads a log. */
export interface IterRunRecordsOptions {
  /**
   * Start at this byte offset, the `end` of a record read before; 0 (the default) reads from the
   * start. It must be the end of a line.
   */
  afterOffset?: number;
  /** Yield only records of these wire kinds; every line's envelope is still checked. */
  kinds?: Iterable<string> | null;
  /**
   * `false` checks each line's envelope and node id without validating its payload, and yields
   * `envelope: null`; `true` (the default) builds each record.
   */
  payloads?: boolean;
  /** The run id of the record that ends at `afterOffset`, which the next record must name. */
  runId?: string | null;
  /** The seq of the record that ends at `afterOffset`; the next record must be `afterSeq + 1`. */
  afterSeq?: number | null;
  /**
   * The most bytes a line may hold, without its newline; a longer line throws
   * `RunLogLineTooLongError` instead of being parsed. `null` (the default) sets no limit.
   */
  maxLineBytes?: number | null;
}

/**
 * Stream the records of the run log at `path`, without taking the writer's lock and without
 * changing the file, so a host can read a log another process is writing.
 *
 * The file is read in chunks of 64 KiB, so memory is bounded by the largest line, or, given
 * `maxLineBytes`, by a small multiple of that limit: a longer line is read up to its newline
 * but not kept, its nesting only counted past the few levels the scan needs, and
 * throws `RunLogLineTooLongError`, which names it and what a scan of its bytes read of its seq,
 * run id, kind and node id. The seq and run id it names are checked as any record's are. To go
 * on, read from its `end`, passing its `runId` and `seq` as `runId` and `afterSeq`. Reading stops
 * at the end of the file; an unterminated last line, which a writer may still be finishing, is
 * not yielded, and a later call reads on from the last entry: a host saves its `end`, `runId`
 * and `seq` and passes them as `afterOffset`, `runId` and `afterSeq`.
 *
 * A record yielded while a writer runs may later be rolled back by that writer's failed append.
 * The next call throws `RunLogChangedError` if the file hasn't since grown past the offset;
 * otherwise the offset may no longer be a line end, or may fall among other records, and only
 * `runId` and `afterSeq` catch that: the first record read must name `runId` and have seq
 * `afterSeq + 1`, and the offset must still end a line. On `RunLogChangedError`, read from 0.
 *
 * From the start, each record's seq must be its line's index; after an offset, `afterSeq` (or,
 * without it, the first record read) sets the count. Every record must name the first one's run
 * id. A record of an unwanted kind is checked as with `payloads: false`, and not yielded. This is
 * a generator: the file is opened, and bad options and a missing file are thrown, when the first
 * entry is asked for, and the file is closed when the iteration ends.
 *
 * @param path The JSONL run log's path.
 * @param options.afterOffset The byte offset to start at.
 * @param options.kinds The wire kinds to yield; every kind by default.
 * @param options.payloads Whether to build and validate each record.
 * @param options.runId The run id of the record that ends at `afterOffset`.
 * @param options.afterSeq The seq of the record that ends at `afterOffset`.
 * @param options.maxLineBytes The most bytes a line may hold.
 * @returns A generator of `{ seq, offset, end, runId, at, kind, nodeId, envelope }`.
 * @throws RunLogSchemaError when a record's schema isn't `SCHEMA_VERSION`; the message names the
 *   line.
 * @throws RunLogChangedError when the file is shorter than where the reader got to (`afterOffset`
 *   or the end of the last line read), or, given `runId` or `afterSeq`, the offset no longer ends
 *   a line or the first record read doesn't continue the saved one.
 * @throws RunLogLineTooLongError when a complete line is longer than `maxLineBytes`; the message
 *   names `path`, the line (or, after an offset, the byte) and the limit.
 * @throws RangeError when `afterOffset`, `afterSeq`, `runId` or `maxLineBytes` isn't valid, `runId` or `afterSeq`
 *   is given without an `afterOffset`, `afterOffset` isn't the end of a line, `kinds` names a kind
 *   no record has, or a complete line isn't a valid record, breaks the seq count or names another
 *   run id; the message names `path` and the line (or, after an offset, the byte).
 * @throws Error (code `EINVAL`, `EINVAL: not a regular file, open '<path>'`) when `path` isn't a
 *   regular file (a symlink, a FIFO, a device or a folder), or (`EINVAL: has more than one link,
 *   open '<path>'`) when the file has another link; it is never read.
 * @throws Error (code `ENOENT`) when `path` doesn't exist, and the `fs` error of a failed read.
 */
export function iterRunRecords(
  path: string,
  options?: IterRunRecordsOptions & { payloads?: true },
): Generator<RunLogEntry, void, undefined>;
export function iterRunRecords(
  path: string,
  options: IterRunRecordsOptions & { payloads: false },
): Generator<RunLogEntry<null>, void, undefined>;
export function iterRunRecords(
  path: string,
  options?: IterRunRecordsOptions,
): Generator<RunLogEntry<RecordEnvelope | null>, void, undefined>;
export function* iterRunRecords(
  path: string,
  options: IterRunRecordsOptions = {},
): Generator<RunLogEntry<RecordEnvelope | null>, void, undefined> {
  const {
    afterOffset = 0,
    kinds = null,
    payloads = true,
    runId: afterRunId = null,
    afterSeq = null,
    maxLineBytes = null,
  } = options;
  checkCursor(["afterOffset", "afterSeq"], afterOffset, afterSeq, afterRunId);
  checkMaxLineBytes(maxLineBytes);
  const continuing = afterRunId !== null || afterSeq !== null;
  if (continuing && afterOffset === 0) {
    throw new YianRangeError("runId and afterSeq describe the record before afterOffset, so they need one");
  }
  const wanted = wantedKinds(kinds);
  const build = (kind: string) => payloads && (wanted === null || wanted.has(kind));
  const fd = openRegular(path, fs.constants.O_RDONLY);
  try {
    const shrank = (size: number, at: number) => logShrank(path, size, at);
    const discontinued = (reason: string) =>
      new RunLogChangedError(
        `run log ${path} doesn't continue the records read before byte ${afterOffset}: ${reason}; it was truncated or replaced`,
      );
    const size = fs.fstatSync(fd).size;
    if (afterOffset > size) throw shrank(size, afterOffset);
    if (afterOffset > 0) {
      const before = new Uint8Array(1);
      if (fs.readSync(fd, before, 0, 1, afterOffset - 1) === 0) throw shrank(fs.fstatSync(fd).size, afterOffset);
      if (before[0] !== 0x0a) {
        if (continuing) throw discontinued("it isn't the end of a line");
        throw new YianRangeError(`afterOffset ${afterOffset} isn't the end of a line in run log ${path}`);
      }
    }
    // `lineStart` is the end of the last complete line; `parts` hold the bytes read past it, and
    // `pending` counts them. Past `maxLineBytes`, `parts` are dropped and `scanner` reads on.
    let lineStart = afterOffset;
    let position = afterOffset;
    let parts: Uint8Array[] = [];
    let pending = 0;
    let scanner: LineHeaderScanner | null = null;
    let expected: number | null = afterOffset === 0 ? 0 : afterSeq === null ? null : afterSeq + 1;
    let runId: string | null = afterRunId;
    // Whether the next record is the first after a saved offset, which must continue it.
    let checkContinues = continuing;
    const gather = (bytes: Uint8Array) => {
      pending += bytes.length;
      if (scanner !== null) {
        scanner.feed(bytes);
      } else if (maxLineBytes !== null && pending > maxLineBytes) {
        scanner = new LineHeaderScanner(maxLineBytes);
        for (const part of parts) scanner.feed(part);
        scanner.feed(bytes);
        parts = [];
      } else {
        parts.push(bytes);
      }
    };
    /** Check that `record`, the first read after a saved offset, continues the saved one. */
    const checkContinued = (record: { readonly seq: number; readonly runId: string }) => {
      checkContinues = false;
      const reason = cursorMismatch(record, afterSeq === null ? null : expected, afterRunId);
      if (reason !== null) throw discontinued(reason);
    };
    for (;;) {
      const chunk = new Uint8Array(READ_CHUNK_BYTES);
      const count = fs.readSync(fd, chunk, 0, READ_CHUNK_BYTES, position);
      if (count === 0) {
        // A writer cuts an incomplete tail, or a complete line whose append failed
        // (`rollbackAppend`); a cut below `lineStart` took a line this reader already yielded.
        const now = fs.fstatSync(fd).size;
        if (now < lineStart) throw shrank(now, lineStart);
        return;
      }
      position += count;
      const data = chunk.subarray(0, count);
      let start = 0;
      for (let newline = data.indexOf(0x0a); newline !== -1; newline = data.indexOf(0x0a, start)) {
        gather(data.subarray(start, newline));
        start = newline + 1;
        const offset = lineStart;
        const length = pending;
        lineStart += length + 1;
        pending = 0;
        let where = `run log ${path} byte ${offset}`;
        if (afterOffset === 0) where = lineWhere(path, expected!);
        else if (expected !== null) where += ` (seq ${expected})`;
        if (scanner !== null) {
          // A cast: TypeScript doesn't see `gather` set `scanner`.
          const header = (scanner as LineHeaderScanner).header();
          scanner = null;
          const { seq, runId: lineRunId } = header;
          if (seq !== null && lineRunId !== null) {
            if (checkContinues) checkContinued({ seq, runId: lineRunId });
            checkedLine(where, { seq, runId: lineRunId }, expected, runId);
          }
          throw lineTooLong(where, { offset, end: lineStart, length, limit: maxLineBytes!, ...header });
        }
        const line = parts.length === 1 ? parts[0]! : Buffer.concat(parts);
        parts = [];
        const { wire, nodeId, envelope } = readLine(line, where, build);
        if (checkContinues) checkContinued(wire);
        runId = checkedLine(where, wire, expected, runId);
        expected = wire.seq + 1;
        if (wanted !== null && !wanted.has(wire.kind)) continue;
        yield { seq: wire.seq, offset, end: lineStart, runId, at: wire.at!, kind: wire.kind, nodeId, envelope };
      }
      if (start < data.length) gather(data.subarray(start));
    }
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Return where each record's line starts in the run log at `path`, by seq: a header scan
 * (`iterRunRecords` with `payloads: false`) that takes no lock, so it reads a log another process
 * is writing. A reader reads the record at seq `k` with `iterRunRecords(path, {afterOffset:
 * offsets[k]})`.
 *
 * @param options.maxLineBytes The most bytes a line may hold, as `iterRunRecords` takes it.
 * @throws the errors of `iterRunRecords`.
 */
export function runRecordOffsets(path: string, options: Pick<IterRunRecordsOptions, "maxLineBytes"> = {}): number[] {
  const maxLineBytes = options.maxLineBytes ?? null;
  return Array.from(iterRunRecords(path, { payloads: false, maxLineBytes }), (entry) => entry.offset);
}

/** How `iterRunRecordsBackwards` reads a log. */
export interface IterRunRecordsBackwardsOptions extends Pick<IterRunRecordsOptions, "kinds" | "payloads" | "maxLineBytes"> {
  /**
   * Read the records before this byte offset, the `offset` of a record read before; it must be
   * the start of a line. `null` (the default) reads from the end.
   */
  beforeOffset?: number | null;
  /** The run id of the record at `beforeOffset`, which the record before it must name. */
  runId?: string | null;
  /** The seq of the record at `beforeOffset`; the record before it must be `beforeSeq - 1`. */
  beforeSeq?: number | null;
}

/**
 * Stream the records of the run log at `path` newest first, each as `iterRunRecords` yields it,
 * without taking the writer's lock and without changing the file, so a host can show a long
 * run's latest records without reading the whole log.
 *
 * The file is read back from its end in chunks of 64 KiB, with memory bounded as `iterRunRecords`
 * bounds it: a line over `maxLineBytes` is measured, not kept, then scanned for its envelope, and
 * throws `RunLogLineTooLongError`. An unterminated last line, which a writer may still be
 * finishing, is not yielded. Each entry's `offset` is the cursor for the next older page: pass the
 * oldest entry's `offset`, `runId` and `seq` (or a long line's, from its error) as `beforeOffset`,
 * `runId` and `beforeSeq`. To follow records appended later, read forward with `iterRunRecords`
 * from the newest entry's `end`, passing its `runId` and `seq` as `runId` and `afterSeq`, which
 * catches a newest record a writer rolled back.
 *
 * It vouches only for the lines it reads: each is a valid record, their seqs count down by one in
 * one run, and the first line, if the read gets there, has seq 0. Without `runId`, the newest line
 * sets the run id, so a newest line of another run is reported at the line before it. Damage in
 * lines it doesn't read isn't seen; a read from the start, as `yian status` makes, finds it. A
 * call throws
 * `RunLogChangedError` when the file is shorter than `beforeOffset`, and, given `runId` or
 * `beforeSeq`, when `beforeOffset` no longer starts a line or the record before it doesn't lead to
 * the saved one; a read that gets to the start throws it when the file lost the newest line read.
 * On `RunLogChangedError`, read from the end again. Like `iterRunRecords`, this is a generator:
 * bad options and a missing file are thrown when the first entry is asked for.
 *
 * @param path The JSONL run log's path.
 * @param options.beforeOffset The byte offset to read back from; the end by default.
 * @param options.kinds The wire kinds to yield; every kind by default.
 * @param options.payloads Whether to build and validate each record.
 * @param options.runId The run id of the record at `beforeOffset`.
 * @param options.beforeSeq The seq of the record at `beforeOffset`.
 * @param options.maxLineBytes The most bytes a line may hold.
 * @returns A generator of `iterRunRecords`' entries, newest first.
 * @throws RunLogChangedError as said above, and when the file shrinks while it is read.
 * @throws RunLogLineTooLongError when a complete line is longer than `maxLineBytes`; the message
 *   names `path`, the line's byte and the limit.
 * @throws RangeError when an option isn't valid, `runId` or `beforeSeq` is given without a
 *   `beforeOffset`, only one of `beforeSeq` and `beforeOffset` is 0, `beforeOffset` isn't the start
 *   of a line, `kinds` names a kind no record has, or a line read isn't a valid record, breaks the
 *   seq count or names another run id; the message names `path` and the line's byte.
 * @throws RunLogSchemaError, and the errors of opening and reading `path`, as `iterRunRecords`.
 */
export function iterRunRecordsBackwards(
  path: string,
  options?: IterRunRecordsBackwardsOptions & { payloads?: true },
): Generator<RunLogEntry, void, undefined>;
export function iterRunRecordsBackwards(
  path: string,
  options: IterRunRecordsBackwardsOptions & { payloads: false },
): Generator<RunLogEntry<null>, void, undefined>;
export function iterRunRecordsBackwards(
  path: string,
  options?: IterRunRecordsBackwardsOptions,
): Generator<RunLogEntry<RecordEnvelope | null>, void, undefined>;
export function* iterRunRecordsBackwards(
  path: string,
  options: IterRunRecordsBackwardsOptions = {},
): Generator<RunLogEntry<RecordEnvelope | null>, void, undefined> {
  const {
    beforeOffset = null,
    kinds = null,
    payloads = true,
    runId: savedRunId = null,
    beforeSeq = null,
    maxLineBytes = null,
  } = options;
  checkCursor(["beforeOffset", "beforeSeq"], beforeOffset ?? 0, beforeSeq, savedRunId);
  checkMaxLineBytes(maxLineBytes);
  const continuing = savedRunId !== null || beforeSeq !== null;
  if (continuing && beforeOffset === null) {
    throw new YianRangeError("runId and beforeSeq describe the record at beforeOffset, so they need one");
  }
  if (beforeSeq !== null && (beforeSeq === 0) !== (beforeOffset === 0)) {
    const where = `beforeSeq ${beforeSeq} can't be at beforeOffset ${beforeOffset}`;
    throw new YianRangeError(`a log's first record, seq 0, starts at byte 0: ${where}`);
  }
  const wanted = wantedKinds(kinds);
  const build = (kind: string) => payloads && (wanted === null || wanted.has(kind));
  const fd = openRegular(path, fs.constants.O_RDONLY);
  try {
    const discontinued = (reason: string) =>
      new RunLogChangedError(
        `run log ${path} doesn't lead to the records read from byte ${beforeOffset}: ${reason}; it was truncated or replaced`,
      );
    const size = fs.fstatSync(fd).size;
    const top = beforeOffset ?? size;
    if (top > size) throw logShrank(path, size, top);
    // Read back from `top`. `lineEnd` is the newline that ends the line being gathered, `parts`
    // hold its bytes read so far, newest first, and `pending` counts them; past `maxLineBytes`,
    // they are only counted. The bytes after the last newline below `top` are `torn`: a writer's
    // unfinished line, or none when `top` starts a line.
    let position = top;
    let lineEnd = top;
    let torn = true;
    let parts: Uint8Array[] = [];
    let pending = 0;
    // The end of the newest complete line, which the file must still reach when the read ends.
    let newest = 0;
    let expected = beforeSeq === null ? null : beforeSeq - 1;
    let runId = savedRunId;
    let checkContinues = continuing;
    const gather = (bytes: Uint8Array) => {
      pending += bytes.length;
      if (torn || (maxLineBytes !== null && pending > maxLineBytes)) parts = [];
      else if (bytes.length > 0) parts.push(bytes);
    };
    /** Check that `record`, the line at `offset` (`where`), comes just before the records read after it. */
    const checkOrder = (where: string, offset: number, record: { readonly seq: number; readonly runId: string }) => {
      if (checkContinues) {
        checkContinues = false;
        const reason = cursorMismatch(record, beforeSeq === null ? null : expected, savedRunId);
        if (reason !== null) throw discontinued(reason);
      }
      runId = checkedLine(where, record, expected, runId);
      if (offset === 0) checkedLine(lineWhere(path, 0), record, 0, runId);
      else if (record.seq === 0) throw new YianRangeError(`${where}: run-log sequence mismatch: seq 0 isn't the first line`);
      expected = record.seq - 1;
    };
    /** The entry of the line gathered, which starts at `offset`; `null` for a kind not wanted. */
    const finish = (offset: number): RunLogEntry<RecordEnvelope | null> | null => {
      const end = lineEnd + 1;
      const where = `run log ${path} byte ${offset}${expected === null ? "" : ` (seq ${expected})`}`;
      if (maxLineBytes !== null && pending > maxLineBytes) {
        // Read again for its header, the line must still be the one read back; a rewrite in place moves it.
        const { header, end: found } = lineAt(fd, path, offset, end, maxLineBytes);
        if (header === null || found !== end) {
          const moved = `the line at byte ${offset} no longer ends at byte ${end}`;
          throw new RunLogChangedError(`run log ${path} changed under its reader: ${moved}; it was truncated or replaced`);
        }
        if (header.seq !== null && header.runId !== null) checkOrder(where, offset, { seq: header.seq, runId: header.runId });
        throw lineTooLong(where, { offset, end, length: pending, limit: maxLineBytes, ...header });
      }
      const line = parts.length === 1 ? parts[0]! : Buffer.concat(parts.reverse());
      const { wire, nodeId, envelope } = readLine(line, where, build);
      checkOrder(where, offset, wire);
      if (wanted !== null && !wanted.has(wire.kind)) return null;
      return { seq: wire.seq, offset, end, runId: wire.runId, at: wire.at!, kind: wire.kind, nodeId, envelope };
    };
    while (position > 0) {
      const chunk = new Uint8Array(Math.min(READ_CHUNK_BYTES, position));
      readAt(fd, chunk, position - chunk.length, path);
      if (position === top && beforeOffset !== null && chunk[chunk.length - 1] !== 0x0a) {
        if (continuing) throw discontinued("it isn't the start of a line");
        throw new YianRangeError(`beforeOffset ${beforeOffset} isn't the start of a line in run log ${path}`);
      }
      position -= chunk.length;
      let stop = chunk.length;
      for (let newline = lastNewline(chunk, stop); newline !== -1; newline = lastNewline(chunk, stop)) {
        gather(chunk.subarray(newline + 1, stop));
        stop = newline;
        if (torn) {
          torn = false;
          newest = position + newline + 1;
        } else {
          const entry = finish(position + newline + 1);
          if (entry !== null) yield entry;
        }
        lineEnd = position + newline;
        parts = [];
        pending = 0;
      }
      gather(chunk.subarray(0, stop));
    }
    if (torn) return;
    const entry = finish(0);
    if (entry !== null) yield entry;
    // A writer that rolls back a failed append cuts a line this reader may have yielded.
    const now = fs.fstatSync(fd).size;
    if (now < newest) throw logShrank(path, now, newest);
  } finally {
    fs.closeSync(fd);
  }
}

/** The last newline in `chunk` before index `stop`, or -1. */
function lastNewline(chunk: Uint8Array, stop: number): number {
  // `lastIndexOf` reads a negative start from the end, so an empty range is checked first.
  return stop === 0 ? -1 : chunk.lastIndexOf(0x0a, stop - 1);
}

/**
 * Return the record of seq `seq` in the run log at `path`, as `iterRunRecords` yields it, or `null`
 * when the log's complete lines hold none. It bisects the lines by seq, takes no lock and stores
 * nothing. Each step reads the whole line it lands on, so with lines of a few KiB it reads a few KiB
 * at each of some 14 steps for 12,000 records; a huge line costs a read of it at each step that
 * lands on it, which can add up to more than the file when one line is most of it.
 *
 * It vouches only for the lines it reads: the record is valid and has seq `seq`, but a damaged log
 * can hide a record from the bisection, which only a read from the start reports.
 *
 * @param options.maxLineBytes The most bytes a line may hold, as `iterRunRecords` takes it; a
 *   longer line on the way is passed by the seq a scan of its bytes reads.
 * @throws RunLogLineTooLongError when the record's line, or a line on the way whose seq the scan
 *   can't read, is longer than `maxLineBytes`.
 * @throws RunLogChangedError when the file shrinks while it is read.
 * @throws RangeError when `seq` or `maxLineBytes` isn't valid, or a line read isn't a valid record;
 *   the message names `path` and the line's byte.
 * @throws RunLogSchemaError, and the errors of opening and reading `path`, as `iterRunRecords`.
 */
export function runRecordAt(path: string, seq: number, options: Pick<IterRunRecordsOptions, "maxLineBytes"> = {}): RunLogEntry | null {
  const maxLineBytes = options.maxLineBytes ?? null;
  if (!Number.isSafeInteger(seq) || seq < 0) throw new YianRangeError(`seq must be a non-negative integer, got ${valueRepr(seq)}`);
  checkMaxLineBytes(maxLineBytes);
  const fd = openRegular(path, fs.constants.O_RDONLY);
  try {
    // The record's line, if the log holds it, starts in [lo, hi). Both are line starts; `hi`
    // begins as the end of the last complete line, which leaves a torn one out.
    let lo = 0;
    let hi = lineStartAt(fd, path, fs.fstatSync(fd).size, 0);
    while (lo < hi) {
      const offset = lineStartAt(fd, path, lo + Math.floor((hi - lo) / 2), lo);
      const line = lineAt(fd, path, offset, hi, maxLineBytes);
      const where = `run log ${path} byte ${offset}`;
      const found = line.bytes === null ? line.header!.seq : readLine(line.bytes, where, () => false).wire.seq;
      if (found === seq && line.bytes !== null) {
        const { wire, nodeId, envelope } = readLine(line.bytes, where, () => true);
        return { seq, offset, end: line.end, runId: wire.runId, at: wire.at!, kind: wire.kind, nodeId, envelope: envelope! };
      }
      if (found === null || found === seq) {
        throw lineTooLong(where, { offset, end: line.end, length: line.length, limit: maxLineBytes!, ...line.header! });
      }
      if (found < seq) lo = line.end;
      else hi = offset;
    }
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

/** The bytes `lineAt` and `lineStartAt` read at first, some dozen lines of a typical log; each next read doubles. */
const PROBE_BYTES = 1 << 12;

/** A line `lineAt` read: its bytes, or, past `maxLineBytes`, `null` and what a header scan of them read. */
type LineRead = {
  readonly end: number;
  readonly length: number;
  readonly bytes: Uint8Array | null;
  readonly header: ReturnType<LineHeaderScanner["header"]> | null;
};

/**
 * Read the line of the run log at `path`, open at `fd`, that starts at byte `offset`, through its
 * newline, which comes before byte `limit`.
 *
 * @throws RunLogChangedError when the file ends first, or holds no newline before `limit`.
 */
function lineAt(fd: number, path: string, offset: number, limit: number, maxLineBytes: number | null): LineRead {
  const parts: Uint8Array[] = [];
  let length = 0;
  let scanner: LineHeaderScanner | null = null;
  for (let position = offset, want = PROBE_BYTES; position < limit; want = Math.min(2 * want, READ_CHUNK_BYTES)) {
    const block = new Uint8Array(Math.min(want, limit - position));
    readAt(fd, block, position, path);
    const newline = block.indexOf(0x0a);
    const bytes = newline === -1 ? block : block.subarray(0, newline);
    length += bytes.length;
    if (scanner === null && maxLineBytes !== null && length > maxLineBytes) {
      scanner = new LineHeaderScanner(maxLineBytes);
      for (const part of parts.splice(0)) scanner.feed(part);
    }
    if (scanner === null) parts.push(bytes);
    else scanner.feed(bytes);
    if (newline !== -1) {
      const end = position + newline + 1;
      if (scanner !== null) return { end, length, bytes: null, header: scanner.header() };
      return { end, length, bytes: parts.length === 1 ? parts[0]! : Buffer.concat(parts), header: null };
    }
    position += block.length;
  }
  throw new RunLogChangedError(
    `run log ${path} changed under its reader: no line ends between bytes ${offset} and ${limit}; it was truncated or replaced`,
  );
}

/**
 * Return where the line of the run log at `path`, open at `fd`, that holds byte `at` starts: just
 * past the last newline before `at`, or `floor`, a line start, when there is none after it.
 */
function lineStartAt(fd: number, path: string, at: number, floor: number): number {
  for (let position = at, want = PROBE_BYTES; position > floor; want = Math.min(2 * want, READ_CHUNK_BYTES)) {
    const block = new Uint8Array(Math.min(want, position - floor));
    position -= block.length;
    readAt(fd, block, position, path);
    const newline = block.lastIndexOf(0x0a);
    if (newline !== -1) return position + newline + 1;
  }
  return floor;
}

/**
 * Fill `buffer` from the run log at `path`, open at `fd`, from byte `position`.
 *
 * @throws RunLogChangedError when the file ends first.
 */
function readAt(fd: number, buffer: Uint8Array, position: number, path: string): void {
  for (let done = 0; done < buffer.length; ) {
    const count = fs.readSync(fd, buffer, done, buffer.length - done, position + done);
    if (count === 0) throw logShrank(path, fs.fstatSync(fd).size, position + buffer.length);
    done += count;
  }
}

/** The error for the run log at `path`, now `size` bytes, shorter than byte `at`, which its reader got to. */
function logShrank(path: string, size: number, at: number): RunLogChangedError {
  return new RunLogChangedError(`run log ${path} shrank to ${size} bytes under its reader at byte ${at}; it was truncated or replaced`);
}

/**
 * Check a reader's cursor: its byte offset, and its seq unless `null`, named `names`, must be
 * non-negative integers, and its run id, unless `null`, a non-empty string.
 *
 * @throws RangeError naming the first that isn't.
 */
function checkCursor(names: readonly [string, string], offset: unknown, seq: unknown, runId: unknown): void {
  const counts: [string, unknown][] = [[names[0], offset], [names[1], seq ?? 0]];
  for (const [name, value] of counts) {
    if (!Number.isSafeInteger(value) || (value as number) < 0) {
      throw new YianRangeError(`${name} must be a non-negative integer, got ${valueRepr(value)}`);
    }
  }
  if (runId !== null && (typeof runId !== "string" || runId === "")) {
    const shown = typeof runId === "string" ? reprText(runId) : valueRepr(runId);
    throw new YianRangeError(`runId must be a non-empty string, got ${shown}`);
  }
}

/**
 * Return a reader's `kinds` as a set, or `null` for every kind.
 *
 * @throws RangeError naming the kinds no record has.
 */
function wantedKinds(kinds: Iterable<string> | null): ReadonlySet<string> | null {
  const wanted = kinds === null ? null : new Set(kinds);
  const unknown = wanted === null ? [] : [...wanted].filter((kind) => !CODEC_BY_KIND.has(kind));
  if (unknown.length > 0) {
    throw new YianRangeError(`unknown run-record kinds: ${writeAsText(unknown.sort(compareCodeUnits))}`);
  }
  return wanted;
}

/**
 * Decode `line`, a complete line a reader read at `where`: its envelope's members, its node id,
 * and its record when `build` says so for its kind.
 *
 * @throws the decoding errors, prefixed with `where` (`locatedError`).
 */
function readLine(
  line: Uint8Array,
  where: string,
  build: (kind: string) => boolean,
): { wire: WireEnvelope; nodeId: string | null; envelope: RecordEnvelope | null } {
  try {
    const wire = decodeWire(line, true);
    const envelope = build(wire.kind)
      ? new RecordEnvelope(SCHEMA_VERSION, wire.runId, wire.seq, recordFromPayload(wire.kind, wire.payload), wire.at)
      : null;
    return { wire, nodeId: wireNodeId(wire.kind, wire.payload), envelope };
  } catch (error) {
    throw locatedError(where, error);
  }
}

/** The error for the line at `where`, longer than its reader's `maxLineBytes`. */
function lineTooLong(where: string, fields: ConstructorParameters<typeof RunLogLineTooLongError>[1]): RunLogLineTooLongError {
  return new RunLogLineTooLongError(`${where}: the line is ${fields.length} bytes, over maxLineBytes ${fields.limit}`, fields);
}

/**
 * Return why `record`, the first a reader read after a saved cursor, doesn't continue it: it must
 * have seq `seq` and name run `runId`, each unchecked when `null`. `null` when it does.
 */
function cursorMismatch(
  record: { readonly seq: number; readonly runId: string },
  seq: number | null,
  runId: string | null,
): string | null {
  if ((seq === null || record.seq === seq) && (runId === null || record.runId === runId)) return null;
  const saved = [seq === null ? null : `seq ${seq}`, runId === null ? null : `run ${reprText(runId)}`];
  return `expected ${saved.filter((part) => part !== null).join(" of ")}, found seq ${record.seq} of run ${reprText(record.runId)}`;
}

/** The keys a header scan wants a value of, each as the object keys leading to it. */
const HEADER_PATHS = new Set(["kind", "run_id", "seq", "payload/node_id", "payload/spawner_id", "payload/failure/node_id"]);
/** The most containers a header scan tracks: the depth of `payload/failure/node_id`'s object. */
const HEADER_DEPTH = 3;
/** The most bytes a header scan keeps of a key or a number; the keys and seqs it wants are shorter. */
const HEADER_TOKEN_BYTES = 32;

/**
 * Reads a run-log line's seq, run id, kind and node id from its bytes, fed in pieces, without
 * parsing it, for a line too long to parse. It tracks the keys of the outer `HEADER_DEPTH`
 * containers and only counts deeper ones, and keeps only the values `HEADER_PATHS` names, at
 * most `limit` bytes of them in all.
 */
class LineHeaderScanner {
  /** Each tracked container: an object's current key (`null` in an array) and whether a key comes next. */
  readonly #open: { key: string | null; object: boolean; keyNext: boolean }[] = [];
  /** How many containers are open past the tracked ones. */
  #deeper = 0;
  /** The wanted strings and numbers read, by path, kept apart so only a number counts as a seq. */
  readonly #strings = new Map<string, string>();
  readonly #numbers = new Map<string, string>();
  /** The bytes still allowed for wanted string values. */
  #budget: number;
  #inString = false;
  #escaped = false;
  #inScalar = false;
  /** Whether the string or scalar being read is kept, its bytes so far and their cap. */
  #keeping = false;
  #kept = new Uint8Array(HEADER_TOKEN_BYTES);
  #keptLength = 0;
  #keptCap = 0;
  #keptPath: string | null = null;

  constructor(limit: number) {
    this.#budget = limit;
  }

  /** Read the next bytes of the line. */
  feed(bytes: Uint8Array): void {
    for (const byte of bytes) {
      if (this.#inString) {
        if (this.#escaped) this.#escaped = false;
        else if (byte === 0x5c) this.#escaped = true;
        else if (byte === 0x22) {
          this.#endString();
          continue;
        }
        if (this.#keeping) this.#keep(byte);
        continue;
      }
      if (this.#deeper > 0) {
        if (byte === 0x22) this.#inString = true;
        else if (byte === 0x7b || byte === 0x5b) this.#deeper++;
        else if (byte === 0x7d || byte === 0x5d) this.#deeper--;
        continue;
      }
      const top = this.#open.at(-1);
      switch (byte) {
        case 0x22:
          this.#endScalar();
          this.#inString = true;
          if (top?.object && top.keyNext) this.#start(true, null, HEADER_TOKEN_BYTES);
          else this.#start(false, this.#valuePath(), this.#budget);
          break;
        case 0x7b:
        case 0x5b:
          this.#endScalar();
          if (this.#open.length < HEADER_DEPTH) this.#open.push({ key: null, object: byte === 0x7b, keyNext: byte === 0x7b });
          else this.#deeper = 1;
          break;
        case 0x7d:
        case 0x5d:
          this.#endScalar();
          this.#open.pop();
          break;
        case 0x2c:
          this.#endScalar();
          if (top?.object) {
            top.key = null;
            top.keyNext = true;
          }
          break;
        case 0x3a:
        case 0x20:
        case 0x09:
        case 0x0a:
        case 0x0d:
          this.#endScalar();
          break;
        default:
          if (!this.#inScalar) {
            this.#inScalar = true;
            this.#start(false, this.#valuePath(), HEADER_TOKEN_BYTES);
          }
          if (this.#keeping) this.#keep(byte);
      }
    }
  }

  /** What the scan read, each checked; `null` for what it didn't find or isn't valid. */
  header(): { seq: number | null; runId: string | null; kind: string | null; nodeId: string | null } {
    this.#endScalar();
    const text = (path: string) => {
      const value = this.#strings.get(path);
      return value === undefined || value === "" ? null : value;
    };
    const digits = this.#numbers.get("seq");
    const counted = digits !== undefined && /^(0|[1-9][0-9]*)$/.test(digits) ? Number(digits) : null;
    const seq = counted !== null && Number.isSafeInteger(counted) ? counted : null;
    let kind = text("kind");
    if (kind !== null && !CODEC_BY_KIND.has(kind)) kind = null;
    let nodeId: string | null = null;
    if (kind !== null) {
      // The kind's own rule picks the node id, from just the members the scan kept.
      const payload: JsonObject = {};
      const failure: JsonObject = {};
      for (const [key, path] of [["node_id", "payload/node_id"], ["spawner_id", "payload/spawner_id"]] as const) {
        const value = this.#strings.get(path);
        if (value !== undefined) payload[key] = value;
      }
      const failed = this.#strings.get("payload/failure/node_id");
      if (failed !== undefined) failure["node_id"] = failed;
      payload["failure"] = failure;
      try {
        nodeId = wireNodeId(kind, payload);
      } catch {
        nodeId = null;
      }
    }
    return { seq, runId: text("run_id"), kind, nodeId };
  }

  /** The keys leading to a value that starts now, joined, or `null` when one is in an array. */
  #valuePath(): string | null {
    const keys: string[] = [];
    for (const entry of this.#open) {
      if (entry.key === null) return null;
      keys.push(entry.key);
    }
    return keys.join("/");
  }

  /**
   * Begin a string or scalar: keep up to `cap` bytes of it when it is a key, or a value at a
   * wanted `path` (`null` for a value with no path, as in an array).
   */
  #start(isKey: boolean, path: string | null, cap: number): void {
    this.#keeping = isKey || (path !== null && HEADER_PATHS.has(path));
    this.#keptLength = 0;
    this.#keptCap = cap;
    this.#keptPath = path;
  }

  #keep(byte: number): void {
    if (this.#keptLength === this.#keptCap) {
      this.#keeping = false;
      return;
    }
    if (this.#keptLength === this.#kept.length) {
      const grown = new Uint8Array(Math.min(this.#kept.length * 2, this.#keptCap));
      grown.set(this.#kept);
      this.#kept = grown;
    }
    this.#kept[this.#keptLength++] = byte;
  }

  #endString(): void {
    this.#inString = false;
    if (this.#deeper > 0) return;
    const top = this.#open.at(-1);
    const isKey = top?.object === true && top.keyNext;
    let value: string | null = null;
    if (this.#keeping) {
      try {
        value = JSON.parse(`"${UTF8.decode(this.#kept.subarray(0, this.#keptLength))}"`) as string;
      } catch {
        value = null;
      }
    }
    if (isKey) {
      top!.key = value;
      top!.keyNext = false;
    } else if (value !== null && this.#keptPath !== null) {
      this.#strings.set(this.#keptPath, value);
      this.#budget -= this.#keptLength;
    }
    this.#keeping = false;
  }

  #endScalar(): void {
    if (!this.#inScalar) return;
    this.#inScalar = false;
    if (this.#keeping && this.#keptPath !== null) {
      this.#numbers.set(this.#keptPath, String.fromCharCode(...this.#kept.subarray(0, this.#keptLength)));
    }
    this.#keeping = false;
  }
}

/**
 * Check a reader's `maxLineBytes` option: a positive integer, or `null` for no limit.
 *
 * @throws RangeError when it is neither.
 */
export function checkMaxLineBytes(maxLineBytes: unknown): void {
  if (maxLineBytes !== null && (typeof maxLineBytes !== "number" || !Number.isSafeInteger(maxLineBytes) || maxLineBytes <= 0)) {
    throw new YianRangeError(`maxLineBytes must be a positive integer, got ${valueRepr(maxLineBytes)}`);
  }
}

/** Where the record of seq `seq` sits in the run log at `path`, read from the start, for errors. */
function lineWhere(path: string, seq: number): string {
  return `run log ${path} line ${seq + 1} (seq ${seq})`;
}

/**
 * Check that the record read at `where` continues its log: it has seq `expected` (any seq when
 * `null`) and names the log's run id `runId` (any run id when `null`, as for the first record).
 * Returns the log's run id.
 *
 * @throws RangeError naming `where` when the seq or the run id doesn't match.
 */
function checkedLine(
  where: string,
  record: { readonly seq: number; readonly runId: string },
  expected: number | null,
  runId: string | null,
): string {
  if (expected !== null && record.seq !== expected) {
    throw new YianRangeError(`${where}: run-log sequence mismatch: expected ${expected}, found ${record.seq}`);
  }
  if (runId !== null && record.runId !== runId) {
    throw new YianRangeError(`${where}: run-log run_id mismatch: expected ${reprText(runId)}, found ${reprText(record.runId)}`);
  }
  return record.runId;
}

/**
 * Prefix a decoding error with `where`, the line it came from, keeping it as `cause`: a schema
 * error stays a `RunLogSchemaError`, the rest become `RangeError`s. Any other error is returned
 * as it is.
 */
function locatedError(where: string, error: unknown): unknown {
  if (error instanceof RunLogSchemaError) {
    return new RunLogSchemaError(`${where}: ${error.message}`, error.schema, { cause: error });
  }
  if (error instanceof JSONDecodeError || error instanceof TypeError || error instanceof RangeError) {
    return new YianRangeError(`${where}: ${error.message}`, { cause: error });
  }
  return error;
}

/**
 * Return whether a writer (in any process) holds the lock of the log at `path`, following
 * symlinks to the log; a missing log gives `false`.
 */
export function isRunLogLocked(path: string): boolean {
  let real = path;
  try {
    // A writer locks `${realpath(log)}.lock`; a path through linked folders already names that
    // file, so only a log that is itself a symlink needs the costlier realpath.
    if (fs.lstatSync(path).isSymbolicLink()) real = fs.realpathSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return false;
    throw error;
  }
  return isLocked(`${real}.lock`);
}

/** Return a failure's wire object, shared by the failure-bearing records. */
function failurePayload(failure: Failure): JsonObject {
  return failure.toJSON();
}

/**
 * Rebuild a `Failure` from its wire object; `label` names it in errors. Its node id must be a
 * non-empty string.
 *
 * @throws RangeError for missing or extra fields, an empty node id or origin key, or an unknown
 *   code.
 * @throws TypeError when a field has the wrong JSON type.
 */
function failureFromPayload(value: unknown, label: string): Failure {
  const wire = wireObject(value, label, ["code", "message", "node_id", "trace", "cause_type", "traceback"]);
  const code = requireText(wire["code"], `${label} code`);
  const message = requireText(wire["message"], `${label} message`);
  const nodeId = requireName(wire["node_id"], `${label} node_id`);
  const trace = wireArray(wire["trace"], `${label} trace`).map((item) => {
    const origin = wireObject(item, `${label} trace item`, ["key"]);
    return new OriginRef(requireName(origin["key"], `${label} trace item key`));
  });
  return new Failure({
    code: code as Failure["code"],
    message,
    nodeId,
    trace,
    causeType: wireNullableText(wire["cause_type"], `${label} cause_type`),
    traceback: wireNullableText(wire["traceback"], `${label} traceback`),
  });
}

/** Encode a `run_started` flow. */
function flowPayload(flow: FlowSource): JsonObject {
  return { root: flow.root, dir: flow.dir, code_root: flow.codeRoot, files: flow.files };
}

/**
 * Decode a `run_started` flow; `label` names it in errors.
 *
 * @throws RangeError for missing or extra fields.
 * @throws TypeError when a field has the wrong JSON type.
 */
function flowFromPayload(value: unknown, label: string): FlowSource {
  const wire = wireObject(value, label, ["root", "dir", "code_root", "files"]);
  return {
    root: requireText(wire["root"], `${label} root`),
    dir: requireText(wire["dir"], `${label} dir`),
    codeRoot: wire["code_root"] === null ? null : requireText(wire["code_root"], `${label} code_root`),
    files: wireEntries<FlowSourceFile>(wire["files"], `${label} files`, ["text", "refs"]),
  };
}

/**
 * Return a by-name object whose every entry is an object with exactly `fields`, typed as entries
 * of `T`; `label` names it in errors. Only the fields are checked here: the record's constructor
 * checks each entry's values.
 *
 * @throws RangeError for an entry's missing or extra fields.
 * @throws TypeError when `value` or an entry isn't an object.
 */
function wireEntries<T extends JsonObject>(value: unknown, label: string, fields: readonly string[]): Record<string, T> {
  const wire = wireObject(value, label);
  for (const [name, item] of Object.entries(wire)) wireObject(item, `${label}[${reprText(name)}]`, fields);
  return wire as Record<string, T>;
}

/** Encode a `run_started` record's tool modules. */
function toolModulesPayload(modules: Readonly<Record<string, readonly RecordedTool[]>>): JsonObject {
  return Object.fromEntries(Object.entries(modules).map(([key, tools]) => [key, [...tools]]));
}

/** The fields of a recorded tool's wire object. */
const RECORDED_TOOL_FIELDS = ["name", "description", "parameters", "resumable", "background"];

/** The fields of a recorded tool's background. */
const RECORDED_BACKGROUND_FIELDS = ["wait_s", "max_wait_s", "time_limit_s", "label", "on_yield"];

/**
 * Decode a `run_started` payload's tool modules; `label` names them in errors. Only the fields are
 * checked here: the record's constructor checks each tool's values.
 *
 * @throws RangeError for a tool's missing or extra fields.
 * @throws TypeError when `value` isn't an object, a module's tools aren't an array, or a tool isn't
 *   an object.
 */
function toolModulesFromPayload(value: unknown, label: string): Record<string, RecordedTool[]> {
  const wire = wireObject(value, label);
  for (const [key, tools] of Object.entries(wire)) {
    wireItems(tools, `${label}[${reprText(key)}]`, (tool, item) => wireObject(tool, item, RECORDED_TOOL_FIELDS));
  }
  return wire as Record<string, RecordedTool[]>;
}

/** A record's `by` as its payload holds it: none when it is `null`. */
function byPayload(by: Author | null): JsonObject {
  return by === null ? {} : { by: { ...by } };
}

/**
 * Decode a payload's `by`, which only a record a host call made with one holds; `null` when it is
 * left out. `label` names the payload.
 *
 * @throws TypeError when it is there but isn't an object, or a field has the wrong type or kind.
 * @throws RangeError for its missing or extra fields, or an empty one.
 */
function byFromPayload(payload: JsonObject, label: string): Author | null {
  if (!Object.hasOwn(payload, "by")) return null;
  const by = wireObject(payload["by"], `${label} by`);
  requireFields(by, presentFields(by, ["kind", "name"], ["node", "run"]), `${label} by`);
  return validatedBy(by, `${label} by`);
}

/** `fields`, then each of `optional` that `payload` holds. */
function presentFields(payload: JsonObject, fields: readonly string[], optional: readonly string[]): string[] {
  return [...fields, ...optional.filter((field) => Object.hasOwn(payload, field))];
}

/**
 * Decode a payload's flag `field`, which a payload holds only as `true`, and leaves out otherwise
 * (`absent` says which records leave it out); `label` names the payload.
 *
 * @throws TypeError when it is there but isn't a boolean.
 * @throws RangeError when it is `false`.
 */
function flagFromPayload(payload: JsonObject, field: string, label: string, absent: string): boolean {
  if (!Object.hasOwn(payload, field)) return false;
  if (!wireBool(payload[field], `${label} ${field}`)) {
    throw new YianRangeError(`${label} ${field} must be true; ${absent} leaves it out`);
  }
  return true;
}

/** Decode a `run_started` or `run_resumed` payload's `gated` field, which only a gated run's payload holds. */
function gatedFromPayload(payload: JsonObject, label: string): boolean {
  return flagFromPayload(payload, "gated", label, "a run that isn't gated");
}

/**
 * The fields of a `run_started` payload; every `run_started` payload holds each one, `tool_modules`
 * too when the run's agents grant a tool module, and `gated` when a host checks its tool calls.
 */
const RUN_STARTED_FIELDS = [
  "flow_fingerprint",
  "start_wiring_override",
  "effective_llm_by_static_path",
  "num_workers",
  "defaults",
  "call_time_llm",
  "flow",
  "skills",
  "tools",
  "tool_groups",
  "yian_version",
];

/**
 * How one record kind is written and read: its class, its wire kind, its payload's encoder and
 * decoder, and the node its payload names. The encoder and decoder are declared as methods, so a
 * kind's codec, typed by its own class, fits the table: `codecForRecord` hands a codec only
 * records of its class, and `recordFromPayload` only payloads of its kind.
 */
interface RecordCodec<R extends RunRecord = RunRecord> {
  /** The record class. */
  readonly cls: new (...args: never[]) => R;
  /** The class's snake_case wire kind. */
  readonly kind: string;
  /** Build the record's canonical JSON payload; counters are written as `bigint`s. */
  encode(record: R): JsonObject;
  /**
   * Build the record from its payload object, through the record's constructor; `label` names
   * the payload in errors.
   *
   * @throws RangeError for missing or extra fields, an empty id or a counter that isn't a safe
   *   integer, besides the constructor's own errors.
   * @throws TypeError when a field has the wrong JSON type.
   */
  decode(payload: JsonObject, label: string): R;
  /**
   * Return the node the payload is about, checking only that id; absent for a kind about no one
   * node.
   *
   * @throws TypeError, RangeError when that id isn't a non-empty string.
   */
  nodeId?(payload: JsonObject, label: string): string;
}

/** Return `codec` as given; it infers the codec's record type from its class. */
function recordCodec<R extends RunRecord>(codec: RecordCodec<R>): RecordCodec<R> {
  return codec;
}

/** Return the `node_id` of a node record's payload; `label` names the payload. */
function payloadNodeId(payload: JsonObject, label: string): string {
  return requireName(payload["node_id"], `${label} node_id`);
}

/** The codec of every record kind, the one place a kind is defined. */
const RECORD_CODECS: readonly RecordCodec[] = [
  recordCodec({
    cls: RunStartedRecord,
    kind: "run_started",
    encode: (record) => ({
      flow_fingerprint: record.flowFingerprint,
      start_wiring_override: record.startWiringOverride as JsonObject,
      effective_llm_by_static_path: record.effectiveLlmByStaticPath as JsonObject,
      num_workers: BigInt(record.numWorkers),
      // The writer sorts every object's keys, so the defaults come out sorted by name.
      defaults: record.defaults as JsonObject,
      call_time_llm: record.callTimeLlm as JsonObject | null,
      flow: record.flow === null ? null : flowPayload(record.flow),
      skills: record.skills,
      tools: record.tools,
      tool_groups: Object.fromEntries(Object.entries(record.toolGroups).map(([name, members]) => [name, [...members]])),
      // Left out when empty, so a run without tool modules records what it did before them.
      ...(Object.keys(record.toolModules).length === 0 ? {} : { tool_modules: toolModulesPayload(record.toolModules) }),
      yian_version: record.yianVersion,
      // Left out unless a host gates the run, like tool_modules.
      ...(record.gated ? { gated: true } : {}),
    }),
    decode: (payload, label) => {
      const modules = Object.hasOwn(payload, "tool_modules");
      requireFields(payload, presentFields(payload, RUN_STARTED_FIELDS, ["tool_modules", "gated"]), label);
      // The record's constructor checks the fields cast here (the pool, the agents' configs, the
      // defaults and the call-time agents), so a bad value is named by its entry.
      return new RunStartedRecord({
        flowFingerprint: requireText(payload["flow_fingerprint"], `${label} flow_fingerprint`),
        startWiringOverride: wireObject(payload["start_wiring_override"], `${label} start_wiring_override`),
        effectiveLlmByStaticPath: wireObject(
          payload["effective_llm_by_static_path"],
          `${label} effective_llm_by_static_path`,
        ) as Record<string, JsonObject>,
        numWorkers: wireInt(payload["num_workers"], `${label} num_workers`),
        defaults: wireObject(payload["defaults"], `${label} defaults`) as Record<string, bigint>,
        callTimeLlm: payload["call_time_llm"] as JsonObject | null,
        flow: payload["flow"] === null ? null : flowFromPayload(payload["flow"], `${label} flow`),
        skills: wireEntries<RecordedSkill>(payload["skills"], `${label} skills`, ["description", "instructions"]),
        tools: wireEntries<RecordedTool>(payload["tools"], `${label} tools`, RECORDED_TOOL_FIELDS),
        toolGroups: wireObject(payload["tool_groups"], `${label} tool_groups`) as Record<string, string[]>,
        toolModules: modules ? toolModulesFromPayload(payload["tool_modules"], `${label} tool_modules`) : {},
        yianVersion: requireText(payload["yian_version"], `${label} yian_version`),
        gated: gatedFromPayload(payload, label),
      });
    },
  }),
  recordCodec({
    cls: RunResumedRecord,
    kind: "run_resumed",
    encode: (record) => ({
      retry_node_ids: [...record.retryNodeIds],
      num_workers: BigInt(record.numWorkers),
      closed_calls: [...record.closedCalls],
      ...(record.gated ? { gated: true } : {}),
    }),
    decode: (payload, label) => {
      requireFields(payload, presentFields(payload, ["retry_node_ids", "num_workers", "closed_calls"], ["gated"]), label);
      return new RunResumedRecord(
        wireTextArray(payload["retry_node_ids"], `${label} retry_node_ids`),
        wireInt(payload["num_workers"], `${label} num_workers`),
        wireTextArray(payload["closed_calls"], `${label} closed_calls`),
        { gated: gatedFromPayload(payload, label) },
      );
    },
  }),
  recordCodec({
    cls: RunStoppedRecord,
    kind: "run_stopped",
    encode: (record) => ({ reason: record.reason, message: record.message, node_ids: [...record.nodeIds] }),
    decode: (payload, label) => {
      requireFields(payload, ["reason", "message", "node_ids"], label);
      return new RunStoppedRecord(
        requireText(payload["reason"], `${label} reason`) as RunStopReason,
        requireText(payload["message"], `${label} message`),
        wireTextArray(payload["node_ids"], `${label} node_ids`),
      );
    },
  }),
  recordCodec({
    cls: NodeWaitingRecord,
    kind: "node_waiting",
    encode: (record) => ({
      node_id: record.nodeId,
      call_ids: [...record.callIds],
      waits: record.waits.map((entry) => ({
        call_id: entry.callId,
        tool: entry.tool,
        inbox: entry.inbox === null ? null : wireOf(entry.inbox),
        mode: entry.mode,
        deadline: entry.deadline,
      })),
      steer_inbox: record.steerInbox,
    }),
    decode: (payload, label) => {
      requireFields(payload, ["node_id", "call_ids", "waits", "steer_inbox"], label);
      return new NodeWaitingRecord(
        requireName(payload["node_id"], `${label} node_id`),
        wireTextArray(payload["call_ids"], `${label} call_ids`),
        {
          waits: wireItems(payload["waits"], `${label} waits`, waitEntryFromPayload),
          steerInbox: wireNullableText(payload["steer_inbox"], `${label} steer_inbox`),
        },
      );
    },
    nodeId: payloadNodeId,
  }),
  recordCodec({
    cls: NodeWokenRecord,
    kind: "node_woken",
    encode: (record) => ({ node_id: record.nodeId, timed_out: [...record.timedOut] }),
    decode: (payload, label) => {
      requireFields(payload, ["node_id", "timed_out"], label);
      return new NodeWokenRecord(
        requireName(payload["node_id"], `${label} node_id`),
        wireTextArray(payload["timed_out"], `${label} timed_out`),
      );
    },
    nodeId: payloadNodeId,
  }),
  recordCodec({
    cls: RunWaitingRecord,
    kind: "run_waiting",
    encode: (record) => ({ node_ids: [...record.nodeIds] }),
    decode: (payload, label) => {
      requireFields(payload, ["node_ids"], label);
      return new RunWaitingRecord(wireTextArray(payload["node_ids"], `${label} node_ids`));
    },
  }),
  recordCodec({
    cls: InboxClosedRecord,
    kind: "inbox_closed",
    encode: (record) => ({ inbox: record.inbox, ...byPayload(record.by) }),
    decode: (payload, label) => {
      requireFields(payload, presentFields(payload, ["inbox"], ["by"]), label);
      return new InboxClosedRecord(requireName(payload["inbox"], `${label} inbox`), { by: byFromPayload(payload, label) });
    },
  }),
  recordCodec({
    cls: InboxWithdrawnRecord,
    kind: "inbox_withdrawn",
    encode: (record) => ({
      inbox: record.inbox,
      events: record.events.map(BigInt),
      ...byPayload(record.by),
      ...(record.chosen ? { chosen: true } : {}),
    }),
    decode: (payload, label) => {
      requireFields(payload, presentFields(payload, ["inbox", "events"], ["by", "chosen"]), label);
      return new InboxWithdrawnRecord(
        requireName(payload["inbox"], `${label} inbox`),
        wireItems(payload["events"], `${label} events`, wireInt),
        { by: byFromPayload(payload, label), chosen: flagFromPayload(payload, "chosen", label, "a withdraw of every unread send") },
      );
    },
  }),
  recordCodec({
    cls: InterruptedRecord,
    kind: "interrupted",
    encode: (record) => ({
      inbox: record.inbox,
      nodes: [...record.nodes],
      ...byPayload(record.by),
      ...(record.cancelBackground ? { cancel_background: true } : {}),
      ...(record.unopened.length > 0 ? { unopened: [...record.unopened] } : {}),
    }),
    decode: (payload, label) => {
      requireFields(payload, presentFields(payload, ["inbox", "nodes"], ["by", "cancel_background", "unopened"]), label);
      const unopened = Object.hasOwn(payload, "unopened") ? wireTextArray(payload["unopened"], `${label} unopened`) : [];
      if (Object.hasOwn(payload, "unopened") && unopened.length === 0) {
        throw new YianRangeError(`${label} unopened must name a node; an interrupt with none leaves it out`);
      }
      const cancels = Object.hasOwn(payload, "cancel_background");
      const cancelBackground = cancels && wireBool(payload["cancel_background"], `${label} cancel_background`);
      if (cancels && !cancelBackground) {
        throw new YianRangeError(`${label} cancel_background must be true; an interrupt that cancels none leaves it out`);
      }
      return new InterruptedRecord(requireName(payload["inbox"], `${label} inbox`), wireTextArray(payload["nodes"], `${label} nodes`), {
        by: byFromPayload(payload, label),
        cancelBackground,
        unopened,
      });
    },
  }),
  recordCodec({
    cls: BackgroundSettledRecord,
    kind: "background_settled",
    encode: (record) => ({ handle: record.handle, outcome: record.outcome, delivered: record.delivered, result: record.result }),
    decode: (payload, label) => {
      requireFields(payload, ["handle", "outcome", "delivered", "result"], label);
      const fields = payload as unknown as ConstructorParameters<typeof BackgroundSettledRecord>[0];
      return new BackgroundSettledRecord({ handle: fields.handle, outcome: fields.outcome, delivered: fields.delivered, result: fields.result });
    },
  }),
  recordCodec({
    cls: BackgroundCancelledRecord,
    kind: "background_cancelled",
    encode: (record) => ({ inbox: record.inbox, handles: [...record.handles], ...byPayload(record.by), why: record.why }),
    decode: (payload, label) => {
      requireFields(payload, presentFields(payload, ["inbox", "handles", "why"], ["by"]), label);
      const inbox = payload["inbox"] === null ? null : requireName(payload["inbox"], `${label} inbox`);
      const handles = wireTextArray(payload["handles"], `${label} handles`);
      const why = payload["why"] as BackgroundCancelBy;
      return new BackgroundCancelledRecord({ inbox, handles, by: byFromPayload(payload, label), why });
    },
  }),
  recordCodec({
    cls: BackgroundAttachedRecord,
    kind: "background_attached",
    encode: (record) => ({ handle: record.handle, owner: record.owner, attempt: BigInt(record.attempt) }),
    decode: (payload, label) => {
      requireFields(payload, ["handle", "owner", "attempt"], label);
      const attempt = wireInt(payload["attempt"], `${label} attempt`);
      return new BackgroundAttachedRecord({ handle: payload["handle"] as string, owner: payload["owner"] as string, attempt });
    },
  }),
  recordCodec({
    cls: RunCancelledRecord,
    kind: "run_cancelled",
    encode: (record) => byPayload(record.by),
    decode: (payload, label) => {
      requireFields(payload, presentFields(payload, [], ["by"]), label);
      return new RunCancelledRecord({ by: byFromPayload(payload, label) });
    },
  }),
  recordCodec({
    cls: RunFailedRecord,
    kind: "run_failed",
    encode: (record) => ({ failure: failurePayload(record.failure) }),
    decode: (payload, label) => {
      requireFields(payload, ["failure"], label);
      return new RunFailedRecord(failureFromPayload(payload["failure"], `${label} failure`));
    },
  }),
  recordCodec({
    cls: NodeStartedRecord,
    kind: "node_started",
    encode: (record) => ({ node_id: record.nodeId }),
    decode: (payload, label) => {
      requireFields(payload, ["node_id"], label);
      return new NodeStartedRecord(requireName(payload["node_id"], `${label} node_id`));
    },
    nodeId: payloadNodeId,
  }),
  recordCodec({
    cls: NodeStepRecord,
    kind: "node_step",
    encode: (record) => ({ node_id: record.nodeId, n: BigInt(record.n), step: record.step as JsonObject, ...byPayload(record.by) }),
    decode: (payload, label) => {
      requireFields(payload, presentFields(payload, ["node_id", "n", "step"], ["by"]), label);
      const step = wireObject(payload["step"], `${label} step`);
      // Decoders only ever get a payload the line's parse just built.
      FRESH.add(step);
      return new NodeStepRecord(
        requireName(payload["node_id"], `${label} node_id`),
        wireInt(payload["n"], `${label} n`),
        step,
        { by: byFromPayload(payload, label) },
      );
    },
    nodeId: payloadNodeId,
  }),
  recordCodec({
    cls: PoolCommitRecord,
    kind: "pool_commit",
    encode: (record): JsonObject => {
      if (record.value !== null) {
        const { nodeId: node_id, key, sendKey, background } = record;
        const value = record.value.value as JsonValue;
        return {
          node_id,
          key,
          kind: record.value.kind,
          value,
          ...(sendKey === null ? {} : { send_key: sendKey }),
          ...byPayload(record.by),
          ...(background === null ? {} : { background: backgroundPayload(background) }),
        };
      }
      if (record.take !== null) {
        const { inbox, events, closed } = record.take;
        return { node_id: record.nodeId, key: record.key, inbox: wireOf(inbox), events: events.map(BigInt), closed: wireOf(closed) };
      }
      if (record.steps !== null) return { node_id: record.nodeId, key: record.key, steps: record.steps.map(BigInt) };
      const from = Object.fromEntries([...record.from!].map(([name, seq]) => [name, BigInt(seq)]));
      return { node_id: record.nodeId, key: record.key, from };
    },
    decode: (payload, label) => {
      // The form is chosen by its marker key, so a payload mixing forms is refused as extra fields.
      const form = Object.hasOwn(payload, "steps")
        ? "steps"
        : Object.hasOwn(payload, "from")
          ? "from"
          : Object.hasOwn(payload, "inbox")
            ? "take"
            : "value";
      // A send's key, by and background ride its value form, and only when it has them.
      const keyed = form === "value" && Object.hasOwn(payload, "send_key");
      const sent = form === "value" && Object.hasOwn(payload, "by");
      const background = form === "value" && Object.hasOwn(payload, "background");
      requireFields(
        payload,
        [
          "node_id",
          "key",
          ...POOL_COMMIT_FORM_FIELDS[form],
          ...(keyed ? ["send_key"] : []),
          ...(sent ? ["by"] : []),
          ...(background ? ["background"] : []),
        ],
        label,
      );
      let wire: TypedWire | null = null;
      if (form === "value") {
        wire = { kind: payload["kind"], value: payload["value"] } as TypedWire;
        FRESH.add(wire);
      }
      return new PoolCommitRecord(
        requireName(payload["node_id"], `${label} node_id`),
        requireName(payload["key"], `${label} key`),
        wire,
        {
          from: form === "from" ? fromFromPayload(payload["from"], `${label} from`) : null,
          take: form === "take" ? takeFromPayload(payload, label) : null,
          steps: form === "steps" ? wireItems(payload["steps"], `${label} steps`, wireInt) : null,
          sendKey: keyed ? requireName(payload["send_key"], `${label} send_key`) : null,
          by: byFromPayload(payload, label),
          background: background ? backgroundFromPayload(payload["background"], `${label} background`) : null,
        },
      );
    },
    nodeId: payloadNodeId,
  }),
  recordCodec({
    cls: NodeSucceededRecord,
    kind: "node_succeeded",
    encode: (record) => ({
      node_id: record.nodeId,
      commit: BigInt(record.commit),
      messages: record.messages === null ? null : BigInt(record.messages),
    }),
    decode: (payload, label) => {
      requireFields(payload, ["node_id", "commit", "messages"], label);
      return new NodeSucceededRecord(
        requireName(payload["node_id"], `${label} node_id`),
        wireInt(payload["commit"], `${label} commit`),
        { messages: wireNullableInt(payload["messages"], `${label} messages`) },
      );
    },
    nodeId: payloadNodeId,
  }),
  recordCodec({
    cls: NodeRoutedRecord,
    kind: "node_routed",
    encode: (record) => ({
      node_id: record.nodeId,
      handle: record.handle,
      terminal_failure: record.terminalFailure === null ? null : failurePayload(record.terminalFailure),
    }),
    decode: (payload, label) => {
      requireFields(payload, ["node_id", "handle", "terminal_failure"], label);
      const failure = payload["terminal_failure"];
      return new NodeRoutedRecord(
        requireName(payload["node_id"], `${label} node_id`),
        requireName(payload["handle"], `${label} handle`),
        { terminalFailure: failure === null ? null : failureFromPayload(failure, `${label} terminal_failure`) },
      );
    },
    nodeId: payloadNodeId,
  }),
  recordCodec({
    cls: NodeExpandedRecord,
    kind: "node_expanded",
    encode: (record) => ({
      call_id: record.callId,
      spawner_id: record.spawnerId,
      prune_ids: [...record.pruneIds],
      topology_digest: record.topologyDigest,
    }),
    decode: (payload, label) => {
      requireFields(payload, ["call_id", "spawner_id", "prune_ids", "topology_digest"], label);
      const callId = payload["call_id"];
      return new NodeExpandedRecord(
        requireName(payload["spawner_id"], `${label} spawner_id`),
        wireTextArray(payload["prune_ids"], `${label} prune_ids`),
        requireText(payload["topology_digest"], `${label} topology_digest`),
        { callId: callId === null ? null : requireName(callId, `${label} call_id`) },
      );
    },
    nodeId: (payload, label) => requireName(payload["spawner_id"], `${label} spawner_id`),
  }),
  recordCodec({
    cls: NodeFailedRecord,
    kind: "node_failed",
    encode: (record) => ({ call_id: record.callId, failure: failurePayload(record.failure), scope: record.scope }),
    decode: (payload, label) => {
      requireFields(payload, ["call_id", "failure", "scope"], label);
      const { call_id: callId, scope } = payload;
      return new NodeFailedRecord(failureFromPayload(payload["failure"], `${label} failure`), {
        callId: callId === null ? null : requireName(callId, `${label} call_id`),
        scope: scope === null ? null : requireName(scope, `${label} scope`),
      });
    },
    nodeId: (payload, label) =>
      requireName(wireObject(payload["failure"], `${label} failure`)["node_id"], `${label} failure node_id`),
  }),
];

/** Each record kind's codec by wire kind: the closed set of kinds this schema reads. */
const CODEC_BY_KIND: ReadonlyMap<string, RecordCodec> = new Map(RECORD_CODECS.map((codec) => [codec.kind, codec]));

/** Each record kind's codec by its class's prototype, so a subclass's record isn't one. */
const CODEC_BY_PROTOTYPE: ReadonlyMap<object, RecordCodec> = new Map(
  RECORD_CODECS.map((codec) => [codec.cls.prototype as object, codec]),
);

/** Every run-record class. */
export const RUN_RECORD_TYPES: readonly RunRecordClass[] = Object.freeze(RECORD_CODECS.map((codec) => codec.cls));

/**
 * Build the record of wire kind `kind` from its payload object, through the record's
 * constructor.
 *
 * @throws RangeError for an unknown kind, besides the kind's decoder's errors.
 * @throws TypeError as the kind's decoder.
 */
function recordFromPayload(kind: string, payload: JsonObject): RunRecord {
  const codec = CODEC_BY_KIND.get(kind);
  if (codec === undefined) throw new YianRangeError(`unknown run-record kind: ${reprText(kind)}`);
  return codec.decode(payload, `${kind} payload`);
}

/**
 * Return `value` when it is a JSON object, with exactly `fields` when they are given.
 *
 * @throws TypeError when it isn't an object.
 * @throws RangeError when it has missing or extra fields.
 */
function wireObject(value: unknown, label: string, fields?: readonly string[]): JsonObject {
  if (!isRecord(value)) throw new YianTypeError(`${label} must be an object`);
  if (fields !== undefined) requireFields(value, fields, label);
  return value as JsonObject;
}

/**
 * Return `value` when it is a JSON array.
 *
 * @throws TypeError otherwise.
 */
function wireArray(value: unknown, label: string): JsonValue[] {
  if (!isList(value)) throw new YianTypeError(`${label} must be an array`);
  return value as JsonValue[];
}

/**
 * Return `value` when it is an array of strings; emptiness, uniqueness and order are the record's checks.
 *
 * @throws TypeError otherwise.
 */
function wireTextArray(value: unknown, label: string): string[] {
  if (!isList(value) || !value.every((item) => typeof item === "string")) {
    throw new YianTypeError(`${label} must be an array of strings`);
  }
  return value as string[];
}

/**
 * Return each item of the JSON array `value` decoded by `decode` with the label `<label> item`.
 *
 * @throws TypeError when `value` isn't an array, besides `decode`'s errors.
 */
function wireItems<T>(value: unknown, label: string, decode: (item: unknown, label: string) => T): T[] {
  return wireArray(value, label).map((item) => decode(item, `${label} item`));
}

/**
 * Return `value` when it is a boolean.
 *
 * @throws TypeError otherwise.
 */
function wireBool(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") throw new YianTypeError(`${label} must be a boolean`);
  return value;
}

/**
 * Return `value` when it is a string or `null`.
 *
 * @throws TypeError otherwise.
 */
function wireNullableText(value: unknown, label: string): string | null {
  if (value !== null && typeof value !== "string") throw new YianTypeError(`${label} must be a string or null`);
  return value;
}

/**
 * Return `null` for `null`, else an int token (a `bigint`) as a `number`.
 *
 * @throws TypeError or RangeError as `wireInt`.
 */
function wireNullableInt(value: unknown, label: string): number | null {
  return value === null ? null : wireInt(value, label);
}

/**
 * Return an int token (a `bigint`) as a `number`.
 *
 * @throws TypeError when `value` isn't an int token (a float token, a boolean, ...).
 * @throws RangeError when it is beyond ±(2^53 - 1).
 */
function wireInt(value: unknown, label: string): number {
  if (typeof value !== "bigint") throw new YianTypeError(`${label} must be an integer`);
  const number = Number(value);
  if (!Number.isSafeInteger(number)) throw new YianRangeError(`${label} must be a safe integer`);
  return number;
}

/**
 * Decode a derived commit's `from`: an object of pool names to int seqs.
 *
 * @throws TypeError when it isn't an object or a seq isn't an int token.
 * @throws RangeError when a seq is beyond ±(2^53 - 1).
 */
function fromFromPayload(value: unknown, label: string): Map<string, number> {
  const object = wireObject(value, label);
  return new Map(Object.entries(object).map(([name, seq]) => [name, wireInt(seq, `${label} ${reprText(name)}`)]));
}

/** A send's `background` as its payload holds it, its note an int token. */
function backgroundPayload(background: BackgroundSend): JsonObject {
  if ("note" in background) return { ...background, note: BigInt(background.note) };
  return "again" in background ? { ...background, again: BigInt(background.again) } : { ...background };
}

/**
 * Decode a send's `background` as the record takes it, its note or `again` an int; the record checks the rest.
 *
 * @throws TypeError when it isn't an object, or its note or `again` isn't an int token.
 * @throws RangeError when its note or `again` is beyond ±(2^53 - 1).
 */
function backgroundFromPayload(value: unknown, label: string): BackgroundSend {
  const wire: Record<string, unknown> = { ...wireObject(value, label) };
  for (const key of ["note", "again"]) if (Object.hasOwn(wire, key)) wire[key] = wireInt(wire[key], `${label} ${key}`);
  return wire as BackgroundSend;
}

/** The fields of each `pool_commit` form besides `node_id` and `key`. */
const POOL_COMMIT_FORM_FIELDS = {
  value: ["kind", "value"],
  from: ["from"],
  take: ["inbox", "events", "closed"],
  steps: ["steps"],
} as const;

/**
 * Decode a take commit's fields from its `pool_commit` payload.
 *
 * @throws TypeError when a field has the wrong JSON type or an event isn't an int token.
 * @throws RangeError when an event is beyond ±(2^53 - 1).
 */
function takeFromPayload(payload: JsonObject, label: string): TakeCommit {
  const closed = payload["closed"];
  return {
    inbox: wireTakeInbox(payload["inbox"], `${label} inbox`),
    events: wireItems(payload["events"], `${label} events`, wireInt),
    closed: isList(closed) ? wireTextArray(closed, `${label} closed`) : wireBool(closed, `${label} closed`),
  };
}

/** Return a take's inbox or `closed` as the wire writes it: a list as a fresh array. */
function wireOf<T extends string | boolean>(value: T | readonly string[]): T | string[] {
  return typeof value === "object" ? [...value] : value;
}

/** Decode a take's inbox: a string, or an array of strings. @throws TypeError when it is neither. */
function wireTakeInbox(value: unknown, label: string): TakeInbox {
  return isList(value) ? wireTextArray(value, label) : requireText(value, label);
}

/**
 * Decode one `node_waiting` wait entry: an object of exactly its five fields.
 *
 * @throws TypeError when it isn't an object or a field has the wrong JSON type.
 * @throws RangeError for missing or extra fields.
 */
function waitEntryFromPayload(value: unknown, label: string): WaitEntry {
  const wire = wireObject(value, label, ["call_id", "tool", "inbox", "mode", "deadline"]);
  return {
    callId: requireText(wire["call_id"], `${label} call_id`),
    tool: requireText(wire["tool"], `${label} tool`) as WaitEntry["tool"],
    inbox: wire["inbox"] === null ? null : wireTakeInbox(wire["inbox"], `${label} inbox`),
    mode: wireNullableText(wire["mode"], `${label} mode`) as WaitEntry["mode"],
    deadline: wireNullableText(wire["deadline"], `${label} deadline`),
  };
}

/**
 * Return `runId` when it is a non-empty string fit for an envelope.
 *
 * @throws RangeError when it isn't a non-empty string or holds a lone surrogate.
 */
export function validatedRunId(runId: unknown): string {
  if (typeof runId !== "string" || !runId) throw new YianRangeError("run log run_id must be a non-empty string");
  if (!runId.isWellFormed()) throw new YianRangeError("Unicode surrogate is not valid canonical JSON");
  return runId;
}

/**
 * Decode every newline-terminated record in `data` and check their shared identity.
 *
 * Errors name `path`, the 1-based line and the expected seq, so a damaged log can be located
 * without bisecting it.
 *
 * @throws RangeError when `data` doesn't end in a newline, a line isn't a valid record (the
 *   decoder's error as `cause`), or a seq or run id doesn't match.
 */
function decodeCompletePrefix(data: Uint8Array, path: string): RecordEnvelope[] {
  if (data.length === 0) return [];
  // Callers pass bytes up to the last newline; the loop below relies on it.
  if (data[data.length - 1] !== 0x0a) throw new YianRangeError(`run log ${path} is not newline terminated`);
  const records: RecordEnvelope[] = [];
  let runId: string | null = null;
  for (let start = 0, sequence = 0; start < data.length; sequence++) {
    const end = data.indexOf(0x0a, start);
    const where = lineWhere(path, sequence);
    let envelope: RecordEnvelope;
    try {
      envelope = decodeLine(data.subarray(start, end), true);
    } catch (error) {
      throw locatedError(where, error);
    }
    runId = checkedLine(where, envelope, sequence, runId);
    records.push(envelope);
    start = end + 1;
  }
  return records;
}

/**
 * Take the writer's lock on the log at `path`, opened as `fd`, waiting only `lockFile`'s brief
 * busy wait. The lock is the sibling `<real>.lock` of the log's resolved path, so every path to the
 * log through linked folders shares it.
 *
 * @throws Error naming the log and the likely cause when another writer holds it, with the busy
 *   `FileLockError` as `cause`; `run log <path> was replaced while being opened` when the
 *   resolved path no longer names `fd`'s file once locked (the lock is released then). The `fs`
 *   errors and other `lockFile` errors propagate.
 */
function lockRunLog(path: string, fd: number): FileLock {
  const real = fs.realpathSync(path);
  let lock: FileLock;
  try {
    lock = lockFile(`${real}.lock`);
  } catch (error) {
    if (error instanceof FileLockError && error.reason === "busy") {
      throw new Error(`run log ${path} is locked by another writer (is the run still active?)`, { cause: error });
    }
    throw error;
  }
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    const resolved = fs.statSync(real, { bigint: true });
    if (opened.dev !== resolved.dev || opened.ino !== resolved.ino) {
      throw new Error(`run log ${path} was replaced while being opened`);
    }
    return lock;
  } catch (error) {
    try {
      lock.release();
    } catch {
      // The identity error explains the failure; a release error would mask it.
    }
    throw error;
  }
}

/**
 * Return a record's canonical line under `runId` and `seq`, stamped with `clock`'s time, and the
 * envelope decoded from it. A log retains the decoded line, so a live run sees exactly what a
 * resumed run reads back.
 *
 * @throws RangeError, TypeError the envelope's and the codec's errors, and `formatRecordTime`'s.
 */
function canonicalEnvelope(
  record: RunRecord,
  runId: string,
  seq: number,
  clock: () => number,
): [string, RecordEnvelope] {
  const at = formatRecordTime(clock());
  const line = encodeRecord(new RecordEnvelope(SCHEMA_VERSION, runId, seq, record, at));
  const envelope = decodeRecord(line);
  lastAppended = { envelope, line };
  return [line, envelope];
}

/**
 * Truncate `fd` back to `prefixSize` bytes, then sync it, attempting both; return their errors.
 */
function rollbackAppend(fd: number, prefixSize: number): unknown[] {
  const errors: unknown[] = [];
  for (const operation of [() => fs.ftruncateSync(fd, prefixSize), () => fs.fsyncSync(fd)]) {
    try {
      operation();
    } catch (error) {
      errors.push(error);
    }
  }
  return errors;
}

/**
 * @internal The `EINVAL` error for a run log at `path` that isn't a regular file (a symlink, a FIFO,
 * a device or a folder), shaped as Node's own file errors: `EINVAL: not a regular file, open '<path>'`.
 */
export function notRegularFile(path: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`EINVAL: not a regular file, open '${path}'`), {
    code: "EINVAL",
    errno: -os.constants.errno.EINVAL,
    syscall: "open",
    path,
  });
}

/**
 * @internal The `EINVAL` error for a run log at `path` with more than one link (a hard link), shaped
 * as `notRegularFile`'s: `EINVAL: has more than one link, open '<path>'`.
 */
export function hardLinked(path: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`EINVAL: has more than one link, open '${path}'`), {
    code: "EINVAL",
    errno: -os.constants.errno.EINVAL,
    syscall: "open",
    path,
  });
}

/**
 * Open the run log at `path` with `flags` and return its descriptor. A symlink at `path` itself is
 * never followed; folders on the way to it may be links.
 *
 * @throws Error `notRegularFile(path)` when `path` is a symlink or the file opened isn't a regular
 *   file, and `hardLinked(path)` when it has another link; it is closed.
 * @throws the `fs` error of a failed open.
 */
function openRegular(path: string, flags: number): number {
  // Non-blocking, so a FIFO with no writer can't hang the open, and without O_NOCTTY a tty
  // opened here could become the controlling terminal. O_NOFOLLOW, so a link swapped in after a
  // caller's own check can't make a run read or append to another file.
  const { O_NOCTTY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  let fd: number;
  try {
    fd = fs.openSync(path, flags | (O_NONBLOCK ?? 0) | (O_NOCTTY ?? 0) | (O_NOFOLLOW ?? 0));
  } catch (error) {
    // A symlink under O_NOFOLLOW: ELOOP on Linux and macOS, EMLINK on FreeBSD.
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ELOOP" || code === "EMLINK") throw notRegularFile(path);
    throw error;
  }
  try {
    // The descriptor's type, not the path's, so a file swapped in after a check can't slip by.
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw notRegularFile(path);
    // A hard link reaches a file elsewhere as a symlink does, which O_NOFOLLOW doesn't stop: a run
    // must not read or append to it. FileMemory refuses its journal the same way.
    if (stat.nlink > 1) throw hardLinked(path);
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
  return fd;
}

/** Release `fd` and `lock` after a failed `create` or `resume`, ignoring release errors. */
function releaseAfterFailure(fd: number, lock: FileLock | undefined): void {
  try {
    release(fd, lock);
  } catch {
    // The caller rethrows the error that explains the failure; a release error would mask it.
  }
}

/** Close `fd` and release `lock` (when taken); the release runs even when the close throws. */
function release(fd: number, lock: FileLock | undefined): void {
  try {
    fs.closeSync(fd);
  } finally {
    lock?.release();
  }
}
