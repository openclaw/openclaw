import { findAgentRunTerminalOutcome } from "../agents/agent-run-terminal-error.js";
import {
  buildAgentRunTerminalOutcomeFromLifecycleEvent,
  type AgentRunTerminalOutcome,
} from "../agents/agent-run-terminal-outcome.js";
import { resolveFailoverReasonFromError } from "../agents/failover-error.js";
import type { FailoverReason } from "../agents/failover/signal.js";
import { isHostMissingReplyNoticeText } from "../agents/reply-completion.js";
import { resolveAgentRunErrorLifecycleFields } from "../agents/run-termination.js";
import { resolveSessionEventTerminalOutcome } from "../auto-reply/reply/session-event-terminal.js";
import { readOperatorRefusalCause } from "../gateway/operator-refusal.js";
import type { ReplyOperation } from "../sessions/session-controller.contracts.js";
import type { CronRunErrorClassification } from "./types.js";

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

export function resolveCronRunErrorReason(
  error: unknown,
  provider?: string,
  classification?: CronRunErrorClassification,
): FailoverReason | undefined {
  if (classification?.kind === "runtime-replacement" && classification.timedOut) {
    return "timeout";
  }
  if (
    (classification && classification.kind !== "reason") ||
    (typeof error === "string" && readOperatorRefusalCause(error))
  ) {
    return undefined;
  }
  if (classification?.kind === "reason") {
    if (
      classification.reason === "unknown" &&
      typeof error === "string" &&
      isHostMissingReplyNoticeText(error.replace(/^Error: /u, ""))
    ) {
      return "empty_response";
    }
    return classification.reason;
  }
  if (!provider?.trim()) {
    return undefined;
  }
  return resolveFailoverReasonFromError(error, provider) ?? undefined;
}
