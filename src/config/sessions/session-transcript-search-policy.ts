import { sliceUtf16Safe, truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { TextQuery } from "../../infra/database-engine/text-contract.js";
import type {
  SessionTranscriptSearchParams,
  SessionTranscriptSearchResult,
} from "./session-transcript-search.types.js";

export const SESSION_SEARCH_SNIPPET_TOKENS = 48;
// A control cannot start a unicode61 token, and an ASCII letter immediately after
// its last character would still be part of the token. Both insertions therefore
// differ from the plain excerpt at the boundary, even if it contains these bytes.
export const SESSION_SEARCH_MATCH_MARKERS = { start: "\u0001", end: "A" } as const;
export const SESSION_SEARCH_SNIPPET_MAX_CHARS = 500;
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

/** Each whitespace term is one literal phrase; only its final token may be a prefix. */
function sessionTranscriptSearchTerms(input: string): string[] {
  return validateSessionTranscriptSearchQuery(input).split(/\s+/u);
}

export function sessionTranscriptSearchFtsQuery(
  query: string,
  match: SessionTranscriptSearchParams["match"],
) {
  // Implicit AND lets FTS5 discard empty phrases using its own tokenizer.
  return {
    kind: "all",
    clauses: sessionTranscriptSearchTerms(query).map((text, index, tokens) => ({
      kind: "phrase",
      text,
      prefix: match === "prefix" && index === tokens.length - 1,
    })),
  } satisfies TextQuery;
}

export const TRANSCRIPT_CJK_RUN =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;

export function isTranscriptSearchSubstringTerm(term: string): boolean {
  return term.search(TRANSCRIPT_CJK_RUN) >= 0;
}

export function sessionTranscriptSearchLimit(limit?: number): number {
  return Math.min(Math.max(1, limit ?? 10), SEARCH_LIMIT_MAX);
}

type MatchRange = { start: number; end: number };

/** Compare rather than split on marker strings: source prose can contain either marker. */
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
    // The start marker cannot be the first character of a token, and the end
    // marker cannot immediately follow a token in the unmarked text (see above).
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

/** Count line feeds without materializing the (possibly long) omitted prefix as an array. */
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
    | { literalRange: MatchRange }
    | { markedSnippet: string }
    | { ranges: MatchRange[] },
  firstLine?: number,
  maxChars = SESSION_SEARCH_SNIPPET_MAX_CHARS,
): Pick<SessionTranscriptSearchResult["hits"][number], "snippet" | "matchLines"> {
  const scalar = focus && "scalarPosition" in focus ? focus : undefined;
  const literalRange = focus && "literalRange" in focus ? focus.literalRange : undefined;
  let ranges: MatchRange[] = [];
  if (scalar) {
    // Positions from instr/strpos count Unicode scalars, not UTF-16 units.
    let start = 0;
    let position = 1;
    for (const value of text) {
      if (position++ === scalar.scalarPosition) {
        break;
      }
      start += value.length;
    }
    ranges = [{ start, end: start + scalar.term.toLowerCase().length }];
  } else if (literalRange) {
    ranges = [literalRange];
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
    first && (scalar || literalRange || first.end > maxChars)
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
