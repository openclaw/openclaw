import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { expect, vi } from "vitest";
import { withinTest } from "../../test/helpers/promise.js";
import { PluginHostCleanupTimeoutError } from "../plugins/host-hook-cleanup-timeout.js";
import { PluginRuntimeApplicationError } from "../plugins/lifecycle.js";
import { getPluginInstance } from "../plugins/plugin-instance-scope.js";
import {
  withPluginLifecycleLease,
  type PluginLifecycleLeaseContext,
} from "../plugins/plugin-lifecycle-lease.js";
import { waitForPluginRegistryRetirement } from "../plugins/runtime.js";
import { setPluginEnabledInConfig } from "../plugins/toggle-config.js";
import { createDeferredCore } from "../shared/deferred.js";
import { createChannelTestPluginBase } from "../test-utils/channel-plugins.js";
import { type GatewayRequestHandlerOptions } from "./server-methods/types.js";
import {
  createRecoveryChannelManager,
  type RecoveryFixtureFactory,
} from "./server-plugin-reload.recovery.test-support.js";
import { createReadinessChecker } from "./server/readiness.js";

export function observeSettlement(
  pending: Promise<unknown>,
  fulfilled: (value: unknown) => unknown = (value) => value,
) {
  let settled = false;
  const result = (value: unknown) => {
    settled = true;
    return value;
  };
  return {
    promise: pending.then((value) => result(fulfilled(value)), result),
    get settled() {
      return settled;
    },
  };
}

export function expectChannelSignals(signals: AbortSignal[], aborted: boolean[]) {
  expect(signals.map((signal) => signal.aborted)).toEqual(aborted);
}

export function createReloadChannel(
  id: string,
  onStart: (accountId: string, signal: AbortSignal) => void,
  accounts = ["default"],
) {
  return {
    ...createChannelTestPluginBase({ id, config: { listAccountIds: () => accounts } }),
    gateway: {
      startAccount: async ({
        accountId,
        abortSignal,
      }: {
        accountId: string;
        abortSignal: AbortSignal;
      }) => {
        onStart(accountId, abortSignal);
        await new Promise<void>((resolve) => {
          abortSignal.addEventListener("abort", () => resolve(), { once: true });
        });
      },
    },
  };
}

export async function verifyLateActiveCallDrainObservation(
  createRecoveryFixture: RecoveryFixtureFactory,
) {
  const fixture = await createRecoveryFixture({
    abortOnCandidateStart: false,
    generationOverlap: ["first", "sibling"],
  });
  const held = fixture.previousRegistry.plugins.map((record) => {
    const instance = getPluginInstance(record);
    assert(instance);
    const release = createDeferredCore();
    const request = instance.retainConsumer();
    const call = request
      .run(() =>
        instance.run(async () => {
          await release.promise;
          return record.id;
        }),
      )
      .finally(() => request.release());
    return { id: record.id, instance, release, call };
  });
  const [first, sibling] = held;
  assert(first && sibling);
  await fixture.reload(undefined, [first.id, sibling.id]);
  const servingRegistry = fixture.registryOwner.registry;
  const serving = servingRegistry.plugins.map((record) => ({
    id: record.id,
    instance: getPluginInstance(record)!,
  }));
  const candidatesBeforeRemoval = fixture.candidates.length;
  const removedConfig = setPluginEnabledInConfig(
    setPluginEnabledInConfig(fixture.getConfig(), first.id, false),
    sibling.id,
    false,
  );
  let siblingSettled = false;
  void sibling.call.then(() => {
    siblingSettled = true;
  });
  let reloading: Promise<unknown> | undefined;
  vi.useFakeTimers();
  try {
    reloading = fixture
      .reload(removedConfig, [first.id, sibling.id], ["transcripts.autoStart"])
      .catch((error: unknown) => error);
    await vi.waitFor(() =>
      expect(fixture.owner.getReloadStatus()).toMatchObject({
        phase: "reloading",
        deadlineAtMs: expect.any(Number),
      }),
    );
    const deadlineAtMs = fixture.owner.getReloadStatus()?.deadlineAtMs;
    assert(deadlineAtMs);
    await vi.advanceTimersByTimeAsync(deadlineAtMs - Date.now());
    expect(await reloading).toMatchObject({
      details: { phase: "drain", committed: false, pluginIds: [first.id, sibling.id] },
      cause: { message: expect.stringContaining("admitted work did not settle within 60s") },
    });
    expect(fixture.registryOwner.registry).toBe(servingRegistry);
    expect(fixture.owner.getReloadStatus()).toBeUndefined();
    for (const { id, instance } of serving) {
      expect(instance.acceptingCalls).toBe(true);
      expect(instance.run(() => id)).toBe(id);
    }

    await vi.advanceTimersByTimeAsync(1_000);
    first.release.resolve();
    await expect(first.call).resolves.toBe(first.id);
    await vi.advanceTimersByTimeAsync(0);
    expect(siblingSettled).toBe(false);
    // A timed-out observation must not close a later plugin after rollback resumed it.
    for (const { id, instance } of serving) {
      expect(instance.acceptingCalls).toBe(true);
      expect(instance.run(() => id)).toBe(id);
      expect(instance.disposing).toBe(false);
    }
    expect(fixture.firstStop).not.toHaveBeenCalled();
    expect(fixture.siblingStop).not.toHaveBeenCalled();
    expect(fixture.candidates).toHaveLength(candidatesBeforeRemoval);
    expect(fixture.rollbackConfigEffects).toHaveBeenCalledOnce();
    expect(fixture.owner.getReloadStatus()).toBeUndefined();
    sibling.release.resolve();
    await expect(sibling.call).resolves.toBe(sibling.id);
  } finally {
    for (const { release } of held) {
      release.resolve();
    }
    await Promise.all(held.map(({ call }) => call));
    await vi.advanceTimersByTimeAsync(10_000);
    await reloading;
    vi.useRealTimers();
  }
}

export async function verifyAdmittedWorkBudgetIgnoresWallClockStep(
  createRecoveryFixture: RecoveryFixtureFactory,
) {
  const fixture = await createRecoveryFixture({
    abortOnCandidateStart: false,
    generationOverlap: true,
  });
  const record = fixture.previousRegistry.plugins[0];
  const instance = record && getPluginInstance(record);
  assert(instance);
  const release = createDeferredCore();
  const request = instance.retainConsumer();
  const call = request
    .run(() => instance.run(() => release.promise))
    .finally(() => request.release());
  const releaseWork = instance.retainWork();
  await fixture.reload();
  const removedConfig = setPluginEnabledInConfig(fixture.getConfig(), record.id, false);
  vi.useFakeTimers();
  try {
    const reloading = observeSettlement(
      fixture.reload(removedConfig, [record.id], ["transcripts.autoStart"]),
    );
    await vi.waitFor(() =>
      expect(fixture.owner.getReloadStatus()?.deadlineAtMs).toEqual(expect.any(Number)),
    );
    // Predecessor retirement keeps the monotonic budget while retained work becomes a call-only wait.
    vi.setSystemTime(Date.now() - 300_000);
    releaseWork();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reloading.settled).toBe(true);
    expect(await reloading.promise).toMatchObject({
      details: { phase: "drain", committed: false },
      cause: { message: expect.stringContaining("admitted work did not settle within 60s") },
    });
  } finally {
    releaseWork();
    release.resolve();
    await call;
    vi.useRealTimers();
  }
}

export async function verifyActiveCallDrainLease(
  createRecoveryFixture: RecoveryFixtureFactory,
  stateDir: string,
  holdMs = 5_000,
  signal: AbortSignal,
) {
  const entered = createDeferredCore();
  const release = createDeferredCore();
  const channelStarted = createDeferredCore();
  const effectsPath = path.join(stateDir, "completed-call.txt");
  await fs.writeFile(effectsPath, "");
  const env = { OPENCLAW_STATE_DIR: stateDir };
  let reloadLease: PluginLifecycleLeaseContext | undefined;
  let registrations = 0;
  const disposed: number[] = [];
  const signals: AbortSignal[] = [];
  const fixture = await createRecoveryFixture({
    env,
    generationOverlap: true,
    abortOnCandidateStart: false,
    assertInvokerOwned: () => {
      assert(reloadLease);
      reloadLease.assertOwned();
    },
    register(api, owner) {
      if (owner === "sibling") {
        api.registerChannel({
          plugin: {
            ...createReloadChannel("drain-channel", (_account, signal) => {
              signals.push(signal);
              channelStarted.resolve();
            }),
            capabilities: { chatTypes: ["direct"], nativeCommands: false },
          },
        });
        return;
      }
      const generation = ++registrations;
      assert(api.lifecycle.onDispose);
      api.lifecycle.onDispose(() => {
        disposed.push(generation);
      });
      api.registerGatewayMethod("first.call", async ({ params, respond }) => {
        if (params.hold) {
          entered.resolve();
          await release.promise;
          await fs.appendFile(effectsPath, "completed\n");
        }
        respond(true, { generation });
      });
    },
  });
  const manager = createRecoveryChannelManager(fixture);
  fixture.runtime.channelManager = manager;
  await manager.startChannel("drain-channel");
  await channelStarted.promise;
  expect(signals).toHaveLength(1);
  const readiness = createReadinessChecker({
    channelManager: manager,
    startedAt: Date.now(),
    getPluginReloadStatus: fixture.owner.getReloadStatus,
  });
  const record = fixture.previousRegistry.plugins.find((entry) => entry.id === "first");
  assert(record);
  const instance = getPluginInstance(record);
  assert(instance);
  const drainStarted = createDeferredCore();
  const reportStatus = fixture.owner.setReloadStatus;
  const drainObservation = vi
    .spyOn(fixture.owner, "setReloadStatus")
    .mockImplementation((status) => {
      reportStatus(status);
      if (status?.deadlineAtMs !== undefined) {
        drainStarted.resolve();
      }
    });
  const handler = fixture.previousRegistry.gatewayHandlers["first.call"];
  assert(handler);
  const invoke = (hold: boolean, respond: GatewayRequestHandlerOptions["respond"]) =>
    handler({
      req: { type: "req", id: "active-call-drain", method: "first.call" },
      params: { hold },
      client: null,
      isWebchatConnect: () => false,
      respond,
      context: {} as GatewayRequestHandlerOptions["context"],
    });
  let servingRegistry = fixture.previousRegistry;
  let servingInstance = instance;
  let candidatesBeforeRemoval = 0;
  let removedConfig = setPluginEnabledInConfig(fixture.getConfig(), "first", false);
  const reloadOutcome = createDeferredCore<unknown>();
  const allowNativeCleanup = createDeferredCore();
  const reload = (observeDrain: boolean) =>
    withPluginLifecycleLease({ env, waitMs: 0 }, async (lease) => {
      reloadLease = lease;
      if (observeDrain) {
        await fixture.reload();
        servingRegistry = fixture.registryOwner.registry;
        servingInstance = getPluginInstance(
          servingRegistry.plugins.find(({ id }) => id === "first")!,
        )!;
        candidatesBeforeRemoval = fixture.candidates.length;
        removedConfig = setPluginEnabledInConfig(fixture.getConfig(), "first", false);

        vi.useFakeTimers();
      }
      try {
        const result = await fixture.reload(removedConfig, ["first"], ["transcripts.autoStart"]);
        reloadOutcome.resolve(result);
        return result;
      } catch (error) {
        reloadOutcome.resolve(error);
        throw error;
      } finally {
        // The drain uses simulated time; SQLite lease cleanup must run on real timers.
        await allowNativeCleanup.promise;
      }
    });
  const response = vi.fn();
  const request = instance.retainConsumer();
  const originalCall = observeSettlement(
    Promise.resolve(request.run(() => invoke(true, response))).finally(() => request.release()),
    () => undefined,
  );
  let reloading: ReturnType<typeof observeSettlement> | undefined;
  try {
    await entered.promise;
    reloading = observeSettlement(reload(true));
    await withinTest(
      Promise.race([
        drainStarted.promise,
        reloadOutcome.promise.then((result) => {
          throw result instanceof Error
            ? result
            : new Error("Removal completed without observing its predecessor drain");
        }),
      ]),
      signal,
    );
    expect(fixture.owner.getReloadStatus()).toMatchObject({
      phase: "reloading",
      deadlineAtMs: expect.any(Number),
      reason: expect.stringContaining("predecessor"),
    });
    const deadlineAtMs = fixture.owner.getReloadStatus()?.deadlineAtMs;
    assert(deadlineAtMs);
    await expect(
      withPluginLifecycleLease({ env, waitMs: 0 }, async () => "competing owner"),
    ).rejects.toMatchObject({ outcome: { kind: "held" } });
    await vi.advanceTimersByTimeAsync(
      deadlineAtMs - Date.now() - 60_000 + Math.min(holdMs, 59_999),
    );
    expect(reloading.settled).toBe(false);
    expect(originalCall.settled).toBe(false);
    expect(readiness()).toMatchObject({ ready: true, failing: [] });
    expect(fixture.candidates).toHaveLength(candidatesBeforeRemoval);
    expect(fixture.firstStop).not.toHaveBeenCalled();
    expect(disposed).toEqual([]);
    expect(response).not.toHaveBeenCalled();
    expect(await fs.readFile(effectsPath, "utf8")).toBe("");
    if (holdMs > 60_000) {
      await vi.advanceTimersByTimeAsync(1);
      const failure = await reloadOutcome.promise;
      expect(failure).toBeInstanceOf(PluginRuntimeApplicationError);
      expect(failure).toMatchObject({
        details: { phase: "drain", committed: false, pluginIds: ["first"] },
        message: expect.stringMatching(/admitted work.*previous plugin generation stays active/),
      });
      expect(failure).toMatchObject({
        cause: { cause: expect.any(PluginHostCleanupTimeoutError) },
      });
      expect(fixture.registryOwner.registry).toBe(servingRegistry);
      expectChannelSignals(signals, [false]);
      expect(manager.getRuntimeSnapshot().reloadingChannels?.size).toBe(0);
      expect(instance.disposing).toBe(false);
      expect(instance.lifecycle.signal.aborted).toBe(false);
      expect(disposed).toEqual([]);
      expect(fixture.firstStart).toHaveBeenCalledOnce();
      expect(fixture.firstStop).not.toHaveBeenCalled();
      expect(fixture.candidates).toHaveLength(candidatesBeforeRemoval);
      expect(fixture.rollbackConfigEffects).toHaveBeenCalledOnce();
      expect(readiness()).toMatchObject({ ready: true, failing: [] });
      expect(fixture.owner.getReloadStatus()).toBeUndefined();
      const freshResponse = vi.fn();
      const freshHandler = servingRegistry.gatewayHandlers["first.call"];
      assert(freshHandler);
      await freshHandler({
        req: { type: "req", id: "fresh", method: "first.call" },
        params: {},
        client: null,
        isWebchatConnect: () => false,
        respond: freshResponse,
        context: {} as GatewayRequestHandlerOptions["context"],
      });
      expect(freshResponse).toHaveBeenCalledExactlyOnceWith(
        true,
        { generation: 2 },
        undefined,
        undefined,
      );
      expect(fixture.siblingStart).toHaveBeenCalledOnce();
      expect(fixture.siblingStop).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(holdMs - 60_000);
      expect(originalCall.settled).toBe(false);
      expect(response).not.toHaveBeenCalled();
      expect(await fs.readFile(effectsPath, "utf8")).toBe("");
    }
    release.resolve();
    expect(await originalCall.promise).toBeUndefined();
    expect(response).toHaveBeenCalledExactlyOnceWith(true, { generation: 1 }, undefined, undefined);
    expect(await fs.readFile(effectsPath, "utf8")).toBe("completed\n");
    await vi.advanceTimersByTimeAsync(10_000);
    vi.useRealTimers();
    allowNativeCleanup.resolve();
    if (holdMs > 60_000) {
      expect(await reloading.promise).toBe(await reloadOutcome.promise);
      await expect(reload(false)).resolves.toMatchObject({ runtime: { pluginIds: ["first"] } });
    } else {
      expect(await reloading.promise).toMatchObject({ runtime: { pluginIds: ["first"] } });
      expect(fixture.rollbackConfigEffects).not.toHaveBeenCalled();
    }
    expect(fixture.registryOwner.registry).not.toBe(servingRegistry);
    expectChannelSignals(signals, [false]);
    expect(manager.getRuntimeSnapshot().reloadingChannels?.size).toBe(0);
    expect(readiness()).toMatchObject({ ready: true, failing: [] });
    expect(fixture.owner.getReloadStatus()).toBeUndefined();
    expect(instance.disposing).toBe(true);
    expect(instance.lifecycle.signal.aborted).toBe(true);
    expect(servingInstance.lifecycle.signal.aborted).toBe(true);
    await waitForPluginRegistryRetirement(servingRegistry);
    await vi.waitFor(() => expect(disposed).toEqual([1, 2]));
    expect(originalCall.settled).toBe(true);
    expect(fixture.candidates).toHaveLength(candidatesBeforeRemoval + 1);
    await expect(invoke(false, vi.fn())).rejects.toThrow("reloaded or disabled");
    const completedLease = reloadLease;
    assert(completedLease);
    expect(() => completedLease.assertOwned()).toThrowError(
      expect.objectContaining({ code: "OPENCLAW_STATE_LEASE_LOST" }),
    );
    await expect(
      withPluginLifecycleLease({ env, waitMs: 0 }, async (lease) => {
        lease.assertOwned();
        return "reacquired";
      }),
    ).resolves.toBe("reacquired");
    expect(fixture.firstStart).toHaveBeenCalledOnce();
    expect(fixture.siblingStart).toHaveBeenCalledOnce();
    expect(fixture.siblingStop).not.toHaveBeenCalled();
  } finally {
    release.resolve();
    try {
      await originalCall.promise;
      vi.useRealTimers();
      allowNativeCleanup.resolve();
      await reloading?.promise;
    } finally {
      drainObservation.mockRestore();
      vi.useRealTimers();
      await manager.stopChannel("drain-channel");
    }
  }
}
