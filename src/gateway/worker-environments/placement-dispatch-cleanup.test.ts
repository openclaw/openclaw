import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred, withinTest } from "../../../test/helpers/promise.js";
import type { WorkerProvider } from "../../plugins/types.js";
import { sessionChanges } from "../../sessions/session-row-changes.js";
import { REQUEST } from "./placement-dispatch-test-fixtures.js";
import { createHarness, createRecoveryService } from "./placement-dispatch-test-harness.js";
import { createWorkerSessionPlacementStore } from "./placement-store.js";
import { providerService } from "./provider-lifecycle.test-support.js";
import * as support from "./service.test-support.js";

describe("worker placement cleanup", () => {
  support.setupWorkerEnvironmentServiceSuite();

  it("returns a startup failure before accepted destroy settles and retains late cleanup failures", async ({
    signal,
  }) => {
    const placementStore = createWorkerSessionPlacementStore({
      database: support.testState.stateDb,
      now: () => 1_000,
    });
    const harness = await createHarness(support.testState.stateDb, placementStore, {
      failAt: "sync",
    });
    const environmentId = harness.attached.environmentId;
    await support.seedReady(environmentId);
    const confirmation = createDeferred();
    const failed = createDeferred();
    const destroy = vi.fn<WorkerProvider["destroy"]>(async (lease) => {
      lease.onCleanupAccepted?.();
      await confirmation.promise;
      throw new Error("release confirmation failed");
    });
    const warned = createDeferred();
    const warn = vi.fn(() => warned.resolve());
    const environments = providerService(
      { destroy, supportsCleanupAcceptance: true },
      { logger: { warn } },
    );
    harness.environments.destroy = environments.destroy;
    harness.environments.reclaim = environments.reclaim;
    onTestFinished(
      sessionChanges.subscribe(() => {
        if (environments.get(environmentId)?.lastError === "release confirmation failed") {
          failed.resolve();
        }
      }),
    );
    const dispatch = harness.service.dispatch(REQUEST);
    const startedAt = performance.now();
    try {
      await expect(withinTest(dispatch, signal)).rejects.toThrow("sync failed");
      console.info(
        `startup failure returned in ${(performance.now() - startedAt).toFixed(1)}ms with provider confirmation unresolved`,
      );
      expect(harness.placements.current()).toMatchObject({
        state: "failed",
        recoveryError: "sync failed",
      });
      expect(environments.get(environmentId)).toMatchObject({
        state: "destroying",
        leaseId: `lease:${environmentId}`,
        destroyRequestedAtMs: support.testState.nowMs,
      });
      confirmation.resolve();
      await withinTest(failed.promise, signal);
      await withinTest(warned.promise, signal);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("release confirmation failed"));
      expect(environments.get(environmentId)).toMatchObject({
        state: "destroying",
        lastError: "release confirmation failed",
        leaseId: `lease:${environmentId}`,
      });
      destroy.mockResolvedValue(undefined);
      await environments.reconcileOnce();
      expect(environments.get(environmentId)?.state).toBe("destroyed");
    } finally {
      confirmation.resolve();
      await dispatch.catch(() => {});
    }
  });

  it("preserves the dispatch error when cleanup advances the placement generation", async () => {
    const placementStore = createWorkerSessionPlacementStore({
      database: support.testState.stateDb,
      now: () => 1_000,
    });
    let newerPlacement: Awaited<ReturnType<typeof placementStore.fail>> | undefined;
    const harness = await createHarness(support.testState.stateDb, placementStore, {
      failAt: "sync",
      afterDestroy: async () => {
        const current = await placementStore.getAsync(REQUEST.sessionId);
        if (!current) {
          throw new Error("expected dispatch placement");
        }
        newerPlacement = await placementStore.fail({
          sessionId: REQUEST.sessionId,
          expectedGeneration: current.generation,
          recoveryError: "newer cleanup failure",
        });
      },
    });

    const error = await harness.service.dispatch(REQUEST).catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(AggregateError);
    expect(error).toMatchObject({
      message: expect.stringContaining("sync failed"),
      errors: [
        expect.objectContaining({ message: "sync failed" }),
        expect.objectContaining({ message: expect.stringContaining("changed before failure") }),
      ],
      cause: expect.objectContaining({
        message: expect.stringContaining("changed before failure"),
      }),
    });
    expect(await placementStore.getAsync(REQUEST.sessionId)).toEqual(newerPlacement);
  });

  it("retries pending failed-environment teardown before clearing the placement", async () => {
    const placementStore = createWorkerSessionPlacementStore({
      database: support.testState.stateDb,
      now: () => 1_000,
    });
    const harness = await createHarness(support.testState.stateDb, placementStore, {
      failAt: "sync",
      destroyFails: true,
      destroyFailureState: "destroying",
    });
    await expect(harness.service.dispatch(REQUEST)).rejects.toThrow("sync failed");
    expect(harness.placements.current()).toMatchObject({
      state: "failed",
      recoveryError: expect.stringContaining("environment destroy: destroy pending"),
    });
    const originalFailure = harness.placements.current()?.recoveryError;

    await harness.service.reconcileActive();
    await harness.service.reconcileActive();
    expect(harness.placements.current()).toMatchObject({
      recoveryError: originalFailure,
      terminalReason: originalFailure,
    });

    const cleanupError = "release is pending; retry after provider cleanup advances";
    vi.mocked(harness.environments.destroy).mockRejectedValueOnce(new Error(cleanupError));
    await expect(harness.service.reclaim(REQUEST)).rejects.toThrow(cleanupError);
    expect(harness.placements.current()).toMatchObject({
      state: "failed",
      environmentId: harness.attached.environmentId,
      recoveryError: `${originalFailure}; environment destroy: ${cleanupError}`,
      terminalReason: originalFailure,
    });
    expect(harness.environments.get(harness.attached.environmentId)).toMatchObject({
      state: "destroying",
    });

    const latestCause = "provider cleanup rejected the resource identity";
    const latestError = `provider cleanup ${"progress ".repeat(200)}${latestCause}`;
    vi.mocked(harness.environments.destroy).mockRejectedValue(new Error(latestError));
    await harness.service.reconcileActive();
    const latestFailure = harness.placements.current()?.recoveryError;
    expect(latestFailure).toContain("sync failed");
    expect(latestFailure).toContain(latestCause);
    expect(latestFailure).not.toContain(cleanupError);
    expect(latestFailure!.length).toBeLessThanOrEqual(1_024);
    await harness.service.reconcileActive();
    expect(harness.placements.current()).toMatchObject({
      recoveryError: latestFailure,
      terminalReason: originalFailure,
    });

    vi.mocked(harness.environments.destroy).mockImplementationOnce(async () => {
      harness.markEnvironmentDestroyed();
      const destroyed = harness.environments.get(harness.attached.environmentId);
      if (!destroyed) {
        throw new Error("expected destroyed environment");
      }
      return destroyed;
    });
    await expect(
      harness.service.reclaim({
        sessionId: REQUEST.sessionId,
        sessionKey: REQUEST.sessionKey,
        agentId: REQUEST.agentId,
      }),
    ).resolves.toMatchObject({ state: "local" });
    expect(harness.environments.destroy).toHaveBeenCalledTimes(7);
  });

  it("provisions a new worker when a session returns after its placement was retired", async () => {
    let now = 1_000;
    const placements = createWorkerSessionPlacementStore({
      database: support.testState.stateDb,
      now: () => ++now,
    });
    const provision = vi.fn<WorkerProvider["provision"]>(async () => {
      throw new Error("provider interrupted");
    });
    const service = await createRecoveryService(
      placements,
      support.createService(support.createProvider({ provision })),
    );
    const request = { ...REQUEST, executionMode: "remote-exec" as const };

    await expect(service.dispatch(request)).rejects.toThrow("provider interrupted");
    const retired = (await placements.getAsync(REQUEST.sessionId))!;
    await placements.retireSessionPlacementAsync({
      sessionId: retired.sessionId,
      expectedState: "failed",
      expectedGeneration: retired.generation,
    });

    await expect(service.dispatch(request)).rejects.toThrow("provider interrupted");
    expect(provision).toHaveBeenCalledTimes(2);
    expect((await placements.getAsync(REQUEST.sessionId))?.environmentId).not.toBe(
      retired.environmentId,
    );
  });
});
