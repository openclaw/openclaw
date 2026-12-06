import { Buffer } from "node:buffer";
import { isDeepStrictEqual } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { Selectable } from "kysely";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "../../infra/kysely-sync.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import type { DB, WorkerEnvironments } from "../../state/openclaw-state-db.generated.js";
import type {
  PreparedEnvironmentPlacementBinding,
  PreparedEnvironmentSelection,
  WorkerEnvironmentIntentInput,
  WorkerEnvironmentPreparation,
  WorkerEnvironmentPreparationIntent,
  WorkerEnvironmentRecord,
} from "./environment-record.js";
import type { WorkerSessionPlacementRecord } from "./placement-record.js";
import { find as findPlacement } from "./placement-row-codec.js";
import {
  readWorkerPreparation,
  workerPreparationSourceKey,
} from "./preparation-identity.schema.js";
import { parseWorkerEnvironmentState } from "./state.js";
import type { WorkerEnvironmentNativePatch } from "./store-projection.js";
import { executeWorkerEnvironmentWrite } from "./store-write.js";
import type { WorkerEnvironmentMutationInput } from "./store.types.js";

type PreparationRow = Pick<
  Selectable<WorkerEnvironments>,
  | "preparation_key"
  | "preparation_purpose"
  | "preparation_demand_at_ms"
  | "preparation_expires_at_ms"
  | "preparation_consumed_at_ms"
>;
const query = (db: EngineConnection) =>
  getNodeSqliteKysely<Pick<DB, "worker_environments" | "worker_session_placements">>(db);

export function readWorkerEnvironmentPreparation(
  row: PreparationRow,
): WorkerEnvironmentPreparation | null {
  const {
    preparation_key: key,
    preparation_purpose: storedPurpose,
    preparation_demand_at_ms: demandAtMs,
    preparation_expires_at_ms: expiresAtMs,
    preparation_consumed_at_ms: consumedAtMs,
  } = row;
  if (
    key === null &&
    storedPurpose === null &&
    demandAtMs === null &&
    expiresAtMs === null &&
    consumedAtMs === null
  ) {
    return null;
  }
  if (
    (storedPurpose !== null && storedPurpose !== "reserve" && storedPurpose !== "build") ||
    typeof key !== "string" ||
    !/^[a-f0-9]{64}$/u.test(key) ||
    demandAtMs === null ||
    !Number.isSafeInteger(demandAtMs) ||
    demandAtMs < 0 ||
    expiresAtMs === null ||
    !Number.isSafeInteger(expiresAtMs) ||
    expiresAtMs <= demandAtMs ||
    (consumedAtMs !== null &&
      (!Number.isSafeInteger(consumedAtMs) ||
        consumedAtMs < demandAtMs ||
        consumedAtMs >= expiresAtMs))
  ) {
    throw new Error("Worker environment preparation metadata is invalid");
  }
  return { purpose: storedPurpose ?? "reserve", key, demandAtMs, expiresAtMs, consumedAtMs };
}

export function workerEnvironmentPreparationColumns(
  preparation?: WorkerEnvironmentPreparationIntent,
): PreparationRow {
  const columns = {
    preparation_key: preparation?.key ?? null,
    preparation_purpose: preparation?.purpose ?? null,
    preparation_demand_at_ms: preparation?.demandAtMs ?? null,
    preparation_expires_at_ms: preparation?.expiresAtMs ?? null,
    preparation_consumed_at_ms: null,
  };
  readWorkerEnvironmentPreparation(columns);
  return columns;
}

function hasPlacementReference(db: EngineConnection, environmentId: string): boolean {
  return Boolean(
    executeSqliteQueryTakeFirstSync(
      db,
      query(db)
        .selectFrom("worker_session_placements")
        .select("session_id")
        .where("environment_id", "=", environmentId)
        .limit(1),
    ),
  );
}

function snapshotSourceKey(snapshot: unknown): string {
  const key = isRecord(snapshot) ? workerPreparationSourceKey(snapshot) : undefined;
  if (!key) {
    throw new Error("Prepared worker has an invalid preparation source");
  }
  return key;
}

function assertProjectRefreshIdentity(
  current: WorkerEnvironmentRecord,
  profile: WorkerEnvironmentMutationInput<"refreshPreparedProject">["profileSnapshot"],
  key: string,
) {
  const previous = readWorkerPreparation(current.profileSnapshot);
  const refreshed = readWorkerPreparation(profile);
  const withoutCommit = (snapshot: typeof profile) => {
    if (!isRecord(snapshot.project)) {
      throw new Error("Prepared project refresh requires a project");
    }
    const { baseCommit: _baseCommit, ...project } = snapshot.project;
    return { ...snapshot, project };
  };
  if (
    previous?.key !== key ||
    refreshed?.key !== key ||
    !isDeepStrictEqual(withoutCommit(current.profileSnapshot), withoutCommit(profile))
  ) {
    throw new Error("Prepared worker project refresh identity changed");
  }
}

type PreparedReservationCandidate = Pick<
  WorkerEnvironmentRecord,
  | "environmentId"
  | "profileId"
  | "profileSnapshot"
  | "leaseId"
  | "state"
  | "preparation"
  | "destroyRequestedAtMs"
  | "createdAtMs"
>;

export function selectPreparedEnvironmentReservations(
  records: readonly PreparedReservationCandidate[],
) {
  return records
    .filter(
      (record) =>
        record.preparation !== null &&
        !["failed", "destroyed"].includes(record.state) &&
        (record.preparation.consumedAtMs === null ||
          record.destroyRequestedAtMs !== null ||
          record.state === "orphaned"),
    )
    .map((record) => ({
      environmentId: record.environmentId,
      profileId: record.profileId,
      leaseId: record.leaseId,
      cleanupOrder: record.destroyRequestedAtMs !== null || record.state === "orphaned" ? 0 : 1,
      state: record.state,
      purpose: record.preparation!.purpose,
      projectKey: snapshotSourceKey(record.profileSnapshot),
      createdAtMs: record.createdAtMs,
    }))
    .toSorted(
      (a, b) =>
        a.cleanupOrder - b.cleanupOrder ||
        a.createdAtMs - b.createdAtMs ||
        Buffer.compare(Buffer.from(a.environmentId), Buffer.from(b.environmentId)),
    );
}

type Reservations = ReturnType<typeof selectPreparedEnvironmentReservations>;
function readPreparedReservations(db: EngineConnection): Reservations {
  return selectPreparedEnvironmentReservations(
    executeSqliteQuerySync(
      db,
      query(db)
        .selectFrom("worker_environments")
        .selectAll()
        .where("preparation_key", "is not", null),
    ).rows.map((row) => ({
      environmentId: row.environment_id,
      profileId: row.profile_id,
      profileSnapshot: JSON.parse(row.profile_snapshot_json),
      leaseId: row.lease_id,
      state: parseWorkerEnvironmentState(row.state),
      preparation: readWorkerEnvironmentPreparation(row),
      destroyRequestedAtMs: row.destroy_requested_at_ms,
      createdAtMs: row.created_at_ms,
    })),
  );
}

export function preparedCapacityFromReservations(
  reserved: Reservations,
  input: { profileId: string; projectKey: string; target: number; maxTotal: number },
): number {
  return Math.max(
    0,
    Math.min(
      input.maxTotal - reserved.length,
      input.target -
        reserved.filter(
          (row) => row.profileId === input.profileId && row.projectKey === input.projectKey,
        ).length,
    ),
  );
}
export function isPreparedReservationWithinCapacity(
  reservations: Reservations,
  input: { environmentId: string; target: number; maxTotal: number },
): boolean {
  const owned = reservations.find((row) => row.environmentId === input.environmentId);
  if (!owned) {
    return false;
  }
  // Cleanup retains capacity for new allocations without retiring an already leased reserve.
  const reserved = owned.leaseId
    ? reservations.filter((row) => row.cleanupOrder === 1)
    : reservations;
  const index = reserved.findIndex((row) => row.environmentId === input.environmentId);
  if (index < 0 || index >= input.maxTotal) {
    return false;
  }
  if (owned.purpose === "build" && owned.state !== "ready") {
    return true;
  }
  return (
    reserved
      .slice(0, index + 1)
      .filter((row) => row.profileId === owned.profileId && row.projectKey === owned.projectKey)
      .length <= input.target
  );
}

export function createPreparedEnvironmentStoreOps(options: {
  db: EngineConnection;
  now: () => number;
  createIntent: (input: WorkerEnvironmentIntentInput) => WorkerEnvironmentRecord;
  get: (db: EngineConnection, environmentId: string) => WorkerEnvironmentRecord | undefined;
}) {
  const { db } = options;
  return {
    refreshIdlePreparedProject(
      this: void,
      input: WorkerEnvironmentMutationInput<"refreshIdlePreparedProject">,
    ): WorkerEnvironmentRecord | undefined {
      const current = options.get(db, input.environmentId);
      const beginning = input.phase === "begin";
      if (
        !current ||
        current.state !== (beginning ? "ready" : "idle") ||
        current.ownerEpoch !== input.ownerEpoch ||
        !current.leaseId ||
        !current.nodeDeviceId ||
        current.sharedHost !== false ||
        current.retention !== null ||
        current.destroyRequestedAtMs !== null ||
        current.attachedSessionIds.length !== 0 ||
        current.preparation?.purpose !== "reserve" ||
        current.preparation.key !== input.preparationKey ||
        current.preparation.consumedAtMs !== null ||
        current.preparation.expiresAtMs <= options.now() ||
        hasPlacementReference(db, current.environmentId)
      ) {
        return undefined;
      }
      assertProjectRefreshIdentity(current, input.profileSnapshot, input.preparationKey);
      if (!beginning && !isDeepStrictEqual(current.profileSnapshot, input.profileSnapshot)) {
        throw new Error("Prepared worker refresh completion changed its target");
      }
      const nowMs = options.now();
      // An idle, unconsumed reserve is unavailable to claims. Recovery retires it
      // if this owner never commits readiness after registering the new baseline.
      executeWorkerEnvironmentWrite(
        db,
        query(db)
          .updateTable("worker_environments")
          .set({
            state: beginning ? "idle" : "ready",
            profile_snapshot_json: JSON.stringify(input.profileSnapshot),
            idle_since_at_ms: beginning ? nowMs : null,
            state_changed_at_ms: nowMs,
            updated_at_ms: nowMs,
          })
          .where("environment_id", "=", current.environmentId),
      );
      return options.get(db, current.environmentId);
    },
    refreshPreparedProject(
      this: void,
      input: WorkerEnvironmentMutationInput<"refreshPreparedProject">,
    ): WorkerEnvironmentRecord {
      const current = options.get(db, input.environmentId);
      const preparation = current?.preparation;
      const placement = findPlacement(db, input.sessionId);
      if (
        !current ||
        current.state !== "ready" ||
        current.ownerEpoch !== input.ownerEpoch ||
        !current.leaseId ||
        !current.nodeDeviceId ||
        current.sharedHost !== false ||
        current.destroyRequestedAtMs !== null ||
        current.attachedSessionIds.length !== 0 ||
        !preparation ||
        preparation.key !== input.preparationKey ||
        preparation.consumedAtMs === null ||
        placement?.state !== "provisioning" ||
        placement.environmentId !== current.environmentId ||
        placement.generation !== input.expectedGeneration ||
        placement.turnClaim !== null
      ) {
        throw new Error("Prepared worker changed during project refresh");
      }
      assertProjectRefreshIdentity(current, input.profileSnapshot, input.preparationKey);
      executeWorkerEnvironmentWrite(
        db,
        query(db)
          .updateTable("worker_environments")
          .set({ profile_snapshot_json: JSON.stringify(input.profileSnapshot) })
          .where("environment_id", "=", current.environmentId),
      );
      return options.get(db, current.environmentId)!;
    },

    ensurePreparedIntent(
      this: void,
      input: WorkerEnvironmentMutationInput<"ensurePreparedIntent">,
    ): WorkerEnvironmentRecord | undefined {
      if (
        !Number.isSafeInteger(input.target) ||
        input.target < 0 ||
        !Number.isSafeInteger(input.maxTotal) ||
        input.maxTotal < 0
      ) {
        throw new Error("Prepared worker capacity must be a non-negative safe integer");
      }
      workerEnvironmentPreparationColumns(input.intent.preparation);
      const existing = options.get(db, input.intent.environmentId);
      if (existing) {
        if (
          existing.providerId !== input.intent.providerId ||
          existing.profileId !== input.intent.profileId ||
          existing.provisionOperationId !== input.intent.provisionOperationId ||
          !isDeepStrictEqual(existing.profileSnapshot, input.intent.profileSnapshot) ||
          !isDeepStrictEqual(existing.retention?.policy, input.intent.retention) ||
          existing.preparation?.key !== input.intent.preparation.key ||
          existing.preparation.purpose !== input.intent.preparation.purpose ||
          existing.preparation.demandAtMs !== input.intent.preparation.demandAtMs ||
          existing.preparation.expiresAtMs !== input.intent.preparation.expiresAtMs
        ) {
          throw new Error("Prepared environment intent identity changed");
        }
        return existing;
      }
      const nowMs = options.now();
      const build = input.intent.preparation.purpose === "build";
      if (build && input.maxTotal === 0) {
        return undefined;
      }
      if (build) {
        const requestedProject = input.intent.profileSnapshot.project;
        const requestedCommit = isRecord(requestedProject)
          ? requestedProject.baseCommit
          : undefined;
        const reusable = executeSqliteQuerySync(
          db,
          query(db)
            .selectFrom("worker_environments")
            .select(["environment_id", "profile_snapshot_json"])
            .where("profile_id", "=", input.intent.profileId)
            .where("provider_id", "=", input.intent.providerId)
            .where("preparation_key", "=", input.intent.preparation.key)
            .where("preparation_consumed_at_ms", "is", null)
            .where("destroy_requested_at_ms", "is", null)
            .where("state", "not in", ["failed", "destroyed", "orphaned"])
            .where("preparation_expires_at_ms", ">", nowMs)
            .orderBy("created_at_ms")
            .orderBy("environment_id"),
        ).rows.find((row) => {
          const profile: unknown = JSON.parse(row.profile_snapshot_json);
          return (
            isRecord(profile) &&
            (isRecord(profile.project) ? profile.project.baseCommit : undefined) === requestedCommit
          );
        });
        if (reusable) {
          // Explicit build demand must survive a disabled reserve target while
          // this allocation finishes. Reuse never renews its expiry window.
          executeWorkerEnvironmentWrite(
            db,
            query(db)
              .updateTable("worker_environments")
              .set({ preparation_purpose: "build", updated_at_ms: nowMs })
              .where("environment_id", "=", reusable.environment_id)
              .where("state", "!=", "ready")
              .where((eb) =>
                eb.or([
                  eb("preparation_purpose", "is", null),
                  eb("preparation_purpose", "=", "reserve"),
                ]),
              ),
          );
          return options.get(db, reusable.environment_id);
        }
      }
      if (
        (!build && input.target === 0) ||
        input.maxTotal === 0 ||
        input.intent.preparation.demandAtMs > nowMs ||
        input.intent.preparation.expiresAtMs <= nowMs
      ) {
        return undefined;
      }
      if (
        build
          ? readPreparedReservations(db).length >= input.maxTotal
          : preparedCapacityFromReservations(readPreparedReservations(db), {
              ...input,
              profileId: input.intent.profileId,
            }) === 0
      ) {
        return undefined;
      }
      if (snapshotSourceKey(input.intent.profileSnapshot) !== input.projectKey) {
        throw new Error("Prepared worker capacity does not match the admitted source");
      }
      return options.createIntent(input.intent);
    },

    requestPreparedDestroy(
      this: void,
      input: WorkerEnvironmentMutationInput<"requestPreparedDestroy">,
    ): WorkerEnvironmentRecord | undefined {
      const current = options.get(db, input.environmentId);
      const preparation = current?.preparation;
      const nowMs = options.now();
      if (
        !current ||
        !preparation ||
        preparation.key !== input.preparationKey ||
        current.ownerEpoch !== input.ownerEpoch ||
        preparation.consumedAtMs !== null ||
        current.attachedSessionIds.length !== 0 ||
        current.state === "failed" ||
        current.state === "destroyed" ||
        (input.reason === "expired" && preparation.expiresAtMs > nowMs) ||
        hasPlacementReference(db, current.environmentId)
      ) {
        return undefined;
      }
      if (current.destroyRequestedAtMs !== null) {
        return current;
      }
      executeWorkerEnvironmentWrite(
        db,
        query(db)
          .updateTable("worker_environments")
          .set({
            destroy_requested_at_ms: nowMs,
            teardown_terminal_state: "destroyed",
            updated_at_ms: nowMs,
          })
          .where("environment_id", "=", current.environmentId),
      );
      return options.get(db, current.environmentId);
    },
  };
}

/** Placement and consumption commit together; dropping a placement never recreates a spare. */
export function consumePreparedEnvironment(
  db: EngineConnection,
  input: Omit<PreparedEnvironmentSelection, "assertCurrent">,
  nowMs: number,
):
  | { placement: WorkerSessionPlacementRecord; environmentPatch: WorkerEnvironmentNativePatch }
  | undefined {
  const placement = findPlacement(db, input.sessionId);
  if (
    !placement ||
    placement.state !== "requested" ||
    placement.generation !== input.expectedGeneration ||
    placement.agentId !== input.agentId ||
    placement.sessionKey !== input.sessionKey ||
    placement.executionMode !== input.executionMode ||
    placement.turnClaim !== null
  ) {
    return undefined;
  }
  const environment = executeSqliteQueryTakeFirstSync(
    db,
    query(db)
      .selectFrom("worker_environments")
      .selectAll()
      .where("environment_id", "=", input.environmentId),
  );
  if (!environment) {
    return undefined;
  }
  const preparation = readWorkerEnvironmentPreparation(environment);
  const profile: unknown = JSON.parse(environment.profile_snapshot_json);
  // Reserves inherit their activating placement's explicit mode. Artifact hash
  // defaults do not authorize inferring a mode when assigning a durable reserve.
  if (
    !preparation ||
    preparation.key !== input.preparationKey ||
    preparation.consumedAtMs !== null ||
    preparation.demandAtMs > nowMs ||
    preparation.expiresAtMs <= nowMs ||
    !isRecord(profile) ||
    profile.executionMode !== input.executionMode ||
    environment.state !== "ready" ||
    environment.owner_epoch !== input.ownerEpoch ||
    environment.provider_id !== input.providerId ||
    environment.profile_id !== input.profileId ||
    environment.node_device_id !== input.nodeDeviceId ||
    environment.lease_id !== input.leaseId ||
    environment.shared_host !== 0 ||
    environment.bootstrap_bundle_hash !== input.bundleHash ||
    environment.destroy_requested_at_ms !== null ||
    environment.attached_session_ids_json !== "[]" ||
    hasPlacementReference(db, input.environmentId)
  ) {
    return undefined;
  }
  executeSqliteQuerySync(
    db,
    query(db)
      .updateTable("worker_environments")
      .set({ preparation_consumed_at_ms: nowMs, updated_at_ms: nowMs })
      .where("environment_id", "=", input.environmentId),
  );
  return {
    placement,
    environmentPatch: {
      preparation: { ...preparation, consumedAtMs: nowMs },
      updatedAtMs: nowMs,
    },
  };
}

export function assertPreparedEnvironmentAttachment(
  db: EngineConnection,
  environment: WorkerEnvironmentRecord,
  sessionId: string,
  binding: Omit<PreparedEnvironmentPlacementBinding, "assertCurrent"> | undefined,
): void {
  if (!environment.preparation) {
    return;
  }
  // Consumption closes reserve expiry. Exact placement recovery may attach later,
  // including after a restart, without making the workspace available again.
  const placement = findPlacement(db, sessionId);
  if (
    !binding ||
    binding.sessionId !== sessionId ||
    environment.profileSnapshot.executionMode !== binding.executionMode ||
    environment.state !== "ready" ||
    environment.preparation.key !== binding.preparationKey ||
    environment.preparation.consumedAtMs === null ||
    !placement ||
    placement.state !== "syncing" ||
    placement.generation !== binding.generation ||
    placement.sessionKey !== binding.sessionKey ||
    placement.agentId !== binding.agentId ||
    placement.executionMode !== binding.executionMode ||
    placement.environmentId !== environment.environmentId ||
    placement.turnClaim !== null
  ) {
    throw new Error("Prepared worker attachment lost its exact placement reservation");
  }
}
