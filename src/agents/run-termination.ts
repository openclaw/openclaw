import {
  AGENT_RUN_ABORTED_STOP_REASON,
  AGENT_RUN_RESTART_ABORT_STOP_REASON,
  AGENT_RUN_SUPERSEDED_STOP_REASON,
  normalizeAgentRunTimeoutPhase,
  normalizeProviderStarted,
  type AgentRunTimeoutPhase,
} from "@openclaw/normalization-core/agent-run-terminal-outcome";
import { collectNestedErrorCandidates } from "@openclaw/normalization-core/error-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { STOPPED_RUN_TOOL_RESULT_TEXT } from "../../packages/agent-core/src/harness/session/tool-result-pairing.js";
import { createAbortError } from "../infra/abort-signal.js";
import { hasLifecycleErrorCode as hasAgentRunAbortCode } from "../infra/agent-lifecycle-error.js";
import { isGatewayRestartDrainError } from "../process/gateway-work-admission.js";
import { findAgentRunTerminalOutcome } from "./agent-run-terminal-error.js";
import {
  type FailoverError,
  findErrorProperty,
  isFailoverError,
  isSignalTimeoutReason,
} from "./failover/error.js";

export const AGENT_RUN_ABORTED_ERROR = "agent run aborted" as const;
export {
  AGENT_RUN_RESTART_ABORT_STOP_REASON,
  AGENT_RUN_SUPERSEDED_STOP_REASON,
  isAbortedAgentStopReason,
} from "@openclaw/normalization-core/agent-run-terminal-outcome";
export const AGENT_RUN_RESTART_ABORT_ERROR = "agent run aborted for restart" as const;
export const AGENT_RUN_SUPERSEDED_ERROR = "agent run superseded by a newer session writer" as const;

export const AGENT_RUN_RESTART_ABORT_ERROR_CODE = "OPENCLAW_RESTART_ABORT";
const AGENT_RUN_SUPERSEDED_ABORT_ERROR_CODE = "AGENT_RUN_SUPERSEDED_ABORT";
const AGENT_RUN_DIRECT_ABORT_ERROR_CODE = "OPENCLAW_DIRECT_ABORT";

const CHAT_ABORT_DIAGNOSTIC_REASONS = [
  "user-stop",
  "rpc",
  "stop",
  "timeout",
  "restart",
  "archive",
  "delete",
  "authority-revoked",
  "superseded",
  "reset",
  "agent-delete",
  "subagent-kill",
  "announce-expired",
  "source-changed",
  "placement-cancel",
  "placement-reclaim",
  "placement-move",
  "provider-review",
  "compact",
  "rewind",
  "talk",
  "interrupt",
  "watchdog",
  "workspace-preparation",
  "external_signal",
] as const;
export type ChatAbortDiagnosticReason = (typeof CHAT_ABORT_DIAGNOSTIC_REASONS)[number];
export type CausedAbortError = Error & { readonly abortCause: ChatAbortDiagnosticReason };

export function createAgentRunDirectAbortError(cause: ChatAbortDiagnosticReason): CausedAbortError {
  return Object.assign(createAbortError(AGENT_RUN_ABORTED_ERROR), {
    code: AGENT_RUN_DIRECT_ABORT_ERROR_CODE,
    abortCause: cause,
    ...(cause === "user-stop" ? { userInitiated: true } : {}),
  });
}

export function createCausedAbortError(cause: ChatAbortDiagnosticReason): CausedAbortError {
  return Object.assign(createAbortError("This operation was aborted"), { abortCause: cause });
}

export function createAgentRunDeadlineError(): DOMException {
  return Object.assign(new DOMException("Subagent run timed out", "TimeoutError"), {
    abortCause: "timeout" as const,
  });
}

export function isAgentRunDeadlineError(value: unknown): value is DOMException {
  return (
    value instanceof DOMException &&
    isSignalTimeoutReason(value) &&
    asOptionalRecord(value)?.abortCause === "timeout"
  );
}

export function readAgentRunAbortCause(reason: unknown): ChatAbortDiagnosticReason {
  if (isAgentRunResetAbortReason(reason)) {
    return "reset";
  }
  if (isAgentRunRestartAbortReason(reason) || isGatewayRestartDrainError(reason)) {
    return "restart";
  }
  if (isAgentRunSupersededAbortReason(reason)) {
    return "superseded";
  }
  const cause = findErrorProperty(reason, (candidate) => {
    const record = asOptionalRecord(candidate);
    return CHAT_ABORT_DIAGNOSTIC_REASONS.find((member) => member === record?.abortCause);
  });
  if (cause) {
    return cause;
  }
  return isSignalTimeoutReason(reason) ? "timeout" : "external_signal";
}

const QUEUE_CLEARS_WITHOUT_STOP: ReadonlySet<ChatAbortDiagnosticReason> = new Set([
  "reset",
  "provider-review",
  "placement-move",
  "interrupt",
  "watchdog",
]);

export function isQueueClearedWithoutStop(reason: unknown): boolean {
  return QUEUE_CLEARS_WITHOUT_STOP.has(readAgentRunAbortCause(reason));
}

export function createAgentRunToolAbortError(reason: unknown): Error {
  const cause = readAgentRunAbortCause(reason);
  const why =
    cause === "subagent-kill"
      ? ": the requesting session cancelled this subagent"
      : cause === "user-stop" || cause === "stop" || cause === "rpc"
        ? ": the run was stopped"
        : cause === "restart"
          ? ": the Gateway is restarting"
          : cause === "timeout"
            ? ": the run timed out"
            : "";
  return createAbortError(`Aborted${why}`, { cause: reason });
}

export function describeStoppedRunToolResult(reason: unknown): string | undefined {
  const cause = readAgentRunAbortCause(reason);
  return cause === "subagent-kill"
    ? STOPPED_RUN_TOOL_RESULT_TEXT.requester
    : cause === "user-stop"
      ? STOPPED_RUN_TOOL_RESULT_TEXT.user
      : cause === "stop" || cause === "rpc"
        ? STOPPED_RUN_TOOL_RESULT_TEXT.request
        : undefined;
}

export function isAgentRunDirectAbortReason(value: unknown): boolean {
  return hasAgentRunAbortCode(value, AGENT_RUN_DIRECT_ABORT_ERROR_CODE);
}

export function isAgentRunResetAbortReason(value: unknown): boolean {
  return (
    (isAgentRunDirectAbortReason(value) || isAgentRunRestartAbortReason(value)) &&
    asOptionalRecord(value)?.abortCause === "reset"
  );
}

export function isUserInitiatedAgentRunAbortReason(value: unknown): boolean {
  return isAgentRunDirectAbortReason(value) && asOptionalRecord(value)?.userInitiated === true;
}

function directAbortStopReason(value: unknown): "stop" | "auth-revoked" | "aborted" {
  const reason = asOptionalRecord(value)?.gatewayStopReason;
  return reason === "auth-revoked"
    ? "auth-revoked"
    : reason === "rpc" || reason === "stop" || isUserInitiatedAgentRunAbortReason(value)
      ? "stop"
      : "aborted";
}

export function isErrorFromAgentRunStop(error: unknown, signal?: AbortSignal): boolean {
  try {
    const reason: unknown = signal?.reason;
    if (
      !signal?.aborted ||
      !isAgentRunDirectAbortReason(reason) ||
      directAbortStopReason(reason) !== "stop"
    ) {
      return false;
    }
    return (
      error === reason ||
      (error instanceof Error && error.cause === reason && error.name === "AbortError")
    );
  } catch {
    return false;
  }
}

export function createAgentRunRestartAbortError(): Error {
  return Object.assign(createAbortError(AGENT_RUN_RESTART_ABORT_ERROR), {
    code: AGENT_RUN_RESTART_ABORT_ERROR_CODE,
  });
}

export function createAgentRunSupersededAbortError(): Error {
  return Object.assign(createAbortError(AGENT_RUN_SUPERSEDED_ERROR), {
    code: AGENT_RUN_SUPERSEDED_ABORT_ERROR_CODE,
  });
}

export function isAgentRunRestartAbortReason(value: unknown): boolean {
  return hasAgentRunAbortCode(value, AGENT_RUN_RESTART_ABORT_ERROR_CODE);
}

export function isAgentRunSupersededAbortReason(value: unknown): boolean {
  return collectNestedErrorCandidates(value).some((candidate) =>
    hasAgentRunAbortCode(candidate, AGENT_RUN_SUPERSEDED_ABORT_ERROR_CODE),
  );
}

export function throwAgentRunRestartAbortReason(value: unknown): void {
  if (isAgentRunRestartAbortReason(value)) {
    throw value;
  }
}

const SESSION_PLACEMENT_TURN_SETTLEMENT_CLOSED_ERROR_CODE =
  "SESSION_PLACEMENT_TURN_SETTLEMENT_CLOSED";

export function createSessionPlacementSettlementClosedAbortError(): Error {
  return Object.assign(createAbortError("session placement turn settlement is closed"), {
    code: SESSION_PLACEMENT_TURN_SETTLEMENT_CLOSED_ERROR_CODE,
  });
}

export function isSessionPlacementSettlementClosedError(value: unknown): boolean {
  return collectNestedErrorCandidates(value).some((candidate) =>
    hasAgentRunAbortCode(candidate, SESSION_PLACEMENT_TURN_SETTLEMENT_CLOSED_ERROR_CODE),
  );
}

export function resolveAgentRunAbortLifecycleFields(signal: AbortSignal | undefined): {
  aborted?: true;
  stopReason?:
    | typeof AGENT_RUN_ABORTED_STOP_REASON
    | typeof AGENT_RUN_RESTART_ABORT_STOP_REASON
    | typeof AGENT_RUN_SUPERSEDED_STOP_REASON
    | "stop"
    | "auth-revoked"
    | "timeout";
} {
  if (!signal?.aborted) {
    return {};
  }
  if (isAgentRunResetAbortReason(signal.reason)) {
    return { aborted: true, stopReason: AGENT_RUN_ABORTED_STOP_REASON };
  }
  const stopReason =
    isAgentRunRestartAbortReason(signal.reason) || isGatewayRestartDrainError(signal.reason)
      ? AGENT_RUN_RESTART_ABORT_STOP_REASON
      : isAgentRunSupersededAbortReason(signal.reason)
        ? AGENT_RUN_SUPERSEDED_STOP_REASON
        : isSignalTimeoutReason(signal.reason)
          ? "timeout"
          : isAgentRunDirectAbortReason(signal.reason)
            ? directAbortStopReason(signal.reason)
            : AGENT_RUN_ABORTED_STOP_REASON;
  return {
    aborted: true,
    stopReason,
  };
}

function resolveRunErrorTimeout(error: unknown): FailoverError["timeout"] {
  try {
    const terminal = findAgentRunTerminalOutcome(error);
    const timeout =
      terminal?.status === "timeout"
        ? terminal
        : findErrorProperty(error, (candidate) =>
            isFailoverError(candidate)
              ? candidate.timeout
              : isSignalTimeoutReason(candidate)
                ? { timeoutPhase: "provider" as const }
                : undefined,
          );
    if (!timeout) {
      return undefined;
    }
    const timeoutPhase = normalizeAgentRunTimeoutPhase(timeout.timeoutPhase);
    const providerStarted = normalizeProviderStarted(timeout.providerStarted);
    return {
      ...(timeoutPhase ? { timeoutPhase } : {}),
      ...(providerStarted !== undefined ? { providerStarted } : {}),
    };
  } catch {
    return undefined;
  }
}

export function resolveAgentRunErrorLifecycleFields(
  error: unknown,
  signal: AbortSignal | undefined,
): ReturnType<typeof resolveAgentRunAbortLifecycleFields> & {
  timeoutPhase?: AgentRunTimeoutPhase;
  providerStarted?: boolean;
} {
  const abortFields = resolveAgentRunAbortLifecycleFields(signal);
  if (abortFields.aborted) {
    return abortFields;
  }
  if (isAgentRunDirectAbortReason(error) || isAgentRunResetAbortReason(error)) {
    return { aborted: true, stopReason: directAbortStopReason(error) };
  }
  if (isAgentRunRestartAbortReason(error)) {
    return { aborted: true, stopReason: AGENT_RUN_RESTART_ABORT_STOP_REASON };
  }
  if (isAgentRunSupersededAbortReason(error)) {
    return { aborted: true, stopReason: AGENT_RUN_SUPERSEDED_STOP_REASON };
  }
  const timeout = resolveRunErrorTimeout(error);
  if (timeout) {
    return { stopReason: "timeout", ...timeout };
  }
  if (collectNestedErrorCandidates(error).some(isGatewayRestartDrainError)) {
    return { aborted: true, stopReason: AGENT_RUN_RESTART_ABORT_STOP_REASON };
  }
  return {};
}

export function resolveCliToolTerminalReason(params: {
  error?: unknown;
  abortSignal?: AbortSignal;
}): "timed_out" | "cancelled" | "failed" {
  const terminal = resolveAgentRunErrorLifecycleFields(params.error, params.abortSignal);
  if (terminal.stopReason === "timeout") {
    return "timed_out";
  }
  if (terminal.aborted) {
    return "cancelled";
  }
  const { error } = params;
  try {
    if (error instanceof Error && error.name === "AbortError") {
      return "cancelled";
    }
  } catch {}
  return "failed";
}
