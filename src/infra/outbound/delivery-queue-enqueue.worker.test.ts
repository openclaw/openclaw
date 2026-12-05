import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { observeHostDataSql } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { createChannelIngressQueue } from "../../channels/message/ingress-queue.js";
import {
  closeOpenClawStateDatabaseAsync,
  openOpenClawStateDatabase,
} from "../../state/openclaw-state-db.js";
import { outboundDeliveryNotifications } from "../delivery-queue-cache.js";
import { createInitialDeliveryProducerClaim } from "../delivery-queue-sqlite-claim.kernel.js";
import { captureDeliveryQueueStateContext } from "../delivery-queue-sqlite.js";
import {
  getDeliveryQueueEntryStatus,
  seedDeliveryQueueEntry,
} from "../delivery-queue-sqlite.test-support.js";
import { executeDeliveryQueueOperation } from "../delivery-queue-worker-store.js";
import { createSqliteWorkerWriteAdmission } from "../sqlite-worker-store.js";
import { createDeliveryQueueMediaRetention } from "./delivery-queue-media-staging.js";
import {
  DELIVERY_QUEUE_MEDIA_STAGING_QUEUE_NAME as MEDIA_STAGE_QUEUE,
  LEGACY_OUTBOUND_DELIVERY_QUEUE_NAME as LEGACY_QUEUE,
  OUTBOUND_DELIVERY_QUEUE_NAME,
  OUTBOUND_DELIVERY_PREPARATION_QUEUE_NAME as PREPARATION_QUEUE,
} from "./delivery-queue-namespaces.js";
import { canReplayAmbiguousFinalText } from "./delivery-queue-recovery-policy.js";
import { recoverPendingDeliveries } from "./delivery-queue-recovery.js";
import {
  claimDeliveryPlatformSendAttempt,
  loadPendingDelivery,
  reserveDeliveryAttempt,
  enqueueDelivery,
  enqueueDeliveryOnce,
  enqueuePreparedDeliveryOnce,
  markDeliveryPlatformSendDispatched,
} from "./delivery-queue-storage.js";
import type { StableDeliveryPreparation } from "./delivery-queue-storage.types.js";
import { holdEnqueueReply } from "./delivery-queue-worker-reply.test-support.js";
import {
  createRecoveryLog,
  setQueuedEntryState,
  installDeliveryQueueTmpDirHooks,
  readQueuedEntry,
} from "./delivery-queue.test-helpers.js";
import { createUnmodifiedPreparedOutboundBatch } from "./prepared-batch.js";

const payload = { channel: "matrix", to: "!synthetic:example", payloads: [{ text: "original" }] };

describe("outbound enqueue worker", () => {
  const fixtures = installDeliveryQueueTmpDirHooks();
  afterEach(() => {
    outboundDeliveryNotifications.onEnqueued = () => {};
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  const openState = (stateDir: string) =>
    openOpenClawStateDatabase({ env: { ...process.env, OPENCLAW_STATE_DIR: stateDir } });
  const status = (queue: string, id: string) =>
    getDeliveryQueueEntryStatus(queue, id, fixtures.tmpDir());
  const seed = (queueName: string, entry: Parameters<typeof seedDeliveryQueueEntry>[0]["entry"]) =>
    seedDeliveryQueueEntry({ queueName, entry, stateDir: fixtures.tmpDir() });

  it("keeps the event loop responsive under a held writer and captures JSON custody and state before yielding", async () => {
    const stateDir = fixtures.tmpDir();
    const { db } = openState(stateDir);
    await enqueueDelivery(payload, stateDir);
    const enqueued = vi.fn();
    outboundDeliveryNotifications.onEnqueued = enqueued;
    const reply = holdEnqueueReply();
    const channelData = {
      date: new Date("2026-09-01T00:00:00.000Z"),
      finite: Number.NaN,
      absent: undefined,
      callable: () => "process local",
      custom: {
        toJSON: () => {
          process.env.OPENCLAW_STATE_DIR = path.join(stateDir, "serializer-state");
          return { canonical: true };
        },
      },
      nested: { value: "before" },
    };
    const input = { ...payload, payloads: [{ text: "before", channelData }] };
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
    db.exec("BEGIN IMMEDIATE");
    let settled = false;
    const before = Date.now();
    const enqueue = enqueueDelivery(input).finally(() => {
      settled = true;
    });
    input.payloads[0]!.text = "after";
    channelData.nested.value = "after";
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(stateDir, "other-state"));
    try {
      await Promise.race([
        reply.posted,
        enqueue.then(() => {
          throw new Error("Enqueue bypassed the held worker writer");
        }),
      ]);
      await setImmediate();
      expect([settled, enqueued.mock.calls]).toEqual([false, []]);
      db.exec("COMMIT");
      expect(await reply.held).toBe("created");
      expect(enqueued).toHaveBeenCalledExactlyOnceWith(stateDir);
      reply.release();
      const id = await enqueue;
      const stored = readQueuedEntry(stateDir, id);
      expect(stored.enqueuedAt).toBeGreaterThanOrEqual(before);
      const serializedData = {
        date: "2026-09-01T00:00:00.000Z",
        finite: null,
        custom: { canonical: true },
        nested: { value: "before" },
      };
      expect(stored.preparedBatch).toMatchObject({
        entries: [{ payload: { text: "before", channelData: serializedData } }],
      });
      expect(JSON.stringify(stored)).not.toMatch(/callable|absent/);
      expect(reply.attempts()).toBe(1);
    } finally {
      if (db.isTransaction) {
        db.exec("ROLLBACK");
      }
      reply.release();
      await enqueue;
      reply.restore();
    }
  });

  it("publishes the prepared reply and completes only its current input claim in one commit", async () => {
    const stateDir = fixtures.tmpDir();
    const channel = "telegram",
      accountId = "bot",
      id = "command";
    const queue = createChannelIngressQueue({ channelId: channel, accountId, stateDir });
    await queue.enqueue(id, { text: "/model next" });
    const original = (await queue.claim(id))!;
    await queue.release(original, { recordAttempt: false });
    const current = (await queue.claim(id))!;
    const page = (plainText: string) => ({
      plainText,
      sourceText: plainText,
      sourceTextMode: "markdown" as const,
    });
    const entry = {
      id: "answer",
      channel,
      accountId,
      to: "123",
      retryAmbiguousFinalText: true,
      preparedBatch: {
        schemaVersion: 1,
        sourcePayloadCount: 1,
        entries: [
          {
            ...createUnmodifiedPreparedOutboundBatch([{ text: "First. Second. Third." }])
              .entries[0],
            preparedText: {
              remaining: [
                { ...page("First. Second."), fallback: [page("First. "), page("Second.")] },
                page("Third."),
              ],
              accepted: 0,
            },
          },
        ],
      },
      ...createInitialDeliveryProducerClaim(),
      enqueuedAt: 1,
      retryCount: 0,
      attemptCount: 0,
    };
    const context = captureDeliveryQueueStateContext(stateDir);
    const rejectedCommit = vi.fn();
    const publish = (token: string, cancelBeforeCommit = false) =>
      executeDeliveryQueueOperation(
        context,
        stateDir,
        {
          type: "deliveryQueue.enqueue",
          input: {
            kind: "command-reply",
            entryJson: JSON.stringify(entry),
            ingress: { id, token },
          },
        },
        {
          createAdmission: createSqliteWorkerWriteAdmission(
            ({ stage }) => {
              if (stage === "commit" && cancelBeforeCommit) {
                rejectedCommit();
                throw new Error("Ingress cancelled before commit");
              }
            },
            [context.workerContext.admission.databasePath],
          ),
        },
      );

    // The insert runs before claim completion. A lost token must roll it back,
    // leaving exactly the newer owner able to replay the command.
    expect(await publish(original.claim.token)).toMatchObject({ status: "not-published" });
    expect(status(OUTBOUND_DELIVERY_QUEUE_NAME, entry.id)).toBeUndefined();
    // Cancellation at the commit grant rolls back *both* staged writes.
    expect(await publish(current.claim.token, true)).toMatchObject({ status: "not-published" });
    expect(rejectedCommit).toHaveBeenCalledOnce();
    expect(status(OUTBOUND_DELIVERY_QUEUE_NAME, entry.id)).toBeUndefined();
    expect(await queue.listClaims()).toMatchObject([{ id, claim: { token: current.claim.token } }]);

    expect(await publish(current.claim.token)).toBe("created");
    expect(await queue.enqueue(id, {})).toMatchObject({ kind: "completed" });
    const stored = readQueuedEntry(stateDir, entry.id);
    expect(JSON.stringify(stored)).not.toContain(current.claim.token);
    expect(stored.preparedBatch).toMatchObject({
      entries: [{ payload: { text: "First. Second. Third." } }],
    });

    await reserveDeliveryAttempt(entry.id, 5, stateDir, entry.producerClaimId);
    await markDeliveryPlatformSendDispatched(entry.id, stateDir, undefined, entry.producerClaimId);
    const first = (await loadPendingDelivery(entry.id, stateDir))!;
    expect(canReplayAmbiguousFinalText(first)).toBe(true);
    setQueuedEntryState(stateDir, entry.id, { retryCount: 0, availableAt: Date.now() - 1 });
    const claim = (await claimDeliveryPlatformSendAttempt(
      entry.id,
      stateDir,
      first.platformSendStartedAt,
      entry.producerClaimId,
      context,
      true,
    ))!;
    expect((await reserveDeliveryAttempt(entry.id, 2, stateDir, claim)).status).toBe("reserved");
    await markDeliveryPlatformSendDispatched(entry.id, stateDir, undefined, claim);
    const checkpoint = (
      claimId: string,
      deliveredText = "First. ",
      position = 0,
      messageId: string | null = "42",
    ) =>
      executeDeliveryQueueOperation(undefined, stateDir, {
        type: "deliveryQueue.mutateOutbound",
        input: {
          kind: "page-result",
          id: entry.id,
          expectedPlatformSendAttemptId: claimId,
          position,
          deliveredText,
          messageId: messageId ?? undefined,
        },
      });
    await expect(checkpoint("replaced-owner")).rejects.toThrow("claim was lost");
    await expect(checkpoint(claim, "Third.")).rejects.toThrow("does not match");
    expect(await checkpoint(claim)).toBe(2);
    await closeOpenClawStateDatabaseAsync();
    const reopened = readQueuedEntry(stateDir, entry.id);
    expect(reopened).toMatchObject({
      recoveryState: "producer_claimed",
      attemptCount: 2,
      preparedBatch: {
        entries: [
          {
            payload: { text: "Second.\nThird." },
            preparedText: {
              accepted: 1,
              lastMessageId: "42",
              remaining: [{ plainText: "Second." }, { plainText: "Third." }],
            },
          },
        ],
      },
      renderedBatchPlan: { items: [{ text: "Second.\nThird." }] },
    });
    expect(JSON.stringify(reopened)).not.toContain("First.");
    await markDeliveryPlatformSendDispatched(entry.id, stateDir, undefined, claim);
    expect(canReplayAmbiguousFinalText((await loadPendingDelivery(entry.id, stateDir))!)).toBe(
      false,
    );
    expect(await checkpoint(claim, "Second.", 1, null)).toBe(1);
    await closeOpenClawStateDatabaseAsync();
    expect(readQueuedEntry(stateDir, entry.id)).toMatchObject({
      preparedBatch: {
        entries: [
          {
            payload: { text: "Third." },
            preparedText: { accepted: 1, skipped: 1, lastMessageId: "42" },
          },
        ],
      },
      renderedBatchPlan: { items: [{ text: "Third." }] },
    });
    await markDeliveryPlatformSendDispatched(entry.id, stateDir, undefined, claim);
    expect(await checkpoint(claim, "Third.", 2, "44")).toBe(0);
    expect(readQueuedEntry(stateDir, entry.id)).toMatchObject({
      preparedBatch: {
        entries: [
          {
            payload: { text: "" },
            preparedText: { accepted: 2, skipped: 1, lastMessageId: "44", remaining: [] },
          },
        ],
      },
      renderedBatchPlan: { items: [] },
    });
  });

  it("settles the last confirmed page after a crash at the attempt ceiling", async () => {
    const stateDir = fixtures.tmpDir(),
      id = "last-receipt",
      text = "LAST";
    const producer = createInitialDeliveryProducerClaim();
    const batch = createUnmodifiedPreparedOutboundBatch([{ text }]);
    const prepared = batch.entries[0];
    if (prepared?.status !== "accepted") {
      throw new Error("missing accepted fixture");
    }
    prepared.preparedText = {
      accepted: 1,
      remaining: [{ plainText: text, sourceText: text, sourceTextMode: "markdown" }],
    };
    const row = {
      id,
      channel: "telegram",
      to: "123",
      enqueuedAt: 1,
      retryCount: 0,
      attemptCount: 2,
      maxRetries: 2,
      retryAmbiguousFinalText: true,
      preparedBatch: batch,
      ...producer,
    };
    seed(OUTBOUND_DELIVERY_QUEUE_NAME, row);
    await markDeliveryPlatformSendDispatched(id, stateDir, undefined, producer.producerClaimId);
    await executeDeliveryQueueOperation(undefined, stateDir, {
      type: "deliveryQueue.mutateOutbound",
      input: {
        kind: "page-result",
        id,
        expectedPlatformSendAttemptId: producer.producerClaimId,
        position: 1,
        deliveredText: text,
        messageId: "44",
      },
    });
    await closeOpenClawStateDatabaseAsync();
    setQueuedEntryState(stateDir, id, { retryCount: 0, availableAt: Date.now() - 1 });
    const deliver = vi.fn(async () => []),
      log = createRecoveryLog();
    const summary = await recoverPendingDeliveries({ cfg: {}, stateDir, deliver, log }, deliver);
    expect(summary).toMatchObject({ recovered: 1, failed: 0, skippedMaxRetries: 0 });
    expect(deliver).not.toHaveBeenCalled();
    expect(status(OUTBOUND_DELIVERY_QUEUE_NAME, id)).toBeUndefined();
  });

  it("admits a cold enqueue without host data SQL", async () => {
    const stateDir = fixtures.tmpDir();
    openState(stateDir);
    await closeOpenClawStateDatabaseAsync();
    const context = captureDeliveryQueueStateContext(stateDir);
    const sql = observeHostDataSql();
    let id: string;
    try {
      id = await enqueueDelivery(payload, undefined, undefined, context);
      expect(sql.calls.map((call) => call.mock.calls.length)).toEqual([0, 0, 0, 0, 0, 0]);
    } finally {
      sql.restore();
    }
    expect(readQueuedEntry(stateDir, id!).to).toBe(payload.to);
  });

  it("preserves JSON rejection before worker dispatch", async () => {
    const reply = holdEnqueueReply();
    try {
      await expect(
        enqueueDelivery(
          { ...payload, payloads: [{ channelData: { invalid: 1n } }] },
          fixtures.tmpDir(),
        ),
      ).rejects.toThrow(/BigInt/);
      expect(reply.attempts()).toBe(0);
    } finally {
      reply.restore();
    }
  });

  it("keeps stages on conflicts and atomically consumes only a matching preparation", async () => {
    const stateDir = fixtures.tmpDir();
    const enqueued = vi.fn();
    outboundDeliveryNotifications.onEnqueued = enqueued;
    const id = "enqueue-preparation";
    const stage = await createDeliveryQueueMediaRetention([], "outbound-media-stage", stateDir);
    seed(LEGACY_QUEUE, { id: "legacy-owner", enqueuedAt: Date.now(), retryCount: 0 });
    expect(await enqueueDeliveryOnce(payload, "legacy-owner", stateDir, stage)).toEqual({
      id: "legacy-owner",
      created: false,
    });
    expect(status(MEDIA_STAGE_QUEUE, stage)).toBe("pending");
    await expect(enqueueDeliveryOnce(payload, "missing-stage", stateDir, "absent")).rejects.toThrow(
      "media stage expired",
    );
    const preparation: StableDeliveryPreparation = {
      id,
      enqueuedAt: Date.now(),
      retryCount: 0,
      attemptCount: 0,
      preparationState: "prepared",
      preparationOwnerId: "owner",
      preparationLeaseExpiresAt: Date.now() + 60_000,
    };
    seed(PREPARATION_QUEUE, preparation);
    const publish = (owner = preparation, mediaStage = stage) =>
      enqueuePreparedDeliveryOnce(payload, id, owner, stateDir, mediaStage);
    await expect(publish({ ...preparation, preparationOwnerId: "stale" })).rejects.toThrow(
      "preparation",
    );
    expect(status(MEDIA_STAGE_QUEUE, stage)).toBe("pending");
    await expect(publish(preparation, "absent")).rejects.toThrow("media stage expired");
    const pending = publish();
    preparation.preparationOwnerId = "changed-after-capture";
    expect(await pending).toEqual({ id, created: true });
    expect(enqueued).toHaveBeenLastCalledWith(stateDir);
    expect([status(PREPARATION_QUEUE, id), status(MEDIA_STAGE_QUEUE, stage)]).toEqual([
      undefined,
      undefined,
    ]);
    expect(readQueuedEntry(stateDir, id).to).toBe(payload.to);
  });
});
