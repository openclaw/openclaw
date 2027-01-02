import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { createSqliteAcpEventLedger } from "../acp/event-ledger.js";
import { hasPostgresCatalogColumn } from "../infra/database-engine/postgres-catalog.js";
import { loadStatePortDescriptor } from "../infra/database-engine/state-port-descriptor.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import { useStateDatabaseTempDirs } from "../test-utils/state-database-temp-dirs.js";
import {
  migrateBoundedStateSchema,
  runStateSchemaMigrationTransaction,
  writeCurrentStateSchemaMetadata,
  assertOpenClawStateDatabaseForMaintenance,
} from "./openclaw-state-db-maintenance.js";
import { withExistingOpenClawStateSchema } from "./openclaw-state-db-schema-policy.js";
import { readStateSchemaContentVersion } from "./openclaw-state-db-schema-version.js";
import { closeOpenClawStateDatabaseAsync, openOpenClawStateDatabase } from "./openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "./openclaw-state-db.paths.js";
import { inspectStateDatabaseSchema } from "./openclaw-state-schema-preflight.js";
import { getOpenClawStatePredecessorSchema } from "./openclaw-state-schema-runtime.js";
import { withStateMigrationBackupForTest } from "./openclaw-state-schema.test-support.js";
import { SCHEMA_MIGRATION_BACKUP_TABLES } from "./schema-migration-backup-tables.js";
import { assertSqliteMigrationScopePreserved } from "./sqlite-migration-scope.test-support.js";

const directories = useStateDatabaseTempDirs();
const table = "worker_session_placements";
const column = "confirmed_loss_recovery_json";

function legacy() {
  const options = { env: { OPENCLAW_STATE_DIR: directories.make("worker-loss-v41-") } };
  const pathname = resolveOpenClawStateSqlitePath(options.env);
  mkdirSync(path.dirname(pathname), { recursive: true });
  using db = new DatabaseSync(pathname);
  db.exec(getOpenClawStatePredecessorSchema(41));
  db.exec(`PRAGMA user_version = 41;
    INSERT INTO schema_meta (meta_key, role, schema_version, created_at, updated_at)
      VALUES ('primary', 'global', 41, 1, 1);
    INSERT INTO config_machine_state (state_key, value_json, updated_at_ms)
      VALUES ('state.schema.contentVersion', '41', 1);
    INSERT INTO operator_approvals (cursor_id, approval_id, resolution_ref, kind, status,
      presentation_json, requested_by_device_id, requested_by_client_id,
      reviewer_device_ids_json, audience_session_keys_json, runtime_epoch,
      created_at_ms, expires_at_ms, updated_at_ms, requested_by_profile_id)
      VALUES (7, 'retained', '${"r".repeat(43)}', 'exec', 'pending', '{}', 'device', 'client',
        '[]', '[]', 'epoch', 1, 100, 1, 'original-profile');
    INSERT INTO session_repository_workspaces
      (workspace_id, agent_id, session_key, url, requested_ref, base_commit, branch, revision, created_at_ms, updated_at_ms)
      VALUES ('11111111-1111-4111-8111-111111111111', 'main', 'agent:main:kept', 'https://example.invalid/repository.git', 'main', '${"a".repeat(40)}', 'saved/kept', 7, 1, 1);
    INSERT INTO worker_session_placements
      (session_id, agent_id, session_key, state, transition_generation, created_at_ms, updated_at_ms, state_changed_at_ms)
      VALUES ('kept', 'main', 'agent:main:kept', 'local', 9, 1, 2, 2);
    INSERT INTO state_leases (scope, lease_key, owner, created_at, updated_at)
      VALUES ('fixture', 'fixture-lease', 'fixture-owner', 1, 1);
    ANALYZE state_leases;`);
  return {
    options,
    pathname,
    approvals: db.prepare("SELECT * FROM operator_approvals").all(),
    placement: db.prepare(`SELECT * FROM ${table}`).get(),
    repository: db.prepare("SELECT * FROM session_repository_workspaces").get(),
  };
}

function expectRows(db: DatabaseSync, fixture: ReturnType<typeof legacy>, version: 41 | 42) {
  expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: version });
  expect(db.prepare("SELECT schema_version FROM schema_meta").get()).toEqual({
    schema_version: version,
  });
  expect(readStateSchemaContentVersion(db)).toBe(version);
  expect(db.prepare(`SELECT * FROM ${table}`).all()).toEqual([
    version === 41 ? fixture.placement : { ...fixture.placement, [column]: null },
  ]);
  expect(db.prepare("SELECT * FROM operator_approvals").all()).toEqual(fixture.approvals);
  expect(db.prepare("SELECT * FROM session_repository_workspaces").get()).toEqual(
    fixture.repository,
  );
}

it("upgrades v41 without rewriting approval, repository, or placement rows", async () => {
  const fixture = legacy();
  const { options, pathname } = fixture;
  try {
    await withStateMigrationBackupForTest(options, async () => {
      using scope = new DatabaseSync(pathname);
      await assertSqliteMigrationScopePreserved(
        scope,
        [...SCHEMA_MIGRATION_BACKUP_TABLES.state[42]!, "schema_meta", "config_machine_state"],
        () => openOpenClawStateDatabase(options),
      );
    });
  } finally {
    await closeOpenClawStateDatabaseAsync();
  }
  using db = new DatabaseSync(pathname, { readOnly: true });
  expectRows(db, fixture, 42);
});

it("rolls back the v42 column and all version markers on commit refusal", async () => {
  const fixture = legacy();
  const { options, pathname } = fixture;
  await withStateMigrationBackupForTest(options, () => {
    using db = new DatabaseSync(pathname);
    const refused = new Error("v42 fixture commit refused");
    const withCommit = () => {
      throw refused;
    };
    const migrate = () => {
      const steps = migrateBoundedStateSchema(db, 41, {
        env: options.env,
        versionMigrationOnly: true,
      });
      expect(steps).toHaveLength(1);
      writeCurrentStateSchemaMetadata(db, 2);
      expectRows(db, fixture, 42);
    };
    expect(() => runStateSchemaMigrationTransaction(db, pathname, migrate, { withCommit })).toThrow(
      refused,
    );
    expectRows(db, fixture, 41);
    const marker = db.prepare("SELECT value_json FROM config_machine_state WHERE state_key = ?");
    expect(marker.get("state.schema.contentVersion")).toEqual({ value_json: "41" });
  });
});

it("keeps PostgreSQL port facts aligned with the separate v41 approval and v42 placement steps", async () => {
  for (const version of [40, 41, 42]) {
    const descriptor = await loadStatePortDescriptor(version);
    expect(
      descriptor.tables
        .find((entry) => entry.name === table)
        ?.columns.some((entry) => entry.name === column),
    ).toBe(version === 42);
    expect(descriptor.preData.includes(`"${column}" text COLLATE "C"`)).toBe(version === 42);
    expect(
      hasPostgresCatalogColumn(
        descriptor.expectedCatalog,
        "operator_approvals",
        "requested_by_profile_id",
      ),
    ).toBe(version >= 41);
    expect(hasPostgresCatalogColumn(descriptor.expectedCatalog, table, column)).toBe(
      version === 42,
    );
  }
});

it("describes a PostgreSQL backup at the withdrawn v43 as v42 without the two dropped indexes", async () => {
  const [current, withdrawn] = await Promise.all([42, 43].map(loadStatePortDescriptor));
  const indexes = (descriptor: typeof current) =>
    [...(descriptor?.postData.matchAll(/CREATE (?:UNIQUE )?INDEX "([^"]+)"/gu) ?? [])].map(
      (match) => match[1],
    );
  expect(indexes(current).filter((name) => !indexes(withdrawn).includes(name))).toEqual([
    "idx_meeting_transcript_sessions_id",
    "idx_state_leases_expiry",
  ]);
  const count = (descriptor: typeof current) =>
    descriptor?.expectedCatalog
      .filter((fact) => fact.kind === "indexes")
      .reduce((total, fact) => total + Number(fact.value), 0);
  expect(count(withdrawn)).toBe(Number(count(current)) - 2);
});

it("takes a database at the withdrawn v43 back to v42 on a normal or managed node open, also after a refused commit", async () => {
  const options = { env: { OPENCLAW_STATE_DIR: directories.make("state-withdrawn-v43-") } };
  const pathname = resolveOpenClawStateSqlitePath(options.env);
  mkdirSync(path.dirname(pathname), { recursive: true });
  const source = openOpenClawStateDatabase({
    env: { OPENCLAW_STATE_DIR: directories.make("state-withdrawn-source-") },
  });
  await closeOpenClawStateDatabaseAsync();
  copyFileSync(source.path, pathname);
  const startedAt = "2026-01-01T00:00:00Z";
  const markers = (db: EngineConnection) => ({
    user: db.prepare("PRAGMA user_version").get()?.user_version,
    meta: db.prepare("SELECT schema_version FROM schema_meta").get()?.schema_version,
    content: readStateSchemaContentVersion(db),
    index: db
      .prepare("SELECT sql FROM sqlite_schema WHERE name = 'idx_meeting_transcript_sessions_id'")
      .get()?.sql,
  });
  const rows = (db: EngineConnection) => ({
    meetings: db.prepare("SELECT * FROM meeting_transcript_sessions").all(),
    leases: db.prepare("SELECT * FROM state_leases WHERE scope = 'fixture'").all(),
  });
  let before;
  {
    using db = new DatabaseSync(pathname);
    db.prepare(`INSERT INTO meeting_transcript_sessions
      (session_id, started_at, selector, export_key, session_slug, provider_id, source_json, created_at_ms, updated_at_ms)
      VALUES ('kept', ?, 'kept', 'kept', 'kept', 'example', '{"providerId":"example"}', 1, 1)`).run(
      startedAt,
    );
    db.exec(`INSERT INTO state_leases (scope, lease_key, owner, created_at, updated_at)
        VALUES ('fixture', 'kept', 'fixture-owner', 1, 1);
      DROP INDEX idx_meeting_transcript_sessions_id;
      UPDATE schema_meta SET schema_version = 43;
      INSERT INTO config_machine_state (state_key, value_json, updated_at_ms)
        VALUES ('state.schema.contentVersion', '43', 1)
        ON CONFLICT (state_key) DO UPDATE SET value_json = excluded.value_json;
      PRAGMA user_version = 43;`);
    before = rows(db);
    const withdrawn = markers(db);
    expect(withdrawn).toEqual({ user: 43, meta: 43, content: 43, index: undefined });
    const inspectTarget = (supportedVersion: number) =>
      inspectStateDatabaseSchema(db, {
        pathname,
        supportedVersion,
        purpose: "maintenance",
        scope: "state",
      }).schemas;
    expect(inspectTarget(42)).toEqual({ incompatible: [], indeterminate: [] });
    expect(inspectTarget(41)).toMatchObject({
      incompatible: [{ kind: "state", foundVersion: 43, supportedVersion: 41 }],
      indeterminate: [],
    });
    expect(markers(db)).toEqual(withdrawn);
    assertOpenClawStateDatabaseForMaintenance(db, { pathname });
    const refused = new Error("v43 withdrawal commit refused");
    const withCommit = () => {
      throw refused;
    };
    expect(() =>
      runStateSchemaMigrationTransaction(db, pathname, () => undefined, { withCommit }),
    ).toThrow(refused);
    expect(markers(db)).toEqual(withdrawn);
    expect(rows(db)).toEqual(before);
  }
  const repaired = {
    user: 42,
    meta: 42,
    content: 42,
    index: expect.stringContaining("meeting_transcript_sessions(session_id, started_at DESC)"),
  };
  const managed = resolveOpenClawStateSqlitePath({
    OPENCLAW_STATE_DIR: directories.make("state-withdrawn-managed-"),
  });
  mkdirSync(path.dirname(managed), { recursive: true });
  copyFileSync(pathname, managed);
  await withExistingOpenClawStateSchema({ path: managed }, async () => {
    const { db } = openOpenClawStateDatabase({ path: managed });
    expect(markers(db)).toEqual(repaired);
    expect(rows(db)).toEqual(before);
    await closeOpenClawStateDatabaseAsync();
  });
  try {
    const { db } = openOpenClawStateDatabase(options);
    expect(markers(db)).toEqual(repaired);
    expect(rows(db)).toEqual(before);
  } finally {
    await closeOpenClawStateDatabaseAsync();
  }
});

it("lets a managed node write at the withdrawn v43 while a Gateway in another process owns the database", async () => {
  const source = openOpenClawStateDatabase({
    env: { OPENCLAW_STATE_DIR: directories.make("state-withdrawn-source-") },
  });
  await closeOpenClawStateDatabaseAsync();
  const pathname = resolveOpenClawStateSqlitePath({
    OPENCLAW_STATE_DIR: directories.make("state-withdrawn-owned-"),
  });
  mkdirSync(path.dirname(pathname), { recursive: true });
  copyFileSync(source.path, pathname);
  {
    using db = new DatabaseSync(pathname);
    db.exec(`DROP INDEX idx_meeting_transcript_sessions_id;
      UPDATE schema_meta SET schema_version = 43;
      INSERT INTO config_machine_state (state_key, value_json, updated_at_ms)
        VALUES ('state.schema.contentVersion', '43', 1)
        ON CONFLICT (state_key) DO UPDATE SET value_json = excluded.value_json;
      PRAGMA user_version = 43;`);
  }
  const moduleUrl = (file: string) => JSON.stringify(new URL(file, import.meta.url).href);
  const gateway = spawn(
    process.execPath,
    [
      ...(process.versions.bun ? [] : ["--import", import.meta.resolve("tsx")]),
      "--input-type=module",
      "-e",
      `const { acquireGatewayStateOwner } = await import(${moduleUrl("../infra/gateway-state-owner.ts")});
      const { readGatewayLockProcessNamespace } = await import(${moduleUrl("../infra/gateway-lock-payload.ts")});
      acquireGatewayStateOwner({
        databasePath: ${JSON.stringify(pathname)},
        payload: {
          pid: process.pid,
          createdAt: new Date().toISOString(),
          configPath: ${JSON.stringify(path.join(path.dirname(pathname), "openclaw.json"))},
          role: "gateway",
          processNamespace: readGatewayLockProcessNamespace(),
        },
      });
      console.log("owned");
      setInterval(() => {}, 1000);`,
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  const exited = once(gateway, "exit");
  try {
    const owned = await Promise.race([once(gateway.stdout, "data"), exited]);
    expect(String(owned[0])).toContain("owned");
    await withExistingOpenClawStateSchema({ path: pathname }, async () => {
      const { db } = openOpenClawStateDatabase({ path: pathname });
      const ledger = createSqliteAcpEventLedger({ path: pathname });
      const session = { sessionId: "kept", sessionKey: "agent:main:kept" };
      await ledger.startSession({ ...session, cwd: path.dirname(pathname), complete: true });
      expect(await ledger.readSessionBinding({ sessionId: "kept" })).toEqual(session);
      expect(readStateSchemaContentVersion(db)).toBe(43);
    });
  } finally {
    await closeOpenClawStateDatabaseAsync();
    gateway.kill("SIGKILL");
    await exited;
  }
});
