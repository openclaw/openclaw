import { isMainThread } from "node:worker_threads";
import {
  getSqliteDatabaseAdmissionSourceForPath,
  hasSqliteDatabaseSchemaAdmissionForIdentity,
} from "../../infra/sqlite-database-admission.js";
import {
  assertExistingDatabaseIdentity,
  readDatabasePathIdentitySync,
} from "../../infra/sqlite-worker-identity.js";
import { assertAgentSessionWriteAdmission } from "../../sessions/session-agent-work-admission.js";
import {
  getOpenClawAgentDatabaseIfOpen,
  resolveOpenClawAgentSqlitePath,
  type OpenClawAgentDatabase,
} from "../../state/openclaw-agent-db.js";
import type { OpenClawAgentDatabaseExecution } from "../../state/openclaw-agent-execution-contract.js";
import { supportsOpenClawAgentDatabaseExecution } from "../../state/openclaw-agent-execution.js";
import type { SqliteLifecycleTargetSnapshot } from "./session-accessor.sqlite-entry-equality.js";
import { toDatabaseOptions, type ResolvedSqliteScope } from "./session-accessor.sqlite-scope.js";
import type {
  SessionEntryPatchContext,
  SessionEntryPatchOptions,
} from "./session-accessor.types.js";
import type { SessionEntryPatchOperation } from "./session-entry-patch-operation.js";
import type {
  SessionEntryPatchCommitObserver,
  SessionEntryPatchGuard,
  SessionEntryPatchSelection,
} from "./session-entry-patch.types.js";
import { assertCapturedSessionEntryReadSource } from "./session-entry-read-source.js";
import type { CapturedSessionEntryReadSource } from "./session-entry-read-source.types.js";
import type { InternalSessionEntry as SessionEntry } from "./types.js";

export type SqliteSessionEntryPatchOptions = SessionEntryPatchOptions & {
  signal?: AbortSignal;
  result?: "none";
  retainedExecution?: OpenClawAgentDatabaseExecution;
  workerGuard?: SessionEntryPatchGuard;
  prepareIf?: { kind: "live-model-switch-pending" };
  shouldCommit?: () => boolean;
  onCommitted?: SessionEntryPatchCommitObserver;
  onCommittedSource?: (source: CapturedSessionEntryReadSource, entry: SessionEntry) => void;
};

export type SessionEntryUpdater = (
  entry: SessionEntry,
  context: SessionEntryPatchContext,
) => Promise<Partial<SessionEntry> | null> | Partial<SessionEntry> | null;

export type SqliteSessionEntrySnapshotPatchParams = {
  caller: Error;
  capturedSource?: CapturedSessionEntryReadSource;
  operationLabel: "session-entry.patch" | "session-entry-target.patch";
  validateCanonicalKeys: boolean;
  options: SqliteSessionEntryPatchOptions;
  selection: SessionEntryPatchSelection;
  readSnapshot: (
    database: OpenClawAgentDatabase,
    includeWindowFacts?: true,
  ) => SqliteLifecycleTargetSnapshot;
  resolved: ResolvedSqliteScope;
  sessionKey: string;
  cancellation?: ReturnType<
    typeof import("./terminal-cancellation-handoff.js").takeTerminalCancellationTarget
  >;
  sharedWriteReserved?: boolean;
  storePath: string;
  update: SessionEntryUpdater | SessionEntryPatchOperation;
};

export function captureSessionEntryPatchSource(params: SqliteSessionEntrySnapshotPatchParams) {
  const { resolved: scope, capturedSource: captured, options } = params;
  const { retainedExecution } = options;
  const resolved = { ...scope };
  const databaseOptions = toDatabaseOptions(resolved);
  assertAgentSessionWriteAdmission(databaseOptions, resolved.agentId);
  const databasePath = resolveOpenClawAgentSqlitePath(databaseOptions);
  const useWorker = isMainThread && supportsOpenClawAgentDatabaseExecution(databaseOptions);
  const admitted =
    useWorker && typeof captured?.databaseIdentity !== "string"
      ? getSqliteDatabaseAdmissionSourceForPath(databasePath)
      : undefined;
  const targetIdentity =
    typeof captured?.databaseIdentity === "string"
      ? {
          key: `file:${captured.databaseIdentity}`,
          canonicalPath: databasePath,
          birthtime: captured.databaseBirthtime,
        }
      : admitted && hasSqliteDatabaseSchemaAdmissionForIdentity(admitted.identity)
        ? { ...admitted.identity, canonicalPath: admitted.canonicalPath }
        : readDatabasePathIdentitySync(databasePath);
  resolved.path = databasePath;
  databaseOptions.path = databasePath;
  const ensure = options.workerGuard?.ensureIdentitySource;
  if (
    ensure &&
    (!useWorker ||
      typeof params.update === "function" ||
      params.update.kind !== "ensure-identity" ||
      ensure.agentId !== resolved.agentId)
  ) {
    throw new Error("Transaction-local entry authority requires a closed worker ensure");
  }
  if (
    ensure &&
    (targetIdentity.key !== `file:${ensure.source.databaseIdentity}` ||
      targetIdentity.birthtime !== ensure.source.databaseBirthtime)
  ) {
    throw new Error("Transaction-local entry authority differs from its writer");
  }
  const assertCapturedSource = (database?: OpenClawAgentDatabase) => {
    if (!captured) {
      return;
    }
    assertCapturedSessionEntryReadSource(
      captured,
      database ?? getOpenClawAgentDatabaseIfOpen(databaseOptions),
    );
  };
  const assertCurrent = () => {
    if (retainedExecution) {
      retainedExecution.assertCurrent();
      const identity = retainedExecution.fileIdentity;
      if (
        !captured ||
        !identity ||
        retainedExecution.agentId !== databaseOptions.agentId ||
        captured.databaseIdentity !== identity.physicalIdentity ||
        captured.databaseBirthtime !== identity.birthtime
      ) {
        throw new Error("Retained session writer differs from its acknowledged source");
      }
    }
    if (!useWorker) {
      if (targetIdentity.key.startsWith("file:")) {
        assertExistingDatabaseIdentity(databasePath, targetIdentity.key, targetIdentity.birthtime);
      }
      assertCapturedSource();
    }
  };
  if (retainedExecution) {
    assertCurrent();
  }
  return {
    resolved,
    databaseOptions,
    databasePath,
    targetIdentity,
    useWorker,
    ensureIdentitySource: ensure
      ? { source: ensure.source, agentId: ensure.agentId, sessionKey: ensure.sessionKey }
      : undefined,
    assertCapturedSource,
    assertCurrent,
  };
}
