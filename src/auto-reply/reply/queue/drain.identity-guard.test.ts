import { expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import * as sandbox from "../../../agents/sandbox/runtime-status.js";
import { registerFollowupAdmissionBarrier } from "../../../sessions/session-controller.barriers.js";
import {
  captureSessionControllerSourceSettlement,
  getExistingSessionControllerMailbox,
  releaseSessionControllerClaim,
  resolveFollowupSessionTarget,
  submitSessionControllerTask,
} from "../../../sessions/session-controller.mailbox.js";
import { createReplyOperation } from "../../../sessions/session-controller.operation.js";
import {
  captureSessionControllerStop,
  stopSession,
} from "../../../sessions/session-controller.stop.js";
import { enqueueFollowupRun } from "../queue.js";
import {
  createQueueTestRun as createRun,
  installQueueRuntimeErrorSilencer,
} from "../queue.test-helpers.js";
import { clearSessionQueues } from "./cleanup.js";
import { clearFollowupQueue, getExistingFollowupQueue } from "./state.js";
import type { FollowupRun, QueueSettings } from "./types.js";

installQueueRuntimeErrorSilencer();

it("retains a stopped drain until its raw return and then executes the surviving successor once", async () => {
  const key = "test-drain-exact-owner";
  const settings: QueueSettings = { mode: "followup", debounceMs: 0, cap: 50 };
  const calls: string[] = [];
  const gate = createDeferred();
  const firstEntered = createDeferred();
  const secondEntered = createDeferred();
  const first = createRun({ prompt: "msg1" });
  const second = createRun({ prompt: "msg2" });
  const runFollowup = async (run: FollowupRun) => {
    calls.push(run.prompt);
    if (run.prompt === "msg1") {
      firstEntered.resolve();
      await gate.promise;
    } else {
      secondEntered.resolve();
    }
  };
  try {
    enqueueFollowupRun(key, first, settings, "message-id", runFollowup);
    await firstEntered.promise;
    const mailbox = first.controllerInput!.mailbox;
    const oldClaim = first.controllerInput!.claim!;
    clearSessionQueues([key], "reset");
    expect(getExistingFollowupQueue(key)).toBe(mailbox);
    enqueueFollowupRun(key, second, settings, "message-id", runFollowup);
    expect(second.controllerInput!.mailbox).toBe(mailbox);
    expect(second.controllerInput!.abortSignal.aborted).toBe(false);
    expect(calls).toEqual(["msg1"]);

    gate.resolve();
    await oldClaim.settlement.promise;
    await secondEntered.promise;
    await captureSessionControllerSourceSettlement(second.controllerInput!);
    await second.controllerInput!.claim?.settlement.promise;
    expect(calls).toEqual(["msg1", "msg2"]);
    expect(getExistingFollowupQueue(key)).toBeUndefined();
  } finally {
    gate.resolve();
    clearSessionQueues([key], "reset");
    await Promise.allSettled(
      [first, second].flatMap((source) =>
        source.controllerInput
          ? [captureSessionControllerSourceSettlement(source.controllerInput)]
          : [],
      ),
    );
  }
});

function collectFixture(overflow?: Pick<QueueSettings, "cap" | "dropPolicy">) {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  const key = "agent:main:collect-preparation";
  const settings = { mode: "collect" as const, debounceMs: 500, ...overflow };
  const deliveries: (string | undefined)[][] = [];
  const deliver = async (run: FollowupRun) => {
    const claim = run.controllerClaim ?? run.controllerInput?.claim;
    deliveries.push(claim?.sources.map((source) => source.messageId) ?? []);
  };
  const read = sandbox.readSandboxRuntimeStatusesForDelivery;
  const reads = vi.spyOn(sandbox, "readSandboxRuntimeStatusesForDelivery");
  onTestFinished(() => {
    reads.mockRestore();
    getExistingSessionControllerMailbox(key)?.recentSources.clear();
    clearFollowupQueue(key, "reset");
    vi.useRealTimers();
  });
  const enqueue = (messageId: string, restartIfIdle = true) => {
    const run = createRun(
      { prompt: messageId, messageId },
      {
        sessionKey: key,
        agentId: "main",
        gatewayUiCommandTarget: { connId: "browser", profileId: "viewer" },
      },
    );
    expect(enqueueFollowupRun(key, run, settings, "message-id", deliver, restartIfIdle)).toBe(true);
    return run.controllerInput!;
  };
  const holdPair = async (first: string, second: string) => {
    const ready = createDeferred<Awaited<ReturnType<typeof read>>>();
    const release = createDeferred();
    onTestFinished(() => release.resolve());
    const previousReads = reads.mock.calls.length;
    reads.mockImplementationOnce(async (...args) => {
      ready.resolve(read(...args));
      const statuses = await ready.promise;
      await release.promise;
      return statuses;
    });
    const input = enqueue(first);
    const secondInput = enqueue(second);
    await vi.advanceTimersByTimeAsync(499);
    expect(reads).toHaveBeenCalledTimes(previousReads);
    await vi.advanceTimersByTimeAsync(1);
    expect(reads).toHaveBeenCalledTimes(previousReads + 1);
    expect(await ready.promise).toHaveLength(2);
    expect(input.mailbox.claim).toBeUndefined();
    return { input, secondInput, release: release.resolve };
  };
  const stopPair = async () => {
    const { input, release } = await holdPair("A", "B");
    const target = input.target!;
    const outcome = await stopSession({
      source: "channel-user",
      hookContext: { sessionKey: key },
      capture: captureSessionControllerStop({ targets: [target] }),
    }).completed;
    expect(outcome.queuedCancelled).toBe(2);
    await outcome.settled;
    expect(input.mailbox.entries).toHaveLength(0);
    return { mailbox: input.mailbox, target, release };
  };
  return { key, deliveries, reads, enqueue, holdPair, stopPair };
}

it("starts a direct task without waiting for a stopped collect read or its retry delay", async () => {
  const { key, deliveries, stopPair } = collectFixture();
  const { mailbox, target, release } = await stopPair();
  const start = vi.fn();
  const pending = submitSessionControllerTask(key, { target, start });
  expect.soft(start).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(75);
  release();
  await vi.advanceTimersByTimeAsync(500);
  const claim = await pending;
  try {
    expect(claim.mailbox).toBe(mailbox);
    expect(mailbox.claim).toBe(claim);
    expect(mailbox.lastEnqueuedAt).toBe(0);
    expect(start).toHaveBeenCalledOnce();
    expect(deliveries).toEqual([]);
  } finally {
    releaseSessionControllerClaim(claim);
    await claim.settlement.promise;
  }
});

it("debounces a fresh collect input from its own enqueue when a stopped read returns", async () => {
  const { deliveries, enqueue, stopPair } = collectFixture();
  const { mailbox, release } = await stopPair();
  const current = enqueue("C");
  expect(current.mailbox).toBe(mailbox);
  await vi.advanceTimersByTimeAsync(75);
  release();
  await vi.advanceTimersByTimeAsync(424);
  expect(current.claim).toBeUndefined();
  expect(deliveries).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(deliveries).toEqual([["C"]]);
  await current.settlement.promise;
});

it("keeps a newer collect read in charge when a stopped read returns", async () => {
  const { deliveries, reads, holdPair, stopPair } = collectFixture();
  const old = await stopPair();
  const current = await holdPair("C", "D");
  expect(current.input.mailbox).toBe(old.mailbox);
  old.release();
  await vi.advanceTimersByTimeAsync(0);
  expect(old.mailbox.lastEnqueuedAt).toBe(500);
  expect(old.mailbox.timer).toBeUndefined();
  old.mailbox.wake();
  expect(reads).toHaveBeenCalledTimes(2);
  current.release();
  await current.input.settlement.promise;
  await vi.advanceTimersByTimeAsync(500);
  expect(deliveries).toEqual([["C", "D"]]);
});

it.each([true, false])(
  "debounces the surviving pair when overflow drops a preparing input (restartIfIdle=%s)",
  async (restartIfIdle) => {
    const { deliveries, reads, enqueue, holdPair } = collectFixture({ cap: 2, dropPolicy: "old" });
    const { input: dropped, secondInput: survivor, release } = await holdPair("A", "B");
    const replacement = enqueue("C", restartIfIdle);
    expect(dropped.phase).toBe("consumed");
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(deliveries).toEqual([]);
    await vi.advanceTimersByTimeAsync(499);
    expect(reads).toHaveBeenCalledOnce();
    expect(survivor.claim).toBeUndefined();
    expect(deliveries).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(reads).toHaveBeenCalledTimes(2);
    await replacement.settlement.promise;
    expect(dropped.claim).toBeUndefined();
    expect(survivor.claim).toBe(replacement.claim);
    expect(deliveries).toEqual([["B", "C"]]);
  },
);

it.each([true, false])(
  "wakes a direct task when overflow removes a blocked follow-up (drain enabled=%s)",
  async (enabled) => {
    const { key, enqueue } = collectFixture({ cap: 1, dropPolicy: "old" });
    const { run } = createRun({ prompt: "active" }, { sessionKey: key, agentId: "main" });
    const target = resolveFollowupSessionTarget(key, run);
    const active = createReplyOperation({
      sessionKey: key,
      sessionId: run.sessionId,
      target,
      resetTriggered: false,
    });
    const gate = createDeferred();
    const barrier = registerFollowupAdmissionBarrier(active, gate.promise);
    active.complete();
    const first = enqueue("A", enabled);
    const start = vi.fn();
    const pending = submitSessionControllerTask(key, { target, start });
    try {
      expect(start).not.toHaveBeenCalled();
      const replacement = enqueue("C", false);
      expect(first.phase).toBe("consumed");
      expect(first.mailbox.owner.followupBarrier).toBe(barrier);
      expect(start).toHaveBeenCalledOnce();
      expect(replacement.claim).toBeUndefined();
      expect(Boolean(first.mailbox.dispatchEnabled)).toBe(enabled);
    } finally {
      gate.resolve();
      const claim = await pending;
      releaseSessionControllerClaim(claim);
      await claim.settlement.promise;
    }
  },
);

it("does not start an idle drain when overflow replaces an input", async () => {
  const { deliveries, reads, enqueue } = collectFixture({ cap: 2, dropPolicy: "old" });
  enqueue("A", false);
  enqueue("B", false);
  await vi.advanceTimersByTimeAsync(500);
  enqueue("C", false);
  await vi.advanceTimersByTimeAsync(500);
  expect(reads).not.toHaveBeenCalled();
  expect(deliveries).toEqual([]);
});

it("retries a failed read for a live collect pair after its debounce", async () => {
  const { deliveries, reads, enqueue } = collectFixture();
  reads.mockRejectedValueOnce(new Error("status read failed"));
  enqueue("A");
  const last = enqueue("B");
  await vi.advanceTimersByTimeAsync(999);
  expect(reads).toHaveBeenCalledOnce();
  expect(deliveries).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(reads).toHaveBeenCalledTimes(2);
  await last.settlement.promise;
  expect(deliveries).toEqual([["A", "B"]]);
});
