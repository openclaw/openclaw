import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { escapeRegExp } from "../../../../src/shared/regexp.ts";
import { messageSubagentCompletions } from "../../../../src/shared/subagent-completion.js";
import {
  getLoadedMarkdownMath,
  subscribeMarkdownMathReady,
} from "../../components/markdown-math-element.ts";
import { markdownVisibleTexts } from "../../components/markdown-visible-text.ts";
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
import { watchHighlights } from "./components/chat-search-highlight.runtime.ts";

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
  revision?: number;
  subscribe?: (listener: () => void) => () => void;
  highlightMatcher?: SearchHighlightMatcher;
  watchHighlights?: (root: HTMLElement) => void;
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
    readMathTexts,
    readSessionProjections,
  }: ReturnType<typeof markdownVisibleTexts>): boolean => {
    if (texts.some(phraseMatches)) {
      return true;
    }
    if (readSessionTitle && readSessionProjections) {
      for (const { text, start, end } of readSessionProjections(readSessionTitle)) {
        if (phraseMatches(text.slice(Math.max(0, start - titleContext), end + titleContext))) {
          return true;
        }
      }
    }
    const rendered = readMathTexts?.();
    return rendered ? visibleMatches(rendered) : false;
  };
  const required = [...new Set(normalizedQuery.match(/[a-z0-9]/gu))];
  const normalizeSource = (markdown: string | null) =>
    normalizeLowercaseStringOrEmpty(markdown).normalize("NFC");
  const sourceMatches = (markdown: string) => normalizeSource(markdown).includes(normalizedQuery);
  const matches: NonNullable<TranscriptSearchQuery["matches"]> = (
    message,
    recovery,
    skillCommands,
  ) => {
    const completions = messageSubagentCompletions(message);
    if (
      completions.length &&
      (sourceMatches(completions.map((entry) => entry.label ?? "").join("\n")) ||
        sourceMatches(subagentCompletionText(completions)))
    ) {
      return true;
    }
    const record = asOptionalRecord(message);
    const truncated = asOptionalRecord(record?.["__openclaw"])?.truncated === true;
    const role =
      recovery && truncated ? normalizeRoleForGrouping(normalizeMessage(message).role) : "";
    const expansion =
      recovery && truncated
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
    const source = extractTextCached(message);
    const normalized = normalizeSource(source);
    if (normalized.includes(normalizedQuery)) {
      return true;
    }
    if (source && !truncated && required.length && /^[a-zA-Z0-9 *_`.,!?]+$/u.test(source)) {
      const content = record?.content;
      const single =
        Array.isArray(content) && content.length === 1 ? asOptionalRecord(content[0]) : undefined;
      if (
        (content === source || (single?.type === "text" && single.text === source)) &&
        required.some((character) => !normalized.includes(character))
      ) {
        return false;
      }
    }
    const prepared = prepareChatMessageRender(message);
    return visibleMatches(
      markdownVisibleTexts(message, prepared.displayMarkdown, {
        prepared,
        assistant: prepared.normalizedMessage.role === "assistant",
        userSkillCommands: prepared.normalizedMessage.role === "user" ? skillCommands : undefined,
      }),
    );
  };
  const highlightMatcher = createSearchHighlightMatcher(phrase);
  return {
    query,
    subscribe: getLoadedMarkdownMath() ? undefined : subscribeMarkdownMathReady,
    highlightMatcher,
    watchHighlights: (root) => watchHighlights(root, highlightMatcher),
    matches,
    matchesStreams: (items, prepare) =>
      items.some((item) => item.kind === "stream" && matches(prepare(item).message)),
  };
}
