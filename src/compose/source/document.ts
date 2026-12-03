/**
 * One-pass parsing and private retention of a Compose YAML document.
 *
 * Lone CRs read as LF, eemeli/yaml composes the text (via `composeFlowDocument`), the CST
 * locates properties, and every reachable node becomes one frozen definition. Values are yian
 * values with text keys: a key YAML reads as non-text, such as `1:` or `true:`, is kept as
 * written, and the document reports it.
 */

import {
  type Alias,
  CST,
  isAlias,
  isMap,
  isNode,
  isScalar,
  isSeq,
  type Node,
  type ParsedNode,
  Scalar,
  YAMLError,
  type YAMLMap,
} from "yaml";

import { reprText, SourceRange } from "../../diagnostics.ts";
import { isRecord, type Value, type ValueRecord } from "../../typesys/index.ts";
import { tagSpelling } from "../../typesys/types.ts";
import {
  type ArcSequence,
  CALL_HEAD,
  type Definition,
  FillRange,
  type FillPart,
  freezeValue,
  HoleError,
  type MapArc,
  type MapOccurrence,
  type OccurrencePath,
  type ScalarDef,
  type ScalarStyle,
  setRecordKey,
  SourceSyntaxError,
  type TaggedNode,
  type TypedInclude,
} from "./common.ts";
import { SourceCursor } from "./cursor.ts";
import {
  HOLE_ESCAPE,
  type HoleMode,
  holeName,
  holePlaceError,
  type HoleSite,
  codeField,
  hostCodeError,
  QUOTE_HINT,
  QUOTED_ESCAPE_HINT,
  type ReadHoles,
  readHoles,
  SCAN_MARK,
  type TextHole,
  verbatimSyntax,
  verbatimSyntaxError,
} from "./holes.ts";
import {
  collectionTagError,
  isMergeKey,
  type MapPair,
  mergeSources,
  mergeValueError,
  nodeId,
  nonTextKeyMessage,
  ownPairs,
} from "./literals.ts";
import {
  type AnchoredNode,
  composeFlowDocument,
  constructScalar,
  type FlowDocument,
  FlowLoaderError,
  MAP_TAG,
  MERGE_TAG,
  normalizeBreaks,
  parseTokens,
  resolvePlain,
  type ScalarValue,
  SEQ_TAG,
  STR_TAG,
} from "./scalars.ts";

/**
 * The hint added to a YAML error at a `,`, `[`, `]`, `{` or `}` glued to a tag, which ends the
 * tag there, when the tag can't be shown rewritten: a tag separates a type's arguments with `;`
 * and writes no brackets. A tag cut at a comma that `;` mends gets its rewrite instead.
 */
export const TAG_HINT =
  "hint: a YAML tag ends at `,`, `[`, `]`, `{` or `}`; separate a type's arguments with `;` " +
  "(e.g. `!Union(Buy;Sell)`), and write `list(str)`, not `list[str]`";

/** The first key a mapping repeats among its own pairs. */
export interface RepeatedKey {
  readonly key: string;
  readonly first: SourceRange;
  readonly second: SourceRange;
  /**
   * The front of a value a `{...}` mapping's comma split before either copy of the key, if one
   * did.
   */
  readonly cutValue?: string;
}

/** The first mapping key, in document order, that YAML read as non-text. */
export interface NonTextKey {
  readonly key: Exclude<ScalarValue, string>;
  readonly text: string;
  readonly range: SourceRange;
  /** The front of a value a `{...}` mapping's comma split before the key, if one did. */
  readonly cutValue?: string;
}

// YAML's printable characters; with the `u` flag a lone surrogate is one code point,
// outside every range here.
const NON_PRINTABLE = /[^\t\n\r\x20-\x7E\x85\xA0-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u;

const STYLES: Readonly<Record<Scalar.Type, ScalarStyle>> = {
  [Scalar.PLAIN]: "plain",
  [Scalar.QUOTE_SINGLE]: "single",
  [Scalar.QUOTE_DOUBLE]: "double",
  [Scalar.BLOCK_LITERAL]: "literal",
  [Scalar.BLOCK_FOLDED]: "folded",
};

const NO_PARTS: readonly never[] = Object.freeze([]);

const CORE_TAG_PREFIX = "tag:yaml.org,2002:";

// A tag glued to the flow indicator that ends a line's text.
const GLUED_TAG = /(?:^|[\s[{,])![^\s,[\]{}]*[,[\]{}]$/;

// Text a YAML tag reads whole: no space, flow indicator, `!` or `%`.
const TAG_TEXT = /^[A-Za-z0-9\-;/?:@&=+$_.~*'()]+$/;

const ONLY_SPACES = /^ *$/;

/** The local tag whose scalar names a file to read the value's text from. */
const INCLUDE_TAG = "include";

/** A local tag `include(T)`, whose scalar names a file to read a value of type `T` from. */
const TYPED_INCLUDE_TAG = /^include\((.*)\)$/s;

/** The text type, whose `!include(T)` reads a file's text as written, not as YAML. */
const TEXT_TYPE = "str";

const NO_INCLUDES: ReadonlyMap<string, string> = new Map();

/** The values `!include(T)` reads, by path as written, and which `T`s read their file's text. */
export interface IncludedValues {
  /** Each path's file read as one plain YAML value (`parseData`), for a `T` that doesn't read text. */
  readonly values: ReadonlyMap<string, SourceDocument>;
  /**
   * Each `T`, as written, whose `!include(T)` reads its file's text: one whose every value but
   * null is text, such as `str` or a typedef naming it.
   */
  readonly textTypes: ReadonlySet<string>;
}

const NO_VALUES: IncludedValues = { values: new Map(), textTypes: new Set([TEXT_TYPE]) };

const NO_HOLE_FILLS: ReadonlyMap<string, Fill> = new Map();

/** An `!include` value a parse wasn't given the text of, or the data of. */
export interface IncludeSite {
  /** The path as written after the tag. */
  readonly path: string;
  /** The `!include` value's range, its tag included. */
  readonly range: SourceRange;
  /** `T` as written in `!include(T)`; `null` for a bare `!include`. */
  readonly type: string | null;
}

/** A value pass 2 places at a hole: definition `definition` of the layer document `layer`. */
export interface Fill {
  readonly layer: SourceDocument;
  readonly definition: number;
  /** The range of its name in the layer: where a listing says the hole was filled. */
  readonly at: SourceRange | null;
  /** A host's value: every string in it is marked `verbatim`. */
  readonly verbatim: boolean;
  /** Where frames show it when not in its layer: fill text the host layer took on a live load. */
  readonly shown: FillShown | null;
}

/** Fill text the host layer holds `columns` columns in, from the line after its line `lines`, as frames show it. */
export interface FillShown {
  readonly label: string;
  /** The text as the layer holds it: its BOM dropped, its line breaks LF. */
  readonly text: string;
  readonly lines: number;
  readonly columns: number;
}

/**
 * Return where fill `fill` was given, at `own` (a range in its layer; its name's by default): its
 * layer's label, text and range, or, for fill text the host layer took (`shown`), the text's own.
 */
export function fillSite(fill: Fill, own: SourceRange | null = null): Omit<FillPart, "name"> {
  const range = own ?? fill.at ?? new SourceRange(1, 1, 1, 1);
  const shown = fill.shown;
  if (shown === null) return { label: fill.layer.label, text: fill.layer.text, range };
  const line = (at: number) => at - shown.lines;
  const column = (at: number) => Math.max(1, at - shown.columns);
  const { startLine, startCol, endLine, endCol } = range;
  const moved = new SourceRange(line(startLine), column(startCol), line(endLine), column(endCol));
  return { label: shown.label, text: shown.text, range: moved };
}

/** Return `T` of a local tag `include(T)` (without its `!`), or null for any other tag. */
function includedType(tag: string | null): string | null {
  return tag === null ? null : (TYPED_INCLUDE_TAG.exec(tag)?.[1] ?? null);
}

/** Say whether a node's raw tag, its `!` included, is `!include` or `!include(T)`. */
function isIncludeTag(tag: string | undefined): boolean {
  return tag !== undefined && (tag === `!${INCLUDE_TAG}` || includedType(tag.slice(1)) !== null);
}

/**
 * Return how messages name an `!include` tag: `` `!include` ``, or `` `!include(T)` `` for
 * `type` `T`.
 */
export function includeTag(type: string | null): string {
  return type === null ? "`!include`" : `\`!include(${type})\``;
}

/** Return an example of an `!include` (or `!include(T)`, for `type` `T`) as messages show one. */
export function includeExample(type: string | null): string {
  if (type === null) return "`prompt: !include prompts/answer.md`";
  if (type === TEXT_TYPE) return "`prompt: !include(str) prompts/answer.md`";
  return `\`rows: !include(${type}) rows.yaml\``;
}

/**
 * Offsets from `start` to the exclusive `end`; `bare` says the node's own properties hold the
 * bare tag `!`.
 */
interface Span {
  readonly start: number;
  readonly end: number;
  readonly bare: boolean;
}

/** Return a composed node's span: its range, from its anchor or tag when it has one. */
type SpanOf = (node: Node) => Span;

/**
 * A rope of a mapping's raw pairs, as `ArcSequence` is of arcs: a leaf (pairs, no parts) or a
 * concatenation (parts at partOffsets, each part's first ordinal, no pairs).
 */
interface PairSequence {
  readonly pairs: readonly MapPair[];
  /** Whether a leaf's pairs are written in a `{...}` mapping. */
  readonly flow: boolean;
  readonly parts: readonly PairSequence[];
  readonly partOffsets: readonly number[];
  readonly flatPairCount: number;
}

/** A mapping rope's keys by first occurrence, and each key's last occurrence. */
interface Summary {
  readonly order: readonly string[];
  readonly last: ReadonlyMap<string, MapOccurrence>;
}

/** An arc rope and its summary. */
interface ArcRope {
  readonly sequence: ArcSequence;
  readonly summary: Summary;
}

const EMPTY_PAIRS: PairSequence = {
  pairs: NO_PARTS,
  flow: false,
  parts: NO_PARTS,
  partOffsets: NO_PARTS,
  flatPairCount: 0,
};

/** One authored key path step linked to its parent: a key as written, or an item index. */
interface KeyLink {
  readonly parent: KeyLink | null;
  readonly step: string | number;
}

/** One pending occurrence of the tagged-node walk. */
interface WalkFrame {
  readonly cursor: SourceCursor;
  /** The key definition selecting the occurrence; null for the root or a sequence item. */
  readonly keyDefinition: number | null;
  readonly link: KeyLink | null;
}

/** Spell a linked authored key path out from the root. */
function spellKeyLink(link: KeyLink | null): (string | number)[] {
  const steps: (string | number)[] = [];
  for (let current = link; current !== null; current = current.parent) steps.push(current.step);
  return steps.reverse();
}

/**
 * One safely constructed YAML document with its source graph kept private.
 *
 * `text` is the YAML as written and `label` names it to later diagnostics. The constructed
 * value and the definition graph stay private, and no eemeli/yaml tree is kept.
 */
export class SourceDocument {
  readonly text: string;
  readonly label: string;
  /**
   * The first key a mapping repeats among its own pairs, with the first pair's key range
   * and the repeating pair's. YAML lookup keeps the last pair; Compose refuses the document.
   */
  readonly repeatedKey: RepeatedKey | null;
  /**
   * The first mapping key, in document order, that YAML read as non-text: the key YAML
   * built, its text as written, and its range. Flow names must be text, so Compose refuses
   * the document.
   */
  readonly nonTextKey: NonTextKey | null;
  /**
   * Each `!include` value the parse wasn't given the text of, in document order. Each stays a
   * scalar tagged `!include` that holds its path.
   */
  readonly includes: readonly IncludeSite[];
  /**
   * Each hole the document leaves open, in document order: its name, where it is, the key path to
   * it and whether it is a whole value, inside text or in an `!include` path. Empty for a plain
   * flow and a data file.
   */
  readonly holes: readonly HoleSite[];
  /** @internal The constructed value, deep-frozen. */
  readonly _value: Value;
  /** @internal Every reachable node's definition, by id. */
  readonly _definitions: readonly Definition[];
  /** @internal The root's definition id. */
  readonly _rootDefinition: number;
  /** @internal The file each `!include(T)` value's definition was read from, by id. */
  readonly _typedIncludes: ReadonlyMap<number, TypedInclude>;

  private constructor(
    text: string,
    label: string,
    definitions: readonly Definition[],
    repeatedKey: RepeatedKey | null,
    nonTextKey: NonTextKey | null,
    includes: readonly IncludeSite[],
    typedIncludes: ReadonlyMap<number, TypedInclude>,
    holes: readonly HoleSite[],
  ) {
    this.text = text;
    this.label = label;
    this.repeatedKey = repeatedKey;
    this.nonTextKey = nonTextKey;
    this.includes = Object.freeze(includes);
    this.holes = Object.freeze(holes);
    this._definitions = Object.freeze(definitions);
    this._rootDefinition = 0;
    this._value = definitions[this._rootDefinition]!.value;
    this._typedIncludes = typedIncludes;
    Object.freeze(this);
  }

  /** A cursor at the document root. */
  get root(): SourceCursor {
    return SourceCursor._physical(this, this._rootDefinition);
  }

  /**
   * Return every node that carries a local tag, in document order.
   *
   * An aliased node is listed once, with the first occurrence path that reaches it.
   * `skipTopLevel` picks top-level keys, as written, whose pairs are not walked: a node
   * reached only through them is not listed; a node also reached elsewhere is listed with its
   * first path outside them.
   *
   * Example: `SourceDocument.parse("a: !int 1\nb: [!str x]\n").taggedNodes()` lists the
   * tags `"int"` and `"str"`.
   */
  taggedNodes(options: { skipTopLevel?: (key: string) => boolean } = {}): readonly TaggedNode[] {
    if (!this._definitions.some((definition) => definition.tag !== null)) return [];
    const skipTopLevel = options.skipTopLevel ?? null;
    // Each definition's first cursor and authored key link; paths and key paths are spelled
    // out only for tagged nodes, so the walk stays linear in the document size.
    const firstCursors = new Map<number, SourceCursor>();
    const keyLinks = new Map<number, KeyLink | null>();
    const keyIds = new Set<number>();
    const walkedParts = new Set<ArcSequence>();
    const stack: WalkFrame[] = [{ cursor: this.root, keyDefinition: null, link: null }];
    while (stack.length > 0) {
      const { cursor, keyDefinition, link } = stack.pop()!;
      if (keyDefinition !== null && !firstCursors.has(keyDefinition)) {
        firstCursors.set(keyDefinition, cursor);
        keyLinks.set(keyDefinition, link);
        keyIds.add(keyDefinition);
      }
      const definitionId = cursor._definition!;
      if (firstCursors.has(definitionId)) continue;
      firstCursors.set(definitionId, cursor);
      keyLinks.set(definitionId, link);
      const definition = this._definitions[definitionId]!;
      const skip = definitionId === this._rootDefinition ? skipTopLevel : null;
      const children: WalkFrame[] = [];
      if (definition.kind === "mapping") {
        // A rope part shared by several mappings (a `<<:` source) is walked once per
        // document: the first walk already reached every node in it, so merge-heavy
        // documents stay linear.
        const parts: [ArcSequence, number][] = [[definition.pairSequence, 0]];
        while (parts.length > 0) {
          const [part, base] = parts.pop()!;
          // The root is walked once; with skipped keys, its parts stay unmarked so another
          // mapping sharing them walks every pair.
          if (skip === null) {
            if (walkedParts.has(part)) continue;
            walkedParts.add(part);
          }
          for (let index = part.parts.length - 1; index >= 0; index--) {
            parts.push([part.parts[index]!, base + part.partOffsets[index]!]);
          }
          part.arcs.forEach((arc, index) => {
            if (skip !== null && skip(arc.key)) return;
            children.push({
              cursor: cursor._descendMappingOccurrence({ arc, pairOrdinal: base + index }),
              keyDefinition: arc.keyDefinition,
              link: { parent: link, step: arc.key },
            });
          });
        }
      } else if (definition.kind === "sequence") {
        definition.itemDefinitions.forEach((item, index) => {
          children.push({
            cursor: cursor._descendSequenceItem(index, item),
            keyDefinition: null,
            link: { parent: link, step: index },
          });
        });
      }
      for (let index = children.length - 1; index >= 0; index--) stack.push(children[index]!);
    }

    const tagged: TaggedNode[] = [];
    this._definitions.forEach((definition, definitionId) => {
      if (definition.tag === null) return;
      const first = firstCursors.get(definitionId);
      if (skipTopLevel !== null && first === undefined) return;
      tagged.push(
        Object.freeze({
          definitionId,
          tag: definition.tag,
          range: definition.range,
          path: first?.path ?? [],
          isKey: keyIds.has(definitionId),
          keyPath: spellKeyLink(keyLinks.get(definitionId) ?? null),
          include: this._typedIncludes.get(definitionId) ?? null,
        }),
      );
    });
    // Nodes without a range sort last.
    tagged.sort((first, second) => {
      const a = first.range;
      const b = second.range;
      if (a === null || b === null) {
        if (a !== b) return a === null ? 1 : -1;
      } else if (a.startLine !== b.startLine) {
        return a.startLine - b.startLine;
      } else if (a.startCol !== b.startCol) {
        return a.startCol - b.startCol;
      }
      return first.definitionId - second.definitionId;
    });
    return Object.freeze(tagged);
  }

  /**
   * @internal Replay an occurrence path from the root, one step at a time.
   *
   * @throws SourceAccessError when a step doesn't fit the document.
   */
  _resolveOccurrence(path: OccurrencePath): SourceCursor {
    let cursor = this.root;
    for (const step of path) cursor = cursor._descendOccurrenceStep(step);
    return cursor;
  }

  /**
   * Compose and construct exactly one YAML document in one pass.
   *
   * `included` maps an `!include` path, as written, to the file's text. Such a value reads as
   * that text, its line endings as LF: a string, never resolved as a plain scalar, untagged,
   * marked `included`, and located at the `!include` value. An `!include(T)` value whose `T` is
   * in `typed.textTypes` (by default only `str`) reads as the text exactly, tagged `T` and marked
   * `verbatim`. One of any other `T` reads as the value `typed.values` holds for its path
   * (`parseData`), tagged `T`, each string in it marked `verbatim`, and every part of it located
   * at the `!include(T)` value; it counts toward the node limit as that value's nodes, at each place
   * it appears. A path the parse lacks the text or value of is listed in `includes`.
   *
   * `holeFills` gives each hole its value (pass 2): a whole-value hole takes a copy of its fill, a
   * text hole its fill's text; a hole with no fill stays open, in `holes`.
   *
   * @throws SourceSyntaxError when the text holds a character YAML refuses, is not one valid
   *   YAML document, or holds a node the flow loader can't build, a tag that is bare or
   *   neither local nor core, or `!include` or `!include(T)` on a mapping key, a list, a mapping
   *   or a `<<:` merge source; `range` locates the problem. A YAML error at a character glued to
   *   a tag ends with a hint: the tag spelled with `;` when that mends it, else `TAG_HINT`.
   */
  static parse(
    text: string,
    label = "<flow>",
    included: ReadonlyMap<string, string> = NO_INCLUDES,
    typed: IncludedValues = NO_VALUES,
    holeFills: ReadonlyMap<string, Fill> = NO_HOLE_FILLS,
  ): SourceDocument {
    return SourceDocument._compose(text, label, included, typed, "none", "holes", holeFills);
  }

  /**
   * Parse one YAML document as a plain value, as `!include(T)` reads a file: as `parse` does,
   * refusing any tag, anchor, alias and `<<:` merge key. A repeated or non-text key is reported
   * as `parse` reports it.
   *
   * @throws SourceSyntaxError as `parse` does, and at the first tag, anchor, alias or merge key.
   */
  static parseData(text: string, label: string): SourceDocument {
    return SourceDocument._compose(text, label, NO_INCLUDES, NO_VALUES, "data", "off");
  }

  /**
   * Parse a filling as `parseData` parses a data file, refusing every tag, anchor, alias and `<<:`
   * merge key, except `!include` and `!include(str)`, which read as in a flow file (`included`
   * maps each path to its file's text, as `parse` takes it). A `{{` reads only as the escape: a
   * fill holds no hole. With `host`, the text is the host layer, whose top-level `verbatim:` map
   * holds a host's values, read as a data file is: no `{{` in it, keys included, is read. With
   * `fills`, the text is a `fill:` mapping's own, as a host's fill text is: its top level is the
   * fills.
   *
   * @throws SourceSyntaxError as `parseData` does; HoleError at a `{{` that isn't the escape.
   */
  static parseFilling(
    text: string,
    label: string,
    included: ReadonlyMap<string, string> = NO_INCLUDES,
    options: { host?: boolean; fills?: boolean } = {},
  ): SourceDocument {
    const refuse = options.fills === true ? "fills" : "filling";
    return SourceDocument._compose(text, label, included, NO_VALUES, refuse, "escape", NO_HOLE_FILLS, options.host);
  }

  /**
   * Return each entry of the top-level mapping `key` (a filling's `fill:`) as a `Fill` of this
   * document, by name in written order; `verbatim` marks every string in them as a host's, and
   * `shown` says where frames show them. Empty when the document has no such mapping.
   */
  fills(key: string, options: { verbatim?: boolean; shown?: FillShown | null } = {}): Map<string, Fill> {
    const found = new Map<string, Fill>();
    const top = this._value;
    if (!isRecord(top) || !Object.hasOwn(top, key) || !isRecord(top[key])) return found;
    const section = this.root.child(key);
    for (const name of Object.keys(top[key])) {
      const definition = section.child(name)._definition!;
      const at = section.keyRangeOf(name);
      const { verbatim = false, shown = null } = options;
      found.set(name, Object.freeze({ layer: this, definition, at, verbatim, shown }));
    }
    return found;
  }

  /**
   * @internal Parse `text` as `parse` does; `refuse` refuses what `parseData` (`data`) or
   * `parseFilling` (`filling`, or `fills` for a `fill:` mapping's own text) refuses, `mode` says
   * how `{{` reads, and `host` turns the `{{` reader off under the top-level `verbatim:` value.
   */
  static _compose(
    text: string,
    label: string,
    included: ReadonlyMap<string, string>,
    typed: IncludedValues,
    refuse: "none" | "data" | "filling" | "fills",
    mode: HoleMode,
    holeFills: ReadonlyMap<string, Fill> = NO_HOLE_FILLS,
    host = false,
  ): SourceDocument {
    const source = normalizeBreaks(text);
    const starts = lineStarts(source);
    const refused = NON_PRINTABLE.exec(source);
    if (refused !== null) {
      const code = source.codePointAt(refused.index)!;
      throw new SourceSyntaxError(
        `unacceptable character #x${code.toString(16).padStart(4, "0")}: special characters ` +
          "are not allowed",
        pointRange(starts, refused.index),
      );
    }
    const spanOf = propertySpans(source);
    let flow: FlowDocument;
    let built: Built;
    const sizes = new Map<string, number>();
    /** The number of definitions fill `name`'s value holds, its root included. */
    const sizeOf = (name: string): number => {
      let size = sizes.get(name);
      if (size === undefined) {
        const fill = holeFills.get(name)!;
        size = 0;
        const pending = [fill.definition];
        while (pending.length > 0) {
          const definition = fill.layer._definitions[pending.pop()!]!;
          size += 1;
          if (definition.kind === "sequence") pending.push(...definition.itemDefinitions);
          if (definition.kind === "mapping") {
            for (const arc of definition.pairSequence.arcs) pending.push(arc.keyDefinition, arc.valueDefinition);
          }
        }
        sizes.set(name, size);
      }
      return size;
    };
    // An `!include(T)` value, its path once filled, and a fill at a whole-value hole count toward
    // the node limit as the nodes of the value they give, at every place they appear, as if
    // written there.
    const weigh = (node: Scalar.Parsed | YAMLMap.Parsed): number => {
      const written = isMap(node) ? source.slice(node.range[0], node.range[1]) : node.source;
      const type = node.tag?.startsWith("!") ? includedType(node.tag.slice(1)) : null;
      if (type !== null) {
        const value = typed.textTypes.has(type) ? undefined : typed.values.get(filledPath(written, holeFills, mode));
        return value === undefined ? 1 : value._definitions.length;
      }
      const name = holeName(written);
      return name !== null && holeFills.has(name) ? sizeOf(name) : 1;
    };
    try {
      const isHole = mode === "off" ? null : (node: YAMLMap.Parsed) => holeShape(source, node, mode) !== null;
      flow = composeFlowDocument(source, {}, typed.values.size === 0 && holeFills.size === 0 ? null : weigh, isHole);
      if (refuse !== "none") refuseNonPlain(flow, starts, spanOf, refuse === "data" ? null : refuse);
      // A merge error comes from `mergeSources`, a `FlowLoaderError`.
      const off = host ? verbatimNodes(flow.document.contents) : new Set<Node>();
      built = build(flow, source, starts, spanOf, included, typed, mode, holeFills, off);
      checkHolePlaces(built.definitions, built.holeDefs, built.filledHoles);
      checkHostCode(built.definitions, built.hostFilled);
    } catch (error) {
      if (error instanceof YAMLError) {
        let message =
          error.code === "MULTIPLE_DOCS"
            ? "expected a single document in the stream, but found another document"
            : error.message;
        const hint = tagHint(error, source);
        if (hint !== null) message += "\n" + hint;
        // eemeli reports an unclosed quote or flow collection past the last character, a line the
        // text doesn't have.
        const at = error.pos[0] < source.length ? error.pos[0] : openAtEnd(source);
        const lineStart = source.lastIndexOf("\n", at - 1) + 1;
        const lineEnd = source.indexOf("\n", at);
        const line = source.slice(lineStart, lineEnd < 0 ? source.length : lineEnd);
        if (mode !== "off" && line.includes("{{")) {
          // The escape written as is after a `"` ends a double-quoted scalar at its own quote; a
          // filling holds no hole, so only a flow file gets the quoting hint.
          const escapeAt = line.indexOf(HOLE_ESCAPE);
          if (escapeAt > 0 && line.lastIndexOf('"', escapeAt - 1) >= 0) message += `\n${QUOTED_ESCAPE_HINT}`;
          else if (mode === "holes") message += `\n${QUOTE_HINT}`;
        }
        throw new SourceSyntaxError(message, pointRange(starts, at));
      }
      if (error instanceof FlowLoaderError) {
        const node = error.node;
        const range = node?.range ? pointRange(starts, spanOf(node).start) : null;
        throw new SourceSyntaxError(error.message, range);
      }
      throw error;
    }
    const { definitions, ids, nonTextKey, includes, typedIncludes, holeDefs, holeNodes } = built;
    return new SourceDocument(
      text,
      label,
      definitions,
      firstRepeatedKey(flow, ids, definitions, starts, holeNodes),
      nonTextKey,
      includes,
      typedIncludes,
      holeSites(definitions, holeDefs),
    );
  }
}

/**
 * Parse one location-free YAML literal, such as an input default or skill frontmatter, by the
 * rules a flow file follows: a document's own build pass reads it, so a local tag's scalar reads
 * untagged, and a bare `!` tag or a non-printable character is refused. A key YAML reads as
 * non-text, a repeated key and an `!include` are refused too, since nothing would report them. An
 * alias shares its target's value, so a recursive alias builds a recursive list or record. The
 * value is deep-frozen.
 *
 * Example: `parseYamlLiteral("{a: 017, b: yes}")` is `{a: 17n, b: "yes"}`.
 *
 * @throws SourceSyntaxError, with no range, when the text is not valid YAML for the flow
 *   loader or holds one of the refused keys or tags.
 */
export function parseYamlLiteral(text: string): Value {
  let document: SourceDocument;
  try {
    document = SourceDocument._compose(text, "<literal>", NO_INCLUDES, NO_VALUES, "none", "off");
  } catch (error) {
    // A range would count lines of the literal, not of the file it came from.
    if (error instanceof SourceSyntaxError) throw new SourceSyntaxError(error.message);
    throw error;
  }
  const { nonTextKey, repeatedKey, includes } = document;
  if (nonTextKey !== null) throw new SourceSyntaxError(nonTextKeyMessage(nonTextKey.key, nonTextKey.text));
  if (repeatedKey !== null) {
    const fix =
      repeatedKey.cutValue === undefined
        ? "a YAML mapping's keys must be unique, so remove or rename one"
        : `this \`{...}\` mapping's comma split the value that starts \`${repeatedKey.cutValue}\`, so ` +
          "quote that value or use block style";
    throw new SourceSyntaxError(`duplicate key ${reprText(repeatedKey.key)}; ${fix}`);
  }
  if (includes.length > 0) {
    throw new SourceSyntaxError(`${includeTag(includes[0]!.type)} reads a file only in a flow file; write the value here`);
  }
  return document._value;
}

/** A scalar's text with its text holes' fills spliced in. */
interface Spliced {
  readonly text: string;
  /** The holes still open, at their offsets in `text`. */
  readonly open: readonly TextHole[];
  /** The ranges in `text` verbatim fills took. */
  readonly parts: readonly (readonly [number, number])[];
  /** Where each spliced fill came from. */
  readonly from: readonly FillPart[];
  /** The first hole a host's value filled; null when none did. */
  readonly host: string | null;
}

/**
 * Return `path`, an `!include` path as written, with each hole `holeFills` fills replaced by its
 * fill's text, as pass 2 reads it; a hole with no text fill stays as written. A `{{` the reader
 * refuses leaves the path as written, for pass 2 to refuse at its place.
 */
function filledPath(path: string, holeFills: ReadonlyMap<string, Fill>, mode: HoleMode): string {
  if (!path.includes("{{")) return path;
  let read: ReadHoles;
  try {
    read = readHoles(path, mode);
  } catch (error) {
    if (error instanceof HoleError) return path;
    throw error;
  }
  let filled = "";
  let from = 0;
  for (const hole of read.holes) {
    const fill = holeFills.get(hole.name);
    const definition = fill?.layer._definitions[fill.definition];
    let piece = read.text.slice(hole.start, hole.end);
    if (definition !== undefined) {
      try {
        piece = spliceText(hole.name, definition, new SourceRange(1, 1, 1, 1));
      } catch (error) {
        if (!(error instanceof HoleError)) throw error;
      }
    }
    filled += read.text.slice(from, hole.start) + piece;
    from = hole.end;
  }
  return filled + read.text.slice(from);
}

/**
 * Return a text hole's fill as text: a string as it is, a number as its filling writes it.
 *
 * @throws HoleError at `range` for any other value.
 */
function spliceText(name: string, definition: Definition, range: SourceRange): string {
  if (definition.kind === "scalar") {
    const { value, raw } = definition;
    if (typeof value === "string") return value;
    if ((typeof value === "bigint" || typeof value === "number") && raw !== null) return raw;
  }
  const what =
    definition.kind === "mapping"
      ? "a mapping"
      : definition.kind === "sequence"
        ? "a list"
        : definition.value === null
          ? "null"
          : "a boolean";
  throw new HoleError(`{{${name}}} sits in text, so its fill must be text or a number, not ${what}`, range);
}

/** What one pass over a composed document builds. */
interface Built {
  readonly definitions: Definition[];
  readonly ids: ReadonlyMap<Node, number>;
  readonly nonTextKey: NonTextKey | null;
  readonly includes: readonly IncludeSite[];
  readonly typedIncludes: ReadonlyMap<number, TypedInclude>;
  /** The holes each definition holds, by id. */
  readonly holeDefs: ReadonlyMap<number, HoleDef>;
  /** The unquoted `{{...}}` mappings read as a hole or the escape. */
  readonly holeNodes: ReadonlySet<Node>;
  /** Each definition a host's value filled, whole or spliced, with the hole's name. */
  readonly hostFilled: ReadonlyMap<number, string>;
  /** The holes each definition pass 2 filled, by id: checked for their place, never listed. */
  readonly filledHoles: ReadonlyMap<number, readonly FilledHole[]>;
}

/** A hole pass 2 filled, as pass 1 finds it but for the key path to it. */
type FilledHole = Omit<HoleSite, "keyPath">;

/** The holes one definition holds, and whether they spell an `!include` path. */
interface HoleDef {
  readonly holes: readonly TextHole[];
  readonly whole: boolean;
  readonly path: boolean;
}

const HOLE_KEY = "a hole can't be a mapping key: a flow template's keys are fixed; write the key and fill its value";

const ANCHOR_ON_HOLE =
  "an anchor can't go on a hole; repeat the hole instead: every place a name appears takes the same fill";

/** Return a scalar's definition: read as written, its lines not located, neither included nor verbatim. */
function scalarDefinition(value: Value, range: SourceRange, raw: string, style: ScalarStyle, tag: string | null): ScalarDef {
  const written = { kind: "scalar", value, range, raw, constructedLineRanges: null, style, tag } as const;
  return Object.freeze({ ...written, included: false, verbatim: false, verbatimParts: null });
}

/** The message for core tag `tag` on a hole. */
function coreTagOnHole(tag: string): string {
  return `a core tag (\`${writtenTag(tag)}\`) can't go on a hole; put a local tag on it, as in \`!str {{x}}\``;
}

/** Return every node under the top-level `verbatim:` value of `contents`, keys included: the host layer's values. */
function verbatimNodes(contents: unknown): Set<Node> {
  const found = new Set<Node>();
  const items = isMap(contents) ? contents.items : [];
  const pair = items.find((item) => isScalar(item.key) && item.key.source === "verbatim");
  const stack: unknown[] = pair?.value ? [pair.value] : [];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!isNode(node)) continue;
    found.add(node);
    if (isMap(node)) for (const item of node.items) stack.push(item.key, item.value);
    else if (isSeq(node)) stack.push(...node.items);
  }
  return found;
}

/**
 * Say how the unquoted mapping `node` reads under `mode`: a hole (`{{name}}`), the escape, a `{{`
 * the reader refuses, or (no `{{` of its own opening it, or the reader off) none. Only the source
 * text tells `{{x}}` from `{ {x} }` and `{? {x}}`, which build the same tree.
 */
function holeShape(source: string, node: Node, mode: HoleMode): "hole" | "escape" | "bad" | null {
  if (mode === "off" || !isMap(node) || node.flow !== true) return null;
  const [start, end] = node.range!;
  if (source[start] !== "{" || source[start + 1] !== "{") return null;
  // An implicit pair in a flow list (`[{{k}}: 1]`) builds a mapping that starts at its key, not at a `{` of its own.
  const first = node.items[0]?.key;
  if (isNode(first) && first.range?.[0] === start) return null;
  const written = source.slice(start, end);
  if (written === HOLE_ESCAPE) return "escape";
  return mode === "holes" && holeName(written) !== null ? "hole" : "bad";
}

/** Return how a message shows a YAML tag as written: a core tag as `!!str`. */
function writtenTag(tag: string): string {
  return tag.startsWith(CORE_TAG_PREFIX) ? "!!" + tag.slice(CORE_TAG_PREFIX.length) : tag;
}

/**
 * Call `each` with every occurrence of a hole in the built document, in document order, with the
 * authored key path to it.
 */
function eachHole(
  definitions: readonly Definition[],
  holeDefs: ReadonlyMap<number, HoleDef>,
  each: (site: HoleSite, definitionId: number) => void,
): void {
  eachPathTo(definitions, holeDefs, (id, keyPath) => {
    holesAt(definitions[id] as ScalarDef, holeDefs.get(id)!, keyPath, (site) => each(site, id));
  });
}

/**
 * Call `each` with every occurrence in the built document of a definition `targets` holds, in
 * document order, with the authored key path to it: every path through aliases and merges, a
 * recursive alias cut where it repeats. A merge source's pairs count at the merging mapping, those
 * it overrides too. A target is a stop: the walk never goes inside it.
 */
function eachPathTo(
  definitions: readonly Definition[],
  targets: ReadonlyMap<number, unknown>,
  each: (id: number, keyPath: (string | number)[]) => void,
): void {
  if (targets.size === 0) return;
  const onPath = new Set<number>();
  const stack: [id: number, link: KeyLink | null, leave: boolean][] = [[0, null, false]];
  while (stack.length > 0) {
    const [id, link, leave] = stack.pop()!;
    if (leave) {
      onPath.delete(id);
      continue;
    }
    if (targets.has(id)) {
      each(id, spellKeyLink(link));
      continue;
    }
    const definition = definitions[id]!;
    if (definition.kind === "scalar" || onPath.has(id)) continue;
    onPath.add(id);
    stack.push([id, link, true]);
    // Pushed last to first, so the first child pops first: a definition two paths reach is met
    // first by the earlier path.
    if (definition.kind === "sequence") {
      const items = definition.itemDefinitions;
      for (let index = items.length - 1; index >= 0; index--) stack.push([items[index]!, { parent: link, step: index }, false]);
    } else {
      // Every pair, a merge source's included where the mapping overrides it, so nothing written is missed.
      const arcs = flatArcs(definition.pairSequence);
      for (let index = arcs.length - 1; index >= 0; index--) {
        const arc = arcs[index]!;
        stack.push([arc.valueDefinition, { parent: link, step: arc.key }, false]);
      }
    }
  }
}

/** Return a rope's arcs, in order. */
function flatArcs(sequence: ArcSequence): MapArc[] {
  const arcs: MapArc[] = [];
  const stack = [sequence];
  while (stack.length > 0) {
    const part = stack.pop()!;
    for (const arc of part.arcs) arcs.push(arc);
    for (let index = part.parts.length - 1; index >= 0; index--) stack.push(part.parts[index]!);
  }
  return arcs;
}

/**
 * Call `each` with a site for each hole `definition` holds, at `keyPath`. A text hole in a `|` block
 * is located at its line, any other hole at its scalar.
 */
function holesAt(definition: ScalarDef, held: HoleDef, keyPath: (string | number)[], each: (site: HoleSite) => void): void {
  const kind = held.path ? "path" : held.whole ? "value" : "text";
  const lines = definition.constructedLineRanges;
  const text = lines === null ? "" : (definition.value as string);
  // The holes come in order, so each line break is found once.
  let line = 0;
  let lineBreak = text.indexOf("\n");
  for (const hole of held.holes) {
    while (lineBreak >= 0 && lineBreak < hole.start) {
      line++;
      lineBreak = text.indexOf("\n", lineBreak + 1);
    }
    each(Object.freeze({ name: hole.name, range: lines?.[line] ?? definition.range!, keyPath, kind, tag: definition.tag }));
  }
}

/**
 * Refuse the first hole occurrence, open or filled, through aliases and merges, that stands where
 * a hole may not: anywhere in a compact flow, or where `holePlaceError` names. A filled hole is
 * checked as it was written, so pass 2 refuses what pass 1 would.
 *
 * @throws HoleError at the hole.
 */
function checkHolePlaces(
  definitions: readonly Definition[],
  holeDefs: ReadonlyMap<number, HoleDef>,
  filledHoles: ReadonlyMap<number, readonly FilledHole[]>,
): void {
  const check = (site: HoleSite): void => {
    const problem = holePlaceError(site, definitions[0]!.value);
    if (problem !== null) throw new HoleError(problem, site.range);
  };
  eachPathTo(definitions, new Map<number, unknown>([...holeDefs, ...filledHoles]), (id, keyPath) => {
    const held = holeDefs.get(id);
    if (held !== undefined) holesAt(definitions[id] as ScalarDef, held, keyPath, check);
    for (const hole of filledHoles.get(id) ?? []) check({ ...hole, keyPath });
  });
}

/**
 * Refuse a host's value (from code or `--fill`) that any path, through aliases and merges, reaches
 * in a field that holds or picks code (`codeField`), whole or spliced into it: host data never
 * becomes code.
 * `hostFilled` names, for each definition a host's value reached, the hole it filled.
 *
 * @throws HoleError at the hole, with a frame at the fill.
 */
function checkHostCode(definitions: readonly Definition[], hostFilled: ReadonlyMap<number, string>): void {
  eachPathTo(definitions, hostFilled, (id, keyPath) => {
    const field = codeField(keyPath);
    if (field !== null) throw new HoleError(hostCodeError(hostFilled.get(id)!, field), definitions[id]!.range);
  });
}

/** Return each name a scalar holds once, at its first place in it and the first path to it, in document order. */
function holeSites(definitions: readonly Definition[], holeDefs: ReadonlyMap<number, HoleDef>): HoleSite[] {
  const sites: HoleSite[] = [];
  const seen = new Set<string>();
  eachHole(definitions, holeDefs, (site, id) => {
    const key = `${id}:${site.name}`;
    if (seen.has(key)) return;
    seen.add(key);
    sites.push(site);
  });
  return sites.sort((a, b) => a.range.startLine - b.range.startLine || a.range.startCol - b.range.startCol);
}

/**
 * Throw at the first tag, anchor, alias or `<<:` merge key in `flow`, in document order: a file
 * `!include(T)` reads is a plain value. A `filling` may use `!include` and `!include(str)` on and
 * in the values under its top-level `fill:`, and `fills`, a `fill:` mapping's own text, on and in
 * its top-level values.
 *
 * @throws SourceSyntaxError at the first one.
 */
function refuseNonPlain(
  flow: FlowDocument,
  starts: readonly number[],
  spanOf: SpanOf,
  kind: "filling" | "fills" | null,
): void {
  const contents = flow.document.contents;
  const filling = kind !== null;
  // Where a node sits: the top level, the `fill:` mapping, under it, or anywhere else.
  type Place = "top" | "fill" | "in" | "out";
  const stack: [ParsedNode, Place][] = contents === null ? [] : [[contents, kind === "fills" ? "fill" : "top"]];
  const fix = "write the value out in plain YAML";
  while (stack.length > 0) {
    const [node, place] = stack.pop()!;
    if (isAlias(node)) {
      const at = pointRange(starts, node.range[0]);
      throw new SourceSyntaxError(`an alias (\`*${node.source}\`) can't be used here; ${fix}`, at);
    }
    const span = spanOf(node);
    const at = pointRange(starts, span.start);
    if (node.tag !== undefined || span.bare) {
      const tag = writtenTag(node.tag ?? "!");
      // A filling's own `!include` and `!include(str)` read as in a flow file, from its folder.
      const read = filling && place === "in" && (tag === `!${INCLUDE_TAG}` || tag === `!${INCLUDE_TAG}(${TEXT_TYPE})`);
      if (filling && place !== "in" && isIncludeTag(tag)) {
        throw new SourceSyntaxError(`a filling's \`${tag}\` goes only on a value under \`fill:\`; write this value out here`, at);
      }
      if (!read && filling && isIncludeTag(tag)) {
        throw new SourceSyntaxError(
          `a filling can't use \`${tag}\`, since it can't see the flow template's typedefs; write the value, ` +
            `or put the \`${tag}\` in the flow template`,
          at,
        );
      }
      if (!read) throw new SourceSyntaxError(`a tag (\`${tag}\`) can't be used here; ${fix}`, at);
    }
    if (node.anchor !== undefined) {
      throw new SourceSyntaxError(`an anchor (\`&${node.anchor}\`) can't be used here; ${fix}`, at);
    }
    const children: [ParsedNode, Place][] = [];
    const inner: Place = place === "fill" || place === "in" ? "in" : "out";
    if (isMap(node)) {
      for (const pair of node.items) {
        const key = pair.key as ParsedNode;
        if (isScalar(key) && isMergeKey(key)) {
          const keyAt = pointRange(starts, key.range[0]);
          throw new SourceSyntaxError(`a \`<<:\` merge key can't be used here; ${fix}`, keyAt);
        }
        children.push([key, inner]);
        const value = place === "top" && isScalar(key) && key.source === "fill" ? "fill" : inner;
        if (pair.value !== null) children.push([pair.value as ParsedNode, value]);
      }
    } else if (isSeq(node)) {
      for (const item of node.items) children.push([item as ParsedNode, inner]);
    }
    for (let index = children.length - 1; index >= 0; index--) stack.push(children[index]!);
  }
}

/**
 * Intern every reachable node of `flow` once, as SafeLoader constructs a document.
 *
 * A list or mapping is allocated when first reached and filled later, first-in first-out, so
 * a container's scalars are built (and their errors raised) before the containers nested in
 * it, and an alias to a container still being filled shares it. The root is definition 0.
 *
 * `source` is the normalized text the CST and `starts` index. An `!include` scalar reads as its
 * path's text in `included`, an `!include(T)` one of a `T` in `typed.textTypes` as that text
 * exactly, and one of any other `T` as the value `typed.values` holds for its path; a value the
 * parse lacks reads as its path, still tagged and listed in `includes`.
 *
 * @throws SourceSyntaxError at a scalar the flow loader can't build, at a list or mapping key,
 *   at a bare tag or one neither local nor core, at a core tag that can't build its node, or at
 *   an `!include` or `!include(T)` on a key, a list, a mapping or a merge source.
 */
function build(
  flow: FlowDocument,
  source: string,
  starts: readonly number[],
  spanOf: SpanOf,
  included: ReadonlyMap<string, string>,
  typed: IncludedValues,
  mode: HoleMode,
  holeFills: ReadonlyMap<string, Fill>,
  off: ReadonlySet<Node>,
): Built {
  const { document, aliasTargets } = flow;
  /** How `{{` reads in `node`: not at all in the host layer's `verbatim:` values (`off`). */
  const modeOf = (node: Node): HoleMode => (off.has(node) ? "off" : mode);
  const ids = new Map<Node, number>();
  const typedIncludes = new Map<number, TypedInclude>();
  if (document.contents === null) {
    const empty: ScalarDef = {
      kind: "scalar",
      value: null,
      range: null,
      raw: null,
      constructedLineRanges: null,
      style: null,
      tag: null,
      included: false,
      verbatim: false,
      verbatimParts: null,
    };
    const none = { holeDefs: new Map(), holeNodes: new Set<Node>(), hostFilled: new Map(), filledHoles: new Map() };
    return { definitions: [Object.freeze(empty)], ids, nonTextKey: null, includes: [], typedIncludes, ...none };
  }
  const definitions: (Definition | null)[] = [];
  const values: Value[] = [];
  const fills: (() => void)[] = [];
  let nonTextKey: NonTextKey | null = null;
  let nonTextKeyAt = 0;
  const includes: IncludeSite[] = [];
  const holeDefs = new Map<number, HoleDef>();
  const holeNodes = new Set<Node>();
  const hostFilled = new Map<number, string>();
  const filledHoles = new Map<number, FilledHole[]>();
  /** Record that definition `id` holds each filled hole `from` names, of `kind`, in `range`. */
  const filledAt = (id: number, from: readonly FillPart[], kind: HoleSite["kind"], tag: string | null, range: SourceRange) => {
    if (from.length === 0) return;
    const holes = from.map(({ name }) => Object.freeze({ name, range, kind, tag }));
    filledHoles.set(id, [...(filledHoles.get(id) ?? []), ...holes]);
  };

  const reserve = (node: AnchoredNode, value: Value): number => {
    const id = definitions.length;
    ids.set(node, id);
    definitions.push(null);
    values.push(value);
    return id;
  };
  /** Intern a missing value, as in `{a}`: an empty plain scalar at offset `at`. */
  const internMissing = (at: number): number => {
    const id = definitions.length;
    definitions.push(
      Object.freeze({
        kind: "scalar",
        value: null,
        range: toRange(starts, at, at),
        raw: "",
        constructedLineRanges: null,
        style: "plain",
        tag: null,
        included: false,
        verbatim: false,
        verbatimParts: null,
      }),
    );
    values.push(null);
    return id;
  };
  const targetOf = (written: ParsedNode | null): AnchoredNode | null =>
    written === null ? null : target(aliasTargets, written);
  /**
   * Refuse a hole, a bad `{{` or a tag written at a `<<:` merge site: YAML
   * never builds a merge source, so a local tag there checks nothing. An alias is skipped for
   * tags: its target's tag sits at the anchor and checks the value there. A missing value fails
   * here, where its key `key` ends, as `internMissing` places a missing value.
   */
  const checkSite = (written: ParsedNode | null, key: ParsedNode): void => {
    if (written === null) {
      throw new SourceSyntaxError(mergeValueError(null), pointRange(starts, key.range[1]));
    }
    // A merge source reaches `flatten` through `mergeSources`, never through `intern`.
    const merged = target(aliasTargets, written);
    const shape = holeShape(source, merged, modeOf(merged));
    if (shape === "hole") {
      throw new HoleError(
        "a hole can't be a `<<:` merge source: it merges keys, which a flow template keeps",
        pointRange(starts, written.range![0]),
      );
    }
    if (shape === "bad") intern(merged); // throws the reader's message at the braces
    if (isAlias(written)) return;
    const span = spanOf(written);
    const range = toRange(starts, span.start, span.end);
    const tag = localTag(written, span, starts);
    if (tag === INCLUDE_TAG) {
      throw new SourceSyntaxError(
        "`!include` gives text, and `<<:` merges a mapping; write the mapping to merge here",
        range,
      );
    }
    const type = includedType(tag);
    if (type !== null) {
      throw new SourceSyntaxError(
        `${includeTag(type)} can't be a \`<<:\` merge source, which merges a mapping written in the ` +
          "flow; write the mapping to merge here",
        range,
      );
    }
    if (tag !== null) {
      throw new SourceSyntaxError(
        "a tag on a `<<:` merge source checks nothing; tag the mapping that merges it",
        range,
      );
    }
  };
  const ownLeaves = new Map<YAMLMap.Parsed, PairSequence>();
  /** Return a mapping's non-merge pairs as a leaf, one object per mapping. */
  const ownLeaf = (map: YAMLMap.Parsed): PairSequence => {
    let leaf = ownLeaves.get(map);
    if (leaf === undefined) {
      leaf = pairLeaf(ownPairs(map, targetOf), map.flow === true);
      ownLeaves.set(map, leaf);
    }
    return leaf;
  };
  const flattened = new Map<YAMLMap.Parsed, PairSequence>();
  /**
   * Return the pairs SafeLoader's `flatten_mapping` leaves in `root` as a rope that shares each
   * merge source's: the sources' ropes in merge order, then the mapping's own leaf.
   *
   * The walk is post-order over merge sources on an explicit stack, as `literals.ts`'s
   * `flatten`, since a raised node limit admits merge chains too deep for a recursive one. A
   * source still being flattened (a merge cycle) contributes its own leaf.
   *
   * @throws SourceSyntaxError at a tag written at a merge site, and FlowLoaderError at a merge
   *   value that is not a mapping or a list of mappings.
   */
  const flatten = (root: YAMLMap.Parsed): PairSequence => {
    const done = flattened.get(root);
    if (done !== undefined) return done;
    const stack: [YAMLMap.Parsed, Generator<YAMLMap.Parsed, YAMLMap.Parsed[]>][] = [];
    const merging = new Set<YAMLMap.Parsed>();
    const enter = (node: YAMLMap.Parsed): void => {
      merging.add(node);
      stack.push([node, mergeSources(node, targetOf, checkSite)]);
    };
    enter(root);
    for (let frame = stack.at(-1); frame !== undefined; frame = stack.at(-1)) {
      const [node, sources] = frame;
      const next = sources.next();
      if (!next.done) {
        if (!flattened.has(next.value) && !merging.has(next.value)) enter(next.value);
        continue;
      }
      stack.pop();
      merging.delete(node);
      const parts = next.value.map((source) => flattened.get(source) ?? ownLeaf(source));
      parts.push(ownLeaf(node));
      flattened.set(node, concat(parts));
    }
    return flattened.get(root)!;
  };
  /**
   * Intern a leaf's pairs, each key before its value, as an arc leaf.
   *
   * @throws SourceSyntaxError at a list or mapping key, or at a node that can't be built.
   */
  const leafArcs = ({ pairs, flow }: PairSequence): ArcSequence => {
    const arcs: MapArc[] = [];
    for (const [index, pair] of pairs.entries()) {
      const keyNode = target(aliasTargets, pair.key);
      // An alias key is located where it is written, not at its anchor: the fix goes on the
      // key, and quoting the anchored node would change its value instead.
      const keyAlias = isAlias(pair.key) ? pair.key : null;
      const keyAt = keyAlias === null ? spanOf(keyNode).start : keyAlias.range![0];
      const collectionKey = (): SourceSyntaxError =>
        new SourceSyntaxError(
          "a list or mapping can't be a mapping key; mapping keys must be text",
          pointRange(starts, keyAt),
        );
      const shape = holeShape(source, keyNode, modeOf(keyNode));
      if (shape === "hole") throw new HoleError(HOLE_KEY, pointRange(starts, keyAt));
      // A bad `{{` gets the reader's message at its braces; the escape falls through to `collectionKey`.
      if (shape === "bad") intern(keyNode);
      if (!isScalar(keyNode)) throw collectionKey();
      if (isIncludeTag(keyNode.tag)) {
        const type = includedType(keyNode.tag!.slice(1));
        throw new SourceSyntaxError(
          `${includeTag(type)} can't be on a mapping key; it gives a value, as in ${includeExample(type)}`,
          pointRange(starts, keyAt),
        );
      }
      const keyDefinition = intern(keyNode);
      if (holeDefs.has(keyDefinition) || filledHoles.has(keyDefinition)) throw new HoleError(HOLE_KEY, pointRange(starts, keyAt));
      const keyScalar = definitions[keyDefinition];
      // A scalar tagged `!!seq` or `!!map` builds a list or record, which can't be
      // a key; it fails here, before the value is built.
      if (keyScalar?.kind !== "scalar") throw collectionKey();
      // A missing value sits where the key ends.
      const valueDefinition =
        pair.value === null ? internMissing(pair.key.range[1]) : intern(pair.value);
      const key = keyText(keyScalar);
      // Fills don't run in document order, so the key that starts first wins.
      if (typeof keyScalar.value !== "string" && (nonTextKey === null || keyAt < nonTextKeyAt)) {
        const keyValue = keyScalar.value as NonTextKey["key"];
        const range =
          keyAlias === null
            ? keyScalar.range!
            : toRange(starts, keyAlias.range![0], keyAlias.range![1]);
        const cutValue = flow ? cutValueBefore(pairs, index) : null;
        nonTextKey = Object.freeze({
          key: keyValue,
          text: key,
          range,
          ...(cutValue === null ? {} : { cutValue }),
        });
        nonTextKeyAt = keyAt;
      }
      arcs.push(Object.freeze({ key, keyDefinition, valueDefinition }));
    }
    return Object.freeze({
      arcs: Object.freeze(arcs),
      parts: NO_PARTS,
      partOffsets: NO_PARTS,
      flatPairCount: arcs.length,
    });
  };
  const arcRopes = new Map<PairSequence, ArcRope>();
  /**
   * Return a pair rope as an arc rope of the same shape with its summary (its
   * pairs in first-key order), post-order on an explicit stack and cached
   * per rope: each distinct leaf is interned once, leaves in first-occurrence order, and a
   * shared rope is summarized once.
   */
  const arcRope = (pairSequence: PairSequence): ArcRope => {
    const stack: [PairSequence, boolean][] = [[pairSequence, false]];
    while (stack.length > 0) {
      const [current, ready] = stack.pop()!;
      if (arcRopes.has(current)) continue;
      if (current.parts.length === 0) {
        const sequence = leafArcs(current);
        arcRopes.set(current, { sequence, summary: leafSummary(sequence.arcs) });
      } else if (!ready) {
        stack.push([current, true]);
        for (let i = current.parts.length - 1; i >= 0; i--) stack.push([current.parts[i]!, false]);
      } else {
        const parts = current.parts.map((part) => arcRopes.get(part)!);
        const sequence: ArcSequence = Object.freeze({
          arcs: NO_PARTS,
          parts: Object.freeze(parts.map((part) => part.sequence)),
          partOffsets: Object.freeze(current.partOffsets),
          flatPairCount: current.flatPairCount,
        });
        arcRopes.set(current, { sequence, summary: concatSummary(sequence, parts) });
      }
    }
    return arcRopes.get(pairSequence)!;
  };
  /**
   * Intern an `!include` or `!include(T)` value `node` tagged `tag`, whose path reads as `read`: its
   * holes' fills spliced in, it is read as any include path is; with a hole still open, it is
   * unread and not listed in `includes`. A host's value in the path is recorded, since it picks
   * the file.
   */
  const internIncludePath = (node: AnchoredNode, read: ReadHoles, tag: string, range: SourceRange): number => {
    if (read.holes.length > 0 && node.anchor !== undefined) throw new HoleError(ANCHOR_ON_HOLE, range);
    // An unquoted hole is a mapping to YAML, written plain.
    const style = isScalar(node) ? STYLES[node.type!] : "plain";
    const spliced = spliceFills(read, range, false); // a path is never a directive
    if (spliced.open.length > 0) {
      const id = reserve(node, spliced.text);
      definitions[id] = scalarDefinition(spliced.text, range, isScalar(node) ? node.source : read.text, style, tag);
      holeDefs.set(id, { holes: spliced.open, whole: read.whole, path: true });
      filledAt(id, spliced.from, "path", tag, range);
      return id;
    }
    const type = includedType(tag);
    // A filled path sits where it is written, naming the fills, as a spliced scalar does.
    const at = spliced.from.length > 0 ? new FillRange(range, spliced.from) : range;
    const id = type === null ? readInclude(node, spliced.text, style, at) : readTypedInclude(node, type, spliced.text, style, at);
    if (spliced.host !== null) hostFilled.set(id, spliced.host);
    filledAt(id, spliced.from, "path", tag, range);
    return id;
  };
  /**
   * Intern an `!include` scalar: its path's text, or its path when `included` lacks it.
   *
   * @throws SourceSyntaxError at an `!include` on a list or mapping.
   */
  const internInclude = (node: AnchoredNode, range: SourceRange, at: SourceRange): number => {
    if (!isScalar(node)) {
      throw new SourceSyntaxError(
        "`!include` reads a file's text into a string, so it goes on a text value, not a " +
          (isSeq(node) ? "list" : "mapping"),
        at,
      );
    }
    // The path is the text as written: a plain `3` or `true` names a file too.
    const read = readAt(node.source, range, node.type === Scalar.QUOTE_DOUBLE);
    return internIncludePath(node, read, INCLUDE_TAG, range);
  };
  /**
   * Read the `!include` value `node`, its path `path` in style `style`: the path's text, or its path
   * when `included` lacks it.
   */
  const readInclude = (node: AnchoredNode, path: string, style: ScalarStyle, range: SourceRange): number => {
    const text = included.get(path);
    if (text === undefined) includes.push(Object.freeze({ path, range, type: null }));
    // The text is a template, its line endings read as LF.
    const value = text === undefined ? path : text.replace(/\r\n?/g, "\n");
    const id = reserve(node, value);
    definitions[id] = Object.freeze({
      kind: "scalar",
      value,
      range,
      // An included value is written as its `!include`, so a message never quotes the file.
      raw: text === undefined ? path : `!include ${source.slice(node.range![0], node.range![1])}`,
      constructedLineRanges: null,
      style: text === undefined ? style : "literal",
      tag: text === undefined ? INCLUDE_TAG : null,
      included: text !== undefined,
      verbatim: false,
      verbatimParts: null,
    });
    return id;
  };
  /**
   * Intern an `!include(T)` scalar: for a `T` in `typed.textTypes`, the path's text exactly, tagged
   * `T`; for any other `T`, the path's value in `typed.values`, tagged `T` (`graft`). A path the
   * parse lacks reads as its path, tagged `include(T)`.
   *
   * @throws SourceSyntaxError at an `!include(T)` on a list or mapping.
   */
  const internTypedInclude = (node: AnchoredNode, type: string, range: SourceRange, at: SourceRange): number => {
    if (!isScalar(node)) {
      throw new SourceSyntaxError(
        `${includeTag(type)} reads a value from the file its path names, so it goes on the ` +
          `path, not a ${isSeq(node) ? "list" : "mapping"}`,
        at,
      );
    }
    const read = readAt(node.source, range, node.type === Scalar.QUOTE_DOUBLE);
    return internIncludePath(node, read, `${INCLUDE_TAG}(${type})`, range);
  };
  /**
   * Read the `!include(T)` value `node` of type `type`, its path `path` in style `style`, as
   * `internTypedInclude` says.
   */
  const readTypedInclude = (node: AnchoredNode, type: string, path: string, style: ScalarStyle, range: SourceRange): number => {
    // Messages quote the `!include(T)` as written, never the file.
    const written = `!include(${type}) ${source.slice(node.range![0], node.range![1])}`;
    const textual = typed.textTypes.has(type);
    const text = textual ? included.get(path) : undefined;
    const value = textual ? undefined : typed.values.get(path);
    if (text === undefined && value === undefined) {
      includes.push(Object.freeze({ path, range, type }));
      const id = reserve(node, path);
      definitions[id] = Object.freeze({
        kind: "scalar",
        value: path,
        range,
        raw: path,
        constructedLineRanges: null,
        style,
        tag: `${INCLUDE_TAG}(${type})`,
        included: false,
        verbatim: false,
        verbatimParts: null,
      });
      return id;
    }
    if (value !== undefined) {
      const id = graft(node, value, type, range, written);
      typedIncludes.set(id, Object.freeze({ type, path, written, data: value, text: null }));
      return id;
    }
    const id = reserve(node, text!);
    definitions[id] = Object.freeze({
      kind: "scalar",
      value: text!,
      range,
      raw: written,
      constructedLineRanges: null,
      style: "literal",
      tag: type,
      included: false,
      verbatim: true,
      verbatimParts: null,
    });
    typedIncludes.set(id, Object.freeze({ type, path, written, data: null, text: text! }));
    return id;
  };
  /**
   * Copy the definitions of `value`, a document `parseData` read, as the value of the
   * `!include(T)` scalar `node` and return its root's id. Every copy sits at the `!include(T)`
   * value's `range`; the root is tagged `type` and written as `written`, and each string is
   * marked `verbatim`. A plain document has no merge, alias or repeated key, so each mapping is
   * one leaf of arcs and each definition is reached once.
   */
  const graft = (
    node: AnchoredNode,
    value: SourceDocument,
    type: string,
    range: SourceRange,
    written: string,
  ): number => {
    const offset = definitions.length;
    ids.set(node, offset + value._rootDefinition);
    const shift = (arc: MapArc): MapArc =>
      Object.freeze({
        key: arc.key,
        keyDefinition: arc.keyDefinition + offset,
        valueDefinition: arc.valueDefinition + offset,
      });
    for (const [index, definition] of value._definitions.entries()) {
      const tag = index === value._rootDefinition ? type : null;
      values.push(definition.value);
      if (definition.kind === "scalar") {
        const root = tag !== null;
        definitions.push(
          Object.freeze({
            ...definition,
            range,
            raw: root ? written : definition.raw,
            constructedLineRanges: null,
            style: root ? "literal" : definition.style,
            tag,
            verbatim: typeof definition.value === "string",
          }),
        );
      } else if (definition.kind === "sequence") {
        const itemDefinitions = Object.freeze(definition.itemDefinitions.map((item) => item + offset));
        definitions.push(Object.freeze({ ...definition, range, itemDefinitions, tag }));
      } else {
        const arcs = Object.freeze(definition.pairSequence.arcs.map(shift));
        const pairSequence: ArcSequence = Object.freeze({ ...definition.pairSequence, arcs });
        const effectiveIndex = new Map(
          [...definition.effectiveIndex].map(([key, { pairOrdinal }]) => [
            key,
            Object.freeze({ arc: arcs[pairOrdinal]!, pairOrdinal }),
          ]),
        );
        definitions.push(Object.freeze({ ...definition, range, pairSequence, effectiveIndex, tag }));
      }
    }
    return offset + value._rootDefinition;
  };
  /** Return where fill `fill` of hole `name` came from, at `own`, its range in the layer. */
  const fillPart = (name: string, fill: Fill, own: SourceRange | null): FillPart =>
    Object.freeze({ name, ...fillSite(fill, own) });
  /**
   * Copy fill `fill`'s value (the subtree its definition roots in its layer, never the layer's
   * other keys) as the value of the whole-value hole `node` named `name`, and return its root's
   * id. Each copy sits at the hole's `range`, as a `FillRange` naming its own place in the layer;
   * the root takes the hole's local tag `tag`, and every other copy is untagged. A copy keeps its
   * style, raw text and marks, and a verbatim fill's strings are marked `verbatim` and read as
   * quoted. A layer is plain YAML, so the subtree is a tree, each mapping one leaf of arcs.
   */
  const graftFill = (node: AnchoredNode, name: string, fill: Fill, tag: string | null, range: SourceRange): number => {
    const from = fill.layer._definitions;
    const order: number[] = [];
    const pending = [fill.definition];
    while (pending.length > 0) {
      const id = pending.pop()!;
      order.push(id);
      const definition = from[id]!;
      if (definition.kind === "sequence") {
        for (let i = definition.itemDefinitions.length - 1; i >= 0; i--) pending.push(definition.itemDefinitions[i]!);
      } else if (definition.kind === "mapping") {
        const { arcs } = definition.pairSequence;
        for (let i = arcs.length - 1; i >= 0; i--) pending.push(arcs[i]!.valueDefinition, arcs[i]!.keyDefinition);
      }
    }
    const offset = definitions.length;
    const renumber = new Map(order.map((old, index) => [old, offset + index]));
    const located = (own: SourceRange | null) => new FillRange(range, [fillPart(name, fill, own)]);
    ids.set(node, offset);
    if (fill.verbatim) hostFilled.set(offset, name);
    filledAt(offset, [fillPart(name, fill, null)], "value", tag, range);
    for (const old of order) {
      const definition = from[old]!;
      const own = old === fill.definition ? tag : null;
      values.push(definition.value);
      if (definition.kind === "scalar") {
        // A host's value is data: no field reads it as a text template, and, quoted, it is never a
        // `call(...)` or a node's name either.
        const verbatim = definition.verbatim || (fill.verbatim && typeof definition.value === "string");
        definitions.push(
          Object.freeze({
            ...definition,
            range: located(definition.range),
            constructedLineRanges: null,
            style: verbatim && definition.style === "plain" ? "double" : definition.style,
            tag: own,
            verbatim,
            verbatimParts: null,
          }),
        );
      } else if (definition.kind === "sequence") {
        const itemDefinitions = Object.freeze(definition.itemDefinitions.map((item) => renumber.get(item)!));
        definitions.push(Object.freeze({ ...definition, range: located(definition.range), itemDefinitions, tag: own }));
      } else {
        const arcs = Object.freeze(
          definition.pairSequence.arcs.map(({ key, keyDefinition, valueDefinition }) =>
            Object.freeze({ key, keyDefinition: renumber.get(keyDefinition)!, valueDefinition: renumber.get(valueDefinition)! }),
          ),
        );
        const pairSequence: ArcSequence = Object.freeze({ ...definition.pairSequence, arcs });
        const effectiveIndex = new Map(
          [...definition.effectiveIndex].map(([key, { pairOrdinal }]) => [
            key,
            Object.freeze({ arc: arcs[pairOrdinal]!, pairOrdinal }),
          ]),
        );
        const range = located(definition.range);
        definitions.push(Object.freeze({ ...definition, range, pairSequence, effectiveIndex, tag: own }));
      }
    }
    return offset;
  };
  /**
   * Splice into `read`'s text the fill of each of its holes `holeFills` holds: text as it is, a
   * number as its filling writes it. A hole with no fill stays as written. A verbatim fill (a
   * host's, or an `!include(str)` text) is recorded in `parts`, and may not stand where the loader
   * would read it as syntax (`verbatimSyntax`); `plain` says the scalar is unquoted.
   *
   * @throws HoleError at `range`, with a frame at the fill, for a fill that isn't text or a number,
   *   or a verbatim fill that would be read as syntax.
   */
  const spliceFills = (read: ReadHoles, range: SourceRange, plain: boolean): Spliced => {
    let text = "";
    // What `verbatimSyntax` scans: the flow template's text and each authored fill as written,
    // since an authored fill is typed in; each verbatim fill and open hole one `SCAN_MARK`.
    let scan = "";
    let from = 0;
    const open: TextHole[] = [];
    const parts: (readonly [number, number])[] = [];
    const sources: FillPart[] = [];
    const verbatimHoles: [at: number, name: string, part: FillPart][] = [];
    let host: string | null = null;
    for (const hole of read.holes) {
      const between = read.text.slice(from, hole.start);
      text += between;
      scan += between;
      from = hole.end;
      const fill = holeFills.get(hole.name);
      if (fill === undefined) {
        open.push({ name: hole.name, start: text.length, end: text.length + hole.end - hole.start });
        text += read.text.slice(hole.start, hole.end);
        scan += SCAN_MARK;
        continue;
      }
      if (fill.verbatim) host ??= hole.name;
      const definition = fill.layer._definitions[fill.definition]!;
      const part = fillPart(hole.name, fill, definition.range);
      const piece = spliceText(hole.name, definition, new FillRange(range, [part]));
      // A host's value, or an `!include(str)` text read exactly: data, never a template.
      if (fill.verbatim || (definition.kind === "scalar" && definition.verbatim)) {
        parts.push(Object.freeze([text.length, text.length + piece.length] as const));
        verbatimHoles.push([scan.length, hole.name, part]);
        scan += SCAN_MARK;
      } else {
        scan += piece;
      }
      text += piece;
      sources.push(part);
    }
    const tail = read.text.slice(from);
    text += tail;
    scan += tail;
    const directive = plain && verbatimHoles.length > 0 && CALL_HEAD.test(text.trim());
    for (const [at, name, part] of verbatimHoles) {
      const why = verbatimSyntax(scan, at, directive);
      if (why !== null) throw new HoleError(verbatimSyntaxError(name, why), new FillRange(range, [part]));
    }
    return { text, open, parts, from: sources, host };
  };
  /**
   * Read `text`, the value at `range`, for `{{`; a refusal is located at `range`, and spells the
   * escape as a double-quoted scalar writes it when `doubleQuoted`.
   */
  const readAt = (text: string, range: SourceRange, doubleQuoted = false, at: HoleMode = mode) => {
    try {
      return readHoles(text, at, doubleQuoted);
    } catch (error) {
      if (error instanceof HoleError) throw new HoleError(error.message, range);
      throw error;
    }
  };
  /**
   * Intern an unquoted `{{...}}` mapping: a hole reads as its text until a fill takes its place,
   * and the escape as `{{`; any other `{{` is refused at its braces.
   */
  const internHole = (node: AnchoredNode, shape: "hole" | "escape" | "bad"): number => {
    const span = spanOf(node);
    const range = toRange(starts, span.start, span.end);
    const written = source.slice(node.range![0], node.range![1]);
    if (shape === "bad") {
      readAt(written, range); // throws the reader's message, with its hint
      throw new HoleError(`${reprText(written)} is not a hole; write a literal \`{{\` as \`${HOLE_ESCAPE}\``, range);
    }
    const tag = localTag(node, span, starts);
    if (shape === "hole" && node.anchor !== undefined) throw new HoleError(ANCHOR_ON_HOLE, range);
    if (node.tag?.startsWith(CORE_TAG_PREFIX)) {
      const onEscape =
        `a core tag (\`${writtenTag(node.tag)}\`) can't go on the unquoted escape, which YAML reads as a mapping; ` +
        `quote it, as in \`'${HOLE_ESCAPE}'\``;
      throw new HoleError(shape === "hole" ? coreTagOnHole(node.tag) : onEscape, range);
    }
    holeNodes.add(node);
    if (shape === "escape") {
      const id = reserve(node, "{{");
      definitions[id] = scalarDefinition("{{", range, written, "plain", tag);
      return id;
    }
    const hole: ReadHoles = { text: written, holes: [{ name: holeName(written)!, start: 0, end: written.length }], whole: true };
    if (tag === INCLUDE_TAG || includedType(tag) !== null) return internIncludePath(node, hole, tag!, range);
    const fill = holeFills.get(hole.holes[0]!.name);
    if (fill !== undefined) return graftFill(node, hole.holes[0]!.name, fill, tag, range);
    const id = reserve(node, written);
    definitions[id] = scalarDefinition(written, range, written, "plain", tag);
    holeDefs.set(id, { holes: hole.holes, whole: true, path: false });
    return id;
  };
  const intern = (written: ParsedNode): number => {
    const node = target(aliasTargets, written);
    const known = ids.get(node);
    if (known !== undefined) return known;
    const shape = holeShape(source, node, modeOf(node));
    // An unquoted escape under `!include` is a mapping as written, which `!include` refuses below.
    if (shape !== null && !(shape === "escape" && isIncludeTag(node.tag))) return internHole(node, shape);
    const span = spanOf(node);
    const range = toRange(starts, span.start, span.end);
    const at = pointRange(starts, span.start);
    const tag = localTag(node, span, starts);
    if (tag === INCLUDE_TAG) return internInclude(node, range, at);
    const type = includedType(tag);
    if (type !== null) return internTypedInclude(node, type, range, at);
    // A local tag reads its node as if untagged.
    const core = tag === null ? node.tag : undefined;
    // The tag picks the constructor: `!!seq` builds a list and `!!map` a record
    // whatever the node's kind.
    const picksCollection = core === SEQ_TAG || core === MAP_TAG;
    if (isScalar(node) && !picksCollection) {
      const text = node.source;
      const plain = node.type === Scalar.PLAIN;
      let value: ScalarValue;
      try {
        value = scalarValue(text, plain, core);
      } catch (error) {
        if (error instanceof FlowLoaderError) throw new SourceSyntaxError(error.message, at);
        throw error;
      }
      let lineRanges = literalLineRanges(source, starts, node, value);
      let held: HoleDef | null = null;
      // A scalar a text fill was spliced into sits where it is written, naming the fills.
      let located: SourceRange = range;
      let verbatimParts: ScalarDef["verbatimParts"] = null;
      let host: string | null = null;
      let from: readonly FillPart[] = [];
      if (typeof value === "string") {
        const read = readAt(value, range, node.type === Scalar.QUOTE_DOUBLE, modeOf(node));
        // An escape read as `{{` changes the text, so its lines no longer align with the source.
        if (read.text !== value) {
          value = read.text;
          lineRanges = null;
        }
        if (read.holes.length > 0) {
          if (node.anchor !== undefined) throw new HoleError(ANCHOR_ON_HOLE, range);
          if (read.whole && core !== undefined) throw new HoleError(coreTagOnHole(core), range);
          const whole = read.whole ? holeFills.get(read.holes[0]!.name) : undefined;
          if (whole !== undefined) return graftFill(node, read.holes[0]!.name, whole, tag, range);
          held = { holes: read.holes, whole: read.whole, path: false };
          if (!read.whole) {
            const spliced = spliceFills(read, range, plain);
            if (spliced.from.length > 0) {
              value = spliced.text;
              // The splice changed the text, so its lines no longer align with the source.
              lineRanges = null;
              located = new FillRange(range, spliced.from);
              if (spliced.parts.length > 0) verbatimParts = Object.freeze(spliced.parts);
              host = spliced.host;
              from = spliced.from;
            }
            held = spliced.open.length > 0 ? { holes: spliced.open, whole: false, path: false } : null;
          }
        }
      }
      const id = reserve(node, value);
      definitions[id] = Object.freeze({
        kind: "scalar",
        value,
        range: located,
        raw: text,
        constructedLineRanges: lineRanges,
        style: STYLES[node.type!],
        tag,
        included: false,
        verbatim: false,
        verbatimParts,
      });
      if (held !== null) holeDefs.set(id, held);
      if (host !== null) hostFilled.set(id, host);
      filledAt(id, from, "text", tag, range);
      return id;
    }
    if (!isScalar(node)) {
      const message = collectionTagError(core, node);
      if (message !== null) throw new SourceSyntaxError(message, at);
    }
    // SafeLoader's `construct_yaml_seq` and `construct_yaml_map` yield an empty container and
    // check the node's kind only when filling it, so a mismatch comes after sibling scalars.
    if (picksCollection ? core === SEQ_TAG : isSeq(node)) {
      const list: Value[] = [];
      const id = reserve(node, list);
      fills.push(() => {
        if (!isSeq(node)) {
          throw new SourceSyntaxError(`expected a sequence node, but found ${nodeId(node)}`, at);
        }
        const itemDefinitions: number[] = [];
        for (const item of node.items) {
          const itemId = intern(item);
          itemDefinitions.push(itemId);
          list.push(values[itemId]!);
        }
        definitions[id] = Object.freeze({
          kind: "sequence",
          value: list,
          range,
          itemDefinitions: Object.freeze(itemDefinitions),
          tag,
        });
      });
      return id;
    }
    const record: ValueRecord = {};
    const id = reserve(node, record);
    fills.push(() => {
      if (!isMap(node)) {
        throw new SourceSyntaxError(`expected a mapping node, but found ${nodeId(node)}`, at);
      }
      // Flattened first, so every merge error comes before any pair is interned.
      const { sequence: pairSequence, summary } = arcRope(flatten(node));
      const { order, last } = summary;
      // A repeated key keeps its first position and takes the last value, as in SafeLoader.
      for (const key of order) {
        setRecordKey(record, key, values[last.get(key)!.arc.valueDefinition]!);
      }
      definitions[id] = Object.freeze({
        kind: "mapping",
        value: record,
        range,
        pairSequence,
        effectiveIndex: last,
        tag,
      });
    });
    return id;
  };

  intern(document.contents);
  // The loop also reaches the fills pushed while it runs: an array iterator rereads the
  // length at each step.
  for (const fill of fills) fill();
  const built = definitions as Definition[];
  // A value only a repeated key's earlier pair holds is not reachable from the root, so
  // every definition's value is frozen, the root's first.
  for (const definition of built) {
    if (typeof definition.value === "object" && !Object.isFrozen(definition.value)) {
      freezeValue(definition.value);
    }
  }
  includes.sort(
    (a, b) => a.range.startLine - b.range.startLine || a.range.startCol - b.range.startCol,
  );
  return { definitions: built, ids, nonTextKey, includes, typedIncludes, holeDefs, holeNodes, hostFilled, filledHoles };
}

/**
 * Return `pairs`, written in a `{...}` mapping when `flow`, as a leaf rope; no pairs is the
 * empty rope.
 */
function pairLeaf(pairs: readonly MapPair[], flow: boolean): PairSequence {
  if (pairs.length === 0) return EMPTY_PAIRS;
  return { pairs, flow, parts: NO_PARTS, partOffsets: NO_PARTS, flatPairCount: pairs.length };
}

/** Return how many more `(` than `)` `text` holds. */
function openParens(text: string): number {
  return text.split("(").length - text.split(")").length;
}

/**
 * Return the front of a value a `{...}` mapping's comma split before `pairs[index]`, or null.
 *
 * YAML reads `{role: Literal(a, true, b)}` as the value `Literal(a` and the keys `true` and
 * `b)` with no value. The front is the nearest earlier plain value, past plain keys with no
 * value; it is a split value's when it and those keys open more `(` than they close.
 */
function cutValueBefore(pairs: readonly MapPair[], index: number): string | null {
  let open = 0;
  for (let i = index - 1; i >= 0; i--) {
    const { key, value } = pairs[i]!;
    const piece = value ?? key;
    if (!isScalar(piece) || piece.type !== Scalar.PLAIN) return null;
    open += openParens(piece.source);
    if (value !== null) return open > 0 ? piece.source : null;
  }
  return null;
}

/** Return the concatenation of `parts` without the empty ones: the only one, when one is left. */
function concat(parts: readonly PairSequence[]): PairSequence {
  const kept = parts.filter((part) => part.flatPairCount > 0);
  if (kept.length === 0) return EMPTY_PAIRS;
  if (kept.length === 1) return kept[0]!;
  const partOffsets: number[] = [];
  let count = 0;
  for (const part of kept) {
    partOffsets.push(count);
    count += part.flatPairCount;
  }
  return { pairs: NO_PARTS, flow: false, parts: kept, partOffsets, flatPairCount: count };
}

/** Return an arc leaf's summary: its keys by first occurrence, and each key's last arc. */
function leafSummary(arcs: readonly MapArc[]): Summary {
  const order: string[] = [];
  const last = new Map<string, MapOccurrence>();
  for (const [index, arc] of arcs.entries()) {
    if (!last.has(arc.key)) order.push(arc.key);
    last.set(arc.key, Object.freeze({ arc, pairOrdinal: index }));
  }
  return { order, last };
}

/**
 * Return a concatenation's summary from its parts, each distinct part read once: a key's first
 * occurrence is in the leftmost part that holds it, its last in the rightmost.
 */
function concatSummary(sequence: ArcSequence, parts: readonly ArcRope[]): Summary {
  const order: string[] = [];
  const known = new Set<string>();
  const firstParts = new Set<ArcRope>();
  for (const part of parts) {
    if (firstParts.has(part)) continue;
    firstParts.add(part);
    for (const key of part.summary.order) {
      if (known.has(key)) continue;
      known.add(key);
      order.push(key);
    }
  }
  const last = new Map<string, MapOccurrence>();
  const lastParts = new Set<ArcRope>();
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i]!;
    if (lastParts.has(part)) continue;
    lastParts.add(part);
    const offset = sequence.partOffsets[i]!;
    for (const [key, occurrence] of part.summary.last) {
      if (last.has(key)) continue;
      const pairOrdinal = occurrence.pairOrdinal + offset;
      last.set(key, Object.freeze({ arc: occurrence.arc, pairOrdinal }));
    }
  }
  return { order, last };
}

/**
 * Return the first key a mapping repeats among its own pairs, in a pre-order walk, by key
 * text; an alias of an earlier key is a repeat too. Each key is located where it is written.
 * A node in `holeNodes` is a leaf.
 */
function firstRepeatedKey(
  flow: FlowDocument,
  ids: ReadonlyMap<Node, number>,
  definitions: readonly Definition[],
  starts: readonly number[],
  holeNodes: ReadonlySet<Node>,
): RepeatedKey | null {
  const { document, aliasTargets } = flow;
  const stack: ParsedNode[] = document.contents === null ? [] : [document.contents];
  const seen = new Set<Node>();
  while (stack.length > 0) {
    const written = stack.pop()!;
    const node = target(aliasTargets, written);
    if (seen.has(node)) continue;
    seen.add(node);
    if (holeNodes.has(node)) continue;
    if (isSeq(node)) {
      for (let i = node.items.length - 1; i >= 0; i--) stack.push(node.items[i]!);
      continue;
    }
    if (!isMap(node)) continue;
    const firstKeys = new Map<string, { readonly range: SourceRange; readonly index: number }>();
    for (const [index, pair] of node.items.entries()) {
      const keyNode = target(aliasTargets, pair.key);
      // Keys a merge brings in override; only a mapping's own pairs count.
      if (isMergeKey(keyNode)) continue;
      const keyScalar = definitions[ids.get(keyNode)!] as ScalarDef;
      const key = keyText(keyScalar);
      // An alias key is located where it is written, not at its anchor, so a key repeated
      // through an alias of itself points at the repeat.
      const written = pair.key;
      const range = isAlias(written)
        ? toRange(starts, written.range![0], written.range![1])
        : keyScalar.range!;
      const first = firstKeys.get(key);
      if (first !== undefined) {
        // Either copy of the key can be a piece of the split value.
        const cutValue =
          node.flow === true
            ? (cutValueBefore(node.items, index) ?? cutValueBefore(node.items, first.index))
            : null;
        return Object.freeze({
          key,
          first: first.range,
          second: range,
          ...(cutValue === null ? {} : { cutValue }),
        });
      }
      firstKeys.set(key, { range, index });
    }
    for (let i = node.items.length - 1; i >= 0; i--) {
      const pair = node.items[i]!;
      if (pair.value !== null) stack.push(pair.value);
      stack.push(pair.key);
    }
  }
  return null;
}

/**
 * Lex `source` and return each composed node's span.
 *
 * The composed tree keeps no property positions, so the CST records them. Each span of
 * properties is stored twice: under the offset where the properties end, to find an empty
 * node, and under the `tokenKey` of the token they precede, whose collection flag tells a
 * block mapping from its first key, which shares its offset. An empty node has no token, or a
 * zero-length `scalar` one before a `,` in a flow collection; eemeli places it after its
 * properties and any spaces that follow them.
 */
function propertySpans(source: string): SpanOf {
  const byEnd = new Map<number, Span>();
  const byToken = new Map<string, Span>();
  const note = (props: readonly CST.SourceToken[], token?: CST.Token | null): void => {
    const span = propertiesSpan(props);
    if (span === null) return;
    byEnd.set(span.end, span);
    if (token) byToken.set(tokenKey(token.offset, CST.isCollection(token)), span);
  };
  const stack: CST.Token[] = [];
  const document = [...parseTokens(source)].find(
    (token): token is CST.Document => token.type === "document",
  );
  if (document !== undefined) {
    // The root's properties sit in the document's start.
    note(document.start, document.value);
    if (document.value) stack.push(document.value);
  }
  while (stack.length > 0) {
    const token = stack.pop()!;
    if (token.type === "block-seq") {
      for (const item of token.items) {
        note(item.start, item.value);
        if (item.value) stack.push(item.value);
      }
    } else if (token.type === "block-map" || token.type === "flow-collection") {
      for (const item of token.items) {
        if (item.key !== undefined || item.sep !== undefined) {
          note(item.start, item.key);
          note(afterValueIndicator(item.sep ?? []), item.value);
        } else {
          note(item.start, item.value);
        }
        if (item.key) stack.push(item.key);
        if (item.value) stack.push(item.value);
      }
      // A block mapping starts at its first key's properties, as `&k a: 1`, unless its own
      // come earlier; after an explicit `?` they follow the mapping's start.
      const first = token.type === "block-map" ? token.items[0] : undefined;
      const keySpan = first === undefined ? null : propertiesSpan(first.start);
      if (keySpan !== null && keySpan.start < token.offset) {
        const key = tokenKey(token.offset, true);
        const known = byToken.get(key);
        if (known === undefined || known.start > keySpan.start) {
          // A bare `!` on the first key (`! a: 1`) belongs to the key, so the mapping keeps
          // only its own `bare` flag.
          byToken.set(key, { ...keySpan, bare: known?.bare ?? false });
        }
      }
    }
  }
  const spanOf: SpanOf = (node) => {
    const [start, end] = node.range!;
    if (start === end) {
      let propertiesEnd = start;
      while (
        propertiesEnd > 0 &&
        (source[propertiesEnd - 1] === " " || source[propertiesEnd - 1] === "\t")
      ) {
        propertiesEnd--;
      }
      const none: Span = { start, end: start, bare: false };
      return byToken.get(tokenKey(start, false)) ?? byEnd.get(propertiesEnd) ?? none;
    }
    // Only a token with properties has an entry.
    const own = byToken.get(tokenKey(start, isMap(node) || isSeq(node)));
    let from = own?.start ?? start;
    // A one-pair mapping in a flow sequence, as `[&k a: 1]`, has no token, and eemeli starts
    // it at its key, after the key's properties; a braced `{...}` mapping already starts
    // before its key, so `Math.min` leaves it unchanged.
    const key = isMap(node) && node.flow ? node.items[0]?.key : undefined;
    if (isScalar(key)) from = Math.min(from, spanOf(key).start);
    return { start: from, end: pyyamlEnd(source, node, end), bare: own?.bare ?? false };
  };
  return spanOf;
}

/**
 * Return where a source range ends a non-empty node that eemeli ends at `end`.
 *
 * A range ends a block mapping or list at the block-end token that closes it, which the scanner
 * emits at the next token, past blank lines and comments, or at the end of the text; it ends a
 * `|` or `>` scalar after the blank lines that follow its text. eemeli ends both at their last
 * content, so the scan moves the end on; every other node already ends there.
 */
function pyyamlEnd(source: string, node: Node, end: number): number {
  let at = end;
  if ((isMap(node) || isSeq(node)) && !node.flow) {
    while (at < source.length) {
      const char = source[at];
      if (char === "#") {
        const lineBreak = source.indexOf("\n", at);
        at = lineBreak === -1 ? source.length : lineBreak;
      } else if (char === " " || char === "\t" || char === "\n" || char === "\r") {
        at++;
      } else {
        break;
      }
    }
  } else if (
    isScalar(node) &&
    (node.type === Scalar.BLOCK_LITERAL || node.type === Scalar.BLOCK_FOLDED)
  ) {
    for (;;) {
      let lineEnd = at;
      while (source[lineEnd] === " ") lineEnd++;
      if (source[lineEnd] === "\r" && source[lineEnd + 1] === "\n") lineEnd++;
      if (source[lineEnd] !== "\n") break;
      at = lineEnd + 1;
    }
  }
  return at;
}

/** Return the key under which `byToken` records the properties before a token. */
function tokenKey(offset: number, collection: boolean): string {
  return `${offset}:${collection}`;
}

/** Return the span of the anchor and tag among `props`, or null when there are none. */
function propertiesSpan(props: readonly CST.SourceToken[]): Span | null {
  const marks = props.filter((token) => token.type === "anchor" || token.type === "tag");
  const first = marks[0];
  const last = marks[marks.length - 1];
  if (first === undefined || last === undefined) return null;
  const bare = marks.some((token) => token.type === "tag" && token.source === "!");
  return { start: first.offset, end: last.offset + last.source.length, bare };
}

/** Return the tokens after the last `:` indicator in `sep`; none without one. */
function afterValueIndicator(sep: readonly CST.SourceToken[]): readonly CST.SourceToken[] {
  const at = sep.findLastIndex((token) => token.type === "map-value-ind");
  return at === -1 ? [] : sep.slice(at + 1);
}

/**
 * Return a node's local tag without its `!`, or null when it has none or a core tag.
 *
 * `starts` are the line starts of the text `span` indexes.
 *
 * @throws SourceSyntaxError at the bare tag `!`, which eemeli keeps on a scalar but resolves
 *   away on a list or mapping, or over the node at a tag neither local nor core.
 */
function localTag(node: AnchoredNode, span: Span, starts: readonly number[]): string | null {
  const tag = node.tag;
  if (isScalar(node) ? tag === "!" : span.bare) {
    // The bare tag is refused at the node's start: a scalar's ends with the
    // scalar, a flow collection's after its opening bracket, a block one's at its first token.
    const end = isScalar(node) ? span.end : node.flow ? node.range![0] + 1 : node.range![0];
    const range = toRange(starts, span.start, end);
    throw new SourceSyntaxError("a tag names a type, e.g. `!int`", range);
  }
  if (tag === undefined || tag.startsWith(CORE_TAG_PREFIX)) return null;
  if (tag.startsWith("!")) return tag.slice(1);
  throw new SourceSyntaxError(
    `unknown YAML tag ${reprText(tag)}; a type tag is local, e.g. \`!int\``,
    toRange(starts, span.start, span.end),
  );
}

/**
 * Build a scalar's value: under the core tag `core` by that tag, else (untagged or locally
 * tagged) a plain scalar by the table and a quoted or block one as its text.
 *
 * @throws FlowLoaderError when the tag can't build the text.
 */
function scalarValue(
  text: string,
  plain: boolean,
  core: string | undefined,
): ScalarValue {
  if (core !== undefined) return constructScalar(core, text, plain);
  if (!plain) return text;
  const resolved = resolvePlain(text);
  // `<<` merges only as an untagged key, which never reaches here; anywhere else it is text.
  return constructScalar(resolved === MERGE_TAG ? STR_TAG : resolved, text, true);
}

/**
 * Return the source range of each line of a literal block scalar's value, or null when the
 * lines don't align with the text.
 *
 * Each constructed line must end its physical line after spaces only, the non-empty ones at
 * one indentation, and the physical lines after the last constructed one hold only spaces.
 * `source` is the normalized text, whose only line breaks are LF and CRLF.
 */
function literalLineRanges(
  source: string,
  starts: readonly number[],
  node: Scalar.Parsed,
  value: ScalarValue,
): readonly SourceRange[] | null {
  if (node.type !== Scalar.BLOCK_LITERAL || value !== node.source) return null;
  const [header, end] = node.range;
  // The body starts after the header's line break.
  const headerBreak = source.indexOf("\n", header);
  if (headerBreak === -1 || headerBreak >= end) return value === "" ? Object.freeze([]) : null;
  // Each physical line's start and the offset before its line break.
  const physical: [number, number][] = [];
  for (let at = headerBreak + 1; at < end; ) {
    const lineBreak = source.indexOf("\n", at);
    const next = lineBreak === -1 || lineBreak >= end ? end : lineBreak;
    const lineEnd = next > at && source[next - 1] === "\r" ? next - 1 : next;
    physical.push([at, lineEnd]);
    at = next + 1;
  }
  const lines = value.split("\n");
  if (lines.at(-1) === "") lines.pop(); // no phantom line after the last break
  if (lines.length > physical.length) return null;
  const ranges: SourceRange[] = [];
  let indent: number | null = null;
  for (const [i, line] of lines.entries()) {
    const [start, lineEnd] = physical[i]!;
    const contentStart = lineEnd - line.length;
    if (
      contentStart < start ||
      source.slice(contentStart, lineEnd) !== line ||
      !ONLY_SPACES.test(source.slice(start, contentStart))
    ) {
      return null;
    }
    if (line !== "") {
      indent ??= contentStart - start;
      if (contentStart - start !== indent) return null;
    }
    ranges.push(toRange(starts, contentStart, lineEnd));
  }
  const rest = physical.slice(lines.length);
  if (!rest.every(([start, lineEnd]) => ONLY_SPACES.test(source.slice(start, lineEnd)))) {
    return null;
  }
  return Object.freeze(ranges);
}

/** Say whether a YAML error is at a `,`, `[`, `]`, `{` or `}` glued to the tag before it. */
function tagHint(error: YAMLError, source: string): string | null {
  // eemeli ends a tag at a flow indicator even in block context and reports MISSING_CHAR, a
  // code it also uses for an anchor glued to the next token and an unclosed flow collection,
  // so the error must sit on a flow indicator right after a `!` tag.
  if (error.code !== "MISSING_CHAR") return null;
  const at = error.pos[0];
  const lineStart = source.lastIndexOf("\n", at - 1) + 1;
  const glued = GLUED_TAG.exec(source.slice(lineStart, at + 1));
  if (glued === null) return null;
  if (source[at] !== ",") return TAG_HINT;
  const tagStart = lineStart + glued.index + glued[0].indexOf("!") + 1;
  const lineEnd = source.indexOf("\n", at);
  const spelled = mendedTag(source.slice(tagStart, lineEnd < 0 ? source.length : lineEnd));
  if (spelled === null) return TAG_HINT;
  return `hint: a YAML tag ends at \`,\`; separate a type's arguments with \`;\`: write \`!${spelled}\``;
}

/**
 * Return the type a tag cut at a comma meant, spelled with `;`, from the text starting at the
 * tag: through the `)` that closes its first `(`, quotes respected. `null` when that `)` isn't on
 * the line, or the `;` spelling still isn't a tag.
 */
function mendedTag(text: string): string | null {
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote !== null) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "(") {
      depth++;
    } else if (ch === ")" && --depth === 0) {
      const spelled = tagSpelling(text.slice(0, i + 1));
      return TAG_TEXT.test(spelled) ? spelled : null;
    }
  }
  return null;
}

/**
 * Return the offset of the opening quote or bracket of the innermost quoted scalar or flow
 * collection still open at the end of `source`, else of its last character that isn't white
 * space (0 for blank text).
 */
function openAtEnd(source: string): number {
  // The innermost open construct opened last, so it has the largest offset.
  let opener = -1;
  const stack: CST.Token[] = [];
  for (const token of parseTokens(source)) {
    if (token.type === "document" && token.value) stack.push(token.value);
  }
  while (stack.length > 0) {
    const token = stack.pop()!;
    if (token.type === "double-quoted-scalar" || token.type === "single-quoted-scalar") {
      if (!quoteCloses(token.source)) opener = Math.max(opener, token.offset);
    } else if (token.type === "flow-collection" || token.type === "block-map" || token.type === "block-seq") {
      if (token.type === "flow-collection" && !token.end.some((end) => FLOW_ENDS.has(end.type))) {
        opener = Math.max(opener, token.start.offset);
      }
      for (const item of token.items as readonly { key?: CST.Token | null; value?: CST.Token }[]) {
        if (item.key) stack.push(item.key);
        if (item.value) stack.push(item.value);
      }
    }
  }
  return opener >= 0 ? opener : Math.max(source.trimEnd().length - 1, 0);
}

// The tokens that close a flow list and a flow map.
const FLOW_ENDS: ReadonlySet<string> = new Set(["flow-seq-end", "flow-map-end"]);

/** Say whether a quoted scalar's source, from its opening quote, holds its closing quote. */
function quoteCloses(text: string): boolean {
  const quote = text[0];
  for (let i = 1; i < text.length; i++) {
    // `\` escapes the next character in double quotes; `''` is a quote in single quotes.
    if (quote === '"' && text[i] === "\\") i++;
    else if (text[i] === quote && !(quote === "'" && text[i + 1] === "'")) return true;
    else if (quote === "'" && text[i] === "'") i++;
  }
  return false;
}

/** Return the node `written` names: an alias's target, else `written` itself. */
function target(
  aliasTargets: ReadonlyMap<Alias, AnchoredNode>,
  written: ParsedNode,
): AnchoredNode {
  return isAlias(written) ? aliasTargets.get(written)! : written;
}

/** Return a mapping key's text: the value YAML built when text, else the key as written. */
function keyText(key: ScalarDef): string {
  return typeof key.value === "string" ? key.value : key.raw!;
}

/** Return the offsets where lines start in normalized text: 0, and after each LF. */
function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
  return starts;
}

/** Return the 1-based line and 1-based UTF-16 column of `offset`. */
function position(starts: readonly number[], offset: number): [number, number] {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (starts[middle]! <= offset) low = middle;
    else high = middle - 1;
  }
  return [low + 1, offset - starts[low]! + 1];
}

/** Return the range from offset `start` to the exclusive offset `end`. */
function toRange(starts: readonly number[], start: number, end: number): SourceRange {
  const [startLine, startCol] = position(starts, start);
  const [endLine, endCol] = position(starts, end);
  return Object.freeze(new SourceRange(startLine, startCol, endLine, endCol));
}

/** Return the one-character range at `offset`. */
function pointRange(starts: readonly number[], offset: number): SourceRange {
  const [line, column] = position(starts, offset);
  return Object.freeze(new SourceRange(line, column, line, column + 1));
}
