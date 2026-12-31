import { sliceUtf16Safe, truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { TextQuery } from "../../infra/database-engine/text-contract.js";
import type {
  SessionTranscriptSearchParams,
  SessionTranscriptSearchResult,
} from "./session-transcript-search.types.js";

export const SESSION_SEARCH_SNIPPET_TOKENS = 48;
export const SESSION_SEARCH_MATCH_MARKERS = { start: "\u0001", end: "A" } as const;
export const SESSION_SEARCH_SNIPPET_MAX_CHARS = 500;
export const SESSION_SEARCH_COLD_FILTER_BATCH_SIZE = 1_024;
export const SESSION_SEARCH_SCAN_WINDOW = 2_000;
export const SESSION_SEARCH_OTHER_FORKS_MAX = 50;
const SEARCH_LIMIT_MAX = 25;
const SEARCH_QUERY_MAX_CHARS = 4096;

export function validateSessionTranscriptSearchQuery(input: string): string {
  const query = input.trim();
  if (!query) {
    throw new Error("query must not be empty");
  }
  if (query.length > SEARCH_QUERY_MAX_CHARS) {
    throw new Error(`query must not exceed ${SEARCH_QUERY_MAX_CHARS} characters`);
  }
  return query;
}

function sessionTranscriptSearchTerms(input: string): string[] {
  return validateSessionTranscriptSearchQuery(input).split(/\s+/u);
}

export function sessionTranscriptSearchFtsQuery(
  query: string,
  match: SessionTranscriptSearchParams["match"],
) {
  return {
    kind: "all",
    clauses: sessionTranscriptSearchTerms(query).map((text, index, tokens) => ({
      kind: "phrase",
      text,
      prefix: match === "prefix" && index === tokens.length - 1,
    })),
  } satisfies TextQuery;
}

export function isTranscriptSearchSubstringTerm(term: string): boolean {
  return /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(term);
}

export function sessionTranscriptSearchLimit(limit?: number): number {
  return Math.min(Math.max(1, limit ?? 10), SEARCH_LIMIT_MAX);
}

type MatchRange = { start: number; end: number };

function sqliteMatchRanges(plain: string, marked: string, all: boolean): MatchRange[] {
  const ranges: MatchRange[] = [];
  let source = 0;
  let annotated = 0;
  while (source < plain.length) {
    if (plain[source] === marked[annotated]) {
      source++;
      annotated++;
      continue;
    }
    const start = source;
    if (marked[annotated] !== SESSION_SEARCH_MATCH_MARKERS.start) {
      return [];
    }
    annotated++;
    while (source < plain.length && plain[source] === marked[annotated]) {
      source++;
      annotated++;
    }
    if (source === start || marked[annotated] !== SESSION_SEARCH_MATCH_MARKERS.end) {
      return [];
    }
    ranges.push({ start, end: source });
    annotated++;
    if (!all) {
      break;
    }
  }
  return ranges;
}

export function transcriptLineAt(text: string, offset: number): number {
  let line = 0;
  for (let i = 0; i < offset; i++) {
    if (text.charCodeAt(i) === 10) {
      line++;
    }
  }
  return line;
}

export function boundSessionTranscriptSearchSnippet(
  text: string,
  focus?:
    | { scalarPosition: number; term: string }
    | { markedSnippet: string }
    | { ranges: MatchRange[] },
  firstLine?: number,
  maxChars = SESSION_SEARCH_SNIPPET_MAX_CHARS,
): Pick<SessionTranscriptSearchResult["hits"][number], "snippet" | "matchLines"> {
  const scalar = focus && "scalarPosition" in focus ? focus : undefined;
  let ranges: MatchRange[] = [];
  if (scalar) {
    let start = 0;
    let position = 1;
    for (const value of text) {
      if (position++ === scalar.scalarPosition) {
        break;
      }
      start += value.length;
    }
    ranges = [{ start, end: start + scalar.term.toLowerCase().length }];
  } else if (
    focus &&
    "markedSnippet" in focus &&
    (firstLine !== undefined || text.length > maxChars)
  ) {
    ranges = sqliteMatchRanges(text, focus.markedSnippet, firstLine !== undefined);
  } else if (focus && "ranges" in focus) {
    ranges = focus.ranges;
  }
  const first = ranges[0];
  const prefix = first && first.end - first.start <= maxChars - 2 ? "… " : "";
  const start =
    first && (scalar || first.end > maxChars)
      ? Math.min(first.start, Math.max(0, first.start - 160, first.end - maxChars + prefix.length))
      : 0;
  const source = start > 0 ? sliceUtf16Safe(text, start) : text;
  const displayed = start > 0 ? prefix + source : source;
  const visible = truncateUtf16Safe(displayed, maxChars);
  const snippet = visible.length < displayed.length ? visible + "…" : visible;
  if (
    firstLine === undefined ||
    !first ||
    (scalar && text.slice(first.start, first.end) !== scalar.term)
  ) {
    return { snippet };
  }
  const from = text.length - source.length;
  const until = from + visible.length - (displayed.length - source.length);
  let cursor = 0;
  let line = firstLine;
  const lines = new Set<number>();
  for (const range of ranges) {
    const left = Math.max(cursor, from, range.start);
    const right = Math.min(until, range.end);
    if (left >= right) {
      continue;
    }
    for (; cursor < right; cursor++) {
      if (text.charCodeAt(cursor) === 10) {
        line++;
      } else if (cursor >= left) {
        lines.add(line);
        if (lines.size === SESSION_SEARCH_SNIPPET_TOKENS) {
          return { snippet, matchLines: [...lines] };
        }
      }
    }
  }
  return lines.size ? { snippet, matchLines: [...lines] } : { snippet };
}

type OrderedSearchHit = Pick<
  SessionTranscriptSearchResult["hits"][number],
  "score" | "timestamp" | "sessionKey"
> & { messageId?: string };

export function compareSessionTranscriptSearchHits(
  left: OrderedSearchHit,
  right: OrderedSearchHit,
): number {
  return (
    right.score - left.score ||
    right.timestamp - left.timestamp ||
    left.sessionKey.localeCompare(right.sessionKey) ||
    (left.messageId ?? "").localeCompare(right.messageId ?? "")
  );
}

export function takeSessionSpreadSearchHits<Hit>(
  ordered: readonly Hit[],
  limit: number,
  sessionOf: (hit: Hit) => unknown,
): Hit[] {
  const seen = new Map<unknown, number>();
  return ordered
    .map((hit, index) => {
      const session = sessionOf(hit);
      const repeat = seen.get(session) ?? 0;
      seen.set(session, repeat + 1);
      return { hit, index, repeat };
    })
    .toSorted((left, right) => left.repeat - right.repeat || left.index - right.index)
    .slice(0, limit)
    .toSorted((left, right) => left.index - right.index)
    .map(({ hit }) => hit);
}
