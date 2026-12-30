import { normalizeStringEntries } from "openclaw/plugin-sdk/string-coerce-runtime";

const DEFAULT_ONCHAR_PREFIXES = [">", "!"];

export function resolveOncharPrefixes(prefixes: string[] | undefined): string[] {
  const cleaned = prefixes ? normalizeStringEntries(prefixes) : DEFAULT_ONCHAR_PREFIXES;
  return cleaned.length > 0 ? cleaned : DEFAULT_ONCHAR_PREFIXES;
}

export function stripOncharPrefix(
  text: string,
  prefixes: string[],
): { triggered: boolean; stripped: string } {
  const trimmed = text.trimStart();
  for (const prefix of prefixes) {
    if (!prefix) {
      continue;
    }
    if (trimmed.startsWith(prefix)) {
      return {
        triggered: true,
        stripped: trimmed.slice(prefix.length).trimStart(),
      };
    }
  }
  return { triggered: false, stripped: text };
}

export function stripBatchedOncharPrefixes(
  texts: string[],
  prefixes: string[],
): { triggered: boolean; stripped: string } {
  const results = texts.filter(Boolean).map((text) => stripOncharPrefix(text, prefixes));
  return {
    triggered: results.some((result) => result.triggered),
    stripped: results.map((result) => result.stripped).join("\n"),
  };
}
