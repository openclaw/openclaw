import { findAgentRunTerminalOutcome } from "../agents/agent-run-terminal-error.js";
import {
  buildAgentRunTerminalOutcomeFromLifecycleEvent,
  type AgentRunTerminalOutcome,
} from "../agents/agent-run-terminal-outcome.js";
import {
  classifyOAuthRefreshFailure,
  classifyOAuthRefreshFailureError,
} from "../agents/auth-profiles/oauth-refresh-failure.js";
import { resolveFailoverReasonFromError } from "../agents/failover-error.js";
import { classifySpecificProviderAccessFailure } from "../agents/failover/assistant-request-failure-copy.js";
import type { FailoverError } from "../agents/failover/error.js";
import type { FailoverReason } from "../agents/failover/signal.js";
import { resolveAgentRunErrorLifecycleFields } from "../agents/run-termination.js";
import { resolveSessionEventTerminalOutcome } from "../auto-reply/reply/session-event-terminal.js";
import type { ReplyOperation } from "../sessions/session-controller.contracts.js";
import { extractErrorHttpStatus } from "../shared/assistant-error-format.js";
import type { CronAuthRecovery, CronRunErrorClassification } from "./types.js";

export function resolveCronAgentTerminalOutcome(params: {
  phase: "end" | "error";
  data?: Parameters<typeof buildAgentRunTerminalOutcomeFromLifecycleEvent>[0]["data"];
  error?: unknown;
  operation?: Pick<ReplyOperation, "result" | "abortSignal">;
  signal: AbortSignal;
}): AgentRunTerminalOutcome {
  const terminalOutcome =
    findAgentRunTerminalOutcome(params.error) ??
    buildAgentRunTerminalOutcomeFromLifecycleEvent({
      phase: params.phase,
      data: {
        ...params.data,
        ...resolveAgentRunErrorLifecycleFields(
          params.error,
          params.operation?.abortSignal ?? params.signal,
        ),
      },
    });
  return params.operation?.result
    ? resolveSessionEventTerminalOutcome({
        operation: params.operation,
        signal: params.signal,
        terminalOutcome,
      }).terminalOutcome
    : terminalOutcome;
}

export function resolveCronAgentErrorClassification(
  terminal: AgentRunTerminalOutcome,
  reason?: FailoverReason,
  failureClassification?: CronRunErrorClassification,
): CronRunErrorClassification | undefined {
  if (terminal.stopReason === "auth-revoked" && terminal.reason !== "hard_timeout") {
    return { kind: "reason", reason: "auth_permanent" };
  }
  switch (terminal.reason) {
    case "completed":
      return undefined;
    case "hard_timeout":
    case "timed_out":
    case "aborted":
      return { kind: "reason", reason: "timeout" };
    case "cancelled":
    case "superseded":
      return { kind: "aborted" };
    case "blocked":
    case "abandoned":
    case "failed":
      return failureClassification ?? { kind: "reason", reason: reason ?? "unknown" };
  }
  return terminal.reason satisfies never;
}

export function resolveCronAuthRecovery(
  error: FailoverError | string | undefined,
): CronAuthRecovery {
  const failover = typeof error === "string" ? undefined : error;
  const attempt = failover?.attempts?.at(-1);
  if (failover?.attempts && !attempt?.errorIsProviderDiagnostic) {
    return { kind: "none" };
  }
  const selected = attempt ?? failover;
  const diagnostic =
    typeof error === "string" ? error : attempt ? attempt.error : failover?.rawError;
  const oauthText = failover && !attempt ? failover.message : diagnostic;
  const structuredOAuth = failover && !attempt ? classifyOAuthRefreshFailureError(failover) : null;
  const oauth = structuredOAuth?.reason
    ? structuredOAuth
    : oauthText
      ? classifyOAuthRefreshFailure(oauthText)
      : null;
  if (oauth?.reason) {
    return { kind: "oauth", provider: oauth.provider, reason: oauth.reason };
  }
  const status =
    selected?.status ?? (diagnostic ? extractErrorHttpStatus(diagnostic)?.code : undefined);
  return classifySpecificProviderAccessFailure({
    message: diagnostic,
    status,
    code: selected?.code,
  }) === "api_key_rejected"
    ? { kind: "api-key-rejected" }
    : { kind: "none" };
}

export function resolveCronRunErrorReason(
  error: unknown,
  provider?: string,
  classification?: CronRunErrorClassification,
): FailoverReason | undefined {
  if (classification && classification.kind !== "reason") {
    return undefined;
  }
  if (classification?.kind === "reason") {
    return classification.reason;
  }
  if (!provider?.trim()) {
    return undefined;
  }
  return resolveFailoverReasonFromError(error, provider) ?? undefined;
}
