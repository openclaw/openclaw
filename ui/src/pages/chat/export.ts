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

type TurnFenceEnv = {
  boundaries: number[];
  closers: string[];
  part: number;
  suffixes: Map<string, number[]>;
};

const fenceReader = new MarkdownIt({ html: true });
const rules = fenceReader.block.ruler.getRules("");
fenceReader.disable("fence");
const withoutFence = new Set(fenceReader.block.ruler.getRules(""));
const fenceRule = rules.find((rule) => !withoutFence.has(rule))!;
fenceReader.enable("fence");
fenceReader.block.ruler.at(
  "fence",
  (state, startLine, endLine, silent) => {
    if (silent) {
      return fenceRule(state, startLine, endLine, true);
    }
    const turn = state.env as TurnFenceEnv;
    while ((turn.boundaries[turn.part] ?? Infinity) <= startLine) {
      turn.part++;
    }
    const boundary = Math.min(turn.boundaries[turn.part] ?? endLine, endLine);
    if (!fenceRule(state, startLine, boundary, false)) {
      return false;
    }
    const token = state.tokens.at(-1)!;
    if (token.map![1] !== boundary || boundary - startLine !== token.content.split("\n").length) {
      return true;
    }
    const key = `${state.parentType}:${state.level}:${state.blkIndent}:${endLine}:${token.markup[0]}`;
    let next = turn.suffixes.get(key);
    if (!next) {
      next = [];
      for (let i = endLine - 1; i >= startLine; i--) {
        const line = state.src.slice(state.bMarks[i]! + state.tShift[i]!, state.eMarks[i]);
        const marker = line.match(/^(`{3,}|~{3,})[ \t]*$/u)?.[1] ?? "";
        const indent = state.sCount[i]! - state.blkIndent;
        const length = indent < 4 && marker[0] === token.markup[0] ? marker.length : 0;
        next[i] = line && indent < 0 ? 0 : Math.max(next[i + 1] ?? 0, length);
      }
      turn.suffixes.set(key, next);
    }
    if ((next[boundary] ?? 0) >= token.markup.length) {
      state.tokens.pop();
      return fenceRule(state, startLine, endLine, false);
    }
    if (boundary === turn.boundaries[turn.part]) {
      const beginning = state.src.lastIndexOf("\n", state.bMarks[startLine]! - 1) + 1;
      const opener = state.src.slice(beginning, state.eMarks[startLine]);
      turn.closers[turn.part] =
        opener.slice(0, opener.indexOf(token.markup)).replace(/[^> \t]/gu, " ") + token.markup;
    }
    return true;
  },
  { alt: ["paragraph", "reference", "blockquote", "list"] },
);

function closeMarkdownTurnFences(parts: string[]): string {
  const text = parts.join("\n\n");
  if (!/```|~~~/u.test(text)) {
    return text;
  }
  let end = -1;
  const turn: TurnFenceEnv = {
    boundaries: parts.map((part) => (end += `${part}\n\n`.split(/\r\n?|\n/u).length - 1)),
    closers: [],
    part: 0,
    suffixes: new Map(),
  };
  fenceReader.parse(`${text}\n\n##\n`, turn);
  return parts
    .map((part, i) =>
      turn.closers[i] ? part + (/[\r\n]$/u.test(part) ? "" : "\n") + turn.closers[i] : part,
    )
    .join("\n\n");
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
