import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import type { MemorySyncParams } from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { MemoryTargetedSessionSyncQueue } from "./manager-sync-control.js";

let active: ReturnType<typeof createDeferred<void>>;
let closed: boolean;
let sync: Mock<(params?: MemorySyncParams) => Promise<void>>;
let queue: MemoryTargetedSessionSyncQueue;
beforeEach(() => {
  active = createDeferred<void>();
  closed = false;
  sync = vi.fn(async (_params?: MemorySyncParams) => {});
  queue = new MemoryTargetedSessionSyncQueue({
    isClosed: () => closed,
    getSyncing: () => active.promise,
    sync,
  });
});

const session = (sessionId: string) => ({
  agentId: "main",
  sessionId,
  sessionKey: `agent:main:${sessionId}`,
});
const archives = (...ids: string[]) => ids.map((id) => `/tmp/${id}.jsonl`);
const targets = (...ids: string[]) => ({
  sessions: ids.map(session),
  archiveFiles: archives(...ids),
});
function expectCleared() {
  expect(queue.hasPending).toBe(false);
  expect(queue.pending).toBeNull();
}

describe("memory manager sync control", () => {
  it("merges repeated queued requests while the active sync is still running", async () => {
    const first = queue.enqueue({ archiveFiles: archives("first", "second") });
    const second = queue.enqueue({ archiveFiles: archives("second", "third") });

    expect(first).toBe(second);
    active.resolve();
    await second;

    const expected = {
      reason: "queued-sessions",
      sessions: [],
      archiveFiles: archives("first", "second", "third"),
    };
    expect(sync.mock.calls).toEqual([[expected]]);
  });

  it("falls back to the active sync when no usable session files were queued", async () => {
    const queued = queue.enqueue({ archiveFiles: ["", "   "] });

    expect(queued).toBe(active.promise);
    active.resolve();
    await queued;
    expect(sync).not.toHaveBeenCalled();
  });

  it("queues identity session targets while a sync is already running", async () => {
    const progressUpdate = { completed: 1, total: 2, label: "queued" };
    const progress = vi.fn();
    sync.mockImplementationOnce(async (params) => {
      params?.progress?.(progressUpdate);
    });

    const queued = queue.enqueue({
      sessions: [session("targeted")],
      force: true,
      progress,
    });

    active.resolve();
    await queued;

    expect(sync).toHaveBeenCalledWith({
      reason: "queued-sessions",
      force: true,
      sessions: [session("targeted")],
      archiveFiles: [],
      progress: expect.any(Function),
    });
    expect(progress).toHaveBeenCalledWith(progressUpdate);
  });

  it("keeps failed queued targets for a later retry", async () => {
    const queuedSync = createDeferred<void>();
    sync.mockReturnValueOnce(queuedSync.promise).mockResolvedValueOnce(undefined);

    const firstProgress = vi.fn();
    const concurrentProgress = vi.fn();
    const first = queue.enqueue({ ...targets("first"), force: true, progress: firstProgress });
    const firstRejection = expect(first).rejects.toThrow("transient sqlite failure");

    active.resolve();
    await vi.waitFor(() => {
      expect(sync).toHaveBeenCalledTimes(1);
    });

    const concurrent = queue.enqueue({ ...targets("second"), progress: concurrentProgress });
    const concurrentRejection = expect(concurrent).rejects.toThrow("transient sqlite failure");

    queuedSync.reject(new Error("transient sqlite failure"));
    await Promise.all([firstRejection, concurrentRejection]);

    expect(queue.hasPending).toBe(true);
    expect(queue.pending).toBeNull();

    await queue.enqueue();

    expect(sync).toHaveBeenCalledTimes(2);
    expect(sync).toHaveBeenLastCalledWith({
      reason: "queued-sessions",
      force: true,
      ...targets("second", "first"),
    });
    expect(firstProgress).not.toHaveBeenCalled();
    expect(concurrentProgress).not.toHaveBeenCalled();
    expectCleared();
  });

  it.each(["waiting", "running"] as const)(
    "keeps live callers separate from a canceled %s caller",
    async (phase) => {
      const canceled = new AbortController();
      const live = new AbortController();
      const canceledProgress = vi.fn();
      const liveProgress = vi.fn();
      const otherLiveProgress = vi.fn();
      const started = createDeferred<void>();
      const release = createDeferred<void>();
      const indexed: MemorySyncParams[] = [];
      const update = { completed: 1, total: 1, label: "queued" };
      const reason = new Error("caller canceled");
      sync.mockImplementation(async (params) => {
        started.resolve();
        await release.promise;
        params?.progress?.(update);
        params?.signal?.throwIfAborted();
        indexed.push({
          sessions: params?.sessions,
          archiveFiles: params?.archiveFiles,
          force: params?.force,
          signal: params?.signal,
        });
      });

      const first = queue.enqueue({
        ...targets("canceled", "shared"),
        signal: canceled.signal,
        force: true,
        progress: canceledProgress,
      });
      const firstRejection = expect(first).rejects.toBe(reason);
      const second = queue.enqueue({
        ...targets("shared"),
        signal: live.signal,
        progress: liveProgress,
      });
      const third = queue.enqueue({
        ...targets("third"),
        signal: live.signal,
        progress: otherLiveProgress,
      });

      if (phase === "waiting") {
        canceled.abort(reason);
      }
      active.resolve();
      if (phase === "running") {
        await started.promise;
        canceled.abort(reason);
      }
      release.resolve();
      await Promise.all([firstRejection, second, third]);

      expect(indexed).toEqual([
        { ...targets("shared", "third"), force: undefined, signal: live.signal },
      ]);
      expect(canceledProgress).not.toHaveBeenCalled();
      expect(liveProgress).toHaveBeenCalledExactlyOnceWith(update);
      expect(otherLiveProgress).toHaveBeenCalledExactlyOnceWith(update);
      expect(queue.hasPending).toBe(false);
      expectCleared();
    },
  );

  it.each(["before", "after"] as const)(
    "settles an ordinary failure independently %s another caller succeeds",
    async (order) => {
      const failed = new AbortController();
      const live = new AbortController();
      const failedProgress = vi.fn();
      const liveProgress = vi.fn();
      const started = createDeferred<void>();
      const queuedSync = createDeferred<void>();
      const failure = new Error("transient sqlite failure");
      const update = { completed: 1, total: 1, label: "queued" };
      const indexed: MemorySyncParams[] = [];
      let fail = true;
      sync.mockImplementation(async (params) => {
        if (params?.signal === failed.signal && fail) {
          fail = false;
          started.resolve();
          await queuedSync.promise;
        }
        params?.signal?.throwIfAborted();
        params?.progress?.(update);
        indexed.push({
          sessions: params?.sessions,
          archiveFiles: params?.archiveFiles,
          force: params?.force,
          signal: params?.signal,
        });
      });
      const enqueueLive = () =>
        queue.enqueue({
          ...targets("shared", "live"),
          signal: live.signal,
          progress: liveProgress,
        });
      const earlierLive = order === "after" ? enqueueLive() : undefined;
      const first = queue.enqueue({
        ...targets("failed", "shared"),
        signal: failed.signal,
        force: true,
        progress: failedProgress,
      });
      active.resolve();
      await started.promise;
      const second = earlierLive ?? enqueueLive();
      const outcomes = Promise.allSettled([first, second]);
      const drain = queue.pending;
      const drainRejection = expect(drain).rejects.toBe(failure);
      queuedSync.reject(failure);

      const [settled] = await Promise.all([outcomes, drainRejection]);
      expect(settled).toEqual([
        { status: "rejected", reason: failure },
        { status: "fulfilled", value: undefined },
      ]);
      expect(indexed).toEqual([
        { ...targets("shared", "live"), force: undefined, signal: live.signal },
      ]);
      expect(sync).toHaveBeenCalledTimes(2);
      expect(liveProgress).toHaveBeenCalledExactlyOnceWith(update);
      expect(queue.hasPending).toBe(true);
      expect(queue.pending).toBeNull();

      if (order === "after") {
        failed.abort(new Error("caller canceled before retry"));
      }
      await queue.enqueue();

      if (order === "before") {
        expect(sync).toHaveBeenCalledTimes(3);
        expect(sync).toHaveBeenLastCalledWith({
          reason: "queued-sessions",
          ...targets("failed", "shared"),
          force: true,
          signal: failed.signal,
        });
      } else {
        expect(sync).toHaveBeenCalledTimes(2);
      }
      expect(failedProgress).not.toHaveBeenCalled();
      expect(liveProgress).toHaveBeenCalledExactlyOnceWith(update);
      expectCleared();
    },
  );

  it("clears queued state when the manager closes while the queue waits", async () => {
    const queued = queue.enqueue({
      sessions: [session("close")],
      archiveFiles: archives("close-retained"),
      force: true,
      progress: vi.fn(),
    });

    closed = true;
    active.resolve();
    await queued;

    expect(sync).not.toHaveBeenCalled();
    expectCleared();
  });
});
