import type { SessionStoreTarget } from "../config/sessions/targets.js";
import { resolveSessionSqliteMigrationRunsDir } from "../infra/session-sqlite-migration-manifest.js";
import {
  readSqliteEntryCount,
  resolveTargetSqlitePath,
} from "../infra/session-sqlite-migration-readers.js";
import { summarizeDoctorSessionSqliteReport } from "./doctor-session-sqlite-diagnostics.js";
import { restoreSessionSqliteMigrationRuns } from "./doctor-session-sqlite-restore.js";
import {
  createDoctorSessionSqliteTargetReport,
  type DoctorSessionSqliteReport,
} from "./doctor-session-sqlite-types.js";

export async function restoreDoctorSessionSqliteTargets(params: {
  env: NodeJS.ProcessEnv;
  targets: readonly SessionStoreTarget[];
  archivedTargets?: readonly (SessionStoreTarget & { sqlitePath: string })[];
}): Promise<DoctorSessionSqliteReport> {
  const targetReports = params.targets.map((target) =>
    createDoctorSessionSqliteTargetReport({
      agentId: target.agentId,
      sqliteEntries: readSqliteEntryCount(target),
      sqlitePath: resolveTargetSqlitePath(target),
      storePath: target.storePath,
    }),
  );
  const trustedTargets = [
    ...params.targets.map((target) => ({
      ...target,
      sqlitePath: resolveTargetSqlitePath(target),
    })),
    ...(params.archivedTargets ?? []),
  ];
  const restore = await restoreSessionSqliteMigrationRuns({
    env: params.env,
    trustedTargets,
  });
  const reportTarget =
    targetReports[0] ??
    createDoctorSessionSqliteTargetReport({
      agentId: "restore",
      sqlitePath: "",
      storePath: restore.manifestPaths[0] || resolveSessionSqliteMigrationRunsDir(params.env),
    });
  reportTarget.restore = restore;
  for (const conflict of restore.conflicts) {
    reportTarget.issues.push({
      code: "restore_conflict",
      message: `${conflict.sourcePath}: ${conflict.reason}`,
    });
  }
  const targets = targetReports.length > 0 ? targetReports : [reportTarget];
  return summarizeDoctorSessionSqliteReport("restore", targets);
}
