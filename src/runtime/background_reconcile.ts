/**
 * A restart's reconcile of a run's background calls, under the run's lock and before its segment's
 * engine runs: each open call no live owner runs settles with a quiet lost note, and the notes a
 * dead owner owed are sent again, or owed here while a hold stands. Its appends come before the
 * engine's records, and a refused note follows the owner's rule (`refusedNote`).
 *
 * Knows about: diagnostics, memory/base (`Author`), nodes/base (`isActionMessage`),
 * runtime/background, runtime/background_notes (the notes' texts), runtime/background_owed (owed
 * notes and the refusal rule), runtime/engine (`DeliveryOp`), runtime/log (the log's records),
 * runtime/state (`DeliveryRefused`), typesys.
 */

import { reprText } from "../diagnostics.ts";
import type { Author } from "../memory/base.ts";
import { isActionMessage } from "../nodes/base.ts";
import { TypedValue } from "../typesys/values.ts";
import type { BackgroundCall } from "./background.ts";
import { endNote, type NoteLimits, runningNote } from "./background_notes.ts";
import { type NoteCall, type OwedNotes, refusedNote, type Sent, type Told, warnsOf } from "./background_owed.ts";
import type { DeliveryOp } from "./engine.ts";
import { type BackgroundSettledOutcome, BackgroundSettledRecord, PoolCommitRecord, runRecordAt } from "./log.ts";
import { DeliveryRefused } from "./state.ts";

/** A call of the run a reconcile takes up: an open one to pick up, or a settled one whose owed notes it sends. */
export interface LooseCall {
  readonly kind: "pick_up" | "owed";
  readonly call: BackgroundCall;
}

/** What a reconcile reaches the run through, under its lock. */
export interface ReconcilePorts {
  /**
   * Append `op` to the run at once; return its seq, or `null` when it appended nothing.
   *
   * @throws DeliveryRefused when the run refuses it; nothing was appended.
   */
  append(op: DeliveryOp): number | null;
}

/** What a reconcile reaches this process's owner of the run's calls through. */
export interface ReconcileOwner {
  /** The log's real path. */
  readonly key: string;
  /** Take the lease of the dead owner `owner`, whose notes this process is to owe; `false` when another holder has it. */
  borrow(owner: string): boolean;
  /** Who a call's notes are from. */
  by(call: NoteCall): Author;
  /** Tell the host's `onNote` of what became of a call's note. */
  tell(call: NoteCall, told: Told): void;
  readonly notes: OwedNotes;
  /** Whether a host's hold keeps the log's notes. */
  held(): boolean;
  /** The run's recorded limits on notes. */
  limits(): NoteLimits;
  warn(what: string, error: unknown): void;
}

/** The quiet note of `call`, which no process runs any more. */
function lostNote(call: BackgroundCall, limits: NoteLimits): object {
  return runningNote(call, `${call.label} (handle \`${call.handle}\`) is run by no process any more: outcome unknown; check before retrying.`, true, limits);
}

/**
 * Take up the run's calls `loose` (`LogOwner.loose`), in yield order: each open one gets a quiet
 * lost note, and each owed note of the settled ones is sent again. Each tells the host.
 */
export function reconcile(loose: readonly LooseCall[], ports: ReconcilePorts, owner: ReconcileOwner): void {
  for (const { kind, call } of loose) {
    if (kind === "owed") sendOwed(call, ports, owner);
    else settleLost(call, ports, owner);
  }
}

/**
 * Settle the open `call` `lost` with its quiet lost note, keyed `background:<handle>:lost`. While a
 * hold stands it settles `held` instead and the note is owed here, under the dead owner's lease; a
 * note the run can never take (`refusedNote`) settles it `refused`.
 */
function settleLost(call: BackgroundCall, ports: ReconcilePorts, owner: ReconcileOwner): void {
  const event = lostNote(call, owner.limits());
  const sent: Sent = { call, event, kind: "end", quiet: true, outcome: "lost" };
  const settled = (delivered: "held" | "refused") => ports.append({ kind: "background_settled", handle: call.handle, outcome: "lost", delivered, result: null })!;
  const refused = (error: unknown) => {
    if (refusedNote(error, true) !== "refuse") throw error;
    if (warnsOf(error)) owner.warn(`background call ${call.label} (handle ${reprText(call.handle)})'s lost note was refused`, error);
    owner.tell(call, { kind: "refused", quiet: false, seq: settled("refused"), outcome: "lost" });
  };
  if (owner.held()) {
    // Another process that holds the dead owner's lease minds the call.
    if (!owner.borrow(call.owner)) return;
    let seq: number;
    try {
      seq = settled("held");
    } catch (error) {
      return refused(error);
    }
    owner.notes.owe(seq, { ...sent, first: seq });
    return owner.tell(call, { kind: "held", quiet: true, seq, outcome: "lost" });
  }
  let seq: number;
  try {
    const background = { handle: call.handle, lost: true } as const;
    seq = ports.append({ kind: "send", inbox: call.inbox, event, key: `background:${call.handle}:lost`, by: owner.by(call), background })!;
  } catch (error) {
    return refused(error);
  }
  owner.notes.keep(seq, sent);
  owner.tell(call, { kind: "end", quiet: true, seq, outcome: "lost" });
}

/**
 * Send again each note the settled `call` owes, whose owner is gone, in the order owed, read from
 * the log: a send a hold took back, or an end it held, written again with no time, since when it
 * ended is unknown here. While a hold stands they are owed here instead, under the dead owner's
 * lease, and go at its release. A refused one follows `refusedNote`: an end that can never go
 * settles the call `refused`, which drops what it owes; any other is dropped.
 */
function sendOwed(call: BackgroundCall, ports: ReconcilePorts, owner: ReconcileOwner): void {
  // A cancelled call owes nothing, so one that owes ended as an end note or a lost note says.
  const outcome = call.outcome as BackgroundSettledOutcome;
  const held = owner.held();
  if (held && !owner.borrow(call.owner)) return;
  for (const seq of call.owed) {
    const record = runRecordAt(owner.key, seq)?.envelope.record;
    const end = seq === (call.endSent ?? call.settledAt);
    let event: object;
    if (record instanceof PoolCommitRecord && record.value !== null) event = TypedValue.fromWire(record.value).toObject() as object;
    else if (outcome === "lost") event = lostNote(call, owner.limits());
    else {
      const result = record instanceof BackgroundSettledRecord ? (record.result ?? "") : "";
      event = endNote(call, { outcome, text: result, result }, { ...owner.limits(), now: null }).message;
    }
    const sent: Sent = { call, event, kind: end ? "end" : "note", quiet: isActionMessage(event), outcome: end ? outcome : null, first: seq };
    if (held) {
      owner.notes.owe(seq, sent);
      continue;
    }
    let again: number;
    try {
      const background = { handle: call.handle, again: seq };
      again = ports.append({ kind: "send", inbox: call.inbox, event, key: `background:${call.handle}:end:again:${seq}`, by: owner.by(call), background })!;
    } catch (error) {
      if (!(error instanceof DeliveryRefused)) throw error;
      const how = refusedNote(error, end);
      if (how !== "moot" && warnsOf(error)) owner.warn(`background call ${call.label} (handle ${reprText(call.handle)})'s owed note wasn't sent`, error);
      if (how !== "refuse") continue;
      const settled = ports.append({ kind: "background_settled", handle: call.handle, outcome, delivered: "refused", result: null })!;
      return owner.tell(call, { kind: "refused", quiet: false, seq: settled, outcome });
    }
    owner.notes.keep(again, sent);
    owner.tell(call, { kind: sent.kind, quiet: sent.quiet, seq: again, outcome: sent.outcome });
  }
}
