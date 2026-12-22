import { readExecRequestOwners } from "../infra/exec-request-context.js";
import {
  markExited,
  settleExecSessionFinalization,
  settleExitWakeRecord,
  type ProcessSession,
} from "./bash-process-registry.js";
import { planExecOutputTrim } from "./bash-tools.exec-output-trim.js";
import type { ExecProcessOutcome } from "./bash-tools.exec-output.js";
import { recordShellProcessExit } from "./shell-call-receipt.js";

export async function settleExecProcessExit({
  session,
  outcome,
  observedExitCode,
  onSettledBeforeNotify,
  notifyOnExit,
  failureOutcome,
}: {
  session: ProcessSession;
  outcome: ExecProcessOutcome;
  observedExitCode?: number;
  onSettledBeforeNotify?: (outcome: ExecProcessOutcome) => void | Promise<void>;
  notifyOnExit: (session: ProcessSession, status: "completed" | "failed") => void | Promise<void>;
  failureOutcome: (error: unknown) => ExecProcessOutcome;
}): Promise<ExecProcessOutcome> {
  let finalOutcome = outcome;
  const {
    exitCode,
    exitSignal,
    status: processStatus,
    exitReason,
    noOutputTimedOut,
  } = finalOutcome;
  const markProcessExited = () =>
    markExited(session, exitCode, exitSignal, processStatus, exitReason, noOutputTimedOut);
  const file = session.outputFile;
  if (file) {
    const visibleChars =
      session.backgrounded && session.notifyOnExit ? session.tail.length : session.output.length;
    const retentionCapDropped = session.totalOutputChars > session.output.length;
    const foregroundTrimPlan =
      !session.backgrounded && !file.limitReached && finalOutcome.status === "completed"
        ? planExecOutputTrim(session.aggregated, {
            command: session.command,
            retentionCapDropped,
          })
        : undefined;
    if (
      !(await file.close()) ||
      (session.totalOutputChars <= visibleChars && !foregroundTrimPlan)
    ) {
      session.outputFile = undefined;
      await file.remove();
    } else if (foregroundTrimPlan) {
      session.foregroundTrimPlan = foregroundTrimPlan;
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
      settleExitWakeRecord(session);
      delete session.sessionKey;
      delete session.eventRouting;
      delete session.notifyDeliveryContext;
      delete session.notifySessionTarget;
      delete session.notifyOnExit;
      delete session.notifyOnExitEmptySuccess;
      if (session.finalizationFailed || session.cleanupUncertain) {
        for (const owner of readExecRequestOwners(session) ?? []) {
          owner.cleanupUncertain = true;
        }
      }
      try {
        await recordShellProcessExit(session, finalOutcome, observedExitCode);
      } finally {
        settleExecSessionFinalization(session);
      }
    }
  }
  return finalOutcome;
}
