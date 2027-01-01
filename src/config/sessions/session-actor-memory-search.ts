import { createSessionActorMemoryHistoryNavigation } from "./session-actor-memory-history-navigation.js";
import type { SessionActorMemorySearchReads } from "./session-actor-memory-search-contract.js";
import type { SessionActorMemoryStorageContext } from "./session-actor-memory-storage-context.js";
import { extractTranscriptIndexEntry } from "./session-transcript-projection-append.js";
import {
  boundSessionTranscriptSearchSnippet,
  SESSION_SEARCH_APP_SNIPPET_LEAD,
  SESSION_SEARCH_SNIPPET_TOKENS,
  sessionTranscriptSearchLimit,
  transcriptLineAt,
} from "./session-transcript-search-policy.js";
import {
  phraseOffsets,
  tokenize,
  transcriptSearchPhrases,
  type Phrase,
  type Token,
} from "./session-transcript-search-tokens.js";
import type { SessionTranscriptSearchResult } from "./session-transcript-search.types.js";

type SearchInput = SessionActorMemorySearchReads["session.history.search"]["input"];
type SearchRow = SessionTranscriptSearchResult["hits"][number] & {
  text: string;
  tokens: Token[];
  matches: number[][];
  order: number;
};

function rankRows(rows: SearchRow[], phrases: Phrase[]): void {
  const averageLength = rows.reduce((sum, row) => sum + row.tokens.length, 0) / rows.length;
  const inverseFrequency = phrases.map((_, index) => {
    const matching = rows.reduce((sum, row) => sum + Number(row.matches[index]!.length > 0), 0);
    return Math.max(0.000001, Math.log((rows.length - matching + 0.5) / (matching + 0.5)));
  });
  for (const row of rows) {
    const lengthPenalty = 1.2 * (0.25 + (0.75 * row.tokens.length) / averageLength);
    row.score = row.matches.reduce((score, matches, index) => {
      const frequency = matches.length;
      return score + (inverseFrequency[index]! * frequency * 2.2) / (frequency + lengthPenalty);
    }, 0);
  }
}

function lowerBound(offsets: readonly number[], target: number, from = 0): number {
  let low = from;
  let high = offsets.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (offsets[mid]! < target) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  return low;
}

function snippet(
  row: SearchRow,
  phrases: Phrase[],
  includeMatchLines: boolean | undefined,
  lead: number | undefined,
) {
  const { text, tokens } = row;
  const maxStart = Math.max(0, tokens.length - SESSION_SEARCH_SNIPPET_TOKENS);
  let bestStart = 0;
  if (maxStart > 0) {
    const candidates = new Set([0]);
    for (const matches of row.matches) {
      for (const offset of matches) {
        candidates.add(Math.min(maxStart, Math.max(0, offset - SESSION_SEARCH_SNIPPET_TOKENS / 2)));
      }
    }
    let bestScore = -1;
    for (const start of candidates) {
      const end = start + SESSION_SEARCH_SNIPPET_TOKENS;
      let score = 0;
      for (let i = 0; i < row.matches.length; i++) {
        const matches = row.matches[i]!;
        const first = lowerBound(matches, start);
        const after = lowerBound(matches, end - phrases[i]!.terms.length + 1, first);
        if (after > first) {
          score += 1000 + (after - first);
        }
      }
      if (score > bestScore) {
        bestScore = score;
        bestStart = start;
      }
    }
  }
  const end = Math.min(tokens.length, bestStart + SESSION_SEARCH_SNIPPET_TOKENS);
  const startChar = bestStart ? tokens[bestStart]!.start : 0;
  const prefix = bestStart ? " … " : "";
  const excerpt =
    prefix +
    text.slice(startChar, end < tokens.length ? tokens[end - 1]!.end : undefined) +
    (end < tokens.length ? " … " : "");
  if (!includeMatchLines && lead === undefined) {
    return boundSessionTranscriptSearchSnippet(excerpt);
  }
  const ends = new Map<number, number>();
  for (const [i, matches] of row.matches.entries()) {
    for (const offset of matches) {
      const after = offset + phrases[i]!.terms.length;
      if (offset >= bestStart && after <= end) {
        ends.set(offset, Math.max(ends.get(offset) ?? 0, after));
      }
    }
  }
  const shift = prefix.length - startChar;
  const ranges = [...ends]
    .toSorted(([a], [b]) => a - b)
    .map(([from, to]) => ({
      start: tokens[from]!.start + shift,
      end: tokens[to - 1]!.end + shift,
    }));
  return boundSessionTranscriptSearchSnippet(
    excerpt,
    { ranges },
    includeMatchLines ? transcriptLineAt(text, startChar) : undefined,
    undefined,
    lead,
  );
}

export function readSessionActorMemorySearch(
  context: SessionActorMemoryStorageContext,
  input: SearchInput,
): SessionTranscriptSearchResult {
  const phrases = transcriptSearchPhrases(input.query, input.match);
  if (phrases.some((phrase) => phrase.terms.length === 0)) {
    return { hits: [], indexing: false, truncated: false };
  }
  const rows: SearchRow[] = [];
  for (const [sessionKey, state] of context.entries()) {
    for (const window of [...state.historicalWindows.values(), state]) {
      const sessionId = window.hot.entry?.sessionId;
      if (!sessionId) {
        continue;
      }
      const navigation = createSessionActorMemoryHistoryNavigation(window);
      for (const row of navigation.active) {
        const indexed = extractTranscriptIndexEntry(
          row.event,
          row.createdAt ?? window.hot.entry?.updatedAt ?? 0,
        );
        if (!indexed) {
          continue;
        }
        const tokens = tokenize(indexed.text);
        rows.push({
          ...indexed,
          sessionKey,
          sessionId,
          tokens,
          matches: phrases.map((phrase) => [...phraseOffsets(tokens, phrase)]),
          order: row.searchOrder ?? rows.length,
          snippet: "",
          score: 0,
        });
      }
    }
  }
  if (rows.some((row) => row.tokens.length > 0)) {
    rankRows(rows, phrases);
  }
  const selectedKeys = input.sessionKeys?.length ? new Set(input.sessionKeys) : undefined;
  const selected = rows.filter(
    (row) =>
      (!selectedKeys || selectedKeys.has(row.sessionKey)) &&
      (input.sessionId === undefined || row.sessionId === input.sessionId) &&
      (input.role === undefined || row.role === input.role) &&
      row.matches.every((matches) => matches.length > 0),
  );
  selected.sort((left, right) =>
    input.order === "recent"
      ? right.timestamp - left.timestamp || right.order - left.order
      : right.score - left.score ||
        right.timestamp - left.timestamp ||
        (left.messageId < right.messageId ? -1 : left.messageId > right.messageId ? 1 : 0),
  );
  const limit = sessionTranscriptSearchLimit(input.limit);
  const lead = input.match === "prefix" ? SESSION_SEARCH_APP_SNIPPET_LEAD : undefined;
  const hits = selected.slice(0, limit).map((row) => {
    context.get(row.sessionKey);
    return Object.assign(snippet(row, phrases, input.includeMatchLines, lead), {
      sessionKey: row.sessionKey,
      sessionId: row.sessionId,
      messageId: row.messageId,
      role: row.role,
      timestamp: row.timestamp,
      score: row.score,
    });
  });
  return { hits, indexing: false, truncated: selected.length > limit };
}
