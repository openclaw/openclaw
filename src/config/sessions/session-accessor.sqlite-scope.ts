import { channel } from "node:diagnostics_channel";
import { performance } from "node:perf_hooks";
import { isMainThread, threadId } from "node:worker_threads";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { formatErrorMessageWithCode } from "../../infra/errors.js";
import { withSqliteReaderOwner } from "../../infra/sqlite-reader-lifecycle.js";
import { getChildLogger } from "../../logging/logger.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import { assertAgentSessionWriteAdmission } from "../../sessions/session-agent-work-admission.js";
import {
  getOpenClawAgentDatabaseIfOpen,
  openOpenClawAgentDatabase,
  resolveOpenClawAgentSqlitePath,
  withOpenClawAgentDatabaseRuntime,
  type OpenClawAgentDatabase,
  type OpenClawAgentDatabaseOptions,
} from "../../state/openclaw-agent-db.js";
import type { AgentDatabaseWriteTiming } from "../../state/openclaw-agent-write-admission-state.js";
import {
  type AgentBackgroundWriteBudget,
  runOpenClawAgentGroupedWrite,
  runOpenClawAgentPathWriteAdmission,
  runOpenClawAgentWorkerWrite,
  runOpenClawAgentWriteAdmission,
} from "../../state/openclaw-agent-write-admission.js";
import { isStateRuntimeSchemaReadyAtPath } from "../../state/openclaw-state-db-admission.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { pickConfigEnvValues } from "../config-env-values.js";
import { cloneEnvWithPlatformSemantics } from "../config-env-vars.js";
import { resolveStateDir } from "../paths.js";
import { stateDirectoryEnvironmentKeys } from "../state-dir.js";
import { formatSqliteSessionFileMarker } from "./legacy-sqlite-marker.js";
import { resolveSessionArtifactDirectory } from "./paths.js";
import type {
  SessionTranscriptWriteScope,
  SqliteSessionArtifactPreparationDiagnostics,
  SqliteSessionDatabaseAdmissionDiagnostics,
  SqliteSessionWriteDiagnostics,
} from "./session-accessor.sqlite-contract.js";
import {
  prepareSqliteScopeTarget,
  resolveSqliteDatabaseScopeIdentity,
  resolveSqliteScope,
  type SqliteScopeInput,
} from "./session-accessor.sqlite-read-scope.js";
import {
  toDatabaseOptions,
  type ResolvedSqliteReadScope,
  type ResolvedSqliteScope,
  type ResolvedTranscriptScope,
} from "./session-accessor.sqlite-scope-helpers.js";
import type { SqliteSessionWriteOperation } from "./session-accessor.sqlite-write-operation.js";
import type { SessionEntryReadSource } from "./session-entry-read-source.types.js";
import { resolveUnsuffixedSqliteTargetFromSessionStorePath } from "./session-sqlite-target-paths.js";
import type { ResolvedSqliteStoreTarget } from "./session-sqlite-target.js";
import { describeSessionWriteCaller } from "./session-write-caller.js";

export {
  getSessionKysely,
  resolveSqliteAgentId,
  resolveSqliteSessionKey,
  toDatabaseOptions,
  type ResolvedSqliteReadScope,
  type ResolvedSqliteScope,
  type ResolvedTranscriptReadScope,
  type ResolvedTranscriptScope,
} from "./session-accessor.sqlite-scope-helpers.js";

export {
  prepareSqliteScope,
  prepareSqliteTranscriptReadScope,
  resolveSqliteReadScope,
  resolveSqliteScope,
  resolveSqliteStoreScope,
  resolveSqliteTranscriptReadScope,
  type SessionSqliteTargetResolutionCache,
} from "./session-accessor.sqlite-read-scope.js";

const SQLITE_SESSION_SLOW_WRITE_MS = 1_000;
const SQLITE_SESSION_WRITE_ERROR_MAX_CHARS = 2_048;
const sessionWriteDiagnostics = channel("openclaw.session.write");
const writeEnvironmentKeys = [
  ...stateDirectoryEnvironmentKeys,
  "OPENCLAW_SUPERVISOR_MODE",
  "OPENCLAW_CONFIG_PATH",
  "OPENCLAW_CONFIG_READONLY",
];

export { transcriptWriteScopeIsCurrent } from "./session-transcript-write-scope-match.js";

export function withSqliteSessionDatabase<T>(
  options: OpenClawAgentDatabaseOptions,
  operation: (database: OpenClawAgentDatabase) => T,
  assertCurrent?: () => void,
  diagnostics?: SqliteSessionDatabaseAdmissionDiagnostics,
): T | Promise<T> {
  assertCurrent?.();
  const startedAt = diagnostics ? performance.now() : 0;
  const finishAdmission = diagnostics
    ? () => {
        if (diagnostics.admissionMs === undefined) {
          diagnostics.admissionMs = performance.now() - startedAt;
        }
      }
    : undefined;
  const admittedOperation = finishAdmission
    ? (database: OpenClawAgentDatabase) => {
        finishAdmission();
        return operation(database);
      }
    : operation;
  try {
    if (getOpenClawAgentDatabaseIfOpen(options)) {
      if (diagnostics) {
        diagnostics.admissionMode = "cached";
      }
      return admittedOperation(openOpenClawAgentDatabase(options));
    }
    if (diagnostics) {
      diagnostics.admissionMode = "async";
    }
    const result = withOpenClawAgentDatabaseRuntime(options, admittedOperation, assertCurrent);
    return finishAdmission ? result.finally(finishAdmission) : result;
  } catch (error) {
    finishAdmission?.();
    throw error;
  }
}

function artifactPreparationLogFields(diagnostics: SqliteSessionArtifactPreparationDiagnostics) {
  const milliseconds = (value: number | undefined) =>
    value === undefined ? undefined : Math.round(value);
  return {
    admissionMode: diagnostics.admissionMode,
    admissionMs: milliseconds(diagnostics.admissionMs),
    nodeInventoryMs: milliseconds(diagnostics.nodeInventoryMs),
    referencePlanningMs: milliseconds(diagnostics.referencePlanningMs),
    orphanPlanningMs: milliseconds(diagnostics.orphanPlanningMs),
    markerScanMs: milliseconds(diagnostics.markerScanMs),
    nodeRows: diagnostics.nodeRows,
    windowRows: diagnostics.windowRows,
    referenceIds: diagnostics.referenceIds,
    selectedEntries: diagnostics.selectedEntries,
    markerWindows: diagnostics.markerWindows,
    markerRows: diagnostics.markerRows,
    deletePlans: diagnostics.deletePlans,
    completed: diagnostics.completed === true,
  };
}

async function observeSqliteSessionWrite<T>(
  scope: Pick<ResolvedSqliteReadScope, "agentId" | "env" | "path">,
  operation: SqliteSessionWriteOperation,
  writer: "foreground" | "foreground-reentrant" | "worker",
  diagnostics: SqliteSessionWriteDiagnostics | undefined,
  run: (
    databaseOptions: OpenClawAgentDatabaseOptions,
    timing: AgentDatabaseWriteTiming,
    admitted: <Value>(fn: () => Promise<Value>) => Promise<Value>,
  ) => Promise<T>,
): Promise<T> {
  const databaseOptions = toDatabaseOptions(scope);
  assertAgentSessionWriteAdmission(databaseOptions, scope.agentId);
  const timing: AgentDatabaseWriteTiming = { operationLabel: operation };
  const storePath = resolveOpenClawAgentSqlitePath(databaseOptions);
  const startedAt = performance.now();
  const timingFields = (completedAt: number) => ({
    pid: process.pid,
    threadId,
    isMainThread,
    operation,
    ...(!timing.reentrant && timing.holderAtEnqueue
      ? { holderAtEnqueue: timing.holderAtEnqueue }
      : {}),
    ...(diagnostics?.caller ? { caller: describeSessionWriteCaller(diagnostics.caller) } : {}),
    ...(diagnostics?.kind ? { reclamationKind: diagnostics.kind } : {}),
    ...(diagnostics?.workerThreadId !== undefined
      ? { workerThreadId: diagnostics.workerThreadId }
      : {}),
    ...(diagnostics?.artifactPreparation
      ? { artifactPreparation: artifactPreparationLogFields(diagnostics.artifactPreparation) }
      : {}),
    elapsedMs: Math.round(completedAt - startedAt),
    ...(timing.backgroundDeferralMs !== undefined
      ? { backgroundDeferralMs: Math.round(timing.backgroundDeferralMs) }
      : {}),
    ...(timing.startedAt !== undefined && timing.finishedAt !== undefined
      ? {
          queueWaitMs: Math.round(timing.startedAt - startedAt),
          writerExecutionMs: Math.round(timing.finishedAt - timing.startedAt),
          completionDelayMs: Math.round(completedAt - timing.finishedAt),
          reentrant: timing.reentrant,
        }
      : {}),
  });
  const logFields = (completedAt: number) => ({
    agentId: scope.agentId,
    ...timingFields(completedAt),
    ...(diagnostics?.reclamationAdmission
      ? {
          reclamationAdmissionId: diagnostics.reclamationAdmission.admissionId,
          reclamationAdmissionReleaseCause: diagnostics.reclamationAdmission.releaseCause,
        }
      : {}),
    storePath,
  });
  let completedAt = startedAt;
  let outcome: "ok" | "error" = "ok";
  const admitted = <Value>(fn: () => Promise<Value>) => {
    assertAgentSessionWriteAdmission(databaseOptions, scope.agentId);
    return fn();
  };
  try {
    const result = await withSqliteReaderOwner(
      { operation, ownerKind: isMainThread ? "main" : "worker", actorId: threadId },
      () => run(databaseOptions, timing, admitted),
    );
    completedAt = performance.now();
    if (completedAt - startedAt >= SQLITE_SESSION_SLOW_WRITE_MS) {
      getChildLogger({ subsystem: "session-sqlite" }).warn(
        logFields(completedAt),
        "slow SQLite session write",
      );
    }
    return result;
  } catch (error) {
    outcome = "error";
    completedAt = performance.now();
    getChildLogger({ subsystem: "session-sqlite" }).warn(
      {
        ...logFields(completedAt),
        error: truncateUtf16Safe(
          formatErrorMessageWithCode(error),
          SQLITE_SESSION_WRITE_ERROR_MAX_CHARS,
        ),
      },
      "SQLite session write failed",
    );
    throw error;
  } finally {
    if (sessionWriteDiagnostics.hasSubscribers) {
      sessionWriteDiagnostics.publish({ ...timingFields(completedAt), writer, outcome });
    }
  }
}

export async function runExclusiveSqliteSessionWrite<T>(
  scope: Pick<ResolvedSqliteReadScope, "agentId" | "env" | "path">,
  fn: () => Promise<T>,
  operation: SqliteSessionWriteOperation,
  diagnostics?: SqliteSessionWriteDiagnostics,
  mode:
    | "foreground"
    | "foreground-reentrant"
    | "worker"
    | "background-worker"
    | AgentBackgroundWriteBudget = "foreground",
  signal?: AbortSignal,
): Promise<T> {
  const writer = typeof mode === "object" || mode === "background-worker" ? "worker" : mode;
  return observeSqliteSessionWrite(
    scope,
    operation,
    writer,
    diagnostics,
    (databaseOptions, timing, admitted) =>
      writer === "worker"
        ? runOpenClawAgentWorkerWrite(
            databaseOptions,
            () => admitted(fn),
            timing,
            signal,
            typeof mode === "object"
              ? mode
              : mode === "background-worker" || operation === "session.history.free-pages"
                ? "background"
                : undefined,
          )
        : runOpenClawAgentWriteAdmission(
            databaseOptions,
            () => admitted(fn),
            writer === "foreground-reentrant",
            timing,
            signal,
          ),
  );
}

export async function runGroupedSqliteSessionWrite<Member, T>(
  scope: Pick<ResolvedSqliteReadScope, "agentId" | "env" | "path">,
  member: Member,
  fn: (following: Iterable<Member>) => Promise<T>,
  operation: SqliteSessionWriteOperation,
  options: {
    groupKind: string;
    caller: "session-entry.patch.group";
    diagnostics?: SqliteSessionWriteDiagnostics;
    reentrant?: boolean;
    isSettled?: (member: Member) => boolean;
  },
): Promise<T> {
  const writer = options.reentrant ? "foreground-reentrant" : "foreground";
  return observeSqliteSessionWrite(
    scope,
    operation,
    writer,
    options.diagnostics,
    (databaseOptions, timing, admitted) =>
      runOpenClawAgentGroupedWrite(
        databaseOptions,
        member,
        (following) =>
          options.isSettled?.(member) ? fn(following) : admitted(() => fn(following)),
        {
          groupKind: options.groupKind,
          caller: options.caller,
          timing,
          reentrant: options.reentrant,
        },
      ),
  );
}

export function resolveSqliteTranscriptArchiveDirectory(
  scope: Pick<ResolvedSqliteReadScope, "agentId" | "env" | "ownerStorePath" | "path">,
): string {
  const storePath =
    scope.ownerStorePath ?? resolveOpenClawAgentSqlitePath(toDatabaseOptions(scope));
  return resolveSessionArtifactDirectory(storePath);
}

export function assertSqliteTranscriptWriteIdentity<
  T extends Pick<SessionTranscriptWriteScope, "sessionId" | "sessionKey">,
>(scope: T): asserts scope is T & { sessionId: string; sessionKey: string } {
  if (typeof scope.sessionId !== "string" || !scope.sessionId) {
    throw new Error(
      `Cannot resolve SQLite transcript scope without a session id: ${scope.sessionKey}`,
    );
  }
  if (typeof scope.sessionKey !== "string" || !scope.sessionKey) {
    throw new Error(
      `Cannot resolve SQLite transcript scope without a session key: ${scope.sessionId}`,
    );
  }
}

export function resolveSqliteTranscriptScope(
  scope: Pick<
    SessionTranscriptWriteScope,
    "agentId" | "env" | "sessionId" | "sessionKey" | "storePath"
  >,
  readSource?: SessionEntryReadSource,
): ResolvedTranscriptScope {
  assertSqliteTranscriptWriteIdentity(scope);
  return {
    ...resolveSqliteScope(
      { ...scope, sessionKey: scope.sessionKey },
      undefined,
      readSource ? { ...readSource, shared: true } : undefined,
    ),
    sessionId: scope.sessionId,
  };
}

export function resolveSqliteWriteAdmissionScope(
  scope: SqliteScopeInput & { sessionKey: string },
): (ResolvedSqliteReadScope & { path: string; shared?: boolean }) | undefined {
  const { effectiveAgentId, effectiveStorePath, effectiveEnv, explicitIncognito } =
    resolveSqliteDatabaseScopeIdentity(scope);
  const target: ResolvedSqliteStoreTarget | undefined = effectiveStorePath
    ? (explicitIncognito ?? resolveUnsuffixedSqliteTargetFromSessionStorePath(effectiveStorePath))
    : undefined;
  if (target && !target.agentId && !target.shared) {
    return undefined;
  }
  const agentId = effectiveAgentId ?? target?.agentId ?? normalizeAgentId(scope.defaultAgentId);
  return {
    agentId,
    env: effectiveEnv,
    path: target?.path ?? resolveOpenClawAgentSqlitePath({ agentId, env: effectiveEnv }),
    ...(target?.shared ? { shared: true } : {}),
  };
}

export function captureSqliteSessionWriteEnvironment(source = process.env): NodeJS.ProcessEnv {
  const env = pickConfigEnvValues(source, writeEnvironmentKeys);
  env.OPENCLAW_STATE_DIR = resolveStateDir(env);
  if (isStateRuntimeSchemaReadyAtPath(resolveOpenClawStateSqlitePath(env))) {
    return env;
  }
  const initializationEnv = cloneEnvWithPlatformSemantics(source);
  initializationEnv.OPENCLAW_STATE_DIR = env.OPENCLAW_STATE_DIR;
  return initializationEnv;
}

export function withPreparedSqliteScope<T>(
  scope: SqliteScopeInput & { sessionKey: string },
  run: (resolved: ResolvedSqliteScope, sharedWriteReserved: boolean) => T | Promise<T>,
  signal?: AbortSignal,
  reserveSharedWrite?: true,
): T | Promise<T> {
  signal?.throwIfAborted();
  const captured = { ...scope, env: captureSqliteSessionWriteEnvironment(scope.env) };
  if (!isMainThread) {
    return run(resolveSqliteScope(captured), false);
  }
  const { effectiveStorePath, explicitIncognito } = resolveSqliteDatabaseScopeIdentity(captured);
  const target: ResolvedSqliteStoreTarget | undefined = effectiveStorePath
    ? (explicitIncognito ?? resolveUnsuffixedSqliteTargetFromSessionStorePath(effectiveStorePath))
    : undefined;
  if (!effectiveStorePath || target?.agentId) {
    return run(resolveSqliteScope(captured, undefined, target), false);
  }
  if (reserveSharedWrite && target?.shared) {
    return runOpenClawAgentPathWriteAdmission(
      target.path,
      async (_identity, assertCurrent) => {
        const prepared = await prepareSqliteScopeTarget(captured, signal);
        const resolved = resolveSqliteScope(captured, undefined, prepared);
        assertCurrent();
        return run(resolved, true);
      },
      true,
      undefined,
      signal,
    );
  }
  return prepareSqliteScopeTarget(captured, signal).then((prepared) =>
    run(resolveSqliteScope(captured, undefined, prepared), false),
  );
}

export function captureLifecycleDatabaseScope<T extends ResolvedSqliteReadScope>(
  scope: T,
): T & { env: NodeJS.ProcessEnv; path: string } {
  const env = { ...(scope.env ?? process.env) };
  env.OPENCLAW_STATE_DIR = resolveStateDir(env);
  return {
    ...scope,
    env,
    path: resolveOpenClawAgentSqlitePath(toDatabaseOptions({ ...scope, env })),
  };
}

export function formatLegacySqliteSessionMarkerForScope(scope: ResolvedTranscriptScope): string {
  return formatSqliteSessionFileMarker({
    agentId: scope.agentId,
    sessionId: scope.sessionId,
    storePath: scope.path ?? resolveOpenClawAgentSqlitePath(toDatabaseOptions(scope)),
  });
}
