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
import { findRecoveredWords } from "./command-palette-session-search.ts";

const EXCERPT_MAX_CHARS = 160;
const EXCERPT_CONTEXT_CHARS = 24;
const GAP_MARKER = " … ";
const SEARCH_QUERY_MAX_CHARS = 4096;

type TextRange = { start: number; end: number };
type ExcerptMatch = TextRange & { parts: TextRange[] };

function matchedEnd(
  text: string,
  word: TextRange,
  typedLength: number,
  normalize: (prefix: string) => string,
) {
  if (word.end - word.start <= EXCERPT_CONTEXT_CHARS) {
    return word.end;
  }
  let end = word.start;
  for (const [letter] of text
    .slice(word.start, word.end)
    .matchAll(/\P{M}[\p{M}\u1160-\u11ff]*/gu)) {
    if (normalize(text.slice(word.start, end)).length >= typedLength) {
      break;
    }
    end += letter.length;
  }
  return end;
}

function clauseMatches(text: string, query: string, recovered: boolean): TextRange[][][] {
  if (!query.trim() || query.length > SEARCH_QUERY_MAX_CHARS) {
    return [];
  }
  if (recovered) {
    return [...new Set(normalizeSessionSearchText(query).split(" "))].map((term) =>
      findRecoveredWords(text, term).map((word) => [
        {
          start: word.start,
          end: matchedEnd(text, word, term.length + 1, normalizeSessionSearchText),
        },
      ]),
    );
  }
  const tokens = tokenizeTranscriptSearchText(text);
  const phrases = new Map(
    transcriptSearchPhrases(query, "prefix")
      .filter((phrase) => phrase.terms.length > 0)
      .toReversed()
      .map((phrase) => [phrase.text.toLowerCase(), phrase]),
  );
  return [...phrases.values()].map((phrase) => {
    const normalize = (value: string) => tokenizeTranscriptSearchText(value).at(-1)?.term ?? "";
    const words = [...phraseOffsets(tokens, phrase)].map((index) => {
      const last = index + phrase.terms.length - 1;
      return tokens.slice(index, last + 1).map((word, offset) => ({
        start: word.start,
        end:
          index + offset < last
            ? word.end
            : matchedEnd(text, word, normalize(phrase.text).length, normalize),
      }));
    });
    const inside = isTranscriptSearchSubstringTerm(phrase.text)
      ? text.matchAll(new RegExp(escapeRegExp(phrase.text), "giu"))
      : [];
    return words.concat(
      Array.from(inside, ({ index, 0: match }) => [{ start: index, end: index + match.length }]),
    );
  });
}

function toMatch(ranges: TextRange[]): ExcerptMatch {
  const parts = ranges.toSorted((left, right) => left.start - right.start);
  return { start: parts[0]!.start, end: Math.max(...parts.map((part) => part.end)), parts };
}

export function missingClauses(text: string, query: string, recovered = false): number[] {
  return clauseMatches(text, query, recovered).flatMap((found, clause) =>
    found.length ? [] : [clause],
  );
}

export function findExcerptMatches(
  text: string,
  query: string,
  recovered = false,
): { missing: number; matches: ExcerptMatch[] } {
  const clauses = clauseMatches(text, query, recovered);
  const missing = clauses.filter((found) => !found.length).length;
  const hits = clauses
    .flatMap((found, clause) => found.map((parts) => ({ clause, parts })))
    .toSorted((left, right) => left.parts[0]!.start - right.parts[0]!.start);
  const latest = new Map<number, TextRange[]>();
  const windows: ExcerptMatch[] = [];
  for (const { clause, parts } of hits) {
    latest.set(clause, parts);
    if (latest.size === clauses.length - missing) {
      windows.push(toMatch([...latest.values()].flat()));
    }
  }
  return { missing, matches: windows };
}

function joinSpans(text: string, spans: TextRange[], maxGap: number) {
  let joined = "";
  let end = spans[0]!.start;
  for (const span of spans) {
    joined += span.start - end > maxGap ? GAP_MARKER : text.slice(end, span.start);
    joined += text.slice(span.start, span.end);
    end = span.end;
  }
  return joined;
}

export function cropExcerpt(
  text: string,
  query: string,
  recovered = false,
  contextChars = EXCERPT_CONTEXT_CHARS,
) {
  const { missing, matches } = findExcerptMatches(text, query, recovered);
  if (!matches.length) {
    return null;
  }
  const {
    start: matchStart,
    end,
    parts,
  } = matches.reduce((best, next) => (next.end - next.start < best.end - best.start ? next : best));
  const spans: TextRange[] = [];
  for (const part of parts) {
    const previous = spans.at(-1);
    if (previous && part.start - previous.end <= GAP_MARKER.length) {
      previous.end = Math.max(previous.end, part.end);
    } else {
      spans.push({ ...part });
    }
  }
  const context = Math.floor(contextChars / spans.length);
  let matched = joinSpans(text, spans, context);
  if (matched.length >= EXCERPT_MAX_CHARS) {
    matched = joinSpans(text, spans, GAP_MARKER.length);
  }
  const limit = Math.max(EXCERPT_MAX_CHARS, matched.length);
  const room = limit - matched.length - (end < text.length ? 1 : 0);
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
  const marker = contextChars
    ? (text[start - 1] === " " ? "… " : "…").slice(0, Math.max(0, room))
    : "";
  const excerpt = (start > 0 ? marker : "") + before + matched;
  return {
    missing,
    text: excerpt.length === limit ? excerpt : clampText(excerpt + text.slice(end), limit),
  };
}
