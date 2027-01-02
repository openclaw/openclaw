import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, withinTest } from "../../test/helpers/promise.js";
import { createModelRuntimeChoiceOwnerFixture } from "../agents/model-runtime-choice.test-support.js";
import {
  captureAgentPluginRuntimeRefresh,
  createAgentPluginRuntimeRefresh,
} from "../agents/plugin-runtime-refresh.js";
import { scopePreparedModelRuntimeLease } from "../agents/prepared-model-runtime-generation-scope.js";
import { createPreparedModelRuntimeLease } from "../agents/prepared-model-runtime.plugin-lifetime.js";
import { retainRuntimePluginWork } from "../agents/runtime-plugin-work.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { PluginRuntimeApplicationError } from "../plugins/lifecycle.js";
import { getPluginInstance } from "../plugins/plugin-instance-scope.js";
import type { PluginInstanceConsumer } from "../plugins/plugin-instance.types.js";
import { waitForPluginRegistryRetirement } from "../plugins/runtime.js";
import { createDeferredCore } from "../shared/deferred.js";
import { reportConfigReloadFailure } from "./config-reload-candidates.js";
import {
  PluginAdmittedWorkDeferredError,
  PluginAdmittedWorkTimeoutError,
  PluginSelfTurnReloadDeferredError,
  pluginRetryTimeouts,
} from "./server-plugin-reload-cleanup.js";
import {
  reloadFailure,
  firstReloaded,
  heldWork,
  observeSettlement,
  rejectWith,
} from "./server-plugin-reload.fixture-tools.test-support.js";
import {
  expectSiblingUnchanged,
  invokeReloadMethod,
  observeRetainedWork,
  type RecoveryFixtureFactory,
} from "./server-plugin-reload.recovery.test-support.js";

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

export async function verifySerializedSuccessorJoinsOverlappingPredecessor(
  createRecoveryFixture: RecoveryFixtureFactory,
  signal: AbortSignal,
) {
  const events: string[] = [];
  const disposed: number[] = [];
  let registrations = 0;
  const options: NonNullable<Parameters<RecoveryFixtureFactory>[0]> = {
    generationOverlap: true,
    abortOnCandidateStart: false,
    registerFirst(api) {
      const generation = ++registrations;
      if (generation === 3 && !disposed.includes(1)) {
        throw new Error("Exclusive successor registered before the oldest predecessor retired");
      }
      events.push(`register:${generation}`);
      assert(api.lifecycle.onDispose);
      api.lifecycle.onDispose(() => {
        disposed.push(generation);
        events.push(`dispose:${generation}`);
      });
    },
  };
  const fixture = await createRecoveryFixture(options);
  const oldest = fixture.instance();
  const admitted = oldest.retainConsumer();
  const waiting = heldWork();
  const setReloadStatus = fixture.owner.setReloadStatus;
  const observation = vi.spyOn(fixture.owner, "setReloadStatus").mockImplementation((status) => {
    setReloadStatus(status);
    if (
      status?.phase === "reloading" &&
      status.deadlineAtMs !== undefined &&
      status.reason?.includes("predecessor")
    ) {
      waiting.enter();
    }
  });
  let reloading: Promise<unknown> | undefined;
  try {
    reloading = fixture.reload();
    await expect(withinTest(reloading, signal)).resolves.toMatchObject(firstReloaded);
    const middle = fixture.registryOwner.registry;
    expect(events).toEqual(["register:1", "register:2"]);
    options.generationOverlap = false;
    reloading = fixture.reload();
    await withinTest(
      awaitGateBeforeSettlement(
        waiting.entered,
        reloading,
        "Serialized replacement completed before its oldest predecessor was released",
      ),
      signal,
    );
    expect(registrations).toBe(2);
    expect(fixture.registryOwner.registry).toBe(middle);
    expect(admitted.run(() => "oldest still admitted")).toBe("oldest still admitted");
    expect(fixture.candidateStop).not.toHaveBeenCalled();
    admitted.release();
    await expect(withinTest(reloading, signal)).resolves.toMatchObject(firstReloaded);
    expect(events).toEqual(["register:1", "register:2", "dispose:1", "dispose:2", "register:3"]);
    expect(fixture.registryOwner.registry).not.toBe(middle);
    expect(fixture.registryOwner.registry.plugins.find(({ id }) => id === "first")).toMatchObject({
      generationOverlap: false,
    });
    expectSiblingUnchanged(fixture);
  } finally {
    admitted.release();
    observation.mockRestore();
    await reloading?.catch(() => {});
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

  await fixture.reload(resourceConfig("new"), ["first"], ["plugins.entries.first.config.mode"]);

  expect(await readResource(fixture)).toEqual({ mode: "new" });
  expect(events).toEqual(["register:old", "stop:old", "register:new"]);
  expect(fixture.registryOwner.registry.plugins.find((record) => record.id === "sibling")).toBe(
    sibling,
  );
  expectSiblingUnchanged(fixture);
}

export async function verifyCandidateResourceCleanup(createFixture: RecoveryFixtureFactory) {
  const resources: Array<{ closed: boolean; flushed: boolean }> = [];
  const fixture = await createFixture({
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
    { closed: true, flushed: true },
    { closed: true, flushed: true },
    { closed: false, flushed: false },
  ]);
  expect(fixture.firstStart).toHaveBeenCalledTimes(2);
  expectSiblingUnchanged(fixture);
}

async function verifySelfConsumerReload(
  createFixture: RecoveryFixtureFactory,
  caller:
    | "own invocation"
    | "between invocations"
    | "pending cleanup"
    | "final checkpoint"
    | "later replacement target",
) {
  const prepareConfigEffects = vi.fn(() => ({ retire: () => {}, rollback: async () => {} }));
  let checkpoints = 0;
  let consumer: PluginInstanceConsumer | undefined;
  const fixture = await createFixture({
    abortOnCandidateStart: false,
    prepareConfigEffects,
    checkpoint: async () => {
      if (++checkpoints <= 3) {
        expect(fixture.owner.getReloadStatus()).toBeUndefined();
      }
      if (checkpoints === 3 && caller === "final checkpoint") {
        assert(instance);
        consumer = instance.retainConsumer();
      }
    },
  });
  const pluginIds = caller === "later replacement target" ? ["first", "sibling"] : ["first"];
  const instance = fixture.instance(pluginIds.at(-1));
  const observation = observeRetainedWork(instance);
  if (caller !== "final checkpoint") {
    consumer = instance.retainConsumer();
  }
  const cleanup = createDeferredCore();
  const closing = caller === "pending cleanup" ? consumer?.close(() => cleanup.promise) : undefined;
  vi.useFakeTimers();
  try {
    const reloading = (
      caller === "own invocation" && consumer
        ? consumer.run(() => fixture.reload())
        : fixture.reload(undefined, pluginIds)
    ).catch((error: unknown) => error);
    await Promise.race([observation.entered, reloading]);
    await vi.advanceTimersByTimeAsync(70_000);
    expect(await reloading).toMatchObject(
      reloadFailure(caller === "own invocation" ? "prepare" : "drain"),
    );
    expect(prepareConfigEffects).toHaveBeenCalledTimes(caller === "own invocation" ? 0 : 1);
    expectServing(fixture, instance);
    cleanup.resolve();
    await closing;
    assert(consumer);
    consumer.release();
    for (const previous of fixture.previousRegistry.plugins) {
      getPluginInstance(previous)?.retainWork()();
    }
    await expect(fixture.reload(undefined, pluginIds)).resolves.toMatchObject({
      runtime: { pluginIds },
    });
  } finally {
    observation.restore();
    cleanup.resolve();
    await closing;
    consumer?.release();
    vi.useRealTimers();
  }
}

function createFixtureLease({
  previousRegistry: pluginRegistry,
}: Awaited<ReturnType<RecoveryFixtureFactory>>) {
  const snapshot = createModelRuntimeChoiceOwnerFixture({}, () => true, { pluginRegistry });
  return scopePreparedModelRuntimeLease(
    createPreparedModelRuntimeLease(snapshot, {
      pluginRegistry,
      pluginMetadataSnapshot: snapshot.metadataSnapshot,
      remoteCatalog: null,
      inlineProviderModels: [],
      configuredCatalogEntries: [],
    }),
  );
}

async function verifyOverlappingRetainedWork(createRecoveryFixture: RecoveryFixtureFactory) {
  const reserved = createDeferredCore();
  let registrations = 0;
  const disposed: number[] = [];
  const fixture = await createRecoveryFixture({
    abortOnCandidateStart: false,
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
  const entered = createDeferredCore();
  const wait = instance.waitForIdle.bind(instance);
  const observation = vi.spyOn(instance, "waitForIdle").mockImplementation((signal) => {
    const pending = wait(signal);
    entered.resolve();
    return pending;
  });
  const first = retainRuntimePluginWork([old]);
  const second = retainRuntimePluginWork([old]);
  const reloading = fixture.reload();
  void reloading.catch(() => {});
  try {
    await Promise.race([reserved.promise, reloading]);
    expect(fixture.firstStop).not.toHaveBeenCalled();
    first();
    expect(instance.run(() => "old run finishes")).toBe("old run finishes");
    second();
    await Promise.race([entered.promise, reloading]);
    expect(disposed).toEqual([]);
    consumer.release();
    const receipt = await reloading;
    expect(receipt.runtime.pluginIds).toEqual(["first"]);
    expect(
      receipt.runtime.warnings?.filter((warning) => warning.includes("retained work")),
    ).toEqual([expect.stringMatching(/waited for.*retained work.*finish/)]);
    expect(disposed).toEqual([1]);
    expect(fixture.registryOwner.registry).not.toBe(old);
    retainRuntimePluginWork([fixture.registryOwner.registry])();
    expect(registrations).toBe(2);
  } finally {
    first();
    second();
    consumer.release();
    observation.mockRestore();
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
  const observation = observeRetainedWork(instance);
  vi.useFakeTimers();
  const operation = observeSettlement(fixture.reload());
  const reloading = operation.result;
  try {
    await Promise.race([observation.entered, reloading]);
    expect(fixture.owner.getReloadStatus()).toMatchObject({
      deadlineAtMs: Date.now() + 600_000,
      reason: expect.stringContaining("600s drain budget"),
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
      expectServing(fixture, instance);
      expect(instance.disposing).toBe(false);
      instance.retainWork()();
      expect(fixture.rollbackConfigEffects).toHaveBeenCalledOnce();
    } else {
      release();
      await call;
      expect(await reloading).toMatchObject(firstReloaded);
      expect(fixture.registryOwner.registry).not.toBe(fixture.previousRegistry);
      expect(instance.disposing).toBe(true);
    }
    expect(fixture.owner.getReloadStatus()).toBeUndefined();
    expectSiblingUnchanged(fixture);
  } finally {
    release();
    released.resolve();
    await call;
    await reloading;
    observation.restore();
    vi.useRealTimers();
  }
}

export function registerPluginRetainedWorkReloadTests(
  createRecoveryFixture: RecoveryFixtureFactory,
) {
  it("defers automatic config replacement before fencing ready traffic while plugin work is busy", async () => {
    const prepareConfigEffects = vi.fn(() => ({ retire() {}, rollback: async () => {} }));
    const fixture = await createRecoveryFixture({
      automatic: true,
      abortOnCandidateStart: false,
      prepareConfigEffects,
    });
    const instance = fixture.instance();
    const release = instance.retainWork();
    const statuses = vi.spyOn(fixture.owner, "setReloadStatus");
    const nextConfig: OpenClawConfig = {
      plugins: { allow: ["first", "sibling"], entries: { first: { config: { mode: "new" } } } },
    };
    vi.useFakeTimers();
    const operation = observeSettlement(
      fixture.reload(nextConfig, ["first"], ["plugins.entries.first.config.mode"]),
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
      expect(instance.replacementPending).toBe(false);
      expect(instance.run(() => "serving previous config")).toBe("serving previous config");
      expect(fixture.firstStop).not.toHaveBeenCalled();
      release();
      await expect(
        fixture.reload(nextConfig, ["first"], ["plugins.entries.first.config.mode"]),
      ).resolves.toMatchObject({ runtime: { pluginIds: ["first"] } });
    } finally {
      release();
      await vi.advanceTimersByTimeAsync(60_000);
      await operation.result;
      vi.useRealTimers();
    }
  });
  it.each([
    { work: "turn", turnHandover: true, drainSettled: true, drains: true },
    { work: "turn", turnHandover: true, drainSettled: false, drains: false },
    { work: "turn", turnHandover: false, drainSettled: true, drains: false },
    { work: "turn call", turnHandover: true, drainSettled: true, drains: true },
    { work: "call", turnHandover: true, drainSettled: true, drains: false },
    { work: "consumer", turnHandover: true, drainSettled: true, drains: false },
    {
      work: "Side chat or compaction lease",
      turnHandover: true,
      drainSettled: true,
      drains: false,
    },
    { work: "Side chat or compaction call", turnHandover: true, drainSettled: true, drains: false },
    { work: "other work", turnHandover: true, drainSettled: true, drains: false },
  ])(
    "automatic reload with a held $work, turnHandover=$turnHandover, drainSettled=$drainSettled drains: $drains",
    async ({ work, turnHandover, drainSettled, drains }) => {
      const holdNewRuns = vi.fn(() => ({ retire: () => {}, rollback: async () => {} }));
      const fixture = await createRecoveryFixture({
        automatic: true,
        drainSettled,
        turnHandover,
        abortOnCandidateStart: false,
        prepareConfigEffects: holdNewRuns,
      });
      const instance = fixture.instance();
      const call = createDeferredCore();
      const refresh = createAgentPluginRuntimeRefresh();
      const lease = createFixtureLease(fixture);
      if (work.startsWith("turn")) {
        lease.run(() =>
          refresh.run(() => captureAgentPluginRuntimeRefresh().bindConsumer(() => true)),
        );
      }
      if (work === "turn" || work === "Side chat or compaction lease") {
        lease.run(() => instance.run(() => {}));
      }
      const releaseOther = work === "other work" ? instance.retainWork() : undefined;
      const consumer = work === "consumer" ? instance.retainConsumer() : undefined;
      const runCall = () => instance.run(() => call.promise);
      const activeCall =
        work === "call"
          ? runCall()
          : work === "turn call" || work === "Side chat or compaction call"
            ? lease.run(runCall)
            : undefined;
      const release = () => {
        call.resolve();
        void lease[Symbol.asyncDispose]();
        releaseOther?.();
        consumer?.release();
      };
      const observation = observeRetainedWork(instance);
      const operation = observeSettlement(
        fixture.reload(undefined, ["first"], ["plugins.entries.first"]),
      );
      try {
        await Promise.race([observation.entered, operation.result]);
        expect(instance.replacementPending).toBe(drains);
        if (!drains) {
          expect(await operation.result).toMatchObject({
            details: { committed: false },
            cause: { message: expect.stringContaining("waiting for retained work") },
          });
          expect(holdNewRuns).not.toHaveBeenCalled();
          const newRun = createFixtureLease(fixture);
          expect(newRun.run(() => instance.run(() => "admitted"))).toBe("admitted");
          await newRun[Symbol.asyncDispose]();
          return;
        }
        release();
        await operation.result;
        expect(fixture.registryOwner.registry).not.toBe(fixture.previousRegistry);
      } finally {
        release();
        await activeCall;
        await operation.result;
        observation.restore();
      }
    },
  );
  it("keeps the old version until a Side chat under a live turn's lease is done", async () => {
    const fixture = await createRecoveryFixture({
      automatic: true,
      drainSettled: true,
      turnHandover: true,
      abortOnCandidateStart: false,
    });
    const instance = fixture.instance();
    const reload = () => fixture.reload(undefined, ["first"], ["plugins.entries.first"]);
    const chat = createFixtureLease(fixture);
    chat.run(() =>
      createAgentPluginRuntimeRefresh().run(() =>
        captureAgentPluginRuntimeRefresh().bindConsumer(() => true),
      ),
    );
    chat.run(() => instance.run(() => {}));
    const sideChat = chat.run(() => createFixtureLease(fixture));
    const callFromSideChat = () => sideChat.run(() => instance.run(() => "old version"));
    try {
      expect(callFromSideChat()).toBe("old version");
      await observeSettlement(reload()).result;
      expect(fixture.registryOwner.registry).toBe(fixture.previousRegistry);
      expect(callFromSideChat()).toBe("old version");
      await sideChat[Symbol.asyncDispose]();
      await reload();
      expect(fixture.registryOwner.registry).not.toBe(fixture.previousRegistry);
    } finally {
      await sideChat[Symbol.asyncDispose]();
      await chat[Symbol.asyncDispose]();
    }
  });
  it("refuses a live borrowed turn before effects and permits its closed context to reload", async () => {
    let allowEffects = false;
    const prepareConfigEffects = vi.fn(() => {
      if (!allowEffects) {
        throw new Error("Self-reload reached config effects");
      }
      return { retire: () => {}, rollback: async () => {} };
    });
    const fixture = await createRecoveryFixture({
      abortOnCandidateStart: false,
      prepareConfigEffects,
    });
    const instance = fixture.instance();
    const lease = createFixtureLease(fixture);
    const runInTurn = lease.run(() => AsyncLocalStorage.snapshot());
    const retryScope = new AbortController();
    const onIdle = vi.fn();
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    try {
      const activeCallError = await instance
        .run(() => fixture.reload())
        .catch((error: unknown) => error);
      expect(activeCallError).toBeInstanceOf(PluginRuntimeApplicationError);
      assert(activeCallError instanceof PluginRuntimeApplicationError);
      expect(activeCallError.message).toContain("own active call");
      expect(activeCallError.details.committed).toBe(false);
      expect(activeCallError.retryAfterDrain).toBe(false);
      expect(activeCallError.cause).not.toBeInstanceOf(PluginAdmittedWorkDeferredError);

      runInTurn(() => instance.wrap(() => "plugin used by this turn")());
      expect(runInTurn(() => instance.hasActiveCall)).toBe(false);
      const refusal = await runInTurn(() => fixture.reload()).catch((error: unknown) => error);
      expect(refusal).toBeInstanceOf(PluginRuntimeApplicationError);
      assert(refusal instanceof PluginRuntimeApplicationError);
      expect(refusal.message).toContain("own active turn");
      expect(refusal.details.committed).toBe(false);
      expect(refusal.retryAfterDrain).toBe(true);
      expect(refusal.cause).toBeInstanceOf(PluginSelfTurnReloadDeferredError);
      expect(refusal.cause).toBeInstanceOf(PluginAdmittedWorkDeferredError);
      expect(refusal.cause).not.toBeInstanceOf(PluginAdmittedWorkTimeoutError);
      assert(refusal.cause instanceof PluginAdmittedWorkDeferredError);
      expect(refusal.cause.instances).toEqual([instance]);
      expect(prepareConfigEffects).not.toHaveBeenCalled();
      expectServing(fixture, instance);

      const retry = reportConfigReloadFailure({
        error: refusal,
        candidate: null,
        retry: undefined,
        signal: retryScope.signal,
        onIdle,
        log,
      });
      expect(retry).toBeDefined();
      expect(pluginRetryTimeouts.get(instance)).toBeUndefined();
      await Promise.resolve();
      expect(onIdle).not.toHaveBeenCalled();

      await lease[Symbol.asyncDispose]();
      await vi.waitFor(() => expect(onIdle).toHaveBeenCalledTimes(1));
      expect(pluginRetryTimeouts.get(instance)).toBeUndefined();

      allowEffects = true;
      await expect(runInTurn(() => fixture.reload())).resolves.toMatchObject(firstReloaded);
    } finally {
      retryScope.abort();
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
        waitForDrain: true,
        drainSignal: controller.signal,
        ...(boundary === "before publication"
          ? { candidateStart: cancel }
          : { afterPublish: async () => cancel() }),
      });
      if (boundary === "before publication") {
        await expect(fixture.reload()).rejects.toMatchObject({ details: { committed: false } });
        expect(fixture.firstStart).toHaveBeenCalledTimes(2);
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
    "final checkpoint",
    "later replacement target",
  ] as const)("preserves serving resources when retained work cannot finish during %s", (caller) =>
    verifySelfConsumerReload(createRecoveryFixture, caller),
  );
}
