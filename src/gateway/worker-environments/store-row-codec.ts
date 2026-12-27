import type { Selectable } from "kysely";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "../../infra/kysely-sync.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import { runSqliteReadSnapshotSync } from "../../infra/sqlite-transaction.js";
import type { WorkerSshEndpoint } from "../../plugins/capability-provider.types.js";
import { requireWorkerResourceReceipt } from "../../plugins/worker-resource-receipt.js";
import { requireWorkerEnvironmentRetention } from "../../plugins/worker-retention.js";
import { tableExists } from "../../state/openclaw-state-db-schema-helpers.js";
import type {
  DB as StateDatabase,
  WorkerEnvironmentCredentials,
  WorkerEnvironments,
} from "../../state/openclaw-state-db.generated.js";
import { decodeQueuedOperatorRecoverySource } from "../operator-run-recovery-source.codec.js";
import type { WorkerCredentialRecord } from "./credential.js";
import { normalizeWorkerDesktopEndpoint } from "./desktop-endpoint.js";
import type {
  WorkerEnvironmentBootstrapReceipt,
  WorkerEnvironmentRecord,
  WorkerEnvironmentTeardownTerminalState,
} from "./environment-record.js";
import type { GuestWorkerJob, GuestWorkerTicket } from "./guest-ticket.js";
import { readWorkerEnvironmentPreparation } from "./prepared-environment-store.js";
import { readWorkerEnvironmentSessionAttachments } from "./session-attachment-store.js";
import { parseWorkerEnvironmentState } from "./state.js";
import { unreadableWorkerEnvironmentMessage } from "./store-errors.js";
import {
  assertShape,
  assertWorkerProfileSnapshot,
  normalizeAttachedSessionIds,
  normalizeBootstrapReceipt,
  normalizeCredentialHash,
  normalizeWorkerSshEndpoint,
} from "./store-validation.js";
import type { WorkerEnvironmentFacts, WorkerEnvironmentRowResult } from "./store.types.js";
type WorkerDb = Pick<
  StateDatabase,
  | "device_pair_setup_completions"
  | "worker_environment_credentials"
  | "worker_environment_ssh_fallback_ports"
  | "worker_environments"
  | "worker_session_placement_moves"
  | "worker_session_placements"
  | "worker_transcript_commit_heads"
>;
type Row = Selectable<WorkerEnvironments>;
type RowWithFallbackPort = Row & { ssh_fallback_port: number | null };
type CredentialRow = Selectable<WorkerEnvironmentCredentials>;
function teardownTerminalStateFrom(
  value: string | null,
): WorkerEnvironmentTeardownTerminalState | null {
  if (value === null || value === "destroyed" || value === "failed") {
    return value;
  }
  throw new Error("Worker environment teardown terminal state is invalid");
}
function endpointFrom(row: Row, fallbackPorts: readonly number[]): WorkerSshEndpoint | null {
  const {
    ssh_host: host,
    ssh_port: port,
    ssh_user: user,
    ssh_host_key: hostKey,
    ssh_key_ref_json: encoded,
  } = row;
  if (host === null || port === null || user === null || hostKey === null || encoded === null) {
    return null;
  }
  return normalizeWorkerSshEndpoint({
    host,
    port,
    ...(fallbackPorts.length > 0 ? { fallbackPorts } : {}),
    user,
    hostKey,
    // SAFETY: normalizeWorkerSshEndpoint validates this value with isValidSecretRef.
    keyRef: JSON.parse(encoded) as WorkerSshEndpoint["keyRef"],
  });
}
function bootstrapReceiptFrom(row: Row): WorkerEnvironmentBootstrapReceipt | null {
  const {
    bootstrap_bundle_hash: bundleHash,
    bootstrap_openclaw_version: openclawVersion,
    bootstrap_protocol_features_json: encodedFeatures,
    bootstrap_install_kind: installKind,
  } = row;
  if (bundleHash === null && openclawVersion === null && encodedFeatures === null) {
    return null;
  }
  if (bundleHash === null || openclawVersion === null || encodedFeatures === null) {
    throw new Error("Worker environment bootstrap receipt is incomplete");
  }
  return normalizeBootstrapReceipt({
    bundleHash,
    openclawVersion,
    protocolFeatures: JSON.parse(encodedFeatures) as unknown,
    ...(installKind === null ? {} : { installKind }),
  });
}
export function decodeWorkerEnvironmentRow(
  row: Row,
  fallbackPorts: readonly number[],
): WorkerEnvironmentRecord {
  const profileSnapshot: unknown = JSON.parse(row.profile_snapshot_json);
  assertWorkerProfileSnapshot(profileSnapshot);
  const record = {
    environmentId: row.environment_id,
    providerId: row.provider_id,
    profileId: row.profile_id,
    profileSnapshot,
    preparation: readWorkerEnvironmentPreparation(row),
    provisionOperationId: row.provision_operation_id,
    ...(row.provision_source_json === null
      ? {}
      : {
          provisionSource: decodeQueuedOperatorRecoverySource(
            JSON.parse(row.provision_source_json),
          ),
        }),
    resourceReceipt:
      row.resource_receipt_json === null
        ? null
        : requireWorkerResourceReceipt(JSON.parse(row.resource_receipt_json)),
    retention:
      row.retention_json === null
        ? null
        : requireWorkerEnvironmentRetention(JSON.parse(row.retention_json)),
    nodeSetupId: row.node_setup_id,
    nodeDeviceId: row.node_device_id,
    sharedHost: row.shared_host === null ? null : row.shared_host === 1,
    leaseId: row.lease_id,
    sshEndpoint: endpointFrom(row, fallbackPorts),
    desktop:
      row.desktop_json === null
        ? null
        : normalizeWorkerDesktopEndpoint(JSON.parse(row.desktop_json)),
    bootstrapReceipt: bootstrapReceiptFrom(row),
    ownerEpoch: row.owner_epoch,
    teardownTerminalState: teardownTerminalStateFrom(row.teardown_terminal_state),
    state: parseWorkerEnvironmentState(row.state),
    attachedSessionIds: normalizeAttachedSessionIds(
      JSON.parse(row.attached_session_ids_json) as unknown,
    ),
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
    stateChangedAtMs: row.state_changed_at_ms,
    lastActivatedAtMs: row.last_activated_at_ms,
    idleSinceAtMs: row.idle_since_at_ms,
    destroyRequestedAtMs: row.destroy_requested_at_ms,
    lastError: row.last_error,
  };
  assertShape(record);
  // SAFETY: assertShape validates the state's lease, transport, and attachment invariants.
  return record as WorkerEnvironmentRecord;
}
function credentialFromRow(row: CredentialRow): WorkerCredentialRecord {
  return {
    environmentId: row.environment_id,
    credentialHash: normalizeCredentialHash(row.credential_hash),
    bundleHash: row.bundle_hash,
    sessionId: row.session_id,
    rpcSetVersion: row.rpc_set_version,
    ownerEpoch: row.owner_epoch,
    expiresAtMs: row.expires_at_ms,
    deliveredAtMs: row.delivered_at_ms,
  };
}
export function json(value: unknown): string {
  const encoded = JSON.stringify(value);
  if (encoded === undefined) {
    throw new Error("Worker environment value must be JSON serializable");
  }
  return encoded;
}
export const queryWorkerEnvironmentStore = (db: EngineConnection) =>
  getNodeSqliteKysely<WorkerDb>(db);
function environmentRows(db: EngineConnection) {
  return queryWorkerEnvironmentStore(db)
    .selectFrom("worker_environments")
    .leftJoin(
      "worker_environment_ssh_fallback_ports as ports",
      "ports.environment_id",
      "worker_environments.environment_id",
    )
    .selectAll("worker_environments")
    .select((eb) =>
      eb.cast<number | null>("ports.port", "double precision").as("ssh_fallback_port"),
    )
    .orderBy("worker_environments.created_at_ms")
    .orderBy("worker_environments.environment_id")
    .orderBy("ports.position");
}
function recordsFromRows(rows: readonly RowWithFallbackPort[]): WorkerEnvironmentRowResult[] {
  const groups = new Map<string, { row: Row; ports: number[] }>();
  for (const row of rows) {
    const group = groups.get(row.environment_id) ?? { row, ports: new Array<number>() };
    if (row.ssh_fallback_port !== null) {
      group.ports.push(row.ssh_fallback_port);
    }
    groups.set(row.environment_id, group);
  }
  return Array.from(groups.values(), ({ row, ports }) => {
    try {
      return { kind: "readable", record: decodeWorkerEnvironmentRow(row, ports) };
    } catch (error) {
      return {
        kind: "unreadable",
        environmentId: row.environment_id,
        reason:
          error instanceof SyntaxError
            ? "Saved environment JSON is malformed."
            : "Saved environment fields are invalid.",
      };
    }
  });
}
function requireReadableEnvironment(result: WorkerEnvironmentRowResult): WorkerEnvironmentRecord {
  if (result.kind === "unreadable") {
    throw new Error(unreadableWorkerEnvironmentMessage(result));
  }
  return result.record;
}
export function findWorkerEnvironment(db: EngineConnection, environmentId: string) {
  const rows = executeSqliteQuerySync(
    db,
    environmentRows(db).where("worker_environments.environment_id", "=", environmentId),
  ).rows;
  const result = recordsFromRows(rows)[0];
  return result && requireReadableEnvironment(result);
}
export function findCredential(db: EngineConnection, environmentId: string) {
  const row = executeSqliteQueryTakeFirstSync(
    db,
    queryWorkerEnvironmentStore(db)
      .selectFrom("worker_environment_credentials")
      .selectAll()
      .where("environment_id", "=", environmentId),
  );
  return row ? credentialFromRow(row) : undefined;
}
export function getRequiredWorkerEnvironment(db: EngineConnection, environmentId: string) {
  const record = findWorkerEnvironment(db, environmentId);
  if (!record) {
    throw new Error(`Unknown worker environment: ${environmentId}`);
  }
  return record;
}
export function readWorkerEnvironmentRows(db: EngineConnection, ids?: readonly string[]) {
  return recordsFromRows(
    ids?.length === 0
      ? []
      : executeSqliteQuerySync(
          db,
          ids
            ? environmentRows(db).where("worker_environments.environment_id", "in", ids)
            : environmentRows(db),
        ).rows,
  );
}
export function listRows(db: EngineConnection): WorkerEnvironmentRecord[] {
  return readWorkerEnvironmentRows(db).map(requireReadableEnvironment);
}

export function readWorkerEnvironmentFacts(
  db: EngineConnection,
  ids?: readonly string[],
): WorkerEnvironmentFacts {
  const results = readWorkerEnvironmentRows(db, ids);
  const environments = results.flatMap((row) => (row.kind === "readable" ? [row.record] : []));
  const unreadable = results.filter((row) => row.kind === "unreadable");
  const credentialQuery = queryWorkerEnvironmentStore(db)
    .selectFrom("worker_environment_credentials")
    .selectAll();
  const credentials =
    ids?.length === 0
      ? []
      : executeSqliteQuerySync(
          db,
          ids ? credentialQuery.where("environment_id", "in", ids) : credentialQuery,
        ).rows.map(credentialFromRow);
  const attachments = readWorkerEnvironmentSessionAttachments(db, ids);
  return {
    ids: ids
      ? [...ids]
      : results.map((row) =>
          row.kind === "readable" ? row.record.environmentId : row.environmentId,
        ),
    environments,
    ...(unreadable.length ? { unreadable } : {}),
    credentials,
    attachments,
  };
}

export type GuestTicketRow = {
  operation_id: string;
  principal_id: string;
  chat_digest: string;
  intent_digest: string;
  expires_at_ms: number;
  granted_at_ms: number | null;
  held_seconds: number;
  stop_requested: number;
  outcome: GuestWorkerTicket["outcome"];
  settled_at_ms: number | null;
  charged_seconds: number;
  receipt_id: string | null;
};

export function decodeGuestTicketRow(row: GuestTicketRow): GuestWorkerTicket {
  return {
    operationId: row.operation_id,
    principalId: row.principal_id,
    chatDigest: row.chat_digest,
    intentDigest: row.intent_digest,
    expiresAtMs: row.expires_at_ms,
    grantedAtMs: row.granted_at_ms,
    heldSeconds: row.held_seconds,
    stopRequested: row.stop_requested === 1,
    outcome: row.outcome,
    chargedSeconds: row.charged_seconds,
  };
}

function readOwnGuestTicket(db: EngineConnection, job: GuestWorkerJob) {
  const table = "worker_guest_tickets";
  if (!tableExists(db, table)) {
    return undefined;
  }
  const query = getNodeSqliteKysely<{ worker_guest_tickets: GuestTicketRow }>(db);
  const row = executeSqliteQueryTakeFirstSync(
    db,
    query
      .selectFrom(table)
      .selectAll()
      .where("operation_id", "=", job.operationId)
      .where("principal_id", "=", job.principalId)
      .where("chat_digest", "=", job.chatDigest)
      .where("intent_digest", "=", job.intentDigest),
  );
  return row ? decodeGuestTicketRow(row) : undefined;
}

export const workerEnvironmentReadOperations = {
  "workerEnvironments.guestTicketStatus": (input: GuestWorkerJob, db: EngineConnection) => ({
    type: "workerEnvironments.guestTicketStatus" as const,
    ticket: readOwnGuestTicket(db, input),
  }),
  "workerEnvironments.snapshot": (input: { ids?: readonly string[] }, db: EngineConnection) => ({
    type: "workerEnvironments.snapshot" as const,
    facts: runSqliteReadSnapshotSync(db, () => readWorkerEnvironmentFacts(db, input.ids)),
  }),
};
