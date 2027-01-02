import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import type { MemoryEmbeddingProvider } from "openclaw/plugin-sdk/memory-core-host-engine-embeddings";
import {
  MEMORY_CHUNKING_VERSION,
  resolveMemoryIndexIdentityDiagnostic,
} from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import { describe, expect, it, vi } from "vitest";
import { MemoryIndexDatabase } from "./manager-database-context.js";
import { createManagerIndexFixture } from "./manager-index.test-support.js";
import type { MemoryIndexManager } from "./manager.js";

const memoryIndex = await import("./index.js");

describe("memory index", () => {
  const fixture = createManagerIndexFixture(memoryIndex);
  const { provider: providerFixture } = fixture;
  const { createConfig: createCfg, getFreshManager, getPersistentManager } = fixture;
  const fieldsOf = (manager: Awaited<ReturnType<typeof getFreshManager>>) =>
    manager as unknown as {
      provider: MemoryEmbeddingProvider | null;
      providerInitialized: boolean;
      providerRuntime: { id: string; cacheKeyData: Record<string, unknown> };
      providerKey: string;
      computeProviderKey: () => string;
    };
  const makeProvider = (id: string, model: string): MemoryEmbeddingProvider => ({
    id,
    model,
    embed: async () => [1, 0, 0, 0],
    embedBatch: async (texts) => texts.map(() => [1, 0, 0, 0]),
    close: async () => {},
  });
  const failedProvider = (id: string, model: string): MemoryEmbeddingProvider => {
    const fail = async (): Promise<never> => {
      throw providerFixture.createLocalWorkerExitError();
    };
    return { id, model, embed: fail, embedBatch: fail, close: async () => {} };
  };
  const expectAlpha = (results: Awaited<ReturnType<MemoryIndexManager["search"]>>) =>
    expect(results).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: "memory/2026-01-12.md" })]),
    );
  async function publish(params: Parameters<typeof createCfg>[0]) {
    const manager = await getFreshManager(createCfg(params));
    await manager.sync({ reason: "test", force: true });
    const status = manager.status();
    await manager.close();
    return status;
  }
  function expectFallback(manager: MemoryIndexManager) {
    expect(manager.status()).toMatchObject({
      provider: "fallback-provider",
      model: "fallback-provider-embed",
    });
    expect(manager.status().custom?.indexIdentity).toEqual({ status: "valid" });
  }

  it("returns to the primary after a query outage without rebuilding its index", async () => {
    const manager = await getPersistentManager(createCfg({ fallback: "fallback-provider" }));
    await manager.sync({ reason: "test" });
    expectAlpha(await manager.search("alpha"));
    const indexedInputs = [...providerFixture.embeddedBatchTexts];

    providerFixture.beforeEmbedQuery = async () => {
      throw providerFixture.createLocalWorkerExitError();
    };
    expect(await manager.search("alpha outage")).toEqual([]);
    expect(manager.status().provider).toBe("fallback-provider");
    expect(await manager.search("alpha still offline")).toEqual([]);
    expect(manager.status().provider).toBe("fallback-provider");

    providerFixture.beforeEmbedQuery = null;
    vi.spyOn(performance, "now").mockReturnValue(performance.now() + 60_000);
    try {
      const recovered = await Promise.all([
        manager.search("alpha recovered"),
        manager.search("alpha concurrent recovery"),
      ]);
      for (const results of recovered) {
        expectAlpha(results);
      }
      expect(manager.status().provider).toBe("mock");
      expect(manager.status().custom?.indexIdentity).toEqual({ status: "valid" });
      expect(providerFixture.embeddedBatchTexts).toEqual(indexedInputs);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("does not activate fallback during search when index identity is already mismatched", async () => {
    const manager = await getPersistentManager(createCfg({ fallback: "fallback-provider" }));

    await manager.sync({ reason: "test" });
    const callsBeforeSearch = providerFixture.providerCalls.length;
    fieldsOf(manager).provider = {
      ...makeProvider("local", "mock-embed"),
      embed: async () => {
        throw providerFixture.createLocalWorkerExitError();
      },
    };

    const results = await manager.search("alpha");

    expect(results).toStrictEqual([]);
    expect(providerFixture.providerCalls.slice(callsBeforeSearch)).toStrictEqual([]);
    expect(fieldsOf(manager).provider?.id).toBe("local");
  });

  it.each([
    {
      label: "matching model and key",
      indexedModel: "pinned-local.gguf",
      documentPrefix: undefined,
      matches: true,
    },
    {
      label: "different model",
      indexedModel: "local-embed",
      documentPrefix: undefined,
      matches: false,
    },
    {
      label: "different key",
      indexedModel: "pinned-local.gguf",
      documentPrefix: "previous document format: ",
      matches: false,
    },
  ])(
    "adopts the published local fallback only for its configured identity: $label",
    async ({ indexedModel, documentPrefix, matches }) => {
      const published = await publish({
        provider: "local",
        model: "local-embed",
        local: { modelPath: indexedModel },
        documentPrefix,
        cacheEnabled: false,
      });
      expect(published).toMatchObject({
        provider: "local",
        model: indexedModel,
        custom: { indexIdentity: { status: "valid" } },
      });
      const indexedBatches = providerFixture.embedBatchCalls;
      const callsBeforeReopen = providerFixture.providerCalls.length;
      const cfg = createCfg({
        provider: "openai",
        model: "mock-embed",
        fallback: "local",
        local: { modelPath: "pinned-local.gguf" },
        cacheEnabled: false,
      });
      const expectedStatus = {
        provider: matches ? "local" : "mock",
        model: matches ? "pinned-local.gguf" : "mock-embed",
        custom: {
          providerState: { mode: matches ? "fallback-active" : "active" },
          indexIdentity: { status: matches ? "valid" : "mismatched" },
          automaticRebuildNotice: { sequence: 0 },
        },
      };

      const searchManager = await getFreshManager(cfg);
      const results = await searchManager.search("alphasignal");
      expect(providerFixture.providerCalls[callsBeforeReopen]?.provider).toBe("openai");
      if (matches) {
        expect(results).toContainEqual(
          expect.objectContaining({
            path: "memory/2026-01-12.md",
            vectorScore: expect.closeTo(1, 5),
            textScore: 0,
          }),
        );
        expect(providerFixture.providerCalls.at(-1)).toMatchObject({
          provider: "local",
          model: "local-embed",
        });
      } else {
        expect(results).toEqual([]);
      }
      expect(searchManager.status()).toMatchObject(expectedStatus);
      await searchManager.close();

      const statusManager = await getFreshManager(cfg);
      expect((await statusManager.probeEmbeddingAvailability()).ok).toBe(true);
      expect(statusManager.status()).toMatchObject(expectedStatus);
      expect(providerFixture.embedBatchCalls).toBe(indexedBatches);
      if (!matches) {
        expect(
          providerFixture.providerCalls
            .slice(callsBeforeReopen)
            .some((call) => call.provider === "local"),
        ).toBe(false);
      }
    },
  );

  it("searches while an added folder is indexed with the published fallback", async () => {
    const local = { modelPath: "pinned-local.gguf" };
    await publish({ provider: "local", model: "local-embed", local, cacheEnabled: false });
    const added = path.join(fixture.paths.workspace, "added");
    await fs.mkdir(added);
    await fs.writeFile(path.join(added, "note.md"), "Alpha added note.");
    const release = createDeferred<void>();
    providerFixture.beforeEmbedBatch = () => release.promise;
    const manager = await getFreshManager(
      createCfg({
        provider: "openai",
        model: "mock-embed",
        fallback: "local",
        local,
        extraPaths: [added],
        cacheEnabled: false,
      }),
      "default",
    );
    expectAlpha(await manager.search("alpha"));
    release.resolve();
    providerFixture.beforeEmbedBatch = null;
    await vi.waitFor(
      async () =>
        expect((await manager.search("alpha")).map((result) => result.path)).toContain(
          "added/note.md",
        ),
      { timeout: 10_000, interval: 50 },
    );
    expect(manager.status()).toMatchObject({
      provider: "local",
      custom: { indexIdentity: { status: "valid" } },
    });
  });

  it("rebuilds changed fallback weights before the first semantic search", async () => {
    const local = { modelPath: "pinned-local.gguf" };
    providerFixture.localWeightsSha256 = "a".repeat(64);
    await publish({ provider: "local", model: "local-embed", local, cacheEnabled: false });
    providerFixture.localWeightsSha256 = "b".repeat(64);
    const manager = await getFreshManager(
      createCfg({
        provider: "openai",
        model: "mock-embed",
        fallback: "local",
        local,
        cacheEnabled: false,
      }),
    );
    expect(await manager.search("alphasignal")).toContainEqual(
      expect.objectContaining({
        path: "memory/2026-01-12.md",
        vectorScore: expect.closeTo(1, 5),
        textScore: 0,
      }),
    );
    expect(manager.status().custom?.indexIdentity).toEqual({ status: "valid" });
  });

  const combinedChanges = [
    {
      change: "weights",
      before: { provider: "local", model: "local-embed" },
      after: { provider: "local", model: "local-embed" },
    },
    {
      change: "model",
      before: { provider: "gemini", model: "first-embed" },
      after: { provider: "gemini", model: "second-embed" },
    },
    {
      change: "provider",
      before: { provider: "gemini", model: "shared-embed" },
      after: { provider: "ollama", model: "shared-embed" },
    },
    {
      change: "provider settings",
      before: { provider: "gemini", model: "first-embed", outputDimensionality: 256 },
      after: { provider: "gemini", model: "first-embed", outputDimensionality: 768 },
    },
  ];

  it.each(
    combinedChanges.flatMap((entry) =>
      ["succeeds", "fails"].map((outcome) => Object.assign({ outcome }, entry)),
    ),
  )(
    "waits when an upgrade changes the format and $change and the rebuild $outcome",
    async ({ before, after, outcome }) => {
      providerFixture.localWeightsSha256 = "a".repeat(64);
      const { dbPath } = await publish({ ...before, cacheEnabled: false });
      const db = new DatabaseSync(dbPath!);
      db.prepare(
        "UPDATE memory_index_meta SET value = json_set(value, '$.chunkingVersion', ?) WHERE key = 'memory_index_meta_v1'",
      ).run(MEMORY_CHUNKING_VERSION - 1);
      db.close();
      providerFixture.localWeightsSha256 = "b".repeat(64);
      const manager = await getFreshManager(createCfg({ ...after, cacheEnabled: false }));
      if (outcome === "succeeds") {
        expect(await manager.search("alphasignal")).toContainEqual(
          expect.objectContaining({ path: "memory/2026-01-12.md", textScore: 0 }),
        );
        expect(manager.status().custom?.indexIdentity).toEqual({ status: "valid" });
        return;
      }
      const openShadow = vi
        .spyOn(MemoryIndexDatabase, "openShadow")
        .mockRejectedValue(new Error("disk I/O error"));
      try {
        expectAlpha(await manager.search("alpha"));
        expect(openShadow).toHaveBeenCalled();
      } finally {
        openShadow.mockRestore();
      }
      expect(resolveMemoryIndexIdentityDiagnostic(manager.status())).toMatchObject({
        chunkingVersionOnly: true,
      });
    },
  );

  it("uses the current weights when an indexed model is restored during a rebuild", async () => {
    const cfg = { provider: "local" as const, model: "local-embed", cacheEnabled: false };
    const original = "a".repeat(64);
    providerFixture.localWeightsSha256 = original;
    await publish(cfg);
    const indexedBatches = providerFixture.embedBatchCalls;
    const changed = new AbortController();
    providerFixture.localWeightsSha256 = "b".repeat(64);
    providerFixture.localWeightsChanged = changed.signal;
    providerFixture.beforeEmbedBatch = async () => {
      providerFixture.beforeEmbedBatch = null;
      providerFixture.localWeightsSha256 = original;
      providerFixture.localWeightsChanged = undefined;
      changed.abort();
      changed.signal.throwIfAborted();
    };
    const manager = await getFreshManager(createCfg(cfg));
    expectAlpha(await manager.search("alphasignal"));
    const status = manager.status();
    expect(status).toMatchObject({
      provider: "local",
      custom: { indexIdentity: { status: "valid" } },
    });
    expect(status.lastSyncError).toBeUndefined();
    expect(providerFixture.embedBatchCalls).toBe(indexedBatches);
  });

  it("keeps probing the configured provider when the published index matches it", async () => {
    const params = { fallback: "fallback-provider" } as const;
    await publish(params);

    const statusManager = await getFreshManager(createCfg(params));
    const probe = await statusManager.probeEmbeddingAvailability();
    const status = statusManager.status();

    expect(probe.ok).toBe(true);
    expect(status.provider).toBe("mock");
    expect(status.custom?.providerState).toMatchObject({ mode: "active" });
  });

  it("publishes a new file when incremental CLI indexing switches to fallback", async () => {
    const params = { fallback: "fallback-provider" } as const;
    await publish(params);
    await fs.writeFile(path.join(fixture.paths.memory, "new.md"), "Beta memory line.");
    const manager = await getFreshManager(createCfg(params), "cli", true);
    providerFixture.beforeEmbedBatch = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(providerFixture.createLocalWorkerExitError())
      .mockResolvedValue(undefined);

    await manager.sync({ reason: "cli" });

    expect(manager.status()).toMatchObject({
      provider: "fallback-provider",
      files: 2,
      dirty: false,
    });
    await expect(manager.search("beta")).resolves.toEqual(
      expect.arrayContaining([expect.objectContaining({ path: "memory/new.md" })]),
    );
  });

  it("rebuilds with fallback provider during explicit identity repair", async () => {
    await publish({ model: "old-embed" });

    const manager = await getFreshManager(
      createCfg({ model: "new-embed", fallback: "fallback-provider" }),
    );
    expect(manager.status().dirty).toBe(true);
    const fields = fieldsOf(manager);
    fields.providerInitialized = true;
    fields.provider = failedProvider("mock", "new-embed");

    await manager.sync({ reason: "cli" });

    expect(manager.status().dirty).toBe(false);
    expectFallback(manager);
    await expect(manager.search("alpha")).resolves.not.toStrictEqual([]);
  });

  it("adopts a configured fallback index published by detached maintenance", async () => {
    const cfg = createCfg({
      fallback: "fallback-provider",
      model: "new-embed",
    });
    const maintenanceManager = await getFreshManager(cfg);
    const maintenanceFields = fieldsOf(maintenanceManager);
    maintenanceFields.providerInitialized = true;
    maintenanceFields.provider = failedProvider("mock", "new-embed");
    await maintenanceManager.sync({ reason: "search", force: true });
    expect(maintenanceManager.status()).toMatchObject({
      provider: "fallback-provider",
      model: "fallback-provider-embed",
      custom: { indexIdentity: { status: "valid" } },
    });
    await maintenanceManager.close?.();

    const manager = await getFreshManager(cfg);
    Reflect.set(manager, "dirty", false);
    const callsBeforeSearch = providerFixture.providerCalls.length;

    const results = await manager.search("alpha");

    expect(results).not.toStrictEqual([]);
    expect(providerFixture.providerCalls.slice(callsBeforeSearch)).toContainEqual(
      expect.objectContaining({ provider: "fallback-provider" }),
    );
    expectFallback(manager);
  });

  it("reinitializes the configured provider after probe-time local degradation", async () => {
    const manager = await getPersistentManager(createCfg({ fallback: "fallback-provider" }));

    await manager.sync({ reason: "test" });
    fieldsOf(manager).provider = failedProvider("local", "mock-embed");
    const callsBeforeSearch = providerFixture.providerCalls.length;

    await expect(manager.probeEmbeddingAvailability()).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining("Local embedding worker exited"),
    });

    const results = await manager.search("alpha");

    expect(results.length).toBeGreaterThan(0);
    expect(
      providerFixture.providerCalls.slice(callsBeforeSearch).map((call) => call.provider),
    ).toContain("openai");
    expect(fieldsOf(manager).provider?.id).toBe("mock");
  });

  it("clears identity dirty after status resolves the indexed fallback provider", async () => {
    await publish({
      provider: "fallback-provider",
      model: "new-embed",
    });

    const cfg = createCfg({
      fallback: "fallback-provider",
      model: "new-embed",
    });
    const manager = await getFreshManager(cfg, "status");
    try {
      expect(manager.status().dirty).toBe(true);

      const fields = fieldsOf(manager);
      fields.provider = makeProvider("fallback-provider", "new-embed");
      fields.providerRuntime = {
        id: "fallback-provider",
        cacheKeyData: {
          provider: "fallback-provider",
          baseUrl: "https://generativelanguage.googleapis.com/v1beta",
          model: "new-embed",
          headers: [],
        },
      };
      fields.providerInitialized = true;
      fields.providerKey = fields.computeProviderKey();

      expect(manager.status().dirty).toBe(false);
      expect(manager.status().custom?.indexIdentity).toEqual({ status: "valid" });
    } finally {
      await manager.close?.();
    }
  });

  it("exposes already-created local runtime facts without probing embeddings", async () => {
    const manager = await getFreshManager(createCfg({}), "status");
    const getRuntimeFacts = vi.fn(() => ({
      engine: "llama.cpp" as const,
      state: "ready" as const,
      backend: "cuda" as const,
      buildType: "prebuilt" as const,
      deviceNames: ["NVIDIA Test GPU"],
      offload: { supported: true, offloadedLayers: 24, totalLayers: 24 },
      context: { requestedSize: 4096 },
    }));
    const provider: MemoryEmbeddingProvider = {
      id: "local",
      model: "test-model.gguf",
      embed: vi.fn(async () => [1, 0, 0, 0]),
      embedBatch: vi.fn<MemoryEmbeddingProvider["embedBatch"]>(async (texts) =>
        texts.map(() => [1, 0, 0, 0]),
      ),
    };
    Object.defineProperty(provider, Symbol.for("openclaw.localEmbeddingRuntimeFacts"), {
      value: getRuntimeFacts,
    });
    fieldsOf(manager).provider = provider;

    expect(manager.status().custom?.llamaCppRuntime).toMatchObject({
      state: "ready",
      backend: "cuda",
      deviceNames: ["NVIDIA Test GPU"],
      offload: { offloadedLayers: 24, totalLayers: 24 },
      context: { requestedSize: 4096 },
    });
    expect(getRuntimeFacts).toHaveBeenCalledTimes(1);
  });

  it("fails fast instead of searching FTS when an explicit provider is unavailable", async () => {
    providerFixture.forceNoProvider = true;

    const manager = await getFreshManager(createCfg({ provider: "openai", minScore: 0.35 }));
    await expect(manager.search("Alpha")).rejects.toThrow(
      /Memory search unavailable: embedding provider "openai" is configured but unavailable\.[\s\S]*agentId=main purpose=default[\s\S]*registeredMemoryEmbeddingProviders=openai-compatible/,
    );
    await expect(manager.sync({ reason: "test" })).rejects.toThrow(
      /Memory sync unavailable: embedding provider "openai" is configured but unavailable\./,
    );
    providerFixture.forceNoProvider = false;
    await manager.sync({ reason: "test", force: true });
    const results = await manager.search("Alpha");
    expect(results.length).toBeGreaterThan(0);
  });

  it("fails fast instead of returning FTS when an explicit provider is lost at runtime", async () => {
    const manager = await getFreshManager(createCfg({ provider: "openai", minScore: 0.35 }));
    try {
      await manager.sync({ reason: "test", force: true });
      fieldsOf(manager).provider = null;

      await expect(manager.search("Alpha")).rejects.toThrow(
        /Memory search unavailable: embedding provider "openai" is configured but unavailable\./,
      );
    } finally {
      await manager.close?.();
    }
  });
});
