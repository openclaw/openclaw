import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { SessionsSearchResult } from "../../../packages/gateway-protocol/src/index.js";
import { indexFirstByKey } from "../../../src/shared/dedupe-by-key.ts";
import { foldSearchCase } from "../../../src/shared/search-case.ts";
import {
  normalizeSessionSearchLiteral,
  normalizeSessionSearchText,
  tokenizeTranscriptSearchText,
} from "../../../src/shared/session-search-text.ts";
import type { GatewaySessionRow } from "../api/types.ts";
import type { ApplicationContext } from "../app/context.ts";
import { clampText } from "../lib/format.ts";
import { resolveSessionDisplayName } from "../lib/session-display.ts";
import { SESSION_SEARCH_SCOPE } from "../lib/sessions/session-requests.ts";
import { matchQuery } from "../lib/text-match.ts";
import type { CommandPaletteItem } from "./command-palette-catalog-search.ts";

export const SESSION_ACTION_PREFIX = "session:";
const SESSION_SEARCH_LIMIT = 10;
const SESSION_CANDIDATE_LIMIT = 25;
export const ARCHIVED_SESSION_RESULT_LIMIT = 3;
export { SESSION_SEARCH_SCOPE };
const SESSION_SEARCH_SNIPPET_MAX_CHARS = 160;
const SESSION_SEARCH_SNIPPET_VISIBLE_START = 33;
const SESSION_SEARCH_SNIPPET_LEAD_CHARS = 20;
const SESSION_SEARCH_SNIPPET_PREFIX = "… ";
const SUBSTRING_TERM_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

export type PaletteSessionListSource = "live" | "archived";
type SessionList = ApplicationContext["sessions"]["list"];

export function listCommandPaletteSessions(
  list: (
    source: PaletteSessionListSource,
    options: Parameters<SessionList>[0],
  ) => ReturnType<SessionList>,
  search: string,
) {
  const options = {
    ...SESSION_SEARCH_SCOPE,
    source: "command-palette",
    search,
    limit: SESSION_CANDIDATE_LIMIT,
  } as const;
  return {
    live: list("live", options),
    titles: (prefix: string) =>
      list("live", { ...options, search: prefix, searchTitlesOnly: true }),
    archived: list("archived", {
      ...options,
      limit: SESSION_SEARCH_LIMIT,
      archivedFilter: "archived",
      searchTitlesOnly: true,
    }).catch(() => null),
  };
}

type TranscriptPage = SessionsSearchResult & { sessions: readonly GatewaySessionRow[] };

function matchesWord(word: string, term: string) {
  if (word.startsWith(term)) {
    return true;
  }
  if (term.length < 5 || Math.abs(word.length - term.length) > 1) {
    return false;
  }
  let i = 0;
  while (word[i] === term[i]) {
    i++;
  }
  if (word.length !== term.length) {
    return word.length > term.length
      ? word.slice(i + 1) === term.slice(i)
      : word.slice(i) === term.slice(i + 1);
  }
  return (
    word.slice(i + 1) === term.slice(i + 1) ||
    (word[i] === term[i + 1] && word[i + 1] === term[i] && word.slice(i + 2) === term.slice(i + 2))
  );
}

export async function searchPaletteWords(
  search: string,
  titles: ReturnType<typeof listCommandPaletteSessions>["titles"],
  messages: (query: string) => Promise<TranscriptPage | null>,
) {
  const terms = [...new Set(normalizeSessionSearchText(search).split(" "))];
  if (
    terms.length > 3 ||
    terms.some((term) => !/^\p{L}{3,}$/u.test(term)) ||
    (terms.length === 1 && terms[0]!.length < 5)
  ) {
    return null;
  }
  const prefixes = [
    ...new Set(
      terms.map((term) => (term.length < 5 ? term : term.slice(0, Math.ceil(term.length / 2)))),
    ),
  ];
  const [listed, ...responses] = await Promise.all([
    titles(prefixes[0]!).catch(() => null),
    ...prefixes.map(messages),
  ]);
  const pages = responses.filter((page) => page !== null);
  const matches = (text: string, term: string) =>
    normalizeSessionSearchText(text)
      .split(" ")
      .some((word) => matchesWord(word, term));
  const visibleRows =
    listed?.sessions.filter((row) =>
      terms.every((term) => matches(resolveSessionDisplayName(row.key, row), term)),
    ) ?? [];
  const hits = Map.groupBy(
    pages.flatMap((page) => page.results),
    (hit) => JSON.stringify([hit.sessionKey, hit.sessionId]),
  );
  const results = [...hits.values()].flatMap((group) => {
    const clues = terms.map((term) => group.find((hit) => matches(hit.snippet, term)));
    return clues.every((hit) => hit !== undefined) ? [clues[0]!] : [];
  });
  const keys = new Set(results.map((hit) => hit.sessionKey));
  return {
    visibleRows,
    transcriptResult: {
      results,
      sessions: pages.flatMap((page) => page.sessions ?? []).filter((row) => keys.has(row.key)),
      indexing: pages.some((page) => page.indexing),
      truncated: results.length > 0 && pages.some((page) => page.truncated),
    },
  };
}

type SessionItem = CommandPaletteItem & {
  titleMatch?: boolean;
  session: GatewaySessionRow;
};

function findPhraseMatch(
  textTokens: readonly { term: string; start: number; end: number }[],
  queryTokens: readonly string[],
  matches: (word: string, term: string, offset: number) => boolean,
) {
  for (let start = 0; start + queryTokens.length <= textTokens.length; start++) {
    if (
      queryTokens.every((term, offset) => matches(textTokens[start + offset]!.term, term, offset))
    ) {
      return {
        start: textTokens[start]!.start,
        end: textTokens[start + queryTokens.length - 1]!.end,
      };
    }
  }
  return null;
}

function findSnippetMatchRange(text: string, query: string) {
  const queryText = query.trim();
  if (!queryText) {
    return null;
  }
  const textTokens = tokenizeTranscriptSearchText(text);
  for (const token of textTokens) {
    token.term = foldSearchCase(token.term);
  }
  const queryTokens = tokenizeTranscriptSearchText(queryText).map((token) =>
    foldSearchCase(token.term),
  );
  const lastToken = queryTokens.at(-1);
  if (queryTokens.length > 1) {
    const last = queryTokens.length - 1;
    const phrase =
      findPhraseMatch(textTokens, queryTokens, (word, term, offset) =>
        offset === last ? word.startsWith(term) : word === term,
      ) ?? findPhraseMatch(textTokens, queryTokens, (word, term) => word.startsWith(term));
    if (phrase) {
      return phrase;
    }
  }
  const querySet = new Set(queryTokens);
  const direct = textTokens.find(
    (token) =>
      querySet.has(token.term) || (lastToken !== undefined && token.term.startsWith(lastToken)),
  );
  if (direct) {
    return direct;
  }
  for (const term of queryText.split(/\s+/u)) {
    if (SUBSTRING_TERM_RE.test(term)) {
      const found = matchQuery(text, term);
      if (found) {
        return { start: found.index, end: found.index + found[0].length };
      }
    }
  }
  const match =
    textTokens.find((token) => queryTokens.some((term) => token.term.startsWith(term))) ??
    textTokens.find((token) => queryTokens.some((term) => matchesWord(token.term, term)));
  if (match) {
    return match;
  }
  const literal = matchQuery(text, queryText);
  return literal ? { start: literal.index, end: literal.index + literal[0].length } : null;
}

function formatMessageSnippet(snippet: string, query: string) {
  const text = snippet.replace(/\s+/gu, " ").trim();
  const match = findSnippetMatchRange(text, query);
  if (!match || match.start <= SESSION_SEARCH_SNIPPET_VISIBLE_START) {
    return clampText(text, SESSION_SEARCH_SNIPPET_MAX_CHARS);
  }
  const maxLead = Math.max(
    0,
    Math.min(
      SESSION_SEARCH_SNIPPET_LEAD_CHARS,
      SESSION_SEARCH_SNIPPET_MAX_CHARS -
        SESSION_SEARCH_SNIPPET_PREFIX.length -
        1 -
        (match.end - match.start),
    ),
  );
  let start = Math.max(0, match.start - maxLead);
  if (start > 0 && text[start - 1] !== " ") {
    const nextSpace = text.indexOf(" ", start);
    if (nextSpace >= 0 && nextSpace < match.start) {
      start = nextSpace + 1;
    }
  }
  if (start <= SESSION_SEARCH_SNIPPET_PREFIX.length) {
    return clampText(text, SESSION_SEARCH_SNIPPET_MAX_CHARS);
  }
  return clampText(
    `${SESSION_SEARCH_SNIPPET_PREFIX}${sliceUtf16Safe(text, start)}`,
    SESSION_SEARCH_SNIPPET_MAX_CHARS,
  );
}

function sessionItem(
  session: GatewaySessionRow,
  category: "chats" | "archived" | "messages",
  messageHit?: SessionItem["messageHit"],
  query = "",
): SessionItem {
  return {
    id: `${category === "archived" ? "archive" : "session"}-${session.key}`,
    label: resolveSessionDisplayName(session.key, session),
    icon: "messageSquare",
    category,
    messageHit,
    action: `${SESSION_ACTION_PREFIX}${session.key}`,
    session,
    description: messageHit ? formatMessageSnippet(messageHit.snippet, query) : undefined,
  };
}

function normalizeMessage(text: string) {
  return tokenizeTranscriptSearchText(normalizeSessionSearchLiteral(text))
    .map(({ term }) => term)
    .join(" ");
}

function rankMessages(
  rows: readonly GatewaySessionRow[],
  page: TranscriptPage | null | undefined,
  query: string,
  limit: number,
) {
  if (!limit || !rows.length || !page?.results.length) {
    return [];
  }
  const search = normalizeMessage(query);
  const words = search.split(" ");
  const prefix = words.at(-1);
  const terms = [...new Set(words.filter(Boolean))];
  const hits = Map.groupBy(page.results, (hit) => hit.sessionKey);
  const candidates = rows.map((row) => ({
    row,
    title: normalizeMessage(resolveSessionDisplayName(row.key, row)),
    messages: (hits.get(row.key) ?? []).map((hit) => ({
      hit,
      text: normalizeMessage(hit.snippet),
    })),
  }));
  const best = Math.max(Number.EPSILON, ...page.results.map((hit) => hit.score));
  const weights = terms.map((term) => {
    const contains = (text: string) => ` ${text} `.includes(` ${term} `);
    const count = candidates.filter(
      ({ title, messages }) => contains(title) || messages.some(({ text }) => contains(text)),
    ).length;
    return 1 + Math.log((1 + rows.length) / (1 + count));
  });
  const total = weights.reduce((sum, weight) => sum + weight, 0) || 1;
  function relevance(text: string) {
    const last = new Map<string, number>();
    const exact = new Set<string>();
    let span = Infinity;
    for (const [i, word] of text.split(" ").entries()) {
      const term = terms.includes(word)
        ? word
        : prefix && word.startsWith(prefix)
          ? prefix
          : undefined;
      if (term) {
        last.set(term, i);
        if (term === word) {
          exact.add(term);
        }
        if (last.size === terms.length) {
          span = Math.min(span, i + 1 - Math.min(...last.values()));
        }
      }
    }
    const coverage = terms.reduce(
      (sum, term, i) => sum + weights[i]! * (exact.has(term) ? 1 : last.has(term) ? 0.75 : 0),
      0,
    );
    const phrase = ` ${text} `.includes(` ${search} `);
    const proximity = terms.length > 1 ? terms.length / span : 0;
    return (0.32 * coverage) / total + 0.2 * (proximity + Number(phrase));
  }
  return candidates
    .flatMap(({ row, title, messages }) => {
      let score = -Infinity;
      let hit: SessionItem["messageHit"];
      for (const message of messages) {
        const value =
          relevance(message.text) +
          0.28 * (message.hit.score / best) +
          (message.hit.role === "user" ? 0.03 : 0);
        if (value > score) {
          score = value;
          hit = message.hit;
        }
      }
      return hit ? [{ row, hit, score: Math.max(relevance(title) + 0.06, score) }] : [];
    })
    .toSorted((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ row, hit }) => sessionItem(row, "messages", hit, query));
}

export function buildCommandPaletteSessionItems(params: {
  visibleRows: readonly GatewaySessionRow[];
  visibleKeys: ReadonlySet<string>;
  transcriptResult: TranscriptPage | null;
  activeId?: string | null;
  archivedRows?: readonly GatewaySessionRow[];
  archivedMessages?: TranscriptPage | null;
  search: string;
}): SessionItem[] {
  const { visibleRows, visibleKeys, transcriptResult } = params;
  const normalizedSearch = normalizeSessionSearchLiteral(params.search);
  const titleSearch = normalizeSessionSearchText(params.search);
  const match = (values: readonly unknown[], titles: readonly unknown[]) => {
    const fields = values.map(normalizeSessionSearchLiteral).filter(Boolean);
    const titleFields = titleSearch ? titles.map(normalizeSessionSearchText) : [];
    return {
      exact:
        fields.some((field) => field === normalizedSearch) ||
        titleFields.some((field) => field === titleSearch),
      found:
        fields.some((field) => field.includes(normalizedSearch)) ||
        titleFields.some((field) => field.includes(titleSearch)),
    };
  };
  const exactThenRecent = (
    left: { exact: boolean; row: GatewaySessionRow },
    right: { exact: boolean; row: GatewaySessionRow },
  ) =>
    Number(right.exact) - Number(left.exact) ||
    (right.row.updatedAt ?? 0) - (left.row.updatedAt ?? 0);
  const messageKeys = new Set(transcriptResult?.results.map((hit) => hit.sessionKey));
  const rowsByKey = new Map(visibleRows.map((row) => [row.key, row] as const));
  const transcriptTitles = new Map<string, string>();
  for (const { derivedTitle, ...row } of transcriptResult?.sessions ?? []) {
    const listed = rowsByKey.get(row.key);
    if (!listed) {
      rowsByKey.set(row.key, row);
    }
    if (
      derivedTitle &&
      (!listed || (listed.sessionId === row.sessionId && row.sessionId && !listed.derivedTitle))
    ) {
      transcriptTitles.set(row.key, derivedTitle);
    }
  }
  const ranked = [...rowsByKey.values()]
    .map((row) => {
      const label = resolveSessionDisplayName(row.key, row);
      const titles = [label, row.label, row.subject];
      const title = match(titles, titles);
      const details = match(
        [
          row.category,
          row.key,
          row.kind,
          row.model,
          row.modelProvider,
          row.owner?.actor.label,
          row.owner?.actor.id,
          row.createdActor?.label,
          row.createdActor?.id,
        ],
        [row.category],
      );
      const found = title.found || details.found;
      return {
        row,
        label,
        exact: title.exact || details.exact,
        titleMatch: title.found,
        found,
        inMessages: messageKeys.has(row.key) && !found,
      };
    })
    .filter(({ row, found, inMessages }) => visibleKeys.has(row.key) || found || inMessages)
    .toSorted(
      (left, right) =>
        Number(left.inMessages) - Number(right.inMessages) || exactThenRecent(left, right),
    );
  if (titleSearch && visibleRows.length > SESSION_SEARCH_LIMIT) {
    let best = -1;
    let fewestWords = Infinity;
    const newest = ranked.findIndex((item) => !item.exact);
    for (const [index, item] of ranked.entries()) {
      if (item.exact || !item.titleMatch) {
        continue;
      }
      const title = normalizeSessionSearchText(item.label);
      const words = title.split(" ").length;
      if (words < fewestWords && ` ${title} `.includes(` ${titleSearch} `)) {
        best = index;
        fewestWords = words;
      }
    }
    if (best >= SESSION_SEARCH_LIMIT && newest + 1 < SESSION_SEARCH_LIMIT) {
      ranked.splice(newest + 1, 0, ...ranked.splice(best, 1));
    }
  }
  if (params.activeId && ranked.length > SESSION_SEARCH_LIMIT) {
    const selected = ranked.findIndex(
      ({ row, titleMatch }) =>
        titleMatch && visibleKeys.has(row.key) && `session-${row.key}` === params.activeId,
    );
    if (selected >= SESSION_SEARCH_LIMIT) {
      ranked[SESSION_SEARCH_LIMIT - 1] = ranked[selected]!;
    }
  }
  const chats: SessionItem[] = [];
  const messages: GatewaySessionRow[] = [];
  for (const { row, titleMatch, inMessages } of ranked) {
    if (chats.length === SESSION_SEARCH_LIMIT) {
      break;
    }
    const derivedTitle = transcriptTitles.get(row.key);
    const session = derivedTitle ? { ...row, derivedTitle } : row;
    if (inMessages) {
      messages.push(session);
    } else {
      chats.push({ ...sessionItem(session, "chats"), titleMatch });
    }
  }
  const archived = (params.archivedRows ?? [])
    .filter((row) => !rowsByKey.has(row.key))
    .map((row) => {
      const label = resolveSessionDisplayName(row.key, row);
      const titles = [label, row.label, row.subject];
      const { exact, found } = match(titles, titles);
      return { row, exact, found };
    })
    .filter(({ found }) => found)
    .toSorted(exactThenRecent)
    .slice(0, ARCHIVED_SESSION_RESULT_LIMIT)
    .map(({ row }) => sessionItem(row, "archived"));
  const extra = indexFirstByKey(params.archivedMessages?.sessions ?? [], (row) => row.key);
  const excerpts = rankMessages(
    [...extra.values()].filter((row) => !rowsByKey.has(row.key)),
    params.archivedMessages,
    params.search,
    ARCHIVED_SESSION_RESULT_LIMIT,
  );
  return [
    ...chats,
    ...archived,
    ...rankMessages(messages, transcriptResult, params.search, SESSION_SEARCH_LIMIT - chats.length),
    ...excerpts,
  ];
}
