import { createHash } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { getEnvironmentData } from "node:worker_threads";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { agentEngineSchema } from "../../state/openclaw-agent-db-engine.js";
import { getOpenClawAgentMigrationSchema } from "../../state/openclaw-agent-schema-history.js";
import {
  expectVersion,
  migrationFixture,
  seedVersion,
} from "../../state/schema-migration.test-support.js";
import type { PostgresSyncConnection } from "../postgres-sync/connection.js";
import type { EngineConnection } from "../sql-connection.js";
import { withEngineStoreAdmission } from "./admission-scope.js";
import type { StoreSchema } from "./contract.js";
import { createPostgresEngineTestFixture } from "./engine-store.test-support.js";

const configured = getEnvironmentData("openclaw.test.workboard.connection");
const connection = typeof configured === "string" ? configured : undefined;
const dirs = useAutoCleanupTempDirTracker(afterEach);
const version = 36;
const indexNames = [
  "idx_memory_index_sources_basename",
  "idx_memory_index_sources_exact_path",
  "idx_memory_index_sources_stem",
];

function migration() {
  const step = agentEngineSchema.postgresMigrations?.find((item) => item.version === version);
  if (!step) {
    throw new Error("Missing agent memory-path migration");
  }
  return step;
}

function seedMemory(db: EngineConnection): void {
  db.prepare(
    `INSERT INTO memory_index_sources (id, path, source, hash, mtime, size)
     VALUES (1, ?, 'memory', 'source-hash', 12, 34)`,
  ).run("./Memory\\Cafe\u0301.md");
  db.prepare(
    `INSERT INTO memory_index_chunks
       (chunk_rowid, id, path, source, start_line, end_line, hash, model, text, embedding, updated_at)
     VALUES (1, 'chunk', ?, 'memory', 2, 3, 'chunk-hash', 'synthetic', 'preserved body', ?, 56)`,
  ).run("./Memory\\Cafe\u0301.md", new Uint8Array([0, 255, 1]));
}

function memoryRows(db: EngineConnection) {
  return {
    sources: db.prepare("SELECT * FROM memory_index_sources ORDER BY id").all(),
    chunks: db.prepare("SELECT * FROM memory_index_chunks ORDER BY chunk_rowid").all(),
  };
}

function indexes(db: PostgresSyncConnection) {
  return db
    .prepare(
      `SELECT c.relname AS name, c.oid::text AS oid, pg_get_indexdef(c.oid) AS definition
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_index i ON i.indexrelid = c.oid
       WHERE n.nspname = ? ORDER BY c.relname`,
    )
    .all(db.schema);
}

it("reconstructs the byte-identical PostgreSQL schema-35 predecessor", () => {
  expect(createHash("sha256").update(migration().fromSchema.postgres).digest("hex")).toBe(
    "4d1fc7b70e14edbb5ce281cc15c29e6726d6e2105088c3337ac5a2762f4a305b",
  );
});

const withSqliteFixture = migrationFixture({
  predecessor: version - 1,
  target: version,
  scope: ["schema_meta"],
  seed(database) {
    database.exec(getOpenClawAgentMigrationSchema(version - 1));
    seedVersion(database, version - 1);
    seedMemory(database);
  },
});

it("advances SQLite metadata without changing schema or retained memory", async () => {
  await withSqliteFixture("memory-path-migration.sqlite", async ({ database, migrate }) => {
    const schema = () =>
      database.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY name").all();
    const beforeSchema = schema();
    const beforeRows = memoryRows(database);
    await migrate();
    expectVersion(database, version);
    expect(schema()).toEqual(beforeSchema);
    expect(memoryRows(database)).toEqual(beforeRows);
    await migrate();
    expect(schema()).toEqual(beforeSchema);
    expect(memoryRows(database)).toEqual(beforeRows);
  });
});

describe.skipIf(!connection)("PostgreSQL memory path index migration", () => {
  it("adds only the three derived indexes and preserves rows and every existing index", () => {
    withEngineStoreAdmission(() => {
      const step = migration();
      const target: StoreSchema = {
        ...agentEngineSchema,
        ...step.schema,
        version,
        postgresTextSearchVersion: step.schema.postgresTextSearchVersion,
        postgresMigrations: agentEngineSchema.postgresMigrations?.filter(
          (item) => item.version <= version,
        ),
      };
      const source: StoreSchema = {
        ...target,
        ...step.fromSchema,
        version: version - 1,
        postgresTextSearchVersion: step.fromSchema.postgresTextSearchVersion,
        postgresMigrations: [],
      };
      using fixture = createPostgresEngineTestFixture({
        directory: dirs.make("pg-memory-path-migration-"),
        connection: connection!,
        schemaPrefix: "memory_path_migration",
        schema: source,
      });
      const { open, invalidate } = fixture;
      const original = open(source);
      original.runTransaction(() => {
        original
          .prepare(
            `INSERT INTO schema_meta
             (meta_key, role, schema_version, agent_id, app_version, created_at, updated_at)
             VALUES ('primary', 'agent', 35, 'main', 'migration-fixture', 0, 0)`,
          )
          .run();
        seedMemory(original);
      });
      const beforeRows = memoryRows(original);
      const beforeIndexes = indexes(original);
      const isMemoryPathIndex = (index: (typeof beforeIndexes)[number]) =>
        indexNames.some((name) => index.name === name);
      expect(beforeIndexes.filter(isMemoryPathIndex)).toEqual([]);
      invalidate();
      const upgraded = open(target);
      expect(
        upgraded.prepare("SELECT version FROM openclaw_schema_meta WHERE store = 'agent'").get(),
      ).toEqual({ version });
      expect(upgraded.prepare("SELECT schema_version FROM schema_meta").get()).toEqual({
        schema_version: version,
      });
      expect(memoryRows(upgraded)).toEqual(beforeRows);
      const afterIndexes = indexes(upgraded);
      expect(afterIndexes.filter((index) => !isMemoryPathIndex(index))).toEqual(beforeIndexes);
      expect(afterIndexes.filter(isMemoryPathIndex)).toEqual(
        indexNames.map((name) =>
          expect.objectContaining({ name, definition: expect.stringContaining("USING btree") }),
        ),
      );
      invalidate();
      const statements: string[] = [];
      const observe = (event: unknown) => {
        if (isRecord(event) && event.engine === "postgres" && typeof event.sql === "string") {
          statements.push(event.sql);
        }
      };
      const observation = channel("openclaw.database.statement");
      observation.subscribe(observe);
      try {
        const reopened = open(target);
        expect(indexes(reopened)).toEqual(afterIndexes);
        expect(memoryRows(reopened)).toEqual(beforeRows);
        expect(statements.filter((sql) => /^\s*(?:CREATE|ALTER|DROP|DO)\b/iu.test(sql))).toEqual(
          [],
        );
      } finally {
        observation.unsubscribe(observe);
      }
      invalidate();
      const current = open(agentEngineSchema);
      expect(
        current.prepare("SELECT version FROM openclaw_schema_meta WHERE store = 'agent'").get(),
      ).toEqual({ version: agentEngineSchema.version });
      expect(current.prepare("SELECT schema_version FROM schema_meta").get()).toEqual({
        schema_version: agentEngineSchema.version,
      });
      expect(memoryRows(current)).toEqual(beforeRows);
      // v49 replaces the two voice indexes and retires the general cache time index.
      // Every other v36 index must still have its original definition and physical OID.
      const currentIndexes = indexes(current);
      const changedCacheIndexes = new Set([
        "idx_agent_cache_updated",
        "idx_agent_voice_session_open_scope",
        "idx_agent_voice_session_open_updated",
      ]);
      const retained = afterIndexes.filter((index) => !changedCacheIndexes.has(String(index.name)));
      const retainedNames = new Set(retained.map((index) => index.name));
      expect(currentIndexes.filter((index) => retainedNames.has(index.name))).toEqual(retained);
      expect(currentIndexes.filter((index) => changedCacheIndexes.has(String(index.name)))).toEqual(
        [
          {
            name: "idx_agent_voice_session_open_scope",
            oid: expect.any(String),
            definition: `CREATE INDEX idx_agent_voice_session_open_scope ON ${current.schema}.cache_entries USING btree (open_voice_agent_id, open_voice_session_key, open_voice_origin) WHERE (open_voice_updated_at IS NOT NULL)`,
          },
          {
            name: "idx_agent_voice_session_open_updated",
            oid: expect.any(String),
            definition: `CREATE INDEX idx_agent_voice_session_open_updated ON ${current.schema}.cache_entries USING btree (open_voice_updated_at) WHERE (open_voice_updated_at IS NOT NULL)`,
          },
        ],
      );
      expect(current.prepare("SELECT * FROM session_transcript_cold_archive_chunks").all()).toEqual(
        [],
      );
    });
  });
});
