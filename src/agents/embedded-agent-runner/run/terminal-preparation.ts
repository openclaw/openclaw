import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  copyReplyPayloadMetadata,
  getReplyPayloadMetadata,
  markReplyPayloadForSourceSuppressionDelivery,
  setReplyPayloadMetadata,
} from "../../../auto-reply/reply-payload.js";
import { parseReplyDirectives } from "../../../auto-reply/reply/reply-directives.js";
import { applyPreparedReplyMedia } from "../../../auto-reply/reply/reply-media-paths.js";
import { formatErrorMessage } from "../../../infra/errors.js";
import type { AssistantHistoryMessage } from "../../../llm/types.js";
import { estimateAggregateUsageCost } from "../../../utils/usage-format.js";
import { projectAgentRunAttemptTerminal } from "../../agent-run-terminal-outcome.js";
import type { AgentRunTerminalReceipt } from "../../agent-run-terminal-receipt.js";
import {
  filterAgentRunTerminalPayloadsForPresentation,
  prepareAgentRunTerminalReply,
  sanitizeAgentRunTerminalReply,
} from "../../agent-run-terminal-reply.js";
import { prepareTerminalAssistantReply } from "../../assistant-terminal-reply.js";
import type { AuthProfileStore } from "../../auth-profiles.js";
import { sanitizeUserFacingText } from "../../embedded-agent-helpers/sanitize-user-facing-text.js";
import {
  extractAssistantVisibleText,
  sanitizeAssistantVisibleStreamText,
} from "../../embedded-agent-utils.js";
import { renderAssistantRequestFailureCopy } from "../../failover/assistant-request-failure-copy.js";
import type { PreparedProviderFailoverOwner } from "../../failover/provider-patterns.js";
import { resolveReplyFailoverFacts } from "../../failover/request-error-facts.js";
import { renderRateLimitOrOverloadedCopy } from "../../failover/user-copy.js";
import { isProviderModelRerouted } from "../../provider-model-route.js";
import type { ReplyDeliveryState } from "../../reply-completion.js";
import { isExecLikeToolName } from "../../tool-error-summary.js";
import { getCoreTtsAttemptResultMediaUrls } from "../../tools/tts-tool-result-provenance.js";
import type { NormalizedUsage } from "../../usage.js";
import {
  hasMessagingToolDeliveryEvidence,
  resolveExplicitFinalSourceReplyDeliveryEvidence,
  resolveSourceReplyDelivery,
} from "../delivery-evidence.js";
import { resolveEmbeddedRunTerminalToolFailure } from "../terminal-tool-failure.js";
import type {
  EmbeddedAgentMeta,
  EmbeddedAgentRunResult,
  EmbeddedRunFailureSignal,
} from "../types.js";
import { buildRunToolSummary, type UsageAccumulator } from "../usage-accumulator.js";
import type { EmbeddedRunAttemptWithReceiptEvidence } from "./attempt-result.js";
import type { EmbeddedRunContextRecoveryState } from "./context-recovery-state.js";
import {
  buildUsageAgentMetaFields,
  normalizeAssistantUsageForContext,
  resolveFinalAssistantRawText,
  resolveFinalMessageRawText,
  resolveReportedModelRef,
} from "./helpers.js";
import type { RunEmbeddedAgentInternalParams } from "./internal-params.js";
import type { RunEmbeddedAgentParams } from "./params.js";
import { buildEmbeddedRunPayloads } from "./payloads.js";
import { resolveProviderRefusal } from "./provider-refusal.js";
import { buildTraceToolSummary, resolveSuccessfulToolNames } from "./run-attempt-result.js";
import {
  isEmbeddedRunTerminalInterrupted,
  isEmbeddedRunTerminalTimeout,
  isEmbeddedRunTimeoutFinal,
  type EmbeddedRunTerminalState,
} from "./terminal-outcome.js";
import {
  mergeAttemptToolMediaPayloads,
  type createPendingToolMediaCarry,
} from "./tool-media-payloads.js";

export function prepareEmbeddedRunTerminal(input: {
  mergeToolMedia?: ReturnType<typeof createPendingToolMediaCarry>["merge"];
  runParams: RunEmbeddedAgentInternalParams;
  replyDeliveryState?: ReplyDeliveryState;
  sourceReplyDeliveryState?: ReplyDeliveryState;
  attempt: EmbeddedRunAttemptWithReceiptEvidence;
  currentAttemptCompletedAssistant?: AssistantHistoryMessage;
  provider: string;
  providerOwner?: PreparedProviderFailoverOwner;
  model: string;
  activeErrorContext: { provider: string; model: string };
  authProfileStore: AuthProfileStore;
  authProfileId?: string;
  sessionIdUsed: string;
  sessionFileUsed?: string;
  outerContextTokenMeta: { contextTokens?: number; contextTokensSource?: "resolved-v1" };
  usageAccumulator: UsageAccumulator;
  lastRunPromptUsage?: NormalizedUsage;
  contextRecoveryState: EmbeddedRunContextRecoveryState;
  resolvedToolResultFormat: NonNullable<RunEmbeddedAgentParams["toolResultFormat"]>;
  terminalState: EmbeddedRunTerminalState;
  rateLimitRetriesExhausted?: number;
}) {
  const { runParams, attempt } = input;
  const replyDeliveryState =
    resolveExplicitFinalSourceReplyDeliveryEvidence(attempt) === false
      ? (input.replyDeliveryState ?? "missing")
      : resolveSourceReplyDelivery(attempt, input.replyDeliveryState);
  const sourceReplyDeliveryState = resolveSourceReplyDelivery(
    attempt,
    input.sourceReplyDeliveryState ?? replyDeliveryState,
  );
  const { promptError, timedOutDuringCompaction, timedOutDuringToolExecution } =
    projectAgentRunAttemptTerminal(attempt.terminal);
  const timedOutDuringPrompt =
    isEmbeddedRunTerminalTimeout(input.terminalState.outcome) &&
    !timedOutDuringCompaction &&
    !timedOutDuringToolExecution;
  const timeoutFinal = isEmbeddedRunTimeoutFinal(attempt);
  // Session transcript fallbacks can reference an earlier rewritten turn.
  // Terminal delivery and metadata must stay scoped to this model attempt.
  const terminalAssistant = input.currentAttemptCompletedAssistant;
  const usageMeta = buildUsageAgentMetaFields({
    usageAccumulator: input.usageAccumulator,
    latestUsage: normalizeAssistantUsageForContext(terminalAssistant),
    lastRunPromptUsage: input.lastRunPromptUsage,
  });
  // A runtime can observe its model without emitting message_end. That scoped
  // attribution is useful here, but is not completed text or usage evidence.
  const attributionAssistant = terminalAssistant ?? attempt.currentAttemptAssistant;
  const requestedModelRef = { provider: input.provider, model: input.model };
  const reportedModelRef = resolveReportedModelRef({
    ...(attempt.runtimeModelSelection ?? requestedModelRef),
    assistant: attributionAssistant,
  });
  const responseModel = attributionAssistant?.responseModel?.trim() || reportedModelRef.model;
  const effectiveModelRef = { ...reportedModelRef, responseModel };
  // The turn's answer: an earlier completed answer the terminal message kept, else the terminal.
  const answerAssistant = attempt.keptAnswer?.assistant ?? terminalAssistant;
  const finalAssistantStopReason = (answerAssistant?.stopReason ?? "").trim().toLowerCase();
  const terminalAssistantCanOwnFinalText =
    finalAssistantStopReason !== "error" && finalAssistantStopReason !== "aborted";
  const costUsd = estimateAggregateUsageCost({
    usage: usageMeta.usage,
  });
  // Attempt normalization already folded every attempt (terminal included)
  // into the accumulator, so read it directly instead of re-adding the attempt.
  const runAssistantTurns = input.usageAccumulator.assistantTurns;
  const contextTokens = attempt.contextTokens ?? input.outerContextTokenMeta.contextTokens;
  // The outer window was resolved for the prepared model. A different reported identity is
  // persisted next to it, so only the prepared model may carry its trusted provenance.
  const outerContextTokensSource =
    reportedModelRef.provider === input.provider && reportedModelRef.model === input.model
      ? (input.outerContextTokenMeta.contextTokensSource ?? "resolved")
      : "resolved";
  const providerRefusal = resolveProviderRefusal(attributionAssistant);
  const agentMeta: EmbeddedAgentMeta = {
    sessionId: input.sessionIdUsed,
    sessionFile: input.sessionFileUsed,
    provider: reportedModelRef.provider,
    model: reportedModelRef.model,
    contextTokens,
    ...(contextTokens !== undefined
      ? {
          contextTokensSource:
            attempt.contextTokens !== undefined
              ? (attempt.contextTokensSource ?? "resolved")
              : outerContextTokensSource,
        }
      : {}),
    agentHarnessId: attempt.agentHarnessId,
    providerRefusal: providerRefusal
      ? {
          ...providerRefusal,
          accessProgram: attempt.cyberAccessProgram,
          authProfileId: input.authProfileId,
        }
      : undefined,
    ...(attempt.runtimeModelSelection
      ? { runtimeModelSelection: attempt.runtimeModelSelection }
      : {}),
    credentialSource: attempt.modelAttempt?.credentialSource,
    usage: usageMeta.usage,
    lastCallUsage: usageMeta.lastCallUsage,
    promptCacheExpiresAt: attempt.promptCache?.expiresAt,
    promptTokens: usageMeta.promptTokens,
    ...(input.contextRecoveryState.lastContextBudgetStatus
      ? { contextBudgetStatus: input.contextRecoveryState.lastContextBudgetStatus }
      : {}),
    compactionCount:
      input.contextRecoveryState.autoCompactionCount > 0
        ? input.contextRecoveryState.autoCompactionCount
        : undefined,
    compactionTokensAfter: input.contextRecoveryState.lastCompactionTokensAfter,
    // Absent attempt engagement (plugin harness routes) intentionally reads as
    // false so config-enabled-but-unengaged code mode is visible to consumers.
    codeModeEngaged: attempt.codeModeEngaged === true,
    ...(runAssistantTurns > 0 ? { assistantTurns: runAssistantTurns } : {}),
    ...(input.usageAccumulator.bridgeCalls
      ? { bridgeCalls: { ...input.usageAccumulator.bridgeCalls } }
      : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
  };
  const attemptFinalText = answerAssistant
    ? undefined
    : attempt.assistantTexts.findLast(
        (text) => sanitizeAssistantVisibleStreamText(text).trim().length > 0,
      );
  const finalAssistantRawText = terminalAssistantCanOwnFinalText
    ? (resolveFinalAssistantRawText(answerAssistant) ?? attemptFinalText)
    : undefined;
  const preparedTerminalReply =
    attempt.preparedTerminalReply ??
    prepareAgentRunTerminalReply({ rawText: finalAssistantRawText });
  if (
    !attempt.preparedTerminalReply &&
    preparedTerminalReply.terminalReply.disposition !== "silent"
  ) {
    const rawText = preparedTerminalReply.text;
    preparedTerminalReply.text = answerAssistant
      ? extractAssistantVisibleText(answerAssistant, (_text, final) => (final ? rawText : ""))
      : sanitizeAssistantVisibleStreamText(rawText);
  }
  if (attempt.keptAnswer) {
    preparedTerminalReply.terminalReply.activityRecap =
      prepareTerminalAssistantReply(terminalAssistant).terminalReply.activityRecap;
  }
  const finalAssistantVisibleText = parseReplyDirectives(preparedTerminalReply.text).text;
  if (preparedTerminalReply.terminalReply.disposition === "visible") {
    preparedTerminalReply.terminalReply = {
      ...preparedTerminalReply.terminalReply,
      ...sanitizeAgentRunTerminalReply(finalAssistantVisibleText),
    };
  }
  // Diagnostics record only the model's own latest message. The latest
  // current-attempt message outranks the last completed one so a later partial
  // answer is not hidden; a message that ended in a tool call has no final text.
  // Harnesses that expose no message keep finalAssistantRawText.
  const latestModelMessage = attempt.currentAttemptAssistant ?? terminalAssistant;
  const finalAssistantMessageRawText = latestModelMessage
    ? (resolveFinalMessageRawText(latestModelMessage) ?? "")
    : undefined;
  const publicMessageRawText = latestModelMessage
    ? prepareTerminalAssistantReply(latestModelMessage).terminalReply.publicRawText?.answer
    : undefined;
  if (publicMessageRawText !== undefined) {
    preparedTerminalReply.terminalReply.publicRawText = {
      ...preparedTerminalReply.terminalReply.publicRawText,
      message: publicMessageRawText,
    };
  }
  const terminalTurnId = (attempt as { terminalTurnId?: string }).terminalTurnId;
  Object.assign(agentMeta, {
    terminalReceipt: {
      runId: runParams.runId,
      sessionId: input.sessionIdUsed,
      turnId: terminalTurnId?.trim() || runParams.runId,
      requested: requestedModelRef,
      effective: effectiveModelRef,
      successfulToolNames: resolveSuccessfulToolNames(attempt),
      assistantTranscriptIdempotencyKey: attempt.assistantTranscriptIdempotencyKey,
      sourceReplyDelivered: replyDeliveryState === "delivered" ? true : undefined,
      rerouted: isProviderModelRerouted(requestedModelRef, effectiveModelRef, runParams.config),
    } satisfies Omit<AgentRunTerminalReceipt, "terminalDisposition">,
  });
  const cleanYield = attempt.yieldDetected && input.terminalState.outcome.status === "ok";
  // Yield cleanup can abort the tool-call assistant before message_end. The
  // canonical successful pause owns that outcome, not the cleanup error text
  // or an earlier completed cycle. Keep this attempt's streamed text below.
  const payloadAssistant = cleanYield
    ? undefined
    : attempt.yieldDetected
      ? attempt.lastAssistant
      : input.currentAttemptCompletedAssistant;
  const payloads = buildEmbeddedRunPayloads({
    rateLimitRetriesExhausted: input.rateLimitRetriesExhausted,
    ...attempt,
    cleanYield,
    agentTerminal: isEmbeddedRunTerminalInterrupted(input.terminalState.outcome)
      ? undefined
      : attempt.agentTerminal,
    preparedTerminalReply,
    assistantMessageIndex: attempt.lastAssistantTextMessageIndex,
    lastAssistant: payloadAssistant,
    currentAssistant: attempt.yieldDetected ? null : (payloadAssistant ?? null),
    // A clean yield is a handoff, not a terminal tool failure. Keep the error
    // on the attempt for diagnostics without turning the pause into a warning.
    lastToolError: cleanYield ? undefined : attempt.lastToolError,
    config: runParams.config,
    isCronTrigger: runParams.trigger === "cron",
    sessionKey: runParams.sessionKey ?? runParams.sessionId,
    provider: input.activeErrorContext.provider,
    providerOwner: input.providerOwner,
    model: input.activeErrorContext.model,
    authMode: input.authProfileId
      ? input.authProfileStore.profiles?.[input.authProfileId]?.type
      : undefined,
    verboseLevel: runParams.verboseLevel,
    reasoningLevel: runParams.reasoningLevel,
    thinkingLevel: runParams.thinkLevel,
    toolResultFormat: input.resolvedToolResultFormat,
    didDeliverSourceReplyViaMessageTool: sourceReplyDeliveryState === "delivered",
    sourceReplyDeliveryState,
    sourceReplyDeliveryMode: runParams.sourceReplyDeliveryMode,
    agentId: runParams.agentId,
    runId: runParams.runId,
    // Owned timeout failures retain produced output; explicit cancellation still suppresses it.
    runAborted:
      isEmbeddedRunTerminalInterrupted(input.terminalState.outcome) &&
      !(timedOutDuringPrompt && timeoutFinal),
    runStopReason: input.terminalState.outcome.stopReason,
    deferAssistantTimeoutError:
      timedOutDuringPrompt && (!hasMessagingToolDeliveryEvidence(attempt) || timeoutFinal),
  }).map((payload) => applyPreparedReplyMedia(payload, attempt.preparedReplyMedia ?? []));
  // A tool warning does not report the later provider failure that ended the turn.
  if (
    promptError &&
    !isEmbeddedRunTerminalInterrupted(input.terminalState.outcome) &&
    payloads.some((payload) => getReplyPayloadMetadata(payload)?.toolErrorWarning)
  ) {
    const message = formatErrorMessage(promptError);
    const failure = resolveReplyFailoverFacts(promptError, message, runParams.config);
    const copy =
      failure.requestFailureText ??
      (failure.reason === "rate_limit" || failure.reason === "overloaded"
        ? renderRateLimitOrOverloadedCopy({ reason: failure.reason, raw: message })
        : (failure.providerRequestError?.userMessage ??
          renderAssistantRequestFailureCopy(failure)));
    if (copy) {
      const failurePayload = {
        text: sanitizeUserFacingText(copy, { errorContext: true }),
        isError: true,
      };
      setReplyPayloadMetadata(failurePayload, { terminalProviderError: true });
      if (runParams.sourceReplyDeliveryMode === "message_tool_only") {
        markReplyPayloadForSourceSuppressionDelivery(failurePayload);
      }
      payloads.unshift(failurePayload);
    }
  }
  // Keep the local transcript fact before aggregate delivery also includes message tools.
  if (input.sourceReplyDeliveryState === "missing" && input.replyDeliveryState === "delivered") {
    for (const payload of payloads) {
      const metadata = getReplyPayloadMetadata(payload);
      if (
        !payload.isError &&
        !payload.isReasoning &&
        !metadata?.hostNotice &&
        !metadata?.sourceReplyTranscriptMirror &&
        (metadata?.assistantTranscriptOwned === true ||
          metadata?.assistantMessageIndex !== undefined)
      ) {
        setReplyPayloadMetadata(payload, { localTranscriptDeliveryConfirmed: true });
      }
    }
  }
  const mergeToolMedia = input.mergeToolMedia ?? mergeAttemptToolMediaPayloads;
  // Pending source custody also holds terminal media; committed mirrors and earlier inputs stay.
  const payloadsWithToolMedia =
    sourceReplyDeliveryState === "pending"
      ? payloads
      : mergeToolMedia(
          {
            payloads,
            toolMediaUrls: attempt.toolMediaUrls,
            // Preserve harness provenance through terminal delivery. Without it,
            // message-tool-only routes silently drop native runtime artifacts.
            hostOwnedToolMediaUrls: attempt.hostOwnedToolMediaUrls,
            inspectedImageUrls: attempt.inspectedImageUrls,
            toolAutoDeliveryMediaUrls: getCoreTtsAttemptResultMediaUrls(
              attempt,
              attempt.toolMediaUrls,
              runParams.admittedRunContext?.operationalRunInstance,
            ),
            toolAudioAsVoice: attempt.toolAudioAsVoice,
            toolTrustedLocalMedia: attempt.toolTrustedLocalMedia,
            sourceReplyDeliveryMode: runParams.sourceReplyDeliveryMode,
          },
          runParams.admittedRunContext?.operationalRunInstance,
        );
  // Compaction can outlive an already completed current answer. Keep that final
  // through the same scoped recovery path as a late prompt timeout.
  const canRecoverCompletedAnswer =
    timedOutDuringPrompt ||
    (timedOutDuringCompaction && isEmbeddedRunTerminalTimeout(input.terminalState.outcome));
  const recoveredFinalAssistantTextAfterPromptTimeout =
    sourceReplyDeliveryState === "missing" &&
    canRecoverCompletedAnswer &&
    !timeoutFinal &&
    ["completed", "end_turn", "stop"].includes(finalAssistantStopReason)
      ? (finalAssistantVisibleText ?? finalAssistantRawText)?.trim()
      : undefined;
  const payloadAlreadyContainsRecoveredFinalAssistant =
    recoveredFinalAssistantTextAfterPromptTimeout
      ? (payloadsWithToolMedia ?? []).some(
          (payload) =>
            payload?.isError !== true &&
            payload?.isReasoning !== true &&
            typeof payload.text === "string" &&
            payload.text.trim() === recoveredFinalAssistantTextAfterPromptTimeout,
        )
      : false;
  const recoveredFinalAssistantPayloadsAfterPromptTimeout =
    recoveredFinalAssistantTextAfterPromptTimeout && !payloadAlreadyContainsRecoveredFinalAssistant
      ? replacePartialAssistantPayload({
          payloads: payloadsWithToolMedia,
          assistantTexts: attempt.assistantTexts,
          recoveredText: recoveredFinalAssistantTextAfterPromptTimeout,
        })
      : undefined;
  const hasSuccessfulFinalAssistantAfterPromptTimeout =
    canRecoverCompletedAnswer &&
    Boolean(
      payloadAlreadyContainsRecoveredFinalAssistant ||
      recoveredFinalAssistantPayloadsAfterPromptTimeout?.length,
    );
  const hasPartialAssistantTextAfterPromptTimeout =
    timedOutDuringPrompt &&
    (attempt.assistantTexts ?? []).some((text) => text.trim().length > 0) &&
    !attempt.clientToolCalls &&
    !attempt.yieldDetected &&
    !attempt.didSendViaMessagingTool &&
    !attempt.didSendDeterministicApprovalPrompt &&
    !attempt.lastToolError &&
    (attempt.toolMetas?.length ?? 0) === 0;
  const payloadsForVisibleCompletion = filterAgentRunTerminalPayloadsForPresentation({
    payloads: recoveredFinalAssistantPayloadsAfterPromptTimeout ?? payloadsWithToolMedia,
  });
  const attemptToolSummary = buildTraceToolSummary(attempt);
  // Cron execution denials must not look like successful silent completions.
  let failureSignal: EmbeddedRunFailureSignal | undefined;
  const lastToolError = attempt.lastToolError;
  if (runParams.trigger === "cron" && lastToolError && isExecLikeToolName(lastToolError.toolName)) {
    const code = normalizeOptionalString(lastToolError.errorCode);
    if (code === "SYSTEM_RUN_DENIED" || code === "INVALID_REQUEST") {
      const message = normalizeOptionalString(lastToolError.error) ?? code;
      failureSignal = {
        kind: "execution_denied",
        source: "tool",
        toolName: lastToolError.toolName,
        code,
        message,
        fatalForCron: true,
      };
    }
  }
  const terminalToolFailure = resolveEmbeddedRunTerminalToolFailure({
    trigger: runParams.trigger,
    codeModeEngaged: attempt.codeModeEngaged,
    lastToolError: attempt.lastToolError,
    toolsAllow: runParams.toolsAllow,
  });
  return {
    agentMeta,
    replyDeliveryState,
    sourceReplyDeliveryState,
    reportedModelRef,
    preparedTerminalReply,
    finalAssistantVisibleText,
    finalAssistantRawText,
    finalAssistantMessageRawText,
    payloads,
    payloadsWithToolMedia,
    payloadsForVisibleCompletion,
    timedOutDuringPrompt,
    recoveredFinalAssistantPayloadsAfterPromptTimeout,
    hasSuccessfulFinalAssistantAfterPromptTimeout,
    hasPartialAssistantTextAfterPromptTimeout,
    attemptToolSummary,
    runToolSummary: buildRunToolSummary(input.usageAccumulator, attemptToolSummary),
    failureSignal,
    terminalToolFailure,
  };
}

function replacePartialAssistantPayload(input: {
  payloads: EmbeddedAgentRunResult["payloads"];
  assistantTexts?: string[];
  recoveredText: string;
}): NonNullable<EmbeddedAgentRunResult["payloads"]> {
  const payloads = input.payloads ? [...input.payloads] : [];
  const assistantTextSignatures = new Set(
    (input.assistantTexts ?? []).map((text) => text.trim()).filter((text) => text.length > 0),
  );
  // The attempt can contain completed assistant blocks before its partial tail.
  // Recover the latest matching payload or we can overwrite already-delivered text.
  const partialPayloadIndex = payloads.findLastIndex(
    (payload) =>
      payload.isError !== true &&
      payload.isReasoning !== true &&
      typeof payload.text === "string" &&
      assistantTextSignatures.has(payload.text.trim()),
  );
  const partialPayload = payloads[partialPayloadIndex];
  if (!partialPayload) {
    return [...payloads, { text: input.recoveredText }];
  }
  // Replacement text has not passed the local transcript observation.
  payloads[partialPayloadIndex] = setReplyPayloadMetadata(
    copyReplyPayloadMetadata(partialPayload, {
      ...partialPayload,
      text: input.recoveredText,
    }),
    { localTranscriptDeliveryConfirmed: undefined },
  );
  return payloads;
}
