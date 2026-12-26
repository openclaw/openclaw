import { escapeRegExp } from "../../shared/regexp.js";
import { tokenizeTranscriptSearchText as tokenize } from "../../shared/session-search-text.js";
import {
  isTranscriptSearchSubstringTerm,
  sessionTranscriptSearchFtsQuery,
} from "./session-transcript-search-policy.js";
import type { SessionTranscriptSearchParams } from "./session-transcript-search.types.js";

export { tokenize };
export type Token = ReturnType<typeof tokenize>[number];
export type Phrase = { text: string; terms: RegExp[] };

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
      return new RegExp(`^${token.term}${prefix && offset === tokens.length - 1 ? "" : "$"}`, "iu");
    }),
  }));
}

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
      const match = new RegExp(escapeRegExp(phrase.text), "iu").exec(text);
      if (match) {
        return [{ start: match.index, end: match.index + match[0].length }];
      }
    }
  }
  return [];
}
