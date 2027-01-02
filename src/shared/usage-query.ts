type UsageQueryTerm = {
  key?: string;
  value: string;
  raw: string;
  unclosed?: true;
};

export function formatUsageQueryToken(key: string, value: string): string {
  return /[\s"]/u.test(value) ? `${key}:"${value.replaceAll('"', '""')}"` : `${key}:${value}`;
}

export const extractQueryTerms = (query: string): UsageQueryTerm[] => {
  const rawTokens = query.matchAll(/(?<!\S)((?:[^\s":]+:)?"(?:[^"]|"")*$)|(?:[^\s"]|"[^"]*")+/gu);
  return Array.from(rawTokens, ([raw, unfinished]): UsageQueryTerm => {
    const quotePattern = unfinished ? /^"(.*)$/su : /^"(.*)"$/su;
    const cleaned = raw.replace(quotePattern, "$1");
    const idx = cleaned.indexOf(":");
    if (idx > 0) {
      const key = cleaned.slice(0, idx);
      const value = cleaned
        .slice(idx + 1)
        .replace(quotePattern, (_, quoted: string) => quoted.replaceAll('""', '"'));
      return unfinished ? { key, value, raw, unclosed: true } : { key, value, raw };
    }
    return unfinished ? { value: cleaned, raw, unclosed: true } : { value: cleaned, raw };
  });
};
