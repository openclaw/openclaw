import type { AcpxRuntime as BaseAcpxRuntime } from "acpx/runtime";
import { describe, expect, it, vi } from "vitest";
import { AcpxIdleWorkerReaper, isResumableRetainedOwner } from "./runtime-idle-reaper.js";

function createFakeDelegate(
  owners: Array<[string, { activeTurn?: unknown; lastUsedAt?: string; resumable?: boolean }]>,
  locks?: {
    activeControllers?: string[];
    ensureSessionLocks?: string[];
    runtimeOperationLocks?: string[];
  },
) {
  const retainedSessionOwners = new Map(
    owners.map(([recordId, info]) => [
      recordId,
      {
        activeTurn: info.activeTurn,
        client: {
          supportsResumeSession: () => info.resumable !== false,
          supportsLoadSession: () => false,
        },
        projection: info.lastUsedAt ? { record: { lastUsedAt: info.lastUsedAt } } : undefined,
      },
    ]),
  );
  const closeRetainedSessionOwner = vi.fn(async (recordId: string) => {
    retainedSessionOwners.delete(recordId);
  });
  const delegate = {
    manager: {
      retainedSessionOwners,
      activeControllers: new Map((locks?.activeControllers ?? []).map((id) => [id, {}])),
      ensureSessionLocks: new Map((locks?.ensureSessionLocks ?? []).map((id) => [id, {}])),
      runtimeOperationLocks: new Map((locks?.runtimeOperationLocks ?? []).map((id) => [id, {}])),
      closeRetainedSessionOwner,
    },
  } as unknown as BaseAcpxRuntime;
  return { delegate, closeRetainedSessionOwner, retainedSessionOwners };
}

describe("AcpxIdleWorkerReaper", () => {
  it("evicts idle workers past idleTimeoutMs while preserving busy and locked sessions", async () => {
    const nowMs = Date.parse("2026-12-07T15:30:00.000Z");
    const { delegate, closeRetainedSessionOwner, retainedSessionOwners } = createFakeDelegate(
      [
        ["idle-old", { lastUsedAt: "2026-12-07T15:00:00.000Z" }],
        ["idle-fresh", { lastUsedAt: "2026-12-07T15:25:00.000Z" }],
        ["busy-turn", { activeTurn: { id: "t1" }, lastUsedAt: "2026-12-07T14:00:00.000Z" }],
        ["locked-ensure", { lastUsedAt: "2026-12-07T14:00:00.000Z" }],
      ],
      { ensureSessionLocks: ["locked-ensure"] },
    );
    const reaper = new AcpxIdleWorkerReaper({
      listDelegates: () => [delegate],
      isStopping: () => false,
      idleTimeoutMs: 15 * 60 * 1000,
      maxRetainedWorkers: 0,
      now: () => nowMs,
    });

    const result = await reaper.sweep();

    expect(result).toEqual({ evictedByTtl: ["idle-old"], evictedByLru: [] });
    expect(closeRetainedSessionOwner).toHaveBeenCalledExactlyOnceWith("idle-old");
    expect([...retainedSessionOwners.keys()]).toEqual(["idle-fresh", "busy-turn", "locked-ensure"]);
  });

  it("enforces maxRetainedWorkers across shared and private delegates using oldest-first LRU", async () => {
    const nowMs = Date.parse("2026-12-07T15:30:00.000Z");
    const shared = createFakeDelegate([
      ["s-1", { lastUsedAt: "2026-12-07T15:26:00.000Z" }],
      ["s-3", { lastUsedAt: "2026-12-07T15:28:00.000Z" }],
    ]);
    const privateDelegate = createFakeDelegate([
      ["s-2", { lastUsedAt: "2026-12-07T15:27:00.000Z" }],
      ["s-4", { lastUsedAt: "2026-12-07T15:29:00.000Z" }],
    ]);
    const reaper = new AcpxIdleWorkerReaper({
      listDelegates: () => [shared.delegate, privateDelegate.delegate],
      isStopping: () => false,
      idleTimeoutMs: 15 * 60 * 1000,
      maxRetainedWorkers: 2,
      now: () => nowMs,
    });

    const result = await reaper.sweep();

    expect(result).toEqual({ evictedByTtl: [], evictedByLru: ["s-1", "s-2"] });
    expect([...shared.retainedSessionOwners.keys()]).toEqual(["s-3"]);
    expect([...privateDelegate.retainedSessionOwners.keys()]).toEqual(["s-4"]);
  });

  it("uses touch() timestamps so recently touched sessions are not evicted prematurely", async () => {
    let clock = Date.parse("2026-12-07T15:29:00.000Z");
    const { delegate, closeRetainedSessionOwner } = createFakeDelegate([
      ["s-touched", { lastUsedAt: "2026-12-07T14:00:00.000Z" }],
    ]);
    const reaper = new AcpxIdleWorkerReaper({
      listDelegates: () => [delegate],
      isStopping: () => false,
      idleTimeoutMs: 15 * 60 * 1000,
      maxRetainedWorkers: 4,
      now: () => clock,
    });

    reaper.touch("s-touched");
    clock = Date.parse("2026-12-07T15:30:00.000Z");
    const result = await reaper.sweep();

    expect(result).toEqual({ evictedByTtl: [], evictedByLru: [] });
    expect(closeRetainedSessionOwner).not.toHaveBeenCalled();
  });

  it("does nothing when both idleTimeoutMs and maxRetainedWorkers are disabled (0)", async () => {
    const { delegate, closeRetainedSessionOwner } = createFakeDelegate([
      ["s-old", { lastUsedAt: "2026-12-07T00:00:00.000Z" }],
    ]);
    const reaper = new AcpxIdleWorkerReaper({
      listDelegates: () => [delegate],
      isStopping: () => false,
      idleTimeoutMs: 0,
      maxRetainedWorkers: 0,
      now: () => Date.parse("2026-12-07T15:30:00.000Z"),
    });

    expect(reaper.enabled).toBe(false);
    expect(await reaper.sweep()).toEqual({ evictedByTtl: [], evictedByLru: [] });
    expect(closeRetainedSessionOwner).not.toHaveBeenCalled();
  });

  it("never evicts workers whose agent cannot resume or load the session", async () => {
    const nowMs = Date.parse("2026-12-07T15:30:00.000Z");
    const { delegate, closeRetainedSessionOwner, retainedSessionOwners } = createFakeDelegate([
      ["new-only-old", { lastUsedAt: "2026-12-07T13:00:00.000Z", resumable: false }],
      ["new-only-older", { lastUsedAt: "2026-12-07T12:00:00.000Z", resumable: false }],
      ["resumable-old", { lastUsedAt: "2026-12-07T14:00:00.000Z" }],
      ["resumable-a", { lastUsedAt: "2026-12-07T15:20:00.000Z" }],
      ["resumable-b", { lastUsedAt: "2026-12-07T15:25:00.000Z" }],
    ]);
    const reaper = new AcpxIdleWorkerReaper({
      listDelegates: () => [delegate],
      isStopping: () => false,
      idleTimeoutMs: 15 * 60 * 1000,
      maxRetainedWorkers: 1,
      now: () => nowMs,
    });

    const result = await reaper.sweep();

    expect(result).toEqual({ evictedByTtl: ["resumable-old"], evictedByLru: ["resumable-a"] });
    expect(closeRetainedSessionOwner).not.toHaveBeenCalledWith("new-only-old");
    expect(closeRetainedSessionOwner).not.toHaveBeenCalledWith("new-only-older");
    expect([...retainedSessionOwners.keys()].toSorted()).toEqual([
      "new-only-old",
      "new-only-older",
      "resumable-b",
    ]);
  });

  it("detects resumability from the live client or the persisted capabilities", () => {
    expect(isResumableRetainedOwner(undefined)).toBe(false);
    expect(isResumableRetainedOwner({ client: { supportsLoadSession: () => true } })).toBe(true);
    expect(
      isResumableRetainedOwner({
        projection: { record: { agentCapabilities: { sessionCapabilities: { resume: {} } } } },
      }),
    ).toBe(true);
    expect(
      isResumableRetainedOwner({
        client: { supportsLoadSession: () => false, supportsResumeSession: () => false },
        projection: { record: { agentCapabilities: {} } },
      }),
    ).toBe(false);
  });
});
