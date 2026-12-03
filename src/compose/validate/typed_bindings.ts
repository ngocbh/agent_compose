/**
 * Graph stage: reject typed bindings whose value can never fit the declared type.
 *
 * A typed binding (`name: !Type value`, on a node input or a flow output) states the type its
 * value must have; the binder enforces it at runtime. A literal right side is already checked
 * against its type when the binding is split, where the authored text is at hand. This load pass
 * rejects the remaining bindings that could never pass the runtime check:
 *
 * - a string source with no `${...}` span (an escaped `$${x}`) is literal text, so it is checked
 *   exactly with the same write-boundary check the binder uses;
 * - a reference or expression is inferred from its raw source over the producer and flow-input
 *   contracts, and rejected only when that type is disjoint from the declared one. A narrower
 *   inferred type (an Optional source, a str into a Literal) loads and is left to the runtime
 *   check, as is an unproven source;
 * - a lone `${item}` or `${item.field}` read on a node that binds per item (MAP) is inferred from
 *   the element type of its `over` source, when that is a proven list;
 * - a value template is inferred from its structure, and each typed binding nested in it is
 *   checked the same way at its own path and origin.
 *
 * An AGENT's reserved `__llm_config` input is skipped: `llm_config_sources.ts` checks its tags at
 * the authored `llm_config` field (`typedValueError`), without CASE narrowing.
 *
 * `inferBindingType` returns the type one binding is proven to produce (a typed binding's
 * declared type, a literal's exact type, or a reference's inferred type), for passes that record
 * binding types rather than reject them. `localInputContracts` returns the proven contracts each
 * node-local name may have, for the passes that field-check what a node reads from its own inputs
 * (prompts).
 *
 * Node inputs are checked as soon as producer contracts exist, before the CALL, MAP, and LOOP
 * checks that compare the declared type with a child's parameters; flow outputs are checked once
 * their contracts are attached. A node input error locates at the binding's registered value
 * origin, else its `input:` entry range, else the node range; a flow output error at its
 * registered origin, else the `output:` range.
 *
 * Knows about: `compile/validation` (the type relation), `compile/output_contracts` (output-contract
 * inference, literals and the `${item}` scope), `compile/model`, `expr` (template scanning),
 * `typesys`, `nodes` (binding carriers, the LOOP node, the AGENT's reserved key), `compose/helpers`
 * (load diagnostics and tag labels), `compose/nodes/base` and the narrowing view.
 */

import type { FlowOutput } from "../../compile/model.ts";
import { typeRelation } from "../../compile/validation.ts";
import { compareCodeUnits, reprText, type SourceRange } from "../../diagnostics.ts";
import { Tree } from "../../expr/grammar.ts";
import { LLM_CONFIG_KEY } from "../../nodes/agent/llm_values.ts";
import {
  Binding,
  bindingSource,
  isExactly,
  type OutputContract,
  ValueContract,
  type ValuePath,
  ValueTemplate,
} from "../../nodes/contracts.ts";
import { LoopNode } from "../../nodes/loop/node.ts";
import { EmptyFieldNameError } from "../../typesys/errors.ts";
import type { TypeRegistry } from "../../typesys/types.ts";
import {
  buildValueAs,
  canonicalTypeLabel,
  isList,
  isListKind,
  isRecord,
  type Type,
  TypeCheckError,
} from "../../typesys/values.ts";
import { LoadDiagnostics, type LoadError, locatedError, shownLiteral } from "../helpers/errors.ts";
import {
  bindingAlternatives,
  directReferenceParts,
  directReferencePath,
  itemContract,
  literalType,
  literalValue,
  loneSpanTree,
  NOT_LITERAL,
  projectOutputContract,
  resolveOutputBindingContract,
  templateContract,
  type TypeFn,
} from "../../compile/output_contracts.ts";
import { namedTypeLabel, pathLabel } from "../helpers/tags.ts";
import { type BuildResult, type OriginPresenter, siteKey } from "../nodes/base.ts";
import type { Narrowing } from "./narrowing.ts";

/** The proven contracts a node-local name's value has, and where it is bound from; frozen. */
export class LocalInput {
  /** A read is an error only when every alternative rejects it. */
  readonly alternatives: readonly OutputContract[];
  /**
   * The pool path the name is bound from when the binding's one `${...}` span reads exactly one
   * reference path (`${d.output}`, `${d.output :- null}`), else `null`; a member-only union hint
   * names it instead of the local name.
   */
  readonly source: string | null;

  /** Build the local input over a frozen copy of `alternatives`. */
  constructor(alternatives: readonly OutputContract[], source: string | null = null) {
    this.alternatives = Object.freeze([...alternatives]);
    this.source = source;
    Object.freeze(this);
  }
}

/**
 * Resolves a binding's registered origin to its source frame, or `null` when it doesn't resolve;
 * the build context's origin presenter, so the two can't drift.
 */
export type ResolveOrigin = OriginPresenter;

/**
 * Reject every typed node input that can never fit its declared type.
 *
 * @param flowWiring Final binding maps keyed by node id and parameter name; typed entries are
 *   `Binding`s with a contract.
 * @param producers Exact or partial node output contracts keyed by producer id.
 * @param flowInputs Exact flow input contracts keyed by input name.
 * @param buildResults Built nodes with their transient value ranges, the fallback location for a
 *   node input.
 * @param options.narrowing The union narrowing each param reads against, from the CASE branches
 *   that route its node; `null` (the default) reads every param against the unchanged maps.
 * @param options.typeFn Resolves a constructor name to its type for inference.
 * @param options.registry The flow's typedefs, so a message names a declared record or union by
 *   its typedef.
 * @param options.resolveOrigin Resolves a binding's registered origin to its source frame, the
 *   preferred location.
 * @param options.diagnostics Factory for located load errors.
 * @throws LoadError when a literal-text source does not fit its declared type, or a source's
 *   inferred type is disjoint from it. The input is named by its node's `BuildResult.siteName`, so
 *   an input a desugar copied onto a synth node is named as the node it was authored on.
 */
export function checkTypedInputs(
  flowWiring: ReadonlyMap<string, ReadonlyMap<string, unknown>>,
  producers: ReadonlyMap<string, OutputContract>,
  flowInputs: ReadonlyMap<string, ValueContract>,
  buildResults: ReadonlyMap<string, BuildResult>,
  options: {
    narrowing?: Narrowing | null;
    typeFn?: TypeFn | null;
    registry?: TypeRegistry | null;
    resolveOrigin?: ResolveOrigin | null;
    diagnostics?: LoadDiagnostics | null;
  } = {},
): void {
  const { narrowing = null, typeFn = null, registry = null, resolveOrigin = null } = options;
  const diagnostics = options.diagnostics ?? new LoadDiagnostics();
  for (const [nodeId, wiring] of flowWiring) {
    const result = buildResults.get(nodeId) ?? null;
    const [nodeProducers, nodeInputs] = narrowing !== null ? narrowing.forNode(nodeId) : [producers, flowInputs];
    const item = itemContract(result?.node ?? null, wiring, nodeProducers, nodeInputs, typeFn);
    for (const [name, binding] of wiring) {
      if (name === LLM_CONFIG_KEY) continue;
      for (const [path, typed] of typedSites(binding)) {
        const slot = pathLabel(name, path);
        const message = bindingError(typed, nodeProducers, nodeInputs, { item, typeFn, registry, slot });
        if (message === null) continue;
        let fallback: SourceRange | null = null;
        let where = `node ${reprText(nodeId)} input ${reprText(slot)}`;
        if (result !== null) {
          fallback = result.fieldRanges.get(siteKey("input", name)) ?? result.nodeRange;
          where = result.siteName(nodeId, `input ${reprText(slot)}`);
        }
        throw locatedError(`${where}: ${message}`, typed, fallback, resolveOrigin, diagnostics);
      }
    }
  }
}

/**
 * Return why a typed binding, or one nested in its value, can never fit its type.
 *
 * Nested bindings are checked first, innermost first, as `checkTypedInputs` checks a node input;
 * the contracts are used as given.
 *
 * @param binding A binding; untyped ones with no typed binding inside pass.
 * @param producers Node output contracts by producer id.
 * @param flowInputs Flow input contracts by name.
 * @param options.typeFn Resolves a constructor name to its type.
 * @param options.registry The flow's typedefs, so the message names a declared record or union by
 *   its typedef.
 * @param options.slot The binding's slot as the message names a path inside it (default `""`).
 * @returns The first error message, without the binding's name, or `null`.
 */
export function typedValueError(
  binding: unknown,
  producers: ReadonlyMap<string, OutputContract>,
  flowInputs: ReadonlyMap<string, ValueContract>,
  options: { typeFn?: TypeFn | null; registry?: TypeRegistry | null; slot?: string } = {},
): string | null {
  const { typeFn = null, registry = null, slot = "" } = options;
  for (const [path, typed] of typedSites(binding)) {
    const message = bindingError(typed, producers, flowInputs, { typeFn, registry, slot: pathLabel(slot, path) });
    if (message !== null) return message;
  }
  return null;
}

/**
 * Reject every typed flow output that can never fit its declared type.
 *
 * @param flowOutputs The flow's outputs, typed ones carrying their declared contract on the
 *   binding.
 * @param producers Exact or partial node output contracts keyed by producer id.
 * @param flowInputs Exact flow input contracts keyed by input name.
 * @param options.valueMode Whether the flow has a single `output:` value, whose internal name the
 *   author never wrote, so errors name it `output` instead (default `false`).
 * @param options.outputsRange The authored `output:` range, the fallback location.
 * @param options.typeFn Resolves a constructor name to its type for inference.
 * @param options.registry The flow's typedefs, so a message names a declared record or union by
 *   its typedef.
 * @param options.resolveOrigin Resolves a binding's registered origin to its source frame, the
 *   preferred location.
 * @param options.diagnostics Factory for located load errors.
 * @throws LoadError when a literal-text source does not fit its declared type, or a source's
 *   inferred type is disjoint from it.
 */
export function checkTypedOutputs(
  flowOutputs: readonly FlowOutput[],
  producers: ReadonlyMap<string, OutputContract>,
  flowInputs: ReadonlyMap<string, ValueContract>,
  options: {
    valueMode?: boolean;
    outputsRange?: SourceRange | null;
    typeFn?: TypeFn | null;
    registry?: TypeRegistry | null;
    resolveOrigin?: ResolveOrigin | null;
    diagnostics?: LoadDiagnostics | null;
  } = {},
): void {
  const { valueMode = false, outputsRange = null, typeFn = null, registry = null, resolveOrigin = null } = options;
  const diagnostics = options.diagnostics ?? new LoadDiagnostics();
  for (const output of flowOutputs) {
    for (const [path, typed] of typedSites(output.binding)) {
      const slot = pathLabel(valueMode ? "output" : output.name, path);
      const message = bindingError(typed, producers, flowInputs, { typeFn, registry, slot });
      if (message === null) continue;
      const label = valueMode ? slot : `output ${reprText(slot)}`;
      throw locatedError(`${label}: ${message}`, typed, outputsRange, resolveOrigin, diagnostics);
    }
  }
}

/**
 * Return the type one binding is proven to produce, else `null`.
 *
 * A typed binding has its declared type; a literal has its exact type (a one-tag `Literal(...)` for
 * non-empty text, one-point bounds for a number); a reference or expression has the exact type
 * inferred over the producer and flow-input contracts; a value template has the exact type
 * inferred from its structure.
 *
 * @param binding A wiring binding, raw or a `Binding`.
 * @param producers Node output contracts by producer id.
 * @param flowInputs Flow input contracts by name.
 * @param options.typeFn Resolves a constructor name to its type.
 * @returns The proven type, or `null` when it is unproven or only partial.
 */
export function inferBindingType(
  binding: unknown,
  producers: ReadonlyMap<string, OutputContract>,
  flowInputs: ReadonlyMap<string, ValueContract>,
  options: { typeFn?: TypeFn | null } = {},
): Type | null {
  const { typeFn = null } = options;
  if (binding instanceof Binding && binding.contract !== null) return binding.contract.type;
  const literal = literalValue(bindingSource(binding));
  if (literal !== NOT_LITERAL) return literalType(literal);
  const inferred = resolveOutputBindingContract(binding, producers, flowInputs, { typeFn });
  return isExactly(inferred, ValueContract) ? inferred.type : null;
}

/**
 * Return each node input's alternative contracts, keyed by node id then param name.
 *
 * A name's alternatives come from its wiring binding, read under the node's narrowed view of the
 * producer and flow-input contracts. A typed binding has its declared contract, plus the contract
 * its raw source is inferred to have when that is exact and fits the declared type (so a branch's
 * narrowed member is readable); a literal has its widened contract; any other binding has its
 * inferred exact or partial contract. A LOOP name also has the carried record's field contract,
 * since a turn may return a compatible wider value than the seed. A name with an unproven binding
 * contract, or a LOOP name with an unproven carried field, is left out, as are a node's reserved
 * wiring keys and every input of a per-item node (MAP).
 *
 * @param flowWiring Final binding maps keyed by node id and parameter name.
 * @param producers Exact or partial node output contracts keyed by producer id.
 * @param flowInputs Exact flow input contracts keyed by input name.
 * @param buildResults Built nodes, for the node kind and a LOOP's carried record contract.
 * @param options.narrowing The union narrowing each param reads against; `null` (the default)
 *   reads every param against the unchanged maps.
 * @param options.typeFn Resolves a constructor name to its type for inference.
 * @param options.emptyKey Returns the located error for an empty key in a record a binding writes,
 *   thrown in place of the `EmptyFieldNameError` its contract raises.
 * @returns The proven names of each node.
 */
export function localInputContracts(
  flowWiring: ReadonlyMap<string, ReadonlyMap<string, unknown>>,
  producers: ReadonlyMap<string, OutputContract>,
  flowInputs: ReadonlyMap<string, ValueContract>,
  buildResults: ReadonlyMap<string, BuildResult>,
  options: {
    narrowing?: Narrowing | null;
    typeFn?: TypeFn | null;
    emptyKey?: ((nodeId: string, name: string) => LoadError | null) | null;
  } = {},
): Map<string, Map<string, LocalInput>> {
  const { narrowing = null, typeFn = null, emptyKey = null } = options;
  const contracts = new Map<string, Map<string, LocalInput>>();
  for (const [nodeId, wiring] of flowWiring) {
    const node = buildResults.get(nodeId)?.node ?? null;
    if (node !== null && node.bindsPerItem) continue;
    const reserved = node !== null ? node.reservedWiringKeys() : new Set<string>();
    const names = new Map<string, LocalInput>();
    const [nodeProducers, nodeInputs] = narrowing !== null ? narrowing.forNode(nodeId) : [producers, flowInputs];
    for (const [name, binding] of wiring) {
      if (reserved.has(name)) continue;
      let alternatives: OutputContract[] | null;
      try {
        alternatives = bindingAlternatives(binding, nodeProducers, nodeInputs, typeFn);
      } catch (error) {
        if (error instanceof EmptyFieldNameError) throw emptyKey?.(nodeId, name) ?? error;
        throw error;
      }
      if (alternatives === null) continue;
      if (node instanceof LoopNode) {
        const carried = node.outputContract !== null ? projectOutputContract(node.outputContract, [name]) : null;
        if (carried === null) continue;
        alternatives = [...alternatives, carried];
      }
      names.set(name, new LocalInput(alternatives, boundSource(binding)));
    }
    if (names.size > 0) contracts.set(nodeId, names);
  }
  return contracts;
}

/**
 * Return the reference path a binding passes through unchanged, else `null`.
 *
 * @param binding A wiring binding, raw or a `Binding`.
 * @returns The path for a source that is one `${...}` span holding a bare reference, alone or on
 *   the left of `:-` or `:?` (`${d.output}`, `${d.output :- null}`), or `null` for a literal, a
 *   value template, embedded text, malformed text, or any other expression (a call, a coalesce, an
 *   operator), whose value isn't the referenced one.
 */
function boundSource(binding: unknown): string | null {
  let tree = loneSpanTree(binding);
  if (tree === null) return null;
  if (tree instanceof Tree && (tree.data === "default_expr" || tree.data === "required_expr")) tree = tree.children[0]!;
  return directReferenceParts(tree)?.join(".") ?? null;
}

/**
 * Return why one typed binding can never fit its declared type, else `null`.
 *
 * @param binding A wiring or output binding; untyped ones are skipped.
 * @param producers Node output contracts by producer id.
 * @param flowInputs Flow input contracts by name.
 * @param options.item The element contract a lone `${item...}` reference reads, when the node
 *   binds per item over a proven list.
 * @param options.typeFn Resolves a constructor name to its type.
 * @param options.registry The flow's typedefs, so the message names a declared record or union by
 *   its typedef.
 * @param options.slot The binding's slot as the message names it (`p`, `p.decision`), for the path
 *   of a record nested in the value that misses a required field (default `""`).
 * @returns The error message, without the binding's name, or `null` when the binding may fit.
 */
function bindingError(
  binding: unknown,
  producers: ReadonlyMap<string, OutputContract>,
  flowInputs: ReadonlyMap<string, ValueContract>,
  options: { item?: ValueContract | null; typeFn?: TypeFn | null; registry?: TypeRegistry | null; slot?: string } = {},
): string | null {
  const { item = null, typeFn = null, registry = null, slot = "" } = options;
  if (!(binding instanceof Binding) || binding.contract === null) return null;
  const declared = binding.contract.type;
  const label = namedTypeLabel(declared, registry ?? new Map());
  const literal = literalValue(binding.source);
  if (literal !== NOT_LITERAL) {
    try {
      buildValueAs(declared, literal);
    } catch (error) {
      if (!(error instanceof TypeCheckError)) throw error;
      let message = `declared ${label}, but the value ${shownLiteral(literal)} does not fit`;
      if (error.path.length > 0) message += ` (${error.message})`;
      return message;
    }
    return null;
  }
  // Infer from the raw source: the Binding itself would resolve to its own declared contract and
  // always fit.
  const stringContract = (text: unknown): OutputContract | null =>
    itemReferenceContract(text, item) ?? resolveOutputBindingContract(text, producers, flowInputs, { typeFn });
  const inferred =
    binding.source instanceof ValueTemplate
      ? // Exact literals, so a wrong literal under a tag is disjoint from it.
        templateContract(binding.source, stringContract, { exactLiterals: true })
      : stringContract(binding.source);
  if (!isExactly(inferred, ValueContract)) return null; // unproven or partial: the runtime check covers it
  if (typeRelation(inferred.type, declared) !== "disjoint") return null;
  const shown =
    binding.source instanceof ValueTemplate
      ? templateLabel(binding.source.value, stringContract)
      : canonicalTypeLabel(inferred.type);
  let message = `declared ${label}, but the value is ${shown}`;
  const inTree =
    binding.source instanceof ValueTemplate ? missingInTree(binding.source.value, declared, [], stringContract) : null;
  const found = inTree ?? missingInType(inferred.type, declared, []);
  if (found !== null) {
    const [path, missing] = found;
    message += ` (missing required ${missing.map((name) => `\`${name}\``).join(", ")}`;
    if (path.length > 0) message += ` at \`${pathLabel(slot, path)}\``;
    message += ")";
  }
  return message;
}

/**
 * Yield each typed binding nested in a binding's value, then the binding itself.
 *
 * Nested bindings come innermost first, each with its path in the value. A nested binding over a
 * container holding strings or bindings is yielded with that container as a value template, since
 * the binder evaluates it; the binding itself is yielded only when it is typed.
 *
 * @param binding A wiring or output binding.
 * @returns `[path, binding]` pairs.
 */
function* typedSites(binding: unknown): Generator<[ValuePath, Binding]> {
  const source = bindingSource(binding);
  if (source instanceof ValueTemplate) yield* nestedTypedSites(source.value, []);
  if (binding instanceof Binding && binding.contract !== null) yield [[], binding];
}

/** Yield the typed bindings in one template tree node, innermost first. */
function* nestedTypedSites(node: unknown, path: ValuePath): Generator<[ValuePath, Binding]> {
  if (node instanceof Binding) {
    yield* nestedTypedSites(node.source, path);
    if (node.contract === null) return;
    let source = node.source;
    if ((isRecord(source) || isList(source)) && hasTemplatePart(source)) source = new ValueTemplate(source);
    yield [path, new Binding(source, { contract: node.contract, origin: node.origin })];
  } else if (isRecord(node)) {
    for (const [key, item] of Object.entries(node)) yield* nestedTypedSites(item, [...path, key]);
  } else if (isList(node)) {
    for (const [index, item] of node.entries()) yield* nestedTypedSites(item, [...path, index]);
  }
}

/**
 * Return whether a template tree node holds a string or a typed binding.
 *
 * Such a container is evaluated by the binder, so it is inferred as a template rather than checked
 * as a literal.
 */
function hasTemplatePart(node: unknown): boolean {
  if (typeof node === "string" || node instanceof Binding) return true;
  if (isRecord(node)) return Object.values(node).some(hasTemplatePart);
  if (isList(node)) return node.some(hasTemplatePart);
  return false;
}

/** Infers one template string's contract. */
type StringContract = (text: unknown) => OutputContract | null;

/**
 * Spell a template's value for a message: literals as written, references by type.
 *
 * `{qty: 1, decision: {conviction: ${score.output}}}` gives
 * `{"decision":{"conviction":float},"qty":1}`, with keys in the order type labels use.
 *
 * @param node One node of the template tree.
 * @param stringContract Infers one template string's contract.
 * @returns The spelling.
 */
function templateLabel(node: unknown, stringContract: StringContract): string {
  if (node instanceof Binding) {
    if (node.contract !== null) return canonicalTypeLabel(node.contract.type);
    return templateLabel(node.source, stringContract);
  }
  if (isRecord(node)) {
    const keys = Object.keys(node).sort(compareCodeUnits);
    return `{${keys.map((key) => `${JSON.stringify(key)}:${templateLabel(node[key], stringContract)}`).join(",")}}`;
  }
  if (isList(node)) return `[${node.map((item) => templateLabel(item, stringContract)).join(",")}]`;
  const literal = literalValue(node);
  if (literal !== NOT_LITERAL) return shownLiteral(literal);
  const contract = stringContract(node);
  if (isExactly(contract, ValueContract)) return canonicalTypeLabel(contract.type);
  return "object";
}

/**
 * Find a record in a template tree that misses required fields of its declared type.
 *
 * The walk follows the declared type through record fields and list items, so a record nested at
 * any depth is named with its path in the value.
 *
 * @param node One node of the binding's template tree.
 * @param declared The type declared for this node.
 * @param path This node's path in the binding's value.
 * @param stringContract Infers one template string's contract.
 * @returns The record's path and the required fields whose absence alone keeps it from fitting, or
 *   `null` when no record in the tree has that problem.
 */
function missingInTree(
  node: unknown,
  declared: Type,
  path: ValuePath,
  stringContract: StringContract,
): [ValuePath, string[]] | null {
  if (node instanceof Binding) {
    if (node.contract !== null) return null; // a nested typed binding is checked on its own
    return missingInTree(node.source, declared, path, stringContract);
  }
  if (isRecord(node) && declared.fields !== undefined) {
    const inferred = templateContract(new ValueTemplate(node), stringContract, { exactLiterals: true });
    if (isExactly(inferred, ValueContract)) {
      const missing = missingRequiredFields(inferred.type, declared);
      if (missing.length > 0) return [path, missing];
    }
    for (const [key, item] of Object.entries(node)) {
      const field = declared.fields.get(key);
      if (field === undefined) continue;
      const found = missingInTree(item, field, [...path, key], stringContract);
      if (found !== null) return found;
    }
    return null;
  }
  if (isList(node) && isListKind(declared.kind) && declared.element !== undefined) {
    for (const [index, item] of node.entries()) {
      const found = missingInTree(item, declared.element, [...path, index], stringContract);
      if (found !== null) return found;
    }
    return null;
  }
  if (typeof node === "string" && literalValue(node) === NOT_LITERAL) {
    const inferred = stringContract(node);
    if (isExactly(inferred, ValueContract)) return missingInType(inferred.type, declared, path);
  }
  return null;
}

/**
 * Find a record in an inferred type that misses required fields of the declared one.
 *
 * The walk follows record fields that both types have and that can never fit.
 *
 * @returns The record's path and its missing required fields, or `null` when no record has that
 *   problem.
 */
function missingInType(inferred: Type, declared: Type, path: ValuePath): [ValuePath, string[]] | null {
  const missing = missingRequiredFields(inferred, declared);
  if (missing.length > 0) return [path, missing];
  if (inferred.fields === undefined || declared.fields === undefined) return null;
  for (const [name, field] of declared.fields) {
    const foundType = inferred.fields.get(name);
    if (foundType === undefined || typeRelation(foundType, field) !== "disjoint") continue;
    const found = missingInType(foundType, field, [...path, name]);
    if (found !== null) return found;
  }
  return null;
}

/**
 * Return the required fields that alone keep an inferred record from fitting.
 *
 * @returns The declared record's required fields the inferred record lacks, when the records would
 *   no longer be disjoint without them; otherwise empty, since another field is the real mismatch.
 */
function missingRequiredFields(inferred: Type, declared: Type): string[] {
  const have = inferred.fields;
  if (have === undefined || declared.fields === undefined) return [];
  const required = declared.required ?? new Set<string>();
  const missing = [...declared.fields.keys()].filter((name) => required.has(name) && !have.has(name));
  if (missing.length === 0) return [];
  const relaxed = declared.replace({
    fields: new Map([...declared.fields].filter(([name]) => !missing.includes(name))),
    required: new Set([...required].filter((name) => !missing.includes(name))),
  });
  return typeRelation(inferred, relaxed) !== "disjoint" ? missing : [];
}

/**
 * Return the contract a lone `${item...}` reference reads, else `null`.
 *
 * @param source The binding's raw source.
 * @param item The node's element contract, or `null` when the node has no proven item scope.
 * @returns The element contract projected through the reference's fields, or `null` for any other
 *   source or an unknown field (reported by reference validation).
 */
function itemReferenceContract(source: unknown, item: ValueContract | null): OutputContract | null {
  if (item === null) return null;
  const path = directReferencePath(source);
  if (path === null) return null;
  const [head, ...fields] = path.split(".");
  if (head !== "item") return null;
  return projectOutputContract(item, fields);
}
