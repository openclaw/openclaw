import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import * as memorySessions from "openclaw/plugin-sdk/memory-core-host-engine-sessions";
import {
  loadSqliteVecExtension,
  openOpenClawAgentDatabaseReadOnly,
} from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import {
  captureOpenClawAgentDatabaseExecution,
  openOpenClawAgentDatabase,
  resolveOpenClawAgentSqlitePath,
  tableExists,
} from "openclaw/plugin-sdk/sqlite-runtime";
import * as sqliteRuntime from "openclaw/plugin-sdk/sqlite-runtime";
import {
  requireNativeSqliteDatabase,
  observeHostDataSql,
} from "openclaw/plugin-sdk/sqlite-runtime-testing";
import {
  openNodeSqliteDatabase,
  readSqliteDatabaseWriteTokenForPath,
} from "openclaw/plugin-sdk/sqlite-worker-runtime";
import { describe, expect, it, vi } from "vitest";
import { runInMemoryTestBackgroundContext } from "./background-context.test-support.js";
import { MemoryIndexDatabase } from "./manager-database-context.js";
import {
  createManagerIndexFixture,
  holdMemoryTestOperation,
} from "./manager-index.test-support.js";
import { bindSqliteWorkerBackend } from "./manager-publication.worker.js";
import * as memorySourceState from "./manager-source-state.js";

const { closeAllMemorySearchManagers, getMemorySearchManager } = await import("./index.js");
const schemaRead =
  /sqlite_(?:schema|master)|pragma_(?:table|index|foreign_key)|\bPRAGMA\s+(?:encoding|user_version|schema_version|integrity_check|quick_check|foreign_key_check|table_info|table_xinfo|index_list|index_info|index_xinfo)\b|\bFROM\s+"?schema_meta\b/iu;
const statusRead =
  /memory_index_|memory_embedding_cache|sqlite_(?:schema|master)|\b(?:pragma_)?(?:table_info|table_xinfo|table_list|foreign_key_list|index_list|index_info)\b/i;
const vectorTable = "memory_index_chunks_vec";
const main = { agentId: "main" };

function observeSql(predicate: (sql: string) => boolean) {
  const queries: string[] = [];
  const observed = observeHostDataSql((sql) => {
    if (predicate(sql)) {
      queries.push(sql);
    }
  });
  return { queries, [Symbol.dispose]: () => observed.restore() };
}

describe("memory index schema admission", () => {
  const fixture = createManagerIndexFixture({
    getMemorySearchManager,
    closeAllMemorySearchManagers,
  });

  it("cancels manager preflight without poisoning a later acquisition", async () => {
    const controller = new AbortController();
    const gate = holdMemoryTestOperation(() => undefined);
    const inspectSources = memorySourceState.inspectMemorySourceState.bind(memorySourceState);
    const inspection = vi
      .spyOn(memorySourceState, "inspectMemorySourceState")
      .mockImplementationOnce(async (params) => {
        await gate.run();
        return inspectSources(params);
      });
    const cfg = fixture.createConfig({ provider: "none", sources: ["memory"] });
    const pending = getMemorySearchManager({
      runInBackgroundContext: runInMemoryTestBackgroundContext,
      cfg,
      ...main,
      purpose: "cli",
      inspectSources: true,
      signal: controller.signal,
    });
    try {
      await Promise.race([gate.entered, pending]);
      controller.abort(new Error("Preflight cancelled"));
      gate.release();
      const result = await pending;
      expect(result.manager).toBeNull();
      expect(result.error).toBeUndefined();
      const retry = await fixture.getFreshManager(cfg, "cli", true);
      expect(
        (await retry.statusAsync()).sourceCounts?.find((source) => source.source === "memory")
          ?.eligible,
      ).toBeGreaterThan(0);
    } finally {
      gate.release();
      inspection.mockRestore();
      const result = await pending.catch(() => undefined);
      await result?.manager?.close?.();
    }
  });

  it("stops schema admission after cancelled preparation and allows reacquisition", async () => {
    const controller = new AbortController();
    const admissions: string[] = [];
    const open = sqliteRuntime.openOpenClawAgentSqliteWorkerStoreV2;
    vi.spyOn(sqliteRuntime, "openOpenClawAgentSqliteWorkerStoreV2").mockImplementationOnce(
      async (options, authority, input) => {
        const worker = await open(options, authority, {
          ...input,
          onAdmitted(request) {
            input.onAdmitted?.(request);
            if (controller.signal.aborted) {
              admissions.push(request.stage);
            }
          },
        });
        const prepare = worker.prepare.bind(worker);
        vi.spyOn(worker, "prepare").mockImplementationOnce(async (...args) => {
          await prepare(...args);
          controller.abort(new Error("Prepared acquisition cancelled"));
        });
        return worker;
      },
    );
    const cfg = fixture.createConfig({ provider: "none", sources: ["memory"] });
    const result = await getMemorySearchManager({
      runInBackgroundContext: runInMemoryTestBackgroundContext,
      cfg,
      ...main,
      purpose: "cli",
      signal: controller.signal,
    });
    expect(result.manager).toBeNull();
    expect(result.error).toBeUndefined();
    expect(admissions).not.toContain("transaction");
    const retry = await fixture.getFreshManager(cfg, "cli");
    await expect(retry.sync({ reason: "cli" })).resolves.toBeUndefined();
    expect((await retry.statusAsync()).chunks).toBeGreaterThan(0);
  });

  it("does not read session source state after an interrupted corpus lookup", async () => {
    const cfg = fixture.createConfig({
      provider: "none",
      sources: ["memory", "sessions"],
      sessionMemory: true,
    });
    await fixture.seedSessionTranscript({
      sessionId: "cancelled-corpus",
      messages: [{ role: "user", content: "Remember the cobalt telescope.", timestamp: 1 }],
    });
    const manager = await fixture.getFreshManager(cfg, "cli");
    const controller = new AbortController();
    const cancelled = new Error("Corpus lookup cancelled");
    const gate = holdMemoryTestOperation(() => undefined);
    const listCorpus =
      memorySessions.listSessionTranscriptCorpusEntriesForAgent.bind(memorySessions);
    const corpus = vi
      .spyOn(memorySessions, "listSessionTranscriptCorpusEntriesForAgent")
      .mockImplementationOnce(async (agentId, options) => {
        const entries = await listCorpus(agentId, options);
        await gate.run();
        return entries;
      });
    const reads = vi.spyOn(MemoryIndexDatabase.prototype, "readSourceState");
    const sync = manager.sync({ reason: "cli", force: true, signal: controller.signal });
    try {
      await Promise.race([gate.entered, sync]);
      controller.abort(cancelled);
      gate.release();
      await expect(sync).rejects.toBe(cancelled);
      expect(reads.mock.calls.some(([query]) => query.source === "sessions")).toBe(false);
    } finally {
      gate.release();
      await Promise.allSettled([sync]);
      corpus.mockRestore();
      reads.mockRestore();
    }
  });

  it("reports an uninitialized status without creating agent or registry databases", async () => {
    const agentPath = resolveOpenClawAgentSqlitePath(main);
    const statePath = path.join(fixture.paths.stateDir, "state", "openclaw.sqlite");
    using observed = observeSql((sql) => statusRead.test(sql));
    const result = await getMemorySearchManager({
      runInBackgroundContext: runInMemoryTestBackgroundContext,
      cfg: fixture.createConfig({
        cacheEnabled: true,
        sources: ["memory", "sessions"],
        sessionMemory: true,
      }),
      ...main,
      purpose: "status",
      inspectSources: true,
    });
    const manager = result.manager;
    try {
      expect(result.error).toBeUndefined();
      assert(manager, "Expected an uninitialized status manager");
      await expect(manager.probeEmbeddingAvailability()).resolves.toMatchObject({ ok: true });
      expect(manager.status()).toMatchObject({
        files: 0,
        chunks: 0,
        dirty: true,
        cache: { enabled: true, entries: 0 },
        vector: { index: { state: "empty" } },
        storage: {
          databaseBytes: 0,
          walBytes: 0,
          embeddingCacheBytes: 0,
          embeddingCacheEntries: 0,
        },
        custom: { indexIdentity: { status: "missing" } },
      });
      await manager.close?.();
      expect(observed.queries).toEqual([]);
      await expect(fs.access(agentPath)).rejects.toThrow("ENOENT");
      await expect(fs.access(statePath)).rejects.toThrow("ENOENT");
    } finally {
      await manager?.close?.();
    }
  });

  it("starts a fresh agent index and makes a subsequent turn searchable", async () => {
    const cfg = fixture.createConfig({
      provider: "none",
      vectorEnabled: false,
      sources: ["memory", "sessions"],
      sessionMemory: true,
    });
    const agentPath = resolveOpenClawAgentSqlitePath(main);
    await expect(fs.access(agentPath)).rejects.toThrow("ENOENT");
    await fs.mkdir(path.dirname(agentPath), { recursive: true });
    const canonicalPath = path.join(
      await fs.realpath(path.dirname(agentPath)),
      path.basename(agentPath),
    );
    const creator = captureOpenClawAgentDatabaseExecution(main, {
      expectedCreationIdentity: { key: `path:${canonicalPath}`, canonicalPath },
    });
    try {
      const manager = await fixture.getFreshManager(cfg);
      await fixture.seedSessionTranscript({
        sessionId: "fresh-agent-turn",
        messages: [
          { role: "user", content: "Remember the cobalt telescope.", timestamp: 1 },
          { role: "assistant", content: "Stored the cobalt telescope.", timestamp: 2 },
        ],
      });
      await manager.sync({ reason: "test", force: true });
      expect(await manager.search("cobalt telescope")).toEqual(
        expect.arrayContaining([expect.objectContaining({ source: "sessions" })]),
      );
    } finally {
      await creator.release();
    }
  });

  it.each([false, true])(
    "admits published and shadow schemas off-thread (vectors: %s)",
    async (vectorEnabled) => {
      const cfg = fixture.createConfig({
        provider: vectorEnabled ? "openai" : "none",
        vectorEnabled,
      });
      openOpenClawAgentDatabase(main);
      let publishedAdmitted = false;
      using observed = observeSql((sql) =>
        publishedAdmitted
          ? schemaRead.test(sql)
          : new Error().stack?.includes("/memory-schema") === true,
      );
      const schemaSql = observed.queries;
      const manager = await fixture.getFreshManager(cfg, "cli");
      expect.soft(schemaSql.splice(0), "published admission").toEqual([]);
      publishedAdmitted = true;
      await manager.sync({ reason: "test", force: true });
      expect.soft(schemaSql.splice(0), "shadow admission").toEqual([]);
      expect(await manager.statusAsync()).toMatchObject({
        files: 1,
        fts: { available: true },
        custom: { indexIdentity: { status: "valid" } },
      });
      expect(await manager.search("Zebra")).toEqual([
        expect.objectContaining({ path: "memory/2026-01-12.md" }),
      ]);
      expect.soft(schemaSql, "search after vector publication").toEqual([]);
      if (vectorEnabled) {
        const { db } = openOpenClawAgentDatabase(main);
        expect(tableExists(db, vectorTable)).toBe(true);
      }
    },
  );

  it("retains admission when the publication owner creates vectors on an admitted agent", async () => {
    const database = openOpenClawAgentDatabase(main);
    const quarantinePath = path.join(fixture.paths.stateDir, "state", "openclaw-quarantine.sqlite");
    expect(readSqliteDatabaseWriteTokenForPath(quarantinePath)).toBeDefined();
    using quarantine = openNodeSqliteDatabase(quarantinePath, { readOnly: true });
    expect(quarantine.isOpen).toBe(true);
    const loaded = await loadSqliteVecExtension({ db: requireNativeSqliteDatabase(database.db) });
    expect(loaded.ok, loaded.error).toBe(true);
    const reader = openOpenClawAgentDatabaseReadOnly(main, { allowExtension: true });
    assert(reader.found, "Expected an admitted reader");
    const readerDb = reader.database.db;
    const backend = bindSqliteWorkerBackend(
      { kind: "agent" },
      {
        databasePath: database.path,
        database: requireNativeSqliteDatabase(database.db),
        admit: () => {},
      },
    );
    try {
      const readerExtension = await loadSqliteVecExtension({
        db: requireNativeSqliteDatabase(readerDb),
      });
      expect(readerExtension.ok, readerExtension.error).toBe(true);
      expect([database.db, readerDb].map((db) => tableExists(db, vectorTable))).toEqual([
        false,
        false,
      ]);
      const state = {
        vector: { enabled: true, available: true },
        fts: { enabled: false, available: false },
        extensionPath: loaded.extensionPath,
      };
      expect(
        backend.execute({
          type: "vector.ensure",
          input: { dimensions: 2, state },
        }),
      ).toMatchObject({ ok: true, facts: { hasVectorTable: true } });
      using observed = observeSql((sql) => schemaRead.test(sql));
      expect(tableExists(readerDb, vectorTable)).toBe(true);
      database.db.close();
      expect(tableExists(openOpenClawAgentDatabase(main).db, vectorTable)).toBe(true);
      expect(observed.queries).toEqual([]);
      expect(readerDb.prepare(`SELECT count(*) AS count FROM ${vectorTable}`).get()).toEqual({
        count: 0,
      });
    } finally {
      backend.close();
      reader.database.close();
    }
  });

  it("refuses real schema drift when reopening a memory manager", async () => {
    const cfg = fixture.createConfig({ provider: "none", vectorEnabled: false });
    const manager = await fixture.getFreshManager(cfg, "cli");
    await manager.close();
    const { db } = openOpenClawAgentDatabase(main);
    db.exec("ALTER TABLE memory_index_sources ADD COLUMN unexpected TEXT");
    const result = await getMemorySearchManager({
      runInBackgroundContext: runInMemoryTestBackgroundContext,
      cfg,
      ...main,
      purpose: "cli",
    });
    expect(result.manager).toBeNull();
    expect(result.error).toContain("canonical memory source identity schema is invalid");
    expect(db.prepare("SELECT name FROM pragma_table_info('memory_index_sources')").all()).toEqual(
      expect.arrayContaining([{ name: "unexpected" }]),
    );
  });
});
