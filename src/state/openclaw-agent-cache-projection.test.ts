import { expect, it } from "vitest";
import { getOpenClawAgentMigrationSchema } from "./openclaw-agent-schema-history.js";
import { resolveSchemaMigrationBackupTables } from "./schema-migration-backup-scope.js";
import { expectVersion, migrationFixture, seedVersion } from "./schema-migration.test-support.js";

const scope = ["cache_entries", "schema_meta"];
const withFixture = migrationFixture({
  predecessor: 48,
  target: 49,
  scope,
  seed(db) {
    db.exec(getOpenClawAgentMigrationSchema(48));
    seedVersion(db, 48);
    db.exec(`INSERT INTO cache_entries VALUES
      ('talk-client-voice-sessions', 'voice', '{"status":"open"}', NULL, 123, 17),
      ('usage', 'bytes', NULL, X'00ff80', NULL, 1);`);
  },
});

it("advances SQLite metadata without changing cache contents or indexes", async () => {
  expect(
    resolveSchemaMigrationBackupTables({ kind: "agent", foundVersion: 48, supportedVersion: 49 }),
  ).toEqual(scope);
  await withFixture("cache-migration.sqlite", async ({ database, migrate }) => {
    const cache = () => ({
      schema: database
        .prepare(
          "SELECT name, sql FROM sqlite_schema WHERE tbl_name = 'cache_entries' ORDER BY name",
        )
        .all(),
      rows: database.prepare("SELECT * FROM cache_entries ORDER BY scope, key").all(),
    });
    const before = cache();
    await migrate("rollback");
    expectVersion(database, 48);
    expect(cache()).toEqual(before);
    await migrate();
    expectVersion(database, 49);
    expect(cache()).toEqual(before);
    await migrate();
    expect(cache()).toEqual(before);
  });
});
