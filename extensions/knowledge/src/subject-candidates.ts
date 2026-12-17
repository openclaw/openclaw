export type NameCandidate = {
  query: string;
  sentenceStart?: true;
};

const MAX_CANDIDATES = 12;

const STOPWORDS = new Set([
  "i",
  "i'm",
  "i've",
  "i'll",
  "you",
  "you're",
  "he",
  "she",
  "it",
  "it's",
  "we",
  "we're",
  "they",
  "they're",
  "me",
  "him",
  "her",
  "us",
  "them",
  "my",
  "your",
  "his",
  "their",
  "our",
  "mine",
  "yours",
  "hers",
  "theirs",
  "ours",
  "this",
  "that",
  "these",
  "those",
  "who",
  "whom",
  "the",
  "a",
  "an",
  "and",
  "or",
  "but",
  "so",
  "if",
  "as",
  "at",
  "by",
  "for",
  "in",
  "of",
  "on",
  "to",
  "up",
  "with",
  "from",
  "into",
  "over",
  "than",
  "then",
  "also",
  "just",
  "what",
  "when",
  "where",
  "why",
  "how",
  "which",
  "whose",
  "can",
  "could",
  "should",
  "would",
  "will",
  "shall",
  "may",
  "might",
  "must",
  "do",
  "does",
  "did",
  "is",
  "are",
  "am",
  "was",
  "were",
  "be",
  "been",
  "being",
  "has",
  "have",
  "had",
  "hi",
  "hey",
  "hello",
  "thanks",
  "thank",
  "please",
  "yes",
  "no",
  "ok",
  "okay",
  "sure",
  "maybe",
  "well",
  "oh",
  "let",
  "let's",
  "lets",
]);

const COMMON_WORDS = new Set([
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
  "today",
  "tomorrow",
  "yesterday",
  "now",
  "soon",
  "later",
  "tonight",
  "morning",
  "afternoon",
  "evening",
  "week",
  "month",
  "year",
  "meeting",
  "call",
  "note",
  "task",
  "here",
  "there",
  "every",
  "some",
  "any",
  "all",
  "one",
  "two",
  "three",
  "first",
  "last",
  "next",
  "new",
  "old",
  "good",
  "bad",
  "great",
  "nice",
  "thing",
  "something",
  "anything",
]);

export function isCommonCapitalizedWord(token: string): boolean {
  const lc = token.toLowerCase();
  return (
    COMMON_WORDS.has(lc) || (lc.length > 3 && lc.endsWith("s") && COMMON_WORDS.has(lc.slice(0, -1)))
  );
}

const HANDLE_RE = /@([A-Za-z0-9_]{2,})/g;
const CAP_TOKEN = "\\p{Lu}[\\p{L}0-9'’\\-]*(?:\\.\\p{L}[\\p{L}0-9'’\\-]*)*";
const CAP_RUN_RE = new RegExp(`${CAP_TOKEN}(?:\\s+${CAP_TOKEN}){0,3}`, "gu");

const stripPossessive = (s: string) => s.replace(/['’]s$/iu, "").replace(/['’]$/u, "");
const key = (s: string) => s.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();

function atSentenceStart(text: string, idx: number): boolean {
  let i = idx - 1;
  while (i >= 0 && /\s/u.test(text[i]!)) {
    i--;
  }
  return i < 0 || /[.!?:;\n\r•\-(["“]/u.test(text[i]!);
}

export function nameCandidates(text: string): NameCandidate[] {
  const seen = new Map<string, { query: string; multiToken: boolean; midSentence: boolean }>();
  const consider = (raw: string, midSentence: boolean) => {
    const query = stripPossessive(raw.trim()),
      norm = key(query);
    if (!norm) {
      return;
    }
    const existing = seen.get(norm);
    if (existing) {
      existing.midSentence ||= midSentence;
      return;
    }
    seen.set(norm, { query, multiToken: /\s/u.test(query), midSentence });
  };
  for (const m of text.matchAll(HANDLE_RE)) {
    consider(m[1]!, true);
  }
  for (const m of text.matchAll(CAP_RUN_RE)) {
    const surface = m[0];
    consider(surface, !atSentenceStart(text, m.index));
    const tokens = surface.split(/\s+/u);
    let first = 0;
    while (first < tokens.length && STOPWORDS.has(stripPossessive(tokens[first]!).toLowerCase())) {
      first++;
    }
    if (first > 0 && first < tokens.length) {
      consider(tokens.slice(first).join(" "), true);
    }
  }
  const out: NameCandidate[] = [];
  for (const c of seen.values()) {
    const lc = c.query.toLowerCase();
    if (
      !c.multiToken &&
      (c.query.length < 2 ||
        /^[0-9][0-9.,]*$/u.test(c.query) ||
        STOPWORDS.has(lc) ||
        (isCommonCapitalizedWord(lc) && !c.midSentence))
    ) {
      continue;
    }
    out.push({
      query: c.query,
      ...(!c.multiToken && !c.midSentence ? { sentenceStart: true as const } : {}),
    });
    if (out.length >= MAX_CANDIDATES) {
      break;
    }
  }
  return out;
}
