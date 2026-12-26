import "../../test-utils/prepare-compiled-subprocesses.js";
import "./backup-worker.test-support.js";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getEnvironmentData } from "node:worker_threads";
import { zstdCompressSync } from "node:zlib";
import { Client, type QueryResultRow } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  memoryTextSearchSchema,
  memoryStandingIntentSearchSchema,
  memoryVectorSearchSchema,
} from "../../../packages/memory-host-sdk/src/host/memory-search-schema.js";
import type { MemorySearchManager } from "../../../packages/memory-host-sdk/src/host/search-manager.types.js";
import { expectBytesEqual } from "../../../test/helpers/file-snapshots.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { doctorDatabasePort } from "../../commands/doctor-database-port.js";
import { readSessionTranscriptHistoryEventPage } from "../../config/sessions/session-accessor.sqlite-history-events.js";
import { resolveVisibleHistoryEventCount } from "../../config/sessions/session-accessor.sqlite-history-projection.js";
import { readSessionTranscriptHistoryEventPageFromProjection } from "../../config/sessions/session-accessor.sqlite-history-query.js";
import { readCurrentProjectionSnapshot } from "../../config/sessions/session-accessor.sqlite-projection-read.js";
import { resolveSqliteTranscriptReadScope } from "../../config/sessions/session-accessor.sqlite-scope.js";
import { resolveSessionColdArchivePath } from "../../config/sessions/session-cold-storage-codec.js";
import { SessionTranscriptProjectionUnavailableError } from "../../config/sessions/session-transcript-projection-error.js";
import { waitForSessionTranscriptIndexReconcile } from "../../config/sessions/session-transcript-reconcile.js";
import {
  prepareColdTranscriptPayload,
  prepareTranscriptPayload,
} from "../../config/sessions/transcript-payload.js";
import type { OpenClawConfig } from "../../config/types.js";
import * as memoryRuntime from "../../plugins/memory-runtime.js";
import {
  capturePostgresBackup,
  clonePostgresUpgrade,
  preflightPostgresUpgrade,
  preparePostgresRestore,
  readBackupEngine,
} from "../../snapshot/database-backup.js";
import { createLocalSnapshotProvider } from "../../snapshot/local-repository.js";
import { OPENCLAW_AGENT_SCHEMA_VERSION } from "../../state/openclaw-agent-db-contract.js";
import { openAgentEngineStore } from "../../state/openclaw-agent-db-engine.js";
import { persistAgentSchemaMetadata } from "../../state/openclaw-agent-db-metadata-write.js";
import { getOpenClawAgentMigrationSchema } from "../../state/openclaw-agent-db-schema-helpers.js";
import { readExistingAgentSchemaMeta } from "../../state/openclaw-agent-db-schema-read.js";
import { OPENCLAW_STATE_SCHEMA_VERSION } from "../../state/openclaw-state-db-contract.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { publishTrajectoryLog, trajectoryLogPath } from "../../trajectory/runtime-log.js";
import {
  prepareTrajectoryPayload,
  readTrajectoryPayload,
  type TrajectoryPayloadRecord,
} from "../../trajectory/runtime-payload.js";
import type { DatabasePortManifest } from "../database-port-recovery.js";
import { openNodeSqliteDatabase } from "../node-sqlite.js";
import { isPostgresSqlConnection } from "../sql-connection.js";
import { admitSqliteSchema } from "../sqlite-schema-facts.js";
import { createUpdateDatabaseBackup } from "../update-database-backup.js";
import { admitStoreSearch } from "./adapters.js";
import { withEngineStoreAdmission } from "./admission-scope.js";
import { agentPortProvider } from "./agent-port.js";
import { withDatabaseEngineSelection } from "./context.js";
import { writePortAnchor } from "./port-backup.test-support.js";
import { files } from "./port-command.integration.test-support.js";
import type { PortEndpoint } from "./port-descriptor.js";
import { materializeDatabasePort, type PortDescriptor } from "./port.worker.js";
import { resolveDatabaseFamilyEngines } from "./registry.js";
import { statePortProvider } from "./state-port.js";

const configured = getEnvironmentData("openclaw.test.state.conformance.connection");
const configuredConnection = typeof configured === "string" ? configured : undefined;
const tempDirs = useAutoCleanupTempDirTracker(afterAll);

function port(
  source: PortEndpoint,
  destination: PortEndpoint,
  descriptor: PortDescriptor,
  storeId: string,
) {
  return materializeDatabasePort({ source, destination, descriptor, storeId, assertCurrent() {} });
}
const sqlite = (db: ReturnType<typeof openNodeSqliteDatabase>): PortEndpoint => ({
  engine: "sqlite",
  db,
});
const trajectoryRow = (
  event_json: string,
  event_utf8_bytes: number | null = Buffer.byteLength(event_json),
) => ({ event_json, event_payload: null, event_codec: null, event_utf8_bytes });
const trajectoryValues = (row: TrajectoryPayloadRecord) =>
  [row.event_json, row.event_payload, row.event_codec, row.event_utf8_bytes] as const;
const jsonLines = (...records: unknown[]) =>
  records.map((row) => JSON.stringify(row)).join("\n") + "\n";

describe.skipIf(!configuredConnection)("agent database port", () => {
  const database = `agent_port_${randomUUID().replaceAll("-", "")}`;
  const databaseUrl = configuredConnection ? new URL(configuredConnection) : undefined;
  if (databaseUrl) {
    databaseUrl.pathname = `/${database}`;
  }
  const connection = databaseUrl?.href;
  const databaseAdmin = new Client({ connectionString: configuredConnection });
  const client = new Client({ connectionString: connection });
  const roles = new Set<string>();
  const pg = (namespace: string): PortEndpoint => ({ engine: "postgres", db: client, namespace });
  const rows = async <T extends QueryResultRow = QueryResultRow>(sql: string, values?: unknown[]) =>
    (await client.query<T>(sql, values)).rows;
  beforeAll(async () => {
    await databaseAdmin.connect();
    await databaseAdmin.query(`CREATE DATABASE "${database}"`);
    await client.connect();
    await client.query(
      "CREATE EXTENSION unaccent; CREATE EXTENSION pg_trgm; CREATE EXTENSION vector",
    );
  });
  afterAll(async () => {
    try {
      for (const role of roles) {
        const identifier = `"${role.replaceAll('"', '""')}"`;
        await client.query(`DROP OWNED BY ${identifier}; DROP ROLE ${identifier}`);
      }
    } finally {
      await client.end();
      try {
        await databaseAdmin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
      } finally {
        await databaseAdmin.end();
      }
    }
  });

  it("ports a transcript whose text does not fit a PostgreSQL search vector", async () => {
    const descriptor = await agentPortProvider.loadDescriptor();
    using source = openNodeSqliteDatabase(":memory:");
    source.exec(descriptor.sqlite);
    source.exec(`PRAGMA user_version = ${OPENCLAW_AGENT_SCHEMA_VERSION};
      INSERT INTO schema_meta VALUES ('primary', 'agent', ${OPENCLAW_AGENT_SCHEMA_VERSION}, 'main', NULL, 1, 1);
      INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at)
        VALUES ('key', 'export', '{}', 1);
      INSERT INTO session_windows (session_id, session_key, created_at, updated_at, transcript_updated_at)
        VALUES ('export', 'key', 1, 1, 1);`);
    const text = Array.from({ length: 30_000 }, (_, i) => String(i).padStart(32, "x")).join(" ");
    const event = JSON.stringify({
      type: "message",
      id: "note",
      parentId: null,
      message: { role: "user", content: text },
    });
    source
      .prepare(
        "INSERT INTO transcript_events (session_id, seq, event_json, created_at) VALUES ('export', 0, ?, 1)",
      )
      .run(event);
    const namespace = `agent_oversize_${randomUUID().replaceAll("-", "")}`;
    await port(sqlite(source), pg(namespace), descriptor, randomUUID());
    expect(
      await rows(
        `SELECT text = $1 AS complete, openclaw_search IS NULL AS unindexed, openclaw_search_folded IS NULL AS folded_unindexed
      FROM "${namespace}".session_transcript_fts WHERE message_id = 'note'`,
        [text],
      ),
    ).toEqual([{ complete: true, unindexed: true, folded_unindexed: true }]);
  });

  it("refuses ambiguous voice JSON before publishing a PostgreSQL namespace", async () => {
    const descriptor = await agentPortProvider.loadDescriptor();
    using source = openNodeSqliteDatabase(":memory:");
    source.exec(descriptor.sqlite);
    source
      .prepare(
        "INSERT INTO cache_entries (scope, key, value_json, updated_at) VALUES ('talk-client-voice-sessions', ?, ?, 1)",
      )
      .run("private-locator", '{"status":"open","status":"closed"}');
    const namespace = `agent_voice_${randomUUID().replaceAll("-", "")}`;
    await expect(port(sqlite(source), pg(namespace), descriptor, randomUUID())).rejects.toThrow(
      /duplicate-key voice JSON; cache key SHA-256 [a-f0-9]{64}/,
    );
    expect(await rows("SELECT 1 FROM pg_namespace WHERE nspname = $1", [namespace])).toEqual([]);
  });

  it.each([
    { recorded: OPENCLAW_AGENT_SCHEMA_VERSION, published: null },
    { recorded: undefined, published: null },
  ])(
    "keeps the effective current reader floor ($recorded) through a port to PostgreSQL and back",
    async ({ recorded, published }) => {
      const descriptor = await agentPortProvider.loadDescriptor();
      using source = openNodeSqliteDatabase(":memory:");
      source.exec(descriptor.sqlite);
      persistAgentSchemaMetadata(source, "main", OPENCLAW_AGENT_SCHEMA_VERSION, recorded);
      const namespace = `agent_floor_${randomUUID().replaceAll("-", "")}`;
      const storeId = randomUUID();
      await port(sqlite(source), pg(namespace), descriptor, storeId);
      expect(
        await rows(`SELECT to_jsonb(meta) -> 'min_reader' AS floor
          FROM "${namespace}".openclaw_schema_meta AS meta WHERE store = 'agent'`),
      ).toEqual([{ floor: published }]);
      using exported = openNodeSqliteDatabase(":memory:");
      await port(pg(namespace), sqlite(exported), descriptor, storeId);
      expect(readExistingAgentSchemaMeta(exported)?.minReader).toBe(published ?? undefined);
    },
  );

  it("ports lazy raw and compressed predicates through the verified command into readable PostgreSQL history", async () => {
    await withOpenClawTestState(
      { scenario: "minimal", prefix: "agent-port-lazy-" },
      async (state) => {
        await state.writeConfig({
          database: { engine: "sqlite", postgres: { connection: connection! } },
          agents: { entries: { main: { workspace: state.workspaceDir } } },
        });
        fs.mkdirSync(state.workspaceDir, { recursive: true });
        fs.writeFileSync(path.join(state.workspaceDir, "MEMORY.md"), "Synthetic port memory.\n");
        const memory = vi
          .spyOn(memoryRuntime, "getActiveMemorySearchManagerCore")
          .mockImplementationOnce(async () => {
            const anchor = readBackupEngine(agentPath);
            if (anchor.engine !== "postgres") {
              throw new Error("Memory rebuild must use the published PostgreSQL anchor");
            }
            const manager: MemorySearchManager = {
              search: async () => [],
              readFile: async ({ relPath }) => ({ status: "not_found", path: relPath, text: "" }),
              status: () => ({
                backend: "builtin",
                provider: "fixture",
                dirty: false,
                files: 1,
                chunks: 1,
              }),
              sync: async () => {
                await client.query(`INSERT INTO "${anchor.namespace}".memory_index_chunks
                (id, path, source, start_line, end_line, hash, model, text, embedding, updated_at)
                VALUES ('fixture', 'MEMORY.md', 'memory', 1, 1, 'fixture', 'fixture', 'synthetic', '[]', 1)`);
              },
              probeEmbeddingAvailability: async () => ({ ok: true }),
              probeVectorAvailability: async () => true,
              close: async () => {},
            };
            return { manager, searchRuntimeRegistered: true };
          });
        const descriptor = await agentPortProvider.loadDescriptor();
        const agentPath = path.join(state.agentDir("main"), "openclaw-agent.sqlite");
        fs.mkdirSync(path.dirname(agentPath), { recursive: true });
        const notice = { type: "custom_message", customType: "synthetic-note", display: true };
        const events = [
          {
            ...notice,
            id: "raw-notice",
            parentId: null,
            content: "raw notice",
            timestamp: "2026-10-17T00:00:00.000Z",
          },
          {
            ...notice,
            id: "compressed-notice",
            parentId: "raw-notice",
            content: "compressed notice ".repeat(200),
            timestamp: "2026-10-17T00:00:01.000Z",
          },
        ];
        {
          using source = openNodeSqliteDatabase(agentPath);
          source.exec(descriptor.sqlite);
          source.exec(`PRAGMA user_version = ${OPENCLAW_AGENT_SCHEMA_VERSION};
            INSERT INTO schema_meta VALUES ('primary', 'agent', ${OPENCLAW_AGENT_SCHEMA_VERSION}, 'main', NULL, 1, 1);
            INSERT INTO session_key_contract (id, main_key, updated_at) VALUES (1, 'main', 0);
            INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at)
              VALUES ('agent:main:main', 'lazy-session', '{"sessionId":"lazy-session"}', 1);
            INSERT INTO session_windows (session_id, session_key, created_at, updated_at, transcript_updated_at)
              VALUES ('lazy-session', 'agent:main:main', 1, 1, 1);
            INSERT INTO transcript_rewrite_watermarks VALUES ('lazy-session', 'lazy-generation', 1);`);
          admitSqliteSchema(source);
          for (const [seq, event] of events.entries()) {
            const payload = prepareTranscriptPayload(source, JSON.stringify(event));
            expect(payload.event_zstd !== null).toBe(seq === 1);
            source
              .prepare(`INSERT INTO transcript_events
              (session_id, seq, event_json, event_zstd, event_utf8_bytes, navigation_json, created_at)
              VALUES ('lazy-session', ?, ?, ?, ?, ?, 1)`)
              .run(
                seq,
                payload.event_json,
                payload.event_zstd,
                payload.event_utf8_bytes,
                payload.navigation_json,
              );
            source
              .prepare(`INSERT INTO transcript_event_identities
              (session_id, event_id, seq, event_type, created_at)
              VALUES ('lazy-session', ?, ?, 'custom_message', 1)`)
              .run(event.id, seq);
          }
          expect(
            source
              .prepare(
                `SELECT navigation_type, navigation_display FROM transcript_events ORDER BY seq`,
              )
              .all(),
          ).toEqual([
            { navigation_type: null, navigation_display: 0 },
            { navigation_type: null, navigation_display: 0 },
          ]);
        }
        const logPath = trajectoryLogPath(agentPath, "lazy-session");
        const payload = JSON.stringify({
          type: "session.ended",
          sessionId: "lazy-session",
          runId: "ported",
        });
        await publishTrajectoryLog(
          logPath,
          {
            sessionId: "lazy-session",
            records: [
              {
                seq: 0,
                runId: "ported",
                at: 1,
                observed: 1,
                bytes: Buffer.byteLength(payload) + 1,
                payload,
              },
            ],
          },
          () => {},
        );
        try {
          const result = await doctorDatabasePort({ family: "agent", to: "postgres" });
          expect(result).toMatchObject({
            phase: "complete",
            engine: "postgres",
            stores: [agentPath],
            plannerStatistics: [{ path: agentPath, result: { status: "analyzed" } }],
            memoryRebuilds: [{ status: "rebuilt", plannerStatistics: { status: "analyzed" } }],
          });
          if (!("manifest" in result)) {
            throw new Error("Expected a completed, verified database port");
          }
          const manifest = JSON.parse(
            fs.readFileSync(result.manifest, "utf8"),
          ) as DatabasePortManifest;
          expect(manifest).toMatchObject({ state: "complete", outcome: "ported" });
          expect(manifest.targets[0]?.verification).toMatchObject({ ownerAdmitted: true });
          expect(manifest.targets[0]?.verification?.contentHash).toMatch(/^[a-f0-9]{64}$/);
          const intended = manifest.targets[0]!.intended;
          if (intended.engine !== "postgres") {
            throw new Error("Expected a PostgreSQL destination");
          }
          expect(
            await rows(`SELECT event_json FROM "${intended.namespace}".trajectory_runtime_events`),
          ).toEqual([{ event_json: payload }]);
          expect(fs.existsSync(logPath)).toBe(false);
          expect(
            await rows(
              `SELECT c.reltuples FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
               WHERE n.nspname = $1 AND c.relname = 'memory_index_chunks'`,
              [intended.namespace],
            ),
          ).toEqual([{ reltuples: 1 }]);
          const config = JSON.parse(fs.readFileSync(state.configPath, "utf8")) as OpenClawConfig;
          expect(
            await rows(`SELECT * FROM "${intended.namespace}".session_transcript_index_state`),
          ).toEqual([]);
          await withDatabaseEngineSelection(
            {
              effectiveEngines: resolveDatabaseFamilyEngines(config),
              postgres: { connection: connection!, schemaPrefix: "test" },
            },
            async () => {
              const scope = {
                agentId: "main",
                env: state.env,
                sessionId: "lazy-session",
                sessionKey: "agent:main:main",
                storePath: agentPath,
              };
              withEngineStoreAdmission(() => {
                expect(() =>
                  readSessionTranscriptHistoryEventPage(scope, { offset: 0, maxMessages: 10 }),
                ).toThrow(SessionTranscriptProjectionUnavailableError);
              });
              await waitForSessionTranscriptIndexReconcile({
                agentId: "main",
                env: state.env,
                path: agentPath,
              });
              return withEngineStoreAdmission(() => {
                using anchor = openNodeSqliteDatabase(agentPath);
                const db = openAgentEngineStore(anchor, "main", agentPath, true);
                try {
                  expect(isPostgresSqlConnection(db)).toBe(true);
                  const read = readCurrentProjectionSnapshot(
                    { db, agentId: "main", path: agentPath },
                    resolveSqliteTranscriptReadScope({
                      agentId: "main",
                      env: state.env,
                      sessionId: "lazy-session",
                      sessionKey: "agent:main:main",
                      storePath: agentPath,
                    }),
                    (projection) => ({
                      count: resolveVisibleHistoryEventCount(projection),
                      page: readSessionTranscriptHistoryEventPageFromProjection(projection, {
                        offset: 0,
                        maxMessages: 10,
                      }),
                    }),
                  );
                  expect(read.kind).toBe("value");
                  if (read.kind !== "value") {
                    throw new Error("Expected the port to publish readable history");
                  }
                  expect(read.value).toMatchObject({ count: 2, page: { totalMessages: 2 } });
                  expect(read.value.page.events.map(({ event }) => event)).toEqual(events);
                } finally {
                  db.close();
                }
              });
            },
          );
        } finally {
          memory.mockRestore();
          const directory = state.statePath("recovery", "database-port");
          if (fs.existsSync(directory)) {
            const ownedNamespaces = new Set<string>();
            for (const file of await files(directory)) {
              if (path.basename(file) !== "manifest.json") {
                continue;
              }
              const manifest = JSON.parse(fs.readFileSync(file, "utf8")) as DatabasePortManifest;
              for (const target of manifest.targets) {
                if (target.intended.engine === "postgres") {
                  ownedNamespaces.add(target.intended.namespace);
                }
              }
            }
            for (const namespace of ownedNamespaces) {
              await client.query(`DROP SCHEMA IF EXISTS "${namespace}" CASCADE`);
            }
          }
        }
      },
    );
  }, 120_000);

  it.each([27, 28, 29, 30, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43])(
    "round-trips version %s with its historical trajectory layout and revision triggers",
    async (version) => {
      const descriptor = await agentPortProvider.loadDescriptor(undefined, version);
      using source = openNodeSqliteDatabase(":memory:");
      source.exec(getOpenClawAgentMigrationSchema(version));
      source.exec(`
      INSERT INTO schema_meta VALUES ('primary', 'agent', ${version}, 'main', NULL, 1, 1);
      INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at)
        VALUES ('agent:main:main', 'session', '{"sessionId":"session"}', 1);
      INSERT INTO session_windows (session_id, session_key, created_at, updated_at)
        VALUES ('session', 'agent:main:main', 1, 1);
    `);
      const event = '{ "type": "legacy", "data": { "text": "café 🦞" } }';
      source
        .prepare(`INSERT INTO trajectory_runtime_events
          (session_id, seq, run_id, event_json, created_at) VALUES ('session', 0, NULL, ?, 1)`)
        .run(event);
      const namespace = `agent_legacy_${randomUUID().replaceAll("-", "")}`;
      const storeId = randomUUID();
      await port(sqlite(source), pg(namespace), descriptor, storeId);
      // Continuation: a historical source sits below the schema-46 authority step, so its port
      // must not create the authority table; the port's exact catalog check covers the store.
      expect(descriptor.preData).not.toContain('CREATE TABLE "session_recipient_authority"');
      const trajectoryColumns =
        version < 30
          ? {}
          : {
              event_utf8_bytes: null,
              event_payload: null,
              event_codec: null,
            };
      const expected = {
        session_id: "session",
        run_id: null,
        event_json: event,
        ...trajectoryColumns,
      };
      expect(await rows(`SELECT * FROM "${namespace}".trajectory_runtime_events`)).toEqual([
        { ...expected, seq: "0", created_at: "1" },
      ]);
      expect(
        await rows(
          `SELECT p.proisstrict, p.proconfig FROM pg_catalog.pg_proc p
          JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = $1 AND p.proname = 'openclaw_transcript_navigation_check'`,
          [namespace],
        ),
      ).toEqual([
        version < 29
          ? { proisstrict: false, proconfig: null }
          : { proisstrict: true, proconfig: ["search_path=pg_catalog"] },
      ]);
      await client.query(`INSERT INTO "${namespace}".memory_index_sources (path, source, hash, mtime, size)
          VALUES ('retained.md', 'memory', 'hash', 1, 1);`);
      expect(await rows(`SELECT revision FROM "${namespace}".memory_index_state`)).toEqual([
        { revision: version < 31 ? "1" : "0" },
      ]);
      using restored = openNodeSqliteDatabase(":memory:");
      await port(pg(namespace), sqlite(restored), descriptor, storeId);
      expect(restored.prepare("SELECT * FROM trajectory_runtime_events").all()).toEqual([
        { ...expected, seq: 0, created_at: 1 },
      ]);
      restored.exec(`INSERT INTO memory_index_sources (path, source, hash, mtime, size)
          VALUES ('retained.md', 'memory', 'hash', 1, 1);`);
      expect(restored.prepare("SELECT revision FROM memory_index_state").get()).toEqual({
        revision: version < 31 ? 1 : 0,
      });
    },
  );

  it("preserves native PostgreSQL trajectory text and storage columns through SQLite", async () => {
    const descriptor = await agentPortProvider.loadDescriptor();
    using seed = openNodeSqliteDatabase(":memory:");
    seed.exec(descriptor.sqlite);
    seed.exec(`
      INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at)
        VALUES ('agent:main:main', 'session', '{"sessionId":"session"}', 1);
      INSERT INTO session_windows (session_id, session_key, created_at, updated_at)
        VALUES ('session', 'agent:main:main', 1, 1);
    `);
    const namespace = `agent_native_${randomUUID().replaceAll("-", "")}`;
    const restoredNamespace = `agent_native_${randomUUID().replaceAll("-", "")}`;
    const storeId = randomUUID();
    await port(sqlite(seed), pg(namespace), descriptor, storeId);
    const events = [
      `{ "type": "context.compiled", "data": { "text": "${"café 🦞 ".repeat(500)}" } }`,
      '{ "type": "small", "data": "7aQ9vE2xR8kM4pL6" }',
    ];
    const expected = events.map((event) => trajectoryRow(event));
    for (const [seq, row] of expected.entries()) {
      await client.query(
        `INSERT INTO "${namespace}".trajectory_runtime_events
          (session_id, seq, event_json, event_payload, event_codec, event_utf8_bytes, created_at)
          VALUES ('session', $1, $2, $3, $4, $5, 1)`,
        [seq, ...trajectoryValues(row)],
      );
    }
    using restored = openNodeSqliteDatabase(":memory:");
    await port(pg(namespace), sqlite(restored), descriptor, storeId);
    expect(
      restored
        .prepare(`SELECT event_json, event_payload, event_codec, event_utf8_bytes
          FROM trajectory_runtime_events ORDER BY seq`)
        .all(),
    ).toEqual(expected);
    await port(sqlite(restored), pg(restoredNamespace), descriptor, storeId);
    const returned = await client.query<TrajectoryPayloadRecord>(
      `SELECT event_json, event_payload, event_codec,
        CAST(event_utf8_bytes AS double precision) AS event_utf8_bytes
        FROM "${restoredNamespace}".trajectory_runtime_events ORDER BY seq`,
    );
    expect(returned.rows).toEqual(expected);
    expect(returned.rows.map(readTrajectoryPayload)).toEqual(events);
  });

  it("round-trips compressed transcripts and trajectories, FIFO work, cold archives and matched backups", async () => {
    const descriptor = await agentPortProvider.loadDescriptor();
    const directory = tempDirs.make("agent-port-");
    const sourcePath = path.join(directory, "openclaw-agent.sqlite");
    const anchorPath = path.join(directory, "anchor.sqlite");
    const namespace = `agent_port_${randomUUID().replaceAll("-", "")}`;
    const storeId = randomUUID();
    using source = openNodeSqliteDatabase(sourcePath);
    source.exec(descriptor.sqlite);
    source.exec(`PRAGMA user_version = ${OPENCLAW_AGENT_SCHEMA_VERSION};
      INSERT INTO schema_meta VALUES ('primary', 'agent', ${OPENCLAW_AGENT_SCHEMA_VERSION}, 'main', NULL, 1, 1);
      INSERT INTO session_key_contract (id, main_key, updated_at) VALUES (1, 'main', 0);
      INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at)
        VALUES ('agent:main:main', 'session', '{"sessionId":"session"}', 1);
      INSERT INTO session_windows (session_id, session_key, created_at, updated_at, transcript_updated_at)
        VALUES ('session', 'agent:main:main', 1, 1, 1);
      INSERT INTO transcript_rewrite_watermarks VALUES ('session', 'generation', 1);
      INSERT INTO context_engine_turn_outbox (enqueue_sequence, advancement_key, engine_id, session_id, payload_json, created_at)
        VALUES (7, 'first', 'engine', 'session', '{}', 9), (9, 'second', 'engine', 'session', '{}', 1);
      INSERT INTO standing_intents (id, description, trigger_keywords, creator_sender, status, expires_at, max_fires, fire_count, cooldown_seconds, created_at) VALUES ('retained-intent', 'Remember turquoise', '["turquoise"]', 'synthetic-owner', 'armed', 9999999999999, 3, 0, 1, 1);
      INSERT INTO memory_entry_origins VALUES ('retained-memory', 'main', 'session', 'agent:main:main', 'owner', 1);
      INSERT INTO memory_session_tombstones VALUES ('forgotten-session', 'main', 'deleted', 1);
      INSERT INTO cache_entries VALUES ('retained', 'binary', NULL, X'00ff80', NULL, 1),
        ('talk-client-voice-sessions', 'voice', '{"status":"open","agentId":"main","sessionKey":"voice-chat","origin":"client"}', NULL, NULL, 17);`);
    const cachedEmbedding = Buffer.from("000000000000f03f0000000000000080", "hex");
    for (const providerKey of ["current-provider-settings", "retained-provider-settings"]) {
      source
        .prepare(`INSERT INTO memory_embedding_cache
        (provider, model, provider_key, hash, embedding, dims, updated_at)
        VALUES ('fixture-provider', 'fixture-model', ?, 'unchanged-chunk', ?, 2, 17)`)
        .run(providerKey, cachedEmbedding);
    }
    admitSqliteSchema(source);
    const event = JSON.stringify({
      type: "message",
      id: "message",
      parentId: null,
      timestamp: "2026-10-16T00:00:00.000Z",
      message: { role: "user", content: [{ type: "text", text: "café sentinel ".repeat(200) }] },
    });
    const payload = prepareTranscriptPayload(source, event);
    expect(payload).toMatchObject({ event_json: null, event_zstd: expect.any(Uint8Array) });
    source
      .prepare(`INSERT INTO transcript_events
      (session_id, seq, event_json, event_zstd, event_utf8_bytes, navigation_json, created_at)
      VALUES ('session', 1, ?, ?, ?, ?, 1)`)
      .run(
        payload.event_json,
        payload.event_zstd,
        payload.event_utf8_bytes,
        payload.navigation_json,
      );
    source.exec(`INSERT INTO transcript_event_identities
      (session_id, event_id, seq, event_type, message_idempotency_key, created_at)
      VALUES ('session', 'message', 1, 'message', 'idempotent', 1);`);
    const legacyTrajectory = '{ "type": "legacy", "data": { "value": "retained" } }';
    const compressedTrajectory = `{ "type": "context.compiled", "data": { "text": "${"café 🦞 ".repeat(500)}" } }`;
    const smallTrajectory = '{ "type": "small", "data": "7aQ9vE2xR8kM4pL6" }';
    const trajectoryPayload = prepareTrajectoryPayload(source, compressedTrajectory);
    const smallPayload = prepareTrajectoryPayload(source, smallTrajectory);
    expect(trajectoryPayload).toMatchObject({
      event_payload: expect.any(Uint8Array),
      event_codec: "br",
    });
    expect(smallPayload).toEqual(trajectoryRow(smallTrajectory));
    source
      .prepare(`INSERT INTO trajectory_runtime_events
      (session_id, seq, event_json, event_payload, event_codec, event_utf8_bytes, created_at)
      VALUES ('session', 0, ?, NULL, NULL, NULL, 1), ('session', 1, ?, ?, ?, ?, 1),
        ('session', 2, ?, ?, ?, ?, 1)`)
      .run(
        legacyTrajectory,
        ...trajectoryValues(trajectoryPayload),
        ...trajectoryValues(smallPayload),
      );
    const archivedEvent = JSON.stringify({
      type: "message",
      id: "archived",
      message: { role: "user", content: "archived transcript" },
    });
    const cold = zstdCompressSync(
      Buffer.from(
        jsonLines(
          { kind: "header", version: 1, sessionId: "cold", generation: "old-generation" },
          { kind: "event", row: { seq: 0, event_json: archivedEvent, created_at: 0 } },
        ),
      ),
    );
    const coldHash = createHash("sha256").update(cold).digest("hex");
    const coldName = `${coldHash}.jsonl.zst`;
    const coldPath = resolveSessionColdArchivePath(anchorPath, coldName);
    fs.mkdirSync(path.dirname(coldPath), { recursive: true });
    fs.writeFileSync(coldPath, cold);
    source.exec(`INSERT INTO session_windows (session_id, session_key, created_at, updated_at)
      VALUES ('cold', 'agent:main:main', 1, 1);`);
    const coldPayload = prepareColdTranscriptPayload(source, archivedEvent);
    expect(coldPayload.event_json).toBeNull();
    source
      .prepare(`INSERT INTO transcript_events
      (session_id, seq, event_json, event_zstd, event_utf8_bytes, navigation_json, navigation_type, message_role, created_at)
      VALUES ('cold', 0, NULL, NULL, ?, ?, ?, ?, 0)`)
      .run(
        coldPayload.event_utf8_bytes,
        coldPayload.navigation_json,
        coldPayload.navigation_type,
        coldPayload.message_role,
      );
    source.exec(`INSERT INTO transcript_event_identities
      (session_id, event_id, seq, event_type, created_at) VALUES ('cold', 'archived', 0, 'message', 0);
      INSERT INTO session_transcript_active_events
      (session_id, active_position, event_seq, message_position, context_eligible)
      VALUES ('cold', 0, 0, 0, 1);
      INSERT INTO session_transcript_index_state
      (session_id, indexed_seq, leaf_event_id, needs_rebuild, active_event_count, active_message_count, updated_at)
      VALUES ('cold', 0, 'archived', 0, 1, 1, 17);`);
    source
      .prepare(`INSERT INTO session_transcript_cold_archives
      (session_id, generation, archive_name, archive_sha256, event_count, raw_bytes, archive_bytes, last_seq, archived_at, storage)
      VALUES ('cold', 'old-generation', ?, ?, 1, ?, ?, 0, 1, 'file')`)
      .run(coldName, coldHash, Buffer.byteLength(archivedEvent), cold.byteLength);
    const sourceBytes = fs.readFileSync(sourcePath);
    const copied = await port(sqlite(source), pg(namespace), descriptor, storeId);
    expect(
      await rows(
        `SELECT event_json, event_zstd FROM "${namespace}".transcript_events WHERE session_id = 'session'`,
      ),
    ).toEqual([{ event_json: event, event_zstd: null }]);
    const portedTrajectories = await client.query<TrajectoryPayloadRecord>(
      `SELECT event_json, event_payload, event_codec,
        CAST(event_utf8_bytes AS double precision) AS event_utf8_bytes
        FROM "${namespace}".trajectory_runtime_events ORDER BY seq`,
    );
    const expectedTrajectories = [
      trajectoryRow(legacyTrajectory, null),
      trajectoryRow(compressedTrajectory),
      trajectoryRow(smallTrajectory),
    ];
    expect(portedTrajectories.rows).toEqual(expectedTrajectories);
    expect(portedTrajectories.rows.map(readTrajectoryPayload)).toEqual([
      legacyTrajectory,
      compressedTrajectory,
      smallTrajectory,
    ]);
    expect(
      await rows(`SELECT event_utf8_bytes = octet_length(event_json) AS matches_stored_bytes
          FROM "${namespace}".trajectory_runtime_events WHERE session_id = 'session' AND seq = 1`),
    ).toEqual([{ matches_stored_bytes: true }]);
    expect(
      await rows(
        `SELECT advancement_key FROM "${namespace}".context_engine_turn_outbox ORDER BY enqueue_sequence`,
      ),
    ).toEqual([{ advancement_key: "first" }, { advancement_key: "second" }]);
    expect(
      await rows(`SELECT message_id FROM "${namespace}".session_transcript_fts
      WHERE openclaw_search @@ plainto_tsquery('"${namespace}".openclaw_simple_unaccent', 'cafe sentinel')`),
    ).toEqual([{ message_id: "message" }]);
    expect(
      await rows(
        `SELECT event_id, message_idempotency_key FROM "${namespace}".transcript_event_identities WHERE session_id = 'session'`,
      ),
    ).toEqual([{ event_id: "message", message_idempotency_key: "idempotent" }]);
    expect(
      await rows(
        `SELECT storage, archive_blob FROM "${namespace}".session_transcript_cold_archives`,
      ),
    ).toEqual([{ storage: "file", archive_blob: null }]);
    expect(
      await rows(`INSERT INTO "${namespace}".context_engine_turn_outbox
      (advancement_key, engine_id, session_id, payload_json, created_at)
      VALUES ('retired', 'engine', 'session', '{}', 0) RETURNING enqueue_sequence`),
    ).toEqual([{ enqueue_sequence: "10" }]);
    await client.query(
      `DELETE FROM "${namespace}".context_engine_turn_outbox WHERE advancement_key = 'retired'`,
    );
    writePortAnchor(anchorPath, storeId, namespace);
    await descriptor.admit!(anchorPath, { connection: connection!, schemaPrefix: "test" });
    const config = { database: { engine: "postgres" as const, postgres: { connection } } };
    withDatabaseEngineSelection(
      {
        effectiveEngines: resolveDatabaseFamilyEngines(config),
        postgres: { connection: connection!, schemaPrefix: "test" },
      },
      () =>
        withEngineStoreAdmission(() => {
          using anchor = openNodeSqliteDatabase(anchorPath);
          const db = openAgentEngineStore(anchor, "main", anchorPath, true);
          if (!isPostgresSqlConnection(db)) {
            throw new Error("Expected the admitted PostgreSQL agent owner");
          }
          try {
            admitStoreSearch(db, memoryTextSearchSchema("unicode61"), { extension: "memory.text" });
            admitStoreSearch(db, memoryStandingIntentSearchSchema, {
              extension: "memory.standing-intents",
            });
            admitStoreSearch(db, memoryVectorSearchSchema(3), { extension: "memory.vector" });
            const vector = Buffer.alloc(24);
            vector.writeDoubleLE(1, 0);
            vector.writeDoubleLE(-1, 16);
            db.runTransaction(() => {
              db.prepare(`INSERT INTO memory_index_chunks
            (id, path, source, start_line, end_line, hash, model, text, embedding, updated_at)
            VALUES ('derived-chunk', 'memory/example.md', 'memory', 1, 1, 'hash', 'none', 'derived search sentinel', ?, 1)`).run(
                vector,
              );
            });
            expect(
              db
                .prepare(`SELECT id FROM memory_index_chunks
          WHERE openclaw_search @@ plainto_tsquery('"${namespace}".openclaw_simple_unaccent', 'sentinel')`)
                .all(),
            ).toEqual([{ id: "derived-chunk" }]);
            expect(
              db.prepare("SELECT embedding_bits::text AS bits FROM memory_index_chunks_vec").get(),
            ).toEqual({ bits: "100" });
          } finally {
            db.close();
          }
        }),
    );
    {
      using roundtrip = openNodeSqliteDatabase(path.join(directory, "roundtrip.sqlite"));
      const returned = await port(pg(namespace), sqlite(roundtrip), descriptor, storeId);
      expect(returned.tables).toEqual({
        ...copied.tables,
        memory_index_chunks: { rows: 1, sha256: expect.any(String) },
      });
      expect(returned.allocations).toEqual({
        ...copied.allocations,
        "memory_index_chunks.chunk_rowid": { value: "1", called: true },
      });
      expect(
        roundtrip
          .prepare(
            "SELECT event_json, event_zstd FROM transcript_events WHERE session_id = 'session'",
          )
          .get(),
      ).toEqual({
        event_json: event,
        event_zstd: null,
      });
      for (const table of [
        "transcript_events",
        "session_transcript_active_events",
        "session_transcript_index_state",
      ]) {
        const query = `SELECT * FROM ${table} WHERE session_id = 'cold'`;
        expect(roundtrip.prepare(query).all()).toEqual(source.prepare(query).all());
      }
      expect(
        roundtrip
          .prepare(`SELECT event_json, event_payload, event_codec, event_utf8_bytes
          FROM trajectory_runtime_events ORDER BY seq`)
          .all(),
      ).toEqual(expectedTrajectories);
      expect(
        roundtrip.prepare("SELECT entry_key, origin_class FROM memory_entry_origins").all(),
      ).toEqual([{ entry_key: "retained-memory", origin_class: "owner" }]);
      expect(roundtrip.prepare("SELECT session_id FROM memory_session_tombstones").all()).toEqual([
        { session_id: "forgotten-session" },
      ]);
      expect(roundtrip.prepare("SELECT count(*) AS count FROM memory_index_chunks").get()).toEqual({
        count: 1,
      });
      expect(
        roundtrip
          .prepare(`SELECT provider, model, provider_key, hash, hex(embedding) AS embedding,
          dims, updated_at FROM memory_embedding_cache ORDER BY provider_key`)
          .all(),
      ).toEqual(
        ["current-provider-settings", "retained-provider-settings"].map((provider_key) => ({
          provider: "fixture-provider",
          model: "fixture-model",
          provider_key,
          hash: "unchanged-chunk",
          embedding: "000000000000F03F0000000000000080",
          dims: 2,
          updated_at: 17,
        })),
      );
      expect(
        roundtrip
          .prepare(
            "SELECT message_id FROM session_transcript_fts WHERE session_transcript_fts MATCH 'sentinel'",
          )
          .all(),
      ).toEqual([{ message_id: "message" }]);
      expect(
        roundtrip.prepare("SELECT id FROM standing_intents WHERE id = 'retained-intent'").get(),
      ).toEqual({
        id: "retained-intent",
      });
      expect(
        roundtrip
          .prepare(
            "SELECT rowid FROM standing_intents_fts WHERE standing_intents_fts MATCH 'turquoise'",
          )
          .all(),
      ).toHaveLength(1);
      expect(
        roundtrip
          .prepare(`INSERT INTO context_engine_turn_outbox
        (advancement_key, engine_id, session_id, payload_json, created_at)
        VALUES ('next', 'engine', 'session', '{}', 0) RETURNING enqueue_sequence`)
          .get(),
      ).toEqual({ enqueue_sequence: 10 });
    }
    const anchorBytes = fs.readFileSync(anchorPath);
    for (const registryEngine of ["sqlite", "postgres"]) {
      const stateDir = path.join(directory, `update-state-${registryEngine}`);
      fs.mkdirSync(path.join(stateDir, "state"), { recursive: true });
      const registryPath = path.join(stateDir, "state", "openclaw.sqlite");
      if (registryEngine === "sqlite") {
        using registry = openNodeSqliteDatabase(registryPath);
        registry.exec("PRAGMA user_version=17; CREATE TABLE agent_databases(path TEXT)");
        registry.prepare("INSERT INTO agent_databases VALUES (?)").run(anchorPath);
      } else {
        const stateDescriptor = await statePortProvider.loadDescriptor();
        const stateStoreId = randomUUID();
        const stateNamespace = `agent_registry_${stateStoreId.replaceAll("-", "")}`;
        using registry = openNodeSqliteDatabase(":memory:");
        registry.exec(stateDescriptor.sqlite);
        for (const fragment of stateDescriptor.fragments ?? []) {
          registry.exec(fragment.sqlite);
        }
        registry.exec(`PRAGMA user_version = ${OPENCLAW_STATE_SCHEMA_VERSION};
          INSERT INTO schema_meta VALUES ('primary', 'global', ${OPENCLAW_STATE_SCHEMA_VERSION}, NULL, NULL, 1, 1);
          INSERT INTO config_machine_state VALUES ('state.schema.contentVersion', '${OPENCLAW_STATE_SCHEMA_VERSION}', 1);`);
        registry
          .prepare(
            "INSERT INTO agent_databases (agent_id, path, schema_version, last_seen_at) VALUES ('main', ?, ?, 1)",
          )
          .run(anchorPath, OPENCLAW_AGENT_SCHEMA_VERSION);
        await port(sqlite(registry), pg(stateNamespace), stateDescriptor, stateStoreId);
        writePortAnchor(registryPath, stateStoreId, stateNamespace);
      }
      const capture = {
        backupRoot: path.join(directory, `update-backup-${registryEngine}`),
        stateDir,
        config,
        env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
        stopped: true,
      };
      if (registryEngine === "sqlite") {
        await expect(createUpdateDatabaseBackup(capture)).rejects.toThrow(
          /Existing SQLite state data cannot switch engines/,
        );
        continue;
      }
      const update = await createUpdateDatabaseBackup(capture);
      const retained = update.databases.find((entry) => entry.path === anchorPath);
      expect(retained).toMatchObject({ engine: "postgres", storeId, namespace });
      using updateExport = openNodeSqliteDatabase(
        path.join(retained!.exportDirectory!, "database.sqlite"),
        {
          readOnly: true,
        },
      );
      expect(
        updateExport
          .prepare("SELECT event_json FROM transcript_events WHERE session_id = 'session'")
          .get(),
      ).toEqual({
        event_json: event,
      });
    }
    for (const profile of ["exact", "user-backup"] as const) {
      const backupDirectory = path.join(directory, profile);
      const manifest = await capturePostgresBackup({
        sourcePath: anchorPath,
        directory: backupDirectory,
        profile,
        config,
        assertCurrent() {},
      });
      expect(manifest.source.owner).toBe("agent");
      expect(
        manifest.verification.allocations["context_engine_turn_outbox.enqueue_sequence"],
      ).toEqual({ value: "10", called: true });
      expect(manifest.sanitizedDifferences).toEqual(profile === "exact" ? [] : ["transient-state"]);
      const restoredPath = path.join(directory, `${profile}-restored.sqlite`);
      const restored = await preparePostgresRestore({
        directory: backupDirectory,
        anchorPath: restoredPath,
        profile,
        config,
        assertCurrent() {},
      });
      expect(readBackupEngine(restoredPath)).toEqual({
        engine: "postgres",
        storeId,
        namespace: restored.namespace,
      });
      expect(restored.sha256).toBe(
        createHash("sha256").update(fs.readFileSync(restoredPath)).digest("hex"),
      );
      expect(
        await rows(
          `SELECT storage, archive_blob FROM "${restored.namespace}".session_transcript_cold_archives`,
        ),
      ).toEqual([
        {
          storage: profile === "exact" ? "file" : "sqlite",
          archive_blob: profile === "exact" ? null : cold,
        },
      ]);
      expect(
        await rows(
          `SELECT open_voice_agent_id, open_voice_session_key, open_voice_origin, open_voice_updated_at
         FROM "${restored.namespace}".cache_entries WHERE key = 'voice'`,
        ),
      ).toEqual([
        {
          open_voice_agent_id: "main",
          open_voice_session_key: "voice-chat",
          open_voice_origin: "client",
          open_voice_updated_at: "17",
        },
      ]);
      expect(
        await rows(
          `SELECT blob FROM "${restored.namespace}".cache_entries WHERE scope = 'retained'`,
        ),
      ).toEqual([{ blob: Buffer.from([0, 255, 128]) }]);
      expect(
        await rows(
          `SELECT entry_key, origin_class FROM "${restored.namespace}".memory_entry_origins`,
        ),
      ).toEqual([{ entry_key: "retained-memory", origin_class: "owner" }]);
      expect(
        await rows(`SELECT session_id FROM "${restored.namespace}".memory_session_tombstones`),
      ).toEqual([{ session_id: "forgotten-session" }]);
      expect(
        await rows(`SELECT count(*) AS count FROM "${restored.namespace}".memory_index_chunks`),
      ).toEqual([{ count: "1" }]);
      expect(
        await rows(
          `SELECT to_regclass('"${restored.namespace}".memory_index_chunks_vec') AS projection`,
        ),
      ).toEqual([{ projection: null }]);
      withDatabaseEngineSelection(
        {
          effectiveEngines: resolveDatabaseFamilyEngines(config),
          postgres: { connection: connection!, schemaPrefix: "test" },
        },
        () =>
          withEngineStoreAdmission(() => {
            using restoredAnchor = openNodeSqliteDatabase(restoredPath);
            const rebuilt = openAgentEngineStore(restoredAnchor, "main", restoredPath, true);
            try {
              if (!isPostgresSqlConnection(rebuilt)) {
                throw new Error("Expected PostgreSQL");
              }
              admitStoreSearch(rebuilt, memoryVectorSearchSchema(3), {
                extension: "memory.vector",
              });
              const bytes = Buffer.alloc(24);
              bytes.writeDoubleLE(1);
              rebuilt.runTransaction(() => {
                rebuilt
                  .prepare(`INSERT INTO memory_index_chunks
              (id, path, source, start_line, end_line, hash, model, text, embedding, updated_at)
              VALUES ('rebuilt', 'memory/rebuilt.md', 'memory', 1, 1, 'hash', 'fixture', 'rebuilt', ?, 1)`)
                  .run(bytes);
              });
              expect(
                rebuilt
                  .prepare("SELECT embedding_bits::text AS bits FROM memory_index_chunks_vec")
                  .get(),
              ).toEqual({ bits: "100" });
            } finally {
              rebuilt.close();
            }
          }),
      );
      expect(
        await rows(`SELECT message_id FROM "${restored.namespace}".session_transcript_fts
        WHERE openclaw_search @@ plainto_tsquery('"${restored.namespace}".openclaw_simple_unaccent', 'sentinel')`),
      ).toEqual([{ message_id: "message" }]);
      expect(
        await rows(`INSERT INTO "${restored.namespace}".context_engine_turn_outbox
        (advancement_key, engine_id, session_id, payload_json, created_at)
        VALUES ('next', 'engine', 'session', '{}', 0) RETURNING enqueue_sequence`),
      ).toEqual([{ enqueue_sequence: "11" }]);
      expectBytesEqual(fs.readFileSync(anchorPath), anchorBytes, `${profile}: source anchor`);
    }
    await client.query(
      `SELECT setval('"${namespace}".context_engine_turn_outbox_enqueue_sequence_seq', 3, false)`,
    );
    const resetDirectory = path.join(directory, "reset-sequence");
    const reset = await capturePostgresBackup({
      sourcePath: anchorPath,
      directory: resetDirectory,
      profile: "exact",
      config,
      assertCurrent() {},
    });
    expect(reset.verification.allocations["context_engine_turn_outbox.enqueue_sequence"]).toEqual({
      value: "3",
      called: false,
    });
    const resetRestore = await preparePostgresRestore({
      directory: resetDirectory,
      anchorPath: path.join(directory, "reset-restored.sqlite"),
      profile: "exact",
      config,
      assertCurrent() {},
    });
    expect(
      await rows(
        `SELECT max(enqueue_sequence) AS retained FROM "${resetRestore.namespace}".context_engine_turn_outbox`,
      ),
    ).toEqual([{ retained: "9" }]);
    expect(
      await rows(
        `SELECT nextval('"${resetRestore.namespace}".context_engine_turn_outbox_enqueue_sequence_seq')::text AS next`,
      ),
    ).toEqual([{ next: "3" }]);
    const extensionMetadata = (
      await rows<{ search_extensions: string }>(
        `SELECT search_extensions FROM "${namespace}".openclaw_schema_meta WHERE store = 'agent'`,
      )
    )[0]!.search_extensions;
    for (const extensions of [
      { "unowned.memory": memoryTextSearchSchema("unicode61") },
      { "memory.text": { ...memoryTextSearchSchema("unicode61"), mode: "keyword-only" } },
    ]) {
      await client.query(
        `UPDATE "${namespace}".openclaw_schema_meta SET search_extensions = $1 WHERE store = 'agent'`,
        [JSON.stringify(extensions)],
      );
      try {
        using refused = openNodeSqliteDatabase(":memory:");
        await expect(port(pg(namespace), sqlite(refused), descriptor, storeId)).rejects.toThrow(
          /Unknown or changed agent search extension/,
        );
      } finally {
        await client.query(
          `UPDATE "${namespace}".openclaw_schema_meta SET search_extensions = $1 WHERE store = 'agent'`,
          [extensionMetadata],
        );
      }
    }
    await client.query(`DROP INDEX "${namespace}".memory_index_chunks_search_gin`);
    {
      using refused = openNodeSqliteDatabase(":memory:");
      await expect(port(pg(namespace), sqlite(refused), descriptor, storeId)).rejects.toThrow(
        /PostgreSQL catalog differs/,
      );
    }
    expectBytesEqual(fs.readFileSync(sourcePath), sourceBytes, "source after PostgreSQL port");

    const provider = createLocalSnapshotProvider({
      repositoryPath: path.join(directory, "snapshots"),
    });
    const snapshot = await provider.create({
      path: sourcePath,
      identity: { role: "agent", agentId: "main" },
    });
    const artifactPath = path.join(snapshot.ref.path, "database.sqlite");
    const artifactBytes = fs.readFileSync(artifactPath);
    const restoredSqlite = path.join(directory, "sqlite-restored.sqlite");
    await provider.restoreFresh(snapshot.ref, restoredSqlite);
    expectBytesEqual(fs.readFileSync(restoredSqlite), artifactBytes, "restored SQLite snapshot");
    expectBytesEqual(fs.readFileSync(artifactPath), artifactBytes, "SQLite snapshot artifact");
    expectBytesEqual(fs.readFileSync(sourcePath), sourceBytes, "source after snapshot restore");
  });
  it("keeps protected agent clone upgrades working when the source schema declares memory.vector", async (context) => {
    const admin = (
      await client.query<{ superuser: string }>(
        "SELECT current_setting('is_superuser') AS superuser",
      )
    ).rows[0]!;
    if (admin.superuser !== "on") {
      context.skip("Agent vector fixture requires creating a reader role");
      return;
    }
    const directory = tempDirs.make("postgres-upgrade-agent-");
    const sourcePath = path.join(directory, "source.sqlite");
    const shadowPath = path.join(directory, "shadow.sqlite");
    const storeId = randomUUID();
    const namespace = `upgrade_agent_${storeId.replaceAll("-", "")}`;
    const reader = `upgrade_vector_reader_${storeId.replaceAll("-", "")}`;
    await client.query(`CREATE ROLE "${reader}"`);
    roles.add(reader);
    const descriptor = await agentPortProvider.loadDescriptor();
    {
      using source = openNodeSqliteDatabase(path.join(directory, "data.sqlite"));
      source.exec(descriptor.sqlite);
      for (const fragment of descriptor.fragments ?? []) {
        source.exec(fragment.sqlite);
      }
      source.exec(`PRAGMA user_version = ${OPENCLAW_AGENT_SCHEMA_VERSION};
          INSERT INTO schema_meta VALUES ('primary', 'agent', ${OPENCLAW_AGENT_SCHEMA_VERSION}, 'main', NULL, 1, 1);`);
      await materializeDatabasePort({
        source: { engine: "sqlite", db: source },
        destination: { engine: "postgres", db: client, namespace },
        descriptor,
        storeId,
        assertCurrent() {},
      });
    }
    const config = {
      database: { engine: "postgres" as const, postgres: { connection: connection! } },
    };
    writePortAnchor(sourcePath, storeId, namespace);
    await descriptor.admit!(sourcePath, { connection: connection!, schemaPrefix: "test" });
    withDatabaseEngineSelection(
      {
        effectiveEngines: resolveDatabaseFamilyEngines(config),
        postgres: { connection: connection!, schemaPrefix: "test" },
      },
      () =>
        withEngineStoreAdmission(() => {
          using anchor = openNodeSqliteDatabase(sourcePath);
          const db = openAgentEngineStore(anchor, "main", sourcePath, true);
          try {
            if (!isPostgresSqlConnection(db)) {
              throw new Error("Expected PostgreSQL");
            }
            admitStoreSearch(db, memoryVectorSearchSchema(3), { extension: "memory.vector" });
            const vector = Buffer.alloc(24);
            vector.writeDoubleLE(1, 0);
            vector.writeDoubleLE(-1, 16);
            db.runTransaction(() => {
              db.prepare(`INSERT INTO memory_index_chunks
              (id, path, source, start_line, end_line, hash, model, text, embedding, updated_at)
              VALUES ('retained-chunk', 'memory/retained.md', 'memory', 1, 1, 'hash', 'fixture', 'retained vector sentinel', ?, 1)`).run(
                vector,
              );
            });
          } finally {
            db.close();
          }
        }),
    );
    expect(
      (
        await client.query(
          `SELECT to_regclass('"${namespace}".memory_index_chunks_vec') IS NOT NULL AS present`,
        )
      ).rows,
    ).toEqual([{ present: true }]);
    await client.query(
      `GRANT USAGE ON SCHEMA "${namespace}" TO "${reader}";
         GRANT SELECT ON "${namespace}".memory_index_chunks TO "${reader}";
         GRANT SELECT ON "${namespace}".memory_index_chunks_vec TO "${reader}"`,
    );
    await preflightPostgresUpgrade([sourcePath], config);
    fs.copyFileSync(sourcePath, shadowPath);
    const clone = await clonePostgresUpgrade(sourcePath, shadowPath, config);
    expect(
      (
        await client.query<{ id: string; path: string }>(
          `SELECT id, path FROM "${clone.namespace}".memory_index_chunks`,
        )
      ).rows,
    ).toEqual([{ id: "retained-chunk", path: "memory/retained.md" }]);
    expect(
      (
        await client.query(
          `SELECT to_regclass('"${clone.namespace}".memory_index_chunks_vec') IS NOT NULL AS present`,
        )
      ).rows,
    ).toEqual([{ present: false }]);
    expect(
      (
        await client.query(
          `SELECT has_table_privilege($1, '"${clone.namespace}".memory_index_chunks', 'SELECT') AS reader_can_read`,
          [reader],
        )
      ).rows,
    ).toEqual([{ reader_can_read: true }]);
  }, 120_000);
  it("refuses a protected agent clone when the source has a standalone sequence the descriptor does not name", async () => {
    const directory = tempDirs.make("postgres-upgrade-agent-");
    const sourcePath = path.join(directory, "source.sqlite");
    const shadowPath = path.join(directory, "shadow.sqlite");
    const storeId = randomUUID();
    const namespace = `upgrade_agent_${storeId.replaceAll("-", "")}`;
    const descriptor = await agentPortProvider.loadDescriptor();
    {
      using source = openNodeSqliteDatabase(path.join(directory, "data.sqlite"));
      source.exec(descriptor.sqlite);
      for (const fragment of descriptor.fragments ?? []) {
        source.exec(fragment.sqlite);
      }
      source.exec(`PRAGMA user_version = ${OPENCLAW_AGENT_SCHEMA_VERSION};
          INSERT INTO schema_meta VALUES ('primary', 'agent', ${OPENCLAW_AGENT_SCHEMA_VERSION}, 'main', NULL, 1, 1);`);
      await materializeDatabasePort({
        source: { engine: "sqlite", db: source },
        destination: { engine: "postgres", db: client, namespace },
        descriptor,
        storeId,
        assertCurrent() {},
      });
    }
    const config = {
      database: { engine: "postgres" as const, postgres: { connection: connection! } },
    };
    writePortAnchor(sourcePath, storeId, namespace);
    await descriptor.admit!(sourcePath, { connection: connection!, schemaPrefix: "test" });
    withDatabaseEngineSelection(
      {
        effectiveEngines: resolveDatabaseFamilyEngines(config),
        postgres: { connection: connection!, schemaPrefix: "test" },
      },
      () =>
        withEngineStoreAdmission(() => {
          using anchor = openNodeSqliteDatabase(sourcePath);
          const db = openAgentEngineStore(anchor, "main", sourcePath, true);
          try {
            if (!isPostgresSqlConnection(db)) {
              throw new Error("Expected PostgreSQL");
            }
            admitStoreSearch(db, memoryVectorSearchSchema(3), { extension: "memory.vector" });
          } finally {
            db.close();
          }
        }),
    );
    await client.query(`CREATE SEQUENCE "${namespace}".operator_counter START 61`);
    await client.query(`SELECT nextval('"${namespace}".operator_counter')`);
    const restoreBefore = new Set(
      (
        await client.query<{ nspname: string }>(
          `SELECT nspname FROM pg_namespace WHERE nspname LIKE 'restore\\_%' ESCAPE '\\'`,
        )
      ).rows.map((row) => row.nspname),
    );
    await preflightPostgresUpgrade([sourcePath], config);
    fs.copyFileSync(sourcePath, shadowPath);
    await expect(clonePostgresUpgrade(sourcePath, shadowPath, config)).rejects.toThrow(
      /relation ".*\.operator_counter" does not exist/,
    );
    expect(
      (
        await client.query<{ present: boolean }>(
          `SELECT to_regclass('"${namespace}".operator_counter') IS NOT NULL AS present`,
        )
      ).rows,
    ).toEqual([{ present: true }]);
    expect(
      (
        await client.query<{ last_value: string; is_called: boolean }>(
          `SELECT last_value::text AS last_value, is_called FROM "${namespace}".operator_counter`,
        )
      ).rows,
    ).toEqual([{ last_value: "61", is_called: true }]);
    const restoreAfter = new Set(
      (
        await client.query<{ nspname: string }>(
          `SELECT nspname FROM pg_namespace WHERE nspname LIKE 'restore\\_%' ESCAPE '\\'`,
        )
      ).rows.map((row) => row.nspname),
    );
    expect([...restoreAfter]).toEqual([...restoreBefore]);
  }, 120_000);
});
