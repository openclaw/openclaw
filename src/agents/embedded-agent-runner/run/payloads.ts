import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { TOOL_REPEAT_LIMIT_CODE } from "../../../../packages/agent-core/src/tool-repeat-guard.js";
import { stripContinuationSignal } from "../../../auto-reply/continuation/signal.js";
import type { SourceReplyDeliveryMode } from "../../../auto-reply/get-reply-options.types.js";
import { buildProviderLoginRecovery } from "../../../auto-reply/provider-login-recovery.js";
import {
  addReplyPayloadMediaFailures,
  copyReplyPayloadMetadata,
  getReplyPayloadMetadata,
  hasReplyPayloadSpeechContent,
  markReplyPayloadForSourceSuppressionDelivery,
  setReplyPayloadMetadata,
  type ReplyPayload,
} from "../../../auto-reply/reply-payload.js";
import { parseReplyDirectives } from "../../../auto-reply/reply/reply-directives.js";
import type { ReasoningLevel, ThinkLevel, VerboseLevel } from "../../../auto-reply/thinking.js";
import { applyAssistantDeliveryDirectives } from "../../../config/sessions/transcript-assistant-delivery.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { readAgentAssistantSource } from "../../../infra/agent-events.js";
import { hasReplyPayloadContent } from "../../../interactive/payload.js";
import type { AssistantHistoryMessage } from "../../../llm/types.js";
import {
  resolveRawAssistantAnswerParts,
  resolveRawAssistantAnswerText,
} from "../../../shared/assistant-answer-text.js";
import { readAssistantTextBlocksForPhase } from "../../../shared/chat-message-content.js";
import { resolveProviderFailure } from "../../../shared/provider-failure-notice.js";
import { stripProviderErrorDetails } from "../../../shared/provider-run-failure-presentation.js";
import { sanitizeAssistantVisibleText } from "../../../shared/text/assistant-visible-text.js";
import { trimTextPreservingCode } from "../../../shared/text/text-projection.js";
import { extractTtsDirectiveFacts } from "../../../tts/directive-facts.js";
import {
  prepareAgentRunTerminalReply,
  type PreparedAgentRunTerminalReply,
} from "../../agent-run-terminal-reply.js";
import { withAgentTerminalPayloadSnapshot } from "../../agent-terminal-snapshot.js";
import { classifyOAuthRefreshFailure } from "../../auth-profiles/oauth-refresh-failure.js";
import { resolveAssistantFailoverFacts } from "../../embedded-agent-helpers/assistant-message-failures.js";
import {
  formatAssistantErrorText,
  formatUserFacingAssistantError,
  SYNTHESIZED_TIMEOUT_ERROR_TEXT,
} from "../../embedded-agent-helpers/error-text.js";
import { normalizeTextForComparison } from "../../embedded-agent-helpers/messaging-dedupe.js";
import { sanitizeUserFacingText } from "../../embedded-agent-helpers/sanitize-user-facing-text.js";
import type {
  MessagingToolSend,
  MessagingToolSourceReplyPayload,
} from "../../embedded-agent-messaging.types.js";
import { withAssistantReplySource } from "../../embedded-agent-reply-source.js";
import type { EmbeddedAgentSubscribeState } from "../../embedded-agent-subscribe.handlers.types.js";
import type { ToolResultFormat } from "../../embedded-agent-subscribe.shared-types.js";
import { isToolAuthoredSourceReplyForAssistant } from "../../embedded-agent-tool-authored-source-reply.js";
import {
  extractAssistantThinking,
  extractAssistantVisibleText,
} from "../../embedded-agent-utils.js";
import { isTimeoutErrorMessage } from "../../failover/classify.js";
import { classifySpecificProviderAccessFailure } from "../../failover/provider-access-failure.js";
import type { PreparedProviderFailoverOwner } from "../../failover/provider-patterns.js";
import { renderRateLimitRetryExhaustion } from "../../failover/user-copy.js";
import type { ReplyDeliveryState } from "../../reply-completion.js";
import type { ToolErrorSummary } from "../../tool-error-summary.js";
import {
  hasCompletedMessagingToolDeliveryEvidence,
  hasVisibleCommittedMessagingToolDeliveryEvidence,
} from "../delivery-evidence.js";
import { buildSourceReplyPayloadState } from "./source-reply-payloads.js";
import { createToolFailureWarningPayload } from "./tool-error-warning.js";
import type { EmbeddedRunAttemptResult } from "./types.js";

function renderNativeAssistantReply(
  assistant: AssistantHistoryMessage,
  rawText: string,
  preparedText: string,
): string | undefined {
  if (!Array.isArray(assistant.content) || assistant.content.length < 2) {
    return undefined;
  }
  const finalBlocks = readAssistantTextBlocksForPhase(assistant, "final_answer");
  const sourceBlocks = finalBlocks.length
    ? finalBlocks
    : readAssistantTextBlocksForPhase(assistant);
  const prefixLength = rawText.endsWith(preparedText) ? rawText.length - preparedText.length : 0;
  if (
    sourceBlocks.map((block) => block.text).join("") !== rawText ||
    (prefixLength === 0 && !rawText.startsWith(preparedText))
  ) {
    return undefined;
  }
  const rendered = {
    ...assistant,
    content: assistant.content.map((block) => ({ ...block })),
  };
  if (rawText !== preparedText) {
    let remainingPrefix = prefixLength;
    let remainingLength = preparedText.length;
    for (const block of readAssistantTextBlocksForPhase(
      rendered,
      finalBlocks.length ? "final_answer" : undefined,
    )) {
      const removed = Math.min(remainingPrefix, block.text.length);
      remainingPrefix -= removed;
      block.text = block.text.slice(removed, removed + remainingLength);
      remainingLength -= block.text.length;
    }
  }
  applyAssistantDeliveryDirectives(rendered);
  return extractAssistantVisibleText(rendered);
}

export function buildEmbeddedRunPayloads(params: {
  assistantTexts: string[];
  cleanYield?: boolean;
  preparedTerminalReply?: PreparedAgentRunTerminalReply;
  answerSegments?: EmbeddedAgentSubscribeState["answerSegments"];
  keptAnswer?: EmbeddedAgentSubscribeState["keptAnswer"];
  assistantMessageIndex?: number;
  assistantTranscriptOwned?: boolean;
  assistantTranscriptIdempotencyKey?: string;
  lastAssistant: AssistantHistoryMessage | undefined;
  currentAssistant?: AssistantHistoryMessage | null;
  agentTerminal?: EmbeddedRunAttemptResult["agentTerminal"];
  lastToolError?: ToolErrorSummary;
  config?: OpenClawConfig;
  sandboxRuntime?: EmbeddedRunAttemptResult["sandboxRuntime"];
  isCronTrigger?: boolean;
  sessionKey: string;
  provider?: string;
  providerOwner?: PreparedProviderFailoverOwner;
  model?: string;
  authMode?: string;
  verboseLevel?: VerboseLevel;
  reasoningLevel?: ReasoningLevel;
  thinkingLevel?: ThinkLevel;
  toolResultFormat?: ToolResultFormat;
  didSendViaMessagingTool?: boolean;
  didDeliverSourceReplyViaMessageTool?: boolean;
  sourceReplyDeliveryState?: ReplyDeliveryState;
  messagingToolSentTargets?: MessagingToolSend[];
  messagingToolSourceReplyPayloads?: MessagingToolSourceReplyPayload[];
  sourceReplyDeliveryMode?: SourceReplyDeliveryMode;
  agentId?: string;
  runId?: string;
  runAborted?: boolean;
  runStopReason?: string;
  deferAssistantTimeoutError?: boolean;
  rateLimitRetriesExhausted?: number;
  didSendDeterministicApprovalPrompt?: boolean;
}): ReplyPayload[] {
  const sourceReplyPending = params.sourceReplyDeliveryState === "pending";
  const sourceReplyStateFor = (payloads: MessagingToolSourceReplyPayload[]) =>
    buildSourceReplyPayloadState({
      ...params,
      payloads,
      sentTargets: params.messagingToolSentTargets,
    });
  const sourceReplies = params.messagingToolSourceReplyPayloads ?? [];
  const ordinarySourceReplies = sourceReplyStateFor(
    sourceReplies.filter((payload) => !payload.toolAuthored),
  );
  const replyItems = ordinarySourceReplies.replyItems;
  let selectedProviderErrorPayload: ReplyPayload | undefined;
  const pendingAuthoredReplies = new Set(sourceReplies.filter((payload) => payload.toolAuthored));
  // Multi-hop continuation items keep their own whitespace; the final trim pass skips them.
  const whitespacePreservedReplyItems = new WeakSet<ReplyPayload>();
  const useMarkdown = params.toolResultFormat === "markdown";
  let suppressFailureArtifacts = false;
  let hasUserFacingReply = false;
  let hasIntentionalSilentFinal = false;
  const appendSegmentAnswer = ({
    assistantTexts,
    lastAssistant,
    currentAssistant,
    assistantMessageIndex: terminalMessageIndex,
    keptAnswer,
    sourceReplyDeliveryState,
    rateLimitRetriesExhausted,
  }: Pick<
    typeof params,
    | "assistantTexts"
    | "lastAssistant"
    | "currentAssistant"
    | "assistantMessageIndex"
    | "keptAnswer"
    | "sourceReplyDeliveryState"
    | "rateLimitRetriesExhausted"
  >) => {
    const completedSourceReplyViaMessageTool =
      sourceReplyDeliveryState !== undefined
        ? sourceReplyDeliveryState === "delivered"
        : ordinarySourceReplies.completedSourceReplyViaMessageTool;
    const deliveredSourceReplyViaMessageTool =
      sourceReplyDeliveryState !== undefined
        ? completedSourceReplyViaMessageTool
        : ordinarySourceReplies.deliveredSourceReplyViaMessageTool;
    const suppressAssistantArtifacts =
      params.didSendDeterministicApprovalPrompt === true ||
      (params.sourceReplyDeliveryMode === "message_tool_only" &&
        ordinarySourceReplies.hasSourceReplyPayload) ||
      (deliveredSourceReplyViaMessageTool &&
        (params.sourceReplyDeliveryMode === "message_tool_only" ||
          completedSourceReplyViaMessageTool));
    suppressFailureArtifacts =
      params.didSendDeterministicApprovalPrompt === true || completedSourceReplyViaMessageTool;
    hasIntentionalSilentFinal = false;
    hasUserFacingReply = completedSourceReplyViaMessageTool;
    const authoredReplies = [...pendingAuthoredReplies].filter((payload) =>
      isToolAuthoredSourceReplyForAssistant(payload, currentAssistant ?? lastAssistant),
    );
    if (authoredReplies.length > 0) {
      for (const payload of authoredReplies) {
        pendingAuthoredReplies.delete(payload);
      }
      replyItems.push(...sourceReplyStateFor(authoredReplies).replyItems);
      hasUserFacingReply = true;
      return;
    }
    if (sourceReplyDeliveryState === "pending") {
      return;
    }
    const assistantTextSources = assistantTexts
      .map((rawText) => ({
        rawText,
        text: sanitizeUserFacingText(sanitizeAssistantVisibleText(rawText), {
          errorContext: false,
        }),
      }))
      .filter(({ text }) => text.trim().length > 0);
    const nonEmptyAssistantTexts = assistantTextSources.map(({ text }) => text);
    const terminalAssistant =
      currentAssistant ?? (nonEmptyAssistantTexts.length === 1 ? undefined : lastAssistant);
    const assistantForPayload = keptAnswer?.assistant ?? terminalAssistant;
    const assistantMessageIndex = keptAnswer?.messageIndex ?? terminalMessageIndex;
    const storedDelivery = assistantForPayload?.openclawDelivery;
    const lastAssistantStopReason = assistantForPayload?.stopReason;
    const lastAssistantErrored = lastAssistantStopReason === "error";
    const lastAssistantAborted = lastAssistantStopReason === "aborted";
    const runAborted = params.runAborted === true || lastAssistantAborted;
    const lastAssistantNeedsErrorSurface = lastAssistantErrored || lastAssistantAborted;
    const rawErrorMessage = lastAssistantNeedsErrorSurface
      ? normalizeOptionalString(assistantForPayload?.errorMessage)
      : undefined;
    const repeatedToolError = assistantForPayload?.errorCode === TOOL_REPEAT_LIMIT_CODE;
    const oauthRefreshFailure =
      rawErrorMessage && !repeatedToolError ? classifyOAuthRefreshFailure(rawErrorMessage) : null;
    const providerLoginRecovery = buildProviderLoginRecovery({
      provider: oauthRefreshFailure?.provider ?? params.provider,
      oauthReason: oauthRefreshFailure?.reason,
    });
    const errorContext = {
      cfg: params.config,
      sessionKey: params.sessionKey,
      agentId: params.agentId,
      provider: params.provider,
      providerOwner: params.providerOwner,
      model: params.model,
      authMode: params.authMode,
      sandboxRuntime: params.sandboxRuntime,
    };
    let errorText: string | undefined;
    let providerAuthored = false;
    if (assistantForPayload && lastAssistantNeedsErrorSurface && !suppressFailureArtifacts) {
      if (!lastAssistantErrored && !rawErrorMessage) {
        errorText = formatAssistantErrorText(assistantForPayload, errorContext);
      } else if (providerLoginRecovery?.hint) {
        errorText = providerLoginRecovery.hint;
      } else {
        const formatted = formatUserFacingAssistantError(assistantForPayload, errorContext);
        providerAuthored = formatted.providerAuthored === true;
        errorText =
          repeatedToolError || providerAuthored
            ? formatted.text
            : (renderRateLimitRetryExhaustion(rateLimitRetriesExhausted) ?? formatted.text);
      }
    }
    const deferAssistantTimeoutError =
      params.deferAssistantTimeoutError === true &&
      rawErrorMessage !== undefined &&
      isTimeoutErrorMessage(rawErrorMessage) &&
      stripProviderErrorDetails(errorText ?? "") === SYNTHESIZED_TIMEOUT_ERROR_TEXT;
    if (errorText && !deferAssistantTimeoutError) {
      const failureFacts = resolveAssistantFailoverFacts(assistantForPayload, errorContext);
      const selectedError =
        !runAborted && lastAssistantErrored && assistantForPayload === params.currentAssistant;
      const isAuth = failureFacts?.reason === "auth" || failureFacts?.reason === "auth_permanent";
      const failure =
        selectedError &&
        assistantForPayload &&
        failureFacts &&
        !(isAuth && params.authMode === "api-key") &&
        !classifySpecificProviderAccessFailure({
          message: rawErrorMessage,
          body: assistantForPayload.errorBody,
          code: assistantForPayload.errorCode,
          errorType: assistantForPayload.errorType,
          status: failureFacts.status,
        })
          ? resolveProviderFailure({
              provider: params.provider ?? assistantForPayload.provider,
              model: params.model ?? assistantForPayload.model,
              failoverReason: failureFacts.reason,
              rateLimitResetAt: failureFacts.rateLimitResetAt,
            })
          : undefined;
      const errorPayload = {
        text: errorText,
        isError: true,
        ...(failure ? { failure } : {}),
        ...(providerLoginRecovery ? { presentation: providerLoginRecovery.presentation } : {}),
      };
      if (selectedError) {
        selectedProviderErrorPayload = errorPayload;
      }
      replyItems.push(
        setReplyPayloadMetadata(errorPayload, {
          terminalProviderError: true,
          ...(providerAuthored && failure?.failoverReason === "rate_limit"
            ? { providerNoticeSentence: errorText }
            : {}),
          ...(assistantForPayload &&
          (rawErrorMessage ||
            assistantForPayload.errorCode ||
            assistantForPayload.errorType ||
            assistantForPayload.errorBody)
            ? {
                providerFailure: {
                  reason: failureFacts?.reason ?? null,
                  rawError: rawErrorMessage,
                  code: assistantForPayload.errorCode,
                  ...(typeof assistantForPayload.retryAfterMs === "number" &&
                  Number.isFinite(assistantForPayload.retryAfterMs) &&
                  assistantForPayload.retryAfterMs > 0
                    ? { rateLimitResetAt: Date.now() + assistantForPayload.retryAfterMs }
                    : {}),
                  rateLimitRetriesExhausted,
                },
              }
            : {}),
        }),
      );
    }
    const reasoningText =
      suppressAssistantArtifacts || runAborted || lastAssistantNeedsErrorSurface
        ? ""
        : terminalAssistant && params.reasoningLevel === "on" && params.thinkingLevel !== "off"
          ? extractAssistantThinking(terminalAssistant)
          : "";
    if (reasoningText) {
      replyItems.push({ text: reasoningText, isReasoning: true });
    }
    hasUserFacingReply ||= Boolean(errorText);
    if (!suppressAssistantArtifacts && !runAborted && !lastAssistantNeedsErrorSurface) {
      const fallbackAnswerText = assistantForPayload
        ? extractAssistantVisibleText(assistantForPayload)
        : "";
      const fallbackRawAnswerText = resolveRawAssistantAnswerText(assistantForPayload);
      // Raw items are verbatim since #170534, so per-item continuation hops keep their bytes.
      const fallbackRawAnswerParts = resolveRawAssistantAnswerParts(assistantForPayload);
      const rawAnswerDirectiveState = fallbackRawAnswerText
        ? parseReplyDirectives(fallbackRawAnswerText)
        : null;
      const rawAnswerHasMedia =
        (rawAnswerDirectiveState?.mediaUrls?.length ?? 0) > 0 ||
        rawAnswerDirectiveState?.audioAsVoice;
      const rawAnswerHasContinuation = fallbackRawAnswerParts.some(
        (part) => stripContinuationSignal(part).signal !== null,
      );
      const rawAnswerHasEarlierContinuation = fallbackRawAnswerParts
        .slice(0, -1)
        .some((part) => stripContinuationSignal(part).signal !== null);
      const normalizedAssistantTexts =
        rawAnswerHasMedia &&
        nonEmptyAssistantTexts.length > 0 &&
        !assistantTexts.some((text) => {
          const parsed = parseReplyDirectives(text);
          return (parsed.mediaUrls?.length ?? 0) > 0 || parsed.audioAsVoice;
        })
          ? normalizeTextForComparison(nonEmptyAssistantTexts.join("\n\n"))
          : "";
      const shouldPreferRawAnswerText =
        rawAnswerHasContinuation ||
        (rawAnswerHasMedia &&
          (!nonEmptyAssistantTexts.length ||
            (normalizedAssistantTexts.length > 0 &&
              normalizedAssistantTexts ===
                normalizeTextForComparison(rawAnswerDirectiveState?.text ?? ""))));
      // Continuation markers likewise must reach the post-run extractor.
      const fallbackAnswerSourceText =
        shouldPreferRawAnswerText && fallbackRawAnswerText
          ? fallbackRawAnswerText
          : fallbackAnswerText;
      const fallbackAnswerDirectiveState =
        fallbackAnswerSourceText === fallbackRawAnswerText
          ? rawAnswerDirectiveState
          : fallbackAnswerSourceText
            ? parseReplyDirectives(fallbackAnswerSourceText)
            : null;
      const shouldUseCanonicalFinalAnswer = Boolean(
        (fallbackAnswerDirectiveState &&
          (normalizeTextForComparison(fallbackAnswerDirectiveState.text) ||
            fallbackAnswerDirectiveState.mediaUrls?.length)) ||
        storedDelivery?.tts?.text?.trim(),
      );
      // An earlier continuation signal means the raw answer holds several
      // hops; emit each as its own item instead of one joined blob.
      const preserveCanonicalItemWhitespace =
        rawAnswerHasEarlierContinuation && shouldPreferRawAnswerText;
      const rawAnswerHopParts = preserveCanonicalItemWhitespace
        ? fallbackRawAnswerParts.filter((part) => part.trim().length > 0)
        : [];
      const answerDirectives =
        shouldUseCanonicalFinalAnswer || shouldPreferRawAnswerText
          ? rawAnswerHopParts.length > 1
            ? rawAnswerHopParts.map((part) => parseReplyDirectives(part))
            : [fallbackAnswerDirectiveState ?? parseReplyDirectives(fallbackAnswerSourceText)]
          : !assistantForPayload && nonEmptyAssistantTexts.length > 0
            ? nonEmptyAssistantTexts.map((text) => parseReplyDirectives(text))
            : fallbackAnswerDirectiveState
              ? [fallbackAnswerDirectiveState]
              : [];
      for (const [answerIndex, directives] of answerDirectives.entries()) {
        const { mediaUrls, mediaFailures } = directives;
        const existingPrepared =
          assistantForPayload &&
          assistantForPayload ===
            (params.keptAnswer?.assistant ?? params.currentAssistant ?? params.lastAssistant)
            ? params.preparedTerminalReply
            : undefined;
        const prepared =
          existingPrepared ??
          prepareAgentRunTerminalReply({
            rawText:
              fallbackRawAnswerText ||
              assistantTextSources[answerIndex]?.rawText ||
              directives.text,
          });
        const nativeReply = assistantForPayload
          ? renderNativeAssistantReply(assistantForPayload, fallbackRawAnswerText, prepared.text)
          : undefined;
        const renderedText =
          nativeReply ??
          (existingPrepared
            ? prepared.text
            : assistantForPayload
              ? extractAssistantVisibleText(assistantForPayload, (_text, final) =>
                  final ? prepared.text : "",
                )
              : sanitizeUserFacingText(sanitizeAssistantVisibleText(prepared.text), {
                  errorContext: false,
                }));
        const ttsFacts = shouldUseCanonicalFinalAnswer ? storedDelivery?.tts : undefined;
        // Continuation markers must reach the post-run extractor, and the visible
        // projection strips them, so a continuation answer keeps each raw hop's text.
        const cleanedText = rawAnswerHasContinuation
          ? directives.text
          : parseReplyDirectives(
              ttsFacts ? extractTtsDirectiveFacts(renderedText).cleanedText : renderedText,
            ).text;
        hasIntentionalSilentFinal = prepared.terminalReply.disposition === "silent";
        const delivery = shouldUseCanonicalFinalAnswer
          ? {
              audioAsVoice: storedDelivery?.audioAsVoice,
              replyToCurrent: storedDelivery?.replyToCurrent,
              replyToId: storedDelivery?.replyToId,
              replyToTag: Boolean(storedDelivery?.replyToCurrent || storedDelivery?.replyToId),
            }
          : directives;
        if (
          !cleanedText &&
          (!mediaUrls || mediaUrls.length === 0) &&
          !delivery.audioAsVoice &&
          !ttsFacts
        ) {
          continue;
        }
        const waitingCommentary =
          params.cleanYield &&
          !assistantForPayload &&
          !mediaUrls?.length &&
          !mediaFailures?.length &&
          !delivery.audioAsVoice;
        const replyPayload = withAssistantReplySource(
          {
            text: cleanedText,
            ...(waitingCommentary ? { isCommentary: true } : {}),
            ...(mediaUrls?.[0] ? { mediaUrl: mediaUrls[0] } : {}),
            ...(mediaUrls?.length ? { mediaUrls } : {}),
            ...(delivery.audioAsVoice ? { audioAsVoice: true } : {}),
            ...(delivery.replyToId ? { replyToId: delivery.replyToId } : {}),
            ...(delivery.replyToTag !== undefined ? { replyToTag: delivery.replyToTag } : {}),
            ...(delivery.replyToCurrent !== undefined
              ? { replyToCurrent: delivery.replyToCurrent }
              : {}),
          },
          storedDelivery?.sourceMessageId,
        );
        if (preserveCanonicalItemWhitespace) {
          whitespacePreservedReplyItems.add(replyPayload);
        }
        addReplyPayloadMediaFailures(replyPayload, mediaFailures);
        const assistantTranscriptSource =
          mediaUrls?.length || mediaFailures?.length
            ? readAgentAssistantSource(assistantForPayload)
            : undefined;
        setReplyPayloadMetadata(replyPayload, {
          ...(assistantMessageIndex !== undefined ? { assistantMessageIndex } : {}),
          ...(assistantTranscriptSource ? { assistantTranscriptSource } : {}),
        });
        replyItems.push(
          ttsFacts ? setReplyPayloadMetadata(replyPayload, { tts: ttsFacts }) : replyPayload,
        );
        hasUserFacingReply = true;
      }
    }
  };
  let textStart = 0;
  for (const segment of params.answerSegments ?? []) {
    if (segment.replyRetained) {
      textStart = segment.textEnd;
      continue;
    }
    const replyStart = replyItems.length;
    appendSegmentAnswer({
      assistantTexts: params.assistantTexts.slice(textStart, segment.textEnd),
      lastAssistant: segment.lastAssistant,
      currentAssistant: segment.lastAssistant,
      assistantMessageIndex: segment.messageEnd,
      keptAnswer: segment.keptAnswer,
      sourceReplyDeliveryState: segment.sourceReplyDeliveryState,
    });
    for (const reply of replyItems.slice(replyStart)) {
      setReplyPayloadMetadata(reply, { precedingInputAnswer: true });
    }
    textStart = segment.textEnd;
  }
  appendSegmentAnswer({ ...params, assistantTexts: params.assistantTexts.slice(textStart) });
  replyItems.push(...sourceReplyStateFor([...pendingAuthoredReplies]).replyItems);
  const respectIntentionalSilence =
    hasIntentionalSilentFinal &&
    (!params.isCronTrigger ||
      (hasVisibleCommittedMessagingToolDeliveryEvidence(params) &&
        hasCompletedMessagingToolDeliveryEvidence(params))) &&
    !params.runAborted;
  if (params.lastToolError && !respectIntentionalSilence && !sourceReplyPending) {
    const warning = createToolFailureWarningPayload({
      lastToolError: params.lastToolError,
      hasUserFacingReply,
      runId: params.runId,
      runStopReason: params.runStopReason,
      verboseLevel: params.verboseLevel,
      useMarkdown,
    });
    if (warning?.text) {
      const normalizedWarning = normalizeTextForComparison(warning.text);
      const duplicateWarning = normalizedWarning
        ? replyItems.some(
            (item) => item.text && normalizeTextForComparison(item.text) === normalizedWarning,
          )
        : false;
      if (!duplicateWarning) {
        replyItems.push(warning);
      }
    }
  }
  const hasAudioAsVoiceTag = replyItems.some((item) => item.audioAsVoice);
  return replyItems
    .map((item) => {
      const assistantMessageIndex =
        getReplyPayloadMetadata(item)?.assistantMessageIndex ?? params.assistantMessageIndex;
      const payload: ReplyPayload = copyReplyPayloadMetadata(item, {
        ...item,
        text: whitespacePreservedReplyItems.has(item)
          ? (item.text ?? "").trim().length > 0
            ? item.text
            : undefined
          : trimTextPreservingCode(item.text ?? "") || undefined,
      });
      if (
        item.isError === true &&
        params.sourceReplyDeliveryMode === "message_tool_only" &&
        !suppressFailureArtifacts
      ) {
        markReplyPayloadForSourceSuppressionDelivery(payload);
      }
      if (
        !item.isError &&
        !item.isReasoning &&
        (assistantMessageIndex !== undefined || params.assistantTranscriptOwned === true)
      ) {
        setReplyPayloadMetadata(payload, {
          ...(assistantMessageIndex !== undefined ? { assistantMessageIndex } : {}),
          ...(item.mediaUrls?.length ? { assistantTranscriptMediaUrls: [...item.mediaUrls] } : {}),
          ...(params.assistantTranscriptOwned === true ? { assistantTranscriptOwned: true } : {}),
          ...(params.assistantTranscriptIdempotencyKey
            ? {
                assistantTranscriptIdempotencyKey: params.assistantTranscriptIdempotencyKey,
              }
            : {}),
        });
      }
      if (hasAudioAsVoiceTag && item.mediaUrls?.length) {
        payload.audioAsVoice = true;
      }
      return item === selectedProviderErrorPayload
        ? withAgentTerminalPayloadSnapshot(payload, params.agentTerminal)
        : payload;
    })
    .filter((payload) => hasReplyPayloadContent(payload) || hasReplyPayloadSpeechContent(payload));
}
