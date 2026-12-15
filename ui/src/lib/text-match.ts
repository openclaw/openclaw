import { escapeRegExp } from "../../../src/shared/regexp.ts";
import { foldSearchCase } from "../../../src/shared/search-case.ts";

export function matchQuery(text: string, query: string): RegExpExecArray | null {
  const needle = query.trim();
  return needle ? new RegExp(escapeRegExp(needle), "iu").exec(text) : null;
}

export const foldSearchText = (value: string) =>
  foldSearchCase(value.normalize("NFD").replace(/\p{M}/gu, "").toLocaleLowerCase());

export function matchFoldedQuery(text: string, query: string) {
  const needle = foldSearchText(query.trim());
  const index = needle ? foldSearchText(text).indexOf(needle) : -1;
  if (index < 0) {
    return null;
  }
  const foldedLength = (end: number) => foldSearchText(text.slice(0, end)).length;
  let start = 0;
  while (foldedLength(start + 1) <= index) {
    start += 1;
  }
  let end = start;
  while (foldedLength(end) < index + needle.length) {
    end += 1;
  }
  end += /^\p{M}*/u.exec(text.slice(end))![0].length;
  return { start, end };
}

export function phraseQueryPattern(query: string): RegExp | null {
  const words = query.trim().normalize("NFC").split(/\s+/u).filter(Boolean);
  return words.length > 0 ? new RegExp(words.map(escapeRegExp).join("\\s+"), "giu") : null;
}
