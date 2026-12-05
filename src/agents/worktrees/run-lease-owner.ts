import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import {
  executeSqliteQuerySync,
  getNodeSqliteKysely,
  sqliteStringSet,
} from "../../infra/kysely-sync.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import { isLockOwnerDefinitelyStale } from "../../infra/stale-lock-file.js";
import type { DB } from "../../state/openclaw-state-db.generated.js";
import type { WorkerOperationHandlers } from "../../state/worker-operation-registry.js";
import { WorktreeRemovalContentionError } from "./errors.js";
import { worktreeRegistryPublication } from "./registry-publication.js";

type WorktreeLeaseDatabase = Pick<DB, "worktrees" | "state_leases">;
export const WORKTREE_REMOVING_LEASE_KEY = "__removing__";

function parseLeaseOwnerPayload(payloadJson: string | null): {
  pid?: number;
  starttime?: number;
  exclusive?: true;
} {
  const parsed = safeParseJsonRecord(payloadJson ?? "");
  if (!parsed) {
    return {};
  }
  return {
    pid: typeof parsed.pid === "number" ? parsed.pid : undefined,
    starttime: typeof parsed.starttime === "number" ? parsed.starttime : undefined,
    ...(parsed.exclusive === true ? { exclusive: true } : {}),
  };
}

type ScopeLeaseState = {
  livePids: number[];
  liveCount: number;
  exclusive: boolean;
  removingToken?: string;
};

export function collectLiveRunLeases(
  db: EngineConnection,
  k: ReturnType<typeof getNodeSqliteKysely<WorktreeLeaseDatabase>>,
  scope: string,
  reapStale = true,
): ScopeLeaseState {
  const rows = executeSqliteQuerySync(
    db,
    k
      .selectFrom("state_leases")
      .select(["lease_key", "owner", "payload_json"])
      .where("scope", "=", scope),
  ).rows;
  const { staleKeys, ...live } = inspectRunLeases(rows);
  if (reapStale && staleKeys.length > 0) {
    const removed = executeSqliteQuerySync(
      db,
      k
        .deleteFrom("state_leases")
        .where("scope", "=", scope)
        .where("lease_key", "in", staleKeys)
        .returning(["scope", "lease_key"]),
    ).rows;
    worktreeRegistryPublication.deleted(db, removed);
  }
  return live;
}

function inspectRunLeases(
  rows: readonly { lease_key: string; owner: string; payload_json: string | null }[],
) {
  const livePids: number[] = [];
  const staleKeys: string[] = [];
  let removingToken: string | undefined;
  let liveCount = 0;
  let exclusive = false;
  for (const row of rows) {
    const payload = parseLeaseOwnerPayload(row.payload_json);
    const stale = isLockOwnerDefinitelyStale({ payload });
    if (stale) {
      staleKeys.push(row.lease_key);
      continue;
    }
    if (row.lease_key === WORKTREE_REMOVING_LEASE_KEY) {
      // A removal marker whose remover process died before finalize must self-heal,
      // otherwise a still-live worktree stays permanently unadmittable. A live marker
      // carries the owning claim token so a competing remover is rejected.
      removingToken = row.owner;
      continue;
    }
    if (payload.pid !== undefined) {
      livePids.push(payload.pid);
    }
    liveCount += 1;
    exclusive ||= payload.exclusive === true;
  }
  return {
    staleKeys,
    livePids,
    liveCount,
    exclusive,
    ...(removingToken !== undefined ? { removingToken } : {}),
  };
}

export function readWorktreeRemovalClaim(db: EngineConnection, worktreeId: string) {
  return executeSqliteQuerySync(
    db,
    getNodeSqliteKysely<WorktreeLeaseDatabase>(db)
      .selectFrom("state_leases")
      .select(["owner", "payload_json"])
      .where("scope", "=", worktreeRunLeaseScope(worktreeId))
      .where("lease_key", "=", WORKTREE_REMOVING_LEASE_KEY),
  ).rows[0];
}

export function readLiveWorktreeRemovalToken(db: EngineConnection, worktreeId: string) {
  const claim = readWorktreeRemovalClaim(db, worktreeId);
  return claim &&
    !isLockOwnerDefinitelyStale({ payload: parseLeaseOwnerPayload(claim.payload_json) })
    ? claim.owner
    : undefined;
}

export function prepareWorktreeRemovalClaimsCheck(worktreeIds: readonly string[], token: string) {
  const ids = [...new Set(worktreeIds)];
  if (ids.length === 0) {
    return undefined;
  }
  const scopes = sqliteStringSet(ids.map(worktreeRunLeaseScope));
  return (db: EngineConnection) => {
    const held = executeSqliteQuerySync(
      db,
      getNodeSqliteKysely<WorktreeLeaseDatabase>(db)
        .selectFrom("state_leases")
        .select((eb) => eb.fn.countAll<number>().as("held"))
        .where("scope", "in", scopes)
        .where("lease_key", "=", WORKTREE_REMOVING_LEASE_KEY)
        .where("owner", "=", token),
    ).rows[0]?.held;
    if (held !== ids.length) {
      throw new WorktreeRemovalContentionError(
        "busy",
        "Worktree removal claim changed; checkout preserved",
      );
    }
  };
}

const WORKTREE_RUN_LEASE_SCOPE_PREFIX = "worktree-run:";

export function readWorktreeRunLeaseStateInDatabase(db: EngineConnection) {
  const k = getNodeSqliteKysely<WorktreeLeaseDatabase>(db);
  const rows = executeSqliteQuerySync(
    db,
    k
      .selectFrom("state_leases")
      .select(["scope", "lease_key", "owner", "payload_json"])
      .where("scope", "like", `${WORKTREE_RUN_LEASE_SCOPE_PREFIX}%`),
  ).rows;
  const liveScopes = new Set<string>();
  const staleScopes = new Set<string>();
  for (const row of rows) {
    const state = inspectRunLeases([row]);
    if (state.livePids.length > 0) {
      liveScopes.add(row.scope);
    }
    if (state.staleKeys.length > 0) {
      staleScopes.add(row.scope);
    }
  }
  return { liveScopes: [...liveScopes], staleScopes: [...staleScopes] };
}

export const worktreeRunLeaseReadOperations = {
  "worktrees.liveRunLeaseScopes": (_input: undefined, db) => ({
    type: "worktrees.liveRunLeaseScopes" as const,
    value: readWorktreeRunLeaseStateInDatabase(db).liveScopes,
  }),
} satisfies WorkerOperationHandlers<EngineConnection>;

export function reapWorktreeRunLeasesInDatabase(db: EngineConnection, scopes: string[]): void {
  const k = getNodeSqliteKysely<WorktreeLeaseDatabase>(db);
  for (const scope of scopes) {
    // Recheck current owners under the transaction; the sweep grants no delete authority.
    collectLiveRunLeases(db, k, scope);
  }
}

export function worktreeRunLeaseScope(worktreeId: string): string {
  return `${WORKTREE_RUN_LEASE_SCOPE_PREFIX}${worktreeId}`;
}

/** Removed exact snapshots retain exclusive lifecycle custody during destructive expiry. */
export function assertRegistryMutationCustody(
  db: EngineConnection,
  k: ReturnType<typeof getNodeSqliteKysely<WorktreeLeaseDatabase>>,
  id: string,
  token?: string,
) {
  const record = executeSqliteQuerySync(
    db,
    k.selectFrom("worktrees").select(["removed_at", "snapshot_ref"]).where("id", "=", id),
  ).rows[0];
  if (
    record?.removed_at == null ||
    !record.snapshot_ref?.startsWith("refs/openclaw/snapshots/exact-")
  ) {
    return;
  }
  const { removingToken } = collectLiveRunLeases(db, k, worktreeRunLeaseScope(id));
  if (removingToken !== undefined && removingToken !== token) {
    throw new WorktreeRemovalContentionError(
      "busy",
      "Exact-state snapshot expiration owns this lifecycle",
    );
  }
}
