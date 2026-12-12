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
  /** Quiet allowance owned by the current core request generation. */
  activeModelCallRequestTimeoutMs?: number;
  /** Absolute quiet deadline validated against the exact executing backend owner. */
  activeBackendLivenessDeadlineAtMs?: number;
  /** Absolute provider retry deadline validated against the live logical run. */
  activeRetryWaitDeadlineAtMs?: number;
};

// A shorter floor lets recovery, stale takeover or steering interrupt a healthy
// long-running tool. An open tool call is not proof of progress, either: a heartbeat
// can continue after its subprocess wedges. Keep the CLI byte watchdog's own deadline.
export const BLOCKED_TOOL_CALL_ABORT_FLOOR_MS = 15 * 60_000;

/** Process expiry starts cancellation; give its result the ordinary stalled-tool window. */
export function resolveToolExecutionRecoveryDeadlineAtMs(
  executionDeadlineAtMs: number | undefined,
): number | undefined {
  return executionDeadlineAtMs === undefined
    ? undefined
    : executionDeadlineAtMs + BLOCKED_TOOL_CALL_ABORT_FLOOR_MS;
}

// Default quiet-run reclaim window for steer/takeover. Evidence clocks stay local.
// Iterative agent turns with long silent tool chains (batch renders, long compiles)
// routinely exceed 10 minutes without progress events and were being interrupted
// mid-work; 30 minutes matches observed healthy long-tool runtimes.
export const RUN_STALE_TAKEOVER_MS = 30 * 60_000;

// Quiet-but-alive tool phases get the blocked-tool floor so a human message
// cannot reclaim a healthy long tool that stuck recovery would not touch yet.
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
    // Use the same age the caller compares: subtracting it leaves only the
    // absolute deadline, even when reply activity and tool progress differ.
    return Math.max(
      0,
      evidenceAgeMs + activity.activeToolDeadlineAtMs - Date.now(),
      retryWaitThresholdMs,
    );
  }
  if (activity.activeWorkKind === "tool_call") {
    return Math.max(minimumMs, BLOCKED_TOOL_CALL_ABORT_FLOOR_MS, retryWaitThresholdMs);
  }
  // The backend starts its quiet allowance at execution, not session admission.
  // Translate its absolute deadline into the same evidence age the caller compares.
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
