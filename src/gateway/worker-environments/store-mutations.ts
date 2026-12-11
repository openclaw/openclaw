import type { Insertable, Updateable } from "kysely";
import { executeSqliteQueryTakeFirstSync } from "../../infra/kysely-sync.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import type {
  WorkerEnvironmentCredentials,
  WorkerEnvironmentSshFallbackPorts,
  WorkerEnvironments,
} from "../../state/openclaw-state-db.generated.js";
import type { WorkerEnvironmentRecord } from "./environment-record.js";
import type { WorkerEnvironmentState } from "./state.js";
import {
  getRequiredWorkerEnvironment,
  json,
  readWorkerEnvironmentRows,
  queryWorkerEnvironmentStore,
} from "./store-row-codec.js";
import {
  assertCredentialSessionBinding,
  normalizeCredentialHash,
  normalizeExpiry,
  normalizeRpcSetVersion,
  normalizeSessionId,
} from "./store-validation.js";
import type { CredentialInput } from "./store-write-types.js";
import { executeWorkerEnvironmentWrite } from "./store-write.js";
type RowUpdate = Updateable<WorkerEnvironments>;
type SshFallbackPortInsert = Insertable<WorkerEnvironmentSshFallbackPorts>;
type CredentialInsert = Insertable<WorkerEnvironmentCredentials>;

export function nextGlobalOwnerEpoch(db: EngineConnection): number {
  // Transcript commit identity is (session, epoch, seq), so an ownership
  // generation may never be reused when a session moves between environments.
  const latestEnvironment = executeSqliteQueryTakeFirstSync(
    db,
    queryWorkerEnvironmentStore(db)
      .selectFrom("worker_environments")
      .select(({ fn }) => fn.max<number>("owner_epoch").as("owner_epoch")),
  );
  const latestTranscriptCommit = executeSqliteQueryTakeFirstSync(
    db,
    queryWorkerEnvironmentStore(db)
      .selectFrom("worker_transcript_commit_heads")
      .select(({ fn }) => fn.max<number>("run_epoch").as("run_epoch")),
  );
  const next =
    Math.max(latestEnvironment?.owner_epoch ?? 0, latestTranscriptCommit?.run_epoch ?? 0) + 1;
  if (!Number.isSafeInteger(next)) {
    throw new Error("Worker environment owner epoch is exhausted");
  }
  return next;
}
export function updateRow(
  db: EngineConnection,
  id: string,
  state: WorkerEnvironmentState,
  values: RowUpdate,
) {
  const result = executeWorkerEnvironmentWrite(
    db,
    queryWorkerEnvironmentStore(db)
      .updateTable("worker_environments")
      .set(values)
      .where("environment_id", "=", id)
      .where("state", "=", state),
  );
  if (result.numAffectedRows !== 1n) {
    throw new Error(`Worker environment ${id} changed during update`);
  }
}
export function updateWorkerEnvironmentRecord(
  db: EngineConnection,
  id: string,
  state: WorkerEnvironmentState,
  values: RowUpdate,
) {
  updateRow(db, id, state, values);
  return getRequiredWorkerEnvironment(db, id);
}
export function replaceSshFallbackPorts(
  db: EngineConnection,
  environmentId: string,
  ports: readonly number[],
): void {
  executeWorkerEnvironmentWrite(
    db,
    queryWorkerEnvironmentStore(db)
      .deleteFrom("worker_environment_ssh_fallback_ports")
      .where("environment_id", "=", environmentId),
  );
  if (ports.length === 0) {
    return;
  }
  const rows: SshFallbackPortInsert[] = ports.map((port, position) => ({
    environment_id: environmentId,
    position,
    port,
  }));
  executeWorkerEnvironmentWrite(
    db,
    queryWorkerEnvironmentStore(db)
      .insertInto("worker_environment_ssh_fallback_ports")
      .values(rows),
  );
}
export function revokeCredential(db: EngineConnection, environmentId: string): void {
  executeWorkerEnvironmentWrite(
    db,
    queryWorkerEnvironmentStore(db)
      .deleteFrom("worker_environment_credentials")
      .where("environment_id", "=", environmentId),
  );
}
export function upsertCredential(db: EngineConnection, credential: CredentialInsert): void {
  const { environment_id: environmentId, ...values } = credential;
  executeWorkerEnvironmentWrite(
    db,
    queryWorkerEnvironmentStore(db)
      .insertInto("worker_environment_credentials")
      .values({ environment_id: environmentId, ...values })
      .onConflict((conflict) => conflict.column("environment_id").doUpdateSet(values)),
  );
}
export function credentialInsert(params: {
  input: CredentialInput;
  environmentId: string;
  bundleHash: string;
  attachedSessionIds: readonly string[];
  ownerEpoch: number;
  nowMs: number;
}): CredentialInsert {
  const sessionId = normalizeSessionId(params.input.sessionId);
  assertCredentialSessionBinding(params.attachedSessionIds, sessionId);
  const expiresAtMs = normalizeExpiry(params.input.expiresAtMs);
  if (expiresAtMs <= params.nowMs) {
    throw new Error("Worker credential expiry must be in the future");
  }
  return {
    environment_id: params.environmentId,
    credential_hash: normalizeCredentialHash(params.input.credentialHash),
    bundle_hash: params.bundleHash,
    session_id: sessionId,
    rpc_set_version: normalizeRpcSetVersion(params.input.rpcSetVersion),
    owner_epoch: params.ownerEpoch,
    expires_at_ms: expiresAtMs,
    delivered_at_ms: null,
  };
}
function compareAttachmentAuthority(
  left: WorkerEnvironmentRecord,
  right: WorkerEnvironmentRecord,
): number {
  if (left.ownerEpoch !== right.ownerEpoch) {
    return left.ownerEpoch > right.ownerEpoch ? -1 : 1;
  }
  if (left.stateChangedAtMs !== right.stateChangedAtMs) {
    return left.stateChangedAtMs > right.stateChangedAtMs ? -1 : 1;
  }
  if (left.environmentId === right.environmentId) {
    return 0;
  }
  return left.environmentId < right.environmentId ? -1 : 1;
}

export function reconcileAttachedSessionOwners(db: EngineConnection, nowMs: number): string[] {
  const inventory = readWorkerEnvironmentRows(db);
  // Startup must retain every existing owner if one row cannot be inspected.
  if (inventory.some((row) => row.kind === "unreadable")) {
    return [];
  }
  const ownersBySession = new Map<string, WorkerEnvironmentRecord[]>();
  const changed: string[] = [];
  for (const row of inventory) {
    if (row.kind !== "readable") {
      continue;
    }
    const record = row.record;
    // Closing attachments retain physical cleanup scope, not live ownership.
    if (record.state !== "attached" || record.destroyRequestedAtMs !== null) {
      continue;
    }
    const sessionId = record.attachedSessionIds[0];
    if (!sessionId) {
      continue;
    }
    const owners = ownersBySession.get(sessionId) ?? [];
    owners.push(record);
    ownersBySession.set(sessionId, owners);
  }
  for (const owners of ownersBySession.values()) {
    if (owners.length < 2) {
      continue;
    }
    const [, ...duplicates] = owners.toSorted(compareAttachmentAuthority);
    for (const duplicate of duplicates) {
      // Fence legacy duplicate live owners before startup snapshots them.
      updateRow(db, duplicate.environmentId, "attached", {
        owner_epoch: nextGlobalOwnerEpoch(db),
        state: "idle",
        attached_session_ids_json: json([]),
        updated_at_ms: nowMs,
        state_changed_at_ms: nowMs,
        idle_since_at_ms: nowMs,
      });
      revokeCredential(db, duplicate.environmentId);
      changed.push(duplicate.environmentId);
    }
  }
  return changed;
}
