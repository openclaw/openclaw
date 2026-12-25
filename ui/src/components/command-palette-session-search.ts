import type { SessionsSearchResult } from "../../../packages/gateway-protocol/src/index.js";
import { indexFirstByKey } from "../../../src/shared/dedupe-by-key.ts";
import {
  normalizeSessionSearchLiteral,
  normalizeSessionSearchText,
} from "../../../src/shared/session-search-text.ts";
import type { GatewaySessionRow } from "../api/types.ts";
import type { ApplicationContext } from "../app/context.ts";
import { clampText } from "../lib/format.ts";
import { resolveSessionDisplayName } from "../lib/session-display.ts";
import { SESSION_SEARCH_SCOPE } from "../lib/sessions/session-requests.ts";
import type { CommandPaletteItem } from "./command-palette-catalog-search.ts";

export const SESSION_ACTION_PREFIX = "session:";
const SESSION_SEARCH_LIMIT = 10;
const SESSION_CANDIDATE_LIMIT = 25;
const ARCHIVED_SESSION_RESULT_LIMIT = 3;
export { SESSION_SEARCH_SCOPE };
const SESSION_SEARCH_SNIPPET_MAX_CHARS = 160;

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

type SessionItem = CommandPaletteItem & { titleMatch?: boolean };

export function buildCommandPaletteSessionItems(params: {
  visibleRows: readonly GatewaySessionRow[];
  visibleKeys: ReadonlySet<string>;
  transcriptResult: TranscriptPage | null;
  activeId?: string | null;
  archivedRows?: readonly GatewaySessionRow[];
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
  const transcriptHitByKey = indexFirstByKey(
    transcriptResult?.results ?? [],
    (hit) => hit.sessionKey,
  );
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
      const transcriptHit = transcriptHitByKey.get(row.key);
      return {
        row,
        label,
        exact: title.exact || details.exact,
        titleMatch: title.found,
        found,
        inMessages: Boolean(transcriptHit) && !found,
        transcriptHit,
      };
    })
    .filter(({ row, found, transcriptHit }) => visibleKeys.has(row.key) || found || transcriptHit)
    .toSorted(
      (left, right) =>
        Number(left.inMessages) - Number(right.inMessages) ||
        (left.inMessages
          ? (right.transcriptHit?.score ?? 0) - (left.transcriptHit?.score ?? 0)
          : 0) ||
        exactThenRecent(left, right),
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
  const live = ranked
    .slice(0, SESSION_SEARCH_LIMIT)
    .map<SessionItem>(({ row, label, titleMatch, inMessages, transcriptHit }) => {
      const derivedTitle = transcriptTitles.get(row.key);
      const session = derivedTitle ? { ...row, derivedTitle } : row;
      return {
        id: `session-${row.key}`,
        label: derivedTitle ? resolveSessionDisplayName(row.key, session) : label,
        icon: "messageSquare",
        category: inMessages ? "messages" : "chats",
        titleMatch,
        messageHit: inMessages ? transcriptHit : undefined,
        action: `${SESSION_ACTION_PREFIX}${row.key}`,
        session,
        description:
          inMessages && transcriptHit
            ? clampText(
                transcriptHit.snippet.replace(/\s+/gu, " ").trim(),
                SESSION_SEARCH_SNIPPET_MAX_CHARS,
              )
            : undefined,
      };
    });
  const archived = (params.archivedRows ?? [])
    .filter((row) => !rowsByKey.has(row.key))
    .map((row) => {
      const label = resolveSessionDisplayName(row.key, row);
      const titles = [label, row.label, row.subject];
      const { exact, found } = match(titles, titles);
      return { row, label, exact, found };
    })
    .filter(({ found }) => found)
    .toSorted(exactThenRecent)
    .slice(0, ARCHIVED_SESSION_RESULT_LIMIT)
    .map(({ row, label }) => chatItem(row, label, "archived"));
  return [...live, ...archived];
}

export function relatedChatItems(rows: readonly GatewaySessionRow[]) {
  return rows.map((row) => chatItem(row, resolveSessionDisplayName(row.key, row), "related"));
}

function chatItem(
  row: GatewaySessionRow,
  label: string,
  category: "related" | "archived",
): CommandPaletteItem {
  return {
    id: `session-${row.key}`,
    label,
    icon: "messageSquare",
    category,
    action: `${SESSION_ACTION_PREFIX}${row.key}`,
    session: row,
  };
}
