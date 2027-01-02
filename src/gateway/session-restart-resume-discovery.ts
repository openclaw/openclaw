import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveSubagentChildAuthority } from "../agents/subagents/registry/subagent-child-owner-match.js";
import {
  getSubagentRunsForRequesterSession,
  listSubagentRequesterSessionKeys,
} from "../agents/subagents/registry/subagent-registry-memory.js";
import type { resolveSessionYieldWait } from "../agents/subagents/registry/subagent-registry-read.js";
import type { SubagentRunRecord } from "../agents/subagents/registry/subagent-registry.types.js";
import { readSessionEntrySummariesInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { listOrphanedSessionPendingInputTargets } from "../config/sessions/session-pending-input-withdrawal.js";
import { isRestartRecoveryPending } from "../config/sessions/session-restart-recovery.js";
import {
  completeRestartResumeMarkerFromOriginalRun,
  createRestartResumeMarker,
  hasAdmittedRestartSource,
  hasCompletedPendingFinalDeliveryForRun,
  isRestartResumeEntryOutOfScope,
  restartResumeMarkerMatchesRun,
} from "../config/sessions/session-restart-resume-scope.js";
import type { restartResumeSkipReason } from "../config/sessions/session-run-lifecycle-projection.js";
import { prepareSessionStoreTargetInventory } from "../config/sessions/session-store-target-inventory.js";
import { prepareSessionStoreTargetInventoryRead } from "../config/sessions/session-store-target-runtime.js";
import { listConfiguredSessionStoreAgentIds } from "../config/sessions/targets-configured-agents.js";
import { isTerminalSessionStatus, type InternalSessionEntry } from "../config/sessions/types.js";
import { hasAgentRunContextExecutionOwner } from "../infra/agent-run-registry.js";
import { sleepWithAbort } from "../infra/backoff.js";
import type { GatewayRestartResumeWindow } from "../infra/gateway-boot-lifecycle.js";
import { retryAsync, type RetryOptions } from "../infra/retry.js";
import { isSubagentSessionKey } from "../sessions/session-key-utils.js";
import { createDeferredCore, type Deferred } from "../shared/deferred.js";
import type { GatewayRequestContext } from "./server-methods/types.js";

export type RestartResumeParams = {
  context: GatewayRequestContext;
  signal: AbortSignal;
  log: { warn: (message: string) => void };
};

export type RestartStoreTarget = {
  agentId: string;
  physicalAgentId: string;
  storePath: string;
  env?: NodeJS.ProcessEnv;
};
export type PreparedRestartSession = {
  ready: Deferred;
  requested: boolean;
  predecessors?: ReadonlySet<PreparedRestartSession>;
};

export type PreparedRestartStore = {
  target: RestartStoreTarget;
  windows?: GatewayRestartResumeWindow[];
  entries: Awaited<ReturnType<typeof readSessionEntrySummariesInWorker>>;
  orphaned: Awaited<ReturnType<typeof listOrphanedSessionPendingInputTargets>>;
  queuedInputDiscoveryComplete: boolean;
  outOfScope: Set<string>;
  sessions: Map<string, PreparedRestartSession>;
};

type RestartStorePreparation = Pick<RestartResumeParams, "signal" | "log"> & {
  context: Pick<GatewayRequestContext, "restartResumeWindows">;
};

function hasOpenRequesterChild(sessionKey: string): boolean {
  for (const child of getSubagentRunsForRequesterSession(sessionKey)) {
    const status = child.delivery?.status;
    if (status === "pending" || (status === "delivered" && !child.cleanupCompletedAt)) {
      return true;
    }
  }
  return false;
}

export async function discoverRestartSessionStores(
  params: RestartResumeParams,
  env?: NodeJS.ProcessEnv,
  physicalAgentId?: string,
): Promise<RestartStoreTarget[]> {
  const { context, signal } = params;
  signal.throwIfAborted();
  const cfg = context.getRuntimeConfig();
  const configured = listConfiguredSessionStoreAgentIds(cfg);
  const agentIds =
    physicalAgentId && !cfg.session?.store
      ? configured.filter((id) => id === physicalAgentId)
      : configured;
  const inventory = prepareSessionStoreTargetInventoryRead(
    prepareSessionStoreTargetInventory(cfg, agentIds, env, "configured"),
  );
  return inventory.withRead(
    async (snapshot) =>
      snapshot.agents.flatMap(({ reads }) =>
        reads.map(({ target, database }) => ({
          ...target,
          storePath: database.path,
          physicalAgentId: database.agentId,
          ...(env ? { env } : {}),
        })),
      ),
    () => signal.throwIfAborted(),
    signal,
  );
}

async function prepareRestartStore(
  params: RestartStorePreparation,
  target: RestartStoreTarget,
): Promise<PreparedRestartStore | undefined> {
  const { signal, log } = params;
  const retry: RetryOptions = {
    attempts: 4,
    minDelayMs: 250,
    maxDelayMs: 1_000,
    shouldRetry: () => !signal.aborted,
    sleep: (ms) => sleepWithAbort(ms, signal, { ref: false }),
    onRetry: ({ err, delayMs }) =>
      log.warn(
        `Agent ${target.agentId} resume deferred: agent database unavailable: ${String(err)}; retrying in ${delayMs}ms`,
      ),
  };
  let orphaned: PreparedRestartStore["orphaned"] = [];
  let queuedInputDiscoveryComplete = false;
  try {
    orphaned = await retryAsync(() => listOrphanedSessionPendingInputTargets(target), retry);
    signal.throwIfAborted();
    queuedInputDiscoveryComplete = true;
  } catch (error) {
    signal.throwIfAborted();
    log.warn(`Skipped queued input recovery for agent ${target.agentId}: ${String(error)}`);
  }
  const orphanedKeys = new Set(orphaned.map(({ sessionKey }) => sessionKey));
  let selected: Pick<PreparedRestartStore, "entries" | "outOfScope">;
  try {
    selected = await retryAsync(async () => {
      const outOfScope = new Set(isRestartResumeEntryOutOfScope({}) ? orphanedKeys : []);
      const entries = await readSessionEntrySummariesInWorker({
        ...target,
        restartRecovery: {
          signal,
          sessionKeys: [
            ...orphanedKeys,
            ...[...listSubagentRequesterSessionKeys()].filter(hasOpenRequesterChild),
          ],
          select: ({ sessionKey, entry }) => {
            if (orphanedKeys.has(sessionKey)) {
              if (isRestartResumeEntryOutOfScope(entry)) {
                outOfScope.add(sessionKey);
              } else {
                outOfScope.delete(sessionKey);
              }
            }
            return Boolean(
              entry.resumeAfterRestart ||
              entry.mainRestartRecovery ||
              (entry.status === undefined &&
                (entry.lifecycleRunId ||
                  (orphanedKeys.has(sessionKey) && isSubagentSessionKey(sessionKey)))) ||
              hasOpenRequesterChild(sessionKey),
            );
          },
        },
      });
      return { entries, outOfScope };
    }, retry);
    signal.throwIfAborted();
  } catch (error) {
    signal.throwIfAborted();
    log.warn(
      `Agent ${target.agentId} restart recovery could not read its sessions after retries: ${String(error)}. Resume markers remain saved for the next restart.`,
    );
    return undefined;
  }
  const windows = params.context.restartResumeWindows;
  return {
    target,
    ...selected,
    orphaned,
    queuedInputDiscoveryComplete,
    sessions: new Map(
      [...selected.entries, ...orphaned].map(({ sessionKey }) => [
        sessionKey,
        { ready: createDeferredCore(), requested: false },
      ]),
    ),
    windows:
      windows && Object.hasOwn(windows, target.physicalAgentId)
        ? windows[target.physicalAgentId]
        : undefined,
  };
}

export async function prepareRestartStores(
  params: RestartStorePreparation,
  targets: RestartStoreTarget[],
): Promise<PreparedRestartStore[] | undefined> {
  const prepared: PreparedRestartStore[] = [];
  for (const target of targets) {
    const store = await prepareRestartStore(params, target);
    if (!store) {
      return undefined;
    }
    prepared.push(store);
  }
  return prepared;
}

const LEGACY_RESTART_RESUME_WINDOW_MS = 6 * 60 * 60 * 1000;

export function resolveStartupRestartMarker(
  selected: InternalSessionEntry,
  sameRunAsSnapshot: boolean,
  {
    parked,
    skip,
    windows,
    retained,
    hasUnreadInput,
  }: {
    parked: ReturnType<typeof resolveSessionYieldWait>;
    skip: ReturnType<typeof restartResumeSkipReason>;
    windows: PreparedRestartStore["windows"];
    retained?: SubagentRunRecord;
    hasUnreadInput?: boolean;
  },
) {
  const unstartedRun =
    skip === "subagent" && hasUnreadInput && !selected.lifecycleRunId ? retained?.runId : undefined;
  const runId = selected.lifecycleRunId ?? unstartedRun;
  const orphanedRun =
    (!parked || parked === "resume") &&
    runId &&
    sameRunAsSnapshot &&
    selected.status === undefined &&
    (!skip ||
      unstartedRun ||
      (skip === "subagent" &&
        retained !== undefined &&
        isRestartRecoveryPending(selected, { runId: retained.runId }))) &&
    !hasAgentRunContextExecutionOwner(runId) &&
    (!selected.activeWriterRunId || !hasAgentRunContextExecutionOwner(selected.activeWriterRunId))
      ? runId
      : undefined;
  const stale =
    Boolean(selected.resumeAfterRestart || orphanedRun || parked || selected.mainRestartRecovery) &&
    isRestartResumeEntryOutOfScope(selected);
  const admitted = selected.resumeAfterRestart?.admittedSource
    ? selected.resumeAfterRestart
    : undefined;
  const savedMarker = admitted ? undefined : selected.resumeAfterRestart;
  if (stale) {
    return { orphanedRun, marker: undefined, reason: "scope-changed" };
  }
  if (
    selected.status === "done" &&
    selected.resumeAfterRestart?.sourceRunId !== undefined &&
    restartResumeMarkerMatchesRun(selected.resumeAfterRestart, selected.lastRunId)
  ) {
    return { orphanedRun, marker: undefined, reason: "marker-run-completed" };
  }
  if (
    sameRunAsSnapshot &&
    !parked &&
    !skip &&
    hasCompletedPendingFinalDeliveryForRun(selected, savedMarker?.sourceRunId ?? orphanedRun)
  ) {
    return { orphanedRun, marker: undefined, reason: "reply-completed" };
  }
  const startedAt = unstartedRun ? retained?.createdAt : selected.startedAt;
  const inCrashWindow = windows?.some(
    (window) =>
      startedAt !== undefined && startedAt >= window.startedAt && startedAt < window.endedAt,
  );
  const crashed =
    !retained && inCrashWindow && hasAdmittedRestartSource(admitted, orphanedRun)
      ? admitted
      : undefined;
  const operatorSource =
    inCrashWindow || parked
      ? (retained?.requesterOperatorSource ?? crashed?.admittedSource)
      : ({ kind: "unavailable", reason: "no-source" } as const);
  const resumedMarker =
    savedMarker &&
    sameRunAsSnapshot &&
    retained &&
    resolveSubagentChildAuthority(retained, selected).status === "verified"
      ? completeRestartResumeMarkerFromOriginalRun(selected, savedMarker, retained)
      : savedMarker;
  const marker =
    resumedMarker ??
    (parked ||
    (orphanedRun && (inCrashWindow || !skip)) ||
    (selected.mainRestartRecovery &&
      selected.abortedLastRun === true &&
      selected.status === "interrupted" &&
      selected.updatedAt <= performance.timeOrigin &&
      selected.updatedAt >= performance.timeOrigin - LEGACY_RESTART_RESUME_WINDOW_MS)
      ? createRestartResumeMarker(
          orphanedRun
            ? {
                sourceRunId: orphanedRun,
                ...(crashed?.memoryImport && { memoryImport: crashed.memoryImport }),
                ...(crashed?.sourcePolicy !== undefined && { sourcePolicy: crashed.sourcePolicy }),
                ...(crashed?.route && { route: crashed.route }),
                ...(operatorSource && { operatorSource }),
              }
            : {},
        )
      : undefined);
  if (marker) {
    const limit = restartResumeMarkerMatchesRun(marker, retained?.runId)
      ? retained?.toolsAllow
      : undefined;
    return {
      orphanedRun,
      marker: limit
        ? {
            ...marker,
            sourcePolicy: { ...asOptionalRecord(marker.sourcePolicy), toolsAllow: limit },
          }
        : marker,
      reason: undefined,
    };
  }
  if (orphanedRun) {
    return { orphanedRun, marker, reason: "orphaned-run-interrupted" };
  }
  if (!sameRunAsSnapshot) {
    return { orphanedRun, marker, reason: "run-changed" };
  }
  if (skip) {
    return { orphanedRun, marker, reason: skip };
  }
  const currentRunId = selected.lifecycleRunId ?? selected.lastRunId;
  if (
    admitted?.sourceRunId &&
    currentRunId &&
    !restartResumeMarkerMatchesRun(admitted, currentRunId)
  ) {
    return { orphanedRun, marker, reason: "marker-run-superseded" };
  }
  if (selected.status === "interrupted" && selected.mainRestartRecovery) {
    return { orphanedRun, marker, reason: "legacy-interrupted-ineligible" };
  }
  if (isTerminalSessionStatus(selected.status)) {
    return { orphanedRun, marker, reason: `session-${selected.status}` };
  }
  return {
    orphanedRun,
    marker,
    reason: selected.lifecycleRunId ? "run-still-owned" : "no-interrupted-run",
  };
}
