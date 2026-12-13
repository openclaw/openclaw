/** Owns the execution deadline, approval pauses, and one compaction grace. */
import { MAX_TIMER_TIMEOUT_MS } from "@openclaw/normalization-core/number-coercion";
import { createChangeListeners } from "../../../shared/listeners.js";
import { monotonicNow } from "../../../shared/monotonic-time.js";
import { observeAgentRunApprovalWait } from "../../agent-run-approval-wait.js";
import { readToolTurnHandoff } from "../../agent-tools.abort.js";
import type { AgentSession } from "../../sessions/index.js";
import { log } from "../logger.js";
import { SESSIONS_YIELD_ABORT_REASON } from "./attempt-sessions-yield.js";
import {
  resolveRunTimeoutDuringCompaction,
  shouldFlagCompactionTimeout,
} from "./compaction-timeout.js";
import type { EmbeddedRunAttemptParams } from "./types.js";

type ExecutionDeadline =
  | {
      kind: "bounded";
      deadlineAtMs: number;
      monotonicDeadlineMs: number;
      compactionGraceUsed: boolean;
    }
  | { kind: "paused"; remainingMs: number; compactionGraceUsed: boolean }
  | { kind: "unlimited" }
  | { kind: "closed" };

type EmbeddedAttemptTimeoutParams = Pick<
  EmbeddedRunAttemptParams,
  | "abortSignal"
  | "oneShotCliRun"
  | "onAttemptDeadlineChanged"
  | "onAttemptTimeoutArmed"
  | "runId"
  | "sessionId"
  | "timeoutMs"
>;

export function prepareEmbeddedAttemptTimeout(input: {
  attempt: EmbeddedAttemptTimeoutParams;
  activeSession: Pick<AgentSession, "isCompacting" | "isStreaming">;
  compactionState: { isCompacting(): boolean };
  compactionTimeoutMs: number;
  runAbortSignal: AbortSignal;
  isProbeSession: boolean;
  abortRun: (isTimeout?: boolean, reason?: unknown) => void;
  markTimedOutDuringCompaction: () => void;
  markTimedOutByRunBudget: () => void;
}) {
  const { activeSession, attempt, runAbortSignal } = input;
  let deadline: ExecutionDeadline = { kind: "unlimited" };
  let abortTimer: NodeJS.Timeout | undefined;
  let abortWarnTimer: NodeJS.Timeout | undefined;
  const deadlineChanged = createChangeListeners();
  const approvalWait = observeAgentRunApprovalWait(attempt);
  const oneShotStop = attempt.oneShotCliRun ? new AbortController() : undefined;
  const isYieldHandoff = () =>
    oneShotStop &&
    (runAbortSignal.reason === SESSIONS_YIELD_ABORT_REASON ||
      readToolTurnHandoff(runAbortSignal.reason) !== undefined);
  const onRunAbort = () => {
    if (isYieldHandoff()) {
      return;
    }
    oneShotStop?.abort(runAbortSignal.reason);
    clearTimers();
  };
  const clearTimers = () => {
    deadline = { kind: "closed" };
    approvalWait.dispose();
    runAbortSignal.removeEventListener("abort", onRunAbort);
    clearTimeout(abortTimer);
    clearTimeout(abortWarnTimer);
    deadlineChanged.publish();
    deadlineChanged.clear();
  };
  const timeout = {
    ...(oneShotStop && {
      oneShotStopSignal: attempt.abortSignal
        ? AbortSignal.any([oneShotStop.signal, attempt.abortSignal])
        : oneShotStop.signal,
    }),
    getRunAbortDeadlineAtMs: () =>
      deadline.kind === "bounded" ? deadline.deadlineAtMs : undefined,
    onRunAbortDeadlineChanged: deadlineChanged.subscribe,
    clearTimers,
  };
  if (runAbortSignal.aborted && !isYieldHandoff()) {
    oneShotStop?.abort(runAbortSignal.reason);
    clearTimers();
    return timeout;
  }
  runAbortSignal.addEventListener("abort", onRunAbort, { once: true });

  const scheduleAbortTimer = (delayMs: number, compactionGraceUsed: boolean) => {
    const monotonicDeadlineMs = monotonicNow() + Math.max(1, delayMs);
    const armed = {
      kind: "bounded" as const,
      deadlineAtMs: Date.now() + Math.max(1, delayMs),
      monotonicDeadlineMs,
      compactionGraceUsed,
    };
    deadline = armed;
    abortTimer = setTimeout(
      () => {
        if (deadline !== armed) {
          return;
        }
        const compaction = {
          isCompactionPendingOrRetrying: input.compactionState.isCompacting(),
          isCompactionInFlight: activeSession.isCompacting,
        };
        const timeoutAction = resolveRunTimeoutDuringCompaction({
          ...compaction,
          graceAlreadyUsed: armed.compactionGraceUsed,
        });
        if (timeoutAction === "extend") {
          if (!input.isProbeSession) {
            log.warn(
              `embedded run timeout reached during compaction; extending deadline: ` +
                `runId=${attempt.runId} sessionId=${attempt.sessionId} extraMs=${input.compactionTimeoutMs}`,
            );
          }
          scheduleAbortTimer(input.compactionTimeoutMs, true);
          return;
        }

        // Close scheduling before abort callbacks can resolve approvals or dispose
        // the attempt. Arm the warning first so synchronous cleanup can clear it.
        clearTimers();
        abortWarnTimer = setTimeout(() => {
          if (activeSession.isStreaming && !input.isProbeSession) {
            log.warn(
              `embedded run abort still streaming: runId=${attempt.runId} sessionId=${attempt.sessionId}`,
            );
          }
        }, 10_000);
        if (!input.isProbeSession) {
          log.warn(
            armed.compactionGraceUsed
              ? `embedded run timeout after compaction grace: runId=${attempt.runId} sessionId=${attempt.sessionId} timeoutMs=${attempt.timeoutMs} compactionGraceMs=${input.compactionTimeoutMs}`
              : `embedded run timeout: runId=${attempt.runId} sessionId=${attempt.sessionId} timeoutMs=${attempt.timeoutMs}`,
          );
        }
        if (shouldFlagCompactionTimeout({ isTimeout: true, ...compaction })) {
          input.markTimedOutDuringCompaction();
        }
        // Settlement revalidates timeout ownership before publishing partial output.
        input.markTimedOutByRunBudget();
        oneShotStop?.abort();
        input.abortRun(true);
      },
      Math.max(1, delayMs),
    );
    attempt.onAttemptDeadlineChanged?.({ kind: "bounded", deadlineAtMs: armed.deadlineAtMs });
    deadlineChanged.publish();
  };

  approvalWait.onChange = (pending) => {
    if (pending && deadline.kind === "bounded") {
      // Human review preserves the unused execution or compaction-grace budget;
      // the lane and async-task waiter must not retain its old wall-clock deadline.
      // Compute remaining on the monotonic clock so a wall-clock jump during the
      // approval pause cannot shrink or stretch the remaining budget.
      deadline = {
        kind: "paused",
        remainingMs: Math.max(1, deadline.monotonicDeadlineMs - monotonicNow()),
        compactionGraceUsed: deadline.compactionGraceUsed,
      };
      clearTimeout(abortTimer);
      attempt.onAttemptDeadlineChanged?.({ kind: "unlimited" });
      deadlineChanged.publish();
    } else if (!pending && deadline.kind === "paused") {
      scheduleAbortTimer(deadline.remainingMs, deadline.compactionGraceUsed);
    }
  };
  if (attempt.timeoutMs >= MAX_TIMER_TIMEOUT_MS) {
    attempt.onAttemptDeadlineChanged?.({ kind: "unlimited" });
  } else {
    scheduleAbortTimer(attempt.timeoutMs, false);
  }
  if (!runAbortSignal.aborted) {
    attempt.onAttemptTimeoutArmed?.();
  }
  return timeout;
}
