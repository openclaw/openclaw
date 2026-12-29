import { asNullableRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { escapeRegExp } from "../../../../src/shared/regexp.ts";
import { messageSubagentCompletions } from "../../../../src/shared/subagent-completion.js";
import { markdownVisibleTexts } from "../../components/markdown-visible-text.ts";
import { streamingMarkdownParseLimit } from "../../components/markdown-live.ts";
import { MARKDOWN_CHAR_LIMIT } from "../../components/markdown.ts";
import type { ChatItem, MessageGroup } from "../../lib/chat/chat-types.ts";
import type { SlashCommandDef } from "../../lib/chat/commands.ts";
import { prepareChatMessageRender } from "../../lib/chat/message-display.ts";
import { extractTextCached } from "../../lib/chat/message-extract.ts";
import { normalizeRoleForGrouping, normalizeMessage } from "../../lib/chat/message-normalizer.ts";
import { stripThinkingTags } from "../../lib/strip-thinking-tags.ts";
import { phraseQueryPattern } from "../../lib/text-match.ts";
import {
  messageRecoveryKey,
  resolveFullMessageRecovery,
  type ChatMessageRecovery,
} from "./chat-message-recovery.ts";
import { subagentCompletionText } from "./chat-spawned-subagent.ts";
import {
  createSearchHighlightMatcher,
  type SearchHighlightMatcher,
} from "./components/chat-search-highlight-matcher.ts";
import { recoveredCommandOutputMarkdown } from "./recovered-command-output.ts";

const mathSymbols = Object.values(
  import.meta.glob<{ math: Record<string, { replace: string | null | undefined }> }>(
    "/node_modules/katex/src/symbols.ts",
    { eager: true, import: "default" },
  ),
)
  .flatMap(({ math }) => Object.entries(math))
  .concat(
    Object.entries({
      "\\implies": { replace: "⟹" },
      "\\neq": { replace: "≠" },
      "\\ne": { replace: "≠" },
    }),
  );

export type TranscriptSearchQuery = {
  query: string;
  highlightMatcher?: SearchHighlightMatcher;
  matches?: (
    message: unknown,
    recovery?: ChatMessageRecovery,
    skillCommands?: readonly SlashCommandDef[],
  ) => boolean;
  matchesStreams?: (
    items: readonly (ChatItem | MessageGroup)[],
    prepare: (part: Extract<ChatItem, { kind: "stream" }>) => { message: unknown },
  ) => boolean;
};

export function compileTranscriptSearch(
  query: string,
  readSessionTitle?: (sessionKey: string, href: string) => string | undefined,
): TranscriptSearchQuery {
  const normalizedQuery = normalizeLowercaseStringOrEmpty(query).normalize("NFC");
  const literal = normalizedQuery && phraseQueryPattern(query);
  if (!literal) {
    return { query };
  }
  const phrase = new RegExp(
    literal.source.replace(/\P{ASCII}/gu, (symbol) => {
      const commands = mathSymbols
        .filter(([name, info]) => name.startsWith("\\") && info.replace === symbol)
        .map(([name]) => escapeRegExp(name).replace(/[A-Za-z@]$/u, "$&(?![A-Za-z@])"));
      return commands.length ? `(?:${symbol}|(?-i:${commands.join("|")}))` : symbol;
    }),
    literal.flags,
  );
  const phraseMatches = (text: string) => text.search(phrase) >= 0;
  const titleContext = /\P{ASCII}/u.test(normalizedQuery)
    ? Infinity
    : normalizedQuery.replace(/\s+/gu, " ").length - 1;
  const visibleMatches = ({
    texts,
    readSessionProjections,
  }: ReturnType<typeof markdownVisibleTexts>) => {
    if (texts.some(phraseMatches)) {
      return true;
    }
    if (!readSessionTitle || !readSessionProjections) {
      return false;
    }
    for (const { text, start, end } of readSessionProjections(readSessionTitle)) {
      if (phraseMatches(text.slice(Math.max(0, start - titleContext), end + titleContext))) {
        return true;
      }
    }
    return false;
  };
  const sourceMatches = (markdown: string | null) =>
    normalizeLowercaseStringOrEmpty(markdown).normalize("NFC").includes(normalizedQuery);
  const matchMessage = (
    message: unknown,
    recovery?: ChatMessageRecovery,
    skillCommands?: readonly SlashCommandDef[],
    streaming = false,
  ) => {
    const completions = messageSubagentCompletions(message);
    if (
      completions.length &&
      (sourceMatches(completions.map((entry) => entry.label ?? "").join("\n")) ||
        sourceMatches(subagentCompletionText(completions)))
    ) {
      return true;
    }
    const role = recovery ? normalizeRoleForGrouping(normalizeMessage(message).role) : "";
    const expansion = recovery
      ? resolveFullMessageRecovery(message, role, {
          displayFacts: recovery.displayFacts,
          canFetchFullMessage: recovery.canFetchFullMessage ?? true,
          getAssistantMessageExpansion: (id) =>
            recovery.messages.get(messageRecoveryKey(recovery.agentId, id)),
        })?.state
      : undefined;
    if (expansion?.status === "loaded") {
      const markdown =
        role === "assistant" ? stripThinkingTags(expansion.markdown) : expansion.markdown;
      return (
        sourceMatches(markdown) ||
        visibleMatches(
          markdownVisibleTexts(expansion, markdown, {
            mode: "document",
            prepared: expansion.message ? prepareChatMessageRender(expansion.message) : undefined,
            assistant: role === "assistant",
            userSkillCommands: role === "user" ? skillCommands : undefined,
          }),
        )
      );
    }
    const text = extractTextCached(message);
    const recoveredOutput = recoveredCommandOutputMarkdown(
      asRecord(message)?.customType,
      text?.trim() ?? "",
    );
    if (recoveredOutput !== undefined) {
      return visibleMatches(markdownVisibleTexts(message, recoveredOutput));
    }
    if (sourceMatches(text)) {
      return true;
    }
    const prepared = prepareChatMessageRender(message);
    const parseLimit = streaming
      ? streamingMarkdownParseLimit(prepared.displayMarkdown, {
          parseLimit: MARKDOWN_CHAR_LIMIT,
        })
      : MARKDOWN_CHAR_LIMIT;
    return visibleMatches(
      markdownVisibleTexts(message, prepared.displayMarkdown, {
        parseLimit,
        prepared,
        assistant: prepared.normalizedMessage.role === "assistant",
        userSkillCommands: prepared.normalizedMessage.role === "user" ? skillCommands : undefined,
      }),
    );
  };
  return {
    query,
    highlightMatcher: createSearchHighlightMatcher(phrase),
    matches: (message, recovery, skillCommands) => matchMessage(message, recovery, skillCommands),
    matchesStreams: (items, prepare) =>
      items.some(
        (item) =>
          item.kind === "stream" && matchMessage(prepare(item).message, undefined, undefined, true),
      ),
  };
}
