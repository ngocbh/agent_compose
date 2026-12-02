/**
 * The lease an owner of a run's background calls holds while it runs them: a lock file beside the
 * run's log, one per taking of an owner id, which only that owner's process locks.
 *
 * Knows about: platform (`lockFile`, `isLocked`).
 */

import { readdirSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { isLocked, lockFile } from "../platform.ts";

/** An owner's lease, held while it runs calls of a run; `release` gives it up. */
export interface Lease {
  release(): void;
}

/**
 * The lease of owner `owner` of the run whose log's real path is `key`: a lock file beside the log,
 * which only that owner's process locks, so a process sees from it alone whether the owner lives.
 */
export function leasePath(key: string, owner: string): string {
  return `${key}.bg-${owner}.lock`;
}

/**
 * Take the lock file at `path` (`lockFile`), made if missing; its release removes the file, then
 * lets go of the lock, so a clean exit leaves none behind.
 *
 * @throws FileLockError when another holder has it, and `lockFile`'s other errors.
 */
export function fileLease(path: string): Lease {
  const lock = lockFile(path);
  return {
    release: () => {
      try {
        rmSync(path, { force: true });
      } finally {
        lock.release();
      }
    },
  };
}

/**
 * Remove the lease files beside the log at `key` (its real path) whose owner `keep` doesn't name
 * and whose lock no process holds: a process that died left them. Only a process that holds the
 * run's lock takes a lease of it, so none is being taken meanwhile. A file that can't be probed or
 * removed stays, for a later reconcile.
 */
export function freeLeases(key: string, keep: (owner: string) => boolean): void {
  const [dir, prefix, suffix] = [dirname(key), `${basename(key)}.bg-`, ".lock"];
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const owner = name.startsWith(prefix) && name.endsWith(suffix) ? name.slice(prefix.length, -suffix.length) : "";
    // An owner id is of the id alphabet, so another log's lease (`<log>.bg-x.bg-<id>.lock`) never matches.
    if (!/^[A-Za-z0-9_-]+$/.test(owner) || keep(owner)) continue;
    try {
      if (!isLocked(join(dir, name))) rmSync(join(dir, name), { force: true });
    } catch {
      // Left for a later reconcile.
    }
  }
}
