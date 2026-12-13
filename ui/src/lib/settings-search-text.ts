import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { foldSearchCase } from "../../../src/shared/search-case.js";
import { i18n } from "../i18n/index.ts";

let settingsSearchSegmenterLocale = "";
let settingsSearchSegmenter: Intl.Segmenter | null = null;

function settingsSearchHasWordPrefix(value: string, query: string): boolean {
  const locale = i18n.getLocale();
  if (!settingsSearchSegmenter || settingsSearchSegmenterLocale !== locale) {
    settingsSearchSegmenterLocale = locale;
    settingsSearchSegmenter = new Intl.Segmenter(locale, { granularity: "word" });
  }
  for (const segment of settingsSearchSegmenter.segment(value)) {
    if (segment.isWordLike !== false && segment.segment.startsWith(query)) {
      return true;
    }
  }
  return false;
}

function normalizeSettingsSearchText(value: string): string {
  return foldSearchCase(normalizeLowercaseStringOrEmpty(value)).normalize("NFC");
}

/** Lower ranks first: exact title, title prefix, title match, then no title match. */
export function settingsSearchTitleRank(titles: readonly string[], query: string): number {
  const normalizedQuery = normalizeSettingsSearchText(query);
  const candidates = titles.map(normalizeSettingsSearchText);
  if (candidates.includes(normalizedQuery)) {
    return 0;
  }
  if (candidates.some((title) => title.startsWith(normalizedQuery))) {
    return 1;
  }
  return candidates.some((title) => matchesNormalizedText(title, normalizedQuery)) ? 2 : 3;
}

export function createSettingsSearchTextMatcher(query: string): (value: string) => boolean {
  const normalizedQuery = normalizeSettingsSearchText(query);
  return (value) => matchesNormalizedText(normalizeSettingsSearchText(value), normalizedQuery);
}

function matchesNormalizedText(candidate: string, query: string): boolean {
  return query.length > 2
    ? candidate.includes(query)
    : Boolean(query) && settingsSearchHasWordPrefix(candidate, query);
}
