import assert from "node:assert/strict";
import { describe, expect, it, vi } from "vitest";
import { getPluginInstance } from "../plugins/plugin-instance-scope.js";
import { setPluginEnabledInConfig } from "../plugins/toggle-config.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  verifyIndependentPostCommitActivation,
  verifyIndependentRollbackRestoration,
} from "./server-plugin-reload.activation.test-support.js";
import {
  verifyActiveCallDrainLease,
  verifyAdmittedWorkBudgetIgnoresWallClockStep,
  verifyLateActiveCallDrainObservation,
  createReloadChannel,
  observeSettlement,
} from "./server-plugin-reload.active-call.test-support.js";
import { verifyCancelledDrainRollbackLease } from "./server-plugin-reload.cancel-lease.test-support.js";
import { verifyDecisionEarlyReloadRecovery } from "./server-plugin-reload.decisions.test-support.js";
import {
  verifyPendingServiceCleanupRetry,
  verifyGatewayCleanupRefusal,
  verifyPendingServiceCleanupRollback,
  verifyFailedRecoveryServiceOwnership,
  verifyCandidateCleanupRefusal,
} from "./server-plugin-reload.managed-candidate.test-support.js";
import {
  verifyGatewayMemoryReplacement,
  verifyGatewayMemoryWatcherRestart,
} from "./server-plugin-reload.memory.test-support.js";
import {
  createRecoveryChannelManager,
  type RecoveryFixtureFactory,
} from "./server-plugin-reload.recovery.test-support.js";
import {
  verifyChannelCleanupFailureFence,
  verifyChannelReactivationContracts,
  verifyColdAccountReactivation,
} from "./server-plugin-reload.removal.test-support.js";
import { registerPluginRetainedWorkReloadTests } from "./server-plugin-reload.resources.test-support.js";
import {
  verifyOneWayDrainRecovery,
  verifyReversibleFenceRecovery,
} from "./server-plugin-reload.suspension.test-support.js";

function retainedMemoryRestart(): NonNullable<Parameters<RecoveryFixtureFactory>[0]> {
  return {
    config: {
      plugins: { allow: ["first", "sibling", "memory-owner"], slots: { memory: "memory-owner" } },
    },
    registerFirst(api, record) {
      record.contracts = { ...record.contracts, embeddingProviders: ["removed-provider"] };
      api.registerEmbeddingProvider({
        id: "removed-provider",
        create: async () => ({
          provider: {
            id: "removed-provider",
            model: "fixture",
            embed: async () => [1],
            embedBatch: async () => [[1]],
          },
        }),
      });
    },
    additionalPlugins: [
      {
        id: "memory-owner",
        register(api, record) {
          record.kind = "memory";
          record.memorySlotSelected = true;
          api.registerMemoryCapability({
            runtime: {
              getMemorySearchManager: async () => ({ manager: null }),
              resolveMemoryBackendConfig: () => ({ backend: "builtin" }),
              prepareReload: () => ({ drain: async () => ({ errors: [] }), resume() {} }),
            },
          });
        },
      },
    ],
  };
}

export function registerPluginServiceRecoveryTests(
  createRecoveryFixture: RecoveryFixtureFactory,
  makeTempDir: (prefix: string) => string,
) {
  describe("Gateway plugin service recovery ownership", () => {
    it("stops services published by deferred startup while reload prepares", async () => {
      const fixture = await createRecoveryFixture({ abortOnCandidateStart: false });
      await fixture.owner.currentServices()?.stop();
      fixture.owner.setServices(null);
      fixture.firstStop.mockClear();
      fixture.siblingStop.mockClear();
      let startupPending = true;
      await fixture.reload(
        setPluginEnabledInConfig(fixture.getConfig(), "first", false),
        ["first"],
        [],
        {
          checkpoint: async () => {
            if (!startupPending) {
              return;
            }
            startupPending = false;
            const { startPluginServices } = await import("../plugins/services.js");
            await startPluginServices({
              scheduler: fixture.runtime.scheduler,
              config: fixture.getConfig(),
              registry: fixture.previousRegistry,
              workspaceDir: "",
              onHandle: fixture.owner.setServices,
            });
            fixture.expectServices({ firstStart: 2, siblingStart: 2 });
          },
        },
      );
      fixture.expectServices({ firstStop: 1, siblingStop: 0, siblingStart: 2 });
      await fixture.owner.currentServices()?.stop();
      fixture.expectServices({ firstStop: 1, siblingStop: 1 });
      expect(fixture.candidateStop).not.toHaveBeenCalled();
    });

    it.each(["settled", "rejected", "deadline"] as const)(
      "observes shared-deadline service cleanup before restoring channels: %s",
      async (outcome) => {
        const entered = createDeferredCore();
        const release = createDeferredCore();
        const laterEntered = createDeferredCore();
        const laterRelease = createDeferredCore();
        const workRelease = createDeferredCore();
        let admittedWrite: Promise<void> | undefined;
        let completedWrites = 0;
        const disposed: number[] = [];
        const starts: string[] = [];
        let registrations = 0;
        const laterStop = vi.fn(async () => {
          laterEntered.resolve();
          await laterRelease.promise;
        });
        const fixture = await createRecoveryFixture({
          ...retainedMemoryRestart(),
          abortOnCandidateStart: false,
          initialStop: async () => {
            assert(original);
            // Pre-stop calls already drained; cleanup can admit work that recovery must join.
            admittedWrite = original.runCleanup(() =>
              original.runConsumer(async () => {
                await workRelease.promise;
                completedWrites += 1;
              }),
            );
            entered.resolve();
            await release.promise;
            if (outcome === "rejected") {
              throw new Error("original cleanup permanently refused");
            }
          },
          register(api, owner) {
            if (owner !== "first") {
              return;
            }
            const generation = ++registrations;
            api.lifecycle.onDispose?.(() => {
              disposed.push(generation);
            });
            // The fixture's main service is registered last and stops first.
            api.registerService({ id: "later-cleanup", start() {}, stop: laterStop });
            api.registerChannel({
              plugin: createReloadChannel(
                "cleanup-recovery",
                (account) => {
                  starts.push(account);
                },
                ["default", "parked"],
              ),
            });
          },
        });
        const manager = createRecoveryChannelManager(fixture);
        fixture.runtime.channelManager = manager;
        await manager.stopChannel("cleanup-recovery", "parked");
        await manager.startChannel("cleanup-recovery", undefined, {
          manual: false,
          preserveManualStop: true,
        });
        await vi.waitFor(() => expect(starts).toEqual(["default"]));
        const original = getPluginInstance(fixture.previousRegistry.plugins[0]!);
        assert(original);
        vi.useFakeTimers();
        const pending = observeSettlement(
          fixture
            .reload(setPluginEnabledInConfig(fixture.getConfig(), "first", false))
            .catch((error: unknown) => error),
        );
        try {
          await entered.promise;
          await vi.advanceTimersByTimeAsync(5_000);
          await laterEntered.promise;
          await vi.advanceTimersByTimeAsync(10_000);
          expect(fixture.candidates).toHaveLength(0);
          expect(disposed).toEqual([]);
          expect(registrations).toBe(1);
          expect(starts).toEqual(["default"]);
          expect(() => original.run(() => "stale")).toThrow("reloaded or disabled");
          // The first observer used the shared budget; the second still owns its
          // original cleanup despite having zero observation time remaining.
          if (outcome === "deadline") {
            await vi.advanceTimersByTimeAsync(70_000);
            expect(pending.settled).toBe(true);
            expect(fixture.owner.getReloadStatus()?.phase).toBe("failed");
          } else {
            expect(pending.settled).toBe(false);
            expect(fixture.owner.getReloadStatus()?.phase).toBe("recovering");
          }
          release.resolve();
          await vi.advanceTimersByTimeAsync(1_000);
          expect(disposed).toEqual([]);
          expect(registrations).toBe(1);
          laterRelease.resolve();
          await vi.advanceTimersByTimeAsync(1_000);
          expect(disposed).toEqual([]);
          expect(registrations).toBe(1);
          expect(completedWrites).toBe(0);
          workRelease.resolve();
          await admittedWrite;
          expect(completedWrites).toBe(1);
          await vi.advanceTimersByTimeAsync(10_000);
          expect(await pending.promise).toMatchObject({
            details: { committed: false, phase: "drain" },
          });
          expect(fixture.firstStop).toHaveBeenCalledOnce();
          expect(laterStop).toHaveBeenCalledOnce();
          expect(fixture.siblingStop).not.toHaveBeenCalled();
          expect(manager.isManuallyStopped("cleanup-recovery", "parked")).toBe(true);
          if (outcome === "settled") {
            expect(disposed).toEqual([1]);
            expect(registrations).toBe(2);
            expect(starts).toEqual(["default", "default"]);
            expect(fixture.owner.getReloadStatus()).toBeUndefined();
            expect(fixture.registryOwner.registry).not.toBe(fixture.previousRegistry);
          } else {
            expect(disposed).toEqual([]);
            expect(registrations).toBe(1);
            expect(fixture.owner.getReloadStatus()?.phase).toBe("failed");
            expect(starts).toEqual(["default"]);
          }
          expect(manager.getRuntimeSnapshot().reloadingChannels?.size).toBe(0);
          expect(() => original.run(() => "still stale")).toThrow("reloaded or disabled");
        } finally {
          release.resolve();
          laterRelease.resolve();
          workRelease.resolve();
          await admittedWrite;
          await vi.advanceTimersByTimeAsync(80_000);
          await pending.promise;
          vi.useRealTimers();
          await manager.stopChannel("cleanup-recovery");
        }
      },
    );

    it("does not recover a pending service stop mixed with permanent service failure", async () => {
      const entered = createDeferredCore();
      const release = createDeferredCore();
      const permanent = new Error("mixed cleanup permanently refused");
      let registrations = 0;
      const pendingStop = vi.fn(async () => {
        entered.resolve();
        await release.promise;
      });
      const fixture = await createRecoveryFixture({
        ...retainedMemoryRestart(),
        abortOnCandidateStart: false,
        initialStop: async () => {
          throw permanent;
        },
        register(api, owner) {
          if (owner !== "first") {
            return;
          }
          registrations += 1;
          api.registerService({ id: "pending-cleanup", start() {}, stop: pendingStop });
        },
      });
      const original = getPluginInstance(fixture.previousRegistry.plugins[0]!);
      vi.useFakeTimers();
      const pending = observeSettlement(
        fixture
          .reload(setPluginEnabledInConfig(fixture.getConfig(), "first", false))
          .catch((error: unknown) => error),
      );
      try {
        await entered.promise;
        // Observe the existing service-stop and admitted-work drain deadlines.
        await vi.advanceTimersByTimeAsync(15_000);
        expect(pending.settled).toBe(true);
        expect(await pending.promise).toMatchObject({
          details: { committed: false, phase: "drain" },
        });
        expect(fixture.owner.getReloadStatus()?.phase).toBe("failed");
        expect(original?.acceptingCalls).toBe(false);
        release.resolve();
        await vi.advanceTimersByTimeAsync(70_000);
        expect(fixture.owner.getReloadStatus()?.phase).toBe("failed");
        expect(fixture.registryOwner.registry).toBe(fixture.previousRegistry);
        expect(fixture.candidates).toHaveLength(0);
        expect(registrations).toBe(1);
        fixture.expectServices({ firstStart: 1, firstStop: 1 });
        expect(pendingStop).toHaveBeenCalledOnce();
        expect(fixture.siblingStop).not.toHaveBeenCalled();
      } finally {
        release.resolve();
        await vi.advanceTimersByTimeAsync(70_000);
        await pending.promise;
        vi.useRealTimers();
      }
    });

    it("keeps an unchanged channel owned when disabling its command owner reports cleanup failure", async () => {
      const starts = { first: vi.fn(), sibling: vi.fn() };
      const fixture = await createRecoveryFixture({
        abortOnCandidateStart: false,
        initialStop: async () => {
          throw new Error("command-owner cleanup refused");
        },
        register: (api, owner) => {
          if (owner === "first") {
            api.registerCommand({
              name: "cleanup-probe",
              description: "Probe command cleanup",
              handler: () => ({ text: "ok" }),
            });
          }
          api.registerChannel({
            plugin: createReloadChannel(
              owner,
              (account) => {
                starts[owner](account);
              },
              ["default", "parked"],
            ),
          });
        },
      });
      const manager = createRecoveryChannelManager(fixture);
      fixture.runtime.channelManager = manager;
      const sibling = fixture.previousRegistry.plugins.find((record) => record.id === "sibling");
      try {
        for (const channel of ["first", "sibling"]) {
          await manager.stopChannel(channel, "parked");
          await manager.startChannel(channel, undefined, {
            manual: false,
            preserveManualStop: true,
          });
        }
        await vi.waitFor(() => {
          expect(starts.first).toHaveBeenCalledExactlyOnceWith("default");
          expect(starts.sibling).toHaveBeenCalledExactlyOnceWith("default");
        });
        await expect(
          fixture.reload(setPluginEnabledInConfig(fixture.getConfig(), "first", false)),
        ).resolves.toMatchObject({
          runtime: {
            pluginIds: ["first"],
            warnings: [expect.stringContaining("command-owner cleanup refused")],
          },
        });
        expect(fixture.rollbackConfigEffects).not.toHaveBeenCalled();
        // Command catalog refresh stops this channel, but its registration is healthy.
        expect(manager.getRuntimeSnapshot().reloadingChannels?.has("sibling")).toBe(false);
        expect(manager.hasCurrentAccountTask("sibling", "default")).toBe(true);
        await vi.waitFor(() =>
          expect(starts.sibling.mock.calls).toEqual([["default"], ["default"]]),
        );
        expect(manager.isManuallyStopped("sibling", "parked")).toBe(true);
        expect(
          fixture.registryOwner.registry.plugins.find((record) => record.id === "sibling"),
        ).toBe(sibling);
        fixture.expectServices({ siblingStart: 1, siblingStop: 0 });
        expect(manager.getRuntimeSnapshot().reloadingChannels?.size).toBe(0);
        expect(
          fixture.registryOwner.registry.channels.some(({ plugin }) => plugin.id === "first"),
        ).toBe(false);
        expect(starts.first).toHaveBeenCalledOnce();
        expect(fixture.candidates).toHaveLength(1);
      } finally {
        await manager.stopChannel("first");
        await manager.stopChannel("sibling");
      }
    });

    it("restores prepared config effects when channel admission cannot pause", async () => {
      const rollback = vi.fn(async () => {
        for (const record of fixture.previousRegistry.plugins) {
          getPluginInstance(record)?.retainWork()();
        }
      });
      const fixture = await createRecoveryFixture({
        prepareConfigEffects: () => ({ retire: () => {}, rollback }),
      });
      const failure = new Error("fixture channel pause failed");
      vi.spyOn(fixture.runtime.channelManager, "pauseChannelStarts").mockImplementationOnce(() => {
        throw failure;
      });
      await expect(
        fixture.reload(setPluginEnabledInConfig(fixture.getConfig(), "first", false)),
      ).rejects.toMatchObject({
        details: { committed: false },
        cause: failure,
      });
      expect(fixture.firstStop).not.toHaveBeenCalled();
      expect(rollback).toHaveBeenCalledOnce();
    });

    it.each(["restored", "failed"] as const)(
      "settles prepared config effects only after plugin rollback is %s",
      async (restoration) => {
        const recoveryStarted = createDeferredCore();
        const releaseRecovery = createDeferredCore();
        const rollback = vi.fn(async () => {
          const record = fixture.registryOwner.registry.plugins.find(
            (plugin) => plugin.id === "first",
          );
          if (restoration === "restored") {
            expect(record && getPluginInstance(record)?.acceptingCalls).toBe(true);
          }
        });
        let refusePublication = true;
        const fixture = await createRecoveryFixture({
          abortOnCandidateStart: false,
          beforePublish: async () => {
            if (refusePublication) {
              refusePublication = false;
              throw new Error("removal publication refused");
            }
          },
          prepareConfigEffects: () => ({ retire: () => {}, rollback }),
          recoveryStart: async () => {
            recoveryStarted.resolve();
            await releaseRecovery.promise;
            if (restoration === "failed") {
              throw new Error("fixture recovery failed");
            }
          },
        });
        const reloading = fixture
          .reload(setPluginEnabledInConfig(fixture.getConfig(), "first", false))
          .catch((error: unknown) => error);
        try {
          await recoveryStarted.promise;
          expect(rollback).not.toHaveBeenCalled();
          releaseRecovery.resolve();
          expect(await reloading).toMatchObject({ details: { committed: false } });
          expect(rollback).toHaveBeenCalledOnce();
        } finally {
          releaseRecovery.resolve();
          await reloading;
        }
      },
    );

    it.each(["prepare", "drain", "publish", "committed"] as const)(
      "preserves the committed owner when its invoker closes during %s",
      async (boundary) => {
        const entered = createDeferredCore();
        const release = createDeferredCore();
        const failure = new Error("plugin invoker closed");
        let invokerOpen = true;
        const pause = async () => {
          entered.resolve();
          await release.promise;
        };
        const candidateStart = vi.fn();
        const fixture = await createRecoveryFixture({
          abortOnCandidateStart: false,
          generationOverlap: boundary !== "drain",
          candidateStart,
          ...(boundary === "prepare" ? { checkpoint: pause } : {}),
          ...(boundary === "drain" ? { initialStop: pause } : {}),
          ...(boundary === "publish" ? { beforePublish: pause } : {}),
          ...(boundary === "committed" ? { afterPublish: pause } : {}),
          assertInvokerOwned: () => {
            if (!invokerOpen) {
              throw failure;
            }
          },
        });
        const pending = fixture
          .reload(
            boundary === "drain"
              ? setPluginEnabledInConfig(fixture.getConfig(), "first", false)
              : undefined,
          )
          .catch((error: unknown) => error);
        try {
          await Promise.race([
            entered.promise,
            pending.then(() => {
              throw new Error("plugin reload completed before its pause");
            }),
          ]);
          invokerOpen = false;
          release.resolve();
          const result = await pending;
          if (boundary === "committed") {
            expect(result).toMatchObject({
              runtime: { operationId: "service-recovery", pluginIds: ["first"] },
            });
            expect(fixture.registryOwner.registry).not.toBe(fixture.previousRegistry);
            const previousRecord = fixture.previousRegistry.plugins.find(
              (record) => record.id === "first",
            );
            assert.ok(previousRecord);
            expect(getPluginInstance(previousRecord)?.lifecycle.signal.aborted).toBe(true);
            expect(fixture.firstStart).toHaveBeenCalledOnce();
            expect(fixture.candidateStop).not.toHaveBeenCalled();
          } else {
            expect(result).toMatchObject({
              details: { phase: boundary === "publish" ? "activate" : boundary, committed: false },
              cause: failure,
            });
            expect(fixture.registryOwner.registry === fixture.previousRegistry).toBe(
              boundary === "prepare" || boundary === "publish",
            );
            expect(fixture.firstStart).toHaveBeenCalledTimes(boundary === "drain" ? 2 : 1);
            expect(fixture.candidateStop).toHaveBeenCalledTimes(boundary === "publish" ? 1 : 0);
          }
          expect(candidateStart).toHaveBeenCalledTimes(
            boundary === "publish" || boundary === "committed" ? 1 : 0,
          );
          fixture.expectServices({ siblingStart: 1, siblingStop: 0 });
        } finally {
          release.resolve();
          await pending;
        }
      },
    );

    it("keeps retained and failed-recovery services owned after recovery startup rejects", () =>
      verifyFailedRecoveryServiceOwnership(createRecoveryFixture));

    it("refuses recovery when candidate resource cleanup fails and retains its sibling", () =>
      verifyCandidateCleanupRefusal(createRecoveryFixture));

    it.each([
      { fence: "suspension", operation: "disable" },
      { fence: "restart signal", operation: "disable" },
      { fence: "suspension", operation: "overlap" },
      { fence: "restart signal", operation: "overlap" },
    ] as const)(
      "restores the previous plugin runtime after failed $operation during reversible $fence",
      ({ fence, operation }) =>
        verifyReversibleFenceRecovery(createRecoveryFixture, fence, operation),
    );

    it("publishes retained services before awaited cleanup when admission closes and recovery is skipped", () =>
      verifyOneWayDrainRecovery(createRecoveryFixture));
  });
  registerPluginRetainedWorkReloadTests(createRecoveryFixture);
  it.for([15_000, 70_000])(
    "waits for an admitted predecessor write before removal and keeps serving on timeout (%i ms)",
    (holdMs, { signal }) =>
      verifyActiveCallDrainLease(
        createRecoveryFixture,
        makeTempDir("gateway-active-removal-"),
        holdMs,
        signal,
      ),
  );
  it("keeps current owners serving when an expired predecessor drain observation settles late", () =>
    verifyLateActiveCallDrainObservation(createRecoveryFixture));
  it("bounds the predecessor drain budget across a wall-clock step", () =>
    verifyAdmittedWorkBudgetIgnoresWallClockStep(createRecoveryFixture));
  it.each(["overlap", "removal"] as const)(
    "keeps the lifecycle lease through cancelled %s rollback before admitting another writer",
    (operation) =>
      verifyCancelledDrainRollbackLease(
        createRecoveryFixture,
        makeTempDir("gateway-cancelled-lease-"),
        operation,
      ),
  );
  it.each([
    "channel-retry",
    "publication",
    "notification",
    "memory",
    "sidecar",
    "hook-and-channel",
  ] as const)("finishes independent post-commit first activation after a %s failure", (boundary) =>
    verifyIndependentPostCommitActivation(createRecoveryFixture, boundary),
  );
  it.each(["services", "channel"] as const)(
    "finishes independent removal rollback restoration after a %s failure",
    (boundary) => verifyIndependentRollbackRestoration(createRecoveryFixture, boundary),
  );
  it("owns late startup and bounds stop observation through removal and first activation", () =>
    verifyPendingServiceCleanupRetry(createRecoveryFixture));
  it("preserves pending old cleanup before a distinct owner's first activation and rollback", () =>
    verifyPendingServiceCleanupRollback(createRecoveryFixture));
  it("bounds gateway stop-hook cleanup on disable while retaining sibling channels", () =>
    verifyGatewayCleanupRefusal(createRecoveryFixture));
  it.each(["rejection", "timeout"] as const)(
    "keeps a removed channel fenced after cleanup %s",
    (failure) => verifyChannelCleanupFailureFence(createRecoveryFixture, failure),
  );
  it("fences prior command provenance across disable and first reactivation", () =>
    verifyChannelReactivationContracts(createRecoveryFixture));
  it("keeps cold accounts isolated across disable and first reactivation", () =>
    verifyColdAccountReactivation(createRecoveryFixture));
  it.each(["held-close", "failed-close"] as const)(
    "drains retained memory before embedding-provider removal (%s)",
    (mode) => verifyGatewayMemoryReplacement(createRecoveryFixture, mode),
  );
  it.for(["pending", "initialized", "separate-registry", "rollback"] as const)(
    "restarts retained memory watchers after provider removal (%s)",
    (providerState, { signal }) =>
      verifyGatewayMemoryWatcherRestart(createRecoveryFixture, providerState, signal),
  );
  it.for([
    { owner: "retained", failure: "before-drain" },
    { owner: "retained", failure: "checkpoint" },
    { owner: "replaced", failure: "checkpoint" },
    { owner: "retained", failure: "restart" },
    { owner: "replaced", failure: "restart" },
  ] as const)(
    "recovers $owner memory indexing after early $failure removal failure",
    (recovery, { signal }) =>
      verifyGatewayMemoryWatcherRestart(createRecoveryFixture, "initialized", signal, recovery),
  );
  it.each(["prepare", "drain", "discovery"] as const)(
    "recovers decision admission after early %s removal failure",
    (boundary) => verifyDecisionEarlyReloadRecovery(createRecoveryFixture, boundary),
  );
}
