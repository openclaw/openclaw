import assert from "node:assert/strict";
import { expect, vi } from "vitest";
import { getPluginInstance } from "../plugins/plugin-instance-scope.js";
import {
  withPluginLifecycleLease,
  type PluginLifecycleLeaseContext,
} from "../plugins/plugin-lifecycle-lease.js";
import { setPluginEnabledInConfig } from "../plugins/toggle-config.js";
import { createDeferredCore } from "../shared/deferred.js";
import { observeSettlement } from "./server-plugin-reload.active-call.test-support.js";
import { type RecoveryFixtureFactory } from "./server-plugin-reload.recovery.test-support.js";

export async function verifyCancelledDrainRollbackLease(
  createRecoveryFixture: RecoveryFixtureFactory,
  stateDir: string,
  operation: "overlap" | "removal",
) {
  const env = { OPENCLAW_STATE_DIR: stateDir };
  const cancellation = new AbortController();
  const rollbackStarted = createDeferredCore();
  const finishRollback = createDeferredCore();
  let reloadLease: PluginLifecycleLeaseContext | undefined;
  const boundaryEntered = createDeferredCore();
  const publishReleased = createDeferredCore();
  const fixture = await createRecoveryFixture({
    generationOverlap: true,
    beforePublish:
      operation === "overlap"
        ? async () => {
            boundaryEntered.resolve();
            await publishReleased.promise;
          }
        : undefined,
    env,
    abortOnCandidateStart: false,
    waitForDrain: true,
    drainSignal: cancellation.signal,
    assertInvokerOwned: () => {
      assert(reloadLease);
      reloadLease.assertOwned();
    },
    prepareConfigEffects: () => ({
      retire: () => {},
      rollback: async () => {
        rollbackStarted.resolve();
        await finishRollback.promise;
      },
    }),
  });
  const instance = getPluginInstance(fixture.previousRegistry.plugins[0]!);
  assert(instance);
  const releaseWork = instance.retainWork();
  let servingRegistry = fixture.previousRegistry;
  let servingInstance = instance;
  if (operation === "removal") {
    await withPluginLifecycleLease({ env, waitMs: 0 }, async (lease) => {
      reloadLease = lease;
      await fixture.reload();
    });
    servingRegistry = fixture.registryOwner.registry;
    servingInstance = getPluginInstance(servingRegistry.plugins.find(({ id }) => id === "first")!)!;
  }
  const reportStatus = fixture.owner.setReloadStatus;
  const observation = vi.spyOn(fixture.owner, "setReloadStatus").mockImplementation((status) => {
    reportStatus(status);
    if (status?.deadlineAtMs !== undefined) {
      boundaryEntered.resolve();
    }
  });
  const reloading = observeSettlement(
    withPluginLifecycleLease({ env, waitMs: 0, signal: cancellation.signal }, async (lease) => {
      reloadLease = lease;
      return await fixture.reload(
        operation === "removal"
          ? setPluginEnabledInConfig(fixture.getConfig(), "first", false)
          : undefined,
        ["first"],
        operation === "removal" ? ["transcripts.autoStart"] : [],
      );
    }),
  );
  try {
    await Promise.race([boundaryEntered.promise, reloading.promise]);
    expect(fixture.owner.getReloadStatus()?.phase).toBe("reloading");
    cancellation.abort(new Error("operator cancelled reload"));
    publishReleased.resolve();
    await rollbackStarted.promise;
    assert(reloadLease);
    const cancelledLease = reloadLease;
    expect(() => cancelledLease.assertOwned()).toThrow();
    expect(cancelledLease.signal.aborted).toBe(true);
    expect(reloading.settled).toBe(false);
    // Cancellation ends the wait, not the writer's custody of pending rollback.
    await expect(
      withPluginLifecycleLease({ env, waitMs: 0 }, async () => "competing owner"),
    ).rejects.toMatchObject({ outcome: { kind: "held" } });
    expect(fixture.candidates).toHaveLength(1);
    expect(fixture.firstStop).not.toHaveBeenCalled();
    finishRollback.resolve();
    expect(await reloading.promise).toBeInstanceOf(Error);
    expect(fixture.registryOwner.registry).toBe(servingRegistry);
    expect(fixture.owner.getReloadStatus()).toBeUndefined();
    expect(servingInstance.run(() => "still serving")).toBe("still serving");
    servingInstance.retainWork()();
    expect(() => cancelledLease.assertOwned()).toThrowError(
      expect.objectContaining({ code: "OPENCLAW_STATE_LEASE_ABORTED" }),
    );
    await expect(
      withPluginLifecycleLease({ env, waitMs: 0 }, async (lease) => {
        lease.assertOwned();
        return "reacquired";
      }),
    ).resolves.toBe("reacquired");
  } finally {
    finishRollback.resolve();
    publishReleased.resolve();
    releaseWork();
    await reloading.promise;
    observation.mockRestore();
  }
}
