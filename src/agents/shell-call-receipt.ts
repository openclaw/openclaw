import { getInternalToolResultProvenance } from "../../packages/agent-core/src/internal-hooks.js";
import {
  bindShellResultObservation,
  type ShellCallReceipt,
} from "../config/sessions/transcript-shell-receipt.js";
import type { ProcessSession } from "./bash-process-registry.js";
import type { ExecToolDetails } from "./bash-tools.exec-result.types.js";

const processReceipts = new WeakMap<ProcessSession, ShellCallReceipt>();

export function bindShellProcess(
  session: ProcessSession,
  receipt: ShellCallReceipt | undefined,
): void {
  if (receipt) {
    processReceipts.set(session, receipt);
  }
}

export function markShellPollResult<T extends object>(
  result: T,
  session: ProcessSession,
  pollCallId: string,
): T {
  const receipt = processReceipts.get(session);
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
  if (detail.status === "running") {
    return bindShellResultObservation(result, receipt, "running");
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
  return result;
}
