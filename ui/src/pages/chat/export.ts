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

function closeOpenFence(value: string): string {
  const last = findMarkdownCodeRegions(value, {
    includeFenceBounds: true,
    includeHtmlFlow: true,
  }).at(-1);
  if (
    !last?.block ||
    !last.fence ||
    last.fence.closeStart !== undefined ||
    last.end !== value.length
  ) {
    return value;
  }
  const lineStart =
    last.start === 0
      ? 0
      : Math.max(value.lastIndexOf("\n", last.start - 1), value.lastIndexOf("\r", last.start - 1)) +
        1;
  const indent = value.slice(lineStart, last.start);
  if (!/^ {0,3}$/u.test(indent)) {
    return value;
  }
  const marker = /^(`{3,}|~{3,})/u.exec(value.slice(last.start, last.fence.openEnd))?.[1];
  if (!marker) {
    return value;
  }
  const separator = value.endsWith("\n") || value.endsWith("\r") ? "" : "\n";
  return `${value}${separator}${indent}${marker}`;
}

export function buildChatMarkdown(messages: unknown[], assistantName: string): string | null {
  const history = visibleChatHistoryMessages(messages.map(removePrivateChatDisplay));
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const [index, msg] of history.entries()) {
    const role = chatMarkdownRole(msg);
    if (!role) {
      continue;
    }
    const rawText = extractTextCached(msg) ?? "";
    const views = pluginInlineViewItems(
      { kind: "message", key: "export:" + index, message: msg },
      seen,
    );
    const summaries = views
      .map((view) => extractTextCached(view.message) ?? "")
      .filter((summary) => summary !== rawText.trim());
    const parts = summaries.length ? [rawText, ...summaries].filter(Boolean) : [rawText];
    if (!parts.some((part) => part.trim())) {
      continue;
    }
    const content = parts.map(closeOpenFence).join("\n\n");
    const speaker =
      role === "user"
        ? (resolveMessageSenderLabel(msg) ?? t("chat.messages.unattributedSender"))
        : (resolveMessageSenderLabel(msg) ?? assistantName);
    const ts = timestampMsToIsoString(asOptionalRecord(msg)?.timestamp) ?? "";
    lines.push(`## ${speaker}${ts ? ` (${ts})` : ""}`, "", content, "");
  }
  return lines.length > 0 ? [`# Chat with ${assistantName}`, "", ...lines].join("\n") : null;
}
