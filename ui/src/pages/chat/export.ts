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

const markdownBlocks = new MarkdownIt({ html: true }).disable("inline");
const lineBreak = /\r\n?|\n/u;
const htmlClosers = [
  [/^<(script|pre|style|textarea)(?=[\t\n\f\r >]|$)/iu, "</$1>"],
  [/^<!--/u, "-->"],
  [/^<\?/u, "?>"],
  [/^<![a-z]/iu, ">"],
  [/^<!\[CDATA\[/u, "]]>"],
] as const;

function closeMarkdownTurn(parts: string[]): string {
  const text = parts.join("\n\n");
  if (!/```|~~~|</u.test(text)) {
    return text;
  }
  const blocks = [...parts, "##"];
  let source = `${text}\n\n##\n`;
  let tokens = markdownBlocks.parse(source, {});
  let line = 0;
  for (let index = 1; index < blocks.length; index++) {
    const previous = blocks[index - 1]!;
    line += previous.split(lineBreak).length + (previous.endsWith("\r") ? 0 : 1);
    const blankLines = /^(?:[ \t]*(?:\r\n?|\n))*/u.exec(blocks[index]!)?.[0] ?? "";
    const boundary = line + blankLines.split(lineBreak).length - 1;
    const token = tokens.find(
      ({ type, map, content }) =>
        map &&
        map[0] < boundary &&
        boundary < map[1] &&
        ((type === "fence" && map[1] - map[0] === content.split("\n").length) ||
          (type === "html_block" && index === parts.length)),
    );
    if (!token?.map) {
      continue;
    }
    let closer: string;
    if (token.type === "fence") {
      const opener = source.split(lineBreak)[token.map[0]] ?? "";
      const prefix = token.level ? opener.slice(0, opener.indexOf(token.markup)) : "";
      closer = prefix.replace(/[^> \t]/gu, " ") + token.markup;
    } else {
      const html = token.content.trimStart();
      const terminator = htmlClosers.find(([pattern]) => pattern.test(html));
      if (!terminator) {
        continue;
      }
      const [start, end] = terminator;
      closer = end.replace("$1", start.exec(html)?.[1] ?? "");
    }
    blocks[index - 1] = previous + (/[\r\n]$/u.test(previous) ? "" : "\n") + closer;
    line += previous.endsWith("\n") ? 0 : 1;
    if (index < parts.length) {
      source = `${blocks.join("\n\n")}\n`;
      tokens = markdownBlocks.parse(source, {});
    }
  }
  return blocks.slice(0, -1).join("\n\n");
}

export function buildChatMarkdown(messages: unknown[], assistantName: string): string | null {
  const history = visibleChatHistoryMessages(messages.map(removePrivateChatDisplay));
  const turns: string[] = [];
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
    turns.push(closeMarkdownTurn([`## ${speaker}${ts ? ` (${ts})` : ""}`, ...parts]));
  }
  return turns.length > 0
    ? `${[closeMarkdownTurn([`# Chat with ${assistantName}`]), ...turns].join("\n\n")}\n`
    : null;
}
