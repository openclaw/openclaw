import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { closeOpenClawStateDatabaseAsync, openOpenClawStateDatabase } from "./openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "./openclaw-state-db.paths.js";
import { getOpenClawStatePredecessorSchema } from "./openclaw-state-schema-runtime.js";
import { withStateMigrationBackupForTest } from "./openclaw-state-schema.test-support.js";
import { assertSqliteMigrationScopePreserved } from "./sqlite-migration-scope.test-support.js";

const directories = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    await closeOpenClawStateDatabaseAsync();
    cleanup();
  }),
);

it("upgrades v42 worktrees without inventing source custody or changing their identity", async () => {
  const env = { OPENCLAW_STATE_DIR: directories.make("worktree-source-v42-") };
  const pathname = resolveOpenClawStateSqlitePath(env);
  mkdirSync(path.dirname(pathname), { recursive: true });
  const options = { env, path: pathname };
  using original = new DatabaseSync(pathname);
  original.exec(getOpenClawStatePredecessorSchema(42));
  original.exec(`PRAGMA user_version = 42;
    INSERT INTO schema_meta (meta_key, role, schema_version, created_at, updated_at)
      VALUES ('primary', 'global', 42, 1, 1);
    INSERT INTO worktrees (id, repo_fingerprint, repo_root, path, branch, base_ref,
      owner_kind, owner_id, created_at, last_active_at)
      VALUES ('legacy', '0123456789abcdef', '/source', '/checkout', 'openclaw/legacy',
        'main', 'session', 'agent:main:legacy', 1, 2);`);
  const before = original.prepare("SELECT * FROM worktrees").all();
  await withStateMigrationBackupForTest(options, async () => {
    const { db } = await assertSqliteMigrationScopePreserved(
      original,
      [
        "worktrees",
        "worktree_sources",
        "worktree_source_exposures",
        "worktree_source_migrations",
        "schema_meta",
      ],
      () => openOpenClawStateDatabase(options),
    );
    expect(db.prepare("SELECT * FROM worktrees").all()).toEqual(
      before.map((row) => Object.assign({}, row, { source_id: null })),
    );
    expect(db.prepare("SELECT count(*) AS count FROM worktree_sources").get()).toEqual({
      count: 0,
    });
    expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: 43 });
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });
});
