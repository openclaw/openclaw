import type { MarkdownTableMode, OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveMarkdownTableMode } from "openclaw/plugin-sdk/markdown-table-runtime";
import type { ResolvedDiscordAccount } from "./accounts.js";
import { renderDiscordMarkdown } from "./markdown.js";
import { rewriteDiscordKnownMentions } from "./mentions.js";

export function prepareDiscordOutboundText(
  text: string,
  params: {
    cfg: OpenClawConfig;
    account: Pick<ResolvedDiscordAccount, "accountId" | "config">;
    tableMode?: MarkdownTableMode;
    textPrepared?: boolean;
    textLimit?: number;
  },
) {
  const textLimit =
    typeof params.textLimit === "number" && Number.isFinite(params.textLimit)
      ? Math.max(1, Math.min(Math.floor(params.textLimit), 2000))
      : undefined;
  if (params.textPrepared) {
    return { renderedText: text, textLimit, textWithMentions: text };
  }
  const { account } = params;
  const tableMode =
    params.tableMode ??
    resolveMarkdownTableMode({ cfg: params.cfg, channel: "discord", accountId: account.accountId });
  const renderedText = renderDiscordMarkdown(text, tableMode);
  return {
    renderedText,
    textLimit,
    textWithMentions: rewriteDiscordKnownMentions(renderedText, {
      accountId: account.accountId,
      mentionAliases: account.config.mentionAliases,
    }),
  };
}
