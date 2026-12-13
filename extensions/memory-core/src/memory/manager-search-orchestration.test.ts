import fs from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import type { MemoryEmbeddingProvider } from "openclaw/plugin-sdk/memory-core-host-engine-embeddings";
import {
  DatabaseSearchCapabilityUnavailableError,
  encodeMemoryEmbedding,
  INVALID_PROJECT_ANNOTATION_KEY,
  loadSqliteVecExtension,
} from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import { resolveRuntimeWorkerUrl, WorkerTaskPool } from "openclaw/plugin-sdk/process-runtime";
import { describe, expect, it, vi } from "vitest";
import { recordMemoryEntryOrigins } from "../memory-entry-origins.js";
import { forgetMemoryEntries } from "../memory-forget.js";
import { memoryCpuProcessEntrypoints } from "./manager-cpu-entrypoints.js";
import * as memoryCpuWorkerRuntime from "./manager-cpu-worker-runtime.js";
import {
  createManagerIndexFixture,
  holdMemoryTestOperation as hold,
  memoryIndexFixtureWriter,
} from "./manager-index.test-support.js";
import { insertKeywordFixture } from "./manager-search.test-support.js";

const memoryWarnings = vi.hoisted(() => vi.fn());
vi.mock("openclaw/plugin-sdk/memory-core-host-engine-foundation", async (original) => {
  const actual =
    await original<typeof import("openclaw/plugin-sdk/memory-core-host-engine-foundation")>();
  return {
    ...actual,
    createSubsystemLogger: (...args: Parameters<typeof actual.createSubsystemLogger>) => {
      const logger = actual.createSubsystemLogger(...args);
      return args[0] === "memory"
        ? { ...logger, warn: (...warnArgs: unknown[]) => void memoryWarnings(...warnArgs) }
        : logger;
    },
  };
});

const memory = await import("./index.js");
const { MemoryIndexManager } = await import("./manager.js");

describe("memory index", () => {
  const fixture = createManagerIndexFixture(memory);
  const { provider: providerFixture } = fixture;
  const {
    createConfig: createCfg,
    getFreshManager,
    getPersistentManager,
    seedSessionTranscript: seedMemoryIndexSessionTranscript,
  } = fixture;
  type Manager = Awaited<ReturnType<typeof getPersistentManager>>;
  type MaintenanceFields = {
    runInPlaceReindex: (params: unknown) => Promise<void>;
    syncMemoryFiles: (params: { needsFullReindex: boolean }) => Promise<unknown>;
  };
  type ServingFields = {
    dirty: boolean;
    memoryFullRetryDirty: boolean;
    awaitManagerIdle: () => Promise<void>;
    syncPublishedIndexInBackground: (params: { reason: string }) => Promise<void>;
    waitForEmbeddingRetry: (delayMs: number, action: string) => Promise<void>;
  };
  const serving = (manager: Manager) => manager as unknown as ServingFields;
  const provider = (manager: Manager) =>
    (manager as unknown as { provider: MemoryEmbeddingProvider }).provider;
  function markDirty(manager: Manager) {
    Object.assign(serving(manager), { dirty: true, memoryFullRetryDirty: true });
  }
  async function syncedManager(options: Parameters<typeof createCfg>[0] = {}, force?: true) {
    const manager = await getPersistentManager(createCfg(options));
    await manager.sync({ reason: "test", force });
    return manager;
  }
  function keywordConfig(options: Parameters<typeof createCfg>[0] = {}) {
    providerFixture.forceNoProvider = true;
    return createCfg({ provider: "none", minScore: 0, ...options });
  }
  async function syncedKeyword(options: Parameters<typeof createCfg>[0] = {}) {
    const manager = await getPersistentManager(keywordConfig(options));
    await manager.sync({ reason: "test", force: true });
    return manager;
  }
  const matchingHit = (
    fields: Partial<Awaited<ReturnType<Manager["search"]>>[number]> = {
      path: "memory/2026-01-12.md",
    },
  ) => expect.arrayContaining([expect.objectContaining(fields)]);
  function expectFixtureHit(results: Awaited<ReturnType<Manager["search"]>>) {
    expect(results).toEqual(matchingHit());
  }
  function interceptMaintenance(visit: (manager: Manager) => void | Promise<void>) {
    const get = MemoryIndexManager.get.bind(MemoryIndexManager);
    return vi.spyOn(MemoryIndexManager, "get").mockImplementation(async (params) => {
      const acquired = await get(params);
      if (params.purpose === "maintenance" && acquired) {
        await visit(acquired);
      }
      return acquired;
    });
  }
  function interceptMemorySync(manager: Manager, after: () => Promise<void>) {
    const fields = manager as unknown as MaintenanceFields;
    const sync = fields.syncMemoryFiles.bind(manager);
    return vi.spyOn(fields, "syncMemoryFiles").mockImplementation(async (params) => {
      const result = await sync(params);
      await after();
      return result;
    });
  }
  function pauseMaintenance(observeReindex = false) {
    const operation = hold(() => undefined);
    const state = { closed: false, fields: undefined as MaintenanceFields | undefined };
    const spy = interceptMaintenance((manager) => {
      state.fields = manager as unknown as MaintenanceFields;
      if (observeReindex) {
        vi.spyOn(state.fields, "runInPlaceReindex");
      }
      const close = manager.close.bind(manager);
      vi.spyOn(manager, "close").mockImplementation(async () => {
        await close();
        state.closed = true;
      });
      interceptMemorySync(manager, operation.run);
    });
    return { ready: operation.entered, release: operation.release, state, spy };
  }
  const awaitIdle = (manager: Manager) => serving(manager).awaitManagerIdle();
  const searchSync = (manager: Manager) =>
    serving(manager).syncPublishedIndexInBackground({ reason: "search" });
  const writeMemory = (name: string, content: string) =>
    fs.writeFile(path.join(fixture.paths.memory, name), content);
  function insertSessionCandidates(
    database: DatabaseSync,
    params: {
      count: number;
      prefix: string;
      text: string;
      embedding?: Uint8Array;
      insertVector?: ReturnType<DatabaseSync["prepare"]>;
      pathForIndex?: (index: number) => string;
    },
  ) {
    const embedding = params.embedding;
    const updateEmbedding = embedding
      ? database.prepare("UPDATE memory_index_chunks SET embedding = ? WHERE id = ?")
      : undefined;
    for (let index = 0; index < params.count; index += 1) {
      const id = `${params.prefix}-${index}`;
      insertKeywordFixture(database, {
        id,
        path: params.pathForIndex?.(index) ?? `sessions/main/${params.prefix}-${index}.jsonl`,
        source: "sessions",
        text: params.text,
      });
      if (embedding && updateEmbedding) {
        updateEmbedding.run(embedding, id);
      }
      params.insertVector?.run(id, "[0,0,0,1]");
    }
  }

  it("propagates CLI capability failures before retrying bootstrap", async () => {
    const manager = await getFreshManager(createCfg({}), "cli");
    const failure = new DatabaseSearchCapabilityUnavailableError("vector", "pgvector is missing");
    using sync = vi
      .spyOn(manager as unknown as MaintenanceFields, "syncMemoryFiles")
      .mockRejectedValueOnce(failure);
    await expect(manager.search("alpha")).rejects.toBe(failure);
    expect(sync).toHaveBeenCalledOnce();
  });

  it.each(["bootstrap", "recovery"])("keeps nested %s failure details redacted", async (mode) => {
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    const manager = await getPersistentManager(keywordConfig());
    const failure = new Error("memory index maintenance failed", {
      cause: Object.assign(new Error("database is not open; password=memory-warning-secret"), {
        code: "ERR_INVALID_STATE",
      }),
    });
    const sync = vi
      .spyOn(MemoryIndexManager.prototype as unknown as MaintenanceFields, "syncMemoryFiles")
      .mockRejectedValue(failure);
    try {
      memoryWarnings.mockClear();
      if (mode === "recovery") {
        await vi.advanceTimersByTimeAsync(300_000);
        await awaitIdle(manager);
      } else {
        await expect(manager.search("zebra", { minScore: 0 })).resolves.toEqual([]);
      }
      const warning = memoryWarnings.mock.calls
        .map((call) => String(call[0]))
        .find((message) =>
          message.startsWith(
            mode === "recovery"
              ? "memory session update failed:"
              : "memory sync failed (search-bootstrap):",
          ),
        );
      expect(warning).toContain("memory index maintenance failed");
      expect(warning).toContain("database is not open");
      expect(warning).toContain("ERR_INVALID_STATE");
      expect(warning).not.toContain("memory-warning-secret");
    } finally {
      sync.mockRestore();
    }
  });

  it("reuses published facts across searches and observes the next publication", async () => {
    const manager = await getPersistentManager(keywordConfig());
    const publishedPath = path.join(fixture.paths.memory, "published.md");
    await fs.writeFile(publishedPath, "orchid publication canary");
    await manager.sync({ reason: "test", force: true });
    const first = await manager.search("orchid", { minScore: 0 });
    expect(first).toEqual(matchingHit({ path: "memory/published.md" }));
    using reads = vi.spyOn(memoryCpuWorkerRuntime, "runMemoryIndexRead");
    using keyword = vi.spyOn(memoryCpuWorkerRuntime, "runMemoryKeywordSearch");
    using state = vi.spyOn(memoryCpuWorkerRuntime, "runMemoryIndexState");
    expect(await manager.search("orchid", { minScore: 0 })).toEqual(first);
    expect(await manager.search("orchid", { minScore: 0 })).toEqual(first);
    expect(reads.mock.calls.filter(([, command]) => command.type === "index.facts")).toEqual([]);
    expect(state).not.toHaveBeenCalled();
    expect(keyword.mock.calls.map((call) => call[3])).toEqual([false, false]);

    await fs.writeFile(publishedPath, "iris publication canary");
    await manager.sync({ reason: "test" });
    expect(await manager.search("iris publication canary", { minScore: 0 })).toEqual(
      matchingHit({ path: "memory/published.md" }),
    );
  });

  it("invalidates keyword snapshots before changing the fallback provider", async () => {
    const manager = await syncedManager({ fallback: "fallback-provider", minScore: 0 });
    const fallbackGate = createDeferred<void>();
    const query = hold(() => {
      throw new Error("embedding provider failed");
    });
    providerFixture.providerInitGate = fallbackGate.promise;
    const querySpy = vi.spyOn(provider(manager), "embed").mockImplementation(query.run);
    const snapshots: Array<Awaited<ReturnType<typeof manager.search>> | null> = [];
    const search = manager.search("zebra", {
      maxResults: 1,
      minScore: 0,
      onPartialResults: (results) => snapshots.push(results),
    });
    try {
      await query.entered;
      expect(snapshots).toEqual([[expect.objectContaining({ path: "memory/2026-01-12.md" })]]);
      query.release();
      await vi.waitFor(() =>
        expect(providerFixture.providerCalls.at(-1)?.provider).toBe("fallback-provider"),
      );
      expect(snapshots.at(-1)).toBeNull();
    } finally {
      query.release();
      fallbackGate.resolve();
      await search.catch(() => undefined);
      querySpy.mockRestore();
      providerFixture.providerInitGate = null;
    }
  });

  it("rejects a query whose dimensions no longer match the index", async () => {
    const manager = await syncedManager({ provider: "openai" }, true);
    const query = vi.spyOn(provider(manager), "embed").mockResolvedValue([1, 1, 1, 1, 1, 1]);

    await expect(manager.search("alpha")).rejects.toThrow(
      "query embedding has 6 dimensions, but the memory index expects 4",
    );
    expect(query).toHaveBeenCalledTimes(1);

    query.mockRestore();
    expectFixtureHit(await manager.search("alpha"));
  });

  // An all-zero query embedding skips vector recall; that must be visible
  // in the Gateway log instead of silently returning keyword-only results.
  it("warns when the query embedding is all zeros and keeps keyword results", async () => {
    const manager = await syncedManager({ provider: "openai", minScore: 0 }, true);
    const query = vi.spyOn(provider(manager), "embed").mockResolvedValue([0, 0, 0, 0]);
    memoryWarnings.mockClear();

    expectFixtureHit(await manager.search("alpha"));
    expect(memoryWarnings.mock.calls.map((call) => String(call[0]))).toEqual([
      "memory search: query embedding from mock is all zeros; vector recall skipped; check the embedding service and retry",
    ]);

    query.mockRestore();
    memoryWarnings.mockClear();
    expectFixtureHit(await manager.search("alpha"));
    expect(memoryWarnings).not.toHaveBeenCalled();
  });

  it("keeps configured provider fallback available after query dimension drift", async () => {
    const manager = await syncedManager(
      { provider: "openai", fallback: "fallback-provider" },
      true,
    );
    vi.spyOn(provider(manager), "embed").mockResolvedValue([1, 0]);

    expect(await manager.search("alpha")).toEqual([]);
    expect(manager.status().provider).toBe("fallback-provider");
    await manager.sync({ reason: "test", force: true });
    expectFixtureHit(await manager.search("alpha"));
  });

  it("falls back to keyword results after bounded query embedding retries are exhausted with unset provider", async () => {
    const manager = await syncedManager();
    using query = vi
      .spyOn(provider(manager), "embed")
      .mockRejectedValue(new Error("TypeError: fetch failed | other side closed"));
    serving(manager).waitForEmbeddingRetry = async () => {};
    expectFixtureHit(await manager.search("alpha"));
    expect(query).toHaveBeenCalledTimes(3);
  });

  it("keeps a healthy local provider active when the caller cancels search", async () => {
    const manager = await syncedManager();
    const close = vi.fn(async () => {});
    const embed = vi.fn(async () => [1, 0, 0, 0]);
    const fields = manager as unknown as {
      provider: MemoryEmbeddingProvider;
      providerKey: string;
      providerLifecycle: { mode: "active"; providerId: string };
      computeProviderKey: () => string;
    };
    fields.provider = {
      id: "local",
      model: "mock-embed",
      embed,
      embedBatch: async (texts) => texts.map(() => [1, 0, 0, 0]),
      close,
    };
    fields.providerLifecycle = { mode: "active", providerId: "local" };
    fields.providerKey = fields.computeProviderKey();
    await manager.sync({ reason: "test", force: true });

    const abortReason = new Error("memory search was cancelled");
    await expect(
      manager.search("alpha", { signal: AbortSignal.abort(abortReason) }),
    ).rejects.toMatchObject({ cause: abortReason });

    expect(manager.status()).toMatchObject({
      provider: "local",
      custom: {
        providerState: { mode: "active", providerId: "local" },
        providerUnavailableReason: undefined,
      },
    });
    await expect(manager.search("alpha")).resolves.not.toStrictEqual([]);
    expect(embed).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();
  });

  it("rejects admitted keyword cancellation before embedding", async () => {
    const manager = await syncedManager({ minScore: 0 });
    const caller = new AbortController();
    const abortReason = new Error("caller stopped keyword memory search");
    const runKeywordSearch = memoryCpuWorkerRuntime.runMemoryKeywordSearch;
    using keywordSpy = vi
      .spyOn(memoryCpuWorkerRuntime, "runMemoryKeywordSearch")
      .mockImplementationOnce((...args) => {
        const pending = runKeywordSearch(...args);
        caller.abort(abortReason);
        return pending;
      });
    const embeddingCalls = providerFixture.embedQueryCalls;

    await expect(
      manager.search("zebra", { signal: caller.signal, lexicalOnly: false }),
    ).rejects.toBe(abortReason);
    expect(keywordSpy).toHaveBeenCalledTimes(1);
    expect(providerFixture.embedQueryCalls).toBe(embeddingCalls);
    expectFixtureHit(await manager.search("zebra", { lexicalOnly: false }));
  });

  it.each(["bootstrap", "vector"])(
    "rejects %s retrieval when shared worker admission is full and recovers after drain",
    async (mode) => {
      const cfg = createCfg({ vectorEnabled: false, minScore: 0 });
      const manager = await getPersistentManager(cfg);
      if (mode !== "bootstrap") {
        await manager.sync({ reason: "test" });
      }
      const capacityOwner = new WorkerTaskPool({
        workerUrl: resolveRuntimeWorkerUrl(memoryCpuProcessEntrypoints.search),
        maxWorkers: 1,
        sharedCompute: true,
      });
      const preparation = createDeferred<never>();
      let accepted: Promise<PromiseSettledResult<unknown>[]> = Promise.resolve([]);
      const occupyAdmission = () => {
        accepted = Promise.allSettled(
          Array.from({ length: 128 }, () => capacityOwner.run(() => preparation.promise, {})),
        );
      };
      if (mode === "vector") {
        providerFixture.beforeEmbedQuery = async () => {
          occupyAdmission();
        };
      } else {
        occupyAdmission();
      }
      using vectorSearch = vi.spyOn(memoryCpuWorkerRuntime, "runMemoryVectorFallback");
      const query = mode === "vector" ? "alpha zebra" : "zebra";
      const embeddingCalls = providerFixture.embedQueryCalls;
      try {
        await expect(manager.search(query, { lexicalOnly: false })).rejects.toMatchObject({
          name: "WorkerTaskError",
          code: "overloaded",
        });
        if (mode === "vector") {
          expect(providerFixture.embedQueryCalls).toBe(embeddingCalls + 1);
          expect(vectorSearch).toHaveBeenCalledOnce();
        } else {
          expect(providerFixture.embedQueryCalls).toBe(embeddingCalls);
        }
      } finally {
        providerFixture.beforeEmbedQuery = null;
        const closed = capacityOwner.close();
        preparation.reject(new Error("release test capacity"));
        await closed;
        await accepted;
      }
      expectFixtureHit(await manager.search(query, { lexicalOnly: false }));
    },
  );

  it("rejects caller cancellation during hybrid fallback scanning", async () => {
    const manager = await syncedManager({ minScore: 0, vectorEnabled: false });

    const caller = new AbortController();
    const abortReason = new Error("caller stopped hybrid memory search");
    const runVectorFallback = memoryCpuWorkerRuntime.runMemoryVectorFallback;
    {
      using vectorSpy = vi
        .spyOn(memoryCpuWorkerRuntime, "runMemoryVectorFallback")
        .mockImplementationOnce((...args) => {
          const pending = runVectorFallback(...args);
          caller.abort(abortReason);
          return pending;
        });
      await expect(manager.search("alpha", { signal: caller.signal })).rejects.toBe(abortReason);
      expect(vectorSpy).toHaveBeenCalledTimes(1);
    }

    expectFixtureHit(await manager.search("alpha"));

    const unavailable = vi
      .spyOn(memoryCpuWorkerRuntime, "runMemoryVectorFallback")
      .mockRejectedValueOnce(new Error("vector store unavailable"));
    try {
      expectFixtureHit(await manager.search("alpha"));
    } finally {
      unavailable.mockRestore();
    }
  });

  it("keeps zero-hit keyword fallback in one provider-backed worker request", async () => {
    const manager = await syncedManager({ minScore: 0.35 });

    using keywordSpy = vi.spyOn(memoryCpuWorkerRuntime, "runMemoryKeywordSearch");
    const partialResults = vi.fn();

    const results = await manager.search(
      "zebra project router gateway session transcript approval command owner workspace token budget retry queue",
      { maxResults: 5, onPartialResults: partialResults },
    );

    expect(results.length).toBeGreaterThan(0);
    expect(results[0]?.path).toContain("memory/2026-01-12.md");
    expect(results.length).toBeLessThanOrEqual(5);
    expect(partialResults).toHaveBeenCalledWith(matchingHit());
    expect(keywordSpy).toHaveBeenCalledTimes(1);
  });

  it("keeps remember-only session transcripts out of ordinary manager searches", async () => {
    const manager = await getFreshManager(keywordConfig({ rememberAcrossConversations: true }));
    if (!manager.status().fts?.available) {
      return;
    }

    await seedMemoryIndexSessionTranscript({
      sessionId: "remember-only",
      messages: [
        {
          role: "assistant",
          timestamp: "2026-04-07T15:25:04.113Z",
          content: "Recall-only canary is NEBULA-47.",
        },
      ],
    });

    await manager.sync({ reason: "test", force: true });

    const query = "Recall-only canary NEBULA-47";
    await expect(manager.search(query, { minScore: 0 })).resolves.toEqual([]);
    const trustedResults = await manager.search(query, {
      minScore: 0,
      sources: ["sessions"],
    });
    expect(trustedResults[0]?.source).toBe("sessions");
  });

  it("protects a memory candidate before a saturated mixed-source cutoff", async () => {
    const manager = await syncedKeyword({ sources: ["memory", "sessions"], sessionMemory: true });
    const database = memoryIndexFixtureWriter(manager);
    const marker = "mixed source cutoff canary";
    insertSessionCandidates(database, { count: 200, prefix: "session-crowding", text: marker });
    insertKeywordFixture(database, {
      id: "memory-crowding-survivor",
      path: "memory/crowding-survivor.md",
      text: `${marker} ${"filler ".repeat(200)}`,
    });

    await expect(manager.search(marker, { maxResults: 1, minScore: 0 })).resolves.toEqual([
      expect.objectContaining({
        path: "memory/crowding-survivor.md",
        source: "memory",
      }),
    ]);

    database
      .prepare("UPDATE memory_index_sources SET mtime = ? WHERE source = 'sessions'")
      .run(Date.now());
    await expect(manager.search(marker, { maxResults: 1, minScore: 0 })).resolves.toEqual([
      expect.objectContaining({ source: "sessions" }),
    ]);
    const dominantSessions = await manager.search(marker, { maxResults: 200, minScore: 0 });
    expect(dominantSessions).toHaveLength(200);
    expect(dominantSessions.every((entry) => entry.source === "sessions")).toBe(true);
  });

  it("protects a source after body and path candidates overflow their shared cutoff", async () => {
    const manager = await syncedKeyword({ sources: ["memory", "sessions"], sessionMemory: true });
    const database = memoryIndexFixtureWriter(manager);
    const marker = "combined branch cutoff canary";
    insertSessionCandidates(database, {
      count: 120,
      prefix: "combined-body",
      text: marker,
    });
    insertSessionCandidates(database, {
      count: 120,
      prefix: "combined-path",
      text: "unrelated body",
      pathForIndex: (index) => `sessions/main/${marker} ${String(index).padStart(3, "0")}.md`,
    });
    insertKeywordFixture(database, {
      id: "combined-branch-memory-survivor",
      path: "memory/combined-branch-survivor.md",
      text: `${marker} ${"filler ".repeat(200)}`,
    });
    using keywordSearch = vi.spyOn(memoryCpuWorkerRuntime, "runMemoryKeywordSearch");

    const results = await manager.search(marker, { maxResults: 1, minScore: 0 });

    expect(results).toEqual([
      expect.objectContaining({
        path: "memory/combined-branch-survivor.md",
        source: "memory",
      }),
    ]);
    expect(keywordSearch).toHaveBeenCalledTimes(2);
  });

  it.each([
    { name: "strict AND", sessionText: "alpha beta", expectedSource: "sessions" },
    { name: "relaxed fallback", sessionText: "alpha", expectedSource: "memory" },
  ])(
    "keeps a protected keyword lane in the global $name mode",
    async ({ sessionText, expectedSource }) => {
      const manager = await syncedKeyword({ sources: ["memory", "sessions"], sessionMemory: true });
      const database = memoryIndexFixtureWriter(manager);
      insertSessionCandidates(database, {
        count: 200,
        prefix: `keyword-mode-${expectedSource}`,
        text: sessionText,
      });
      insertKeywordFixture(database, {
        id: `keyword-mode-memory-${expectedSource}`,
        path: `memory/keyword-mode-${expectedSource}.md`,
        text: "alpha",
      });
      using keywordSearch = vi.spyOn(memoryCpuWorkerRuntime, "runMemoryKeywordSearch");

      const results = await manager.search("alpha beta", { maxResults: 1, minScore: 0 });

      expect(results).toEqual([expect.objectContaining({ source: expectedSource })]);
      expect(keywordSearch).toHaveBeenCalledTimes(2);
    },
  );

  it.each([
    { name: "fallback", vectorEnabled: false },
    { name: "native KNN", vectorEnabled: true },
  ])(
    "protects a semantic memory candidate before a saturated $name cutoff",
    async ({ vectorEnabled }) => {
      const manager = await syncedManager({
        sources: ["memory", "sessions"],
        sessionMemory: true,
        minScore: 0,
        vectorEnabled,
      });
      const database = memoryIndexFixtureWriter(manager);
      const embedding = encodeMemoryEmbedding([0, 0, 0, 1]);
      if (vectorEnabled) {
        const loaded = await loadSqliteVecExtension({ db: database });
        expect(loaded.ok, loaded.error).toBe(true);
      }
      const insertVector = vectorEnabled
        ? database.prepare("INSERT INTO memory_index_chunks_vec (id, embedding) VALUES (?, ?)")
        : undefined;
      insertSessionCandidates(database, {
        count: 200,
        prefix: "semantic-session-crowding",
        text: "unrelated body",
        embedding,
        insertVector,
      });
      insertKeywordFixture(database, {
        id: "semantic-memory-crowding-survivor",
        path: "memory/semantic-crowding-survivor.md",
      });
      database
        .prepare("UPDATE memory_index_chunks SET embedding = ? WHERE id = ?")
        .run(embedding, "semantic-memory-crowding-survivor");
      insertVector?.run("semantic-memory-crowding-survivor", "[0,0,0,1]");
      if (vectorEnabled) {
        expect(manager.status().vector?.storeAvailable).toBe(true);
      }
      const embeddingCalls = providerFixture.embedQueryCalls;
      using keywordSearch = vi.spyOn(memoryCpuWorkerRuntime, "runMemoryKeywordSearch");
      using fallbackSearch = vi.spyOn(memoryCpuWorkerRuntime, "runMemoryVectorFallback");
      const fields = manager as unknown as {
        searchVector: (...args: unknown[]) => Promise<unknown>;
      };
      using vectorSearch = vi.spyOn(fields, "searchVector");

      await expect(manager.search("audio", { maxResults: 1, minScore: 0 })).resolves.toEqual([
        expect.objectContaining({
          path: "memory/semantic-crowding-survivor.md",
          source: "memory",
        }),
      ]);
      expect(providerFixture.embedQueryCalls).toBe(embeddingCalls + 1);
      expect(keywordSearch).toHaveBeenCalledOnce();
      expect(vectorSearch).toHaveBeenCalledTimes(2);
      expect(fallbackSearch).toHaveBeenCalledTimes(vectorEnabled ? 0 : 2);
    },
  );

  it("bounds one protected probe per saturated retrieval modality", async () => {
    const manager = await syncedManager({
      sources: ["memory", "sessions"],
      sessionMemory: true,
      minScore: 0,
      vectorEnabled: false,
    });
    const database = memoryIndexFixtureWriter(manager);
    const embedding = encodeMemoryEmbedding([0, 0, 0, 1]);
    insertSessionCandidates(database, {
      count: 200,
      prefix: "dual-lane-session",
      text: "audio",
      embedding,
    });
    insertKeywordFixture(database, {
      id: "dual-lane-memory-survivor",
      path: "memory/dual-lane-survivor.md",
      text: "audio",
    });
    database
      .prepare("UPDATE memory_index_chunks SET embedding = ? WHERE id = ?")
      .run(embedding, "dual-lane-memory-survivor");
    const embeddingCalls = providerFixture.embedQueryCalls;
    using keywordSearch = vi.spyOn(memoryCpuWorkerRuntime, "runMemoryKeywordSearch");
    const fields = manager as unknown as {
      searchVector: (...args: unknown[]) => Promise<unknown>;
    };
    using vectorSearch = vi.spyOn(fields, "searchVector");

    await expect(manager.search("audio", { maxResults: 1, minScore: 0 })).resolves.toEqual([
      expect.objectContaining({ source: "memory" }),
    ]);
    expect(providerFixture.embedQueryCalls).toBe(embeddingCalls + 1);
    expect(keywordSearch).toHaveBeenCalledTimes(2);
    expect(vectorSearch).toHaveBeenCalledTimes(2);
  });

  it("keeps one completed lexical partial while a protected lane settles", async () => {
    const manager = await syncedManager({
      sources: ["memory", "sessions"],
      sessionMemory: true,
      minScore: 0,
      vectorEnabled: false,
    });
    const database = memoryIndexFixtureWriter(manager);
    const marker = "partial source cutoff canary";
    insertSessionCandidates(database, { count: 200, prefix: "partial-session", text: marker });
    insertKeywordFixture(database, {
      id: "partial-memory-survivor",
      path: "memory/partial-survivor.md",
      text: marker,
    });
    const partials: Array<Awaited<ReturnType<typeof manager.search>> | null> = [];
    const embedding = hold(() => undefined);
    providerFixture.beforeEmbedQuery = embedding.run;
    const search = manager.search(marker, {
      maxResults: 1,
      minScore: 0,
      onPartialResults: (partial) => partials.push(partial),
    });
    try {
      await embedding.entered;
      expect(partials).toEqual([[expect.objectContaining({ source: "memory" })]]);
      embedding.release();
      expect(await search).toEqual([expect.objectContaining({ source: "memory" })]);
      expect(partials).toEqual([[expect.objectContaining({ source: "memory" })]]);
    } finally {
      providerFixture.beforeEmbedQuery = null;
      embedding.release();
      await search.catch(() => undefined);
    }
  });

  it("replaces an empty invalid global partial with a valid protected-lane partial", async () => {
    const manager = await syncedManager({
      sources: ["memory", "sessions"],
      sessionMemory: true,
      minScore: 0,
      vectorEnabled: false,
    });
    const database = memoryIndexFixtureWriter(manager);
    const marker = "validated partial source canary";
    insertSessionCandidates(database, {
      count: 199,
      prefix: "validated-partial-session",
      text: marker,
    });
    insertKeywordFixture(database, {
      id: "invalid-global-memory-partial",
      path: "memory/invalid-global-partial.md",
      text: marker,
    });
    database
      .prepare(
        "INSERT INTO memory_index_chunk_recall_metadata (chunk_id, project_key) VALUES (?, ?)",
      )
      .run("invalid-global-memory-partial", INVALID_PROJECT_ANNOTATION_KEY);
    insertKeywordFixture(database, {
      id: "valid-lane-memory-partial",
      path: "memory/valid-lane-partial.md",
      text: `${marker} ${"filler ".repeat(200)}`,
    });
    const partials: Array<Awaited<ReturnType<typeof manager.search>> | null> = [];
    const embedding = hold(() => undefined);
    providerFixture.beforeEmbedQuery = embedding.run;
    const search = manager.search(marker, {
      maxResults: 1,
      minScore: 0,
      onPartialResults: (partial) => partials.push(partial),
    });
    try {
      await embedding.entered;
      expect(partials).toEqual([
        [expect.objectContaining({ path: "memory/valid-lane-partial.md" })],
      ]);
      embedding.release();
      expect(await search).toEqual([
        expect.objectContaining({ path: "memory/valid-lane-partial.md" }),
      ]);
      expect(partials).toHaveLength(1);
    } finally {
      providerFixture.beforeEmbedQuery = null;
      embedding.release();
      await search.catch(() => undefined);
    }
  });

  it("keeps protected exact-body evidence behind a saturated exact path", async () => {
    const manager = await syncedKeyword({ sources: ["memory", "sessions"], sessionMemory: true });
    const database = memoryIndexFixtureWriter(manager);
    insertSessionCandidates(database, {
      count: 200,
      prefix: "exact-body-session",
      text: "foo.md session body",
      pathForIndex: () => "sessions/main/foo.md",
    });
    insertKeywordFixture(database, {
      id: "exact-body-memory",
      path: "memory/foo.md",
      text: "foo.md protected memory body evidence",
    });
    using keywordSearch = vi.spyOn(memoryCpuWorkerRuntime, "runMemoryKeywordSearch");

    const results = await manager.search("foo.md", { maxResults: 1, minScore: 0 });

    expect(results).toEqual([
      expect.objectContaining({
        path: "memory/foo.md",
        snippet: expect.stringContaining("protected memory body evidence"),
      }),
    ]);
    expect(results[0]?.textScore).toBeGreaterThan(0);
    expect(keywordSearch).toHaveBeenCalledTimes(2);
  });

  it("does not treat independent path-only headroom as body saturation", async () => {
    const manager = await syncedKeyword({ sources: ["memory", "sessions"], sessionMemory: true });
    const database = memoryIndexFixtureWriter(manager);
    insertSessionCandidates(database, {
      count: 200,
      prefix: "path-only",
      text: "unrelated body",
      pathForIndex: (index) => `sessions/main/path-only-${index}/foo.md`,
    });
    using keywordSearch = vi.spyOn(memoryCpuWorkerRuntime, "runMemoryKeywordSearch");

    await manager.search("foo.md", { maxResults: 1, minScore: 0 });

    expect(keywordSearch).toHaveBeenCalledOnce();
  });

  it("protects a memory filename behind a saturated non-exact path cutoff", async () => {
    const manager = await syncedKeyword({ sources: ["memory", "sessions"], sessionMemory: true });
    const database = memoryIndexFixtureWriter(manager);
    insertSessionCandidates(database, {
      count: 200,
      prefix: "filename-crowding",
      text: "unrelated body",
      pathForIndex: (index) => `a/filename crowding ${String(index).padStart(3, "0")}.md`,
    });
    insertKeywordFixture(database, {
      id: "filename-memory-survivor",
      path: "z/filename crowding 999.md",
      text: "unrelated body",
    });
    database
      .prepare(
        "INSERT INTO memory_index_chunk_recall_metadata (chunk_id, project_key) VALUES (?, ?)",
      )
      .run("filename-memory-survivor", "filename-project");
    using keywordSearch = vi.spyOn(memoryCpuWorkerRuntime, "runMemoryKeywordSearch");

    const results = await manager.search("filename crowding", {
      maxResults: 1,
      minScore: 0,
      activeProjectKeys: ["filename-project"],
    });

    expect(results).toEqual([
      expect.objectContaining({ path: "z/filename crowding 999.md", source: "memory" }),
    ]);
    expect(keywordSearch).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])(
    "searches the published index without dirty reconciliation (fullRetry=%s)",
    async (fullRetry) => {
      const manager = await syncedKeyword({ sources: ["memory", "sessions"], sessionMemory: true });
      const content = "Quiet-period transcript canary is ORCHID-83.";
      await seedMemoryIndexSessionTranscript({
        sessionId: "search-sync",
        messages: [{ role: "assistant", timestamp: Date.now(), content }],
      });
      const servingFields = manager as unknown as {
        dirty: boolean;
        memoryFullRetryDirty: boolean;
        sessionsDirty: boolean;
        sessionsDirtyFiles: Set<string>;
        listSessionCorpusEntries: () => Promise<Array<{ sessionFile: string }>>;
      };
      const entries = await servingFields.listSessionCorpusEntries();
      expect(entries).toHaveLength(1);
      servingFields.dirty = true;
      servingFields.memoryFullRetryDirty = fullRetry;
      servingFields.sessionsDirty = true;
      servingFields.sessionsDirtyFiles = new Set(entries.map((entry) => entry.sessionFile));
      {
        using getSpy = vi.spyOn(MemoryIndexManager, "get");
        const publishedResults = await manager.search("zebra", { maxResults: 5, minScore: 0 });
        expect(publishedResults.some((entry) => entry.path === "memory/2026-01-12.md")).toBe(true);
        await expect(manager.search("ORCHID-83", { minScore: 0 })).resolves.toEqual([]);
        expect(getSpy.mock.calls.some(([params]) => params.purpose === "maintenance")).toBe(false);
        expect(servingFields.sessionsDirty).toBe(true);
        expect(servingFields.sessionsDirtyFiles).toEqual(
          new Set(entries.map((entry) => entry.sessionFile)),
        );
      }

      await manager.sync({ reason: "test", force: true });
      expect(await manager.search("ORCHID-83", { minScore: 0 })).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            source: "sessions",
            snippet: expect.stringContaining(content),
          }),
        ]),
      );
    },
  );

  it("keeps search usable while maintenance syncs a full memory retry", async () => {
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    const manager = await syncedKeyword({ sources: ["memory", "sessions"], sessionMemory: true });
    const searchCurrent = () =>
      manager.search("current dirty search sync", { maxResults: 5, minScore: 0 });
    const content = "Current memory appears only after the dirty search sync.";
    await writeMemory("search-sync.md", content);
    markDirty(manager);
    const maintenance = pauseMaintenance(true);

    try {
      const firstSearch = manager.search("zebra", { maxResults: 5, minScore: 0 });
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await maintenance.ready;
      expect(manager.status()).toMatchObject({ dirty: true });
      expect(maintenance.state.fields!.runInPlaceReindex).toHaveBeenCalledTimes(1);

      expectFixtureHit(await firstSearch);
      await expect(searchCurrent()).resolves.toEqual([]);

      maintenance.release();
      await awaitIdle(manager);
      expect(manager.status().dirty).toBe(false);

      expect(await searchCurrent()).toEqual(
        matchingHit({ source: "memory", snippet: expect.stringContaining(content) }),
      );
      expect(maintenance.state.closed).toBe(true);
    } finally {
      maintenance.release();
      await awaitIdle(manager);
      maintenance.spy.mockRestore();
    }
  });

  it("rebuilds automatic maintenance from the revision after a concurrent memory purge", async () => {
    const cfg = keywordConfig({ sources: ["memory"] });
    const manager = await getPersistentManager(cfg);
    await manager.sync({ reason: "test", force: true });

    const sessionId = "automatic-maintenance-purge";
    const memoryPath = path.join(fixture.paths.workspace, "MEMORY.md");
    await fs.writeFile(
      memoryPath,
      "# Memory\n<!-- openclaw-memory-promotion:private-entry -->\n- Private violet alpha fragment.\n",
    );
    await recordMemoryEntryOrigins({
      agentId: "main",
      origins: [
        {
          agentId: "main",
          sessionId,
          sessionKey: null,
          entryKey: "private-entry",
          originClass: "owner",
          observedAt: Date.now(),
        },
      ],
    });
    markDirty(manager);

    const shadowReady = createDeferred<void>();
    const releasePublish = createDeferred<void>();
    let syncCalls = 0;
    const getSpy = interceptMaintenance((acquired) => {
      interceptMemorySync(acquired, async () => {
        syncCalls += 1;
        if (syncCalls === 1) {
          shadowReady.resolve();
          await releasePublish.promise;
        }
      });
    });

    try {
      const recovery = searchSync(manager);
      const search = manager.search("zebra", { maxResults: 5, minScore: 0 });
      await shadowReady.promise;
      await forgetMemoryEntries({ cfg, agentId: "main", sessionIds: [sessionId] });
      releasePublish.resolve();

      expectFixtureHit(await search);
      await recovery;
      expect(manager.status()).toMatchObject({ dirty: false, lastSyncError: undefined });
      expect(syncCalls).toBe(2);
      expect(await fs.readFile(memoryPath, "utf8")).not.toContain("Private violet");
      const database = Reflect.get(manager, "db") as DatabaseSync;
      expect(
        database
          .prepare("SELECT text FROM memory_index_chunks WHERE text LIKE '%Private violet%'")
          .all(),
      ).toEqual([]);
    } finally {
      releasePublish.resolve();
      await awaitIdle(manager);
      getSpy.mockRestore();
    }
  });

  it("publishes CLI additions, edits, and deletions before returning the read", async () => {
    const cfg = keywordConfig();
    const initial = await getFreshManager(cfg, "cli");
    await initial.sync({ reason: "test", force: true });
    await initial.close();
    for (const content of ["Cobalt heron discovered.", "Violet badger replaced it.", null]) {
      if (content === null) {
        await fs.unlink(path.join(fixture.paths.memory, "cli-refresh.md"));
      } else {
        await writeMemory("cli-refresh.md", content);
      }
      const manager = await getFreshManager(cfg, "cli");
      try {
        const results = await manager.search(content ?? "Violet badger", { minScore: 0 });
        expect(results.some((entry) => entry.path === "memory/cli-refresh.md")).toBe(
          content !== null,
        );
        expect(manager.status().lastSyncError).toBeUndefined();
      } finally {
        await manager.close();
      }
    }
  });

  it("does not let a no-op sync hide a later detached failure", async () => {
    const manager = await getPersistentManager(createCfg({ provider: "none", minScore: 0 }));
    await manager.sync({ reason: "baseline" });
    const maintenanceWork = hold(() => {
      throw new Error("older maintenance failed");
    });
    const maintenance = {
      adoptReindexRetryState: vi.fn(),
      syncBackground: vi.fn(maintenanceWork.run),
      close: vi.fn(async () => {}),
    };
    const getSpy = vi.spyOn(MemoryIndexManager, "get").mockResolvedValue(maintenance as never);
    Reflect.set(manager, "dirty", true);
    const detachedSync = searchSync(manager);

    try {
      await maintenanceWork.entered;
      expect(manager.status().dirty).toBe(false);
      await manager.sync({ reason: "interval" });
      maintenanceWork.release();
      await expect(detachedSync).rejects.toThrow("older maintenance failed");

      expect(manager.status()).toMatchObject({
        dirty: true,
        lastSyncError: expect.stringContaining("older maintenance failed"),
      });

      await manager.sync({ reason: "retry" });
      expect(manager.status().lastSyncError).toBeUndefined();
    } finally {
      maintenanceWork.release();
      await detachedSync.catch(() => undefined);
      getSpy.mockRestore();
    }
  });

  it("restores a maintenance generation when a null fallback leaves it dirty", async () => {
    const manager = await syncedManager({ fallback: "fallback-provider", minScore: 0 }, true);
    await writeMemory("null-fallback.md", "New content that requires a fallback embedding.");
    markDirty(manager);
    providerFixture.providerNullResult = "fallback-provider";
    const getSpy = interceptMaintenance(async (acquired) => {
      const fields = acquired as unknown as {
        ensureProviderInitialized: () => Promise<void>;
        provider: MemoryEmbeddingProvider | null;
      };
      await fields.ensureProviderInitialized();
      if (!fields.provider) {
        throw new Error("expected maintenance embedding provider");
      }
      fields.provider.embedBatch = async () => {
        throw providerFixture.createLocalWorkerExitError();
      };
    });

    try {
      await expect(searchSync(manager)).resolves.toBeUndefined();

      expect(manager.status()).toMatchObject({
        dirty: true,
        lastSyncError: expect.stringContaining("Local embedding worker exited"),
      });
      expect(Reflect.get(manager, "memoryFullRetryDirty")).toBe(true);
    } finally {
      providerFixture.providerNullResult = null;
      getSpy.mockRestore();
    }
  });
});
