import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveTextChunkLimit } from "openclaw/plugin-sdk/reply-chunking";
import { resolveDefaultLineAccountId } from "./accounts.js";

export const LINE_TEXT_LIMIT = 5000;

export function resolveLineTextLimit({
  cfg,
  accountId,
}: {
  cfg: OpenClawConfig;
  accountId?: string | null;
}) {
  const configured = resolveTextChunkLimit(
    cfg,
    "line",
    accountId ?? resolveDefaultLineAccountId(cfg),
    {
      fallbackLimit: LINE_TEXT_LIMIT,
    },
  );
  return Math.min(configured, LINE_TEXT_LIMIT);
}
