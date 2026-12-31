import { expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { createEnteredGate } from "../agents/entered-gate.test-support.js";
import { PlatformMessageNotDispatchedError } from "../infra/outbound/deliver-types.js";
import {
  registerReplyDispatcherSettledTask,
  settleReplyDispatcher as settleSourceDispatcher,
  waitForReplyDispatcherSettlement,
  withReplyDispatcher,
} from "./dispatch-dispatcher.js";
import {
  noteDispatchProcessedOutcome,
  readDispatchProcessedOutcome,
  withDispatchProcessedOutcomeSink,
} from "./reply/dispatch-processed-outcome.js";
import {
  attachReplyDispatchUndeliveredFallback,
  captureReplyDispatchDeliveryOutcome,
  createReplyDispatcher,
} from "./reply/reply-dispatcher.js";

it("joins delivery and source-owned cleanup across SDK graphs without running it from the waiter", async () => {
  const deliveryEnteredGate = createEnteredGate();
  const entered = createDeferred();
  const release = createDeferred();
  const failure = new Error("recording failed");
  const dispatcher = createReplyDispatcher({
    deliver: deliveryEnteredGate.wait,
  });
  const calls: string[] = [];
  registerReplyDispatcherSettledTask(dispatcher, async () => {
    calls.push("recording");
    entered.resolve();
    await release.promise;
    throw failure;
  });
  registerReplyDispatcherSettledTask(dispatcher, () => {
    calls.push("cleanup");
  });
  let ownerSettled = false;
  const owner = waitForReplyDispatcherSettlement(dispatcher).then(() => {
    ownerSettled = true;
  });
  try {
    expect(dispatcher.sendFinalReply({ text: "Public result" })).toBe(true);
    await deliveryEnteredGate.entered;
    vi.resetModules();
    const { settleReplyDispatcher } = await import("../plugin-sdk/reply-runtime.js");
    const rejected = expect(settleSourceDispatcher({ dispatcher })).rejects.toBe(failure);
    const concurrent = expect(settleReplyDispatcher({ dispatcher })).rejects.toBe(failure);
    expect(calls).toEqual([]);
    deliveryEnteredGate.release();
    await entered.promise;
    expect(ownerSettled).toBe(false);
    release.resolve();
    await Promise.all([rejected, concurrent, owner]);
    await settleReplyDispatcher({ dispatcher });
    expect(calls).toEqual(["recording", "cleanup"]);
  } finally {
    deliveryEnteredGate.release();
    release.resolve();
    await settleSourceDispatcher({ dispatcher });
  }
});

it("observes the SDK enqueue and sends a source-owned alternative only after proven non-delivery", async () => {
  const payload = { text: "Primary reply" };
  const capture = captureReplyDispatchDeliveryOutcome(payload);
  attachReplyDispatchUndeliveredFallback(payload, { text: "Known-unsent alternative" });
  vi.resetModules();
  const sdk = await import("../plugin-sdk/reply-runtime.js");
  const attempted: string[] = [];
  const dispatcher = sdk.createReplyDispatcher({
    deliver: async (reply) => {
      attempted.push(reply.text ?? "");
      return reply.text === payload.text
        ? { visibleReplySent: false, suppression: { reason: "no_visible_result" } }
        : { visibleReplySent: true };
    },
  });
  try {
    expect(dispatcher.sendFinalReply(payload)).toBe(true);
    expect(capture.isTracked()).toBe(true);
  } finally {
    await sdk.settleReplyDispatcher({ dispatcher });
  }
  await expect(capture.promise).resolves.toBe("delivered");
  expect(attempted).toEqual(["Primary reply", "Known-unsent alternative"]);
});

it.each([false, true])(
  "keeps a settled failure with its sending turn (fallback: %s)",
  async (fallback) => {
    const attempted: string[] = [];
    const dispatcher = createReplyDispatcher({
      deliver: async ({ text }) => {
        attempted.push(text ?? "");
        if (text === "primary") {
          throw new PlatformMessageNotDispatchedError("offline", { cause: new Error("offline") });
        }
        return { visibleReplySent: true };
      },
    });
    const payload = { text: "primary" };
    if (fallback) {
      attachReplyDispatchUndeliveredFallback(payload, { text: "alternative" });
    }
    const sender = await withDispatchProcessedOutcomeSink(async () => {
      dispatcher.sendFinalReply(payload);
      dispatcher.markComplete();
      await dispatcher.waitForIdle();
      noteDispatchProcessedOutcome({ outcome: "completed" });
      return readDispatchProcessedOutcome();
    });
    const waiter = await withDispatchProcessedOutcomeSink(async () => {
      await dispatcher.waitForIdle();
      return readDispatchProcessedOutcome();
    });
    expect(attempted).toEqual(fallback ? ["primary", "alternative"] : ["primary"]);
    expect
      .soft(sender.result)
      .toEqual(
        fallback
          ? { outcome: "completed" }
          : { outcome: "error", errorType: "CHANNEL_DELIVERY_FAILED" },
      );
    expect(waiter.result).toBeUndefined();
  },
);

it.each([
  ["onSettledReceipt", false],
  ["onSettledReceipt", true],
  ["onSettled", false],
  ["onSettled", true],
] as const)(
  "preserves dispatch failure precedence when %s throws (run fails: %s)",
  async (hook, runFails) => {
    const observed = new Error("receipt observer failed");
    const original = new Error("dispatch failed");
    const sent: string[] = [];
    const sink: Parameters<typeof withDispatchProcessedOutcomeSink>[1] = {};
    const dispatcher = createReplyDispatcher({
      deliver: async (payload) => {
        sent.push(payload.text ?? "");
        return { visibleReplySent: true };
      },
    });
    await expect(
      withDispatchProcessedOutcomeSink(
        () =>
          withReplyDispatcher({
            dispatcher,
            run: async () => {
              dispatcher.sendFinalReply({ text: "Synthetic reply" });
              if (runFails) {
                throw original;
              }
            },
            [hook]: () => {
              throw observed;
            },
          }),
        sink,
      ),
    ).rejects.toBe(runFails ? original : observed);
    expect(sent).toEqual(["Synthetic reply"]);
    expect(sink.current).toEqual(
      runFails ? undefined : { outcome: "error", errorType: "REPLY_SETTLEMENT_FAILED" },
    );
  },
);
