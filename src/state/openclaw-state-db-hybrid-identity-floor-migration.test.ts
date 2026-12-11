import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { useStateDatabaseTempDirs } from "../test-utils/state-database-temp-dirs.js";
import { readStateSchemaMinReader } from "./openclaw-state-db-schema-version.js";
import { openOpenClawStateDatabase } from "./openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "./openclaw-state-db.paths.js";
import { getOpenClawStatePredecessorSchema } from "./openclaw-state-schema-runtime.js";
import { withStateMigrationBackupForTest } from "./openclaw-state-schema.test-support.js";
import { resolveSchemaMigrationBackupTables } from "./schema-migration-backup-scope.js";
import { assertSqliteMigrationScopePreserved } from "./sqlite-migration-scope.test-support.js";

const directories = useStateDatabaseTempDirs();

it("keeps the released ordinary v42 storage contract without creating unrelated features", async () => {
  const options = { env: { OPENCLAW_STATE_DIR: directories.make("hybrid-identity-floor-v42-") } };
  const pathname = resolveOpenClawStateSqlitePath(options.env);
  mkdirSync(path.dirname(pathname), { recursive: true });
  using source = new DatabaseSync(pathname);
  source.exec(getOpenClawStatePredecessorSchema(42));
  source.exec(`PRAGMA user_version = 42;
    INSERT INTO schema_meta (meta_key, role, schema_version, created_at, updated_at)
      VALUES ('primary', 'global', 42, 1, 1);
    INSERT INTO config_machine_state (state_key, value_json, updated_at_ms)
      VALUES ('ordinary.setting', '"retained"', 1);
    DROP TABLE skill_workshop_activity;
    DROP TABLE device_pairing_browser_requests;`);
  const scope = ["config_machine_state", "schema_meta"];
  expect(
    resolveSchemaMigrationBackupTables({ kind: "state", foundVersion: 42, supportedVersion: 43 }),
  ).toEqual(scope);
  await withStateMigrationBackupForTest(options, async () => {
    const current = await assertSqliteMigrationScopePreserved(source, scope, () =>
      openOpenClawStateDatabase(options),
    );
    expect(current.db.prepare("PRAGMA user_version").get()).toEqual({ user_version: 42 });
    expect(readStateSchemaMinReader(current.db)).toBe(42);
    expect(
      current.db
        .prepare("SELECT name FROM pragma_table_info('config_machine_state') ORDER BY cid")
        .all(),
    ).toEqual([{ name: "state_key" }, { name: "value_json" }, { name: "updated_at_ms" }]);
    expect(
      current.db
        .prepare(
          "SELECT value_json, updated_at_ms FROM config_machine_state WHERE state_key = 'ordinary.setting'",
        )
        .get(),
    ).toEqual({ value_json: '"retained"', updated_at_ms: 1 });
  });
});
