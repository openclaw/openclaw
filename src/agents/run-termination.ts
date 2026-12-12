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

/**
 *
 * Runtime and stream consumers use these stable literals to recognize user or
 * controller aborts without matching free-form error text.
 */
export const AGENT_RUN_ABORTED_ERROR = "agent run aborted" as const;
export {
  AGENT_RUN_RESTART_ABORT_STOP_REASON,
  AGENT_RUN_SUPERSEDED_STOP_REASON,
  isAbortedAgentStopReason,
} from "@openclaw/normalization-core/agent-run-terminal-outcome";
export const AGENT_RUN_RESTART_ABORT_ERROR = "agent run aborted for restart" as const;
export const AGENT_RUN_SUPERSEDED_ERROR = "agent run superseded by a newer session writer" as const;

/**
 * Transports copy this code onto the persisted assistant message via
 * `errorCode`, so restart recovery can recognize its own abort without matching
 * free-form provider error text.
 */
export const AGENT_RUN_RESTART_ABORT_ERROR_CODE = "OPENCLAW_RESTART_ABORT";
const AGENT_RUN_SUPERSEDED_ABORT_ERROR_CODE = "AGENT_RUN_SUPERSEDED_ABORT";
const AGENT_RUN_DIRECT_ABORT_ERROR_CODE = "OPENCLAW_DIRECT_ABORT";

/**
 * Why a run was cancelled. Every abort source names itself; `external_signal` is only for an
 * abort signal that arrives from outside OpenClaw code and carries no cause.
 */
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
  "external_signal",
] as const;
export type ChatAbortDiagnosticReason = (typeof CHAT_ABORT_DIAGNOSTIC_REASONS)[number];
/** An abort reason that names its cause. */
export type CausedAbortError = Error & { readonly abortCause: ChatAbortDiagnosticReason };

export function createAgentRunDirectAbortError(cause: ChatAbortDiagnosticReason): CausedAbortError {
  return Object.assign(createAbortError(AGENT_RUN_ABORTED_ERROR), {
    code: AGENT_RUN_DIRECT_ABORT_ERROR_CODE,
    abortCause: cause,
    ...(cause === "user-stop" ? { userInitiated: true } : {}),
  });
}

/** A plain abort, as `AbortController.abort()` without a reason, that still names its cause. */
export function createCausedAbortError(cause: ChatAbortDiagnosticReason): CausedAbortError {
  return Object.assign(createAbortError("This operation was aborted"), { abortCause: cause });
}

/** The cause an abort reason carries; typed restart, supersede and timeout reasons name theirs. */
export function readAgentRunAbortCause(reason: unknown): ChatAbortDiagnosticReason {
  if (isAgentRunRestartAbortReason(reason) || isGatewayRestartDrainError(reason)) {
    return "restart";
  }
  if (isAgentRunSupersededAbortReason(reason)) {
    return "superseded";
  }
  const record = asOptionalRecord(reason);
  const cause = CHAT_ABORT_DIAGNOSTIC_REASONS.find((member) => member === record?.abortCause);
  if (cause) {
    return cause;
  }
  return isSignalTimeoutReason(reason) ? "timeout" : "external_signal";
}

/** Tool-call abort text that tells the model why its run stopped. */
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

/** Presentation fact from an explicit Stop; it never grants cancellation authority. */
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

/** A late tool rejection can settle after Stop without having been caused by Stop. */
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

/** Shutdown abort of a session whose restart marker is written; the next Gateway resumes it. */
export function createAgentRunResumableRestartAbortError(): Error {
  return Object.assign(createAgentRunRestartAbortError(), { resumesAfterRestart: true });
}

/** Resets, evictions and unmarked shutdown sessions keep the plain restart abort. */
export function isAgentRunResumableRestartAbortReason(value: unknown): boolean {
  return (
    isAgentRunRestartAbortReason(value) && asOptionalRecord(value)?.resumesAfterRestart === true
  );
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

/** Mark loss of the turn's settlement lifetime without asserting a successor exists. */
export function createSessionPlacementSettlementClosedAbortError(): Error {
  return Object.assign(createAbortError("session placement turn settlement is closed"), {
    code: SESSION_PLACEMENT_TURN_SETTLEMENT_CLOSED_ERROR_CODE,
  });
}

/** Recognize the owner's typed marker through error wrappers, never display text. */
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
    // Retry categories include connection failures and HTTP 5xx. Only recorded
    // watchdog facts or an intentional TimeoutError establish a deadline.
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
    // Provider/runtime errors may expose hostile getters. Classification must
    // not replace the original failure or suppress its terminal event.
    return undefined;
  }
}

/** Preserve recorded run timeouts when no caller abort signal was raised. */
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
  // A run-owned controller can stop work without aborting its caller's signal.
  if (isAgentRunDirectAbortReason(error)) {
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
  // Admission closes before shutdown aborts every active turn. A refusal from
  // that live drain is an interruption too, not a terminal provider failure.
  // Paused admission and stale refusal errors cannot create recovery custody.
  if (collectNestedErrorCandidates(error).some(isGatewayRestartDrainError)) {
    return { aborted: true, stopReason: AGENT_RUN_RESTART_ABORT_STOP_REASON };
  }
  return {};
}

/**
 * CLI tool terminal reason for one-shot and live runners.
 * Abort-signal lifecycle is authoritative so a timeout abort stays timed_out
 * even when the delivered error is a generic AbortError.
 */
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
  } catch {
    // Run errors may expose hostile getters. Classification must not replace
    // the original failure or suppress its terminal event.
  }
  return "failed";
}
