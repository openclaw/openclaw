import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSolidPngBuffer } from "../../../test/helpers/image-fixtures.js";
import { createMessageReceiptFromOutboundResults } from "../../channels/message/receipt.js";
import type { ChannelOutboundAdapter } from "../../channels/plugins/types.public.js";
import { createEmptyPluginRegistry } from "../../plugins/registry.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import {
  getDeliveryQueueEntryStatus,
  loadDeliveryQueueEntry,
  seedDeliveryQueueEntry,
} from "../delivery-queue-sqlite.test-support.js";
import { deliverOutboundPayloadsInternal } from "./deliver.js";
import { installCustodyMatrixPlugin } from "./delivery-queue-custody.test-support.js";
import {
  LEGACY_OUTBOUND_DELIVERY_QUEUE_NAME,
  OUTBOUND_DELIVERY_MIGRATION_QUEUE_NAME,
  OUTBOUND_DELIVERY_QUEUE_NAME,
  OUTBOUND_LEGACY_PREPARATION_QUEUE_NAME,
} from "./delivery-queue-media-staging.js";
import { migrateLegacyPendingOutboundDeliveries } from "./delivery-queue-migration.js";
import { recoverPendingDeliveries } from "./delivery-queue-recovery.js";
import {
  enqueueDelivery,
  markDeliveryPlatformOutcomeUnknown,
  markDeliveryPlatformSendAttemptStarted,
  reserveDeliveryAttempt,
  type LegacyQueuedDelivery,
  type LegacyQueuedDeliveryPreparation,
  type QueuedDelivery,
} from "./delivery-queue-storage.js";
import {
  createRecoveryLog,
  installDeliveryQueueTmpDirHooks,
} from "./delivery-queue.test-helpers.js";
import { acceptedPreparedOutboundEntries } from "./prepared-batch.js";

const hookMocks = vi.hoisted(() => ({
  hasHooks: vi.fn((name?: string) => name === "message_sending" || name === "message_sent"),
  runMessageSending: vi.fn(async (event: { content: string }) => ({
    content: `${event.content}-prepared`,
  })),
  runMessageSent: vi.fn<(event: unknown, context: unknown) => Promise<void>>(async () => undefined),
}));
const channelMocks = vi.hoisted(() => ({
  resolveOutboundChannelMessageAdapter: vi.fn(),
}));
const completionMocks = vi.hoisted(() => ({
  settleUnknownDelivery: vi.fn(),
}));

vi.mock("../../plugins/hook-runner-global.js", () => ({
  getGlobalHookRunner: () => hookMocks,
}));
vi.mock("./channel-resolution.js", () => ({
  resolveOutboundChannelMessageAdapter: channelMocks.resolveOutboundChannelMessageAdapter,
}));
vi.mock("./delivery-completion.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./delivery-completion.js")>();
  return {
    ...original,
    settleDurableDelivery: (...args: Parameters<typeof original.settleDurableDelivery>) =>
      "platformSendStarted" in args[1] && args[1].platformSendStarted
        ? completionMocks.settleUnknownDelivery(...args)
        : original.settleDurableDelivery(...args),
  };
});

type MatrixSender = (to: string, text: string) => Promise<{ messageId: string }>;

const matrixOutbound: ChannelOutboundAdapter = {
  deliveryMode: "direct",
  sendText: async ({ to, text, deps }) => {
    const send = deps?.matrix as MatrixSender | undefined;
    if (!send) {
      throw new Error("missing Matrix sender");
    }
    return { channel: "matrix", ...(await send(to, text)) };
  },
};

function legacyEntry(id: string, text: string) {
  return {
    id,
    enqueuedAt: 100,
    retryCount: 0,
    attemptCount: 0,
    channel: "matrix" as const,
    to: "!room:example",
    queuePolicy: "required" as const,
    payloads: [{ text }],
  };
}

function readQueueEntryJson(queueName: string, id: string, stateDir: string): string | undefined {
  const { db } = openOpenClawStateDatabase({
    env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
  });
  return (
    db
      .prepare("SELECT entry_json FROM delivery_queue_entries WHERE queue_name = ? AND id = ?")
      .get(queueName, id) as { entry_json?: string } | undefined
  )?.entry_json;
}

describe("outbound prepared queue migration", () => {
  const { tmpDir } = installDeliveryQueueTmpDirHooks();
  const migrate = (
    log: Parameters<typeof migrateLegacyPendingOutboundDeliveries>[0]["log"] = createRecoveryLog(),
  ) => migrateLegacyPendingOutboundDeliveries({ cfg: {}, log, stateDir: tmpDir() });
  const recover = (deliver: Parameters<typeof recoverPendingDeliveries>[0]["deliver"]) =>
    recoverPendingDeliveries({ cfg: {}, log: createRecoveryLog(), stateDir: tmpDir(), deliver });

  const seedLegacy = (entry: LegacyQueuedDelivery) =>
    seedDeliveryQueueEntry({
      queueName: LEGACY_OUTBOUND_DELIVERY_QUEUE_NAME,
      entry,
      stateDir: tmpDir(),
    });
  const loadMigrated = (id: string) =>
    loadDeliveryQueueEntry(OUTBOUND_DELIVERY_QUEUE_NAME, id, tmpDir()) as QueuedDelivery;
  const recoverWithMatrix = (matrix: MatrixSender) =>
    recover((params) => deliverOutboundPayloadsInternal({ ...params, deps: { matrix } }));
  const enqueueBatch = (...texts: string[]) =>
    enqueueDelivery(
      {
        channel: "matrix",
        to: "!room:example",
        queuePolicy: "required",
        payloads: texts.map((text) => ({ text })),
      },
      tmpDir(),
    );

  function installReconciliation(reconcileUnknownSend: () => Promise<unknown>) {
    channelMocks.resolveOutboundChannelMessageAdapter.mockReturnValue({
      durableFinal: { capabilities: { reconcileUnknownSend: true }, reconcileUnknownSend },
    });
  }

  function expectSentEvents(
    events: { content: string; success: boolean; messageId?: string }[],
    context: unknown,
  ) {
    expect(hookMocks.runMessageSent).toHaveBeenCalledTimes(events.length);
    events.forEach((event, index) => {
      expect(hookMocks.runMessageSent).toHaveBeenNthCalledWith(
        index + 1,
        expect.objectContaining(event),
        context,
      );
    });
  }

  beforeEach(() => {
    hookMocks.hasHooks.mockClear();
    hookMocks.runMessageSending.mockClear();
    hookMocks.runMessageSending.mockImplementation(async (event: { content: string }) => ({
      content: `${event.content}-prepared`,
    }));
    hookMocks.runMessageSent.mockClear();
    channelMocks.resolveOutboundChannelMessageAdapter.mockReset();
    channelMocks.resolveOutboundChannelMessageAdapter.mockReturnValue(undefined);
    completionMocks.settleUnknownDelivery.mockClear();
    installCustodyMatrixPlugin(matrixOutbound);
  });

  it("prepares a legacy row once, fences rollback, and never reruns modifiers", async () => {
    const id = "stable-legacy-delivery";
    seedLegacy({
      ...legacyEntry(id, "secret"),
      attemptCount: 1,
      retryCount: 1,
      replyPayloadSendingHook: {
        kind: "final",
        runId: "run-recovered",
        context: { channelId: "matrix" },
      },
      completionRetention: "permanent",
      replyToId: "root-message",
      replyToMode: "batched",
    });

    await expect(migrate()).resolves.toEqual({ moved: 1, skipped: 0, remaining: 0 });
    expect(hookMocks.runMessageSending).toHaveBeenCalledTimes(1);
    expect(getDeliveryQueueEntryStatus(LEGACY_OUTBOUND_DELIVERY_QUEUE_NAME, id, tmpDir())).toBe(
      "completed",
    );
    expect(readQueueEntryJson(LEGACY_OUTBOUND_DELIVERY_QUEUE_NAME, id, tmpDir())).not.toContain(
      "secret",
    );
    const queued = loadMigrated(id);
    expect(
      acceptedPreparedOutboundEntries(queued.preparedBatch).map((entry) => entry.payload),
    ).toEqual([{ text: "secret-prepared" }]);
    expect(queued.reply).toEqual({
      source: "implicit",
      replyToId: "root-message",
      mode: "first",
    });
    expect(queued).not.toHaveProperty("replyToId");
    expect(queued).not.toHaveProperty("replyToMode");
    expect(queued).not.toHaveProperty("legacyPreparationOwnerId");
    expect(queued).not.toHaveProperty("legacyPreparationLeaseExpiresAt");

    const sendMatrix = vi.fn(async () => ({ messageId: "mx-1" }));
    await recoverWithMatrix(sendMatrix);
    expect(hookMocks.runMessageSending).toHaveBeenCalledTimes(1);
    expect(sendMatrix).toHaveBeenCalledWith("!room:example", "secret-prepared");
    expect(hookMocks.runMessageSent).toHaveBeenCalledOnce();
    expect(hookMocks.runMessageSent).toHaveBeenCalledWith(
      expect.objectContaining({
        content: "secret-prepared",
        runId: "run-recovered",
        messageId: "mx-1",
        deliveryId: id,
        attemptNumber: 2,
        outcome: "sent",
        receipt: expect.objectContaining({ platformMessageIds: ["mx-1"] }),
        success: true,
      }),
      expect.objectContaining({ channelId: "matrix", runId: "run-recovered" }),
    );
    expect(getDeliveryQueueEntryStatus(OUTBOUND_DELIVERY_QUEUE_NAME, id, tmpDir())).toBe(
      "completed",
    );
  });

  it("claims a legacy row before invoking modifiers", async () => {
    const id = "claimed-legacy-delivery";
    seedLegacy(legacyEntry(id, "first"));
    let releaseHook: ((value: { content: string }) => void) | undefined;
    hookMocks.runMessageSending.mockImplementationOnce(
      async () =>
        await new Promise<{ content: string }>((resolve) => {
          releaseHook = resolve;
        }),
    );
    const migration = migrate();
    await vi.waitFor(() => expect(hookMocks.runMessageSending).toHaveBeenCalledOnce());
    const overlappingMigration = migrate();
    expect(loadDeliveryQueueEntry(LEGACY_OUTBOUND_DELIVERY_QUEUE_NAME, id, tmpDir())).toBeNull();
    expect(
      loadDeliveryQueueEntry(OUTBOUND_LEGACY_PREPARATION_QUEUE_NAME, id, tmpDir()),
    ).toMatchObject({
      legacyPreparationState: "modifiers_started",
      retainOnFailure: true,
      payloads: [{ text: "first" }],
    });
    releaseHook?.({ content: "first-prepared" });

    await expect(migration).resolves.toEqual({ moved: 1, skipped: 0, remaining: 0 });
    await expect(overlappingMigration).resolves.toEqual({
      moved: 0,
      skipped: 1,
      remaining: 1,
    });
    expect(hookMocks.runMessageSending).toHaveBeenCalledOnce();
    expect(loadDeliveryQueueEntry(OUTBOUND_LEGACY_PREPARATION_QUEUE_NAME, id, tmpDir())).toBeNull();
    expect(loadDeliveryQueueEntry(OUTBOUND_DELIVERY_QUEUE_NAME, id, tmpDir())).toMatchObject({
      preparedBatch: {
        entries: [expect.objectContaining({ payload: { text: "first-prepared" } })],
      },
    });
  });

  it("dead-letters interrupted modifier preparation without invoking hooks again", async () => {
    const id = "interrupted-legacy-preparation";
    const interrupted = {
      ...legacyEntry(id, "must not be reconsidered"),
      legacyPreparationState: "modifiers_started",
      retainOnFailure: true,
      deliveryCompletion: {
        kind: "conversation",
        agentId: "main",
        operationId: "interrupted-operation",
      },
    } satisfies LegacyQueuedDeliveryPreparation;
    seedDeliveryQueueEntry({
      queueName: OUTBOUND_LEGACY_PREPARATION_QUEUE_NAME,
      entry: interrupted,
      stateDir: tmpDir(),
    });

    await expect(migrate()).resolves.toEqual({ moved: 0, skipped: 1, remaining: 0 });

    expect(hookMocks.runMessageSending).not.toHaveBeenCalled();
    expect(completionMocks.settleUnknownDelivery).toHaveBeenCalledWith(
      interrupted.deliveryCompletion,
      { platformSendStarted: true },
      tmpDir(),
    );
    expect(getDeliveryQueueEntryStatus(OUTBOUND_LEGACY_PREPARATION_QUEUE_NAME, id, tmpDir())).toBe(
      "failed",
    );
    const failedFence = readQueueEntryJson(OUTBOUND_LEGACY_PREPARATION_QUEUE_NAME, id, tmpDir());
    expect(failedFence).toBeDefined();
    expect(failedFence).not.toContain("must not be reconsidered");
    const failedEntry = JSON.parse(failedFence ?? "{}") as Record<string, unknown>;
    expect(failedEntry).toMatchObject({
      id,
      enqueuedAt: expect.any(Number),
      retryCount: 0,
    });
    expect(failedEntry.enqueuedAt).toBe(failedEntry.failedAt);
    expect(failedEntry).not.toHaveProperty("payloads");
    expect(failedEntry).not.toHaveProperty("deliveryCompletion");
    expect(loadDeliveryQueueEntry(OUTBOUND_DELIVERY_QUEUE_NAME, id, tmpDir())).toBeNull();
  });

  it("does not dead-letter an actively leased modifier preparation", async () => {
    const id = "active-legacy-preparation";
    const active = {
      ...legacyEntry(id, "active raw input"),
      legacyPreparationState: "modifiers_started",
      retainOnFailure: true,
      legacyPreparationOwnerId: "other-process",
      legacyPreparationLeaseExpiresAt: Date.now() + 60_000,
      deliveryCompletion: {
        kind: "conversation",
        agentId: "main",
        operationId: "active-operation",
      },
    } satisfies LegacyQueuedDeliveryPreparation;
    seedDeliveryQueueEntry({
      queueName: OUTBOUND_LEGACY_PREPARATION_QUEUE_NAME,
      entry: active,
      stateDir: tmpDir(),
    });

    await expect(migrate()).resolves.toEqual({ moved: 0, skipped: 1, remaining: 1 });

    expect(hookMocks.runMessageSending).not.toHaveBeenCalled();
    expect(completionMocks.settleUnknownDelivery).not.toHaveBeenCalled();
    expect(getDeliveryQueueEntryStatus(OUTBOUND_LEGACY_PREPARATION_QUEUE_NAME, id, tmpDir())).toBe(
      "pending",
    );
    expect(loadDeliveryQueueEntry(OUTBOUND_LEGACY_PREPARATION_QUEUE_NAME, id, tmpDir())).toEqual(
      active,
    );
  });

  it("retries setup failures that occur before the first modifier invocation", async () => {
    const id = "legacy-pre-modifier-setup-failure";
    seedLegacy(legacyEntry(id, "retry after setup"));
    hookMocks.hasHooks.mockImplementationOnce(() => {
      throw new Error("transient hook registry failure");
    });

    await expect(migrate()).resolves.toEqual({ moved: 0, skipped: 1, remaining: 1 });
    expect(hookMocks.runMessageSending).not.toHaveBeenCalled();
    expect(
      loadDeliveryQueueEntry(OUTBOUND_LEGACY_PREPARATION_QUEUE_NAME, id, tmpDir()),
    ).toMatchObject({ legacyPreparationState: "claimed", retainOnFailure: true });

    hookMocks.hasHooks.mockImplementation(
      (name?: string) => name === "message_sending" || name === "message_sent",
    );
    await expect(migrate()).resolves.toEqual({ moved: 1, skipped: 0, remaining: 0 });
    expect(hookMocks.runMessageSending).toHaveBeenCalledOnce();
    expect(loadDeliveryQueueEntry(OUTBOUND_DELIVERY_QUEUE_NAME, id, tmpDir())).toMatchObject({
      preparedBatch: {
        entries: [expect.objectContaining({ payload: { text: "retry after setup-prepared" } })],
      },
    });
  });

  it("checkpoints prepared policy before retrying failed media staging", async () => {
    const id = "legacy-staging-retry";
    const source = path.join(
      tmpDir(),
      "delivery-queue-media",
      "00000000-0000-4000-8000-000000000091.png",
    );
    const sourceEntry = {
      ...legacyEntry(id, "caption"),
      forceDocument: true,
      payloads: [{ text: "caption", mediaUrl: source }],
    };
    const log = createRecoveryLog();
    seedLegacy(sourceEntry);

    await expect(migrate(log)).resolves.toEqual({ moved: 0, skipped: 1, remaining: 1 });
    expect(hookMocks.runMessageSending).toHaveBeenCalledOnce();
    expect(loadDeliveryQueueEntry(LEGACY_OUTBOUND_DELIVERY_QUEUE_NAME, id, tmpDir())).toBeNull();
    expect(
      loadDeliveryQueueEntry(OUTBOUND_DELIVERY_MIGRATION_QUEUE_NAME, id, tmpDir()),
    ).toMatchObject({
      preparedBatch: {
        entries: [
          expect.objectContaining({
            status: "accepted",
            payload: { text: "caption-prepared", mediaUrl: source },
          }),
        ],
      },
    });

    await fs.mkdir(path.dirname(source), { recursive: true });
    const bytes = createSolidPngBuffer(4096, 16, { r: 40, g: 90, b: 180 });
    await fs.writeFile(source, bytes);
    log.warn.mockClear();
    await expect(migrate(log)).resolves.toEqual({ moved: 1, skipped: 0, remaining: 0 });
    expect(log.warn).not.toHaveBeenCalled();
    expect(hookMocks.runMessageSending).toHaveBeenCalledOnce();
    expect(loadDeliveryQueueEntry(OUTBOUND_DELIVERY_MIGRATION_QUEUE_NAME, id, tmpDir())).toBeNull();
    const migrated = loadMigrated(id);
    const [image] = acceptedPreparedOutboundEntries(migrated.preparedBatch);
    expect(await fs.readFile(image?.payload.mediaUrl ?? "")).toEqual(bytes);
    expect(migrated).toMatchObject({
      preparedBatch: {
        entries: [
          expect.objectContaining({
            status: "accepted",
            payload: expect.objectContaining({ text: "caption-prepared" }),
          }),
        ],
      },
      renderedBatchPlan: {
        items: [expect.objectContaining({ mediaUrls: [source] })],
      },
    });
  });

  it("reconciles a legacy unknown send before modifiers and prepares only when not sent", async () => {
    const id = "legacy-pre-send-reconcile";
    seedLegacy({
      ...legacyEntry(id, "original"),
      recoveryState: "send_attempt_started",
      platformSendAttemptId: "attempt-1",
      platformSendStartedAt: 200,
    });
    let settleReconciliation: ((value: { status: "not_sent" }) => void) | undefined;
    const reconcileUnknownSend = vi.fn(
      async () =>
        await new Promise<{ status: "not_sent" }>((resolve) => {
          settleReconciliation = resolve;
        }),
    );
    installReconciliation(reconcileUnknownSend);

    const migration = migrate();
    await vi.waitFor(() => expect(reconcileUnknownSend).toHaveBeenCalledOnce());
    expect(hookMocks.runMessageSending).not.toHaveBeenCalled();
    settleReconciliation?.({ status: "not_sent" });

    await expect(migration).resolves.toEqual({ moved: 1, skipped: 0, remaining: 0 });
    expect(hookMocks.runMessageSending).toHaveBeenCalledOnce();
    const queued = loadMigrated(id);
    expect(queued.legacyUnknownSendReconciliation).toBeUndefined();
    expect(queued.recoveryState).toBeUndefined();
    expect(queued.platformSendAttemptId).toBeUndefined();
    expect(queued.platformSendStartedAt).toBeUndefined();
    expect(
      acceptedPreparedOutboundEntries(queued.preparedBatch).map((entry) => entry.payload),
    ).toEqual([{ text: "original-prepared" }]);

    const deliver = vi.fn().mockResolvedValue([{ channel: "matrix", messageId: "mx-new-attempt" }]);
    await recover(deliver);
    expect(reconcileUnknownSend).toHaveBeenCalledOnce();
    expect(deliver).toHaveBeenCalledOnce();
  });

  it("settles a reconciled-sent legacy row without rerunning modifiers or provider I/O", async () => {
    const id = "legacy-already-sent";
    seedLegacy({
      ...legacyEntry(id, "pre-policy"),
      recoveryState: "unknown_after_send",
      platformSendAttemptId: "attempt-sent",
      platformSendStartedAt: 200,
    });
    const receipt = createMessageReceiptFromOutboundResults({
      results: [{ channel: "matrix", messageId: "mx-existing" }],
      kind: "text",
    });
    const reconcileUnknownSend = vi.fn().mockResolvedValue({
      status: "sent",
      messageId: "mx-existing",
      receipt,
    });
    installReconciliation(reconcileUnknownSend);

    await expect(migrate()).resolves.toEqual({ moved: 1, skipped: 0, remaining: 0 });
    const migrated = loadMigrated(id);
    expect(migrated.preparedBatch).toMatchObject({ sourcePayloadCount: 1, entries: [] });
    expect(readQueueEntryJson(OUTBOUND_DELIVERY_QUEUE_NAME, id, tmpDir())).not.toContain(
      "pre-policy",
    );

    const sendMatrix = vi.fn();
    await recoverWithMatrix(sendMatrix);

    expect(reconcileUnknownSend).toHaveBeenCalledOnce();
    expect(hookMocks.runMessageSending).not.toHaveBeenCalled();
    expect(sendMatrix).not.toHaveBeenCalled();
    expect(hookMocks.runMessageSent).not.toHaveBeenCalled();
    expect(getDeliveryQueueEntryStatus(OUTBOUND_DELIVERY_QUEUE_NAME, id, tmpDir())).toBeUndefined();
  });

  it("does not count reconciliation lookups as send attempts", async () => {
    const id = await enqueueBatch("pending");
    await reserveDeliveryAttempt(id, 1, tmpDir());
    await markDeliveryPlatformSendAttemptStarted(id, tmpDir());
    await markDeliveryPlatformOutcomeUnknown(id, tmpDir());
    seedDeliveryQueueEntry({
      queueName: OUTBOUND_DELIVERY_QUEUE_NAME,
      entry: { ...loadMigrated(id), retryCount: 2, enqueuedAt: 1, lastAttemptAt: 2 },
      stateDir: tmpDir(),
    });
    installReconciliation(async () => ({
      status: "sent",
      receipt: createMessageReceiptFromOutboundResults({ results: [{ messageId: "original" }] }),
    }));
    const deliver = vi.fn();
    await recover(deliver);
    expect(deliver).not.toHaveBeenCalled();
    expect(hookMocks.runMessageSent).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ deliveryId: id, attemptNumber: 1, messageId: "original" }),
      expect.any(Object),
    );
  });

  it("reports an unconfirmed send when the final reconciliation times out", async () => {
    const id = await enqueueDelivery(
      {
        channel: "matrix",
        to: "!room:example",
        payloads: [{ text: "pending" }],
        maxRetries: 1,
      },
      tmpDir(),
    );
    await reserveDeliveryAttempt(id, 1, tmpDir());
    await markDeliveryPlatformSendAttemptStarted(id, tmpDir());
    await markDeliveryPlatformOutcomeUnknown(id, tmpDir());
    installReconciliation(async () => ({
      status: "unresolved",
      error: "lookup timed out",
      retryable: true,
    }));
    const deliver = vi.fn();
    await recover(deliver);
    expect(deliver).not.toHaveBeenCalled();
    expect(hookMocks.runMessageSent).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        deliveryId: id,
        attemptNumber: 1,
        success: false,
        outcome: "unconfirmed",
      }),
      expect.any(Object),
    );
  });

  it.each(["payload", "batch"] as const)(
    "identifies %s receipt scope on reconciliation",
    async (scope) => {
      const texts =
        scope === "payload" ? ["first prepared"] : ["first prepared", "second prepared"];
      const id = await enqueueBatch(...texts);
      await reserveDeliveryAttempt(id, 1, tmpDir());
      await markDeliveryPlatformSendAttemptStarted(id, tmpDir());
      await markDeliveryPlatformOutcomeUnknown(id, tmpDir());
      const receipt = createMessageReceiptFromOutboundResults({
        results: [
          { channel: "matrix", messageId: "mx-first" },
          { channel: "matrix", messageId: "mx-second" },
        ],
        kind: "text",
      });
      installReconciliation(
        vi.fn().mockResolvedValue({
          status: "sent",
          messageId: "mx-first",
          receipt,
        }),
      );

      await recover(vi.fn());

      expectSentEvents(
        texts.map((content, i) => ({
          content,
          messageId: i === 0 ? "mx-first" : "mx-second",
          success: true,
        })),
        expect.objectContaining({ channelId: "matrix" }),
      );
      for (const [event] of hookMocks.runMessageSent.mock.calls) {
        expect(event).toMatchObject({
          deliveryId: id,
          attemptNumber: 1,
          receipt: {
            scope,
            platformMessageIds: ["mx-first", "mx-second"],
            parts: [
              { index: 0, kind: "text", platformMessageId: "mx-first" },
              { index: 1, kind: "text", platformMessageId: "mx-second" },
            ],
          },
        });
      }
    },
  );

  it("fills the unattempted observer suffix when recovery dead-letters a batch", async () => {
    await enqueueBatch("sent", "failed", "unattempted");
    const deliver = vi.fn(async (params: Parameters<typeof deliverOutboundPayloadsInternal>[0]) => {
      params.onMessageSentEvent?.(
        {
          success: true,
          content: "sent",
          messageId: "mx-sent",
        },
        0,
      );
      params.onMessageSentEvent?.(
        {
          success: false,
          content: "failed",
          error: "chat not found",
        },
        1,
      );
      throw new Error("chat not found");
    });

    await recover(deliver);

    expect(hookMocks.runMessageSent.mock.calls[0]?.[0]).toMatchObject({
      receipt: { scope: "payload", platformMessageIds: ["mx-sent"] },
    });
    expectSentEvents(
      [
        { content: "sent", messageId: "mx-sent", success: true },
        { content: "failed", success: false },
        { content: "unattempted", success: false },
      ],
      expect.any(Object),
    );
  });

  it("dead-letters a partially-sent legacy row even when reconciliation reports not sent", async () => {
    const id = "legacy-partial-not-sent";
    seedLegacy({
      ...legacyEntry(id, "pre-policy"),
      recoveryState: "unknown_after_send",
      platformSendAttemptId: "attempt-partial",
      platformSendStartedAt: 200,
    });
    const reconcileUnknownSend = vi.fn().mockResolvedValue({ status: "not_sent" });
    installReconciliation(reconcileUnknownSend);
    const sendMatrix = vi.fn();

    await expect(migrate()).resolves.toEqual({ moved: 1, skipped: 0, remaining: 0 });
    await recoverWithMatrix(sendMatrix);

    expect(reconcileUnknownSend).toHaveBeenCalledOnce();
    expect(hookMocks.runMessageSending).not.toHaveBeenCalled();
    expect(sendMatrix).not.toHaveBeenCalled();
    expect(hookMocks.runMessageSent).not.toHaveBeenCalled();
    expect(getDeliveryQueueEntryStatus(OUTBOUND_DELIVERY_QUEUE_NAME, id, tmpDir())).toBe("failed");
    expect(readQueueEntryJson(OUTBOUND_DELIVERY_QUEUE_NAME, id, tmpDir())).not.toContain(
      "pre-policy",
    );
  });

  it("fails unresolved legacy custody payload-free without running modifiers", async () => {
    const id = "legacy-unresolved";
    seedLegacy({
      ...legacyEntry(id, "pre-policy"),
      recoveryState: "send_attempt_started",
      platformSendAttemptId: "attempt-unresolved",
    });
    installReconciliation(
      vi.fn().mockResolvedValue({
        status: "unresolved",
        error: "provider unavailable",
        retryable: true,
      }),
    );

    await expect(migrate()).resolves.toEqual({ moved: 0, skipped: 1, remaining: 0 });
    expect(hookMocks.runMessageSending).not.toHaveBeenCalled();
    expect(loadDeliveryQueueEntry(OUTBOUND_DELIVERY_QUEUE_NAME, id, tmpDir())).toBeNull();
    expect(loadDeliveryQueueEntry(LEGACY_OUTBOUND_DELIVERY_QUEUE_NAME, id, tmpDir())).toBeNull();
    expect(getDeliveryQueueEntryStatus(OUTBOUND_LEGACY_PREPARATION_QUEUE_NAME, id, tmpDir())).toBe(
      "failed",
    );
    expect(readQueueEntryJson(OUTBOUND_LEGACY_PREPARATION_QUEUE_NAME, id, tmpDir())).not.toContain(
      "pre-policy",
    );
  });

  afterEach(() => {
    resetPluginRuntimeStateForTest();
    setActivePluginRegistry(createEmptyPluginRegistry());
  });
});
