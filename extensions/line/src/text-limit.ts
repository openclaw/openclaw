import type { messagingApi } from "@line/bot-sdk";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveTextChunkLimit } from "openclaw/plugin-sdk/reply-chunking";
import { chunkTextRanges } from "openclaw/plugin-sdk/text-chunking";
import { getLineAttachmentUrl } from "./attachment-link.js";

export function chunkLinePlainText(text: string, limit: number): string[] {
  return chunkTextRanges(text, { limit, mode: "preferred" }).map(({ start, end }) =>
    text.slice(start, end),
  );
}

export function chunkLineParagraphText(text: string, limit: number): string[] {
  if (text.length <= limit || !/\n[\t ]*\n/u.test(text)) {
    return chunkLinePlainText(text, limit);
  }
  const chunks: string[] = [];
  let group = "";
  let separator = "";
  for (const [index, part] of text.split(/(\n[\t ]*\n+)/u).entries()) {
    if (index % 2 === 1) {
      separator = part;
    } else if (part) {
      if (group && group.length + separator.length + part.length <= limit) {
        group += separator + part;
      } else {
        if (group) {
          chunks.push(group);
        }
        if (part.length > limit) {
          chunks.push(...chunkLinePlainText(part, limit));
          group = "";
        } else {
          group = part;
        }
      }
    }
  }
  if (group) {
    chunks.push(group);
  }
  return chunks;
}

export function boundLineTextMessages(
  messages: readonly messagingApi.Message[],
  limit: number,
): messagingApi.Message[] {
  const bounded: messagingApi.Message[] = [];
  for (const message of messages) {
    if (
      message.type !== "text" ||
      message.text.length <= limit ||
      getLineAttachmentUrl(message) !== undefined
    ) {
      bounded.push(message);
      continue;
    }
    const { text, quickReply, quoteToken, ...rest } = message;
    const chunks = chunkLinePlainText(text, limit);
    for (const [index, part] of chunks.entries()) {
      const chunk: messagingApi.TextMessage = { ...rest, text: part };
      if (index === 0 && quoteToken) {
        chunk.quoteToken = quoteToken;
      }
      if (index === chunks.length - 1 && quickReply) {
        chunk.quickReply = quickReply;
      }
      bounded.push(chunk);
    }
  }
  return bounded;
}

export const LINE_TEXT_LIMIT = 5000;

export function resolveLineTextLimit({
  cfg,
  accountId,
}: {
  cfg: OpenClawConfig;
  accountId?: string | null;
}) {
  const configured = resolveTextChunkLimit(cfg, "line", accountId, {
    fallbackLimit: LINE_TEXT_LIMIT,
  });
  return Math.min(configured, LINE_TEXT_LIMIT);
}
