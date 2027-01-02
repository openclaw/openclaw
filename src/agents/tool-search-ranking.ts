import { isRecord } from "@openclaw/normalization-core/record-coerce";

export function readParameterText(parameters: unknown): string {
  const parts: string[] = [];
  collectParameterText(parameters, 0, parts);
  return parts.join(" ");
}

function collectParameterText(parameters: unknown, depth: number, parts: string[]): void {
  if (depth > 4 || !isRecord(parameters)) {
    return;
  }
  const description = parameters.description;
  if (typeof description === "string" && description) {
    parts.push(description);
  }
  const properties = parameters.properties;
  if (isRecord(properties)) {
    for (const [name, child] of Object.entries(properties)) {
      if (name) {
        parts.push(name);
      }
      collectParameterText(child, depth + 1, parts);
    }
  }
  for (const keyword of ["items", "anyOf", "oneOf", "allOf"]) {
    const schemas = parameters[keyword];
    for (const child of Array.isArray(schemas) ? schemas : [schemas]) {
      collectParameterText(child, depth + 1, parts);
    }
  }
}

const BM25_K1 = 1.2;
const BM25_B = 0.75;

const STOPWORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "but",
  "by",
  "can",
  "do",
  "for",
  "from",
  "had",
  "has",
  "have",
  "here",
  "how",
  "i",
  "if",
  "in",
  "into",
  "is",
  "it",
  "its",
  "me",
  "my",
  "no",
  "not",
  "of",
  "on",
  "or",
  "our",
  "so",
  "that",
  "the",
  "their",
  "them",
  "then",
  "there",
  "these",
  "they",
  "this",
  "to",
  "up",
  "us",
  "was",
  "we",
  "were",
  "what",
  "when",
  "where",
  "which",
  "who",
  "why",
  "will",
  "with",
  "you",
  "your",
]);

const QUERY_EXPANSIONS: ReadonlyArray<{ terms: readonly string[]; add: readonly string[] }> = [
  { terms: ["look", "lookup", "google", "research"], add: ["search", "web", "find"] },
  {
    terms: ["current", "today", "latest", "now", "recent", "news", "price", "weather"],
    add: ["search", "web"],
  },
  { terms: ["url", "link", "page", "article", "site", "website"], add: ["fetch", "web", "browse"] },
  {
    terms: ["remember", "recall", "memory", "earlier", "previously", "discussed", "decided"],
    add: ["memory", "recall", "history"],
  },
  {
    terms: ["remind", "reminder", "later", "tomorrow", "daily", "weekly", "recurring"],
    add: ["schedule", "automations", "cron", "reminder"],
  },
  { terms: ["say", "tell", "reply", "respond", "answer"], add: ["message", "send"] },
  { terms: ["picture", "photo", "meme", "screenshot"], add: ["image"] },
  { terms: ["speak", "say", "voice"], add: ["audio", "speech"] },
  { terms: ["run", "execute", "command", "shell", "terminal"], add: ["exec", "process"] },
  { terms: ["directory", "folder", "path"], add: ["file", "list"] },
];

function stem(token: string): string {
  let current = token;
  for (let pass = 0; pass < 3; pass += 1) {
    const next = stripOneSuffix(current);
    if (next === current) {
      return current;
    }
    current = next;
  }
  return current;
}

const NON_PLURAL_S_WORDS = new Set([
  "news",
  "status",
  "alias",
  "canvas",
  "focus",
  "bonus",
  "virus",
  "atlas",
  "lens",
  "axis",
  "basis",
  "analysis",
  "gas",
  "bus",
  "plus",
]);

const UNDOUBLING_SUFFIXES = new Set(["ing", "ed", "er"]);
const KEPT_DOUBLE_CONSONANTS = new Set(["l", "s", "f", "z"]);

function undoubleFinalConsonant(token: string): string {
  const last = token.at(-1);
  if (
    !last ||
    last !== token.at(-2) ||
    KEPT_DOUBLE_CONSONANTS.has(last) ||
    "aeiou".includes(last) ||
    token.length <= 3
  ) {
    return token;
  }
  return token.slice(0, -1);
}

function stripOneSuffix(token: string): string {
  if (token.length <= 3 || NON_PLURAL_S_WORDS.has(token)) {
    return token;
  }
  for (const suffix of ["ies", "ing", "ed", "ly", "es", "er", "s", "e"]) {
    if (!token.endsWith(suffix) || token.length - suffix.length < 3) {
      continue;
    }
    if (suffix === "s" && token.endsWith("ss")) {
      continue;
    }
    if (suffix === "ies") {
      return `${token.slice(0, -3)}y`;
    }
    const stripped = token.slice(0, -suffix.length);
    return UNDOUBLING_SUFFIXES.has(suffix) ? undoubleFinalConsonant(stripped) : stripped;
  }
  return token;
}

const WORD_SEPARATORS = /[^\p{L}\p{N}\p{M}_]{1,1024}/u;
const NON_ASCII = /\P{ASCII}/u;
const LONG_MARK_RUN = /\p{M}{31}/u;
const UPPERCASE_CHARACTER = /\p{Lu}/u;
const LOWERCASE_CHARACTER = /\p{Ll}/u;
const NUMBER_CHARACTER = /\p{N}/u;
const MARK_CHARACTER = /\p{M}/u;
const HAN_RUN = /\p{Script=Han}{2,}/gu;

function characterAt(input: string, index: number): string {
  const point = input.codePointAt(index);
  return point === undefined ? "" : String.fromCodePoint(point);
}

function readCharacterRun(input: string, start: number, category: RegExp) {
  let end = start;
  let lastStart = start;
  while (end < input.length) {
    const character = characterAt(input, end);
    if (category.test(character)) {
      lastStart = end;
    } else if (!MARK_CHARACTER.test(character)) {
      break;
    }
    end += character.length;
  }
  return { end, lastStart };
}

function readWordParts(input: string): string[] {
  const parts: string[] = [];
  let index = 0;
  while (index < input.length) {
    let start = index;
    const character = characterAt(input, index);
    if (UPPERCASE_CHARACTER.test(character)) {
      const uppercase = readCharacterRun(input, index, UPPERCASE_CHARACTER);
      const lowercase = readCharacterRun(input, uppercase.end, LOWERCASE_CHARACTER);
      const pluralS = input[uppercase.end] === "s" && lowercase.lastStart === uppercase.end;
      if (uppercase.lastStart > start && lowercase.end > uppercase.end && !pluralS) {
        parts.push(input.slice(start, uppercase.lastStart));
        start = uppercase.lastStart;
      }
      index = lowercase.end;
    } else if (LOWERCASE_CHARACTER.test(character)) {
      index = readCharacterRun(input, index, LOWERCASE_CHARACTER).end;
    } else if (NUMBER_CHARACTER.test(character)) {
      index = readCharacterRun(input, index, NUMBER_CHARACTER).end;
    } else {
      index += character.length;
      continue;
    }
    parts.push(input.slice(start, index));
  }
  return parts;
}

/**
 * Chinese puts no spaces between words, so a whole phrase arrives as one raw token.
 * Overlapping character pairs let a shorter term match inside a longer phrase.
 */
function readHanPairs(input: string): string[] {
  const pairs: string[] = [];
  for (const [run] of input.matchAll(HAN_RUN)) {
    let previous = "";
    for (const character of run) {
      if (previous) {
        pairs.push(previous + character);
      }
      previous = character;
    }
  }
  return pairs;
}

function normalizeSearchWord(token: string): string {
  if (!NON_ASCII.test(token)) {
    return token;
  }
  const firstBase = token.search(/\P{M}/u);
  const word = firstBase < 0 ? "" : token.slice(firstBase);
  return LONG_MARK_RUN.test(word) ? word : word.normalize("NFC");
}

function splitWords(input: string): string[] {
  const words: string[] = [];
  for (const token of input.split(WORD_SEPARATORS)) {
    const raw = normalizeSearchWord(token);
    if (!raw) {
      continue;
    }
    words.push(raw.toLowerCase());
    const hanPairs = readHanPairs(raw);
    if (hanPairs[0] !== raw) {
      // Pushed one by one: a long description has more pairs than a call accepts as arguments.
      for (const pair of hanPairs) {
        words.push(pair);
      }
    }
    const parts = readWordParts(raw);
    if (parts.length >= 2 || hanPairs.length > 0) {
      for (const part of parts) {
        words.push(part.toLowerCase());
      }
    }
  }
  return words;
}

function stemVariants(word: string): string[] {
  if (word.length > 4 && word.endsWith("ies")) {
    const base = word.slice(0, -3);
    return [`${base}y`, stem(`${base}ie`)];
  }
  const stemmed = stem(word);
  return stemmed ? [stemmed] : [];
}

export function tokenizeDocument(input: string): string[] {
  return splitWords(input)
    .filter((word) => !STOPWORDS.has(word))
    .flatMap(stemVariants);
}

function normalizeTrigger(word: string): string {
  if (word.length > 4 && word.endsWith("ies")) {
    return `${word.slice(0, -3)}y`;
  }
  return word.length > 3 &&
    word.endsWith("s") &&
    !word.endsWith("ss") &&
    !NON_PLURAL_S_WORDS.has(word)
    ? word.slice(0, -1)
    : word;
}

const NORMALIZED_EXPANSIONS: ReadonlyArray<{
  triggers: readonly string[];
  add: readonly string[];
}> = QUERY_EXPANSIONS.map((group) => ({
  triggers: group.terms.map(normalizeTrigger),
  add: group.add.map(stem),
}));

const EXPANSION_WEIGHT = 0.35;

type WeightedTerm = { term: string; weight: number };

export function tokenizeQuery(input: string): WeightedTerm[] {
  const words = splitWords(input).filter((word) => !STOPWORDS.has(word));
  const weights = new Map<string, number>();
  for (const term of words.flatMap(stemVariants)) {
    weights.set(term, 1);
  }
  const triggers = new Set(words.map(normalizeTrigger));
  for (const group of NORMALIZED_EXPANSIONS) {
    if (!group.triggers.some((trigger) => triggers.has(trigger))) {
      continue;
    }
    for (const addition of group.add) {
      weights.set(addition, Math.max(weights.get(addition) ?? 0, EXPANSION_WEIGHT));
    }
  }
  return [...weights].map(([term, weight]) => ({ term, weight }));
}

type RankedDocument<T> = { value: T; terms: ReadonlyMap<string, number> };

type IndexedDocument<T> = { readonly value: T; readonly length: number };

type LexicalIndex<T> = {
  postings: ReadonlyMap<string, readonly number[]>;
  documents: readonly IndexedDocument<T>[];
  averageLength: number;
};

export function buildLexicalIndex<T>(documents: ReadonlyArray<RankedDocument<T>>): LexicalIndex<T> {
  const postings = new Map<string, number[]>();
  const indexed: IndexedDocument<T>[] = [];
  let totalLength = 0;
  documents.forEach((document, position) => {
    let length = 0;
    for (const [term, frequency] of document.terms) {
      let matches = postings.get(term);
      if (!matches) {
        matches = [];
        postings.set(term, matches);
      }
      matches.push(position, frequency);
      length += frequency;
    }
    indexed.push({ value: document.value, length });
    totalLength += length;
  });
  return {
    postings,
    documents: indexed,
    averageLength: documents.length > 0 ? totalLength / documents.length : 0,
  };
}

export function scoreLexical<T>(
  index: LexicalIndex<T>,
  queryTerms: readonly WeightedTerm[],
): Array<{ value: T; score: number; literalMatches: number }> {
  if (queryTerms.length === 0 || index.documents.length === 0) {
    return [];
  }
  const total = index.documents.length;
  const results: Array<{ value: T; score: number; literalMatches: number }> = [];
  for (const { term, weight } of queryTerms) {
    const matches = index.postings.get(term);
    if (!matches) {
      continue;
    }
    const matching = matches.length / 2;
    const idf = Math.log(1 + (total - matching + 0.5) / (matching + 0.5));
    for (let offset = 0; offset < matches.length; offset += 2) {
      const position = matches[offset]!;
      const frequency = matches[offset + 1]!;
      const document = index.documents[position]!;
      let result = results[position];
      if (!result) {
        result = { value: document.value, score: 0, literalMatches: 0 };
        results[position] = result;
      }
      if (weight >= 1) {
        result.literalMatches += 1;
      }
      const normalized = index.averageLength > 0 ? document.length / index.averageLength : 1;
      result.score +=
        (weight * (idf * (frequency * (BM25_K1 + 1)))) /
        (frequency + BM25_K1 * (1 - BM25_B + BM25_B * normalized));
    }
  }
  return results.filter((result) => result.score > 0);
}
