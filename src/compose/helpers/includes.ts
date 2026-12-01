/**
 * The files a load reads beside a flow's own: the record it keeps of each, and the reading of the
 * file an `!include` path names, shared by flows and fillings.
 *
 * Knows about: compose's source layer and helpers.
 */

import { includeExample, type IncludeSite, includeTag } from "../source/index.ts";
import type { LoadError } from "./errors.ts";
import { includeFile } from "./tags.ts";

/**
 * A file a load read from disk, a flow or a file one includes: its text, and the path each `uses:`,
 * `!include` and `template:` path in it resolved to.
 */
export interface ReadFile {
  readonly text: string;
  /**
   * Each `uses:` ref written in the file (`usesRef`), each `!include` path as `include:<path>`, and
   * a filling's `template:` ref as `template:<ref>`, mapped to the real path it resolved to.
   */
  readonly refs: Map<string, string>;
}

/**
 * Reads the file an `!include` path names; `fail` makes the error, at the value, for one it can't,
 * and `file` is how its messages name the file (`includeFile`).
 */
export type IncludeReader = (path: string, fail: (message: string) => LoadError, file: string) => Promise<string>;

/**
 * Return the text of the file the `!include` at `site` names, through `read`; `fail` makes each
 * error at the value.
 *
 * @throws LoadError for an empty path, a path holding a NUL, or a file `read` refuses.
 */
export async function readIncluded(
  site: IncludeSite,
  read: IncludeReader,
  fail: (message: string) => LoadError,
): Promise<string> {
  const { path, type } = site;
  const file = includeFile(path, type);
  if (path === "") throw fail(`${includeTag(type)} needs a file path, e.g. ${includeExample(type)}`);
  // No file system takes it; Node and Bun throw a TypeError naming the absolute path.
  if (path.includes("\0")) throw fail(`${file} holds a NUL character; write the path without it`);
  return read(path, fail, file);
}
