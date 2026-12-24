import { formatEmbeddedAgentExecutionPhase } from "../../agents/embedded-agent-runner/execution-phase.js";
import {
  appendFailoverErrorDetail,
  renderStorageFailureSummary,
} from "../../agents/failover/assistant-request-failure-copy.js";
import { extractErrorCode, formatErrorMessageWithCode } from "../../infra/errors.js";
import { classifyGatewayStorageFailure } from "../../infra/sqlite-error-diagnostics.js";
import {
  CRON_JOB_EXECUTION_TIMEOUT_ERROR,
  CRON_PRE_EXECUTION_TIMEOUT_ERROR,
  CRON_SETUP_TIMEOUT_ERROR,
  isCronTimeoutErrorText,
} from "../execution-error-constants.js";
import type { CronAgentExecutionStarted, CronRunErrorClassification } from "../types.js";

const STARTUP_TIMEOUT_RECOVERY =
  "check this automation's run history for a later attempt before retrying.";
// Design intent: keep the canonical timeout prefix intact for isCronTimeoutErrorText,
// and add an actionable next step since the deadline cancelled the pending approval.
const APPROVAL_WAIT_DETAIL =
  "while waiting for command approval — have a reviewer available to respond to the new request on the next run";

function formatCronTimeoutMessage(message: string, execution?: CronAgentExecutionStarted): string {
  const phase = formatEmbeddedAgentExecutionPhase(execution?.phase);
  return phase ? `${message} (last phase: ${phase})` : message;
}

export function isCronTerminalAbortReasonText(error: string): boolean {
  return isCronTimeoutErrorText(error);
}

export function timeoutErrorMessage(
  execution?: CronAgentExecutionStarted,
  awaitingApproval = false,
): string {
  const message = formatCronTimeoutMessage(CRON_JOB_EXECUTION_TIMEOUT_ERROR, execution);
  return awaitingApproval ? `${message} (${APPROVAL_WAIT_DETAIL})` : message;
}

export function setupTimeoutErrorMessage(execution?: CronAgentExecutionStarted): string {
  return `${formatCronTimeoutMessage(CRON_SETUP_TIMEOUT_ERROR, execution)} — ${STARTUP_TIMEOUT_RECOVERY}`;
}

export function isSetupTimeoutErrorText(error: string): boolean {
  return error === CRON_SETUP_TIMEOUT_ERROR || error.startsWith(CRON_SETUP_TIMEOUT_ERROR + " ");
}

export function preExecutionTimeoutErrorMessage(execution?: CronAgentExecutionStarted): string {
  return `${formatCronTimeoutMessage(CRON_PRE_EXECUTION_TIMEOUT_ERROR, execution)} — ${STARTUP_TIMEOUT_RECOVERY}`;
}

export function resolveCronAbortReasonText(reason: unknown): string | undefined {
  if (typeof reason === "string" && reason.trim()) {
    return reason.trim();
  }
  if (reason instanceof Error) {
    const message = reason.message.trim();
    if (extractErrorCode(reason) === undefined && (!message || message === timeoutErrorMessage())) {
      return undefined;
    }
    return formatErrorMessageWithCode(reason);
  }
  return undefined;
}

export function abortErrorMessage(signal?: AbortSignal): string {
  return resolveCronAbortReasonText(signal?.reason) ?? timeoutErrorMessage();
}

export function cronAbortErrorClassification(signal?: AbortSignal): CronRunErrorClassification {
  return !signal || (signal.reason instanceof Error && signal.reason.name === "TimeoutError")
    ? { kind: "reason", reason: "timeout" }
    : { kind: "aborted" };
}

export function normalizeCronRunErrorText(err: unknown): string {
  const storageMessage = renderStorageFailureSummary(classifyGatewayStorageFailure(err));
  if (storageMessage) {
    return storageMessage;
  }
  if (
    err instanceof Error &&
    (err.name === "AbortError" || err.message.trim() === timeoutErrorMessage())
  ) {
    return resolveCronAbortReasonText(err) ?? timeoutErrorMessage();
  }
  return appendFailoverErrorDetail(formatErrorMessageWithCode(err), err);
}
