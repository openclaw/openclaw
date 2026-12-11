import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { escapeRegExp } from "../../../../src/shared/regexp.ts";
import { messageSubagentCompletions } from "../../../../src/shared/subagent-completion.js";
import {
  confirmSessionLinkDisplayTitle,
  readSessionLinkDisplayTitle,
  sessionLinkDisplayIdentity,
  type SessionLinkTitleConfirmation,
} from "../../components/markdown-link-display.ts";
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
  persistedMessageEntryId,
  transcriptMessageSourceKey,
} from "./chat-thread-item-identity.ts";
import {
  createSearchHighlightMatcher,
  type SearchHighlightMatcher,
} from "./components/chat-search-highlight-matcher.ts";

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
  readSessionTitle?: (
    sessionKey: string,
    href: string,
    confirm?: SessionLinkTitleConfirmation,
  ) => string | null | undefined,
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
  const visibleMatches = (
    { texts, readSessionProjections }: ReturnType<typeof markdownVisibleTexts>,
    message: unknown,
    recovery?: ChatMessageRecovery,
  ) => {
    if (texts.some(phraseMatches)) {
      return true;
    }
    if (!readSessionProjections) {
      return false;
    }
    const messageId = persistedMessageEntryId(message);
    const display = recovery?.displayFacts?.forRow(messageId, transcriptMessageSourceKey(message));
    const row = display?.read();
    const links = row?.facts?.links;
    if (!links && !readSessionTitle) {
      return false;
    }
    const readTitle = (key: string, href: string) => {
      const identity = sessionLinkDisplayIdentity(key, href);
      const value = identity && links?.[identity.key];
      const read = () =>
        readSessionTitle?.(key, href, (title, sessionKey, lookupReference) => {
          if (identity && row) {
            confirmSessionLinkDisplayTitle(
              display,
              identity.key,
              title,
              sessionKey,
              lookupReference,
            );
          }
        });
      return value ? readSessionLinkDisplayTitle(value, read) : (read() ?? undefined);
    };
    for (const { text, start, end } of readSessionProjections(readTitle)) {
      if (phraseMatches(text.slice(Math.max(0, start - titleContext), end + titleContext))) {
        return true;
      }
    }
    return false;
  };
  const sourceMatches = (markdown: string | null) =>
    normalizeLowercaseStringOrEmpty(markdown).normalize("NFC").includes(normalizedQuery);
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
    const role = recovery ? normalizeRoleForGrouping(normalizeMessage(message).role) : "";
    const expansion = recovery
      ? resolveFullMessageRecovery(message, role, {
          displayFacts: recovery.displayFacts,
          canFetchFullMessage: recovery.canFetchFullMessage ?? true,
          getAssistantMessageExpansion: (id) =>
            recovery.messages.get(messageRecoveryKey(recovery.agentId, id)),
        })?.state
      : undefined;
    // Keep source syntax and link destinations searchable, then compare the same
    // display preparation used by message rendering.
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
          message,
          recovery,
        )
      );
    }
    if (sourceMatches(extractTextCached(message))) {
      return true;
    }
    const prepared = prepareChatMessageRender(message);
    return visibleMatches(
      markdownVisibleTexts(message, prepared.displayMarkdown, {
        prepared,
        assistant: prepared.normalizedMessage.role === "assistant",
        userSkillCommands: prepared.normalizedMessage.role === "user" ? skillCommands : undefined,
      }),
      message,
      recovery,
    );
  };
  return {
    query,
    highlightMatcher: createSearchHighlightMatcher(phrase),
    matches,
    matchesStreams: (items, prepare) =>
      items.some((item) => item.kind === "stream" && matches(prepare(item).message)),
  };
}
