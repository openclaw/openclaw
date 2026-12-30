import { timestampMsToIsoString } from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { findMarkdownCodeRegions } from "../../../../packages/markdown-core/src/markdown-code-regions.js";
import { t } from "../../i18n/index.ts";
import { extractTextCached } from "../../lib/chat/message-extract.ts";
import {
  isStandaloneToolMessageForDisplay,
  normalizeRoleForGrouping,
} from "../../lib/chat/message-normalizer.ts";
import { visibleChatHistoryMessages } from "../../lib/chat/message-visibility.ts";
import { pluginInlineViewItems } from "../../lib/chat/plugin-inline-views.ts";
import { removePrivateChatDisplay } from "../../lib/chat/private-command-display.ts";
import { resolveMessageSenderLabel } from "../../lib/chat/sender-label.ts";
import { downloadTextFile } from "../../lib/download.ts";

export type ChatExportResult = "downloaded" | "empty";

function chatMarkdownRole(message: unknown) {
  const rawRole = asOptionalRecord(message)?.role;
  const role = typeof rawRole === "string" ? normalizeRoleForGrouping(rawRole) : undefined;
  return (role === "user" || role === "assistant") && !isStandaloneToolMessageForDisplay(message)
    ? role
    : undefined;
}

export function isChatMarkdownTurn(message: unknown): boolean {
  return chatMarkdownRole(message) !== undefined;
}

export function exportChatMarkdown(messages: unknown[], assistantName: string): ChatExportResult {
  const markdown = buildChatMarkdown(messages, assistantName);
  if (!markdown) {
    return "empty";
  }
  downloadTextFile(`chat-${assistantName}-${Date.now()}.md`, markdown, "text/markdown");
  return "downloaded";
}

const findMarkdownBlocks = (text: string) =>
  findMarkdownCodeRegions(text, { includeFenceBounds: true, includeHtmlFlow: true });

function joinMarkdownTurns(turns: string[][]): string {
  let openHtml = "";
  const closed = turns.map((blocks) => {
    let text = "";
    let open = "";
    for (const [index, block] of blocks.entries()) {
      text = text ? `${text}\n\n${block}` : block;
      const context = `${openHtml}\n\n${text}\n\n`;
      const last = /[`~<]/u.test(context)
        ? findMarkdownBlocks(`${context}\`x\``).at(-1)
        : undefined;
      open = last ? context.slice(last.start) : "";
      const fence = /^(?:`+|~+)/u.exec(open)?.[0];
      if (!fence) {
        continue;
      }
      open = "";
      const turn = context + blocks.slice(index + 1).join("\n\n");
      const closedLater = findMarkdownBlocks(turn).some(
        (region) => region.start === last?.start && region.fence?.closeStart !== undefined,
      );
      if (!closedLater) {
        text += `${/[\r\n]$/u.test(text) ? "" : "\n"}${fence}`;
      }
    }
    openHtml = open.split(/[\r\n]/u, 1)[0] ?? "";
    return text;
  });
  return `${closed.join("\n\n")}\n`;
}

export function buildChatMarkdown(messages: unknown[], assistantName: string): string | null {
  const history = visibleChatHistoryMessages(messages.map(removePrivateChatDisplay));
  const turns: string[][] = [];
  const seen = new Set<string>();
  for (const [index, msg] of history.entries()) {
    const role = chatMarkdownRole(msg);
    if (!role) {
      continue;
    }
    const text = extractTextCached(msg) ?? "";
    const views = pluginInlineViewItems(
      { kind: "message", key: "export:" + index, message: msg },
      seen,
    );
    const summaries = views
      .map((view) => extractTextCached(view.message) ?? "")
      .filter((summary) => summary !== text.trim());
    const parts = summaries.length ? [text, ...summaries].filter(Boolean) : [text];
    if (!parts.some((part) => part.trim())) {
      continue;
    }
    const speaker =
      role === "user"
        ? (resolveMessageSenderLabel(msg) ?? t("chat.messages.unattributedSender"))
        : (resolveMessageSenderLabel(msg) ?? assistantName);
    const ts = timestampMsToIsoString(asOptionalRecord(msg)?.timestamp) ?? "";
    turns.push([`## ${speaker}${ts ? ` (${ts})` : ""}`, ...parts]);
  }
  return turns.length > 0 ? joinMarkdownTurns([[`# Chat with ${assistantName}`], ...turns]) : null;
}
