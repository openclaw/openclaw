import { formatEmbeddedAgentExecutionPhase } from "../../agents/embedded-agent-runner/execution-phase.js";
import {
  appendProviderFailureDetail,
  renderStorageFailureSummary,
} from "../../agents/failover/assistant-request-failure-copy.js";
import { resolveReplyFailoverFacts } from "../../agents/failover/request-error-facts.js";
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

function formatCronTimeoutMessage(message: string, execution?: CronAgentExecutionStarted): string {
  const phase = formatEmbeddedAgentExecutionPhase(execution?.phase);
  return phase ? `${message} (last phase: ${phase})` : message;
}

export function isCronTerminalAbortReasonText(error: string): boolean {
  return isCronTimeoutErrorText(error);
}

export function timeoutErrorMessage(execution?: CronAgentExecutionStarted): string {
  return formatCronTimeoutMessage(CRON_JOB_EXECUTION_TIMEOUT_ERROR, execution);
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
  const message = formatErrorMessageWithCode(err);
  return (
    appendProviderFailureDetail("", resolveReplyFailoverFacts(err, message), { format: "plain" }) ||
    message
  );
}
