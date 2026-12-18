import { AsyncWorkScope, createDeferred } from "openclaw/plugin-sdk/concurrency-runtime";
import type { MemoryEmbeddingProvider } from "openclaw/plugin-sdk/memory-core-host-engine-embeddings";
import { MEMORY_SEARCH_DEADLINE_CONTROL } from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import { racePromiseWithAbortSignal } from "openclaw/plugin-sdk/time-runtime";
import { expect, it, vi } from "vitest";
import { createManagerIndexFixture } from "./manager-index.test-support.js";

const embeddings = await import("./embeddings.js");
const fixture = createManagerIndexFixture(await import("./index.js"));

it("keeps the vector store ready when an embedding probe fails and recovers", async () => {
  const cfg = fixture.createConfig({ provider: "ollama", fallback: "none", vectorEnabled: true });
  const writer = await fixture.getFreshManager(cfg, "cli");
  await writer.sync({ reason: "cli" });
  await writer.close();

  const manager = await fixture.getFreshManager(cfg, "status");
  expect((await manager.statusAsync()).vector?.semanticAvailable).toBeUndefined();
  await expect(manager.probeVectorStoreAvailability()).resolves.toBe(true);
  const embed = vi.fn<() => Promise<void>>().mockRejectedValueOnce(new Error("connection refused"));
  fixture.provider.beforeEmbedQuery = embed;
  await expect(manager.probeEmbeddingAvailability()).resolves.toEqual({
    ok: false,
    error: "connection refused",
  });
  await expect(manager.probeVectorAvailability()).resolves.toBe(false);
  expect((await manager.statusAsync()).vector).toMatchObject({
    storeAvailable: true,
    semanticAvailable: false,
    available: false,
  });
  expect(embed).toHaveBeenCalledTimes(1);

  using now = vi.spyOn(performance, "now");
  now.mockReturnValue(performance.now() + 30_000);
  await expect(manager.probeEmbeddingAvailability()).resolves.toEqual({ ok: true });
  await expect(manager.probeVectorAvailability()).resolves.toBe(true);
  expect((await manager.statusAsync()).vector).toMatchObject({
    storeAvailable: true,
    semanticAvailable: true,
    available: true,
  });
  expect(embed).toHaveBeenCalledTimes(2);
});

it.each(["explicit", "ambient"] as const)(
  "cancels a health request with the %s owner without caching a failure",
  async (owner) => {
    const manager = await fixture.getFreshManager(
      fixture.createConfig({ provider: "openai" }),
      "status",
    );
    const scope = new AsyncWorkScope();
    const controller = new AbortController();
    const entered = createDeferred<AbortSignal | undefined>();
    const release = createDeferred<void>();
    fixture.provider.beforeEmbedQuery = async (options) => {
      entered.resolve(options?.signal);
      await (options?.signal
        ? racePromiseWithAbortSignal(release.promise, options.signal)
        : release.promise);
    };
    const cancelled = new Error("Probe cancelled");
    const probe = scope.run(() =>
      manager.probeEmbeddingAvailability(
        owner === "explicit" ? { signal: controller.signal } : undefined,
      ),
    );
    void probe.catch(() => undefined);
    try {
      const requestSignal = await entered.promise;
      if (owner === "explicit") {
        controller.abort(cancelled);
      } else {
        scope.beginClose(cancelled);
      }
      expect(requestSignal?.aborted).toBe(true);
      await expect(probe).rejects.toBe(cancelled);
      expect(manager.getCachedEmbeddingAvailability()).toBeNull();
    } finally {
      release.resolve();
      await Promise.allSettled([probe]);
      await scope.drain();
      fixture.provider.beforeEmbedQuery = null;
    }
    await expect(manager.probeEmbeddingAvailability()).resolves.toEqual({ ok: true });
  },
);

it.each([
  ["openai", 60_000, undefined, false],
  ["local", 300_000, undefined, false],
  ["openai", 90_000, 90_000, false],
  ["openai", 60_000, undefined, true],
] as const)("probe %s: %i ms, override=%s, pause=%s", async (id, timeoutMs, override, pause) => {
  const model = id === "local" ? "embeddinggemma" : "mock-embed";
  const entered = createDeferred<Parameters<MemoryEmbeddingProvider["embed"]>[1]>();
  const completion = createDeferred<number[]>();
  const embed = vi.fn<MemoryEmbeddingProvider["embed"]>(async (_input, options) => {
    entered.resolve(options);
    return await completion.promise;
  });
  const create = vi.spyOn(embeddings, "createEmbeddingProvider").mockResolvedValueOnce({
    requestedProvider: id,
    provider: {
      id,
      model,
      embed,
      embedBatch: (inputs, options) => Promise.all(inputs.map((input) => embed(input, options))),
      close: vi.fn(async () => {}),
    },
    runtime: { id, inlineQueryTimeoutMs: override },
  });
  const cfg = fixture.createConfig({ provider: id, model });
  const manager = await fixture.getFreshManager(cfg, "status");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const probe = manager.probeEmbeddingAvailability();
  const options = await entered.promise;
  create.mockRestore();
  try {
    if (pause) {
      const control = options?.[MEMORY_SEARCH_DEADLINE_CONTROL];
      expect(control).toBeDefined();
      control?.report("pause");
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(options?.signal?.aborted).toBe(false);
      control?.report("resume");
      await vi.advanceTimersByTimeAsync(45_000);
      expect(options?.signal?.aborted).toBe(false);
      completion.resolve([1, 0]);
      await expect(probe).resolves.toEqual({ ok: true });
      expect(vi.getTimerCount()).toBe(0);
    } else {
      await vi.advanceTimersByTimeAsync(timeoutMs - 1);
      expect(options?.signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(options?.signal?.aborted).toBe(true);
      await expect(probe).resolves.toEqual({
        ok: false,
        error: `memory embedding probe timed out after ${timeoutMs / 1000}s`,
      });
      await expect(manager.probeEmbeddingAvailability()).resolves.toMatchObject({
        ok: false,
        cached: true,
      });
      expect(embed.mock.calls[0]?.[0]).toBe(
        id === "local" ? "task: search result | query: ping" : "ping",
      );
    }
    expect(embed).toHaveBeenCalledTimes(1);
  } finally {
    completion.resolve([1, 0]);
    await probe;
  }
});
