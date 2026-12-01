/**
 * Flow templates: a flow file with `{{name}}` holes, which never loads as a flow.
 *
 * Knows about: compose's source layer and helpers, diagnostics.
 */

import { compareCodeUnits } from "../diagnostics.ts";
import { LoadDiagnostics, type LoadError } from "./helpers/errors.ts";
import type { SourceDocument } from "./source/index.ts";

/** The diagnostic code of a load refused because the flow is a flow template: a hole is still open. */
export const FLOW_TEMPLATE = "compose.flow_template";

/**
 * Return the error for `document`, whose holes no layer filled: it names each open hole once, in
 * code-unit order, located at the first in the document. `label` names the flow (default the
 * document's), and `imported` adds the fix an import needs.
 */
export function templateError(
  document: SourceDocument,
  options: { label?: string; imported?: boolean } = {},
): LoadError {
  const names = [...new Set(document.holes.map((hole) => hole.name))].sort(compareCodeUnits);
  const tail = options.imported === true ? "; import a filling of it" : "";
  return LoadDiagnostics.fromDocument(document).error(
    `${options.label ?? document.label} is a flow template; fill ${names.join(", ")}${tail}`,
    { range: document.holes[0]!.range, code: FLOW_TEMPLATE },
  );
}
