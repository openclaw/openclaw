import { escapeRegExp } from "../../shared/regexp.js";
import {
  isTranscriptSearchSubstringTerm,
  sessionTranscriptSearchFtsQuery,
} from "./session-transcript-search-policy.js";
import type { SessionTranscriptSearchParams } from "./session-transcript-search.types.js";

export type Token = { term: string; start: number; end: number };
export type Phrase = { text: string; terms: RegExp[] };

/** Runtime Unicode approximates the native tokenizer; keep offsets in the original spelling. */
export function tokenize(text: string): Token[] {
  return [...text.matchAll(/[\p{L}\p{N}\p{Co}][\p{L}\p{N}\p{Co}\p{M}]*/gu)].map((match) => ({
    // As with unicode61, Latin accents do not affect matching. Other scripts keep theirs.
    term: match[0].normalize("NFD").replace(/(\p{Script=Latin})\p{M}+/gu, "$1"),
    start: match.index,
    end: match.index + match[0].length,
  }));
}

export function* phraseOffsets(tokens: Token[], phrase: Phrase): Generator<number> {
  if (!phrase.terms.length) {
    return;
  }
  for (let start = 0; start + phrase.terms.length <= tokens.length; start++) {
    if (phrase.terms.every((term, offset) => term.test(tokens[start + offset]!.term))) {
      yield start;
    }
  }
}

export function transcriptSearchPhrases(
  query: string,
  match?: SessionTranscriptSearchParams["match"],
): Phrase[] {
  return sessionTranscriptSearchFtsQuery(query, match).clauses.map(({ text, prefix }) => ({
    text,
    terms: tokenize(text).map((token, offset, tokens) => {
      // Tokens contain only Unicode letters, numbers, private-use characters and marks.
      return new RegExp(`^${token.term}${prefix && offset === tokens.length - 1 ? "" : "$"}`, "iu");
    }),
  }));
}

/** Match original spelling case-insensitively without stripping accents or shifting source offsets. */
export function transcriptLiteralPattern(term: string): RegExp {
  return new RegExp(escapeRegExp(term), "iu");
}

// Locate one complete query phrase in the already bounded Gateway excerpt, not in the transcript.
export function snippetMatchRanges(text: string, phrases: Phrase[]) {
  const tokens = tokenize(text);
  for (const phrase of phrases) {
    const [start] = phraseOffsets(tokens, phrase);
    if (start !== undefined) {
      return [{ start: tokens[start]!.start, end: tokens[start + phrase.terms.length - 1]!.end }];
    }
  }
  for (const phrase of phrases) {
    if (isTranscriptSearchSubstringTerm(phrase.text)) {
      const match = transcriptLiteralPattern(phrase.text).exec(text);
      if (match) {
        return [{ start: match.index, end: match.index + match[0].length }];
      }
    }
  }
  return [];
}
