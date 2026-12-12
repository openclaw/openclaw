import { executeSqliteQuerySync, getNodeSqliteKysely } from "../../infra/kysely-sync.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import type { DB } from "../../state/openclaw-state-db.generated.js";
import { worktreeSourcePathsOverlap } from "./source-paths.js";
import { readWorktreeSourceInDatabase } from "./source-store.kernel.js";
import type { ManagedWorktreeSource, WorktreeSourceTransport } from "./types.js";

export function writeWorktreeSourceInDatabase(
  db: EngineConnection,
  source: ManagedWorktreeSource,
): void {
  const exposures = executeSqliteQuerySync(
    db,
    getNodeSqliteKysely<Pick<DB, "worktree_source_exposures">>(db)
      .selectFrom("worktree_source_exposures")
      .select("path"),
  ).rows;
  if (
    exposures.some(
      ({ path }) =>
        worktreeSourcePathsOverlap(path, source.storagePath) ||
        worktreeSourcePathsOverlap(path, source.commonDir),
    )
  ) {
    throw new Error(
      "The repository was writable by a sandbox. Capture its source in the sandbox before using host Git.",
    );
  }
  executeSqliteQuerySync(
    db,
    getNodeSqliteKysely<Pick<DB, "worktree_sources">>(db)
      .insertInto("worktree_sources")
      .values({
        id: source.id,
        origin_key: source.originKey,
        origin_path: source.originPath,
        repo_root: source.repoRoot,
        repo_fingerprint: source.repoFingerprint,
        storage_path: source.storagePath,
        common_dir: source.commonDir,
        origin_url: source.originUrl,
        trusted_transport_json:
          source.trustedTransport === undefined ? null : JSON.stringify(source.trustedTransport),
        captured_stashes_json:
          source.capturedStashes === undefined ? null : JSON.stringify(source.capturedStashes),
        ownership: source.ownership,
        exposed_at: source.exposedAt ?? null,
        project_id: source.projectId ?? null,
        created_at: source.createdAt,
      })
      .onConflict((conflict) => conflict.column("id").doNothing()),
  );
  const stored = readWorktreeSourceInDatabase(db, source.id);
  if (
    !stored ||
    stored.originKey !== source.originKey ||
    stored.originPath !== source.originPath ||
    stored.repoRoot !== source.repoRoot ||
    stored.repoFingerprint !== source.repoFingerprint ||
    stored.storagePath !== source.storagePath ||
    stored.commonDir !== source.commonDir ||
    stored.originUrl !== source.originUrl ||
    JSON.stringify(stored.trustedTransport) !== JSON.stringify(source.trustedTransport) ||
    JSON.stringify(stored.capturedStashes) !== JSON.stringify(source.capturedStashes) ||
    stored.ownership !== source.ownership ||
    stored.exposedAt !== source.exposedAt ||
    stored.projectId !== source.projectId ||
    stored.createdAt !== source.createdAt
  ) {
    throw new Error("Managed Git source ownership changed");
  }
}

export function recordWorktreeSourceExposureInDatabase(
  db: EngineConnection,
  input: {
    paths: readonly string[];
    sourceIds: readonly string[];
    trustedTransports: Array<{ id: string; transport: WorktreeSourceTransport }>;
    now: number;
  },
): void {
  const k =
    getNodeSqliteKysely<Pick<DB, "worktree_source_exposures" | "worktree_sources" | "worktrees">>(
      db,
    );
  for (const path of input.paths) {
    executeSqliteQuerySync(
      db,
      k
        .insertInto("worktree_source_exposures")
        .values({ path, first_exposed_at: input.now })
        .onConflict((conflict) => conflict.column("path").doNothing()),
    );
  }
  const checkouts = executeSqliteQuerySync(
    db,
    k.selectFrom("worktrees").select(["source_id", "path"]).where("source_id", "is not", null),
  ).rows;
  const affected = executeSqliteQuerySync(
    db,
    k
      .selectFrom("worktree_sources")
      .select(["id", "storage_path", "common_dir"])
      .where("exposed_at", "is", null),
  )
    .rows.filter(
      (source) =>
        input.sourceIds.includes(source.id) ||
        input.paths.some(
          (path) =>
            worktreeSourcePathsOverlap(path, source.storage_path) ||
            worktreeSourcePathsOverlap(path, source.common_dir) ||
            checkouts.some(
              (checkout) =>
                checkout.source_id === source.id && worktreeSourcePathsOverlap(path, checkout.path),
            ),
        ),
    )
    .map(({ id }) => id);
  if (affected.length) {
    for (const { id, transport } of input.trustedTransports) {
      if (affected.includes(id)) {
        executeSqliteQuerySync(
          db,
          k
            .updateTable("worktree_sources")
            .set({ trusted_transport_json: JSON.stringify(transport) })
            .where("id", "=", id)
            .where("exposed_at", "is", null),
        );
      }
    }
    executeSqliteQuerySync(
      db,
      k
        .updateTable("worktree_sources")
        .set({ exposed_at: input.now })
        .where("id", "in", affected)
        .where("exposed_at", "is", null),
    );
  }
}

export function writeWorktreeSourceMigrationInDatabase(
  db: EngineConnection,
  input: {
    migrationId: string;
    worktreeId: string;
    sourceId?: string;
    receipt: string;
    now: number;
  },
): void {
  const changed = executeSqliteQuerySync(
    db,
    getNodeSqliteKysely<Pick<DB, "worktree_source_migrations">>(db)
      .insertInto("worktree_source_migrations")
      .values({
        migration_id: input.migrationId,
        worktree_id: input.worktreeId,
        source_id: input.sourceId ?? null,
        receipt_json: input.receipt,
        created_at: input.now,
        updated_at: input.now,
      })
      .onConflict((conflict) =>
        conflict
          .column("migration_id")
          .doUpdateSet({
            receipt_json: input.receipt,
            source_id: input.sourceId ?? null,
            updated_at: input.now,
          })
          .where("worktree_source_migrations.worktree_id", "=", input.worktreeId),
      )
      .returning("worktree_id"),
  ).rows;
  if (changed.length !== 1) {
    throw new Error("Managed Git source migration changed owner");
  }
}
