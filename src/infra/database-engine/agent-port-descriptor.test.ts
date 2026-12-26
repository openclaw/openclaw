import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
import { memoryTextSearchSchema } from "../../../packages/memory-host-sdk/src/host/memory-search-schema.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { OPENCLAW_AGENT_SCHEMA_VERSION as currentVersion } from "../../state/openclaw-agent-db-contract.js";
import { seedOpenClawAgentSchemaV21 } from "../../state/openclaw-agent-schema-v21.test-support.js";
import { repairSessionWindowOrphans } from "../../state/openclaw-agent-session-window-repair.js";
import { seedAgentV30Schema } from "../../state/schema-migration.test-support.js";
import { openNodeSqliteDatabase } from "../node-sqlite.js";
import {
  LEGACY_USAGE_COST_PARTITION_SCOPE,
  USAGE_COST_PARTITION_SCOPE,
  usageCostPartitionKey,
} from "../session-cost-usage-partitions.js";
import { loadAgentPortDescriptor } from "./agent-port-descriptor.js";
import { inspectDatabasePort, migrateDatabasePortSource } from "./port.worker.js";
import { admitStoreSearch } from "./search-admission.js";
import { loadSqliteVecExtension } from "./sqlite-vec.js";

const tempDirs = useAutoCleanupTempDirTracker(afterAll);
const cacheRow = (scope: string, key: string, value_json: string) => ({ scope, key, value_json });

it.each(["port", "orphan-window repair"])(
  "names safe recovery when schema markers disagree during %s",
  async (operation) => {
    const descriptor = await loadAgentPortDescriptor();
    using db = openNodeSqliteDatabase(":memory:");
    db.exec(`${descriptor.sqlite}
      PRAGMA user_version = ${currentVersion};
      INSERT INTO schema_meta VALUES ('primary', 'agent', ${currentVersion - 1}, 'main', NULL, 1, 1);`);
    await expect(
      Promise.resolve().then(async () =>
        operation === "port"
          ? descriptor.inspectSqliteSource!(db)
          : repairSessionWindowOrphans(db, "retained.sqlite", () => {}, true),
      ),
    ).rejects.toThrow(
      /Agent schema markers disagree.*stop the Gateway.*preserve the state directory.*openclaw backup restore <archive\.tar\.gz> --target <fresh-directory>.*repair-and-recovery#agent-schema-markers-disagree/,
    );
    expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(currentVersion);
    expect(db.prepare("SELECT schema_version FROM schema_meta").get()?.schema_version).toBe(
      currentVersion - 1,
    );
  },
);

it("backs up a schema-36 store without requiring the later cold archive chunk table", async () => {
  const descriptor = await loadAgentPortDescriptor(36);
  using db = openNodeSqliteDatabase(":memory:");
  seedAgentV30Schema(db, 36);
  for (const table of ["sources", "chunks"]) {
    for (const event of ["insert", "update", "delete"]) {
      db.exec(`DROP TRIGGER memory_index_${table}_revision_after_${event}`);
    }
  }
  const inspected = await inspectDatabasePort({ engine: "sqlite", db }, descriptor);
  expect(inspected.tables.session_transcript_cold_archives?.rows).toBe(0);
  expect(inspected.tables.session_transcript_cold_archive_chunks).toBeUndefined();
  using restored = openNodeSqliteDatabase(":memory:");
  expect(descriptor.preData).not.toContain('"end_cause"');
  expect(descriptor.expectedCatalog).not.toContainEqual(
    expect.objectContaining({
      table: "session_pending_inputs",
      kind: "column",
      value: expect.objectContaining({ name: "end_cause" }),
    }),
  );
  expect(descriptor.sqlite).not.toContain("end_cause");
  restored.exec(descriptor.sqlite);
  expect(
    restored
      .prepare("SELECT name FROM sqlite_schema WHERE name = ?")
      .get("session_transcript_cold_archive_chunks"),
  ).toBeUndefined();
});

it.each([37, 38])(
  "keeps cold archive chunks and the prior payload CHECK in schema %s backups",
  async (version) => {
    const descriptor = await loadAgentPortDescriptor(version);
    const table = "session_transcript_cold_archive_chunks";
    expect(descriptor.version).toBe(version);
    expect(descriptor.tables.map(({ name }) => name)).toContain(table);
    expect(descriptor.expectedCatalog.some((fact) => fact.table === table)).toBe(true);
    expect(descriptor.preData).toContain(`CREATE TABLE "${table}"`);
    expect(descriptor.preData).not.toContain('"event_json" IS NULL AND "event_zstd" IS NULL');
    expect(descriptor.sqlite).not.toContain("event_json IS NULL AND event_zstd IS NULL");
  },
);

it.each([39, 40, 41, 42, 43, 44, 45])(
  "keeps companion tables and deletion indexes at schema %s",
  async (version) => {
    const descriptor = await loadAgentPortDescriptor(version);
    const usage = "agent_tool_usage";
    expect(
      descriptor.tables
        .find(({ name }) => name === "session_nodes")
        ?.columns.some(({ name }) => name === "archive_undo_marker"),
    ).toBe(version >= 45);
    expect(
      descriptor.tables
        .find(({ name }) => name === "session_members")
        ?.columns.some(({ name }) => name === "access"),
    ).toBe(version >= 44);
    expect(descriptor.preData.includes('"access" text COLLATE "C",')).toBe(version >= 44);
    expect(
      descriptor.expectedCatalog.find(
        (fact) => fact.table === "session_members" && fact.kind === "checks",
      )?.value,
    ).toBe(version >= 44 ? 1 : 0);
    for (const column of ["end_cause", "origin_source_json"]) {
      expect(descriptor.preData.includes(`"${column}"`)).toBe(version >= 43);
      expect(descriptor.sqlite.includes(`${column} TEXT`)).toBe(version >= 43);
      expect(
        descriptor.tables
          .find(({ name }) => name === "session_pending_inputs")!
          .columns.some(({ name }) => name === column),
      ).toBe(version >= 43);
      expect(
        descriptor.expectedCatalog.some(
          (fact) =>
            fact.table === "session_pending_inputs" &&
            fact.kind === "column" &&
            typeof fact.value === "object" &&
            fact.value !== null &&
            "name" in fact.value &&
            fact.value.name === column,
        ),
      ).toBe(version >= 43);
    }
    expect(descriptor.tables.some(({ name }) => name === usage)).toBe(version >= 42);
    expect(descriptor.expectedCatalog.some((fact) => fact.table === usage)).toBe(version >= 42);
    expect(descriptor.preData.includes(`CREATE TABLE "${usage}"`)).toBe(version >= 42);
    const receipt = "session_creation_operations";
    expect(descriptor.tables.some(({ name }) => name === receipt)).toBe(version >= 40);
    expect(descriptor.expectedCatalog.some((fact) => fact.table === receipt)).toBe(version >= 40);
    expect(descriptor.preData.includes('CREATE TABLE "session_creation_operations"')).toBe(
      version >= 40,
    );
    expect(descriptor.postData.includes('"idx_agent_session_input_completions_session_key"')).toBe(
      version >= 40,
    );
    const activeFacts = "session_transcript_active_event_facts";
    expect(descriptor.tables.some(({ name }) => name === activeFacts)).toBe(version >= 41);
    expect(descriptor.expectedCatalog.some((fact) => fact.table === activeFacts)).toBe(
      version >= 41,
    );
    expect(descriptor.preData.includes(`CREATE TABLE "${activeFacts}"`)).toBe(version >= 41);
    expect(descriptor.postData.includes(`ALTER TABLE "${activeFacts}"`)).toBe(version >= 41);
    expect(descriptor.preData).toContain('"event_json" IS NULL AND "event_zstd" IS NULL');
  },
);

it("backs up schema 48 with its archive tables and pre-projection cache indexes", async () => {
  const previous = await loadAgentPortDescriptor(48);
  const current = await loadAgentPortDescriptor();
  for (const descriptor of [previous, current]) {
    expect(
      descriptor.tables
        .find(({ name }) => name === "cache_entries")
        ?.columns.map(({ name }) => name),
    ).toEqual(["scope", "key", "value_json", "blob", "expires_at", "updated_at"]);
  }
  expect(previous.postData).toContain('"idx_agent_cache_updated"');
  expect(previous.preData + previous.postData).not.toContain("open_voice_updated_at");
  expect(current.postData).not.toContain('"idx_agent_cache_updated"');
});

it.each([21, currentVersion])(
  "migrates only the private v%s copy, retiring legacy usage partitions",
  async (version) => {
    const root = tempDirs.make("agent-port-migration-");
    const source = path.join(root, "source.sqlite"),
      copy = path.join(root, "private.sqlite");
    const descriptor = await loadAgentPortDescriptor();
    const historical = version === 21;
    const retained = historical
      ? [cacheRow("retained", "key", '{"value":1}')]
      : [
          cacheRow(
            USAGE_COST_PARTITION_SCOPE,
            usageCostPartitionKey('session-"snow:雪', "2026-10-01"),
            '{"current":true}',
          ),
          cacheRow("talk-client-voice-sessions", "voice", '{"status":"closed"}'),
        ];
    {
      using db = openNodeSqliteDatabase(source);
      if (historical) {
        seedOpenClawAgentSchemaV21(db);
      } else {
        db.exec(`${descriptor.sqlite}
      PRAGMA user_version = ${currentVersion};
      INSERT INTO schema_meta VALUES ('primary', 'agent', ${currentVersion}, 'main', NULL, 1, 1);
    `);
      }
      const insert = db.prepare(
        "INSERT INTO cache_entries (scope, key, value_json, updated_at) VALUES (?, ?, ?, 1)",
      );
      if (!historical) {
        for (const key of ["session\0date", "session\\u0000date"]) {
          insert.run(LEGACY_USAGE_COST_PARTITION_SCOPE, key, '{"retired":true}');
        }
      }
      for (const row of retained) {
        insert.run(row.scope, row.key, row.value_json);
      }
      expect(descriptor.inspectSqliteSource!(db).migrationRequired).toBe(true);
    }
    const before = await fs.readFile(source);
    await fs.copyFile(source, copy);
    const result = await migrateDatabasePortSource(copy, descriptor, version, () => {});
    expect(result.tables.cache_entries?.rows).toBe(retained.length);
    using migrated = openNodeSqliteDatabase(copy);
    expect(
      migrated.prepare("SELECT scope, key, value_json FROM cache_entries ORDER BY scope").all(),
    ).toEqual(retained);
    if (historical) {
      expect(migrated.prepare("PRAGMA user_version").get()?.user_version).toBe(currentVersion);
    } else {
      expect(descriptor.inspectSqliteSource!(migrated).migrationRequired).toBe(false);
    }
    expect(await fs.readFile(source)).toEqual(before);
  },
);

it("migrates v42 user endings on the private port copy", async () => {
  const root = tempDirs.make("agent-port-legacy-endings-");
  const source = path.join(root, "source.sqlite");
  const copy = path.join(root, "private.sqlite");
  const descriptor = await loadAgentPortDescriptor();
  const predecessor = await loadAgentPortDescriptor(42);
  const message = JSON.stringify({
    role: "user",
    content: "Stopped before upgrade",
    __openclaw: { pendingInputCancelledByUser: true },
  });
  {
    using db = openNodeSqliteDatabase(source);
    db.exec(`${predecessor.sqlite}
      PRAGMA user_version = 42;
      INSERT INTO schema_meta VALUES ('primary', 'agent', 42, 'main', NULL, 1, 1);
      INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at)
        VALUES ('agent:main:retained', 'retained', '{"sessionId":"retained"}', 1);
      INSERT INTO session_windows (session_id, session_key, created_at, updated_at)
        VALUES ('retained', 'agent:main:retained', 1, 1);`);
    db.prepare(`INSERT INTO session_pending_inputs
      (input_id, session_key, session_id, idempotency_key, run_id, request_hash,
       message_json, lifecycle_generation, state, accepted_at)
      VALUES ('stopped', 'agent:main:retained', 'retained', 'stopped', 'stopped',
        'hash', ?, 'old', 'cancelled', 1)`).run(message);
  }
  const original = await fs.readFile(source);
  await fs.copyFile(source, copy);
  await migrateDatabasePortSource(copy, descriptor, 42, () => {});
  using migrated = openNodeSqliteDatabase(copy);
  expect(
    migrated.prepare("SELECT end_cause, message_json FROM session_pending_inputs").get(),
  ).toEqual({ end_cause: "user-stop", message_json: message });
  expect(await fs.readFile(source)).toEqual(original);
});

it.each(["vector", "text"])("omits rebuildable %s indexes", async (kind) => {
  const descriptor = await loadAgentPortDescriptor();
  using db = openNodeSqliteDatabase(":memory:", { allowExtension: kind === "vector" });
  db.exec(descriptor.sqlite);
  if (kind === "vector") {
    expect(await loadSqliteVecExtension({ db })).toMatchObject({ ok: true });
    db.exec(
      "CREATE VIRTUAL TABLE memory_index_chunks_vec USING vec0(id TEXT PRIMARY KEY, embedding FLOAT[3])",
    );
  } else {
    admitStoreSearch(db, memoryTextSearchSchema("unicode61"), { extension: "memory.text" });
  }
  const inspected = await inspectDatabasePort({ engine: "sqlite", db }, descriptor);
  const omitted =
    kind === "vector"
      ? /^memory_index_chunks_vec/
      : /^(memory_index_chunks_fts|memory_index_sources)$/;
  expect(Object.keys(inspected.tables).filter((table) => omitted.test(table))).toEqual([]);
});

it("preserves raw trajectories and refuses malformed compressed values", async () => {
  const decode = (await loadAgentPortDescriptor()).decodeSqlite!.trajectory_runtime_events!;
  const legacy = { session_id: "session", seq: 0, event_json: '{ "type": "legacy" }' };
  expect(decode(legacy)).toEqual(legacy);
  expect(() =>
    decode({ ...legacy, event_codec: "br", event_payload: "not a blob", event_utf8_bytes: 20 }),
  ).toThrow("Invalid compressed trajectory payload");
});

it("ports retained cold navigation without decoding absent payloads", async () => {
  const descriptor = await loadAgentPortDescriptor();
  const row = {
    session_id: "cold",
    seq: 0,
    event_json: null,
    event_zstd: null,
    event_utf8_bytes: 123,
    navigation_json: '{"version":1}',
    navigation_type: "message",
  };
  expect(descriptor.decodeSqlite!.transcript_events!(row)).toBe(row);
  const omitted = descriptor.projections!.flatMap(({ tables }) => tables);
  expect(omitted).toContain("session_transcript_active_event_facts");
  expect(omitted).not.toContain("session_transcript_active_events");
  expect(omitted).not.toContain("session_transcript_index_state");
  using source = openNodeSqliteDatabase(":memory:");
  source.exec(`${descriptor.sqlite}
    INSERT INTO session_nodes (session_key,current_session_id,entry_json,updated_at)
      VALUES ('agent:main:retained','retained','{"sessionId":"retained","updatedAt":1}',1);
    INSERT INTO session_windows (session_id,session_key,created_at,updated_at)
      VALUES ('retained','agent:main:retained',1,1);
    INSERT INTO transcript_events (session_id,seq,event_json,created_at)
      VALUES ('retained',1,'{"type":"message","message":{"role":"user"}}',1);
    INSERT INTO session_transcript_active_events (session_id,active_position,event_seq,context_eligible)
      VALUES ('retained',0,1,1);
    INSERT INTO session_transcript_active_event_facts VALUES ('retained',1,46,'{}');`);
  const inspected = await inspectDatabasePort({ engine: "sqlite", db: source }, descriptor);
  expect(inspected.tables.session_transcript_active_events?.rows).toBe(1);
  expect(inspected.tables.session_transcript_active_event_facts).toBeUndefined();
});

it.each([49, currentVersion])(
  "rebuilds cold chats' search text state on the target at schema %i",
  async (version) => {
    const descriptor = await loadAgentPortDescriptor(version);
    const omitted = descriptor.projections!.flatMap(({ tables }) => tables);
    expect(omitted).toEqual(
      expect.arrayContaining(["session_transcript_cold_text", "session_transcript_fts_rows"]),
    );
    const present = version >= 50;
    expect(descriptor.tables.some((table) => table.name === "session_transcript_cold_text")).toBe(
      present,
    );
    expect(descriptor.sqlite.includes("session_transcript_cold_text")).toBe(present);
    expect(descriptor.preData.includes("session_transcript_cold_text")).toBe(present);
  },
);

it.each([45, 47, 48, currentVersion])(
  "projects the archive catalog at schema %i",
  async (version) => {
    const descriptor = await loadAgentPortDescriptor(version);
    const expected = version >= 48;
    for (const name of ["trajectory_archive_runs", "trajectory_archive_state"]) {
      expect(descriptor.tables.some((table) => table.name === name)).toBe(expected);
      expect(descriptor.expectedCatalog.some((fact) => fact.table === name)).toBe(expected);
      expect(descriptor.preData.includes(name)).toBe(expected);
      expect(descriptor.sqlite.includes(name)).toBe(expected);
    }
    expect(descriptor.postData.includes("idx_agent_trajectory_archive_cursor")).toBe(expected);
  },
);
