import { safeParseJson, safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { Selectable } from "kysely";
import {
  executeSqliteQuerySync,
  getNodeSqliteKysely,
  sqliteStringSet,
} from "../../infra/kysely-sync.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import { runSqliteReadSnapshotSync } from "../../infra/sqlite-transaction.js";
import { tableExists } from "../../state/openclaw-state-db-schema-helpers.js";
import type { DB as OpenClawStateKyselyDatabase } from "../../state/openclaw-state-db.generated.js";
import type { WorkerOperationHandlers } from "../../state/worker-operation-registry.js";
import type {
  ManagedWorktreeOwnerKind,
  ManagedWorktreeRecord,
  ManagedWorktreeRunEndCleanup,
  ProvisionedFileState,
} from "./types.js";

type WorktreeRow = Selectable<OpenClawStateKyselyDatabase["worktrees"]>;
export const WORKTREE_RECORD_COLUMNS = [
  "id",
  "repo_fingerprint",
  "repo_root",
  "path",
  "branch",
  "base_ref",
  "owner_kind",
  "owner_id",
  "snapshot_ref",
  "created_at",
  "last_active_at",
  "removed_at",
  "run_end_cleanup_json",
  "gc_protection_json",
] as const satisfies readonly (keyof WorktreeRow)[];
export type WorktreeRecordRow = Pick<WorktreeRow, (typeof WORKTREE_RECORD_COLUMNS)[number]>;
export type WorktreeRegistryListOptions = {
  liveOnly?: boolean;
  unordered?: boolean;
  reservationCandidatesFor?: Pick<
    ManagedWorktreeRecord,
    "id" | "path" | "name" | "repoFingerprint" | "ownerId"
  >;
};

function parseRunEndCleanup(
  raw: string | null | undefined,
): ManagedWorktreeRunEndCleanup | undefined {
  const parsed = safeParseJsonRecord(raw ?? "");
  if (!parsed || typeof parsed.at !== "number" || !Number.isInteger(parsed.at) || parsed.at < 0) {
    return undefined;
  }
  const at = parsed.at;
  switch (parsed.outcome) {
    case "failed":
      return typeof parsed.reason === "string" &&
        parsed.reason.length > 0 &&
        parsed.reason.length <= 500
        ? { outcome: parsed.outcome, at, reason: parsed.reason }
        : undefined;
    case "removed-lossless":
    case "retained-busy":
    case "retained-dirty":
    case "retained-unpushed":
    case "retained-provisioned-drift":
      return parsed.reason === undefined ? { outcome: parsed.outcome, at } : undefined;
    default:
      return undefined;
  }
}

export function rowToRecord(row: WorktreeRecordRow): ManagedWorktreeRecord {
  const runEndCleanup = parseRunEndCleanup(row.run_end_cleanup_json);
  const record: ManagedWorktreeRecord = {
    id: row.id,
    name: row.path.split(/[\\/]/).at(-1) ?? row.id,
    repoFingerprint: row.repo_fingerprint,
    repoRoot: row.repo_root,
    path: row.path,
    branch: row.branch,
    baseRef: row.base_ref,
    // SAFETY: The shared schema constrains owner_kind to manual, workboard, or session.
    ownerKind: row.owner_kind as ManagedWorktreeOwnerKind,
    ...(row.owner_id ? { ownerId: row.owner_id } : {}),
    ...(row.snapshot_ref ? { snapshotRef: row.snapshot_ref } : {}),
    createdAt: row.created_at,
    lastActiveAt: row.last_active_at,
    ...(row.removed_at == null ? {} : { removedAt: row.removed_at }),
    ...(runEndCleanup ? { runEndCleanup } : {}),
  };
  const protection = safeParseJsonRecord(row.gc_protection_json ?? "");
  if (
    protection &&
    protection.revision === worktreeGcRevision(record) &&
    typeof protection.reason === "string"
  ) {
    record.gcProtection = protection.reason;
    const retry = protection.retry;
    if (
      isRecord(retry) &&
      typeof retry.stage === "string" &&
      typeof retry.elapsedMs === "number" &&
      Number.isSafeInteger(retry.elapsedMs) &&
      retry.elapsedMs >= 0 &&
      typeof retry.attempts === "number" &&
      Number.isSafeInteger(retry.attempts) &&
      retry.attempts > 0 &&
      (retry.retryAt === null ||
        (typeof retry.retryAt === "number" &&
          Number.isSafeInteger(retry.retryAt) &&
          retry.retryAt >= 0))
    ) {
      record.gcRetry = {
        stage: retry.stage,
        elapsedMs: retry.elapsedMs,
        attempts: retry.attempts,
        retryAt: retry.retryAt,
      };
      record.cleanup = {
        state: retry.retryAt === null ? "preserved" : "retrying",
        reason: protection.reason,
        attempts: retry.attempts,
        nextAttemptAt: retry.retryAt,
      };
    }
  }
  return record;
}

export function worktreeGcRevision(record: ManagedWorktreeRecord): string {
  return JSON.stringify([
    record.path,
    record.repoRoot,
    record.repoFingerprint,
    record.branch,
    record.baseRef,
    record.createdAt,
    record.ownerKind,
    record.ownerId,
    record.lastActiveAt,
    record.removedAt,
    record.snapshotRef,
  ]);
}

export function getRegistryWorktreeInDatabase(
  db: EngineConnection,
  id: string,
): ManagedWorktreeRecord | undefined {
  const query = getNodeSqliteKysely<Pick<OpenClawStateKyselyDatabase, "worktrees">>(db)
    .selectFrom("worktrees")
    .select(WORKTREE_RECORD_COLUMNS)
    .where("id", "=", id);
  const row = executeSqliteQuerySync(db, query).rows[0];
  return row ? rowToRecord(row) : undefined;
}

export function getRegistryWorktreesInDatabase(
  db: EngineConnection,
  ids: readonly string[],
): (ManagedWorktreeRecord | undefined)[] {
  if (ids.length <= 1) {
    return ids.map((id) => getRegistryWorktreeInDatabase(db, id));
  }
  const query = getNodeSqliteKysely<Pick<OpenClawStateKyselyDatabase, "worktrees">>(db)
    .selectFrom("worktrees")
    .select(WORKTREE_RECORD_COLUMNS)
    .where("id", "in", sqliteStringSet(ids));
  const byId = new Map(executeSqliteQuerySync(db, query).rows.map((row) => [row.id, row]));
  return ids.map((id) => {
    // Match the text encoding used by SQLite bindings and sqliteStringSet.
    const row = byId.get(id.toWellFormed());
    return row ? rowToRecord(row) : undefined;
  });
}

export function findLiveRegistryWorktreeByOwnerInDatabase(
  db: EngineConnection,
  ownerKind: ManagedWorktreeOwnerKind,
  ownerId: string,
): ManagedWorktreeRecord | undefined {
  const query = getNodeSqliteKysely<Pick<OpenClawStateKyselyDatabase, "worktrees">>(db)
    .selectFrom("worktrees")
    .select(WORKTREE_RECORD_COLUMNS)
    .where("owner_kind", "=", ownerKind)
    .where("owner_id", "=", ownerId)
    .where("removed_at", "is", null)
    .orderBy("created_at", "desc")
    .limit(1);
  const row = executeSqliteQuerySync(db, query).rows[0];
  return row ? rowToRecord(row) : undefined;
}

function findLiveRegistryWorktreeByPathInDatabase(
  db: EngineConnection,
  worktreePath: string,
): ManagedWorktreeRecord | undefined {
  const row = executeSqliteQuerySync(
    db,
    getNodeSqliteKysely<Pick<OpenClawStateKyselyDatabase, "worktrees">>(db)
      .selectFrom("worktrees")
      .select(WORKTREE_RECORD_COLUMNS)
      .where("path", "=", worktreePath)
      .where("removed_at", "is", null)
      .orderBy("created_at", "desc")
      .limit(1),
  ).rows[0];
  return row ? rowToRecord(row) : undefined;
}

export function listRegistryWorktreesInDatabase(
  db: EngineConnection,
  options: WorktreeRegistryListOptions = {},
): ManagedWorktreeRecord[] {
  let query = getNodeSqliteKysely<Pick<OpenClawStateKyselyDatabase, "worktrees">>(db)
    .selectFrom("worktrees")
    .select(WORKTREE_RECORD_COLUMNS);
  if (options.liveOnly) {
    query = query.where("removed_at", "is", null);
  }
  const record = options.reservationCandidatesFor;
  if (record) {
    // A name is the last component of the stored path. The suffix narrows candidates,
    // then rowToRecord and the exact comparisons below handle casing and both separators.
    query = query.where((eb) =>
      eb.or([
        eb("id", "=", record.id),
        eb("path", "=", record.path),
        eb.and([
          eb("repo_fingerprint", "=", record.repoFingerprint),
          eb("path", "like", `%${record.name}`),
        ]),
        ...(record.ownerId === undefined ? [] : [eb("owner_id", "=", record.ownerId)]),
      ]),
    );
  }
  if (!options.unordered) {
    query = query.orderBy("created_at", "desc").orderBy("id", "asc");
  }
  return executeSqliteQuerySync(db, query).rows.map(rowToRecord);
}

function listLiveRegistryWorktreeIdsInDatabase(db: EngineConnection): string[] {
  const query = getNodeSqliteKysely<Pick<OpenClawStateKyselyDatabase, "worktrees">>(db)
    .selectFrom("worktrees")
    .select("id")
    .where("removed_at", "is", null);
  return executeSqliteQuerySync(db, query).rows.map((row) => row.id);
}

function listExistingLiveWorktreePathsInDatabase(db: EngineConnection): string[] {
  if (!tableExists(db, "worktrees")) {
    return [];
  }
  const query = getNodeSqliteKysely<Pick<OpenClawStateKyselyDatabase, "worktrees">>(db)
    .selectFrom("worktrees")
    .select("path")
    .where("removed_at", "is", null)
    .orderBy("path");
  return executeSqliteQuerySync(db, query).rows.map((row) => row.path);
}

function isProvisionedFileState(entry: unknown): entry is ProvisionedFileState {
  return (
    isRecord(entry) &&
    typeof entry.path === "string" &&
    (entry.mode === null ||
      (typeof entry.mode === "number" &&
        Number.isInteger(entry.mode) &&
        entry.mode >= 0 &&
        entry.mode <= 0o7777)) &&
    typeof entry.chunks === "number" &&
    Number.isInteger(entry.chunks) &&
    entry.chunks >= 0
  );
}

function parseProvisionedData(
  raw: string | null,
): Array<string | ProvisionedFileState> | undefined {
  const parsed = safeParseJson(raw ?? "");
  if (!Array.isArray(parsed)) {
    return undefined;
  }
  return parsed.every(
    (entry): entry is string | ProvisionedFileState =>
      typeof entry === "string" || isProvisionedFileState(entry),
  )
    ? parsed
    : undefined;
}

function readProvisionedData(db: EngineConnection, id: string) {
  const query = getNodeSqliteKysely<Pick<OpenClawStateKyselyDatabase, "worktrees">>(db)
    .selectFrom("worktrees")
    .select("provisioned_paths_json")
    .where("id", "=", id);
  const row = executeSqliteQuerySync(db, query).rows[0];
  return parseProvisionedData(row?.provisioned_paths_json ?? null);
}

function getRegistryWorktreeProvisionedPathsInDatabase(
  db: EngineConnection,
  id: string,
): string[] | undefined {
  return readProvisionedData(db, id)?.map((entry) =>
    typeof entry === "string" ? entry : entry.path,
  );
}

function getRegistryWorktreeProvisionedStateInDatabase(
  db: EngineConnection,
  id: string,
): ProvisionedFileState[] | undefined {
  const data = readProvisionedData(db, id);
  return data?.every((entry): entry is ProvisionedFileState => typeof entry !== "string")
    ? data
    : undefined;
}

function getRegistryWorktreeProvisionedChunkInDatabase(
  db: EngineConnection,
  params: { worktreeId: string; path: string; chunkIndex: number },
): Uint8Array | undefined {
  const query = getNodeSqliteKysely<
    Pick<OpenClawStateKyselyDatabase, "worktree_provisioned_file_chunks">
  >(db)
    .selectFrom("worktree_provisioned_file_chunks")
    .select("data")
    .where("worktree_id", "=", params.worktreeId)
    .where("path", "=", params.path)
    .where("chunk_index", "=", params.chunkIndex);
  return executeSqliteQuerySync(db, query).rows[0]?.data;
}

export const worktreeReadOperations = {
  "worktrees.findLiveByOwner": (
    { ownerKind, ownerId }: { ownerKind: ManagedWorktreeOwnerKind; ownerId: string },
    db,
  ) => ({
    type: "worktrees.findLiveByOwner" as const,
    value: findLiveRegistryWorktreeByOwnerInDatabase(db, ownerKind, ownerId),
  }),
  "worktrees.get": ({ id }: { id: string }, db) => ({
    type: "worktrees.get" as const,
    value: getRegistryWorktreeInDatabase(db, id),
  }),
  "worktrees.sessionBinding": (
    { boundId, ownerId }: { boundId?: string; ownerId: string },
    db,
  ) => ({
    type: "worktrees.sessionBinding" as const,
    value: runSqliteReadSnapshotSync(db, () => {
      const bound = boundId ? getRegistryWorktreeInDatabase(db, boundId) : undefined;
      return bound && bound.removedAt === undefined
        ? bound
        : findLiveRegistryWorktreeByOwnerInDatabase(db, "session", ownerId);
    }),
  }),
  "worktrees.findLiveByPath": ({ path }: { path: string }, db) => ({
    type: "worktrees.findLiveByPath" as const,
    value: findLiveRegistryWorktreeByPathInDatabase(db, path),
  }),
  "worktrees.list": (input: WorktreeRegistryListOptions, db) => ({
    type: "worktrees.list" as const,
    value: listRegistryWorktreesInDatabase(db, input),
  }),
  "worktrees.liveIds": (_input: undefined, db) => ({
    type: "worktrees.liveIds" as const,
    value: listLiveRegistryWorktreeIdsInDatabase(db),
  }),
  "worktrees.livePaths": (_input: undefined, db) => ({
    type: "worktrees.livePaths" as const,
    value: listExistingLiveWorktreePathsInDatabase(db),
  }),
  "worktrees.provisionedPaths": ({ id }: { id: string }, db) => ({
    type: "worktrees.provisionedPaths" as const,
    value: getRegistryWorktreeProvisionedPathsInDatabase(db, id),
  }),
  "worktrees.provisionedState": ({ id }: { id: string }, db) => ({
    type: "worktrees.provisionedState" as const,
    value: getRegistryWorktreeProvisionedStateInDatabase(db, id),
  }),
  "worktrees.provisionedChunk": (
    input: Parameters<typeof getRegistryWorktreeProvisionedChunkInDatabase>[1],
    db,
  ) => ({
    type: "worktrees.provisionedChunk" as const,
    value: getRegistryWorktreeProvisionedChunkInDatabase(db, input),
  }),
} satisfies WorkerOperationHandlers<EngineConnection>;
