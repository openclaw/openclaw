import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { createChannelReplayGuard } from "openclaw/plugin-sdk/persistent-dedupe";
import { expect, it, vi } from "vitest";
import { createFeishuBroadcastIngressSettlement } from "./bot-broadcast.js";
import { buildFeishuFlushIngressLifecycle } from "./feishu-ingress.js";

it("releases dropped lanes independently while retaining admitted broadcast custody", async () => {
  const started = createDeferred<void>();
  const commitGate = createDeferred<void>();
  const abandonmentGate = createDeferred<void>();
  const abortController = new AbortController();
  const replay = createChannelReplayGuard<string>({
    dedupe: { ttlMs: 1_000, memoryMaxSize: 10 },
    buildReplayKey: (key) => key,
  });
  const lateClaim = await replay.claim("late-lane");
  if (lateClaim.kind !== "claimed") {
    throw new Error("expected a fresh replay claim");
  }
  const lateCommit = vi.fn(async () => true);
  let completion: Promise<void> | undefined;
  let settled = false;
  let abandonment: Promise<void> | undefined;
  const release = vi.fn();
  const broadcast = createFeishuBroadcastIngressSettlement({
    lifecycle: {
      abortSignal: abortController.signal,
      onAdopted: vi.fn(async () => {}),
      onDeferred: vi.fn(),
      onAdoptionFinalizing: vi.fn(),
      onDropped: vi.fn(),
      onAbandoned: async () => {
        abortController.abort();
        await abandonmentGate.promise;
      },
    },
    trackTask: (task) => {
      completion = task.then(() => {
        settled = true;
      });
    },
  });
  const adopting = broadcast.createLane({
    keys: ["admitted-lane"],
    commit: async () => {
      started.resolve();
      await commitGate.promise;
      return true;
    },
    release,
  });
  const failing = broadcast.createLane();
  const dropped = broadcast.createLane();
  const late = broadcast.createLane({
    ...lateClaim.handle,
    commit: lateCommit,
  });
  for (const lane of [adopting, failing, dropped, late]) {
    lane.lifecycle.onDeferred();
  }
  const droppedOutcome = Promise.resolve(dropped.lifecycle.onDropped?.("queue-cap-old")).catch(
    (error: unknown) => error,
  );
  const failure = new Error("another lane failed");
  await broadcast.onDispatchComplete();
  const adoption = adopting.lifecycle.onAdopted();
  try {
    await started.promise;
    await adopting.lifecycle.onAbandoned();
    await adopting.onDispatchComplete(true);
    expect(release).not.toHaveBeenCalled();
    abandonment = failing.onDispatchFailed(failure);
    await late.lifecycle.onAdopted();
    expect(late.lifecycle.abortSignal.aborted).toBe(true);
    expect(lateCommit).not.toHaveBeenCalled();
    expect(await droppedOutcome).toBeUndefined();
    await expect(late.lifecycle.onDropped?.("queue-cap-new")).rejects.toBe(failure);
    const retry = await replay.claim("late-lane");
    expect(retry.kind).toBe("claimed");
    if (retry.kind === "claimed") {
      retry.handle.release();
    }
    expect(settled).toBe(false);
    commitGate.resolve();
    await adoption;
    expect(settled).toBe(false);
  } finally {
    commitGate.resolve();
    abandonmentGate.resolve();
    await adoption;
    await abandonment;
    await completion;
  }
});

it("redelivers only the unadopted lane when a buffered broadcast stops", async () => {
  const replay = createChannelReplayGuard<string>({
    dedupe: { ttlMs: 60_000, memoryMaxSize: 10 },
    buildReplayKey: (key) => key,
  });
  const first = await replay.claim("first");
  const pending = await replay.claim("pending");
  if (first.kind !== "claimed" || pending.kind !== "claimed") {
    throw new Error("expected two fresh replay claims");
  }
  const stop = new AbortController();
  const abandon = vi.fn();
  const flush = buildFeishuFlushIngressLifecycle([
    {
      lifecycle: {
        abortSignal: stop.signal,
        assertDispatchable: () => stop.signal.throwIfAborted(),
        onAdopted: vi.fn(),
        onDeferred: vi.fn(),
        onAdoptionFinalizing: vi.fn(),
        onAbandoned: abandon,
      },
    },
  ]);
  const broadcast = createFeishuBroadcastIngressSettlement({ lifecycle: flush.lifecycle });
  const committed = broadcast.createLane(first.handle);
  const queued = broadcast.createLane(pending.handle);
  queued.lifecycle.onDeferred();
  await committed.lifecycle.onAdopted();
  await broadcast.onDispatchComplete();
  const reason = new Error("stopping broadcast");
  stop.abort(reason);
  expect(() => queued.lifecycle.assertDispatchable?.()).toThrow(reason);
  await queued.lifecycle.onAbandoned();
  await flush.settle();
  expect(abandon).toHaveBeenCalledOnce();
  expect((await replay.claim("first")).kind).toBe("duplicate");
  const retry = await replay.claim("pending");
  expect(retry.kind).toBe("claimed");
  if (retry.kind === "claimed") {
    retry.handle.release();
  }
});
