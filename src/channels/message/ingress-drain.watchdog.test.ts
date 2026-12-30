import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createInboundDebouncer } from "../../auto-reply/inbound-debounce.js";
import {
  admitFollowupRunLifecycle,
  completeFollowupRunLifecycle,
  enqueueFollowupRun,
  scheduleFollowupDrain,
} from "../../auto-reply/reply/queue.js";
import { createQueueTestRun } from "../../auto-reply/reply/queue.test-helpers.js";
import { clearFollowupQueue } from "../../auto-reply/reply/queue/state.js";
import { SqliteWorkerError } from "../../infra/sqlite-worker-contract.js";
import { fanInChannelIngressLifecycles } from "../../plugin-sdk/channel-ingress-runtime.js";
import { runDetachedWebhookWork } from "../../plugin-sdk/webhook-request-guards.js";
import {
  getActiveGatewayRootWorkCount,
  resetGatewayWorkAdmission,
} from "../../process/gateway-work-admission.js";
import { captureSessionControllerSourceSettlement } from "../../sessions/session-controller.mailbox.js";
import { getAsyncWorkSignal, trackAsyncWork } from "../../shared/async-work-scope.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { closeOpenClawStateDatabaseForTest } from "../../state/openclaw-state-db.js";
import { INGRESS_CLAIM_LEASE_MS } from "./ingress-claim-owner.js";
import type { ChannelIngressDispatchLifecycle } from "./ingress-drain-lifecycle.js";
import {
  bindIngressLifecycleToReplyOptions,
  createChannelIngressDrain,
  createChannelIngressDrainOwner,
  DEFAULT_INGRESS_ADOPTION_STALL_MS,
  isIngressAdoptionLostError,
} from "./ingress-drain.js";
import {
  createTestIngressQueue,
  type IngressDrainTestPayload as Payload,
  withTempState,
} from "./ingress-drain.test-helpers.js";
import { createChannelIngressMonitor } from "./ingress-monitor.js";

async function deferNext(
  queue: ReturnType<typeof createTestIngressQueue>,
  abortSignal?: AbortSignal,
  adoptionStallTimeoutMs = 1_000,
) {
  const lifecycles: ChannelIngressDispatchLifecycle[] = [];
  const drain = createChannelIngressDrain({
    queue,
    abortSignal,
    adoptionStallTimeoutMs,
    dispatchClaimedEvent: async (_event, lifecycle) => {
      lifecycles.push(lifecycle);
      return { kind: "deferred" };
    },
  });
  await drain.drainOnce();
  await drain.waitForIdle();
  const lifecycle = expectDefined(lifecycles[0], "deferred lifecycle");
  return {
    drain,
    lifecycle,
    heartbeat: expectDefined(lifecycle.onDeferredHeartbeat, "deferred heartbeat"),
  };
}

describe("channel ingress drain watchdog", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    closeOpenClawStateDatabaseForTest();
  });

  it("retries pre-adoption stalls in lane order and fences late adoption", async () => {
    await withTempState(async (stateDir) => {
      let clock = 10_000;
      const queue = createTestIngressQueue(stateDir, { now: () => clock });
      await queue.enqueue("evt-stall", { text: "x" }, { laneKey: "l1" });
      await queue.enqueue("evt-next", { text: "next" }, { laneKey: "l1", receivedAt: clock + 1 });
      const dispatched: string[] = [];
      const finishStalledHandler = createDeferredCore();
      const release = vi.spyOn(queue, "release");
      let stalledLifecycle: ChannelIngressDispatchLifecycle | undefined;

      const drain = createChannelIngressDrain<Payload>({
        queue,
        now: () => clock,
        adoptionStallTimeoutMs: 5_000,
        retryPolicy: { baseMs: 1_000, maxMs: 1_000 },
        dispatchClaimedEvent: async (event, lifecycle) => {
          dispatched.push(event.id);
          if (!stalledLifecycle) {
            stalledLifecycle = lifecycle;
            await finishStalledHandler.promise;
            return;
          }
          await lifecycle.onAdopted();
        },
      });

      await drain.drainOnce();
      const stalledHandler = drain.waitForIdle();
      try {
        clock += 5_000;
        await vi.advanceTimersByTimeAsync(5_000);
        await expect(
          expectDefined(release.mock.results[0]?.value, "watchdog release"),
        ).resolves.toBe(true);

        expect(await queue.listFailed?.({ limit: "all" })).toEqual([]);
        expect(await queue.listPending({ limit: "all", orderBy: "received" })).toMatchObject([
          { id: "evt-stall", attempts: 1, lastError: expect.stringContaining("handler-timeout") },
          { id: "evt-next", attempts: 0 },
        ]);
        // The follow-up runner reports a visible failure for lost claims.
        // A generic abort here would turn the watchdog into silent cancellation.
        const source = expectDefined(stalledLifecycle, "stalled lifecycle");
        const run = createQueueTestRun({ prompt: "late admission" });
        run.turnAdoptionLifecycle =
          bindIngressLifecycleToReplyOptions(source).turnAdoptionLifecycle;
        const abort = vi.fn(() => true);
        const pending = admitFollowupRunLifecycle(run, { abort });
        const lost = { name: "IngressAdoptionLostError", code: "guillotined" };
        try {
          await expect(pending).rejects.toSatisfy(isIngressAdoptionLostError);
          await expect(pending).rejects.toMatchObject(lost);
          expect(abort).not.toHaveBeenCalled();
        } finally {
          completeFollowupRunLifecycle(run);
          const input = expectDefined(run.controllerInput, "late reply source");
          await expect(captureSessionControllerSourceSettlement(input)).rejects.toMatchObject(lost);
        }

        expect(await drain.drainOnce()).toEqual({ started: 0 });
        finishStalledHandler.resolve();
        await stalledHandler;
        clock += 1_000;
        expect(await drain.drainOnce()).toEqual({ started: 1 });
        await drain.waitForIdle();
        expect(await drain.drainOnce()).toEqual({ started: 1 });
        await drain.waitForIdle();
        expect(dispatched).toEqual(["evt-stall", "evt-stall", "evt-next"]);
      } finally {
        finishStalledHandler.resolve();
        await stalledHandler;
        await Promise.allSettled(
          release.mock.results.flatMap((result) =>
            result.type === "return" ? [result.value] : [],
          ),
        );
        drain.dispose();
        release.mockRestore();
      }
    });
  });

  it("keeps adoption finalization paused across deferred heartbeats", async () => {
    await withTempState(async (stateDir) => {
      const queue = createTestIngressQueue(stateDir);
      await queue.enqueue("finalizing", { text: "x" }, { laneKey: "l1" });
      const { drain, lifecycle, heartbeat } = await deferNext(queue);
      lifecycle.onAdoptionFinalizing();
      try {
        await vi.advanceTimersByTimeAsync(333);
        heartbeat();
        await vi.advanceTimersByTimeAsync(1_100);
        expect(lifecycle.abortSignal.aborted).toBe(false);
        expect(await queue.listClaims()).toMatchObject([{ id: "finalizing", attempts: 0 }]);
        await lifecycle.onAdopted();
        expect(await queue.listClaims()).toEqual([]);
        expect(await queue.listPending({ limit: "all" })).toEqual([]);
      } finally {
        drain.dispose();
      }
    });
  });

  it("adopts a dispatching handler that stays live beyond the stall timeout", async () => {
    await withTempState(async (stateDir) => {
      const queue = createTestIngressQueue(stateDir);
      await queue.enqueue("compacting", { text: "x" }, { laneKey: "l1" });
      let dispatchSignal: AbortSignal | undefined;
      const dispatch = vi.fn(
        async (_event: unknown, lifecycle: ChannelIngressDispatchLifecycle) => {
          dispatchSignal = lifecycle.abortSignal;
          const pulse = setInterval(
            expectDefined(lifecycle.onDeferredHeartbeat, "pre-adoption heartbeat"),
            expectDefined(lifecycle.deferredHeartbeatIntervalMs, "heartbeat cadence"),
          );
          try {
            await new Promise<void>((resolve) => {
              setTimeout(resolve, 3_500);
            });
            await lifecycle.onAdopted();
          } finally {
            clearInterval(pulse);
          }
        },
      );
      const drain = createChannelIngressDrain({
        queue,
        adoptionStallTimeoutMs: 1_000,
        dispatchClaimedEvent: dispatch,
      });
      try {
        await drain.drainOnce();
        await vi.advanceTimersByTimeAsync(3_500);
        await drain.waitForIdle();
        expect(dispatchSignal?.aborted).toBe(false);
        expect(await queue.listClaims()).toEqual([]);
        expect(await queue.listPending()).toEqual([]);
        expect(await queue.listFailed?.()).toEqual([]);
        expect((await queue.enqueue("compacting", { text: "duplicate" })).kind).toBe("completed");
        expect(await drain.drainOnce()).toEqual({ started: 0 });
        expect(dispatch).toHaveBeenCalledOnce();
      } finally {
        drain.dispose();
      }
    });
  });

  it("rearms a live deferred wait, then guillotines silence", async () => {
    await withTempState(async (stateDir) => {
      let clock = 30_000;
      const queue = createTestIngressQueue(stateDir, { now: () => clock });
      await queue.enqueue("evt-def-stall", { text: "x" }, { laneKey: "l1" });
      const finishDeferredHandler = createDeferredCore();
      const release = vi.spyOn(queue, "release");
      let heartbeat: (() => void) | undefined;
      let heartbeatIntervalMs: number | undefined;

      const drain = createChannelIngressDrain<Payload>({
        queue,
        now: () => clock,
        adoptionStallTimeoutMs: 5_000,
        dispatchClaimedEvent: async (_event, lifecycle) => {
          lifecycle.onDeferred();
          heartbeat = lifecycle.onDeferredHeartbeat;
          heartbeatIntervalMs = lifecycle.deferredHeartbeatIntervalMs;
          await finishDeferredHandler.promise;
        },
      });

      await drain.drainOnce();
      const deferredHandler = drain.waitForIdle();
      try {
        expect(await queue.listClaims()).toHaveLength(1);
        expect(heartbeatIntervalMs).toBe(1_666);
        clock += 4_000;
        await vi.advanceTimersByTimeAsync(4_000);
        heartbeat?.();
        clock += 1_000;
        await vi.advanceTimersByTimeAsync(1_000);
        expect(await queue.listClaims()).toHaveLength(1);
        clock += 4_000;
        await vi.advanceTimersByTimeAsync(4_000);
        await expect(
          expectDefined(release.mock.results[0]?.value, "watchdog release"),
        ).resolves.toBe(true);

        expect(await queue.listFailed?.({ limit: "all" })).toEqual([]);
        expect(await queue.listPending({ limit: "all" })).toMatchObject([
          {
            id: "evt-def-stall",
            attempts: 1,
            lastError: expect.stringContaining("handler-timeout"),
          },
        ]);
      } finally {
        finishDeferredHandler.resolve();
        await deferredHandler;
        await Promise.allSettled(
          release.mock.results.flatMap((result) =>
            result.type === "return" ? [result.value] : [],
          ),
        );
        drain.dispose();
        release.mockRestore();
      }
    });
  });

  it.each([
    { stop: "dispose", heartbeat: "late" },
    { stop: "abort", heartbeat: "reentrant" },
  ])("preserves retry facts after $stop (heartbeat: $heartbeat)", async ({ stop, heartbeat }) => {
    await withTempState(async (stateDir) => {
      const queue = createTestIngressQueue(stateDir);
      await queue.enqueue("retired", { text: "deferred" }, { laneKey: "lane" });
      const abort = new AbortController();
      const owner = await deferNext(queue, abort.signal);
      try {
        const before = await queue.listClaims();
        expect(before).toHaveLength(1);
        if (heartbeat === "reentrant") {
          owner.lifecycle.abortSignal.addEventListener("abort", owner.heartbeat, { once: true });
        }
        if (stop === "dispose") {
          owner.drain.dispose();
        } else {
          abort.abort(new Error("monitor stopped"));
        }
        expect(owner.lifecycle.abortSignal.aborted).toBe(true);
        const stoppedTimers = vi.getTimerCount();
        if (heartbeat === "late") {
          owner.heartbeat();
        }
        const lateTimers = vi.getTimerCount();
        await vi.advanceTimersByTimeAsync(1_100);
        expect(await queue.listClaims()).toEqual(before);
        expect(await queue.listPending()).toEqual([]);
        expect(await queue.listFailed?.()).toEqual([]);
        expect(lateTimers).toBe(stoppedTimers);

        await owner.lifecycle.onAdopted();
        expect((await queue.enqueue("retired", { text: "duplicate" })).kind).toBe("completed");
      } finally {
        owner.drain.dispose();
      }
    });
  });

  it("disarms a live peer's watchdog while a stopped batch releases its claims", async () => {
    await withTempState(async (stateDir) => {
      const queue = createTestIngressQueue(stateDir);
      await queue.enqueue("first", { text: "first" }, { laneKey: "first" });
      const first = await deferNext(queue);
      const resume = createDeferredCore();
      try {
        await queue.enqueue("second", { text: "second" }, { laneKey: "second" });
        const peer = await deferNext(queue);
        const release = queue.release.bind(queue);
        const pendingRelease = vi.spyOn(queue, "release").mockImplementation(async (...args) => {
          await resume.promise;
          return await release(...args);
        });
        let retiring: Promise<void> | undefined;
        try {
          const { lifecycle } = fanInChannelIngressLifecycles([first.lifecycle, peer.lifecycle]);
          first.drain.dispose();
          expect(() => lifecycle?.assertDispatchable?.()).toThrow("ingress dispatch stopped");
          retiring = Promise.resolve(lifecycle?.onAbandoned());
          await vi.advanceTimersByTimeAsync(1_100);
          expect(pendingRelease).toHaveBeenCalledTimes(2);
          expect(peer.lifecycle.abortSignal.aborted).toBe(false);
        } finally {
          resume.resolve();
          pendingRelease.mockRestore();
          await Promise.allSettled([retiring]);
          peer.drain.dispose();
        }
        await retiring;
        expect(await queue.listClaims()).toEqual([]);
        const pending = await queue.listPending();
        expect(pending.map((row) => [row.attempts, row.lastError])).toEqual([
          [0, undefined],
          [0, undefined],
        ]);
      } finally {
        first.drain.dispose();
      }
    });
  });

  it("recovers a live peer's failed cancellation without charging a delivery attempt", async () => {
    await withTempState(async (stateDir) => {
      const queue = createTestIngressQueue(stateDir);
      await queue.enqueue("first", { text: "first" }, { laneKey: "first" });
      const first = await deferNext(queue);
      try {
        await queue.enqueue("second", { text: "second" }, { laneKey: "second" });
        const peer = await deferNext(queue);
        const release = queue.release.bind(queue);
        const writes = vi.spyOn(queue, "release").mockImplementation(async (claim, opts) => {
          if (typeof claim !== "string" && claim.id === "second") {
            throw new Error("release unavailable");
          }
          return await release(claim, opts);
        });
        try {
          const { lifecycle } = fanInChannelIngressLifecycles([first.lifecycle, peer.lifecycle]);
          first.drain.dispose();
          expect(() => lifecycle?.assertDispatchable?.()).toThrow("ingress dispatch stopped");
          await Promise.all([
            expect(lifecycle?.onAbandoned()).rejects.toThrow("release unavailable"),
            vi.advanceTimersByTimeAsync(127_000),
          ]);
          expect(writes).toHaveBeenCalledTimes(9);
          expect(peer.lifecycle.abortSignal.aborted).toBe(false);
          expect((await queue.listClaims()).map((claim) => claim.id)).toEqual(["second"]);
          await peer.drain.recoverStaleClaims();
          expect(writes).toHaveBeenCalledTimes(10);
          writes.mockImplementation(release);
          await peer.drain.recoverStaleClaims();
          expect(await queue.listClaims()).toEqual([]);
          expect(peer.drain.activeLaneKeys().size).toBe(0);
          expect(
            (await queue.listPending()).map(({ id, attempts, lastError }) => [
              id,
              attempts,
              lastError,
            ]),
          ).toEqual([
            ["first", 0, undefined],
            ["second", 0, undefined],
          ]);
          expect(() => peer.lifecycle.assertDispatchable?.()).toThrow("ingress dispatch stopped");
          await expect(peer.lifecycle.onAdopted()).rejects.toThrow("ingress dispatch stopped");
        } finally {
          writes.mockRestore();
          peer.drain.dispose();
        }
      } finally {
        first.drain.dispose();
      }
    });
  });

  it("keeps custody after a cancellation release with an unknown outcome", async () => {
    await withTempState(async (stateDir) => {
      const queue = createTestIngressQueue(stateDir);
      await queue.enqueue("uncertain", { text: "uncertain" }, { laneKey: "lane" });
      const owner = await deferNext(queue);
      const release = vi
        .spyOn(queue, "release")
        .mockRejectedValueOnce(
          new SqliteWorkerError("Synthetic lost release outcome", "outcome-unknown"),
        );
      try {
        await expectDefined(owner.lifecycle.onCancelled, "cancel callback")();
        await owner.drain.recoverStaleClaims();
        expect(release).toHaveBeenCalledOnce();
        expect(await queue.listClaims()).toHaveLength(1);
        expect(await queue.listPending()).toEqual([]);
      } finally {
        release.mockRestore();
        owner.drain.dispose();
      }
    });
  });

  it.each([
    { terminal: "cancelled", attempts: 0, lastError: undefined },
    { terminal: "refused", attempts: 0, lastError: undefined },
    { terminal: "abandoned", attempts: 1, lastError: "turn-abandoned" },
    { terminal: "failed", attempts: 1, lastError: "provider failed" },
  ])(
    "records a late $terminal outcome after disposal",
    async ({ terminal, attempts, lastError }) => {
      await withTempState(async (stateDir) => {
        const queue = createTestIngressQueue(stateDir);
        await queue.enqueue("terminal", { text: "deferred" }, { laneKey: "lane" });
        const owner = await deferNext(queue);
        try {
          owner.drain.dispose();
          if (terminal === "cancelled") {
            await expectDefined(owner.lifecycle.onCancelled, "cancel callback")();
          } else if (terminal === "abandoned" || terminal === "refused") {
            if (terminal === "refused") {
              expect(() => owner.lifecycle.assertDispatchable?.()).toThrow(
                "ingress dispatch stopped",
              );
            }
            await owner.lifecycle.onAbandoned();
          } else {
            await expectDefined(
              owner.lifecycle.onFailed,
              "failure callback",
            )(new Error("provider failed"));
          }
          owner.heartbeat();
          await vi.advanceTimersByTimeAsync(1_100);
          expect(await queue.listClaims()).toEqual([]);
          const pending = await queue.listPending();
          expect(pending).toHaveLength(1);
          expect(pending[0]?.attempts).toBe(attempts);
          expect(pending[0]?.lastError).toBe(lastError);
        } finally {
          owner.drain.dispose();
        }
      });
    },
  );

  it("fences a same-turn adoption once cancellation reserves the claim", async () => {
    await withTempState(async (stateDir) => {
      const queue = createTestIngressQueue(stateDir);
      await queue.enqueue("cancelled", { text: "input" });
      const owner = await deferNext(queue);
      try {
        const cancel = expectDefined(owner.lifecycle.onCancelled, "cancel callback");
        const [released, late] = await Promise.allSettled([cancel(), owner.lifecycle.onAdopted()]);
        expect(released.status).toBe("fulfilled");
        expect(late.status).toBe("rejected");
        expect(() => owner.lifecycle.assertDispatchable?.()).toThrow("ingress dispatch stopped");
        expect(await queue.listPending()).toMatchObject([{ id: "cancelled", attempts: 0 }]);
      } finally {
        owner.drain.dispose();
      }
    });
  });

  it("preserves a completion reserved before cancellation", async () => {
    await withTempState(async (stateDir) => {
      const queue = createTestIngressQueue(stateDir);
      await queue.enqueue("adopted", { text: "input" });
      const owner = await deferNext(queue);
      try {
        const cancel = expectDefined(owner.lifecycle.onCancelled, "cancel callback");
        await Promise.all([owner.lifecycle.onAdopted(), cancel()]);
        await owner.lifecycle.onAdopted();
        expect((await queue.enqueue("adopted", { text: "duplicate" })).kind).toBe("completed");
        expect(await queue.listPending()).toEqual([]);
      } finally {
        owner.drain.dispose();
      }
    });
  });

  it.each(["backoff", "write", "before dispatch"] as const)(
    "charges the peer only for a consumed input's failed write at shutdown (%s)",
    async (phase) => {
      await withTempState(async (stateDir) => {
        const queue = createTestIngressQueue(stateDir);
        const stop = new AbortController();
        const reason = new Error("first completion failed");
        const sources: ChannelIngressDispatchLifecycle[] = [];
        const messages: string[] = [];
        for (const id of ["first", "peer"]) {
          await queue.enqueue(id, { text: id }, { laneKey: id });
        }
        const write = vi.spyOn(queue, "complete").mockImplementation(async () => {
          if (phase !== "backoff") {
            stop.abort(reason);
          }
          throw reason;
        });
        const drain = createChannelIngressDrainOwner<Payload>(
          {
            queue,
            orderBy: "id",
            abortSignal: stop.signal,
            joinAdoptionWrites: true,
            onLog: (message) => messages.push(message),
            dispatchClaimedEvent: (_claim, lifecycle) => {
              sources.push(lifecycle);
              return { kind: "deferred" };
            },
          },
          true,
        );
        try {
          expect(await drain.drainOnce()).toEqual({ started: 2 });
          await drain.waitForIdle();
          const batch = expectDefined(fanInChannelIngressLifecycles(sources).lifecycle, "batch");
          batch.assertDispatchable?.();
          const unstarted = phase === "before dispatch";
          const adoption = Promise.allSettled([
            unstarted ? batch.onAdopted({ beforeDispatch: true }) : batch.onAdopted(),
          ]);
          if (phase === "backoff") {
            await vi.advanceTimersByTimeAsync(0);
            stop.abort(reason);
          }
          const [result] = await adoption;
          if (phase === "backoff") {
            expect(messages).toContain("completion retry 1 scheduled for event first");
          }
          expect(result.status).toBe("rejected");
          expect(write).toHaveBeenCalledOnce();
          if (unstarted) {
            expect(result).toMatchObject({
              reason: { message: "ingress drain stopped during claim write", cause: reason },
            });
            expect(await queue.listClaims()).toEqual([]);
            expect(await queue.listPending({ orderBy: "id" })).toMatchObject([
              { id: "first", attempts: 0 },
              { id: "peer", attempts: 0 },
            ]);
            return;
          }
          expect((await queue.listClaims()).map((claim) => claim.id)).toEqual(["first"]);
          const pending = await queue.listPending();
          expect(pending).toHaveLength(1);
          expect(pending[0]?.id).toBe("peer");
          expect(pending[0]?.attempts).toBe(phase === "backoff" ? 0 : 1);
          if (phase === "backoff") {
            expect(pending[0]?.lastError).toBeUndefined();
            expect(result).toMatchObject({
              reason: { message: "ingress drain stopped during claim write" },
            });
          } else {
            expect(result).toMatchObject({ reason });
          }
        } finally {
          stop.abort(reason);
          write.mockRestore();
          drain.dispose();
        }
      });
    },
  );

  it.each([
    ["backoff", "released"],
    ["backoff", "unknown"],
    ["write", "released"],
    ["write", "unknown"],
  ] as const)(
    "joins duplicate adoptions after a pre-dispatch %s stops and waits for a %s release",
    async (phase, outcome) => {
      await withTempState(async (stateDir) => {
        const queue = createTestIngressQueue(stateDir);
        const id = `interrupted-${outcome}`;
        await queue.enqueue(id, { text: id });
        const stop = new AbortController();
        const sources: ChannelIngressDispatchLifecycle[] = [];
        const owner = createChannelIngressDrainOwner<Payload>(
          {
            queue,
            orderBy: "id",
            abortSignal: stop.signal,
            joinAdoptionWrites: true,
            dispatchClaimedEvent: (_event, lifecycle) => {
              sources.push(lifecycle);
              return { kind: "deferred" };
            },
          },
          true,
        );
        const unknown = new SqliteWorkerError("Synthetic lost release outcome", "outcome-unknown");
        const finishWrite = createDeferredCore();
        const complete = vi.spyOn(queue, "complete").mockImplementationOnce(async () => {
          if (phase === "write") {
            await finishWrite.promise;
          }
          throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
        });
        const resume = createDeferredCore();
        const release = queue.release.bind(queue);
        const attempts = vi.spyOn(queue, "release").mockImplementationOnce(async (...args) => {
          await resume.promise;
          if (outcome === "unknown") {
            throw unknown;
          }
          return release(...args);
        });
        const joins: Promise<unknown>[] = [];
        try {
          await owner.drainOnce();
          await owner.waitForIdle();
          const source = expectDefined(sources[0], "deferred source");
          const adopt = () => source.onAdopted({ beforeDispatch: true });
          const results = Promise.allSettled([adopt(), adopt()]);
          joins.push(results);
          await vi.advanceTimersByTimeAsync(0);
          expect(complete).toHaveBeenCalledOnce();
          const disposed = vi.fn();
          stop.abort();
          const disposal = Promise.allSettled([owner.dispose({ waitForSettlements: true })]).then(
            (rows) => {
              disposed();
              return rows;
            },
          );
          joins.push(disposal);
          finishWrite.resolve();
          await vi.advanceTimersByTimeAsync(0);
          expect(attempts).toHaveBeenCalledOnce();
          expect(disposed).not.toHaveBeenCalled();
          resume.resolve();
          const [first, second] = await results;
          expect(first).toMatchObject({
            status: "rejected",
            reason: { message: "ingress drain stopped during claim write" },
          });
          expect(second).toEqual(first);
          const [result] = await disposal;
          if (outcome === "unknown") {
            expect(result).toMatchObject({ status: "rejected", reason: unknown });
          } else {
            expect(result.status).toBe("fulfilled");
          }
          expect(complete).toHaveBeenCalledOnce();
          expect(attempts).toHaveBeenCalledOnce();
          expect(await queue.listClaims()).toHaveLength(outcome === "unknown" ? 1 : 0);
          expect(await queue.listPending()).toHaveLength(outcome === "unknown" ? 0 : 1);
        } finally {
          stop.abort();
          finishWrite.resolve();
          resume.resolve();
          await Promise.allSettled(joins);
          complete.mockRestore();
          attempts.mockRestore();
          owner.dispose();
        }
      });
    },
  );

  it.each(["unknown", "reclaimed", "committed"] as const)(
    "never reopens a stopped pre-dispatch write whose original claim is %s",
    async (outcome) => {
      await withTempState(async (stateDir) => {
        const queue = createTestIngressQueue(stateDir);
        await queue.enqueue("original", { text: "input" });
        const stop = new AbortController();
        const owner = await deferNext(queue, stop.signal);
        const complete = queue.complete.bind(queue);
        const release = queue.release.bind(queue);
        const attempts = vi.spyOn(queue, "release");
        const failure = new Error("lost reply", {
          cause: new SqliteWorkerError("lost result", "outcome-unknown"),
        });
        const write = vi.spyOn(queue, "complete").mockImplementationOnce(async (claim) => {
          stop.abort();
          if (outcome === "unknown") {
            throw failure;
          }
          if (outcome === "reclaimed") {
            await release(claim, { recordAttempt: false });
            await queue.claim("original", { ownerId: "replacement" });
            return complete(claim);
          }
          await complete(claim);
          throw new Error("adapter failed after commit");
        });
        try {
          const adoption = owner.lifecycle.onAdopted({ beforeDispatch: true });
          if (outcome === "unknown") {
            await expect(adoption).rejects.toBe(failure);
            expect(await queue.listClaims()).toMatchObject([{ id: "original" }]);
          } else if (outcome === "reclaimed") {
            await expect(adoption).rejects.toSatisfy(isIngressAdoptionLostError);
            expect(await queue.listClaims()).toMatchObject([
              { id: "original", claim: { ownerId: "replacement" } },
            ]);
          } else {
            await expect(adoption).rejects.toThrow("ingress drain stopped during claim write");
            expect((await queue.enqueue("original", { text: "duplicate" })).kind).toBe("completed");
          }
          expect(write).toHaveBeenCalledOnce();
          expect(attempts).toHaveBeenCalledTimes(outcome === "committed" ? 1 : 0);
          expect(await queue.listPending()).toEqual([]);
        } finally {
          stop.abort();
          write.mockRestore();
          attempts.mockRestore();
          owner.drain.dispose();
        }
      });
    },
  );

  it("ignores a missing token from a refresh that finishes after cancellation", async () => {
    await withTempState(async (stateDir) => {
      const queue = createTestIngressQueue(stateDir);
      await queue.enqueue("late-refresh", { text: "input" });
      const owner = await deferNext(queue);
      const resume = createDeferredCore();
      const refresh = expectDefined(queue.refreshClaim?.bind(queue), "refresh claim");
      const delayed = vi.fn<typeof refresh>(async (...args) => {
        await resume.promise;
        return await refresh(...args);
      });
      queue.refreshClaim = delayed;
      try {
        owner.lifecycle.onAdoptionFinalizing();
        await vi.advanceTimersByTimeAsync(INGRESS_CLAIM_LEASE_MS / 3);
        expect(delayed).toHaveBeenCalledOnce();
        await expectDefined(owner.lifecycle.onCancelled, "cancel callback")();
        resume.resolve();
        await expect(
          expectDefined(delayed.mock.results[0]?.value, "delayed refresh"),
        ).resolves.toBe(false);
        await expect(owner.lifecycle.onAdopted()).rejects.toThrow("ingress dispatch stopped");
        expect(owner.lifecycle.abortSignal.aborted).toBe(false);
      } finally {
        resume.resolve();
        await Promise.allSettled(
          delayed.mock.results.flatMap((entry) => (entry.type === "return" ? [entry.value] : [])),
        );
        owner.drain.dispose();
      }
    });
  });

  it("joins duplicate callbacks while the cancellation release is pending", async () => {
    await withTempState(async (stateDir) => {
      const queue = createTestIngressQueue(stateDir);
      await queue.enqueue("cancel-twice", { text: "input" });
      const owner = await deferNext(queue);
      const resume = createDeferredCore();
      const release = vi.fn(queue.release.bind(queue));
      const refresh = vi.fn(expectDefined(queue.refreshClaim?.bind(queue), "refresh claim"));
      queue.refreshClaim = refresh;
      queue.release = async (...args) => {
        const committed = await release(...args);
        await resume.promise;
        return committed;
      };
      const cancel = expectDefined(owner.lifecycle.onCancelled, "cancel callback");
      const first = cancel();
      const finished = vi.fn();
      const duplicates = [
        cancel(),
        owner.lifecycle.onAbandoned(),
        owner.lifecycle.onFailed?.(new Error("late")),
      ].map((result) => Promise.resolve(result).then(finished));
      try {
        await vi.advanceTimersByTimeAsync(0);
        expect(release).toHaveBeenCalledOnce();
        expect(finished).not.toHaveBeenCalled();
        await expect(expectDefined(release.mock.results[0]?.value, "release write")).resolves.toBe(
          true,
        );
        await vi.advanceTimersByTimeAsync(INGRESS_CLAIM_LEASE_MS / 3);
        await expect(expectDefined(refresh.mock.results[0]?.value, "claim refresh")).resolves.toBe(
          false,
        );
        await expect(owner.lifecycle.onAdopted()).rejects.toThrow("ingress dispatch stopped");
        expect(owner.lifecycle.abortSignal.aborted).toBe(false);
        expect(finished).not.toHaveBeenCalled();
      } finally {
        resume.resolve();
        await Promise.allSettled([first, ...duplicates]);
        owner.drain.dispose();
      }
      expect(finished).toHaveBeenCalledTimes(3);
      expect(await queue.listPending()).toMatchObject([{ id: "cancel-twice", attempts: 0 }]);
    });
  });

  it("keeps a successor claim fenced from retired callbacks", async () => {
    await withTempState(async (stateDir) => {
      const queue = createTestIngressQueue(stateDir);
      await queue.enqueue("replacement", { text: "deferred" }, { laneKey: "lane" });
      const old = await deferNext(queue);
      const retired = await queue.listClaims();
      old.drain.dispose();
      const next = await deferNext(queue, undefined, 60_000);
      try {
        const before = await queue.listClaims();
        expect(before).toHaveLength(1);
        expect(before[0]?.claim.token).not.toBe(retired[0]?.claim.token);
        old.heartbeat();
        await vi.advanceTimersByTimeAsync(1_100);
        expect(await queue.listClaims()).toEqual(before);
        expect(await queue.listPending()).toEqual([]);
        await expect(old.lifecycle.onAdopted()).rejects.toSatisfy(isIngressAdoptionLostError);
        await next.lifecycle.onAdopted();
        expect((await queue.enqueue("replacement", { text: "duplicate" })).kind).toBe("completed");
      } finally {
        old.drain.dispose();
        next.drain.dispose();
      }
    });
  });
});

describe("channel ingress drain reclaimed claims", () => {
  afterEach(() => closeOpenClawStateDatabaseForTest());

  it("does not report a retry after the claim was reclaimed", async () => {
    await withTempState(async (stateDir) => {
      const queue = createTestIngressQueue(stateDir, { now: () => 10_000 });
      await queue.enqueue("evt-head", { text: "question" }, { laneKey: "dm" });
      let lifecycle: ChannelIngressDispatchLifecycle | undefined;
      const logs: string[] = [];
      const drain = createChannelIngressDrain({
        queue,
        onLog: (message) => logs.push(message),
        dispatchClaimedEvent: (_event, current) => {
          lifecycle = current;
          return { kind: "deferred" };
        },
      });
      try {
        await drain.drainOnce();
        await vi.waitFor(() => expect(lifecycle).toBeDefined());
        expect(await queue.recoverStaleClaims({ staleMs: 0, now: 10_001 })).toBe(1);
        await expectDefined(
          expectDefined(lifecycle, "deferred lifecycle").onFailed,
          "failure callback",
        )(new Error("dispatch failure"));
        expect(await queue.listFailed?.()).toHaveLength(0);
        expect(await queue.listPending()).toHaveLength(1);
        expect(logs.some((message) => message.includes("; keeping for retry:"))).toBe(false);
      } finally {
        drain.dispose();
      }
    });
  });
});

describe("channel ingress drain debounce failures", () => {
  afterEach(() => {
    vi.useRealTimers();
    closeOpenClawStateDatabaseForTest();
  });

  it("keeps a stopped debounce admission replayable without spending an attempt", async () => {
    await withTempState(async (stateDir) => {
      const queue = createTestIngressQueue(stateDir);
      await queue.enqueue("stopped", { text: "queued" });
      const abort = new AbortController();
      const onError = vi.fn();
      const debouncer = createInboundDebouncer<ChannelIngressDispatchLifecycle>({
        debounceMs: 0,
        buildKey: () => "shared",
        onFlush: (entries, createFlush) =>
          createFlush({
            lifecycle: entries[0],
            dispatch: async (lifecycle) => {
              abort.abort(new Error("watch stopped"));
              lifecycle.assertDispatchable?.();
              await lifecycle.onAdopted();
            },
          }),
        onError,
      });
      const drain = createChannelIngressDrain({
        queue,
        abortSignal: abort.signal,
        retryPolicy: { maxAttempts: 1, deadLetterMinAgeMs: 0 },
        dispatchClaimedEvent: async (_event, lifecycle) => {
          await debouncer.enqueue(lifecycle);
          return { kind: "deferred" };
        },
      });
      try {
        await drain.drainOnce();
        await drain.waitForIdle();
        await debouncer.drain();
        expect(onError).toHaveBeenCalledOnce();
        expect(await queue.listClaims()).toEqual([]);
        expect(await queue.listFailed?.()).toEqual([]);
        const pending = await queue.listPending();
        expect(pending).toMatchObject([{ id: "stopped", attempts: 0 }]);
        expect(pending[0]?.lastError).toBeUndefined();
      } finally {
        drain.dispose();
      }
    });
  });

  it("retries a pre-admission failure without waiting for the watchdog", async () => {
    await withTempState(async (stateDir) => {
      let clock = 10_000;
      const queue = createTestIngressQueue(stateDir, { now: () => clock });
      await queue.enqueue(
        "debounced-retry",
        { text: "retry me" },
        {
          laneKey: "shared",
          receivedAt: clock,
        },
      );
      const sessionError = new Error("Session changed while starting work. Retry.");
      const reportedErrors: unknown[] = [];
      let attempt = 0;
      const debouncer = createInboundDebouncer<{ lifecycle: ChannelIngressDispatchLifecycle }>({
        debounceMs: 0,
        buildKey: () => "shared",
        onFlush: (entries, createFlush) =>
          createFlush({
            lifecycle: entries[0]?.lifecycle,
            dispatch: async (lifecycle) => {
              attempt += 1;
              if (attempt === 1) {
                throw sessionError;
              }
              await lifecycle.onAdopted();
            },
          }),
        onError: (error) => reportedErrors.push(error),
      });
      const drain = createChannelIngressDrain<Payload>({
        queue,
        now: () => clock,
        adoptionStallTimeoutMs: DEFAULT_INGRESS_ADOPTION_STALL_MS,
        retryPolicy: { baseMs: 1_000, maxMs: 1_000 },
        dispatchClaimedEvent: async (_event, lifecycle) => {
          await debouncer.enqueue({ lifecycle });
          return { kind: "deferred" };
        },
      });

      expect(await drain.drainOnce()).toEqual({ started: 1 });
      await drain.waitForIdle();
      expect(await queue.listPending({ limit: "all" })).toMatchObject([
        { id: "debounced-retry", attempts: 1, lastError: sessionError.message },
      ]);
      expect(await queue.listFailed?.({ limit: "all" })).toEqual([]);

      clock += 1_000;
      expect(await drain.drainOnce()).toEqual({ started: 1 });
      await drain.waitForIdle();
      await debouncer.drain();

      expect(attempt).toBe(2);
      expect(reportedErrors).toEqual([sessionError]);
      expect(await queue.listPending({ limit: "all" })).toEqual([]);
      expect(await queue.listClaims()).toEqual([]);
      expect(await queue.listFailed?.({ limit: "all" })).toEqual([]);
      expect(await queue.enqueue("debounced-retry", { text: "retry me" })).toMatchObject({
        kind: "completed",
      });
      drain.dispose();
    });
  });

  it("keeps watchdog ownership when retry settlement keeps failing", async () => {
    vi.useFakeTimers();
    await withTempState(async (stateDir) => {
      let clock = 10_000;
      const queue = createTestIngressQueue(stateDir, { now: () => clock });
      await queue.enqueue(
        "debounced-settlement-failure",
        { text: "retry me" },
        { laneKey: "shared", receivedAt: clock },
      );
      queue.release = async () => {
        throw new Error("persistent release failure");
      };
      const log = vi.fn();

      const sessionError = new Error("Session changed while starting work. Retry.");
      const debouncer = createInboundDebouncer<{ lifecycle: ChannelIngressDispatchLifecycle }>({
        debounceMs: 0,
        buildKey: () => "shared",
        onFlush: (entries, createFlush) =>
          createFlush({
            lifecycle: entries[0]?.lifecycle,
            dispatch: async () => {
              throw sessionError;
            },
          }),
        onError: () => undefined,
      });
      const drain = createChannelIngressDrain<Payload>({
        queue,
        now: () => clock,
        adoptionStallTimeoutMs: 200_000,
        onLog: log,
        dispatchClaimedEvent: async (_event, lifecycle) => {
          await debouncer.enqueue({ lifecycle });
          return { kind: "deferred" };
        },
      });

      expect(await drain.drainOnce()).toEqual({ started: 1 });
      await vi.advanceTimersByTimeAsync(127_000);
      clock += 127_000;
      await drain.waitForIdle();

      expect((await queue.listClaims()).map((claim) => claim.id)).toEqual([
        "debounced-settlement-failure",
      ]);
      expect(drain.activeLaneKeys().has("shared")).toBe(true);

      clock += 73_000;
      await vi.advanceTimersByTimeAsync(73_000);
      expect((await queue.listClaims()).map((claim) => claim.id)).toEqual([
        "debounced-settlement-failure",
      ]);
      expect(await queue.listFailed?.({ limit: "all" })).toEqual([]);
      expect(drain.activeLaneKeys().has("shared")).toBe(true);
      expect(log).toHaveBeenCalledWith(
        expect.stringContaining("applying retry policy (handler-timeout)"),
      );
      drain.dispose();
    });
  });
});

describe("channel ingress drain async work ownership", () => {
  afterEach(() => {
    resetGatewayWorkAdmission();
  });

  it("tracks a monitor delivery after its webhook pump closes and a queued followup after delivery settles", async () => {
    await withTempState(async (stateDir) => {
      const queue = createTestIngressQueue(stateDir);
      const turnGate = createDeferredCore();
      const followupGate = createDeferredCore();
      const followupFinished = createDeferredCore();
      const pumpSignals: AbortSignal[] = [];
      const events: string[] = [];
      const followupKey = `ingress-async-work:${stateDir}`;
      const monitor = createChannelIngressMonitor<Payload, Payload, Payload>({
        queue,
        inspect: (raw) => ({ eventId: raw.text, laneKey: "lane-a" }),
        payload: {
          version: 1,
          serialize: (raw) => raw,
          deserialize: (raw) => raw,
          encode: ({ body }) => body,
          decode: (body) => ({ version: 1, body }),
          createClaimError: (kind) => new Error(kind),
        },
        pollIntervalMs: 60_000,
        retention: "standard",
        runPumpTask: (work) =>
          runDetachedWebhookWork(async () => {
            const signal = getAsyncWorkSignal();
            expect(signal).toBeDefined();
            if (signal) {
              pumpSignals.push(signal);
            }
            await work();
          }),
        deliver: async (_raw, lifecycle) => {
          await turnGate.promise;
          await trackAsyncWork(() => events.push("turn"));
          enqueueFollowupRun(followupKey, createQueueTestRun({ prompt: "followup" }), {
            mode: "followup",
            debounceMs: 0,
          });
          scheduleFollowupDrain(followupKey, async () => {
            try {
              await followupGate.promise;
              await trackAsyncWork(() => events.push("followup"));
            } finally {
              followupFinished.resolve();
            }
          });
          await lifecycle.onAdopted();
        },
      });

      try {
        await monitor.admit({ text: "evt-scope" });
        monitor.start();
        await monitor.waitForPumpIdle();
        await vi.waitFor(() => expect(pumpSignals[0]?.aborted).toBe(true));
        expect(events).toEqual([]);

        turnGate.resolve();
        await monitor.waitForIdle();
        expect(events).toEqual(["turn"]);
        await expect(queue.listPending()).resolves.toEqual([]);
        await expect(queue.listClaims()).resolves.toEqual([]);

        followupGate.resolve();
        await followupFinished.promise;
        expect(events).toEqual(["turn", "followup"]);
      } finally {
        turnGate.resolve();
        followupGate.resolve();
        await monitor.stop();
        clearFollowupQueue(followupKey, "reset");
        await vi.waitFor(() => expect(getActiveGatewayRootWorkCount()).toBe(0));
      }
    });
  });
});
