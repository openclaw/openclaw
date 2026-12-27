import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import fs from "node:fs";
import path from "node:path";
import { getEnvironmentData } from "node:worker_threads";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { memoryTextSearchSchema } from "../../packages/memory-host-sdk/src/host/memory-search-schema.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { prepareDoctorDatabasePreflight } from "../commands/doctor-database-preflight.js";
import { beginDoctorMaintenance } from "../commands/doctor-maintenance.js";
import { prepareDoctorDatabaseMigrations } from "../commands/doctor-schema-migrations.js";
import { readClosedTranscriptTurnInDatabase } from "../config/sessions/session-accessor.transcript-range.worker.js";
import { reconcileSessionTranscriptIndexInTransaction } from "../config/sessions/session-transcript-index.js";
import type { TranscriptTurnBoundary } from "../config/sessions/transcript-entry-anchor.js";
import {
  createTranscriptEventInserter,
  createTranscriptPayloadUpdater,
  prepareTranscriptPayload,
} from "../config/sessions/transcript-payload.js";
import type { ContextEngine } from "../context-engine/types.js";
import { withEngineStoreAdmission as admit } from "../infra/database-engine/admission-scope.js";
import { resolveDatabaseEngineSelection } from "../infra/database-engine/config.js";
import * as engineSelection from "../infra/database-engine/context.js";
import { resetDatabaseEngineSelectionForTest } from "../infra/database-engine/context.test-support.js";
import { openPostgresEngineTestStore } from "../infra/database-engine/engine-store.test-support.js";
import { getPostgresPhysicalFacts as postgresFacts } from "../infra/database-engine/physical-facts.js";
import { iterateSqliteQuerySync } from "../infra/kysely-sync.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { dropPostgresTestSchemas } from "../infra/postgres-sync/schema-cleanup.test-support.js";
import { isPostgresSqlConnection, type EngineConnection } from "../infra/sql-connection.js";
import { retireSqliteDatabaseAdmissionForPath as retireAdmission } from "../infra/sqlite-database-admission.js";
import { migrateHistoricalTranscriptDirectives } from "../infra/state-migrations.transcript-directives.js";
import { readUpdateDatabaseGenerationsIsolated } from "../infra/update-candidate-state.js";
import { createNonExitingRuntime } from "../runtime.js";
import { readOpenVoiceSessions } from "../talk/client-voice-session-lookup.worker.js";
import { OPENCLAW_AGENT_SCHEMA_VERSION as schemaVersion } from "./openclaw-agent-db-contract.js";
import { agentEngineSchema } from "./openclaw-agent-db-engine.js";
import { resolveOpenClawAgentSqlitePath } from "./openclaw-agent-db.paths.js";
import {
  createDatabaseOpener,
  expectAnchorOnly,
  loadOwners,
} from "./openclaw-agent-db.postgres.test-support.js";
import {
  closeOpenClawStateDatabaseAsync,
  openOpenClawStateDatabase,
  repairOpenClawStateDatabaseIndexesForDoctor,
} from "./openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "./openclaw-state-db.paths.js";

const closeReceipts = vi.hoisted(() => vi.fn());
vi.mock("../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (name: string) => {
      const logger = actual.createSubsystemLogger(name);
      return name === "state/agent-db" ? { ...logger, info: closeReceipts } : logger;
    },
  };
});

const configured: unknown = getEnvironmentData("openclaw.test.workboard.connection");
const connection = typeof configured === "string" ? configured : undefined;
const prefix = `agenttest_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
let root: string;
let client: pg.Client;
let owners: Awaited<ReturnType<typeof loadOwners>>;
let openDatabase: ReturnType<typeof createDatabaseOpener>;

const targetFor = (sessionId: string, agentId = "actor", key = sessionId) => ({
  agentId,
  sessionId,
  sessionKey: `agent:${agentId}:${key}`,
  storePath: path.join(root, "agents", agentId, "sessions", "sessions.json"),
  env: process.env,
});

async function createSession(sessionId: string, agentId = "actor", key = sessionId) {
  const target = targetFor(sessionId, agentId, key);
  await owners.upsertSessionEntryCore(target, { sessionId, updatedAt: 1 });
  return target;
}

const closeDatabase = (databasePath: string) =>
  admit(() => owners.closeOpenClawAgentDatabaseByPath(databasePath));

function exportFts(database: { db: EngineConnection }, sessionId: string) {
  return Array.from(
    iterateSqliteQuerySync(
      database.db,
      owners.selectSessionTranscriptFtsRows(database.db, sessionId),
    ),
  );
}

async function queryRows<T extends pg.QueryResultRow = pg.QueryResultRow>(
  sql: string,
  values?: unknown[],
) {
  return (await client.query<T>(sql, values)).rows;
}
if (connection) {
  owners = await loadOwners();
  openDatabase = createDatabaseOpener(owners);
}
const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterAll(async () => {
    if (!connection) {
      return;
    }
    try {
      if (owners) {
        admit(() => {
          for (const options of [
            { agentId: "main" },
            { agentId: "actor" },
            { agentId: "migration" },
            { agentId: "alternate", path: path.join(root, "explicit", "openclaw-agent.sqlite") },
            { agentId: "wrong-owner", path: path.join(root, "wrong-owner", "agent.sqlite") },
            { agentId: "drift", path: path.join(root, "drift", "agent.sqlite") },
          ]) {
            const database = owners.getOpenClawAgentDatabaseIfOpen(options);
            if (database) {
              owners.closeOpenClawAgentDatabaseByPath(database.path);
            }
          }
        });
        await owners.cleanupSessionStateForTest({ stateDir: root });
      }
      await dropPostgresTestSchemas(client, prefix);
    } finally {
      await client?.end();
      resetDatabaseEngineSelectionForTest();
      vi.unstubAllEnvs();
      cleanup();
    }
  }),
);

describe.skipIf(!connection)("PostgreSQL agent database owner", () => {
  beforeAll(async () => {
    root = tempDirs.make("agent-postgres-");
    vi.stubEnv("OPENCLAW_STATE_DIR", root);
    const database = {
      engine: "postgres" as const,
      postgres: { connection: connection!, schemaPrefix: prefix },
    };
    fs.writeFileSync(
      path.join(root, "openclaw.json"),
      JSON.stringify({
        database,
        plugins: { enabled: false },
        agents: { entries: { migration: {} } },
      }),
    );
    engineSelection.installDatabaseEngineSelection(
      await resolveDatabaseEngineSelection({ database }),
    );
    client = new pg.Client({ connectionString: connection });
    await client.connect();
    await client.query("CREATE EXTENSION IF NOT EXISTS unaccent WITH SCHEMA public");
  });
  beforeEach(() => vi.stubEnv("OPENCLAW_STATE_DIR", root));

  it("uses the partial indexes for PostgreSQL voice-session lookups", () => {
    const options = { agentId: "voice-plans" };
    const sessionKey = "agent:voice-plans:target";
    const scope = "talk-client-voice-sessions";
    using database = openDatabase(options);
    const db = database.db;
    assert(isPostgresSqlConnection(db));
    database.write(
      `INSERT INTO cache_entries (scope, key, value_json, updated_at)
       SELECT ?, n::text, json_build_object(
         'version', 1, 'agentId', 'voice-plans', 'voiceSessionId', n::text,
         'sessionKey', CASE WHEN n = 1 THEN ? ELSE 'agent:voice-plans:other-' || n END,
         'origin', 'client', 'status', CASE WHEN n BETWEEN 3 AND 2700 THEN 'closed' ELSE 'open' END,
         'createdAt', n, 'updatedAt', n
       )::text, n
       FROM generate_series(1, 3000) AS n`,
      scope,
      sessionKey,
    );
    database.write(
      "INSERT INTO cache_entries (scope, key, value_json, updated_at) VALUES (?, ?, ?, ?)",
      scope,
      "malformed",
      "{broken",
      1,
    );
    admit(() => db.exec("ANALYZE cache_entries"));

    const plans = [];
    using query = vi.spyOn(db, "query");
    for (const input of [
      { kind: "legacy", ...options, sessionKey },
      { kind: "stale", ...options, updatedBefore: 1000, excludeVoiceSessionId: "2" },
    ] as const) {
      query.mockClear();
      expect(admit(() => readOpenVoiceSessions(options, input)).matches).toEqual([
        { voiceSessionId: "1", sessionKey },
      ]);
      const lookup = query.mock.calls.find(([sql]) => sql.includes('from "cache_entries"'));
      assert(lookup, `expected ${input.kind} lookup on the admitted store`);
      const [statement, parameters] = lookup;
      const explained = admit(() => db.query(`EXPLAIN ${statement}`, parameters));
      plans.push(explained.rows.map((row) => row["QUERY PLAN"]).join("\n"));
    }
    expect(plans).toEqual([
      expect.stringContaining("idx_agent_voice_session_open_scope"),
      expect.stringContaining("idx_agent_voice_session_open_updated"),
    ]);

    // Even an explicit derived-column write must not override the record.
    const projection = () =>
      database.get(
        "SELECT open_voice_agent_id, open_voice_session_key, open_voice_origin, open_voice_updated_at FROM cache_entries WHERE key = '1'",
      );
    const empty = {
      open_voice_agent_id: null,
      open_voice_session_key: null,
      open_voice_origin: null,
      open_voice_updated_at: null,
    };
    database.write(
      "UPDATE cache_entries SET scope = 'other', open_voice_updated_at = 99 WHERE key = '1'",
    );
    expect(projection()).toEqual(empty);
    database.write("UPDATE cache_entries SET scope = ?, updated_at = 7 WHERE key = '1'", scope);
    expect(projection()).toEqual({
      open_voice_agent_id: "voice-plans",
      open_voice_session_key: sessionKey,
      open_voice_origin: "client",
      open_voice_updated_at: 7,
    });
    database.write(
      "UPDATE cache_entries SET value_json = ? WHERE key = '1'",
      '{"status":"closed"}',
    );
    expect(projection()).toEqual(empty);
    database.write(
      "UPDATE cache_entries SET value_json = ? WHERE key = '1'",
      '{"status":"open","agentId":3,"sessionKey":false,"origin":{}}',
    );
    expect(projection()).toEqual({ ...empty, open_voice_updated_at: 7 });
  });

  it("inspects clean PostgreSQL transcripts and preserves history requiring a file repair backup", async () => {
    const target = await createSession("doctor-transcript", "doctor-transcripts", "main");
    await owners.appendTranscriptMessage(target, {
      message: { role: "assistant", content: "Keep [[literal]] text." },
      now: 1,
    });
    using database = openDatabase({ agentId: target.agentId });
    const inspect = () => {
      let result: ReturnType<typeof migrateHistoricalTranscriptDirectives> | undefined;
      admit(() => {
        result = migrateHistoricalTranscriptDirectives({
          env: process.env,
          preparedTargets: [
            {
              agentId: target.agentId,
              path: database.path,
              realPath: fs.realpathSync.native(database.path),
              source: "configured",
            },
          ],
        });
      });
      return result!;
    };
    expect(await inspect()).toEqual({ changes: [], warnings: [] });
    const eventQuery =
      "SELECT event_json FROM transcript_events WHERE message_role = 'assistant' LIMIT 1";
    const event = JSON.parse(String(database.get(eventQuery)?.event_json));
    event.message.content = [{ type: "text", text: "[[reply_to_current]] Legacy reply" }];
    const raw = JSON.stringify(event);
    database.write(
      "UPDATE transcript_events SET event_json = ? WHERE message_role = 'assistant'",
      raw,
    );
    expect(await inspect()).toEqual({
      changes: [],
      warnings: [expect.stringContaining("PostgreSQL cannot use SQLite repair")],
    });
    expect(database.get(eventQuery)).toEqual({ event_json: raw });
    expectAnchorOnly(database.path);
  });

  it("closes default and explicit stores with paired handles and a PostgreSQL receipt", async () => {
    for (const options of [
      { agentId: "main" },
      { agentId: "alternate", path: path.join(root, "explicit", "openclaw-agent.sqlite") },
    ]) {
      const database = openDatabase(options);
      assert(isPostgresSqlConnection(database.db));
      const anchor = database.db.anchor;
      closeReceipts.mockClear();
      expect(await owners.closeOpenClawAgentDatabaseByPathAsync(database.path)).toBe(true);
      expect([database.db.isOpen, anchor.isOpen]).toEqual([false, false]);
      expect(closeReceipts).toHaveBeenCalledWith(
        `agent database clean-close receipt: postgres-closed; agent=${options.agentId}`,
        expect.objectContaining({ agentId: options.agentId, receipt: "postgres-closed" }),
      );
    }
  });

  it("reuses one idle PostgreSQL backend across sequential read-only session opens", async () => {
    await createSession("readonly-reuse");
    const backend = () =>
      admit(() => {
        const opened = owners.openOpenClawAgentDatabaseReadOnly({ agentId: "actor" });
        assert(opened.found);
        try {
          return opened.database.db.prepare("SELECT pg_backend_pid() AS pid").get()?.pid;
        } finally {
          opened.database.close();
        }
      });
    expect(backend()).toBe(backend());
  });

  it("returns idle PostgreSQL backends without revoking logical readers or active borrowers", async () => {
    await createSession("readonly-scope-release");
    const { OpenClawAgentDatabaseReadOnlyScope } =
      await import("./openclaw-agent-db-readonly-scope.js");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      admit(() => {
        for (const cached of [false, true]) {
          const scope = new OpenClawAgentDatabaseReadOnlyScope(cached);
          const options = { agentId: "actor" };
          try {
            const first = scope.retain(options);
            const second = scope.retain(options);
            assert(first.found && second.found);
            const db = first.database.db;
            const pid = db.prepare("SELECT pg_backend_pid() AS pid").get()?.pid;
            second.claim.release();
            vi.advanceTimersByTime(30 * 60_000);
            expect(first.claim.isCurrent()).toBe(true);
            first.claim.release();
            expect(scope.hasRetainedConnection).toBe(true);
            const reused = scope.read(({ db: reusedDb }) => reusedDb, options);
            expect(reused).toEqual({ found: true, value: db });
            const other = owners.openOpenClawAgentDatabaseReadOnly(options);
            assert(other.found);
            try {
              vi.advanceTimersByTime(30 * 60_000);
              expect(scope.hasRetainedConnection).toBe(false);
              expect(other.database.db.prepare("SELECT pg_backend_pid() AS pid").get()?.pid).toBe(
                pid,
              );
            } finally {
              other.database.close();
            }
          } finally {
            scope.close();
          }
        }
      });
    } finally {
      vi.advanceTimersByTime(3 * 60_000);
      vi.useRealTimers();
    }
  });

  it("bounds physical backends across retained logical stores without repeating admission", async () => {
    const agents = Array.from({ length: 4 }, (_, index) => `retained-scope-${index}`);
    for (const agentId of agents) {
      await createSession("bounded-readers", agentId);
    }
    const { OpenClawAgentDatabaseReadOnlyScope } =
      await import("./openclaw-agent-db-readonly-scope.js");
    const scopes = agents.map((agentId) => ({
      agentId,
      scope: new OpenClawAgentDatabaseReadOnlyScope(),
    }));
    const databases: EngineConnection[] = [];
    const pids: unknown[] = [];
    const lockBase = Number.parseInt(randomUUID().replaceAll("-", "").slice(0, 10), 16);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      admit(() => {
        scopes.forEach(({ scope, agentId }, index) => {
          const result = scope.read(
            ({ db }) => {
              databases.push(db);
              db.prepare("SELECT pg_advisory_lock(?)").get(lockBase + index);
              return db.prepare("SELECT pg_backend_pid() AS pid").get()?.pid;
            },
            { agentId },
          );
          assert(result.found);
          pids.push(result.value);
        });
      });
      await client.query("BEGIN; SET LOCAL lock_timeout = '1s'");
      for (const backend of [...new Set(pids)].slice(0, -2)) {
        await client.query("SELECT pg_advisory_xact_lock($1)", [lockBase + pids.indexOf(backend)]);
      }
      expect(
        (await queryRows("SELECT pid FROM pg_stat_activity WHERE pid = ANY($1)", [pids])).length,
      ).toBeLessThanOrEqual(2);
      await client.query("ROLLBACK");
      vi.advanceTimersByTime(3 * 60_000);
      expect(scopes.every(({ scope }) => scope.hasRetainedConnection)).toBe(true);
      const statements: unknown[] = [];
      const observer = (event: unknown) => statements.push(event);
      const observations = channel("openclaw.database.statement");
      observations.subscribe(observer);
      try {
        admit(() => {
          scopes.forEach(({ scope, agentId }, index) => {
            const result = scope.read(
              ({ db }) => {
                expect(db).toBe(databases[index]);
                return db.prepare("SELECT pg_backend_pid() AS pid").get()?.pid;
              },
              { agentId },
            );
            assert(result.found);
            expect(result.value).not.toBe(pids[index]);
          });
        });
        expect(statements).toHaveLength(agents.length);
      } finally {
        observations.unsubscribe(observer);
      }
    } finally {
      await client.query("ROLLBACK");
      scopes.forEach(({ scope }) => scope.close());
      vi.advanceTimersByTime(3 * 60_000);
      vi.useRealTimers();
    }
  });

  it("updates captured PostgreSQL families through Doctor before agent startup, retaining rows and search", async () => {
    const target = targetFor("migration-session", "migration", "main");
    const memorySearch = memoryTextSearchSchema("unicode61");
    const assertMemorySearch = (db: EngineConnection) => {
      expect(
        db
          .prepare(`SELECT id, text FROM memory_index_chunks
            WHERE openclaw_search @@ plainto_tsquery('openclaw_simple_unaccent', 'cafe')`)
          .all(),
      ).toEqual([{ id: "migration-memory", text: "café optional memory" }]);
    };
    const options = { agentId: target.agentId };
    const databasePath = resolveOpenClawAgentSqlitePath(options);
    fs.mkdirSync(path.dirname(databasePath), { recursive: true });
    const migration = agentEngineSchema.postgresMigrations!.find((step) => step.version === 28)!;
    const facts = admit(() => {
      using anchor = openNodeSqliteDatabase(databasePath);
      const db = openPostgresEngineTestStore({
        anchor,
        schema: {
          ...agentEngineSchema,
          version: 27,
          ...migration.fromSchema,
          postgresVectorDecoderVersion: migration.fromSchema.postgresVectorDecoderVersion,
          postgresVectorSearchVersion: migration.fromSchema.postgresVectorSearchVersion,
          postgresTextSearchVersion: migration.fromSchema.postgresTextSearchVersion,
        },
        input: { connection: connection!, schemaPrefix: prefix },
      });
      try {
        assert(isPostgresSqlConnection(db));
        db.runTransaction(() => {
          db.exec(`INSERT INTO schema_meta VALUES ('primary', 'agent', 27, 'migration', NULL, 1, 1);
            INSERT INTO session_key_contract (id, main_key, updated_at) VALUES (1, 'main', 0);
            INSERT INTO memory_index_state VALUES (1, 0);
            INSERT INTO session_nodes
            (session_key, current_session_id, entry_json, entry_valid, updated_at)
            VALUES ('${target.sessionKey}', '${target.sessionId}', '${JSON.stringify({ sessionId: target.sessionId, updatedAt: 1 })}', 1, 1);
            INSERT INTO session_windows
            (session_id, session_key, created_at, updated_at, transcript_updated_at)
            VALUES ('${target.sessionId}', '${target.sessionKey}', 1, 1, 1);
            INSERT INTO memory_entry_origins
            (entry_key, agent_id, session_id, session_key, origin_class, observed_at)
            VALUES ('retained-memory', '${target.agentId}', '${target.sessionId}', '${target.sessionKey}', 'agent', 1);
            INSERT INTO memory_index_chunks
            (chunk_rowid, id, path, start_line, end_line, hash, model, text, embedding, updated_at)
            VALUES (1, 'migration-memory', 'memory/migration.md', 1, 1, 'migration-hash',
              'text-only', 'café optional memory', decode('', 'hex'), 1);`);
          db.exec(`INSERT INTO cache_entries (scope, key, value_json, updated_at) VALUES
            ('talk-client-voice-sessions', 'before-upgrade', '{"status":"open","agentId":"main"}', 7),
            ('usage', 'unrelated', '{"status":"open"}', 8);`);
          const insert = createTranscriptEventInserter(db, target.sessionId);
          for (const [seq, [id, parentId, role, content]] of (
            [
              ["migration-user", null, "user", "migration searchable archive"],
              ["migration-reply", "migration-user", "assistant", "migration retained reply"],
            ] as const
          ).entries()) {
            const event = { type: "message", id, parentId, message: { role, content } };
            insert({ seq, eventJson: JSON.stringify(event), createdAt: 1 });
            db.prepare(`INSERT INTO transcript_event_identities
              (session_id, event_id, seq, event_type, parent_id, created_at)
              VALUES (?, ?, ?, 'message', ?, 1)`).run(
              target.sessionId,
              event.id,
              seq,
              event.parentId,
            );
          }
          reconcileSessionTranscriptIndexInTransaction(db, target.sessionId);
        });
        owners.admitAgentEngineSearchExtensions(
          db,
          { "memory.text": memorySearch },
          () => undefined,
        );
        assertMemorySearch(db);
        const admitted = postgresFacts(db);
        assert(admitted);
        return admitted;
      } finally {
        db.close();
      }
    });
    try {
      const retained = await queryRows(
        `SELECT session_id, event_id, parent_id FROM "${facts.namespace}".transcript_event_identities ORDER BY seq`,
      );
      retireAdmission(databasePath);
      admit(() => openOpenClawStateDatabase());
      await closeOpenClawStateDatabaseAsync();
      const paths = [resolveOpenClawStateSqlitePath(), databasePath];
      const databaseGenerations = await readUpdateDatabaseGenerationsIsolated(paths);
      const anchors = paths.map((file) => fs.readFileSync(file));
      resetDatabaseEngineSelectionForTest();
      const schemas = await prepareDoctorDatabasePreflight({ preserveSourceArtifacts: true });
      const maintenance = await beginDoctorMaintenance({
        options: { repair: true, nonInteractive: true },
        root: null,
        runtime: createNonExitingRuntime(),
        databaseGenerations,
      });
      assert(maintenance);
      try {
        await maintenance.run(async () => {
          await repairOpenClawStateDatabaseIndexesForDoctor();
          await prepareDoctorDatabaseMigrations({
            env: process.env,
            databasePaths: [databasePath],
            agentDatabaseTargets: schemas.agentDatabaseMigrationDiscovery?.discovery.schemaTargets,
            pendingDatabasePaths: schemas.pendingMigrations?.map((entry) => entry.path) ?? [],
            pendingMigrations: schemas.pendingMigrations,
          });
        });
      } finally {
        await maintenance.release();
      }
      expect(paths.map((file) => fs.readFileSync(file))).toEqual(anchors);
      const upgraded = openDatabase(options);
      const upgradedDb = upgraded.db;
      assert(isPostgresSqlConnection(upgradedDb));
      expect(postgresFacts(upgraded.db)?.version).toBe(schemaVersion);
      admit(() => {
        assertMemorySearch(upgraded.db);
        expect(
          upgraded.db
            .prepare(
              "SELECT key, open_voice_agent_id, open_voice_updated_at FROM cache_entries ORDER BY key",
            )
            .all(),
        ).toEqual([
          { key: "before-upgrade", open_voice_agent_id: "main", open_voice_updated_at: 7 },
          { key: "unrelated", open_voice_agent_id: null, open_voice_updated_at: null },
        ]);
        expect(
          upgraded.db.prepare("SELECT * FROM session_transcript_active_event_facts").all(),
        ).toEqual([]);
        expect(() =>
          upgradedDb.runTransaction(() => {
            upgraded.db.exec("DROP TABLE session_transcript_active_event_facts");
            createTranscriptPayloadUpdater(
              upgraded.db,
              target.sessionId,
            )({
              seq: 0,
              ...prepareTranscriptPayload(upgraded.db, '{"type":"custom","id":"repair"}'),
            });
          }),
        ).toThrow(/session_transcript_active_event_facts/);
        expect(
          upgraded.get("SELECT schema_version FROM schema_meta WHERE meta_key = 'primary'"),
        ).toEqual({ schema_version: schemaVersion });
        expect(
          upgraded.get(
            "SELECT version, fingerprint, ddl_hash, server_major FROM openclaw_schema_meta",
          ),
        ).toEqual({
          version: schemaVersion,
          fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
          ddl_hash: expect.stringMatching(/^[0-9a-f]{64}$/),
          server_major: facts.capabilities.serverMajor,
        });
      });
      expect(
        await queryRows(`SELECT revision FROM "${facts.namespace}".memory_index_state`),
      ).toEqual([{ revision: "1" }]);
      const navigationFunction = await queryRows(
        `SELECT p.proisstrict, p.proconfig FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = $1 AND p.proname = 'openclaw_transcript_navigation_check'`,
        [facts.namespace],
      );
      expect(navigationFunction).toEqual([
        { proisstrict: true, proconfig: ["search_path=pg_catalog"] },
      ]);
      expect(
        await queryRows(
          `SELECT session_id, event_id, parent_id FROM "${facts.namespace}".transcript_event_identities ORDER BY seq`,
        ),
      ).toEqual(retained);
      admit(() => {
        expect(
          upgraded.db.prepare("SELECT entry_key, origin_class FROM memory_entry_origins").all(),
        ).toEqual([{ entry_key: "retained-memory", origin_class: "agent" }]);
      });
      expect(await owners.searchSessionTranscripts({ ...target, query: "archive" })).toMatchObject({
        hits: [expect.objectContaining({ messageId: "migration-user" })],
      });
      closeDatabase(databasePath);
      await owners.closeOpenClawAgentDatabaseByPathAsync(databasePath);
      retireAdmission(databasePath);
      const reopened = openDatabase(options);
      admit(() => assertMemorySearch(reopened.db));
    } finally {
      closeDatabase(databasePath);
      await owners.closeOpenClawAgentDatabaseByPathAsync(databasePath);
    }
  });

  it("appends and hydrates plain transcript JSON and drains interleaved turns through the agent worker in FIFO order", async () => {
    const {
      appendTranscriptMessage,
      prepareSessionTranscriptHydration,
      openContextEngineTurnOutboxWorkerStore,
      drainContextEngineTurnOutbox,
    } = owners;
    const target = await createSession("postgres-transcript");
    const paths = "src/index.ts\0README.md\0";
    const answer = `Matching files: ${paths}`;
    const maxBytes = 100_000;
    const boundaries: TranscriptTurnBoundary[] = [];
    let parentId: string | undefined;
    for (const [index, key] of ["z-first", "a-second", "m-third"].entries()) {
      const user = await appendTranscriptMessage(target, {
        message: { role: "user", content: `${key} ${"λ🦞".repeat(1_000)}` },
        parentId,
        now: index * 3 + 1,
      });
      parentId = user?.messageId;
      if (index === 0) {
        for (const message of [
          { role: "toolResult", content: paths, __openclaw: { runId: key } },
          { role: "user", content: "Which files changed today?" },
          {
            role: "toolResult",
            content: "x".repeat(maxBytes) + "\0",
            __openclaw: { runId: "other" },
          },
        ]) {
          parentId = (
            await appendTranscriptMessage(target, { message, parentId, now: index * 3 + 2 })
          )?.messageId;
        }
      }
      const reply = await appendTranscriptMessage(target, {
        message: {
          role: "assistant",
          content: index === 0 ? answer : `${key} reply`,
          __openclaw: { runId: key },
          ...(index === 0 && { openclawDelivery: { replyToId: user?.messageId } }),
        },
        parentId,
        now: index * 3 + 3,
      });
      assert(user?.anchor && reply?.anchor);
      boundaries.push({
        admission: { ...user.anchor, logicalTurnId: key, role: "user" },
        terminal: reply.anchor,
      });
      parentId = reply.messageId;
    }
    const database = openDatabase({ agentId: "actor" });
    assert(isPostgresSqlConnection(database.db));
    const facts = postgresFacts(database.db);
    assert(facts);
    const hydrated = await prepareSessionTranscriptHydration(target).read();
    const payloads = await queryRows<{ event_json: string; event_zstd: Buffer | null }>(
      `SELECT event_json, event_zstd FROM "${facts.namespace}".transcript_events ORDER BY seq`,
    );
    expect(
      payloads.every((row) => row.event_zstd === null && typeof row.event_json === "string"),
    ).toBe(true);
    expect(payloads.map((row) => JSON.parse(row.event_json))).toEqual(hydrated.snapshot.events);
    const activeFacts = await queryRows<{
      serialized_bytes: string;
      dependency_navigation_json: string;
      event_json: string;
    }>(
      `SELECT facts.serialized_bytes, facts.dependency_navigation_json, event.event_json
       FROM "${facts.namespace}".session_transcript_active_event_facts facts
       JOIN "${facts.namespace}".transcript_events event USING (session_id, seq)
       WHERE facts.session_id = $1 ORDER BY facts.seq`,
      [target.sessionId],
    );
    expect(activeFacts).toHaveLength(9);
    for (const row of activeFacts) {
      expect(Number(row.serialized_bytes)).toBe(Buffer.byteLength(row.event_json, "utf8") + 1);
      expect(row.dependency_navigation_json).toBe("{}");
    }
    {
      using query = vi.spyOn(database.db, "query");
      const turn = admit(() =>
        readClosedTranscriptTurnInDatabase(database.db, {
          boundary: boundaries[0]!,
          maxBytes,
          maxEvents: 10,
        }),
      );
      expect(turn.kind).toBe("ok");
      const transferred = query.mock.results.reduce(
        (bytes, result) =>
          bytes +
          (result.type === "return" ? Buffer.byteLength(JSON.stringify(result.value.rows)) : 0),
        0,
      );
      expect.soft(transferred, "PostgreSQL worker read excluded output").toBeLessThan(maxBytes);
    }
    const pendingTarget = await createSession("postgres-pending-facts");
    await appendTranscriptMessage(pendingTarget, {
      message: {
        role: "assistant",
        content: "Pending automation output",
        provider: "openclaw",
        model: "automation-result",
        excludeFromContext: true,
        openclawModelPlacement: "pending",
      },
    });
    const pendingFacts = await queryRows<(typeof activeFacts)[number]>(
      `SELECT facts.serialized_bytes, facts.dependency_navigation_json, event.event_json
       FROM "${facts.namespace}".session_transcript_active_event_facts facts
       JOIN "${facts.namespace}".transcript_events event USING (session_id, seq)
       WHERE facts.session_id = $1`,
      [pendingTarget.sessionId],
    );
    expect(pendingFacts).toHaveLength(1);
    expect(Number(pendingFacts[0]!.serialized_bytes)).toBe(
      Buffer.byteLength(pendingFacts[0]!.event_json, "utf8") + 1,
    );
    expect(JSON.parse(pendingFacts[0]!.dependency_navigation_json)).toMatchObject({
      type: "message",
      message: { excludeFromContext: true, openclawModelPlacement: "pending", content: [] },
    });
    let store = openContextEngineTurnOutboxWorkerStore({ agentId: "actor", path: database.path });
    const filter = { engineId: "postgres-fixture" };
    const enqueue = (boundary: TranscriptTurnBoundary) =>
      store.enqueueIntent({ ...filter, admission: boundary.admission });
    const publish = async (boundary: TranscriptTurnBoundary) => {
      await store.acceptIntent({ ...filter, boundary });
      expect(await store.publishClosedTurn({ ...filter, boundary, maxBytes, maxEvents: 10 })).toBe(
        "ok",
      );
    };
    await enqueue(boundaries[0]!);
    await enqueue(boundaries[1]!);
    await publish(boundaries[0]!);
    await enqueue(boundaries[2]!);
    await publish(boundaries[1]!);
    await publish(boundaries[2]!);
    const queued = await queryRows<{ advancement_key: string; enqueue_sequence: string }>(
      `SELECT advancement_key, enqueue_sequence FROM "${facts.namespace}".context_engine_turn_outbox ORDER BY enqueue_sequence`,
    );
    expect(queued.map((row) => row.advancement_key)).toEqual(["z-first", "a-second", "m-third"]);
    expect(queued.map((row) => Number(row.enqueue_sequence))).toEqual([1, 2, 3]);
    closeDatabase(database.path);
    await owners.cleanupSessionStateForTest({ stateDir: root });
    await client.query(
      `UPDATE "${facts.namespace}".context_engine_turn_outbox SET created_at = 4 - enqueue_sequence`,
    );
    store = openContextEngineTurnOutboxWorkerStore({ agentId: "actor", path: database.path });
    const committed: string[] = [];
    const engine: ContextEngine = {
      info: { id: filter.engineId, name: "PostgreSQL fixture" },
      ingest: async () => ({ ingested: true }),
      assemble: async ({ messages }) => ({ messages, estimatedTokens: 0 }),
      compact: async () => ({ ok: true, compacted: false }),
      commitTurn: async ({ advancementKey, messages }) => {
        committed.push(advancementKey);
        expect
          .soft(messages.map((message) => message.role))
          .toEqual(
            advancementKey === "z-first"
              ? ["user", "toolResult", "assistant"]
              : ["user", "assistant"],
          );
        if (advancementKey === "z-first") {
          expect(messages[1]).toMatchObject({ content: paths });
          expect(messages.at(-1)).toMatchObject({ content: answer });
        }
        return { status: "committed" };
      },
    };
    const warn = vi.fn();
    expect(
      await drainContextEngineTurnOutbox({ store, engine, engineId: filter.engineId, warn }),
    ).toEqual({ pending: false });
    expect(committed).toEqual(["z-first", "a-second", "m-third"]);
    expect(warn).not.toHaveBeenCalled();
    expect(
      await queryRows(`SELECT count(*) FROM "${facts.namespace}".context_engine_turn_outbox`),
    ).toEqual([{ count: "0" }]);
  });

  it("preserves FTS row identity for nullable and repeated IDs across bounded inserts", async () => {
    const count = 515;
    const sessionId = `fts-identities-${count}`;
    const options = { agentId: "actor" };
    const database = openDatabase(options);
    const postgres = database.db;
    assert(isPostgresSqlConnection(postgres));
    const facts = postgresFacts(postgres);
    assert(facts);
    const entries = Array.from({ length: count }, (_, index) => ({
      messageId: index % 4 < 2 ? null : "repeated",
      text: `ftskeytoken${index}`,
      role: index % 2 ? "assistant" : "user",
      timestamp: index,
    }));
    let statements = 0;
    const observation = channel("openclaw.database.statement");
    const observe = (value: unknown) => {
      if (isRecord(value) && value.engine === "postgres") {
        statements += 1;
      }
    };
    admit(() =>
      owners.runOpenClawAgentWriteTransaction(({ db }) => {
        const insert = owners.createSessionTranscriptFtsInserter(db, sessionId);
        observation.subscribe(observe);
        try {
          insert(entries);
        } finally {
          observation.unsubscribe(observe);
        }
      }, options),
    );
    const persisted = await queryRows(
      `SELECT r.id, r.id = f.rowid AS same_id, r.message_id AS owner_message_id,
          f.message_id, f.text, f.role, f.timestamp
          FROM "${facts.namespace}".session_transcript_fts_rows r
          LEFT JOIN "${facts.namespace}".session_transcript_fts f ON f.rowid = r.id
          WHERE r.session_id = $1 ORDER BY f.timestamp`,
      [sessionId],
    );
    const expected = entries.map(({ messageId, ...entry }) => ({
      message_id: messageId,
      ...entry,
    }));
    expect(persisted.map(({ id: _id, ...row }) => row)).toEqual(
      expected.map((entry) => ({ same_id: true, owner_message_id: entry.message_id, ...entry })),
    );
    const ids = persisted.map((row) => BigInt(row.id));
    for (let index = 1; index < ids.length; index++) {
      expect(ids[index]).toBeGreaterThan(ids[index - 1]!);
    }
    expect(admit(() => exportFts(database, sessionId))).toEqual(expected);
    expect(statements).toBe(2);
    admit(() => {
      const next = owners.openAgentEngineStore(
        postgres.anchor,
        options.agentId,
        database.path,
        true,
      );
      assert(isPostgresSqlConnection(next));
      try {
        expect(next.prepare("SELECT pg_backend_pid() AS pid").get()?.pid).not.toBe(
          postgres.prepare("SELECT pg_backend_pid() AS pid").get()?.pid,
        );
        next.runTransaction(() =>
          owners.createSessionTranscriptFtsInserter(next, `${sessionId}-next`)(entries.slice(0, 2)),
        );
        const later = next
          .prepare("SELECT id FROM session_transcript_fts_rows WHERE session_id = ? ORDER BY id")
          .all(`${sessionId}-next`);
        expect(later).toHaveLength(2);
        expect(BigInt(String(later[0]!.id))).toBeGreaterThan(ids.at(-1)!);
        expect(BigInt(String(later[1]!.id))).toBeGreaterThan(BigInt(String(later[0]!.id)));
      } finally {
        next.close();
      }
    });
  });

  it("preserves recent-search cutoffs and cold-export order for equal-timestamp batches", () => {
    const events = Array.from({ length: 130 }, (_, index) => ({
      type: "message",
      id: `ordered-${index}`,
      parentId: index === 0 ? null : `ordered-${index - 1}`,
      timestamp: 1,
      message: { role: "user", content: `chronologyneedle entry ${index}` },
    }));
    admit(() => {
      const options = { agentId: "actor" };
      const target = {
        ...options,
        sessionId: "fts-chronology",
        sessionKey: "agent:actor:fts-chronology",
      };
      using database = openDatabase(options);
      owners.runOpenClawAgentWriteTransaction((writer) => {
        expect(
          owners.appendTranscriptEventsInTransaction(writer, target, events, {
            scheduleProjectionReconcile: false,
          }),
        ).toBe(events.length);
      }, options);
      expect(exportFts(database, target.sessionId).map((row) => row.message_id)).toEqual(
        events.map((event) => event.id),
      );
      for (const limit of [1, 3, 25]) {
        const result = owners.searchSessionTranscriptsReadOnlySync(
          { ...target, query: "chronologyneedle", order: "recent", limit },
          { ...options, path: database.path },
        );
        expect(result.hits.map((hit) => hit.messageId)).toEqual(
          events
            .slice(-limit)
            .toReversed()
            .map((event) => event.id),
        );
      }
    });
  });

  it.each(["ownership", "schema drift"])("refuses changed %s after readmission", async (change) => {
    const agentId = change === "ownership" ? "wrong-owner" : "drift";
    const options = { agentId, path: path.join(root, agentId, "agent.sqlite") };
    const database = openDatabase(options);
    assert(isPostgresSqlConnection(database.db));
    const facts = postgresFacts(database.db);
    assert(facts);
    closeDatabase(database.path);
    retireAdmission(database.path);
    await client.query(
      change === "ownership"
        ? `UPDATE "${facts.namespace}".schema_meta SET agent_id = 'different'`
        : `ALTER TABLE "${facts.namespace}".cache_entries ADD COLUMN unexpected TEXT`,
    );
    expect(() => openDatabase(options)).toThrow(
      change === "ownership"
        ? /belongs to agent different; requested agent wrong-owner/
        : /schema drift/i,
    );
  });
});
