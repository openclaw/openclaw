import { isDeepStrictEqual } from "node:util";
import { asFiniteNumber as toFiniteCostNumber } from "@openclaw/normalization-core/number-coercion";
import {
  asOptionalObjectRecord,
  asOptionalRecord,
} from "@openclaw/normalization-core/record-coerce";
import {
  isReasoningOnlyLengthAssistantTurn,
  isStreamErrorFallbackContent,
  resolveFailedAssistantReplay,
} from "../../../packages/ai/src/replay-turn-classification.js";
import { readOpenAIResponsesItemRecoveryAnchor } from "../../../packages/ai/src/transports/openai-responses-item-recovery.js";
import { stripInternalMetadataForDisplay } from "../../auto-reply/reply/display-text-sanitize.js";
import { isOwnedTranscriptPayload } from "../../config/sessions/transcript-json.js";
import { hasPersistedMedia } from "../../sessions/user-turn-media.js";
import { isSilentAssistantTranscriptMessage } from "../../shared/chat-message-content.js";
import { freezeJsonSnapshot } from "../../shared/immutable-data.js";
import {
  isOpenClawAutomationResultMessage,
  isExcludedFromModelReplay,
} from "../../shared/transcript-only-openclaw-assistant.js";
import { stripStaleAssistantUsageBeforeLatestCompaction } from "../compaction-usage.js";
import type { sanitizeSessionMessagesImages } from "../embedded-agent-helpers/images.js";
import {
  dropStaleOpenAIReasoning,
  normalizeOpenAIResponsesToolCallIds,
} from "../embedded-agent-helpers/openai.js";
import type { AgentMessage } from "../runtime/index.js";
import {
  sanitizeToolCallInputs,
  sanitizeToolUseResultPairingForModel,
  stripToolResultDetails,
} from "../session-transcript-repair.js";
import {
  extractToolCallsFromAssistant,
  extractToolResultId,
  sanitizeToolCallIdsForCloudCodeAssist,
} from "../tool-call-id.js";
import { createCompletedToolCallPredicate } from "../tool-call-shared.js";
import {
  hasNonzeroUsage,
  makeZeroUsageSnapshot,
  normalizeUsage,
  type AssistantUsageSnapshot,
  type UsageLike,
} from "../usage.js";
import { isZeroUsageEmptyStopAssistantTurn } from "./empty-assistant-turn.js";
import type { GenericReplayHistoryParams } from "./replay-history.types.js";
import { dropStaleThinking } from "./thinking-replay.js";
import type {
  dropReasoningFromHistory,
  dropThinkingBlocks,
  shouldPreserveLatestAssistantThinking,
  stripInvalidThinkingSignatures,
} from "./thinking.js";

const MANAGED_DISPLAY_BLOCK_TYPES = new Set([
  "attachment",
  "attachment_error",
  "audio",
  "image",
  "video",
]);
type AssistantReplayMessage = Extract<AgentMessage, { role: "assistant" }>;
const normalizedReplayMessages = new WeakMap<AgentMessage, AgentMessage | null>();

function sanitizeUserReplayContent(
  message: Extract<AgentMessage, { role: "user" }>,
): AgentMessage | null {
  const replayContent = message.content;
  if (typeof replayContent === "string") {
    return replayContent.trim() || hasPersistedMedia(message) ? message : null;
  }
  if (!Array.isArray(replayContent)) {
    return message;
  }

  let touched = false;
  const sanitizedContent = replayContent.filter((block) => {
    const record = asOptionalObjectRecord(block);
    const keep =
      record?.type !== "text" || typeof record.text !== "string" || Boolean(record.text.trim());
    touched ||= !keep;
    return keep;
  });
  if (sanitizedContent.length === 0) {
    return hasPersistedMedia(message) ? { ...message, content: "" } : null;
  }
  return touched ? { ...message, content: sanitizedContent } : message;
}

function normalizeAssistantReplayBlockContent(
  message: AssistantReplayMessage,
  replayContent: AssistantReplayMessage["content"],
): AssistantReplayMessage | null {
  let touched = false;
  const sanitizedContent: AssistantReplayMessage["content"] = [];
  for (const block of replayContent) {
    const record = asOptionalRecord(block);
    const type = record?.type;
    if (typeof type === "string" && MANAGED_DISPLAY_BLOCK_TYPES.has(type)) {
      touched = true;
      continue;
    }
    const text = record?.text;
    if (typeof text !== "string") {
      sanitizedContent.push(block);
      continue;
    }
    const strippedText = stripInternalMetadataForDisplay(text);
    const trimmed = strippedText.trim();
    if (strippedText === text) {
      sanitizedContent.push(block);
      continue;
    }
    touched = true;
    if (trimmed) {
      const sanitizedBlock = { ...block, text: strippedText };
      sanitizedContent.push(sanitizedBlock);
    }
  }
  const spoken = message.openclawDelivery?.tts?.text;
  if (
    spoken?.trim() &&
    !sanitizedContent.some((block) => {
      const record = asOptionalRecord(block);
      return (
        record?.type === "toolCall" ||
        (record?.type === "text" && typeof record.text === "string" && record.text.trim())
      );
    })
  ) {
    sanitizedContent.push({ type: "text", text: spoken });
    touched = true;
  }
  if (!touched) {
    return message;
  }
  if (sanitizedContent.length === 0) {
    return null;
  }
  return { ...message, content: sanitizedContent };
}

function isBareDeliveryMirrorCandidate(next: AssistantReplayMessage): boolean {
  return (
    !isOpenClawAutomationResultMessage(next) &&
    next.usage != null &&
    typeof next.usage === "object" &&
    !hasNonzeroUsage(normalizeUsage(next.usage)) &&
    next.stopReason === "stop" &&
    extractToolCallsFromAssistant(next).length === 0
  );
}

function normalizeAssistantReplayMessage(
  message: AssistantReplayMessage,
): AssistantReplayMessage | null {
  if (isExcludedFromModelReplay(message)) {
    return null;
  }
  if (
    isStreamErrorFallbackContent(message.content) &&
    (message.stopReason === "error" ||
      message.stopReason === "aborted" ||
      isZeroUsageEmptyStopAssistantTurn({ ...message, content: [] }))
  ) {
    return null;
  }
  const replayContent = message.content;
  if (asOptionalRecord(message)?.display !== false && isSilentAssistantTranscriptMessage(message)) {
    return null;
  }
  if (typeof replayContent === "string") {
    const strippedText = stripInternalMetadataForDisplay(replayContent);
    const trimmed = strippedText.trim();
    return !trimmed ? null : { ...message, content: [{ type: "text", text: strippedText }] };
  }
  const blockContent = Array.isArray(replayContent)
    ? replayContent
    : replayContent != null && typeof replayContent === "object"
      ? [replayContent]
      : [];
  const assistantMessage =
    blockContent === replayContent ? message : { ...message, content: blockContent };
  const normalized = normalizeAssistantReplayBlockContent(assistantMessage, blockContent);
  if (!normalized || isReasoningOnlyLengthAssistantTurn(normalized)) {
    return null;
  }
  return normalized;
}

function normalizeReplayMessage(message: AgentMessage): AgentMessage | null {
  if (message?.role !== "user" && message?.role !== "assistant") {
    return message;
  }
  let normalized = normalizedReplayMessages.get(message);
  if (normalized === undefined) {
    normalized =
      message.role === "user"
        ? sanitizeUserReplayContent(message)
        : normalizeAssistantReplayMessage(message);
    if (isOwnedTranscriptPayload(message)) {
      normalizedReplayMessages.set(
        message,
        normalized === message ? message : freezeJsonSnapshot(normalized),
      );
    }
  }
  return normalized;
}

export function normalizeAssistantReplayContent(messages: AgentMessage[]): AgentMessage[] {
  let completed: ReturnType<typeof createCompletedToolCallPredicate> | undefined;
  let touched = false;
  const out: AgentMessage[] = [];
  for (const message of messages) {
    if (message?.role !== "user" && message?.role !== "assistant") {
      out.push(message);
      continue;
    }
    let normalized = normalizeReplayMessage(message);
    const previous = out.at(-1);
    if (
      normalized?.role === "assistant" &&
      !("content" in message && typeof message.content === "string") &&
      previous?.role === "assistant" &&
      isBareDeliveryMirrorCandidate(normalized) &&
      extractToolCallsFromAssistant(previous).length === 0 &&
      Array.isArray(previous.content) &&
      previous.content.length > 0 &&
      Array.isArray(normalized.content) &&
      normalized.content.length > 0 &&
      isDeepStrictEqual(previous.content, normalized.content)
    ) {
      normalized = null;
    }
    if (
      normalized?.role === "assistant" &&
      (normalized.stopReason === "error" || normalized.stopReason === "aborted") &&
      normalized.content.some((block) => block.type === "toolCall")
    ) {
      const isCompleted = (completed ??= createCompletedToolCallPredicate(messages));
      normalized = normalized.content.some(
        (block) => block.type === "toolCall" && isCompleted(block),
      )
        ? {
            ...normalized,
            content: normalized.content.filter(
              (block) => block.type !== "text" && (block.type !== "toolCall" || isCompleted(block)),
            ),
            stopReason: "toolUse",
          }
        : null;
    }
    if (
      !normalized &&
      message.role === "assistant" &&
      readOpenAIResponsesItemRecoveryAnchor(message.providerReplay) !== undefined
    ) {
      normalized = { ...message, content: [] };
    }
    if (normalized) {
      out.push(normalized);
    }
    touched ||= normalized !== message;
  }
  return !touched && Array.isArray(messages) ? messages : out;
}

/**
 * Which recorded assistant rows replay counts as answers: rows it keeps, and silent replies it
 * drops only for being silent. A failed attempt counts as transport replay classifies it, and
 * with tool calls only for calls whose results exist.
 */
export function createReplayAnswerPredicate(
  messages: readonly AgentMessage[],
): (message: AgentMessage) => boolean {
  let completed: ReturnType<typeof createCompletedToolCallPredicate> | undefined;
  return (message) => {
    if (message.role !== "assistant") {
      return false;
    }
    const failed = message.stopReason === "error" || message.stopReason === "aborted";
    if (failed && resolveFailedAssistantReplay(message, { pairingAware: true }) === "drop") {
      return false;
    }
    const normalized = normalizeReplayMessage(message);
    if (!normalized || normalized.role !== "assistant") {
      return (
        (!failed &&
          asOptionalRecord(message)?.display !== false &&
          isSilentAssistantTranscriptMessage(message)) ||
        readOpenAIResponsesItemRecoveryAnchor(message.providerReplay) !== undefined
      );
    }
    const calls = normalized.content.filter((block) => block.type === "toolCall");
    return (
      !failed ||
      !calls.length ||
      calls.some((block) => (completed ??= createCompletedToolCallPredicate(messages))(block))
    );
  };
}

function normalizeAssistantUsageSnapshot(usage: UsageLike | null | undefined) {
  const normalized = normalizeUsage(usage);
  if (!normalized) {
    return makeZeroUsageSnapshot();
  }
  const input = normalized.input ?? 0;
  const output = normalized.output ?? 0;
  const cacheRead = normalized.cacheRead ?? 0;
  const cacheWrite = normalized.cacheWrite ?? 0;
  const totalTokens = normalized.total ?? input + output + cacheRead + cacheWrite;
  const cost = normalizeAssistantUsageCost(usage);
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    ...(normalized.contextUsage ? { contextUsage: { ...normalized.contextUsage } } : {}),
    totalTokens,
    ...(cost ? { cost } : {}),
  };
}

function normalizeAssistantUsageCost(usage: unknown): AssistantUsageSnapshot["cost"] | undefined {
  const cost = asOptionalObjectRecord(asOptionalObjectRecord(usage)?.cost);
  if (!cost) {
    return undefined;
  }
  const values = ["input", "output", "cacheRead", "cacheWrite", "total"].map((field) =>
    toFiniteCostNumber(cost[field]),
  );
  if (values.every((value) => value === undefined)) {
    return undefined;
  }
  const [
    input = 0,
    output = 0,
    cacheRead = 0,
    cacheWrite = 0,
    total = input + output + cacheRead + cacheWrite,
  ] = values;
  const totalOrigin = cost.totalOrigin === "provider-billed" ? cost.totalOrigin : undefined;
  return { input, output, cacheRead, cacheWrite, total, ...(totalOrigin ? { totalOrigin } : {}) };
}

function ensureAssistantUsageSnapshots(messages: AgentMessage[]): AgentMessage[] {
  let touched = false;
  const out = [...messages];
  for (let i = 0; i < out.length; i += 1) {
    const message = out[i];
    if (!message || message.role !== "assistant") {
      continue;
    }
    const normalizedUsage = normalizeAssistantUsageSnapshot(message.usage);
    const usage = asOptionalObjectRecord(message.usage);
    const usageCost = asOptionalObjectRecord(usage?.cost);
    const rawContextUsage = asOptionalObjectRecord(usage?.contextUsage);
    const normalizedContextUsage = normalizedUsage.contextUsage;
    const contextUsageMatches =
      normalizedContextUsage === undefined
        ? usage?.contextUsage === undefined
        : rawContextUsage?.state === normalizedContextUsage.state &&
          (normalizedContextUsage.state === "unavailable" ||
            (rawContextUsage.promptTokens === normalizedContextUsage.promptTokens &&
              rawContextUsage.totalTokens === normalizedContextUsage.totalTokens));
    const normalizedCost = normalizedUsage.cost;
    if (
      usage &&
      (["input", "output", "cacheRead", "cacheWrite", "totalTokens"] as const).every(
        (field) => usage[field] === normalizedUsage[field],
      ) &&
      contextUsageMatches &&
      (normalizedCost
        ? usageCost &&
          (["input", "output", "cacheRead", "cacheWrite", "total"] as const).every(
            (field) => usageCost[field] === normalizedCost[field],
          )
        : usage.cost === undefined)
    ) {
      continue;
    }
    out[i] = {
      ...message,
      usage: normalizedUsage,
    };
    touched = true;
  }

  return touched ? out : messages;
}

function formatOpenAIResponsesReplayInvariantError(params: {
  reason: "dangling_tool_call" | "orphan_tool_result";
  toolCallId?: string;
  messageIndex: number;
}): Error {
  const toolCallId = params.toolCallId ? ` toolCallId=${params.toolCallId}` : "";
  return new Error(
    `invalid_replay_transcript: OpenAI Responses replay contains ${params.reason}${toolCallId} at message index ${params.messageIndex}`,
  );
}

function assertOpenAIResponsesToolUseResultInvariant(messages: AgentMessage[]): AgentMessage[] {
  const pending = new Map<string, number>();
  const assertNoPendingCalls = () => {
    const dangling = pending.entries().next().value;
    if (dangling) {
      throw formatOpenAIResponsesReplayInvariantError({
        reason: "dangling_tool_call",
        toolCallId: dangling[0],
        messageIndex: dangling[1],
      });
    }
  };

  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i]!;
    const role = message?.role;

    if (role !== "toolResult") {
      assertNoPendingCalls();
    }

    if (typeof message !== "object" || message === null) {
      continue;
    }

    if (role === "toolResult") {
      const toolCallId = extractToolResultId(message);
      if (!toolCallId || !pending.delete(toolCallId)) {
        throw formatOpenAIResponsesReplayInvariantError({
          reason: "orphan_tool_result",
          ...(toolCallId ? { toolCallId } : {}),
          messageIndex: i,
        });
      }
      continue;
    }

    if (role !== "assistant") {
      continue;
    }

    for (const call of extractToolCallsFromAssistant(message)) {
      pending.set(call.id, i);
    }
  }

  assertNoPendingCalls();
  return messages;
}

export type ReplayHistorySanitizers = {
  sanitizeSessionMessagesImages: typeof sanitizeSessionMessagesImages;
  shouldPreserveLatestAssistantThinking: typeof shouldPreserveLatestAssistantThinking;
  stripInvalidThinkingSignatures: typeof stripInvalidThinkingSignatures;
  dropReasoningFromHistory: typeof dropReasoningFromHistory;
  dropThinkingBlocks: typeof dropThinkingBlocks;
};

export async function sanitizeGenericReplayHistory(
  params: GenericReplayHistoryParams,
  sanitizers: ReplayHistorySanitizers,
): Promise<AgentMessage[]> {
  const { policy } = params;
  let messages = await sanitizers.sanitizeSessionMessagesImages(
    normalizeAssistantReplayContent(params.messages),
    "session:history",
    {
      sanitizeMode: policy.sanitizeMode,
      sanitizeToolCallIds: false,
      toolCallIdMode: policy.toolCallIdMode,
      duplicateToolCallIdStyle: policy.duplicateToolCallIdStyle,
      preserveNativeAnthropicToolUseIds: policy.preserveNativeAnthropicToolUseIds,
      preserveSignatures: policy.preserveSignatures,
      sanitizeThoughtSignatures: policy.sanitizeThoughtSignatures,
      ...params.imageLimits,
    },
  );
  const preserveLatest =
    params.preserveLatestAssistantThinking ??
    sanitizers.shouldPreserveLatestAssistantThinking(messages);
  messages = dropStaleThinking(messages, {
    preserveSigned: policy.preserveSignedThinkingBeforeCompaction,
  });
  if (params.signedThinkingProvider || policy.preserveSignatures) {
    messages = sanitizers.stripInvalidThinkingSignatures(messages, {
      preserveLatestAssistant: preserveLatest,
    });
  }
  if (policy.dropReasoningFromHistory) {
    messages = sanitizers.dropReasoningFromHistory(messages);
  }
  if (policy.dropThinkingBlocks) {
    messages = sanitizers.dropThinkingBlocks(messages);
  }
  messages = sanitizeToolCallInputs(messages, {
    allowedToolNames: params.allowedToolNames,
    allowProviderOwnedThinkingReplay: params.allowProviderOwnedThinkingReplay,
  });
  if (policy.repairToolUseResultPairing) {
    messages = sanitizeToolUseResultPairingForModel(messages, params.isOpenAIResponsesApi);
  }
  if (params.isOpenAIResponsesApi) {
    messages = normalizeOpenAIResponsesToolCallIds(
      dropStaleOpenAIReasoning(messages, params.latestModelSwitchTimestamp ?? undefined),
    );
  } else if (policy.sanitizeToolCallIds && policy.toolCallIdMode) {
    messages = sanitizeToolCallIdsForCloudCodeAssist(messages, policy.toolCallIdMode, {
      preserveNativeAnthropicToolUseIds: policy.preserveNativeAnthropicToolUseIds,
      duplicateToolCallIdStyle: policy.duplicateToolCallIdStyle,
      preserveReplaySafeThinkingToolCallIds: params.allowProviderOwnedThinkingReplay,
      allowedToolNames: params.allowedToolNames,
    });
  }
  return ensureAssistantUsageSnapshots(
    stripStaleAssistantUsageBeforeLatestCompaction(stripToolResultDetails(messages)),
  );
}

export function sanitizeReplayHistoryAfterProviderHooks(
  messages: AgentMessage[],
  params: Pick<GenericReplayHistoryParams, "isOpenAIResponsesApi" | "policy">,
): AgentMessage[] {
  if (!params.isOpenAIResponsesApi) {
    return messages;
  }
  return assertOpenAIResponsesToolUseResultInvariant(
    params.policy.repairToolUseResultPairing
      ? sanitizeToolUseResultPairingForModel(messages, true)
      : messages,
  );
}
