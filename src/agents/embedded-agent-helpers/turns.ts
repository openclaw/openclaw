import { projectLegacyRuntimeContextMessage } from "@openclaw/ai/internal/shared";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { hasRuntimeContextMarker } from "../../llm/types.js";
import { readSessionForkSource } from "../../sessions/input-provenance.js";
import type { PersistedUserTurnMessage } from "../../sessions/user-turn-input.types.js";
import { projectRecordedModelPrompt } from "../../sessions/user-turn-transcript.message.js";
import { isStoppedPartialMessage } from "../../shared/transcript-only-openclaw-assistant.js";
import type { AgentMessage } from "../runtime/index.js";
import { isThinkingLikeBlock } from "../thinking-block.js";
import { extractToolCallsFromAssistant, extractToolResultId } from "../tool-call-id.js";
import type { TranscriptPolicy } from "../transcript-policy.types.js";
import { isAnthropicApi } from "./anthropic-api.js";

const SIGNED_THINKING_PROVIDERS = new Set(["anthropic", "amazon-bedrock", "anthropic-vertex"]);

export function providerRequiresSignedThinking(provider?: string | null): boolean {
  return SIGNED_THINKING_PROVIDERS.has(normalizeProviderId(provider ?? ""));
}

export function shouldAllowProviderOwnedThinkingReplay(params: {
  modelApi?: string | null;
  provider?: string | null;
  policy: Pick<
    TranscriptPolicy,
    "validateAnthropicTurns" | "preserveSignatures" | "dropThinkingBlocks"
  >;
}): boolean {
  const hasProviderOwnedSignedThinking =
    params.policy.preserveSignatures || providerRequiresSignedThinking(params.provider);
  return (
    isAnthropicApi(params.modelApi) &&
    params.policy.validateAnthropicTurns &&
    hasProviderOwnedSignedThinking &&
    !params.policy.dropThinkingBlocks
  );
}

export function shouldMergeConsecutiveTurns(modelApi?: string | null): boolean {
  return modelApi !== "anthropic-messages";
}

type AssistantContent = Extract<AgentMessage, { role: "assistant" }>["content"];
type UserContentBlock = Extract<
  Extract<AgentMessage, { role: "user" }>["content"],
  readonly unknown[]
>[number];
type ReplayContentBlock = AssistantContent[number] | UserContentBlock;

function isToolCallBlock(block: ReplayContentBlock): boolean {
  const type = asOptionalObjectRecord(block)?.type;
  return type === "toolUse" || type === "toolCall" || type === "functionCall";
}

function extractToolResultMatchIds(record: object): Set<string> {
  const ids = new Set<string>();
  for (const value of [
    Reflect.get(record, "toolUseId"),
    Reflect.get(record, "toolCallId"),
    Reflect.get(record, "tool_use_id"),
    Reflect.get(record, "tool_call_id"),
    Reflect.get(record, "callId"),
    Reflect.get(record, "call_id"),
  ]) {
    const id = normalizeOptionalString(value);
    if (id) {
      ids.add(id);
    }
  }
  return ids;
}

function getMessageContent(message: AgentMessage): readonly ReplayContentBlock[] | undefined {
  return "content" in message && Array.isArray(message.content) ? message.content : undefined;
}

function isResultBlock(block: ReplayContentBlock): boolean {
  const type = asOptionalObjectRecord(block)?.type;
  return type === "toolResult" || type === "tool";
}

function collectFutureToolResults(
  messages: AgentMessage[],
  startIndex: number,
): { ids: Set<string>; matches: Map<string, Set<string>> } {
  const ids = new Set<string>();
  const matches = new Map<string, Set<string>>();
  for (let index = startIndex + 1; index < messages.length; index += 1) {
    const candidate = messages[index]!;
    if (!candidate || typeof candidate !== "object") {
      continue;
    }
    if (candidate.role === "assistant" && extractToolCallsFromAssistant(candidate).length > 0) {
      break;
    }
    for (const block of getMessageContent(candidate) ?? []) {
      if (isResultBlock(block)) {
        for (const id of extractToolResultMatchIds(block)) {
          ids.add(id);
        }
      }
    }
    const isToolRole = (candidate.role as string) === "tool"; // SAFETY: widens union role to check legacy "tool" literal
    if (candidate.role !== "toolResult" && !isToolRole) {
      continue;
    }
    const matchIds = extractToolResultMatchIds(candidate);
    if (candidate.role === "toolResult") {
      const canonicalId = extractToolResultId(candidate);
      if (canonicalId) {
        ids.add(canonicalId);
      }
    }
    const toolName =
      normalizeOptionalString(Reflect.get(candidate, "toolName")) ??
      normalizeOptionalString(Reflect.get(candidate, "name"));
    for (const id of matchIds) {
      if (isToolRole) {
        ids.add(id);
      }
      const bucket = matches.get(id) ?? new Set<string>();
      if (toolName) {
        bucket.add(toolName);
      }
      matches.set(id, bucket);
    }
  }
  return { ids, matches };
}

function stripDanglingAnthropicToolUses(messages: AgentMessage[]): AgentMessage[] {
  const result: AgentMessage[] = [];

  for (const [i, msg] of messages.entries()) {
    if (!msg) {
      continue;
    }
    if (typeof msg !== "object" || msg.role !== "assistant") {
      result.push(msg);
      continue;
    }

    const originalContent = getMessageContent(msg) ?? [];
    if (originalContent.length === 0 || extractToolCallsFromAssistant(msg).length === 0) {
      result.push(msg);
      continue;
    }
    const hasThinking = originalContent.some(isThinkingLikeBlock);
    const { matches: validToolResultMatches, ids: validToolUseIds } = collectFutureToolResults(
      messages,
      i,
    );
    const omittedContent =
      msg.stopReason === "aborted" || msg.stopReason === "error" ? [] : "omitted";

    let nextContent: readonly ReplayContentBlock[] | "omitted" = originalContent;
    if (hasThinking) {
      const allToolCallsResolvable = originalContent.every((block) => {
        if (!block || !isToolCallBlock(block)) {
          return true;
        }
        const record = asOptionalObjectRecord(block);
        const blockId = normalizeOptionalString(record?.id);
        const blockName = normalizeOptionalString(record?.name);
        if (!blockId || !blockName) {
          return false;
        }
        const matchingToolNames = validToolResultMatches.get(blockId);
        if (!matchingToolNames) {
          return false;
        }
        return matchingToolNames.size === 0 || matchingToolNames.has(blockName);
      });
      if (!allToolCallsResolvable) {
        nextContent = omittedContent;
      }
    } else {
      const filteredContent = originalContent.filter((block) => {
        if (!block) {
          return false;
        }
        if (!isToolCallBlock(block)) {
          return true;
        }
        const blockId = normalizeOptionalString(asOptionalObjectRecord(block)?.id);
        return blockId ? validToolUseIds.has(blockId) : false;
      });

      if (filteredContent.length !== originalContent.length) {
        nextContent = filteredContent.length === 0 ? omittedContent : filteredContent;
      }
    }
    if (nextContent === originalContent) {
      result.push(msg);
    } else if (nextContent === "omitted") {
      result.push({ ...msg, content: [{ type: "text", text: "[tool calls omitted]" }] });
    } else {
      // SAFETY: dangling-call repair only filters this assistant's existing content blocks.
      result.push({ ...msg, content: nextContent as AssistantContent });
    }
  }

  return result;
}

function validateTurnsWithConsecutiveMerge(params: {
  messages: AgentMessage[];
  role: "assistant" | "user";
  merge: (previous: AgentMessage, current: AgentMessage) => AgentMessage;
  canMerge?: (message: AgentMessage) => boolean;
}): AgentMessage[] {
  const { messages, role, merge } = params;
  if (!Array.isArray(messages) || messages.length === 0) {
    return messages;
  }

  const result: AgentMessage[] = [];
  let lastRole: string | undefined;

  for (const msg of messages) {
    const msgRole = msg && typeof msg === "object" ? msg.role : undefined;
    if (msgRole) {
      if (msgRole === lastRole && lastRole === role) {
        const lastMsg = result[result.length - 1]!;
        if (lastMsg && typeof lastMsg === "object") {
          if (!params.canMerge || (params.canMerge(lastMsg) && params.canMerge(msg))) {
            result[result.length - 1] = merge(lastMsg, msg);
            continue;
          }
        }
      }
      lastRole = msgRole;
    }
    result.push(msg);
  }

  return result.length === messages.length ? messages : result;
}

function mergeConsecutiveAssistantTurns(
  previous: Extract<AgentMessage, { role: "assistant" }>,
  current: Extract<AgentMessage, { role: "assistant" }>,
): Extract<AgentMessage, { role: "assistant" }> {
  const mergedContent = [
    ...(Array.isArray(previous.content) ? previous.content : []),
    ...(Array.isArray(current.content) ? current.content : []),
  ];
  if (isStoppedPartialMessage(current)) {
    return { ...previous, content: mergedContent };
  }
  if (isStoppedPartialMessage(previous)) {
    return { ...current, content: mergedContent };
  }
  return {
    ...previous,
    content: mergedContent,
    ...(current.usage && { usage: current.usage }),
    ...(current.stopReason && { stopReason: current.stopReason }),
    ...(current.errorMessage && {
      errorMessage: current.errorMessage,
    }),
  };
}

export function validateGeminiTurns(messages: AgentMessage[]): AgentMessage[] {
  return validateTurnsWithConsecutiveMerge({
    messages,
    role: "assistant",
    merge: (previous, current) =>
      previous.role === "assistant" && current.role === "assistant"
        ? mergeConsecutiveAssistantTurns(previous, current)
        : current,
  });
}

function mergeConsecutiveUserTurns(
  previous: PersistedUserTurnMessage,
  current: PersistedUserTurnMessage,
): Extract<AgentMessage, { role: "user" }> {
  const previousMessage = projectLegacyRuntimeContextMessage(projectRecordedModelPrompt(previous));
  const { operatorMessage: _operatorMessage, ...currentMessage } =
    projectLegacyRuntimeContextMessage(projectRecordedModelPrompt(current));
  const mergedContent = [
    ...normalizeUserContentForMerge(previousMessage.content),
    ...normalizeUserContentForMerge(currentMessage.content),
  ];

  return {
    ...currentMessage,
    content: mergedContent,
    timestamp: currentMessage.timestamp ?? previousMessage.timestamp,
  };
}

function normalizeUserContentForMerge(
  content: PersistedUserTurnMessage["content"],
): UserContentBlock[] {
  if (Array.isArray(content)) {
    return content;
  }
  if (typeof content === "string") {
    return [{ type: "text", text: content }];
  }
  return [];
}

function canMergeUserTurn(message: AgentMessage): boolean {
  if (message.role !== "user") {
    return false;
  }
  const userMessage: PersistedUserTurnMessage = message;
  return (
    !hasRuntimeContextMarker(message) &&
    !message.operatorMessage &&
    !message.synthetic &&
    !readSessionForkSource(userMessage.provenance)
  );
}

export const mergeConsecutiveUserMessages = (
  messages: AgentMessage[],
  options: { preserveContextBoundaries?: boolean } = {},
): AgentMessage[] =>
  validateTurnsWithConsecutiveMerge({
    messages,
    role: "user",
    merge: (previous, current) =>
      previous.role === "user" && current.role === "user"
        ? mergeConsecutiveUserTurns(previous, current)
        : current,
    canMerge: options.preserveContextBoundaries ? canMergeUserTurn : undefined,
  });

export function validateAnthropicTurns(
  messages: AgentMessage[],
  options: { mergeConsecutiveTurns?: boolean; mergeConsecutiveUserTurns?: boolean } = {},
): AgentMessage[] {
  // Direct Messages accepts consecutive roles; merging rewrites signed prefix bytes.
  if (options.mergeConsecutiveTurns === false) {
    return stripDanglingAnthropicToolUses(messages);
  }
  const mergedAssistant = validateGeminiTurns(messages);
  const paired = stripDanglingAnthropicToolUses(mergedAssistant);
  return options.mergeConsecutiveUserTurns === false
    ? paired
    : mergeConsecutiveUserMessages(paired);
}

export function validateReplayTurnsForPolicy(
  messages: AgentMessage[],
  policy: TranscriptPolicy,
  modelApi?: string | null,
  preserveUserTurns?: boolean,
): AgentMessage[] {
  const gemini = policy.validateGeminiTurns ? validateGeminiTurns(messages) : messages;
  return policy.validateAnthropicTurns
    ? validateAnthropicTurns(gemini, {
        mergeConsecutiveTurns: shouldMergeConsecutiveTurns(modelApi),
        mergeConsecutiveUserTurns: !preserveUserTurns,
      })
    : gemini;
}
