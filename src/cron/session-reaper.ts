import path from "node:path";
import { stopSessionExecProcesses } from "../agents/bash-process-control.js";
import { listAutomationRunScopeKeys } from "../agents/bash-process-observation.js";
import {
  buildPendingGeneratedMediaSessionKeySet,
  hasPendingGeneratedMediaTaskForSessionKey,
} from "../agents/media-generation-activity.js";
import { assertSubagentReadContext } from "../agents/subagents/registry/subagent-registry-read-cache.js";
import { parseDurationMs } from "../cli/parse-duration.js";
import {
  applySessionEntryLifecycleMutation,
  type SessionEntryLifecycleRemoval,
} from "../config/sessions/session-accessor.js";
import { readExpiredCronRunEntriesInWorker } from "../config/sessions/session-entry-read-maintenance.js";
import { readSessionEntriesFromStoreInWorker } from "../config/sessions/session-entry-read-runtime.js";
import type { CronConfig } from "../config/types.cron.js";
import { formatErrorMessage } from "../infra/errors.js";
import { normalizeAgentId, parseAgentSessionKey } from "../routing/session-key.js";
import { isCompetingSessionControllerWorkActive } from "../sessions/session-controller.lifecycle.js";
import { isCronRunSessionKey } from "../sessions/session-key-utils.js";
import {
  sessionChanges,
  sessionChangeScopeAffectsStoredRows,
} from "../sessions/session-row-changes.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { readAgentDeletionJournalStatusInWorker } from "../state/agent-deletion-journal.read.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import type { CronAgentAvailability } from "./agent-availability.js";
import { prepareCronDescendantDeletion } from "./isolated-agent/run-subagent-registry.runtime.js";
import { deleteCronSessionViaGateway } from "./isolated-agent/session-cleanup.js";
import { resolveCronAgentSessionKey } from "./isolated-agent/session-key.js";
import { prepareCronRunChildGuard } from "./run-continuation-child.js";
import type { Logger } from "./service/state.js";

const DEFAULT_RETENTION_MS = 24 * 3_600_000;

const MIN_SWEEP_INTERVAL_MS = 5 * 60_000;

type ReaperTarget = {
  agentId: string;
  retentionMs: number;
  lastSweepAtMs: number;
  nextSweepAtMs: number;
};

const reaper = resolveGlobalSingleton<{
  targets: Map<string, ReaperTarget>;
  unsubscribe?: () => void;
}>(
  Symbol.for("openclaw.cronSessionReaper"),
  () => ({ targets: new Map() }),
  (state) => {
    state.unsubscribe?.();
    state.unsubscribe = undefined;
    state.targets.clear();
  },
);

function ensureReaperSubscription(): void {
  reaper.unsubscribe ??= sessionChanges.subscribeFacts((change) => {
    if (!sessionChangeScopeAffectsStoredRows(change)) {
      return;
    }
    if (!("all" in change) && !isCronRunSessionKey(change.sessionKey)) {
      return;
    }
    const agentId = "all" in change ? undefined : parseAgentSessionKey(change.sessionKey)?.agentId;
    for (const target of reaper.targets.values()) {
      if (!agentId || target.agentId === normalizeAgentId(agentId)) {
        target.nextSweepAtMs = 0;
      }
    }
  });
}

function reaperTargetKey(agentId: string, storePath: string): string {
  return `${normalizeAgentId(agentId)}\0${path.resolve(storePath)}`;
}

function resolveRetentionMs(cronConfig?: CronConfig): number | null {
  if (cronConfig?.sessionRetention === false) {
    return null;
  }
  const raw = cronConfig?.sessionRetention;
  if (typeof raw === "string" && raw.trim()) {
    try {
      const ms = parseDurationMs(raw.trim(), { defaultUnit: "h" });
      if (ms <= 0) {
        return null;
      }
      return ms;
    } catch {
      return DEFAULT_RETENTION_MS;
    }
  }
  return DEFAULT_RETENTION_MS;
}

type ReaperResult = {
  swept: boolean;
  pruned: number;
};

export async function removeCronJobBaseSession(params: {
  agentId: string;
  jobId: string;
  sessionStorePath: string;
}): Promise<boolean> {
  const sessionKey = resolveCronAgentSessionKey({
    agentId: params.agentId,
    sessionKey: `cron:${params.jobId}`,
  });
  const context = captureOpenClawStateWorkerContext();
  await stopSessionExecProcesses(
    [`${sessionKey}:trigger`, ...listAutomationRunScopeKeys(sessionKey)],
    () => assertSubagentReadContext(context),
  );
  const read = await readSessionEntriesFromStoreInWorker({
    agentId: params.agentId,
    storePath: params.sessionStorePath,
    sessionKeys: [sessionKey],
    env: context.environment,
  });
  assertSubagentReadContext(context);
  const existing = read.entries.find((row) => row.sessionKey === sessionKey)?.entry;
  if (!existing) {
    return false;
  }
  const sessionId = existing.sessionId.trim();
  if (sessionId) {
    return await deleteCronSessionViaGateway({
      agentSessionKey: sessionKey,
      sessionId,
      lifecycleRevision: existing.lifecycleRevision,
      sessionUpdatedAt: existing.updatedAt,
    });
  }
  const result = await applySessionEntryLifecycleMutation({
    agentId: params.agentId,
    env: context.environment,
    commitGuard: () => assertSubagentReadContext(context),
    storePath: params.sessionStorePath,
    removals: [{ sessionKey, archiveRemovedTranscript: true, expectedEntry: existing }],
  });
  return result.removedEntries > 0;
}

export async function sweepCronRunSessions(params: {
  cronConfig?: CronConfig;
  agentId: string;
  sessionStorePath: string;
  isAgentAvailable?: CronAgentAvailability;
  nowMs?: number;
  log: Logger;
}): Promise<ReaperResult> {
  const retentionMs = resolveRetentionMs(params.cronConfig);
  if (retentionMs === null) {
    return { swept: false, pruned: 0 };
  }

  const now = params.nowMs ?? Date.now();
  const storePath = params.sessionStorePath;
  const targetKey = reaperTargetKey(params.agentId, storePath);
  const previous = reaper.targets.get(targetKey);

  if (
    previous?.retentionMs === retentionMs &&
    now >= previous.lastSweepAtMs &&
    (now - previous.lastSweepAtMs < MIN_SWEEP_INTERVAL_MS || now < previous.nextSweepAtMs)
  ) {
    return { swept: false, pruned: 0 };
  }

  ensureReaperSubscription();
  const target: ReaperTarget = {
    agentId: normalizeAgentId(params.agentId),
    retentionMs,
    lastSweepAtMs: now,
    nextSweepAtMs: Infinity,
  };
  reaper.targets.set(targetKey, target);

  let pruned = 0;
  let transcriptCleanupError: unknown;
  try {
    const context = captureOpenClawStateWorkerContext();
    const assertCurrent = () => assertSubagentReadContext(context);
    const deletionStatus = await readAgentDeletionJournalStatusInWorker(params.agentId, {
      env: context.environment,
    });
    if (
      deletionStatus !== "absent" ||
      params.isAgentAvailable?.(params.agentId, { deletionBlocked: false }) === false
    ) {
      params.log.debug({ agentId: params.agentId }, "cron-reaper: skipped unavailable agent");
      target.nextSweepAtMs = 0;
      return { swept: false, pruned: 0 };
    }
    const cutoff = now - retentionMs;
    let pendingMediaSessionKeys: Set<string> | undefined;
    const removals: SessionEntryLifecycleRemoval[] = [];
    const { entries: expiredEntries, nextCronRunUpdatedAt } =
      await readExpiredCronRunEntriesInWorker({
        agentId: params.agentId,
        storePath,
        env: context.environment,
        updatedBefore: cutoff,
      });
    target.nextSweepAtMs = Math.min(
      target.nextSweepAtMs,
      nextCronRunUpdatedAt === null
        ? Infinity
        : nextCronRunUpdatedAt === undefined
          ? 0
          : nextCronRunUpdatedAt + retentionMs + 1,
    );
    const continuations = expiredEntries.flatMap(({ sessionKey, entry }) =>
      entry.cronRunContinuation ? [{ sessionKey, sessionId: entry.sessionId }] : [],
    );
    const descendants =
      continuations.length > 0
        ? await prepareCronDescendantDeletion(continuations.map((run) => run.sessionKey))
        : undefined;
    using guard =
      continuations.length > 0
        ? await prepareCronRunChildGuard(
            { agentId: params.agentId, storePath, env: context.environment },
            continuations,
          )
        : undefined;
    for (const { sessionKey, entry } of expiredEntries) {
      if (entry.cronRunContinuation) {
        pendingMediaSessionKeys ??= buildPendingGeneratedMediaSessionKeySet();
        if (
          pendingMediaSessionKeys.has(sessionKey) ||
          descendants?.hasUnsettled(sessionKey) ||
          guard?.preserve(sessionKey)
        ) {
          continue;
        }
      }
      if (
        entry.sessionId &&
        isCompetingSessionControllerWorkActive(storePath, [sessionKey, entry.sessionId])
      ) {
        continue;
      }
      removals.push({
        sessionKey,
        expectedEntry: entry,
        ...(entry.sessionId ? { expectedSessionId: entry.sessionId } : {}),
        expectedUpdatedAt: entry.updatedAt,
        archiveRemovedTranscript: true,
      });
    }
    if (removals.length > 0) {
      const result = await applySessionEntryLifecycleMutation({
        agentId: params.agentId,
        env: context.environment,
        storePath,
        removals,
        skipMaintenance: true,
        commitGuard: () => {
          assertCurrent();
          for (const removal of removals) {
            if (
              removal.expectedEntry?.cronRunContinuation &&
              (guard?.preserve(removal.sessionKey) ||
                descendants?.hasUnsettled(removal.sessionKey) ||
                hasPendingGeneratedMediaTaskForSessionKey(removal.sessionKey))
            ) {
              throw new Error(
                `Cannot prune cron run continuation while a child or pending work needs ${removal.sessionKey}`,
              );
            }
          }
        },
        captureArtifactCleanupError: true,
      });
      pruned = result.removedEntries;
      transcriptCleanupError = result.artifactCleanupError;
    }
  } catch (err) {
    target.nextSweepAtMs = 0;
    params.log.warn({ err: String(err) }, "cron-reaper: failed to sweep session store");
    return { swept: false, pruned: 0 };
  }

  if (transcriptCleanupError) {
    params.log.warn(
      { err: formatErrorMessage(transcriptCleanupError) },
      "cron-reaper: transcript cleanup failed",
    );
  }

  if (pruned > 0) {
    params.log.info(
      { pruned, retentionMs },
      `cron-reaper: pruned ${pruned} expired cron run session(s)`,
    );
  }

  return { swept: true, pruned };
}

function resetReaperThrottle(): void {
  reaper.unsubscribe?.();
  reaper.unsubscribe = undefined;
  reaper.targets.clear();
}

if (process.env.VITEST || process.env.NODE_ENV === "test") {
  (globalThis as Record<PropertyKey, unknown>)[Symbol.for("openclaw.cronSessionReaperTestApi")] = {
    resetReaperThrottle,
  };
}
