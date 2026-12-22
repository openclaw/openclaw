import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import type { MemoryEmbeddingProviderAdapter } from "openclaw/plugin-sdk/memory-core-host-engine-embeddings";
import { expect, it, vi } from "vitest";
import { prepareMemoryManagerReload, type MemoryManagerLifecycle } from "./lifecycle.js";
import { MemoryManagerRegistry } from "./manager-registry.js";

const managerFixture = () => ({ close: vi.fn(async () => {}) });
const retireRuntime = (lifecycle: MemoryManagerLifecycle) =>
  prepareMemoryManagerReload({ retireRuntime: true, retiringEmbeddingProviders: [] }, lifecycle);

it.each(["reject", "unavailable"])(
  "retires a fallback-backed manager when its %s primary adapter is replaced",
  async (failure) => {
    const lifecycle: MemoryManagerLifecycle = {};
    const registry = new MemoryManagerRegistry(lifecycle);
    const manager = managerFixture();
    const unaffected = managerFixture();
    registry.track(manager, "fallback-backed");
    registry.track(unaffected, "fallback-only");
    const primary: MemoryEmbeddingProviderAdapter = {
      id: "primary",
      create: async () => ({ provider: null }),
    };
    const fallback: MemoryEmbeddingProviderAdapter = {
      id: "fallback",
      create: async () => ({
        provider: {
          id: "fallback",
          model: "test-embedding",
          embed: async () => [1],
          embedBatch: async () => [[1]],
        },
      }),
    };
    const creation = registry.createProvider(manager, primary, async () => {
      if (failure === "reject") {
        throw new Error("Primary adapter unavailable");
      }
      return { provider: null };
    });
    if (failure === "reject") {
      await expect(creation).rejects.toThrow("Primary adapter unavailable");
    } else {
      await expect(creation).resolves.toEqual({ provider: null });
    }
    for (const owner of [manager, unaffected]) {
      await registry.createProvider(owner, fallback, () =>
        fallback.create({ config: {}, model: "test-embedding" }),
      );
    }

    const retirement = prepareMemoryManagerReload(
      { retireRuntime: false, retiringEmbeddingProviders: [primary] },
      lifecycle,
    );
    try {
      await expect(retirement.drain()).resolves.toEqual({ errors: [] });
      expect(manager.close).toHaveBeenCalledOnce();
      expect(unaffected.close).not.toHaveBeenCalled();
    } finally {
      retirement.resume();
    }
  },
);

it("drains unresolved managers only when adapters retire and fences their late provider work", async () => {
  const lifecycle: MemoryManagerLifecycle = {};
  const registry = new MemoryManagerRegistry(lifecycle);
  const closing = createDeferred<void>();
  const pending = {
    close: vi.fn(async () => {
      await closing.promise;
    }),
  };
  const affected = { close: vi.fn(async () => {}) };
  const unaffected = { close: vi.fn(async () => {}) };
  const primary: MemoryEmbeddingProviderAdapter = {
    id: "primary",
    create: async () => ({ provider: null }),
  };
  const other: MemoryEmbeddingProviderAdapter = {
    id: "other",
    create: async () => ({ provider: null }),
  };
  registry.track(pending, "pending");
  registry.track(affected, "affected");
  registry.track(unaffected, "unaffected");
  await registry.createProvider(affected, primary, () =>
    primary.create({ config: {}, model: "test" }),
  );
  await registry.createProvider(unaffected, other, () =>
    other.create({ config: {}, model: "test" }),
  );
  const unchanged = prepareMemoryManagerReload(
    { retireRuntime: false, retiringEmbeddingProviders: [] },
    lifecycle,
  );
  await unchanged.drain();
  unchanged.resume();
  expect(pending.close).not.toHaveBeenCalled();
  const retirement = prepareMemoryManagerReload(
    { retireRuntime: false, retiringEmbeddingProviders: [primary] },
    lifecycle,
  );
  const drain = retirement.drain();
  try {
    expect(pending.close).toHaveBeenCalledOnce();
    const create = vi.fn(async () => ({ provider: null }));
    await expect(registry.createProvider(pending, other, create)).rejects.toThrow("reloading");
    expect(create).not.toHaveBeenCalled();
    expect(affected.close).toHaveBeenCalledOnce();
    expect(unaffected.close).not.toHaveBeenCalled();
  } finally {
    closing.resolve();
    await drain;
    retirement.resume();
  }
  expect(pending.close).toHaveBeenCalledOnce();
});

it("joins pending manager cleanup across overlapping reload drains", async () => {
  const lifecycle: MemoryManagerLifecycle = {};
  const registry = new MemoryManagerRegistry(lifecycle);
  const closing = createDeferred<void>();
  const manager = { close: () => closing.promise };
  const failure = new Error("manager cleanup failed");
  registry.track(manager, "shared-manager");
  const first = retireRuntime(lifecycle);
  const firstDrain = first.drain();
  const second = retireRuntime(lifecycle);
  const secondDrain = second.drain();
  try {
    closing.reject(failure);
    await expect(Promise.all([firstDrain, secondDrain])).resolves.toEqual(
      [failure, failure].map((error) => ({ errors: [error] })),
    );
  } finally {
    closing.resolve();
    await Promise.allSettled([firstDrain, secondDrain]);
    first.resume();
    second.resume();
  }
});

it.each([
  { purpose: "default", failure: null },
  { purpose: "maintenance", failure: null },
  { purpose: "default", failure: new Error("watcher shutdown failed") },
] as const)(
  "closes a $purpose manager created after runtime drain starts (failure: $failure)",
  async ({ purpose, failure }) => {
    const lifecycle: MemoryManagerLifecycle = {};
    const registry = new MemoryManagerRegistry(lifecycle);
    const manager = managerFixture();
    if (failure) {
      manager.close.mockRejectedValueOnce(failure);
    }
    const started = createDeferred<void>();
    const created = createDeferred<typeof manager>();
    const acquisition = registry.acquire(
      { agentId: "main", purpose },
      {
        prepare: () => ({
          key: `main:${purpose}`,
          create: () => {
            started.resolve();
            return created.promise;
          },
          reuse: () => true,
        }),
      },
    );
    await started.promise;
    const reload = retireRuntime(lifecycle);
    const drain = reload.drain();
    created.resolve(manager);
    try {
      if (failure) {
        await expect(acquisition).rejects.toBe(failure);
      } else if (purpose === "maintenance") {
        await expect.soft(acquisition).resolves.toBeNull();
      } else {
        await expect.soft(acquisition).rejects.toThrow("reloading");
      }
      await expect(drain).resolves.toEqual({ errors: failure ? [failure] : [] });
      expect(manager.close).toHaveBeenCalledOnce();
    } finally {
      reload.resume();
    }
  },
);

it("fences acquisition when reload starts before the manager owner initializes", async () => {
  const lifecycle: MemoryManagerLifecycle = {};
  const reload = retireRuntime(lifecycle);
  const registry = new MemoryManagerRegistry(lifecycle);
  const manager = managerFixture();
  const create = vi.fn(() => manager);
  const acquire = () =>
    registry.acquire(
      { agentId: "main", purpose: "default" },
      { prepare: () => ({ key: "main:default", create, reuse: () => true }) },
    );
  try {
    await expect(acquire()).rejects.toThrow("reloading");
    expect(create).not.toHaveBeenCalled();
    await expect(reload.drain()).resolves.toEqual({ errors: [] });
  } finally {
    reload.resume();
  }
  expect(await acquire()).toBe(manager);
  await registry.closeAll();
  expect(manager.close).toHaveBeenCalledOnce();
});
