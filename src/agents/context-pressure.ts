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

const DECLINED_KEY = Symbol.for("openclaw.engineCompactionDeclined");
const declinedRuns = resolveGlobalSingleton(DECLINED_KEY, () => new Set<string>());

export function declineEngineCompaction(runId: string): void {
  declinedRuns.add(runId);
}

export function isEngineCompactionDeclined(runId: string | undefined): boolean {
  return runId !== undefined && declinedRuns.has(runId);
}

const SUMMARY_FALLBACK_FAILED_KEY = Symbol.for("openclaw.summaryFallbackFailed");
const summaryFallbackFailedRuns = resolveGlobalSingleton(
  SUMMARY_FALLBACK_FAILED_KEY,
  () => new Set<string>(),
);

export function markSummaryFallbackFailed(runId: string): void {
  summaryFallbackFailedRuns.add(runId);
}

export function hasSummaryFallbackFailed(runId: string | undefined): boolean {
  return runId !== undefined && summaryFallbackFailedRuns.has(runId);
}

export function clearBoundaryMaintenance(runId: string): void {
  deferredRuns.delete(runId);
  declinedRuns.delete(runId);
  summaryFallbackFailedRuns.delete(runId);
}
