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
    const firstText = "x".repeat(4000),
      tailText = "TAIL";
    const literal = (text: string) => ({ ...page(text), literalOnly: true as const });
    const originalText = firstText + tailText + " Third.";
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
            ...createUnmodifiedPreparedOutboundBatch([{ text: originalText }]).entries[0],
            preparedText: {
              remaining: [
                {
                  ...literal(firstText + tailText),
                  richMessage: { blocks: [{ type: "pre", text: firstText + tailText }] },
                  fallback: [literal(firstText), literal(tailText)],
                },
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
    let context = captureDeliveryQueueStateContext(stateDir);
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
      entries: [{ payload: { text: originalText } }],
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
      2,
    ))!;
    // The replacement claim and its blind debit are already committed together.
    expect(readQueuedEntry(stateDir, entry.id)).toMatchObject({
      producerClaimId: claim,
      attemptCount: 2,
      recoveryState: "producer_claimed",
    });
    await markDeliveryPlatformSendDispatched(entry.id, stateDir, undefined, claim);
    const dispatch = () => markDeliveryPlatformSendDispatched(entry.id, stateDir, undefined, claim);
    const checkpoint = (
      outcome: { outcome: "sent"; messageId: string } | { outcome: "skip" | "expand" },
      position: number,
      expectedFormatted: boolean,
      claimId = claim,
    ) =>
      executeDeliveryQueueOperation(context, stateDir, {
        type: "deliveryQueue.mutateOutbound",
        input: {
          kind: "page-result",
          id: entry.id,
          expectedPlatformSendAttemptId: claimId,
          position,
          expectedFormatted,
          ...outcome,
        },
      });
    const accepted = { outcome: "sent" as const, messageId: "42" };
    await expect(checkpoint(accepted, 0, true, "replaced-owner")).rejects.toThrow("claim was lost");
    await expect(checkpoint(accepted, 1, true)).rejects.toThrow("no longer owns");
    await expect(checkpoint({ outcome: "sent", messageId: "0" }, 0, true)).rejects.toThrow(
      "message ID",
    );
    const spuriousReceipt = { outcome: "skip" as const, messageId: "99" };
    await expect(checkpoint(spuriousReceipt, 0, true)).rejects.toThrow("cannot carry a receipt");
    const expanded = await checkpoint({ outcome: "expand" }, 0, true);
    expect(expanded).toEqual({
      accepted: 0,
      remaining: [literal(firstText), literal(tailText), page("Third.")],
    });
    const expandedText = [firstText, tailText, "Third."].join("\n");
    expect(readQueuedEntry(stateDir, entry.id)).toMatchObject({
      recoveryState: "producer_claimed",
      attemptCount: 2,
      preparedBatch: { entries: [{ payload: { text: expandedText }, preparedText: expanded }] },
      renderedBatchPlan: { items: [{ text: expandedText }] },
    });
    // Expansion resets dispatch without paying again. Even after redispatch and with
    // identical position/claim, a late receipt for the old formatted head cannot advance.
    await expect(checkpoint(accepted, 0, false)).rejects.toThrow("no longer owns");
    await dispatch();
    await expect(checkpoint(accepted, 0, true)).rejects.toThrow("active page transport");
    await expect(checkpoint({ outcome: "expand" }, 0, false)).rejects.toThrow("plain command page");
    const advanced = await checkpoint(accepted, 0, false);
    expect(advanced).toEqual({
      accepted: 1,
      lastMessageId: "42",
      remaining: [literal(tailText), page("Third.")],
    });
    await closeOpenClawStateDatabaseAsync();
    context = captureDeliveryQueueStateContext(stateDir);
    const reopened = readQueuedEntry(stateDir, entry.id);
    const tail = tailText + "\nThird.";
    expect(reopened).toMatchObject({
      recoveryState: "producer_claimed",
      attemptCount: 2,
      preparedBatch: { entries: [{ payload: { text: tail }, preparedText: advanced }] },
      renderedBatchPlan: { items: [{ text: tail }] },
    });
    expect(JSON.stringify(reopened)).not.toContain(firstText);
    await dispatch();
    expect(canReplayAmbiguousFinalText((await loadPendingDelivery(entry.id, stateDir))!)).toBe(
      false,
    );
    expect(await checkpoint({ outcome: "skip" }, 1, false)).toEqual({
      accepted: 1,
      skipped: 1,
      lastMessageId: "42",
      remaining: [page("Third.")],
    });
    await closeOpenClawStateDatabaseAsync();
    context = captureDeliveryQueueStateContext(stateDir);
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
    await dispatch();
    const done = await checkpoint({ outcome: "sent", messageId: "44" }, 2, false);
    expect(done).toEqual({ accepted: 2, skipped: 1, lastMessageId: "44", remaining: [] });
    expect(readQueuedEntry(stateDir, entry.id)).toMatchObject({
      preparedBatch: { entries: [{ payload: { text: "" }, preparedText: done }] },
      renderedBatchPlan: { items: [] },
    });
    setQueuedEntryState(stateDir, entry.id, { retryCount: 0, availableAt: Date.now() - 1 });
    const deliver = vi.fn(async () => []);
    const log = createRecoveryLog();
    const summary = await recoverPendingDeliveries({ cfg: {}, stateDir, deliver, log }, deliver);
    expect(summary).toMatchObject({ recovered: 0, failed: 1, skippedMaxRetries: 0 });
    expect(deliver).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining("incomplete"));
    expect(await loadPendingDelivery(entry.id, stateDir)).toBeNull();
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
    // Held single-part HTML pages have no precomputed fallback array.
    const formatted = {
      plainText: text,
      sourceText: "<pre>LAST</pre>",
      sourceTextMode: "html" as const,
      htmlText: "<pre>LAST</pre>",
      literalOnly: true as const,
    };
    prepared.preparedText = { accepted: 1, remaining: [formatted] };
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
    const mutation = {
      kind: "page-result" as const,
      id,
      expectedPlatformSendAttemptId: producer.producerClaimId,
      position: 1,
    };
    const plain = await executeDeliveryQueueOperation(undefined, stateDir, {
      type: "deliveryQueue.mutateOutbound",
      input: { ...mutation, expectedFormatted: true, outcome: "expand" },
    });
    expect(plain).toEqual({
      accepted: 1,
      remaining: [
        { plainText: text, sourceText: text, sourceTextMode: "markdown", literalOnly: true },
      ],
    });
    await markDeliveryPlatformSendDispatched(id, stateDir, undefined, producer.producerClaimId);
    await executeDeliveryQueueOperation(undefined, stateDir, {
      type: "deliveryQueue.mutateOutbound",
      input: { ...mutation, expectedFormatted: false, outcome: "sent", messageId: "44" },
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
