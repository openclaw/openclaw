import { afterEach, describe, expect, it, vi } from "vitest";
import { drainPendingDeliveriesCore, recoverPendingDeliveries } from "./delivery-queue-recovery.js";
import { enqueueDelivery } from "./delivery-queue-storage.js";
import {
  loadPendingDeliveries,
  asDeliverFn,
  createRecoveryLog,
  installDeliveryQueueTmpDirHooks,
  setQueuedEntryState,
} from "./delivery-queue.test-helpers.js";

describe("outbound delivery recovery retry backoff", () => {
  const { tmpDir } = installDeliveryQueueTmpDirHooks();

  afterEach(() => {
    vi.useRealTimers();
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

  it("reports the deferred row's backoff boundary instead of waking immediately", async () => {
    const startedAt = new Date("2026-07-25T00:00:00.000Z").getTime();
    vi.useFakeTimers();
    vi.setSystemTime(startedAt);

    const stateDir = tmpDir();
    const id = await enqueueDelivery(
      { channel: "demo-channel-a", to: "+1", payloads: [{ text: "retry" }] },
      stateDir,
    );
    setQueuedEntryState(stateDir, id, { retryCount: 3, lastAttemptAt: startedAt });

    const onPending = vi.fn();
    vi.setSystemTime(startedAt + 60_000);
    await expect(
      recoverPendingDeliveries({
        deliver: asDeliverFn(vi.fn().mockResolvedValue([])),
        log: createRecoveryLog(),
        cfg: {},
        stateDir,
        onPending,
      }),
    ).resolves.toMatchObject({ deferredBackoff: 1 });

    expect(onPending).toHaveBeenCalledOnce();
    expect(onPending).toHaveBeenCalledWith(startedAt + 120_000);
  });

  it("reports the earliest actionable boundary for a reconnect drain", async () => {
    const startedAt = new Date("2026-07-25T00:00:00.000Z").getTime();
    vi.useFakeTimers();
    vi.setSystemTime(startedAt);

    const stateDir = tmpDir();
    const id = await enqueueDelivery(
      { channel: "demo-channel-a", to: "+1", payloads: [{ text: "retry" }] },
      stateDir,
    );
    setQueuedEntryState(stateDir, id, { retryCount: 1, lastAttemptAt: startedAt });

    const deliver = vi.fn().mockResolvedValue([]);
    const onPending = vi.fn();
    const drain = () =>
      drainPendingDeliveriesCore({
        cfg: {},
        log: createRecoveryLog(),
        stateDir,
        deliver: asDeliverFn(deliver),
        drainKey: "demo:default",
        logLabel: "Demo reconnect drain",
        selectEntry: () => ({ match: true, bypassBackoff: false }),
        onPending,
      });

    vi.setSystemTime(startedAt + 1_000);
    await drain();
    expect(deliver).not.toHaveBeenCalled();
    expect(onPending).toHaveBeenCalledWith(startedAt + 5_000);

    // An immediately actionable row keeps the caller's base cadence, so a failed
    // attempt still gets its own follow-up scan.
    onPending.mockClear();
    vi.setSystemTime(startedAt + 5_000);
    await drain();
    expect(deliver).toHaveBeenCalledOnce();
    expect(onPending).toHaveBeenCalledWith(undefined);
  });
});
