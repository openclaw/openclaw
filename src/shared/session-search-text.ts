import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { foldSearchCase } from "./search-case.js";

export function normalizeSessionSearchLiteral(value: unknown): string {
  return foldSearchCase(normalizeOptionalString(value) ?? "");
}

export function normalizeSessionSearchText(value: unknown): string {
  return normalizeSessionSearchTitleFromLiteral(normalizeSessionSearchLiteral(value));
}

export function normalizeSessionSearchTitleFromLiteral(literal: string): string {
  return literal
    .normalize("NFC")
    .replace(/[\p{P}\s]+/gu, " ")
    .trim();
}

export function tokenizeTranscriptSearchText(text: string) {
  return [...text.matchAll(/[\p{L}\p{N}\p{Co}][\p{L}\p{N}\p{Co}\p{M}]*/gu)].map((match) => ({
    term: match[0].normalize("NFD").replace(/(\p{Script=Latin})\p{M}+/gu, "$1"),
    start: match.index,
    end: match.index + match[0].length,
  }));
}
