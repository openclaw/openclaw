import path from "node:path";
import { tryResolveSoleAgentId } from "../agents/agent-roster.js";
import { resolveDatabaseFamilyEngines } from "../infra/database-engine/registry.js";
import { getPostgresPool } from "../infra/postgres-sync/pool.js";
import { runtimeProcessEntrypoints } from "../infra/runtime-process-entrypoints.js";
import { captureRuntimeWorkerSource } from "../infra/runtime-worker-generation.js";
import { resolveRuntimeWorkerUrl } from "../infra/runtime-worker-url.js";
import { SqliteSnapshotCleanupError } from "../infra/sqlite-lifecycle-errors.js";
import {
  adoptPreparedLocation,
  retainSnapshotWork,
} from "../infra/sqlite-readonly-location-cleanup.js";
import { resolveSqliteInspectionSignal } from "../infra/sqlite-readonly-worker-context.js";
import {
  captureReusableSqliteSource,
  publishReusableSqliteSnapshot,
  captureFamily,
} from "../infra/sqlite-snapshot-reuse.js";
import { createSqliteSnapshotStagingDirectorySync } from "../infra/sqlite-snapshot-staging.js";
import { WorkerTaskPool } from "../infra/worker-task-pool.js";
import { resolveCommandProcessSignal } from "../process/exec-spawn.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";
import { artifactPreservingReads } from "../state/artifact-preserving-state-reads.js";
import { resolveOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.paths.js";
import type {
  DoctorDatabaseEngineInspection,
  DoctorDatabaseEngineInspectionInput,
} from "./doctor-database-engine-inspection.types.js";
import { isUpdateDoctorLintPass } from "./doctor/shared/update-phase.js";
export type {
  DoctorDatabaseEngineInspection,
  ObservedDatabaseEngines,
} from "./doctor-database-engine-inspection.types.js";

function prepareAgentInspection(input: DoctorDatabaseEngineInspectionInput) {
  const scope = artifactPreservingReads.getStore();
  if (!scope || !scope.agentDatabases || isUpdateDoctorLintPass(input.env)) {
    return undefined;
  }
  const agentId = tryResolveSoleAgentId(input.config);
  if (!agentId) {
    return undefined;
  }
  const source = resolveOpenClawAgentSqlitePath({
    agentId,
    env: { ...input.env, OPENCLAW_STATE_DIR: input.stateDir },
  });
  if (scope.snapshots.has(source)) {
    return undefined;
  }
  const before = captureReusableSqliteSource(source);
  if (!before) {
    return undefined;
  }
  let directory: string;
  try {
    directory = createSqliteSnapshotStagingDirectorySync();
  } catch (error) {
    if (error instanceof SqliteSnapshotCleanupError || error instanceof AggregateError) {
      throw error;
    }
    return undefined;
  }
  const prepared = adoptPreparedLocation(path.join(directory, "database.sqlite"), directory, true);
  return { target: { source, directory }, before, prepared };
}

export async function inspectDoctorDatabaseEngines(
  input: DoctorDatabaseEngineInspectionInput,
): Promise<DoctorDatabaseEngineInspection> {
  const engines = resolveDatabaseFamilyEngines(input.config);
  if (Object.values(engines).includes("postgres")) {
    getPostgresPool();
  }
  const pool = new WorkerTaskPool<
    DoctorDatabaseEngineInspectionInput,
    DoctorDatabaseEngineInspection
  >({
    workerUrl: captureRuntimeWorkerSource(
      resolveRuntimeWorkerUrl(runtimeProcessEntrypoints.doctorDatabaseEngineInspection),
    ).moduleUrl,
    maxWorkers: 1,
  });
  const signal = resolveCommandProcessSignal(resolveSqliteInspectionSignal(getAsyncWorkSignal()));
  const run = async (agentSnapshot?: DoctorDatabaseEngineInspectionInput["agentSnapshot"]) => {
    try {
      return await pool.run({ ...input, env: { ...input.env }, agentSnapshot }, { signal });
    } finally {
      await pool.close();
    }
  };
  const snapshot =
    engines.agent === "sqlite" && !signal?.aborted ? prepareAgentInspection(input) : undefined;
  if (!snapshot) {
    return run();
  }
  const { target, before, prepared } = snapshot;
  let published = false;
  try {
    const result = await retainSnapshotWork(run(target));
    signal?.throwIfAborted();
    const observed = result.stores?.find(
      (store) => store.family === "agent" && store.path === target.source,
    );
    if (
      observed?.observed === "sqlite" &&
      !observed.issues.length &&
      captureReusableSqliteSource(target.source)?.fingerprint === before.fingerprint
    ) {
      prepared.privateFamily = captureFamily(prepared);
      if (prepared.privateFamily) {
        publishReusableSqliteSnapshot(target.source, before, prepared, prepared.cleanup).cleanup();
        published = true;
      }
    }
    return result;
  } finally {
    if (!published) {
      await prepared.cleanupAsync();
    }
  }
}
