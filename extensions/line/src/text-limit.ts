import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveTextChunkLimit } from "openclaw/plugin-sdk/reply-chunking";
import { chunkTextRanges } from "openclaw/plugin-sdk/text-chunking";

export function chunkLinePlainText(text: string, limit: number): string[] {
  return chunkTextRanges(text, { limit, mode: "preferred" }).map(({ start, end }) =>
    text.slice(start, end),
  );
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
