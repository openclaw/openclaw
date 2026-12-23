// Continuation (karmaterminal): agent schema 49 is recipient authority on top of upstream's 48.
// Agent schema 50 declares no backup scope (full-file recovery contract), so Doctor's prepare writes
// a full-file backup and leaves the version step to the deferred migration activation also runs.
// Together they must take upstream's 37-45 stores to the current schema, re-run as a no-op, and
// restore the exact predecessor from that backup.
import fs, { readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { prepareAgentDatabaseMigrationDiscovery } from "../infra/state-migrations.media-persistence-targets.js";
import { migrateLegacyMediaPersistence } from "../infra/state-migrations.media-persistence.js";
import { withoutAgentActiveEventFacts } from "../state/openclaw-agent-active-event-facts-schema.js";
import { withoutAgentColdNavigation } from "../state/openclaw-agent-cold-navigation-schema.js";
import { withoutAgentCreationOperations } from "../state/openclaw-agent-creation-operations-schema.js";
import { OPENCLAW_AGENT_SCHEMA_VERSION } from "../state/openclaw-agent-db-contract.js";
import { withAgentDatabaseMaintenanceLease } from "../state/openclaw-agent-db-maintenance-lease.js";
import { ensureOpenClawAgentDatabaseSchema } from "../state/openclaw-agent-db-schema.js";
import { closeOpenClawAgentDatabasesAsync } from "../state/openclaw-agent-db.js";
import { withoutAgentMemberAccess } from "../state/openclaw-agent-member-access-schema.js";
import { withoutAgentPendingInputEndings } from "../state/openclaw-agent-pending-input-endings-schema.js";
import { withoutAgentToolUsage } from "../state/openclaw-agent-tool-usage-schema.js";
import { OPENCLAW_STATE_SCHEMA_VERSION } from "../state/openclaw-state-db-contract.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { resolveSchemaMigrationBackupTables } from "../state/schema-migration-backup-scope.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { prepareDoctorDatabaseMigrations } from "./doctor-schema-migrations.js";
import { withMaintenance } from "./doctor-schema-migrations.test-support.js";

/** Upstream's exact agent DDL (test/fixtures/sqlite/README.md), never the current schema. */
function readCapturedAgentSchema(version: number): string {
  return readFileSync(
    new URL(`../../test/fixtures/sqlite/openclaw-agent-schema-v${version}.sql`, import.meta.url),
    "utf8",
  );
}

function stageAgentDatabase(pathname: string, version: number) {
  fs.mkdirSync(path.dirname(pathname), { recursive: true });
  const database = new DatabaseSync(pathname);
  // Upstream's 37 and 38 predate its 39 transcript payload constraint, 40 receipt table, 41
  // active-event-facts companion, 42 tool usage, 43 pending-input endings, 44 member access and
  // 45 archive undo marker.
  const upstream45 = readCapturedAgentSchema(45);
  const upstream44 = readCapturedAgentSchema(44);
  const upstream43 = withoutAgentMemberAccess(upstream44);
  const upstream42 = withoutAgentPendingInputEndings(upstream43);
  const upstream41 = withoutAgentToolUsage(upstream42);
  const upstream40 = withoutAgentActiveEventFacts(upstream41);
  const upstream39 = withoutAgentCreationOperations(upstream40);
  database.exec(
    version < 39
      ? withoutAgentColdNavigation(upstream39)
      : version < 40
        ? upstream39
        : version < 41
          ? upstream40
          : version < 42
            ? upstream41
            : version < 43
              ? upstream42
              : version < 44
                ? upstream43
                : version < 45
                  ? upstream44
                  : upstream45,
  );
  if (version < 43) {
    database.exec("DROP TABLE session_pending_inputs");
  }
  database.exec(`
    PRAGMA user_version = ${version};
    INSERT INTO schema_meta (meta_key, role, schema_version, agent_id, created_at, updated_at)
      VALUES ('primary', 'agent', ${version}, 'main', 1, 1);
    INSERT OR IGNORE INTO session_key_contract (id, main_key, updated_at) VALUES (1, 'main', 0);
    INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at)
      VALUES ('agent:main:main', 'kept', '{"sessionId":"kept","updatedAt":1}', 1);
    UPDATE session_nodes SET entry_valid = 1;
  `);
  return database;
}

function readStore(database: DatabaseSync) {
  const hasAuthority =
    database
      .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?")
      .get("session_recipient_authority") !== undefined;
  return {
    userVersion: database.prepare("PRAGMA user_version").get()?.user_version,
    schemaVersion: database
      .prepare("SELECT schema_version FROM schema_meta WHERE meta_key = 'primary'")
      .get()?.schema_version,
    authority: hasAuthority
      ? database.prepare("SELECT * FROM session_recipient_authority ORDER BY session_key").all()
      : undefined,
    sessions: database.prepare("SELECT session_key, entry_json FROM session_nodes").all(),
    schema: database
      .prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name")
      .all(),
  };
}

/** Every row of every ordinary table, so a backup is compared whole and not by the tables we name. */
function readAllRows(database: DatabaseSync) {
  const tables = database
    .prepare(
      "SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'table' ORDER BY name",
    )
    .all()
    .map(({ name }) => String(name));
  return Object.fromEntries(
    tables.map((name) => [
      name,
      database
        .prepare(`SELECT * FROM "${name}"`)
        .all()
        .map((row) => JSON.stringify(row))
        .toSorted(),
    ]),
  );
}

it.each([37, 38, 39, 40, 41, 42, 43, 44, 45])(
  "takes upstream's schema-%i agent store to the current schema through Doctor, re-runs as a no-op, and restores it",
  async (version) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const stateDatabase = openOpenClawStateDatabase({ env: state.env });
      expect(stateDatabase.db.prepare("PRAGMA user_version").get()?.user_version).toBe(
        OPENCLAW_STATE_SCHEMA_VERSION,
      );
      const pathname = state.statePath("agents", "main", "agent", "openclaw-agent.sqlite");
      using database = stageAgentDatabase(pathname, version);
      const original = readStore(database);
      const originalRows = readAllRows(database);
      const migration = {
        kind: "agent" as const,
        agentId: "main",
        path: pathname,
        foundVersion: version,
        supportedVersion: OPENCLAW_AGENT_SCHEMA_VERSION,
      };
      expect(resolveSchemaMigrationBackupTables(migration)).toBeUndefined();

      await withMaintenance(async () => {
        const preparedDiscovery = prepareAgentDatabaseMigrationDiscovery({
          env: state.env,
          configuredAgentDatabaseTargets: [{ agentId: "main", path: pathname }],
        });
        const prepared = await prepareDoctorDatabaseMigrations({
          env: state.env,
          pendingMigrations: [migration],
          pendingDatabasePaths: [pathname],
          databasePaths: [pathname],
          agentDatabaseTargets: [
            { agentId: "main", path: pathname, realPath: pathname, source: "disk" },
          ],
        });
        expect(prepared.warnings).toEqual([]);
        // Nothing is migrated before the full-file backup exists.
        expect(readStore(database)).toEqual(original);
        preparedDiscovery.versionMigrations = prepared.versionMigrations;
        const migratedStep = await migrateLegacyMediaPersistence({
          env: state.env,
          preparedDiscovery,
        });
        expect(migratedStep.warnings).toEqual([]);
      });
      await closeOpenClawAgentDatabasesAsync();

      const migrated = readStore(database);
      expect(migrated).toMatchObject({
        userVersion: OPENCLAW_AGENT_SCHEMA_VERSION,
        schemaVersion: OPENCLAW_AGENT_SCHEMA_VERSION,
        authority: [],
        sessions: original.sessions,
      });
      expect(database.prepare("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
      expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      expect(stateDatabase.db.prepare("PRAGMA user_version").get()?.user_version).toBe(
        OPENCLAW_STATE_SCHEMA_VERSION,
      );

      const rerunSchemaOwner = () =>
        withAgentDatabaseMaintenanceLease({ env: state.env }, async () => {
          ensureOpenClawAgentDatabaseSchema(database, {
            agentId: "main",
            path: pathname,
            env: state.env,
          });
        });
      // The first admission adds only upstream's optional additive index (#222451).
      await rerunSchemaOwner();
      const settled = readStore(database);
      expect({
        ...settled,
        schema: settled.schema.filter(
          ({ name }) => name !== "idx_agent_session_nodes_optional_references",
        ),
      }).toEqual(migrated);
      // Re-running the schema owner on the settled store changes nothing.
      await rerunSchemaOwner();
      expect(readStore(database)).toEqual(settled);

      // The full-file backup is the exact predecessor, without the authority table.
      const backups = fs
        .readdirSync(path.dirname(pathname))
        .filter((name) => name.includes(".pre-startup-migration-"));
      expect(backups).toEqual([
        expect.stringMatching(/\.pre-startup-migration-[a-f0-9-]{36}\.bak$/u),
      ]);
      const backupPath = path.join(path.dirname(pathname), backups[0]!);
      {
        using backup = new DatabaseSync(backupPath, { readOnly: true });
        expect(readStore(backup)).toEqual(original);
        expect(readAllRows(backup)).toEqual(originalRows);
      }

      // The restore command takes scoped backups only, so a full-file restore is the file itself:
      // with every handle closed it replaces the store, and nothing of the migrated one remains.
      database.close();
      for (const suffix of ["", "-wal", "-shm"]) {
        fs.rmSync(`${pathname}${suffix}`, { force: true });
      }
      fs.copyFileSync(backupPath, pathname);
      using restored = new DatabaseSync(pathname, { readOnly: true });
      expect(readStore(restored)).toEqual(original);
      expect(readAllRows(restored)).toEqual(originalRows);
      expect(restored.prepare("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
      expect(restored.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    });
  },
);
