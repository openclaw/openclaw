import { asNullableRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { escapeRegExp } from "../../../../src/shared/regexp.ts";
import { messageSubagentCompletions } from "../../../../src/shared/subagent-completion.js";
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

const NON_ASCII_RE = /\P{ASCII}/u;
const SPECIAL_UNICODE_FOLD_RE = /[\u0130\u0131\u017F\u212A]/;
const FAST_REJECT_UNSAFE_QUERY_RE = /[\u0130\u0131\u017F\u212A\uFFFC*`~\\[\]<>#]/;
const STRIP_INLINE_MARKDOWN_RE = /\]\((?:[^()\n]|\([^()\n]*\))*\)|<[^>]*>|[*_`~\\[\]]/g;
const STRIP_INLINE_MARKDOWN_KEEP_UNDERSCORE_RE =
  /\]\((?:[^()\n]|\([^()\n]*\))*\)|<[^>]*>|[*`~\\[\]]/g;

type CachedRawSearchText = {
  text: string;
  folded: string;
  stripped?: string;
  strippedKeepUnderscore?: string;
  hasComplexSyntax?: boolean;
};

const rawSearchTextCache = new WeakMap<object, CachedRawSearchText>();

function foldSearchValue(text: string): string {
  const lowered = text.toLowerCase();
  return NON_ASCII_RE.test(lowered) ? lowered.normalize("NFC") : lowered;
}

function getCachedRawSearchText(owner: unknown, text: string): CachedRawSearchText {
  if (owner !== null && typeof owner === "object") {
    const cached = rawSearchTextCache.get(owner);
    if (cached && cached.text === text) {
      return cached;
    }
    const entry: CachedRawSearchText = { text, folded: foldSearchValue(text) };
    rawSearchTextCache.set(owner, entry);
    return entry;
  }
  return { text, folded: foldSearchValue(text) };
}

function hasComplexMarkdownSyntax(entry: CachedRawSearchText): boolean {
  if (entry.hasComplexSyntax === undefined) {
    const { text, folded } = entry;
    entry.hasComplexSyntax =
      folded.includes("&") ||
      folded.includes("][") ||
      folded.includes("\\text") ||
      folded.includes("github.com") ||
      text.includes("\uE200cite") ||
      SPECIAL_UNICODE_FOLD_RE.test(text);
  }
  return entry.hasComplexSyntax;
}

function canFastRejectMarkdown(params: {
  owner: unknown;
  markdown: string;
  queryWords: readonly string[];
  queryHasUnderscore: boolean;
  queryHasColon: boolean;
  queryFastRejectSafe: boolean;
  hasSessionTitleReader: boolean;
  hasUserSkills: boolean;
}): boolean {
  if (!params.queryFastRejectSafe || !params.queryWords.length) {
    return false;
  }
  const entry = getCachedRawSearchText(params.owner, params.markdown);
  if (hasComplexMarkdownSyntax(entry)) {
    return false;
  }
  const { folded } = entry;
  if (params.queryHasColon && folded.includes('"') && folded.includes(":")) {
    return false;
  }
  if (
    params.hasSessionTitleReader &&
    (folded.includes("agent:") ||
      folded.includes("/chat/") ||
      folded.includes("/dashboard/") ||
      folded.includes("session="))
  ) {
    return false;
  }
  if (params.hasUserSkills && folded.includes("$")) {
    return false;
  }
  let allInFolded = true;
  for (const word of params.queryWords) {
    if (!folded.includes(word)) {
      allInFolded = false;
      break;
    }
  }
  if (allInFolded) {
    return false;
  }
  let stripped = params.queryHasUnderscore ? entry.strippedKeepUnderscore : entry.stripped;
  if (stripped === undefined) {
    const rawStripped = folded.replace(
      params.queryHasUnderscore
        ? STRIP_INLINE_MARKDOWN_KEEP_UNDERSCORE_RE
        : STRIP_INLINE_MARKDOWN_RE,
      "",
    );
    stripped = NON_ASCII_RE.test(rawStripped) ? rawStripped.normalize("NFC") : rawStripped;
    if (params.queryHasUnderscore) {
      entry.strippedKeepUnderscore = stripped;
    } else {
      entry.stripped = stripped;
    }
  }
  for (const word of params.queryWords) {
    if (!folded.includes(word) && !stripped.includes(word)) {
      return true;
    }
  }
  return false;
}

export function compileTranscriptSearch(
  query: string,
  readSessionTitle?: (sessionKey: string, href: string) => string | undefined,
): TranscriptSearchQuery {
  const normalizedQuery = normalizeLowercaseStringOrEmpty(query).normalize("NFC");
  const literal = normalizedQuery && phraseQueryPattern(query);
  if (!literal) {
    return { query };
  }
  const phraseSource = literal.source.replace(/\P{ASCII}/gu, (symbol) => {
    const commands = mathSymbols
      .filter(([name, info]) => name.startsWith("\\") && info.replace === symbol)
      .map(([name]) => escapeRegExp(name).replace(/[A-Za-z@]$/u, "$&(?![A-Za-z@])"));
    return commands.length ? `(?:${symbol}|(?-i:${commands.join("|")}))` : symbol;
  });
  const phrase = new RegExp(phraseSource, literal.flags);
  const queryFastRejectSafe =
    phraseSource === literal.source && !FAST_REJECT_UNSAFE_QUERY_RE.test(normalizedQuery);
  const queryHasUnderscore = normalizedQuery.includes("_");
  const queryHasColon = normalizedQuery.includes(":");
  const queryWords = queryFastRejectSafe ? normalizedQuery.split(/\s+/u).filter(Boolean) : [];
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
  const sourceMatches = (markdown: string | null, owner?: unknown) => {
    if (!markdown) {
      return false;
    }
    return (
      owner !== undefined
        ? getCachedRawSearchText(owner, markdown).folded
        : foldSearchValue(markdown)
    ).includes(normalizedQuery);
  };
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
    if (expansion?.status === "loaded") {
      const markdown =
        role === "assistant" ? stripThinkingTags(expansion.markdown) : expansion.markdown;
      if (sourceMatches(markdown, expansion)) {
        return true;
      }
      if (
        canFastRejectMarkdown({
          owner: expansion,
          markdown,
          queryWords,
          queryHasUnderscore,
          queryHasColon,
          queryFastRejectSafe,
          hasSessionTitleReader: Boolean(readSessionTitle),
          hasUserSkills: role === "user" && Boolean(skillCommands?.length),
        })
      ) {
        return false;
      }
      return visibleMatches(
        markdownVisibleTexts(expansion, markdown, {
          mode: "document",
          prepared: expansion.message ? prepareChatMessageRender(expansion.message) : undefined,
          assistant: role === "assistant",
          userSkillCommands: role === "user" ? skillCommands : undefined,
        }),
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
    if (sourceMatches(text, message)) {
      return true;
    }
    const prepared = prepareChatMessageRender(message);
    if (
      canFastRejectMarkdown({
        owner: prepared.displayMarkdown === text ? message : prepared,
        markdown: prepared.displayMarkdown,
        queryWords,
        queryHasUnderscore,
        queryHasColon,
        queryFastRejectSafe,
        hasSessionTitleReader: Boolean(readSessionTitle),
        hasUserSkills: prepared.normalizedMessage.role === "user" && Boolean(skillCommands?.length),
      })
    ) {
      return false;
    }
    return visibleMatches(
      markdownVisibleTexts(message, prepared.displayMarkdown, {
        prepared,
        assistant: prepared.normalizedMessage.role === "assistant",
        userSkillCommands: prepared.normalizedMessage.role === "user" ? skillCommands : undefined,
      }),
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
