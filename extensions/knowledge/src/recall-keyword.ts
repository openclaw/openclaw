import type { GateEntry } from "./recall-gate.js";

export type KeywordExcerptPolicy = {
  excerpts: number;
  excerptChars: number;
  pageChars: number;
};

export type KeywordPage = { entry: GateEntry; body: string };

export const KEYWORD_STOPWORDS: ReadonlySet<string> = new Set(
  "a an and are as at be been can did do does for from had has have how i in is it me my of on or our should that the their them there these they this to us was we were what when where which who why with would you your please tell about now".split(
    " ",
  ),
);
const K1 = 1.2;
const B = 0.75;
const TITLE_BOOST = 4;

function keywordToken(word: string): string | undefined {
  const token = word.normalize("NFKC").toLowerCase();
  if (/^.?$/su.test(token) || KEYWORD_STOPWORDS.has(token)) {
    return undefined;
  }
  return stem(token);
}

function stem(token: string): string {
  let s = token.length > 4 && token.endsWith("s") ? token.slice(0, -1) : token;
  if (!/^[a-z]+$/u.test(s)) {
    return s;
  }
  if (s.endsWith("sse")) {
    return s.slice(0, -2);
  }
  if (s.length >= 4 && /[xz]e$/u.test(s)) {
    return s.slice(0, -1);
  }
  if (s.length <= 4) {
    return s;
  }
  if (/ied?$/u.test(s)) {
    return s.replace(/ied?$/u, "y");
  }
  if (/(?:ing|ed)$/u.test(s) && s.length - (s.endsWith("ed") ? 2 : 3) >= 4) {
    s = s.slice(0, s.endsWith("ed") ? -2 : -3);
    if (/([^aeiouylsz])\1$/u.test(s)) {
      s = s.slice(0, -1);
    }
  }
  return s.length > 4 && s.endsWith("e") ? s.slice(0, -1) : s;
}

const WORD = /[\p{L}\p{M}\p{N}]+/gu;

function keywordTokens(text: string): string[] {
  const tokens: string[] = [];
  for (const [word] of text.normalize("NFKC").matchAll(WORD)) {
    const token = keywordToken(word);
    if (token !== undefined) {
      tokens.push(token);
    }
  }
  return tokens;
}

function matchWindow(
  text: string,
  query: ReadonlySet<string>,
  idf: (token: string) => number,
  size: number,
): string {
  if (text.length <= size) {
    return text;
  }
  const hits: { at: number; end: number; token: string }[] = [];
  for (const match of text.matchAll(WORD)) {
    const token = keywordToken(match[0]);
    if (token !== undefined && query.has(token)) {
      hits.push({ at: match.index, end: match.index + match[0].length, token });
    }
  }
  let best = { start: 0, score: -1 };
  let first = 0;
  for (const hit of hits) {
    const start = Math.max(0, Math.min(hit.at - Math.floor(size / 8), text.length - size));
    const seen = new Set<string>();
    while (hits[first]!.at < start) {
      first++;
    }
    for (let i = first; i < hits.length; i++) {
      const other = hits[i]!;
      if (other.end > start + size) {
        break;
      }
      seen.add(other.token);
    }
    const score = [...seen].reduce((sum, token) => sum + idf(token), 0);
    if (score > best.score) {
      best = { start, score };
    }
  }
  return text.slice(best.start, best.start + size);
}

function passages(body: string): string[] {
  const parts = body
    .split(/\n\s*\n/)
    .map((part) => part.trim())
    .filter(Boolean);
  return parts.length ? parts : [body.trim()];
}

export function keywordCandidates(
  message: string,
  pages: readonly KeywordPage[],
  limit: number,
  policy: KeywordExcerptPolicy,
  minimumMatches = 1,
): GateEntry[] {
  const query = [...new Set(keywordTokens(message))];
  if (query.length === 0 || pages.length === 0 || limit < 1) {
    return [];
  }
  const df = new Map<string, number>();
  let total = 0;
  const docs = pages.map((page) => {
    const parts = passages(page.body);
    const tokens = keywordTokens(`${page.entry.label} ${parts.join(" ")}`);
    const tf = new Map<string, number>();
    for (const token of tokens) {
      tf.set(token, (tf.get(token) ?? 0) + 1);
    }
    for (const token of tf.keys()) {
      df.set(token, (df.get(token) ?? 0) + 1);
    }
    total += tokens.length;
    return {
      page,
      parts,
      tf,
      length: tokens.length,
      title: new Set(keywordTokens(page.entry.label)),
    };
  });
  const average = total / docs.length || 1;
  const idf = (token: string) => {
    const n = df.get(token) ?? 0;
    return Math.log(1 + (docs.length - n + 0.5) / (n + 0.5));
  };
  const scored = docs
    .map((doc) => {
      let score = 0;
      let matches = 0;
      for (const token of query) {
        const f = doc.tf.get(token) ?? 0;
        if (f) {
          matches++;
          score += (idf(token) * f * (K1 + 1)) / (f + K1 * (1 - B + (B * doc.length) / average));
        }
        if (doc.title.has(token)) {
          score += idf(token) * TITLE_BOOST;
        }
      }
      return { doc, score, matches };
    })
    .filter(({ matches }) => matches >= Math.min(minimumMatches, query.length))
    .toSorted(
      (a, b) =>
        b.score - a.score ||
        (a.doc.page.entry.id < b.doc.page.entry.id
          ? -1
          : a.doc.page.entry.id > b.doc.page.entry.id
            ? 1
            : 0),
    )
    .slice(0, limit);
  return scored.map(({ doc }) => {
    const { id, line, label, handle } = doc.page.entry;
    const text = excerpt(doc.parts, query, idf, policy);
    return handle === undefined ? { id, line, label, text } : { id, line, label, handle, text };
  });
}

function excerpt(
  parts: readonly string[],
  query: readonly string[],
  idf: (token: string) => number,
  policy: KeywordExcerptPolicy,
): string {
  const wanted = new Set(query);
  const scored = parts.map((text, index) => {
    const tokens = new Set(keywordTokens(text));
    const score = query.reduce((sum, token) => sum + (tokens.has(token) ? idf(token) : 0), 0);
    return { text, index, score };
  });
  const matched = scored.filter(({ score }) => score > 0);
  const ranked = (matched.length ? matched : scored.slice(0, 1))
    .toSorted((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, policy.excerpts);
  const chosen: string[] = [];
  let used = 0;
  for (const { text } of ranked) {
    const room = Math.min(policy.excerptChars, policy.pageChars - used - (chosen.length ? 1 : 0));
    if (room < 1) {
      break;
    }
    const clipped = matchWindow(text, wanted, idf, room);
    used += clipped.length + (chosen.length ? 1 : 0);
    chosen.push(clipped);
  }
  return chosen.join("\n");
}
