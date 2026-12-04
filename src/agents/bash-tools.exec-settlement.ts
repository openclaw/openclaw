import { readExecRequestOwners } from "../infra/exec-request-context.js";
import {
  markExited,
  settleExecSessionFinalization,
  type ProcessSession,
} from "./bash-process-registry.js";
import type { ExecProcessOutcome } from "./bash-tools.exec-output.js";

/** Settle the process owner's ledger and notifications before releasing scope joins. */
export async function settleExecProcessExit({
  session,
  outcome,
  onSettledBeforeNotify,
  notifyOnExit,
  failureOutcome,
}: {
  session: ProcessSession;
  outcome: ExecProcessOutcome;
  onSettledBeforeNotify?: (outcome: ExecProcessOutcome) => void | Promise<void>;
  notifyOnExit: (session: ProcessSession, status: "completed" | "failed") => void | Promise<void>;
  failureOutcome: (error: unknown) => ExecProcessOutcome;
}): Promise<ExecProcessOutcome> {
  let finalOutcome = outcome;
  // Task and notification failures do not change the observed process exit.
  const {
    exitCode,
    exitSignal,
    status: processStatus,
    exitReason,
    noOutputTimedOut,
  } = finalOutcome;
  const markProcessExited = () =>
    markExited(session, exitCode, exitSignal, processStatus, exitReason, noOutputTimedOut);
  // Keep the output file only when it holds output the wake or result omits.
  const file = session.outputFile;
  if (file) {
    // An exit wake shows only the tail; a foreground result or process log shows the window.
    const visibleChars =
      session.backgrounded && session.notifyOnExit ? session.tail.length : session.output.length;
    if (!(await file.close()) || session.totalOutputChars <= visibleChars) {
      session.outputFile = undefined;
      await file.remove();
    }
  }
  try {
    const shouldNotify = !session.exited;
    const settlement = onSettledBeforeNotify?.(finalOutcome);
    if (settlement instanceof Promise) {
      await settlement;
    }
    if (shouldNotify) {
      markProcessExited();
      await notifyOnExit(session, finalOutcome.status);
    }
  } catch (error) {
    session.finalizationFailed = true;
    // Keep the exact process owner through failed-outcome correction, including
    // notification failures after the process moved into completed retention.
    finalOutcome = failureOutcome(error);
    const settlement = onSettledBeforeNotify?.(finalOutcome);
    if (settlement instanceof Promise) {
      await settlement;
    }
  } finally {
    try {
      await session.durable?.finalize();
    } catch {
      session.finalizationFailed = true;
    }
    try {
      if (!session.exited) {
        markProcessExited();
      }
    } finally {
      // Notifications need start-time routing, but completed logs must not
      // retain it, including when a task callback or notification throws.
      delete session.sessionKey;
      delete session.eventRouting;
      delete session.notifyDeliveryContext;
      // A suppressed or failed wake releases its requester without returning anything.
      session.completePeerReply?.(undefined);
      delete session.completePeerReply;
      delete session.notifySessionTarget;
      delete session.notifyOnExit;
      delete session.notifyOnExitEmptySuccess;
      if (session.finalizationFailed || session.cleanupUncertain) {
        // Publish before releasing waiters; output eviction must not erase the verdict.
        for (const owner of readExecRequestOwners(session) ?? []) {
          owner.cleanupUncertain = true;
        }
      }
      settleExecSessionFinalization(session);
    }
  }
  return finalOutcome;
}
