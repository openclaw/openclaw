import type { DatabaseSync } from "node:sqlite";
import { note } from "../../packages/terminal-core/src/note.js";
import { resolveAllAgentSessionStoreTargetsSync } from "../config/sessions/targets.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { formatErrorMessage } from "../infra/errors.js";
import {
  projectExistingAgentDatabaseTargets,
  resolveTargetSqliteOptions,
  type ExistingAgentDatabaseTarget,
} from "../infra/session-sqlite-migration-readers.js";
import { resolveSqliteInspectionSignal } from "../infra/sqlite-readonly-worker-context.js";
import {
  openSqliteReadOnlyDatabase,
  openSqliteReadOnlyDatabaseWithSource,
  prepareArtifactPreservingSqliteRead,
  type SqliteReadOnlyDatabaseSource,
} from "../infra/sqlite-snapshot-source.js";
import { beginUpdateDoctorHistoricalScan } from "../infra/update-doctor-scan-receipts.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { getOpenClawDatabaseMaintenanceScope } from "../state/openclaw-state-maintenance-context.js";
import { decideDoctorPendingFromLiveStores } from "./doctor-live-store-pending.js";
import type { DoctorMaintenancePending } from "./doctor-maintenance-pending.js";
import { ReadOnlySqliteTranscriptReader } from "./doctor-session-sqlite-transcript-readers.js";

type DoctorSessionTranscriptScanParams = {
  cfg: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  targets?: readonly ExistingAgentDatabaseTarget[];
  cleanScanIdentity?: (target: ExistingAgentDatabaseTarget) => readonly unknown[];
  selectSessionIds?: (
    reader: ReadOnlySqliteTranscriptReader,
    reportError: (sessionId: string, error: unknown) => void,
  ) => readonly string[];
};

export function listDoctorSessionTranscriptTargets(params: DoctorSessionTranscriptScanParams) {
  if (params.targets) {
    return params.targets;
  }
  return projectExistingAgentDatabaseTargets(
    resolveAllAgentSessionStoreTargetsSync(params.cfg, { env: params.env }),
    params.env,
    params.cfg,
  );
}

export async function scanDoctorSessionTranscripts(
  params: DoctorSessionTranscriptScanParams & {
    title: string;
    failureLabel: string;
    onError?: (message: string, error: unknown) => void;
  },
  visit: (context: {
    reader: ReadOnlySqliteTranscriptReader;
    sessionId: string;
    target: ExistingAgentDatabaseTarget;
    databaseOptions: ReturnType<typeof resolveTargetSqliteOptions>;
    reportError: (message: string, error: unknown) => void;
  }) => boolean | void | Promise<boolean | void>,
): Promise<void> {
  const signal = resolveSqliteInspectionSignal();
  const maintenance = getOpenClawDatabaseMaintenanceScope();
  signal?.throwIfAborted();
  const reportError =
    params.onError ??
    ((message: string, error: unknown) =>
      note(`${message}: ${formatErrorMessage(error).replace(/\s+/g, " ").trim()}`, params.title));
  for (const candidate of listDoctorSessionTranscriptTargets(params)) {
    const scan = params.cleanScanIdentity
      ? beginUpdateDoctorHistoricalScan(candidate.sqlitePath, params.cleanScanIdentity(candidate))
      : undefined;
    if (scan?.reused) {
      scan.complete();
      continue;
    }
    const target = scan ? { ...candidate, sqlitePath: scan.databasePath } : candidate;
    let clean = true;
    const reportTargetError = (message: string, error: unknown) => {
      clean = false;
      reportError(message, error);
    };
    const databaseOptions = resolveTargetSqliteOptions(target, params.env);
    let database: DatabaseSync | undefined;
    let source: SqliteReadOnlyDatabaseSource | undefined;
    try {
      await prepareArtifactPreservingSqliteRead(target.sqlitePath, signal);
      signal?.throwIfAborted();
      const opened = openSqliteReadOnlyDatabaseWithSource(target.sqlitePath);
      database = opened.database;
      source = opened.source;
      const reader = new ReadOnlySqliteTranscriptReader(database, candidate.sqlitePath, source);
      const sessionIds = params.selectSessionIds
        ? params.selectSessionIds(reader, (sessionId, error) =>
            reportTargetError(
              `- Failed to read transcript ${sessionId} (${target.agentId})`,
              error,
            ),
          )
        : reader.sessionIds();
      for (const sessionId of sessionIds) {
        signal?.throwIfAborted();
        maintenance?.assertReadAdmission();
        if (
          (await visit({
            reader,
            sessionId,
            target,
            databaseOptions,
            reportError: reportTargetError,
          })) === false
        ) {
          clean = false;
        }
        signal?.throwIfAborted();
      }
    } catch (error) {
      signal?.throwIfAborted();
      maintenance?.assertReadAdmission();
      source?.assertCurrent();
      reportTargetError(
        `- ${params.failureLabel} for ${target.agentId} (${target.sqlitePath})`,
        error,
      );
    } finally {
      database?.close();
    }
    if (clean) {
      scan?.complete();
    }
  }
}

export async function checkDoctorSessionTranscriptsPending(
  params: DoctorSessionTranscriptScanParams,
  plan: (context: {
    reader: ReadOnlySqliteTranscriptReader;
    sessionId: string;
    target: ExistingAgentDatabaseTarget;
  }) => DoctorMaintenancePending,
): Promise<DoctorMaintenancePending> {
  return decideDoctorPendingFromLiveStores([resolveOpenClawStateSqlitePath(params.env)], () => {
    const targets = listDoctorSessionTranscriptTargets(params).flatMap((candidate) => {
      const scan = params.cleanScanIdentity
        ? beginUpdateDoctorHistoricalScan(candidate.sqlitePath, params.cleanScanIdentity(candidate))
        : undefined;
      return scan?.reused
        ? []
        : [
            {
              target: scan ? { ...candidate, sqlitePath: scan.databasePath } : candidate,
              sourceStorePath: candidate.sqlitePath,
            },
          ];
    });
    return decideDoctorPendingFromLiveStores(
      targets.map(({ target }) => target.sqlitePath),
      () => {
        let undecidable = false;
        for (const { target, sourceStorePath } of targets) {
          let database: DatabaseSync | undefined;
          try {
            database = openSqliteReadOnlyDatabase(target.sqlitePath);
            const reader = new ReadOnlySqliteTranscriptReader(database, sourceStorePath);
            const sessionIds = params.selectSessionIds
              ? params.selectSessionIds(reader, () => {
                  undecidable = true;
                })
              : reader.sessionIds();
            for (const sessionId of sessionIds) {
              const pending = plan({ reader, sessionId, target });
              if (pending === "work") {
                return "work";
              }
              undecidable ||= pending === "undecidable";
            }
          } catch {
            undecidable = true;
          } finally {
            database?.close();
          }
        }
        return undecidable ? "undecidable" : "none";
      },
    );
  });
}
