import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import type { OpenClawConfig } from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import {
  ensureMemoryIndexSchema,
  loadSqliteVecExtension,
} from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import { resetPluginStateStoreForTests } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { resolveOpenClawAgentSqlitePath } from "openclaw/plugin-sdk/sqlite-runtime";
import {
  requireNativeSqliteDatabase,
  closeOpenClawAgentDatabasesForTest,
  closeOpenClawStateDatabaseAsync,
  openOpenClawAgentDatabase,
} from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { captureEnv } from "openclaw/plugin-sdk/test-env";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { runInMemoryTestBackgroundContext } from "./background-context.test-support.js";
import { closeAllMemorySearchManagers, getMemorySearchManager } from "./index.js";
import { captureMemoryDatabaseWriteOptions } from "./manager-database-admission.js";
import { MemoryIndexDatabase } from "./manager-database-context.js";
import type { MemoryIndexManager } from "./manager.js";
import "./test-runtime-mocks.js";

let providerConstructionError: Error | null = null;
let providerConstructionGate: Promise<void> | null = null;
let providerAvailable = false;
let providerEmbeddingError: Error | null = null;
let providerQueryError: Error | null = null;
let providerQueryCalls = 0;
let providerBatchCalls = 0;
const createEmbeddingProviderMock = vi.hoisted(() =>
  vi.fn(async () => {
    await providerConstructionGate;
    if (providerConstructionError) {
      throw providerConstructionError;
    }
    if (providerAvailable) {
      return {
        requestedProvider: "auto",
        provider: {
          id: "openai",
          model: "mock-embed",
          embedBatch: async (texts: string[]) => {
            providerBatchCalls += 1;
            if (providerEmbeddingError) {
              throw providerEmbeddingError;
            }
            return texts.map(() => [1, 0]);
          },
          embed: async () => {
            providerQueryCalls += 1;
            if (providerQueryError) {
              throw providerQueryError;
            }
            return [1, 0];
          },
        },
      };
    }
    return {
      requestedProvider: "auto",
      provider: null,
      providerUnavailableReason: "No embeddings provider available.",
    };
  }),
);
function missingProviderAuth() {
  return Object.assign(
    new Error(
      'No API key resolved for provider "openai" (auth mode: api-key, checked: OPENAI_API_KEY).',
    ),
    { name: "MissingProviderAuthError", code: "missing-api-key", provider: "openai" },
  );
}

const stateEnv = captureEnv(["OPENCLAW_STATE_DIR"]);

vi.mock("./embeddings.js", () => ({
  createEmbeddingProvider: createEmbeddingProviderMock,
  resolveEmbeddingProviderAdapterTransport: (providerId: string) =>
    providerId === "local" ? "local" : "remote",
  resolveEmbeddingProviderIndexIdentity: () => undefined,
  resolveEmbeddingProviderFallbackModel: () => "fts-only",
}));

describe("memory manager FTS-only reindex", () => {
  let fixtureRoot = "";
  let caseId = 0;
  let workspaceDir = "";
  let indexPath = "";
  let managers: MemoryIndexManager[] = [];

  beforeAll(async () => {
    fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-mem-fts-only-"));
  });

  beforeEach(async () => {
    vi.spyOn(performance, "now").mockImplementation(() => Date.now());
    createEmbeddingProviderMock.mockClear();
    providerConstructionError = null;
    providerConstructionGate = null;
    providerAvailable = false;
    providerEmbeddingError = null;
    providerQueryError = null;
    providerQueryCalls = 0;
    providerBatchCalls = 0;
    workspaceDir = path.join(fixtureRoot, `case-${caseId++}`);
    await fs.mkdir(path.join(workspaceDir, "memory"), { recursive: true });
    await writeMemory("Alpha topic\n\nKeep this note.");
    Reflect.set(process.env, "OPENCLAW_STATE_DIR", path.join(workspaceDir, "state"));
    indexPath = resolveOpenClawAgentSqlitePath({ agentId: "main" });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const manager of managers.toReversed()) {
      await manager.close();
    }
    managers = [];
    await closeAllMemorySearchManagers();
    clearRuntimeConfigSnapshot();
    stateEnv.restore();
  });

  afterAll(async () => {
    await closeAllMemorySearchManagers();
    closeOpenClawAgentDatabasesForTest();
    await closeOpenClawStateDatabaseAsync();
    resetPluginStateStoreForTests();
    if (fixtureRoot) {
      await fs.rm(fixtureRoot, { recursive: true, force: true });
    }
  });

  async function createManager(
    params: {
      provider?: string;
      fallback?: string;
      purpose?: "status" | "cli";
      vectorEnabled?: boolean;
      rememberAcrossConversations?: boolean;
      sources?: Array<"memory" | "sessions">;
      ftsTokenizer?: "unicode61" | "trigram" | "porter";
    } = {},
  ): Promise<MemoryIndexManager> {
    const store =
      params.vectorEnabled === undefined && params.ftsTokenizer === undefined
        ? undefined
        : {
            ...(params.vectorEnabled === undefined
              ? {}
              : { vector: { enabled: params.vectorEnabled } }),
            ...(params.ftsTokenizer === undefined
              ? {}
              : { fts: { tokenizer: params.ftsTokenizer } }),
          };
    const cfg = {
      plugins: { enabled: false },
      memory: {
        backend: "builtin",

        search: {
          provider: params.provider,
          ...(params.fallback ? { fallback: params.fallback } : {}),
          ...(params.sources ? { sources: params.sources } : {}),
          rememberAcrossConversations: params.rememberAcrossConversations,
          model: "",
          store,
          cache: { enabled: false },
        },
      },
      agents: { defaults: { workspace: workspaceDir }, entries: { main: {} } },
    } as OpenClawConfig;
    setRuntimeConfigSnapshot(cfg);
    const result = await getMemorySearchManager({
      runInBackgroundContext: runInMemoryTestBackgroundContext,
      cfg,
      agentId: "main",
      purpose: params.purpose,
    });
    if (!result.manager) {
      throw new Error(result.error ?? "manager missing");
    }
    const manager = result.manager as unknown as MemoryIndexManager;
    managers.push(manager);
    return manager;
  }

  const writeMemory = (text: string) => fs.writeFile(path.join(workspaceDir, "MEMORY.md"), text);

  async function failedBootstrap() {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    providerConstructionError = missingProviderAuth();
    const memoryManager = await createManager();
    await expect(memoryManager.search("Alpha topic")).resolves.toHaveLength(1);
    return { memoryManager, now, clock };
  }

  const quotaError = () =>
    Object.assign(new Error("embedding quota exhausted"), {
      status: 429,
      errorCode: "insufficient_quota",
    });

  function expectBootstrap(debug: unknown[], bootstrap: Record<string, unknown>) {
    expect(debug).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ embeddingBootstrap: expect.objectContaining(bootstrap) }),
      ]),
    );
  }

  function countChunksContaining(term: string): number {
    using db = new DatabaseSync(indexPath);
    const row = db
      .prepare(`SELECT COUNT(*) as c FROM memory_index_chunks WHERE text LIKE ?`)
      .get(`%${term}%`) as { c: number } | undefined;
    return row?.c ?? 0;
  }

  it("keeps a reopened semantic index valid before discovering the provider model", async () => {
    providerAvailable = true;
    const indexed = await createManager({ provider: "openai" });
    await indexed.sync({ force: true });
    expect(indexed.status().chunks).toBeGreaterThan(0);
    await indexed.close();
    await closeAllMemorySearchManagers();
    createEmbeddingProviderMock.mockClear();

    const reopened = await createManager({ provider: "openai", purpose: "status" });
    expect(reopened.status().custom?.indexIdentity).toEqual({ status: "valid" });
    expect(reopened.status().custom?.providerState).toEqual({
      mode: "pending",
      requestedProvider: "openai",
    });
    expect(createEmbeddingProviderMock).not.toHaveBeenCalled();
  });

  it.each(["first search", "failed background sync"])(
    "returns keyword matches after an embedding failure during %s",
    async (phase) => {
      providerAvailable = true;
      providerEmbeddingError = new Error("embedding request failed during bootstrap");
      const memoryManager = await createManager();
      const debug: unknown[] = [];
      if (phase === "failed background sync") {
        await expect(memoryManager.sync({ reason: "watch" })).rejects.toThrow(
          "embedding request failed during bootstrap",
        );
      }

      const results = await memoryManager.search("Alpha topic", {
        onDebug: (entry) => debug.push(entry),
      });

      expect(results).toEqual([expect.objectContaining({ path: "MEMORY.md", source: "memory" })]);
      expect(providerQueryCalls).toBe(0);
      expectBootstrap(debug, {
        degradedTo: "keyword-only",
        provider: "openai",
        reason: expect.stringContaining("embedding request failed during bootstrap"),
      });
    },
  );

  it("backs off when the first keyword-only publication also fails", async () => {
    const now = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(now);
    providerAvailable = true;
    providerEmbeddingError = new Error("embedding request failed during bootstrap");
    const memoryManager = await createManager();
    const metadata = vi
      .spyOn(MemoryIndexDatabase.prototype, "writeMetadata")
      .mockImplementationOnce(() => {
        throw new Error("keyword publication failed");
      });

    await expect(memoryManager.search("Alpha topic")).resolves.toEqual([]);
    await expect(memoryManager.search("Alpha topic")).resolves.toEqual([]);
    expect(metadata).toHaveBeenCalledOnce();

    providerAvailable = false;
    nowSpy.mockReturnValue(now + 60_000);
    await expect(memoryManager.search("Alpha topic")).resolves.toEqual([
      expect.objectContaining({ path: "MEMORY.md", source: "memory" }),
    ]);
  });

  it.each(["watch", "recovery"])(
    "retains the original embedding cooldown after a quota failure in %s",
    async (origin) => {
      providerAvailable = true;
      const memoryManager = await createManager();
      await memoryManager.sync({ force: true });
      const idle = memoryManager as unknown as { awaitManagerIdle(): Promise<void> };
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      providerEmbeddingError = providerQueryError = quotaError();
      await writeMemory("Alpha topic\n\nPending quota update.");
      Reflect.set(memoryManager, "dirty", true);
      if (origin === "watch") {
        await expect(memoryManager.sync({ reason: "watch" })).rejects.toThrow(
          "embedding quota exhausted",
        );
      } else {
        await expect(
          memoryManager["syncPublishedIndexInBackground"]({ reason: "reconcile" }),
        ).rejects.toThrow("embedding quota exhausted");
      }
      const requestsAfterFailure = providerBatchCalls + providerQueryCalls;

      for (const elapsed of [10_000, 29_999]) {
        clock.mockReturnValue(now + elapsed);
        await expect(memoryManager.search("Alpha topic")).resolves.toHaveLength(1);
        await idle.awaitManagerIdle();
        expect(providerBatchCalls + providerQueryCalls).toBe(requestsAfterFailure);
        expect(memoryManager.getCachedEmbeddingAvailability()?.cacheExpiresAtMs).toBe(now + 30_000);
        expect(countChunksContaining("Pending quota update")).toBe(0);
      }

      providerEmbeddingError = null;
      providerQueryError = null;
      clock.mockReturnValue(now + 30_000);
      await memoryManager["syncPublishedIndexInBackground"]({ reason: "reconcile" });
      await expect(memoryManager.search("Alpha topic")).resolves.toHaveLength(1);
      await idle.awaitManagerIdle();
      expect(providerBatchCalls + providerQueryCalls).toBeGreaterThan(requestsAfterFailure);
      expect(countChunksContaining("Pending quota update")).toBeGreaterThan(0);
      expect(memoryManager.status().custom?.providerState).toEqual({
        mode: "active",
        providerId: "openai",
      });
    },
  );

  it("updates a keyword-only index during the original embedding cooldown", async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    providerAvailable = true;
    providerEmbeddingError = providerQueryError = quotaError();
    const memoryManager = await createManager();
    const idle = memoryManager as unknown as { awaitManagerIdle(): Promise<void> };
    await expect(memoryManager.search("Alpha topic")).resolves.toHaveLength(1);
    await idle.awaitManagerIdle();
    const requestsAfterFailure = providerBatchCalls + providerQueryCalls;

    for (const [elapsed, marker] of [
      [10_000, "Gamma keyword update"],
      [29_999, "Delta keyword update"],
    ] as const) {
      clock.mockReturnValue(now + elapsed);
      await writeMemory(`${marker}\n\nKeep this note.`);
      Reflect.set(memoryManager, "dirty", true);
      await memoryManager.sync({ reason: "watch" });
      await idle.awaitManagerIdle();
      expect(providerBatchCalls + providerQueryCalls).toBe(requestsAfterFailure);
      expect(countChunksContaining(marker)).toBeGreaterThan(0);
      await expect(memoryManager.search(marker)).resolves.toHaveLength(1);
      expect(memoryManager.getCachedEmbeddingAvailability()?.cacheExpiresAtMs).toBe(now + 30_000);
    }
  });

  it("keeps explicit providers fail-closed when a runtime query embedding fails", async () => {
    providerAvailable = true;
    const memoryManager = await createManager({ provider: "openai" });
    await memoryManager.sync({ force: true });
    expect(countChunksContaining("Alpha topic")).toBeGreaterThan(0);

    providerQueryError = new Error("query embedding request failed at runtime");

    await expect(memoryManager.search("Alpha topic")).rejects.toThrow(
      "query embedding request failed at runtime",
    );
  });

  it("keeps explicit required providers fail-closed when construction fails", async () => {
    providerConstructionError = missingProviderAuth();
    const memoryManager = await createManager({ provider: "openai" });

    await expect(
      memoryManager.sync({ reason: "session-startup-catchup", force: true }),
    ).rejects.toThrow('No API key resolved for provider "openai"');
    await expect(memoryManager.search("Alpha topic")).rejects.toThrow(
      'No API key resolved for provider "openai"',
    );
    expect(countChunksContaining("Alpha topic")).toBe(0);
  });

  it("uses keyword search when provider construction fails against an existing semantic index", async () => {
    const credential = "sk-test-abcdefghijklmnopqrstuvwxyz123456";
    const now = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(now);
    providerAvailable = true;
    const firstManager = await createManager();
    await firstManager.sync({ force: true });
    await expect(firstManager.probeVectorAvailability()).resolves.toBe(true);
    await firstManager.close();
    await closeAllMemorySearchManagers();
    providerAvailable = false;
    providerConstructionError = missingProviderAuth();
    providerConstructionError.message += ` apiKey=${credential}`;
    const memoryManager = await createManager();
    const debug: unknown[] = [];

    await expect(
      memoryManager.search("Alpha topic", { onDebug: (entry) => debug.push(entry) }),
    ).resolves.toEqual([expect.objectContaining({ path: "MEMORY.md", source: "memory" })]);
    expectBootstrap(debug, { degradedTo: "keyword-only" });
    expect(JSON.stringify(debug)).not.toContain(credential);
    expect(memoryManager.status()).toMatchObject({
      provider: "none",
      model: undefined,
      vector: { semanticAvailable: false },
      custom: { indexIdentity: { status: "valid" }, searchMode: "fts-only" },
    });

    providerConstructionError = null;
    providerAvailable = true;
    nowSpy.mockReturnValue(now + 31_000);
    await expect(memoryManager.probeEmbeddingAvailability()).resolves.toEqual({ ok: true });
    await expect(memoryManager.search("Alpha topic")).resolves.toHaveLength(1);

    expect(providerQueryCalls).toBeGreaterThan(0);
    expect(memoryManager.status()).toMatchObject({
      provider: "openai",
      vector: { semanticAvailable: true },
      custom: { providerState: { mode: "active", providerId: "openai" } },
    });
  });

  it("caches a normal no-provider result after an expired bootstrap failure", async () => {
    const { memoryManager, now, clock } = await failedBootstrap();

    providerConstructionError = null;
    clock.mockReturnValue(now + 31_000);
    const debug: unknown[] = [];
    await expect(
      memoryManager.search("Alpha topic", { onDebug: (entry) => debug.push(entry) }),
    ).resolves.toHaveLength(1);
    const callsAfterRetry = createEmbeddingProviderMock.mock.calls.length;
    await expect(memoryManager.search("Alpha topic")).resolves.toHaveLength(1);

    expect(createEmbeddingProviderMock).toHaveBeenCalledTimes(callsAfterRetry);
    expect(JSON.stringify(debug)).toContain("No embeddings provider available.");
  });

  it("degrades concurrent bootstrap waiters to the same keyword index", async () => {
    const construction = createDeferred<void>();
    providerConstructionGate = construction.promise;
    providerConstructionError = missingProviderAuth();
    const memoryManager = await createManager();

    const backgroundSync = memoryManager.sync({ reason: "startup" }).catch((err: unknown) => err);
    await vi.waitFor(() => expect(createEmbeddingProviderMock).toHaveBeenCalledOnce());
    const firstSearch = memoryManager.search("Alpha topic");
    const secondSearch = memoryManager.search("Alpha topic");
    construction.resolve();

    await expect(backgroundSync).resolves.toBeUndefined();
    const results = await Promise.all([firstSearch, secondSearch]);
    expect(results).toEqual([
      [expect.objectContaining({ path: "MEMORY.md", source: "memory" })],
      [expect.objectContaining({ path: "MEMORY.md", source: "memory" })],
    ]);
    expect(createEmbeddingProviderMock).toHaveBeenCalledOnce();
  });

  it("serializes provider construction when concurrent probes retry an expired failure", async () => {
    const { memoryManager, now, clock } = await failedBootstrap();
    const callsBeforeRetry = createEmbeddingProviderMock.mock.calls.length;

    providerConstructionError = null;
    providerAvailable = true;
    clock.mockReturnValue(now + 31_000);
    const construction = createDeferred<void>();
    providerConstructionGate = construction.promise;
    const firstProbe = memoryManager.probeEmbeddingAvailability();
    const secondProbe = memoryManager.probeEmbeddingAvailability();
    await vi.waitFor(() =>
      expect(createEmbeddingProviderMock).toHaveBeenCalledTimes(callsBeforeRetry + 1),
    );
    construction.resolve();

    await expect(Promise.all([firstProbe, secondProbe])).resolves.toEqual([
      { ok: true },
      { ok: true },
    ]);
    expect(createEmbeddingProviderMock).toHaveBeenCalledTimes(callsBeforeRetry + 1);
    await expect(memoryManager.search("Alpha topic")).resolves.toHaveLength(1);
    expect(memoryManager.status()).toMatchObject({
      provider: "openai",
      custom: {
        indexIdentity: { status: "valid" },
        providerState: { mode: "active", providerId: "openai" },
      },
    });
  });

  it("keeps keyword results when semantic recovery reindex fails", async () => {
    const { memoryManager, now, clock } = await failedBootstrap();

    providerConstructionError = null;
    providerAvailable = true;
    clock.mockReturnValue(now + 31_000);
    await expect(memoryManager.probeEmbeddingAvailability()).resolves.toEqual({ ok: true });
    providerEmbeddingError = new Error("embedding request failed during rebuild");
    const queryCallsAfterProbe = providerQueryCalls;
    const debug: unknown[] = [];

    await expect(
      memoryManager.search("Alpha topic", { onDebug: (entry) => debug.push(entry) }),
    ).resolves.toHaveLength(1);
    expect(providerQueryCalls).toBe(queryCallsAfterProbe);
    expectBootstrap(debug, {
      degradedTo: "keyword-only",
      reason: expect.stringContaining("embedding request failed during rebuild"),
    });
    expect(JSON.stringify(debug)).not.toContain("No API key resolved");
    expect(memoryManager.status().custom?.indexIdentity).toEqual({ status: "valid" });

    await writeMemory("Gamma fallback refresh\n\nIndexed while embeddings remain degraded.");
    await expect(memoryManager.sync({ reason: "watch", force: true })).resolves.toBeUndefined();
    await expect(memoryManager.search("Gamma fallback refresh")).resolves.toHaveLength(1);
    expect(providerQueryCalls).toBe(queryCallsAfterProbe);

    clock.mockReturnValue(now + 62_000);
    await writeMemory(
      "Delta fallback refresh\n\nRetry remains keyword-only while embeddings still fail.",
    );
    await expect(memoryManager.sync({ reason: "watch", force: true })).resolves.toBeUndefined();
    await expect(memoryManager.search("Delta fallback refresh")).resolves.toHaveLength(1);
    expect(providerQueryCalls).toBe(queryCallsAfterProbe);

    providerEmbeddingError = null;
    clock.mockReturnValue(now + 93_000);
    await expect(memoryManager.sync({ reason: "watch", force: true })).resolves.toBeUndefined();
    await expect(memoryManager.search("Delta fallback refresh")).resolves.toHaveLength(1);
    expect(providerQueryCalls).toBeGreaterThan(queryCallsAfterProbe);
    const recoveredStatus = memoryManager.status();
    expect(recoveredStatus.custom?.providerState).toEqual({ mode: "active", providerId: "openai" });
    expect(recoveredStatus.custom?.providerUnavailableReason).toBeUndefined();
  });

  it.skipIf(process.platform === "win32")(
    "syncs regular memory when USER.md is a symlink",
    async () => {
      const linkedUserPath = path.join(workspaceDir, "shared-user.md");
      await fs.writeFile(linkedUserPath, "Linked user content must not be indexed.");
      await fs.symlink(linkedUserPath, path.join(workspaceDir, "USER.md"));
      const memoryManager = await createManager({ provider: "none", vectorEnabled: false });

      await expect(memoryManager.sync({ reason: "cli", force: true })).resolves.toBeUndefined();

      expect(countChunksContaining("Alpha topic")).toBeGreaterThan(0);
      expect(countChunksContaining("Linked user content")).toBe(0);
    },
  );

  it("forces provider-none memory to FTS-only when vector config is omitted", async () => {
    const memoryManager = await createManager({ provider: "none" });

    await memoryManager.sync({ force: true });

    await expect(memoryManager.probeEmbeddingAvailability()).resolves.toEqual({
      ok: false,
      error: "No embedding provider available (FTS-only mode)",
    });
    const status = memoryManager.status();
    expect(createEmbeddingProviderMock).not.toHaveBeenCalled();
    expect(status.vector).toMatchObject({ enabled: false });
    expect(status.custom?.indexIdentity).toEqual({ status: "valid" });
    expect(countChunksContaining("Alpha topic")).toBeGreaterThan(0);
  });

  it("ignores persisted vector rebuild debt after reopening an FTS-only index", async () => {
    const memoryManager = await createManager({ provider: "none" });
    const db = openOpenClawAgentDatabase({ agentId: "main" }).db;
    db.prepare(
      `INSERT INTO memory_index_meta (key, value) VALUES ('memory_vector_rebuild_v1', '1')`,
    ).run();

    await memoryManager.sync({ force: true });
    await memoryManager.close();
    await closeAllMemorySearchManagers();

    const reopened = await createManager({ provider: "none", purpose: "status" });
    expect(reopened.status()).toMatchObject({
      dirty: false,
      vector: { enabled: false, index: { state: "empty" } },
      custom: { indexIdentity: { status: "valid" } },
    });
    expect(countChunksContaining("Alpha topic")).toBeGreaterThan(0);
  });

  it("aborts instead of downgrading an existing semantic index to FTS-only", async () => {
    const database = await MemoryIndexDatabase.openPublished({
      agentId: "main",
      writeOptions: captureMemoryDatabaseWriteOptions("main", indexPath),
      readOnly: false,
      allowExtension: false,
      schema: { cacheEnabled: false, ftsEnabled: true },
    });
    try {
      await database.writeMetadata({
        model: "mock-embed",
        provider: "openai",
        chunkTokens: 600,
        chunkOverlap: 120,
        sources: ["memory"],
      });
    } finally {
      await database.closeShadow();
    }
    const memoryManager = await createManager();

    await expect(memoryManager.sync({ force: true })).rejects.toThrow(
      "Refusing to run sync in fts-only fallback mode to protect existing vector index (current model: mock-embed).",
    );
    expect(memoryManager.status().provider).toBe("openai");
  });

  function seedChunksWithNoMeta(model = "fts-only"): void {
    const db = openOpenClawAgentDatabase({ agentId: "main" }).db;
    db.exec(`
      INSERT INTO memory_index_chunks (id, path, source, start_line, end_line, hash, model, text, embedding, updated_at)
        VALUES ('chunk-1', 'MEMORY.md', 'memory', 1, 3, 'hash-1', '${model}', 'Alpha topic keep note', x'', ${Date.now()});
      INSERT INTO memory_index_sources (path, source, hash, mtime, size)
        VALUES ('MEMORY.md', 'memory', 'hash-1', ${Date.now()}, 100);
    `);
  }

  it.each([
    ["fts-only", "valid", false],
    ["text-embedding-3-small", "missing", true],
  ] as const)(
    "reconciles missing %s identity without a provider",
    async (model, identity, dirty) => {
      seedChunksWithNoMeta(model);
      const memoryManager = await createManager({ provider: "auto", vectorEnabled: false });
      expect(memoryManager.status().custom?.indexIdentity).toMatchObject({ status: "missing" });
      await memoryManager.sync();
      const statusAfter = memoryManager.status();
      expect(statusAfter).toMatchObject({ dirty, custom: { indexIdentity: { status: identity } } });
      if (dirty) {
        expect(statusAfter.chunks).toBe(1);
        using db = new DatabaseSync(indexPath);
        expect(db.prepare("SELECT model FROM memory_index_chunks").get()).toEqual({ model });
      } else {
        expect(statusAfter.chunks).toBeGreaterThan(0);
      }
    },
  );

  it("removes chunks and FTS rows when the dirty source file is already deleted", async () => {
    const seedDb = requireNativeSqliteDatabase(openOpenClawAgentDatabase({ agentId: "main" }).db);
    expect(() => seedDb.loadExtension("not-a-real-extension")).toThrow(
      "extension loading is not allowed",
    );
    const loaded = await loadSqliteVecExtension({ db: seedDb });
    expect(() => seedDb.loadExtension("not-a-real-extension")).toThrow(
      "extension loading is not allowed",
    );
    expect(() => seedDb.prepare("SELECT load_extension(?)").get("not-a-real-extension")).toThrow(
      "not authorized",
    );
    expect(loaded.ok, loaded.error).toBe(true);
    ensureMemoryIndexSchema({ db: seedDb, cacheEnabled: false, ftsEnabled: true });
    seedDb.exec(`
        INSERT INTO memory_index_sources (path, source, hash, mtime, size)
          VALUES
            ('memory/deleted.md', 'memory', '', 200, 20),
            ('memory/ownerless.md', 'memory', '', 190, 20),
            ('sessions/excluded.jsonl', 'sessions', '', 200, 20);
        INSERT INTO memory_index_chunks
          (id, path, source, start_line, end_line, hash, model, text, embedding, updated_at)
        VALUES (
          'chunk-canonical', 'memory/deleted.md', 'memory', 1, 2, 'canonical-chunk-hash',
          'fts-only', 'obsolete saffronquasar', x'', 200
        );
        INSERT INTO memory_index_chunks
          (id, path, source, start_line, end_line, hash, model, text, embedding, updated_at)
        VALUES (
          'chunk-ownerless', 'memory/ownerless.md', 'memory', 1, 2, 'ownerless-chunk-hash',
          'fts-only', 'obsolete ambercomet', x'', 190
        );
        CREATE VIRTUAL TABLE memory_index_chunks_vec USING vec0(
          id TEXT PRIMARY KEY,
          embedding FLOAT[3]
        );
        INSERT INTO memory_index_chunks_vec VALUES ('chunk-canonical', '[1,0,0]');
        INSERT INTO memory_index_chunks_vec VALUES ('chunk-ownerless', '[0,1,0]');
        INSERT INTO memory_index_meta (key, value)
          VALUES ('memory_vector_rebuild_v1', 'clean');

      `);
    const manager = await createManager({
      provider: "none",
      vectorEnabled: false,
      rememberAcrossConversations: false,
    });
    const db = seedDb;
    const countRows = (table: string, sourcePath: string) =>
      db.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE path = ?`).get(sourcePath);
    await (
      manager as unknown as {
        syncMemoryFiles(params: { needsFullReindex: boolean }): Promise<unknown>;
      }
    ).syncMemoryFiles({ needsFullReindex: false });

    for (const sourcePath of ["memory/deleted.md", "memory/ownerless.md"]) {
      for (const table of [
        "memory_index_sources",
        "memory_index_chunks",
        "memory_index_chunks_fts",
      ]) {
        expect(countRows(table, sourcePath), `${table}: ${sourcePath}`).toEqual({ count: 0 });
      }
    }
    expect(countRows("memory_index_sources", "sessions/excluded.jsonl")).toEqual({ count: 1 });
    expect(
      db
        .prepare("SELECT value FROM memory_index_meta WHERE key = 'memory_vector_rebuild_v1'")
        .get(),
    ).toEqual({ value: "1" });
    expect(db.prepare("SELECT COUNT(*) AS count FROM memory_index_chunks_vec").get()).toEqual({
      count: 2,
    });
  });

  it.each([undefined, "auto", "local"] as const)(
    "preserves compatible keyword-only recall and incremental watch sync across restarts (provider: %j)",
    async (provider) => {
      providerAvailable = true;
      providerEmbeddingError = providerQueryError = quotaError();
      const initial = await createManager({ provider });
      await expect(initial.search("Alpha topic")).resolves.toEqual([
        expect.objectContaining({ path: "MEMORY.md", source: "memory" }),
      ]);
      await initial.close();
      await closeAllMemorySearchManagers();

      const batchCallsAfterBootstrap = providerBatchCalls;
      const queryCallsAfterBootstrap = providerQueryCalls;
      providerEmbeddingError = null;
      providerQueryError = null;

      const statusManager = await createManager({ provider, purpose: "status" });
      expect(await statusManager.statusAsync({ includeCounts: false })).toMatchObject({
        provider: "none",
        model: undefined,
        dirty: false,
        custom: {
          indexIdentity: { status: "valid" },
          searchMode: "fts-only",
          providerState: { mode: "fts-only" },
        },
      });
      await expect(statusManager.probeVectorAvailability()).resolves.toBe(false);
      await statusManager.close();

      for (const [overrides, code] of [
        [{ ftsTokenizer: "trigram" as const }, "fts_tokenizer"],
        [
          {
            sources: ["memory"] as Array<"memory" | "sessions">,
            rememberAcrossConversations: false,
          },
          "sources",
        ],
      ] as const) {
        const mismatched = await createManager({ provider, ...overrides });
        await expect(mismatched.search("Alpha")).resolves.toEqual([]);
        expect(await mismatched.statusAsync({ includeCounts: false })).toMatchObject({
          custom: {
            indexIdentity: {
              status: "mismatched",
              owner: "configuration",
              code,
            },
          },
        });
        await mismatched.close();
      }
      await closeAllMemorySearchManagers();

      const reopened = await createManager({ provider });
      await expect(reopened.search("Alpha topic")).resolves.toEqual([
        expect.objectContaining({ path: "MEMORY.md", source: "memory" }),
      ]);
      expect(providerBatchCalls).toBe(batchCallsAfterBootstrap);
      expect(providerQueryCalls).toBe(queryCallsAfterBootstrap);
      expect(await reopened.statusAsync({ includeCounts: false })).toMatchObject({
        provider: "none",
        model: undefined,
        custom: {
          indexIdentity: { status: "valid" },
          searchMode: "fts-only",
          providerState: { mode: "fts-only" },
        },
      });

      await writeMemory("Alpha topic\n\nSapphire post-restart note.");
      Reflect.set(reopened, "dirty", true);
      await reopened.sync({ reason: "watch" });
      expect(providerBatchCalls).toBe(batchCallsAfterBootstrap);
      expect(providerQueryCalls).toBe(queryCallsAfterBootstrap);
      expect(await reopened.search("Sapphire post-restart")).toEqual([
        expect.objectContaining({ path: "MEMORY.md", source: "memory" }),
      ]);
      expect((await reopened.statusAsync({ includeCounts: false })).dirty).toBe(false);

      if (provider === undefined) {
        const fallbackConfigured = await createManager({ fallback: "local", purpose: "status" });
        expect(await fallbackConfigured.statusAsync({ includeCounts: false })).toMatchObject({
          custom: {
            indexIdentity: { status: "mismatched", owner: "configuration", code: "provider" },
          },
        });
        await fallbackConfigured.close();

        const upgrader = await createManager({ provider, purpose: "cli" });
        await upgrader.sync({ reason: "cli" });
        expect(providerBatchCalls).toBeGreaterThan(batchCallsAfterBootstrap);
        await upgrader.close();

        await expect(reopened.search("Sapphire post-restart")).resolves.toEqual([
          expect.objectContaining({ path: "MEMORY.md", source: "memory" }),
        ]);
        expect(providerQueryCalls).toBeGreaterThan(queryCallsAfterBootstrap);

        await writeMemory("Alpha topic\n\nSapphire post-restart note.\nAmber semantic note.");
        Reflect.set(reopened, "dirty", true);
        await expect(reopened.sync({ reason: "watch" })).resolves.toBeUndefined();
        await expect(reopened.search("Amber semantic")).resolves.toEqual([
          expect.objectContaining({ path: "MEMORY.md", source: "memory" }),
        ]);
        expect(await reopened.statusAsync({ includeCounts: false })).toMatchObject({
          provider: "openai",
          model: "mock-embed",
          custom: {
            indexIdentity: { status: "valid" },
            searchMode: "hybrid",
          },
        });
      }
    },
  );

  it("keeps degraded bootstrap state intact during post-cooldown watch sync on an FTS-only index", async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    providerAvailable = true;
    providerEmbeddingError = providerQueryError = quotaError();
    const memoryManager = await createManager();
    await expect(memoryManager.search("Alpha topic")).resolves.toHaveLength(1);
    const providerCreatesAfterBootstrap = createEmbeddingProviderMock.mock.calls.length;
    const batchCallsAfterBootstrap = providerBatchCalls;

    clock.mockReturnValue(now + 31_000);
    await writeMemory("Alpha topic\n\nPost-cooldown watch update.");
    Reflect.set(memoryManager, "dirty", true);
    await expect(memoryManager.sync({ reason: "watch" })).resolves.toBeUndefined();

    expect(createEmbeddingProviderMock).toHaveBeenCalledTimes(providerCreatesAfterBootstrap);
    expect(providerBatchCalls).toBe(batchCallsAfterBootstrap);
    expect(await memoryManager.statusAsync({ includeCounts: false })).toMatchObject({
      provider: "none",
      dirty: false,
      custom: {
        indexIdentity: { status: "valid" },
        searchMode: "fts-only",
        providerState: {
          mode: "degraded",
          reason: expect.stringContaining("embedding quota exhausted"),
        },
        providerUnavailableReason: expect.stringContaining("embedding quota exhausted"),
      },
    });
  });

  it("bootstraps semantic embeddings when an empty FTS-only index gains its first note", async () => {
    await fs.rm(path.join(workspaceDir, "MEMORY.md"), { force: true });
    const empty = await createManager({ provider: "none" });
    await empty.sync({ force: true });
    await empty.close();
    await closeAllMemorySearchManagers();

    providerAvailable = true;
    await writeMemory("Alpha topic\n\nFirst note after adding embeddings.");
    const reopened = await createManager();
    await expect(reopened.search("First note after adding embeddings")).resolves.toEqual([
      expect.objectContaining({ path: "MEMORY.md", source: "memory" }),
    ]);
    expect(providerBatchCalls).toBeGreaterThan(0);
    expect(providerQueryCalls).toBeGreaterThan(0);
    expect(await reopened.statusAsync({ includeCounts: false })).toMatchObject({
      provider: "openai",
      model: "mock-embed",
      custom: {
        indexIdentity: { status: "valid" },
        searchMode: "hybrid",
      },
    });
  });
});
