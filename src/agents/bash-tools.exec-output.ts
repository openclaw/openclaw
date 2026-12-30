import { isTimeoutReason } from "../process/supervisor/cancellation-policy.js";
import type { RunExit, TerminationReason } from "../process/supervisor/types.js";
import { isOneShotRunSessionKey } from "../sessions/session-key-utils.js";
import type { ExecOutputTrimPlan } from "./bash-tools.exec-output-trim.js";
import { PROCESS_TOOL_ACTIONS } from "./bash-tools.process-actions.js";
import type { PrivateTempFileStream } from "./sessions/tools/private-temp-file.js";
import { formatFullOutputFooter } from "./sessions/tools/tool-contracts.js";

export type ExecProcessFailureKind =
  | "shell-command-not-found"
  | "shell-not-executable"
  | "overall-timeout"
  | "no-output-timeout"
  | "memory-limit"
  | "signal"
  | "aborted"
  | "runtime-error";

type ExecExitFailureKind = Exclude<ExecProcessFailureKind, "runtime-error">;

export type ExecProcessOutcome =
  | {
      status: "completed";
      exitCode: number;
      exitSignal: NodeJS.Signals | number | null;
      exitReason?: TerminationReason;
      durationMs: number;
      aggregated: string;
      timedOut: false;
      noOutputTimedOut?: boolean;
    }
  | {
      status: "failed";
      exitCode: number | null;
      exitSignal: NodeJS.Signals | number | null;
      exitReason?: TerminationReason;
      durationMs: number;
      aggregated: string;
      timedOut: boolean;
      noOutputTimedOut?: boolean;
      failureKind: ExecProcessFailureKind;
      oomScoreWrapperSelected?: boolean;
      message: string;
      reason: string;
    };

export const EXEC_NO_OUTPUT_PLACEHOLDER = "(no output)";
export const EXEC_MANUAL_COLLECTION_FOLLOW_UP =
  "Automatic completion wake is unavailable after ending this turn. If the task needs this result, use poll with a timeout to collect it before ending the turn, unless another continuation is already arranged.";
export const MAX_EXEC_YIELD_MS = 120_000;

export function renderProcessFollowUp(toolName = "process", endsWithTask = false): string {
  const lifetime = endsWithTask
    ? "A plain reply ends your task and stops this command"
    : "Ending the turn does not stop it";
  return `Use ${toolName} (${PROCESS_TOOL_ACTIONS.join("/")}) to control it. New output while it runs does not start another turn. ${lifetime}; use ${toolName} kill when it is no longer needed. This is not a saved, restartable automation.`;
}

export const EXEC_WAIT_RECIPE =
  "To wait for a condition or a time, run one command that loops until it holds, exits non-zero on failure states and prints the result. To wait on a change you caused, pin the expected state: for example, wait for the exact commit you pushed and exit non-zero if it moved.";

type ExitWakeFacts = {
  notifyOnExit?: boolean;
  notifyOnExitEmptySuccess?: boolean;
  notifySessionTarget?: object;
  sessionKey?: string;
  exitWakeAfterYield?: true;
  parentAwaitsReply?: () => boolean;
  resumesYieldedRun?: boolean;
  requiredSubagentHandoff?: true;
  startedByTaskRunId?: string;
  processActivity?: { deadlineAtMs?: number };
};

export function hasExitWake(session: ExitWakeFacts): boolean {
  return session.notifyOnExitEmptySuccess === true && canWakeOnExit(session);
}

export function canWakeOnExit(session: ExitWakeFacts): boolean {
  return (
    session.resumesYieldedRun !== false &&
    session.notifyOnExit === true &&
    session.notifySessionTarget !== undefined &&
    (session.exitWakeAfterYield === true
      ? session.processActivity?.deadlineAtMs !== undefined ||
        session.requiredSubagentHandoff === true
      : !isOneShotRunSessionKey(session.sessionKey))
  );
}

export function describeExitWake(session: ExitWakeFacts): string | undefined {
  if (!hasExitWake(session)) {
    return undefined;
  }
  if (session.exitWakeAfterYield) {
    return "This run resumes with its result when it exits, silent success included, if you call sessions_yield. If only waiting remains, call sessions_yield";
  }
  if (session.parentAwaitsReply) {
    return session.parentAwaitsReply()
      ? "Its exit wakes this conversation with the result, silent success included. Your parent receives this turn's reply as your final result, so if only waiting remains, call sessions_yield"
      : "Its exit wakes this conversation with the result, silent success included. If only waiting remains, call sessions_yield with a short acknowledgment";
  }
  return "Its exit wakes this conversation with the result, silent success included. If only waiting remains, end this turn";
}

export function buildBackgroundExecFollowUp(
  session: ExitWakeFacts,
  requestedYieldMs: number | undefined,
  otherRunning: string[],
): string {
  const exitWake = describeExitWake(session);
  return [
    (requestedYieldMs ?? 0) > MAX_EXEC_YIELD_MS && `yieldMs is capped at ${MAX_EXEC_YIELD_MS}.`,
    exitWake &&
      `${exitWake} now; do not poll it or start another command for the same result. ${EXEC_WAIT_RECIPE}`,
    otherRunning.length > 0 &&
      `Also running in this conversation: ${otherRunning.join("; ")}. Keep one command per awaited result.`,
    renderProcessFollowUp(undefined, session.startedByTaskRunId !== undefined),
    !exitWake && EXEC_MANUAL_COLLECTION_FOLLOW_UP,
  ]
    .filter(Boolean)
    .join(" ");
}
export const EXEC_TIMEOUT_RETRY_GUIDANCE =
  "The command was terminated, but external side effects may already have completed. Verify the resulting state before retrying. Do not automatically rerun commands unless repeating them is safe. Use a higher timeout only when the command is known to be safe to retry.";

export const EXEC_EARLIER_OUTPUT_OMITTED = "[earlier output omitted]";
const EXEC_RETENTION_CAP_NOTE =
  "[earlier output was discarded at the retention cap and cannot be recovered]\n\n";

export const EXEC_OUTPUT_FILE_MAX_BYTES = 64 * 1024 * 1024;

export function renderExecOutputFile(file: PrivateTempFileStream): string {
  const limit = file.limitReached
    ? `; output after the ${EXEC_OUTPUT_FILE_MAX_BYTES}-byte file limit was discarded`
    : "";
  return `${formatFullOutputFooter(file.path)} (${file.bytes} bytes${limit})`;
}

export type ExecDroppedOutputFacts = {
  command?: string;
  totalOutputChars: number;
  output: { length: number };
  outputFile?: PrivateTempFileStream;
  logPath?: string;
  foregroundTrimPlan?: ExecOutputTrimPlan;
};

export function renderExecDroppedOutputNote(session: ExecDroppedOutputFacts): string {
  if (session.totalOutputChars <= session.output.length) {
    return "";
  }
  const file = session.outputFile
    ? renderExecOutputFile(session.outputFile)
    : session.logPath && formatFullOutputFooter(session.logPath);
  return file ? `[earlier output omitted here; ${file}]\n\n` : EXEC_RETENTION_CAP_NOTE;
}

export function renderExecOutputText(value: string | undefined): string {
  return value || EXEC_NO_OUTPUT_PLACEHOLDER;
}

export function renderExecExitLabel(exit: {
  exitCode?: number | null;
  exitSignal?: NodeJS.Signals | number | null;
}): string {
  if (exit.exitSignal != null) {
    return `signal ${exit.exitSignal}`;
  }
  return exit.exitCode != null ? `code ${exit.exitCode}` : "unknown exit code";
}

export function renderExecUpdateText(params: { tailText?: string; warnings: string[] }): string {
  const warningText = params.warnings.length ? `${params.warnings.join("\n")}\n\n` : "";
  return warningText + renderExecOutputText(params.tailText);
}

export function appendExecTimeoutRetryGuidance(
  text: string,
  exitReason: TerminationReason | undefined,
): string {
  if (exitReason !== "overall-timeout" && exitReason !== "no-output-timeout") {
    return text;
  }
  return `${text}\n\n${EXEC_TIMEOUT_RETRY_GUIDANCE}`;
}

export function normalizeNotifyOutput(value: string) {
  return value.replace(/\s+/g, " ").trim();
}

export function joinExecFailureOutput(aggregated: string, reason: string) {
  return aggregated ? `${aggregated}\n\n${reason}` : reason;
}

export function buildExecExitOutcome(params: {
  exit: RunExit;
  aggregated: string;
  durationMs: number;
  timeoutSec: number | null | undefined;
  processContinuationAvailable: boolean;
}): ExecProcessOutcome {
  const exitCode = params.exit.exitCode ?? 0;
  const isNormalExit = params.exit.reason === "exit";
  const isShellFailure = exitCode === 126 || exitCode === 127;
  const status: ExecProcessOutcome["status"] =
    isNormalExit && !isShellFailure ? "completed" : "failed";
  if (status === "completed") {
    const exitMsg = exitCode !== 0 ? `\n\n(Command exited with code ${exitCode})` : "";
    return {
      status: "completed",
      exitCode,
      exitSignal: params.exit.exitSignal,
      exitReason: params.exit.reason,
      durationMs: params.durationMs,
      aggregated: (exitMsg ? renderExecOutputText(params.aggregated) : params.aggregated) + exitMsg,
      timedOut: false,
      noOutputTimedOut: params.exit.noOutputTimedOut,
    };
  }
  const failureKind: ExecExitFailureKind =
    params.exit.reason === "memory-limit"
      ? "memory-limit"
      : isShellFailure
        ? exitCode === 127
          ? "shell-command-not-found"
          : "shell-not-executable"
        : params.exit.reason === "overall-timeout"
          ? "overall-timeout"
          : params.exit.reason === "no-output-timeout"
            ? "no-output-timeout"
            : params.exit.exitSignal != null
              ? "signal"
              : "aborted";
  let reason: string;
  switch (failureKind) {
    case "memory-limit":
      reason =
        "Command killed for exceeding its host memory bound. Reduce concurrency or input size, or split the work.";
      break;
    case "shell-command-not-found":
      reason = "Command not found";
      break;
    case "shell-not-executable":
      reason = "Command not executable (permission denied)";
      break;
    case "overall-timeout": {
      const timeoutText =
        typeof params.timeoutSec === "number" && params.timeoutSec > 0
          ? `Command timed out after ${params.timeoutSec} seconds.`
          : "Command timed out.";
      const retryGuidance = appendExecTimeoutRetryGuidance(timeoutText, failureKind);
      reason = params.processContinuationAvailable
        ? `${retryGuidance}\n\nIf it should keep running, start it with exec background=true or yieldMs so OpenClaw can register a pollable process session. Do not rely on shell backgrounding with a trailing &.`
        : retryGuidance;
      break;
    }
    case "no-output-timeout":
      reason = appendExecTimeoutRetryGuidance("Command timed out waiting for output.", failureKind);
      break;
    case "signal":
      reason = `Command aborted by signal ${params.exit.exitSignal}`;
      break;
    case "aborted":
      reason = "Command aborted before exit code was captured";
      break;
    default:
      throw new Error("Unsupported exec failure kind");
  }
  return {
    status: "failed",
    exitCode: params.exit.exitCode,
    exitSignal: params.exit.exitSignal,
    exitReason: params.exit.reason,
    durationMs: params.durationMs,
    aggregated: params.aggregated,
    timedOut: params.exit.timedOut,
    noOutputTimedOut: params.exit.noOutputTimedOut,
    failureKind,
    oomScoreWrapperSelected: params.exit.oomScoreWrapperSelected,
    message: reason,
    reason: joinExecFailureOutput(params.aggregated, reason),
  };
}

export function buildStoppedRunExit(reason: TerminationReason, durationMs: number): RunExit {
  return {
    reason,
    exitCode: null,
    exitSignal: null,
    durationMs,
    stdout: "",
    stderr: "",
    timedOut: isTimeoutReason(reason),
    noOutputTimedOut: reason === "no-output-timeout",
  };
}

export function buildExecRuntimeErrorOutcome(params: {
  error: unknown;
  aggregated: string;
  durationMs: number;
}): ExecProcessOutcome {
  const message = String(params.error);
  return {
    status: "failed",
    exitCode: null,
    exitSignal: null,
    durationMs: params.durationMs,
    aggregated: params.aggregated,
    timedOut: false,
    failureKind: "runtime-error",
    message,
    reason: joinExecFailureOutput(params.aggregated, message),
  };
}
