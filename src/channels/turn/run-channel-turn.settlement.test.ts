import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { setReplyPayloadMetadata } from "../../auto-reply/reply-payload.js";
import {
  attachReplyDispatchUndeliveredFallback,
  captureReplyDispatchDeliveryOutcome,
  createReplyDispatcher,
} from "../../auto-reply/reply/reply-dispatcher.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import { registerGatewayLifecycleRuntime } from "../../gateway/server-lifecycle-runtime-context.js";
import { createMockGatewayLifecycleRuntime } from "../../gateway/server-lifecycle-runtime.test-support.js";
import { registerDiagnosticTracePropagationBridge } from "../../infra/diagnostic-trace-propagation.js";
import { createPendingFinalFixture } from "../../infra/outbound/delivery-queue.test-helpers.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import { buildCaptionedFinalTextFallback } from "../../tts/captioned-final.js";
import { runPreparedChannelTurn } from "./execution.js";
import { dispatchAssembledChannelTurn } from "./lifecycle.js";
import {
  createCtx,
  createDispatcherBackedDispatch,
  expectDispatched,
} from "./run-channel-turn.delivery.test-helpers.js";

const custodyWrite = vi.hoisted(
  (): { failAt?: "queued" | "delivered" | "suppressed" | "unknown" } => ({}),
);

vi.mock("../../infra/outbound/delivery-completion.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../infra/outbound/delivery-completion.js")>();
  return {
    ...actual,
    settlePendingFinalDelivery: (
      ...args: Parameters<typeof actual.settlePendingFinalDelivery>
    ): ReturnType<typeof actual.settlePendingFinalDelivery> =>
      custodyWrite.failAt === args[1] && (args[1] !== "unknown" || args[2]?.includes("prepared"))
        ? Promise.reject(new Error("database is locked"))
        : actual.settlePendingFinalDelivery(...args),
  };
});

const sessionDirs = useSessionStoreTempDirs(afterAll, "openclaw-channel-settlement-");

afterEach(() => {
  custodyWrite.failAt = undefined;
});

it.each([
  ["queued", 0, "failed-before-deliver"],
  ["suppressed", 0, "failed-before-deliver"],
  ["delivered", 1, "failed-deliver"],
] as const)(
  "reports a failed %s write without changing the dispatch receipt",
  async (state, sends, outcome) => {
    const storePath = path.join(sessionDirs.make(), "sessions.json");
    const sessionKey = "agent:main:slack:direct:example";
    const { completion, entry } = createPendingFinalFixture(storePath, "delivery-1", sessionKey, {
      text: "answer",
      context: { channel: "slack", to: "example", accountId: "default" },
    });
    await replaceSessionEntry({ sessionKey, storePath }, entry);
    const payload = setReplyPayloadMetadata(
      { text: "answer" },
      { pendingFinalDeliveryCompletion: completion },
    );
    const capture = captureReplyDispatchDeliveryOutcome(payload);
    const deliver = vi.fn(async () => ({
      visibleReplySent: false,
      finalization: Promise.resolve({ visibleReplySent: false }),
    }));
    const dispatcher = createReplyDispatcher({
      deliver,
      beforeDeliver: (reply) => (state === "suppressed" ? null : reply),
    });
    custodyWrite.failAt = state;
    expect(dispatcher.sendFinalReply(payload)).toBe(true);
    dispatcher.markComplete();
    const receipt = await dispatcher.waitForIdle();
    expect(deliver).toHaveBeenCalledTimes(sends);
    await expect(capture.promise).resolves.toBe(outcome);
    expect(receipt?.counts.final).toMatchObject({
      delivered: 0,
      failedBeforeSend: 1 - sends,
      failedAfterSend: sends,
    });
    expect(capture.getFailureType()).toBe("REPLY_SETTLEMENT_FAILED");
  },
);

it("classifies a direct admission write failure without attempting the platform send", async () => {
  const storePath = path.join(sessionDirs.make(), "sessions.json");
  const sessionKey = "agent:main:telegram:direct:chat-1";
  const { completion, entry } = createPendingFinalFixture(storePath, "delivery-1", sessionKey, {
    text: "answer",
    context: { channel: "telegram", to: "chat-1", accountId: "default" },
  });
  await replaceSessionEntry({ sessionKey, storePath }, entry);
  const payload = setReplyPayloadMetadata(
    { text: "answer" },
    { pendingFinalDeliveryCompletion: completion },
  );
  const capture = captureReplyDispatchDeliveryOutcome(payload);
  const deliver = vi.fn(async () => ({ visibleReplySent: true }));
  const onError = vi.fn();
  custodyWrite.failAt = "unknown";
  const endTurn = vi.fn();
  const stop = registerDiagnosticTracePropagationBridge({
    resolveTraceContext: () => undefined,
    startChannelTurn: () => endTurn,
  });
  const turn = await dispatchAssembledChannelTurn({
    cfg: { session: { store: storePath } },
    agentId: "main",
    storePath,
    channel: "telegram",
    routeSessionKey: sessionKey,
    ctxPayload: createCtx({ SessionKey: sessionKey, Provider: "telegram", Surface: "telegram" }),
    recordInboundSession: async () => {},
    dispatchReplyWithBufferedBlockDispatcher: createDispatcherBackedDispatch(
      () => {},
      () => payload,
    ),
    delivery: { deliver, onError },
  }).finally(stop);
  expectDispatched(turn);
  expect(deliver).not.toHaveBeenCalled();
  expect(onError).toHaveBeenCalledWith(
    expect.objectContaining({ message: "database is locked" }),
    expect.objectContaining({ kind: "final" }),
  );
  await expect(capture.promise).resolves.toBe("failed-deliver");
  expect(turn.dispatchResult.settledReceipt?.counts.final).toMatchObject({
    failedAfterSend: 1,
    delivered: 0,
  });
  expect(capture.getFailureType()).toBe("REPLY_SETTLEMENT_FAILED");
  expect(endTurn).toHaveBeenCalledExactlyOnceWith(
    false,
    { outcome: "error", errorType: "REPLY_SETTLEMENT_FAILED" },
    false,
  );
});

it.each(["channel turn", "dispatcher"])(
  "keeps the restart record and stays silent when saving a delivered answer fails (%s)",
  async (owner) => {
    const storePath = path.join(sessionDirs.make(), "sessions.json");
    const sessionKey = "agent:main:telegram:direct:chat-1";
    const scope = { sessionKey, storePath };
    const { completion, entry } = createPendingFinalFixture(storePath, "delivery-1", sessionKey, {
      text: "the final answer",
      context: { channel: "telegram", to: "chat-1", accountId: "default" },
    });
    await replaceSessionEntry(scope, entry);
    const deliver = vi.fn(async () => ({ visibleReplySent: true, messageIds: ["message-1"] }));
    const captures: ReturnType<typeof captureReplyDispatchDeliveryOutcome>[] = [];
    const createPayload = () => {
      const payload = setReplyPayloadMetadata(
        { text: "the final answer" },
        {
          pendingFinalDeliveryCompletion: { ...completion },
          pendingFinalDeliveryCleanup: { preserveActivity: true },
        },
      );
      captures.push(captureReplyDispatchDeliveryOutcome(payload));
      return payload;
    };
    const run = async () => {
      if (owner === "dispatcher") {
        const dispatcher = createReplyDispatcher({ deliver });
        dispatcher.sendFinalReply(createPayload());
        dispatcher.markComplete();
        await dispatcher.waitForIdle();
        return;
      }
      await dispatchAssembledChannelTurn({
        cfg: { session: { store: storePath } },
        agentId: "main",
        storePath,
        channel: "telegram",
        accountId: "default",
        routeSessionKey: sessionKey,
        ctxPayload: createCtx({
          SessionKey: sessionKey,
          Provider: "telegram",
          Surface: "telegram",
        }),
        recordInboundSession: async () => undefined,
        dispatchReplyWithBufferedBlockDispatcher: createDispatcherBackedDispatch(
          () => {},
          createPayload,
        ),
        delivery: { deliver },
      });
    };
    custodyWrite.failAt = "delivered";
    await run();
    custodyWrite.failAt = undefined;

    const record = (await readSessionEntryReadOnlyInWorker(scope))?.pendingFinalDelivery;
    expect(record?.deliveries).toEqual([{ id: completion.deliveryId, state: "unknown" }]);
    await run();
    expect(deliver).toHaveBeenCalledOnce();
    await expect(captures[0]?.promise).resolves.toBe("failed-deliver");
    expect(captures[0]?.needsFailureNotice()).toBe(false);
  },
);

it.each([
  { label: "successful observer", observerThrows: false, sibling: false },
  { label: "throwing observer", observerThrows: true, sibling: false },
  { label: "throwing observer with a pending sibling", observerThrows: true, sibling: true },
])("commits delivery once before a $label", async ({ observerThrows, sibling }) => {
  const storePath = path.join(sessionDirs.make(), "sessions.json");
  const sessionKey = "agent:main:telegram:direct:chat-1";
  const scope = { sessionKey, storePath };
  const { completion, entry } = createPendingFinalFixture(storePath, "delivery-1", sessionKey, {
    text: "the final answer",
    context: { channel: "telegram", to: "chat-1", accountId: "default" },
  });
  if (sibling) {
    entry.pendingFinalDelivery.deliveries.push({ id: "delivery-2", state: "prepared" });
  }
  const deliveries = (state: "prepared" | "unknown" | "delivered") => [
    { id: completion.deliveryId, state },
    ...(sibling ? [{ id: "delivery-2", state: "prepared" as const }] : []),
  ];
  await replaceSessionEntry(scope, entry);
  const readEntry = () => readSessionEntryReadOnlyInWorker(scope);
  const expectedPending = sibling
    ? { ...entry.pendingFinalDelivery, deliveries: deliveries("delivered") }
    : undefined;
  const observerError = new Error("post-delivery observer failed");
  const onDelivered = vi.fn(async () => {
    expect((await readEntry())?.pendingFinalDelivery).toEqual(expectedPending);
    if (observerThrows) {
      throw observerError;
    }
  });
  let admittedEntry: Awaited<ReturnType<typeof readEntry>>;
  const deliver = vi.fn(async () => {
    admittedEntry = await readEntry();
    expect(admittedEntry?.pendingFinalDelivery?.deliveries).toEqual(deliveries("unknown"));
    return { visibleReplySent: true, messageIds: ["message-1"] };
  });
  const onError = vi.fn();
  const once = () => [deliver, onDelivered].forEach((fn) => expect(fn).toHaveBeenCalledOnce());
  const createMetadata = () => ({
    pendingFinalDeliveryCompletion: { ...completion },
    pendingFinalDeliveryCleanup: { preserveActivity: true },
  });
  const dispatch = createDispatcherBackedDispatch(
    () => {},
    () => {
      const payload = setReplyPayloadMetadata(
        {
          text: "the final answer",
          mediaUrl: "https://example.test/answer.opus",
          audioAsVoice: true,
        },
        createMetadata(),
      );
      attachReplyDispatchUndeliveredFallback(payload, buildCaptionedFinalTextFallback(payload));
      return payload;
    },
  );
  const run = () =>
    dispatchAssembledChannelTurn({
      cfg: { session: { store: storePath } },
      agentId: "main",
      storePath,
      channel: "telegram",
      accountId: "default",
      routeSessionKey: sessionKey,
      ctxPayload: createCtx({ SessionKey: sessionKey, Provider: "telegram", Surface: "telegram" }),
      recordInboundSession: async () => undefined,
      dispatchReplyWithBufferedBlockDispatcher: dispatch,
      delivery: { deliver, onDelivered, onError },
    });
  const first = await run();
  expectDispatched(first);
  expect(first.dispatchResult.settledReceipt).toMatchObject({
    anyVisibleDelivered: true,
    counts: { final: observerThrows ? { failedAfterSend: 1 } : { delivered: 1 } },
  });
  once();
  expect((await readEntry())?.pendingFinalDelivery).toEqual(expectedPending);
  expect(onError.mock.calls).toEqual(observerThrows ? [[observerError, { kind: "final" }]] : []);
  if (observerThrows) {
    expect(observerError).toMatchObject({
      sentBeforeError: true,
      visibleReplySent: true,
      deliveredInFull: true,
    });
  }
  await run();
  once();
  expect((await readEntry())?.pendingFinalDelivery).toEqual(expectedPending);
  expect((await readEntry())?.updatedAt).toBe(1);

  const admitted = expectDefined(admittedEntry, "expected persisted pre-send custody");
  await replaceSessionEntry(scope, admitted);
  await run();
  await run();
  once();
  expect((await readEntry())?.pendingFinalDelivery).toEqual(admitted.pendingFinalDelivery);
});

it("starts the next turn without a stored delivery notice from an older version", async () => {
  const storePath = path.join(sessionDirs.make(), "sessions.json");
  const sessionKey = "agent:main:telegram:direct:chat-1";
  const context = { channel: "telegram", to: "chat-1", accountId: "default" };
  const { completion, entry } = createPendingFinalFixture(storePath, "delivery-1", sessionKey, {
    text: "the final answer",
    context,
  });
  const olderVersionRow = {
    ...entry,
    status: "done" as const,
    delivery: {
      kind: "external" as const,
      route: { channel: "telegram", accountId: "default" },
      context,
      origin: {},
    },
    pendingDeliveryNotice: {
      createdAt: entry.pendingFinalDelivery.createdAt,
      context,
      intentId: completion.intentId,
      state: "owed" as const,
    },
  };
  await replaceSessionEntry({ sessionKey, storePath }, olderVersionRow);
  const sendNotice = vi.fn(async () => ({ suppressed: false }));
  const restore = registerGatewayLifecycleRuntime(
    createMockGatewayLifecycleRuntime({ sendNotice }),
  );
  try {
    const runDispatch = vi.fn(async () => ({
      queuedFinal: true,
      counts: { tool: 0, block: 0, final: 1 },
    }));
    await runPreparedChannelTurn({
      channel: "telegram",
      accountId: "default",
      storePath,
      routeSessionKey: sessionKey,
      ctxPayload: createCtx({ SessionKey: sessionKey, Provider: "telegram", Surface: "telegram" }),
      recordInboundSession: async () => undefined,
      runDispatch,
    });
    expect(runDispatch).toHaveBeenCalledOnce();
    expect(sendNotice).not.toHaveBeenCalled();
  } finally {
    restore();
  }
});
