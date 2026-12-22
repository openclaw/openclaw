import { iterateProjectedAgentRunSessionKeys } from "../../infra/agent-run-projection.js";
import {
  buildProjectedAgentRunIndex,
  resolveProjectedAgentRunProgressState,
} from "../../infra/agent-run-registry.js";
import { readProcessClockNs } from "../../infra/process-clock.js";
import { sqliteReaderDatabasePathKey } from "../../infra/sqlite-reader-lifecycle.js";
import {
  assertDatabasePathIdentity,
  type DatabasePathIdentity,
} from "../../infra/sqlite-worker-identity.js";
import type { RetainedWorkerTransactionAdmission } from "../../infra/sqlite-worker-operation-settlement.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  collectSessionControllerTargets,
  runSessionMutation,
} from "../../sessions/session-controller.lifecycle.js";
import { runWithSessionControllerCleanup } from "../../sessions/session-controller.owner-context.js";
import { runQueuedStoreWrite, type StoreWriterQueue } from "../../shared/store-writer-queue.js";
import {
  openOpenClawAgentDatabase,
  resolveOpenClawAgentSqlitePath,
  type OpenClawAgentDatabase,
  type OpenClawAgentDatabaseOptions,
} from "../../state/openclaw-agent-db.js";
import { resolveExplicitIncognitoAgentSqliteTarget } from "../../state/openclaw-agent-db.paths.js";
import { preparePersonalSessionPins } from "../../state/user-preferences-session-pins.js";
import { resolveStateDir } from "../paths.js";
import {
  hasRetainedSessionTranscriptArchives,
  measureSessionPhysicalDiskUsage,
} from "./disk-budget.js";
import type {
  ArchivedSessionEvictionBatch,
  ArchivedSessionEvictionQuery,
  SessionDiskBudgetSweepResult,
} from "./disk-budget.types.js";
import { withSqliteTranscriptArchiveSession } from "./session-accessor.sqlite-archive-session.js";
import { publishSessionStateArchives } from "./session-accessor.sqlite-archive-store.js";
import { materializeSessionHistoryEvictionPlan } from "./session-accessor.sqlite-archive.js";
import type {
  SqliteSessionArchivePruningDiagnostics,
  SqliteSessionReclamationDiagnostics,
} from "./session-accessor.sqlite-contract.js";
import { emitArchivedTranscriptUpdates } from "./session-accessor.sqlite-events.js";
import type { SqliteSessionReclamationPlan } from "./session-accessor.sqlite-lifecycle-types.js";
import { refreshSqliteSessionPlannerStatisticsBestEffort } from "./session-accessor.sqlite-maintenance.js";
import {
  readSqliteSessionArchivePruning,
  withSqliteSessionPageReclamation,
} from "./session-accessor.sqlite-page-reclamation.js";
import { runSqliteSessionReclamation } from "./session-accessor.sqlite-reclamation-run.js";
import {
  resolveSessionReclamationDatabaseOptions,
  runExclusiveSqliteSessionReclamation,
} from "./session-accessor.sqlite-reclamation.js";
import {
  captureLifecycleDatabaseScope,
  resolveSqliteScope,
  resolveSqliteTranscriptArchiveDirectory,
  runExclusiveSqliteSessionWrite,
  toDatabaseOptions,
} from "./session-accessor.sqlite-scope.js";
import { withSqliteMutationWorkerLifetime } from "./session-accessor.sqlite-worker-request.js";
import {
  pruneAllSessionTranscriptArchivesToHighWater,
  reclaimSqliteFreePages,
} from "./session-history-archive-pruning.js";
import {
  createPhysicalBudgetResult,
  deferPhysicalBudgetForCheckpoint,
  getBudgetKickState,
  recordPhysicalBudgetOutcome,
  sessionHistoryBudgetStoreKey,
  PHYSICAL_BUDGET_CHECK_INTERVAL_MS,
  FORCED_PHYSICAL_BUDGET_CHECK_INTERVAL_MS,
  type SessionHistoryBudgetKick,
  type SessionHistoryDiskBudgetParams,
} from "./session-history-budget-state.js";
import {
  collectSessionAdmissionReferences,
  readHistoricalSessionIdsInDatabase,
} from "./session-history-eviction-candidates.js";
import { SqliteSessionMutationConflictError } from "./session-mutation-conflict-error.js";
import {
  assertSessionStoreReadCandidate,
  captureSessionStoreCandidateIdentities,
  type SessionStoreReadCandidate,
} from "./session-store-read-candidates.js";
import { captureSessionStoreReadCandidates } from "./session-store-target-inventory.js";
import { sessionStoreLane } from "./session-transcript-worker-resources.js";
import { withSessionHistoryWorkerDatabase } from "./session-transcript-worker-runtime.js";
import { normalizeStoreSessionKey } from "./store-entry.js";
import { resolveMaintenanceConfig } from "./store-maintenance-runtime.js";

/** Reports the same physical total enforce mode compares, without projecting logical row bytes. */
export async function inspectSqliteSessionHistoryDiskBudget(
  input: SessionHistoryDiskBudgetParams,
): Promise<{ diskBudget: SessionDiskBudgetSweepResult | null; wouldMutate: boolean }> {
  return inspectSessionHistoryDiskBudget(input, false);
}

async function inspectSessionHistoryDiskBudget(
  input: SessionHistoryDiskBudgetParams,
  physicalReclamation: boolean,
): Promise<{ diskBudget: SessionDiskBudgetSweepResult | null; wouldMutate: boolean }> {
  if (resolveExplicitIncognitoAgentSqliteTarget(input.storePath, { agentId: input.agentId })) {
    return { diskBudget: null, wouldMutate: false };
  }
  const params = { ...input, env: { ...(input.env ?? process.env) } };
  params.env.OPENCLAW_STATE_DIR = resolveStateDir(params.env);
  const { highWaterBytes, maxDiskBytes } = params.maintenance;
  if (maxDiskBytes == null || highWaterBytes == null) {
    return { diskBudget: null, wouldMutate: false };
  }
  const usage = await measureSessionPhysicalDiskUsage(params.storePath);
  const diskBudget = createPhysicalBudgetResult({
    totalBytesBefore: usage.totalBytes,
    maxBytes: maxDiskBytes,
    highWaterBytes,
    walBytesAfter: usage.databaseWalBytes,
  });
  if (!diskBudget.overBudget || params.mode !== "enforce") {
    return { diskBudget, wouldMutate: false };
  }
  const blocked = getBudgetKickState(params.storePath, params.maintenance).checkpointBlocked;
  if (blocked) {
    return {
      diskBudget: {
        ...diskBudget,
        deferredReason: "checkpoint-incomplete",
        checkpoint: blocked.checkpoint?.health,
        walBytesBefore: usage.databaseWalBytes,
        walBytesAfter: usage.databaseWalBytes,
      },
      wouldMutate: false,
    };
  }
  // Predict only definite reclamation: prunable archives or unprotected
  // historical generations. Checkpoint-only byte reclamation stays out of the
  // preview; applied summaries report it via their byte-decrease predicate.
  const resolved = resolveSqliteScope({
    ...(params.agentId ? { agentId: params.agentId } : {}),
    env: params.env,
    sessionKey: "",
    storePath: params.storePath,
  });
  const databaseOptions = toDatabaseOptions(resolved);
  const pruning = await readSqliteSessionArchivePruning(databaseOptions);
  if (
    (pruning?.archives.length ?? 0) > 0 ||
    (physicalReclamation && ((pruning?.freePages ?? 0) > 0 || usage.databaseWalBytes > 0)) ||
    (await hasRetainedSessionTranscriptArchives(params.storePath))
  ) {
    return { diskBudget, wouldMutate: true };
  }
  const personalPins = await preparePersonalSessionPins({ env: params.env });
  const candidates = await readHistoricalSessionIds({
    databaseOptions,
    personalSessionKeys: personalPins.sessionKeys,
    preserveRecentMs: params.maintenance.preserveRecentMs,
    reclamationMode: params.reclamationMode,
    storePath: params.storePath,
  });
  const archivedCandidates = await readDiskEvictableArchivedSessionBatch({
    databaseOptions,
    personalSessionKeys: personalPins.sessionKeys,
    limit: 1,
    preserveRecentMs: params.maintenance.preserveRecentMs,
  });
  return {
    diskBudget,
    wouldMutate: candidates.length > 0 || archivedCandidates.candidates.length > 0,
  };
}

/** Session ids owned by live runs or work admissions, without durable-reference protection. */
export function collectAdmissionProtectedSessionIds(params: {
  database: Pick<OpenClawAgentDatabase, "db">;
  storePath: string;
}): Set<string> {
  return collectSessionAdmissionReferences({
    database: params.database,
    admissionIdentities: [
      ...(collectSessionControllerTargets(undefined, params.storePath).get(params.storePath) ?? []),
      ...iterateProjectedAgentRunSessionKeys(buildProjectedAgentRunIndex()),
    ],
  });
}

async function readHistoricalSessionIds(params: {
  databaseOptions: OpenClawAgentDatabaseOptions;
  preserveRecentMs?: number | null;
  reclamationMode?: SessionHistoryDiskBudgetParams["reclamationMode"];
  storePath: string;
  personalSessionKeys: readonly string[];
}): Promise<string[]> {
  const input = {
    admissionIdentities: [
      ...params.personalSessionKeys,
      ...(collectSessionControllerTargets(undefined, params.storePath).get(params.storePath) ?? []),
      ...iterateProjectedAgentRunSessionKeys(buildProjectedAgentRunIndex()),
    ],
    preserveRecentMs: params.preserveRecentMs,
  };
  if (params.reclamationMode === "in-process") {
    return readHistoricalSessionIdsInDatabase({
      ...input,
      database: openOpenClawAgentDatabase(params.databaseOptions),
    });
  }
  return withSessionHistoryWorkerDatabase(
    params.databaseOptions,
    (owner) =>
      owner.readHistoricalEvictionCandidates({
        ...input,
        env: params.databaseOptions.env ?? process.env,
      }),
    sessionStoreLane,
  );
}

async function readDiskEvictableArchivedSessionBatch({
  databaseOptions,
  personalSessionKeys,
  ...query
}: Omit<ArchivedSessionEvictionQuery, "liveSessionKeys"> & {
  databaseOptions: OpenClawAgentDatabaseOptions;
  personalSessionKeys: readonly string[];
}): Promise<ArchivedSessionEvictionBatch> {
  const archived = {
    ...query,
    liveSessionKeys: [
      ...personalSessionKeys,
      ...iterateProjectedAgentRunSessionKeys(buildProjectedAgentRunIndex()),
    ],
  };
  const options = { ...databaseOptions, path: resolveOpenClawAgentSqlitePath(databaseOptions) };
  return withSqliteMutationWorkerLifetime(options, async ({ assertCurrent }) => {
    assertCurrent();
    const batch = await withSessionHistoryWorkerDatabase(
      options,
      (owner) =>
        owner.readArchivedEvictionCandidates({ archived, env: options.env ?? process.env }),
      sessionStoreLane,
    );
    assertCurrent();
    return batch;
  });
}

const log = createSubsystemLogger("sessions/history-eviction");

function assertSessionHistoryIdle(sessionKey: string | null): void {
  if (sessionKey && resolveProjectedAgentRunProgressState({ sessionKeys: [sessionKey] })) {
    throw new Error("Session became active; history eviction was canceled");
  }
}

function isSessionHistoryAdmitted(storePath: string, sessionId: string, sessionKey: string | null) {
  const ownerKey = sessionKey === null ? null : normalizeStoreSessionKey(sessionKey);
  return [
    ...(collectSessionControllerTargets(undefined, storePath).get(storePath) ?? []),
    ...iterateProjectedAgentRunSessionKeys(buildProjectedAgentRunIndex()),
  ].some(
    (identity) =>
      identity === sessionId ||
      (ownerKey !== null && normalizeStoreSessionKey(identity) === ownerKey),
  );
}

/** Fire-and-forget budget pass from the ordinary entry-write maintenance seam. */
export function kickSessionHistoryDiskBudgetMaintenance(input: SessionHistoryBudgetKick): void {
  if (resolveExplicitIncognitoAgentSqliteTarget(input.storePath, { agentId: input.agentId })) {
    return;
  }
  const maintenance = input.maintenanceConfig ?? resolveMaintenanceConfig();
  if (
    maintenance.mode !== "enforce" ||
    maintenance.maxDiskBytes == null ||
    maintenance.highWaterBytes == null
  ) {
    return;
  }
  const now = input.now ?? Date.now();
  const state = getBudgetKickState(input.storePath, maintenance);
  if (state.running) {
    if (input.force) {
      const env = { ...(input.env ?? process.env) };
      env.OPENCLAW_STATE_DIR = resolveStateDir(env);
      state.pendingForce = { ...input, env, maintenanceConfig: maintenance, now: undefined };
    }
    return;
  }
  const interval = input.force
    ? FORCED_PHYSICAL_BUDGET_CHECK_INTERVAL_MS
    : PHYSICAL_BUDGET_CHECK_INTERVAL_MS;
  const lastCheckAt = input.force ? state.lastForcedCheckAt : state.lastCheckAt;
  if (now < (state.blockedUntil ?? -Infinity) || now - lastCheckAt < interval) {
    // Like ordinary writes, coalesced deletes retry on subsequent activity.
    // Manual cleanup bypasses this scheduling gate entirely.
    return;
  }
  const params = { ...input, env: { ...(input.env ?? process.env) } };
  params.env.OPENCLAW_STATE_DIR = resolveStateDir(params.env);
  state.lastCheckAt = now;
  if (input.force) {
    state.lastForcedCheckAt = now;
  }
  state.running = true;
  const budgetParams: SessionHistoryDiskBudgetParams = {
    ...(params.agentId ? { agentId: params.agentId } : {}),
    env: params.env,
    storePath: params.storePath,
    mode: maintenance.mode,
    maintenance,
  };
  // Store-wide cleanup must not inherit the kicking turn's cancellation or custody.
  void runWithSessionControllerCleanup(() =>
    runSessionHistoryDiskBudgetMaintenance(budgetParams, true),
  )
    .catch((error: unknown) => {
      // Best-effort: budget pressure is retried on the next throttled kick,
      // but a persistently failing sweep must stay operator-visible — silent
      // failure here means unbounded disk growth with no signal.
      log.warn("session history disk-budget sweep failed; retrying on next kick", {
        error,
        storePath: params.storePath,
      });
    })
    .finally(() => {
      state.running = false;
      if (state.pendingForce) {
        const pending = state.pendingForce;
        state.pendingForce = undefined;
        kickSessionHistoryDiskBudgetMaintenance(pending);
      }
    });
}

// One enforcement pass per store at a time: overlapping passes (background
// kick vs `sessions cleanup`) would evict on stale usage measurements and
// prune each other's freshly extracted archives.
const SESSION_HISTORY_MAINTENANCE_QUEUES = new Map<string, StoreWriterQueue>();

/** Extracts historical sessions durably before reclaiming their SQLite rows. */
export async function enforceSqliteSessionHistoryDiskBudget(
  input: SessionHistoryDiskBudgetParams,
): Promise<SessionDiskBudgetSweepResult | null> {
  return runSessionHistoryDiskBudgetMaintenance(input, false);
}

async function runSessionHistoryDiskBudgetMaintenance(
  input: SessionHistoryDiskBudgetParams,
  automatic: boolean,
): Promise<SessionDiskBudgetSweepResult | null> {
  if (resolveExplicitIncognitoAgentSqliteTarget(input.storePath, { agentId: input.agentId })) {
    return null;
  }
  // Measurement and queued cleanup must keep the invoking shared-state owner.
  const params = { ...input, env: { ...(input.env ?? process.env) } };
  params.env.OPENCLAW_STATE_DIR = resolveStateDir(params.env);
  const candidates =
    params.mode === "enforce" &&
    params.maintenance.maxDiskBytes != null &&
    params.maintenance.highWaterBytes != null
      ? captureSessionStoreReadCandidates(params.storePath)
      : [];
  const identities = captureSessionStoreCandidateIdentities(candidates);
  return await runQueuedStoreWrite({
    queues: SESSION_HISTORY_MAINTENANCE_QUEUES,
    storePath: sessionHistoryBudgetStoreKey(params.storePath),
    label: "enforceSqliteSessionHistoryDiskBudget",
    fn: async () => {
      try {
        if (automatic && getBudgetKickState(params.storePath, params.maintenance).protected) {
          // Released readers can allow truncation without changing WAL length;
          // the throttled probe retries retained WAL as well as newly eligible data.
          const preview = await inspectSessionHistoryDiskBudget(params, true);
          if (!preview.wouldMutate) {
            recordPhysicalBudgetOutcome(params, preview.diskBudget);
            return preview.diskBudget;
          }
        }
        const result = await enforceSessionHistoryMaintenanceSerialized(params, {
          candidates,
          identities,
        });
        recordPhysicalBudgetOutcome(params, result);
        return result;
      } catch (error) {
        const state = getBudgetKickState(params.storePath, params.maintenance);
        if (!state.checkpointBlocked) {
          state.checkpointGate = undefined;
        }
        throw error;
      }
    },
  });
}

// Reclaims checkpointable pages, retained archives, then historical SQLite
// rows. Unreferenced session-dir artifacts (orphan transcripts, stale blobs)
// are owned by per-save store maintenance and `sessions cleanup`, not by this
// supplementary pressure pass.
async function enforceSessionHistoryMaintenanceSerialized(
  params: SessionHistoryDiskBudgetParams,
  source: {
    candidates: readonly SessionStoreReadCandidate[];
    identities: ReadonlyMap<string, DatabasePathIdentity>;
  },
): Promise<SessionDiskBudgetSweepResult | null> {
  const { highWaterBytes, maxDiskBytes } = params.maintenance;
  if (maxDiskBytes == null || highWaterBytes == null) {
    return null;
  }
  const initialUsage = await measureSessionPhysicalDiskUsage(params.storePath);
  if (initialUsage.totalBytes <= maxDiskBytes || params.mode === "warn") {
    return createPhysicalBudgetResult({
      totalBytesBefore: initialUsage.totalBytes,
      maxBytes: maxDiskBytes,
      highWaterBytes,
      walBytesAfter: initialUsage.databaseWalBytes,
    });
  }

  const resolved = captureLifecycleDatabaseScope(
    resolveSqliteScope({
      ...(params.agentId ? { agentId: params.agentId } : {}),
      env: params.env,
      sessionKey: "",
      storePath: params.storePath,
    }),
  );
  const physicalPath = assertSessionStoreReadCandidate(resolved.path, source.candidates);
  const expectedIdentity = source.identities.get(physicalPath);
  if (!expectedIdentity) {
    throw new Error("SQLite history cleanup target was not captured before measurement");
  }
  assertDatabasePathIdentity(resolved.path, expectedIdentity);
  return await withSqliteTranscriptArchiveSession(toDatabaseOptions(resolved), () =>
    enforceSessionHistoryMaintenanceForDatabase(
      params,
      initialUsage,
      resolved,
      highWaterBytes,
      maxDiskBytes,
      expectedIdentity,
    ),
  );
}

async function enforceSessionHistoryMaintenanceForDatabase(
  params: SessionHistoryDiskBudgetParams,
  initialUsage: Awaited<ReturnType<typeof measureSessionPhysicalDiskUsage>>,
  resolved: ReturnType<typeof resolveSqliteScope>,
  highWaterBytes: number,
  maxDiskBytes: number,
  expectedIdentity: DatabasePathIdentity,
): Promise<SessionDiskBudgetSweepResult> {
  const databaseOptions = toDatabaseOptions(resolved);
  const databasePath = resolveOpenClawAgentSqlitePath(databaseOptions);
  const budgetState = getBudgetKickState(params.storePath, params.maintenance);
  const checkpointGate = (budgetState.checkpointGate ??= {
    databasePath: sqliteReaderDatabasePathKey(databasePath),
    afterNs: readProcessClockNs(),
    completedAtNs: 0n,
  });
  const archiveDirectory = resolveSqliteTranscriptArchiveDirectory(resolved);
  const pruneArchives = (trigger: SqliteSessionArchivePruningDiagnostics["trigger"]) => {
    assertDatabasePathIdentity(databasePath, expectedIdentity);
    if (trigger === "after-eviction") {
      checkpointGate.afterNs = readProcessClockNs();
    }
    const archivePruning: SqliteSessionArchivePruningDiagnostics = { trigger };
    return pruneAllSessionTranscriptArchivesToHighWater({
      archiveDirectory,
      databaseOptions,
      diagnostics: archivePruning,
      checkpointGate,
      highWaterBytes,
      storePath: params.storePath,
      onCheckpointIncomplete: (checkpoint) =>
        deferPhysicalBudgetForCheckpoint(params, databasePath, checkpoint),
    });
  };
  let pruning = await pruneArchives("initial");
  let { usage, removedFiles } = pruning;
  let removedEntries = 0;
  let deletedSessionEntries = 0;
  const finish = () =>
    createPhysicalBudgetResult({
      totalBytesBefore: initialUsage.totalBytes,
      totalBytesAfter: usage.totalBytes,
      removedEntries,
      removedFiles,
      maxBytes: maxDiskBytes,
      highWaterBytes,
      walBytesAfter: usage.databaseWalBytes,
      ...(pruning.checkpointIncomplete
        ? {
            deferred: {
              checkpoint: pruning.checkpoint,
              walBytesBefore: initialUsage.databaseWalBytes,
              walBytesAfter: usage.databaseWalBytes,
            },
          }
        : {}),
    });
  if (pruning.checkpointIncomplete) {
    return finish();
  }
  const personalPins = await preparePersonalSessionPins({ env: params.env });
  const pinnedKeys = new Set(personalPins.sessionKeys.map(normalizeStoreSessionKey));
  const assertPersonalPins = (
    sessionKey: string | null,
    operation?: RetainedWorkerTransactionAdmission,
  ) => {
    if (
      !personalPins.isCurrent() ||
      (sessionKey !== null && pinnedKeys.has(normalizeStoreSessionKey(sessionKey)))
    ) {
      throw new SqliteSessionMutationConflictError(
        "personal session pins changed before history eviction",
      );
    }
    if (operation) {
      personalPins.retainOperation(operation);
    }
  };
  const candidates =
    usage.totalBytes > highWaterBytes
      ? await readHistoricalSessionIds({
          databaseOptions,
          personalSessionKeys: personalPins.sessionKeys,
          preserveRecentMs: params.maintenance.preserveRecentMs,
          reclamationMode: params.reclamationMode,
          storePath: params.storePath,
        })
      : [];

  for (const sessionId of candidates) {
    if (usage.totalBytes <= highWaterBytes) {
      break;
    }
    const eviction = await runSessionMutation({
      diagnosticLabel: "history-evict",
      scope: params.storePath,
      identities: [sessionId],
      run: async () => {
        await runExclusiveSqliteSessionWrite(
          resolved,
          async () => assertDatabasePathIdentity(databasePath, expectedIdentity),
          "session.history.eviction-prepare",
        );
        // Extract-before-delete is the retention invariant. The lifecycle hold
        // fences admission while the store writer is released for archive I/O.
        return await runExclusiveSqliteSessionReclamation(async () => {
          assertDatabasePathIdentity(databasePath, expectedIdentity);
          const plan = await materializeSessionHistoryEvictionPlan({
            agentId: databaseOptions.agentId,
            archiveDirectory,
            archiveTranscript: true,
            databasePath,
            reason: "deleted",
            sessionId,
            historyEviction: {
              expectedIdentity,
              preserveRecentMs: params.maintenance.preserveRecentMs,
            },
          });
          assertDatabasePathIdentity(databasePath, expectedIdentity);
          if (
            !plan ||
            (plan.snapshot.sessionKey !== null &&
              pinnedKeys.has(normalizeStoreSessionKey(plan.snapshot.sessionKey))) ||
            isSessionHistoryAdmitted(params.storePath, sessionId, plan.snapshot.sessionKey)
          ) {
            return null;
          }
          const diagnostics: SqliteSessionReclamationDiagnostics = {};
          const reclamationPlan = {
            databaseOptions: resolveSessionReclamationDatabaseOptions(databaseOptions),
            diskBudget: { preserveRecentMs: params.maintenance.preserveRecentMs },
            kind: "history-eviction",
            materializedPlans: [plan],
            protectedSessionIds: [],
            sessionId,
          } satisfies SqliteSessionReclamationPlan;
          const reclaimed = await runSqliteSessionReclamation({
            diagnostics,
            assertCommitAllowed: (operation) => {
              assertPersonalPins(plan.snapshot.sessionKey, operation);
              assertDatabasePathIdentity(databasePath, expectedIdentity);
              // Durable entry references and the window snapshot are checked under the
              // worker transaction. Only its exact owner and id need live host admission.
              if (isSessionHistoryAdmitted(params.storePath, sessionId, plan.snapshot.sessionKey)) {
                throw new Error("Session became active; history eviction was canceled");
              }
            },
            plan: reclamationPlan,
          });
          if (!reclaimed.value.deleted) {
            return null;
          }
          return {
            archivedTranscripts: reclaimed.value.archivedTranscripts,
          };
        });
      },
    });
    if (!eviction) {
      // A no-op can outlive a peer freeing space. Refresh after both holds
      // release so the next candidate cannot use stale physical pressure.
      usage = await measureSessionPhysicalDiskUsage(params.storePath);
      continue;
    }
    // The lifecycle and SQLite writer lanes are both released before file I/O;
    // publication reacquires the writer only for its short status commit.
    assertDatabasePathIdentity(databasePath, expectedIdentity);
    const publishedArchives = await publishSessionStateArchives(
      resolved,
      eviction.archivedTranscripts,
      () => assertDatabasePathIdentity(databasePath, expectedIdentity),
    );
    removedEntries += 1;
    emitArchivedTranscriptUpdates(publishedArchives);
    // Publication adds both the derived file and SQLite status WAL after the
    // deletion measurement. Re-read physical usage before declaring high water.
    usage = await measureSessionPhysicalDiskUsage(params.storePath);
    if (usage.totalBytes > highWaterBytes) {
      // Reclaim archives (oldest first, including ones this pass committed)
      // before spending another session's rows: each session's data should be
      // destroyed at most once, and pruning an extracted copy beats evicting
      // additional searchable history. No prune runs between an archive write
      // and its row-deletion commit, so a sole copy is never mid-flight here.
      const repruned = await pruneArchives("after-eviction");
      pruning = repruned;
      removedFiles += repruned.removedFiles;
      usage = repruned.usage;
      if (repruned.checkpointIncomplete) {
        return finish();
      }
    }
  }

  if (usage.totalBytes > highWaterBytes) {
    // Candidates are exhausted but archives may remain; finish the pass at the
    // target instead of returning over budget with removable artifacts.
    const finalPrune = await pruneArchives("final");
    pruning = finalPrune;
    removedFiles += finalPrune.removedFiles;
    usage = finalPrune.usage;
    if (finalPrune.checkpointIncomplete) {
      return finish();
    }
  }

  if (usage.totalBytes > highWaterBytes) {
    let after: { archivedAt: number; sessionKey: string } | undefined;
    while (usage.totalBytes > highWaterBytes) {
      const batch = await readDiskEvictableArchivedSessionBatch({
        ...(after ? { after } : {}),
        databaseOptions,
        personalSessionKeys: personalPins.sessionKeys,
        preserveRecentMs: params.maintenance.preserveRecentMs,
      });
      if (batch.candidates.length === 0) {
        break;
      }
      after = batch.cursor;
      for (const candidate of batch.candidates) {
        if (usage.totalBytes <= highWaterBytes) {
          break;
        }
        const deletion = await runSessionMutation({
          diagnosticLabel: "archived-delete",
          scope: params.storePath,
          identities: [candidate.sessionKey, candidate.entry.sessionId],
          run: async () => {
            const { deleteDiskBudgetSessionEntryLifecycle } =
              await import("./session-accessor.sqlite-lifecycle.js");
            return await deleteDiskBudgetSessionEntryLifecycle(
              {
                ...(params.agentId ? { agentId: params.agentId } : {}),
                archiveTranscript: false,
                deleteDeliveryArtifacts: true,
                deleteTranscriptWithoutArchive: true,
                commitGuard: (operation) => {
                  assertSessionHistoryIdle(candidate.sessionKey);
                  assertPersonalPins(candidate.sessionKey, operation);
                },
                expectedEntry: candidate.entry,
                expectedSessionId: candidate.entry.sessionId,
                storePath: params.storePath,
                target: { canonicalKey: candidate.sessionKey, storeKeys: [candidate.sessionKey] },
              },
              resolved,
            );
          },
        });
        if (!deletion.deleted) {
          usage = await measureSessionPhysicalDiskUsage(params.storePath);
          continue;
        }
        removedEntries += 1;
        deletedSessionEntries += 1;
        const pageDiagnostics: SqliteSessionArchivePruningDiagnostics = {
          trigger: "after-eviction",
        };
        checkpointGate.afterNs = readProcessClockNs();
        const checkpointCompleted = await withSqliteSessionPageReclamation(
          databaseOptions,
          async (reclaimPages, assertCurrent, preparedOptions) => {
            try {
              return await reclaimSqliteFreePages(preparedOptions, pageDiagnostics, {
                reclaimPages,
                checkpointGate,
                assertCurrent,
                onCheckpointIncomplete: (checkpoint) =>
                  deferPhysicalBudgetForCheckpoint(params, databasePath, checkpoint),
              });
            } catch {
              // The durable deletion succeeded; a later pass can reclaim pages.
              assertCurrent();
              return true;
            }
          },
        );
        usage = await measureSessionPhysicalDiskUsage(params.storePath);
        if (!checkpointCompleted) {
          pruning = {
            usage,
            removedFiles: 0,
            checkpointIncomplete: pageDiagnostics.checkpointIncomplete ?? 1,
            checkpoint: pageDiagnostics.checkpoint,
          };
          return finish();
        }
      }
      if (batch.exhausted) {
        break;
      }
    }
  }
  if (removedEntries > 0) {
    // Historical generations do not change entry cardinality. Whole-database
    // analysis after their eviction stalls foreground writers on large stores.
    await refreshSqliteSessionPlannerStatisticsBestEffort(resolved, deletedSessionEntries);
    usage = await measureSessionPhysicalDiskUsage(params.storePath);
  }

  return finish();
}
