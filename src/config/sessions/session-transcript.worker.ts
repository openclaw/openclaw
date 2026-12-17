import { channel as diagnosticsChannel } from "node:diagnostics_channel";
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
import { serveOwnedWorkerTasks } from "../../infra/worker-task-server.js";
import { cloneEnvWithPlatformSemantics } from "../config-env-vars.js";
import type { SessionIdentityEvidenceResult } from "./session-accessor.sqlite-entry-availability.js";
import {
  isSessionHistoryReadOperation,
  type SessionHistoryReadOperationRequest,
} from "./session-history-read-operation-kind.js";
import { encodeSessionTranscriptRequestError } from "./session-history-worker-errors.js";
import type { SessionTranscriptMaintenanceRead } from "./session-transcript-hydration.types.js";
import { withSessionTranscriptProjectionReceipt } from "./session-transcript-projection-facts-scope.js";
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
type ReadOnlyDbModule = typeof import("../../state/openclaw-agent-db-readonly.js");
type ReadOnlyDbOptions = Parameters<ReadOnlyDbModule["withOpenClawAgentDatabaseReadOnly"]>[1];
type ReadOnlyDb = Parameters<
  Parameters<ReadOnlyDbModule["withOpenClawAgentDatabaseReadOnly"]>[0]
>[0];
type CanonicalContinuation = Parameters<
  typeof import("./session-canonical-key.js").readWithCanonicalSessionReaderContinuation
>[1];
type WorkerTaskFn = Extract<
  Parameters<typeof serveOwnedWorkerTasks>[0],
  (...args: never[]) => unknown
>;
type ReadContext = {
  channel: Parameters<WorkerTaskFn>[1];
  control: Parameters<WorkerTaskFn>[2];
};
type ReadRequest = Exclude<
  SessionTranscriptWorkerRequest,
  { kind: "cli-process-history" | "sqlite-target" } | SessionHistoryReadOperationRequest
>;
type FencedReadKind =
  | "session-activity-summary-source"
  | "compaction-preparation"
  | "transcript-hydration"
  | "transcript-maintenance"
  | "current-turn-entry"
  | "recent-active-events"
  | "latest-active-message"
  | "history-page"
  | "session-reset-recall";
type DirectReadKind = Exclude<ReadRequest["kind"], FencedReadKind>;
type ReadValue = SessionTranscriptWorkerValues[keyof SessionTranscriptWorkerValues];
type HandlerMap<K extends ReadRequest["kind"]> = {
  [Kind in K]: (
    request: Extract<ReadRequest, { kind: Kind }>,
    ctx: ReadContext,
  ) => Promise<ReadValue>;
};

async function runReadOnlyDb<T>(
  database: ReadOnlyDbOptions,
  env: NodeJS.ProcessEnv | undefined,
  fn: (database: ReadOnlyDb) => T,
  cloneEnv = false,
) {
  const { withOpenClawAgentDatabaseReadOnly } =
    await import("../../state/openclaw-agent-db-readonly.js");
  return withOpenClawAgentDatabaseReadOnly(fn, {
    ...database,
    env: cloneEnv && env ? cloneEnvWithPlatformSemantics(env) : env,
  });
}

async function runCanonicalReadOnlyDb<T>(
  database: ReadOnlyDbOptions,
  env: NodeJS.ProcessEnv | undefined,
  continuation: CanonicalContinuation,
  fn: (database: ReadOnlyDb) => T,
  cloneEnv = false,
) {
  const { readWithCanonicalSessionReaderContinuation } = await import("./session-canonical-key.js");
  return runReadOnlyDb(
    database,
    env,
    (db) => readWithCanonicalSessionReaderContinuation(db, continuation, () => fn(db)),
    cloneEnv,
  );
}

const readHydration = async (
  request: Extract<
    ReadRequest,
    {
      kind:
        | "transcript-hydration"
        | "transcript-maintenance"
        | "current-turn-entry"
        | "recent-active-events"
        | "latest-active-message";
    }
  >,
  { channel, control }: ReadContext,
) => {
  const { readSessionTranscriptHydrationRequest } =
    await import("./session-transcript-hydration-read.worker.js");
  return readSessionTranscriptHydrationRequest(request, channel, control);
};

const readStoreTarget = async (
  request: Extract<ReadRequest, { kind: "session-target-prepare" | "session-store-target" }>,
) =>
  (await import("./session-store-target.worker.js")).readSessionStoreTargetWorkerRequest(request);

const DIRECT_READ_HANDLERS: HandlerMap<DirectReadKind> = {
  "transcript-search": async (request, { channel, control }) => {
    if (!channel) {
      throw new Error("Transcript search requires its host status channel");
    }
    const { searchSessionTranscriptsReadOnlySync, searchSessionTranscriptsFiltered } =
      await import("./session-transcript-search.worker.js");
    const options = {
      ...request.database,
      env: cloneEnvWithPlatformSemantics(request.params.env ?? process.env),
    };
    const { found, ...result } = request.params.filterCandidates
      ? await searchSessionTranscriptsFiltered(request.params, options, channel, () =>
          control.throwIfCancelled(),
        )
      : searchSessionTranscriptsReadOnlySync(request.params, options);
    let indexing = false;
    if (found) {
      // Search hits describe their read snapshot; readiness comes from the projection owner.
      const status = await channel.request("transcript-index-status");
      try {
        if (typeof status.input !== "boolean") {
          throw new Error("Invalid transcript search index status");
        }
        indexing = status.input;
      } finally {
        status.consumed();
      }
    }
    return { kind: request.kind, result: { ...result, indexing } };
  },
  "session-cleanup": async (r) =>
    (await import("./cleanup-service-read.worker.js")).readSessionCleanupSnapshot(r),
  "lifecycle-artifact-plan": async (r) => {
    const { readSessionLifecycleArtifactCleanup } =
      await import("./session-accessor.sqlite-lifecycle-artifacts.js");
    const res = await runReadOnlyDb(r.database, r.env, (db) =>
      readSessionLifecycleArtifactCleanup(db, r.input, r.expectedSource),
    );
    return {
      kind: r.kind,
      plan: res.found ? res.value : { entries: [], deletePlans: [] },
      diagnostics: r.input.diagnostics,
    };
  },
  prewarm: async (r) => {
    // Only explicit presentation preparation pays for the history graph.
    await Promise.all([
      import("../../gateway/session-history-worker-reader.js"),
      import("../../gateway/chat-history-page-kernel.js"),
      import("../../gateway/chat-history-response-page.js"),
      import("../../gateway/session-history-snapshot.js"),
    ]);
    const opened = await runReadOnlyDb(r.database, r.env, () => undefined, true);
    if (!opened.found && opened.reason !== "database-missing") {
      throw new Error(`Session history prewarm admission unavailable: ${opened.reason}`);
    }
    return { kind: "prewarm" };
  },
  "historical-eviction-candidates": async (r) => {
    const [{ runSqliteReadSnapshotSync }, eviction] = await Promise.all([
      import("../../infra/sqlite-transaction.js"),
      import("./session-history-eviction-candidates.js"),
    ]);
    const res = await runReadOnlyDb(r.database, r.env, (database) =>
      runSqliteReadSnapshotSync(database.db, () =>
        "archived" in r
          ? {
              batch: eviction.readDiskEvictableArchivedSessionBatchInDatabase(database, r.archived),
            }
          : { sessionIds: eviction.readHistoricalSessionIdsInDatabase({ ...r, database }) },
      ),
    );
    if (!res.found) {
      if ("archived" in r && res.reason === "database-missing") {
        return {
          kind: "historical-eviction-candidates",
          batch: { candidates: [], exhausted: true },
        };
      }
      throw new Error(`SQLite history eviction cannot read its database: ${res.reason}`);
    }
    return { kind: "historical-eviction-candidates", ...res.value };
  },
  "session-pending-archives": async (r) => {
    const { hasPendingSessionTranscriptArchives } =
      await import("./session-accessor.sqlite-archive-store-kernel.js");
    const res = await runReadOnlyDb(r.database, r.env, hasPendingSessionTranscriptArchives, true);
    return { kind: "session-pending-archives", pending: res.found && res.value };
  },
  "transcript-stats-batch": async (r) => ({
    kind: r.kind,
    stats: (
      await import("./session-accessor.sqlite-transcript-stats-read.js")
    ).readTranscriptStatsBatchReadOnlySync(
      r.sessionIds.map((sessionId) => ({
        ...r.database,
        storePath: r.database.path,
        sessionId,
        env: r.env,
      })),
    ),
  }),
  "session-transcript-instances": async (r) => ({
    kind: r.kind,
    instances: (await import("./session-history-read.js")).listSessionTranscriptInstances(
      {
        ...r.scope,
        storePath: r.database.path,
        env: cloneEnvWithPlatformSemantics(r.scope.env ?? process.env),
      },
      r.options,
      r.continuation,
    ),
  }),
  "memory-session-targets": async (r) => ({
    kind: r.kind,
    targets: (await import("./session-memory-targets.js")).readMemorySessionTargets(
      { ...r.params, env: cloneEnvWithPlatformSemantics(r.params.env) },
      r.continuation,
    ),
  }),
  "session-archive-inventory": async (r) => ({
    kind: r.kind,
    archives: (await import("./session-history-read.js")).listSessionTranscriptArchivesReadOnly({
      ...r,
      env: cloneEnvWithPlatformSemantics(r.env ?? process.env),
    }),
  }),
  "session-corpus-inventory": async (r) => ({
    kind: r.kind,
    entries: (
      await import("../../../packages/memory-host-sdk/src/host/session-transcript-corpus.worker.js")
    ).readSessionTranscriptCorpusInventory(
      { ...r.scope, env: cloneEnvWithPlatformSemantics(r.scope.env) },
      r.options,
      r.artifacts,
      r.database.path,
      r.continuation,
    ),
  }),
  "session-archive-presence": async (r) => ({
    kind: "session-archive-presence",
    registered: await (
      await import("./session-accessor.sqlite-archive-read.js")
    ).readTranscriptArchivePresenceInWorker({
      ...r,
      env: cloneEnvWithPlatformSemantics(r.env),
    }),
  }),
  "session-archive-pruning": async (r) => ({
    kind: "session-archive-pruning",
    result: (
      await import("./session-history-archive-pruning.worker.js")
    ).readSessionArchivePruningInWorker(r),
  }),
  "session-maintenance-usage": async (r) => {
    const { readSessionEntryCount } = await import("./session-accessor.sqlite-entry-inventory.js");
    const count = await runReadOnlyDb(
      r.database,
      r.env,
      (db) => readSessionEntryCount(db, { includeArchived: false }),
      true,
    );
    if (!count.found) {
      throw new Error("Session maintenance usage could not read the database");
    }
    const diskBytes = r.measureDisk
      ? (await (await import("./disk-budget-files.js")).readSessionPhysicalDiskUsage(r.storePath))
          .totalBytes
      : undefined;
    return { kind: r.kind, unarchived: count.value, diskBytes };
  },
  "cold-metadata": async (r) =>
    (await import("./session-cold-storage-read.worker.js")).readSessionColdMetadataInWorker(
      { ...r.database, env: cloneEnvWithPlatformSemantics(r.env) },
      r.sessionId,
      r.readCustody,
    ),
  "cold-storage-inventory": async (r) => ({
    kind: r.kind,
    ...(
      await import("./session-cold-storage-read.worker.js")
    ).readSessionColdStorageInventoryInWorker(
      { ...r.database, env: cloneEnvWithPlatformSemantics(r.env) },
      r.detachPreview,
    ),
  }),
  "session-target-prepare": readStoreTarget,
  "session-store-target": readStoreTarget,
  "session-retirement-read": async (r) => ({
    kind: r.kind,
    result: (await import("./session-retirement-read.worker.js")).readSessionRetirementInWorker(r),
  }),
  "session-exact-entries": async (r, { control }) => {
    const { readExactSessionEntriesWithLifecycleAsync } =
      await import("./session-entry-read.worker.js");
    r.env = cloneEnvWithPlatformSemantics(r.env);
    return readExactSessionEntriesWithLifecycleAsync(r, control.signal);
  },
  "session-row-facts": async (r) => {
    const [{ readSessionRowDatabaseFacts }, title] = await Promise.all([
      import("./session-entry-read.worker.js"),
      r.transcript
        ? Promise.all([
            import("../../gateway/session-transcript-title-reader.worker.js"),
            import("../../gateway/derive-goal-session-title.js"),
          ])
        : undefined,
    ]);
    return readSessionRowDatabaseFacts(
      r,
      title &&
        ((scope) =>
          title[1].deriveGoalSessionTitle(
            title[0].readSessionTitleFieldsFromTranscript(scope).firstUserMessage,
          ) ?? null),
    );
  },
  "session-entry-current": async (r) =>
    (await import("./session-entry-current-admission.worker.js")).readSessionEntryCurrentFacts(r),
  "session-target-inventory": async (r) =>
    (await import("./session-store-target-inventory.js")).readSessionStoreTargetInventory(
      r.request,
    ),
  "combined-store-topology": async (r) =>
    (await import("./combined-store-topology.worker.js")).readCombinedSessionStoreTopology(
      r.request,
    ),
  "session-identity-evidence": async (r) => {
    const { readSessionIdentityEvidenceInDatabase } =
      await import("./session-accessor.sqlite-entry-availability.js");
    const res = await runCanonicalReadOnlyDb(
      r.database,
      r.env,
      r.continuation,
      (db) => readSessionIdentityEvidenceInDatabase(db, r.identities),
      true,
    );
    const evidence: SessionIdentityEvidenceResult[] = res.found
      ? res.value
      : r.identities.map(() =>
          res.reason === "database-missing"
            ? { status: "absent" }
            : { status: "unknown", reason: res.reason },
        );
    return { kind: "session-identity-evidence", evidence };
  },
  "session-entry-read": async (r) =>
    (await import("./session-entry-read-result.worker.js")).readSessionEntryResult(r),
  "transcript-report": async (r) => ({
    kind: "transcript-report",
    result: (
      await import("./session-cold-storage-read.worker.js")
    ).readSessionTranscriptReportInWorker(r),
  }),
  "session-runtime-target": async (r) =>
    (await import("./session-runtime-target-read.worker.js")).readSessionRuntimeTargetWorkerRequest(
      r,
    ),
  "session-entry-list": async (r) => ({
    kind: "session-entry-list",
    ...(await import("./session-entry-list.worker.js")).readSessionEntryList(r),
  }),
  "session-store-projection": async (r, { channel, control }) => {
    if (!channel) {
      throw new Error("Session store projection requires its host channel");
    }
    const { readSessionStoreProjection } = await import("./session-entry-list.worker.js");
    return readSessionStoreProjection(
      r,
      async (entries) => {
        const response = await channel.request(entries);
        response.consumed();
      },
      control,
    );
  },
  "session-store-summary": async (r) => ({
    kind: "session-store-summary",
    summary: (await import("./session-accessor.sqlite-summary.js")).readSessionStoreSummaryReadOnly(
      {
        agentId: r.database.agentId,
        storePath: r.database.path,
        env: cloneEnvWithPlatformSemantics(r.env),
      },
      r,
    ),
  }),
  "voice-sessions": async (r) =>
    (await import("../../talk/client-voice-session-lookup.worker.js")).readOpenVoiceSessions(
      { ...r.database, env: r.env },
      r.request,
    ),
  "session-membership-facts": async (r) => {
    const { readSessionMembershipFactsInDatabase } = await import("./session-membership-facts.js");
    const res = await runCanonicalReadOnlyDb(
      r.database,
      r.env,
      r.continuation,
      (db) => readSessionMembershipFactsInDatabase(db, r.sessionKeys),
      true,
    );
    if (!res.found && res.reason !== "database-missing") {
      throw new Error(`Session membership read unavailable: ${res.reason}`);
    }
    return res.found ? res.value : { kind: "session-membership-facts", facts: [] };
  },
  "projection-status": async (r) => {
    const { sessionTranscriptIndexNeedsReconcile } = await import("./session-transcript-index.js");
    const res = await runReadOnlyDb(r.database, r.env, ({ db }) =>
      sessionTranscriptIndexNeedsReconcile(db, r.sessionId),
    );
    return res.found && res.value;
  },
  "session-members": async (r) => {
    const { readSessionMembersInDatabase } = await import("./session-sharing-store.kernel.js");
    const res = await runCanonicalReadOnlyDb(r.database, r.env, r.continuation, (db) =>
      readSessionMembersInDatabase(db, r.sessionKey),
    );
    return {
      kind: "session-members",
      ...(res.found ? res.value : { entry: undefined, members: [] }),
    };
  },
  "session-reactions": async (r) => {
    const { listSessionReactionsInDatabase } = await import("./session-reaction-store.read.js");
    const res = await runReadOnlyDb(r.database, r.env, (db) =>
      listSessionReactionsInDatabase(db, r.sessionKey, r),
    );
    return { kind: "session-reactions", reactions: res.found ? res.value : {} };
  },
  "session-suggestions": async (r) => {
    const { listSessionSuggestionsInDatabase } =
      await import("./session-suggestion-store.kernel.js");
    const res = await runReadOnlyDb(r.database, r.env, (db) =>
      listSessionSuggestionsInDatabase(db, r.sessionKey, r.params),
    );
    return { kind: "session-suggestions", suggestions: res.found ? res.value : [] };
  },
  "session-pending-input-history": async (r) => ({
    kind: "session-pending-input-history",
    snapshot: (
      await import("./session-pending-input-history-read.worker.js")
    ).readPendingInputHistoryInWorker(r),
  }),
  "conversation-bindings": async (r) => {
    const { selectConversationBindingFacts } =
      await import("./conversation-binding-facts.worker.js");
    const res = await runReadOnlyDb(
      r.database,
      r.env,
      (db) => selectConversationBindingFacts(db, r.conversationRefs),
      true,
    );
    return {
      kind: "conversation-bindings",
      snapshot: res.found
        ? res.value
        : { catalogues: [], associations: [], windows: [], nodes: [] },
    };
  },
  "conversation-rows": async (r) => {
    const { selectConversationRowsFromDatabase } =
      await import("./session-accessor.sqlite-conversation-read.js");
    const res = await runReadOnlyDb(
      r.database,
      r.env,
      (db) => selectConversationRowsFromDatabase(db, r.query),
      true,
    );
    return { kind: "conversation-rows", rows: res.found ? res.value : [] };
  },
  "conversation-delivery": async (r) => {
    const { readConversationDeliveryInDatabase } =
      await import("./conversation-delivery-store.kernel.js");
    const res = await runReadOnlyDb(
      r.database,
      r.env,
      (db) => readConversationDeliveryInDatabase(db, r.lookup),
      true,
    );
    return { kind: "conversation-delivery", record: res.found ? res.value : undefined };
  },
  "session-progress-card": async (r) => {
    const { readSessionProgressCard } = await import("../../session-cards/progress-card-store.js");
    const res = await runReadOnlyDb(r.database, r.env, (db) =>
      readSessionProgressCard(db.db, r.sessionKey),
    );
    return { kind: "session-progress-card", card: res.found ? res.value : null };
  },
  "session-row-presence": async (r) =>
    (await import("./session-accessor.sqlite-exact-read.js")).loadSessionEntryReadOnlyInScope({
      ...r.scope,
      projection: "list",
    }) !== undefined,
  "session-entries": async (r, { channel, control }) =>
    (await import("./session-memory-entry.worker.js")).deliverSessionMemoryEntries(
      r.entries,
      channel,
      control,
    ),
};

const FENCED_READ_HANDLERS: HandlerMap<FencedReadKind> = {
  "session-activity-summary-source": async (r) => ({
    kind: "session-activity-summary-source",
    source: (
      await import("../../gateway/session-activity-summary-source.worker.js")
    ).readActivitySummaryBatch(r),
  }),
  "compaction-preparation": async (r, { control }) =>
    (await import("./session-compaction-prepared.worker.js")).readPreparedSessionCompaction(
      r,
      control,
    ),
  "transcript-hydration": readHydration,
  "transcript-maintenance": readHydration,
  "current-turn-entry": readHydration,
  "recent-active-events": readHydration,
  "latest-active-message": readHydration,
  "history-page": async (r) =>
    (await import("../../gateway/session-history-worker-reader.js")).readSessionHistoryRequest(
      r.request,
      { ...r.target, database: r.database },
    ),
  "session-reset-recall": async (r) => ({
    cutoff: (
      await import("../../../packages/memory-host-sdk/src/host/session-reset-recall-read.worker.js")
    ).readSessionResetRecallCutoffInProcess(r.scope),
  }),
};

function dispatchHandler<K extends ReadRequest["kind"]>(
  handlers: HandlerMap<K>,
  request: Extract<ReadRequest, { kind: K }>,
  ctx: ReadContext,
): Promise<ReadValue> {
  // SAFETY: HandlerMap keys match request.kind one-to-one.
  const handler = handlers[request.kind] as (
    req: Extract<ReadRequest, { kind: K }>,
    ctx: ReadContext,
  ) => Promise<ReadValue>;
  return handler(request, ctx);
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
    const heap = process.versions.bun ? undefined : getHeapStatistics();
    if (heap && heap.used_heap_size >= heap.heap_size_limit * 0.8) {
      memoryPressure.publish(undefined);
    }
    releaseReadValidation ??= (await import("../../state/openclaw-agent-db-validation-cache.js"))
      .releaseOpenClawAgentDatabaseReadValidation;
    // SAFETY: The paired runtime constructs this request; the SQLite snapshot validates admission.
    const request = input as SessionTranscriptWorkerRequest | UsageCostWorkerInput;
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
    const readRequest = async (): Promise<ReadValue> => {
      if (isSessionHistoryReadOperation(request)) {
        const { prepareSessionHistoryReadOperation } =
          await import("./session-history-read-operation.worker.js");
        return (await prepareSessionHistoryReadOperation(request))();
      }
      const ctx: ReadContext = { channel, control };
      if (request.kind in DIRECT_READ_HANDLERS) {
        return dispatchHandler(
          DIRECT_READ_HANDLERS,
          // SAFETY: Checked membership in DIRECT_READ_HANDLERS by discriminant key.
          request as Extract<ReadRequest, { kind: DirectReadKind }>,
          ctx,
        );
      }
      const { runWithSessionTranscriptReadFence } =
        await import("./session-transcript-read-fence.js");
      const fenced = request as Extract<ReadRequest, { kind: FencedReadKind }>; // SAFETY: request.kind matched fencedReadHandlers lookup
      return runWithSessionTranscriptReadFence(fenced.admission, () =>
        dispatchHandler(FENCED_READ_HANDLERS, fenced, ctx),
      );
    };
    try {
      return "database" in request
        ? await withHistoryDatabase(
            request.database,
            request.kind === "history-page"
              ? request.request.kind === "summary"
                ? `history.${request.request.params.query.kind}`
                : `history.${request.request.kind}`
              : request.kind === "transcript-hydration"
                ? `transcript-hydration.${request.caller ?? "session-manager"}`
                : request.kind,
            () => withSessionTranscriptProjectionReceipt(request.projectionReceipt, readRequest),
            request.validation,
            request.kind === "transcript-match"
              ? request.request.diagnostics
              : request.kind === "transcript-maintenance" &&
                  diagnosticMaintenanceOperations.has(request.request.operation)
                ? { maintenanceOperation: request.request.operation }
                : undefined,
            request.readCustody,
            request.creationClaim
              ? { witness: request.creationClaim, assertCurrent: () => control.throwIfCancelled() }
              : undefined,
          )
        : { ok: true, value: await readRequest() };
    } catch (error) {
      const encoded = encodeSessionTranscriptRequestError(error, request);
      if (encoded) {
        return { ok: false, error: encoded };
      }
      throw error;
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
