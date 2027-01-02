import { resolveReplyFailureSummary } from "../../auto-reply/reply/agent-runner-failure-reply.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { classifyGatewayStaleInstall } from "../../gateway/stale-install.js";
import { emitAgentEvent } from "../../infra/agent-events.js";
import { formatErrorMessageForDisplay } from "../../infra/error-diagnostics.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { readSessionStallFields } from "../../sessions/session-controller.watchdog-error.js";
import { resolveSettledProviderRefusalNotice } from "../../shared/assistant-error-format.js";
import type { AgentRunTerminalOutcome } from "../agent-run-terminal-outcome.js";
import { resolveCompactionRecoveryLifecycleError } from "../compaction-recovery-lifecycle-error.js";
import type { EmbeddedAgentRunEntryTerminal } from "../embedded-agent-runner/run-entry.js";
import { isFailoverError } from "../failover-error.js";
import { appendFailoverErrorDetail } from "../failover/assistant-request-failure-copy.js";
import { isContextOverflowErrorFromTables } from "../failover/context-overflow-tables.js";
import { getFailoverErrorCode } from "../failover/error.js";
import { resolveReplyFailoverFacts } from "../failover/request-error-facts.js";
import { renderFailoverCodeUserCopy } from "../failover/user-copy.js";
import { isTranscriptContinuationUnsupportedError } from "../model-fallback-transcript-error.js";
import {
  AGENT_RUN_SUPERSEDED_STOP_REASON,
  resolveAgentRunAbortLifecycleFields,
  resolveAgentRunErrorLifecycleFields,
} from "../run-termination.js";
import type { AgentAttemptLifecycleState } from "./attempt-callbacks.js";
import type { AgentAttemptResult } from "./runtime-loaders.js";

const log = createSubsystemLogger("agents/agent-command");

const formatLifecycleError = (error: unknown): string => {
  if (isTranscriptContinuationUnsupportedError(error)) {
    return error.message;
  }
  const staleInstall = classifyGatewayStaleInstall(error);
  return staleInstall
    ? staleInstall.error.message
    : formatErrorMessageForDisplay(
        error,
        renderFailoverCodeUserCopy(
          getFailoverErrorCode(error),
          isFailoverError(error) ? error.reason : undefined,
        ),
      );
};

export function resolveAgentRunFailureNotice(error: unknown, config?: OpenClawConfig) {
  if (isTranscriptContinuationUnsupportedError(error)) {
    return { errorNotice: error.message };
  }
  const message = formatErrorMessage(error);
  const summary = resolveReplyFailureSummary({
    error,
    message,
    facts: resolveReplyFailoverFacts(error, message, config),
    attempts: isFailoverError(error) ? error.attempts : undefined,
    config,
  });
  return summary ? { errorNotice: appendFailoverErrorDetail(summary.text, error) } : {};
}

function resolveTerminalLogLevel(
  outcome: AgentRunTerminalOutcome,
): "info" | "warn" | "error" | undefined {
  if (!outcome.stopReason || outcome.stopReason === "end_turn") {
    return undefined;
  }
  if (outcome.reason === "completed") {
    return "info";
  }
  return outcome.status === "timeout" ? "warn" : "error";
}

export function createAgentCommandLifecycle(params: {
  runId: string;
  lifecycleGeneration: () => string;
  startedAt: number;
  abortSignal?: AbortSignal;
  state: AgentAttemptLifecycleState;
}) {
  let lifecycleFinishingEmitted = false;
  const startedAt = () => params.state.attemptStartedAt ?? params.startedAt;
  const resolveCompactionRecoveryError = (runResult: AgentAttemptResult) =>
    resolveCompactionRecoveryLifecycleError(runResult, params.state.lifecycleError);
  const shouldReplaceLifecycleErrorObservation = (runResult: AgentAttemptResult) => {
    const compactionRecoveryError = resolveCompactionRecoveryError(runResult);
    return (
      compactionRecoveryError !== undefined &&
      !isContextOverflowErrorFromTables(compactionRecoveryError)
    );
  };
  const resolveResultError = (runResult: AgentAttemptResult, includeErrorPayload: boolean) => {
    const settledError = runResult.meta.error?.message.trim();
    const provisionalError =
      params.state.lifecycleError ??
      (includeErrorPayload
        ? runResult.payloads?.find(
            (payload) => payload.isError === true && typeof payload.text === "string",
          )?.text
        : undefined);
    const transcriptRejectionError = isTranscriptContinuationUnsupportedError(
      params.state.transcriptRejection,
    )
      ? params.state.transcriptRejection
      : isTranscriptContinuationUnsupportedError(runResult.meta.error)
        ? runResult.meta.error
        : undefined;
    return (
      resolveCompactionRecoveryError(runResult) ??
      // A typed transcript rejection keeps its verbatim message as the terminal
      // identity; generic shared failure copy stays diagnostic only.
      transcriptRejectionError?.message.trim() ??
      resolveSettledProviderRefusalNotice(settledError, provisionalError) ??
      provisionalError ??
      (runResult.meta.error ? settledError || "Agent run failed" : undefined)
    );
  };
  const resolveTerminalError = (
    runResult: AgentAttemptResult,
    fallbackExhausted: boolean,
    terminal: EmbeddedAgentRunEntryTerminal,
  ) =>
    (terminal.outcome.status === "timeout"
      ? (resolveCompactionRecoveryError(runResult) ??
        params.state.lifecycleError ??
        terminal.outcome.error)
      : resolveResultError(runResult, fallbackExhausted)) ??
    (fallbackExhausted ? "All model fallback candidates failed" : "Agent run failed");
  const emitError = (error: unknown, extraData?: Record<string, unknown>) => {
    if (params.state.lifecycleEnded) {
      return;
    }
    params.state.lifecycleEnded = true;
    emitAgentEvent({
      runId: params.runId,
      lifecycleGeneration: params.lifecycleGeneration(),
      stream: "lifecycle",
      data: {
        phase: "error",
        startedAt: startedAt(),
        endedAt: Date.now(),
        error: formatLifecycleError(error),
        ...readSessionStallFields(params.abortSignal?.reason),
        ...extraData,
        executionSettled: true,
      },
    });
  };
  const emitTerminalPhase = (
    phase: "finishing" | "end" | "error",
    terminal: EmbeddedAgentRunEntryTerminal,
    error = terminal.outcome.status === "timeout" ? terminal.outcome.error : undefined,
    includeLifecycleErrorObservation = true,
  ) => {
    const {
      aborted,
      yielded,
      replayInvalid,
      suppressErrorNotice,
      terminalReply,
      terminalDelivery,
      terminalReceipt,
    } = terminal.metadata;
    const { stopReason, livenessState, timeoutPhase, providerStarted } = terminal.outcome;
    const abortFields = resolveAgentRunAbortLifecycleFields(params.abortSignal);
    emitAgentEvent({
      runId: params.runId,
      lifecycleGeneration: params.lifecycleGeneration(),
      stream: "lifecycle",
      data: {
        phase,
        startedAt: startedAt(),
        endedAt: Date.now(),
        aborted: typeof aborted === "boolean" ? aborted : false,
        stopReason,
        ...(yielded === true ? { yielded } : {}),
        ...(replayInvalid === true ? { replayInvalid } : {}),
        ...(typeof suppressErrorNotice === "boolean" ? { suppressErrorNotice } : {}),
        ...(livenessState ? { livenessState } : {}),
        ...(timeoutPhase ? { timeoutPhase } : {}),
        ...(providerStarted !== undefined ? { providerStarted } : {}),
        ...(error ? { error: formatErrorMessage(error) } : {}),
        ...(error && includeLifecycleErrorObservation && params.state.lifecycleErrorObservation
          ? { errorObservation: params.state.lifecycleErrorObservation }
          : {}),
        ...(phase !== "finishing" ? { executionSettled: true } : {}),
        ...readSessionStallFields(params.abortSignal?.reason),
        ...(terminalDelivery ? { terminalDelivery } : {}),
        ...(terminalReceipt ? { terminalReceipt } : {}),
        ...(terminalReply ? { terminalReply } : {}),
        ...(stopReason === AGENT_RUN_SUPERSEDED_STOP_REASON
          ? { aborted: true, stopReason }
          : abortFields),
      },
    });
  };

  return {
    emitStart() {
      params.state.attemptStartedAt = params.startedAt;
      emitAgentEvent({
        runId: params.runId,
        lifecycleGeneration: params.lifecycleGeneration(),
        stream: "lifecycle",
        data: { phase: "start", startedAt: params.startedAt },
      });
    },
    emitBasicError(error: unknown, extraData?: Record<string, unknown>) {
      emitError(error, {
        ...(params.state.lifecycleErrorObservation
          ? { errorObservation: params.state.lifecycleErrorObservation }
          : {}),
        ...extraData,
      });
    },
    emitFinishing(terminal: EmbeddedAgentRunEntryTerminal) {
      if (
        params.state.lifecycleEnded ||
        params.state.lifecycleFinishing ||
        lifecycleFinishingEmitted
      ) {
        return;
      }
      lifecycleFinishingEmitted = true;
      params.state.lifecycleFinishing = true;
      emitTerminalPhase("finishing", terminal);
    },
    emitEnd(terminal: EmbeddedAgentRunEntryTerminal) {
      if (params.state.lifecycleEnded) {
        return;
      }
      params.state.lifecycleEnded = true;
      const stopReason = terminal.outcome.stopReason;
      const logLevel = resolveTerminalLogLevel(terminal.outcome);
      if (logLevel) {
        log[logLevel](`[agent] run ${params.runId} ended with stopReason=${stopReason}`);
      }
      emitTerminalPhase("end", terminal);
    },
    resolveResultError,
    resolveTerminalError,
    emitResultError(
      runResult: AgentAttemptResult,
      fallbackExhausted: boolean,
      terminal: EmbeddedAgentRunEntryTerminal,
    ) {
      if (params.state.lifecycleEnded) {
        return;
      }
      params.state.lifecycleEnded = true;
      const error = resolveTerminalError(runResult, fallbackExhausted, terminal);
      emitTerminalPhase(
        "error",
        terminal,
        error,
        !shouldReplaceLifecycleErrorObservation(runResult),
      );
    },
    emitPostTurnError(error: unknown, terminal: EmbeddedAgentRunEntryTerminal) {
      if (params.state.lifecycleEnded) {
        return;
      }
      const { terminalDelivery } = terminal.metadata;
      emitError(error, {
        ...(terminalDelivery ? { terminalDelivery } : {}),
        ...resolveAgentRunErrorLifecycleFields(error, params.abortSignal),
      });
    },
  };
}
