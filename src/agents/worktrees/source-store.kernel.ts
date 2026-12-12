import { executeSqliteQuerySync, getNodeSqliteKysely } from "../../infra/kysely-sync.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import type { DB } from "../../state/openclaw-state-db.generated.js";
import { worktreeSourceAccessScope } from "./source-paths.js";
import type { ManagedWorktreeSource } from "./types.js";

export function readWorktreeSourceInDatabase(
  db: EngineConnection,
  id: string,
): ManagedWorktreeSource | undefined {
  const row = executeSqliteQuerySync(
    db,
    getNodeSqliteKysely<Pick<DB, "worktree_sources">>(db)
      .selectFrom("worktree_sources")
      .selectAll()
      .where("id", "=", id),
  ).rows[0];
  return (
    row && {
      id: row.id,
      originKey: row.origin_key,
      originPath: row.origin_path,
      repoRoot: row.repo_root,
      repoFingerprint: row.repo_fingerprint,
      storagePath: row.storage_path,
      commonDir: row.common_dir,
      originUrl: row.origin_url,
      ...(row.trusted_transport_json === null
        ? {}
        : {
            trustedTransport: JSON.parse(
              row.trusted_transport_json,
            ) as ManagedWorktreeSource["trustedTransport"],
          }),
      ...(row.captured_stashes_json === null
        ? {}
        : {
            capturedStashes: JSON.parse(
              row.captured_stashes_json,
            ) as ManagedWorktreeSource["capturedStashes"],
          }),
      ownership: row.ownership as ManagedWorktreeSource["ownership"],
      ...(row.exposed_at === null ? {} : { exposedAt: row.exposed_at }),
      ...(row.project_id ? { projectId: row.project_id } : {}),
      createdAt: row.created_at,
    }
  );
}

export const worktreeSourceReadOperations = {
  "worktreeSources.stashHistory": (input: { originKey: string }, db: EngineConnection) => {
    const k = getNodeSqliteKysely<Pick<DB, "worktree_sources" | "worktree_source_migrations">>(db);
    return {
      type: "worktreeSources.stashHistory" as const,
      captures: executeSqliteQuerySync(
        db,
        k
          .selectFrom("worktree_sources")
          .select("captured_stashes_json")
          .where("origin_key", "=", input.originKey),
      ).rows,
      migrations: executeSqliteQuerySync(
        db,
        k
          .selectFrom("worktree_source_migrations")
          .innerJoin(
            "worktree_sources",
            "worktree_sources.id",
            "worktree_source_migrations.source_id",
          )
          .select("receipt_json")
          .where("worktree_sources.origin_key", "=", input.originKey),
      ).rows,
    };
  },
  "worktreeSources.accesses": (input: { sourceIds: string[] }, db: EngineConnection) => ({
    type: "worktreeSources.accesses" as const,
    accesses: input.sourceIds.length
      ? executeSqliteQuerySync(
          db,
          getNodeSqliteKysely<Pick<DB, "state_leases">>(db)
            .selectFrom("state_leases")
            .select(["scope", "lease_key"])
            .where("scope", "in", input.sourceIds.map(worktreeSourceAccessScope)),
        ).rows
      : [],
  }),
  "worktreeSources.capture": (input: { originKey: string }, db: EngineConnection) => {
    const row = executeSqliteQuerySync(
      db,
      getNodeSqliteKysely<Pick<DB, "worktree_sources">>(db)
        .selectFrom("worktree_sources")
        .select("id")
        .where("origin_key", "=", input.originKey)
        .where("ownership", "=", "captured")
        .where("exposed_at", "is", null)
        .orderBy("created_at", "desc")
        .orderBy("id", "desc")
        .limit(1),
    ).rows[0];
    return {
      type: "worktreeSources.capture" as const,
      source: row ? readWorktreeSourceInDatabase(db, row.id) : undefined,
    };
  },
  "worktreeSources.exposures": (_input: undefined, db: EngineConnection) => ({
    type: "worktreeSources.exposures" as const,
    paths: executeSqliteQuerySync(
      db,
      getNodeSqliteKysely<Pick<DB, "worktree_source_exposures">>(db)
        .selectFrom("worktree_source_exposures")
        .select("path")
        .orderBy("path"),
    ).rows.map((row) => row.path),
  }),
  "worktreeSources.list": (_input: undefined, db: EngineConnection) => ({
    type: "worktreeSources.list" as const,
    sources: executeSqliteQuerySync(
      db,
      getNodeSqliteKysely<Pick<DB, "worktree_sources">>(db)
        .selectFrom("worktree_sources")
        .select("id")
        .orderBy("id"),
    ).rows.map((row) => readWorktreeSourceInDatabase(db, row.id)!),
  }),
  "worktreeSources.find": (input: { storagePath: string }, db: EngineConnection) => {
    const row = executeSqliteQuerySync(
      db,
      getNodeSqliteKysely<Pick<DB, "worktree_sources">>(db)
        .selectFrom("worktree_sources")
        .select("id")
        .where("storage_path", "=", input.storagePath),
    ).rows[0];
    return {
      type: "worktreeSources.find" as const,
      source: row ? readWorktreeSourceInDatabase(db, row.id) : undefined,
    };
  },
  "worktreeSources.get": (input: { id: string }, db: EngineConnection) => ({
    type: "worktreeSources.get" as const,
    source: readWorktreeSourceInDatabase(db, input.id),
  }),
  "worktreeSources.migration": (input: { worktreeId: string }, db: EngineConnection) => ({
    type: "worktreeSources.migration" as const,
    migration: executeSqliteQuerySync(
      db,
      getNodeSqliteKysely<Pick<DB, "worktree_source_migrations">>(db)
        .selectFrom("worktree_source_migrations")
        .selectAll()
        .where("worktree_id", "=", input.worktreeId)
        .orderBy("created_at", "desc")
        .orderBy("migration_id", "desc")
        .limit(1),
    ).rows[0],
  }),
};
