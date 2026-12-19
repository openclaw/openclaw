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
import { observeUpdateAdmission } from "./update-admission-diagnostic.js";
import { withUpdateRunRead } from "./update-run-read-admission.js";
import {
  decodeRun,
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
): UpdateRunRecord | undefined {
  return withUpdateRunRead(
    ({ db }) => (tableExists(db, "update_runs") ? readUpdateRunRecord(db, runId) : undefined),
    options,
  );
}

export function findActiveUpdateRun(
  options: OpenClawStateDatabaseOptions = {},
): UpdateRunRecord | undefined {
  return withUpdateRunRead(({ db }) => readActiveUpdateRun(db), options);
}

/** Previews and acknowledged abandonment cannot replace failure or completion evidence. */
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
          .selectAll()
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
): Promise<UpdateRunRecord | undefined> {
  return await withArtifactPreservingStateReads(() =>
    readUpdateRunAsync(runId, options, { preferIndependentWarmRead: true }),
  );
}

/** The active updater already writes this ledger, so SQLite sidecars need no private copy.
 * Canonical state closure drains the retained worker before database replacement.
 */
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
): Promise<UpdateRunRecord | undefined> {
  const reply = await executeExistingOpenClawStateRead(
    options,
    { type: "updateRuns.get", runId },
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

/** Read current rows on an independent warm owner, natively once Doctor admitted live
 * reads or a verified live owner holds the WAL family, else preserve every source byte.
 * Admission runs on every native service query: a live writer must never force a copy.
 * The caller still evaluates admission on every invocation; no grant is cached.
 */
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
    // PostgreSQL ledger writes do not change the SQLite anchor's content fingerprint.
    if (isStatePostgres()) {
      previous = undefined;
      return listUpdateRuns(input, options, openStateSchemaReadAdmission);
    }
    const warm = observeUpdateAdmission("warm-read", readWarm);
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
      return observeUpdateAdmission("live-read", () =>
        listUpdateRuns(input, { ...options, allowNativeRead: true }, openStateSchemaReadAdmission),
      );
    }
    const readVersion = () =>
      observeUpdateAdmission("source-version", () =>
        readCurrentOpenClawStateDatabaseContentVersion(options),
      );
    const version = readVersion();
    if (version !== undefined && previous?.version === version) {
      return previous.runs;
    }
    previous = undefined;
    const runs = observeUpdateAdmission("private-read", () =>
      listUpdateRuns(input, options, openStateSchemaReadAdmission),
    );
    if (version !== undefined && version === readVersion()) {
      previous = { version, runs };
    }
    return runs;
  };
}

/** Keep the fixed status projection in one read-worker snapshot. */
export async function getUpdateRunStatusAsync(
  options: OpenClawStateDatabaseOptions = {},
): Promise<{ activeRun?: UpdateRunRecord; lastRun?: UpdateRunRecord }> {
  return readUpdateRunStatusAsync("updateRuns.status", options);
}

export async function getUpdateRunHistoryStatusAsync(
  options: OpenClawStateDatabaseOptions = {},
  readOptions: Pick<OpenClawStateReadOptions, "current"> = {},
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
  readOptions: Pick<OpenClawStateReadOptions, "current"> = {},
) {
  const reply = await executeExistingOpenClawStateRead(
    options,
    { type },
    { ...readOptions, preferIndependentWarmRead: true },
  );
  return reply?.status ?? {};
}

/** Doctor retains its maintenance owner while the worker reads the private snapshot. */
export async function listUpdateRunsAsync(
  input: UpdateRunListInput = {},
  options: OpenClawStateDatabaseOptions = {},
  readOptions: Pick<OpenClawStateReadOptions, "current"> = {},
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

/** Only a later recorded fetch completion clears an updater fetch failure. */
export function getLatestUpdateFetchFailure(
  options: OpenClawStateDatabaseOptions = {},
): UpdateFetchFailure | undefined {
  return withUpdateRunRead(({ db }) => {
    if (!tableExists(db, "update_runs")) {
      return undefined;
    }
    const query = getNodeSqliteKysely<Pick<DB, "update_runs">>(db)
      .selectFrom("update_runs")
      .selectAll()
      .orderBy("created_at_ms", "desc")
      .orderBy("run_id", "desc");
    let latestAtMs = -Infinity;
    let latestFailure: UpdateFetchFailure | undefined;
    // Runs can overlap: creation, heartbeats, and finalization do not order fetch outcomes.
    for (const row of iterateSqliteQuerySync(db, query)) {
      const run = decodeRun(row);
      const fetchSteps = run.steps.filter(
        ({ step }) =>
          /^git (?:fetch(?:\s|$)|target inspection fetch$)/u.test(step) ||
          step === "git import admitted target",
      );
      const failed = fetchSteps.findLast((step) => step.status === "failed");
      // A run can complete its branch fetch and then fail fetching tags.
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
          // Untimed fetches cannot borrow a timestamp from later build/heartbeat activity.
          if (step.status !== "completed" || step.endedAtMs === undefined) {
            continue;
          }
          const completedAtMs = step.endedAtMs;
          // A same-time completion is not evidence that the failure was superseded.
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
