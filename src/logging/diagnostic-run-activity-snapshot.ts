import type { DiagnosticSessionActiveWorkKind } from "../infra/diagnostic-events.js";
import type { AdmissionDiagnostics } from "../infra/diagnostics-timeline.js";

export type DiagnosticSessionActivitySnapshot = {
  admission?: AdmissionDiagnostics;
  activeWorkKind?: DiagnosticSessionActiveWorkKind;
  hasActiveEmbeddedRun?: boolean;
  activeToolName?: string;
  activeToolCallId?: string;
  activeToolAgeMs?: number;
  activeToolDeadlineAtMs?: number;
  lastProgressAgeMs?: number;
  lastProgressReason?: string;
  repeatedRequestNoProgressAgeMs?: number;
  activeModelCallRequestTimeoutMs?: number;
  activeBackendLivenessDeadlineAtMs?: number;
  activeRetryWaitDeadlineAtMs?: number;
};

export const BLOCKED_TOOL_CALL_ABORT_FLOOR_MS = 15 * 60_000;

export function resolveToolExecutionRecoveryDeadlineAtMs(
  executionDeadlineAtMs: number | undefined,
): number | undefined {
  return executionDeadlineAtMs === undefined
    ? undefined
    : executionDeadlineAtMs + BLOCKED_TOOL_CALL_ABORT_FLOOR_MS;
}

export const RUN_STALE_TAKEOVER_MS = 10 * 60_000;

export function resolveRunStaleThresholdMs(
  activity: Pick<
    DiagnosticSessionActivitySnapshot,
    | "activeWorkKind"
    | "activeToolDeadlineAtMs"
    | "lastProgressAgeMs"
    | "activeModelCallRequestTimeoutMs"
    | "activeBackendLivenessDeadlineAtMs"
    | "activeRetryWaitDeadlineAtMs"
  >,
  evidenceAgeMs = activity.lastProgressAgeMs ?? 0,
  minimumMs = RUN_STALE_TAKEOVER_MS,
): number {
  const retryWaitThresholdMs =
    activity.activeRetryWaitDeadlineAtMs === undefined
      ? 0
      : evidenceAgeMs + activity.activeRetryWaitDeadlineAtMs - Date.now();
  if (activity.activeToolDeadlineAtMs !== undefined) {
    return Math.max(
      0,
      evidenceAgeMs + activity.activeToolDeadlineAtMs - Date.now(),
      retryWaitThresholdMs,
    );
  }
  if (activity.activeWorkKind === "tool_call") {
    return Math.max(minimumMs, BLOCKED_TOOL_CALL_ABORT_FLOOR_MS, retryWaitThresholdMs);
  }
  const backendThresholdMs =
    activity.activeBackendLivenessDeadlineAtMs === undefined
      ? 0
      : evidenceAgeMs + activity.activeBackendLivenessDeadlineAtMs - Date.now();
  return Math.max(
    minimumMs,
    activity.activeModelCallRequestTimeoutMs ?? 0,
    backendThresholdMs,
    retryWaitThresholdMs,
  );
}
