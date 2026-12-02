/**
 * The notes a log's owner sent that its agent may not have read yet, and the notes it owes: a hold
 * withholds each unread one by its seq and its call's own `by`, and an end that ends while held is
 * owed; once no hold stands, each owed note goes again.
 *
 * Knows about: memory/base (`Author`), nodes/base (`AdoptedCall`, `CallEnd`), runtime/engine
 * (`DeliveryOp`), runtime/log (`BackgroundSend`, records), runtime/state (`DeliveryRefused`),
 * runtime/waits (`withdrawableEvents`), tools/background (`BackgroundDetached`), diagnostics.
 */

import { reprText } from "../diagnostics.ts";
import type { Author } from "../memory/base.ts";
import type { AdoptedCall, CallEnd } from "../nodes/base.ts";
import { BackgroundDetached } from "../tools/background.ts";
import type { DeliveryOp } from "./engine.ts";
import { type BackgroundSend, InboxWithdrawnRecord, type RunRecord } from "./log.ts";
import { DeliveryRefused } from "./state.ts";
import { type WaitsState, withdrawableEvents } from "./waits.ts";

/** A note an owner sent: whose it is, what it says, and how the host hears of it once it is out. */
export interface Sent {
  readonly call: AdoptedCall;
  readonly event: object;
  readonly kind: "end" | "note";
  readonly quiet: boolean;
  readonly outcome: CallEnd["outcome"] | null;
  /** The seq it was first owed under, which keeps its place among owed notes; absent until owed. */
  readonly first?: number;
}

/** What the host hears of a note (`NoteEvent`'s fields but the log and handle). */
export interface Told {
  readonly kind: "end" | "note" | "held" | "refused" | "taken";
  readonly quiet: boolean;
  readonly seq: number;
  readonly outcome: CallEnd["outcome"] | null;
}

/** What an owner's notes reach the log, the host and the hold through. */
export interface OwedPorts {
  /** Deliver `op`, again while another writer holds the log; return its seq and record. */
  send(op: DeliveryOp): Promise<{ readonly seq: number | null; readonly record: RunRecord | null }>;
  /** The send of `event`, a note of `call`, to its agent's inbox under `key`, for `background`. */
  sendOp(call: AdoptedCall, event: object, key: string, background: BackgroundSend): DeliveryOp;
  /** Who `call`'s notes are from. */
  by(call: AdoptedCall): Author;
  /** Tell the host's `onNote` of what became of `call`'s note. */
  tell(call: AdoptedCall, told: Told): void;
  /** Warn of `what`, then why. */
  warn(what: string, error: unknown): void;
  /** Whether a host's hold keeps the log's notes. */
  held(): boolean;
  /** Called once the owner owes nothing more: its owed notes went, or were forgotten. */
  drained(): void;
}

/** One owner's notes that may be unread, and those it owes. */
export class OwedNotes {
  readonly #ports: OwedPorts;
  /** The notes this owner sent that may be unread, by seq; read ones are dropped as the run is seen. */
  readonly #unread = new Map<number, Sent>();
  /** The notes this owner owes, by the seq they are owed under: withheld by a hold, or an end it held. */
  readonly #owed = new Map<number, Sent>();

  constructor(ports: OwedPorts) {
    this.#ports = ports;
  }

  /** Owe `sent`, an end held at `seq`, the seq of the `background_settled` that settled it. */
  owe(seq: number, sent: Sent): void {
    this.#owed.set(seq, sent);
  }

  /** Whether this owner owes a note. */
  owes(): boolean {
    return this.#owed.size > 0;
  }

  /** Tell the owner once it owes nothing more. */
  #drainedIfEmpty(): void {
    if (this.#owed.size === 0) this.#ports.drained();
  }

  /** Forget the notes `waits` shows no longer withdrawable: read. */
  read(waits: WaitsState): void {
    for (const [seq, { call }] of this.#unread) if (!withdrawableEvents(waits, call.inbox).includes(seq)) this.#unread.delete(seq);
  }

  /**
   * Take in `record`, a withdraw the run took: the notes of this owner's it took are owed when its
   * `by` is a tool's, as a hold's is, and they go again at once unless a hold stands; any other `by`
   * took them for good, which the host hears of as `taken`.
   */
  sawWithdraw(record: InboxWithdrawnRecord): void {
    const owes = record.by?.kind === "tool";
    for (const seq of record.events) {
      const sent = this.#unread.get(seq);
      if (sent === undefined) continue;
      this.#unread.delete(seq);
      if (owes) this.#owed.set(seq, { ...sent, first: sent.first ?? seq });
      else this.#ports.tell(sent.call, { kind: "taken", quiet: sent.quiet, seq, outcome: sent.outcome });
    }
    // After the delivery that told of it has let go of the log.
    if (owes && !this.#ports.held()) void Promise.resolve().then(() => this.sendOwed());
  }

  /** Forget the notes this owner owes or may withhold: the run ended, so none can go again. */
  forget(): void {
    this.#unread.clear();
    this.#owed.clear();
    this.#ports.drained();
  }

  /** Forget the notes of call `handle` this owner owes or may withhold: a cancel, after which none follows. */
  forgetCall(handle: string): void {
    for (const notes of [this.#owed, this.#unread]) {
      for (const [seq, sent] of notes) if (sent.call.handle === handle) notes.delete(seq);
    }
    this.#drainedIfEmpty();
  }

  /** Keep `sent`, which landed at `seq`, as maybe unread: withheld at once while notes are held, else told to the host. */
  async landed(seq: number, sent: Sent): Promise<void> {
    this.#unread.set(seq, sent);
    if (this.#ports.held()) await this.withhold();
    else this.#ports.tell(sent.call, { kind: sent.kind, quiet: sent.quiet, seq, outcome: sent.outcome });
  }

  /**
   * Withdraw each note of this owner's that may be unread, by its seq and its call's own `by`; the
   * notes the withdraw takes are owed, and the others were read. A refusal is warned of, unless the
   * run ended, which forgets them. If no hold stands once the withdraws land, the owed notes go
   * again.
   */
  async withhold(): Promise<void> {
    const groups = new Map<string, [number, Sent][]>();
    for (const [seq, sent] of this.#unread) {
      const { inbox, tool, node } = sent.call;
      const key = JSON.stringify([inbox, tool, node]);
      groups.set(key, [...(groups.get(key) ?? []), [seq, sent]]);
    }
    for (const group of groups.values()) {
      const { call } = group[0]![1];
      for (const [seq] of group) this.#unread.delete(seq);
      let taken: readonly number[];
      try {
        const { record } = await this.#ports.send({ kind: "withdraw", inbox: call.inbox, events: group.map(([seq]) => seq), by: this.#ports.by(call) });
        taken = record instanceof InboxWithdrawnRecord ? record.events : [];
      } catch (error) {
        if (error instanceof DeliveryRefused && error.reason === "ended") return this.forget();
        if (error instanceof BackgroundDetached) return;
        this.#ports.warn(`background call ${call.label}'s notes weren't withheld`, error);
        continue;
      }
      for (const [seq, sent] of group) if (taken.includes(seq)) this.#owed.set(seq, { ...sent, first: sent.first ?? seq });
    }
    // The last hold may have been released while the withdraws were sent.
    if (!this.#ports.held()) await this.sendOwed();
  }

  /**
   * Send each owed note again, in the order they were first owed, until notes are held again: keyed
   * `background:<handle>:end:again:<seq>`, `seq` the one it is owed under now, saying what it said.
   * One the run refuses is dropped, warned of unless the inbox closed or the note went already;
   * once the run ended, the rest are forgotten. The owner hears once it owes nothing more, after
   * the last send landed.
   */
  async sendOwed(): Promise<void> {
    try {
      await this.#sendOwed();
    } finally {
      this.#drainedIfEmpty();
    }
  }

  /** `sendOwed`'s sends. */
  async #sendOwed(): Promise<void> {
    for (const [seq, sent] of [...this.#owed].sort(([, a], [, b]) => a.first! - b.first!)) {
      if (this.#ports.held()) return;
      // Another release may have sent it meanwhile.
      if (!this.#owed.delete(seq)) continue;
      const { call } = sent;
      let again: number;
      try {
        again = (await this.#ports.send(this.#ports.sendOp(call, sent.event, `background:${call.handle}:end:again:${seq}`, { handle: call.handle, again: seq }))).seq!;
      } catch (error) {
        if (error instanceof DeliveryRefused && error.reason === "ended") return this.forget();
        const dropped = isMoot(error) || (error instanceof DeliveryRefused && error.reason === "inbox_closed");
        if (!dropped) this.#ports.warn(`background call ${call.label} (handle ${reprText(call.handle)})'s owed note wasn't sent`, error);
        continue;
      }
      await this.landed(again, sent);
    }
  }
}

/**
 * Whether no one waits for a delivery that failed with `error`: the run refused it because it ended
 * or the call settled, or this process detached from the run's calls.
 */
export function isMoot(error: unknown): boolean {
  if (error instanceof BackgroundDetached) return true;
  return error instanceof DeliveryRefused && (error.reason === "ended" || error.reason === "settled");
}
