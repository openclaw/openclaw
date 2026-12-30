import { isPendingSplitAnswer } from "@openclaw/llm-core/types";
import {
  asOptionalObjectRecord as readObjectRecord,
  asOptionalRecord as readRecord,
} from "@openclaw/normalization-core/record-coerce";
import { assembleReplyBlocks } from "../../packages/markdown-core/src/reply-blocks.js";
import {
  assistantBlockPhase,
  inferSplitAnswerPhase,
  isSilentAssistantTranscriptMessage,
  parseAssistantTextSignature,
  readAssistantTextBlocksForPhase,
} from "../shared/chat-message-content.js";
import { isToolHistoryBlockType } from "./chat-display-projection.canvas.js";
import {
  isAssistantTextContentType,
  markChatHistoryDisplayTruncated,
  truncateChatHistoryText,
} from "./chat-display-projection.helpers.js";

export function sanitizeAssistantPhasedContentBlocks(
  content: unknown[],
  openclawSplitAnswer: unknown,
  phase?: unknown,
): unknown[] {
  const inferFinal = inferSplitAnswerPhase({ content, openclawSplitAnswer, phase });
  const hasPhasedText = content.some((block) => {
    const entry = readObjectRecord(block);
    return (
      entry && isAssistantTextContentType(entry.type) && assistantBlockPhase(inferFinal, entry)
    );
  });
  if (!hasPhasedText) {
    return content;
  }
  const filtered = content.filter((block) => {
    const entry = readObjectRecord(block);
    return (
      !entry ||
      !isAssistantTextContentType(entry.type) ||
      assistantBlockPhase(inferFinal, entry) === "final_answer"
    );
  });
  if (openclawSplitAnswer === true && filtered.length > 1) {
    const blocks = readAssistantTextBlocksForPhase(
      { content: filtered, openclawSplitAnswer, phase },
      "final_answer",
    );
    const parts = blocks.map((block) => block.text);
    const assembled = assembleReplyBlocks(parts);
    if (assembled !== parts) {
      let index = 0;
      return filtered.map((block) => {
        if (block !== blocks[index]) {
          return block;
        }
        const text = assembled[index];
        const original = blocks[index++];
        return original && text !== original.text ? { ...original, text } : block;
      });
    }
  }
  return filtered.length === content.length ? content : filtered;
}

export function projectAssistantCommentaryFallbacks(
  message: unknown,
  maxChars: number,
  includeLineRanges = false,
): { fallbacks: unknown[]; message: unknown; beforeTools?: number } {
  const entry = readRecord(message);
  if (
    !entry ||
    entry.role !== "assistant" ||
    isSilentAssistantTranscriptMessage(entry) ||
    !Array.isArray(entry.content) ||
    entry.stopReason === "error" ||
    typeof entry.errorMessage === "string"
  ) {
    return { fallbacks: [], message };
  }
  const transcriptMeta = readRecord(entry["__openclaw"]);
  const commentaryBlocks = new Set<unknown>(readAssistantTextBlocksForPhase(entry, "commentary"));
  const transcriptId =
    typeof transcriptMeta?.id === "string"
      ? transcriptMeta.id.trim()
      : typeof entry.id === "string"
        ? entry.id.trim()
        : undefined;
  const pending = isPendingSplitAnswer(entry);
  let afterTool = false;
  const groups: Array<{
    afterTool: boolean;
    itemId: string;
    providerKeyed: boolean;
    content: Record<string, unknown>[];
    text: string[];
    sourceBlocks: unknown[];
    startLine: number;
    endLine: number;
  }> = [];
  const commentaryContent = new Set<unknown>();
  let projectedUnphasedText = false;
  let nextLine = 0;
  let group: (typeof groups)[number] | undefined;
  for (const block of entry.content) {
    const content = readRecord(block);
    if (!content) {
      continue;
    }
    if (!isAssistantTextContentType(content.type)) {
      if (pending && isToolHistoryBlockType(content.type)) {
        group = undefined;
        afterTool = true;
      }
      if (
        group &&
        ["image", "audio", "video", "attachment", "attachment_error"].includes(String(content.type))
      ) {
        group.content.push(content);
        group.sourceBlocks.push(block);
      }
      continue;
    }
    const signature = parseAssistantTextSignature(content);
    const text = typeof content.text === "string" ? content.text : "";
    const hasText = Boolean(text.trim());
    const startLine = nextLine;
    if (includeLineRanges && hasText && transcriptId && commentaryBlocks.size) {
      nextLine++;
      for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) {
        nextLine++;
      }
    }
    const providerItemId = signature?.id?.trim();
    const itemId = providerItemId || transcriptId;
    if (!commentaryBlocks.has(block) || !itemId) {
      group = undefined;
      continue;
    }
    if (group?.itemId !== itemId) {
      group = {
        afterTool,
        itemId,
        providerKeyed: Boolean(providerItemId),
        startLine,
        endLine: nextLine,
        content: [],
        text: [],
        sourceBlocks: [],
      };
      groups.push(group);
    }
    group.providerKeyed ||= Boolean(providerItemId);
    if (signature?.phase !== "commentary") {
      group.sourceBlocks.push(block);
    }
    if (hasText) {
      group.endLine = nextLine;
      group.content.push({ type: "text", text });
      group.text.push(text);
    }
  }
  let beforeTools = 0;
  const fallbacks = groups.flatMap(
    ({
      afterTool: trailing,
      itemId,
      providerKeyed,
      content,
      text,
      sourceBlocks,
      startLine,
      endLine,
    }) => {
      const hasMedia = content.some((block) => block.type !== "text");
      if (
        content.length === 0 ||
        (!providerKeyed && !hasMedia && entry.openclawSplitAnswer !== true)
      ) {
        return [];
      }
      if (!trailing) {
        beforeTools++;
      }
      for (const block of sourceBlocks) {
        commentaryContent.add(block);
        projectedUnphasedText ||= isAssistantTextContentType(readRecord(block)?.type);
      }
      const projected = truncateChatHistoryText(text.join("\n"), maxChars);
      const projectedMeta = projected.truncated
        ? markChatHistoryDisplayTruncated(transcriptMeta)
        : transcriptMeta
          ? { ...transcriptMeta }
          : undefined;
      return [
        {
          role: "assistant",
          content,
          ...(typeof entry.timestamp === "number" ? { timestamp: entry.timestamp } : {}),
          openclawStreamFallback: {
            replacementText: projected.text,
            source: "segment",
            itemId,
            ...(endLine > startLine ? { startLine, endLine } : {}),
          },
          ...(projectedMeta ? { __openclaw: projectedMeta } : {}),
        },
      ];
    },
  );
  if (commentaryContent.size === 0) {
    return { fallbacks, message, beforeTools };
  }
  const remainingContent = entry.content.filter((block) => !commentaryContent.has(block));
  const remaining: Record<string, unknown> = {
    ...entry,
    content: remainingContent,
  };
  if (
    projectedUnphasedText &&
    remainingContent.some((block) => isToolHistoryBlockType(readRecord(block)?.type))
  ) {
    remaining.content = remainingContent.filter((block) => !commentaryBlocks.has(block));
    delete remaining.phase;
  }
  return { fallbacks, message: remaining, beforeTools };
}
