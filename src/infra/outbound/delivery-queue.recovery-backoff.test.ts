import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { createChannelPartialDeliveryError } from "../../channels/turn/partial-delivery-error.js";
import { createInitialDeliveryProducerClaim } from "../delivery-queue-sqlite-claim.kernel.js";
import { PlatformMessageNotDispatchedError } from "./deliver-types.js";
import { recoverPendingDeliveries } from "./delivery-queue-recovery.js";
import { enqueueDelivery, enqueueDeliveryOnce } from "./delivery-queue-storage.js";
import {
  loadPendingDeliveries,
  asDeliverFn,
  createRecoveryLog,
  installDeliveryQueueTmpDirHooks,
  readQueuedEntry,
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

  const MINUTE_MS = 60_000;
  const MAX_AGE_MS = 180 * MINUTE_MS;
  const mediaUploadFailure = () =>
    new PlatformMessageNotDispatchedError("WhatsApp Media upload failed on all hosts", {
      cause: new Error("Media upload failed on all hosts"),
    });
  const connectionRefused = () =>
    Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED", syscall: "connect" });

  async function queueDelivery(
    channel = "demo-channel-a",
    options: Partial<Parameters<typeof enqueueDelivery>[0]> = {},
  ) {
    const stateDir = tmpDir();
    const id = await enqueueDelivery(
      {
        channel,
        to: "+1",
        payloads: [{ text: "report" }],
        completionRetention: "permanent",
        ...options,
      },
      stateDir,
    );
    const deliver = vi.fn();
    const log = createRecoveryLog();
    const recoverAtAge = async (
      ageMs: number,
      state: Partial<Parameters<typeof setQueuedEntryState>[2]> = {},
    ) => {
      const now = Date.now();
      setQueuedEntryState(stateDir, id, {
        retryCount: Number(readQueuedEntry(stateDir, id).retryCount),
        enqueuedAt: now - ageMs,
        lastAttemptAt: now - 10 * MINUTE_MS,
        ...state,
      });
      return recoverPendingDeliveries({
        deliver: asDeliverFn(deliver),
        log,
        cfg: {},
        stateDir,
        maxRecoveryMs: MINUTE_MS,
      });
    };
    return { id, stateDir, deliver, log, recoverAtAge };
  }

  it.each([
    ["a media upload outage", "demo-channel-a", mediaUploadFailure],
    ["a connection outage on another channel", "demo-channel-b", connectionRefused],
  ])("sends a proven-unsent delivery once after %s of 130 minutes", async (_, channel, fail) => {
    const { id, stateDir, deliver, recoverAtAge } = await queueDelivery(channel);
    deliver.mockImplementation(async () => {
      throw fail();
    });
    for (let minutes = 10; minutes <= 130; minutes += 10) {
      await recoverAtAge(minutes * MINUTE_MS);
    }
    expect(deliver).toHaveBeenCalledTimes(13);
    expect(readQueueStatus(stateDir, id)).toBe("pending");

    deliver.mockReset().mockResolvedValue([{ channel, messageId: "sent" }]);
    await expect(recoverAtAge(140 * MINUTE_MS)).resolves.toMatchObject({ recovered: 1 });
    expect(deliver).toHaveBeenCalledOnce();
    await expect(loadPendingDeliveries(stateDir)).resolves.toEqual([]);
  });

  it("keeps the normal attempts when part of the message arrived", async () => {
    const { id, stateDir, deliver, recoverAtAge } = await queueDelivery();
    deliver.mockImplementation(async () => {
      throw createChannelPartialDeliveryError(connectionRefused(), { visibleReplySent: true });
    });
    for (let minutes = 10; minutes <= 80; minutes += 10) {
      await recoverAtAge(minutes * MINUTE_MS);
    }
    expect(deliver).toHaveBeenCalledTimes(5);
    expect(readQueueStatus(stateDir, id)).toBe("failed");
  });

  it("keeps the normal attempts when only the first attempt reached the person", async () => {
    const { id, stateDir, deliver, recoverAtAge } = await queueDelivery();
    deliver
      .mockRejectedValueOnce(
        createChannelPartialDeliveryError(connectionRefused(), { visibleReplySent: true }),
      )
      .mockImplementation(async () => {
        throw connectionRefused();
      });
    for (let minutes = 10; minutes <= 80; minutes += 10) {
      await recoverAtAge(minutes * MINUTE_MS);
    }
    expect(deliver).toHaveBeenCalledTimes(5);
    expect(readQueueStatus(stateDir, id)).toBe("failed");
  });

  it("lets a later text pass an image on its extra attempts", async () => {
    const { stateDir, deliver, recoverAtAge } = await queueDelivery("demo-channel-a", {
      payloads: [{ text: "image" }],
    });
    await enqueueDelivery(
      { channel: "demo-channel-a", to: "+1", payloads: [{ text: "later text" }] },
      stateDir,
    );
    let uploadsWork = false;
    const arrived: string[] = [];
    deliver.mockImplementation(async (params: { payloads: Array<{ text?: string }> }) => {
      const text = params.payloads[0]?.text ?? "";
      if (text === "image" && !uploadsWork) {
        throw mediaUploadFailure();
      }
      arrived.push(text);
      return [{ channel: "demo-channel-a", messageId: text }];
    });
    for (let minutes = 10; minutes <= 50; minutes += 10) {
      await recoverAtAge(minutes * MINUTE_MS);
    }
    expect(arrived).toEqual([]);
    await recoverAtAge(60 * MINUTE_MS);
    expect(arrived).toEqual(["later text"]);
    await recoverAtAge(130 * MINUTE_MS);
    uploadsWork = true;
    await recoverAtAge(140 * MINUTE_MS);
    await recoverAtAge(150 * MINUTE_MS);
    expect(arrived).toEqual(["later text", "image"]);
  });

  it("stops extra attempts for a proven-unsent delivery at three hours", async () => {
    const { id, stateDir, deliver, log, recoverAtAge } = await queueDelivery();
    deliver.mockRejectedValue(mediaUploadFailure());
    await recoverAtAge(10 * MINUTE_MS);

    await recoverAtAge(MAX_AGE_MS - MINUTE_MS, { retryCount: 18 });
    expect(deliver).toHaveBeenCalledTimes(2);
    expect(readQueueStatus(stateDir, id)).toBe("pending");

    await expect(recoverAtAge(MAX_AGE_MS)).resolves.toMatchObject({ skippedMaxRetries: 1 });
    expect(deliver).toHaveBeenCalledTimes(2);
    expect(readQueueStatus(stateDir, id)).toBe("failed");
    expect(readQueuedEntry(stateDir, id)).not.toHaveProperty("preparedBatch");
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining("expired unsent after 180m (19/5 attempts)"),
    );
  });

  it("keeps the normal attempts for a proven-unsent delivery older than three hours", async () => {
    const { stateDir, deliver, recoverAtAge } = await queueDelivery();
    deliver.mockRejectedValueOnce(mediaUploadFailure());
    await recoverAtAge(10 * MINUTE_MS);

    deliver.mockResolvedValue([{ channel: "demo-channel-a", messageId: "sent" }]);
    await expect(recoverAtAge(MAX_AGE_MS + 60 * MINUTE_MS)).resolves.toMatchObject({
      recovered: 1,
    });
    expect(deliver).toHaveBeenCalledTimes(2);
    await expect(loadPendingDeliveries(stateDir)).resolves.toEqual([]);
  });

  it("does not resend an interrupted send that follows a proven-unsent failure", async () => {
    const { id, stateDir, deliver, recoverAtAge } = await queueDelivery();
    deliver.mockRejectedValue(mediaUploadFailure());
    await recoverAtAge(10 * MINUTE_MS);

    await recoverAtAge(20 * MINUTE_MS, {
      retryCount: 5,
      platformSendStartedAt: Date.now() - MINUTE_MS,
      recoveryState: "send_attempt_started",
    });
    expect(deliver).toHaveBeenCalledOnce();
    expect(readQueueStatus(stateDir, id)).toBe("failed");
  });

  it("keeps the attempt limit once a later failure is not proven unsent", async () => {
    const { id, stateDir, deliver, recoverAtAge } = await queueDelivery();
    deliver.mockRejectedValueOnce(mediaUploadFailure()).mockRejectedValue(new Error("timed out"));
    for (let minutes = 10; minutes <= 60; minutes += 10) {
      await recoverAtAge(minutes * MINUTE_MS);
    }
    expect(deliver).toHaveBeenCalledTimes(5);
    expect(readQueueStatus(stateDir, id)).toBe("failed");
  });

  it("keeps an explicit attempt limit for proven-unsent failures", async () => {
    const { id, stateDir, deliver, recoverAtAge } = await queueDelivery("demo-channel-a", {
      maxRetries: 2,
    });
    deliver.mockRejectedValue(mediaUploadFailure());
    for (let minutes = 10; minutes <= 30; minutes += 10) {
      await recoverAtAge(minutes * MINUTE_MS);
    }
    expect(deliver).toHaveBeenCalledTimes(2);
    expect(readQueueStatus(stateDir, id)).toBe("failed");
  });

  it("retries a proven-unsent delivery whose sender stopped before sending", async () => {
    const { id, stateDir, deliver, recoverAtAge } = await queueDelivery();
    deliver.mockRejectedValue(mediaUploadFailure());
    await recoverAtAge(10 * MINUTE_MS);

    await recoverAtAge(20 * MINUTE_MS, {
      retryCount: 5,
      availableAt: Date.now() - 1,
      producerClaimId: "stopped-sender",
      recoveryState: "producer_claimed",
    });
    expect(deliver).toHaveBeenCalledTimes(2);
    expect(readQueueStatus(stateDir, id)).toBe("pending");
  });
});
