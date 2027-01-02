import { AsyncLocalStorage } from "node:async_hooks";
import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { createEnteredGate } from "../../agents/entered-gate.test-support.js";
import { ownedTranscriptWriteContext } from "../../config/sessions/transcript-write-context-store.js";
import {
  assertOwnedTranscriptWriteCommit,
  withOwnedSessionTranscriptWrites,
} from "../../config/sessions/transcript-write-context.js";
import { SqliteWorkerError } from "../../infra/sqlite-worker-contract.js";
import { createOwnedTestInstance } from "../../plugins/plugin-instance.test-support.js";
import { getPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import {
  getActiveGatewayRootWorkCount,
  getActiveGatewayRootWorkHolders,
  resetGatewayWorkAdmission,
  tryBeginGatewayRootWorkAdmission,
  tryBeginGatewaySuspendAdmission,
} from "../../process/gateway-work-admission.js";
import { INGRESS_CLAIM_LEASE_MS } from "./ingress-claim-owner.js";
import { createChannelIngressMonitor } from "./ingress-monitor.js";
import {
  createMonitor,
  PermanentIngressError,
  useIngressMonitorQueueFixture,
  type RawEvent,
  type StoredEvent,
} from "./ingress-monitor.test-harness.js";
import type { ChannelIngressQueue } from "./ingress-queue.js";

const runWithQueue = useIngressMonitorQueueFixture();
const raw: RawEvent = { id: "fresh", lane: "a", text: "synthetic message" };
const payload = { version: 1 as const, rawEvent: JSON.stringify(raw) };

function createFixture(queue: ChannelIngressQueue<StoredEvent>) {
  const monitors: ReturnType<typeof createMonitor>[] = [];
  const gate = createEnteredGate();
  const deliver = vi.fn();
  const track = async (monitor: ReturnType<typeof createMonitor>) => {
    monitors.push(monitor);
    monitor.start();
    await monitor.waitForIdle();
    return monitor;
  };
  return {
    queue,
    deliver,
    track,
    entered: gate.entered,
    release: gate.release,
    ack: gate.wait,
    start: (options: Parameters<typeof createMonitor>[2] = { pollIntervalMs: 60_000 }) =>
      track(createMonitor(queue, deliver, options)),
    stop: async () => {
      gate.release();
      for (const monitor of monitors) {
        await monitor.stop();
      }
    },
  };
}

async function withQueue(run: (fixture: ReturnType<typeof createFixture>) => Promise<void>) {
  await runWithQueue(async (queue) => {
    const fixture = createFixture(queue);
    try {
      await run(fixture);
    } finally {
      await fixture.stop();
    }
  });
}

describe("idle ingress admission", () => {
  it.each([
    { plugin: false, fast: true },
    { plugin: false, fast: false },
    { plugin: true, fast: true },
    { plugin: true, fast: false },
  ])(
    "isolates the delivery owner (plugin=$plugin, fresh claim=$fast)",
    async ({ plugin, fast }) => {
      await withQueue(async ({ queue, deliver, track, ack, entered, release }) => {
        const instance = plugin ? createOwnedTestInstance("ingress-owner") : undefined;
        const turn = new AsyncLocalStorage<string>();
        const targetA = {
          agentId: "main",
          sessionId: "A",
          sessionKey: "agent:main:a",
          storePath: "/tmp/ingress-sessions.json",
        };
        const targetB = { ...targetA, sessionId: "B", sessionKey: "agent:main:b" };
        const complete = vi.spyOn(queue, "complete");
        const retry = vi.spyOn(queue, "release");
        const fused = vi.spyOn(queue, "enqueueAndClaim");
        const adopted = vi.fn();
        deliver.mockImplementation(async (_event, lifecycle, claim) => {
          expect(turn.getStore()).toBeUndefined();
          expect(ownedTranscriptWriteContext.getStore()).toBeUndefined();
          expect(getPluginRuntimeGatewayRequestScope()?.pluginId).toBe(instance?.pluginId);
          expect(claim.attempts).toBe(0);
          assertOwnedTranscriptWriteCommit(targetB);
          await lifecycle.onAdopted();
          adopted();
          return { kind: "deferred" };
        });
        const makeMonitor = () =>
          createMonitor(fast ? queue : { ...queue, enqueueAndClaim: undefined }, deliver, {
            pollIntervalMs: 60_000,
            onDurableAdmission: ack,
          });
        const monitor = await track(instance ? instance.run(makeMonitor) : makeMonitor());
        const admission = turn.run("installing-turn", () =>
          withOwnedSessionTranscriptWrites(
            {
              sessionTarget: targetA,
              assertCommitAllowed: () => {},
              withTranscriptWrite: async (write) => await write(),
            },
            async () => {
              assertOwnedTranscriptWriteCommit(targetA);
              expect(() => assertOwnedTranscriptWriteCommit(targetB)).toThrow(
                "session writer claim changed",
              );
              return monitor.admit(raw);
            },
          ),
        );
        try {
          await entered;
          expect(deliver).not.toHaveBeenCalled();
          expect(fused).toHaveBeenCalledTimes(fast ? 1 : 0);
          expect(fast ? await queue.listClaims() : await queue.listPending()).toEqual([
            expect.objectContaining({ id: raw.id, attempts: 0 }),
          ]);
          release();
          await admission;
          await monitor.waitForIdle();
          expect(deliver).toHaveBeenCalledOnce();
          expect(adopted).toHaveBeenCalledOnce();
          expect(complete).toHaveBeenCalledOnce();
          expect(retry).not.toHaveBeenCalled();
          expect(await queue.enqueue(raw.id, payload)).toMatchObject({ kind: "completed" });
        } finally {
          release();
          await admission;
        }
      });
    },
  );

  it.each([false, true])(
    "retains admitted webhook root work across detached fresh-claim dispatch (plugin=%s)",
    async (plugin) => {
      resetGatewayWorkAdmission();
      try {
        await withQueue(async ({ queue, deliver, track }) => {
          const instance = plugin ? createOwnedTestInstance("webhook-ingress-owner") : undefined;
          const turn = new AsyncLocalStorage<string>();
          const targetA = {
            agentId: "main",
            sessionId: "A",
            sessionKey: "agent:main:a",
            storePath: "/tmp/webhook-ingress-sessions.json",
          };
          const targetB = { ...targetA, sessionId: "B", sessionKey: "agent:main:b" };
          const deliverStarted = createDeferred();
          const releaseDelivery = createDeferred();
          let trackedInsideDelivery = false;
          deliver.mockImplementation(async (_event, lifecycle, claim) => {
            expect(turn.getStore()).toBeUndefined();
            expect(ownedTranscriptWriteContext.getStore()).toBeUndefined();
            expect(getPluginRuntimeGatewayRequestScope()?.pluginId).toBe(instance?.pluginId);
            expect(claim.attempts).toBe(0);
            assertOwnedTranscriptWriteCommit(targetB);
            trackedInsideDelivery =
              getActiveGatewayRootWorkCount({ excludeCurrent: true }) <
              getActiveGatewayRootWorkCount();
            deliverStarted.resolve();
            await releaseDelivery.promise;
            await lifecycle.onAdopted();
          });
          const makeMonitor = () => createMonitor(queue, deliver, { pollIntervalMs: 60_000 });
          const monitor = await track(instance ? instance.run(makeMonitor) : makeMonitor());
          const webhook = tryBeginGatewayRootWorkAdmission("http:webhook");
          expect(webhook).not.toBeNull();
          try {
            await webhook!.run(() =>
              turn.run("webhook-request", () =>
                withOwnedSessionTranscriptWrites(
                  {
                    sessionTarget: targetA,
                    assertCommitAllowed: () => {},
                    withTranscriptWrite: async (write) => await write(),
                  },
                  async () => {
                    await monitor.admit(raw);
                  },
                ),
              ),
            );
            webhook!.release();
            await deliverStarted.promise;
            expect(trackedInsideDelivery).toBe(true);
            expect(getActiveGatewayRootWorkCount()).toBe(1);
            expect(getActiveGatewayRootWorkHolders()).toEqual(["http:webhook"]);
            releaseDelivery.resolve();
            await monitor.waitForIdle();
            expect(deliver).toHaveBeenCalledOnce();
            expect(getActiveGatewayRootWorkCount()).toBe(0);
            expect(await queue.enqueue(raw.id, payload)).toMatchObject({ kind: "completed" });
          } finally {
            releaseDelivery.resolve();
            webhook?.release();
          }
        });
      } finally {
        resetGatewayWorkAdmission();
      }
    },
  );

  it("acknowledges a durable fresh claim when the plugin quiesces before dispatch", async () => {
    await withQueue(async ({ queue, deliver, track }) => {
      const instance = createOwnedTestInstance("quiescing-ingress");
      const append = queue.enqueueAndClaim!.bind(queue);
      vi.spyOn(queue, "enqueueAndClaim").mockImplementationOnce(async (...args) => {
        const result = await append(...args);
        expect(result.freshClaim).toBeDefined();
        instance.quiesce();
        return result;
      });
      const ack = vi.fn();
      const failure = vi.fn();
      const monitor = await track(
        instance.run(() =>
          createMonitor(queue, deliver, {
            pollIntervalMs: 60_000,
            onDurableAdmission: ack,
            onAdmissionFailure: failure,
          }),
        ),
      );
      try {
        await expect(instance.run(() => monitor.admit(raw))).resolves.toMatchObject({
          kind: "durable",
          queueResult: { kind: "accepted" },
        });
        expect(ack).toHaveBeenCalledOnce();
        expect(failure).not.toHaveBeenCalled();
        expect(deliver).not.toHaveBeenCalled();
        expect(await queue.listClaims()).toEqual([
          expect.objectContaining({ id: raw.id, attempts: 0 }),
        ]);
        instance.resume();
        await monitor.waitForIdle();
        expect(deliver).toHaveBeenCalledOnce();
        expect(await queue.enqueue(raw.id, payload)).toMatchObject({ kind: "completed" });
      } finally {
        instance.resume();
      }
    });
  });

  it("persists a reconciled lane before delivering a fresh singleton", async () => {
    await withQueue(async ({ queue, deliver, track }) => {
      let deliveredLaneKeys: Array<string | undefined> = [];
      deliver.mockImplementation(async () => {
        deliveredLaneKeys = (await queue.listClaims()).map((claim) => claim.laneKey);
      });
      const monitor = await track(
        createChannelIngressMonitor<RawEvent, string, StoredEvent>({
          queue,
          inspect: (event, context) => ({
            eventId: event.id,
            laneKey: context.phase === "admission" ? "lane:old" : "lane:new",
          }),
          payload: {
            storage: "raw-event",
            version: 1,
            serialize: (event) => JSON.stringify(event),
            deserialize: (body) => JSON.parse(body) as RawEvent,
            createClaimError: (kind) => new PermanentIngressError(kind),
          },
          deliver,
          pollIntervalMs: 60_000,
          retention: { pruneIntervalMs: 60_000 },
          drain: {
            deriveLaneKey: () => "lane:new",
            reconcileStoredLaneKey: (_record, stored, derived) =>
              stored === "lane:old" && derived === "lane:new",
            resolveNonRetryableFailure: (error) =>
              error instanceof PermanentIngressError
                ? { reason: "invalid-event", message: error.message }
                : null,
          },
        }),
      );
      await monitor.admit(raw);
      await monitor.waitForIdle();
      expect(deliver).toHaveBeenCalledOnce();
      expect(deliveredLaneKeys).toEqual(["lane:new"]);
      expect(await queue.enqueue(raw.id, payload)).toMatchObject({ kind: "completed" });
    });
  });

  it("owns the fresh claim before ACK and delivers once even when ACK fails", async () => {
    await withQueue(async ({ queue, deliver, start, ack, entered, release }) => {
      const ackError = new Error("synthetic ACK failure");
      const monitor = await start({
        pollIntervalMs: 60_000,
        onDurableAdmission: async () => {
          await ack();
          throw ackError;
        },
      });
      const admission = monitor.admit(raw);
      const failedAdmission = expect(admission).rejects.toBe(ackError);
      try {
        await entered;
        expect(await queue.listClaims()).toEqual([
          expect.objectContaining({ id: raw.id, payload, attempts: 0 }),
        ]);
        expect(deliver).not.toHaveBeenCalled();
        release();
        await failedAdmission;
        await monitor.waitForIdle();
        expect(deliver).toHaveBeenCalledOnce();
        expect(await queue.enqueue(raw.id, payload)).toMatchObject({ kind: "completed" });
      } finally {
        release();
        await failedAdmission;
      }
    });
  });

  it("refreshes the claim during a slow ACK without starting the dispatch watchdog", async () => {
    await withQueue(async ({ queue, deliver, start, ack, entered, release }) => {
      const refreshed = createDeferred();
      const refresh = queue.refreshClaim!.bind(queue);
      vi.spyOn(queue, "refreshClaim").mockImplementation(async (...args) => {
        try {
          return await refresh(...args);
        } finally {
          refreshed.resolve();
        }
      });
      let currentTime = Date.now();
      const monitor = await start({
        now: () => currentTime,
        pollIntervalMs: 24 * 60 * 60 * 1_000,
        onDurableAdmission: ack,
      });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
      const admission = monitor.admit(raw);
      try {
        await entered;
        expect(await queue.listClaims()).toHaveLength(1);
        currentTime += INGRESS_CLAIM_LEASE_MS / 3;
        await vi.advanceTimersByTimeAsync(INGRESS_CLAIM_LEASE_MS / 3);
        await refreshed.promise;
        expect(await queue.listClaims()).toEqual([
          expect.objectContaining({
            id: raw.id,
            attempts: 0,
            claim: expect.objectContaining({ claimedAt: currentTime }),
          }),
        ]);
        expect(deliver).not.toHaveBeenCalled();
        release();
        await admission;
        await monitor.waitForIdle();
        expect(deliver).toHaveBeenCalledOnce();
      } finally {
        release();
        await admission;
        await monitor.stop();
        vi.useRealTimers();
      }
    });
  });

  it("recovers a committed claim after an unknown append receipt without retry or ACK", async () => {
    await withQueue(async ({ queue, deliver, start }) => {
      const append = queue.enqueueAndClaim!.bind(queue);
      const failure = new Error("synthetic lost receipt", {
        cause: new AggregateError([new SqliteWorkerError("lost reply", "outcome-unknown")]),
      });
      const enqueue = vi.spyOn(queue, "enqueueAndClaim").mockImplementation(async (...args) => {
        await append(...args);
        throw failure;
      });
      const ack = vi.fn();
      const monitor = await start({
        pollIntervalMs: 60_000,
        appendRetryDelaysMs: [0, 0, 0],
        onDurableAdmission: ack,
      });
      await expect(monitor.admit(raw)).rejects.toBe(failure);
      await monitor.waitForIdle();
      expect(enqueue).toHaveBeenCalledOnce();
      expect(ack).not.toHaveBeenCalled();
      expect(deliver).toHaveBeenCalledOnce();
      expect(await queue.enqueue(raw.id, payload)).toMatchObject({ kind: "completed" });
    });
  });

  it.each(["stop", "suspend"] as const)(
    "returns an unstarted claim without consuming retries when %s wins during ACK",
    async (action) => {
      await withQueue(async ({ queue, deliver, start, ack, entered, release }) => {
        const monitor = await start({
          pollIntervalMs: 60_000,
          onDurableAdmission: ack,
        });
        let suspension: ReturnType<typeof tryBeginGatewaySuspendAdmission> = null;
        let stopping: Promise<void> | undefined;
        const admission = monitor.admit(raw);
        try {
          await entered;
          expect(await queue.listClaims()).toHaveLength(1);
          if (action === "stop") {
            stopping = monitor.stop();
          } else {
            suspension = tryBeginGatewaySuspendAdmission(() => {});
            expect(suspension?.drain()).toBe(true);
          }
          release();
          await admission;
          await stopping;
          await monitor.waitForIdle();
          expect(deliver).not.toHaveBeenCalled();
          expect(await queue.listClaims()).toEqual([]);
          const pending = await queue.listPending();
          expect(pending).toEqual([expect.objectContaining({ id: raw.id, attempts: 0 })]);
          expect(pending[0]).not.toHaveProperty("lastAttemptAt");
          expect(pending[0]).not.toHaveProperty("lastError");
          if (suspension) {
            expect(suspension.release()).toBe(true);
            await monitor.waitForIdle();
            expect(deliver).toHaveBeenCalledOnce();
          } else {
            await start();
            expect(deliver).toHaveBeenCalledOnce();
          }
        } finally {
          release();
          await admission;
          await monitor.stop();
          suspension?.rollback();
          suspension?.release();
        }
      });
    },
  );

  it("keeps a retry-delayed head ahead of fresh input", async () => {
    await withQueue(async ({ queue, deliver, start }) => {
      const head = { ...raw, id: "head" };
      await queue.enqueue(
        head.id,
        { version: 1, rawEvent: JSON.stringify(head) },
        { receivedAt: 1, laneKey: "lane:a" },
      );
      const claim = await queue.claim(head.id);
      expect(claim).not.toBeNull();
      await queue.release(claim!, { releasedAt: 10_000, lastError: "retry later" });
      let currentTime = 10_000;
      const delivered: string[] = [];
      deliver.mockImplementation((event: RawEvent) => {
        delivered.push(event.id);
      });
      const monitor = await start({ pollIntervalMs: 60_000, now: () => currentTime });
      await monitor.admit(raw);
      await monitor.waitForIdle();
      expect(delivered).toEqual([]);
      expect((await queue.listPending()).map((event) => event.id)).toEqual(["head", "fresh"]);
      currentTime += 1_000;
      monitor.requestDrain();
      await monitor.waitForIdle();
      expect(delivered).toEqual(["head", "fresh"]);
    });
  });

  it("preserves a peer claim and its payload on duplicate and later admissions", async () => {
    await withQueue(async ({ queue }) => {
      const first = await queue.enqueueAndClaim!(raw.id, payload, {
        ownerId: "peer",
        laneKey: "lane:a",
      });
      expect(first.result).toMatchObject({ kind: "accepted", duplicate: false });
      expect(first.freshClaim).toMatchObject({ claim: { ownerId: "peer" } });
      const duplicate = await queue.enqueueAndClaim!(
        raw.id,
        { version: 1, rawEvent: "different payload" },
        { ownerId: "local" },
      );
      expect(duplicate.freshClaim).toBeUndefined();
      expect(duplicate.result).toMatchObject({ kind: "claimed", duplicate: true });
      const tail = await queue.enqueueAndClaim!("tail", payload, { ownerId: "local" });
      expect(tail.result).toMatchObject({ kind: "accepted" });
      expect(tail.freshClaim).toBeUndefined();
      expect(await queue.listClaims()).toEqual([first.freshClaim]);
      expect((await queue.listPending()).map((event) => event.id)).toEqual(["tail"]);
      expect(await queue.complete(first.freshClaim!)).toBe(true);
      const completed = await queue.enqueueAndClaim!(raw.id, payload, { ownerId: "local" });
      expect(completed.result).toMatchObject({ kind: "completed", duplicate: true });
      expect(completed.freshClaim).toBeUndefined();
      expect(await queue.listClaims()).toEqual([]);
    });
  });

  it("wakes retry settlement for a fused claim without waiting for the poll timer", async () => {
    await withQueue(async ({ queue, deliver, start }) => {
      deliver
        .mockReturnValueOnce({ kind: "failed-retryable", error: new Error("retry once") })
        .mockReturnValue(undefined);
      const monitor = await start({
        pollIntervalMs: 60_000,
        retryPolicy: { baseMs: 0, maxMs: 0 },
      });
      await monitor.admit(raw);
      await monitor.waitForIdle();
      expect(deliver).toHaveBeenCalledTimes(2);
      expect(await queue.enqueue(raw.id, payload)).toMatchObject({ kind: "completed" });
    });
  });
});
