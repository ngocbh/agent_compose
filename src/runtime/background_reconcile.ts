/**
 * A restart's reconcile of a run's background calls, under the run's lock and before its segment's
 * engine runs: each open call no live owner runs settles with a quiet lost note, and the notes a
 * dead owner owed are sent again, or owed here while a hold stands. Its appends come before the
 * engine's records.
 *
 * Knows about: memory/base (`Author`), nodes/base (`isActionMessage`),
 * runtime/background, runtime/background_notes (the notes' texts), runtime/background_owed (owed
 * notes), runtime/engine (`DeliveryOp`), runtime/log (the log's records), runtime/state
 * (`DeliveryRefused`), typesys.
 */

import type { Author } from "../memory/base.ts";
import { isActionMessage } from "../nodes/base.ts";
import { reprText } from "../diagnostics.ts";
import { TypedValue } from "../typesys/values.ts";
import type { BackgroundCall } from "./background.ts";
import { endNote, type NoteLimits, runningNote } from "./background_notes.ts";
import type { NoteCall, OwedNotes, Sent, Told } from "./background_owed.ts";
import type { DeliveryOp } from "./engine.ts";
import { type BackgroundSend, type BackgroundSettledOutcome, BackgroundSettledRecord, PoolCommitRecord, runRecordAt } from "./log.ts";
import { DeliveryRefused } from "./state.ts";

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
  /** Who a call's notes are from. */
  by(call: NoteCall): Author;
  /** Tell the host's `onNote` of what became of a call's note. */
  tell(call: NoteCall, told: Told): void;
  readonly notes: OwedNotes;
  /** Whether a host's hold keeps the log's notes. */
  held(): boolean;
  /** The run's recorded limits on notes, and its clock's time now. */
  limits(): NoteLimits & { readonly now: number };
  warn(what: string, error: unknown): void;
}

/** The quiet note of `call`, which no process runs any more. */
function lostNote(call: BackgroundCall, limits: NoteLimits): object {
  return runningNote(call, `${call.label} (handle \`${call.handle}\`) was cut off when its process ended: outcome unknown; check before retrying.`, true, limits);
}

/**
 * Take up the run's calls `loose` (`LogOwner.loose`), in yield order: each open one gets a quiet
 * lost note, and each owed note of the settled ones is sent again. Each tells the host. While a
 * hold stands, a lost call settles `held` and its note is owed here, as the owed notes are.
 */
export function reconcile(
  loose: readonly { readonly kind: "pick_up" | "owed"; readonly call: BackgroundCall }[],
  ports: ReconcilePorts,
  owner: ReconcileOwner,
): void {
  for (const { kind, call } of loose) {
    if (kind === "owed") sendOwed(call, ports, owner);
    else settle(call, { outcome: "lost", result: null }, [lostNote(call, owner.limits()), "lost", { handle: call.handle, lost: true }], ports, owner);
  }
}

/**
 * Settle `call`, which ended as `end`, with its note `[event, suffix, background]`, keyed
 * `background:<handle>:<suffix>`, and tell the host. While a hold stands it settles `held` and owes
 * the note; a note the run refuses (the inbox closed, or a host took its key) settles it
 * `refused`, warned of unless the inbox closed.
 */
function settle(
  call: BackgroundCall,
  end: { readonly outcome: BackgroundSettledOutcome; readonly result: string | null },
  [event, suffix, background]: readonly [object, string, BackgroundSend],
  ports: ReconcilePorts,
  owner: ReconcileOwner,
): void {
  const quiet = end.outcome === "lost";
  const told = (kind: Told["kind"], seq: number) => owner.tell(call, { kind, quiet, seq, outcome: end.outcome });
  const sent: Sent = { call, event, kind: "end", quiet, outcome: end.outcome };
  const settled = (delivered: "held" | "refused") => ports.append({ kind: "background_settled", handle: call.handle, delivered, ...end })!;
  if (owner.held()) {
    const seq = settled("held");
    owner.notes.owe(seq, { ...sent, first: seq });
    return told("held", seq);
  }
  let seq: number;
  try {
    seq = ports.append({ kind: "send", inbox: call.inbox, event, key: `background:${call.handle}:${suffix}`, by: owner.by(call), background })!;
  } catch (error) {
    if (!(error instanceof DeliveryRefused)) throw error;
    if (error.reason !== "inbox_closed") owner.warn(`background call ${call.label}'s note was refused (${error.reason}), so it settles refused`, error);
    return told("refused", settled("refused"));
  }
  owner.notes.keep(seq, sent);
  told("end", seq);
}

/**
 * Send again each note the settled `call` owes, whose owner is gone, in the order owed, read from
 * the log: a send a hold took back, or an end it held, whose note is written now. While a hold
 * stands they are owed here instead, and go at its release. One the run refuses (the inbox closed,
 * or a host took its key) can never go: the call settles `refused`, which drops what it owes.
 */
function sendOwed(call: BackgroundCall, ports: ReconcilePorts, owner: ReconcileOwner): void {
  // A cancelled call owes nothing, so one that owes ended as an end note or a lost note says.
  const outcome = call.outcome as BackgroundSettledOutcome;
  for (const seq of call.owed) {
    const record = runRecordAt(owner.key, seq)?.envelope.record;
    const end = seq === (call.endSent ?? call.settledAt);
    let event: object;
    if (record instanceof PoolCommitRecord && record.value !== null) event = TypedValue.fromWire(record.value).toObject() as object;
    else if (outcome === "lost") event = lostNote(call, owner.limits());
    else {
      const result = record instanceof BackgroundSettledRecord ? (record.result ?? "") : "";
      event = endNote(call, { outcome, text: result, result }, owner.limits()).message;
    }
    const sent: Sent = { call, event, kind: end ? "end" : "note", quiet: isActionMessage(event), outcome: end ? outcome : null, first: seq };
    if (owner.held()) {
      owner.notes.owe(seq, sent);
      continue;
    }
    let again: number;
    try {
      const background = { handle: call.handle, again: seq };
      again = ports.append({ kind: "send", inbox: call.inbox, event, key: `background:${call.handle}:end:again:${seq}`, by: owner.by(call), background })!;
    } catch (error) {
      if (!(error instanceof DeliveryRefused)) throw error;
      if (error.reason !== "inbox_closed") owner.warn(`background call ${call.label} (handle ${reprText(call.handle)})'s owed note was refused`, error);
      const settled = ports.append({ kind: "background_settled", handle: call.handle, outcome, delivered: "refused", result: null })!;
      return owner.tell(call, { kind: "refused", quiet: false, seq: settled, outcome });
    }
    owner.notes.keep(again, sent);
    owner.tell(call, { kind: sent.kind, quiet: sent.quiet, seq: again, outcome: sent.outcome });
  }
}
