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

/**
 * Load `template` filled with `fills`, as the loader loads a filled flow, its CODE refs against
 * `dir`; an error in pass 2 rejects, as a load's does.
 */
export async function loadFilled(template: string, fills: ReadonlyMap<string, Fill>, dir: string): Promise<ComposedFlow> {
  return loadFlowFile(filled(template, fills), null, null, new LoadCtx(), dir);
}

/** Probe p5 (`plan-review-1/p5_call_directive_hole.ts`): a plain `call(...)` binding whose argument is a text hole. */
export const P5 =
  "id: f\nname: f\ndefs:\n  helper:\n    input:\n      a: !str\n      b: !str ''\n    nodes:\n      v:\n" +
  "        kind: code\n        input:\n          a: ${input.a}\n          b: ${input.b}\n        output: !str\n" +
  "        code: return `a=${inputs.a} b=${inputs.b}`\n    output: ${v.output}\n" +
  "nodes:\n  n:\n    kind: code\n    input:\n      x: call(helper, a={{v}})\n    output: !str\n    code: return inputs.x\n" +
  "output: ${n.output}\n";

/** The refusal of a verbatim fill at `{{v}}` in a plain `call(...)`. */
export const IN_DIRECTIVE =
  "a verbatim fill (from code, --fill or `!include(str)`) is data, and {{v}} sits in an unquoted `call(...)`, whose arguments are flow syntax; give the text as typed instead: in a filling file, from --fill-file, or by `!include`, or quote the text if it isn't a call";

/** The refusal of a host's value at `{{v}}` in a `uses:` entry. */
export const IN_USES =
  "a fill from code or --fill is data, and {{v}} is in a `uses:` entry, which picks the flow or tool module that runs; fill it from a filling file or --fill-file";

/** The refusal of a host's value at `{{v}}` in a `call:` target. */
export const IN_CALL =
  "a fill from code or --fill is data, and {{v}} is in a `call:` target, which picks the def, flow or tool that runs; fill it from a filling file or --fill-file";

/** The refusal of a host's value at `{{v}}` in a `code:` field. */
export const IN_CODE =
  "a fill from code or --fill is data, and {{v}} is in a `code:` field, which runs as code; fill it from a filling file or --fill-file";
