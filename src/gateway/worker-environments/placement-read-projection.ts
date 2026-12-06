import type { Selectable } from "kysely";
import { jsonArrayFrom } from "../../infra/database-engine/json-values.js";
import {
  getPostgresPhysicalFacts,
  type PostgresPhysicalFacts,
} from "../../infra/database-engine/physical-facts.js";
import {
  executeSqliteQuerySync,
  getNodeSqliteKysely,
  sqliteStringSet,
} from "../../infra/kysely-sync.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import {
  getAdmittedSqliteSchemaFacts,
  type SqliteSchemaFacts,
} from "../../infra/sqlite-schema-facts.js";
import { runSqliteReadSnapshotSync } from "../../infra/sqlite-transaction.js";
import { readTableColumns, tableExists } from "../../state/openclaw-state-db-schema-helpers.js";
import type { DB as StateDatabase } from "../../state/openclaw-state-db.generated.js";
import { workerInferenceMetadata } from "./inference-placement.js";
import type { WorkerPlacementMoveIntent } from "./placement-move-intent.types.js";
import { workerPlacementMoveFromRow } from "./placement-move-row-codec.js";
import type {
  WorkerEnvironmentPlacementFacts,
  WorkerPlacementConflictBinding,
  WorkerPlacementRecoveryCandidate,
  WorkerSessionPlacementProjection,
  WorkerSessionPlacementReadResult,
} from "./placement-read-projection.types.js";
import type { WorkerSessionPlacementRecord } from "./placement-record.js";
import {
  fromRow,
  revivePlacementProjectionInteger,
  selectWorkerPlacementRows,
} from "./placement-row-codec.js";
import { parseWorkerSessionPlacementState } from "./placement-state.js";
import { isCurrentJournalOwner } from "./placement-workspace-journal.js";
import {
  isWorkerWorkspaceResultReconciling,
  matchesWorkspaceResultClaim,
  pendingResultFromRow,
} from "./placement-workspace-result-owner.js";
import type { WorkerWorkspacePendingResult } from "./placement-workspace-result.types.js";
import { decodeWorkerEnvironmentRow } from "./store-row-codec.js";

export function readWorkerPlacementEnvironmentOwnerInDatabase(
  db: EngineConnection,
  environmentId: string,
): WorkerSessionPlacementRecord | undefined {
  const rows = executeSqliteQuerySync(
    db,
    getNodeSqliteKysely<StateDatabase>(db)
      .selectFrom("worker_session_placements")
      .selectAll()
      .where("environment_id", "=", environmentId)
      .limit(2),
  ).rows;
  if (rows.length > 1) {
    throw new Error(`Worker environment ${environmentId} has multiple placement owners`);
  }
  return rows[0] ? fromRow(rows[0]) : undefined;
}

type ProjectionSchema = {
  repositoryWorkspace: boolean;
  moves?: { machineClass: boolean; os: boolean; abandonSource: boolean };
};

const projectionSchemas = new WeakMap<
  SqliteSchemaFacts | PostgresPhysicalFacts,
  ProjectionSchema
>();
const PROJECTION_BATCH_SIZE = 250;

function readProjectionSchema(db: EngineConnection): ProjectionSchema {
  const schema = getPostgresPhysicalFacts(db) ?? getAdmittedSqliteSchemaFacts(db);
  if (!schema) {
    throw new Error("Worker placement projection requires admitted schema facts");
  }
  let projectionSchema = projectionSchemas.get(schema);
  if (!projectionSchema) {
    const pendingColumns = readTableColumns(db, "worker_workspace_pending_results");
    const moveColumns = tableExists(db, "worker_session_placement_moves")
      ? readTableColumns(db, "worker_session_placement_moves")
      : undefined;
    projectionSchema = {
      repositoryWorkspace: pendingColumns.has("repository_workspace_id"),
      ...(moveColumns
        ? {
            moves: {
              machineClass: moveColumns.has("target_machine_class"),
              os: moveColumns.has("target_os"),
              abandonSource: moveColumns.has("abandon_source"),
            },
          }
        : {}),
    };
    projectionSchemas.set(schema, projectionSchema);
  }
  return projectionSchema;
}

function moveRows(db: EngineConnection, sessionIds: readonly string[], schema: ProjectionSchema) {
  return getNodeSqliteKysely<StateDatabase>(db)
    .selectFrom("worker_session_placement_moves")
    .select([
      "operation_id",
      "session_id",
      "source_generation",
      "source_environment_id",
      "source_owner_epoch",
      "target_kind",
      "target_id",
      "last_error",
      "created_at_ms",
      "updated_at_ms",
    ])
    .select((eb) => [
      (schema.moves?.machineClass ? eb.ref("target_machine_class") : eb.val(null)).as(
        "target_machine_class",
      ),
      (schema.moves?.os ? eb.ref("target_os") : eb.val(null)).as("target_os"),
      (schema.moves?.abandonSource ? eb.ref("abandon_source") : eb.val(null)).as("abandon_source"),
    ])
    .where("session_id", "in", sqliteStringSet(sessionIds))
    .$assertType<Selectable<StateDatabase["worker_session_placement_moves"]>>();
}

function readProjectionRows(
  db: EngineConnection,
  sessionIds: readonly string[],
  schema: ProjectionSchema,
) {
  const query = getNodeSqliteKysely<StateDatabase>(db);
  const ids = sqliteStringSet(sessionIds);
  const placements = selectWorkerPlacementRows(db, sessionIds);
  const pendingResults = query
    .selectFrom("worker_workspace_pending_results")
    .select([
      "session_id",
      "environment_id",
      "owner_epoch",
      "placement_generation",
      "claim_id",
      "run_id",
      "gateway_instance_id",
      "recovery_requested_at_ms",
      "workspace_accepted_at_ms",
      "staged_result_ref",
      "repository_disk_authority_json",
      "created_at_ms",
    ])
    .select((eb) =>
      (schema.repositoryWorkspace ? eb.ref("repository_workspace_id") : eb.val(null)).as(
        "repository_workspace_id",
      ),
    )
    .where("session_id", "in", ids)
    .$assertType<StateDatabase["worker_workspace_pending_results"]>();
  const journals = query
    .selectFrom("worker_workspace_reconciliations")
    .select(["session_id", "environment_id", "owner_epoch", "placement_generation"])
    .where("session_id", "in", ids);
  const moves = moveRows(db, sessionIds, schema);
  const environments = query
    .selectFrom("worker_environments")
    .select([
      "environment_id",
      "provider_id",
      "profile_id",
      "profile_snapshot_json",
      "preparation_consumed_at_ms",
      "preparation_demand_at_ms",
      "preparation_expires_at_ms",
      "preparation_key",
      "preparation_purpose",
      "provision_operation_id",
      "prepared_repository_checkpoint_ref",
      "provision_source_json",
      "resource_receipt_json",
      "node_setup_id",
      "node_device_id",
      "shared_host",
      "lease_id",
      "retention_json",
      "ssh_host",
      "ssh_port",
      "ssh_user",
      "ssh_host_key",
      "ssh_key_ref_json",
      "desktop_json",
      "bootstrap_bundle_hash",
      "bootstrap_openclaw_version",
      "bootstrap_protocol_features_json",
      "bootstrap_install_kind",
      "owner_epoch",
      "teardown_terminal_state",
      "state",
      "attached_session_ids_json",
      "created_at_ms",
      "updated_at_ms",
      "state_changed_at_ms",
      "last_activated_at_ms",
      "idle_since_at_ms",
      "destroy_requested_at_ms",
      "last_error",
    ])
    .where(
      "environment_id",
      "in",
      query
        .selectFrom("worker_session_placements")
        .select("environment_id")
        .where("session_id", "in", ids)
        .where("environment_id", "is not", null),
    )
    .$assertType<Selectable<StateDatabase["worker_environments"]>>();
  // Each recovery table contributes independently, including local and terminal placements.
  // The native sync executor returns JSON text without Kysely's result plugins.
  return executeSqliteQuerySync(
    db,
    query.selectNoFrom((eb) => [
      jsonArrayFrom(db, placements, []).$castTo<string>().as("placements"),
      jsonArrayFrom(db, pendingResults, []).$castTo<string>().as("pendingResults"),
      jsonArrayFrom(db, journals, []).$castTo<string>().as("journals"),
      schema.moves
        ? jsonArrayFrom(db, moves, []).$castTo<string>().as("moves")
        : eb.val("[]").as("moves"),
      jsonArrayFrom(db, environments, []).$castTo<string>().as("environments"),
    ]),
  ).rows[0]!;
}

export function readWorkerSessionPlacementProjectionInDatabase(
  db: EngineConnection,
  sessionIds: readonly string[],
  conflictBindings: readonly WorkerPlacementConflictBinding[],
): WorkerSessionPlacementReadResult {
  const read = () => {
    const schema = readProjectionSchema(db);
    const placements = new Map<string, WorkerSessionPlacementRecord>();
    const moves = new Map<string, WorkerPlacementMoveIntent>();
    const pendingResults = new Map<string, WorkerWorkspacePendingResult>();
    const reconcilingSessionIds = new Set<string>();
    const workspaceRecoveryPendingSessionIds = new Set<string>();
    const workspaceJournalOwnerSessionIds = new Set<string>();
    const environments = new Map<string, WorkerEnvironmentPlacementFacts>();
    for (let offset = 0; offset < sessionIds.length; offset += PROJECTION_BATCH_SIZE) {
      const rows = readProjectionRows(
        db,
        sessionIds.slice(offset, offset + PROJECTION_BATCH_SIZE),
        schema,
      );
      // SAFETY: jsonArrayFrom serializes the $assertType-checked placement selection; fromRow validates its domain shape.
      for (const row of JSON.parse(rows.placements, revivePlacementProjectionInteger) as Selectable<
        StateDatabase["worker_session_placements"]
      >[]) {
        const placement = fromRow(row);
        placements.set(placement.sessionId, placement);
      }
      // SAFETY: jsonArrayFrom serializes the typed pending-result selection, including its nullable additive column.
      for (const row of JSON.parse(rows.pendingResults, revivePlacementProjectionInteger) as Array<
        StateDatabase["worker_workspace_pending_results"]
      >) {
        const pending = pendingResultFromRow(row);
        pendingResults.set(pending.sessionId, pending);
        workspaceRecoveryPendingSessionIds.add(pending.sessionId);
        if (isWorkerWorkspaceResultReconciling(placements.get(pending.sessionId), pending)) {
          reconcilingSessionIds.add(pending.sessionId);
        }
      }
      // SAFETY: jsonArrayFrom emits only the four explicitly selected journal owner columns.
      for (const row of JSON.parse(rows.journals, revivePlacementProjectionInteger) as Pick<
        StateDatabase["worker_workspace_reconciliations"],
        "session_id" | "environment_id" | "owner_epoch" | "placement_generation"
      >[]) {
        workspaceRecoveryPendingSessionIds.add(row.session_id);
        if (
          isCurrentJournalOwner(
            db,
            placements.get(row.session_id),
            {
              sessionId: row.session_id,
              environmentId: row.environment_id,
              ownerEpoch: row.owner_epoch,
              placementGeneration: row.placement_generation,
            },
            pendingResults,
          )
        ) {
          workspaceJournalOwnerSessionIds.add(row.session_id);
        }
      }
      // SAFETY: jsonArrayFrom serializes the $assertType-checked move selection (or []); workerPlacementMoveFromRow validates it.
      for (const row of JSON.parse(rows.moves, revivePlacementProjectionInteger) as Selectable<
        StateDatabase["worker_session_placement_moves"]
      >[]) {
        const move = workerPlacementMoveFromRow(row);
        moves.set(move.sessionId, move);
      }
      for (const row of JSON.parse(
        rows.environments,
        revivePlacementProjectionInteger,
        // SAFETY: jsonArrayFrom serializes the $assertType-checked environment selection; decodeWorkerEnvironmentRow validates it.
      ) as Selectable<StateDatabase["worker_environments"]>[]) {
        const record = decodeWorkerEnvironmentRow(row, []);
        environments.set(record.environmentId, {
          environmentId: record.environmentId,
          providerId: record.providerId,
          profileId: record.profileId,
          profileSnapshot: record.profileSnapshot,
          ...workerInferenceMetadata(record),
          state: record.state,
          leaseId: record.leaseId,
          ownerEpoch: record.ownerEpoch,
          nodeDeviceId: record.nodeDeviceId,
          attachedSessionIds: record.attachedSessionIds,
        });
      }
    }
    const projection: WorkerSessionPlacementProjection = {
      placements,
      moves,
      pendingResults,
      workspaceJournalOwnerSessionIds,
      workspaceResultReconcilingSessionIds: reconcilingSessionIds,
      workspaceRecoveryPendingSessionIds,
      environments,
    };
    const conflictSessionIds = new Set<string>();
    for (const binding of conflictBindings) {
      const record = placements.get(binding.placement.sessionId);
      const pending = pendingResults.get(binding.placement.sessionId);
      // Host-only conflict payloads belong to the captured placement or its retained result claim.
      if (
        record &&
        record.environmentId === binding.placement.environmentId &&
        record.activeOwnerEpoch === binding.placement.activeOwnerEpoch &&
        (record.generation === binding.placement.generation ||
          (pending && matchesWorkspaceResultClaim(record, pending, binding.claim)))
      ) {
        conflictSessionIds.add(record.sessionId);
      }
    }
    return { projection, conflictSessionIds };
  };
  // One SELECT has its own snapshot; multiple batches must retain the same read transaction.
  return sessionIds.length <= PROJECTION_BATCH_SIZE ? read() : runSqliteReadSnapshotSync(db, read);
}

export function readWorkerPlacementRecoveryCandidatesInDatabase(
  db: EngineConnection,
): WorkerPlacementRecoveryCandidate[] {
  return runSqliteReadSnapshotSync(db, () => {
    const query = getNodeSqliteKysely<StateDatabase>(db);
    const placements = new Map(
      executeSqliteQuerySync(
        db,
        query
          .selectFrom("worker_session_placements")
          .select(["session_id", "environment_id", "state"])
          .orderBy("updated_at_ms")
          .orderBy("session_id"),
      ).rows.map((row) => [
        row.session_id,
        {
          sessionId: row.session_id,
          environmentId: row.environment_id,
          state: parseWorkerSessionPlacementState(row.state),
        },
      ]),
    );
    const candidates = new Map<string, WorkerPlacementRecoveryCandidate>(
      [...placements].filter(
        ([, placement]) => placement.state !== "local" && placement.state !== "reclaimed",
      ),
    );
    const add = (sessionId: string): WorkerPlacementRecoveryCandidate => {
      const candidate: WorkerPlacementRecoveryCandidate = candidates.get(sessionId) ??
        placements.get(sessionId) ?? { sessionId, environmentId: null };
      candidate.workspaceRecoveryPending = true;
      candidates.set(sessionId, candidate);
      return candidate;
    };
    if (tableExists(db, "worker_session_placement_moves")) {
      for (const row of executeSqliteQuerySync(
        db,
        query
          .selectFrom("worker_session_placement_moves")
          .select(["session_id", "source_environment_id"])
          .orderBy("created_at_ms")
          .orderBy("session_id"),
      ).rows) {
        add(row.session_id).moveSourceEnvironmentId = row.source_environment_id;
      }
    }
    for (const table of [
      "worker_workspace_pending_results",
      "worker_workspace_reconciliations",
    ] as const) {
      for (const row of executeSqliteQuerySync(
        db,
        query.selectFrom(table).select("session_id").orderBy("session_id"),
      ).rows) {
        add(row.session_id);
      }
    }
    return [...candidates.values()];
  });
}

export const workerPlacementReadOperations = {
  "workers.placementRecoveryCandidates": (_input: undefined, db: EngineConnection) => ({
    type: "workers.placementRecoveryCandidates" as const,
    candidates: readWorkerPlacementRecoveryCandidatesInDatabase(db),
  }),
};
