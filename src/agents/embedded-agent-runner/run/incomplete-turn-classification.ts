import { isOpenAIResponsesApi } from "@openclaw/ai/internal/openai-responses-payload-policy";
import { asPositiveFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { getReplyPayloadMetadata } from "../../../auto-reply/reply-payload.js";
import { parseReplyDirectives } from "../../../auto-reply/reply/reply-directives.js";
import type { AssistantHistoryMessage } from "../../../llm/types.js";
import { resolveRawAssistantAnswerText } from "../../../shared/assistant-answer-text.js";
import { readAssistantTextBlocksForPhase } from "../../../shared/chat-message-content.js";
import { prepareAgentRunTerminalReply } from "../../agent-run-terminal-reply.js";
import type { CompletedAssistantAnswer } from "../../embedded-agent-subscribe.handlers.types.js";
import {
  extractAssistantVisibleText,
  extractEmbeddedAssistantText,
  sanitizeAssistantVisibleStreamText,
} from "../../embedded-agent-utils.js";
import {
  isStrictAgenticSupportedProviderModel,
  stripProviderPrefix,
} from "../../execution-contract.js";
import type { AgentMessage } from "../../runtime/index.js";
import { assessLastAssistantMessage } from "../thinking.js";
import type { EmbeddedAgentRunResult } from "../types.js";
import { resolveCurrentAttemptAssistant } from "./attempt-terminal-evidence.js";
import type { EmbeddedRunAttemptResult } from "./types.js";

export type IncompleteTurnAttempt = Pick<
  EmbeddedRunAttemptResult,
  | "assistantTexts"
  | "inputAlreadyDelivered"
  | "preparedTerminalReply"
  | "textToolCallAttempt"
  | "textToolCallName"
  | "clientToolCalls"
  | "currentAttemptAssistant"
  | "currentAttemptCompletedAssistant"
  | "yieldDetected"
  | "didSendDeterministicApprovalPrompt"
  | "toolMediaUrls"
  | "toolAudioAsVoice"
  | "toolTrustedLocalMedia"
  | "hasToolMediaBlockReply"
  | "sourceReplyDelivered"
  | "sourceReplyDeliveryState"
  | "didDeliverSourceReplyViaMessageTool"
  | "messagingToolSourceReplyPayloads"
  | "didSendViaMessagingTool"
  | "messagingToolSentTexts"
  | "messagingToolSentMediaUrls"
  | "messagingToolSentTargets"
  | "lastToolError"
  | "itemLifecycle"
  | "messagesSnapshot"
  | "replayMetadata"
  | "currentAttemptReplayMetadata"
  | "settledTurnFinalizationContext"
  | "terminal"
  | "toolMetas"
> &
  Partial<Pick<EmbeddedRunAttemptResult, "acceptedSessionSpawns">> & {
    answerSegments?: readonly { textEnd?: number }[];
    keptAnswer?: CompletedAssistantAnswer;
  };

function readAssistantSnapshotText(message: AgentMessage): string {
  return message.role === "assistant"
    ? parseReplyDirectives(extractEmbeddedAssistantText(message)).text.trim()
    : "";
}

export function hasComposedVisibleAnswerAfterSettledTools(params: {
  assistantTexts: readonly string[];
  answerSegments?: readonly { textEnd?: number }[];
  messagesSnapshot: EmbeddedRunAttemptResult["messagesSnapshot"];
}): boolean {
  const currentAssistantTexts = params.assistantTexts.slice(
    params.answerSegments?.at(-1)?.textEnd ?? 0,
  );
  // Prior turns cannot explain this attempt's visible subscription text.
  const latestUserIndex = params.messagesSnapshot.findLastIndex(
    (message) => message.role === "user",
  );
  const currentMessages = params.messagesSnapshot.slice(latestUserIndex + 1);
  const hasMediaOutput = (text: string): boolean => {
    const parsed = parseReplyDirectives(text);
    return Boolean(parsed.mediaUrls?.length || parsed.audioAsVoice);
  };
  if (
    currentAssistantTexts.some(hasMediaOutput) ||
    currentMessages.some(
      (message) =>
        message.role === "assistant" && hasMediaOutput(resolveRawAssistantAnswerText(message)),
    )
  ) {
    return true;
  }
  const lastToolResultIndex = currentMessages.findLastIndex(
    (message) => message.role === "toolResult",
  );
  if (lastToolResultIndex < 0) {
    return currentAssistantTexts.some((text) => parseReplyDirectives(text).text.trim().length > 0);
  }
  const commentaryTexts = new Set(
    currentMessages.slice(0, lastToolResultIndex).map(readAssistantSnapshotText),
  );
  for (const message of currentMessages.slice(lastToolResultIndex + 1)) {
    if (message.role !== "assistant") {
      continue;
    }
    const commentary: ReadonlySet<unknown> = new Set(
      readAssistantTextBlocksForPhase(message, "commentary"),
    );
    const answer =
      commentary.size === 0
        ? message
        : { ...message, content: message.content.filter((block) => !commentary.has(block)) };
    if (readAssistantSnapshotText(answer)) {
      return true;
    }
    if (commentary.size > 0) {
      commentaryTexts.add(readAssistantSnapshotText(message));
    }
  }
  return currentAssistantTexts.some((text) => {
    const trimmed = parseReplyDirectives(text).text.trim();
    return trimmed.length > 0 && !commentaryTexts.has(trimmed);
  });
}

/** Excludes pre-tool progress, displayed reasoning and generated failures; structured delivery remains evidence. */
export function countSettledTurnDeliveryPayloads(params: {
  payloads: EmbeddedAgentRunResult["payloads"];
  attempt: IncompleteTurnAttempt;
}): number {
  const currentAssistantTexts = params.attempt.assistantTexts.slice(
    params.attempt.answerSegments?.at(-1)?.textEnd ?? 0,
  );
  // A completed answer the subscriber kept for a later silent stop is this turn's answer, even
  // though it precedes the tool results that settled after it.
  const hasComposedVisibleAnswer =
    params.attempt.keptAnswer !== undefined ||
    hasComposedVisibleAnswerAfterSettledTools(params.attempt);
  const canFinalizeProviderError =
    params.attempt.settledTurnFinalizationContext && !hasComposedVisibleAnswer;
  return (params.payloads ?? []).filter((payload) => {
    const metadata = getReplyPayloadMetadata(payload);
    if (metadata?.precedingInputAnswer === true) {
      return false;
    }
    const syntheticFallback =
      payload.isError === true &&
      Object.keys(payload).every((key) => key === "text" || key === "isError") &&
      ((!hasComposedVisibleAnswer && metadata?.toolErrorWarning) ||
        (canFinalizeProviderError && metadata?.terminalProviderError));
    if (syntheticFallback) {
      return false;
    }
    // Transcript row references do not establish a final answer or delivery.
    const hasDeliveryMetadata =
      metadata &&
      Object.keys(metadata).some(
        (key) =>
          key !== "assistantMessageIndex" &&
          key !== "assistantTranscriptOwned" &&
          key !== "assistantTranscriptIdempotencyKey",
      );
    if (hasComposedVisibleAnswer || hasDeliveryMetadata) {
      return true;
    }
    const text = typeof payload.text === "string" ? payload.text.trim() : "";
    const hasNonTextDelivery = Object.entries(payload).some(
      ([key, value]) =>
        key !== "text" && key !== "isReasoning" && value !== undefined && value !== false,
    );
    return (
      hasNonTextDelivery ||
      (payload.isReasoning !== true &&
        (!text || !currentAssistantTexts.some((candidate) => candidate.trim() === text)))
    );
  }).length;
}

export function hasPositiveOutputTokenUsage(message: AssistantHistoryMessage | null): boolean {
  return asPositiveFiniteNumber(message?.usage?.output) !== undefined;
}

export function isIncompleteTerminalAssistantTurn(params: {
  hasAssistantVisibleText: boolean;
  hasTerminalOutput?: boolean;
  lastAssistant?: { stopReason?: string } | null;
}): boolean {
  const stopReason = params.lastAssistant?.stopReason;
  // Tool-use expects a post-tool continuation, so partial visible text completes
  // nothing. Length is different: the output budget ended, no continuation is
  // pending, and any visible text the model did emit is the answer so far. Only
  // a length stop with nothing to show is an incomplete turn.
  return (
    stopReason === "toolUse" ||
    (stopReason === "length" && !params.hasTerminalOutput && !params.hasAssistantVisibleText)
  );
}

const GEMINI_INCOMPLETE_TURN_PROVIDER_IDS = new Set([
  "google",
  "google-vertex",
  "google-antigravity",
  "google-gemini-cli",
]);
const GEMINI_INCOMPLETE_TURN_MODEL_ID_PATTERN = /^gemini(?:[.-]|$)/;
// Ollama native `/api/chat` can finish with only thinking/internal blocks when constrained.
// Match the API too: a custom provider id on it (llmman) behaves the same.
const OLLAMA_INCOMPLETE_TURN_PROVIDER_ID_PATTERN = /^ollama(?:-|$)/;

export function isOllamaIncompleteTurnProvider(params: {
  provider?: string;
  modelApi?: string;
}): boolean {
  return (
    normalizeLowercaseStringOrEmpty(params.modelApi ?? "") === "ollama" ||
    OLLAMA_INCOMPLETE_TURN_PROVIDER_ID_PATTERN.test(
      normalizeLowercaseStringOrEmpty(params.provider ?? ""),
    )
  );
}
// Model APIs eligible for the non-visible turn retry guard.  OpenAI Responses
// family can produce reasoning-only turns where usage.output > 0 but no visible
// text is emitted; without the guard these pass through as successful.
const RETRY_GUARD_MODEL_APIS = new Set([
  "openai-completions",
  "anthropic-messages",
  "bedrock-converse-stream",
]);
export function joinAssistantTexts(assistantTexts?: readonly string[]): string {
  return (assistantTexts ?? []).join("\n\n");
}

export function shouldApplyNonVisibleTurnRetryGuard(params: {
  provider?: string;
  modelId?: string;
  modelApi?: string;
  executionContract?: string;
}): boolean {
  // These guards use provider output structure, never user or assistant prose.
  return (
    params.executionContract === "strict-agentic" ||
    isStrictAgenticSupportedProviderModel(params) ||
    (GEMINI_INCOMPLETE_TURN_PROVIDER_IDS.has(
      normalizeLowercaseStringOrEmpty(params.provider ?? ""),
    ) &&
      GEMINI_INCOMPLETE_TURN_MODEL_ID_PATTERN.test(stripProviderPrefix(params.modelId ?? ""))) ||
    RETRY_GUARD_MODEL_APIS.has(normalizeLowercaseStringOrEmpty(params.modelApi ?? "")) ||
    isOpenAIResponsesApi(normalizeLowercaseStringOrEmpty(params.modelApi ?? "")) ||
    isOllamaIncompleteTurnProvider(params)
  );
}

export function classifyAssistantTurn(params: {
  payloadCount: number;
  attempt: Pick<
    IncompleteTurnAttempt,
    | "assistantTexts"
    | "preparedTerminalReply"
    | "textToolCallAttempt"
    | "currentAttemptAssistant"
    | "currentAttemptCompletedAssistant"
  >;
}) {
  const assistant = resolveCurrentAttemptAssistant(params.attempt);
  const rawAnswerText = assistant
    ? resolveRawAssistantAnswerText(assistant)
    : joinAssistantTexts(params.attempt.assistantTexts);
  const prepared =
    params.attempt.preparedTerminalReply ??
    prepareAgentRunTerminalReply({ rawText: rawAnswerText });
  const renderedText = params.attempt.preparedTerminalReply
    ? prepared.text
    : assistant
      ? extractAssistantVisibleText(assistant, (_text, final) => (final ? prepared.text : ""))
      : sanitizeAssistantVisibleStreamText(prepared.text);
  const directives = parseReplyDirectives(renderedText);
  const visibleText = directives.text.trim();
  const reasoningOnly = Boolean(
    assistant && assessLastAssistantMessage(assistant) === "incomplete-text",
  );
  const nonVisibleEligibleForSilentReply =
    !params.attempt.textToolCallAttempt &&
    params.payloadCount === 0 &&
    visibleText.length === 0 &&
    assistant?.stopReason !== "error" &&
    assistant?.stopReason !== "aborted" &&
    !isIncompleteTerminalAssistantTurn({
      hasAssistantVisibleText: false,
      lastAssistant: assistant,
    });
  return {
    assistant,
    visibleText,
    hasMedia: Boolean(directives.mediaUrls?.length || directives.audioAsVoice),
    silent:
      !params.attempt.textToolCallAttempt &&
      prepared.terminalReply.disposition === "silent" &&
      assistant?.stopReason === "stop" &&
      !assistant.content.some((block) => block.type === "toolCall"),
    reasoningOnly,
    emptyResponse: nonVisibleEligibleForSilentReply && !reasoningOnly,
    nonVisibleEligibleForSilentReply,
  };
}
