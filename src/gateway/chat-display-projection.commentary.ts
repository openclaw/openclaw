import { isPendingSplitAnswer } from "@openclaw/llm-core/types";
import {
  asOptionalObjectRecord as readObjectRecord,
  asOptionalRecord as readRecord,
} from "@openclaw/normalization-core/record-coerce";
import {
  assembleReplyBlocks,
  assembleReplyFences,
  joinReplyBlocks,
  startsReplyItem,
} from "../../packages/markdown-core/src/reply-blocks.js";
import {
  assistantBlockPhase,
  inferSplitAnswerPhase,
  isSilentAssistantTranscriptMessage,
  parseAssistantTextSignature,
  readAssistantTextBlocksForPhase,
} from "../shared/chat-message-content.js";
import { sanitizeAssistantVisibleText } from "../shared/text/assistant-visible-text.js";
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
  mode: "source" | "envelope" | "display" = "source",
): unknown[] {
  const inferFinal = inferSplitAnswerPhase({ content, openclawSplitAnswer, phase });
  const hasPhasedText = content.some((block) => {
    const entry = readObjectRecord(block);
    return (
      entry && isAssistantTextContentType(entry.type) && assistantBlockPhase(inferFinal, entry)
    );
  });
  if (!hasPhasedText && content.length < 2) {
    return content;
  }
  const filtered: unknown[] = [];
  let parts: string[] = [];
  let start = 0;
  let separated = false;
  let changed = false;
  const finishGroup = (next?: unknown) => {
    if ((parts.length > 1 || next) && (openclawSplitAnswer === true || mode !== "display")) {
      const group = filtered.slice(start, start + parts.length);
      group.push(next);
      const startsItem = (at: number) =>
        startsReplyItem(group, at, (block) => {
          const entry = readObjectRecord(block);
          return entry && parseAssistantTextSignature(entry)?.id;
        });
      const assembled =
        openclawSplitAnswer === true
          ? assembleReplyBlocks(parts, undefined, startsItem)
          : assembleReplyFences(parts, startsItem, "history");
      for (const [offset, text] of assembled.entries()) {
        if (text !== parts[offset]) {
          filtered[start + offset] = { ...readObjectRecord(filtered[start + offset]), text };
          changed = true;
        }
      }
    }
    parts = [];
  };
  for (const block of content) {
    const entry = readObjectRecord(block);
    const isText = entry && isAssistantTextContentType(entry.type);
    const selected =
      isText && (!hasPhasedText || assistantBlockPhase(inferFinal, entry) === "final_answer");
    if (
      selected &&
      typeof entry.text === "string" &&
      (openclawSplitAnswer === true || parseAssistantTextSignature(entry)?.id)
    ) {
      if (separated) {
        finishGroup(block);
        separated = false;
      }
      if (!parts.length) {
        start = filtered.length;
      }
      parts.push(entry.text);
    } else if (parts.length) {
      separated = true;
    }
    if (mode === "envelope" || !isText || selected) {
      filtered.push(block);
    }
  }
  finishGroup();
  return changed || filtered.length !== content.length ? filtered : content;
}

function visibleCommentary(content: Record<string, unknown>[], split: boolean) {
  const blocks: Record<string, unknown>[] = [];
  const text: string[] = [];
  let parts: string[] = [];
  const flush = () => {
    if (!parts.length) {
      return;
    }
    const saved = parts.join("\n");
    const visible = sanitizeAssistantVisibleText(split ? joinReplyBlocks(parts) : saved);
    if (visible) {
      text.push(visible);
      for (const value of visible === saved ? parts : [visible]) {
        blocks.push({ type: "text", text: value });
      }
    }
    parts = [];
  };
  for (const block of content) {
    if (block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    } else {
      flush();
      blocks.push(block);
    }
  }
  flush();
  return { blocks, text: text.join("\n") };
}

export function projectAssistantCommentaryFallbacks(
  message: unknown,
  maxChars: number,
  includeLineRanges = false,
): { fallbacks: unknown[]; message: unknown; toolsBefore: number[] } {
  const entry = readRecord(message);
  if (
    !entry ||
    entry.role !== "assistant" ||
    isSilentAssistantTranscriptMessage(entry) ||
    !Array.isArray(entry.content) ||
    entry.stopReason === "error" ||
    typeof entry.errorMessage === "string"
  ) {
    return { fallbacks: [], message, toolsBefore: [] };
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
  let seenTools = 0;
  const groups: Array<{
    toolCount: number;
    itemId: string;
    providerKeyed: boolean;
    content: Record<string, unknown>[];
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
        seenTools++;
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
        toolCount: seenTools,
        itemId,
        providerKeyed: Boolean(providerItemId),
        startLine,
        endLine: nextLine,
        content: [],
        sourceBlocks: [],
      };
      groups.push(group);
    }
    group.providerKeyed ||= Boolean(providerItemId);
    if (signature?.phase !== "commentary" && (pending || !signature?.narration)) {
      group.sourceBlocks.push(block);
    }
    if (hasText) {
      group.endLine = nextLine;
      group.content.push({ type: "text", text });
    }
  }
  const toolsBefore: number[] = [];
  const fallbacks = groups.flatMap(
    ({ toolCount, itemId, providerKeyed, content, sourceBlocks, startLine, endLine }) => {
      const hasMedia = content.some((block) => block.type !== "text");
      if (
        content.length === 0 ||
        (!providerKeyed && !hasMedia && entry.openclawSplitAnswer !== true)
      ) {
        return [];
      }
      for (const block of sourceBlocks) {
        commentaryContent.add(block);
        projectedUnphasedText ||= isAssistantTextContentType(readRecord(block)?.type);
      }
      const visible = visibleCommentary(content, entry.openclawSplitAnswer === true);
      if (!visible.blocks.length) {
        return [];
      }
      toolsBefore.push(toolCount);
      const projected = truncateChatHistoryText(visible.text, maxChars);
      const projectedMeta = projected.truncated
        ? markChatHistoryDisplayTruncated(transcriptMeta)
        : transcriptMeta
          ? { ...transcriptMeta }
          : undefined;
      return [
        {
          role: "assistant",
          content: visible.blocks,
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
    return { fallbacks, message, toolsBefore };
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
  return { fallbacks, message: remaining, toolsBefore };
}
