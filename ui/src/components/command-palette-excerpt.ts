import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { isTranscriptSearchSubstringTerm } from "../../../src/config/sessions/session-transcript-search-policy.ts";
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
const EXCERPT_CONTEXT_CHARS = 24;
const SEARCH_QUERY_MAX_CHARS = 4096;

type TextRange = { start: number; end: number };
type ExcerptMatch = TextRange & { parts: TextRange[] };

function matchedEnd(text: string, word: TextRange, typedLength: number) {
  if (word.end - word.start <= EXCERPT_CONTEXT_CHARS) {
    return word.end;
  }
  let end = word.start;
  let length = 0;
  for (const [letter] of text.slice(word.start, word.end).matchAll(/\P{M}\p{M}*/gu)) {
    if (length >= typedLength) {
      break;
    }
    length += tokenizeTranscriptSearchText(letter)[0]!.term.length;
    end += letter.length;
  }
  return end;
}

function clauseRanges(text: string, query: string, recovered: boolean): TextRange[][] {
  const tokens = tokenizeTranscriptSearchText(text);
  if (recovered) {
    return [...new Set(normalizeSessionSearchText(query).split(" "))].map((term) =>
      tokens.filter(({ start, end }) =>
        matchesWord(normalizeSessionSearchText(text.slice(start, end)), term),
      ),
    );
  }
  const phrases = new Map(
    transcriptSearchPhrases(query, "prefix")
      .filter((phrase) => phrase.terms.length > 0)
      .toReversed()
      .map((phrase) => [phrase.text.toLowerCase(), phrase]),
  );
  return [...phrases.values()].map((phrase) => {
    const typed = tokenizeTranscriptSearchText(phrase.text).at(-1);
    const words = [...phraseOffsets(tokens, phrase)].map((index) => ({
      start: tokens[index]!.start,
      end: matchedEnd(text, tokens[index + phrase.terms.length - 1]!, typed!.term.length),
    }));
    const inside = isTranscriptSearchSubstringTerm(phrase.text)
      ? text.matchAll(new RegExp(escapeRegExp(phrase.text), "giu"))
      : [];
    return words.concat(
      Array.from(inside, ({ index, 0: match }) => ({ start: index, end: index + match.length })),
    );
  });
}

export function findExcerptMatches(
  text: string,
  query: string,
  recovered = false,
): { complete: boolean; matches: ExcerptMatch[] } {
  if (!query.trim() || query.length > SEARCH_QUERY_MAX_CHARS) {
    return { complete: false, matches: [] };
  }
  const clauses = clauseRanges(text, query, recovered);
  const hits = clauses
    .flatMap((ranges, clause) => ranges.map(({ start, end }) => ({ clause, start, end })))
    .toSorted((left, right) => left.start - right.start);
  const latest = new Map<number, TextRange>();
  const windows: ExcerptMatch[] = [];
  for (const { clause, start, end } of hits) {
    latest.set(clause, { start, end });
    if (latest.size === clauses.length) {
      const parts = [...latest.values()].toSorted((left, right) => left.start - right.start);
      windows.push({
        start: parts[0]!.start,
        end: Math.max(...parts.map((part) => part.end)),
        parts,
      });
    }
  }
  return windows.length
    ? { complete: true, matches: windows }
    : {
        complete: false,
        matches: hits.map(({ start, end }) => ({ start, end, parts: [{ start, end }] })),
      };
}

export function cropExcerpt(text: string, query: string, recovered = false) {
  const { complete, matches } = findExcerptMatches(text, query, recovered);
  if (!matches.length) {
    return null;
  }
  const { start: matchStart, parts } = complete
    ? matches.reduce((best, next) => (next.end - next.start < best.end - best.start ? next : best))
    : matches[0]!;
  const context = Math.floor(EXCERPT_CONTEXT_CHARS / parts.length);
  let matched = "";
  let end = matchStart;
  for (const part of parts) {
    const gap = part.start - end;
    matched += gap > context ? " … " : text.slice(end, Math.max(end, part.start));
    matched += text.slice(Math.max(end, part.start), Math.max(end, part.end));
    end = Math.max(end, part.end);
  }
  const room = EXCERPT_MAX_CHARS - matched.length - (end < text.length ? 1 : 0);
  const lead = Math.max(0, Math.min(context, room - 2));
  let start = Math.max(0, matchStart - lead);
  if (start > 0 && text[start - 1] !== " ") {
    const space = text.indexOf(" ", start);
    if (space >= 0 && space < matchStart) {
      start = space + 1;
    }
  }
  const unbroken = matchStart - text.lastIndexOf(" ", matchStart - 1) - 1;
  if (start > 0 && unbroken > EXCERPT_CONTEXT_CHARS / 2) {
    start = Math.max(start, matchStart - EXCERPT_CONTEXT_CHARS / 2);
  }
  const before = sliceUtf16Safe(text, start, matchStart);
  const marker = (text[start - 1] === " " ? "… " : "…").slice(0, Math.max(0, room));
  const excerpt = (start > 0 ? marker : "") + before + matched;
  return {
    complete,
    text:
      excerpt.length === EXCERPT_MAX_CHARS
        ? excerpt
        : clampText(excerpt + text.slice(end), EXCERPT_MAX_CHARS),
  };
}
