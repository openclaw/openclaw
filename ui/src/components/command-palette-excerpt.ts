import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import {
  phraseOffsets,
  transcriptSearchPhrases,
} from "../../../src/config/sessions/session-transcript-search-tokens.ts";
import { escapeRegExp } from "../../../src/shared/regexp.ts";
import {
  normalizeSessionSearchText,
  tokenizeTranscriptSearchText,
} from "../../../src/shared/session-search-text.ts";
import { clampText } from "../lib/format.ts";
import { matchesWord } from "./command-palette-session-search.ts";

const EXCERPT_MAX_CHARS = 160;
const EXCERPT_LEAD_CHARS = 20;
const SEARCH_QUERY_MAX_CHARS = 4096;
const SUBSTRING_TERM_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

type TextRange = { start: number; end: number };

function clauseRanges(text: string, query: string, recovered: boolean): TextRange[][] {
  const tokens = tokenizeTranscriptSearchText(text);
  if (recovered) {
    return [...new Set(normalizeSessionSearchText(query).split(" "))].map((term) =>
      tokens.filter(({ start, end }) =>
        matchesWord(normalizeSessionSearchText(text.slice(start, end)), term),
      ),
    );
  }
  return transcriptSearchPhrases(query, "prefix").map((phrase) => {
    const typed = tokenizeTranscriptSearchText(phrase.text).at(-1);
    const ranges = [...phraseOffsets(tokens, phrase)].map((index) => {
      const last = tokens[index + phrase.terms.length - 1]!;
      return {
        start: tokens[index]!.start,
        end: Math.min(last.end, last.start + typed!.end - typed!.start),
      };
    });
    return ranges.length || !SUBSTRING_TERM_RE.test(phrase.text)
      ? ranges
      : [...text.matchAll(new RegExp(escapeRegExp(phrase.text), "giu"))].map((match) => ({
          start: match.index,
          end: match.index + match[0].length,
        }));
  });
}

export function findExcerptMatches(text: string, query: string, recovered = false) {
  if (!query.trim() || query.length > SEARCH_QUERY_MAX_CHARS) {
    return { complete: false, ranges: [] };
  }
  const clauses = clauseRanges(text, query, recovered);
  const hits = clauses
    .flatMap((ranges, clause) => ranges.map(({ start, end }) => ({ clause, start, end })))
    .toSorted((left, right) => left.start - right.start);
  const latest = new Map<number, TextRange>();
  const windows: TextRange[] = [];
  for (const { clause, start, end } of hits) {
    latest.set(clause, { start, end });
    if (latest.size === clauses.length) {
      const parts = [...latest.values()];
      windows.push({
        start: Math.min(...parts.map((part) => part.start)),
        end: Math.max(...parts.map((part) => part.end)),
      });
    }
  }
  return windows.length ? { complete: true, ranges: windows } : { complete: false, ranges: hits };
}

export function cropExcerpt(text: string, query: string, recovered = false) {
  const { complete, ranges } = findExcerptMatches(text, query, recovered);
  if (!ranges.length) {
    return null;
  }
  const match = complete
    ? ranges.reduce((best, next) => (next.end - next.start < best.end - best.start ? next : best))
    : ranges[0]!;
  const room = EXCERPT_MAX_CHARS - (match.end - match.start) - (match.end < text.length ? 1 : 0);
  const marker = "… ".slice(0, Math.max(0, room));
  const lead = Math.max(0, Math.min(EXCERPT_LEAD_CHARS, room - marker.length));
  let start = Math.max(0, match.start - lead);
  if (start > 0 && text[start - 1] !== " ") {
    const space = text.indexOf(" ", start);
    if (space >= 0 && space < match.start) {
      start = space + 1;
    }
  }
  return {
    complete,
    text: clampText(start > 0 ? marker + sliceUtf16Safe(text, start) : text, EXCERPT_MAX_CHARS),
  };
}
