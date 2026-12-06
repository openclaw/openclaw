import fs from "node:fs/promises";
import path from "node:path";
import { createPermitPool } from "openclaw/plugin-sdk/concurrency-runtime";
import type { OpenKeyedStoreOptions } from "openclaw/plugin-sdk/plugin-state-runtime";
import {
  createPluginStateKeyedStoreForTests,
  resetPluginStateStoreForTests,
} from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { openOpenClawAgentDatabase } from "openclaw/plugin-sdk/sqlite-runtime";
import {
  requireNativeSqliteDatabase,
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
  closeOpenClawStateDatabaseAsync,
  openOpenClawStateDatabase,
  prepareAgentDatabaseStartupVerification,
  readOpenClawDatabaseQuarantineFailure,
  verifyAgentDatabaseStartupIntegrity,
} from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { resolvePreferredOpenClawTmpDir } from "openclaw/plugin-sdk/temp-path";
import { afterAll, beforeAll, expect } from "vitest";
import { configureMemoryCoreState } from "./memory-core-state.js";
import {
  ensureMemorySessionTombstones,
  recordMemorySessionTombstonesInDatabase,
} from "./memory-session-tombstones.js";

const MEMORY_CORE_PLUGIN_ID = "memory-core";

export function readMemoryForgetTombstonesForTest(params: { agentId: string }) {
  const { db } = openOpenClawAgentDatabase(params);
  return db
    .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?")
    .get("memory_session_tombstones")
    ? db
        .prepare(`SELECT session_id AS sessionId, agent_id AS agentId, reason,
        created_at AS createdAt FROM memory_session_tombstones
        WHERE agent_id = ? ORDER BY session_id`)
        .all(params.agentId)
    : [];
}

export function seedMemoryForgetTombstones(
  params: Parameters<typeof recordMemorySessionTombstonesInDatabase>[1],
): number {
  const db = requireNativeSqliteDatabase(openOpenClawAgentDatabase({ agentId: params.agentId }).db);
  ensureMemorySessionTombstones(db);
  return recordMemorySessionTombstonesInDatabase(db, params);
}

export async function verifyMemoryDatabaseCorruptionForTest(pathname: string): Promise<void> {
  // Replaced files cannot reuse the original connection's clean integrity receipt.
  const replacementPath = `${pathname}.replacement`;
  await fs.copyFile(pathname, replacementPath);
  await fs.rename(replacementPath, pathname);
  const env = { ...process.env };
  const controller = new AbortController();
  openOpenClawStateDatabase({ env });
  // A failed synchronous FULL open only latches locally; startup publishes durable quarantine.
  const verification = prepareAgentDatabaseStartupVerification(
    { agentId: "main", paths: [pathname], env, signal: controller.signal },
    {
      isCurrent: () => !controller.signal.aborted,
      verifyIntegrity: verifyAgentDatabaseStartupIntegrity,
    },
    createPermitPool(1),
  );
  try {
    expect(verification).toBeDefined();
    await verification!.verify();
    expect(
      readOpenClawDatabaseQuarantineFailure("agent", pathname, { env, fresh: true }),
    ).toMatchObject({
      name: "SqliteIntegrityError",
      message: expect.stringContaining("foreign_key_check"),
    });
  } finally {
    verification?.revoke();
    controller.abort();
  }
}

export async function seedMemoryIndexWithOrphanedProvenance(): Promise<string> {
  const database = openOpenClawAgentDatabase({ agentId: "main" });
  database.db.exec(`
    PRAGMA foreign_keys = OFF;
    INSERT INTO memory_index_chunks (
      id, path, source, start_line, end_line, hash, model, text, embedding, updated_at
    ) VALUES (
      'orphaned-chunk', 'memory/orphan.md', 'memory', 1, 1,
      'hash', 'none', 'orphaned memory', x'', 1
    );
    INSERT INTO memory_index_chunk_provenance (
      chunk_id, origin_class, session_kind, observed_at
    ) VALUES ('orphaned-chunk', 'agent', 'unknown', 1);
    DELETE FROM memory_index_chunks WHERE id = 'orphaned-chunk';
    PRAGMA foreign_keys = ON;
  `);
  expect(database.db.prepare("PRAGMA foreign_key_check").all()).toEqual([
    expect.objectContaining({
      table: "memory_index_chunk_provenance",
      parent: "memory_index_chunks",
    }),
  ]);
  await closeOpenClawAgentDatabasesAsync();
  await verifyMemoryDatabaseCorruptionForTest(database.path);
  return database.path;
}

export async function configureMemoryCoreStateForTests(
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const testEnv = { ...env };
  configureMemoryCoreState(<T>(options: OpenKeyedStoreOptions) =>
    createPluginStateKeyedStoreForTests<T>(MEMORY_CORE_PLUGIN_ID, { ...options, env: testEnv }),
  );
}

export function resetMemoryCoreStateForTests(): void {
  configureMemoryCoreState((_options: OpenKeyedStoreOptions) => {
    throw new Error("memory-core SQLite state store is not configured");
  });
}

export function createMemoryCoreTestHarness() {
  let fixtureRoot = "";

  beforeAll(async () => {
    await configureMemoryCoreStateForTests();
    fixtureRoot = await fs.mkdtemp(
      path.join(resolvePreferredOpenClawTmpDir(), "memory-core-test-fixtures-"),
    );
  });

  afterAll(async () => {
    if (!fixtureRoot) {
      return;
    }
    // The agent close releases its leases through shared state and reopens it, so the
    // shared handle is released second; otherwise Windows fails the removal with EBUSY.
    closeOpenClawAgentDatabasesForTest();
    await closeOpenClawStateDatabaseAsync();
    resetPluginStateStoreForTests();
    await fs.rm(fixtureRoot, { recursive: true, force: true });
    resetMemoryCoreStateForTests();
  });

  return {
    createTempWorkspace: (prefix: string) => fs.mkdtemp(path.join(fixtureRoot, prefix)),
  };
}
