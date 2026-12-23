import { restorePausedSearchReplay } from "@openclaw/ai/internal/anthropic";
import { isOpenAIResponsesApi } from "@openclaw/ai/transports";
import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import { hasNonEmptyString } from "@openclaw/normalization-core/string-coerce";
import { normalizeUniqueTrimmedStringList } from "@openclaw/normalization-core/string-normalization";
import { classifyToolUseResultPairing } from "../../../../packages/agent-core/src/harness/session/tool-result-pairing.js";
import { normalizeOpenAIResponsesToolCallIds } from "../../embedded-agent-helpers/openai.js";
import {
  mergeConsecutiveUserMessages,
  shouldAllowProviderOwnedThinkingReplay,
  shouldMergeConsecutiveTurns,
  validateAnthropicTurns,
  validateGeminiTurns,
} from "../../embedded-agent-helpers/turns.js";
import type { AgentMessage, StreamFn } from "../../runtime/index.js";
import {
  collectFollowingToolResults,
  sanitizeToolUseResultPairing,
  sanitizeToolUseResultPairingForModel,
} from "../../session-transcript-repair.js";
import { isThinkingLikeBlock } from "../../thinking-block.js";
import {
  extractToolCallsFromAssistant,
  hasToolCallInput,
  sanitizeToolCallIdsForCloudCodeAssist,
  type ToolCallIdMode,
} from "../../tool-call-id.js";
import {
  createCompletedToolCallPredicate,
  normalizeStoredFetchCalls,
} from "../../tool-call-shared.js";
import type { TranscriptPolicy } from "../../transcript-policy.types.js";
import { isRunnerToolCallBlock, type RunnerToolCallBlock } from "./attempt-tool-call-block-type.js";
import { resolveToolCallName } from "./attempt-tool-call-name-resolution.js";

const REPLAY_TOOL_CALL_NAME_MAX_CHARS = 64;

function isReplaySafeThinkingTurn(
  content: unknown[],
  allowedToolNames: Set<string> | undefined,
  isCompleted: (block: RunnerToolCallBlock) => boolean,
): boolean {
  const seenToolCallIds = new Set<string>();
  for (const block of content) {
    if (!isRunnerToolCallBlock(block)) {
      continue;
    }
    const toolCallId = typeof block.id === "string" ? block.id.trim() : "";
    if (!toolCallId || seenToolCallIds.has(toolCallId)) {
      return false;
    }
    seenToolCallIds.add(toolCallId);
    const resolvedName = resolveReplayToolCallName(
      block,
      toolCallId,
      isCompleted(block) ? undefined : allowedToolNames,
    );
    if (!resolvedName || block.name !== resolvedName) {
      return false;
    }
  }
  return true;
}

function resolveReplayToolCallName(
  block: RunnerToolCallBlock,
  rawId: unknown,
  allowedToolNames?: Set<string>,
): string | null {
  if (!hasToolCallInput(block) || !hasNonEmptyString(rawId)) {
    return null;
  }
  const rawName = typeof block.name === "string" ? block.name : "";
  if (rawName.length > REPLAY_TOOL_CALL_NAME_MAX_CHARS * 2) {
    return null;
  }
  const trimmed = resolveToolCallName(rawName, allowedToolNames, rawId, true)?.trim();
  if (!trimmed || trimmed.length > REPLAY_TOOL_CALL_NAME_MAX_CHARS || /\s/.test(trimmed)) {
    return null;
  }
  return trimmed;
}

function sanitizeReplayToolCallInputs(
  messages: AgentMessage[],
  allowedToolNames?: Set<string>,
  allowProviderOwnedThinkingReplay?: boolean,
) {
  let out: AgentMessage[] | undefined;
  let droppedAssistantMessages = 0;
  const preservedThinkingToolCallIds = new Set<string>();
  const priorToolCallIds = allowProviderOwnedThinkingReplay ? new Set<string>() : undefined;
  let pairing: ReturnType<typeof classifyToolUseResultPairing> | undefined;
  let completed: ReturnType<typeof createCompletedToolCallPredicate> | undefined;
  const isCompleted = (block: RunnerToolCallBlock) =>
    Boolean(
      allowedToolNames?.size &&
      typeof block.name === "string" &&
      !allowedToolNames.has(block.name.trim()) &&
      (completed ??= createCompletedToolCallPredicate(
        messages,
        (pairing ??= classifyToolUseResultPairing(messages)),
      ))(block),
    );

  for (const [index, original] of messages.entries()) {
    const message = normalizeStoredFetchCalls(original);
    if (message !== original) {
      out ??= messages.slice(0, index);
    }
    if (!message) {
      out ??= messages.slice(0, index);
      continue;
    }
    if (
      typeof message !== "object" ||
      message.role !== "assistant" ||
      !Array.isArray(message.content)
    ) {
      out?.push(message);
      continue;
    }
    if (allowProviderOwnedThinkingReplay && isSignedThinkingReplayAssistantSpan(message)) {
      const replaySafeToolCalls = extractToolCallsFromAssistant(message);
      const followingToolResults = collectFollowingToolResults(
        messages,
        index,
        undefined,
        assistantTurnHasReplayToolCall,
      );
      if (
        isReplaySafeThinkingTurn(message.content, allowedToolNames, isCompleted) &&
        replaySafeToolCalls.every(
          (toolCall) =>
            !preservedThinkingToolCallIds.has(toolCall.id) &&
            (!followingToolResults.displaced || !priorToolCallIds?.has(toolCall.id)) &&
            followingToolResults.ids.has(toolCall.id),
        )
      ) {
        for (const toolCall of replaySafeToolCalls) {
          preservedThinkingToolCallIds.add(toolCall.id);
          priorToolCallIds?.add(toolCall.id);
        }
        if (followingToolResults.displaced) {
          out ??= messages.slice(0, index);
        }
        out?.push(message);
      } else {
        out ??= messages.slice(0, index);
        droppedAssistantMessages += 1;
      }
      continue;
    }

    let nextContent: typeof message.content | undefined;

    for (let contentIndex = 0; contentIndex < message.content.length; contentIndex += 1) {
      const block = message.content[contentIndex]!;
      if (!isRunnerToolCallBlock(block)) {
        nextContent?.push(block);
        continue;
      }

      const resolvedName = resolveReplayToolCallName(
        block,
        block.id,
        isCompleted(block) ? undefined : allowedToolNames,
      );
      if (!resolvedName || block.name !== resolvedName) {
        nextContent ??= message.content.slice(0, contentIndex);
      }
      if (resolvedName) {
        nextContent?.push(block.name === resolvedName ? block : { ...block, name: resolvedName });
        if (typeof block.id === "string") {
          priorToolCallIds?.add(block.id);
        }
      }
    }

    if (nextContent) {
      out ??= messages.slice(0, index);
      if (!nextContent.length) {
        droppedAssistantMessages += 1;
        continue;
      }
    }
    out?.push(nextContent ? { ...message, content: nextContent } : message);
  }

  return {
    messages: out ?? messages,
    droppedAssistantMessages,
    pairing: out ? undefined : pairing,
  };
}

function isSignedThinkingReplayAssistantSpan(message: AgentMessage | undefined): boolean {
  return assistantTurnHasReplayToolCall(message) && message.content.some(isThinkingLikeBlock);
}

function sanitizeAnthropicReplayToolResults(
  messages: AgentMessage[],
  disallowEmbeddedUserToolResultsForSignedThinkingReplay: boolean,
): AgentMessage[] {
  let changed = false;
  const out: AgentMessage[] = [];

  for (const [index, message] of messages.entries()) {
    if (!message) {
      changed = true;
      continue;
    }
    if (typeof message !== "object" || message.role !== "user" || !Array.isArray(message.content)) {
      out.push(message);
      continue;
    }

    const previous = messages[index - 1];
    const shouldStripEmbeddedToolResults =
      disallowEmbeddedUserToolResultsForSignedThinkingReplay &&
      isSignedThinkingReplayAssistantSpan(previous);
    const validToolUseIds = new Set<string>();
    if (assistantTurnHasReplayToolCall(previous)) {
      for (const block of previous.content) {
        if (isRunnerToolCallBlock(block) && hasNonEmptyString(block.id)) {
          validToolUseIds.add(block.id.trim());
        }
      }
    }

    const nextContent = message.content.filter((block) => {
      const typedBlock = asOptionalObjectRecord(block);
      if (typedBlock?.type !== "toolResult" && typedBlock?.type !== "tool") {
        return true;
      }
      if (shouldStripEmbeddedToolResults) {
        return false;
      }
      const resultIds = normalizeUniqueTrimmedStringList([
        typedBlock.toolUseId,
        typedBlock.toolCallId,
        typedBlock.tool_use_id,
        typedBlock.tool_call_id,
      ]);
      return validToolUseIds.size > 0 && resultIds.some((id) => validToolUseIds.has(id));
    });

    if (nextContent.length === message.content.length) {
      out.push(message);
      continue;
    }

    changed = true;
    out.push({
      ...message,
      content:
        nextContent.length > 0 ? nextContent : [{ type: "text", text: "[tool results omitted]" }],
    });
  }

  return changed ? out : messages;
}

function assistantTurnHasReplayToolCall(
  message: AgentMessage | undefined,
): message is Extract<AgentMessage, { role: "assistant" }> {
  if (!message || typeof message !== "object" || message.role !== "assistant") {
    return false;
  }
  return Array.isArray(message.content) && message.content.some(isRunnerToolCallBlock);
}

function stripTrailingAssistantPrefillTurns(
  messages: AgentMessage[],
  model: Parameters<StreamFn>[0],
  options: Parameters<typeof restorePausedSearchReplay>[2],
  forwardedAuthProfileId?: string,
): AgentMessage[] {
  const tail = messages.at(-1);
  if (
    tail?.role === "assistant" &&
    restorePausedSearchReplay(tail, model, {
      sessionId: options?.sessionId,
      authProfileId: options?.authProfileId || forwardedAuthProfileId,
    })
  ) {
    return messages;
  }
  let end = messages.length;
  while (end > 0) {
    const message = messages[end - 1];
    if (
      !message ||
      typeof message !== "object" ||
      message.role !== "assistant" ||
      assistantTurnHasReplayToolCall(message)
    ) {
      break;
    }
    end -= 1;
  }
  return end === messages.length ? messages : messages.slice(0, end);
}

type ReplayToolCallIdSanitizerDecision = {
  sanitizeToolCallIds: boolean;
  toolCallIdMode?: ToolCallIdMode;
  isOpenAIResponsesApi: boolean;
};

export function shouldApplyReplayToolCallIdSanitizer(
  params: ReplayToolCallIdSanitizerDecision,
): params is ReplayToolCallIdSanitizerDecision & { toolCallIdMode: ToolCallIdMode } {
  return (
    params.sanitizeToolCallIds && Boolean(params.toolCallIdMode) && !params.isOpenAIResponsesApi
  );
}

export function sanitizeReplayToolCallIdsForStream(params: {
  messages: AgentMessage[];
  mode: ToolCallIdMode;
  allowedToolNames?: Set<string>;
  preserveNativeAnthropicToolUseIds?: boolean;
  duplicateToolCallIdStyle?: "openai";
  preserveReplaySafeThinkingToolCallIds?: boolean;
  repairToolUseResultPairing?: boolean;
}): AgentMessage[] {
  const paired = params.repairToolUseResultPairing
    ? sanitizeToolUseResultPairing(params.messages)
    : params.messages;
  return sanitizeToolCallIdsForCloudCodeAssist(paired, params.mode, {
    preserveNativeAnthropicToolUseIds: params.preserveNativeAnthropicToolUseIds,
    duplicateToolCallIdStyle: params.duplicateToolCallIdStyle,
    preserveReplaySafeThinkingToolCallIds: params.preserveReplaySafeThinkingToolCallIds,
    allowedToolNames: params.allowedToolNames,
  });
}

export function wrapStreamFnSanitizeMalformedToolCalls(
  baseFn: StreamFn,
  allowedToolNames?: Set<string>,
  transcriptPolicy?: Pick<
    TranscriptPolicy,
    "validateGeminiTurns" | "validateAnthropicTurns" | "preserveSignatures" | "dropThinkingBlocks"
  >,
  provider?: string | null,
  forwardedAuthProfileId?: string,
): StreamFn {
  return (model, context, options) => {
    const messages = context.messages;
    const modelApi = model.api;
    const allowProviderOwnedThinkingReplay = shouldAllowProviderOwnedThinkingReplay({
      modelApi,
      provider,
      policy: {
        validateAnthropicTurns: transcriptPolicy?.validateAnthropicTurns === true,
        preserveSignatures: transcriptPolicy?.preserveSignatures === true,
        dropThinkingBlocks: transcriptPolicy?.dropThinkingBlocks === true,
      },
    });
    const sanitized = sanitizeReplayToolCallInputs(
      messages,
      allowedToolNames,
      allowProviderOwnedThinkingReplay,
    );
    const responsesApi = isOpenAIResponsesApi(modelApi);
    const replayInputsChanged = sanitized.messages !== messages;
    let nextMessages = responsesApi
      ? sanitizeToolUseResultPairingForModel(sanitized.messages, true, sanitized.pairing)
      : replayInputsChanged
        ? sanitizeToolUseResultPairing(sanitized.messages)
        : sanitized.messages;
    let strippedTrailingAssistantPrefill = false;
    if (transcriptPolicy?.validateAnthropicTurns) {
      nextMessages = sanitizeAnthropicReplayToolResults(
        nextMessages,
        allowProviderOwnedThinkingReplay,
      );
    }
    if (transcriptPolicy?.validateAnthropicTurns || transcriptPolicy?.validateGeminiTurns) {
      const beforeStrip = nextMessages;
      nextMessages = stripTrailingAssistantPrefillTurns(
        nextMessages,
        model,
        options,
        forwardedAuthProfileId,
      );
      strippedTrailingAssistantPrefill ||= nextMessages !== beforeStrip;
    }
    if (
      nextMessages !== messages &&
      (sanitized.droppedAssistantMessages > 0 ||
        transcriptPolicy?.validateAnthropicTurns ||
        strippedTrailingAssistantPrefill)
    ) {
      if (transcriptPolicy?.validateGeminiTurns) {
        nextMessages = validateGeminiTurns(nextMessages);
      }
      if (transcriptPolicy?.validateAnthropicTurns) {
        nextMessages = validateAnthropicTurns(nextMessages, {
          mergeConsecutiveTurns: shouldMergeConsecutiveTurns(modelApi),
          mergeConsecutiveUserTurns: false,
        });
      }
    }
    if (transcriptPolicy?.validateAnthropicTurns && shouldMergeConsecutiveTurns(modelApi)) {
      nextMessages = mergeConsecutiveUserMessages(nextMessages, {
        preserveContextBoundaries: modelApi !== "bedrock-converse-stream",
      });
    }
    if (responsesApi) {
      nextMessages = normalizeOpenAIResponsesToolCallIds(nextMessages);
    }
    if (nextMessages === messages) {
      return baseFn(model, context, options);
    }
    return baseFn(model, { ...context, messages: nextMessages as typeof messages }, options);
  };
}
