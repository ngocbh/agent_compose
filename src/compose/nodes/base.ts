/**
 * The base descriptor contract shared by every node kind: the parse-time analogue of
 * `nodes/base.ts`.
 *
 * A `compose/nodes/<kind>.ts` module owns a *descriptor*: the validated, located shape a `kind:`
 * node body parses into before it is built into a runtime `Node`. Every per-kind descriptor
 * extends `NodeDescriptor`, which holds the fields common to all nodes, the template `parse`
 * every kind shares, and the build-side derivations over the authored `input:` and `output:`.
 * Each kind opts into the `inputs` and `outputs` carriers through its own `allowed` set, so a
 * kind without those authored fields keeps rejecting them. `build` reads one frozen
 * `BuildContext` and returns a frozen `BuildResult`, which alone keeps the YAML ranges.
 *
 * It also owns the shared messages for a field whose value YAML read as the wrong type (text or
 * otherwise), for a list or record holding a `${...}` span where the field binds whole, and for
 * an `input:` that is not a mapping, so every kind reports those mistakes in the same words.
 *
 * Knows about: diagnostics, typesys, the compile model, llm_clients (provider blocks), nodes
 *              (base and contracts), compose source and helpers, and expr.
 */

import type { Edge } from "../../compile/model.ts";
import {
  compareCodeUnits,
  type DiagnosticFrame,
  escapeText,
  type OriginRef,
  reprText,
  type SourceRange,
} from "../../diagnostics.ts";
import { ExpressionError } from "../../expr/expressions.ts";
import { isBareName, wholeSpanInterior } from "../../expr/grammar.ts";
import { scanTemplate, Span, type TemplateSegment } from "../../expr/template.ts";
import type { ValidationError } from "../../llm_clients/provider_blocks.ts";
import type { Node } from "../../nodes/base.ts";
import {
  isExactly,
  type OutputContract,
  Parameter,
  validateOptionalOrigin,
  ValueContract,
} from "../../nodes/contracts.ts";
import type { ToolModuleRef } from "../../tools/modules.ts";
import { YianTypeError } from "../../typesys/errors.ts";
import { typeName, type TypeRegistry } from "../../typesys/types.ts";
import { isList, isRecord, type Type, valueRepr, type ValueRecord } from "../../typesys/values.ts";
import { LoadDiagnostics, LoadError } from "../helpers/errors.ts";
import { type MemoryTypeTable, NO_MEMORY_TYPES } from "../helpers/memory.ts";
import { directReferencePath } from "../../compile/output_contracts.ts";
import { hasSpan, outputDeclarationText, rejectIncludeIn } from "../helpers/tags.ts";
import { readType } from "../helpers/types.ts";
import { checkEnvValues } from "../helpers/value_nesting.ts";
import { yamlReadAs } from "../helpers/yaml_words.ts";
import type { SourceCatalogBuilder } from "../source/catalog.ts";
import { SourceAccessError, type SourceCursor } from "../source/index.ts";
import type { CallableResolver } from "./resolver.ts";

/**
 * A key path written as an author reads it, such as `questions[0].options[1].label`: the string
 * steps (field names) joined with `.`, each number step (a list index) written as `[i]`.
 */
export function siteLabel(path: readonly (string | number)[]): string {
  let label = "";
  for (const step of path) {
    if (typeof step === "number") label += `[${step}]`;
    else label += label ? `.${step}` : step;
  }
  return label;
}

/**
 * Return the key of a descriptor's `fieldRanges` entry for the site named `name`: a field, an
 * `input:` binding, an `llm_config` field, or a text rendered as a template (an
 * `adaptive_questions:` brief).
 *
 * Example: `siteKey("field", "inputs")` is `"field:inputs"`;
 * `siteKey("text", "questions[0].question")` is `"text:questions[0].question"`.
 */
export function siteKey(kind: "field" | "input" | "llm_config" | "text", name: string): string {
  // One text key, since a Map compares a [kind, name] pair by identity, not by value.
  return `${kind}:${name}`;
}

/**
 * Describe a non-mapping `input:` value and how to write it as a binding mapping.
 *
 * @param kind The node kind; it picks the message's binding noun and fix verb.
 * @param value The authored `input:` value, which is not a mapping.
 * @returns What `input:` must be, what it got, and a fix after a `;`. A lone reference `${R}`
 *   gets the example `<field>: ${R.<field>}`.
 */
export function inputShapeProblem(kind: string, value: unknown): string {
  const [noun, verb] =
    kind === "loop"
      ? ["carried fields", "list each carried field"]
      : kind === "call" || kind === "map"
        ? ["the child's arguments", "bind each argument"]
        : ["parameter names to bindings", "bind each parameter"];
  const path = directReferencePath(value);
  let got: string;
  let fix: string;
  if (path !== null) {
    got = `the reference '\${${path}}'`;
    fix = `${verb}, such as \`<field>: \${${path}.<field>}\``;
  } else if (typeof value === "string" && wholeSpanInterior(value) !== null) {
    got = `the expression '${value}'`;
    fix = `${verb}, such as \`<field>: \${...}\``;
  } else {
    got = valueRepr(value);
    if ((Array.isArray(value) || typeof value === "string") && value.length === 0) {
      fix = "write `input: {}` or remove `input:`";
    } else if (typeof value === "string" && hasSpan(value)) {
      fix = `${verb}, such as \`<field>: \${...}\``;
    } else {
      fix = `${verb}, such as \`<field>: ...\``;
    }
  }
  return `\`input:\` must be a mapping of ${noun} (got ${got}); ${fix}`;
}

/**
 * Reject a list or record holding a `${...}` span in a field that binds whole.
 *
 * Such a field's container is a literal, so a span inside it would stay text.
 *
 * @param kind The node kind, for the message.
 * @param nodeId The node id, for the message.
 * @param key The authored field name.
 * @param value The field's authored value.
 * @param range Where the error points.
 * @param diagnostics Factory for located load errors.
 * @throws LoadError when `value` is a list or record with a span inside it.
 */
export function rejectContainerSpans(
  kind: string,
  nodeId: string,
  key: string,
  value: unknown,
  range: SourceRange | null,
  diagnostics: LoadDiagnostics,
): void {
  if ((Array.isArray(value) || isRecord(value)) && holdsSpan(value)) {
    throw diagnostics.error(
      `${kind} node ${reprText(nodeId)} ${key}: a value holding \${...} can't be a list or ` +
        "mapping; write the list as an expression, e.g. `${[a.output, b.output]}`",
      { range },
    );
  }
}

/**
 * Return the load error message for a field whose value YAML read as the wrong type.
 *
 * @param field The field's path as authored, such as `over` or `questions[0].header`.
 * @param needed What the field takes, with its article, such as `text` or `a list`.
 * @param value The field's value as YAML read it; `null` is reported as empty.
 * @param fix What the author should write instead.
 * @returns The message, naming what YAML read the value as and the fix.
 *
 * Example: `valueTypeError("over", "a list", 5n, "write a list")` is
 * ``"`over:` must be a list, but YAML read it as an integer; write a list"``;
 * `valueTypeError("over", "a list", null, "write a list")` is
 * ``"`over:` must be a list, but it is empty; write a list"``.
 */
export function valueTypeError(field: string, needed: string, value: unknown, fix: string): string {
  if (value === null) return `\`${field}:\` must be ${needed}, but it is empty; ${fix}`;
  return `\`${field}:\` must be ${needed}, but YAML read it as ${yamlReadAs(value)}; ${fix}`;
}

/**
 * Return the load error message for a text field whose value YAML read as non-text.
 *
 * @param field The field's path as authored, such as `prompt` or `questions[0].header`.
 * @param value The field's value as YAML read it.
 * @param fix What the author should write instead. `null` uses "write the text" for an empty
 *   value and "put it in quotes" otherwise.
 * @returns The message, naming what YAML read the value as and the fix.
 *
 * Example: `notTextError("prompt", 5n)` is
 * ``"`prompt:` must be text, but YAML read it as an integer; put it in quotes"``;
 * `notTextError("questions[0].header", null)` is
 * ``"`questions[0].header:` must be text, but it is empty; write the text"``.
 */
export function notTextError(field: string, value: unknown, fix: string | null = null): string {
  fix ??= value === null ? "write the text" : "put it in quotes";
  return valueTypeError(field, "text", value, fix);
}

/**
 * Return the field and value of an `LLMConfig` error that is a text field read as non-text, or
 * `null`.
 *
 * Only the first issue is read, so the field named agrees with the range the caller locates from
 * that same first issue. It is `null` when that issue is not a `string_type` failure, or is the
 * `str` member of a union field, which takes more than text.
 *
 * @param error The `ValidationError` `new LLMConfig(cfg)` threw.
 * @param cfg The fields that were checked; the value is read from it along the issue's path,
 *   since issues carry no input.
 * @returns The field's path as authored (such as `anthropic.inference_geo`) and its value, or
 *   `null` when the first issue is not a text field read as non-text.
 */
export function notTextDetail(
  error: ValidationError,
  cfg: Readonly<Record<string, unknown>>,
): [string, unknown] | null {
  const first = error.issues[0];
  if (first === undefined || first.type !== "string_type") return null;
  const { loc } = first;
  if (loc.at(-1) === "str") {
    // A union reports one issue per member, the `str` member first; any other issue under the same
    // parent (a list member's item issue extends it) marks a field that takes more than text.
    const parent = loc.slice(0, -1);
    if (error.issues.some((issue) => issue !== first && parent.every((step, i) => issue.loc[i] === step))) {
      return null;
    }
  }
  let value: unknown = cfg;
  for (const step of loc) {
    // Union member labels and variant tags are steps of the path but not keys of the value.
    if (typeof step === "number") {
      if (isList(value)) value = value[step];
    } else if (isRecord(value) && Object.hasOwn(value, step)) {
      value = value[step];
    }
  }
  return [siteLabel(loc), value];
}

/**
 * Reject a text or expression field whose value YAML read as non-text.
 *
 * @param kind The node kind, for the message.
 * @param nodeId The node id, for the message.
 * @param key The authored field name.
 * @param value The field's authored value.
 * @param range Where the error points.
 * @param diagnostics Factory for located load errors.
 * @param options.required Whether the field needs a value: `false` (the default) lets `null`
 *   through as an absent field; `true` rejects it as empty.
 * @param options.fix What the author should write instead; `null` uses `notTextError`'s default.
 * @throws LoadError when `value` is neither text nor `null`, or is `null` while `required` is set.
 */
export function rejectNonText(
  kind: string,
  nodeId: string,
  key: string,
  value: unknown,
  range: SourceRange | null,
  diagnostics: LoadDiagnostics,
  options: { required?: boolean; fix?: string | null } = {},
): void {
  const { required = false, fix = null } = options;
  if (typeof value !== "string" && (value !== null || required)) {
    throw diagnostics.error(
      `node ${reprText(nodeId)} (kind=${kind}): ${notTextError(key, value, fix)}`,
      { range },
    );
  }
}

/**
 * Read a CALL's, MAP's or LOOP's `call:` in `fields`: text names a callable, and a one-key
 * mapping `{billing: quote}` a def of the library `billing`, read into `call` and `def`. The
 * messages name a tool's forms too, which a `call` node naming a tool reads as a TOOL node.
 *
 * @throws LoadError at `call:` for any other value, `null` included.
 */
export function readCallTarget(
  kind: string,
  nodeId: string,
  fields: Record<string, unknown>,
  range: SourceRange | null,
  diagnostics: LoadDiagnostics,
): void {
  const raw = fields["call"] ?? null;
  const fail = (problem: string) => diagnostics.error(`node ${reprText(nodeId)} (kind=${kind}): ${problem}`, { range });
  if (typeof raw === "string") return;
  if (!isRecord(raw)) {
    const fix = raw === null ? "write a callable name" : "put it in quotes";
    throw fail(valueTypeError("call", "a callable name, `{library: def}` or `{group: tool}`", raw, fix));
  }
  const keys = Object.keys(raw);
  if (keys.length !== 1 || keys[0] === "") {
    throw fail("`call:` names one callable: `greet`, `{billing: quote}` or `{crm: lookup}`");
  }
  const alias = keys[0]!;
  const def = raw[alias];
  if (typeof def !== "string" || def === "") {
    const first = Array.isArray(def) ? def[0] : undefined;
    const example = typeof first === "string" && first !== "" ? escapeText(first) : "quote";
    const shown = escapeText(alias);
    throw fail(`\`call: {${shown}: ...}\` names one def or tool; write \`call: {${shown}: ${example}}\``);
  }
  fields["call"] = alias;
  fields["def"] = def;
}

/**
 * Return the range of the value at `path` under `cursor`, or `null` when it has none.
 *
 * `null` also covers a path the cursor can't walk (such as past a recursive alias cut), so the
 * caller's error falls back to an enclosing range.
 */
export function rangeAt(cursor: SourceCursor, path: readonly (string | number)[]): SourceRange | null {
  return cursorAt(cursor, path)?.range ?? null;
}

/**
 * Refuse an `!include(T)` at each of `fields` of a node body, as `NodeDescriptor.writtenFields`
 * reads them: on or in each field's value, or as a list or mapping on the way to it, which holds
 * the field.
 *
 * @throws LoadError at the first one, naming its file and the field.
 */
function rejectWrittenIncludes(
  body: SourceCursor,
  fields: readonly (readonly [path: string, what: string])[],
  diagnostics: LoadDiagnostics,
): void {
  for (const [path, what] of fields) {
    const steps = path.split(".").map((step) => ({ each: step.endsWith("[]"), key: step.replace(/\[\]$/, "") }));
    const leaf = steps.at(-1)!.key;
    // A list or mapping read from a file on the way holds the field.
    const onTheWay = (cursor: SourceCursor, key: string): void => {
      const value = cursor._valueView();
      if (cursor.typedInclude !== null && (isRecord(value) || isList(value))) {
        rejectIncludeIn(cursor, key, `\`${leaf}:\`, ${what}`, diagnostics);
      }
    };
    let found = [body];
    for (const [index, { each, key }] of steps.entries()) {
      const last = index === steps.length - 1;
      const next: SourceCursor[] = [];
      for (const at of found) {
        if (!isRecord(at._valueView()) || !at.has(key)) continue;
        const child = at.child(key);
        if (last && !each) {
          rejectIncludeIn(child, key, what, diagnostics);
          continue;
        }
        onTheWay(child, key);
        if (!each) {
          next.push(child);
        } else if (isList(child._valueView())) {
          for (const item of child.children()) {
            if (last) rejectIncludeIn(item, key, what, diagnostics);
            else onTheWay(item, key);
            next.push(item);
          }
        }
      }
      found = next;
    }
  }
}

/**
 * Return the value at `path` under `cursor`, or `null` for a path the cursor can't walk (such as
 * past a recursive alias cut).
 */
export function cursorAt(cursor: SourceCursor, path: readonly (string | number)[]): SourceCursor | null {
  try {
    for (const step of path) cursor = cursor.child(step);
  } catch (error) {
    if (error instanceof SourceAccessError) return null;
    throw error;
  }
  return cursor;
}

/**
 * Return the input name when `text` is exactly one `${name}` span, else `null`.
 *
 * `null` also covers surrounding text, a dotted path, a call, an operator, and a span that does
 * not parse.
 */
export function wholeRefName(text: string): string | null {
  let segments: TemplateSegment[];
  try {
    segments = scanTemplate(text);
  } catch (error) {
    if (error instanceof ExpressionError) return null;
    throw error;
  }
  const [segment] = segments;
  if (segments.length !== 1 || !(segment instanceof Span) || !isBareName(segment.tree)) return null;
  return String(segment.tree.children[0]);
}

/**
 * Reject a name a node reads by bare name in its expressions when it is `inf`, since `${inf}`
 * reads infinity, not the name.
 *
 * @param where What the name is, for the message, such as `node 'a' input 'inf'`.
 * @param name The authored name.
 * @param range Where the error points: the name's key.
 * @param diagnostics Factory for located load errors.
 * @throws LoadError when `name` is `inf`.
 */
export function rejectInfinityName(
  where: string,
  name: string,
  range: SourceRange | null,
  diagnostics: LoadDiagnostics,
): void {
  if (name === "inf") {
    throw diagnostics.error(
      `${where}: \`inf\` is infinity in an expression, so \${inf} can't read it; rename it`,
      { range },
    );
  }
}

/** Presents an origin registered before the file's catalog is final. */
export type OriginPresenter = (origin: OriginRef) => DiagnosticFrame | null;

/** Compiles one node's authored `output:` declaration at its build position. */
export type OutputContractReader = (nodeId: string, outputSpec: unknown) => ValueContract | null;

/** Compiles one node's local variable declarations at their build position. */
export type VariableDeclarationReader = (nodeId: string, declarations: unknown) => Parameter[] | null;

/**
 * Resolves one parent binding's output contract from the flow inputs and the producers it
 * references, given a diagnostic label, the binding and the binding's range.
 */
export type BindingContractReader = (
  label: string,
  binding: unknown,
  range: SourceRange | null,
) => OutputContract | null;

/** The map or loop node that runs a generated tool body. */
export interface BodyOwner {
  /** How run start names the body's TOOL node: `map node 'fetch'`. */
  readonly label: string;
  /** The inputs of the flow the node is in, whose memories a mistyped tool group is matched against. */
  readonly flowInputs: ReadonlyMap<string, Type>;
}

/** The inputs a node `build` reads; frozen. */
export class BuildContext {
  /** The flow's named types, for reading declared types. */
  readonly registry: TypeRegistry;
  /** Resolves a callable by id for call, map, loop and an agent's flow tools; `null` for leaves. */
  readonly resolver: CallableResolver | null;
  /**
   * The section of the file declaring a name, `defs` or `uses`, which an agent may grant as a
   * tool; `null` for neither.
   */
  readonly callableSection: (name: string) => "defs" | "uses" | null;
  /** The file's `defs:` entries and `uses:` aliases, in written order. */
  readonly callableNames: () => readonly string[];
  /** The tool module a `uses:` alias of the file imports, by alias; `null` for any other name. */
  readonly toolModule: (name: string) => ToolModuleRef | null;
  /** The opaque file name an inline CODE body reports in its errors. */
  readonly sourceFile: string;
  /** The directory a CODE reference resolves against; `null` when not known. */
  readonly baseDir: string | null;
  /** Presents an origin registered before the file's catalog is final. */
  readonly resolveOrigin: OriginPresenter | null;
  /** Factory for located load errors. */
  readonly diagnostics: LoadDiagnostics;
  /** Compiles one authored `output:` declaration at its build position. */
  readonly outputContractReader: OutputContractReader | null;
  /** Compiles one node's local variable declarations at their build position. */
  readonly variableDeclarationReader: VariableDeclarationReader | null;
  /** Resolves one parent binding's output contract; LOOP reads it to type a carried field its body omits. */
  readonly bindingContractReader: BindingContractReader | null;
  /**
   * The declared type of each input of the flow, def or inline body the node is declared in, so a
   * grant names one of its own memory inputs.
   */
  readonly flowInputs: ReadonlyMap<string, Type>;
  /** The memory types the load knows beyond the built-ins, which a grant's tools are checked against. */
  readonly memoryTypes: MemoryTypeTable;
  /** For a map's or loop's generated tool body, the node that runs it; else `null`. */
  readonly bodyOf: BodyOwner | null;

  /**
   * Create a context. Only `registry` is required; the readers, `resolver`, `baseDir` and `bodyOf`
   * default to `null`, `callableSection`, `callableNames` and `toolModule` to no name, `sourceFile`
   * to `"<inline-code>"`, `diagnostics` to an unlocated context, `flowInputs` to none and
   * `memoryTypes` to the built-ins only.
   */
  constructor(options: {
    registry: TypeRegistry;
    resolver?: CallableResolver | null;
    callableSection?: (name: string) => "defs" | "uses" | null;
    callableNames?: () => readonly string[];
    toolModule?: (name: string) => ToolModuleRef | null;
    sourceFile?: string;
    baseDir?: string | null;
    resolveOrigin?: OriginPresenter | null;
    diagnostics?: LoadDiagnostics;
    outputContractReader?: OutputContractReader | null;
    variableDeclarationReader?: VariableDeclarationReader | null;
    bindingContractReader?: BindingContractReader | null;
    flowInputs?: ReadonlyMap<string, Type>;
    memoryTypes?: MemoryTypeTable;
    bodyOf?: BodyOwner | null;
  }) {
    const {
      registry,
      resolver = null,
      callableSection = () => null,
      callableNames = () => [],
      toolModule = () => null,
      sourceFile = "<inline-code>",
      baseDir = null,
      resolveOrigin = null,
      diagnostics = new LoadDiagnostics(),
      outputContractReader = null,
      variableDeclarationReader = null,
      bindingContractReader = null,
      flowInputs = new Map<string, Type>(),
      memoryTypes = NO_MEMORY_TYPES,
      bodyOf = null,
    } = options;
    this.registry = registry;
    this.resolver = resolver;
    this.callableSection = callableSection;
    this.callableNames = callableNames;
    this.toolModule = toolModule;
    this.sourceFile = sourceFile;
    this.baseDir = baseDir;
    this.resolveOrigin = resolveOrigin;
    this.diagnostics = diagnostics;
    this.outputContractReader = outputContractReader;
    this.variableDeclarationReader = variableDeclarationReader;
    this.bindingContractReader = bindingContractReader;
    this.flowInputs = flowInputs;
    this.memoryTypes = memoryTypes;
    this.bodyOf = bodyOf;
    Object.freeze(this);
  }
}

/**
 * A built node plus the Compose-owned assembly metadata; frozen.
 *
 * `nodeRange`, `fieldRanges` and `fieldLabels` exist only while Compose validates the assembled
 * graph, and are dropped before the compiled flow is built.
 */
export class BuildResult {
  /** The runtime node. */
  readonly node: Node;
  /** The flow-owned wiring: parameter name to its source. */
  readonly wiring: Map<string, unknown>;
  /** The edges the node owns; empty except for a CASE. */
  readonly edges: readonly Edge[];
  /** The node body's range. */
  readonly nodeRange: SourceRange | null;
  /** Each authored site's range, keyed by `siteKey`. */
  readonly fieldRanges: Map<string, SourceRange>;
  /**
   * Site label (a field name, or an input's `input 'x'` label) to the full author-facing
   * phrase that names the site in diagnostics.
   */
  readonly fieldLabels: Map<string, string>;

  /** Create a result; `edges` defaults to empty and is copied, the metadata to empty or `null`. */
  constructor(options: {
    node: Node;
    wiring: Map<string, unknown>;
    edges?: readonly Edge[];
    nodeRange?: SourceRange | null;
    fieldRanges?: Map<string, SourceRange>;
    fieldLabels?: Map<string, string>;
  }) {
    const { node, wiring, edges = [], nodeRange = null, fieldRanges = new Map(), fieldLabels = new Map() } =
      options;
    this.node = node;
    this.wiring = wiring;
    this.edges = Object.freeze([...edges]);
    this.nodeRange = nodeRange;
    this.fieldRanges = fieldRanges;
    this.fieldLabels = fieldLabels;
    Object.freeze(this);
  }

  /**
   * Return the author-facing name of one site of this node in a diagnostic.
   *
   * @param nodeId The id this node is built under.
   * @param site A site label: a field name (`prompt`) or an input's label (`input 'x'`).
   * @returns The site's `fieldLabels` phrase when a desugar set one, else
   *   `node '<nodeId>' <site>`.
   */
  siteName(nodeId: string, site: string): string {
    return this.fieldLabels.get(site) || `node ${reprText(nodeId)} ${site}`;
  }
}

/** The fields a descriptor's constructor takes: every field but `id` is optional. */
export interface NodeDescriptorFields {
  id: string;
  nodeName?: string | null;
  dependsOn?: readonly string[];
  runsAfter?: readonly string[];
  env?: Readonly<Record<string, unknown>>;
  /** `null` reads as empty, as an authored empty `input:` parses. */
  inputs?: Readonly<Record<string, unknown>> | null;
  outputs?: unknown;
  inputTypes?: Map<string, ValueContract>;
  host?: string | null;
  fieldLabels?: Map<string, string>;
  callSite?: readonly (string | number | null)[] | null;
  origin?: OriginRef | null;
  range?: SourceRange | null;
  fieldRanges?: Map<string, SourceRange>;
  assertRanges?: (SourceRange | null)[];
}

/**
 * The base every `compose/nodes/<kind>.ts` descriptor extends: the fields common to all nodes.
 *
 * The statics are the per-kind parse contract each kind overrides, e.g.
 * `static override readonly allowed = this.allow("prompt")`.
 *
 * Descriptors are readonly but not frozen: the base can't freeze before the subclass assigns its
 * fields. Each constructor takes one options object keyed by field names, and each class assigns
 * its own fields after `super(fields)`; `replace` rebuilds through the kind's constructor. A kind
 * must not redeclare a base field, since an ES2022 class field resets it to `undefined` after
 * `super()`; to narrow a base field's type, write `declare readonly x: T`.
 */
export class NodeDescriptor {
  /**
   * The kind's `kind:` discriminator; empty on the base. A kind another kind extends declares it
   * `: string`, since a readonly literal would type it as that one text.
   */
  static readonly kind: string = "";
  /**
   * The complete set of body keys this kind accepts: the commons and `kind` here, which each
   * kind extends with `allow`. `inputs` and `outputs` are the carriers for the authored
   * `input:` and `output:`.
   */
  static readonly allowed: ReadonlySet<string> = new Set(["kind", "node_name", "depends_on", "runs_after", "env"]);
  /** The body keys this kind requires; empty on the base, extended with `require`. */
  static readonly required: ReadonlySet<string> = new Set();
  /**
   * Appended to the unknown-key error for an authored `when:`, since no kind takes a top-level
   * condition and the bare error would leave the author guessing where it goes.
   */
  static readonly whenHint: string =
    "; to run a node only when a condition holds, route to it from a `case` node " +
    "(`cases: [{when: ..., then: <node>}]`)";
  /** The descriptor fields carrying `${...}` binding text, for the kind-blind ref walk. */
  static readonly bindingFields: readonly string[] = [];
  /**
   * The body fields that hold something written in the flow, such as a condition, which no
   * `!include(T)` may give, each with what it holds. A step `a.b` reads key `b` of mapping `a`,
   * and `a[].b` key `b` of each item of list `a`. `parse` refuses an `!include(T)` on or in
   * any of them, or on a list or mapping on the way, before it reads the body.
   */
  static readonly writtenFields: readonly (readonly [path: string, what: string])[] = [["asserts", "assertions"]];
  /**
   * Body key to descriptor field name, where a key collides with a reserved word (`case`'s
   * `else` is `else_`); other keys take their camelCase name.
   */
  static readonly keywordRemap: ReadonlyMap<string, string> = new Map();
  /**
   * Whether the node reads its `input:` names as bare locals (in prompts, conditions and node
   * asserts), so an input named `inf` is refused; `map`'s names are its child's parameters.
   */
  static readonly inputsAreLocals: boolean = true;

  /** The node's key in the `nodes:` map. */
  readonly id: string;
  /** The display title. */
  readonly nodeName: string | null;
  /** Run-ordering sources that co-skip this node when they skip. */
  readonly dependsOn: readonly string[];
  /** Run-ordering sources that gate this node without co-skipping it. */
  readonly runsAfter: readonly string[];
  /** Static per-node config, merged under the flow `env:` at build. */
  readonly env: Readonly<Record<string, unknown>>;
  /** The authored `input:` bindings: parameter name to binding. */
  readonly inputs: Readonly<Record<string, unknown>>;
  /** The authored `output:` declaration; `null` when absent. */
  readonly outputs: unknown;
  /** The declared type of each typed `input:` binding; Compose fills it at load. */
  readonly inputTypes: Map<string, ValueContract>;
  /**
   * The id of the node a desugar pass lifted this node out of, or `null`; the lifted node runs
   * only when its host can.
   */
  readonly host: string | null;
  /** Site label to the author-facing phrase naming it, set on a desugared node. */
  readonly fieldLabels: Map<string, string>;
  /**
   * The address of the authored binding a lifted `call(...)` was written in: `["input", hostId,
   * key]` for a node input (a value entry's key is its id), `["field", hostId, field]` for a MAP
   * `over:`, `["output", key]` for a flow output (`key` is `null` for a single output), `["assert",
   * index]` for a flow `asserts:` item, and `["then", caseId, index]` / `["else", caseId]` for a
   * CASE branch. `null` on an authored node.
   */
  readonly callSite: readonly (string | number | null)[] | null;
  /** The opaque authored node identity. */
  readonly origin: OriginRef | null;
  /** The node body's range. */
  readonly range: SourceRange | null;
  /**
   * Each authored site's range, keyed by `siteKey`; `_finish` copies it to the build result.
   * Mutable because `parseNodes` adds each `input:` binding's range after the kind's `parse`.
   */
  readonly fieldRanges: Map<string, SourceRange>;
  /**
   * One range per authored assert, in order (`null` where none exists). Kept out of
   * `fieldRanges` because two identical asserts still need distinct carets. Mutable because
   * `parseNodes` appends the ranges after the kind's `parse`.
   */
  readonly assertRanges: (SourceRange | null)[];

  /**
   * Create a descriptor from `fields`; absent fields take empty or `null` values.
   *
   * @throws TypeError when `origin` isn't an `OriginRef` or `null`.
   */
  constructor(fields: NodeDescriptorFields) {
    validateOptionalOrigin(fields.origin ?? null, "node descriptor origin");
    this.id = fields.id;
    this.nodeName = fields.nodeName ?? null;
    this.dependsOn = fields.dependsOn ?? [];
    this.runsAfter = fields.runsAfter ?? [];
    this.env = fields.env ?? {};
    this.inputs = fields.inputs ?? {};
    this.outputs = fields.outputs ?? null;
    this.inputTypes = fields.inputTypes ?? new Map();
    this.host = fields.host ?? null;
    this.fieldLabels = fields.fieldLabels ?? new Map();
    this.callSite = fields.callSite ?? null;
    this.origin = fields.origin ?? null;
    this.range = fields.range ?? null;
    this.fieldRanges = fields.fieldRanges ?? new Map();
    this.assertRanges = fields.assertRanges ?? [];
  }

  /** The kind's `kind:` discriminator: the class's static `kind`. */
  get kind(): string {
    return (this.constructor as typeof NodeDescriptor).kind;
  }

  /** Return this class's `allowed` set with `keys` added: how a kind lists its own body keys. */
  static allow(...keys: string[]): ReadonlySet<string> {
    return new Set([...this.allowed, ...keys]);
  }

  /** Return this class's `required` set with `keys` added: how a kind lists its required keys. */
  static require(...keys: string[]): ReadonlySet<string> {
    return new Set([...this.required, ...keys]);
  }

  /**
   * Parse one node body into this kind's descriptor: the template every kind shares.
   *
   * Runs `_normalizeCursor`, then `_checkKeys`, then reads each present own key (`allowed`
   * minus the base's) under its field name, recording its range under `siteKey("field", key)`,
   * then `_validateFields` and `_readCommonFields`, and constructs the descriptor.
   *
   * A kind that overrides it keeps the `this: T` signature and casts, since `super.parse`
   * returns the generic `InstanceType<T>`, which doesn't expose the kind's fields:
   *
   * ```ts
   * static override parse<T extends typeof NodeDescriptor>(
   *   this: T,
   *   nodeId: string,
   *   cursor: SourceCursor,
   * ): InstanceType<T> {
   *   const desc = super.parse(nodeId, cursor) as AgentDescriptor;
   *   // ... check or rewrite `desc` ...
   *   return desc as InstanceType<T>;
   * }
   * ```
   *
   * @param nodeId The node's id.
   * @param cursor The node body.
   * @returns A descriptor of this class.
   * @throws LoadError for an unknown or missing key, or a bad field value.
   */
  static parse<T extends typeof NodeDescriptor>(
    this: T,
    nodeId: string,
    cursor: SourceCursor,
  ): InstanceType<T> {
    rejectWrittenIncludes(cursor, this.writtenFields, LoadDiagnostics.fromCursor(cursor));
    const normalized = this._normalizeCursor(cursor);
    const diagnostics = LoadDiagnostics.fromCursor(normalized);
    this._checkKeys(nodeId, normalized);
    const body = normalized._valueView() as ValueRecord;
    const ownRange = normalized.range;
    const ranges = new Map<string, SourceRange>();
    const fields: Record<string, unknown> = { id: nodeId };
    for (const key of this.allowed) {
      if (NodeDescriptor.allowed.has(key) || !Object.hasOwn(body, key)) continue;
      const range = normalized.rangeOf(key);
      if (range !== null) ranges.set(siteKey("field", key), range);
      // A node's `output:` types are tags, which the parsed value drops; a case's `output:` is
      // only read to be refused.
      const value = key === "outputs" && this.kind !== "case" ? outputDeclarationText(normalized.child(key)) : normalized.get(key);
      fields[this.keywordRemap.get(key) ?? camelCase(key)] = value;
    }
    this._validateFields(nodeId, fields, ranges, ownRange, diagnostics, normalized);
    this._readCommonFields(nodeId, normalized, fields, ranges);
    const descriptorFields = { ...fields, range: ownRange, fieldRanges: ranges } as NodeDescriptorFields;
    return new this(descriptorFields) as InstanceType<T>;
  }

  /**
   * Return the cursor `_checkKeys` inspects; unchanged by default. A kind may override it for a
   * source-aware projection or a retired-key check.
   */
  static _normalizeCursor(cursor: SourceCursor): SourceCursor {
    return cursor;
  }

  /**
   * The kind a body's messages name: this kind, unless `cursor`'s body was written under another
   * kind's name, as a `kind: call` naming a tool is.
   */
  static _writtenKind(cursor: SourceCursor): string {
    return this.kind;
  }

  /**
   * Reject a body key outside `allowed` and `also`, at its value (a `when:` adds `whenHint`), then a
   * missing `required` key, at the body.
   *
   * @param also More keys the body may hold, as `allowed` names them: a map naming a tool takes the
   *   tool call's own.
   * @throws LoadError for the first offending key.
   */
  static _checkKeys(nodeId: string, cursor: SourceCursor, also: readonly string[] = []): void {
    const diagnostics = LoadDiagnostics.fromCursor(cursor);
    const body = cursor._valueView() as ValueRecord;
    const subject = `node ${reprText(nodeId)} (kind=${this._writtenKind(cursor)})`;
    const allowed = new Set([...this.allowed, ...also]);
    for (const key of Object.keys(body)) {
      if (allowed.has(key)) continue;
      const hint = key === "when" ? this.whenHint : "";
      // Name the authored spellings, the offending key's too; the plural carrier names fail to load.
      const field = writtenKey(key);
      const surface = new Set([...allowed].map(writtenKey));
      throw diagnostics.error(
        `${subject}: field ${reprText(field)} is not allowed ` +
          `(allowed: ${[...surface].sort(compareCodeUnits).join(", ")})${hint}`,
        { range: cursor.rangeOf(key) },
      );
    }
    for (const key of this.required) {
      if (!Object.hasOwn(body, key)) {
        throw diagnostics.error(`${subject}: missing required field ${reprText(writtenKey(key))}`, {
          range: cursor.range,
        });
      }
    }
  }

  /**
   * Read the common `node_name`, `depends_on`, `runs_after` and `env` fields into `fields` and
   * their ranges into `ranges`, both in place.
   *
   * @throws LoadError for a non-text `node_name:`, an ordering field that isn't a list of
   *   text, or an `env:` that isn't a mapping or holds a value nested too deep.
   */
  static _readCommonFields(
    nodeId: string,
    cursor: SourceCursor,
    fields: Record<string, unknown>,
    ranges: Map<string, SourceRange>,
  ): void {
    const diagnostics = LoadDiagnostics.fromCursor(cursor);
    const body = cursor._valueView() as ValueRecord;
    for (const key of ["node_name", "depends_on", "runs_after"]) {
      if (!Object.hasOwn(body, key)) continue;
      const value = cursor.get(key);
      const range = cursor.rangeOf(key);
      if (key === "node_name") {
        rejectNonText(this._writtenKind(cursor), nodeId, key, value, range, diagnostics);
      } else {
        this._checkOrderingField(nodeId, key, value, cursor, diagnostics);
      }
      fields[camelCase(key)] = value;
      if (range !== null) ranges.set(siteKey("field", key), range);
    }
    if (Object.hasOwn(body, "env")) {
      if (!isRecord(body["env"])) {
        const subject = `node ${reprText(nodeId)} (kind=${this._writtenKind(cursor)})`;
        throw diagnostics.error(`${subject}: \`env:\` must be a mapping with string keys`, {
          range: cursor.rangeOf("env"),
        });
      }
      const env = cursor.mapping("env");
      checkEnvValues(env, `node ${reprText(nodeId)} `, cursor.child("env"), diagnostics);
      fields["env"] = env;
      const range = cursor.rangeOf("env");
      if (range !== null) ranges.set(siteKey("field", "env"), range);
    }
  }

  /**
   * Reject a `depends_on:` or `runs_after:` value that isn't a list of text; a bare text value
   * gets a hint to wrap it in a list, the likely intent.
   *
   * @throws LoadError at the field.
   */
  static _checkOrderingField(
    nodeId: string,
    key: string,
    value: unknown,
    cursor: SourceCursor,
    diagnostics: LoadDiagnostics,
  ): void {
    if (Array.isArray(value) && value.every((item) => typeof item === "string")) return;
    let got: string;
    if (Array.isArray(value)) got = "a list with a non-string item";
    else if (isRecord(value)) got = "a mapping";
    else if (value === null) got = "null";
    else got = `${typeName(value)} ${valueRepr(value)}`;
    let message =
      `node ${reprText(nodeId)} (kind=${this._writtenKind(cursor)}): \`${key}:\` must be a list of ` +
      `node ids (got ${got})`;
    if (typeof value === "string" && value !== "") message += `; write \`${key}: [${value}]\``;
    throw diagnostics.error(message, { range: cursor.rangeOf(key) });
  }

  /**
   * Check the kind's own fields after the template `parse` reads them; a kind overrides it and
   * calls `super`. By default a present, non-null `inputs` must be a mapping and a present
   * `asserts` a list of text.
   *
   * @param nodeId The node's id.
   * @param fields The fields read so far, by field name.
   * @param ranges The field ranges recorded so far.
   * @param ownRange The node body's range, for an error about an absent field.
   * @param diagnostics Factory for located load errors.
   * @param cursor The node body, for errors located inside a field.
   * @throws LoadError for a bad `input:` or `asserts:`.
   */
  static _validateFields(
    nodeId: string,
    fields: Record<string, unknown>,
    ranges: Map<string, SourceRange>,
    ownRange: SourceRange | null,
    diagnostics: LoadDiagnostics,
    cursor: SourceCursor,
  ): void {
    const inputs = fields["inputs"];
    const subject = `node ${reprText(nodeId)} (kind=${this._writtenKind(cursor)})`;
    if (inputs !== undefined && inputs !== null && !isRecord(inputs)) {
      throw diagnostics.error(`${subject}: ${inputShapeProblem(this.kind, inputs)}`, {
        range: ranges.get(siteKey("field", "inputs")) ?? ownRange,
      });
    }
    const asserts = fields["asserts"];
    if (
      asserts !== undefined &&
      asserts !== null &&
      !(Array.isArray(asserts) && asserts.every((item) => typeof item === "string"))
    ) {
      throw diagnostics.error(`${subject}: \`asserts:\` must be a list of strings`, {
        range: ranges.get(siteKey("field", "asserts")) ?? null,
      });
    }
  }

  /**
   * Return the declared `output:` as one contract, or `null` when there is none.
   *
   * `ctx.outputContractReader`, when set, compiles the declaration at this build position;
   * otherwise the source-free type reader does. A kind whose output is inferred may return a
   * partial record.
   *
   * @throws LoadError when the declaration isn't a valid type expression.
   * @throws TypeError when the reader returns anything but an exact `ValueContract` or `null`.
   */
  outputContract(ctx: BuildContext): OutputContract | null {
    if (this.outputs === null) return null;
    const diagnostics = ctx.diagnostics;
    try {
      if (ctx.outputContractReader !== null) {
        const contract = ctx.outputContractReader(this.id, this.outputs);
        if (contract !== null) {
          if (!isExactly(contract, ValueContract)) {
            throw new YianTypeError("output contract reader must return an exact ValueContract or null");
          }
          return contract;
        }
      }
      return new ValueContract(readType(this.outputs, ctx.registry, { diagnostics }));
    } catch (error) {
      if (!(error instanceof LoadError) || error.diagnostic.frames.length > 0) throw error;
      throw diagnostics.prepend(error, {
        range: this.fieldRanges.get(siteKey("field", "outputs")) ?? this.range,
        cause: error,
      });
    }
  }

  /** Return the authored `input:` names as untyped parameters; the flow owns the sources. */
  sinkParams(): Parameter[] {
    return Object.keys(this.inputs).map((name) => new Parameter(name));
  }

  /** Return the authored `input:` map as the flow-owned wiring: parameter name to source. */
  sinkWiring(): Map<string, unknown> {
    return new Map(Object.entries(this.inputs));
  }

  /**
   * Return this descriptor with kind-owned authored origins attached; the base owns none and
   * returns itself. A kind with ordered or interior operations overrides it and registers
   * those sites through the file's catalog builder.
   *
   * @param cursor The normalized authored node occurrence.
   * @param options.sitePath The node occurrence's complete semantic path.
   * @param options.catalogBuilder The file's registry that mints source-neutral origins.
   */
  withSourceOrigins(
    cursor: SourceCursor,
    options: { sitePath: readonly (string | number)[]; catalogBuilder: SourceCatalogBuilder },
  ): this {
    return this;
  }

  /**
   * Build this descriptor into a runtime node and its flow-owned wiring; each kind overrides
   * it, usually ending with `_finish`.
   *
   * @throws Error on the base, which has no build.
   */
  build(ctx: BuildContext): BuildResult {
    throw new Error(`${this.constructor.name} has no build`);
  }

  /**
   * Stamp this descriptor's `origin` onto `node` and return the build result, holding copies
   * of the ranges and field labels: the one place every build attaches source metadata.
   *
   * @throws TypeError when `origin` isn't an `OriginRef` or `null`.
   */
  _finish(node: Node, wiring: Map<string, unknown>, edges: readonly Edge[] = []): BuildResult {
    validateOptionalOrigin(this.origin, "node descriptor origin");
    node.origin = this.origin;
    return new BuildResult({
      node,
      wiring,
      edges,
      nodeRange: this.range,
      fieldRanges: new Map(this.fieldRanges),
      fieldLabels: new Map(this.fieldLabels),
    });
  }

  /**
   * Return a copy with `changes` applied, rebuilt through this class's constructor.
   *
   * `changes` is keyed by field name; the base fields are type-checked and a kind's own fields
   * pass through, so a kind's method can call `this.replace({ codeOrigin })`.
   */
  replace(changes: Partial<NodeDescriptorFields> & Readonly<Record<string, unknown>>): this {
    const cls = this.constructor as new (fields: NodeDescriptorFields) => this;
    return new cls({ ...this, ...changes });
  }
}

/** The authored spelling of each carrier key, for the unknown-key message. */
const SURFACE_NAMES: ReadonlyMap<string, string> = new Map([
  ["inputs", "input"],
  ["outputs", "output"],
]);

/** The key the author wrote for body key `key`: `input` for `inputs`, say. */
function writtenKey(key: string): string {
  return SURFACE_NAMES.get(key) ?? key;
}

/** Return the camelCase field name of a snake_case YAML key: `node_name` is `nodeName`. */
function camelCase(key: string): string {
  return key.replace(/_([a-z0-9])/g, (_match, letter: string) => letter.toUpperCase());
}

/** Whether any text inside `value`, or `value` itself, holds a `${...}` span. */
function holdsSpan(value: unknown): boolean {
  if (typeof value === "string") return hasSpan(value);
  if (isRecord(value)) return Object.values(value).some(holdsSpan);
  if (Array.isArray(value)) return value.some(holdsSpan);
  return false;
}
