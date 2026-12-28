import { expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import {
  beginSessionControllerSourceInjection,
  bindSessionControllerSource,
  captureSessionControllerSourceSettlement as settleSource,
  holdSessionControllerSourceWithdrawal,
  reserveSessionControllerSource,
  submitSessionControllerInput,
} from "../../../sessions/session-controller.mailbox.js";
import { enqueueFollowupRun } from "./enqueue.js";
import { observe, queueFixture } from "./lifecycle.test-support.js";
import { getExistingFollowupQueue } from "./state.js";
import type { FollowupRun } from "./types.js";

const queue = queueFixture("steer");
const source = (prompt: string, messageId = prompt) => queue.source(prompt, messageId);
function recordDelivery(count: number, active?: FollowupRun) {
  const delivered: string[] = [];
  const done = createDeferred();
  const activeGate = queue.gate();
  queue.runFollowup = async (run) => {
    delivered.push(run.prompt);
    if (run === active) {
      await activeGate.wait();
    }
    if (delivered.length === count) {
      done.resolve();
    }
  };
  return { delivered, drained: done.promise, gate: activeGate };
}
it.each([true, false])(
  "retains the canonical receipt after acceptance=%s until outcome",
  async (accepted) => {
    const first = source("first");
    const onAbandoned = vi.fn();
    const lifecycle = { onAdopted: async () => {}, onSettled: vi.fn(), onAbandoned };
    first.turnAdoptionLifecycle = lifecycle;
    const reservation = await queue.admit(first);
    const input = first.controllerInput!;
    const receipt = input.injection;
    const { called: receiptSettled } = observe(receipt!.settled);
    const next = reserveSessionControllerSource(queue.key, {
      target: input.mailbox.owner.target,
      policy: queue.settings,
    });
    const nextInjection = beginSessionControllerSourceInjection(next);
    const { called: admittedNext, promise: nextAdmission } = observe(nextInjection.admit());
    reservation.accepted(accepted);
    reservation.accepted(false);
    await Promise.resolve();
    await Promise.resolve();
    expect(input.injection).toBe(receipt);
    expect(receiptSettled).not.toHaveBeenCalled();
    expect(admittedNext).not.toHaveBeenCalled();
    expect(lifecycle.onSettled).not.toHaveBeenCalled();
    reservation.consume("consumed");
    await expect(nextAdmission).resolves.toBe(true);
    await settleSource(input);
    expect(receiptSettled).toHaveBeenCalledWith(true);
    expect(onAbandoned).not.toHaveBeenCalled();
    expect(lifecycle.onSettled).toHaveBeenCalledOnce();
    const nextReceipt = next.injection;
    reservation.fallback();
    reservation.consume();
    expect(next.injection).toBe(nextReceipt);
    nextInjection.finish(true);
    await settleSource(next);
    expect(queue.enqueue(first, true, "none")).toBe(false);
  },
);

it("queues a withdrawal-held steer on the same early source without injecting it", async () => {
  const run = source("early source", "early");
  const retry = source("front retry");
  const { delivered, drained } = recordDelivery(2);
  const input = reserveSessionControllerSource(queue.key, {
    policy: queue.settings,
    protocolRunId: " exact ",
  });
  bindSessionControllerSource(input, run);
  const hold = holdSessionControllerSourceWithdrawal(input);
  expect(queue.reserve(run)).toBeUndefined();
  expect(input.injection).toBeUndefined();
  expect(input.injectionOrder.resolved).toBe(true);
  expect(delivered).toEqual([]);
  expect(
    enqueueFollowupRun(queue.key, retry, queue.settings, "none", queue.runFollowup, true, {
      position: "front",
    }),
  ).toBe(true);
  hold.release();
  await drained;
  expect(delivered).toEqual([retry.prompt, run.prompt]);
  expect(run.controllerInput).toBe(input);
  expect(input.protocolRunId).toBe(" exact ");
  await settleSource(input);
});

it.each([
  { removal: "refused", runs: ["older", "newer"] },
  { removal: "accepted", runs: ["older"] },
])(
  "keeps the waiting message when removal of a newer one is $removal",
  async ({ removal, runs }) => {
    const older = source("older");
    const newer = source("newer");
    const { delivered, drained } = recordDelivery(runs.length);
    const settings = {
      ...queue.settings,
      mode: "followup" as const,
      cap: 1,
      dropPolicy: "old" as const,
    };
    const add = (run: FollowupRun, wake: boolean) =>
      enqueueFollowupRun(queue.key, run, settings, "none", queue.runFollowup, wake);
    expect(add(older, false)).toBe(true);
    const input = reserveSessionControllerSource(queue.key, {
      target: older.controllerInput!.mailbox.owner.target,
      policy: settings,
    });
    bindSessionControllerSource(input, newer);
    const hold = holdSessionControllerSourceWithdrawal(input);
    expect(add(newer, true)).toBe(true);
    if (removal === "accepted") {
      hold.commit(new Error("removed"));
    } else {
      hold.release();
    }
    await drained;
    await settleSource(older.controllerInput!);
    await settleSource(input);
    expect(delivered).toEqual(runs);
  },
);

it.each([
  { dropPolicy: "old", outcome: ["older queue-cap-old", "newer ran"] },
  { dropPolicy: "new", outcome: ["newer queue-cap-new", "older ran"] },
] as const)("keeps the $dropPolicy queue limit without Stop", async ({ dropPolicy, outcome }) => {
  const outcomes: string[] = [];
  queue.runFollowup = async (run) => {
    outcomes.push(`${run.prompt} ran`);
  };
  const settings = { ...queue.settings, mode: "followup" as const, cap: 1, dropPolicy };
  const [older, newer] = ["older", "newer"].map((name) => {
    const run = source(name);
    run.onQueueDisposition = (reason) => void outcomes.push(`${name} ${reason}`);
    return run;
  }) as [FollowupRun, FollowupRun];
  const add = (run: FollowupRun, wake: boolean) =>
    enqueueFollowupRun(queue.key, run, settings, "none", queue.runFollowup, wake);
  expect(add(older, false)).toBe(true);
  const { mailbox } = older.controllerInput!;
  expect(add(newer, false)).toBe(dropPolicy === "old");
  mailbox.dispatchEnabled = true;
  mailbox.wake();
  await vi.waitFor(() => expect(outcomes).toHaveLength(2));
  await settleSource((dropPolicy === "old" ? newer : older).controllerInput!);
  expect(outcomes).toEqual(outcome);
});

it.each(
  (["goalContinuation", "planFollowup"] as const).flatMap((kind) => [
    { kind, removal: "accepted", runs: ["follow-up"] },
    { kind, removal: "refused", runs: ["follow-up", "message"] },
  ]),
)(
  "keeps a waiting $kind while Stop removes a newer message: $removal",
  async ({ kind, removal, runs }) => {
    const followup = source("follow-up");
    Object.assign(followup, { [kind]: { id: "waiting" } });
    const message = source("message");
    const { delivered, drained } = recordDelivery(runs.length);
    const settings = { ...queue.settings, mode: "followup" as const };
    const add = (run: FollowupRun, wake: boolean) =>
      enqueueFollowupRun(queue.key, run, settings, "none", queue.runFollowup, wake);
    expect(add(followup, false)).toBe(true);
    const input = reserveSessionControllerSource(queue.key, {
      target: followup.controllerInput!.mailbox.owner.target,
      policy: settings,
    });
    bindSessionControllerSource(input, message);
    const hold = holdSessionControllerSourceWithdrawal(input);
    expect(add(message, false)).toBe(true);
    if (removal === "accepted") {
      hold.commit(new Error("removed"));
    } else {
      hold.release();
    }
    const { mailbox } = followup.controllerInput!;
    mailbox.dispatchEnabled = true;
    mailbox.wake();
    await drained;
    await settleSource(followup.controllerInput!);
    await settleSource(input);
    expect(delivered.toSorted()).toEqual(runs);
  },
);

it.each(
  (
    [
      { dropPolicy: "new", older: [], survivors: [] },
      { dropPolicy: "old", older: ["first", "second"], survivors: ["second"] },
      { dropPolicy: "summarize", older: ["first", "second"], survivors: ["first", "second"] },
    ] as const
  ).flatMap(({ dropPolicy, older, survivors }) =>
    (["accepted", "refused"] as const).map((removal) => ({
      dropPolicy,
      older,
      survivors,
      removal,
    })),
  ),
)(
  "keeps a $dropPolicy queue limit free of a message Stop is removing: $removal",
  async ({ dropPolicy, older, survivors, removal }) => {
    const runs = [...survivors, ...(removal === "refused" ? ["message"] : []), "later"];
    const { delivered, drained } = recordDelivery(runs.length);
    const cap = Math.max(1, older.length);
    const settings = { ...queue.settings, mode: "followup" as const, cap, dropPolicy };
    const add = (run: FollowupRun) =>
      enqueueFollowupRun(queue.key, run, settings, "none", queue.runFollowup, false);
    for (const name of older) {
      expect(add(source(name))).toBe(true);
    }
    const message = source("message");
    const input = submitSessionControllerInput(queue.key, message, settings);
    const { mailbox } = input;
    const hold = holdSessionControllerSourceWithdrawal(input);
    expect(add(message)).toBe(true);
    expect(add(source("later"))).toBe(true);
    if (removal === "accepted") {
      hold.commit(new Error("removed"));
    } else {
      hold.release();
    }
    mailbox.dispatchEnabled = true;
    mailbox.wake();
    await drained;
    await settleSource(input);
    expect(delivered.toSorted()).toEqual(runs.toSorted());
  },
);

it("joins asynchronous source cleanup after native settlement and cancellation", async () => {
  const run = source("accepted source", "accepted");
  const cancellation = new AbortController();
  const cleanup = queue.gate();
  run.abortSignal = cancellation.signal;
  run.turnAdoptionLifecycle = {
    onAdopted: async () => {},
    onSettled: cleanup.wait,
  };
  const reservation = await queue.admit(run);
  reservation.accepted(true);
  cancellation.abort();
  reservation.consume("consumed");
  await cleanup.entered;
  const input = run.controllerInput!;
  const { called: settled, promise: settlement } = observe(settleSource(input));
  await Promise.resolve();
  await Promise.resolve();
  expect(settled).not.toHaveBeenCalled();
  expect(input.mailbox.entries).toContain(input);
  cleanup.resolve();
  await settlement;
  expect(settled).toHaveBeenCalledOnce();
  expect(input.mailbox.entries).not.toContain(input);
});

it.each(["accepted", "rejected"] as const)(
  "tries newer input after an earlier steer rejects and drains %s fallback in order",
  async (outcome) => {
    const [older, first, newer] = [source("older"), source("first"), source("newer")];
    const expected = outcome === "accepted" ? [older, first] : [older, first, newer];
    const { delivered, drained } = recordDelivery(expected.length);
    queue.enqueue(older, false);
    const firstReservation = await queue.admit(first);
    const newerReservation = queue.reserve(newer);
    const newerAdmission = newerReservation.admit();
    firstReservation.fallback();
    await expect(newerAdmission).resolves.toBe("steer");
    expect(delivered).toEqual([]);
    if (outcome === "accepted") {
      newerReservation.accepted(true);
      newerReservation.consume("consumed");
    } else {
      newerReservation.fallback();
    }
    await drained;
    expect(delivered).toEqual(expected.map((run) => run.prompt));
    for (const run of [older, first, newer]) {
      expect(queue.enqueue({ ...run })).toBe(false);
    }
  },
);

it("cancels a middle waiter without letting later steering overtake its predecessor", async () => {
  vi.useFakeTimers();
  const [first, middle, last] = [source("first"), source("middle"), source("last")];
  const cancellation = new AbortController();
  middle.abortSignal = cancellation.signal;
  const firstReservation = queue.reserve(first);
  const middleReservation = queue.reserve(middle);
  const lastReservation = queue.reserve(last);
  await expect(firstReservation.admit()).resolves.toBe("steer");
  const middleAdmission = middleReservation.admit();
  const { called: admittedLast, promise: lastAdmission } = observe(lastReservation.admit());
  cancellation.abort();
  await expect(middleAdmission).resolves.toBe("cancelled");
  middleReservation.consume();
  await vi.advanceTimersByTimeAsync(0);
  expect(admittedLast).not.toHaveBeenCalled();
  firstReservation.accepted(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(admittedLast).toHaveBeenCalledExactlyOnceWith("steer");
  firstReservation.consume("consumed");
  await expect(lastAdmission).resolves.toBe("steer");
  lastReservation.accepted(true);
  lastReservation.consume("consumed");
});

it.each(["summarize", "new", "old"] as const)(
  "applies cap after rejected steering with drop:%s without evicting active delivery",
  async (dropPolicy) => {
    queue.settings = { ...queue.settings, cap: 1, dropPolicy };
    const [active, first, newer] = [source("active"), source("steer-a"), source("steer-b")];
    const disposition = vi.fn();
    newer.onQueueDisposition = disposition;
    const onAbandoned = vi.fn();
    const lifecycle = { onAdopted: () => undefined, onAbandoned, onSettled: vi.fn() };
    newer.turnAdoptionLifecycle = lifecycle;
    const { gate, drained, delivered } = recordDelivery(dropPolicy === "summarize" ? 3 : 2, active);
    queue.enqueue(active);
    await gate.entered;
    try {
      const firstReservation = await queue.admit(first);
      firstReservation.fallback();
      const newerReservation = await queue.admit(newer);
      const newerInput = newer.controllerInput!;
      const newerSettlement = settleSource(newerInput);
      expect(getExistingFollowupQueue(queue.key)?.items).toEqual([active, first, newer]);
      expect(disposition).not.toHaveBeenCalled();
      newerReservation.fallback();
      expect(getExistingFollowupQueue(queue.key)?.items).toEqual([
        active,
        dropPolicy === "new" ? first : newer,
      ]);
      expect(disposition.mock.calls).toEqual(dropPolicy === "new" ? [["queue-cap-new"]] : []);
      if (dropPolicy === "new") {
        expect(newerInput).toMatchObject({ phase: "consumed", payload: "unbound" });
        expect(onAbandoned).toHaveBeenCalledOnce();
        expect(lifecycle.onSettled).toHaveBeenCalledOnce();
        await expect(newerSettlement).resolves.toBeUndefined();
      }
      gate.resolve();
      await drained;
      expect(delivered).toEqual(
        dropPolicy === "new"
          ? ["active", "steer-a"]
          : dropPolicy === "old"
            ? ["active", "steer-b"]
            : ["active", expect.stringContaining("steer-a"), "steer-b"],
      );
    } finally {
      gate.resolve();
    }
  },
);

it("sheds ambient backlog after steering settles without evicting the active turn", async () => {
  queue.settings = { ...queue.settings, cap: 2 };
  const active = source("active");
  active.currentInboundEventKind = "room_event";
  const { gate, drained, delivered } = recordDelivery(3, active);
  queue.enqueue(active);
  await gate.entered;
  try {
    const request = source("request");
    const reservation = await queue.admit(request);
    const protectedRun = source("protected");
    protectedRun.currentInboundEventKind = "room_event";
    protectedRun.protectFromQueueOverflow = true;
    queue.enqueue(protectedRun, false);
    const ambient = source("ambient");
    ambient.currentInboundEventKind = "room_event";
    queue.enqueue(ambient, false);
    reservation.fallback();
    await queue.settle(ambient);
    gate.resolve();
    await drained;
    expect(delivered).toEqual(["active", "request", "protected"]);
  } finally {
    gate.resolve();
  }
});
