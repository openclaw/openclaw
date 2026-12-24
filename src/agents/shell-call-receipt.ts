import { getInternalToolResultProvenance } from "../../packages/agent-core/src/internal-hooks.js";
import {
  bindShellResultObservation,
  type ShellCallReceipt,
} from "../config/sessions/transcript-shell-receipt.js";
import type { ProcessSession } from "./bash-process-registry.js";
import type { ExecProcessOutcome } from "./bash-tools.exec-output.js";
import type { ExecToolDetails } from "./bash-tools.exec-result.types.js";

const processReceipts = new WeakMap<
  ProcessSession,
  { receipt: ShellCallReceipt; recordBackgroundExit: boolean }
>();

export function bindShellProcess(
  session: ProcessSession,
  receipt: ShellCallReceipt | undefined,
  options?: { recordBackgroundExit: boolean },
): void {
  if (receipt) {
    processReceipts.set(session, {
      receipt,
      recordBackgroundExit: options?.recordBackgroundExit === true,
    });
  }
}

export async function recordShellProcessExit(
  session: ProcessSession,
  outcome: ExecProcessOutcome,
  observedExitCode: number | undefined,
): Promise<void> {
  const bound = processReceipts.get(session);
  if (
    !bound?.recordBackgroundExit ||
    !bound.receipt.recordDeferredOutcome ||
    !session.backgrounded ||
    !session.exited ||
    !session.finalizing ||
    session.durable ||
    session.adopted ||
    session.independentService ||
    session.cancellationRequested ||
    session.requestCancelled ||
    !isShellCleanupCertain(session) ||
    !hasObservedExit(session) ||
    !hasObservedExit(outcome) ||
    !Number.isFinite(observedExitCode) ||
    session.exitCode !== observedExitCode ||
    outcome.exitCode !== observedExitCode ||
    session.terminalStatus !== outcome.status ||
    outcome.timedOut ||
    (outcome.status === "failed" &&
      !(
        (observedExitCode === 126 && outcome.failureKind === "shell-not-executable") ||
        (observedExitCode === 127 && outcome.failureKind === "shell-command-not-found")
      ))
  ) {
    return;
  }
  bound.recordBackgroundExit = false;
  try {
    await bound.receipt.recordDeferredOutcome(
      { kind: "exited", exitCode: outcome.exitCode },
      { requireAdmittingWriter: true, noticeStored: session.exitNoticeStored },
    );
  } catch {}
}

export function beginShellPoll(session: ProcessSession, toolCallId: string): void {
  processReceipts.get(session)?.receipt.onPoll?.(toolCallId);
}

export function markShellPollResult<T extends object>(
  result: T,
  session: ProcessSession,
  pollCallId: string,
): T {
  const receipt = processReceipts.get(session)?.receipt;
  if (receipt && hasObservedExit(session) && isShellCleanupCertain(session)) {
    return bindShellResultObservation(result, { ...receipt, callId: pollCallId });
  }
  return result;
}

export function isShellCleanupCertain(
  session: Pick<ProcessSession, "cleanupUncertain" | "finalizationFailed">,
): boolean {
  return !session.cleanupUncertain && !session.finalizationFailed;
}

export function hasObservedExit<
  T extends {
    exitCode?: number | null;
    exitReason?: string;
    exitSignal?: string | number | null;
    noOutputTimedOut?: boolean;
  },
>(result: T): result is T & { exitCode: number } {
  return (
    typeof result.exitCode === "number" &&
    (!result.exitReason || result.exitReason === "exit") &&
    !result.exitSignal &&
    !result.noOutputTimedOut
  );
}

export function markShellCallResult<T extends { details: ExecToolDetails }>(
  result: T,
  receipt: ShellCallReceipt | undefined,
  session?: ProcessSession,
): T {
  const detail = result.details;
  if (!receipt || getInternalToolResultProvenance(result)) {
    return result;
  }
  if (
    (!session || isShellCleanupCertain(session)) &&
    (detail.status === "completed" || detail.status === "failed") &&
    (detail.reason === "not-dispatched" ||
      detail.reason === "permission-missing" ||
      detail.reason === "policy-denied" ||
      (detail.reason !== "outcome-unknown" && !detail.timedOut && hasObservedExit(detail)))
  ) {
    return bindShellResultObservation(result, receipt);
  }
  return bindShellResultObservation(result, receipt, "pending");
}
