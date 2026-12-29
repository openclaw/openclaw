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
  const terms: UsageQueryTerm[] = [];
  let index = 0;
  while (index < query.length) {
    while (index < query.length && /\s/u.test(query[index]!)) {
      index += 1;
    }
    if (index >= query.length) {
      break;
    }
    const start = index;
    let inQuotes = false;
    while (index < query.length && (inQuotes || !/\s/u.test(query[index]!))) {
      if (query[index] === '"') {
        if (inQuotes && query[index + 1] === '"') {
          index += 2;
          continue;
        }
        inQuotes = !inQuotes;
      }
      index += 1;
    }
    const raw = query.slice(start, index);
    const quotePattern = inQuotes ? /^"(.*)$/su : /^"(.*)"$/su;
    const cleaned = raw.replace(quotePattern, "$1");
    const idx = cleaned.indexOf(":");
    if (idx > 0) {
      const key = cleaned.slice(0, idx);
      const value = cleaned
        .slice(idx + 1)
        .replace(quotePattern, (_, quoted: string) => quoted.replaceAll('""', '"'));
      terms.push(inQuotes ? { key, value, raw, unclosed: true } : { key, value, raw });
    } else {
      terms.push(inQuotes ? { value: cleaned, raw, unclosed: true } : { value: cleaned, raw });
    }
  }
  return terms;
};
