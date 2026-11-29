import assert from "node:assert/strict";
import { setImmediate as nextTurn } from "node:timers/promises";
import { expect, vi } from "vitest";
import { withinTest } from "../../test/helpers/promise.js";
import { PluginInstanceDrainTimeoutError } from "../plugins/plugin-instance-error.js";
import {
  disposePluginRegistryInstances,
  waitForPluginRegistryRetirement,
} from "../plugins/runtime.js";
import { startPluginServices } from "../plugins/services.test-support.js";
import { setPluginEnabledInConfig } from "../plugins/toggle-config.js";
import { markGatewayRestartDraining } from "../process/gateway-work-admission.js";
import { createDeferredCore } from "../shared/deferred.js";
import { createChannelTestPluginBase } from "../test-utils/channel-plugins.js";
import {
  firstReloaded,
  rejectWith,
  heldWork,
  observeSettlement,
  pluginInstance,
  reloadFailure,
} from "./server-plugin-reload.fixture-tools.test-support.js";
import {
  expectSiblingUnchanged,
  invokeReloadMethod,
  type RecoveryFixtureFactory,
} from "./server-plugin-reload.recovery.test-support.js";
import { createCleanupChannels } from "./server-plugin-reload.removal.test-support.js";

export async function verifyDeferredCandidateStartup(
  createRecoveryFixture: RecoveryFixtureFactory,
  generationOverlap: false | undefined | "mixed",
  signal: AbortSignal,
) {
  const events: string[] = [];
  let registrations = 0;
  const fixture = await createRecoveryFixture({
    generationOverlap: generationOverlap === "mixed" ? true : generationOverlap,
    abortOnCandidateStart: false,
    initialStop: async () => {
      events.push("stop");
    },
    registerFirst(api) {
      registrations++;
      assert(api.lifecycle.onDispose);
      api.lifecycle.onDispose(() => {
        events.push("dispose");
      });
    },
  });
  if (generationOverlap === "mixed") {
    expect(fixture.instance().lifecycle.runInBackgroundContext(() => "background ready")).toBe(
      "background ready",
    );
  }
  const pluginIds = generationOverlap === "mixed" ? ["first", "sibling"] : ["first"];
  await expect(withinTest(fixture.reload(undefined, pluginIds), signal)).resolves.toMatchObject({
    runtime: { restartRequired: true, pluginIds },
  });
  expect(registrations).toBe(1);
  expect(events).toEqual([]);
  expect(fixture.registryOwner.registry).toBe(fixture.previousRegistry);
  expect(fixture.instance().run(() => "old instance")).toBe("old instance");
  fixture.expectServices({ firstStop: 0, siblingStop: 0 });
}

export async function verifyOverlappingCandidatePreparationFailure(
  createRecoveryFixture: RecoveryFixtureFactory,
  signal: AbortSignal,
) {
  const failure = new Error("successor bindings could not be prepared");
  const disposed: number[] = [];
  let registrations = 0;
  const fixture = await createRecoveryFixture({
    generationOverlap: true,
    abortOnCandidateStart: false,
    prepareAttached: rejectWith(failure),
    registerFirst(api) {
      const generation = ++registrations;
      api.registerGatewayMethod("first.generation", ({ respond }) => {
        respond(true, { generation });
      });
      assert(api.lifecycle.onDispose);
      api.lifecycle.onDispose(() => {
        disposed.push(generation);
      });
    },
  });
  const previous = fixture.instance();
  const admitted = previous.retainConsumer();
  const reloading = fixture.reload();
  try {
    await expect(withinTest(reloading, signal)).rejects.toThrow(failure.message);
    expect(fixture.registryOwner.registry).toBe(fixture.previousRegistry);
    expect(previous.acceptingCalls).toBe(true);
    expect(previous.lifecycle.signal.aborted).toBe(false);
    const response = await invokeReloadMethod(fixture.registryOwner.registry, "first.generation");
    expect(response).toHaveBeenCalledWith(true, { generation: 1 }, undefined, undefined);
    expect(admitted.run(() => "admitted predecessor")).toBe("admitted predecessor");
    expect(registrations).toBe(2);
    expect(disposed).toEqual([2]);
    fixture.expectServices({ firstStart: 1, firstStop: 0 });
    expectSiblingUnchanged(fixture);
  } finally {
    admitted.release();
    await reloading.catch(() => {});
  }
}

export async function verifyOverlappingGenerationRetirement(
  createRecoveryFixture: RecoveryFixtureFactory,
  action: "reload again" | "restart",
  signal: AbortSignal,
) {
  const disposed: number[] = [];
  let registrations = 0;
  const fixture = await createRecoveryFixture({
    generationOverlap: true,
    abortOnCandidateStart: false,
    registerFirst(api) {
      const generation = ++registrations;
      api.registerGatewayMethod("first.generation", ({ respond }) => {
        respond(true, { generation });
      });
      assert(api.lifecycle.onDispose);
      api.lifecycle.onDispose(() => {
        disposed.push(generation);
      });
    },
  });
  const previous = fixture.instance();
  const first = previous.retainConsumer();
  let second: ReturnType<typeof previous.retainConsumer> | undefined;
  let shutdown: Promise<unknown> | undefined;
  let reloading: Promise<unknown> | undefined;
  try {
    reloading = fixture.reload();
    await expect(withinTest(reloading, signal)).resolves.toMatchObject(firstReloaded);
    const successorRegistry = fixture.registryOwner.registry;
    const successor = pluginInstance(successorRegistry);
    expect(successor).not.toBe(previous);
    expect(disposed).toEqual([]);
    expect(() => previous.run(() => "fresh predecessor call")).toThrow();
    const oldResponse = await first.run(() =>
      invokeReloadMethod(fixture.previousRegistry, "first.generation"),
    );
    expect(oldResponse).toHaveBeenCalledWith(true, { generation: 1 }, undefined, undefined);
    const newResponse = await invokeReloadMethod(successorRegistry, "first.generation");
    expect(newResponse).toHaveBeenCalledWith(true, { generation: 2 }, undefined, undefined);
    fixture.expectServices({ firstStop: 0 });
    expectSiblingUnchanged(fixture);

    if (action === "reload again") {
      second = successor.retainConsumer();
      reloading = fixture.reload();
      await expect(withinTest(reloading, signal)).resolves.toMatchObject(firstReloaded);
      const latest = fixture.registryOwner.registry;
      expect(latest).not.toBe(successorRegistry);
      expect(disposed).toEqual([]);
      const latestResponse = await invokeReloadMethod(latest, "first.generation");
      expect(latestResponse).toHaveBeenCalledWith(true, { generation: 3 }, undefined, undefined);
      const middleResponse = await second.run(() =>
        invokeReloadMethod(successorRegistry, "first.generation"),
      );
      expect(middleResponse).toHaveBeenCalledWith(true, { generation: 2 }, undefined, undefined);
      first.release();
      await withinTest(waitForPluginRegistryRetirement(fixture.previousRegistry), signal);
      expect(disposed).toEqual([1]);
      expect(successor.lifecycle.signal.aborted).toBe(false);
      second.release();
      await withinTest(waitForPluginRegistryRetirement(successorRegistry), signal);
      expect(disposed).toEqual([1, 2]);
      expect(pluginInstance(latest).lifecycle.signal.aborted).toBe(false);
      expectSiblingUnchanged(fixture);
    } else {
      fixture.runtime.requestEntryLifetime.beginClose();
      markGatewayRestartDraining();
      const stopping = observeSettlement(
        (async () => {
          await fixture.owner.currentServices()?.stop();
          await fixture.lifetime.stop();
          await fixture.registryOwner.close();
          await fixture.runtime.kernel.pluginMetadata.close();
        })(),
      );
      shutdown = stopping.result;
      await nextTurn();
      expect(stopping.state.settled).toBe(false);
      expect(disposed).not.toContain(1);
      first.release();
      expect(await withinTest(shutdown, signal)).toBeUndefined();
      expect(disposed.toSorted((left, right) => left - right)).toEqual([1, 2]);
      expect(previous.lifecycle.signal.aborted).toBe(true);
      expect(successor.lifecycle.signal.aborted).toBe(true);
    }
  } finally {
    first.release();
    second?.release();
    await Promise.allSettled([reloading, shutdown]);
  }
}

export async function verifyManagedCandidateRetirement(
  createRecoveryFixture: RecoveryFixtureFactory,
  action: "retry" | "shutdown",
) {
  const startupGate = heldWork();
  const event = "gateway-managed-candidate-start";
  const listeners: Array<() => void> = [];
  const before = process.listenerCount(event);
  const order: string[] = [];
  const queuedStart = vi.fn();
  let generation = 0;
  const fixture = await createRecoveryFixture({
    generationOverlap: true,
    abortOnCandidateStart: false,
    register(api, owner) {
      if (owner !== "first" || ++generation === 1) {
        return;
      }
      const current = generation;
      const listener = () => {};
      listeners.push(listener);
      assert(api.lifecycle.onDispose, "Expected managed instance cleanup registration");
      api.lifecycle.onDispose(() => {
        process.removeListener(event, listener);
        order.push(`dispose:${current}`);
      });
      api.registerService({
        id: "held-candidate",
        async start() {
          if (current === 2) {
            await startupGate.run();
          }
          process.on(event, listener);
          order.push(`start:${current}`);
        },
        stop() {
          order.push(`stop:${current}`);
          process.removeListener(event, listener);
        },
      });
      api.registerService({ id: "after-held-candidate", start: queuedStart });
    },
  });
  vi.useFakeTimers();
  let alternateRetirement: Promise<void> | undefined;
  let shuttingDown: Promise<void> | undefined;
  let retry: Promise<void> | undefined;
  const operation = observeSettlement(fixture.reload());
  const reloading = operation.result;
  try {
    await startupGate.entered;
    const candidate = fixture.candidates[0]!.registry;
    const instance = pluginInstance(candidate);
    // Observe each existing deadline: failed startup, service stop, then instance drain.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(instance.disposing).toBe(false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(
      await waitForPluginRegistryRetirement(candidate, { deferConsumers: true }),
    ).toMatchObject({ deferredPluginIds: ["first"] });
    expect(instance.disposing).toBe(true);
    let retired = false;
    let logicalRetirement = false;
    alternateRetirement = disposePluginRegistryInstances(candidate).then(async (result) => {
      expect(result.failures).toHaveLength(1);
      const error = result.failures[0]!.error;
      assert(error instanceof PluginInstanceDrainTimeoutError);
      logicalRetirement = true;
      await error.settled;
      retired = true;
    });
    if (action === "shutdown") {
      shuttingDown = fixture.lifetime.stop();
    }
    await vi.advanceTimersByTimeAsync(5_000);
    // Logical retirement is bounded; the metadata owner still joins physical service cleanup.
    expect(operation.state.value).toBeUndefined();
    expect(logicalRetirement).toBe(true);
    expect(instance.lifecycle.signal.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(5_000);
    await reloading;
    expect(operation.state.value).toMatchObject({
      details: { phase: "activate", committed: false },
      message: expect.stringContaining("plugin service startup timed out"),
    });
    expect(retired).toBe(false);
    expect(() => instance.run(() => "retired dispatch")).toThrow("reloaded or disabled");
    expect(order).toEqual([]);
    expect(queuedStart).not.toHaveBeenCalled();
    expect(fixture.runtime.runtimeState.gatewayLifetimeSidecars.snapshot()).toEqual([]);
    if (action === "shutdown") {
      shuttingDown = fixture.lifetime.sealAndJoin();
    } else {
      retry = expect(fixture.reload()).resolves.toMatchObject(firstReloaded);
      await nextTurn();
      expect(queuedStart).not.toHaveBeenCalled();
      expect(fixture.candidates).toHaveLength(1);
    }
    // Native startup can acquire resources late; its one stop still precedes instance disposal.
    startupGate.release();
    await vi.advanceTimersByTimeAsync(0);
    await alternateRetirement;
    await shuttingDown;
    await retry;
    expect(retired).toBe(true);
    expect(order.filter((entry) => entry.endsWith(":2"))).toEqual([
      "start:2",
      "stop:2",
      "dispose:2",
    ]);
    expect(process.listenerCount(event)).toBe(before + (action === "retry" ? 1 : 0));
    expect(() => instance.run(() => "still retired")).toThrow("reloaded or disabled");
    expect(queuedStart).toHaveBeenCalledTimes(action === "retry" ? 1 : 0);
  } finally {
    startupGate.release();
    await reloading;
    await Promise.allSettled([alternateRetirement, shuttingDown, retry]);
    for (const listener of listeners) {
      process.removeListener(event, listener);
    }
    vi.useRealTimers();
  }
}

export async function verifyPreCommitRetirementOwnership(
  createRecoveryFixture: RecoveryFixtureFactory,
) {
  const cleanupGate = heldWork();
  let generations = 0;
  let cleanupCalls = 0;
  const first = await createRecoveryFixture({
    abortOnCandidateStart: false,
    register(api, owner) {
      if (owner === "first" && ++generations === 1) {
        assert(api.lifecycle.onDispose);
        api.lifecycle.onDispose(async () => {
          cleanupCalls++;
          await cleanupGate.run();
        });
      }
    },
  });
  // A second real registry owner retains the shared boot inventory throughout this cutover.
  await createRecoveryFixture({ abortOnCandidateStart: false });
  const operation = observeSettlement(
    first.reload({
      plugins: { allow: ["first", "sibling"], entries: { first: { enabled: false } } },
    }),
  );
  const reloading = operation.result;
  let closing: Promise<unknown> | undefined;
  try {
    await cleanupGate.entered;
    const shutdown = observeSettlement(
      (async () => {
        await first.owner.currentServices()?.stop();
        await first.registryOwner.close();
        await first.runtime.kernel.pluginMetadata.close();
      })(),
    );
    closing = shutdown.result;
    await nextTurn();
    expect.soft(operation.state.settled).toBe(false);
    expect.soft(shutdown.state.settled).toBe(false);
    expect(
      first.candidates.flatMap(({ registry }) => registry.plugins.map(({ id }) => id)),
    ).not.toContain("first");
    cleanupGate.release();
    expect(await reloading).toMatchObject({ details: { committed: false } });
    expect(await closing).toBeUndefined();
    expect(cleanupCalls).toBe(1);
  } finally {
    cleanupGate.release();
    await Promise.allSettled([reloading, closing]);
  }
}

export async function verifyExpandedReplacementTargets(
  createRecoveryFixture: RecoveryFixtureFactory,
) {
  const prepareConfigEffects = vi.fn(() => {
    throw new Error("must not retire model owners");
  });
  const fixture = await createRecoveryFixture({
    abortOnCandidateStart: false,
    register: (api, owner) => {
      api.registerChannel({
        plugin: createChannelTestPluginBase({ id: owner === "first" ? "discord" : "slack" }),
      });
    },
    prepareConfigEffects,
  });
  const pause = vi.spyOn(fixture.runtime.channelManager, "pauseChannelStarts");
  await expect(
    fixture.reload(undefined, ["first"], ["plugins.entries.sibling.enabled"]),
  ).resolves.toMatchObject({ runtime: { restartRequired: true, pluginIds: ["first", "sibling"] } });
  expect(prepareConfigEffects).not.toHaveBeenCalled();
  expect(pause).not.toHaveBeenCalled();
  expect(fixture.registryOwner.registry).toBe(fixture.previousRegistry);
}

export async function verifyCandidateCleanupRefusal(createRecoveryFixture: RecoveryFixtureFactory) {
  const stopFailure = new Error("candidate service cleanup failed");
  let resourceOpen = false;
  let registrations = 0;
  const disposed: number[] = [];
  const fixture = await createRecoveryFixture({
    expectedMetadataCloseError: stopFailure,
    registerFirst(api) {
      expect(resourceOpen).toBe(false);
      resourceOpen = true;
      const registration = ++registrations;
      api.registerService({
        id: "exclusive-resource",
        start() {},
        stop() {
          if (registration === 2) {
            throw stopFailure;
          }
          resourceOpen = false;
        },
      });
      assert(api.lifecycle.onDispose);
      api.lifecycle.onDispose(() => {
        disposed.push(registration);
      });
    },
  });
  const enabledConfig = fixture.getConfig();
  await fixture.reload(setPluginEnabledInConfig(enabledConfig, "first", false));
  const beforeActivation = fixture.registryOwner.registry;
  const failure = await fixture.reload(enabledConfig).catch((error: unknown) => error);
  expect(fixture.firstStart).toHaveBeenCalledOnce();
  expect(failure).toMatchObject({
    details: { phase: "activate", committed: false },
    message: expect.stringContaining("automatic recovery could not safely start"),
  });
  expect(registrations).toBe(2);
  expect(disposed).toEqual([1, 2]);
  expect(resourceOpen).toBe(true);
  expect(fixture.registryOwner.registry).toBe(beforeActivation);
  expectSiblingUnchanged(fixture);
  const sibling = pluginInstance(fixture.registryOwner.registry, "sibling");
  expect(sibling.run(() => "still serving")).toBe("still serving");
  await expect(fixture.reload(enabledConfig)).rejects.toMatchObject({
    details: { phase: "prepare", committed: false },
    message: expect.stringContaining(stopFailure.message),
  });
  expect(registrations).toBe(2);
  expect(resourceOpen).toBe(true);
  expect(sibling.run(() => "still serving after rejected retry")).toBe(
    "still serving after rejected retry",
  );
}

export async function verifyFailedRecoveryServiceOwnership(
  createRecoveryFixture: RecoveryFixtureFactory,
) {
  const startFailure = new Error("previous service failed to restart");
  const stopFailure = new Error("previous service cleanup failed");
  const publicationFailure = new Error("removal publication refused");
  let refusePublication = true;
  const fixture = await createRecoveryFixture({
    abortOnCandidateStart: false,
    beforePublish: async () => {
      if (refusePublication) {
        refusePublication = false;
        throw publicationFailure;
      }
    },
    recoveryStart: rejectWith(startFailure),
    recoveryStop: rejectWith(stopFailure),
  });
  const failure = await fixture
    .reload(setPluginEnabledInConfig(fixture.getConfig(), "first", false))
    .catch((error: unknown) => error);
  expect(failure).toMatchObject({
    details: { phase: "activate", committed: false },
    cause: {
      errors: [
        publicationFailure,
        expect.objectContaining({ errors: expect.arrayContaining([startFailure]) }),
      ],
    },
  });
  expect(fixture.firstStart).toHaveBeenCalledTimes(2);
  expectSiblingUnchanged(fixture);
  const shutdown = await fixture.owner
    .currentServices()!
    .stop({ strict: true, deadlineAtMs: Date.now() + 5_000 })
    .catch((error: unknown) => error);
  expect(shutdown).toMatchObject({ errors: [expect.objectContaining({ cause: stopFailure })] });
  fixture.expectServices({ siblingStop: 1, firstStop: 2 });
}

export async function verifyPendingServiceCleanupRollback(
  createRecoveryFixture: RecoveryFixtureFactory,
) {
  const stopGate = heldWork();
  const events: string[] = [];
  let candidateStarts = 0;
  const fixture = await createRecoveryFixture({
    config: {
      plugins: {
        allow: ["first", "sibling", "activation-probe"],
        entries: { "activation-probe": { enabled: false } },
      },
    },
    additionalPlugins: [
      {
        id: "activation-probe",
        register(api) {
          api.registerService({
            id: "activation-candidate",
            start: () => {
              events.push("candidate-started");
              if (++candidateStarts === 1) {
                throw new Error("candidate startup rejected");
              }
            },
          });
        },
      },
    ],
    abortOnCandidateStart: false,
    initialStop: async () => {
      events.push("old-stop-started");
      await stopGate.run();
      events.push("old-stop-finished");
    },
    recoveryStart: async () => {
      events.push("old-restarted");
    },
  });
  const nextConfig = setPluginEnabledInConfig(
    setPluginEnabledInConfig(fixture.getConfig(), "first", false),
    "activation-probe",
    true,
  );
  const targets = ["first", "activation-probe"];
  vi.useFakeTimers();
  const reload = fixture.reload(nextConfig, targets).catch((error: unknown) => error);
  try {
    await stopGate.entered;
    await vi.advanceTimersByTimeAsync(1_000);
    stopGate.release();
    await vi.advanceTimersByTimeAsync(0);
    expect(await reload).toMatchObject(reloadFailure("activate"));
    expect(events).toEqual([
      "old-stop-started",
      "old-stop-finished",
      "candidate-started",
      "old-restarted",
    ]);
    expect(fixture.registryOwner.registry).not.toBe(fixture.previousRegistry);
    expectSiblingUnchanged(fixture);

    await expect(fixture.reload(nextConfig, targets)).resolves.toMatchObject({
      runtime: { pluginIds: [...targets].toSorted() },
    });
    expect(candidateStarts).toBe(2);
    fixture.expectServices({ firstStart: 2, firstStop: 2 });
    expectSiblingUnchanged(fixture);
  } finally {
    stopGate.release();
    await reload;
    vi.useRealTimers();
  }
}

export async function verifyPendingServiceCleanupRetry(
  createRecoveryFixture: RecoveryFixtureFactory,
) {
  const hookGate = heldWork();
  const startupGate = heldWork();
  let starts = 0;
  const serviceStop = vi.fn();
  const hookStop = vi.fn(hookGate.run);
  const fixture = await createRecoveryFixture({
    abortOnCandidateStart: false,
    register: (api, owner) => {
      if (owner === "first") {
        api.on("gateway_stop", hookStop);
        api.registerService({
          id: "pending-startup",
          start: () => {
            if (++starts === 2) {
              return startupGate.run();
            }
            return undefined;
          },
          stop: serviceStop,
        });
      }
    },
  });
  const enabledConfig = fixture.getConfig();
  const disabledConfig = setPluginEnabledInConfig(enabledConfig, "first", false);
  await fixture.owner.currentServices()?.stop();
  const startup = startPluginServices({
    registry: fixture.previousRegistry,
    config: enabledConfig,
    onHandle: (handle) => fixture.owner.setServices(handle),
  });
  await startupGate.entered;
  fixture.expectServices({ siblingStart: 1, siblingStop: 1 });
  const instance = fixture.instance();
  const entered = createDeferredCore();
  const quiesce = instance.quiesce.bind(instance);
  const observation = vi.spyOn(instance, "quiesce").mockImplementation(() => {
    const result = quiesce();
    entered.resolve();
    return result;
  });
  vi.useFakeTimers();
  const removing = fixture.reload(disabledConfig).catch((error: unknown) => error);
  try {
    await entered.promise;
    await vi.advanceTimersByTimeAsync(5_000);
    await hookGate.entered;
    expect(serviceStop).toHaveBeenCalledOnce();
    expect(starts).toBe(2);
    expect(() => instance.run(() => "stale")).toThrow("reloaded or disabled");
    expect(
      fixture.candidates.flatMap(({ registry }) => registry.plugins.map(({ id }) => id)),
    ).not.toContain("first");
    hookGate.release();
    startupGate.release();
    await startup;
    await vi.advanceTimersByTimeAsync(0);
    const removed = await removing;
    expect(removed).toMatchObject({ runtime: { pluginIds: ["first"] } });
    expect(removed).toMatchObject({
      runtime: {
        warnings: expect.arrayContaining([
          expect.stringContaining("Plugin service cleanup failed"),
        ]),
      },
    });
    expect(serviceStop).toHaveBeenCalledTimes(2);
    expect(hookStop).toHaveBeenCalledOnce();
    expect(instance.lifecycle.signal.aborted).toBe(true);
    expect(() => instance.run(() => "retired dispatch")).toThrow("reloaded or disabled");
    await expect(fixture.reload(enabledConfig)).resolves.toMatchObject(firstReloaded);
    expect(starts).toBe(3);
    const activated = pluginInstance(fixture.registryOwner.registry);
    expect(activated.run(() => "fresh activation")).toBe("fresh activation");
    await fixture.reload(disabledConfig);
    expect(starts).toBe(3);
    expect(serviceStop).toHaveBeenCalledTimes(3);
    expect(hookStop).toHaveBeenCalledTimes(2);
    expect(activated.lifecycle.signal.aborted).toBe(true);
    fixture.expectServices({ siblingStart: 2, siblingStop: 1 });
  } finally {
    observation.mockRestore();
    hookGate.release();
    startupGate.release();
    await Promise.allSettled([removing, startup]);
    vi.useRealTimers();
  }
}

export async function verifyGatewayCleanupRefusal(createRecoveryFixture: RecoveryFixtureFactory) {
  const hookGate = heldWork();
  const hookStart = vi.fn();
  const hookStop = vi.fn(hookGate.run);
  const channelIds = { first: "cleanup-first", sibling: "cleanup-sibling" } as const;
  const { fixture, manager, signals } = await createCleanupChannels(
    createRecoveryFixture,
    (api) => {
      api.on("gateway_start", hookStart);
      api.on("gateway_stop", hookStop);
    },
  );
  const instance = fixture.instance();
  vi.useFakeTimers();
  const reloading = fixture
    .reload(setPluginEnabledInConfig(fixture.getConfig(), "first", false))
    .catch((error: unknown) => error);
  try {
    await hookGate.entered;
    await vi.advanceTimersByTimeAsync(5_000);
    hookGate.release();
    await vi.advanceTimersByTimeAsync(0);
    expect(await reloading).toMatchObject({ runtime: { pluginIds: ["first"] } });
    expect(await reloading).toMatchObject({
      runtime: {
        warnings: expect.arrayContaining([expect.stringContaining("Plugin stop hook failed")]),
      },
    });
    expect(hookStart).not.toHaveBeenCalled();
    expect(fixture.firstStart).toHaveBeenCalledOnce();
    expect(fixture.candidates).toHaveLength(1);
    expect(instance.lifecycle.signal.aborted).toBe(true);
    expect(() => instance.run(() => "closed")).toThrow("reloaded or disabled");
    expect(signals).toMatchObject({ first: [{ aborted: true }], sibling: [{ aborted: false }] });
    expect(hookStop).toHaveBeenCalledOnce();
  } finally {
    hookGate.release();
    await manager.stopChannel(channelIds.first);
    await reloading;
    await manager.stopChannel(channelIds.first);
    await manager.stopChannel(channelIds.sibling);
    vi.useRealTimers();
  }
}
