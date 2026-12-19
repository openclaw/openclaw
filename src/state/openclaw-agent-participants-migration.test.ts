import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { ensureMemoryIndexSchema } from "../../packages/memory-host-sdk/src/host/memory-schema.js";
import { compactDoctorSessionSqliteTarget } from "../commands/doctor-session-sqlite-compact.js";
import { recoverDoctorSessionSqliteTargets } from "../commands/doctor-session-sqlite-recover-report.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { requireNativeSqliteDatabase } from "../test-utils/native-sqlite.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { withAgentDatabaseMaintenanceLease } from "./openclaw-agent-db-maintenance-lease.js";
import {
  ensureOpenClawAgentDatabaseSchema,
  OPENCLAW_AGENT_SCHEMA_VERSION,
  openOpenClawAgentDatabase,
} from "./openclaw-agent-db.js";
import { resolveOpenClawAgentSqlitePath } from "./openclaw-agent-db.paths.js";
import { stageRecipientAuthorityV18Fixture } from "./openclaw-agent-recipient-authority-fixture.test-support.js";
import {
  getOpenClawAgentMigrationSchema,
  LEGACY_PARTICIPANTS_SCHEMA,
} from "./openclaw-agent-schema-history.js";
import { OPENCLAW_AGENT_SCHEMA_SQL } from "./openclaw-agent-schema.js";
import { withoutAgentColdCleanupMarks } from "./openclaw-agent-session-transcript-archive-schema.js";
import {
  collectSqliteSchemaShape,
  normalizeSqliteSchemaShapeSql,
} from "./sqlite-schema-shape.test-support.js";

const sessionKey = "agent:main:participant-migration";

function historicalStore(
  state: OpenClawTestState,
  entries: ReadonlyArray<{
    sessionKey: string;
    entry: { sessionId: string; updatedAt: number };
  }> = [],
  version = 17,
) {
  const databasePath = resolveOpenClawAgentSqlitePath({ agentId: "main", env: state.env });
  fs.mkdirSync(path.dirname(databasePath), { recursive: true });
  const db = openNodeSqliteDatabase(databasePath);
  db.exec(getOpenClawAgentMigrationSchema(version));
  db.exec(`PRAGMA user_version = ${version}`);
  db.prepare(
    `INSERT INTO schema_meta
      (meta_key, role, schema_version, agent_id, app_version, created_at, updated_at)
     VALUES ('primary', 'agent', ?, 'main', '2026.9.4', 1, 1)`,
  ).run(version);
  db.exec(
    "INSERT OR IGNORE INTO session_key_contract (id, main_key, updated_at) VALUES (1, 'main', 0)",
  );
  for (const { sessionKey: key, entry } of entries) {
    db.prepare(
      `INSERT INTO session_nodes
        (session_key, current_session_id, entry_json, updated_at)
       VALUES (?, ?, ?, ?)`,
    ).run(key, entry.sessionId, JSON.stringify(entry), entry.updatedAt);
    db.prepare(
      `INSERT INTO session_windows
        (session_id, session_key, created_at, updated_at)
       VALUES (?, ?, ?, ?)`,
    ).run(entry.sessionId, key, entry.updatedAt, entry.updatedAt);
    db.prepare("UPDATE session_nodes SET entry_valid = 1 WHERE session_key = ?").run(key);
  }
  if (version === 17) {
    db.exec("DROP TABLE session_participants");
  }
  return { db, path: databasePath };
}
function migrate(
  database: ReturnType<typeof openNodeSqliteDatabase>,
  databasePath: string,
  env: NodeJS.ProcessEnv,
) {
  return withAgentDatabaseMaintenanceLease({ env }, async () =>
    ensureOpenClawAgentDatabaseSchema(database, { agentId: "main", path: databasePath, env }),
  );
}
function expectHealthy(database: ReturnType<typeof openNodeSqliteDatabase>) {
  expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  expect(database.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
}

describe("participant identity migration", () => {
  it("creates the exact current schema with its strict reader floor", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const { db } = openOpenClawAgentDatabase({ agentId: "main", env: state.env });
      using expected = new DatabaseSync(":memory:");
      expected.exec(OPENCLAW_AGENT_SCHEMA_SQL);
      expected.exec("ALTER TABLE schema_meta ADD COLUMN min_reader INTEGER");

      expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(
        OPENCLAW_AGENT_SCHEMA_VERSION,
      );
      expect(
        db.prepare("SELECT schema_version FROM schema_meta WHERE meta_key = 'primary'").get()
          ?.schema_version,
      ).toBe(OPENCLAW_AGENT_SCHEMA_VERSION);
      expect(
        db.prepare("SELECT min_reader FROM schema_meta WHERE meta_key = 'primary'").get(),
      ).toEqual({ min_reader: OPENCLAW_AGENT_SCHEMA_VERSION });
      expect(
        normalizeSqliteSchemaShapeSql(collectSqliteSchemaShape(requireNativeSqliteDatabase(db))),
      ).toEqual(normalizeSqliteSchemaShapeSql(collectSqliteSchemaShape(expected)));
      expect(
        db.prepare("SELECT name FROM pragma_table_info('session_participants') ORDER BY cid").all(),
      ).toEqual([
        { name: "session_key" },
        { name: "identity_namespace" },
        { name: "actor_id" },
        { name: "contribution_count" },
        { name: "first_prompted_at" },
        { name: "last_prompted_at" },
      ]);
      expect(
        db
          .prepare("SELECT name FROM pragma_table_info('session_recipient_authority') ORDER BY cid")
          .all(),
      ).toEqual([
        { name: "session_key" },
        { name: "epoch" },
        { name: "created_at" },
        { name: "updated_at" },
      ]);
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      expect(db.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
    });
  });

  it("refuses an unwritten physical v20 store outside maintenance", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const { db, path: databasePath } = historicalStore(state, [], 20);
      expect(
        db
          .prepare("SELECT name FROM pragma_table_info('schema_meta') WHERE name = 'min_reader'")
          .get(),
      ).toBeUndefined();
      db.close();
      const before = fs.readFileSync(databasePath);
      using database = openNodeSqliteDatabase(databasePath);
      expect(() =>
        ensureOpenClawAgentDatabaseSchema(database, {
          agentId: "main",
          path: databasePath,
          env: state.env,
        }),
      ).toThrow(/maintenance/iu);
      expect(fs.readFileSync(databasePath)).toEqual(before);
    });
  });

  it("upgrades v17 during standalone import finalization", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const { db, path: databasePath } = historicalStore(state);
      db.close();
      const result = await compactDoctorSessionSqliteTarget(
        { agentId: "main", storePath: databasePath },
        { env: state.env, operation: "import-finalize" },
      );
      expect(result.skipped).toBe(false);
      const reopened = openOpenClawAgentDatabase({ agentId: "main", env: state.env });
      expect(reopened.db.prepare("PRAGMA user_version").get()?.user_version).toBe(
        OPENCLAW_AGENT_SCHEMA_VERSION,
      );
    });
  });

  it("repairs a v17 canonical index without quarantining the original database", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const { db, path: databasePath } = historicalStore(state);
      db.exec(`
        INSERT INTO cache_entries (scope, key, value_json, expires_at, updated_at)
          VALUES ('participant-proof', 'preserved', '{"ok":true}', 100, 1);
        DROP INDEX idx_agent_cache_expiry;
        CREATE INDEX idx_agent_cache_expiry ON cache_entries(key);
      `);
      requireNativeSqliteDatabase(db).enableDefensive?.(false);
      db.exec(`PRAGMA writable_schema = ON;
        UPDATE sqlite_schema SET sql = 'CREATE INDEX idx_agent_cache_expiry ON cache_entries(scope, expires_at, key) WHERE expires_at IS NOT NULL'
          WHERE name = 'idx_agent_cache_expiry';
        PRAGMA writable_schema = OFF;`);
      const schemaVersion = db.prepare("PRAGMA schema_version").get()?.schema_version;
      db.exec(`PRAGMA schema_version = ${Number(schemaVersion) + 1};`);
      db.close();
      const result = await recoverDoctorSessionSqliteTargets({
        env: state.env,
        targets: [{ agentId: "main", storePath: databasePath }],
        validateTarget: async () => {
          throw new Error("Unexpected failed migration manifest");
        },
      });
      expect(result.targets[0]?.corruptRecovery).toBeUndefined();
      expect(
        result.totals.issues,
        JSON.stringify(result.targets.flatMap((target) => target.issues)),
      ).toBe(0);
      using database = openNodeSqliteDatabase(databasePath, { readOnly: true });
      expect(database.prepare("PRAGMA user_version").get()?.user_version).toBe(
        OPENCLAW_AGENT_SCHEMA_VERSION,
      );
      expect(
        database
          .prepare("SELECT value_json FROM cache_entries WHERE scope = 'participant-proof'")
          .get(),
      ).toEqual({ value_json: '{"ok":true}' });
      expect(database.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
    });
  });

  it.each(["rollback", "unknown-column", "marker-mismatch"] as const)(
    "handles %s atomically",
    async (scenario) => {
      await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
        const entry = { sessionId: "migration-session", updatedAt: 123 };
        const { db, path: databasePath } = historicalStore(state, [{ sessionKey, entry }]);
        db.exec(LEGACY_PARTICIPANTS_SCHEMA);
        db.prepare(
          "INSERT INTO session_participants VALUES (?, 'human', 'profile', 'profile', 2, 30, 50)",
        ).run(sessionKey);
        if (scenario === "unknown-column") {
          db.exec("ALTER TABLE session_participants ADD COLUMN future INTEGER;");
        }
        if (scenario === "marker-mismatch") {
          db.exec("UPDATE schema_meta SET schema_version = 16;");
        }
        db.close();
        using database = openNodeSqliteDatabase(databasePath);
        const before = database.prepare("SELECT name, sql FROM sqlite_schema ORDER BY name").all();
        const exec = database.exec.bind(database);
        const injected = vi.spyOn(database, "exec").mockImplementation((sql) => {
          exec(sql);
          if (scenario === "rollback" && sql.includes("RENAME TO session_participants")) {
            throw new Error("injected after rebuild");
          }
        });
        try {
          const migration = migrate(database, databasePath, state.env);
          await expect(migration).rejects.toThrow(
            scenario === "rollback"
              ? /injected/
              : scenario === "marker-mismatch"
                ? `Agent schema markers disagree for ${databasePath}; stop the Gateway and preserve the state directory. Restore a verified backup into a fresh directory with openclaw backup restore <archive.tar.gz> --target <fresh-directory>, or see https://docs.openclaw.ai/cli/update/repair-and-recovery#agent-schema-markers-disagree.`
                : /column definitions differ for session_participants/,
          );
          expect(
            database.prepare("SELECT name, sql FROM sqlite_schema ORDER BY name").all(),
          ).toEqual(before);
          expect(database.prepare("PRAGMA user_version").get()?.user_version).toBe(17);
          expect(
            database
              .prepare(
                "SELECT actor_id, contribution_count, first_prompted_at, last_prompted_at FROM session_participants",
              )
              .all(),
          ).toEqual([
            {
              actor_id: "profile",
              contribution_count: 2,
              first_prompted_at: 30,
              last_prompted_at: 50,
            },
          ]);
          expect(
            database
              .prepare(
                "SELECT name FROM sqlite_schema WHERE name = 'session_participants_identity_migration'",
              )
              .all(),
          ).toEqual([]);
          expect(database.prepare("PRAGMA foreign_keys").get()?.foreign_keys).toBe(1);
          expectHealthy(database);
        } finally {
          injected.mockRestore();
        }
      });
    },
  );
  it.each([17])(
    "refuses a v%s identity migration outside stopped-writer maintenance",
    async (version) => {
      await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
        const { db, path: databasePath } = historicalStore(state, [], version);
        db.close();
        using database = openNodeSqliteDatabase(databasePath);
        expect(() =>
          ensureOpenClawAgentDatabaseSchema(database, {
            agentId: "main",
            path: databasePath,
            env: state.env,
          }),
        ).toThrow(/maintenance/);
        expect(database.prepare("PRAGMA user_version").get()?.user_version).toBe(version);
      });
    },
  );
  it("preserves supported non-profile observations and explicit unknown legacy identities", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const entry = { sessionId: "legacy-kinds", updatedAt: 1 };
      const { db, path: databasePath } = historicalStore(state, [{ sessionKey, entry }]);
      db.exec(LEGACY_PARTICIPANTS_SCHEMA);
      const kinds = [
        {
          type: "agent",
          source: "agent",
          id: "helper",
          namespace: { type: "agent" },
          knownTime: true,
        },
        {
          type: "human",
          source: "channel",
          id: "same-id",
          namespace: { type: "legacy", actorType: "human", source: "channel" },
          knownTime: true,
        },
        {
          type: "human",
          source: null,
          id: "same-id-unknown",
          namespace: { type: "legacy", actorType: "human", source: null },
          knownTime: false,
        },
        {
          type: "human",
          source: "profile",
          id: "",
          namespace: { type: "legacy", actorType: "human", source: "profile" },
          knownTime: false,
        },
      ];
      for (const kind of kinds) {
        db.prepare("INSERT INTO session_participants VALUES (?, ?, ?, ?, 2, 30, 50)").run(
          sessionKey,
          kind.type,
          kind.id,
          kind.source,
        );
      }
      db.close();
      using database = openNodeSqliteDatabase(databasePath);
      await migrate(database, databasePath, state.env);
      for (const kind of kinds) {
        expect(
          database.prepare("SELECT * FROM session_participants WHERE actor_id = ?").get(kind.id),
        ).toEqual({
          session_key: sessionKey,
          actor_id: kind.id,
          identity_namespace: JSON.stringify(kind.namespace),
          contribution_count: 2,
          first_prompted_at: kind.knownTime ? 30 : null,
          last_prompted_at: kind.knownTime ? 50 : null,
        });
      }
      expect(
        database.prepare("SELECT count(*) AS count FROM session_participants").get()?.count,
      ).toBe(kinds.length);
    });
  });

  it.each(["original", "source", "count", "null-count"] as const)(
    "preserves membership but not unproved profile times from the %s shape",
    async (shape) => {
      await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
        const entry = { sessionId: "migration-session", updatedAt: 123 };
        const { db, path: databasePath } = historicalStore(state, [{ sessionKey, entry }]);
        db.exec(`
          CREATE TABLE session_participants (
            session_key TEXT NOT NULL,
            actor_type TEXT NOT NULL,
            actor_id TEXT NOT NULL,
            ${shape !== "original" ? "actor_source TEXT," : ""}
            ${shape === "count" || shape === "null-count" ? "contribution_count INTEGER," : ""}
            first_prompted_at INTEGER NOT NULL,
            last_prompted_at INTEGER NOT NULL,
            PRIMARY KEY (session_key, actor_type, actor_id),
            FOREIGN KEY (session_key) REFERENCES session_nodes(session_key) ON DELETE CASCADE
          ) STRICT;
        `);
        db.prepare(`INSERT INTO session_participants VALUES (
          ?, 'human', 'historical-profile',
          ${shape !== "original" ? "'profile'," : ""}
          ${shape === "count" ? "2," : shape === "null-count" ? "NULL," : ""}
          30, 50
        )`).run(sessionKey);
        const originalEntry = db
          .prepare("SELECT entry_json FROM session_nodes WHERE session_key = ?")
          .get(sessionKey);
        db.close();
        using database = openNodeSqliteDatabase(databasePath);
        await migrate(database, databasePath, state.env);
        const rows = database.prepare("SELECT * FROM session_participants").all();
        expect(rows).toEqual([
          expect.objectContaining({
            identity_namespace:
              shape === "original"
                ? JSON.stringify({ type: "legacy", actorType: "human", source: null })
                : JSON.stringify({ type: "profile" }),
            actor_id: "historical-profile",
            contribution_count: shape === "count" ? 2 : 1,
            first_prompted_at: null,
            last_prompted_at: null,
          }),
        ]);
        expect(database.prepare("PRAGMA user_version").get()?.user_version).toBe(
          OPENCLAW_AGENT_SCHEMA_VERSION,
        );
        expect(
          database.prepare("SELECT schema_version FROM schema_meta").get()?.schema_version,
        ).toBe(OPENCLAW_AGENT_SCHEMA_VERSION);
        expect(
          database
            .prepare("SELECT entry_json FROM session_nodes WHERE session_key = ?")
            .get(sessionKey),
        ).toEqual(originalEntry);
        expectHealthy(database);
        ensureOpenClawAgentDatabaseSchema(database, {
          agentId: "main",
          path: databasePath,
          env: state.env,
        });
        expect(database.prepare("SELECT * FROM session_participants").all()).toEqual(rows);
      });
    },
  );

  it.each(["covenant", "upstream"] as const)(
    "converges the %s physical v18 lineage to the exact v20 schema",
    async (lineage) => {
      await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
        const validKey = `${sessionKey}:${lineage}:valid`;
        const malformedKey = `${sessionKey}:${lineage}:malformed`;
        const importedEpoch = "11111111-1111-4111-8111-111111111111";
        const retainedEpoch = "22222222-2222-4222-8222-222222222222";
        const { db, path: databasePath } = historicalStore(
          state,
          [
            { sessionKey: validKey, entry: { sessionId: `${lineage}-valid`, updatedAt: 10 } },
            {
              sessionKey: malformedKey,
              entry: { sessionId: `${lineage}-malformed`, updatedAt: 20 },
            },
          ],
          18,
        );
        const { expectedEpoch, originalMalformedEntryJson, originalValidEntryJson } =
          stageRecipientAuthorityV18Fixture({
            database: db,
            importedEpoch,
            lineage,
            malformedSessionKey: malformedKey,
            retainedEpoch,
            validSessionKey: validKey,
          });
        expect(
          db
            .prepare("SELECT name FROM pragma_table_info('schema_meta') WHERE name = 'min_reader'")
            .get(),
        ).toBeUndefined();
        db.close();
        const beforeRefusal = fs.readFileSync(databasePath);

        const database = openNodeSqliteDatabase(databasePath);
        const options = {
          agentId: "main",
          path: databasePath,
          env: state.env,
        };
        try {
          expect(() => ensureOpenClawAgentDatabaseSchema(database, options)).toThrow(
            /maintenance/iu,
          );
          expect(fs.readFileSync(databasePath)).toEqual(beforeRefusal);
          expect(database.prepare("PRAGMA user_version").get()?.user_version).toBe(18);
          expect(
            database
              .prepare("SELECT schema_version FROM schema_meta WHERE meta_key = 'primary'")
              .get()?.schema_version,
          ).toBe(18);

          await withAgentDatabaseMaintenanceLease({ env: state.env }, async () =>
            ensureOpenClawAgentDatabaseSchema(database, options),
          );

          expect(database.prepare("PRAGMA user_version").get()?.user_version).toBe(
            OPENCLAW_AGENT_SCHEMA_VERSION,
          );
          expect(
            database
              .prepare("SELECT schema_version FROM schema_meta WHERE meta_key = 'primary'")
              .get()?.schema_version,
          ).toBe(OPENCLAW_AGENT_SCHEMA_VERSION);
          // The memory storage upgrade still recreates the path-only chunk index that
          // upstream #165075 retired in the memory schema publisher; a seat converges once
          // the publisher runs, so compare the shape after it, as production does.
          ensureMemoryIndexSchema({ db: database, cacheEnabled: false, ftsEnabled: false });
          using expected = new DatabaseSync(":memory:");
          // Upstream's cold-cleanup marks table is created on first use, never by a migration.
          expected.exec(withoutAgentColdCleanupMarks(OPENCLAW_AGENT_SCHEMA_SQL));
          expected.exec("ALTER TABLE schema_meta ADD COLUMN min_reader INTEGER");
          expect(normalizeSqliteSchemaShapeSql(collectSqliteSchemaShape(database))).toEqual(
            normalizeSqliteSchemaShapeSql(collectSqliteSchemaShape(expected)),
          );
          expect(
            database
              .prepare(
                `SELECT identity_namespace, actor_id, contribution_count,
                        first_prompted_at, last_prompted_at
                 FROM session_participants
                 WHERE session_key = ?`,
              )
              .get(validKey),
          ).toEqual({
            identity_namespace: '{"type":"profile"}',
            actor_id: "profile-a",
            contribution_count: 3,
            first_prompted_at: null,
            last_prompted_at: null,
          });
          expect(
            database
              .prepare(
                "SELECT session_key, epoch FROM session_recipient_authority ORDER BY session_key",
              )
              .all(),
          ).toContainEqual({
            session_key: validKey,
            epoch: expectedEpoch,
          });
          expect(
            database
              .prepare("SELECT epoch FROM session_recipient_authority WHERE session_key = ?")
              .get(malformedKey),
          ).toBeUndefined();
          if (lineage === "upstream") {
            expect(
              database
                .prepare("SELECT entry_json, entry_valid FROM session_nodes WHERE session_key = ?")
                .get(validKey),
            ).toEqual({
              entry_json: originalValidEntryJson,
              entry_valid: 1,
            });
            expect(
              database
                .prepare("SELECT entry_json, entry_valid FROM session_nodes WHERE session_key = ?")
                .get(malformedKey),
            ).toEqual({
              entry_json: originalMalformedEntryJson,
              entry_valid: 1,
            });
          }
          expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
          expect(database.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
        } finally {
          database.close();
        }

        const reopened = openOpenClawAgentDatabase({ agentId: "main", env: state.env });
        expect(reopened.db.prepare("PRAGMA user_version").get()?.user_version).toBe(
          OPENCLAW_AGENT_SCHEMA_VERSION,
        );
        expect(
          reopened.db
            .prepare(
              "SELECT identity_namespace, contribution_count FROM session_participants WHERE session_key = ?",
            )
            .get(validKey),
        ).toEqual({ identity_namespace: '{"type":"profile"}', contribution_count: 3 });
        expect(
          reopened.db
            .prepare("SELECT epoch FROM session_recipient_authority WHERE session_key = ?")
            .get(validKey),
        ).toEqual({ epoch: expectedEpoch });
      });
    },
  );

  it("refuses disagreeing v18 markers before either physical migration", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const { db, path: databasePath } = historicalStore(state, [], 18);
      db.exec("UPDATE schema_meta SET schema_version = 17 WHERE meta_key = 'primary'");
      expect(
        db
          .prepare("SELECT name FROM pragma_table_info('schema_meta') WHERE name = 'min_reader'")
          .get(),
      ).toBeUndefined();
      db.close();
      const beforeRefusal = fs.readFileSync(databasePath);
      const database = openNodeSqliteDatabase(databasePath);
      try {
        await expect(
          withAgentDatabaseMaintenanceLease({ env: state.env }, async () =>
            ensureOpenClawAgentDatabaseSchema(database, {
              agentId: "main",
              path: databasePath,
              env: state.env,
            }),
          ),
        ).rejects.toThrow(/markers disagree/iu);
        expect(fs.readFileSync(databasePath)).toEqual(beforeRefusal);
        expect(database.prepare("PRAGMA user_version").get()?.user_version).toBe(18);
        expect(
          database
            .prepare("SELECT schema_version FROM schema_meta WHERE meta_key = 'primary'")
            .get()?.schema_version,
        ).toBe(17);
        expect(
          database
            .prepare(
              "SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'session_recipient_authority'",
            )
            .get(),
        ).toBeUndefined();
      } finally {
        database.close();
      }
    });
  });
});
