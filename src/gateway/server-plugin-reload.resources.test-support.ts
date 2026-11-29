import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { expect, vi, it } from "vitest";
import { withinTest } from "../../test/helpers/promise.js";
import { createModelRuntimeChoiceOwnerFixture } from "../agents/model-runtime-choice.test-support.js";
import { scopePreparedModelRuntimeLease } from "../agents/prepared-model-runtime-generation-scope.js";
import { createPreparedModelRuntimeLease } from "../agents/prepared-model-runtime.plugin-lifetime.js";
import { retainRuntimePluginWork } from "../agents/runtime-plugin-work.js";
import { type OpenClawConfig } from "../config/types.openclaw.js";
import { getPluginInstance } from "../plugins/plugin-instance-scope.js";
import { waitForPluginRegistryRetirement } from "../plugins/runtime.js";
import { setPluginEnabledInConfig } from "../plugins/toggle-config.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  firstReloaded,
  heldWork,
  rejectWith,
  reloadFailure,
  observeSettlement,
} from "./server-plugin-reload.fixture-tools.test-support.js";
import {
  expectSiblingUnchanged,
  invokeReloadMethod,
  type RecoveryFixtureFactory,
} from "./server-plugin-reload.recovery.test-support.js";
import { registerPluginRemovalReloadTests } from "./server-plugin-reload.removal.test-support.js";

type RecoveryFixture = Awaited<ReturnType<RecoveryFixtureFactory>>;

async function readResource(fixture: RecoveryFixture) {
  const respond = await invokeReloadMethod(fixture.registryOwner.registry, "first.resource");
  return respond.mock.calls[0]?.[1];
}

function expectServing(fixture: RecoveryFixture, instance = fixture.instance()) {
  expect(fixture.registryOwner.registry).toBe(fixture.previousRegistry);
  expect(instance.run(() => "still serving")).toBe("still serving");
  fixture.expectServices({ firstStop: 0, siblingStop: 0 });
}

function resourceConfig(mode: string): OpenClawConfig {
  return { plugins: { allow: ["first", "sibling"], entries: { first: { config: { mode } } } } };
}

export async function verifyOverlapPublishesDuringAdmittedCall(
  createRecoveryFixture: RecoveryFixtureFactory,
  signal: AbortSignal,
) {
  const call = heldWork();
  const drain = heldWork();
  let registrations = 0;
  const options: NonNullable<Parameters<RecoveryFixtureFactory>[0]> & {
    generationOverlap: true;
  } = {
    generationOverlap: true,
    abortOnCandidateStart: false,
    registerFirst(api, record) {
      // Keep the same declaration when this regression is replayed with main's fixture.
      Object.assign(record, { generationOverlap: true });
      const generation = ++registrations;
      let serviceRunning = false;
      api.registerService({
        id: "admitted-call-service",
        start() {
          serviceRunning = true;
        },
        stop() {
          serviceRunning = false;
        },
      });
      api.registerGatewayMethod("first.admitted", async ({ respond }) => {
        if (generation === 1) {
          await call.run();
        }
        respond(true, { generation, serviceRunning });
      });
    },
  };
  const fixture = await createRecoveryFixture(options);
  const reportStatus = fixture.owner.setReloadStatus.bind(fixture.owner);
  const observation = vi.spyOn(fixture.owner, "setReloadStatus").mockImplementation((status) => {
    reportStatus(status);
    if (status?.phase === "reloading" && status.deadlineAtMs !== undefined) {
      drain.enter();
    }
  });
  const admitted = invokeReloadMethod(fixture.previousRegistry, "first.admitted");
  let reloading: ReturnType<typeof fixture.reload> | undefined;
  try {
    await withinTest(call.entered, signal);
    reloading = fixture.reload();
    expect(
      await withinTest(
        Promise.race([reloading.then(() => "published"), drain.entered.then(() => "draining")]),
        signal,
      ),
    ).toBe("published");
    expect(fixture.firstStop).not.toHaveBeenCalled();
    const current = await invokeReloadMethod(fixture.registryOwner.registry, "first.admitted");
    expect(current).toHaveBeenCalledWith(
      true,
      { generation: 2, serviceRunning: true },
      undefined,
      undefined,
    );
    call.release();
    expect(await withinTest(admitted, signal)).toHaveBeenCalledWith(
      true,
      { generation: 1, serviceRunning: true },
      undefined,
      undefined,
    );
    await withinTest(waitForPluginRegistryRetirement(fixture.previousRegistry), signal);
    expect(fixture.firstStop).toHaveBeenCalledOnce();
  } finally {
    call.release();
    observation.mockRestore();
    await Promise.allSettled([admitted, reloading]);
  }
}

export async function verifyExclusiveSuccessorKeepsOverlappingPredecessor(
  createRecoveryFixture: RecoveryFixtureFactory,
  signal: AbortSignal,
) {
  const disposed: number[] = [];
  let registrations = 0;
  const options: NonNullable<Parameters<RecoveryFixtureFactory>[0]> = {
    generationOverlap: true,
    abortOnCandidateStart: false,
    registerFirst(api) {
      const generation = ++registrations;
      assert(api.lifecycle.onDispose);
      api.lifecycle.onDispose(() => {
        disposed.push(generation);
      });
    },
  };
  const fixture = await createRecoveryFixture(options);
  const oldest = fixture.instance();
  const admitted = oldest.retainConsumer();
  try {
    await expect(withinTest(fixture.reload(), signal)).resolves.toMatchObject(firstReloaded);
    const middle = fixture.registryOwner.registry;
    expect(registrations).toBe(2);
    options.generationOverlap = false;
    await expect(withinTest(fixture.reload(), signal)).resolves.toMatchObject({
      runtime: { restartRequired: true, pluginIds: ["first"] },
    });
    expect(registrations).toBe(2);
    expect(fixture.registryOwner.registry).toBe(middle);
    expect(admitted.run(() => "oldest still admitted")).toBe("oldest still admitted");
    expect(disposed).toEqual([]);
    admitted.release();
    await withinTest(waitForPluginRegistryRetirement(fixture.previousRegistry), signal);
    expect(disposed).toEqual([1]);
    expect(fixture.registryOwner.registry).toBe(middle);
    expectSiblingUnchanged(fixture);
  } finally {
    admitted.release();
  }
}

export async function verifySharedResourceReplacement(
  createFixture: RecoveryFixtureFactory,
  cleanup: "gateway_stop" | "runtime-lifecycle",
) {
  const events: string[] = [];
  let shared: { closed: boolean; mode: unknown } | undefined;
  const fixture = await createFixture({
    config: resourceConfig("old"),
    abortOnCandidateStart: false,
    registerFirst(api) {
      const mode = api.config.plugins?.entries?.first?.config?.mode;
      assert(typeof mode === "string");
      events.push(`register:${mode}`);
      const borrowed = shared;
      const resource = borrowed ?? { closed: false, mode };
      shared = resource;
      api.registerGatewayMethod("first.resource", ({ respond }) => {
        if (resource.closed) {
          throw new Error("shared connection was closed by the previous registration");
        }
        respond(true, { mode: resource.mode });
      });
      // Published Lossless similarly borrows the owner's engine and returns before
      // registering lifecycle hooks when the same database path is already open.
      if (borrowed) {
        return;
      }
      const close = () => {
        events.push(`stop:${mode}`);
        resource.closed = true;
        shared = undefined;
      };
      if (cleanup === "gateway_stop") {
        api.on("gateway_stop", close);
      } else {
        api.lifecycle.registerRuntimeLifecycle({
          id: "shared-resource",
          cleanup({ reason }) {
            if (reason === "restart" || reason === "disable") {
              close();
            }
          },
        });
      }
    },
  });
  const sibling = fixture.previousRegistry.plugins.find((record) => record.id === "sibling");
  expect(await readResource(fixture)).toEqual({ mode: "old" });

  await expect(
    fixture.reload(resourceConfig("new"), ["first"], ["plugins.entries.first.config.mode"]),
  ).resolves.toMatchObject({ runtime: { restartRequired: true, pluginIds: ["first"] } });

  expect(await readResource(fixture)).toEqual({ mode: "old" });
  expect(events).toEqual(["register:old"]);
  expectServing(fixture);
  expect(fixture.registryOwner.registry.plugins.find((record) => record.id === "sibling")).toBe(
    sibling,
  );
  expectSiblingUnchanged(fixture);
}

export async function verifyCandidateResourceCleanup(createFixture: RecoveryFixtureFactory) {
  const resources: Array<{ closed: boolean; flushed: boolean }> = [];
  const fixture = await createFixture({
    generationOverlap: true,
    abortOnCandidateStart: false,
    beforePublish: rejectWith(new Error("candidate publication refused")),
    registerFirst(api) {
      const resource = { closed: false, flushed: false };
      resources.push(resource);
      api.registerService({
        id: "resource-consumer",
        start() {},
        stop() {
          if (resource.closed) {
            throw new Error("cannot flush a closed connection");
          }
          resource.flushed = true;
        },
      });
      const close = () => {
        resource.closed = true;
      };
      api.on("gateway_stop", close);
      assert(api.lifecycle.onDispose);
      api.lifecycle.onDispose(close);
    },
  });

  await expect(fixture.reload()).rejects.toThrow("candidate publication refused");

  expect(resources).toEqual([
    { closed: false, flushed: false },
    { closed: true, flushed: true },
  ]);
  expect(fixture.firstStart).toHaveBeenCalledOnce();
  expectSiblingUnchanged(fixture);
}

async function verifyOverlappingRetainedWork(createRecoveryFixture: RecoveryFixtureFactory) {
  const reserved = createDeferredCore();
  let registrations = 0;
  const disposed: number[] = [];
  const fixture = await createRecoveryFixture({
    abortOnCandidateStart: false,
    generationOverlap: true,
    prepareConfigEffects: () => {
      reserved.resolve();
      return { retire: () => {}, rollback: async () => {} };
    },
    registerFirst(api) {
      const generation = ++registrations;
      api.lifecycle.onDispose?.(() => void disposed.push(generation));
    },
  });
  const old = fixture.previousRegistry;
  const instance = fixture.instance();
  const consumer = instance.retainConsumer();
  const first = retainRuntimePluginWork([old]);
  const second = retainRuntimePluginWork([old]);
  const reloading = fixture.reload();
  void reloading.catch(() => {});
  try {
    // A refusal is observed immediately instead of waiting for a fixture timeout.
    await Promise.race([reserved.promise, reloading]);
    expect(fixture.firstStop).not.toHaveBeenCalled();
    const receipt = await reloading;
    expect(receipt.runtime.pluginIds).toEqual(["first"]);
    expect(disposed).toEqual([]);
    first();
    expect(consumer.run(() => instance.run(() => "old run finishes"))).toBe("old run finishes");
    second();
    expect(fixture.firstStop).not.toHaveBeenCalled();
    expect(disposed).toEqual([]);
    consumer.release();
    await waitForPluginRegistryRetirement(old);
    expect(
      receipt.runtime.warnings?.some((warning) => warning.includes("waited for")) ?? false,
    ).toBe(false);
    expect(disposed).toEqual([1]);
    expect(fixture.registryOwner.registry).not.toBe(old);
    retainRuntimePluginWork([fixture.registryOwner.registry])();
    expect(registrations).toBe(2);
  } finally {
    first();
    second();
    consumer.release();
    await reloading.catch(() => {});
  }
}

async function verifyExplicitDrainWait(
  createFixture: RecoveryFixtureFactory,
  kind: "retained work" | "retained consumer" | "active call",
  outcome: "complete" | "cancel" | "time out",
) {
  const controller = new AbortController();
  const fixture = await createFixture({
    abortOnCandidateStart: false,
    generationOverlap: true,
    waitForDrain: true,
    drainSignal: controller.signal,
  });
  const instance = fixture.instance();
  const released = createDeferredCore();
  const consumer = kind === "retained consumer" ? instance.retainConsumer() : undefined;
  const release =
    kind === "retained work"
      ? instance.retainWork()
      : consumer
        ? () => consumer.release()
        : () => released.resolve();
  const call = kind === "active call" ? instance.run(() => released.promise) : undefined;
  await fixture.reload();
  const servingRegistry = fixture.registryOwner.registry;
  const servingInstance = getPluginInstance(
    servingRegistry.plugins.find(({ id }) => id === "first")!,
  )!;
  const entered = createDeferredCore();
  const reportStatus = fixture.owner.setReloadStatus;
  const observation = vi.spyOn(fixture.owner, "setReloadStatus").mockImplementation((status) => {
    reportStatus(status);
    if (status?.deadlineAtMs !== undefined) {
      entered.resolve();
    }
  });
  const removedConfig = setPluginEnabledInConfig(fixture.getConfig(), "first", false);
  vi.useFakeTimers();
  const operation = observeSettlement(
    fixture.reload(removedConfig, ["first"], ["transcripts.autoStart"]),
  );
  const reloading = operation.result;
  try {
    await Promise.race([entered.promise, reloading]);
    expect(fixture.owner.getReloadStatus()).toMatchObject({
      deadlineAtMs: Date.now() + 600_000,
      reason: expect.stringContaining("predecessor"),
    });
    await vi.advanceTimersByTimeAsync(70_000);
    expect(operation.state.settled).toBe(false);
    expect(fixture.firstStop).not.toHaveBeenCalled();
    expect(instance.disposing).toBe(false);
    if (outcome !== "complete") {
      if (outcome === "cancel") {
        controller.abort(new Error("operator cancelled reload"));
        await vi.advanceTimersByTimeAsync(0);
      } else {
        await vi.advanceTimersByTimeAsync(530_000);
      }
      expect(operation.state.settled).toBe(true);
      expect(await reloading).toMatchObject(reloadFailure("drain"));
      if (outcome === "time out") {
        expect(await reloading).toMatchObject({
          cause: { message: expect.stringContaining("admitted work did not settle within 600s") },
        });
      }
      expect(fixture.registryOwner.registry).toBe(servingRegistry);
      expect(servingInstance.run(() => "still serving")).toBe("still serving");
      expect(instance.disposing).toBe(false);
      servingInstance.retainWork()();
      expect(fixture.rollbackConfigEffects).toHaveBeenCalledOnce();
    } else {
      release();
      await call;
      expect(await reloading).toMatchObject(firstReloaded);
      expect(fixture.registryOwner.registry).not.toBe(servingRegistry);
      expect(instance.disposing).toBe(true);
    }
    expect(fixture.owner.getReloadStatus()).toBeUndefined();
    expectSiblingUnchanged(fixture);
  } finally {
    release();
    released.resolve();
    await call;
    await reloading;
    await waitForPluginRegistryRetirement(fixture.previousRegistry);
    observation.mockRestore();
    vi.useRealTimers();
  }
}

async function verifySelfConsumerReload(
  createFixture: RecoveryFixtureFactory,
  caller: "own invocation" | "between invocations" | "pending cleanup" | "later replacement target",
) {
  const prepareConfigEffects = vi.fn(() => ({ retire: () => {}, rollback: async () => {} }));
  const fixture = await createFixture({
    abortOnCandidateStart: false,
    generationOverlap: ["first", "sibling"],
    prepareConfigEffects,
  });
  const pluginIds = caller === "later replacement target" ? ["first", "sibling"] : ["first"];
  const instance = fixture.instance(pluginIds.at(-1));
  const consumer = instance.retainConsumer();
  await fixture.reload(undefined, pluginIds);
  prepareConfigEffects.mockClear();
  const servingRegistry = fixture.registryOwner.registry;
  const servingInstance = getPluginInstance(
    servingRegistry.plugins.find(({ id }) => id === instance.pluginId)!,
  )!;
  const entered = createDeferredCore();
  const reportStatus = fixture.owner.setReloadStatus;
  const observation = vi.spyOn(fixture.owner, "setReloadStatus").mockImplementation((status) => {
    reportStatus(status);
    if (status?.deadlineAtMs !== undefined) {
      entered.resolve();
    }
  });
  let removedConfig = fixture.getConfig();
  for (const id of pluginIds) {
    removedConfig = setPluginEnabledInConfig(removedConfig, id, false);
  }
  const cleanup = createDeferredCore();
  const closing = caller === "pending cleanup" ? consumer?.close(() => cleanup.promise) : undefined;
  vi.useFakeTimers();
  try {
    const reloading = (
      caller === "own invocation" && consumer
        ? consumer.run(() => fixture.reload(removedConfig, pluginIds, ["transcripts.autoStart"]))
        : fixture.reload(removedConfig, pluginIds, ["transcripts.autoStart"])
    ).catch((error: unknown) => error);
    // Observe the original bounded failure without releasing the work reload depends on.
    await Promise.race([entered.promise, reloading]);
    await vi.advanceTimersByTimeAsync(70_000);
    expect(await reloading).toMatchObject(
      reloadFailure(caller === "own invocation" ? "prepare" : "drain"),
    );
    expect(prepareConfigEffects).toHaveBeenCalledTimes(caller === "own invocation" ? 0 : 1);
    expect(fixture.registryOwner.registry).toBe(servingRegistry);
    expect(servingInstance.run(() => "still serving")).toBe("still serving");
    cleanup.resolve();
    await closing;
    assert(consumer);
    consumer.release();
    await waitForPluginRegistryRetirement(fixture.previousRegistry);
    // A refusal leaves each previous instance available for ordinary work.
    for (const previous of servingRegistry.plugins) {
      getPluginInstance(previous)?.retainWork()();
    }
    await expect(
      fixture.reload(removedConfig, pluginIds, ["transcripts.autoStart"]),
    ).resolves.toMatchObject({
      runtime: { pluginIds },
    });
  } finally {
    observation.mockRestore();
    cleanup.resolve();
    await closing;
    consumer?.release();
    vi.useRealTimers();
  }
}

export function registerPluginRetainedWorkReloadTests(
  createRecoveryFixture: RecoveryFixtureFactory,
) {
  it("defers automatic config replacement before fencing ready traffic while plugin work is busy", async () => {
    const prepareConfigEffects = vi.fn(() => ({ retire() {}, rollback: async () => {} }));
    const options = {
      automatic: false,
      generationOverlap: true,
      abortOnCandidateStart: false,
      prepareConfigEffects,
    };
    const fixture = await createRecoveryFixture(options);
    const instance = fixture.instance();
    const release = instance.retainWork();
    await fixture.reload();
    options.automatic = true;
    prepareConfigEffects.mockClear();
    const servingRegistry = fixture.registryOwner.registry;
    const servingInstance = getPluginInstance(
      servingRegistry.plugins.find(({ id }) => id === "first")!,
    )!;
    const statuses = vi.spyOn(fixture.owner, "setReloadStatus");
    const nextConfig = setPluginEnabledInConfig(fixture.getConfig(), "first", false);
    vi.useFakeTimers();
    const operation = observeSettlement(
      fixture.reload(
        nextConfig,
        ["first"],
        ["plugins.entries.first.enabled", "transcripts.autoStart"],
      ),
    );
    try {
      await vi.advanceTimersByTimeAsync(100);
      expect(operation.state.settled).toBe(true);
      expect(await operation.result).toMatchObject({
        details: { committed: false },
        cause: { message: expect.stringContaining("retained work") },
      });
      expect(prepareConfigEffects).not.toHaveBeenCalled();
      expect(statuses).not.toHaveBeenCalled();
      expect(fixture.owner.getReloadStatus()).toBeUndefined();
      expect(servingInstance.replacementPending).toBe(false);
      expect(servingInstance.run(() => "serving previous config")).toBe("serving previous config");
      expect(fixture.registryOwner.registry).toBe(servingRegistry);
      expect(fixture.firstStop).not.toHaveBeenCalled();
      release();
      await waitForPluginRegistryRetirement(fixture.previousRegistry);
      await expect(
        fixture.reload(
          nextConfig,
          ["first"],
          ["plugins.entries.first.enabled", "transcripts.autoStart"],
        ),
      ).resolves.toMatchObject({ runtime: { pluginIds: ["first"] } });
    } finally {
      release();
      await vi.advanceTimersByTimeAsync(60_000);
      await operation.result;
      vi.useRealTimers();
    }
  });
  it("refuses a live borrowed turn before effects and permits its closed context to reload", async () => {
    // #151706: the requesting turn holds the plugin even between its callbacks.
    let allowEffects = true;
    const prepareConfigEffects = vi.fn(() => {
      if (!allowEffects) {
        throw new Error("Self-reload reached config effects");
      }
      return { retire: () => {}, rollback: async () => {} };
    });
    const fixture = await createRecoveryFixture({
      abortOnCandidateStart: false,
      generationOverlap: true,
      prepareConfigEffects,
    });
    const registry = fixture.previousRegistry;
    const instance = fixture.instance();
    const snapshot = createModelRuntimeChoiceOwnerFixture({}, () => true, {
      pluginRegistry: registry,
    });
    const lease = scopePreparedModelRuntimeLease(
      createPreparedModelRuntimeLease(snapshot, {
        pluginRegistry: registry,
        pluginMetadataSnapshot: snapshot.metadataSnapshot,
        remoteCatalog: null,
        inlineProviderModels: [],
        configuredCatalogEntries: [],
      }),
    );
    const runInTurn = lease.run(() => AsyncLocalStorage.snapshot());
    try {
      runInTurn(() => instance.wrap(() => "plugin used by this turn")());
      await fixture.reload();
      const servingRegistry = fixture.registryOwner.registry;
      const servingInstance = getPluginInstance(
        servingRegistry.plugins.find(({ id }) => id === "first")!,
      )!;
      const removedConfig = setPluginEnabledInConfig(fixture.getConfig(), "first", false);
      prepareConfigEffects.mockClear();
      allowEffects = false;
      expect(runInTurn(() => instance.hasActiveCall)).toBe(false);
      await expect(
        runInTurn(() => fixture.reload(removedConfig, ["first"], ["transcripts.autoStart"])),
      ).rejects.toThrow("own active turn");
      expect(prepareConfigEffects).not.toHaveBeenCalled();
      expect(fixture.registryOwner.registry).toBe(servingRegistry);
      expect(servingInstance.run(() => "still serving")).toBe("still serving");

      await lease[Symbol.asyncDispose]();
      await waitForPluginRegistryRetirement(registry);
      allowEffects = true;
      await expect(
        runInTurn(() => fixture.reload(removedConfig, ["first"], ["transcripts.autoStart"])),
      ).resolves.toMatchObject(firstReloaded);
    } finally {
      await lease[Symbol.asyncDispose]();
    }
  });
  it.each([
    ["retained work", "complete"],
    ["retained work", "cancel"],
    ["retained work", "time out"],
    ["retained consumer", "complete"],
    ["retained consumer", "cancel"],
    ["active call", "complete"],
    ["active call", "cancel"],
    ["active call", "time out"],
  ] as const)("explicit drain wait preserves %s beyond 60s and can %s", (kind, outcome) =>
    verifyExplicitDrainWait(createRecoveryFixture, kind, outcome),
  );
  it.each(["before publication", "after publication"] as const)(
    "explicit drain cancellation preserves recovery ownership %s",
    async (boundary) => {
      const controller = new AbortController();
      const cancel = () => controller.abort(new Error("operator cancelled reload"));
      const fixture = await createRecoveryFixture({
        abortOnCandidateStart: false,
        generationOverlap: true,
        waitForDrain: true,
        drainSignal: controller.signal,
        ...(boundary === "before publication"
          ? { candidateStart: cancel }
          : { afterPublish: async () => cancel() }),
      });
      if (boundary === "before publication") {
        await expect(fixture.reload()).rejects.toMatchObject({ details: { committed: false } });
        expect(fixture.firstStart).toHaveBeenCalledOnce();
        expect(fixture.rollbackConfigEffects).toHaveBeenCalledOnce();
      } else {
        await expect(fixture.reload()).resolves.toMatchObject(firstReloaded);
        expect(fixture.firstStart).toHaveBeenCalledOnce();
        expect(fixture.rollbackConfigEffects).not.toHaveBeenCalled();
      }
      const current = getPluginInstance(fixture.registryOwner.registry.plugins[0]!);
      assert(current);
      expect(current.run(() => "serving")).toBe("serving");
      expect(fixture.owner.getReloadStatus()).toBeUndefined();
      expect(fixture.siblingStop).not.toHaveBeenCalled();
    },
  );
  it("admits replacement while overlapping agent work drains on its original generation", () =>
    verifyOverlappingRetainedWork(createRecoveryFixture));
  it.each([
    "own invocation",
    "between invocations",
    "pending cleanup",
    "later replacement target",
  ] as const)("preserves serving resources when retained work cannot finish during %s", (caller) =>
    verifySelfConsumerReload(createRecoveryFixture, caller),
  );
  registerPluginRemovalReloadTests(createRecoveryFixture);
}
