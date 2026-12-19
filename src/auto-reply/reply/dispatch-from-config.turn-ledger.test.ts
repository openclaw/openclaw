import { expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { createMissingReplyNotice } from "../../agents/reply-completion.js";
import { createIdleReplyDispatcher } from "../../plugins/reply-dispatch.test-support.js";
import {
  getReplyPayloadMetadata,
  setReplyPayloadMetadata,
  type ReplyPayload,
} from "../reply-payload.js";
import { createReplyTurnLedger } from "./dispatch-from-config.turn-ledger.js";
import { isReplyDispatchDeliveryError } from "./reply-dispatch-outcome.js";
import { createReplyDispatcher } from "./reply-dispatcher.js";
function trackedLedger(
  options: Parameters<typeof createReplyDispatcher>[0] = { deliver: async () => {} },
) {
  const dispatcher = createReplyDispatcher(options);
  onTestFinished(async () => {
    dispatcher.markComplete();
    await dispatcher.waitForIdle();
  });
  return { dispatcher, ledger: createReplyTurnLedger(dispatcher) };
}

it("rejects a branded delivery error with an invalid outcome", () => {
  expect(
    isReplyDispatchDeliveryError({ code: "REPLY_DISPATCH_DELIVERY_ERROR", outcome: "invalid" }),
  ).toBe(false);
});

it("distinguishes visible progress from a settled terminal reply", async () => {
  const { ledger } = trackedLedger();
  ledger.sendQueued("tool", { text: "Checking the request." });
  ledger.sendQueued("block", { text: "Still working.", isCommentary: true });
  await ledger.settleQueued();
  expect(ledger.hasObservedDelivery()).toBe(true);
  expect(ledger.resolveTerminalDelivery()).toBe("missing");
  ledger.sendQueued("final", { text: "hello" });
  await ledger.settleQueued();
  expect(ledger.mayHaveDelivered()).toBe(true);
  expect(ledger.resolveTerminalDelivery()).toBe("delivered");
});

it("preserves a legacy idle observer's rejection", async () => {
  const error = new Error("Synthetic idle failure");
  const ledger = createReplyTurnLedger({
    ...createIdleReplyDispatcher(),
    waitForIdle: async () => {
      throw error;
    },
  });
  await expect(ledger.settleQueued()).rejects.toBe(error);
});

it("keeps caller cancellation ahead of a same-turn idle receipt", async () => {
  const controller = new AbortController();
  const ledger = createReplyTurnLedger({
    ...createIdleReplyDispatcher(),
    waitForIdle: async () => {
      queueMicrotask(() => controller.abort());
    },
  });
  await expect(ledger.settleQueued(controller.signal)).resolves.toBe("aborted");
});

it("does not authorize another final after an adapter copies a terminal payload", async () => {
  const deliver = vi.fn(async () => {});
  const { dispatcher, ledger } = trackedLedger({ deliver });
  const sendFinalReply = dispatcher.sendFinalReply.bind(dispatcher);
  dispatcher.sendFinalReply = (payload) => sendFinalReply({ ...payload });
  ledger.sendQueued("final", { text: "The requested answer." });
  await ledger.settleQueued();
  expect(deliver).toHaveBeenCalledOnce();
  expect(ledger.hasObservedDelivery()).toBe(true);
  expect(ledger.resolveTerminalDelivery()).toBe("pending");
});

it("records routed settlements only when delivered and contentful", () => {
  const onTerminalDelivered = vi.fn();
  const ledger = createReplyTurnLedger(createIdleReplyDispatcher(), { onTerminalDelivered });
  for (const notice of [
    createMissingReplyNotice(),
    { text: "Provider request failed.", isError: true },
    setReplyPayloadMetadata({ text: "Run failed." }, { runFailureReply: true }),
    setReplyPayloadMetadata({ text: "Provider failed." }, { terminalProviderError: true }),
  ]) {
    ledger.recordRoutedDelivery("final", notice, { ok: true, delivered: true });
  }
  expect(ledger.resolveTerminalDelivery()).toBe("delivered");
  expect(onTerminalDelivered).not.toHaveBeenCalled();
  ledger.recordRoutedDelivery(
    "final",
    { text: "suppressed" },
    { ok: true, delivered: false, reason: "channel_transform" },
  );
  ledger.recordRoutedDelivery("final", { text: "" }, { ok: true, delivered: true });
  expect(onTerminalDelivered).not.toHaveBeenCalled();
  ledger.recordRoutedDelivery(
    "final",
    { text: "The requested answer." },
    { ok: true, delivered: true, ambiguous: true },
  );
  expect(onTerminalDelivered).not.toHaveBeenCalled();
  ledger.recordRoutedDelivery(
    "final",
    { mediaUrl: "https://example.test/seatmap.png" },
    { ok: true, delivered: true },
  );
  expect(ledger.mayHaveDelivered()).toBe(true);
  expect(onTerminalDelivered).toHaveBeenCalledOnce();
  ledger.recordRoutedDelivery(
    "final",
    setReplyPayloadMetadata(
      { text: "The requested status.", isStatusNotice: true },
      { commandReply: true },
    ),
    { ok: true, delivered: true },
  );
  expect(onTerminalDelivered).toHaveBeenCalledTimes(2);
});

it.each([false, true])(
  "releases a hung transport on abort (already aborted=%s)",
  async (alreadyAborted) => {
    const stalled = createDeferred();
    const { ledger } = trackedLedger({ deliver: () => stalled.promise });
    ledger.sendQueued("final", { text: "hello" });
    const abortController = new AbortController();
    if (alreadyAborted) {
      abortController.abort();
    }
    const settled = ledger.settleQueued(abortController.signal);
    if (!alreadyAborted) {
      abortController.abort();
    }
    try {
      expect(ledger.resolveTerminalDelivery()).toBe("pending");
      await expect(
        alreadyAborted ? Promise.race([settled, Promise.resolve("pending")]) : settled,
      ).resolves.toBe("aborted");
      expect(ledger.mayHaveDelivered()).toBe(false);
    } finally {
      stalled.resolve();
      await settled;
    }
  },
);

it.each([
  { kind: "answer-to-error", clears: false, terminal: "delivered" },
  { kind: "bare-error-to-answer", clears: true, terminal: "delivered" },
  { kind: "trusted-failure-to-answer", clears: false, terminal: "delivered" },
  { kind: "held-answer", clears: false, terminal: "pending" },
  { kind: "ambiguous-answer", clears: false, terminal: "pending" },
  { kind: "cancelled-answer", clears: false, terminal: "missing" },
] as const)("classifies actual post-hook delivery ($kind)", async ({ kind, clears, terminal }) => {
  const original: ReplyPayload =
    kind === "bare-error-to-answer"
      ? { text: "Provider failed.", isError: true }
      : kind === "trusted-failure-to-answer"
        ? setReplyPayloadMetadata({ text: "Provider failed." }, { runFailureReply: true })
        : { text: "The requested answer." };
  const replacement: ReplyPayload =
    kind === "answer-to-error"
      ? { text: "The request failed.", isError: true, isStatusNotice: true }
      : { text: "The delivered answer." };
  const deliver = vi.fn(async (_payload: ReplyPayload) =>
    kind === "held-answer"
      ? { visibleReplySent: false, suppression: { reason: "adapter_returned_no_identity" } }
      : kind === "ambiguous-answer"
        ? { ambiguous: true }
        : { visibleReplySent: true },
  );
  const dispatcher = createReplyDispatcher({
    beforeDeliver: async () => (kind === "cancelled-answer" ? null : replacement),
    deliver,
  });
  onTestFinished(async () => {
    dispatcher.markComplete();
    await dispatcher.waitForIdle();
  });
  const onTerminalDelivered = vi.fn();
  const ledger = createReplyTurnLedger(dispatcher, { onTerminalDelivered });
  const queued = ledger.sendQueued("final", original);
  expect(queued.queued).toBe(true);
  await queued.outcome;
  await ledger.settleQueued();
  expect(deliver).toHaveBeenCalledTimes(kind === "cancelled-answer" ? 0 : 1);
  if (kind !== "cancelled-answer") {
    expect(deliver.mock.calls[0]?.[0]).toBe(replacement);
  }
  if (kind === "trusted-failure-to-answer") {
    expect(getReplyPayloadMetadata(replacement)?.runFailureReply).toBe(true);
  }
  expect(ledger.resolveTerminalDelivery()).toBe(terminal);
  expect(onTerminalDelivered, "post-hook answer controls reply debt").toHaveBeenCalledTimes(
    clears ? 1 : 0,
  );
});
