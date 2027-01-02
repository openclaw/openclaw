import { channel as diagnosticsChannel } from "node:diagnostics_channel";
import path from "node:path";
import { getHeapStatistics } from "node:v8";
import { workerData } from "node:worker_threads";
import { decodeAgentDatabaseReaderRequest } from "../../infra/agent-database-readers.js";
import {
  installDatabaseEngineSelection,
  type DatabaseEngineSelection,
} from "../../infra/database-engine/context.js";
import type {
  UsageCostWorkerInput,
  UsageCostWorkerReply,
} from "../../infra/session-cost-usage-worker.types.js";
import { sqliteErrorCode, sqlitePrimaryResultCode } from "../../infra/sqlite-error-diagnostics.js";
import type { PostgresOperationTrace } from "../../infra/sqlite-reader-lifecycle.js";
import { serveOwnedWorkerTasks } from "../../infra/worker-task-server.js";
import { cloneEnvWithPlatformSemantics } from "../config-env-vars.js";
import type { SessionIdentityEvidenceResult } from "./session-accessor.sqlite-entry-availability.js";
import { isSessionHistoryReadOperation } from "./session-history-read-operation-kind.js";
import { readSharedClockMs } from "./session-history-read-spans.js";
import { encodeSessionTranscriptRequestError } from "./session-history-worker-errors.js";
import type { SessionTranscriptMaintenanceRead } from "./session-transcript-hydration.types.js";
import { withSessionTranscriptProjectionReceipt } from "./session-transcript-projection-facts-scope.js";
import type { SessionResetRecallWorkerInput } from "./session-transcript-worker-read.types.js";
import {
  closeIdleHistoryDatabaseScopes,
  withHistoryDatabase,
  pruneClosedHistoryDatabaseScopes,
} from "./session-transcript-worker-scopes.js";
import type {
  SessionTranscriptWorkerRequest,
  SessionTranscriptWorkerReply,
  SessionTranscriptWorkerValues,
} from "./session-transcript-worker.types.js";

type TranscriptReply = SessionTranscriptWorkerReply<keyof SessionTranscriptWorkerValues>;
type CorpusRequest = Extract<SessionTranscriptWorkerRequest, { kind: "session-corpus-inventory" }>;

export async function readSessionTranscriptCorpusInventory(
  scope: CorpusRequest["scope"],
  options: CorpusRequest["options"],
  artifacts: CorpusRequest["artifacts"],
  databasePath: string,
  continuation?: CorpusRequest["continuation"],
) {
  const [
    { listSessionEntriesReadOnly },
    { listSessionTranscriptArchivesReadOnly, listSessionTranscriptInstances },
    { readTranscriptStatsBatchReadOnlySync },
    { projectSessionTranscriptCorpusEntries },
  ] = await Promise.all([
    import("./session-accessor.sqlite-entry-list.read.js"),
    import("./session-history-read.js"),
    import("./session-accessor.sqlite-transcript-stats-read.js"),
    import("../../../packages/memory-host-sdk/src/host/session-transcript-corpus.worker.js"),
  ]);
  const database = { agentId: scope.normalizedAgentId, env: scope.env, storePath: databasePath };
  const list = { ...database, hydrateSkillPromptRefs: false, projection: "list" } as const;
  const sessionEntries = listSessionEntriesReadOnly({ ...list, clone: false }, { continuation });
  const instanceScope = { ...list, includeParticipants: false, readConsistency: "latest" } as const;
  const retainedInstances = options.includeRetainedSqlite
    ? listSessionTranscriptInstances(instanceScope, {}, continuation)
    : [];
  const retainedIds = new Set(retainedInstances.map((instance) => instance.sessionId));
  const activeIds = new Set<string>();
  for (const { entry } of sessionEntries) {
    const id = entry.sessionId?.trim();
    if (id && !retainedIds.has(id)) {
      activeIds.add(id);
    }
  }
  const activeInstances = activeIds.size
    ? listSessionTranscriptInstances(
        instanceScope,
        { includeAllWindows: true, sessionIds: [...activeIds] },
        continuation,
      )
    : [];
  return projectSessionTranscriptCorpusEntries(scope, options, artifacts, sessionEntries, {
    retainedInstances,
    ownershipInstances: [...retainedInstances, ...activeInstances],
    archives: listSessionTranscriptArchivesReadOnly({
      ...database,
      archiveNames: artifacts.map((artifact) => path.basename(artifact.path)),
    }),
    readStats: (sessionId, sessionKey) =>
      readTranscriptStatsBatchReadOnlySync([
        { ...database, sessionId, ...(sessionKey ? { sessionKey } : {}) },
      ])[0],
  });
}

export async function readSessionResetRecallCutoffInProcess(
  scope: SessionResetRecallWorkerInput["scope"],
): Promise<SessionTranscriptWorkerValues["session-reset-recall"]["cutoff"]> {
  const [{ readTranscriptExportSnapshotReadOnlySync }, { resolveSessionResetRecallCutoff }] =
    await Promise.all([
      import("./session-accessor.sqlite-export-read.js"),
      import("../../../packages/memory-host-sdk/src/host/session-reset-recall.js"),
    ]);
  const snapshot = readTranscriptExportSnapshotReadOnlySync(scope, {
    projection: "reset-boundary",
  });
  return snapshot ? resolveSessionResetRecallCutoff(snapshot.events) : { state: "invalid" };
}

function isSessionReadProtocolRace(error: unknown): boolean {
  const code = sqliteErrorCode(error);
  return (
    code === "SQLITE_PROTOCOL" ||
    (code === "ERR_SQLITE_ERROR" && sqlitePrimaryResultCode(error) === 15)
  );
}

const diagnosticMaintenanceOperations = new Set<SessionTranscriptMaintenanceRead["operation"]>([
  "code-mode-store",
  "custom-branch",
  "identity",
  "nested-activity",
  "previous",
  "suffix",
  "version",
]);

const startup: { databaseEngineSelection?: DatabaseEngineSelection } | undefined = workerData;
if (startup?.databaseEngineSelection) {
  installDatabaseEngineSelection(startup.databaseEngineSelection);
}

let releaseReadValidation:
  | typeof import("../../state/openclaw-agent-db-validation-cache.js").releaseOpenClawAgentDatabaseReadValidation
  | undefined;
const memoryPressure = diagnosticsChannel("openclaw.memory.critical");

export const startHostedWorker = serveOwnedWorkerTasks(
  async (input, channel, control): Promise<TranscriptReply | UsageCostWorkerReply> => {
    // SAFETY: The paired runtime constructs this request; the SQLite snapshot validates admission.
    const request = input as SessionTranscriptWorkerRequest | UsageCostWorkerInput;
    const history = "database" in request ? request : undefined;
    const readStartedAt = history?.timed ? readSharedClockMs() : undefined;
    const postgres: PostgresOperationTrace | undefined = history?.postgresTrace
      ? { trace: history.postgresTrace, batch: { statements: [], dropped: 0 } }
      : undefined;
    const stampReply = (reply: TranscriptReply): TranscriptReply =>
      readStartedAt === undefined
        ? reply
        : {
            ...reply,
            readAt: {
              startedAt: readStartedAt,
              endedAt: readSharedClockMs(),
              ...(postgres?.used ? { postgres: postgres.batch } : {}),
            },
          };
    const heap = process.versions.bun ? undefined : getHeapStatistics();
    if (heap && heap.used_heap_size >= heap.heap_size_limit * 0.8) {
      memoryPressure.publish(undefined);
    }
    releaseReadValidation ??= (await import("../../state/openclaw-agent-db-validation-cache.js"))
      .releaseOpenClawAgentDatabaseReadValidation;
    if (request.kind === "transcript-match") {
      request.request.diagnostics = {
        caller: request.request.caller,
        selector: request.request.match.kind,
        outcome: "incomplete",
        rowsVisited: 0,
        projectedRows: 0,
        identityRows: 0,
        coldRows: 0,
      };
    }
    if (request.kind === "cli-process-history") {
      if (!channel) {
        throw new Error("Process-held history requires its host reader channel");
      }
      const { readProcessHeldCliHistoryInWorker } =
        await import("../../gateway/cli-session-history.process-held.worker.js");
      return {
        ok: true,
        value: await readProcessHeldCliHistoryInWorker(request.request, channel),
      };
    }
    if (request.kind === "sqlite-target") {
      const { resolveSqliteTargetFromSessionStorePath } =
        await import("./session-sqlite-target.js");
      return {
        ok: true,
        value: { target: resolveSqliteTargetFromSessionStorePath(request.storePath, request) },
      };
    }
    if (request.kind === "usage-cost") {
      const { executeUsageCostWorker, usageCostWorkerFailure } =
        await import("../../infra/session-cost-usage-worker.js");
      try {
        if (!channel) {
          throw new Error("Usage cost worker requires its host channel");
        }
        const closed = new Map<string, UsageCostWorkerInput["databases"][number]>();
        const value = await executeUsageCostWorker(
          request,
          channel,
          control,
          async (database, read) => {
            closed.delete(JSON.stringify(database));
            const operation = `usage.${request.operation.kind}`;
            const result = await withHistoryDatabase(database, operation, read);
            const retired = result.closedHistoryDatabase;
            if (retired) {
              closed.set(JSON.stringify(retired), retired);
            }
            return result.value;
          },
        );
        return { ok: true, value, closedDatabases: [...closed.values()] };
      } catch (error) {
        return usageCostWorkerFailure(error);
      }
    }
    const readRequest = async (): Promise<
      SessionTranscriptWorkerValues[keyof SessionTranscriptWorkerValues]
    > => {
      if (request.kind === "transcript-search") {
        if (!channel) {
          throw new Error("Transcript search requires its host channel");
        }
        const { searchSessionTranscriptsReadOnlySync, searchSessionTranscriptsFiltered } =
          await import("./session-transcript-search.worker.js");
        const options = {
          ...request.database,
          env: cloneEnvWithPlatformSemantics(request.params.env ?? process.env),
        };
        const result = request.params.filterCandidates
          ? await searchSessionTranscriptsFiltered(request.params, options, channel, () =>
              control.throwIfCancelled(),
            )
          : searchSessionTranscriptsReadOnlySync(request.params, options);
        return { kind: request.kind, result };
      }
      if (isSessionHistoryReadOperation(request)) {
        const { prepareSessionHistoryReadOperation } =
          await import("./session-history-read-operation.worker.js");
        const execute = await prepareSessionHistoryReadOperation(request);
        return execute();
      }
      if (request.kind === "session-cleanup") {
        const { readSessionCleanupSnapshot } = await import("./cleanup-service-read.worker.js");
        return readSessionCleanupSnapshot(request);
      }
      if (request.kind === "lifecycle-artifact-plan") {
        const { readSessionLifecycleArtifactCleanup } =
          await import("./session-accessor.sqlite-lifecycle-artifacts.js");
        const { withOpenClawAgentDatabaseReadOnly } =
          await import("../../state/openclaw-agent-db-readonly.js");
        const result = withOpenClawAgentDatabaseReadOnly(
          (database) =>
            readSessionLifecycleArtifactCleanup(database, request.input, request.expectedSource),
          { ...request.database, env: request.env },
        );
        return {
          kind: request.kind,
          plan: result.found ? result.value : { entries: [], deletePlans: [] },
          diagnostics: request.input.diagnostics,
        };
      }
      if (request.kind === "prewarm") {
        await Promise.all([
          import("../../gateway/session-history-worker-reader.js"),
          import("../../gateway/chat-history-page-kernel.js"),
          import("../../gateway/chat-history-response-page.js"),
          import("../../gateway/session-history-snapshot.js"),
        ]);
        const { withOpenClawAgentDatabaseReadOnly } =
          await import("../../state/openclaw-agent-db-readonly.js");
        const opened = withOpenClawAgentDatabaseReadOnly(() => undefined, {
          ...request.database,
          env: cloneEnvWithPlatformSemantics(request.env),
        });
        if (!opened.found && opened.reason !== "database-missing") {
          throw new Error(`Session history prewarm admission unavailable: ${opened.reason}`);
        }
        return { kind: "prewarm" as const };
      }
      if (request.kind === "historical-eviction-candidates") {
        const { withOpenClawAgentDatabaseReadOnly } =
          await import("../../state/openclaw-agent-db-readonly.js");
        const { runSqliteReadSnapshotSync } = await import("../../infra/sqlite-transaction.js");
        const {
          readHistoricalSessionIdsInDatabase,
          readDiskEvictableArchivedSessionBatchInDatabase,
        } = await import("./session-history-eviction-candidates.js");
        const result = withOpenClawAgentDatabaseReadOnly(
          (database) =>
            runSqliteReadSnapshotSync(database.db, () =>
              "archived" in request
                ? {
                    batch: readDiskEvictableArchivedSessionBatchInDatabase(
                      database,
                      request.archived,
                    ),
                  }
                : { sessionIds: readHistoricalSessionIdsInDatabase({ ...request, database }) },
            ),
          { ...request.database, env: request.env },
        );
        if (!result.found) {
          if ("archived" in request && result.reason === "database-missing") {
            return {
              kind: "historical-eviction-candidates",
              batch: { candidates: [], exhausted: true },
            };
          }
          throw new Error(`SQLite history eviction cannot read its database: ${result.reason}`);
        }
        return { kind: "historical-eviction-candidates" as const, ...result.value };
      }
      if (request.kind === "session-pending-archives") {
        const { withOpenClawAgentDatabaseReadOnly } =
          await import("../../state/openclaw-agent-db-readonly.js");
        const { hasPendingSessionTranscriptArchives } =
          await import("./session-accessor.sqlite-archive-store-kernel.js");
        const result = withOpenClawAgentDatabaseReadOnly(hasPendingSessionTranscriptArchives, {
          ...request.database,
          env: cloneEnvWithPlatformSemantics(request.env),
        });
        return {
          kind: "session-pending-archives" as const,
          pending: result.found && result.value,
        };
      }
      if (request.kind === "transcript-stats-batch") {
        const { readTranscriptStatsBatchReadOnlySync } =
          await import("./session-accessor.sqlite-transcript-stats-read.js");
        return {
          kind: request.kind,
          stats: readTranscriptStatsBatchReadOnlySync(
            request.sessionIds.map((sessionId) => ({
              ...request.database,
              storePath: request.database.path,
              sessionId,
              env: request.env,
            })),
          ),
        };
      }
      if (request.kind === "session-transcript-instances") {
        const { listSessionTranscriptInstances } = await import("./session-history-read.js");
        return {
          kind: request.kind,
          instances: listSessionTranscriptInstances(
            {
              ...request.scope,
              storePath: request.database.path,
              env: cloneEnvWithPlatformSemantics(request.scope.env ?? process.env),
            },
            request.options,
            request.continuation,
          ),
        };
      }
      if (request.kind === "memory-session-targets") {
        const { readMemorySessionTargets } = await import("./session-memory-targets.js");
        return {
          kind: request.kind,
          targets: readMemorySessionTargets(
            { ...request.params, env: cloneEnvWithPlatformSemantics(request.params.env) },
            request.continuation,
          ),
        };
      }
      if (request.kind === "session-archive-inventory") {
        const { listSessionTranscriptArchivesReadOnly } = await import("./session-history-read.js");
        return {
          kind: request.kind,
          archives: listSessionTranscriptArchivesReadOnly({
            ...request,
            env: cloneEnvWithPlatformSemantics(request.env ?? process.env),
          }),
        };
      }
      if (request.kind === "session-corpus-inventory") {
        return {
          kind: request.kind,
          entries: await readSessionTranscriptCorpusInventory(
            { ...request.scope, env: cloneEnvWithPlatformSemantics(request.scope.env) },
            request.options,
            request.artifacts,
            request.database.path,
            request.continuation,
          ),
        };
      }
      if (request.kind === "session-archive-presence") {
        const { readTranscriptArchivePresenceInWorker } =
          await import("./session-accessor.sqlite-archive-read.js");
        return {
          kind: "session-archive-presence" as const,
          registered: await readTranscriptArchivePresenceInWorker({
            ...request,
            env: cloneEnvWithPlatformSemantics(request.env),
          }),
        };
      }
      if (request.kind === "session-archive-pruning") {
        const { readSessionArchivePruningInWorker } =
          await import("./session-history-archive-pruning.worker.js");
        return {
          kind: "session-archive-pruning" as const,
          result: readSessionArchivePruningInWorker(request),
        };
      }
      if (request.kind === "session-maintenance-usage") {
        const { withOpenClawAgentDatabaseReadOnly } =
          await import("../../state/openclaw-agent-db-readonly.js");
        const { readSessionEntryCount } =
          await import("./session-accessor.sqlite-entry-inventory.js");
        const count = withOpenClawAgentDatabaseReadOnly(
          (database) => readSessionEntryCount(database, { includeArchived: false }),
          { ...request.database, env: cloneEnvWithPlatformSemantics(request.env) },
        );
        if (!count.found) {
          throw new Error("Session maintenance usage could not read the database");
        }
        const diskBytes = request.measureDisk
          ? (
              await (
                await import("./disk-budget-files.js")
              ).readSessionPhysicalDiskUsage(request.storePath)
            ).totalBytes
          : undefined;
        return { kind: request.kind, unarchived: count.value, diskBytes };
      }
      if (request.kind === "cold-store-idle") {
        const { isColdStoreIdle } = await import("./session-cold-storage-selection.js");
        return {
          kind: request.kind,
          idle: isColdStoreIdle(
            { ...request.database, env: cloneEnvWithPlatformSemantics(request.env) },
            request,
            () => control.throwIfCancelled(),
          ),
        };
      }
      if (request.kind === "cold-metadata" || request.kind === "cold-storage-inventory") {
        const cold = await import("./session-cold-storage-read.worker.js");
        const options = { ...request.database, env: cloneEnvWithPlatformSemantics(request.env) };
        return request.kind === "cold-metadata"
          ? cold.readSessionColdMetadataInWorker(options, request.sessionId, request.readCustody)
          : {
              kind: request.kind,
              ...cold.readSessionColdStorageInventoryInWorker(options, request.detachPreview),
            };
      }
      if (request.kind === "session-target-prepare" || request.kind === "session-store-target") {
        const { readSessionStoreTargetWorkerRequest } =
          await import("./session-store-target.worker.js");
        return readSessionStoreTargetWorkerRequest(request);
      }
      if (request.kind === "session-retirement-read") {
        const { readSessionRetirementInWorker } =
          await import("./session-retirement-read.worker.js");
        return { kind: request.kind, result: readSessionRetirementInWorker(request) };
      }
      if (request.kind === "session-exact-entries") {
        const { readExactSessionEntriesWithLifecycleAsync } =
          await import("./session-entry-read.worker.js");
        request.env = cloneEnvWithPlatformSemantics(request.env);
        return readExactSessionEntriesWithLifecycleAsync(request, control.signal);
      }
      if (request.kind === "session-row-facts") {
        const [{ readSessionRowDatabaseFacts }, title] = await Promise.all([
          import("./session-entry-read.worker.js"),
          request.transcript
            ? Promise.all([
                import("../../gateway/session-transcript-title-reader.worker.js"),
                import("../../gateway/derive-goal-session-title.js"),
              ])
            : undefined,
        ]);
        return readSessionRowDatabaseFacts(
          request,
          title &&
            ((scope) =>
              title[1].deriveGoalSessionTitle(
                title[0].readSessionTitleFieldsFromTranscript(scope).firstUserMessage,
                { plainText: true },
              ) ?? null),
        );
      }
      if (request.kind === "session-entry-current") {
        const { readSessionEntryCurrentFacts } =
          await import("./session-entry-current-admission.worker.js");
        return readSessionEntryCurrentFacts(request);
      }
      if (request.kind === "session-target-inventory") {
        const { readSessionStoreTargetInventory } =
          await import("./session-store-target-inventory.js");
        return readSessionStoreTargetInventory(request.request);
      }
      if (request.kind === "combined-store-topology") {
        const { readCombinedSessionStoreTopology } =
          await import("./combined-store-topology.worker.js");
        return readCombinedSessionStoreTopology(request.request);
      }
      if (request.kind === "session-identity-evidence") {
        const { withOpenClawAgentDatabaseReadOnly } =
          await import("../../state/openclaw-agent-db-readonly.js");
        const { readSessionIdentityEvidenceInDatabase } =
          await import("./session-accessor.sqlite-entry-availability.js");
        const { readWithCanonicalSessionReaderContinuation } =
          await import("./session-canonical-key.js");
        const result = withOpenClawAgentDatabaseReadOnly(
          (database) =>
            readWithCanonicalSessionReaderContinuation(database, request.continuation, () =>
              readSessionIdentityEvidenceInDatabase(database, request.identities),
            ),
          { ...request.database, env: cloneEnvWithPlatformSemantics(request.env) },
        );
        const evidence: SessionIdentityEvidenceResult[] = result.found
          ? result.value
          : request.identities.map(() =>
              result.reason === "database-missing"
                ? { status: "absent" }
                : { status: "unknown", reason: result.reason },
            );
        return { kind: "session-identity-evidence" as const, evidence };
      }
      if (request.kind === "session-entry-read") {
        const { readSessionEntryResult } = await import("./session-entry-read-result.worker.js");
        return readSessionEntryResult(request);
      }
      if (request.kind === "transcript-report") {
        const { readSessionTranscriptReportInWorker } =
          await import("./session-cold-storage-read.worker.js");
        return {
          kind: "transcript-report" as const,
          result: readSessionTranscriptReportInWorker(request),
        };
      }
      if (request.kind === "session-runtime-target") {
        const { readSessionRuntimeTargetWorkerRequest } =
          await import("./session-runtime-target-read.worker.js");
        return readSessionRuntimeTargetWorkerRequest(request);
      }
      if (request.kind === "session-entry-list") {
        const { readSessionEntryList } = await import("./session-entry-list.worker.js");
        return {
          kind: "session-entry-list" as const,
          ...readSessionEntryList(request),
        };
      }
      if (request.kind === "session-store-projection") {
        if (!channel) {
          throw new Error("Session store projection requires its host channel");
        }
        const { readSessionStoreProjection } = await import("./session-entry-list.worker.js");
        return readSessionStoreProjection(
          request,
          async (entries) => {
            const response = await channel.request(entries);
            response.consumed();
          },
          control,
        );
      }
      if (request.kind === "session-store-summary") {
        const { readSessionStoreSummaryReadOnly } =
          await import("./session-accessor.sqlite-summary.js");
        return {
          kind: "session-store-summary" as const,
          summary: readSessionStoreSummaryReadOnly(
            {
              agentId: request.database.agentId,
              storePath: request.database.path,
              env: cloneEnvWithPlatformSemantics(request.env),
            },
            request,
          ),
        };
      }
      if (request.kind === "voice-sessions") {
        const { readOpenVoiceSessions } =
          await import("../../talk/client-voice-session-lookup.worker.js");
        return readOpenVoiceSessions({ ...request.database, env: request.env }, request.request);
      }
      if (request.kind === "session-membership-facts") {
        const { withOpenClawAgentDatabaseReadOnly } =
          await import("../../state/openclaw-agent-db-readonly.js");
        const { readSessionMembershipFactsInDatabase } =
          await import("./session-membership-facts.js");
        const { readWithCanonicalSessionReaderContinuation } =
          await import("./session-canonical-key.js");
        const result = withOpenClawAgentDatabaseReadOnly(
          (database) =>
            readWithCanonicalSessionReaderContinuation(database, request.continuation, () =>
              readSessionMembershipFactsInDatabase(database, request.sessionKeys, request.seed),
            ),
          { ...request.database, env: cloneEnvWithPlatformSemantics(request.env) },
        );
        if (!result.found && result.reason !== "database-missing") {
          throw new Error(`Session membership read unavailable: ${result.reason}`);
        }
        return result.found
          ? result.value
          : { kind: "session-membership-facts" as const, facts: [] };
      }
      if (request.kind === "projection-scan") {
        const { withOpenClawAgentDatabaseReadOnly } =
          await import("../../state/openclaw-agent-db-readonly.js");
        const { scanTranscriptIndexPages } =
          await import("./session-transcript-index-scan.worker.js");
        const result = withOpenClawAgentDatabaseReadOnly(
          ({ db }) => scanTranscriptIndexPages(db, request.after),
          { ...request.database, env: request.env },
        );
        if (!result.found) {
          throw new Error(`Transcript index scan unavailable: ${result.reason}`);
        }
        return { kind: "projection-scan" as const, page: result.value };
      }
      if (request.kind === "projection-status") {
        const { withOpenClawAgentDatabaseReadOnly } =
          await import("../../state/openclaw-agent-db-readonly.js");
        const { sessionTranscriptIndexNeedsReconcile } =
          await import("./session-transcript-index.js");
        const result = withOpenClawAgentDatabaseReadOnly(
          ({ db }) => sessionTranscriptIndexNeedsReconcile(db, request.sessionId),
          { ...request.database, env: request.env },
        );
        return result.found && result.value;
      }
      if (request.kind === "session-members") {
        const { withOpenClawAgentDatabaseReadOnly } =
          await import("../../state/openclaw-agent-db-readonly.js");
        const { readSessionMembersInDatabase } = await import("./session-sharing-store.kernel.js");
        const { readWithCanonicalSessionReaderContinuation } =
          await import("./session-canonical-key.js");
        const result = withOpenClawAgentDatabaseReadOnly(
          (database) =>
            readWithCanonicalSessionReaderContinuation(database, request.continuation, () =>
              readSessionMembersInDatabase(database, request.sessionKey),
            ),
          { ...request.database, env: request.env },
        );
        return {
          kind: "session-members" as const,
          ...(result.found ? result.value : { entry: undefined, members: [] }),
        };
      }
      if (request.kind === "session-reactions") {
        const { withOpenClawAgentDatabaseReadOnly } =
          await import("../../state/openclaw-agent-db-readonly.js");
        const { listSessionReactionsInDatabase } = await import("./session-reaction-store.read.js");
        const result = withOpenClawAgentDatabaseReadOnly(
          (database) => listSessionReactionsInDatabase(database, request.sessionKey, request),
          { ...request.database, env: request.env },
        );
        return { kind: "session-reactions" as const, reactions: result.found ? result.value : {} };
      }
      if (request.kind === "session-suggestions") {
        const { withOpenClawAgentDatabaseReadOnly } =
          await import("../../state/openclaw-agent-db-readonly.js");
        const { listSessionSuggestionsInDatabase } =
          await import("./session-suggestion-store.kernel.js");
        const result = withOpenClawAgentDatabaseReadOnly(
          (database) =>
            listSessionSuggestionsInDatabase(database, request.sessionKey, request.params),
          { ...request.database, env: request.env },
        );
        return {
          kind: "session-suggestions" as const,
          suggestions: result.found ? result.value : [],
        };
      }
      if (request.kind === "session-pending-input-history") {
        const { readPendingInputHistoryInWorker } =
          await import("./session-pending-input-history-read.worker.js");
        return {
          kind: "session-pending-input-history",
          snapshot: readPendingInputHistoryInWorker(request),
        };
      }
      if (request.kind === "conversation-bindings") {
        const { withOpenClawAgentDatabaseReadOnly } =
          await import("../../state/openclaw-agent-db-readonly.js");
        const { selectConversationBindingFacts } =
          await import("./conversation-binding-facts.worker.js");
        const read = withOpenClawAgentDatabaseReadOnly(
          (database) => selectConversationBindingFacts(database, request.conversationRefs),
          { ...request.database, env: cloneEnvWithPlatformSemantics(request.env) },
        );
        return {
          kind: "conversation-bindings",
          snapshot: read.found
            ? read.value
            : {
                catalogues: [],
                associations: [],
                windows: [],
                nodes: [],
              },
        };
      }
      if (request.kind === "conversation-rows") {
        const { withOpenClawAgentDatabaseReadOnly } =
          await import("../../state/openclaw-agent-db-readonly.js");
        const { selectConversationRowsFromDatabase } =
          await import("./session-accessor.sqlite-conversation-read.js");
        const read = withOpenClawAgentDatabaseReadOnly(
          (database) => selectConversationRowsFromDatabase(database, request.query),
          { ...request.database, env: cloneEnvWithPlatformSemantics(request.env) },
        );
        return { kind: "conversation-rows", rows: read.found ? read.value : [] };
      }
      if (request.kind === "conversation-delivery") {
        const { withOpenClawAgentDatabaseReadOnly } =
          await import("../../state/openclaw-agent-db-readonly.js");
        const { readConversationDeliveryInDatabase } =
          await import("./conversation-delivery-store.kernel.js");
        const result = withOpenClawAgentDatabaseReadOnly(
          (database) => readConversationDeliveryInDatabase(database, request.lookup),
          { ...request.database, env: cloneEnvWithPlatformSemantics(request.env) },
        );
        return { kind: "conversation-delivery", record: result.found ? result.value : undefined };
      }
      if (request.kind === "session-progress-card") {
        const { withOpenClawAgentDatabaseReadOnly } =
          await import("../../state/openclaw-agent-db-readonly.js");
        const { readSessionProgressCard } =
          await import("../../session-cards/progress-card-store.js");
        const result = withOpenClawAgentDatabaseReadOnly(
          (database) => readSessionProgressCard(database.db, request.sessionKey),
          { ...request.database, env: request.env },
        );
        return {
          kind: "session-progress-card" as const,
          card: result.found ? result.value : null,
        };
      }
      if (request.kind === "session-row-presence") {
        const { loadSessionEntryReadOnlyInScope } =
          await import("./session-accessor.sqlite-exact-read.js");
        return (
          loadSessionEntryReadOnlyInScope({ ...request.scope, projection: "list" }) !== undefined
        );
      }
      if (request.kind === "session-entries") {
        const { deliverSessionMemoryEntries } = await import("./session-memory-entry.worker.js");
        return await deliverSessionMemoryEntries(request.entries, channel, control);
      }
      const { runWithSessionTranscriptReadFence } =
        await import("./session-transcript-read-fence.js");
      return await runWithSessionTranscriptReadFence(
        request.admission,
        async (): Promise<SessionTranscriptWorkerValues[keyof SessionTranscriptWorkerValues]> => {
          if (request.kind === "session-activity-summary-source") {
            const { readActivitySummaryBatch } =
              await import("../../gateway/session-activity-summary-source.worker.js");
            return {
              kind: "session-activity-summary-source" as const,
              source: readActivitySummaryBatch(request),
            };
          }
          if (request.kind === "compaction-preparation") {
            const { readPreparedSessionCompaction } =
              await import("./session-compaction-prepared.worker.js");
            return readPreparedSessionCompaction(request, control);
          }
          if (
            request.kind === "transcript-hydration" ||
            request.kind === "transcript-maintenance" ||
            request.kind === "current-turn-entry" ||
            request.kind === "recent-active-events" ||
            request.kind === "latest-active-message"
          ) {
            const { readSessionTranscriptHydrationRequest } =
              await import("./session-transcript-hydration-read.worker.js");
            return readSessionTranscriptHydrationRequest(request, channel, control);
          }
          if (request.kind === "history-page") {
            const { readSessionHistoryRequest } =
              await import("../../gateway/session-history-worker-reader.js");
            return readSessionHistoryRequest(request.request, {
              ...request.target,
              database: request.database,
            });
          }
          return { cutoff: await readSessionResetRecallCutoffInProcess(request.scope) };
        },
      );
    };
    for (let attempt = 0; ; attempt++) {
      try {
        return stampReply(
          "database" in request
            ? await withHistoryDatabase(
                request.database,
                request.kind === "history-page"
                  ? request.request.kind === "summary"
                    ? `history.${request.request.params.query.kind}`
                    : `history.${request.request.kind}`
                  : request.kind === "transcript-hydration"
                    ? `transcript-hydration.${request.caller ?? "session-manager"}`
                    : request.kind,
                () =>
                  withSessionTranscriptProjectionReceipt(request.projectionReceipt, readRequest),
                request.validation,
                request.kind === "transcript-match"
                  ? request.request.diagnostics
                  : request.kind === "transcript-maintenance" &&
                      diagnosticMaintenanceOperations.has(request.request.operation)
                    ? { maintenanceOperation: request.request.operation }
                    : undefined,
                request.readCustody,
                request.creationClaim
                  ? {
                      witness: request.creationClaim,
                      assertCurrent: () => control.throwIfCancelled(),
                    }
                  : undefined,
                postgres,
              )
            : { ok: true, value: await readRequest() },
        );
      } catch (error) {
        // SQLite can lose the WAL lock race when a read snapshot starts. Re-enter the
        // database scope once so admission and source checks run again on the same task.
        if (
          attempt === 0 &&
          (request.kind === "session-entry-list" ||
            (request.kind === "session-exact-entries" && !request.preserveSourceArtifacts)) &&
          isSessionReadProtocolRace(error)
        ) {
          control.throwIfCancelled();
          continue;
        }
        const encoded = encodeSessionTranscriptRequestError(error, request);
        if (encoded) {
          return stampReply({ ok: false, error: encoded });
        }
        throw error;
      }
    }
  },
  {
    transferList(reply) {
      if (!reply.ok) {
        return [];
      }
      const value = reply.value;
      if (typeof value !== "object" || value === null || !("kind" in value)) {
        return [];
      }
      const body =
        value.kind === "rpc"
          ? value.page.encodedResponse?.messages
          : value.kind === "artifacts" && value.result.kind === "download-response"
            ? value.result.response?.body
            : undefined;
      const deflated = value.kind === "rpc" ? value.page.encodedMessagesDeflate : undefined;
      const activity = value.kind === "rpc" ? value.page.encodedResponse?.activity : undefined;
      return [body?.buffer, deflated?.buffer, activity?.buffer].filter(
        (buffer) => buffer !== undefined,
      );
    },
    closeResource: (key) => {
      const request = decodeAgentDatabaseReaderRequest(key);
      if (request?.kind !== "close") {
        throw new Error("Session reader cleanup requires captured physical paths");
      }
      releaseReadValidation?.(
        request.candidates,
        request.deleted ? undefined : request.retainedPaths,
      );
      pruneClosedHistoryDatabaseScopes();
    },
    releaseRetainedResources: closeIdleHistoryDatabaseScopes,
  },
);
