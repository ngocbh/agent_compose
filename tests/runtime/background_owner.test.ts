/**
 * A process's owner of background calls: it adopts a call that moved, and sends its end once as a
 * keyed note signed by the call's label.
 */

import { expect, test } from "bun:test";

import type { Message } from "../../src/llm/messages.ts";
import type { AdoptedCall, CallEnd } from "../../src/nodes/base.ts";
import { virtualScheduler } from "../../src/platform.ts";
import {
  type BackgroundDeliver,
  BackgroundOwners,
  type BackgroundOwnersOptions,
  type OwnerSegment,
} from "../../src/runtime/background_owner.ts";
import type { DeliveryOp } from "../../src/runtime/engine.ts";

/** A call's handle. */
const H = "r/chat/1/0";
/** Two logs, by their real paths. */
const LOG = "/runs/r.jsonl";
const OTHER_LOG = "/runs/q.jsonl";
/** The run's recorded limits that cut a note. */
const LIMITS = { noteChars: 16_000, maxEventBytes: 1024 * 1024 };
/** What the segment that moved run `r` gives its owner. */
const SEGMENT: OwnerSegment = { runId: "r", delivery: {}, scheduler: virtualScheduler(0), limits: LIMITS };
/** A plain end. */
const END: CallEnd = { outcome: "done", text: "exit 0", result: "exit 0" };

/** The call `build 1` of `chat`, which ends when `ended` settles. */
function buildCall(ended: Promise<CallEnd>, startedAt = 0): AdoptedCall {
  return { handle: H, inbox: "m", tool: "build", label: "build 1", node: "chat", startedAt, ended, abort: () => {} };
}

/**
 * A `BackgroundOwners` whose `deliver` records each op and lands it, unless `options` gives
 * another, with owner ids `o1`, `o2`, … and a virtual scheduler as its timers.
 */
function owners(options: Partial<BackgroundOwnersOptions> = {}) {
  const sent: DeliveryOp[] = [];
  let ids = 0;
  const deliver: BackgroundDeliver = async (_log, op) => {
    sent.push(op);
    return { seq: 20 + sent.length };
  };
  const made = new BackgroundOwners({ deliver, newOwnerId: () => `o${++ids}`, timers: virtualScheduler(0), ...options });
  return { owners: made, sent };
}

test("an adopted call's end is sent once, keyed and signed by its label", async () => {
  const { owners: background, sent } = owners();
  const log = background.forLog(LOG, SEGMENT);
  expect([log.owner(), log.owner()]).toEqual(["o1", "o1"]);
  expect(background.forLog(OTHER_LOG, SEGMENT).owner()).toBe("o2");
  expect(background.forLog(LOG, SEGMENT)).toBe(log);
  const ended = Promise.withResolvers<CallEnd>();
  log.adopt(buildCall(ended.promise));
  expect(log.live().map((call) => call.handle)).toEqual([H]);
  ended.resolve(END);
  await log.settledAll();
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({
    kind: "send",
    inbox: "m",
    key: `background:${H}:end`,
    background: { handle: H, outcome: "done", result: "exit 0" },
  });
  expect(sent[0]!.by).toEqual({ kind: "tool", name: "build", run: "r", node: "chat" });
  expect((sent[0] as { event: Message }).event).toMatchObject({ role: "user", author: "build 1" });
  expect(log.live()).toEqual([]);
});

test("the owner sends with the delivery options of the segment that last moved the run", async () => {
  const seen: unknown[] = [];
  const { owners: background } = owners({
    deliver: async (_log, _op, options) => {
      seen.push(options);
      return { seq: 1 };
    },
  });
  const log = background.forLog(LOG, SEGMENT);
  const ended = Promise.withResolvers<CallEnd>();
  log.adopt(buildCall(ended.promise));
  background.forLog(LOG, { ...SEGMENT, delivery: { second: true } });
  ended.resolve(END);
  await log.settledAll();
  expect(seen).toEqual([{ second: true }]);
});
