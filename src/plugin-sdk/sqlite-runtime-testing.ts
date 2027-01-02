// Private local-only SQLite lifecycle helpers for first-party tests.

import {
  appendTranscriptEvent,
  type SessionTranscriptAccessScope,
  type TranscriptEvent,
} from "../config/sessions/session-accessor.js";

/** Appends a raw SQLite transcript event for first-party tests only. */
export async function appendSqliteSessionTranscriptEventForTest(
  params: SessionTranscriptAccessScope & { event: TranscriptEvent },
): Promise<void> {
  await appendTranscriptEvent(params, params.event);
}

export { withSessionHistoryBudgetSweepsForTest } from "../config/sessions/session-history-budget.test-support.js";
export {
  cleanupSessionStateForTest,
  useSessionStoreTempDirs,
} from "../test-utils/session-state-cleanup.js";
export { requireNativeSqliteDatabase } from "../test-utils/native-sqlite.js";
export { drainSessionDiskBudgetWorkers } from "../config/sessions/disk-budget-runtime.js";
export { getTrackedWorkerLifecycleSnapshot } from "../infra/worker-cpu.js";
export { formatSqliteSessionFileMarker } from "../config/sessions/legacy-sqlite-marker.js";
export { appendSqliteTrajectoryRuntimeEvents } from "../trajectory/runtime-store.test-support.js";
export {
  loadSqliteTrajectoryRuntimeEvents,
  type SqliteTrajectoryRuntimeScope,
} from "../trajectory/runtime-store.sqlite.js";
export { createTrajectoryRuntimeRecorder as createTrajectoryRuntimeRecorderForTest } from "../trajectory/runtime.js";
export { exportTrajectoryBundle as exportTrajectoryBundleForTest } from "../trajectory/export.js";
export { type TrajectoryEvent as SqliteTrajectoryRuntimeEventForTest } from "../trajectory/types.js";
export {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
  openOpenClawAgentDatabase,
} from "../state/openclaw-agent-db.js";
export {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseByPathAsync,
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
export { withStateMigrationBackupForTest } from "../state/openclaw-state-schema.test-support.js";
export { createOpenClawDatabaseMaintenanceScope } from "../state/openclaw-state-db-async-lifecycle.js";
export { prepareAgentDatabaseStartupVerification } from "../state/agent-database-startup-integrity.js";
export { verifyAgentDatabaseStartupIntegrity } from "../state/agent-database-startup-verification.js";
export { readOpenClawDatabaseQuarantineFailure } from "../state/openclaw-quarantine-store.js";

export { observeHostDataSql } from "../../test/helpers/sqlite-statement-execution-counter.js";
export { observeSqliteWorkerAdmissionForTest } from "../../test/helpers/sqlite-worker-admission-observer.js";
export { useSqliteWorkerFault } from "../../test/helpers/sqlite-worker-fault.js";

export { withNativeSessionMutationForTest } from "./test-helpers/native-session-mutation.js";
