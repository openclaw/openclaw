import type { SessionsSearchResult } from "../../../packages/gateway-protocol/src/index.js";
import { isTranscriptSearchSubstringTerm } from "../../../src/config/sessions/session-transcript-search-policy.ts";
import {
  phraseOffsets,
  transcriptSearchPhrases,
} from "../../../src/config/sessions/session-transcript-search-tokens.ts";
import { indexFirstByKey } from "../../../src/shared/dedupe-by-key.ts";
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
const EXCERPT_LEAD_COLUMNS = 40;
const EXCERPT_ROW_COLUMNS = { wide: 200, narrow: 64 };
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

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

type TranscriptPage = SessionsSearchResult & {
  sessions: readonly GatewaySessionRow[];
  recovered?: boolean;
};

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
  const titleSearch = titles(prefixes[0]!).catch(() => null);
  const responses: Array<TranscriptPage | null> = [];
  for (const prefix of prefixes) {
    responses.push(await messages(prefix));
  }
  const listed = await titleSearch;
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
      recovered: true,
    },
  };
}

function columns(grapheme: string) {
  const code = grapheme.codePointAt(0)!;
  return code >= 0x2e80 || (code >= 0x1100 && code < 0x1200) ? 2 : 1;
}

function textColumns(text: string) {
  let width = 0;
  for (const { segment } of graphemes.segment(text)) {
    width += columns(segment);
  }
  return width;
}

function firstRecoveredMatch(text: string, query: string) {
  const terms = normalizeSessionSearchText(query).split(" ");
  for (const { index, 0: word } of text.matchAll(/[^\p{P}\s]+/gu)) {
    const normalized = normalizeSessionSearchText(word);
    const term = terms.find((candidate) => matchesWord(normalized, candidate));
    if (term) {
      return { start: index, end: index + Math.min(word.length, term.length + 1) };
    }
  }
  return undefined;
}

function firstMessageMatch(text: string, query: string) {
  const tokens = tokenizeTranscriptSearchText(text);
  const matches: { start: number; end: number }[] = [];
  for (const phrase of transcriptSearchPhrases(query, "prefix")) {
    const [offset] = phraseOffsets(tokens, phrase);
    if (offset !== undefined) {
      const { start } = tokens[offset]!;
      const { end } = tokens[offset + phrase.terms.length - 1]!;
      matches.push({ start, end: Math.min(end, start + phrase.text.length) });
    }
    if (isTranscriptSearchSubstringTerm(phrase.text)) {
      for (const form of ["NFC", "NFD"]) {
        const match = matchQuery(text, phrase.text.normalize(form));
        if (match) {
          matches.push({ start: match.index, end: match.index + match[0].length });
        }
      }
    }
  }
  return matches.toSorted((left, right) => left.start - right.start)[0];
}

function messageExcerpts(snippet: string, query: string, recovered?: boolean) {
  const text = snippet.replace(/\s+/gu, " ").trim();
  const opening = clampText(text, SESSION_SEARCH_SNIPPET_MAX_CHARS);
  const match = (recovered ? firstRecoveredMatch : firstMessageMatch)(text, query);
  const excerpt = (room: number) => {
    const shown = opening === text ? text.length : opening.length - 1;
    if (!match || (match.end <= shown && textColumns(text.slice(0, match.end)) <= room)) {
      return opening;
    }
    let lead = Math.min(
      EXCERPT_LEAD_COLUMNS,
      room - textColumns(text.slice(match.start, match.end)),
    );
    let start = match.start;
    for (const { segment, index } of [...graphemes.segment(text.slice(0, start))].toReversed()) {
      lead -= columns(segment);
      if (lead < 0 || match.end - index > SESSION_SEARCH_SNIPPET_MAX_CHARS - 2) {
        break;
      }
      start = index;
    }
    const space = text.indexOf(" ", Math.max(0, start - 1));
    if (start > 0 && space >= 0 && space < match.start) {
      start = space + 1;
    }
    return start > 0
      ? clampText(`…${text.slice(start)}`, SESSION_SEARCH_SNIPPET_MAX_CHARS)
      : opening;
  };
  return {
    description: excerpt(EXCERPT_ROW_COLUMNS.wide),
    narrowDescription: excerpt(EXCERPT_ROW_COLUMNS.narrow),
  };
}

type SessionItem = CommandPaletteItem & {
  titleMatch?: boolean;
  session: GatewaySessionRow;
};

function sessionItem(
  session: GatewaySessionRow,
  category: "chats" | "archived" | "messages",
  message?: { hit: NonNullable<SessionItem["messageHit"]>; query: string; recovered?: boolean },
): SessionItem {
  return {
    id: `${category === "archived" ? "archive" : "session"}-${session.key}`,
    label: resolveSessionDisplayName(session.key, session),
    icon: "messageSquare",
    category,
    messageHit: message?.hit,
    action: `${SESSION_ACTION_PREFIX}${session.key}`,
    session,
    ...(message && messageExcerpts(message.hit.snippet, message.query, message.recovered)),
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
    .map(({ row, hit }) => sessionItem(row, "messages", { hit, query, recovered: page.recovered }));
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
