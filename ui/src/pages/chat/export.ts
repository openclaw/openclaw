import { timestampMsToIsoString } from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import MarkdownIt from "markdown-it";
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

const fenceReader = new MarkdownIt({ html: true });
const FENCE_MARKER_RE = /```|~~~/u;
const LINE_BREAK_RE = /\r\n?|\n/u;
const lineEnd = (text: string) => `${text}\n`.split(LINE_BREAK_RE).length - 1;

function findUnclosedEndFence(text: string) {
  const endLine = lineEnd(text);
  return fenceReader.parse(`${text}\n\n##\n`, {}).find(({ type, map, content }) => {
    const [start, end] = map ?? [0, 0];
    return type === "fence" && end >= endLine && end - start === content.split("\n").length;
  });
}

function appendFenceCloser(text: string, startLine: number, markup: string): string {
  const opener = text.split(LINE_BREAK_RE)[startLine] ?? "";
  const closer = opener.slice(0, opener.indexOf(markup)).replace(/[^> \t]/gu, " ") + markup;
  return text + (/[\r\n]$/u.test(text) ? "" : "\n") + closer;
}

function closeMarkdownTurnFences(parts: string[]): string {
  const closed: string[] = [];
  let rest = parts;
  while (rest.length > 0) {
    if (!rest.some((part) => FENCE_MARKER_RE.test(part))) {
      closed.push(...rest);
      break;
    }
    const open = findUnclosedEndFence(rest.join("\n\n"));
    if (!open?.map) {
      closed.push(...rest);
      break;
    }
    const [start] = open.map;
    let line = 0;
    let split = rest.length;
    for (let index = 0; index < rest.length - 1; index += 1) {
      line += lineEnd(rest[index] ?? "") + 1;
      if (line - 1 > start) {
        split = index + 1;
        break;
      }
    }
    const chunk = rest.slice(0, split).join("\n\n");
    const chunkOpen = findUnclosedEndFence(chunk);
    closed.push(
      chunkOpen?.map ? appendFenceCloser(chunk, chunkOpen.map[0], chunkOpen.markup) : chunk,
    );
    rest = rest.slice(split);
  }
  return closed.join("\n\n");
}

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

export function buildChatMarkdown(messages: unknown[], assistantName: string): string | null {
  const history = visibleChatHistoryMessages(messages.map(removePrivateChatDisplay));
  const lines: string[] = [];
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
    lines.push(`## ${speaker}${ts ? ` (${ts})` : ""}`, "", closeMarkdownTurnFences(parts), "");
  }
  return lines.length > 0 ? [`# Chat with ${assistantName}`, "", ...lines].join("\n") : null;
}
