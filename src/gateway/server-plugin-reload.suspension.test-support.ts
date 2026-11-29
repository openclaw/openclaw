import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { expect, vi } from "vitest";
import {
  getGatewaySuspendStatus,
  prepareGatewaySuspend,
  resetGatewaySuspendCoordinatorForLifecycleRestart,
  resumeGatewaySuspend,
} from "../infra/gateway-suspend-coordinator.js";
import { getPluginInstance } from "../plugins/plugin-instance-scope.js";
import { setPluginEnabledInConfig } from "../plugins/toggle-config.js";
import { enqueueCommandInLane } from "../process/command-queue.js";
import {
  beginGatewayRestartSignalAdmission,
  isGatewayWorkAdmissionClosed,
  markGatewayRestartDraining,
  runWithGatewayIndependentRootWorkAdmission,
} from "../process/gateway-work-admission.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  createReloadChannel,
  expectChannelSignals,
  observeSettlement,
} from "./server-plugin-reload.active-call.test-support.js";
import {
  createRecoveryChannelManager,
  type RecoveryFixtureFactory,
} from "./server-plugin-reload.recovery.test-support.js";

export async function verifyReversibleFenceRecovery(
  createRecoveryFixture: RecoveryFixtureFactory,
  fence: "suspension" | "restart signal",
  operation: "disable" | "overlap",
) {
  const stopEntered = createDeferredCore();
  const releaseStop = createDeferredCore();
  const candidateCleanup = createDeferredCore();
  const recoveryWork = vi.fn(async () => "recovered");
  const channelIds = { first: "suspend-first", sibling: "suspend-sibling" } as const;
  const signals = { first: [] as AbortSignal[], sibling: [] as AbortSignal[] };
  let publicationAttempts = 0;
  const publicationFailed = createDeferredCore();
  const fixture = await createRecoveryFixture({
    generationOverlap: operation === "overlap",
    abortOnCandidateStart: false,
    beforePublish: async () => {
      if (operation === "overlap") {
        stopEntered.resolve();
        await releaseStop.promise;
      }
      if (++publicationAttempts === 1) {
        publicationFailed.resolve();
        throw new Error("fixture publication failed");
      }
    },
    prepareConfigEffects:
      operation === "overlap"
        ? () => ({
            retire() {},
            rollback: async () => {
              await enqueueCommandInLane("plugin-reload-recovery", recoveryWork);
            },
          })
        : undefined,
    initialStop: async () => {
      stopEntered.resolve();
      await releaseStop.promise;
    },
    recoveryStart: async () => {
      await enqueueCommandInLane("plugin-reload-recovery", recoveryWork);
    },
    candidateStop: async () => {
      candidateCleanup.resolve();
    },
    register: (api, owner) => {
      if (operation === "overlap" && owner === "first") {
        return;
      }
      api.registerChannel({
        plugin: {
          ...createReloadChannel(channelIds[owner], (_account, signal) => {
            signals[owner].push(signal);
          }),
          capabilities: { chatTypes: ["direct"], nativeCommands: false },
        },
      });
    },
  });
  const manager = createRecoveryChannelManager(fixture);
  fixture.runtime.channelManager = manager;
  const instance = getPluginInstance(fixture.previousRegistry.plugins[0]!);
  assert(instance);
  let releaseFence: (() => void) | undefined;
  let reloading: ReturnType<typeof observeSettlement> | undefined;
  try {
    if (operation === "disable") {
      await manager.startChannel(channelIds.first);
    }
    await manager.startChannel(channelIds.sibling);
    await vi.waitFor(() => {
      expect(signals.first).toHaveLength(operation === "disable" ? 1 : 0);
      expect(signals.sibling).toHaveLength(1);
    });
    reloading = observeSettlement(
      runWithGatewayIndependentRootWorkAdmission(
        () =>
          fixture.reload(
            operation === "disable"
              ? setPluginEnabledInConfig(fixture.getConfig(), "first", false)
              : undefined,
          ),
        "plugins.reload",
      ).catch((error: unknown) => error),
    );
    await Promise.race([
      stopEntered.promise,
      reloading.promise.then((error) => {
        throw error;
      }),
    ]);
    if (fence === "suspension") {
      const pauseScheduling = vi.fn();
      const resumeScheduling = vi.fn();
      const prepared = prepareGatewaySuspend({
        requestId: "plugin-reload-suspension",
        drain: true,
        pauseScheduling,
        resumeScheduling,
      });
      assert(prepared.status === "ready");
      expect(prepared.activeCount).toBeGreaterThan(0);
      expect(pauseScheduling).toHaveBeenCalledOnce();
      releaseFence = () => {
        expect(getGatewaySuspendStatus(prepared.suspensionId).status).toBe("ready");
        expect(resumeGatewaySuspend(prepared.suspensionId)).toMatchObject({
          ok: true,
          resumed: true,
        });
        expect(resumeScheduling).toHaveBeenCalledOnce();
      };
    } else {
      const lease = beginGatewayRestartSignalAdmission();
      assert(lease);
      releaseFence = () => {
        expect(lease.rollback()).toBe(true);
      };
    }
    expect(isGatewayWorkAdmissionClosed()).toBe(true);
    releaseStop.resolve();
    if (fence === "restart signal") {
      await (operation === "overlap" ? candidateCleanup.promise : publicationFailed.promise);
      // Let candidate teardown settle while signal delivery still owns its fence.
      // Recovery's command work must wait for that owner to reopen admission.
      await setImmediate();
      expect(reloading.settled).toBe(false);
      expect(recoveryWork).not.toHaveBeenCalled();
      releaseFence();
      releaseFence = undefined;
    }
    expect(await reloading.promise).toMatchObject({
      details: { phase: "activate", committed: false },
    });
    if (releaseFence) {
      expect(isGatewayWorkAdmissionClosed()).toBe(true);
      releaseFence();
      releaseFence = undefined;
    }
    expect(isGatewayWorkAdmissionClosed()).toBe(false);
    expect(fixture.registryOwner.registry === fixture.previousRegistry).toBe(
      operation === "overlap",
    );
    expect(fixture.firstStart).toHaveBeenCalledTimes(operation === "overlap" ? 1 : 2);
    expect(recoveryWork).toHaveBeenCalledOnce();
    expect(fixture.siblingStart).toHaveBeenCalledOnce();
    expect(fixture.siblingStop).not.toHaveBeenCalled();
    if (operation === "disable") {
      expect(() => instance.run(() => "stale")).toThrow("reloaded or disabled");
    } else {
      expect(instance.run(() => "still serving")).toBe("still serving");
    }
    const restored = getPluginInstance(
      fixture.registryOwner.registry.plugins.find((record) => record.id === "first")!,
    );
    assert(restored);
    expect(restored.run(() => "restored")).toBe("restored");
    await vi.waitFor(() => expect(signals.first).toHaveLength(operation === "disable" ? 2 : 0));
    expectChannelSignals(signals.first, operation === "disable" ? [true, false] : []);
    expectChannelSignals(signals.sibling, [false]);
  } finally {
    releaseStop.resolve();
    if (fence === "restart signal") {
      releaseFence?.();
      releaseFence = undefined;
    }
    await reloading?.promise;
    releaseFence?.();
    resetGatewaySuspendCoordinatorForLifecycleRestart();
    await manager.stopChannel(channelIds.first);
    await manager.stopChannel(channelIds.sibling);
  }
}

export async function verifyOneWayDrainRecovery(createRecoveryFixture: RecoveryFixtureFactory) {
  const cleanupEntered = createDeferredCore();
  const cleanupReleased = createDeferredCore();
  const fixture = await createRecoveryFixture({
    generationOverlap: true,
    candidateStart: markGatewayRestartDraining,
    candidateStop: async () => {
      cleanupEntered.resolve();
      await cleanupReleased.promise;
    },
  });
  const reloading = fixture.reload().catch((error: unknown) => error);
  try {
    await Promise.race([
      cleanupEntered.promise,
      reloading.then((error) => {
        throw error;
      }),
    ]);
    const shuttingDown = fixture.owner.currentServices()!.stop();
    cleanupReleased.resolve();
    const failure = await reloading;
    await shuttingDown;
    expect(failure).toMatchObject({ details: { phase: "activate", committed: false } });
    expect(fixture.firstStart).toHaveBeenCalledOnce();
    expect(fixture.siblingStart).toHaveBeenCalledOnce();
    expect(fixture.siblingStop).toHaveBeenCalledOnce();
    expect(fixture.candidateStop).toHaveBeenCalledOnce();
  } finally {
    cleanupReleased.resolve();
    await reloading;
  }
}
