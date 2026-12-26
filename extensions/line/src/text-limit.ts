import type { messagingApi } from "@line/bot-sdk";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveTextChunkLimit } from "openclaw/plugin-sdk/reply-chunking";
import { chunkTextRanges } from "openclaw/plugin-sdk/text-chunking";
import { resolveDefaultLineAccountId } from "./accounts.js";
import { getLineAttachmentUrl } from "./attachment-link.js";

export function chunkLinePlainText(text: string, limit: number): string[] {
  return chunkTextRanges(text, { limit, mode: "preferred" }).map(({ start, end }) =>
    text.slice(start, end),
  );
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
  formatting,
}: {
  cfg: OpenClawConfig;
  accountId?: string | null;
  formatting?: { textLimit?: number };
}) {
  const selectedAccountId = accountId ?? resolveDefaultLineAccountId(cfg);
  const configured = resolveTextChunkLimit(cfg, "line", selectedAccountId, {
    fallbackLimit: LINE_TEXT_LIMIT,
  });
  const requested = formatting?.textLimit;
  return Math.min(
    configured,
    LINE_TEXT_LIMIT,
    requested !== undefined && requested >= 1 ? Math.floor(requested) : LINE_TEXT_LIMIT,
  );
}
