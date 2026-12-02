/**
 * The watch of a run's log by the owner of its background calls in this process: while the owner
 * runs a call and no segment here moves the run, it reads the records another process appended, so
 * a cancel or the run's end made there stops the call here.
 *
 * Knows about: platform (`Scheduler`), runtime/background (`BackgroundState`), runtime/log (the
 * log's reader and lock probe), runtime/run_index (the run scan), tools/background (`BackgroundCancelWhy`).
 */

import { statSync } from "node:fs";

import type { Scheduler } from "../platform.ts";
import type { BackgroundCancelWhy } from "../tools/background.ts";
import type { BackgroundState } from "./background.ts";
import { isRunLogLocked, iterRunRecords, RunLogChangedError, type RunRecord } from "./log.ts";
import { backgroundOf, emptyRunScan, foldRunScan, type RunScan, scanStatus } from "./run_index.ts";

/** What a log's watch reaches its owner through. */
export interface WatchPorts {
  /** The log's real path. */
  readonly key: string;
  /** Where the watch sleeps: the owner's timers. */
  readonly timers: Scheduler;
  /** The segment that last moved the run: the log as the host named it, and how often the watch reads it. */
  segment(): { readonly log: string; readonly watchSeconds: number };
  /** Whether the owner runs a call and this process hasn't detached from the run's calls. */
  watching(): boolean;
  /** Take in `record`, which the watch read, and the run's calls after it. */
  sawRecord(record: RunRecord, background: BackgroundState): void;
  /** Stop the owner's live call `handle`, if it has one, which the run's end cancelled as `why` says. */
  cancel(handle: string, why: BackgroundCancelWhy): void;
  /** Forget the notes the owner owes or may withhold: the run ended, so none can go now. */
  forget(): void;
  /** Warn of `what`, then why. */
  warn(what: string, error: unknown): void;
}

/** The log as a watch that read none of it knows it. */
function freshRead(): { scan: RunScan; end: number; runId: string | null; seq: number | null } {
  return { scan: emptyRunScan(), end: 0, runId: null, seq: null };
}

/** One owner's watch of its run's log. */
export class LogWatch {
  readonly #ports: WatchPorts;
  /** How many segments of this process move the run now; the watch waits while one does. */
  #moving = 0;
  /** Stops the watch's sleep; `null` while no watch runs. */
  #watch: AbortController | null = null;
  /** The log as the watch read it, while a call is live: the scan of its records, and where the next one starts. */
  #read = freshRead();
  /** Whether the watch warned that it can't read the log. */
  #watchWarned = false;
  /** Whether a look is reading the log now: a look a call's abort starts within it does nothing. */
  #looking = false;

  constructor(ports: WatchPorts) {
    this.#ports = ports;
  }

  /**
   * This process's engine moves the run until the returned function is called: it hands the owner
   * the run's records itself, so the watch stops, and starts again once no segment moves the run
   * while a call is live.
   */
  moving(): () => void {
    this.#moving++;
    this.stop();
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.#moving--;
      this.#start();
    };
  }

  /** Watch the log every `watchSeconds`, on the owner's timers, while a call is live and no segment here moves the run. */
  #start(): void {
    if (this.#watch !== null || this.#moving > 0 || !this.#ports.watching()) return;
    const watch = new AbortController();
    this.#watch = watch;
    void (async () => {
      for (;;) {
        try {
          await this.#ports.timers.sleep(this.#ports.segment().watchSeconds * 1000, watch.signal);
        } catch {
          return;
        }
        this.look();
      }
    })();
  }

  /** Stop the watch's sleep. */
  stop(): void {
    this.#watch?.abort();
    this.#watch = null;
  }

  /** Stop, and drop the scan: an owner with no call left watches nothing, and keeps no scan of the log. */
  idle(): void {
    this.stop();
    this.#read = freshRead();
  }

  /**
   * While the watch runs, read the records another process appended to the log since the last
   * look, up to its last complete line (a torn tail is read again next time), and take in each as
   * `sawRecord` does; once they end the run and no process holds the log, so no node it just made
   * ready is missed, stop the calls the run's end cancelled. Never throws: a log the writer cut back
   * is read again from its start, and any other failure is warned of once. A look started within a
   * look, as a cancelled call's abort listener reports progress, does nothing.
   */
  look(): void {
    if (this.#watch === null || this.#looking) return;
    this.#looking = true;
    const read = this.#read;
    const { key } = this.#ports;
    try {
      if (statSync(key).size !== read.end) {
        const after = read.end === 0 ? {} : { afterOffset: read.end, runId: read.runId, afterSeq: read.seq };
        for (const { envelope, end, runId, seq } of iterRunRecords(key, after)) {
          foldRunScan(read.scan, envelope);
          Object.assign(read, { end, runId, seq });
          this.#ports.sawRecord(envelope.record, read.scan.background);
        }
      }
      const status = scanStatus(read.scan);
      if ((status === "succeeded" || status === "failed" || status === "cancelled") && !isRunLogLocked(key)) this.#sawEnd(read.scan);
    } catch (error) {
      if (error instanceof RunLogChangedError) this.#read = freshRead();
      else if (!this.#watchWarned) {
        this.#watchWarned = true;
        this.#ports.warn(`background calls can't watch run log ${this.#ports.segment().log}`, error);
      }
    } finally {
      this.#looking = false;
    }
  }

  /** Stop each live call the run's end, read in `scan`, cancelled; forget the notes, which can't go now. */
  #sawEnd(scan: RunScan): void {
    for (const call of backgroundOf(scan)) if (call.outcome === "cancelled") this.#ports.cancel(call.handle, call.why ?? "run_end");
    this.#ports.forget();
  }
}
