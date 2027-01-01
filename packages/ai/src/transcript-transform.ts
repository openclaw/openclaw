import {
  DEFAULT_MISSING_TOOL_RESULT_TEXT,
  escapeRuntimeContextFooter,
  getRuntimeContextDataRanges,
  hasLegacyRuntimeContextEnvelope,
  hasRuntimeContextMarker,
  isRuntimeContextMessage,
  labelRuntimeContextContent,
  RUNTIME_CONTEXT_HEADER,
  RUNTIME_CONTEXT_FOOTER,
  setRuntimeContextDataRanges,
} from "@openclaw/llm-core/types";
import type { AiTransportHost } from "./host.js";
import { isImageWithMediaPayload } from "./media-payload.js";
import { prepareModelBoundThinkingReplay } from "./providers/anthropic-model-contract.js";
import { withoutAnthropicProgressUpdateSignature } from "./providers/anthropic-progress-update.js";
import {
  FAILED_ASSISTANT_REPLAY_TEXT,
  resolveFailedAssistantReplay,
  restoreSplitResponses,
} from "./replay-turn-classification.js";
import { boundToolCallArgumentsForReplay } from "./tool-arguments-replay.js";
import { OPENAI_RESPONSES_APIS } from "./transports/openai-responses-contracts.js";
import type {
  Api,
  AssistantHistoryMessage,
  ImageContent,
  Message,
  Model,
  TextContent,
  ToolCall,
  UserMessage,
} from "./types.js";

const NON_VISION_USER_IMAGE_PLACEHOLDER = "(image omitted: model does not support images)";
const NON_VISION_TOOL_IMAGE_PLACEHOLDER = "(tool image omitted: model does not support images)";
const legacyRuntimeContextProjections = new WeakMap<UserMessage, UserMessage>();

function projectPromptUpdateMessage(
  message: UserMessage,
  immutable?: AiTransportHost["immutableData"],
): UserMessage {
  if (
    typeof message.content !== "string" &&
    !message.content.every((block) => block.type === "text")
  ) {
    return message;
  }
  const text =
    typeof message.content === "string"
      ? message.content
      : message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
  if (
    text.startsWith(`${RUNTIME_CONTEXT_HEADER}\n`) &&
    text.endsWith(`\n${RUNTIME_CONTEXT_FOOTER}`)
  ) {
    return message;
  }
  const cached = immutable && legacyRuntimeContextProjections.get(message);
  if (cached) {
    return cached;
  }
  const projected = { ...message, content: labelRuntimeContextContent(message.content) };
  if (immutable?.isDeeplyFrozenPlainData(message)) {
    legacyRuntimeContextProjections.set(message, immutable.freezeJsonSnapshot(projected));
  }
  return projected;
}

export function projectLegacyRuntimeContextMessage(
  message: UserMessage,
  immutable?: AiTransportHost["immutableData"],
): UserMessage {
  if (!message.operatorMessage) {
    return message;
  }
  if (!hasRuntimeContextMarker(message)) {
    return projectPromptUpdateMessage(message, immutable);
  }
  if (!isRuntimeContextMessage(message)) {
    return message;
  }
  const cached = immutable && legacyRuntimeContextProjections.get(message);
  if (cached) {
    return cached;
  }
  const text =
    typeof message.content === "string"
      ? message.content
      : message.content.map((block) => block.text).join("");
  const alreadyFramed = hasLegacyRuntimeContextEnvelope(text);
  const projected = {
    ...message,
    content: alreadyFramed ? message.content : labelRuntimeContextContent(message.content),
  };
  delete projected.operatorMessage;
  if (!alreadyFramed) {
    const projectOffset = (offset: number) =>
      RUNTIME_CONTEXT_HEADER.length + 1 + escapeRuntimeContextFooter(text.slice(0, offset)).length;
    const ranges = getRuntimeContextDataRanges(message);
    setRuntimeContextDataRanges(
      projected,
      ranges?.flatMap(({ start, end }) =>
        start >= 0 && start < end && end <= text.length
          ? [{ start: projectOffset(start), end: projectOffset(end) }]
          : [],
      ) ?? [],
    );
  }
  if (immutable?.isDeeplyFrozenPlainData(message)) {
    legacyRuntimeContextProjections.set(message, immutable.freezeJsonSnapshot(projected));
  }
  return projected;
}

function replaceImagesWithPlaceholder(
  content: (TextContent | ImageContent)[],
  placeholder: string,
): (TextContent | ImageContent)[] {
  const result: (TextContent | ImageContent)[] = [];

  for (const block of content) {
    if (block.type !== "image") {
      result.push(block);
      continue;
    }
    const previous = result.at(-1);
    const repeated = previous?.type === "text" && previous.text === placeholder;
    if (isImageWithMediaPayload(block) && !repeated) {
      result.push({ type: "text", text: placeholder });
    }
  }

  return Object.isFrozen(content) &&
    result.length === content.length &&
    result.every((block, index) => block === content[index])
    ? content
    : result;
}

function transformAssistant<TApi extends Api>(
  message: AssistantHistoryMessage,
  model: Model<TApi>,
  toolCallIdMap: Map<string, string>,
  thinkingReplay: ReturnType<typeof prepareModelBoundThinkingReplay>,
  toolArgumentReplay: "normalized" | "raw",
  preserveUnsignedThinking: boolean,
  normalizeToolCallId?: (id: string, model: Model<TApi>, source: AssistantHistoryMessage) => string,
): AssistantHistoryMessage {
  const replayMode = thinkingReplay({
    provider: message.provider,
    api: message.api,
    modelId: message.model,
    responseModelId: message.responseModel,
  });
  const sameProviderApi = message.provider === model.provider && message.api === model.api;
  const sameModel = replayMode === "preserve" || (sameProviderApi && message.model === model.id);
  const blocks =
    typeof message.content === "string"
      ? [{ type: "text" as const, text: message.content }]
      : message.content;
  const content = blocks.flatMap((sourceBlock) => {
    const block =
      sourceBlock.type === "toolCall" && toolArgumentReplay === "normalized"
        ? boundToolCallArgumentsForReplay(sourceBlock)
        : sourceBlock;
    if (block.type === "thinking") {
      if (replayMode === "drop") {
        return [];
      }
      if (block.redacted) {
        return sameModel ? block : [];
      }
      if (sameModel && block.thinkingSignature) {
        return block;
      }
      if (!block.thinking?.trim()) {
        return [];
      }
      // Native transports may retain a separate reasoning field across model switches.
      // Never carry model-bound signatures or redactions under that opt-in.
      if (
        sameModel ||
        (preserveUnsignedThinking && sameProviderApi && block.thinkingSignature === undefined)
      ) {
        return block;
      }
      return { type: "text" as const, text: block.thinking };
    }
    if (block.type === "text") {
      return !sameModel
        ? { type: "text" as const, text: block.text }
        : replayMode === "drop"
          ? withoutAnthropicProgressUpdateSignature(block)
          : block;
    }
    const trimmedId = block.id.trim();
    if (sameModel) {
      return trimmedId === block.id ? block : Object.assign({}, block, { id: trimmedId });
    }
    const {
      thoughtSignature: _,
      thoughtSignatureFormat: _format,
      async: _async,
      ...unsigned
    } = block;
    const id = normalizeToolCallId?.(trimmedId, model, message) ?? trimmedId;
    if (id !== trimmedId) {
      toolCallIdMap.set(trimmedId, id);
    }
    return id === block.id ? unsigned : Object.assign({}, unsigned, { id });
  });
  let hasFollowingText = false;
  for (let i = content.length - 1; i >= 0; i--) {
    const block = content[i];
    if (block?.type !== "text") {
      hasFollowingText = false;
    } else if (!hasFollowingText) {
      const text = block.text.trimEnd();
      hasFollowingText = text.length > 0;
      if (hasFollowingText && !block.textSignature && text !== block.text) {
        content[i] = Object.assign({}, block, { text });
      }
    }
  }
  return Array.isArray(message.content) &&
    Object.isFrozen(message) &&
    Object.isFrozen(message.content) &&
    content.length === message.content.length &&
    content.every((block, index) => block === message.content[index])
    ? message
    : { ...message, content };
}

export function transformMessages<TApi extends Api>(
  recordedMessages: Message[],
  model: Model<TApi>,
  replay?:
    | ((id: string, model: Model<TApi>, source: AssistantHistoryMessage) => string)
    | { preserveUnsignedThinkingForApi: TApi },
  toolResultOrder: "adjacent" | "recorded" = "adjacent",
  toolArgumentReplay: "normalized" | "raw" = "normalized",
  immutable?: AiTransportHost["immutableData"],
): Message[] {
  const messages = restoreSplitResponses(recordedMessages);
  const normalizeToolCallId = typeof replay === "function" ? replay : undefined;
  const preserveUnsignedThinking =
    typeof replay === "object" && replay.preserveUnsignedThinkingForApi === model.api;
  const toolCallIdMap = new Map<string, string>();
  const thinkingReplay = prepareModelBoundThinkingReplay(model);
  const asyncOwners = new Map<string, AssistantHistoryMessage>();
  const relocated = new Map<AssistantHistoryMessage, Message[]>();
  const movedResults = new Set<Message>();
  for (const message of toolResultOrder === "adjacent" ? messages : []) {
    if (message.role === "assistant") {
      const sameModel =
        message.provider === model.provider &&
        message.api === model.api &&
        message.model === model.id;
      for (const block of message.content ?? []) {
        if (block.type === "toolCall") {
          const id = block.id.trim();
          if (block.async && !sameModel) {
            asyncOwners.set(id, message);
          } else {
            asyncOwners.delete(id);
          }
        }
      }
    } else if (message.role === "toolResult") {
      const id = message.toolCallId.trim();
      const owner = asyncOwners.get(id);
      if (owner) {
        const results = relocated.get(owner) ?? [];
        results.push(message);
        relocated.set(owner, results);
        movedResults.add(message);
        asyncOwners.delete(id);
      }
    }
  }
  const source =
    movedResults.size > 0
      ? messages.flatMap((message) =>
          movedResults.has(message)
            ? []
            : [message, ...(message.role === "assistant" ? (relocated.get(message) ?? []) : [])],
        )
      : messages;
  const supportsImages = model.input.includes("image");
  const missingResultText = OPENAI_RESPONSES_APIS.has(model.api)
    ? "aborted"
    : DEFAULT_MISSING_TOOL_RESULT_TEXT;
  const result: Message[] = [];
  type PendingToolCall = { call: ToolCall; timestamp: number };
  const pendingAsyncCalls = new Map<string, PendingToolCall>();
  let pendingToolCalls: PendingToolCall[] = [];
  let existingToolResultIds = new Set<string>();
  const flushToolCalls = () => {
    for (const { call, timestamp } of pendingToolCalls) {
      if (!existingToolResultIds.has(call.id)) {
        result.push({
          role: "toolResult",
          toolCallId: call.id,
          toolName: call.name,
          content: [{ type: "text", text: missingResultText }],
          details: { openclawSyntheticMissingToolResult: true },
          isError: true,
          timestamp,
        });
      }
    }
    pendingToolCalls = [];
    existingToolResultIds = new Set();
  };

  for (let message of source) {
    if (message.content == null) {
      message = { ...message, content: [] };
    }
    if (message.role === "user") {
      message = projectLegacyRuntimeContextMessage(message, immutable);
    }
    if (message.role === "assistant") {
      const failedReplay = resolveFailedAssistantReplay(message, { pairingAware: false });
      message = transformAssistant(
        message,
        model,
        toolCallIdMap,
        thinkingReplay,
        toolArgumentReplay,
        preserveUnsignedThinking,
        normalizeToolCallId,
      );
      flushToolCalls();
      if (failedReplay === "drop") {
        continue;
      }
      if (failedReplay === "marker") {
        result.push({
          ...message,
          content: [{ type: "text", text: FAILED_ASSISTANT_REPLAY_TEXT }],
        });
        continue;
      }
      pendingToolCalls = message.content.flatMap((block): PendingToolCall[] => {
        if (block.type !== "toolCall") {
          return [];
        }
        const pending = { call: block, timestamp: message.timestamp ?? 0 };
        if (block.async || toolResultOrder === "recorded") {
          pendingAsyncCalls.set(block.id, pending);
          return [];
        }
        return [pending];
      });
    } else {
      if (!supportsImages && typeof message.content !== "string") {
        const content = replaceImagesWithPlaceholder(
          message.content,
          message.role === "user"
            ? NON_VISION_USER_IMAGE_PLACEHOLDER
            : NON_VISION_TOOL_IMAGE_PLACEHOLDER,
        );
        if (!Object.isFrozen(message) || content !== message.content) {
          message = { ...message, content };
        }
      }
      if (message.role === "toolResult") {
        const trimmedId = message.toolCallId.trim();
        const toolCallId = toolCallIdMap.get(trimmedId) ?? trimmedId;
        if (toolCallId !== message.toolCallId) {
          message = { ...message, toolCallId };
        }
        existingToolResultIds.add(toolCallId);
        pendingAsyncCalls.delete(toolCallId);
      } else {
        flushToolCalls();
      }
    }
    result.push(message);
  }
  pendingToolCalls.push(...pendingAsyncCalls.values());
  flushToolCalls();
  return result;
}
