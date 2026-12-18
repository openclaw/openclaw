import fs from "node:fs";
import { getOpenClawDatabaseMaintenanceScope } from "../state/openclaw-state-db-async-lifecycle.js";
import type {
  OpenClawStateDatabaseOptions,
  OpenClawStateSchemaReadAdmission,
} from "../state/openclaw-state-db-contract.js";
import { createOpenClawStateCurrentWarmReader } from "../state/openclaw-state-db-current-reader.js";
import { isStatePostgres } from "../state/openclaw-state-db-engine.js";
import {
  executeExistingOpenClawStateRead,
  withArtifactPreservingStateReads,
  readCurrentOpenClawStateDatabaseContentVersion,
  resolveOpenClawStateReadPath,
} from "../state/openclaw-state-db-readonly.js";
import { tableExists } from "../state/openclaw-state-db-schema-helpers.js";
import type { DB } from "../state/openclaw-state-db.generated.js";
import { allowsMaintenanceLiveAuthorityReads } from "../state/openclaw-state-maintenance-context.js";
import type { OpenClawStateReadOptions } from "../state/openclaw-state-read.types.js";
import { getNodeSqliteKysely, iterateSqliteQuerySync } from "./kysely-sync.js";
import { hasVerifiedLiveSqliteOwner } from "./sqlite-live-owner.js";
import { withUpdateRunRead } from "./update-run-read-admission.js";
import {
  decodeRun,
  UPDATE_RUN_METADATA_COLUMNS,
  readActiveUpdateRun,
  readUpdateRunRecord,
  readUpdateRuns,
  type UpdateRunListInput,
} from "./update-run-read.kernel.js";
import {
  isAcknowledgedAbandonedUpdateRun,
  type UpdateFetchFailure,
  type UpdateRunRecord,
} from "./update-run-record.js";

export function getUpdateRun(
  runId: string,
  options: OpenClawStateDatabaseOptions = {},
  includeConfigMigrations = false,
): UpdateRunRecord | undefined {
  return withUpdateRunRead(
    ({ db }) =>
      tableExists(db, "update_runs")
        ? readUpdateRunRecord(db, runId, includeConfigMigrations)
        : undefined,
    options,
  );
}

export function findActiveUpdateRun(
  options: OpenClawStateDatabaseOptions = {},
): UpdateRunRecord | undefined {
  return withUpdateRunRead(({ db }) => readActiveUpdateRun(db), options);
}

export function readUpdateRunResolutionHistory(options: OpenClawStateDatabaseOptions = {}): {
  failure?: UpdateRunRecord;
  outcome?: UpdateRunRecord;
} {
  return (
    withUpdateRunRead(({ db }) => {
      if (!tableExists(db, "update_runs")) {
        return {};
      }
      const latest = (failedOnly: boolean) => {
        const query = getNodeSqliteKysely<Pick<DB, "update_runs">>(db)
          .selectFrom("update_runs")
          .select(UPDATE_RUN_METADATA_COLUMNS)
          .where("status", failedOnly ? "=" : "!=", failedOnly ? "failed" : "skipped")
          .orderBy("created_at_ms", "desc")
          .orderBy("run_id", "desc");
        for (const row of iterateSqliteQuerySync(db, query)) {
          const run = decodeRun(row);
          if (!isAcknowledgedAbandonedUpdateRun(run)) {
            return run;
          }
        }
        return undefined;
      };
      return { failure: latest(true), outcome: latest(false) };
    }, options) ?? {}
  );
}

export async function getUpdateRunAsync(
  runId: string,
  options: OpenClawStateDatabaseOptions = {},
  includeConfigMigrations = false,
): Promise<UpdateRunRecord | undefined> {
  return await withArtifactPreservingStateReads(() =>
    readUpdateRunAsync(
      runId,
      options,
      { preferIndependentWarmRead: true },
      includeConfigMigrations,
    ),
  );
}

export function getUpdateRunForProgressAsync(
  runId: string,
  options: OpenClawStateDatabaseOptions = {},
  signal?: AbortSignal,
): Promise<UpdateRunRecord | undefined> {
  return readUpdateRunAsync(runId, options, { live: true, signal });
}

async function readUpdateRunAsync(
  runId: string,
  options: OpenClawStateDatabaseOptions,
  readOptions: OpenClawStateReadOptions,
  includeConfigMigrations = false,
): Promise<UpdateRunRecord | undefined> {
  const reply = await executeExistingOpenClawStateRead(
    options,
    { type: "updateRuns.get", runId, includeConfigMigrations },
    readOptions,
  );
  if (!reply) {
    return undefined;
  }
  return reply.run;
}

export function listUpdateRuns(
  input: UpdateRunListInput = {},
  options: OpenClawStateDatabaseOptions & { allowNativeRead?: true } = {},
  openStateSchemaReadAdmission?: OpenClawStateSchemaReadAdmission,
): UpdateRunRecord[] {
  return (
    withUpdateRunRead(
      ({ db }) => readUpdateRuns(db, input),
      options,
      openStateSchemaReadAdmission,
    ) ?? []
  );
}

export function createUpdateRunAdmissionReader(
  input: UpdateRunListInput,
  options: OpenClawStateDatabaseOptions,
  openStateSchemaReadAdmission: OpenClawStateSchemaReadAdmission,
): () => UpdateRunRecord[] {
  const readWarm = createOpenClawStateCurrentWarmReader(
    ({ db }) => readUpdateRuns(db, input),
    options,
    openStateSchemaReadAdmission,
  );
  let previous: { version: string; runs: UpdateRunRecord[] } | undefined;
  return () => {
    if (isStatePostgres()) {
      previous = undefined;
      return listUpdateRuns(input, options, openStateSchemaReadAdmission);
    }
    const warm = readWarm();
    if (warm.available) {
      previous = undefined;
      return warm.value;
    }
    const pathname = resolveOpenClawStateReadPath(options);
    const scope = getOpenClawDatabaseMaintenanceScope();
    if (
      (scope && allowsMaintenanceLiveAuthorityReads(scope, pathname)) ||
      (fs.existsSync(`${pathname}-wal`) &&
        fs.existsSync(`${pathname}-shm`) &&
        hasVerifiedLiveSqliteOwner(pathname, { unknownOwner: "return-false" }))
    ) {
      previous = undefined;
      return listUpdateRuns(
        input,
        { ...options, allowNativeRead: true },
        openStateSchemaReadAdmission,
      );
    }
    const version = readCurrentOpenClawStateDatabaseContentVersion(options);
    if (version !== undefined && previous?.version === version) {
      return previous.runs;
    }
    previous = undefined;
    const runs = listUpdateRuns(input, options, openStateSchemaReadAdmission);
    if (
      version !== undefined &&
      version === readCurrentOpenClawStateDatabaseContentVersion(options)
    ) {
      previous = { version, runs };
    }
    return runs;
  };
}

export async function getUpdateRunStatusAsync(
  options: OpenClawStateDatabaseOptions = {},
): Promise<{ activeRun?: UpdateRunRecord; lastRun?: UpdateRunRecord }> {
  return readUpdateRunStatusAsync("updateRuns.status", options);
}

export async function getUpdateRunHistoryStatusAsync(
  options: OpenClawStateDatabaseOptions = {},
  readOptions: Pick<OpenClawStateReadOptions, "current"> & {
    includeConfigMigrations?: boolean;
  } = {},
): Promise<{
  activeRun?: UpdateRunRecord;
  lastRun?: UpdateRunRecord;
  expiredRun?: UpdateRunRecord;
}> {
  return readUpdateRunStatusAsync("updateRuns.historyStatus", options, readOptions);
}

async function readUpdateRunStatusAsync(
  type: "updateRuns.status" | "updateRuns.historyStatus",
  options: OpenClawStateDatabaseOptions,
  readOptions: Pick<OpenClawStateReadOptions, "current"> & {
    includeConfigMigrations?: boolean;
  } = {},
) {
  const reply = await executeExistingOpenClawStateRead(
    options,
    { type, includeConfigMigrations: readOptions.includeConfigMigrations },
    { current: readOptions.current, preferIndependentWarmRead: true },
  );
  return reply?.status ?? {};
}

export async function listUpdateRunsAsync(
  input: UpdateRunListInput = {},
  options: OpenClawStateDatabaseOptions = {},
  readOptions: Pick<OpenClawStateReadOptions, "current"> & {
    includeConfigMigrations?: boolean;
  } = {},
): Promise<UpdateRunRecord[]> {
  const reply = await withArtifactPreservingStateReads(() =>
    executeExistingOpenClawStateRead(
      options,
      { type: "updateRuns.list", input: { ...input } },
      { ...readOptions, preferIndependentWarmRead: true },
    ),
  );
  if (!reply) {
    return [];
  }
  return reply.runs;
}

export function getLatestUpdateFetchFailure(
  options: OpenClawStateDatabaseOptions = {},
): UpdateFetchFailure | undefined {
  return withUpdateRunRead(({ db }) => {
    if (!tableExists(db, "update_runs")) {
      return undefined;
    }
    const query = getNodeSqliteKysely<Pick<DB, "update_runs">>(db)
      .selectFrom("update_runs")
      .select(UPDATE_RUN_METADATA_COLUMNS)
      .orderBy("created_at_ms", "desc")
      .orderBy("run_id", "desc");
    let latestAtMs = -Infinity;
    let latestFailure: UpdateFetchFailure | undefined;
    for (const row of iterateSqliteQuerySync(db, query)) {
      const run = decodeRun(row);
      const fetchSteps = run.steps.filter(
        ({ step }) =>
          /^git (?:fetch(?:\s|$)|target inspection fetch$)/u.test(step) ||
          step === "git import admitted target",
      );
      const failed = fetchSteps.findLast((step) => step.status === "failed");
      if (run.reason === "fetch-failed" || failed) {
        const failedAtMs = failed?.endedAtMs ?? run.finishedAtMs ?? run.updatedAtMs;
        if (failedAtMs < latestAtMs) {
          continue;
        }
        const detail = failed?.detail ?? "";
        latestAtMs = failedAtMs;
        latestFailure = {
          reason: "fetch-failed",
          failedAtMs,
          detail: /would clobber existing tag/iu.test(detail)
            ? "tag conflict"
            : /authentication|permission denied|could not read Username|access denied/iu.test(
                  detail,
                )
              ? "authentication failed"
              : /resolve host|network|timed? out|timeout|unreachable/iu.test(detail)
                ? "network error"
                : "fetch-failed",
          runId: run.runId,
        };
      } else {
        for (const step of fetchSteps) {
          if (step.status !== "completed" || step.endedAtMs === undefined) {
            continue;
          }
          const completedAtMs = step.endedAtMs;
          if (completedAtMs > latestAtMs) {
            latestAtMs = completedAtMs;
            latestFailure = undefined;
          }
        }
      }
    }
    return latestFailure;
  }, options);
}
