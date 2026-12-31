import { resolveGlobalSingleton } from "../shared/global-singleton.js";

export function exceedsContextWindow(
  estimatedPromptTokens: number | undefined,
  windowTokens: number | undefined,
): boolean {
  return (
    typeof estimatedPromptTokens === "number" &&
    typeof windowTokens === "number" &&
    Number.isFinite(estimatedPromptTokens) &&
    Number.isFinite(windowTokens) &&
    windowTokens > 0 &&
    estimatedPromptTokens > windowTokens
  );
}

export function isToolBatchBoundarySafe(evidence: {
  pendingToolCalls: number;
  itemLifecycle: { startedCount: number; completedCount: number; activeCount: number };
  asyncActivity: boolean;
  parkedCodeModeRun: boolean;
  approvalPromptSent: boolean;
}): boolean {
  return (
    evidence.pendingToolCalls === 0 &&
    evidence.itemLifecycle.activeCount === 0 &&
    evidence.itemLifecycle.completedCount === evidence.itemLifecycle.startedCount &&
    !evidence.asyncActivity &&
    !evidence.parkedCodeModeRun &&
    !evidence.approvalPromptSent
  );
}

const DEFERRED_KEY = Symbol.for("openclaw.boundaryMaintenanceDeferred");
const deferredRuns = resolveGlobalSingleton(DEFERRED_KEY, () => new Set<string>());

export function deferBoundaryMaintenanceOnce(runId: string | undefined): boolean {
  if (!runId || deferredRuns.has(runId)) {
    return false;
  }
  deferredRuns.add(runId);
  return true;
}

const SUMMARY_WAITS_KEY = Symbol.for("openclaw.heldSummaryWaits");
const summaryWaits = resolveGlobalSingleton(
  SUMMARY_WAITS_KEY,
  () => new Map<string, "waiting" | "rebuilt">(),
);

/**
 * Records whether a run's request keeps its whole history for a held summary to replace. False
 * when it must not wait: a request already rebuilt without its summary never waits again.
 */
export function waitForHeldSummary(runId: string | undefined, applies: boolean): boolean {
  if (!runId || summaryWaits.get(runId) === "rebuilt") {
    return false;
  }
  if (applies) {
    summaryWaits.set(runId, "waiting");
  } else {
    summaryWaits.delete(runId);
  }
  return applies;
}

/** Whether a run still waits for a summary that was not applied; true once per run. */
export function endHeldSummaryWait(runId: string | undefined): boolean {
  if (!runId || summaryWaits.get(runId) !== "waiting") {
    return false;
  }
  summaryWaits.set(runId, "rebuilt");
  return true;
}

const SWITCH_SUMMARY_KEY = Symbol.for("openclaw.switchSummaryRuns");
const switchSummaryRuns = resolveGlobalSingleton(SWITCH_SUMMARY_KEY, () => new Set<string>());

export function claimSwitchSummary(runId: string | undefined): boolean {
  if (!runId || switchSummaryRuns.has(runId)) {
    return false;
  }
  switchSummaryRuns.add(runId);
  return true;
}

const DECLINED_KEY = Symbol.for("openclaw.engineCompactionDeclined");
const declinedRuns = resolveGlobalSingleton(DECLINED_KEY, () => new Set<string>());

export function declineEngineCompaction(runId: string): void {
  declinedRuns.add(runId);
}

export function isEngineCompactionDeclined(runId: string | undefined): boolean {
  return runId !== undefined && declinedRuns.has(runId);
}

/** Whether a run's request was rebuilt without its held summary, which it then leaves alone. */
export function skipsHeldSummary(runId: string | undefined): boolean {
  return runId !== undefined && summaryWaits.get(runId) === "rebuilt";
}

export function clearBoundaryMaintenance(runId: string): void {
  deferredRuns.delete(runId);
  summaryWaits.delete(runId);
  declinedRuns.delete(runId);
  switchSummaryRuns.delete(runId);
}

const HISTORY_GUARD_TIMEOUT_KEY = Symbol.for("openclaw.historyGuardSummaryTimeouts");
const historyGuardSummaryTimeouts = resolveGlobalSingleton(
  HISTORY_GUARD_TIMEOUT_KEY,
  () => new Map<string, { until: number; segment: string }>(),
);

export function historyGuardTimeoutKey(session: {
  getSessionId(): string;
  getSessionTarget(): { storePath?: string; sessionId?: string } | undefined;
}): string {
  const target = session.getSessionTarget();
  return `${target?.storePath ?? ""}\0${target?.sessionId ?? session.getSessionId()}`;
}

function pruneHistoryGuardSummaryTimeouts(now: number): void {
  for (const [sessionKey, pause] of historyGuardSummaryTimeouts) {
    if (pause.until <= now) {
      historyGuardSummaryTimeouts.delete(sessionKey);
    }
  }
}

export function rememberHistoryGuardSummaryTimeout(
  sessionKey: string,
  pause: { until: number; segment: string },
): void {
  pruneHistoryGuardSummaryTimeouts(Date.now());
  historyGuardSummaryTimeouts.set(sessionKey, pause);
}

export function defersHistoryGuardSummaryRetry(sessionKey: string, segment: string): boolean {
  const now = Date.now();
  pruneHistoryGuardSummaryTimeouts(now);
  const pause = historyGuardSummaryTimeouts.get(sessionKey);
  return pause !== undefined && pause.segment === segment && pause.until > now;
}

export function historyGuardTimeoutSegment(session: {
  getBranch(): ReadonlyArray<{ type: string; id: string }>;
}): string {
  return (
    session.getBranch().findLast((entry) => entry.type === "compaction" || entry.type === "reset")
      ?.id ?? ""
  );
}

export function clearHistoryGuardSummaryTimeout(sessionKey: string): void {
  historyGuardSummaryTimeouts.delete(sessionKey);
}

export function clearHistoryGuardSummaryTimeouts(): void {
  historyGuardSummaryTimeouts.clear();
}
