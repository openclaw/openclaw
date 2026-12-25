import { expectDefined } from "@openclaw/normalization-core/expect";
import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import { captureSessionMaintenanceMcpRuntimes } from "../../agents/agent-bundle-mcp-manager-cleanup.js";
import type { captureRuntimeWorkerGenerationContext } from "../../infra/runtime-worker-generation.js";
import { getChildLogger } from "../../logging/logger.js";
import { emitMaintenanceWorktreeArchive } from "../../sessions/session-lifecycle-events.js";
import {
  resolveOpenClawAgentSqlitePath,
  type OpenClawAgentDatabase,
} from "../../state/openclaw-agent-db.js";
import type { AgentDatabaseRequestExecutionSource } from "../../state/openclaw-agent-execution-admission-contract.js";
import type { OpenClawAgentDatabaseExecution } from "../../state/openclaw-agent-execution-contract.js";
import type { captureOpenClawDatabaseMaintenanceResource } from "../../state/openclaw-state-db-async-lifecycle.js";
import { resolveStateDir } from "../state-dir.js";
import { withSqliteTranscriptArchiveSession } from "./session-accessor.sqlite-archive-session.js";
import { publishSessionStateArchives } from "./session-accessor.sqlite-archive-store.js";
import type { SessionStateDeletePlan } from "./session-accessor.sqlite-archive-types.js";
import {
  materializeSessionStateDeletePlans,
  runSqliteTranscriptArchiveWorkerOperation,
} from "./session-accessor.sqlite-archive.js";
import type { SessionLifecycleArchivedTranscript } from "./session-accessor.sqlite-contract.js";
import { withSqliteSessionDeletions } from "./session-accessor.sqlite-deletion.js";
import type {
  SessionEntryMaintenancePlan,
  SessionEntryMaintenanceResult,
  SessionMaintenanceMcpRelease,
  SqliteSessionReclamationPlan,
  SqliteSessionReclamationResult,
} from "./session-accessor.sqlite-lifecycle-types.js";
import {
  capturePendingSessionMaintenanceAgeChanges,
  type SessionEntryMaintenanceAgeChange,
  type SessionEntryMaintenanceAgeFact,
} from "./session-accessor.sqlite-maintenance-age.js";
import {
  buildSessionMaintenanceBatches,
  MAX_SESSION_MAINTENANCE_BATCH_ENTRIES,
} from "./session-accessor.sqlite-maintenance-batches.js";
import {
  applySessionEntryMaintenanceInDatabase,
  emptySessionEntryMaintenancePlan,
} from "./session-accessor.sqlite-maintenance-store.js";
import { runSqliteSessionReclamation } from "./session-accessor.sqlite-reclamation-run.js";
import {
  createSessionMaintenanceFinalizationOperation,
  createSessionMaintenanceStatisticsOperation,
  resolveSessionReclamationDatabaseOptions,
} from "./session-accessor.sqlite-reclamation.js";
import {
  toDatabaseOptions,
  type ResolvedSqliteReadScope,
} from "./session-accessor.sqlite-scope.js";
import { withSqliteMutationWorkerLifetime } from "./session-accessor.sqlite-worker-request.js";
import { captureSessionActorStorageOwner } from "./session-actor-storage-binding.js";
import { readSessionActorStorageResult } from "./session-actor-storage-result.js";
import {
  finalizeSessionMaintenanceInWorker,
  readSessionMaintenanceArchiveSizesInWorker,
  refreshSessionMaintenanceStatisticsInWorker,
} from "./session-maintenance-finalization.js";
import type { SessionMaintenancePreservationSnapshot } from "./store-maintenance-preserve-snapshot.types.js";
import { resolveMaintenanceConfig } from "./store-maintenance-runtime.js";
import {
  normalizeResolvedMaintenanceConfigInput,
  type ResolvedSessionMaintenanceConfigInput,
} from "./store-maintenance.js";

const SESSION_TRANSCRIPT_BYTE_QUERY_BATCH = MAX_SESSION_MAINTENANCE_BATCH_ENTRIES;
const SESSION_PLANNER_ANALYSIS_MIN_DELETED_ENTRIES = MAX_SESSION_MAINTENANCE_BATCH_ENTRIES;
const plannerMaintenanceByStore = new Map<string, Promise<void>>();

export type SessionEntryMaintenanceState = {
  activeSessionKeys: Set<string>;
  ageChanges: Map<string, SessionEntryMaintenanceAgeChange>;
  assertCurrent: () => void;
  captureExecution: () => Promise<OpenClawAgentDatabaseExecution | undefined>;
  readCustody?: AgentDatabaseRequestExecutionSource["readCustody"];
  runInRuntimeGeneration: ReturnType<typeof captureRuntimeWorkerGenerationContext>;
  maintenanceResource?: ReturnType<typeof captureOpenClawDatabaseMaintenanceResource>;
  execution?: OpenClawAgentDatabaseExecution;
  active?: Promise<void>;
  release?: Promise<void>;
  retirement?: Promise<void>;
  generation: number;
  running: boolean;
  ageFact?: SessionEntryMaintenanceAgeFact;
  noCandidates?: boolean;
  rejections: number;
  retryDelayMs?: number;
  immediate?: ReturnType<typeof setImmediate>;
  timer?: ReturnType<typeof setTimeout>;
  timerDeadlineMonotonicMs?: number;
  unregisterClose?: () => void;
};

export function releaseSessionEntryMaintenanceExecution(
  databasePath: string,
  owner: Pick<SessionEntryMaintenanceState, "execution" | "release">,
): void {
  if (!owner.execution) {
    return;
  }
  const released = owner.execution.release();
  owner.release = owner.release
    ? Promise.all([owner.release, released]).then(() => undefined)
    : released;
  owner.execution = undefined;
  void owner.release.catch((error: unknown) =>
    getChildLogger({ subsystem: "session-sqlite" }).warn(
      "SQLite automatic maintenance could not release its executor",
      { error, path: databasePath },
    ),
  );
}

export async function readSessionEntryMaintenanceAgeAfterWriterRelease(
  params: Pick<
    Extract<SqliteSessionReclamationPlan, { kind: "maintenance-age" }>,
    "databaseOptions" | "maintenance"
  > & {
    ageChanges: Map<string, SessionEntryMaintenanceAgeChange>;
    assertCurrent: () => void;
    retainedExecution?: OpenClawAgentDatabaseExecution;
    readCustody?: AgentDatabaseRequestExecutionSource["readCustody"];
  },
): Promise<
  Extract<SqliteSessionReclamationResult, { kind: "maintenance-age" | "maintenance-plan-stale" }>
> {
  const pending = capturePendingSessionMaintenanceAgeChanges(params.ageChanges);
  const result = await runSqliteSessionReclamation({
    diagnostics: { kind: "maintenance-age" },
    assertCommitAllowed: params.assertCurrent,
    retainedExecution: params.retainedExecution,
    readCustody: params.readCustody,
    plan: {
      kind: "maintenance-age",
      databaseOptions: params.databaseOptions,
      materializedPlans: [],
      maintenance: params.maintenance,
      ageChanges: pending.changes,
    },
  });
  pending.acknowledge();
  return result;
}

export async function refreshSqliteSessionPlannerStatisticsBestEffort(
  scope: Pick<ResolvedSqliteReadScope, "agentId" | "env" | "path">,
  deletedEntries: number,
  options: {
    isCurrent?: () => boolean;
    retainedExecution?: OpenClawAgentDatabaseExecution;
    readCustody?: AgentDatabaseRequestExecutionSource["readCustody"];
  } = {},
): Promise<void> {
  const isCurrent = options.isCurrent ?? (() => true);
  if (deletedEntries < SESSION_PLANNER_ANALYSIS_MIN_DELETED_ENTRIES || !isCurrent()) {
    return;
  }
  if (
    captureSessionActorStorageOwner(
      { ...scope, storePath: scope.path },
      { assertCurrent() {}, authorize() {} },
    )
  ) {
    return;
  }
  const storePath = resolveOpenClawAgentSqlitePath(toDatabaseOptions(scope));
  const active = plannerMaintenanceByStore.get(storePath);
  if (active) {
    await active;
    return;
  }
  const assertCurrent = () => {
    options.retainedExecution?.assertCurrent();
    if (!isCurrent()) {
      throw new Error("SQLite maintenance planner owner retired");
    }
  };
  const refresh = options.retainedExecution
    ? refreshSessionMaintenanceStatisticsInWorker(
        resolveSessionReclamationDatabaseOptions(toDatabaseOptions(scope)),
        options.retainedExecution,
        assertCurrent,
        options.readCustody,
      )
    : runSqliteSessionReclamation({
        diagnostics: { kind: "maintenance-statistics" },
        assertCommitAllowed: assertCurrent,
        plan: createSessionMaintenanceStatisticsOperation(toDatabaseOptions(scope)),
      });
  const completion = refresh
    .then(() => undefined)
    .catch((error: unknown) => {
      getChildLogger({ subsystem: "session-sqlite" }).warn(
        "SQLite session planner-statistics refresh failed",
        { agentId: scope.agentId, error, path: storePath },
      );
    })
    .finally(() => {
      plannerMaintenanceByStore.delete(storePath);
    });
  plannerMaintenanceByStore.set(storePath, completion);
  await completion;
}

async function readSessionTranscriptJsonlBytes(
  scope: Pick<ResolvedSqliteReadScope, "agentId" | "env" | "path">,
  sessionIds: readonly string[],
  isCurrent: () => boolean,
  retainedExecution?: OpenClawAgentDatabaseExecution,
): Promise<Map<string, number>> {
  const bytesBySessionId = new Map<string, number>();
  const options = resolveSessionReclamationDatabaseOptions(toDatabaseOptions(scope));
  for (let offset = 0; offset < sessionIds.length; offset += SESSION_TRANSCRIPT_BYTE_QUERY_BATCH) {
    const batch = sessionIds.slice(offset, offset + SESSION_TRANSCRIPT_BYTE_QUERY_BATCH);
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    if (!isCurrent()) {
      return bytesBySessionId;
    }
    let sized: Map<string, number>;
    if (retainedExecution) {
      sized = await readSessionMaintenanceArchiveSizesInWorker(
        options,
        batch,
        retainedExecution,
        () => {
          retainedExecution.assertCurrent();
          if (!isCurrent()) {
            throw new Error("SQLite automatic maintenance owner retired");
          }
        },
      );
    } else {
      const results = await withSqliteMutationWorkerLifetime(
        options,
        async ({ assertCurrent, signal }) =>
          await runSqliteTranscriptArchiveWorkerOperation<Map<string, number>>({
            assertCurrent,
            signal,
            expectedMessageType: "sized",
            workerData: {
              type: "sqlite-transcript-archive-v2",
              operation: "maintenance-size",
              input: { ...options, sessionIds: batch },
            },
          }),
      );
      if (!results[0]) {
        throw new Error("SQLite maintenance sizing worker omitted its result");
      }
      sized = results[0];
    }
    if (!isCurrent()) {
      return bytesBySessionId;
    }
    for (const [sessionId, bytes] of sized) {
      bytesBySessionId.set(sessionId, bytes);
    }
  }
  return bytesBySessionId;
}

export function applySessionEntryMaintenance(
  database: OpenClawAgentDatabase,
  params: {
    activeSessionKey?: string;
    activeSessionKeys?: readonly string[];
    archiveDirectory: string;
    forceMaintenance?: boolean;
    maintenanceConfig?: ResolvedSessionMaintenanceConfigInput;
    preservation?: () => SessionMaintenancePreservationSnapshot;
    refreshCandidates?: (sessionKeys: readonly string[]) => SessionMaintenancePreservationSnapshot;
    storePath: string;
  },
): SessionEntryMaintenancePlan {
  if (!params.preservation) {
    return emptySessionEntryMaintenancePlan();
  }
  const maintenance = params.maintenanceConfig
    ? normalizeResolvedMaintenanceConfigInput(params.maintenanceConfig)
    : resolveMaintenanceConfig();
  if (maintenance.mode === "warn") {
    return emptySessionEntryMaintenancePlan();
  }
  return applySessionEntryMaintenanceInDatabase(
    database,
    { ...params, maintenance },
    params.preservation,
    undefined,
    params.refreshCandidates,
  );
}

function captureMaintenanceMcpRetirement(entries: SessionEntryMaintenancePlan["entryRemovals"]) {
  const ids = entries.flatMap(({ expectedEntry }) =>
    expectedEntry ? [expectedEntry.sessionId] : [],
  );
  const captured = captureSessionMaintenanceMcpRuntimes(ids);
  if (!captured) {
    return undefined;
  }
  let committed: SessionMaintenanceMcpRelease | undefined;
  return {
    sessionIds: captured.sessionIds,
    record(this: void, release: SessionMaintenanceMcpRelease) {
      committed = release;
    },
    async drain() {
      if (committed) {
        await captured.retire(committed.sessionIds, committed.source);
      }
    },
  };
}

export async function finalizeSessionEntryMaintenancePlansAfterWriterReleaseBestEffort(
  scope: Pick<ResolvedSqliteReadScope, "agentId" | "env" | "path" | "ownerStorePath">,
  plans: readonly SessionEntryMaintenancePlan[],
  options: {
    deletedEntriesBeforeMaintenance?: number;
    isCurrent?: () => boolean;
    retainedExecution?: OpenClawAgentDatabaseExecution;
    readCustody?: AgentDatabaseRequestExecutionSource["readCustody"];
    publishArchives?: (
      requested: readonly SessionLifecycleArchivedTranscript[],
    ) => Promise<SessionLifecycleArchivedTranscript[]>;
  } = {},
): Promise<SessionEntryMaintenanceResult> {
  if (plans.some((plan) => plan.archivedEntries.some((entry) => entry.hasWorktree))) {
    await emitMaintenanceWorktreeArchive(resolveStateDir(scope.env), {
      agentId: scope.agentId,
      selector: scope.ownerStorePath,
      databasePath: resolveOpenClawAgentSqlitePath(toDatabaseOptions(scope)),
    });
  }
  const isCurrent = options.isCurrent ?? (() => true);
  const committedCounts = {
    archived: plans.reduce((count, plan) => count + plan.archived, 0),
    capArchived: plans.reduce((count, plan) => count + plan.capArchived, 0),
    modelRunPruned: 0,
    pruned: 0,
    capped: plans.reduce(
      (count, plan) =>
        count +
        plan.capped -
        plan.entryRemovals.filter((removal) => removal.maintenanceReason === "capped").length,
      0,
    ),
  };
  const entryRemovals = plans.flatMap((plan) => plan.entryRemovals);
  let failure: Error | undefined;
  let archivePublicationError: Error | undefined;
  const finish = (
    archivedTranscripts: SessionLifecycleArchivedTranscript[] = [],
  ): SessionEntryMaintenanceResult => {
    const result: SessionEntryMaintenanceResult = { archivedTranscripts, ...committedCounts };
    if (archivePublicationError) {
      result.archivePublicationError = archivePublicationError;
    }
    if (failure) {
      const confirmed = result.modelRunPruned + result.pruned + result.capped - result.capArchived;
      result.maintenanceError = new Error(
        `Confirmed ${confirmed} of ${entryRemovals.length} planned session removals`,
        { cause: failure },
      );
    }
    return result;
  };
  if (!isCurrent()) {
    return finish();
  }
  const stateDeletePlans = plans.flatMap((plan) => plan.stateDeletePlans);
  const warn = (
    message: string,
    error: unknown,
    warnedStateDeletePlans: readonly SessionStateDeletePlan[],
  ) => {
    getChildLogger({ subsystem: "session-sqlite" }).warn(message, {
      agentId: scope.agentId,
      error,
      path: scope.path,
      sessionIds: uniqueStrings(warnedStateDeletePlans.map((plan) => plan.sessionId)),
    });
  };
  const recordFailure = (
    message: string,
    error: unknown,
    failedPlans: readonly SessionStateDeletePlan[],
  ) => {
    failure ??= new Error(message, { cause: error });
    warn(message, error, failedPlans);
  };
  const authority = {
    assertCurrent() {
      if (!isCurrent()) {
        throw new Error("Session maintenance owner retired");
      }
    },
    authorize() {},
  };
  const memory = captureSessionActorStorageOwner({ ...scope, storePath: scope.path }, authority);
  if (memory) {
    const owner = memory.owner;
    if (!owner || entryRemovals.length === 0) {
      return finish();
    }
    let mcp: ReturnType<typeof captureMaintenanceMcpRetirement>;
    try {
      if (stateDeletePlans.some((plan) => plan.archiveTranscript)) {
        throw new Error("Incognito session maintenance cannot archive transcripts");
      }
      const first = owner.listSessionEntries(memory.authority, "list")[0];
      if (!first) {
        return finish();
      }
      const actor = await owner.acquireExisting(first.sessionKey, {
        assertCurrent: () => authority.assertCurrent(),
        assertReadable: () => authority.assertCurrent(),
      });
      if (!actor) {
        return finish();
      }
      try {
        const entries = entryRemovals.flatMap(({ expectedEntry, sessionKey }) =>
          expectedEntry ? [{ sessionKey, entry: expectedEntry }] : [],
        );
        const removed = await withSqliteSessionDeletions(
          { ...scope, agentId: memory.agentId, path: memory.path },
          entries,
          async (assertDeletionCurrent, capture) => {
            let settlement: ReturnType<typeof capture> | undefined;
            mcp = captureMaintenanceMcpRetirement(entryRemovals);
            const outcome = await actor.storage!.mutate(
              {
                type: "session.lifecycle.reclaim",
                input: {
                  ...(mcp && { retainedMcpSessionIds: mcp.sessionIds }),
                  entries: entries.map(({ sessionKey, entry }) => ({
                    sessionKey,
                    expected: entry,
                  })),
                },
              },
              {
                ...memory.authority,
                assertCurrent() {
                  memory.authority.assertCurrent();
                  assertDeletionCurrent();
                },
              },
              {
                beforeCommit(receipt) {
                  const removedKeys = new Set(receipt.value.removedSessionKeys);
                  settlement = capture(
                    entries.filter(({ sessionKey }) => removedKeys.has(sessionKey)),
                  );
                  return settlement.beforeCommit();
                },
                settled(settledOutcome) {
                  if (
                    settledOutcome.kind === "committed" &&
                    settledOutcome.value.retiredMcpSessionIds
                  ) {
                    mcp?.record({
                      sessionIds: settledOutcome.value.retiredMcpSessionIds,
                      source: {
                        agentId: owner.agentId,
                        databaseIdentity: owner.identity.incarnation,
                      },
                    });
                  }
                  return settlement?.settle(settledOutcome.kind);
                },
              },
            );
            const result = readSessionActorStorageResult(outcome);
            return new Set(result.removedSessionKeys);
          },
          { memory: owner },
        );
        for (const removal of entryRemovals) {
          if (!removed.has(removal.sessionKey)) {
            continue;
          }
          if (removal.maintenanceReason === "model-run-pruned") {
            committedCounts.modelRunPruned += 1;
          } else if (removal.maintenanceReason === "pruned") {
            committedCounts.pruned += 1;
          } else if (removal.maintenanceReason === "capped") {
            committedCounts.capped += 1;
          }
        }
      } finally {
        await actor.release();
      }
    } catch (error) {
      recordFailure("Memory session maintenance cleanup failed", error, stateDeletePlans);
    } finally {
      await mcp
        ?.drain()
        .catch((error: unknown) => recordFailure("Session MCP retirement failed", error, []));
    }
    return finish();
  }
  if (entryRemovals.length === 0 && stateDeletePlans.length === 0) {
    await refreshSqliteSessionPlannerStatisticsBestEffort(
      scope,
      options.deletedEntriesBeforeMaintenance ?? 0,
      options,
    );
    return finish();
  }
  let archiveBytesBySessionId: Map<string, number>;
  try {
    archiveBytesBySessionId = await readSessionTranscriptJsonlBytes(
      scope,
      stateDeletePlans.filter((plan) => plan.archiveTranscript).map((plan) => plan.sessionId),
      isCurrent,
      options.retainedExecution,
    );
  } catch (error) {
    recordFailure("SQLite session maintenance archive sizing failed", error, stateDeletePlans);
    await refreshSqliteSessionPlannerStatisticsBestEffort(
      scope,
      options.deletedEntriesBeforeMaintenance ?? 0,
      options,
    );
    return finish();
  }
  if (!isCurrent()) {
    return finish();
  }
  const publishedTranscripts: SessionLifecycleArchivedTranscript[] = [];
  let deletedEntries = options.deletedEntriesBeforeMaintenance ?? 0;
  for (const batch of buildSessionMaintenanceBatches({
    archiveBytesBySessionId,
    entryRemovals,
    stateDeletePlans,
  })) {
    if (!isCurrent()) {
      break;
    }
    let archivedTranscripts: SessionLifecycleArchivedTranscript[];
    let removalOutcomes: Array<
      Pick<SessionEntryMaintenancePlan["entryRemovals"][number], "sessionKey" | "maintenanceReason">
    > = [];
    let changedEntryRemovals: typeof removalOutcomes;
    let committedEntryRemovals: typeof removalOutcomes;
    let mcp: ReturnType<typeof captureMaintenanceMcpRetirement>;
    try {
      const materializedPlans = await withSqliteTranscriptArchiveSession(
        {
          ...toDatabaseOptions(scope),
          path: batch.stateDeletePlans[0]?.databasePath ?? scope.path,
        },
        () => materializeSessionStateDeletePlans(batch.stateDeletePlans),
      );
      if (!isCurrent()) {
        break;
      }
      const result = await withSqliteSessionDeletions(
        scope,
        batch.entryRemovals.flatMap(({ expectedEntry: entry, sessionKey }) =>
          entry ? [{ entry, sessionKey }] : [],
        ),
        async (assertCurrent) => {
          const assertCommitAllowed = () => {
            options.retainedExecution?.assertCurrent();
            assertCurrent();
            if (!isCurrent()) {
              throw new Error("SQLite automatic maintenance owner retired");
            }
          };
          removalOutcomes = batch.entryRemovals.map(({ sessionKey, maintenanceReason }) => ({
            sessionKey,
            maintenanceReason,
          }));
          mcp = captureMaintenanceMcpRetirement(batch.entryRemovals);
          const plan = createSessionMaintenanceFinalizationOperation({
            agentId: scope.agentId,
            ...(mcp && { retainedMcpSessionIds: mcp.sessionIds }),
            databaseOptions: toDatabaseOptions(scope),
            entries: batch.entryRemovals,
            materializedPlans,
          });
          return options.retainedExecution
            ? finalizeSessionMaintenanceInWorker(
                plan,
                options.retainedExecution,
                assertCommitAllowed,
                options.readCustody,
                mcp?.record,
              )
            : runSqliteSessionReclamation({
                diagnostics: { kind: "maintenance-finalize" },
                onMaintenanceMcpCommit: mcp?.record,
                assertCommitAllowed,
                plan,
              });
        },
      );
      archivedTranscripts = result.value.archivedTranscripts;
      const committedIndices = new Set(result.value.committedEntryIndices);
      changedEntryRemovals = removalOutcomes.filter((_, index) => !committedIndices.has(index));
      committedEntryRemovals = result.value.committedEntryIndices.map((index) =>
        expectDefined(removalOutcomes[index], "Missing committed maintenance entry"),
      );
    } catch (error) {
      recordFailure("SQLite session maintenance cleanup failed", error, batch.stateDeletePlans);
      break;
    } finally {
      await mcp
        ?.drain()
        .catch((error: unknown) => recordFailure("Session MCP retirement failed", error, []));
    }
    if (!isCurrent()) {
      break;
    }
    if (changedEntryRemovals.length > 0) {
      getChildLogger({ subsystem: "session-sqlite" }).warn(
        "SQLite session maintenance skipped changed entries",
        {
          agentId: scope.agentId,
          path: scope.path,
          sessionKeys: changedEntryRemovals.map((removal) => removal.sessionKey),
        },
      );
    }
    deletedEntries +=
      batch.workItems - (batch.entryRemovals.length - committedEntryRemovals.length);
    for (const removal of committedEntryRemovals) {
      if (removal.maintenanceReason === "model-run-pruned") {
        committedCounts.modelRunPruned += 1;
      } else if (removal.maintenanceReason === "pruned") {
        committedCounts.pruned += 1;
      } else if (removal.maintenanceReason === "capped") {
        committedCounts.capped += 1;
      }
    }
    try {
      publishedTranscripts.push(
        ...(await (options.publishArchives
          ? options.publishArchives(archivedTranscripts)
          : publishSessionStateArchives(scope, archivedTranscripts))),
      );
      archivePublicationError = undefined;
    } catch (error) {
      const message = "SQLite session maintenance archive publication failed";
      archivePublicationError = new Error(message, { cause: error });
      warn(message, error, batch.stateDeletePlans);
    }
  }
  if (isCurrent()) {
    await refreshSqliteSessionPlannerStatisticsBestEffort(scope, deletedEntries, options);
  }
  return finish(publishedTranscripts);
}
