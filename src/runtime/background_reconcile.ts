/**
 * A restart's reconcile of a run's background calls, under the run's lock and before its segment's
 * engine runs: each open call no live owner runs is re-attached when its tool is resumable and the
 * host's gate lets it run again, and otherwise settles with a note; the notes a dead owner owed are
 * sent again, or owed here while a hold stands. Its appends come before the engine's records, and a
 * refused note follows the owner's rule (`refusedNote`).
 *
 * Knows about: diagnostics, memory/base (`Author`), nodes/base (`AdoptedCall`, `isActionMessage`),
 * runtime/background, runtime/background_notes (the notes' texts), runtime/background_owed (owed
 * notes and the refusal rule), runtime/engine (`DeliveryOp`), runtime/log (the log's records),
 * runtime/state (`DeliveryRefused`), typesys.
 */

import { reprText } from "../diagnostics.ts";
import type { Author } from "../memory/base.ts";
import { type AdoptedCall, isActionMessage } from "../nodes/base.ts";
import { TypedValue } from "../typesys/values.ts";
import type { BackgroundCall } from "./background.ts";
import { endNote, type NoteLimits, runningNote } from "./background_notes.ts";
import { type NoteCall, type OwedNotes, refusedNote, type Sent, type Told, warnsOf } from "./background_owed.ts";
import type { DeliveryOp } from "./engine.ts";
import { type BackgroundSend, type BackgroundSettledOutcome, BackgroundSettledRecord, PoolCommitRecord, runRecordAt } from "./log.ts";
import { DeliveryRefused } from "./state.ts";

/** A call of the run a reconcile takes up: an open one to pick up, or a settled one whose owed notes it sends. */
export interface LooseCall {
  readonly kind: "pick_up" | "owed";
  readonly call: BackgroundCall;
}

/** How a reconcile picks up an open call no live owner runs. */
export type PickUp =
  /** Re-attach it: `run` invokes its tool again, once the re-attach is recorded, and gives the call to adopt. */
  | { readonly run: () => AdoptedCall }
  /** The host's gate refused its re-attach, saying why. */
  | { readonly refused: string }
  /** It can't go on: its tool isn't resumable or wasn't given, or (`held`) the gate held its re-attach, which can't wait. */
  | { readonly lost: true; readonly held: boolean };

/** What a reconcile reaches the run through, under its lock. */
export interface ReconcilePorts {
  /**
   * Append `op` to the run at once; return its seq, or `null` when it appended nothing.
   *
   * @throws DeliveryRefused when the run refuses it; nothing was appended.
   */
  append(op: DeliveryOp): number | null;
  /** How the open call `call`, which no live owner runs, is picked up. */
  pickUp(call: BackgroundCall): Promise<PickUp>;
}

/** What a reconcile reaches this process's owner of the run's calls through. */
export interface ReconcileOwner {
  /** The log's real path. */
  readonly key: string;
  /** Take the lease of the dead owner `owner`, whose notes this process is to owe; `false` when another holder has it. */
  borrow(owner: string): boolean;
  /** This process's owner id in the run, taking its lease. */
  owner(): string;
  /** Whether this process detached from the run's calls (`disposeBackground`). */
  detached(): boolean;
  /** Take on `call`, re-attached, its notes numbered on from `notes`. */
  adopt(call: AdoptedCall, notes: number): void;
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
 * Take up the run's calls `loose` (`LogOwner.loose`), in yield order: pick up each open one, as
 * `ports.pickUp` says, and send each owed note of the settled ones again. Each tells the host.
 *
 * An open call's owed notes go first. A call re-attached is recorded first (`background_attached`,
 * the attempt after the one that moved), then invoked and adopted here, its notes numbered on from
 * the ones it sent. A refused re-attach settles the call `failed` with a loud end note quoting the
 * refusal; a lost call, or one whose re-attach the gate held, gets a quiet lost note. A refusal or
 * a hold is told with `reattach: true`. A call this process detached from while it was asked about
 * is left open, for a later reconcile.
 */
export async function reconcile(loose: readonly LooseCall[], ports: ReconcilePorts, owner: ReconcileOwner): Promise<void> {
  for (const { kind, call } of loose) {
    if (call.owed.length > 0) sendOwed(call, ports, owner);
    if (kind === "owed") continue;
    const how = await ports.pickUp(call);
    if (owner.detached()) continue;
    if ("run" in how) {
      ports.append({ kind: "background_attached", handle: call.handle, owner: owner.owner(), attempt: call.attempt + 1 });
      owner.adopt(how.run(), call.notes);
    } else if ("refused" in how) {
      const said = /[.!?]$/.test(how.refused) ? how.refused : `${how.refused}.`;
      const text = `The host refused to resume it after a restart: ${said} How its first run ended is unknown; check before retrying.`;
      const note = endNote(call, { outcome: "failed", text, result: text }, { ...owner.limits(), now: null });
      const background = { handle: call.handle, outcome: "failed", result: note.result } as const;
      settleWith(call, { outcome: "failed", result: note.result }, [note.message, "end", background], "refused", ports, owner);
    } else {
      const background = { handle: call.handle, lost: true } as const;
      settleWith(call, { outcome: "lost", result: null }, [lostNote(call, owner.limits()), "lost", background], how.held ? "held" : null, ports, owner);
    }
  }
}

/**
 * Settle the open `call`, which ended as `end`, with its note `[event, suffix, background]`, keyed
 * `background:<handle>:<suffix>`, and tell the host: as `gate` says when the gate refused or held
 * its re-attach, else as the note's end. While a hold stands it settles `held` instead and the note
 * is owed here, under the dead owner's lease; a note the run can never take (`refusedNote`) settles
 * it `refused`.
 */
function settleWith(
  call: BackgroundCall,
  end: { readonly outcome: BackgroundSettledOutcome; readonly result: string | null },
  [event, suffix, background]: readonly [object, string, BackgroundSend],
  gate: "refused" | "held" | null,
  ports: ReconcilePorts,
  owner: ReconcileOwner,
): void {
  const quiet = end.outcome === "lost";
  const told = (kind: Told["kind"], seq: number, loud = false) =>
    owner.tell(call, { kind: gate ?? kind, quiet: quiet && !loud, seq, outcome: end.outcome, ...(gate === null ? {} : { reattach: true as const }) });
  const sent: Sent = { call, event, kind: "end", quiet, outcome: end.outcome };
  const settled = (delivered: "held" | "refused") => ports.append({ kind: "background_settled", handle: call.handle, delivered, ...end })!;
  const refused = (error: unknown) => {
    if (refusedNote(error, true) !== "refuse") throw error;
    if (warnsOf(error)) owner.warn(`background call ${call.label} (handle ${reprText(call.handle)})'s note was refused`, error);
    told("refused", settled("refused"), true);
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
    return told("held", seq);
  }
  let seq: number;
  try {
    seq = ports.append({ kind: "send", inbox: call.inbox, event, key: `background:${call.handle}:${suffix}`, by: owner.by(call), background })!;
  } catch (error) {
    return refused(error);
  }
  owner.notes.keep(seq, sent);
  told("end", seq);
}

/**
 * Send again each note `call` owes (a settled call, or an open one before its pick-up), whose owner
 * is gone, in the order owed, read from the log: a send a hold took back, or an end it held,
 * written again with no time, since when it ended is unknown here. While a hold stands they are
 * owed here instead, under the dead owner's lease, and go at its release. A refused one follows
 * `refusedNote`: an end that can never go settles the call `refused`, which drops what it owes; any
 * other is dropped.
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
