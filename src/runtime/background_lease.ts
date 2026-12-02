/**
 * The lease an owner of a run's background calls holds while it runs them: a lock file beside the
 * run's log, one per taking of an owner id, which only that owner's process locks.
 *
 * Knows about: platform (`lockFile`).
 */

import { rmSync } from "node:fs";

import { lockFile } from "../platform.ts";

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
