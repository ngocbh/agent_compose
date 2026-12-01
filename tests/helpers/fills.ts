/** Fills and filled flows for the source layer's tests, with no filling on disk. */

import type { ComposedFlow } from "../../src/compose/build/pipeline.ts";
import { LoadCtx, loadFlowFile } from "../../src/compose/loader.ts";
import { parseSourceDocument } from "../../src/compose/parse/file.ts";
import { type Fill, SourceDocument } from "../../src/compose/source/document.ts";

/** Return the fills a filling's `fill:` holds, `lines` being its entries (two spaces in); `verbatim` marks them as a host's. */
export function fillsOf(lines: string, options: { verbatim?: boolean; label?: string } = {}): Map<string, Fill> {
  return SourceDocument.parseFilling(`fill:\n${lines}`, options.label ?? "fill.yaml").fills("fill", { verbatim: options.verbatim });
}

/** Return `template` parsed with `fills` (pass 2), labelled `t.yaml`. */
export function filled(template: string, fills: ReadonlyMap<string, Fill>): SourceDocument {
  return parseSourceDocument(template, "t.yaml", undefined, undefined, fills);
}

/** Load `template` filled with `fills`, as the loader loads a filled flow, its CODE refs against `dir`. */
export function loadFilled(template: string, fills: ReadonlyMap<string, Fill>, dir: string): Promise<ComposedFlow> {
  return loadFlowFile(filled(template, fills), null, null, new LoadCtx(), dir);
}
