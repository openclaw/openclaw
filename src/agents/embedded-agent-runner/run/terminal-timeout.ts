import {
  getReplyPayloadMetadata,
  isHostNoticePayload,
  isReplyPayloadTerminalContent,
  setReplyPayloadMetadata,
} from "../../../auto-reply/reply-payload.js";
import { formatDurationHuman } from "../../../infra/format-time/format-duration.js";
import { ERROR_DETAILS_SEPARATOR } from "../../../shared/provider-run-failure-presentation.js";
import { projectAgentRunAttemptTerminal } from "../../agent-run-terminal-outcome.js";
import { hasMessagingToolDeliveryEvidence } from "../delivery-evidence.js";
import { log } from "../logger.js";
import type { EmbeddedAgentRunResult } from "../types.js";
import { copyAttemptDeliveryState } from "./attempt-delivery-state.js";
import { buildAttemptReplayMetadata } from "./attempt-terminal-evidence.js";
import {
  hasRunContinuationEvidence,
  resolveRunLivenessState,
} from "./incomplete-turn-resolution.js";
import { SILENT_MODEL_TEXT } from "./retry-limit.js";
import {
  isEmbeddedRunRevisedDraftRejected,
  isEmbeddedRunTerminalTimeout,
  isEmbeddedRunTimeoutFinal,
  type EmbeddedRunTerminalState,
} from "./terminal-outcome.js";
import type { prepareEmbeddedRunTerminal } from "./terminal-preparation.js";
import type { EmbeddedRunAttemptResult } from "./types.js";

export function resolveEmbeddedRunTerminalTimeout(input: {
  terminalPrepared: ReturnType<typeof prepareEmbeddedRunTerminal>;
  runParams: { timeoutMs: number; oneShotCliRun?: boolean };
  attempt: EmbeddedRunAttemptResult;
  terminalState: EmbeddedRunTerminalState;
  resolveReplayInvalid: (incompleteTurnText?: string | null) => boolean;
  setTerminalLifecycleMeta: NonNullable<EmbeddedRunAttemptResult["setTerminalLifecycleMeta"]>;
  startedAtMs: number;
  earlierSideEffects?: boolean;
}): EmbeddedAgentRunResult | undefined {
  const timeoutFinal = isEmbeddedRunTimeoutFinal(input.attempt);
  const terminalTimedOut = isEmbeddedRunTerminalTimeout(input.terminalState.outcome);
  const { idleTimedOut, timedOutDuringToolExecution, timedOutDuringCompaction } =
    projectAgentRunAttemptTerminal(input.attempt.terminal);
  const unfinishedWorkTimeout =
    terminalTimedOut &&
    (timedOutDuringToolExecution || timedOutDuringCompaction) &&
    !(
      timedOutDuringCompaction &&
      input.terminalPrepared.hasSuccessfulFinalAssistantAfterPromptTimeout
    ) &&
    input.terminalPrepared.replyDeliveryState === "missing" &&
    !input.terminalPrepared.payloads?.some((payload) => {
      const metadata = getReplyPayloadMetadata(payload);
      return (
        !isHostNoticePayload(payload) &&
        isReplyPayloadTerminalContent(payload) &&
        metadata?.precedingInputAnswer !== true
      );
    }) &&
    (!hasRunContinuationEvidence(input.attempt) || input.runParams.oneShotCliRun === true);
  if (
    (!timeoutFinal && !input.terminalPrepared.timedOutDuringPrompt && !unfinishedWorkTimeout) ||
    (!unfinishedWorkTimeout &&
      !timeoutFinal &&
      (input.terminalPrepared.hasSuccessfulFinalAssistantAfterPromptTimeout ||
        hasMessagingToolDeliveryEvidence(input.attempt)))
  ) {
    return undefined;
  }
  const replayInvalid =
    input.attempt.promptTimeoutOutcome?.replayInvalid ?? input.resolveReplayInvalid(null);
  const mayHaveChangedState =
    input.attempt.replayMetadata.hadPotentialSideEffects &&
    (input.earlierSideEffects ||
      (input.attempt.currentAttemptReplayMetadata ?? buildAttemptReplayMetadata(input.attempt))
        .hadPotentialSideEffects);
  const defaultTimeoutText = timedOutDuringToolExecution
    ? "Tool execution timed out with an unknown outcome. Check the current state before repeating the operation."
    : (timedOutDuringCompaction && replayInvalid) || (!idleTimedOut && mayHaveChangedState)
      ? "This request timed out. Check what already happened before trying again."
      : timedOutDuringCompaction
        ? "Context compaction timed out before a response was generated. Please try again."
        : idleTimedOut
          ? SILENT_MODEL_TEXT
          : "Request timed out before a response was generated: the run reached its " +
            `${formatDurationHuman(input.runParams.timeoutMs)} limit. Please try again, or raise the limit ` +
            "with `--timeout <seconds>` for `openclaw agent`, or `agents.defaults.timeoutSeconds` in your config.";
  const { answeredBeforeCommandTimeout } = input.terminalPrepared;
  const timeoutText =
    input.attempt.promptTimeoutOutcome?.message?.trim() ||
    (answeredBeforeCommandTimeout
      ? `The run reached its ${formatDurationHuman(input.runParams.timeoutMs)} limit before all commands finished, so the answer does not include their results. ` +
        "Check the current state before running them again. To wait longer, raise `--timeout <seconds>`."
      : defaultTimeoutText);
  if (timeoutText === SILENT_MODEL_TEXT) {
    log.warn(
      `model idle timeout ended the run (run limit ${formatDurationHuman(input.runParams.timeoutMs)}); for slow providers raise models.providers.<id>.timeoutSeconds, within agents.defaults.timeoutSeconds or the run-specific timeout`,
    );
  }
  const payload = { text: timeoutText, isError: true };
  const detail = timeoutText.split(ERROR_DETAILS_SEPARATOR)[1];
  if (detail) {
    setReplyPayloadMetadata(payload, { providerFailure: { reason: "timeout", rawError: detail } });
  }
  const livenessState =
    input.attempt.promptTimeoutOutcome?.livenessState ??
    resolveRunLivenessState({
      payloadCount:
        unfinishedWorkTimeout ||
        answeredBeforeCommandTimeout ||
        input.terminalPrepared.hasPartialAssistantTextAfterPromptTimeout
          ? 0
          : (input.terminalPrepared.payloads?.length ?? 0),
      aborted: false,
      timedOut: terminalTimedOut,
      attempt: input.attempt,
      incompleteTurnText: null,
    });
  const timeoutPhase =
    input.attempt.promptTimeoutOutcome?.timeoutPhase ?? input.terminalState.outcome.timeoutPhase;
  const providerStarted =
    input.attempt.promptTimeoutOutcome?.providerStarted ??
    input.terminalState.outcome.providerStarted;
  const timeoutAttribution = {
    ...(timeoutPhase ? { timeoutPhase } : { stopReason: "timeout" }),
    ...(typeof providerStarted === "boolean" ? { providerStarted } : {}),
  };
  input.setTerminalLifecycleMeta({ replayInvalid, livenessState, ...timeoutAttribution });
  return {
    payloads: [
      ...(isEmbeddedRunRevisedDraftRejected(input.attempt, input.terminalState.outcome) ||
      (input.terminalPrepared.hasPartialAssistantTextAfterPromptTimeout && !timeoutFinal)
        ? []
        : input.terminalPrepared.payloadsWithToolMedia || []),
      payload,
    ],
    meta: {
      modelFallbackStopReason: "agent_run_terminal_timeout",
      durationMs: Date.now() - input.startedAtMs,
      agentMeta: input.terminalPrepared.agentMeta,
      aborted: false,
      systemPromptReport: input.attempt.systemPromptReport,
      finalPromptText: input.attempt.finalPromptText,
      finalAssistantVisibleText: input.terminalPrepared.finalAssistantVisibleText,
      terminalReply: input.terminalPrepared.preparedTerminalReply.terminalReply,
      finalAssistantRawText: input.terminalPrepared.finalAssistantRawText,
      ...(input.terminalPrepared.finalAssistantMessageRawText !== undefined
        ? { finalAssistantMessageRawText: input.terminalPrepared.finalAssistantMessageRawText }
        : {}),
      replayInvalid,
      livenessState,
      ...timeoutAttribution,
      error: {
        kind: "incomplete_turn",
        message: timeoutText,
        fallbackSafe: false,
      },
      toolSummary: input.terminalPrepared.runToolSummary,
      ...(input.terminalPrepared.failureSignal
        ? { failureSignal: input.terminalPrepared.failureSignal }
        : {}),
      ...(input.terminalPrepared.terminalToolFailure
        ? { terminalToolFailure: input.terminalPrepared.terminalToolFailure }
        : {}),
      agentHarnessResultClassification: input.attempt.agentHarnessResultClassification,
    },
    ...copyAttemptDeliveryState(input.attempt),
  };
}
