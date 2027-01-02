import { hasOnlyAssistantReasoningContent } from "@openclaw/ai/internal/shared";
import {
  isProviderRefusalAssistantError,
  REASONING_DISABLED_ERROR_CODE,
} from "@openclaw/llm-core/diagnostics";
import { getReplyPayloadMetadata } from "../../../auto-reply/reply-payload.js";
import { formatErrorMessage } from "../../../infra/errors.js";
import { classifyGatewayStorageFailure } from "../../../infra/sqlite-error-diagnostics.js";
import {
  formatProviderCyberPolicyText,
  withToolSideEffectsNotice,
} from "../../../shared/assistant-error-format.js";
import {
  hasAcceptedSessionSpawn,
  hasCompletionMessageSessionSpawn,
  type AcceptedSessionSpawn,
} from "../../accepted-session-spawn.js";
import { projectAgentRunAttemptTerminal } from "../../agent-run-terminal-outcome.js";
import type { AuthProfileFailureReason } from "../../auth-profiles.js";
import { formatUserFacingAssistantErrorText } from "../../embedded-agent-helpers/error-text.js";
import { renderAgentHarnessPreflightUserMessage } from "../../embedded-agent-helpers/user-facing-text.js";
import { isToolAuthoredSourceReplyForAssistant } from "../../embedded-agent-tool-authored-source-reply.js";
import {
  renderAssistantRequestFailureCopy,
  renderStorageFailureSummary,
} from "../../failover/assistant-request-failure-copy.js";
import { resolveReplyFailoverFacts } from "../../failover/request-error-facts.js";
import {
  GENERIC_EXTERNAL_RUN_FAILURE_TEXT,
  renderAuthProfileFailoverCopy,
} from "../../failover/user-copy.js";
import { buildProviderAuthRecoveryHint } from "../../provider-auth-recovery-hint.js";
import {
  MISSING_REPLY_NOTICE_TEXT,
  MISSING_REPLY_SIDE_EFFECT_NOTICE_TEXT,
  TEXT_TOOL_CALL_FAILURE_TEXT,
} from "../../reply-completion.js";
import {
  hasCommittedMessagingToolDeliveryEvidence,
  resolveSourceReplyDelivery,
} from "../delivery-evidence.js";
import type { EmbeddedAgentRunResult, EmbeddedRunLivenessState } from "../types.js";
import {
  hasAsyncActivity,
  hasAttemptTerminalState,
  resolveCurrentAttemptAssistant,
} from "./attempt-terminal-evidence.js";
import {
  classifyAssistantTurn,
  countSettledTurnDeliveryPayloads,
  isIncompleteTerminalAssistantTurn,
  joinAssistantTexts,
  type IncompleteTurnAttempt,
} from "./incomplete-turn-classification.js";
import type { EmbeddedRunAttemptResult } from "./types.js";

type RunLivenessAttempt = Pick<
  EmbeddedRunAttemptResult,
  "currentAttemptAssistant" | "currentAttemptCompletedAssistant" | "replayMetadata" | "terminal"
>;

type TerminalFailureContext = {
  assistantProfileFailureReason?: AuthProfileFailureReason | null;
  provider: string;
  runParams: Pick<Parameters<typeof buildProviderAuthRecoveryHint>[0], "config" | "workspaceDir">;
  prepared: { payloadsForVisibleCompletion: EmbeddedAgentRunResult["payloads"] };
};

const OUTPUT_LIMIT_WITHOUT_ANSWER_TEXT =
  "⚠️ The model reached its output token limit before generating an answer. Please try again.";

export type IncompleteTurnNotice = {
  text: string;
  missingAnswer?: "missing" | "missing-after-side-effects" | "output-limit";
};

export function resolveMissingReplyNotice(hadPotentialSideEffects: boolean): IncompleteTurnNotice {
  return hadPotentialSideEffects
    ? { text: MISSING_REPLY_SIDE_EFFECT_NOTICE_TEXT, missingAnswer: "missing-after-side-effects" }
    : { text: MISSING_REPLY_NOTICE_TEXT, missingAnswer: "missing" };
}

export function resolveIncompleteTurnPayloadText(
  params: Parameters<typeof resolveIncompleteTurnNotice>[0],
): string | null {
  return resolveIncompleteTurnNotice(params)?.text ?? null;
}

export function resolveIncompleteTurnNotice(params: {
  payloadCount: number;
  rawPayloadCount?: number;
  aborted: boolean;
  externalAbort: boolean;
  timedOut: boolean;
  hadPotentialSideEffects?: boolean;
  hasIntentionalTerminalCompletion?: boolean;
  terminalFailure?: TerminalFailureContext;
  /**
   * The host has no separate publisher for tool-failure warnings, so an unanswered
   * tool failure needs this turn's missing-reply notice instead of deferring to one.
   */
  withoutToolFailureWarning?: true;
  attempt: IncompleteTurnAttempt;
}): IncompleteTurnNotice | null {
  const payloads = params.terminalFailure?.prepared.payloadsForVisibleCompletion;
  const toolFailurePayload =
    params.attempt.terminal.kind === "ok" && params.attempt.lastToolError
      ? payloads?.find((payload) => getReplyPayloadMetadata(payload)?.toolErrorWarning)
      : undefined;
  const payloadCount = toolFailurePayload
    ? countSettledTurnDeliveryPayloads({ payloads, attempt: params.attempt })
    : params.payloadCount;
  const assistantState = classifyAssistantTurn({ ...params, payloadCount });
  const textToolCallAttempt = params.attempt.textToolCallAttempt === true;
  const assistant = assistantState.assistant;
  const reasoningDisabledFailure =
    assistant?.stopReason === "error" &&
    assistant.errorCode === REASONING_DISABLED_ERROR_CODE &&
    !assistantState.visibleText &&
    !assistant.content.some((block) => block.type === "toolCall");
  const completionAttempt = {
    ...params.attempt,
    messagingToolSourceReplyPayloads: params.attempt.messagingToolSourceReplyPayloads?.filter(
      (payload) =>
        !payload.toolAuthored || isToolAuthoredSourceReplyForAssistant(payload, assistant),
    ),
  };
  const hasTerminalOutput = hasAttemptTerminalState(completionAttempt);
  const incompleteTerminalAssistant = isIncompleteTerminalAssistantTurn({
    hasAssistantVisibleText: payloadCount > 0,
    hasTerminalOutput,
    lastAssistant: assistant,
  });
  const thinkingOnlyTerminal =
    payloadCount !== 0 &&
    params.attempt.keptAnswer === undefined &&
    !assistantState.visibleText.length &&
    !assistant?.openclawDelivery?.tts?.text?.trim() &&
    !hasTerminalOutput &&
    Boolean(assistant && hasOnlyAssistantReasoningContent(assistant));
  const presentationHiddenAssistantReply =
    (params.rawPayloadCount ?? params.payloadCount) > payloadCount;

  if (
    (payloadCount !== 0 &&
      !incompleteTerminalAssistant &&
      !thinkingOnlyTerminal &&
      !textToolCallAttempt &&
      !reasoningDisabledFailure) ||
    (params.aborted && params.externalAbort) ||
    params.timedOut ||
    params.attempt.clientToolCalls ||
    params.attempt.yieldDetected ||
    params.attempt.didSendDeterministicApprovalPrompt ||
    assistantState.silent ||
    (toolFailurePayload && hasTerminalOutput) ||
    (params.attempt.lastToolError && !toolFailurePayload && !params.withoutToolFailureWarning) ||
    params.hasIntentionalTerminalCompletion ||
    params.attempt.hasToolMediaBlockReply ||
    resolveSourceReplyDelivery(completionAttempt) !== "missing" ||
    completionAttempt.messagingToolSourceReplyPayloads?.some(
      (payload) => payload.toolAuthored === true,
    ) ||
    hasCompletionMessageSessionSpawn(params.attempt.acceptedSessionSpawns)
  ) {
    return null;
  }

  if (
    !params.aborted &&
    assistant?.stopReason === "stop" &&
    (params.attempt.itemLifecycle.activeCount > 0 ||
      params.attempt.itemLifecycle.completedCount < params.attempt.itemLifecycle.startedCount)
  ) {
    return null;
  }

  const stopReason = assistant?.stopReason;
  if (
    !textToolCallAttempt &&
    !incompleteTerminalAssistant &&
    !assistantState.reasoningOnly &&
    !thinkingOnlyTerminal &&
    !presentationHiddenAssistantReply &&
    !assistantState.emptyResponse &&
    stopReason !== "error"
  ) {
    return null;
  }

  if (toolFailurePayload?.text) {
    return { text: toolFailurePayload.text };
  }

  const { promptError } = projectAgentRunAttemptTerminal(params.attempt.terminal);
  if (!promptError && assistant?.stopReason === "error") {
    const cyberPolicy = formatProviderCyberPolicyText(assistant.errorCode);
    if (cyberPolicy) {
      return { text: cyberPolicy };
    }
  }
  if (
    !promptError &&
    assistant?.stopReason === "error" &&
    assistant.errorCode === "incomplete_tool_call"
  ) {
    return { text: formatUserFacingAssistantErrorText(assistant) };
  }
  const preflightFailureText = renderAgentHarnessPreflightUserMessage(promptError);
  const storageFailureText = renderStorageFailureSummary(
    classifyGatewayStorageFailure(promptError) ?? classifyGatewayStorageFailure(assistant),
  );
  const providerRefusalFailure = Boolean(assistant && isProviderRefusalAssistantError(assistant));
  const textToolCallFailureText =
    textToolCallAttempt &&
    preflightFailureText === undefined &&
    storageFailureText === undefined &&
    !providerRefusalFailure
      ? TEXT_TOOL_CALL_FAILURE_TEXT
      : undefined;
  const failureFacts =
    promptError && preflightFailureText === undefined
      ? resolveReplyFailoverFacts(
          promptError,
          formatErrorMessage(promptError),
          params.terminalFailure?.runParams.config,
        )
      : undefined;
  const promptFailureText =
    preflightFailureText ??
    storageFailureText ??
    textToolCallFailureText ??
    (failureFacts
      ? (failureFacts.requestFailureText ??
        failureFacts.providerRequestError?.userMessage ??
        renderAssistantRequestFailureCopy({
          reason: failureFacts.reason,
          status: failureFacts.status,
          code: failureFacts.code,
        }))
      : undefined);
  const assistantFailureText =
    assistant &&
    (isProviderRefusalAssistantError(assistant) || (!promptError && reasoningDisabledFailure))
      ? formatUserFacingAssistantErrorText(assistant, {
          cfg: params.terminalFailure?.runParams.config,
        })
      : undefined;
  const suppressedReasoningText =
    stopReason === "stop" &&
    !assistantState.visibleText &&
    !assistant?.content.some((block) => block.type === "toolCall") &&
    assistant?.diagnostics?.some((entry) => entry.type === "reasoning_suppressed")
      ? "The model returned only reasoning and no answer. Ask again, or turn off thinking for this model on its server."
      : undefined;
  if (params.hadPotentialSideEffects || params.attempt.replayMetadata.hadPotentialSideEffects) {
    const failureText =
      preflightFailureText ??
      storageFailureText ??
      textToolCallFailureText ??
      assistantFailureText ??
      promptFailureText ??
      suppressedReasoningText;
    return failureText
      ? { text: withToolSideEffectsNotice(failureText) }
      : resolveMissingReplyNotice(true);
  }
  if (preflightFailureText !== undefined) {
    return { text: preflightFailureText };
  }
  if (storageFailureText !== undefined) {
    return { text: storageFailureText };
  }
  if (textToolCallFailureText) {
    return {
      text: `${textToolCallFailureText} Please try again or use a model with native tool calling.`,
    };
  }
  if (assistantFailureText !== undefined) {
    return { text: assistantFailureText };
  }
  const authFailure = params.terminalFailure;
  const reason = authFailure?.assistantProfileFailureReason;
  if (authFailure && (reason === "auth" || reason === "auth_permanent")) {
    const authFailureText = renderAuthProfileFailoverCopy({
      reason,
      provider: authFailure.provider,
      allInCooldown: false,
      recoveryHint: buildProviderAuthRecoveryHint({
        provider: authFailure.provider,
        config: authFailure.runParams.config,
        workspaceDir: authFailure.runParams.workspaceDir,
        env: process.env,
      }),
    });
    return { text: authFailureText };
  }
  if (promptError && !assistant && !promptFailureText) {
    return { text: GENERIC_EXTERNAL_RUN_FAILURE_TEXT };
  }
  const text = promptFailureText ?? suppressedReasoningText;
  if (text !== undefined) {
    return { text };
  }
  return stopReason === "length"
    ? { text: OUTPUT_LIMIT_WITHOUT_ANSWER_TEXT, missingAnswer: "output-limit" }
    : resolveMissingReplyNotice(false);
}

export function shouldRetryMissingAssistantTurn(params: {
  payloadCount: number;
  aborted: boolean;
  promptError?: unknown;
  timedOut: boolean;
  attempt: IncompleteTurnAttempt;
}): boolean {
  return !(
    params.payloadCount !== 0 ||
    params.aborted ||
    params.promptError ||
    params.timedOut ||
    params.attempt.clientToolCalls ||
    resolveCurrentAttemptAssistant(params.attempt) ||
    params.attempt.yieldDetected ||
    params.attempt.didSendDeterministicApprovalPrompt ||
    params.attempt.lastToolError ||
    joinAssistantTexts(params.attempt.assistantTexts).length > 0 ||
    hasCommittedMessagingToolDeliveryEvidence(params.attempt) ||
    hasAcceptedSessionSpawn(params.attempt.acceptedSessionSpawns) ||
    hasAsyncActivity(params.attempt.toolMetas) ||
    (params.attempt.itemLifecycle?.startedCount ?? 0) > 0 ||
    (params.attempt.itemLifecycle?.activeCount ?? 0) > 0 ||
    params.attempt.replayMetadata.hadPotentialSideEffects
  );
}

interface YieldContinuationAttempt {
  clientToolCalls?: readonly unknown[];
  didSendDeterministicApprovalPrompt?: boolean;
  acceptedSessionSpawns?: readonly AcceptedSessionSpawn[];
  runtimeContinuationStarted?: boolean;
  yieldMessageWaitRegistered?: boolean;
  yieldExecWakeArmed?: boolean;
  toolMetas?: readonly { asyncStarted?: boolean }[];
}

export function hasRunContinuationEvidence(attempt: YieldContinuationAttempt): boolean {
  return (
    (attempt.clientToolCalls?.length ?? 0) > 0 ||
    attempt.didSendDeterministicApprovalPrompt === true ||
    hasCompletionMessageSessionSpawn(attempt.acceptedSessionSpawns) ||
    attempt.runtimeContinuationStarted === true ||
    attempt.yieldMessageWaitRegistered === true ||
    attempt.yieldExecWakeArmed === true ||
    hasAsyncActivity(attempt.toolMetas)
  );
}

export const TRUNCATED_REPLY_NOTICE_TEXT =
  "⚠️ This reply is incomplete because it reached the length limit. Ask the assistant to continue.";

export function resolveReplayInvalidFlag(params: {
  attempt: RunLivenessAttempt;
  incompleteTurnText?: string | null;
}): boolean {
  const terminal = projectAgentRunAttemptTerminal(params.attempt.terminal);
  const replaySafeProviderRefusal =
    params.attempt.replayMetadata.replaySafe &&
    isProviderRefusalAssistantError(resolveCurrentAttemptAssistant(params.attempt));
  return (
    !params.attempt.replayMetadata.replaySafe ||
    terminal.promptErrorSource === "compaction" ||
    terminal.timedOutDuringCompaction ||
    (Boolean(params.incompleteTurnText) && !replaySafeProviderRefusal)
  );
}

export function resolveRunLivenessState(params: {
  payloadCount: number;
  aborted: boolean;
  timedOut: boolean;
  attempt: RunLivenessAttempt;
  incompleteTurnText?: string | null;
}): EmbeddedRunLivenessState {
  if (params.incompleteTurnText) {
    return "abandoned";
  }
  const terminal = projectAgentRunAttemptTerminal(params.attempt.terminal);
  if (
    !terminal.timedOutDuringToolExecution &&
    (terminal.promptErrorSource === "compaction" || terminal.timedOutDuringCompaction)
  ) {
    return "paused";
  }
  if ((params.aborted || params.timedOut) && params.payloadCount === 0) {
    return "blocked";
  }
  if (resolveCurrentAttemptAssistant(params.attempt)?.stopReason === "error") {
    return "blocked";
  }
  return "working";
}
