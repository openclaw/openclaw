import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import {
  onInternalSessionTranscriptUpdate,
  resolveSessionTranscriptsDirForAgent,
} from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import {
  listSessionTranscriptCorpusEntriesForAgent,
  sessionPathForFile,
  sessionPathForSessionIdentity,
} from "openclaw/plugin-sdk/memory-core-host-engine-sessions";
import { encodeMemoryEmbedding } from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import { deleteSessionEntry } from "openclaw/plugin-sdk/session-store-runtime";
import { describe, expect, it, vi } from "vitest";
import { runInMemoryTestBackgroundContext } from "./background-context.test-support.js";
import {
  createManagerIndexFixture,
  memoryIndexFixtureWriter,
} from "./manager-index.test-support.js";
import { observeDatabaseReads } from "./manager-read-observation.test-support.js";

const { closeAllMemorySearchManagers, getMemorySearchManager } = await import("./index.js");

describe("memory manager reads", () => {
  const fixture = createManagerIndexFixture({
    getMemorySearchManager,
    closeAllMemorySearchManagers,
  });
  const sessionConfig = () =>
    fixture.createConfig({ provider: "none", sources: ["sessions"], sessionMemory: true });
  const seedSession = (sessionId: string, content: string, senderIsOwner?: boolean) =>
    fixture.seedSessionTranscript({
      sessionId,
      messages: [{ role: "user", timestamp: Date.now(), content, senderIsOwner }],
    });

  async function openServingManager(cfg: ReturnType<typeof sessionConfig>) {
    // Drain the real listener's admitted work before moving its quiet-period clock.
    const background: Promise<unknown>[] = [];
    const drain = async () => {
      while (background.length) {
        await Promise.all(background.splice(0));
      }
    };
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    const manager = fixture.requireManager(
      await getMemorySearchManager({
        cfg,
        agentId: "main",
        runInBackgroundContext: (run) => {
          const result = runInMemoryTestBackgroundContext(run);
          if (result instanceof Promise) {
            background.push(result);
          }
          return result;
        },
      }),
    );
    fixture.trackManager(manager);
    await drain();
    return { manager, drain, background };
  }

  it("reports source eligibility before the index exists", async () => {
    const diagnostic = await fixture.getFreshManager(
      fixture.createConfig({ provider: "none", sources: ["memory"] }),
      "status",
      true,
    );
    expect(diagnostic.status().sourceCounts).toMatchObject([
      { source: "memory", files: 0, chunks: 0, eligible: 1, issues: [] },
    ]);
  });

  it("removes a previously indexed cron base on the serving manager's archive notification", async () => {
    fixture.provider.forceNoProvider = true;
    const sessionId = "indexed-cron-base";
    const sessionKey = "agent:main:cron:synthetic-job";
    const siblingId = "still-live";
    const chatId = "archived-chat";
    const livePath = sessionPathForSessionIdentity("main", sessionId);
    const siblingPath = sessionPathForSessionIdentity("main", siblingId);
    await fixture.seedSessionTranscript({
      sessionId,
      sessionKey,
      messages: [
        {
          role: "user",
          content: "Cobaltcronwitness user note.",
          senderIsOwner: true,
          timestamp: Date.now(),
        },
      ],
    });
    await seedSession(siblingId, "Ambercontrolwitness live note.", true);
    await seedSession(chatId, "Ambercontrolwitness ordinary chat note.", true);
    const archive = (id: string, key: string) =>
      expect(
        deleteSessionEntry({
          agentId: "main",
          sessionKey: key,
          expectedSessionId: id,
          archiveTranscript: true,
        }),
      ).resolves.toBe(true);
    await archive(chatId, `agent:main:memory:${chatId}`);
    const archivedChat = (await listSessionTranscriptCorpusEntriesForAgent("main")).find(
      (entry) => entry.artifactKind === "archive-artifact" && entry.sessionId === chatId,
    );
    if (!archivedChat) {
      throw new Error("Expected the ordinary chat archive in the fixture corpus");
    }
    const controlPaths = [siblingPath, sessionPathForFile(archivedChat.sessionFile)].toSorted();
    const cfg = sessionConfig();
    const writer = await fixture.getFreshManager(cfg, "cli");
    await writer.sync({ reason: "cli", force: true });
    await writer.close();

    const { manager, drain } = await openServingManager(cfg);
    const searchPaths = async (query: string) =>
      (await manager.search(query, { lexicalOnly: true, minScore: 0 }))
        .map((hit) => hit.path)
        .toSorted();
    const snapshot = async () => {
      const cronHits = await searchPaths("cobaltcronwitness");
      const { dbPath, dirty } = manager.status();
      if (!dbPath) {
        throw new Error("Expected a published fixture database");
      }
      using reader = new DatabaseSync(dbPath, { readOnly: true });
      const indexed = reader
        .prepare("SELECT path FROM memory_index_sources WHERE source = 'sessions' ORDER BY path")
        .all()
        .map((row) => row.path);
      return { cronHits, dirty, indexed, controls: await searchPaths("ambercontrolwitness") };
    };
    expect(await snapshot()).toEqual({
      cronHits: [livePath],
      dirty: false,
      indexed: [...controlPaths, livePath].toSorted(),
      controls: controlPaths,
    });

    await archive(sessionId, sessionKey);
    await drain();
    await vi.advanceTimersByTimeAsync(31_000);
    await drain();
    const after = await snapshot();
    expect(await listSessionTranscriptCorpusEntriesForAgent("main")).toContainEqual(
      expect.objectContaining({ artifactKind: "archive-artifact", sessionKey, sessionId }),
    );
    expect(after).toEqual({
      cronHits: [],
      dirty: false,
      indexed: controlPaths,
      controls: controlPaths,
    });
  });

  it("cleans up a cron archive while its first index write is in flight", async ({ signal }) => {
    const sessionId = "pending-cron-base";
    const sessionKey = "agent:main:cron:pending-job";
    const siblingId = "published-sibling";
    const siblingPath = sessionPathForSessionIdentity("main", siblingId);
    const cfg = fixture.createConfig({
      provider: "batch-test",
      batchEnabled: true,
      vectorEnabled: false,
      sources: ["sessions"],
      sessionMemory: true,
    });
    await seedSession(siblingId, "Ambersiblingwitness stays searchable.", true);
    const cli = await fixture.getFreshManager(cfg, "cli");
    await cli.sync({ reason: "cli", force: true });
    await cli.close();
    await fixture.seedSessionTranscript({
      sessionId,
      sessionKey,
      messages: [
        {
          role: "user",
          timestamp: 1,
          content: "Pendingcronwitness awaiting publication.",
          senderIsOwner: true,
        },
      ],
    });

    const entered = createDeferred<void>();
    const release = createDeferred<void>();
    fixture.provider.providerRuntimeBatchEntered = (_active, texts) => {
      if (texts.some((text) => text.includes("Pendingcronwitness"))) {
        fixture.provider.providerRuntimeBatchGate = release.promise;
        entered.resolve();
      }
    };
    const { manager, drain, background } = await openServingManager(cfg);
    const { dbPath } = manager.status();
    if (!dbPath) {
      throw new Error("Expected a published fixture database");
    }
    using reader = new DatabaseSync(dbPath, { readOnly: true });
    const paths = () =>
      reader
        .prepare(`
          SELECT path FROM memory_index_sources WHERE source = 'sessions'
          UNION
          SELECT path FROM memory_index_chunks WHERE source = 'sessions'
          ORDER BY path
        `)
        .all()
        .map((row) => row.path);
    await vi.advanceTimersByTimeAsync(31_000);
    const writing = Promise.all(background.splice(0));
    const resume = () => release.resolve();
    signal.addEventListener("abort", resume, { once: true });
    try {
      await Promise.race([entered.promise, writing]);
      expect(fixture.provider.providerRuntimeBatchGate).toBe(release.promise);
      expect(manager["reindexProgress"]).toBeUndefined();
      expect(paths()).toEqual([siblingPath]);
      const notifications: { file: string | undefined; targeted: boolean }[] = [];
      const unsubscribe = onInternalSessionTranscriptUpdate((update) => {
        notifications.push({ file: update.sessionFile, targeted: Boolean(update.target) });
      });
      try {
        await expect(
          deleteSessionEntry({
            agentId: "main",
            sessionKey,
            expectedSessionId: sessionId,
            archiveTranscript: true,
          }),
        ).resolves.toBe(true);
      } finally {
        unsubscribe();
      }
      const archive = (await listSessionTranscriptCorpusEntriesForAgent("main")).find(
        (entry) => entry.artifactKind === "archive-artifact" && entry.sessionId === sessionId,
      );
      expect(archive?.sessionFile).toBeTruthy();
      expect(notifications).toEqual([{ file: archive?.sessionFile, targeted: false }]);
      // Observe the archive callback through completion while its live index row is still absent.
      expect(background.length).toBeGreaterThan(0);
      await drain();
      expect(paths()).toEqual([siblingPath]);
    } finally {
      resume();
      signal.removeEventListener("abort", resume);
      await writing;
    }
    await vi.advanceTimersByTimeAsync(31_000);
    await drain();
    const hits = async (query: string) =>
      (await manager.search(query, { lexicalOnly: true, minScore: 0 })).map((hit) => hit.path);
    expect({
      cron: await hits("pendingcronwitness"),
      indexed: paths(),
      sibling: await hits("ambersiblingwitness"),
    }).toEqual({ cron: [], indexed: [siblingPath], sibling: [siblingPath] });
  });

  it("limits targeted archive cleanup to indexed live paths without pruning unrelated sources", async () => {
    const activeId = "active-read-target";
    const archivedId = "archived-read-target";
    const cronId = "excluded-cron-target";
    const cronKey = "agent:main:cron:synthetic-cleanup";
    for (const sessionId of [activeId, archivedId]) {
      await seedSession(sessionId, `${sessionId} violet memory.`);
    }
    await fixture.seedSessionTranscript({
      sessionId: cronId,
      sessionKey: cronKey,
      messages: [
        { role: "user", timestamp: Date.now(), content: "Violet cron note.", senderIsOwner: true },
      ],
    });
    const manager = await fixture.getFreshManager(sessionConfig(), "cli");
    await manager.sync({ reason: "cli", force: true });
    await expect(
      deleteSessionEntry({
        agentId: "main",
        sessionKey: `agent:main:memory:${archivedId}`,
        expectedSessionId: archivedId,
        archiveTranscript: true,
      }),
    ).resolves.toBe(true);
    await expect(
      deleteSessionEntry({
        agentId: "main",
        sessionKey: cronKey,
        expectedSessionId: cronId,
        archiveTranscript: true,
      }),
    ).resolves.toBe(true);
    const activeArchiveFile = path.join(
      resolveSessionTranscriptsDirForAgent("main"),
      `${activeId}.jsonl.deleted.2026-10-01T00-00-00.000Z`,
    );
    await fs.writeFile(
      activeArchiveFile,
      JSON.stringify({
        type: "message",
        message: { role: "user", content: "Archived cobalt note." },
      }) + "\n",
    );
    const entries = await listSessionTranscriptCorpusEntriesForAgent("main");
    const archive = entries.find((entry) => entry.sessionId === archivedId);
    const cronArchive = entries.find((entry) => entry.sessionId === cronId);
    expect(archive?.artifactKind).toBe("archive-artifact");
    if (cronArchive?.artifactKind !== "archive-artifact") {
      throw new Error("Expected the deleted cron fixture's archive");
    }
    const database = Reflect.get(manager, "db") as DatabaseSync;
    {
      const writer = memoryIndexFixtureWriter(manager);
      writer.exec("BEGIN IMMEDIATE");
      const insert = writer.prepare(
        "INSERT INTO memory_index_sources(path, source, hash, mtime, size) VALUES(?, ?, 'retained', 1, 2)",
      );
      for (let index = 0; index < 2_000; index += 1) {
        insert.run(`sessions/main/unrelated-${index}.jsonl`, "sessions");
      }
      for (const sessionId of [activeId, archivedId, cronId]) {
        insert.run(`sessions/main/${sessionId}`, "sessions");
      }
      // A previous version could also have published the excluded archive itself.
      insert.run(sessionPathForFile(cronArchive.sessionFile), "sessions");
      insert.run(`sessions/main/${archivedId}`, "memory");
      writer.exec("COMMIT");
    }
    const readSources = database.prepare(
      "SELECT * FROM memory_index_sources ORDER BY path, source",
    );
    const before = readSources.all();
    const stalePaths = new Set([
      sessionPathForSessionIdentity("main", archivedId),
      `sessions/main/${activeId}`,
      `sessions/main/${archivedId}`,
      sessionPathForSessionIdentity("main", cronId),
      `sessions/main/${cronId}`,
      sessionPathForFile(cronArchive.sessionFile),
    ]);
    const staleRows = before.filter(
      (row) => row.source === "sessions" && stalePaths.has(String(row.path)),
    );
    expect(staleRows).toHaveLength(stalePaths.size);
    const observation = observeDatabaseReads(database);
    try {
      await manager.sync({
        reason: "targeted-read-budget",
        sessions: [archivedId, archivedId].map((sessionId) => ({ agentId: "main", sessionId })),
        archiveFiles: [
          activeArchiveFile,
          archive!.sessionFile,
          archive!.sessionFile,
          cronArchive.sessionFile,
        ],
      });
    } finally {
      observation.restore();
    }
    const archivePaths = new Set([activeArchiveFile, archive!.sessionFile].map(sessionPathForFile));
    const after = readSources.all();
    expect(after.filter((row) => !archivePaths.has(String(row.path)))).toEqual(
      before.filter((row) => row.source !== "sessions" || !stalePaths.has(String(row.path))),
    );
    expect(after.filter((row) => archivePaths.has(String(row.path)))).toHaveLength(2);
    expect(await manager.search("violet", { lexicalOnly: true, minScore: 0 })).toContainEqual(
      expect.objectContaining({
        path: sessionPathForSessionIdentity("main", activeId),
        snippet: expect.stringContaining(`${activeId} violet memory.`),
      }),
    );
    const sourceReads = observation.reads.filter(({ sql }) =>
      /\bmemory_index_sources\b/i.test(sql),
    );
    expect(sourceReads.reduce((total, read) => total + read.rows, 0)).toBeLessThanOrEqual(7);
  });

  it("inspects readonly session corpus diagnostics without changing the published index", async () => {
    const sessionId = "diagnostic-corpus";
    const content = "Violet diagnostic preference remains indexed.";
    await seedSession(sessionId, content, true);
    const cfg = sessionConfig();
    const writer = await fixture.getFreshManager(cfg, "cli");
    await writer.sync({ reason: "diagnostic-baseline", force: true });
    const database: unknown = Reflect.get(writer, "db");
    if (!(database instanceof DatabaseSync)) {
      throw new Error("Expected the fixture's actual published database");
    }
    const rows = (table: string, key: string) =>
      database.prepare(`SELECT * FROM ${table} ORDER BY ${key}`).all();
    const snapshot = () => ({
      sources: rows("memory_index_sources", "id"),
      chunks: rows("memory_index_chunks", "id"),
      provenance: rows("memory_index_chunk_provenance", "chunk_id"),
      metadata: rows("memory_index_meta", "key"),
      revision: database.prepare("SELECT revision FROM memory_index_state WHERE id = 1").get(),
      nodes: rows("session_nodes", "session_key"),
      windows: rows("session_windows", "session_id"),
    });
    const before = snapshot();
    expect(before).toMatchObject({
      sources: [{ path: sessionPathForSessionIdentity("main", sessionId), source: "sessions" }],
      chunks: [{ source: "sessions", text: expect.stringContaining(content) }],
    });

    const diagnostic = await fixture.getFreshManager(cfg, "status", true);
    try {
      expect(diagnostic.status()).toMatchObject({
        files: 1,
        chunks: 1,
        sourceCounts: [{ source: "sessions", files: 1, chunks: 1, eligible: 1, issues: [] }],
      });
      expect(snapshot()).toEqual(before);
    } finally {
      await diagnostic.close();
    }
    expect(database.isOpen).toBe(true);
    expect(snapshot()).toEqual(before);
  });

  it("reuses diagnostic cache totals", async () => {
    const cfg = fixture.createConfig({ provider: "none", cacheEnabled: true });
    const manager = await fixture.getFreshManager(cfg, "cli");
    await manager.sync({ reason: "cli", force: true });
    memoryIndexFixtureWriter(manager)
      .prepare(`INSERT INTO memory_embedding_cache
      (provider, model, provider_key, hash, embedding, dims, updated_at)
      VALUES ('previous', 'previous', 'previous', 'retained', ?, 2, 1)`)
      .run(encodeMemoryEmbedding([1, 2]));
    const ordinary = manager.status();
    expect(ordinary.storage).toBeUndefined();
    expect(ordinary.cache?.entries).toBe(1);
    const diagnostic = await fixture.getFreshManager(cfg, "status", true);
    const diagnosticReads = observeDatabaseReads(Reflect.get(diagnostic, "db") as DatabaseSync);
    try {
      expect(diagnostic.status()).toMatchObject({
        cache: { entries: 1 },
        storage: { embeddingCacheEntries: 1, embeddingCacheBytes: 16 },
      });
      expect(
        diagnosticReads.reads.filter(({ sql }) => /\bmemory_embedding_cache\b/i.test(sql)),
      ).toHaveLength(1);
    } finally {
      diagnosticReads.restore();
      await diagnostic.close();
    }
  });
});
