import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import { isOwnedTranscriptPayload } from "../../config/sessions/transcript-json.js";
import { freezeJsonSnapshot, isDeeplyFrozenPlainData } from "../../shared/immutable-data.js";
import type { ImageSanitizationLimits } from "../image-sanitization.js";
import type { AgentMessage, AgentToolResult } from "../runtime/index.js";
import { stripThoughtSignatures } from "../thinking-signatures.js";
import type { ToolCallIdMode } from "../tool-call-id.js";
import { sanitizeToolCallIdsForCloudCodeAssist } from "../tool-call-id.js";
import { sanitizeContentBlocksImages } from "../tool-images.js";

type AssistantContent = Extract<AgentMessage, { role: "assistant" }>["content"];
type ContentBlock = AssistantContent[number] | AgentToolResult<unknown>["content"][number];
const EMPTY_CONTENT_PLACEHOLDER = "[empty content omitted]";
const imageFreeReplayContent: WeakMap<ContentBlock[], ContentBlock[]>[] = [];

function dropEmptyTextBlocks<T>(content: T[], preserveSignedText = false): T[] {
  return content.filter((block) => {
    const rec = asOptionalObjectRecord(block);
    return (
      !block ||
      typeof block !== "object" ||
      rec?.type !== "text" ||
      typeof rec.text !== "string" ||
      rec.text.trim().length > 0 ||
      (preserveSignedText && typeof rec.textSignature === "string" && rec.textSignature.length > 0)
    );
  });
}

export type ReplayImageOptions = {
  sanitizeMode?: "full" | "images-only";
  sanitizeToolCallIds?: boolean;
  preserveNativeAnthropicToolUseIds?: boolean;
  duplicateToolCallIdStyle?: "openai";
  toolCallIdMode?: ToolCallIdMode;
  preserveSignatures?: boolean;
  sanitizeThoughtSignatures?: {
    allowBase64Only?: boolean;
    includeCamelCase?: boolean;
    keepEncryptedReasoningDetails?: boolean;
  };
} & ImageSanitizationLimits;

function prepareAssistantReplayImageContent<T>(
  content: T[],
  preserveSignatures: boolean,
  options?: ReplayImageOptions,
): T[] {
  return dropEmptyTextBlocks(
    preserveSignatures
      ? content
      : stripThoughtSignatures(content, options?.sanitizeThoughtSignatures),
    true,
  );
}

function prepareReplayImageContent(
  message: AgentMessage,
  options?: ReplayImageOptions,
): ContentBlock[] | undefined {
  if (
    !message ||
    typeof message !== "object" ||
    (message.role !== "assistant" && message.role !== "user" && message.role !== "toolResult") ||
    (!Array.isArray(message.content) && message.role !== "toolResult")
  ) {
    return undefined;
  }
  const content: ContentBlock[] = Array.isArray(message.content) ? message.content : [];
  return message.role === "assistant"
    ? prepareAssistantReplayImageContent(
        content,
        Boolean(options?.preserveSignatures) || message.stopReason === "error",
        options,
      )
    : content;
}

function finishReplayImageContent(
  message: AgentMessage,
  sanitized: ContentBlock[],
): AgentMessage | null {
  if (message.role !== "assistant" && message.role !== "user" && message.role !== "toolResult") {
    return message;
  }
  let content = message.role === "user" ? dropEmptyTextBlocks(sanitized) : sanitized;
  if (message.role === "user" && content.length === 0) {
    content = [{ type: "text", text: EMPTY_CONTENT_PLACEHOLDER }];
  }
  if (message.role === "assistant" && content.length === 0 && !message.providerReplay) {
    return null;
  }
  if (
    content === message.content ||
    (Array.isArray(message.content) &&
      content.length === message.content.length &&
      content.every((block, index) => block === message.content[index]))
  ) {
    return message;
  }
  if (message.role === "assistant") {
    // SAFETY: assistant sanitation only filters its blocks or removes signatures; image omissions are text.
    return { ...message, content: content as AssistantContent };
  }
  // SAFETY: user/tool-result sanitation preserves text/image blocks or substitutes an omission text block.
  return { ...message, content: content as AgentToolResult<unknown>["content"] };
}

export async function sanitizeSessionMessagesImages(
  messages: AgentMessage[],
  label: string,
  options?: ReplayImageOptions,
): Promise<AgentMessage[]> {
  const imageSanitization = {
    maxDimensionPx: options?.maxDimensionPx,
    maxBytes: options?.maxBytes,
    verifyDecodability: true,
  };
  const sanitizeImages = (content: ContentBlock[]) => {
    // SAFETY: the media owner transforms only images and passes all other blocks through unchanged.
    const mediaContent = content as AgentToolResult<unknown>["content"];
    return sanitizeContentBlocksImages(mediaContent, label, imageSanitization);
  };
  const sanitizedIds =
    options?.sanitizeToolCallIds === true
      ? sanitizeToolCallIdsForCloudCodeAssist(messages, options.toolCallIdMode, {
          preserveNativeAnthropicToolUseIds: options?.preserveNativeAnthropicToolUseIds,
          duplicateToolCallIdStyle: options?.duplicateToolCallIdStyle,
        })
      : messages;
  const assistantPolicy =
    1 |
    (options?.preserveSignatures ? 2 : 0) |
    (options?.sanitizeThoughtSignatures?.allowBase64Only ? 4 : 0) |
    (options?.sanitizeThoughtSignatures?.includeCamelCase ? 8 : 0) |
    (options?.sanitizeThoughtSignatures?.keepEncryptedReasoningDetails ? 32 : 0);
  const out: AgentMessage[] = [];
  for (const msg of sanitizedIds) {
    if (!msg || typeof msg !== "object") {
      out.push(msg);
      continue;
    }

    if (msg.role !== "toolResult" && msg.role !== "user" && msg.role !== "assistant") {
      out.push(msg);
      continue;
    }
    if (!Array.isArray(msg.content) && msg.role !== "toolResult") {
      out.push(msg);
      continue;
    }
    const content = Array.isArray(msg.content) ? msg.content : [];
    const policy =
      msg.role === "assistant"
        ? assistantPolicy | (msg.stopReason === "error" ? 2 : 0)
        : msg.role === "toolResult"
          ? 16
          : 0;
    const cache = (imageFreeReplayContent[policy] ??= new WeakMap());
    let nextContent = cache.get(content);
    if (!nextContent) {
      const prepared = prepareReplayImageContent(msg, options) ?? [];
      const sanitized = await sanitizeImages(prepared);
      const finished = finishReplayImageContent(msg, sanitized);
      nextContent =
        finished && "content" in finished && Array.isArray(finished.content)
          ? finished.content
          : [];
      if (
        nextContent.length === content.length &&
        nextContent.every((block, index) => block === content[index])
      ) {
        nextContent = content;
      }
      if (
        (isOwnedTranscriptPayload(content) || isDeeplyFrozenPlainData(content)) &&
        !content.some((block) => block?.type === "image")
      ) {
        cache.set(content, nextContent === content ? content : freezeJsonSnapshot(nextContent));
      }
    }
    const finished = finishReplayImageContent(msg, nextContent);
    if (finished) {
      out.push(finished);
    }
  }
  return out;
}
