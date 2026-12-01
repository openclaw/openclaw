import type { AdmissionDiagnostics } from "../infra/diagnostics-timeline.js";

export const SESSION_WATCHDOG_WARNING_MS = 120_000;
export const SESSION_WATCHDOG_ABORT_FLOOR_MS = 5 * 60_000;
export const SESSION_WATCHDOG_QUIET_TOOL_MS = 15 * 60_000;
export const SESSION_WATCHDOG_CLEANUP_MS = 60_000;
/** Nested maintenance reports its own timeout first; the reply stop is only its backstop. */
export const SESSION_WATCHDOG_MAINTENANCE_GRACE_MS = 30_000;

export type OwnedWait = {
  admission?: AdmissionDiagnostics;
  kind:
    | "global_capacity"
    | "deferred_maintenance"
    | "human_question"
    | "approval"
    | "runtime_owned"
    | "retry"
    | "backend";
  deadlineAtMs?: number;
  rateLimitStopMessage?: string;
  /** A runtime-owned wait whose release hands a finished turn back to its run. */
  releaseStartsSemanticWindow?: boolean;
  isCurrent: () => boolean;
};
export type OwnedExecution = {
  deadlineAtMs?: number;
  getDeadlineAtMs?: () => number | undefined;
  recoverDeadline?: () => Promise<boolean>;
};

export type SessionWatchdogPhase = "active" | "finishing" | "terminal" | "settled";
export type SessionWatchdogSnapshot = Readonly<{
  current: boolean;
  phase: SessionWatchdogPhase;
  hasActiveAttempt?: boolean;
  semanticProgressAtMs: number;
  lastProgressReason?: string;
  semanticDeadlineAtMs: number;
  executionDeadlineAtMs?: number;
  cleanupDeadlineAtMs?: number;
  waits: ReadonlyArray<Pick<OwnedWait, "kind" | "deadlineAtMs" | "admission">>;
  requests?: ReadonlyArray<{ requestTimeoutMs?: number; deadlineAtMs?: number }>;
  hasRunningExecWithoutDeadline?: boolean;
  tools: ReadonlyArray<{
    toolName: string;
    toolCallId: string;
    startedAtMs: number;
    explicitDeadlineAtMs?: number;
    deadlineAtMs: number;
  }>;
  recovery?: { status: "pending" | "blocked" | "settled"; startedAtMs: number; error?: string };
}>;
export type SessionWatchdogDecision = Readonly<{
  action: "observe" | "stop" | "expire_cleanup" | "blocked";
  reason: string;
  deadlineAtMs?: number;
}>;

/** One policy for timers, diagnostic projections and incoming-message stale checks. */
export function decideSessionWatchdog(
  snapshot: SessionWatchdogSnapshot,
  now: number,
): SessionWatchdogDecision {
  if (!snapshot.current || snapshot.phase === "settled") {
    return { action: "observe", reason: "retired" };
  }
  if (snapshot.recovery) {
    return {
      action:
        snapshot.recovery.status === "blocked" ||
        (snapshot.recovery.status === "pending" &&
          now >= snapshot.recovery.startedAtMs + SESSION_WATCHDOG_CLEANUP_MS)
          ? "blocked"
          : "observe",
      reason: snapshot.recovery.status === "settled" ? "owner_settled" : "cleanup_pending",
    };
  }
  if (snapshot.phase === "finishing" || snapshot.phase === "terminal") {
    const deadlineAtMs = snapshot.cleanupDeadlineAtMs;
    return deadlineAtMs !== undefined && now >= deadlineAtMs
      ? {
          action: "expire_cleanup",
          reason: snapshot.phase === "terminal" ? "terminal_unreleased" : "finalization_stalled",
          deadlineAtMs,
        }
      : { action: "observe", reason: "owned_cleanup", deadlineAtMs };
  }
  if (snapshot.executionDeadlineAtMs !== undefined && now >= snapshot.executionDeadlineAtMs) {
    return {
      action: "stop",
      reason: "execution_deadline",
      deadlineAtMs: snapshot.executionDeadlineAtMs,
    };
  }
  const wait = snapshot.waits.find((w) => w.deadlineAtMs === undefined || now < w.deadlineAtMs);
  if (wait) {
    return { action: "observe", reason: wait.kind, deadlineAtMs: wait.deadlineAtMs };
  }
  if (snapshot.hasRunningExecWithoutDeadline) {
    return { action: "observe", reason: "exec_running" };
  }
  const deadlineAtMs = Math.max(
    snapshot.semanticDeadlineAtMs,
    ...snapshot.tools.map((tool) => tool.deadlineAtMs),
  );
  if (now >= deadlineAtMs) {
    return { action: "stop", reason: "semantic_stall", deadlineAtMs };
  }
  return { action: "observe", reason: "progress", deadlineAtMs };
}
