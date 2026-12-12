import fs from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { buffer } from "node:stream/consumers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { listenLoopback, replyJson } from "../../../test/telegram-http.test-support.js";
import type { TrustedMessageAuditEvent } from "../../audit/message-audit-events.js";
import { onTrustedMessageAuditEventForTest as onTrustedMessageAuditEvent } from "../../audit/message-audit-events.test-support.js";
import { chunkText } from "../../auto-reply/chunk.js";
import { trackReplyDestination } from "../../auto-reply/reply/active-reply-destinations.js";
import { createMessageReceiptFromOutboundResults } from "../../channels/message/receipt.js";
import type { ChannelPlugin } from "../../channels/plugins/types.plugin.js";
import type { OpenClawConfig } from "../../config/config.js";
import { sendCronAnnouncePayloadStrict } from "../../cron/delivery.js";
import { makeJob } from "../../cron/isolated-agent.test-harness.js";
import {
  buildDirectCronDeliveryIdempotencyKey,
  prepareCronDeliveryConversation,
} from "../../cron/isolated-agent/delivery-dispatch-policy.js";
import { dispatchCronDelivery } from "../../cron/isolated-agent/delivery-dispatch.js";
import {
  makeBaseParams,
  makeResolvedDelivery,
} from "../../cron/isolated-agent/delivery-dispatch.test-fixtures.js";
import { cronTestDeps } from "../../cron/service.fixture-builders.test-support.js";
import { CronService } from "../../cron/service.js";
import { saveCronStore } from "../../cron/store.js";
import {
  claimCronRunReceiptForTest,
  receiptFenceForTest,
} from "../../cron/store/run-receipt-store.test-support.js";
import { createEmptyPluginRegistry } from "../../plugins/registry.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import { createReplyOperation } from "../../sessions/session-controller.operation.js";
import {
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../../state/openclaw-state-db.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { createTestRegistry } from "../../test-utils/channel-plugins.js";
import {
  captureDeliveryQueueStateContext,
  inspectDeliveryQueueReceipt,
} from "../delivery-queue-sqlite.js";
import { updateDeliveryQueueEntryInDatabase } from "../delivery-queue-sqlite.kernel.js";
import { getDeliveryQueueEntryStatus } from "../delivery-queue-sqlite.test-support.js";
import { createDeliveryRecoveryCoordinator } from "../delivery-recovery.shared.js";
import { isOutboundDeliveryError, PlatformMessageNotDispatchedError } from "./deliver-types.js";
import {
  boundedCronCompletionRetention,
  drainMatrixReconnect,
  matrixOutboundForQueueTest,
} from "./deliver.queue-integration.test-support.js";
import { registerMatrix } from "./delivery-completion.shard-test-support.js";
import { collectEntrySpoolPaths, stageQueuePayloadMedia } from "./delivery-queue-media-spool.js";
import { OUTBOUND_DELIVERY_QUEUE_NAME } from "./delivery-queue-media-staging.js";
import { recoveryCoordinator } from "./delivery-queue-recovery-coordinator.js";
import { recoverPendingDeliveries, type DeliverFn } from "./delivery-queue-recovery.js";
import {
  claimDeliveryPlatformSendAttempt,
  reserveDeliveryAttempt,
  enqueueDeliveryOnce,
} from "./delivery-queue-storage.js";
import type { QueuedDelivery } from "./delivery-queue-types.js";
import {
  loadPendingDeliveries,
  createRecoveryLog,
  installDeliveryQueueTmpDirHooks,
} from "./delivery-queue.test-helpers.js";
import { acceptedPreparedOutboundEntries } from "./prepared-batch.js";

let deliverOutboundPayloads: typeof import("./deliver.js").deliverOutboundPayloads;

type DeliveryParams = Parameters<typeof deliverOutboundPayloads>[0];
function matrixRequest(params: Omit<DeliveryParams, "cfg" | "channel" | "to">): DeliveryParams {
  return { cfg: {}, channel: "matrix", to: "!room:example", ...params };
}
function deliverMatrix(params: Omit<DeliveryParams, "cfg" | "channel" | "to">) {
  return deliverOutboundPayloads(matrixRequest(params));
}

describe("durable outbound queue delivery", () => {
  const fixtures = installDeliveryQueueTmpDirHooks();
  let tmpDir: string;

  beforeAll(async () => {
    ({ deliverOutboundPayloads } = await import("./deliver.js"));
  });

  beforeEach(() => {
    tmpDir = fixtures.tmpDir();
    process.env.OPENCLAW_STATE_DIR = tmpDir;
    registerMatrix();
  });

  afterEach(() => {
    resetPluginRuntimeStateForTest();
    setActivePluginRegistry(createEmptyPluginRegistry());
  });

  it.each(["restart", "cancel"])(
    "keeps a waiting cron report in queue custody through %s",
    async (mode) => {
      const target = { channel: "matrix", to: "!room:example" };
      const sessionKey = "agent:main:matrix:group:room";
      const turn = createReplyOperation({
        sessionKey,
        sessionId: "matrix-turn",
        resetTriggered: false,
      });
      trackReplyDestination(turn, target);
      const job = makeJob({ kind: "agentTurn", message: "Daily report" });
      job.agentId = "main";
      job.delivery = { mode: "announce", ...target };
      const storePath = path.join(tmpDir, "cron", "jobs.json");
      await saveCronStore(storePath, { version: 1, jobs: [job] });
      const started = Date.now();
      const handle = claimCronRunReceiptForTest(storePath, job, started);
      const send = vi.fn().mockResolvedValue({ messageId: "report" });
      const waiting = createDeferred();
      const params = makeBaseParams({ synthesizedText: "Prepared report", runStartedAt: started });
      const controller = new AbortController();
      params.abortSignal = controller.signal;
      params.job = job;
      params.deps = { matrix: send };
      params.deliveryAttemptFence = receiptFenceForTest(handle);
      params.onLaneWait = (info) => {
        if (info?.waiting) {
          waiting.resolve();
        }
      };
      params.resolvedDelivery = makeResolvedDelivery({
        ...target,
        sessionRoute: {
          sessionKey,
          baseSessionKey: sessionKey,
          peer: { kind: "group", id: target.to },
          chatType: "group",
          from: target.to,
          to: target.to,
        },
      });
      const pending = dispatchCronDelivery(params);
      try {
        await Promise.race([waiting.promise, pending]);
        expect(send).not.toHaveBeenCalled();
        const [row] = await loadPendingDeliveries(tmpDir);
        if (!row) {
          throw new Error("Expected a queued report before delivery");
        }
        expect(row).toMatchObject({
          recoveryState: "producer_claimed",
          cronRunReceipt: { receiptId: handle.receiptId },
        });
        expect(acceptedPreparedOutboundEntries(row.preparedBatch)[0]?.payload.text).toContain(
          "Prepared report",
        );
        const recover = () =>
          recoverPendingDeliveries({
            stateDir: tmpDir,
            cfg: {},
            log: createRecoveryLog(),
            deliver: (delivery) => deliverOutboundPayloads({ ...delivery, deps: { matrix: send } }),
          });
        await recover();
        expect(send).not.toHaveBeenCalled();
        if (mode === "cancel") {
          controller.abort(new Error("cancelled by operator"));
          expect((await pending).delivered).not.toBe(true);
          expect(await loadPendingDeliveries(tmpDir)).toHaveLength(0);
          await recover();
          expect(send).not.toHaveBeenCalled();
          return;
        }
        if (!row.availableAt) {
          throw new Error("Expected a renewable producer claim");
        }
        const restarted = createDeliveryRecoveryCoordinator<QueuedDelivery>({
          maxConcurrentLanes: 4,
        });
        vi.spyOn(recoveryCoordinator, "scan").mockImplementation(restarted.scan);
        updateDeliveryQueueEntryInDatabase(
          openOpenClawStateDatabase({ env: { ...process.env, OPENCLAW_STATE_DIR: tmpDir } }),
          OUTBOUND_DELIVERY_QUEUE_NAME,
          row.id,
          (entry) => ({ ...entry, availableAt: Date.now() - 1 }),
        );
        closeOpenClawStateDatabaseForTest();
        await expect(recover()).resolves.toMatchObject({ recovered: 1 });
        expect(send).toHaveBeenCalledOnce();
        const receipt = await inspectDeliveryQueueReceipt(
          OUTBOUND_DELIVERY_QUEUE_NAME,
          row.id,
          false,
          captureDeliveryQueueStateContext(),
        );
        expect(receipt).toMatchObject({
          status: "completed",
          cronRunReceipt: { receiptId: handle.receiptId },
        });
        await recover();
        turn.complete();
        await pending;
        const retry = await dispatchCronDelivery({
          ...params,
          deliveryAttemptFence: receiptFenceForTest(handle),
        });
        expect(retry).toMatchObject({ delivered: true, deliveryError: undefined });
        expect(send).toHaveBeenCalledOnce();
      } finally {
        vi.restoreAllMocks();
        turn.complete();
        await pending;
      }
    },
  );

  it("never lets startup or reconnect impersonate a permanent live producer", async () => {
    const deliveryIntentId = "permanent-matrix-active-producer";
    await enqueueDeliveryOnce(
      {
        channel: "matrix",
        to: "!room:example",
        payloads: [{ text: "the original permanent producer owns this send" }],
        queuePolicy: "required",
        completionRetention: "permanent",
        requiresProducerClaim: true,
        maxRetries: 1,
      },
      deliveryIntentId,
      tmpDir,
    );
    const producerClaimId = await claimDeliveryPlatformSendAttempt(deliveryIntentId, tmpDir);
    if (!producerClaimId) {
      throw new Error("test invariant: permanent live producer must claim the stable row");
    }
    await reserveDeliveryAttempt(deliveryIntentId, 1, tmpDir, producerClaimId);
    const deliver = vi.fn<DeliverFn>(async () => []);

    await drainMatrixReconnect({ deliver, stateDir: tmpDir });
    await recoverPendingDeliveries({
      cfg: {} as OpenClawConfig,
      deliver,
      log: createRecoveryLog(),
      stateDir: tmpDir,
    });

    expect(deliver).not.toHaveBeenCalled();
    expect((await loadPendingDeliveries(tmpDir))[0]).toMatchObject({
      id: deliveryIntentId,
      recoveryState: "producer_claimed",
      producerClaimId,
      attemptCount: 1,
    });
  });

  it("retains permanent receipts when stable delivery is intentionally suppressed", async () => {
    const sendMatrix = vi.fn();
    const liveIntentId = "permanent-matrix-suppressed-live";

    await expect(
      deliverMatrix({
        payloads: [{ text: "" }],
        deps: { matrix: sendMatrix },
        queuePolicy: "required",
        deliveryIntentId: liveIntentId,
        completionRetention: "permanent",
        reusePendingDeliveryIntent: true,
      }),
    ).resolves.toEqual([]);
    expect(getDeliveryQueueEntryStatus(OUTBOUND_DELIVERY_QUEUE_NAME, liveIntentId, tmpDir)).toBe(
      "completed",
    );

    const recoveryIntentId = "permanent-matrix-suppressed-recovery";
    await enqueueDeliveryOnce(
      {
        channel: "matrix",
        to: "!room:example",
        payloads: [{ text: "" }],
        queuePolicy: "required",
        completionRetention: "permanent",
      },
      recoveryIntentId,
      tmpDir,
    );
    await drainMatrixReconnect({ deliver: vi.fn<DeliverFn>(async () => []), stateDir: tmpDir });
    expect(
      getDeliveryQueueEntryStatus(OUTBOUND_DELIVERY_QUEUE_NAME, recoveryIntentId, tmpDir),
    ).toBe("completed");
    expect(sendMatrix).not.toHaveBeenCalled();
  });

  it.each([
    { scope: "two replies", payloads: [{ text: "ab" }, { text: "cd" }] },
    { scope: "one split reply", payloads: [{ text: "abcd" }] },
  ])("keeps $scope pending when recovery lacks a message ID", async ({ payloads }) => {
    registerMatrix({
      ...matrixOutboundForQueueTest,
      chunker: chunkText,
      chunkerMode: "text",
      textChunkLimit: 2,
    });
    const deliveryIntentId = "cron-direct-delivery:v1:recovered-matrix-partial-no-identity";
    await enqueueDeliveryOnce(
      {
        channel: "matrix",
        to: "!room:example",
        payloads,
        queuePolicy: "required",
        completionRetention: boundedCronCompletionRetention,
      },
      deliveryIntentId,
      tmpDir,
    );
    const sendMatrix = vi
      .fn()
      .mockResolvedValueOnce({ messageId: "confirmed-recovered-message" })
      .mockResolvedValueOnce({});
    const deliver = vi.fn<DeliverFn>(async (params) =>
      deliverOutboundPayloads({ ...params, deps: { matrix: sendMatrix } }),
    );

    await drainMatrixReconnect({ deliver, stateDir: tmpDir });

    expect(sendMatrix.mock.calls.map(([, text]) => text)).toEqual(["ab", "cd"]);
    expect((await loadPendingDeliveries(tmpDir))[0]).toMatchObject({
      id: deliveryIntentId,
      recoveryState: "unknown_after_send",
      retryCount: 1,
    });
    expect(
      getDeliveryQueueEntryStatus(OUTBOUND_DELIVERY_QUEUE_NAME, deliveryIntentId, tmpDir),
    ).toBe("pending");

    await drainMatrixReconnect({ deliver, stateDir: tmpDir });
    expect(sendMatrix).toHaveBeenCalledTimes(2);
    expect(
      getDeliveryQueueEntryStatus(OUTBOUND_DELIVERY_QUEUE_NAME, deliveryIntentId, tmpDir),
    ).not.toBe("completed");
  });

  it("reuses durable Matrix media after regenerated producer files disappear", async () => {
    const deliveryIntentId = "cron-direct-delivery:v1:immutable-staged-matrix-media";
    const originalSource = path.join(tmpDir, "original-stable-media.ogg");
    const originalBytes = "original durable Matrix attachment";
    await fs.writeFile(originalSource, originalBytes);
    const staged = await stageQueuePayloadMedia({
      payloads: [{ text: "original queue-owned caption", mediaUrl: originalSource }],
      mediaAccess: { localRoots: [tmpDir] },
      maxBytes: 1024 * 1024,
      stateDir: tmpDir,
    });
    if (staged.status !== "staged") {
      throw new Error("test invariant: original producer media must be durably staged");
    }
    const spoolPath = staged.artifacts[0];
    if (!spoolPath) {
      throw new Error("test invariant: original media must have a queue-owned spool artifact");
    }
    await enqueueDeliveryOnce(
      {
        channel: "matrix",
        to: "!room:example",
        payloads: staged.payloads,
        queuePolicy: "required",
        completionRetention: boundedCronCompletionRetention,
      },
      deliveryIntentId,
      tmpDir,
      staged.mediaStageId,
    );
    const pending = (await loadPendingDeliveries(tmpDir))[0];
    expect(
      collectEntrySpoolPaths(
        pending
          ? acceptedPreparedOutboundEntries(pending.preparedBatch).map((entry) => entry.payload)
          : [],
        tmpDir,
      ),
    ).toEqual([spoolPath]);
    await fs.rm(originalSource);

    let deliveredBytes: string | undefined;
    const sendMatrix = vi.fn(
      async (_to: string, _text: string, options?: Record<string, unknown>) => {
        if (typeof options?.mediaUrl !== "string") {
          throw new Error("test invariant: Matrix must receive the original staged attachment");
        }
        deliveredBytes = await fs.readFile(options.mediaUrl, "utf8");
        return { messageId: "immutable-staged-matrix-message" };
      },
    );

    await expect(
      deliverMatrix({
        payloads: [
          {
            text: "regenerated caption must never replace queue custody",
            mediaUrl: path.join(tmpDir, "missing-regenerated-producer-media.ogg"),
          },
        ],
        deps: { matrix: sendMatrix },
        queuePolicy: "required",
        deliveryIntentId,
        completionRetention: boundedCronCompletionRetention,
        reusePendingDeliveryIntent: true,
      }),
    ).resolves.toMatchObject([{ messageId: "immutable-staged-matrix-message" }]);

    expect(sendMatrix).toHaveBeenCalledOnce();
    expect(sendMatrix).toHaveBeenCalledWith(
      "!room:example",
      "original queue-owned caption",
      expect.objectContaining({ mediaUrl: spoolPath }),
    );
    expect(deliveredBytes).toBe(originalBytes);
    expect(
      getDeliveryQueueEntryStatus(OUTBOUND_DELIVERY_QUEUE_NAME, deliveryIntentId, tmpDir),
    ).toBe("completed");
    await expect(fs.stat(spoolPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("retains a completed stable receipt after fully successful best-effort delivery", async () => {
    const sendMatrix = vi.fn().mockResolvedValue({ messageId: "stable-best-effort-message" });
    const deliveryIntentId = "cron-direct-delivery:v1:best-effort-stable-completion";
    const params = matrixRequest({
      payloads: [{ text: "best-effort send once" }],
      deps: { matrix: sendMatrix },
      bestEffort: true,
      queuePolicy: "best_effort" as const,
      deliveryIntentId,
      completionRetention: boundedCronCompletionRetention,
      reusePendingDeliveryIntent: true,
    });

    await expect(deliverOutboundPayloads(params)).resolves.toMatchObject([
      { messageId: "stable-best-effort-message" },
    ]);
    expect(
      getDeliveryQueueEntryStatus(OUTBOUND_DELIVERY_QUEUE_NAME, deliveryIntentId, tmpDir),
    ).toBe("completed");
    await expect(deliverOutboundPayloads(params)).resolves.toEqual([]);
    expect(sendMatrix).toHaveBeenCalledOnce();
  });

  it("holds one live claim while concurrent producers reuse a stable pending intent", async () => {
    let resolveSend!: (value: { messageId: string }) => void;
    const { promise: sendStarted, resolve: notifySendStarted } = createDeferred();
    const sendMatrix = vi.fn(
      () =>
        new Promise<{ messageId: string }>((resolve) => {
          resolveSend = resolve;
          notifySendStarted();
        }),
    );
    const deliveryIntentId = "cron-direct-delivery:v1:concurrent-stable-completion";
    const params = matrixRequest({
      payloads: [{ text: "send exactly once" }],
      deps: { matrix: sendMatrix },
      queuePolicy: "required" as const,
      deliveryIntentId,
      completionRetention: boundedCronCompletionRetention,
      reusePendingDeliveryIntent: true,
    });

    const first = deliverOutboundPayloads(params);
    await sendStarted;
    const recoveryDeliver = vi.fn<DeliverFn>(async () => []);
    await drainMatrixReconnect({ deliver: recoveryDeliver, stateDir: tmpDir });
    expect(recoveryDeliver).not.toHaveBeenCalled();
    expect(sendMatrix).toHaveBeenCalledOnce();
    const concurrentReplay = deliverOutboundPayloads(params);
    expect(sendMatrix).toHaveBeenCalledOnce();
    resolveSend({ messageId: "concurrent-stable-message" });
    await expect(first).resolves.toMatchObject([{ messageId: "concurrent-stable-message" }]);
    await expect(concurrentReplay).resolves.toEqual([]);
    expect(
      getDeliveryQueueEntryStatus(OUTBOUND_DELIVERY_QUEUE_NAME, deliveryIntentId, tmpDir),
    ).toBe("completed");
  });

  it("never acknowledges route-only metadata as a platform message identity", async () => {
    const sendMatrix = vi.fn().mockResolvedValue({ messageId: "", toJid: "!route-only:example" });
    const deliveryIntentId = "cron-direct-delivery:v1:no-platform-identity";
    const params = matrixRequest({
      payloads: [{ text: "provider returned no message identity" }],
      deps: { matrix: sendMatrix },
      queuePolicy: "required" as const,
      deliveryIntentId,
      completionRetention: boundedCronCompletionRetention,
      reusePendingDeliveryIntent: true,
    });

    await expect(deliverOutboundPayloads(params)).resolves.toEqual([]);
    expect(
      getDeliveryQueueEntryStatus(OUTBOUND_DELIVERY_QUEUE_NAME, deliveryIntentId, tmpDir),
    ).toBe("pending");
    expect((await loadPendingDeliveries(tmpDir))[0]).toMatchObject({
      id: deliveryIntentId,
      recoveryState: "unknown_after_send",
    });
    await expect(deliverOutboundPayloads(params)).rejects.toThrow(
      `Stable delivery intent is already queued: ${deliveryIntentId}`,
    );
    expect(sendMatrix).toHaveBeenCalledOnce();
  });

  it("never completes live Matrix batches when any platform send lacks an identity", async () => {
    const sendMatrix = vi
      .fn()
      .mockResolvedValueOnce({ messageId: "confirmed-live-message" })
      .mockResolvedValueOnce({});
    const deliveryIntentId = "cron-direct-delivery:v1:live-matrix-partial-no-identity";
    const params = matrixRequest({
      payloads: [{ text: "confirmed recipient message" }, { text: "ambiguous message" }],
      deps: { matrix: sendMatrix },
      queuePolicy: "required" as const,
      deliveryIntentId,
      completionRetention: boundedCronCompletionRetention,
      reusePendingDeliveryIntent: true,
    });

    await expect(deliverOutboundPayloads(params)).rejects.toThrow(
      "platform send returned no delivery identity for part of the delivery batch",
    );
    expect(sendMatrix).toHaveBeenCalledTimes(2);
    expect((await loadPendingDeliveries(tmpDir))[0]).toMatchObject({
      id: deliveryIntentId,
      recoveryState: "unknown_after_send",
      retryCount: 1,
    });
    expect(
      getDeliveryQueueEntryStatus(OUTBOUND_DELIVERY_QUEUE_NAME, deliveryIntentId, tmpDir),
    ).toBe("pending");

    await expect(deliverOutboundPayloads(params)).rejects.toThrow(
      `Stable delivery intent is already queued: ${deliveryIntentId}`,
    );
    expect(sendMatrix).toHaveBeenCalledTimes(2);
    expect(
      getDeliveryQueueEntryStatus(OUTBOUND_DELIVERY_QUEUE_NAME, deliveryIntentId, tmpDir),
    ).not.toBe("completed");
  });

  it("removes an unsent queue intent when the caller cancels after publication", async () => {
    const controller = new AbortController();
    const sendMatrix = vi.fn();

    await expect(
      deliverMatrix({
        payloads: [{ text: "cancel before provider dispatch" }],
        deps: { matrix: sendMatrix },
        queuePolicy: "required",
        abortSignal: controller.signal,
        onDeliveryIntent: () =>
          controller.abort(new DOMException("Operator cancelled delivery", "AbortError")),
      }),
    ).rejects.toMatchObject({ message: "Operation aborted", queueCustody: "released" });

    expect(sendMatrix).not.toHaveBeenCalled();
    expect(await loadPendingDeliveries(tmpDir)).toEqual([]);
  });

  it("retries a stable delivery intent only after a proven pre-dispatch failure", async () => {
    const notDispatchedError = new PlatformMessageNotDispatchedError(
      "provider disconnected before dispatch",
      { cause: new Error("connect ECONNREFUSED") },
    );
    const sendMatrix = vi
      .fn()
      .mockRejectedValueOnce(notDispatchedError)
      .mockResolvedValueOnce({ messageId: "recovered-stable-message" });
    const deliveryIntentId = "cron-direct-delivery:v1:safe-retry";
    const params = matrixRequest({
      payloads: [{ text: "safe retry" }],
      deps: { matrix: sendMatrix },
      queuePolicy: "required" as const,
      deliveryIntentId,
      completionRetention: boundedCronCompletionRetention,
      reusePendingDeliveryIntent: true,
    });

    await expect(deliverOutboundPayloads(params)).rejects.toThrow(
      "provider disconnected before dispatch",
    );
    expect((await loadPendingDeliveries(tmpDir))[0]).toMatchObject({
      id: deliveryIntentId,
      retryCount: 1,
    });
    expect((await loadPendingDeliveries(tmpDir))[0]?.recoveryState).toBeUndefined();
    await expect(deliverOutboundPayloads(params)).resolves.toMatchObject([
      { messageId: "recovered-stable-message" },
    ]);
    expect(
      getDeliveryQueueEntryStatus(OUTBOUND_DELIVERY_QUEUE_NAME, deliveryIntentId, tmpDir),
    ).toBe("completed");
    expect(sendMatrix).toHaveBeenCalledTimes(2);
  });

  it("does not retain a pre-send suppression across an ambiguous crash boundary", async () => {
    const auditEvents: TrustedMessageAuditEvent[] = [];
    const unsubscribe = onTrustedMessageAuditEvent((event) => auditEvents.push(event));
    const sendMatrix = vi.fn().mockRejectedValueOnce(new Error("ambiguous provider failure"));

    await expect(
      deliverMatrix({
        payloads: [{ text: "NO_REPLY" }, { text: "visible" }],
        deps: { matrix: sendMatrix },
        queuePolicy: "required",
      }),
    ).rejects.toThrow("ambiguous provider failure");

    const beforeDrain = await loadPendingDeliveries(tmpDir);
    expect(beforeDrain).toHaveLength(1);
    expect(beforeDrain[0]?.recoveryState).toBe("unknown_after_send");

    const deliver = vi.fn<DeliverFn>(async () => {});
    await drainMatrixReconnect({ deliver, stateDir: tmpDir });
    unsubscribe();

    expect(deliver).not.toHaveBeenCalled();
    expect(auditEvents.map((event) => event.outcome)).toEqual([
      "queued",
      "queued",
      "platform_started",
      "unknown",
      "unknown",
    ]);
    expect(auditEvents.slice(-2).map((event) => event.resultCount)).toEqual([0, 0]);
  });

  const attemptProvenNotSentSend = async (
    error: Error,
    thrown: string,
    extra: Partial<Parameters<typeof deliverOutboundPayloads>[0]>,
  ) => {
    const failure = await deliverMatrix({
      payloads: [{ text: "first" }],
      deps: { matrix: vi.fn().mockRejectedValueOnce(error) },
      queuePolicy: "required",
      ...extra,
    }).catch((caught: unknown) => caught);
    expect(failure).toMatchObject({ message: expect.stringContaining(thrown) });
    return failure;
  };

  const connectRefusedError = () =>
    Object.assign(new Error("connect ECONNREFUSED"), {
      code: "ECONNREFUSED",
      syscall: "connect",
    });

  it.each([["a proven pre-connect failure", connectRefusedError(), "ECONNREFUSED"]])(
    "dead-letters a caller-owned entry after %s",
    async (_label, error, thrown) => {
      const failure = await attemptProvenNotSentSend(error, thrown, {
        deliveryRetryOwner: "caller",
      });
      expect(isOutboundDeliveryError(failure) && failure.queueCustody).toBe("released");

      // The caller received the proven-not-sent error and owns the retry; a
      // pending row here is what produced duplicate sends.
      expect(await loadPendingDeliveries(tmpDir)).toHaveLength(0);

      const recoverySendMatrix = vi.fn();
      const deliver = vi.fn<DeliverFn>(async (params) =>
        deliverOutboundPayloads({ ...params, deps: { matrix: recoverySendMatrix } }),
      );
      await drainMatrixReconnect({ deliver, stateDir: tmpDir });

      expect(deliver).not.toHaveBeenCalled();
      expect(recoverySendMatrix).not.toHaveBeenCalled();
    },
  );

  it.each([["a caller that only reports the failure", {}]])(
    "replays %s after a proven pre-connect failure clears send evidence",
    async (_label, extra) => {
      const failure = await attemptProvenNotSentSend(connectRefusedError(), "ECONNREFUSED", extra);
      expect(isOutboundDeliveryError(failure) && failure.queueCustody).toBe("held");

      // Neither entry has a caller that resends: reusable intents belong to the
      // queue, and CLI/RPC callers only report the error. Both must stay pending
      // with cleared send evidence so recovery can replay them.
      const beforeDrain = await loadPendingDeliveries(tmpDir);
      expect(beforeDrain).toHaveLength(1);
      expect(beforeDrain[0]).toMatchObject({
        retryCount: 1,
        lastError: expect.stringContaining("ECONNREFUSED"),
      });
      expect(beforeDrain[0]?.recoveryState).toBeUndefined();
      expect(beforeDrain[0]?.platformSendStartedAt).toBeUndefined();

      const recoverySendMatrix = vi.fn().mockResolvedValueOnce({ messageId: "recovered" });
      const deliver = vi.fn<DeliverFn>(async (params) =>
        deliverOutboundPayloads({ ...params, deps: { matrix: recoverySendMatrix } }),
      );
      await drainMatrixReconnect({ deliver, stateDir: tmpDir });

      expect(deliver).toHaveBeenCalledOnce();
      expect(recoverySendMatrix).toHaveBeenCalledOnce();
      expect(await loadPendingDeliveries(tmpDir)).toHaveLength(0);
    },
  );
  it("keeps an adapter-selected thread across the actual Cron batch", async () => {
    const threads: Array<string | number | null | undefined> = [];
    registerMatrix({
      deliveryMode: "direct",
      sendText: async ({ threadId, onPlatformSendDispatch }) => {
        await onPlatformSendDispatch?.();
        threads.push(threadId);
        const result = { channel: "matrix" as const, messageId: `part-${threads.length}` };
        return {
          ...result,
          receipt: createMessageReceiptFromOutboundResults({
            results: [result],
            threadId: "adapter-created-thread",
          }),
        };
      },
      adoptTargetFromDelivery: ({ result }) =>
        result.receipt?.threadId ? { threadId: result.receipt.threadId } : null,
    });
    expect(
      await sendCronAnnouncePayloadStrict({
        deps: {},
        cfg: {},
        agentId: "main",
        jobId: "live-adapter-thread",
        target: { channel: "matrix", to: "!room:example" },
        payload: [{ text: "thread starter" }, { text: "same-thread continuation" }],
        abortSignal: new AbortController().signal,
      }),
    ).toMatchObject({ status: "sent" });
    expect(threads).toEqual([undefined, "adapter-created-thread"]);
  });

  it.each([
    {
      name: "busy topic",
      busy: "-100123",
      reportedChat: -100123,
      confirmed: true,
      retargeted: false,
    },
    {
      name: "unrelated busy chat",
      busy: "-100456",
      reportedChat: -100123,
      confirmed: true,
      retargeted: false,
    },
    {
      name: "wrong prepared chat",
      busy: "-100123",
      reportedChat: -100999,
      confirmed: false,
      retargeted: false,
    },
    { name: "correct chat", reportedChat: -100123, confirmed: true, retargeted: false },
    { name: "operator retarget", reportedChat: -100123, confirmed: true, retargeted: true },
    { name: "wrong chat", reportedChat: -100999, confirmed: false, retargeted: false },
  ])(
    "confirms Telegram from actual lookup evidence: $name",
    async ({ reportedChat, confirmed, retargeted, busy }) => {
      for (const key of [
        "ALL_PROXY",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "OPENCLAW_PROXY_URL",
        "OPENCLAW_PROXY_ACTIVE",
      ]) {
        vi.stubEnv(key, undefined);
        vi.stubEnv(key.toLowerCase(), undefined);
      }
      vi.stubEnv("NO_PROXY", "127.0.0.1,localhost,::1");
      vi.stubEnv("no_proxy", "127.0.0.1,localhost,::1");
      const requests: Array<{ method: string; fields: Record<string, unknown> }> = [];
      let retarget: (() => Promise<unknown>) | undefined;
      let cron: CronService | undefined;
      const server = createServer((request, response) => {
        void (async () => {
          const url = new URL(request.url ?? "/", "http://localhost");
          const fields =
            request.method === "GET"
              ? Object.fromEntries(url.searchParams)
              : (JSON.parse((await buffer(request)).toString("utf8")) as Record<string, unknown>);
          const method = url.pathname.split("/").at(-1) ?? "";
          if (busy === "-100456" && method === "getChat") {
            await new Promise<void>((resolve) => {
              setTimeout(resolve, 1200);
            });
          }
          requests.push({ method, fields });
          if (method === "sendMessage") {
            await retarget?.();
          }
          const result =
            method === "getChat"
              ? { id: -100123, type: "supergroup", title: "Operations", username: "opsupdates" }
              : method === "getMe"
                ? { id: 123456, is_bot: true, first_name: "Fixture", username: "fixture_bot" }
                : method === "sendMessage"
                  ? {
                      message_id: 501,
                      date: 1700000000,
                      text: fields.text,
                      chat: { id: reportedChat, type: "supergroup", title: "Operations" },
                      message_thread_id: fields.message_thread_id,
                    }
                  : undefined;
          if (result === undefined) {
            replyJson(
              response,
              { ok: false, error_code: 400, description: `Unexpected fixture method ${method}` },
              400,
            );
          } else {
            replyJson(response, { ok: true, result });
          }
        })().catch((error: unknown) =>
          response.destroy(error instanceof Error ? error : new Error(String(error))),
        );
      });
      const http = await listenLoopback(server);
      const turn = createReplyOperation({
        sessionKey: "agent:main:telegram:group:" + busy,
        sessionId: "topic",
        resetTriggered: false,
      });
      if (busy) {
        trackReplyDestination(turn, { channel: "telegram", to: busy, threadId: 71 });
      }
      try {
        const { telegramPlugin } = await loadBundledPluginFacade<{ telegramPlugin: ChannelPlugin }>(
          {
            pluginId: "telegram",
            artifactBasename: "api.ts",
          },
        );
        setActivePluginRegistry(
          createTestRegistry([{ pluginId: "telegram", source: "test", plugin: telegramPlugin }]),
        );
        const target = {
          channel: "telegram" as const,
          to: "https://t.me/OPSUpdates",
          threadId: 71,
        };
        const storedJob = makeJob({ kind: "agentTurn", message: "Resolve recipient once" });
        const startedAt = Date.now();
        storedJob.agentId = "main";
        storedJob.enabled = false;
        storedJob.delivery = { mode: "announce", channel: target.channel, to: target.to };
        storedJob.state = {
          lastRunAtMs: startedAt,
          lastRunStatus: "ok",
          lastDelivered: false,
          lastDeliveryStatus: "not-delivered",
        };
        const storePath = path.join(tmpDir, "cron", "jobs.json");
        await saveCronStore(storePath, { version: 1, jobs: [storedJob] });
        const handle = claimCronRunReceiptForTest(storePath, storedJob, startedAt);
        cron = new CronService(cronTestDeps({ storePath, cronEnabled: false }));
        if (retargeted) {
          retarget = () =>
            cron!.update(storedJob.id, {
              delivery: { mode: "announce", channel: "telegram", to: "-100777" },
            });
        }
        const receipts = vi.fn();
        const states: string[] = [];
        const cfg = {
          channels: {
            telegram: {
              botToken: "123456:source-prep-fixture",
              richMessages: false,
              apiRoot: http.url,
            },
          },
        };
        let held = false;
        const result = await sendCronAnnouncePayloadStrict({
          cfg,
          beforeQueuedSend: busy
            ? (signal) =>
                prepareCronDeliveryConversation(
                  {
                    cfgWithAgentDefaults: cfg,
                    job: storedJob,
                    resolvedDelivery: { ok: true, mode: "explicit", ...target },
                    onLaneWait: (info) => {
                      if (info?.waiting && info.stage === "delivery-conversation") {
                        held = true;
                        expect(requests.some((r) => r.method === "sendMessage")).toBe(false);
                        turn.complete();
                      }
                    },
                  },
                  signal,
                )
            : undefined,
          deps: {},
          agentId: "main",
          jobId: storedJob.id,
          target,
          payload: { text: "Operations: backup completed." },
          abortSignal: new AbortController().signal,
          completion: {
            job: storedJob,
            runStartedAt: startedAt,
            deliveryAttemptFence: receiptFenceForTest(handle),
          },
          onDeliveryReceipt: receipts,
          onDeliveryState: (state) => states.push(state),
        }).then(
          (value) => ({ value }),
          (error: unknown) => ({ error }),
        );
        expect(held).toBe(busy === "-100123");
        expect(requests.filter(({ method }) => method !== "getMe")).toMatchObject([
          { method: "getChat", fields: { chat_id: "@OPSUpdates" } },
          { method: "sendMessage", fields: { chat_id: "-100123", message_thread_id: 71 } },
        ]);
        expect(receipts).toHaveBeenCalledWith(
          expect.objectContaining({ to: String(reportedChat), messageId: "501" }),
        );
        const retained = await inspectDeliveryQueueReceipt(
          OUTBOUND_DELIVERY_QUEUE_NAME,
          buildDirectCronDeliveryIdempotencyKey({
            jobId: storedJob.id,
            runStartedAt: startedAt,
            delivery: target,
          }),
          false,
          captureDeliveryQueueStateContext(),
        );
        if (confirmed) {
          expect(retained.cronRunReceipt).toMatchObject({
            receiptId: handle.receiptId,
            resolvedTarget: { requestedTo: "https://t.me/OPSUpdates", canonicalTo: "-100123" },
          });
        } else {
          expect(retained.status).not.toBe("completed");
        }
        const current = await cron.readJob(storedJob.id);
        expect(current?.delivery?.to).toBe(retargeted ? "-100777" : "-100123");
        expect(current?.state).toMatchObject({
          lastRunAtMs: startedAt,
          lastRunStatus: "ok",
          lastDelivered: confirmed && !retargeted,
          lastDeliveryStatus: confirmed && !retargeted ? "delivered" : "not-delivered",
        });
        if (confirmed) {
          expect(result).toMatchObject({ value: { status: "sent" } });
          expect(states).toContain("delivered");
        } else {
          expect(result).toHaveProperty("error");
          expect(states).not.toContain("delivered");
        }
      } finally {
        turn.complete();
        cron?.stop();
        await cron?.waitForIdle();
        vi.unstubAllEnvs();
        await http.close();
      }
    },
  );
});
