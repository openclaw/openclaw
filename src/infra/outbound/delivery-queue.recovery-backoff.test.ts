import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { createInitialDeliveryProducerClaim } from "../delivery-queue-sqlite-claim.kernel.js";
import { PlatformMessageNotDispatchedError } from "./deliver-types.js";
import { recoverPendingDeliveries } from "./delivery-queue-recovery.js";
import { enqueueDelivery, enqueueDeliveryOnce } from "./delivery-queue-storage.js";
import {
  loadPendingDeliveries,
  asDeliverFn,
  createRecoveryLog,
  installDeliveryQueueTmpDirHooks,
  readQueueStatus,
  setQueuedEntryState,
} from "./delivery-queue.test-helpers.js";

describe("outbound delivery recovery retry backoff", () => {
  const { tmpDir } = installDeliveryQueueTmpDirHooks();

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(["restart-sentinel-notice:agent:main:main:123", "update-run-finished:saved-update"])(
    "exhausts the final offline attempt for a notice saved before upgrade (%s)",
    async (noticeId) => {
      const stateDir = tmpDir();
      const { id } = await enqueueDeliveryOnce(
        {
          channel: "demo-channel-a",
          to: "+1",
          payloads: [{ text: "restart complete" }],
          completionRetention: "permanent",
          maxRetries: 45,
        },
        noticeId,
        stateDir,
      );
      setQueuedEntryState(stateDir, id, {
        retryCount: 44,
        lastAttemptAt: Date.now() - 10_000_000,
      });
      const [saved] = await loadPendingDeliveries(stateDir);
      expect(saved).not.toHaveProperty("countOfflineAttempts");
      const deliver = vi.fn().mockRejectedValue(
        new PlatformMessageNotDispatchedError("offline", {
          cause: undefined,
          retryable: "when_connected",
        }),
      );
      const recover = () =>
        recoverPendingDeliveries({ deliver, log: createRecoveryLog(), cfg: {}, stateDir });

      expect(await recover()).toMatchObject({ failed: 1, deferredBackoff: 0 });
      expect(await loadPendingDeliveries(stateDir)).toMatchObject([
        { id, attemptCount: 45, retryCount: 45 },
      ]);
      expect(await recover()).toMatchObject({ skippedMaxRetries: 1 });
      expect(await loadPendingDeliveries(stateDir)).toEqual([]);
      expect(readQueueStatus(stateDir, id)).toBe("failed");
      expect(deliver).toHaveBeenCalledOnce();
    },
  );

  it("releases an expired claim during review and preserves the last attempt through reconnect", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const now = Date.now();
    vi.setSystemTime(now - 1);
    const stateDir = tmpDir();
    const id = await enqueueDelivery(
      {
        channel: "demo-channel-a",
        to: "+1",
        payloads: [{ text: "retry" }],
        maxRetries: 2,
        preparedMessageId: "held",
        initialProducerClaim: createInitialDeliveryProducerClaim(0),
      },
      stateDir,
    );
    setQueuedEntryState(stateDir, id, {
      retryCount: 1,
      lastAttemptAt: Date.now() - 60_000,
      lastError: "first failure",
    });
    const [before] = await loadPendingDeliveries(stateDir);
    assert(before?.recoveryState === "producer_claimed");
    delete before.producerClaimId;
    delete before.recoveryState;
    const offline = new PlatformMessageNotDispatchedError("offline", {
      cause: undefined,
      retryable: "when_connected",
    });
    const refused = new PlatformMessageNotDispatchedError("refused", { cause: undefined });
    const deliver = vi
      .fn()
      .mockRejectedValueOnce(
        new PlatformMessageNotDispatchedError("pending", {
          cause: undefined,
          retryable: "after_review",
        }),
      )
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(offline)
      .mockRejectedValueOnce(new AggregateError([offline, refused]));
    const recover = () =>
      recoverPendingDeliveries({ deliver, log: createRecoveryLog(), cfg: {}, stateDir });

    const later = { channel: "demo-channel-a", to: "+1", payloads: [{ text: "approved" }] };
    for (const offset of [0, 10_000]) {
      vi.setSystemTime(now + offset);
      await enqueueDelivery({ ...later, preparedMessageId: `approved-${offset}` }, stateDir);
      await expect(recover()).resolves.toMatchObject({ recovered: 1, deferredBackoff: 1 });
    }
    expect(await loadPendingDeliveries(stateDir)).toEqual([
      { ...before, availableAt: now + 30_000 },
    ]);
    vi.setSystemTime(now + 30_000);
    expect(await recover()).toMatchObject({ failed: 0, recovered: 0, deferredBackoff: 1 });
    expect(deliver).toHaveBeenCalledTimes(4);
    expect(await loadPendingDeliveries(stateDir)).toEqual([
      { ...before, availableAt: now + 30_000, connectionRetryAt: now + 60_000 },
    ]);
    vi.setSystemTime(now + 59_999);
    expect(await recover()).toMatchObject({ deferredBackoff: 1 });
    expect(deliver).toHaveBeenCalledTimes(4);
    vi.setSystemTime(now + 60_000);
    expect(await recover()).toMatchObject({ failed: 1 });
    const [failed] = await loadPendingDeliveries(stateDir);
    expect(failed).toMatchObject({ id, attemptCount: 2, retryCount: 2 });
    expect(failed).not.toHaveProperty("connectionRetryAt");
  });

  it("defers old SQLite entries until the backoff boundary, then replays through channel resolution", async () => {
    const retryCount = 3;
    const backoffMs = 120_000;
    vi.useFakeTimers();
    const startedAt = new Date("2026-07-25T00:00:00.000Z");
    vi.setSystemTime(startedAt);

    const stateDir = tmpDir();
    const id = await enqueueDelivery(
      { channel: "demo-channel-a", to: "+1", payloads: [{ text: "retry" }] },
      stateDir,
    );
    setQueuedEntryState(stateDir, id, {
      retryCount,
      enqueuedAt: startedAt.getTime() - 6 * 24 * 60 * 60_000,
      lastAttemptAt: startedAt.getTime(),
    });

    const deliver = vi.fn().mockResolvedValue([]);
    const recover = () =>
      recoverPendingDeliveries({
        deliver: asDeliverFn(deliver),
        log: createRecoveryLog(),
        cfg: {},
        stateDir,
        maxRecoveryMs: 60_000,
      });

    vi.setSystemTime(startedAt.getTime() + backoffMs - 1);
    await expect(recover()).resolves.toMatchObject({
      recovered: 0,
      deferredBackoff: 1,
    });
    expect(deliver).not.toHaveBeenCalled();

    vi.setSystemTime(startedAt.getTime() + backoffMs);
    await expect(recover()).resolves.toMatchObject({
      recovered: 1,
      deferredBackoff: 0,
    });
    expect(deliver).toHaveBeenCalledTimes(1);
    await expect(loadPendingDeliveries(stateDir)).resolves.toEqual([]);
  });
});
