import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import type { MemoryEmbeddingProvider } from "openclaw/plugin-sdk/memory-core-host-engine-embeddings";
import { resolveSessionTranscriptsDirForAgent } from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import { hashText } from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import { describe, expect, it, vi } from "vitest";
import {
  createManagerIndexFixture,
  holdMemoryTestOperation as hold,
} from "./manager-index.test-support.js";
import type { MemoryIndexWorkItem } from "./manager-sync-base.js";

type LifecycleFields = {
  provider: MemoryEmbeddingProvider | null;
  providerKey: string;
  computeProviderKey: () => string;
  ensureProviderInitialized: (options?: { signal?: AbortSignal }) => Promise<void>;
  joinIndexSync: (sync: Promise<void>, background?: boolean) => Promise<void>;
  resetProviderInitializationForRetry: () => void;
  markEmbeddingProviderFailure: (error: unknown) => void;
  activateFallbackProvider: (reason: string, signal?: AbortSignal) => Promise<boolean>;
  withTimeout: <T>(promise: Promise<T>, timeoutMs: number, message: string) => Promise<T>;
  indexFile: (entry: MemoryIndexWorkItem["entry"], source: "memory") => Promise<void>;
  ensureVectorReady: (dimensions?: number) => Promise<boolean>;
  db: DatabaseSync;
};

const memoryIndex = await import("./index.js");

describe("memory index", () => {
  const fixture = createManagerIndexFixture(memoryIndex);
  const { provider: providerFixture } = fixture;
  const {
    createConfig: createCfg,
    getFreshManager,
    getPersistentManager,
    requireManager,
    trackManager,
  } = fixture;
  const fieldsOf = (manager: Awaited<ReturnType<typeof getFreshManager>>) =>
    manager as unknown as LifecycleFields;
  async function syncedManager(params: Parameters<typeof createCfg>[0]) {
    const manager = await getPersistentManager(createCfg(params));
    await manager.sync({ reason: "test" });
    return { manager, fields: fieldsOf(manager) };
  }
  function holdProviderClose() {
    const gate = createDeferred<void>();
    providerFixture.providerCloseGate = gate.promise;
    return () => {
      gate.resolve();
      providerFixture.providerCloseGate = null;
    };
  }
  const providersSince = (index: number) =>
    providerFixture.providerCalls.slice(index).map((call) => call.provider);

  it("indexes and searches NoNe without an embedding provider", async () => {
    const manager = await getPersistentManager(createCfg({ provider: "NoNe", minScore: 0 }));
    await manager.sync({ reason: "test" });

    expect(await manager.search("zebra")).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: "memory/2026-01-12.md" })]),
    );
    expect(await manager.statusAsync({ includeCounts: false })).toMatchObject({
      provider: "none",
      custom: { searchMode: "fts-only" },
    });
    expect(providerFixture.providerCalls).toEqual([]);
  });

  it("keeps keyword recall available when Auto cannot initialize embeddings", async () => {
    const indexed = await getPersistentManager(createCfg({ provider: "none" }));
    await indexed.sync({ reason: "test" });
    await indexed.close();
    providerFixture.providerCreationFailure = "openai";

    const manager = await getFreshManager(createCfg({ provider: "Auto" }));
    expect(await manager.search("zebra")).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: "memory/2026-01-12.md" })]),
    );
    expect(providersSince(0)).toEqual(["openai"]);
  });

  it.each([false, true])(
    "drains startup transcript discovery before closing (scan failure: %s)",
    async (failScan) => {
      const sessionsDir = resolveSessionTranscriptsDirForAgent("main");
      await fs.mkdir(sessionsDir, { recursive: true });
      const scanStarted = createDeferred<void>();
      const scanGate = createDeferred<void>();
      const scanFinished = createDeferred<void>();
      const realReaddir = fs.readdir;
      const readdirSpy = vi
        .spyOn(fs, "readdir")
        .mockImplementation(async (...args: Parameters<typeof fs.readdir>) => {
          if (path.resolve(String(args[0])) !== sessionsDir) {
            return await realReaddir(...args);
          }
          scanStarted.resolve();
          try {
            await scanGate.promise;
            if (failScan) {
              throw Object.assign(new Error("transcript scan failed"), { code: "EIO" });
            }
            return await realReaddir(...args);
          } finally {
            scanFinished.resolve();
          }
        });
      let closing: Promise<void> | undefined;
      try {
        const manager = await getPersistentManager(
          createCfg({
            provider: "none",
            sources: ["sessions"],
            rememberAcrossConversations: true,
          }),
        );
        await scanStarted.promise;
        let closed = false;
        closing = manager.close().then(() => {
          closed = true;
        });
        await yieldToEventLoop();
        expect(closed).toBe(false);
        scanGate.resolve();
        await closing;
        expect(closed).toBe(true);
      } finally {
        scanGate.resolve();
        await closing;
        await scanFinished.promise;
        await yieldToEventLoop();
        readdirSpy.mockRestore();
      }
    },
  );

  it("caches embedding probe readiness across transient status managers", async () => {
    const cfg = createCfg({});
    const first = requireManager(
      await memoryIndex.getMemorySearchManager({ cfg, agentId: "main", purpose: "status" }),
    );
    trackManager(first);

    await expect(first.probeEmbeddingAvailability()).resolves.toEqual({ ok: true });
    expect(providerFixture.embedQueryCalls).toBe(1);
    await first.close();

    const second = requireManager(
      await memoryIndex.getMemorySearchManager({ cfg, agentId: "main", purpose: "status" }),
    );
    trackManager(second);

    const cachedBeforeProbe = second.getCachedEmbeddingAvailability?.();
    const checkedAtMs = cachedBeforeProbe?.checkedAtMs ?? 0;
    expect(Math.abs(Date.now() - checkedAtMs)).toBeLessThan(5_000);
    expect(cachedBeforeProbe).toMatchObject({
      ok: true,
      checked: true,
      cached: true,
      cacheExpiresAtMs: checkedAtMs + 30_000,
    });
    await expect(second.probeEmbeddingAvailability()).resolves.toStrictEqual(cachedBeforeProbe);
    expect(providerFixture.embedQueryCalls).toBe(1);

    vi.spyOn(Date, "now").mockReturnValue(Date.now() - 3_600_000);
    vi.spyOn(performance, "now").mockReturnValue(performance.now() + 30_000);
    const afterClockStep = second.getCachedEmbeddingAvailability?.();
    vi.restoreAllMocks();
    expect(afterClockStep).toBeNull();
  });

  it("reports current readiness when a reindex retires a previously ready local provider", async () => {
    const manager = await getFreshManager(
      createCfg({ provider: "local", fallback: "none" }),
      "cli",
    );
    await expect(manager.probeEmbeddingAvailability()).resolves.toEqual({ ok: true });
    await expect(manager.probeVectorAvailability()).resolves.toBe(true);
    expect(manager.getCachedEmbeddingAvailability()?.ok).toBe(true);

    const error = providerFixture.createLocalWorkerExitError();
    providerFixture.embedBatchPermanentFailure = error;
    await manager.sync({ reason: "cli", force: true });

    expect(await manager.statusAsync()).toMatchObject({
      provider: "none",
      lastSyncError: expect.stringContaining(error.message),
      vector: { storeAvailable: true, semanticAvailable: false, available: false },
    });
    expect(manager.getCachedEmbeddingAvailability()).toBeNull();
    await expect(manager.probeEmbeddingAvailability()).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining("Local embeddings degraded"),
    });
  });

  it("reports unknown semantic readiness when fallback initialization fails during reindex", async () => {
    const manager = await getFreshManager(
      createCfg({ provider: "local", fallback: "fallback-provider" }),
      "cli",
    );
    await expect(manager.probeVectorAvailability()).resolves.toBe(true);
    providerFixture.embedBatchPermanentFailure = providerFixture.createLocalWorkerExitError();
    providerFixture.providerCreationFailure = "fallback-provider";

    await expect(manager.sync({ reason: "cli" })).rejects.toThrow(
      "provider creation failed: fallback-provider",
    );
    expect(await manager.statusAsync()).toMatchObject({
      custom: { providerState: { mode: "pending" } },
      vector: { storeAvailable: true, semanticAvailable: undefined, available: undefined },
    });
  });

  it.each([
    ["degraded fallback", false],
    ["retry", false],
    ["degraded fallback", true],
    ["retry", true],
  ] as const)(
    "waits for provider shutdown before %s initialization (cancelled: %s)",
    async (mode, cancel) => {
      const { manager, fields } = await syncedManager(
        mode === "retry" ? { provider: "openai" } : { fallback: "fallback-provider" },
      );
      const releaseProviderClose = holdProviderClose();
      if (mode === "retry") {
        fields.resetProviderInitializationForRetry();
      } else {
        assert.ok(fields.provider, "Expected a test embedding provider");
        fields.provider.id = "local";
        fields.markEmbeddingProviderFailure(providerFixture.createLocalWorkerExitError());
      }
      await vi.waitFor(() => expect(providerFixture.providerCloseCalls).toBe(1));
      const callsBefore = providerFixture.providerCalls.length;
      const controller = new AbortController();
      const cancelled = new Error("Setup cancelled during retirement");
      const initialization =
        mode === "retry"
          ? manager.probeEmbeddingAvailability({ signal: controller.signal })
          : fields.activateFallbackProvider("local worker exited", controller.signal);
      void initialization.catch(() => undefined);
      try {
        await Promise.resolve();
        expect(providerFixture.providerCalls).toHaveLength(callsBefore);
        if (cancel) {
          controller.abort(cancelled);
        }
        releaseProviderClose();
        if (cancel) {
          await expect(initialization).rejects.toBe(cancelled);
        } else {
          await initialization;
        }
        expect(providersSince(callsBefore)).toEqual(
          cancel ? [] : [mode === "retry" ? "openai" : "fallback-provider"],
        );
        if (cancel && mode === "degraded fallback") {
          expect(manager.getCachedEmbeddingAvailability()).toBeNull();
          await expect(manager.probeEmbeddingAvailability()).resolves.toEqual({ ok: true });
        }
      } finally {
        releaseProviderClose();
        await Promise.allSettled([initialization]);
      }
    },
  );

  it.each(["probe", "fallback", "fallback caller"] as const)(
    "reinitializes for an uncancelled caller sharing a cancelled %s setup",
    async (mode) => {
      const { manager, fields } = await syncedManager({
        provider: mode === "fallback caller" ? "auto" : "openai",
        fallback: mode === "probe" ? "none" : "fallback-provider",
      });
      const providerId = fields.provider?.id;
      assert.ok(providerId, "Expected the initialized fixture provider");
      const releaseProviderClose = holdProviderClose();
      if (mode === "probe") {
        fields.resetProviderInitializationForRetry();
      }
      const joined = createDeferred<void>();
      const ensure = fields.ensureProviderInitialized.bind(fields);
      vi.spyOn(fields, "ensureProviderInitialized").mockImplementation((options) => {
        const pending = ensure(options);
        if (!options?.signal) {
          joined.resolve();
        }
        return pending;
      });
      const controller = new AbortController();
      const cancelled = new Error("Owner cancelled during shared setup");
      const setup =
        mode === "probe"
          ? manager.probeEmbeddingAvailability({ signal: controller.signal })
          : fields.activateFallbackProvider("provider failed", controller.signal);
      const sync =
        mode === "fallback caller"
          ? fields.activateFallbackProvider("provider failed for healthy caller")
          : manager.sync({ reason: "cli" });
      void setup.catch(() => undefined);
      void sync.catch(() => undefined);
      try {
        if (mode !== "fallback caller") {
          await joined.promise;
        }
        controller.abort(cancelled);
        releaseProviderClose();
        await expect(setup).rejects.toBe(cancelled);
        await expect(sync).resolves.toBe(mode === "fallback caller" ? true : undefined);
        expect(manager.getCachedEmbeddingAvailability()).toBeNull();
        expect(await manager.statusAsync()).toMatchObject({
          provider: mode === "fallback caller" ? "fallback-provider" : providerId,
          custom: {
            providerState:
              mode === "fallback caller"
                ? { mode: "fallback-active", fallbackFrom: providerId }
                : { mode: "active" },
          },
        });
        expect(await manager.search("zebra")).toEqual(
          expect.arrayContaining([expect.objectContaining({ path: "memory/2026-01-12.md" })]),
        );
      } finally {
        releaseProviderClose();
        await Promise.allSettled([setup, sync]);
      }
    },
  );

  it("keeps semantic bootstrap available when a search joins a cancelled public sync", async () => {
    const manager = await getFreshManager(createCfg({ provider: "auto" }));
    const fields = fieldsOf(manager);
    const initialization = createDeferred<void>();
    const release = createDeferred<void>();
    const joined = createDeferred<void>();
    const ensure = fields.ensureProviderInitialized.bind(fields);
    vi.spyOn(fields, "ensureProviderInitialized").mockImplementationOnce(async (options) => {
      initialization.resolve();
      await release.promise;
      return ensure(options);
    });
    const join = fields.joinIndexSync.bind(fields);
    vi.spyOn(fields, "joinIndexSync").mockImplementation((...args) => {
      joined.resolve();
      return join(...args);
    });
    const controller = new AbortController();
    const cancelled = new Error("Public sync cancelled during bootstrap");
    const sync = manager.sync({ reason: "cli", signal: controller.signal });
    void sync.catch(() => undefined);
    await initialization.promise;
    const onDebug = vi.fn();
    const search = manager.search("zebra", { onDebug });
    void search.catch(() => undefined);
    try {
      await joined.promise;
      controller.abort(cancelled);
      release.resolve();
      await expect(sync).rejects.toBe(cancelled);
      expect(await search).toEqual(
        expect.arrayContaining([expect.objectContaining({ path: "memory/2026-01-12.md" })]),
      );
      expect(await manager.statusAsync()).toMatchObject({
        provider: "mock",
        custom: { providerState: { mode: "active" } },
      });
      expect(onDebug).not.toHaveBeenCalledWith(
        expect.objectContaining({ embeddingBootstrap: expect.anything() }),
      );
    } finally {
      release.resolve();
      await Promise.allSettled([sync, search]);
    }
  });

  it("retries failed provider retirement before fallback initialization", async () => {
    const { fields } = await syncedManager({ fallback: "fallback-provider" });
    providerFixture.providerCloseFailuresRemaining = 1;
    const callsBeforeFallback = providerFixture.providerCalls.length;

    const fallback = fields.activateFallbackProvider("provider failed");
    const joined = fields.activateFallbackProvider("provider failed for healthy caller");
    await Promise.all([
      expect(fallback).rejects.toBe(providerFixture.providerCloseFailure),
      expect(joined).rejects.toBe(providerFixture.providerCloseFailure),
    ]);
    expect(providerFixture.providerCalls).toHaveLength(callsBeforeFallback);

    await expect(fields.activateFallbackProvider("provider failed")).resolves.toBe(true);
    expect(providerFixture.providerCloseCalls).toBe(2);
    expect(providersSince(callsBeforeFallback)).toEqual(["fallback-provider"]);
  });

  it("waits for active provider shutdown before fallback initialization", async () => {
    const { manager, fields } = await syncedManager({
      provider: "openai",
      fallback: "fallback-provider",
    });
    const releaseProviderClose = holdProviderClose();
    assert.ok(fields.provider?.close, "Expected a test embedding provider");
    const providerCloseStarted = createDeferred<void>();
    const closeProvider = fields.provider.close.bind(fields.provider);
    fields.provider.close = () => {
      const closing = closeProvider();
      providerCloseStarted.resolve();
      return closing;
    };
    fields.provider.embed = async () => {
      throw new Error("embedding provider failed");
    };

    const callsBeforeSearch = providerFixture.providerCalls.length;
    const searchPromise = manager.search("alpha");
    let concurrentSearch: ReturnType<typeof manager.search> = Promise.resolve([]);
    try {
      await Promise.race([providerCloseStarted.promise, searchPromise]);
      expect(providerFixture.providerCloseCalls).toBe(1);
      concurrentSearch = manager.search("zebra");
      let concurrentSettled = false;
      const settle = () => {
        concurrentSettled = true;
      };
      void concurrentSearch.then(settle, settle);
      await Promise.resolve();
      expect(concurrentSettled).toBe(false);
      expect(providerFixture.providerCalls).toHaveLength(callsBeforeSearch);
    } finally {
      releaseProviderClose();
      await Promise.allSettled([searchPromise, concurrentSearch]);
    }
  });

  it("leases the indexing provider generation through chunk publication", async () => {
    const manager = await getFreshManager(
      createCfg({ provider: "openai", fallback: "fallback-provider", cacheEnabled: true }),
      "cli",
    );
    const fields = fieldsOf(manager);
    await fields.ensureProviderInitialized();
    assert.ok(fields.provider, "Expected a test embedding provider");
    const indexedProvider = fields.provider;
    indexedProvider.id = "local";
    fields.providerKey = fields.computeProviderKey();
    const indexedProviderKey = fields.providerKey;
    const firstContent = "# Log\nFirst memory line indexed during provider fallback.";
    const secondContent = "# Log\nSecond memory line indexed during provider fallback.";
    await fs.writeFile(path.join(fixture.paths.memory, "generation-race-first.md"), firstContent);
    await fs.writeFile(path.join(fixture.paths.memory, "generation-race-second.md"), secondContent);

    const firstEmbedding = hold(() => {});
    const secondEmbedding = hold(() => {});
    indexedProvider.embedBatch = async (texts) => {
      const first = texts.some((text) =>
        (typeof text === "string" ? text : text.text).includes("First"),
      );
      await (first ? firstEmbedding : secondEmbedding).run();
      return texts.map(() => [1, 0, 0, 0]);
    };
    const publication = hold(() => {});
    const ensureVectorReady = fields.ensureVectorReady.bind(manager);
    let publicationCalls = 0;
    fields.ensureVectorReady = async (dimensions) => {
      publicationCalls += 1;
      if (publicationCalls === 1) {
        return await ensureVectorReady(dimensions);
      }
      await publication.run();
      return await ensureVectorReady(dimensions);
    };

    const callsBeforeFallback = providerFixture.providerCalls.length;
    const index = (name: string, content: string) =>
      fields.indexFile(
        {
          path: `memory/${name}`,
          absPath: path.join(fixture.paths.memory, name),
          mtimeMs: Date.now(),
          size: Buffer.byteLength(content),
          hash: hashText(content),
        },
        "memory",
      );
    const firstIndexPromise = index("generation-race-first.md", firstContent);
    const secondIndexPromise = index("generation-race-second.md", secondContent);
    let fallbackPromise: Promise<boolean> | null = null;
    try {
      const embeddingsStarted = Promise.all([firstEmbedding.entered, secondEmbedding.entered]);
      await fields.withTimeout(embeddingsStarted, 5_000, "concurrent embeddings did not start");
      fields.markEmbeddingProviderFailure(providerFixture.createLocalWorkerExitError());
      await vi.waitFor(() => expect(fields.provider).toBeNull());
      fallbackPromise = fields.activateFallbackProvider("local worker exited");
      firstEmbedding.release();
      await firstIndexPromise;
      expect(providerFixture.providerCloseCalls).toBe(0);
      expect(providerFixture.providerCalls).toHaveLength(callsBeforeFallback);

      secondEmbedding.release();
      await fields.withTimeout(publication.entered, 5_000, "publication did not start");
      expect(providerFixture.providerCloseCalls).toBe(0);
      expect(providerFixture.providerCalls).toHaveLength(callsBeforeFallback);

      publication.release();
      await secondIndexPromise;
      await expect(fallbackPromise).resolves.toBe(true);
    } finally {
      firstEmbedding.release();
      secondEmbedding.release();
      publication.release();
      await Promise.allSettled([
        firstIndexPromise,
        secondIndexPromise,
        ...(fallbackPromise ? [fallbackPromise] : []),
      ]);
    }

    expect(providersSince(callsBeforeFallback)).toEqual(["fallback-provider"]);
    expect(
      fields.db
        .prepare("SELECT model FROM memory_index_chunks WHERE path = ?")
        .get("memory/generation-race-second.md")?.model,
    ).toBe(indexedProvider.model);
    expect(
      fields.db
        .prepare("SELECT provider, model, provider_key FROM memory_embedding_cache LIMIT 1")
        .get(),
    ).toEqual({
      provider: indexedProvider.id,
      model: indexedProvider.model,
      provider_key: indexedProviderKey,
    });
  });
});
