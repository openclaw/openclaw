import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { messageSubagentCompletions } from "../../../../src/shared/subagent-completion.js";
import { getLoadedMarkdownMath, loadMarkdownMath } from "../../components/markdown-math-element.ts";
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

export type TranscriptSearchQuery = {
  query: string;
  ready?: Promise<TranscriptSearchQuery>;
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

export function compileTranscriptSearch(query: string): TranscriptSearchQuery {
  const normalizedQuery = normalizeLowercaseStringOrEmpty(query).normalize("NFC");
  const phrase = normalizedQuery && phraseQueryPattern(query);
  if (!phrase) {
    return { query };
  }
  const phraseMatches = (text: string) => text.search(phrase) >= 0;
  const mathReady = getLoadedMarkdownMath() ? undefined : Promise.withResolvers<void>();
  let mathRequested = false;
  const onMathPending = () => {
    if (mathRequested || !mathReady) {
      return;
    }
    mathRequested = true;
    void loadMarkdownMath().then((math) => {
      if (math) {
        mathReady.resolve();
      }
    });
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
        markdownVisibleTexts(expansion, markdown, {
          mathText: getLoadedMarkdownMath()?.renderMarkdownMathText,
          onMathPending,
          mode: "document",
          prepared: expansion.message ? prepareChatMessageRender(expansion.message) : undefined,
          assistant: role === "assistant",
          userSkillCommands: role === "user" ? skillCommands : undefined,
        }).some(phraseMatches)
      );
    }
    if (sourceMatches(extractTextCached(message))) {
      return true;
    }
    const prepared = prepareChatMessageRender(message);
    return markdownVisibleTexts(message, prepared.displayMarkdown, {
      mathText: getLoadedMarkdownMath()?.renderMarkdownMathText,
      onMathPending,
      prepared,
      assistant: prepared.normalizedMessage.role === "assistant",
      userSkillCommands: prepared.normalizedMessage.role === "user" ? skillCommands : undefined,
    }).some(phraseMatches);
  };
  return {
    query,
    ready: mathReady?.promise.then(() => compileTranscriptSearch(query)),
    highlightMatcher: createSearchHighlightMatcher(phrase),
    matches,
    matchesStreams: (items, prepare) =>
      items.some((item) => item.kind === "stream" && matches(prepare(item).message)),
  };
}
