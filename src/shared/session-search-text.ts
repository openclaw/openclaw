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
