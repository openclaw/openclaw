import { getEnvironmentData } from "node:worker_threads";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { readWorktreeSourceInDatabase } from "../agents/worktrees/source-store.kernel.js";
import { writeWorktreeSourceInDatabase } from "../agents/worktrees/source-store.worker.js";
import type { ManagedWorktreeSource } from "../agents/worktrees/types.js";
import { withEngineStoreAdmission } from "../infra/database-engine/admission-scope.js";
import type { StoreSchema } from "../infra/database-engine/contract.js";
import { createPostgresEngineTestFixture } from "../infra/database-engine/engine-store.test-support.js";
import { stateEngineSchema } from "./openclaw-state-db-engine.js";

const configured = getEnvironmentData("openclaw.test.workboard.connection");
const connection = typeof configured === "string" ? configured : undefined;
const directories = useAutoCleanupTempDirTracker(afterEach);

it.skipIf(!connection)(
  "upgrades v42 PostgreSQL and retains absent versus empty transport authority",
  () =>
    withEngineStoreAdmission(() => {
      const migration = stateEngineSchema.postgresMigrations!.find((step) => step.version === 43)!;
      const predecessor: StoreSchema = {
        ...stateEngineSchema,
        ...migration.fromSchema,
        version: 42,
        postgresMigrations: [],
      };
      using fixture = createPostgresEngineTestFixture({
        directory: directories.make("pg-worktree-source-"),
        connection: connection!,
        schemaPrefix: "worktree_source_test",
        schema: predecessor,
      });
      const original = fixture.open();
      original.exec(`INSERT INTO schema_meta
      (meta_key, role, schema_version, created_at, updated_at)
      VALUES ('primary', 'global', 42, 1, 1);
      INSERT INTO worktrees (id, repo_fingerprint, repo_root, path, branch, base_ref,
        owner_kind, created_at, last_active_at)
        VALUES ('legacy', '0123456789abcdef', '/source', '/checkout', 'openclaw/legacy',
          'main', 'manual', 1, 2)`);
      fixture.invalidate();
      const upgraded = fixture.open(stateEngineSchema);
      expect(upgraded.prepare("SELECT source_id FROM worktrees WHERE id = 'legacy'").get()).toEqual(
        {
          source_id: null,
        },
      );
      for (const [id, trustedTransport] of [
        ["missing", undefined],
        ["empty", []],
        ["selected", [["remote.origin.url", "https://example.invalid/approved.git"]]],
      ] as const) {
        const source: ManagedWorktreeSource = {
          id,
          originKey: id,
          originPath: `/source/${id}`,
          repoRoot: `/source/${id}`,
          repoFingerprint: "0123456789abcdef",
          storagePath: `/protected/${id}`,
          commonDir: `/protected/${id}/.git`,
          originUrl: "",
          trustedTransport: trustedTransport?.map(([key, value]) => [key, value]),
          capturedStashes: [{ object: "a".repeat(40), message: "retained stash" }],
          ownership: "captured",
          createdAt: 1,
        };
        writeWorktreeSourceInDatabase(upgraded, source);
        expect(readWorktreeSourceInDatabase(upgraded, id)).toEqual(source);
      }
      fixture.invalidate();
      expect(
        fixture
          .open(stateEngineSchema)
          .prepare("SELECT count(*) AS count FROM worktree_sources")
          .get(),
      ).toEqual({
        count: 3,
      });
    }),
);
