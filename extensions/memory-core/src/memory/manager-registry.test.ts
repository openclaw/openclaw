import path from "node:path";
import { withinTest } from "openclaw/plugin-sdk/test-fixtures";
import { describe, expect, it, vi } from "vitest";
import { createMemoryRuntime } from "../runtime-provider.js";
import { runInMemoryTestBackgroundContext } from "./background-context.test-support.js";
import { createManagerIndexFixture } from "./manager-index.test-support.js";
import {
  closeAllMemoryIndexManagers,
  closeMemoryIndexManagersForAgent,
} from "./manager-runtime.js";
import { MemoryManagerRegistry } from "./manager-registry.js";
import { MemoryIndexManager as RuntimeMemoryIndexManager } from "./manager.js";

const { closeAllMemorySearchManagers, getMemorySearchManager } = await import("./index.js");

describe("memory index", () => {
  const fixture = createManagerIndexFixture({
    getMemorySearchManager,
    closeAllMemorySearchManagers,
  });
  const { provider: providerFixture } = fixture;
  const { createConfig: createCfg, getFreshManager, requireManager, trackManager } = fixture;

  const request = (
    cfg: ReturnType<typeof createCfg>,
    options: Partial<Parameters<typeof getMemorySearchManager>[0]> = {},
  ) =>
    getMemorySearchManager({
      runInBackgroundContext: runInMemoryTestBackgroundContext,
      cfg,
      agentId: "main",
      ...options,
    });
  const acquire = async (
    cfg: ReturnType<typeof createCfg>,
    options: Partial<Parameters<typeof getMemorySearchManager>[0]> = {},
  ) => {
    const manager = requireManager(await request(cfg, options));
    trackManager(manager);
    return manager;
  };
  const initialized = async (cfg: ReturnType<typeof createCfg>) => {
    const manager = await acquire(cfg);
    await manager.probeEmbeddingAvailability();
    return manager;
  };
  function holdProviderClose() {
    const gate = Promise.withResolvers<void>();
    providerFixture.providerCloseGate = gate.promise;
    return () => {
      gate.resolve();
      providerFixture.providerCloseGate = null;
    };
  }

  it("waits for scoped manager close before initializing a replacement", async () => {
    const releaseProviderClose = holdProviderClose();
    const cfg = createCfg({});
    const first = await initialized(cfg);
    const closePromise = closeMemoryIndexManagersForAgent({ agentId: "main" });
    const callsBeforeReplacement = providerFixture.providerCalls.length;
    const secondPromise = acquire(cfg);
    const concurrentSecondPromise = acquire(cfg);
    const secondProbe = secondPromise.then(async (manager) => {
      await manager.probeEmbeddingAvailability();
    });
    const secondSettled = vi.fn();
    void secondPromise.then(secondSettled, secondSettled);
    try {
      await vi.waitFor(() => {
        expect(providerFixture.providerCloseCalls).toBe(1);
      });
      await Promise.resolve();
      expect(secondSettled).not.toHaveBeenCalled();
      expect(providerFixture.providerCalls).toHaveLength(callsBeforeReplacement);
    } finally {
      releaseProviderClose();
    }
    await closePromise;
    const second = await secondPromise;
    const concurrentSecond = await concurrentSecondPromise;
    await secondProbe;
    expect(second === first).toBe(false);
    expect(concurrentSecond).toBe(second);

    const third = await acquire(cfg);
    expect(third).toBe(second);
  });

  it("does not reuse a cached manager after direct close starts", async () => {
    const releaseProviderClose = holdProviderClose();
    const cfg = createCfg({});
    const first = await initialized(cfg);

    const closePromise = first.close();
    const replacementPromise = acquire(cfg);
    const replacementSettled = vi.fn();
    void replacementPromise.then(replacementSettled, replacementSettled);
    try {
      await vi.waitFor(() => expect(providerFixture.providerCloseCalls).toBe(1));
      await Promise.resolve();
      expect(replacementSettled).not.toHaveBeenCalled();
    } finally {
      releaseProviderClose();
    }

    await closePromise;
    const replacement = await replacementPromise;
    expect(replacement === first).toBe(false);
  });

  it("serializes concurrent acquisitions with different cache identities", async () => {
    const firstCfg = createCfg({ model: "first-model" });
    const first = await initialized(firstCfg);
    const releaseProviderClose = holdProviderClose();

    const secondPromise = acquire(createCfg({ model: "second-model" }));
    await vi.waitFor(() => expect(providerFixture.providerCloseCalls).toBe(1));
    const thirdPromise = acquire(createCfg({ model: "third-model" }));
    try {
      await Promise.resolve();
      expect(providerFixture.providerCalls).toHaveLength(1);
    } finally {
      releaseProviderClose();
    }

    const [second, third] = await Promise.all([secondPromise, thirdPromise]);
    expect(second === first).toBe(false);
    expect(third === second).toBe(false);
    expect((second as unknown as { closed: boolean }).closed).toBe(true);
    expect((third as unknown as { closed: boolean }).closed).toBe(false);
  });

  it("separates cached query configuration without re-embedding unchanged documents", async () => {
    const cfg = createCfg({ minScore: 0 });
    const first = await acquire(cfg);
    await first.sync({ reason: "test" });
    await first.search("alpha");
    const batchCalls = providerFixture.embedBatchCalls;
    const changed = {
      ...cfg,
      memory: {
        ...cfg.memory,
        search: { ...cfg.memory?.search, queryInstruction: "search_query: " },
      },
    };
    const second = await acquire(changed);
    expect(second).not.toBe(first);
    expect(await second.search("alpha")).not.toEqual([]);
    await (second as unknown as { awaitManagerIdle(): Promise<void> }).awaitManagerIdle();
    expect(providerFixture.embeddedQueryTexts).toContain("search_query: alpha");
    expect(providerFixture.embedBatchCalls).toBe(batchCalls);
    expect(await acquire(changed)).toBe(second);
  });

  it("canonicalizes agent ids before builtin manager acquisition", async () => {
    const cfg = createCfg({ model: "canonical-model" });
    const first = await RuntimeMemoryIndexManager.get({
      runInBackgroundContext: runInMemoryTestBackgroundContext,
      cfg,
      agentId: "Main-Agent",
    });
    const second = await RuntimeMemoryIndexManager.get({
      runInBackgroundContext: runInMemoryTestBackgroundContext,
      cfg,
      agentId: "main-agent",
    });
    if (!first || !second) {
      throw new Error("Expected canonical memory index managers");
    }
    trackManager(first);
    trackManager(second);
    expect(second).toBe(first);
  });

  it("retires the prior builtin manager when an agent workspace changes", async () => {
    const firstCfg = createCfg({ model: "workspace-model" });
    const secondCfg = createCfg({ model: "workspace-model" });
    if (!firstCfg.agents?.defaults || !secondCfg.agents?.defaults) {
      throw new Error("Expected agent defaults");
    }
    firstCfg.agents.defaults.workspace = path.join(fixture.paths.root, "workspace-a");
    secondCfg.agents.defaults.workspace = path.join(fixture.paths.root, "workspace-b");

    const first = await RuntimeMemoryIndexManager.get({
      runInBackgroundContext: runInMemoryTestBackgroundContext,
      cfg: firstCfg,
      agentId: "main",
    });
    const second = await RuntimeMemoryIndexManager.get({
      runInBackgroundContext: runInMemoryTestBackgroundContext,
      cfg: secondCfg,
      agentId: "main",
    });
    if (!first || !second) {
      throw new Error("Expected workspace memory index managers");
    }
    trackManager(first);
    trackManager(second);
    expect(second === first).toBe(false);
    expect((first as unknown as { closed: boolean }).closed).toBe(true);
  });

  it("does not block another agent while one scope retires its manager", async ({ signal }) => {
    const firstCfg = createCfg({ model: "first-model" });
    await initialized(firstCfg);
    const releaseProviderClose = holdProviderClose();

    const replacementPromise = request(createCfg({ model: "second-model" }));
    await vi.waitFor(() => expect(providerFixture.providerCloseCalls).toBe(1));
    const otherAgentPromise = request(createCfg({ model: "other-model" }), { agentId: "other" });
    try {
      const otherAgent = requireManager(await withinTest(otherAgentPromise, signal));
      trackManager(otherAgent);
      expect((otherAgent as unknown as { closed: boolean }).closed).toBe(false);
    } finally {
      releaseProviderClose();
    }

    const replacement = requireManager(await replacementPromise);
    trackManager(replacement);
  });

  it("global teardown waits for an admitted builtin manager replacement", async () => {
    const first = await RuntimeMemoryIndexManager.get({
      runInBackgroundContext: runInMemoryTestBackgroundContext,
      cfg: createCfg({ model: "first-model" }),
      agentId: "main",
    });
    if (!first) {
      throw new Error("Expected first memory index manager");
    }
    trackManager(first);
    await first.probeEmbeddingAvailability();
    const releaseProviderClose = holdProviderClose();

    const replacementPromise = RuntimeMemoryIndexManager.get({
      runInBackgroundContext: runInMemoryTestBackgroundContext,
      cfg: createCfg({ model: "second-model" }),
      agentId: "main",
    });
    await vi.waitFor(() => expect(providerFixture.providerCloseCalls).toBe(1));
    const globalClosePromise = closeAllMemoryIndexManagers();
    const globalCloseSettled = vi.fn();
    void globalClosePromise.then(globalCloseSettled, globalCloseSettled);
    try {
      await Promise.resolve();
      expect(globalCloseSettled).not.toHaveBeenCalled();
    } finally {
      releaseProviderClose();
    }

    const replacement = await replacementPromise;
    await globalClosePromise;
    if (!replacement) {
      throw new Error("Expected replacement memory index manager");
    }
    trackManager(replacement);
    expect((replacement as unknown as { closed: boolean }).closed).toBe(true);
  });

  it("stops new work on every agent while a provider holds up global teardown", async () => {
    const cfg = createCfg({});
    await initialized(cfg);
    const other = await acquire(cfg, { agentId: "other" });
    const releaseProviderClose = holdProviderClose();

    const globalClose = closeAllMemoryIndexManagers();
    try {
      await vi.waitFor(() => expect(providerFixture.providerCloseCalls).toBe(1));
      await expect(other.probeVectorAvailability()).rejects.toThrow(
        "Memory index manager is closed",
      );
      await expect(
        RuntimeMemoryIndexManager.get({
          runInBackgroundContext: runInMemoryTestBackgroundContext,
          cfg,
          agentId: "main",
          purpose: "maintenance",
        }),
      ).resolves.toBeNull();
    } finally {
      releaseProviderClose();
      await globalClose;
    }
  });

  it("retains failed reload retirement through healthy acquisition and final close", async () => {
    const cfg = createCfg({});
    const first = await initialized(cfg);
    providerFixture.providerCloseFailuresRemaining = 1;
    const retirement = createMemoryRuntime({
      runInBackgroundContext: runInMemoryTestBackgroundContext,
    }).prepareReload({ retireRuntime: true, retiringEmbeddingProviders: [] });
    try {
      await expect(retirement.drain()).resolves.toEqual({
        errors: [expect.objectContaining({ message: "provider close failed" })],
      });
      expect(providerFixture.providerCloseCalls).toBe(1);
    } finally {
      retirement.resume();
    }

    const replacement = await acquire(cfg);
    expect(replacement).not.toBe(first);
    expect(providerFixture.providerCloseCalls).toBe(1);
    await replacement.probeEmbeddingAvailability();
    expect(await acquire(cfg)).toBe(replacement);

    await closeAllMemoryIndexManagers();
    expect(providerFixture.providerCloseCalls).toBe(3);
    await closeAllMemoryIndexManagers();
    expect(providerFixture.providerCloseCalls).toBe(3);
  });

  it("retains a failed scoped close owner until provider retirement succeeds", async () => {
    const cfg = createCfg({});
    const first = await initialized(cfg);
    providerFixture.providerCloseFailuresRemaining = 1;

    await expect(closeMemoryIndexManagersForAgent({ agentId: "main" })).rejects.toThrow(
      "provider close failed",
    );
    expect(providerFixture.providerCloseCalls).toBe(1);

    const releaseProviderClose = holdProviderClose();
    const callsBeforeReplacement = providerFixture.providerCalls.length;
    const replacementPromise = acquire(cfg);
    try {
      await vi.waitFor(() => expect(providerFixture.providerCloseCalls).toBe(2));
      expect(providerFixture.providerCalls).toHaveLength(callsBeforeReplacement);
    } finally {
      releaseProviderClose();
    }

    const replacement = await replacementPromise;
    trackManager(replacement);
    expect(replacement === first).toBe(false);
  });

  it("reports failed global cleanup until an explicit close succeeds", async () => {
    const cfg = createCfg({});
    const first = await initialized(cfg);
    providerFixture.providerCloseFailuresRemaining = 1;
    providerFixture.providerCloseFailure = undefined;

    let globalCloseRejected = false;
    await closeAllMemorySearchManagers().then(
      () => {},
      () => {
        globalCloseRejected = true;
      },
    );
    expect(globalCloseRejected).toBe(true);
    expect(providerFixture.providerCloseCalls).toBe(1);

    const unavailable = await request(cfg);
    expect(unavailable.manager).toBeNull();
    expect(unavailable.error).toContain("Embedding provider retirement failed");

    const releaseProviderClose = holdProviderClose();
    const callsBeforeReplacement = providerFixture.providerCalls.length;
    const retryGlobalClose = closeAllMemorySearchManagers();
    const replacementPromise = acquire(cfg);
    try {
      await vi.waitFor(() => expect(providerFixture.providerCloseCalls).toBe(2));
      expect(providerFixture.providerCalls).toHaveLength(callsBeforeReplacement);
    } finally {
      releaseProviderClose();
    }

    const replacement = await replacementPromise;
    await retryGlobalClose;
    expect(replacement === first).toBe(false);
    expect((replacement as unknown as { closed: boolean }).closed).toBe(false);
  });

  it("does not reuse memory index managers across local-service hosts", async () => {
    const cfg = createCfg({});
    const firstAcquire = vi.fn(async () => undefined);
    const secondAcquire = vi.fn(async () => undefined);
    const first = await acquire(cfg, { acquireLocalService: firstAcquire });

    const second = await acquire(cfg, { acquireLocalService: secondAcquire });
    const secondAgain = await acquire(cfg, { acquireLocalService: secondAcquire });

    expect(Object.is(second, first)).toBe(false);
    expect(Object.is(secondAgain, second)).toBe(true);
  });

  it("retains failed embedding provider close for the next explicit close", async () => {
    providerFixture.providerCloseFailuresRemaining = 1;
    const cfg = createCfg({});
    const manager = await getFreshManager(cfg);

    await manager.probeEmbeddingAvailability();
    await expect(manager.close()).rejects.toThrow("provider close failed");
    expect(providerFixture.providerCloseCalls).toBe(1);
    await manager.close();

    expect(providerFixture.providerCloseCalls).toBe(2);
  });
});

describe("memory manager replacement watcher deadline", () => {
  type FakeManager = {
    watcherStartupPending: boolean;
    watcherStartupSettled: Promise<void>;
    markStartupSettled: () => void;
    close: () => Promise<void>;
  };
  const fakeManager = (close: () => Promise<void> = async () => {}): FakeManager => {
    const settled = Promise.withResolvers<void>();
    return {
      watcherStartupPending: false,
      watcherStartupSettled: settled.promise,
      markStartupSettled: () => settled.resolve(),
      close,
    };
  };
  const acquireFake = (
    registry: MemoryManagerRegistry<FakeManager>,
    key: string,
    create: () => Promise<FakeManager>,
    prepare = vi.fn(),
    signal?: AbortSignal,
  ) =>
    registry.acquire(
      { agentId: "main", purpose: "default" },
      {
        acquireTimeoutMs: 1_000,
        acquireSignal: signal,
        acquireTimeoutError: () =>
          Object.assign(new Error("watcher not ready"), { code: "MEMORY_WATCHER_NOT_READY" }),
        prepare: () => {
          prepare();
          return { key, create, reuse: () => true };
        },
      },
    );

  it("lets a queued search share a healthy replacement watcher tracked after its deadline", async () => {
    vi.useFakeTimers();
    try {
      const registry = new MemoryManagerRegistry<FakeManager>();
      const closeGate = Promise.withResolvers<void>();
      const old = fakeManager(() => closeGate.promise);
      await acquireFake(registry, "main:old:default", async () => old);

      const successor = fakeManager();
      const settledThen = vi.spyOn(successor.watcherStartupSettled, "then");
      const readyGate = Promise.withResolvers<void>();
      const first = acquireFake(registry, "main:new:default", async () => {
        successor.watcherStartupPending = true;
        registry.track(successor, "main:new:default");
        await readyGate.promise;
        successor.watcherStartupPending = false;
        successor.markStartupSettled();
        return successor;
      });
      const second = acquireFake(registry, "main:new:default", async () => fakeManager());
      const third = acquireFake(registry, "main:new:default", async () => fakeManager());
      const secondSettled = vi.fn();
      void second.then(secondSettled, secondSettled);

      await vi.advanceTimersByTimeAsync(1_100);
      closeGate.resolve();
      await vi.advanceTimersByTimeAsync(200);
      expect(secondSettled).not.toHaveBeenCalled();
      readyGate.resolve();
      await expect(first).resolves.toBe(successor);
      await expect(second).resolves.toBe(successor);
      await expect(third).resolves.toBe(successor);
      expect(settledThen).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects a queued search only after a late-tracked stalled watcher exceeds its budget", async () => {
    vi.useFakeTimers();
    try {
      const registry = new MemoryManagerRegistry<FakeManager>();
      const openingGate = Promise.withResolvers<void>();
      const readyGate = Promise.withResolvers<void>();
      const successorClose = vi.fn(async () => {});
      const successor = fakeManager(successorClose);
      const first = acquireFake(registry, "main:new:default", async () => {
        await openingGate.promise;
        successor.watcherStartupPending = true;
        registry.track(successor, "main:new:default");
        await readyGate.promise;
        successor.watcherStartupPending = false;
        successor.markStartupSettled();
        return successor;
      });
      const secondPrepare = vi.fn();
      const second = acquireFake(
        registry,
        "main:other:default",
        async () => fakeManager(),
        secondPrepare,
      );
      const secondSettled = vi.fn();
      void second.then(secondSettled, secondSettled);

      await vi.advanceTimersByTimeAsync(1_500);
      openingGate.resolve();
      await vi.advanceTimersByTimeAsync(999);
      expect(secondSettled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(100);
      await expect(second).rejects.toMatchObject({ code: "MEMORY_WATCHER_NOT_READY" });
      expect(secondPrepare).not.toHaveBeenCalled();
      const retries = [0, 1, 2].map(() =>
        acquireFake(registry, "main:other:default", async () => fakeManager(), secondPrepare),
      );
      const retryAssertions = retries.map((retry) =>
        expect(retry).rejects.toMatchObject({ code: "MEMORY_WATCHER_NOT_READY" }),
      );
      await vi.advanceTimersByTimeAsync(1_100);
      await Promise.all(retryAssertions);
      expect(secondPrepare).not.toHaveBeenCalled();
      const queues = (
        registry as unknown as {
          scopeQueues: Map<string, { entries: unknown[] }>;
        }
      ).scopeQueues;
      expect(queues.get(JSON.stringify(["main", "default"]))?.entries).toHaveLength(0);
      readyGate.resolve();
      await expect(first).resolves.toBe(successor);
      await vi.advanceTimersByTimeAsync(0);
      expect(secondPrepare).not.toHaveBeenCalled();
      expect(successorClose).not.toHaveBeenCalled();
      await expect(
        acquireFake(registry, "main:new:default", async () => fakeManager()),
      ).resolves.toBe(successor);
    } finally {
      vi.useRealTimers();
    }
  });

  it("detaches expired acquisitions waiting for an all-manager close", async () => {
    vi.useFakeTimers();
    try {
      const registry = new MemoryManagerRegistry<FakeManager>();
      const closeGate = Promise.withResolvers<void>();
      const old = fakeManager(() => closeGate.promise);
      old.watcherStartupPending = true;
      await acquireFake(registry, "main:old:default", async () => old);
      const closing = registry.closeAll();
      const prepare = vi.fn();
      const retries = [0, 1, 2].map(() =>
        acquireFake(registry, "main:new:default", async () => fakeManager(), prepare),
      );
      const assertions = retries.map((retry) =>
        expect(retry).rejects.toMatchObject({ code: "MEMORY_WATCHER_NOT_READY" }),
      );
      await vi.advanceTimersByTimeAsync(1_100);
      await Promise.all(assertions);
      expect(prepare).not.toHaveBeenCalled();
      const pending = (
        registry as unknown as { pendingAdmissions: Map<unknown, Set<unknown>> }
      ).pendingAdmissions;
      expect([...pending.values()].every((admissions) => admissions.size === 0)).toBe(true);
      old.watcherStartupPending = false;
      old.markStartupSettled();
      closeGate.resolve();
      await closing;
      const successor = fakeManager();
      await expect(
        acquireFake(registry, "main:new:default", async () => successor),
      ).resolves.toBe(successor);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps pending admissions bound to the all-manager close they await", async () => {
    vi.useFakeTimers();
    try {
      const registry = new MemoryManagerRegistry<FakeManager>();
      const closeGate = Promise.withResolvers<void>();
      const old = fakeManager(() => closeGate.promise);
      await acquireFake(registry, "main:old:default", async () => old);
      const firstClose = registry.closeAll();
      const secondCloseGate = Promise.withResolvers<void>();
      const firstSuccessor = fakeManager(() => secondCloseGate.promise);
      const firstAcquire = acquireFake(registry, "main:new:default", async () => firstSuccessor);
      const secondClose = registry.closeAll();
      const secondPrepare = vi.fn();
      const secondSuccessor = fakeManager();
      const secondAcquire = acquireFake(
        registry,
        "main:new:default",
        async () => secondSuccessor,
        secondPrepare,
      );
      const secondSettled = vi.fn();
      void secondAcquire.then(secondSettled, secondSettled);
      closeGate.resolve();
      await firstClose;
      await vi.advanceTimersByTimeAsync(0);
      await expect(firstAcquire).resolves.toBe(firstSuccessor);
      expect(secondPrepare).not.toHaveBeenCalled();
      expect(secondSettled).not.toHaveBeenCalled();
      secondCloseGate.resolve();
      await secondClose;
      await vi.advanceTimersByTimeAsync(0);
      await expect(secondAcquire).resolves.toBe(secondSuccessor);
      expect(secondPrepare).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("detaches a queued acquisition at its caller deadline", async () => {
    vi.useFakeTimers();
    try {
      const registry = new MemoryManagerRegistry<FakeManager>();
      const openingGate = Promise.withResolvers<void>();
      const readyGate = Promise.withResolvers<void>();
      const successor = fakeManager();
      const first = acquireFake(registry, "main:new:default", async () => {
        await openingGate.promise;
        successor.watcherStartupPending = true;
        registry.track(successor, "main:new:default");
        await readyGate.promise;
        successor.watcherStartupPending = false;
        successor.markStartupSettled();
        return successor;
      });
      const prepare = vi.fn();
      const controller = new AbortController();
      const queued = acquireFake(
        registry,
        "main:other:default",
        async () => fakeManager(),
        prepare,
        controller.signal,
      );
      const assertion = expect(queued).rejects.toMatchObject({ name: "AbortError" });
      await vi.advanceTimersByTimeAsync(100);
      controller.abort();
      await assertion;
      const queues = (
        registry as unknown as { scopeQueues: Map<string, { entries: unknown[] }> }
      ).scopeQueues;
      expect(queues.get(JSON.stringify(["main", "default"]))?.entries).toHaveLength(0);
      openingGate.resolve();
      readyGate.resolve();
      await expect(first).resolves.toBe(successor);
      await vi.advanceTimersByTimeAsync(0);
      expect(prepare).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps caller cancellation active during ordinary teardown", async () => {
    vi.useFakeTimers();
    try {
      const registry = new MemoryManagerRegistry<FakeManager>();
      const closeGate = Promise.withResolvers<void>();
      const old = fakeManager(() => closeGate.promise);
      await acquireFake(registry, "main:old:default", async () => old);
      const create = vi.fn(async () => fakeManager());
      const controller = new AbortController();
      const replacement = acquireFake(
        registry,
        "main:new:default",
        create,
        vi.fn(),
        controller.signal,
      );
      const assertion = expect(replacement).rejects.toMatchObject({ name: "AbortError" });
      await vi.advanceTimersByTimeAsync(0);
      controller.abort();
      await assertion;
      closeGate.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(create).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not start the replacement deadline during slow preparation reusing a pending manager", async () => {
    vi.useFakeTimers();
    try {
      const registry = new MemoryManagerRegistry<FakeManager>();
      const cached = fakeManager();
      cached.watcherStartupPending = true;
      await acquireFake(registry, "main:old:default", async () => cached);
      const prepareGate = Promise.withResolvers<void>();
      const request = registry.acquire(
        { agentId: "main", purpose: "default" },
        {
          acquireTimeoutMs: 1_000,
          acquireTimeoutError: () =>
            Object.assign(new Error("watcher not ready"), { code: "MEMORY_WATCHER_NOT_READY" }),
          prepare: async () => {
            await prepareGate.promise;
            return {
              key: "main:old:default",
              create: async () => fakeManager(),
              reuse: () => true,
            };
          },
        },
      );
      const settled = vi.fn();
      void request.then(settled, settled);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(settled).not.toHaveBeenCalled();
      prepareGate.resolve();
      await expect(request).resolves.toBe(cached);
    } finally {
      vi.useRealTimers();
    }
  });
});
