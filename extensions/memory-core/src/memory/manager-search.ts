import type { DatabaseSync } from "node:sqlite";
import { CompiledQuery } from "kysely";
import {
  admitStoreSearch,
  type TextQuery,
} from "openclaw/plugin-sdk/database-engine-worker-runtime";
import {
  extractKeywords,
  isQueryStopWordToken,
  truncateUtf16Safe,
} from "openclaw/plugin-sdk/memory-core-host-engine-knn";
import {
  executeSqliteQuerySync,
  getNodeSqliteKysely,
} from "openclaw/plugin-sdk/sqlite-worker-runtime";
import {
  normalizeStringEntriesLower,
  uniqueStrings,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { escapeRegExp, sliceUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import {
  bm25RankToScore,
  buildMatchQueryFromTerms,
  findStrongerUnicode61Window,
  planKeywordSearch,
  prepareUnicode61SnippetQuery,
  tokenizeFtsQuery,
  unicode61SnippetPhrase,
} from "./keyword-query.js";
import {
  projectMemorySearchRow,
  resolveSnippetProjection,
  type MemorySearchRow,
} from "./manager-search-shared.js";
import type {
  BodyKeywordSearchResult,
  ExactPathSpecificity,
  MemoryKeywordWorkerQuery,
  PathKeywordSearchResult,
} from "./manager-search-types.js";
import { buildSqliteMemorySourceFilter } from "./source-filter.js";

const EXACT_PATH_SPECIFICITY_SQL_FUNCTION = "openclaw_memory_exact_path_specificity";
const WHOLE_WORDS_SQL_FUNCTION = "openclaw_memory_whole_words";
const NORMALIZED_CONTAINS_SQL_FUNCTION = "openclaw_memory_normalized_contains";

function loadKeywordRowsWithFallback<T>(
  plan: { matchQuery: TextQuery | null; substringTerms: string[] },
  loadRows: (matchQuery: TextQuery | null, terms: string[]) => T[],
  fallbackTokens: () => string[],
  warning: string,
): { rows: T[]; usedMatch: boolean } {
  if (plan.matchQuery) {
    try {
      return { rows: loadRows(plan.matchQuery, plan.substringTerms), usedMatch: true };
    } catch (error) {
      console.warn(`${warning}: ${String(error)}`);
      return {
        rows: loadRows(null, uniqueStrings([...fallbackTokens(), ...plan.substringTerms])),
        usedMatch: false,
      };
    }
  }
  return { rows: loadRows(null, plan.substringTerms), usedMatch: false };
}

function mergePathKeywordScores(target: PathKeywordSearchResult, hit: PathKeywordSearchResult) {
  target.pathScore = Math.max(target.pathScore, hit.pathScore);
  target.score = Math.max(target.score, hit.score);
  target.exactPathSpecificity = Math.max(
    target.exactPathSpecificity,
    hit.exactPathSpecificity,
  ) as ExactPathSpecificity;
}

function comparePathKeywordSearchResults(
  left: PathKeywordSearchResult,
  right: PathKeywordSearchResult,
): number {
  const specificityDelta = right.exactPathSpecificity - left.exactPathSpecificity;
  if (specificityDelta !== 0) {
    return specificityDelta;
  }
  if (left.exactPathSpecificity === 0) {
    const pathDelta = right.pathScore - left.pathScore;
    if (pathDelta !== 0) {
      return pathDelta;
    }
  }
  return (
    left.path.localeCompare(right.path) ||
    left.startLine - right.startLine ||
    left.id.localeCompare(right.id)
  );
}

function normalizeSearchTokens(raw: string): string[] {
  return normalizeStringEntriesLower(tokenizeFtsQuery(raw.normalize("NFC")));
}

function selectKeywordSnippet(
  text: string,
  prefix: string,
  maxChars: number,
  snippetQuery: ReturnType<typeof prepareUnicode61SnippetQuery>,
): { snippet: string; displaySnippet?: string } {
  const { phrases, windowPhrases } = snippetQuery;
  if (text.length <= maxChars || phrases.length === 0 || !prefix) {
    return { snippet: prefix };
  }
  const coverage = (snippet: string, source: string, preserveDotlessI = false) => {
    const next = source.slice(snippet.length, snippet.length + 2);
    const whole = /^[\p{L}\p{M}\p{N}\p{Co}]/u.test(next)
      ? snippet.replace(/[\p{L}\p{M}\p{N}\p{Co}]+$/u, "")
      : snippet;
    const passage = ` ${unicode61SnippetPhrase(whole, preserveDotlessI)} `;
    const groups = preserveDotlessI ? windowPhrases : phrases;
    return groups.filter((forms) => forms.some((phrase) => passage.includes(phrase))).length;
  };
  let best = prefix;
  let bestSource = text;
  let bestCoverage = coverage(prefix, text);
  const needsWindowCoverage = (snippet: string) =>
    phrases !== windowPhrases || snippet.includes("\u0131");
  if (bestCoverage === phrases.length && !needsWindowCoverage(prefix)) {
    return { snippet: prefix };
  }
  const lines = text.split("\n");
  for (const line of lines) {
    if (lines.length === 1 || bestCoverage === phrases.length) {
      break;
    }
    const candidate = truncateUtf16Safe(line, maxChars);
    const hits = coverage(candidate, line);
    if (hits > bestCoverage) {
      best = candidate;
      bestSource = line;
      bestCoverage = hits;
    }
  }
  let displaySnippet: string | undefined;
  if (needsWindowCoverage(best)) {
    if (!lines.some((line) => line.length > maxChars)) {
      return { snippet: best };
    }
    bestCoverage = coverage(best, bestSource, true);
    for (const line of lines) {
      if (lines.length === 1 || bestCoverage === windowPhrases.length) {
        break;
      }
      const candidate = truncateUtf16Safe(line, maxChars);
      const hits = coverage(candidate, line, true);
      if (hits > bestCoverage) {
        displaySnippet = candidate;
        bestCoverage = hits;
      }
    }
  }
  for (const line of lines) {
    if (bestCoverage === windowPhrases.length) {
      break;
    }
    if (line.length > maxChars) {
      const window = findStrongerUnicode61Window(line, snippetQuery, maxChars, bestCoverage);
      if (window) {
        displaySnippet = sliceUtf16Safe(line, window.start, window.start + maxChars);
        bestCoverage = window.coverage;
      }
    }
  }
  return displaySnippet ? { snippet: best, displaySnippet } : { snippet: best };
}

// These scripts put no spaces between words, so a word inside a longer run is still a whole word.
const UNSPACED_SCRIPT_WORD = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u30fc]+$/u;

const WORD_START_CHARACTERS = Array.from(
  " \t\n\r!\"#$%&'()*+,-./:;<=>?@[\\]^`{|}~\u00a0\u202f\u3000¡¿«»‹›„‘’“”–—…•·→。，、：；！？（）「」『』【】《》",
);

function normalizeWordText(value: string): string {
  return isAscii(value) ? value : value.normalize("NFC").toLowerCase();
}

function wholeWordMatcher(word: string): RegExp {
  return new RegExp(
    `(?<![\\p{L}\\p{N}_]\\p{M}*)${escapeRegExp(word)}(?![\\p{L}\\p{M}\\p{N}_])`,
    "iu",
  );
}

function wordStartQuery(words: string[], matchAny = false): string {
  return words
    .map((word) => {
      const starts = uniqueStrings([word, word.normalize("NFD")]).flatMap((form) =>
        [`^ "${form}"`].concat(
          WORD_START_CHARACTERS.map((start) => `"${start === '"' ? '""' : start}${form}"`),
        ),
      );
      return `(${starts.join(" OR ")})`;
    })
    .join(matchAny ? " OR " : " AND ");
}

function literalSearchMatcher(value: string, whole = false): RegExp {
  const literal = escapeRegExp(value.normalize("NFC"));
  return new RegExp(whole ? `^(?:${literal})$` : literal, "iu");
}

function scoreFallbackKeywordResult(params: {
  queryMatchers: Array<{ word: RegExp; substring: RegExp }>;
  prioritizeCoverage: boolean;
  path: string;
  text: string;
  ftsScore: number;
}): number {
  const { queryMatchers } = params;
  if (queryMatchers.length === 0) {
    return params.ftsScore;
  }

  const textTokens = normalizeSearchTokens(params.text);
  const textTokenSet = new Set(textTokens);
  const overlap = queryMatchers.filter(({ word }) =>
    textTokens.some((token) => word.test(token)),
  ).length;
  const uniqueQueryOverlap = overlap / queryMatchers.length;
  const density = overlap / Math.max(textTokenSet.size, 1);
  const normalizedPath = params.path.normalize("NFC");
  const pathBoost = queryMatchers.reduce(
    (score, { substring }) => score + (substring.test(normalizedPath) ? 0.18 : 0),
    0,
  );
  const textLengthBoost = Math.min(params.text.length / 160, 0.18);

  const lexicalBoost = uniqueQueryOverlap * 0.45 + density * 0.2 + pathBoost + textLengthBoost;
  const relevance = (params.ftsScore + lexicalBoost) / (1 + lexicalBoost);
  return params.prioritizeCoverage ? (overlap + relevance) / (queryMatchers.length + 1) : relevance;
}

function escapeLikePattern(term: string): string {
  return term.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

function isAscii(value: string): boolean {
  return !/[^\p{ASCII}]/u.test(value);
}

function resolveUnicodeCandidateAnchors(value: string): string[] {
  const firstNonAsciiCodePoint = Array.from(value).find((codePoint) => !isAscii(codePoint));
  if (!firstNonAsciiCodePoint) {
    return [];
  }
  return [
    ...new Set([
      firstNonAsciiCodePoint,
      firstNonAsciiCodePoint.toLowerCase(),
      firstNonAsciiCodePoint.toUpperCase(),
    ]),
  ];
}

function normalizePathIdentifier(value: string): string {
  return value.trim().replaceAll("\\", "/").replace(/^\.\//, "").normalize("NFC").toLowerCase();
}

export function prepareExactPathMatcher(
  query: string,
): (candidatePath: string) => ExactPathSpecificity {
  const normalizedQuery = normalizePathIdentifier(query);
  if (!normalizedQuery || normalizedQuery === ".") {
    return () => 0;
  }
  const hasDirectory = normalizedQuery.includes("/");
  return (candidatePath) => {
    const normalizedPath = normalizePathIdentifier(candidatePath);
    if (normalizedQuery === normalizedPath) {
      return 3;
    }
    if (hasDirectory) {
      return 0;
    }
    const basename = normalizedPath.split("/").at(-1) ?? normalizedPath;
    if (normalizedQuery === basename) {
      return 2;
    }
    const extensionIndex = basename.lastIndexOf(".");
    const stem = extensionIndex > 0 ? basename.slice(0, extensionIndex) : basename;
    return normalizedQuery === stem ? 1 : 0;
  };
}

type SearchSqlFunctionState = {
  wholeWords: RegExp[];
  substringMatchers: ReadonlyMap<string, RegExp>;
  matchExactPath: (candidatePath: string) => ExactPathSpecificity;
};

const searchSqlFunctions = new WeakMap<DatabaseSync, SearchSqlFunctionState>();

function resolveSearchSqlFunctions(db: DatabaseSync): SearchSqlFunctionState {
  const registered = searchSqlFunctions.get(db);
  if (registered) {
    return registered;
  }
  const state: SearchSqlFunctionState = {
    substringMatchers: new Map(),
    wholeWords: [],
    matchExactPath: () => 0,
  };
  db.function(WHOLE_WORDS_SQL_FUNCTION, { deterministic: true }, (value) => {
    if (typeof value !== "string") {
      return 0;
    }
    const text = normalizeWordText(value);
    return state.wholeWords.reduce((count, word) => count + Number(word.test(text)), 0);
  });
  db.function(NORMALIZED_CONTAINS_SQL_FUNCTION, { deterministic: true }, (value, query) =>
    typeof value === "string" && typeof query === "string"
      ? Number(state.substringMatchers.get(query)?.test(value.normalize("NFC")) === true)
      : 0,
  );
  db.function(EXACT_PATH_SPECIFICITY_SQL_FUNCTION, { deterministic: true }, (candidatePath) =>
    typeof candidatePath === "string" ? state.matchExactPath(candidatePath) : 0,
  );
  searchSqlFunctions.set(db, state);
  return state;
}

const wholeTermKey = (term: string) => `\u0000${term}`;

function registerSubstringSqlFunction(
  db: DatabaseSync,
  terms: readonly string[],
  wholeTerms: readonly string[] = [],
): void {
  resolveSearchSqlFunctions(db).substringMatchers = new Map([
    ...terms.map((term): [string, RegExp] => [term, literalSearchMatcher(term)]),
    ...wholeTerms.map((term): [string, RegExp] => [wholeTermKey(term), wholeWordMatcher(term)]),
  ]);
}

function buildSubstringFilter(terms: string[], column: string, matchAny = false): string {
  if (terms.length === 0) {
    return "";
  }
  const predicates = terms.map(() => `${NORMALIZED_CONTAINS_SQL_FUNCTION}(${column}, ?) = 1`);
  return ` AND (${predicates.join(matchAny ? " OR " : " AND ")})`;
}

function buildExactPathCandidatePatterns(query: string): string[] {
  const normalized = query.trim().replaceAll("\\", "/").replace(/^\.\//, "");
  if (!normalized || normalized === ".") {
    return [];
  }
  const canonicalForms = [normalized.normalize("NFC"), normalized.normalize("NFD")];
  const forms = new Set(canonicalForms);
  if (!isAscii(normalized)) {
    for (const form of canonicalForms) {
      forms.add(form.toLowerCase());
      forms.add(form.toUpperCase());
    }
  }
  const patterns = new Set<string>();
  for (const form of forms) {
    const escaped = escapeLikePattern(form);
    if (normalized.includes("/")) {
      patterns.add(escaped);
      continue;
    }
    patterns.add(escaped);
    patterns.add(`${escaped}.%`);
    patterns.add(`%/${escaped}`);
    patterns.add(`%/${escaped}.%`);
  }
  if (!isAscii(normalized)) {
    const asciiAnchor = normalized
      .normalize("NFD")
      .toLowerCase()
      .match(/[a-z0-9_]+/g)
      ?.toSorted((left, right) => right.length - left.length)[0];
    if (asciiAnchor) {
      patterns.add(`%${escapeLikePattern(asciiAnchor)}%`);
    }
    if (normalized.toLowerCase() !== normalized.toUpperCase()) {
      for (const anchor of resolveUnicodeCandidateAnchors(normalized)) {
        patterns.add(`%${escapeLikePattern(anchor)}%`);
      }
    }
  }
  return [...patterns];
}

function planPathKeywordSearch(params: {
  query: string;
  ftsTokenizer?: "unicode61" | "trigram";
}): Array<{ query: string; matchQuery: TextQuery | null; substringTerms: string[] }> {
  const forms =
    params.ftsTokenizer === "trigram"
      ? new Set([params.query.normalize("NFC"), params.query.normalize("NFD")])
      : new Set([params.query]);
  const seen = new Set<string>();
  const plans: Array<{ query: string; matchQuery: TextQuery | null; substringTerms: string[] }> =
    [];
  const addPlan = (
    query: string,
    plan: { matchQuery: TextQuery | null; substringTerms: string[] },
  ) => {
    const key = JSON.stringify([plan.matchQuery, plan.substringTerms]);
    if (!seen.has(key)) {
      seen.add(key);
      plans.push({ query, ...plan });
    }
  };
  for (const query of forms) {
    const plan = planKeywordSearch({
      ...params,
      query,
      includeLeadingMarks: true,
    });
    addPlan(query, plan);
  }
  if (params.ftsTokenizer !== "trigram") {
    for (const query of new Set([params.query.normalize("NFC"), params.query.normalize("NFD")])) {
      const tokens = tokenizeFtsQuery(query, true);
      const substringTerms = tokens.filter((token) => !isAscii(token));
      if (substringTerms.length > 0) {
        const matchQuery = buildMatchQueryFromTerms(tokens.filter(isAscii));
        addPlan(query, { matchQuery, substringTerms });
      }
    }
  }
  return plans;
}

export async function searchKeyword(
  params: MemoryKeywordWorkerQuery["body"] & { db: DatabaseSync },
): Promise<BodyKeywordSearchResult[]> {
  if (params.limit <= 0) {
    return [];
  }
  const plan = planKeywordSearch({
    query: params.query,
    ftsTokenizer: params.ftsTokenizer,
    canonicalVariants: true,
    matchAny: params.matchAny,
  });
  if (!plan.matchQuery && plan.substringTerms.length === 0) {
    return [];
  }

  const sourceFilter = buildSqliteMemorySourceFilter(params.sourceFilter, params.ftsTable);
  const search = admitStoreSearch(params.db, {
    text: { body: { table: params.ftsTable, fields: ["text"], hiddenRank: true } },
  });
  if (!search.fullText) {
    throw new Error(search.diagnostics.join("; "));
  }
  const fullText = search.fullText;
  const index = search.text.body!;
  const dialect = getNodeSqliteKysely(params.db);
  const ranking = fullText.rank(index);
  const rank = ranking.value.compile(dialect).sql;
  const rankOrder = ranking.order === "asc" ? "ASC" : "DESC";
  const queryTokens = params.boostFallbackRanking
    ? uniqueStrings(normalizeSearchTokens(params.query))
    : [];
  const prioritizeCoverage =
    params.matchAny === true &&
    params.boostFallbackRanking === true &&
    plan.matchQuery !== null &&
    plan.substringTerms.some((term) => UNSPACED_SCRIPT_WORD.test(term));
  const typedWords = tokenizeFtsQuery(params.query.normalize("NFC"));
  const typedStopWords = typedWords.filter((word) => isQueryStopWordToken(word.toLowerCase()));
  const capitalsMarkAcronyms =
    /\p{Ll}/u.test(params.query) || typedStopWords.length * 2 <= typedWords.length;
  const isStopTerm = (term: string) => {
    const word = term.normalize("NFC");
    return (
      !(capitalsMarkAcronyms && /^\p{Lu}{2,}$/u.test(word)) &&
      isQueryStopWordToken(word.toLowerCase())
    );
  };
  const liveChunkClause = ` AND EXISTS (SELECT 1 FROM memory_index_chunks c WHERE c.id = ${params.ftsTable}.id)`;
  const matchesOneShortWord =
    params.ftsTokenizer === "trigram" &&
    queryTokens.length === 1 &&
    Array.from(queryTokens[0]!).length === 3;
  const loadRows = (
    matchQuery: TextQuery | null,
    terms: string[],
    wordSearch?: { starts: string; matchers: RegExp[]; minimum: number },
  ): Array<MemorySearchRow & { rank: number | null }> => {
    let filter = buildSubstringFilter(terms, "text", params.matchAny);
    const mixedOr = params.matchAny && matchQuery && terms.length > 0;
    const shortWords =
      mixedOr && !prioritizeCoverage ? terms.filter((word) => !isStopTerm(word)) : [];
    const useWordMatchers = terms.length > 0 || matchesOneShortWord || wordSearch !== undefined;
    const wholeWordOrder =
      params.boostFallbackRanking && useWordMatchers
        ? `${WHOLE_WORDS_SQL_FUNCTION}(text) DESC`
        : "";
    const [term] = terms;
    const asciiTerm = !mixedOr && terms.length === 1 && term && isAscii(term) ? term : undefined;
    if (asciiTerm) {
      filter = ` AND CASE WHEN length(text) = octet_length(text)
        THEN text LIKE ('%' || ? || '%') ESCAPE '\\'
        ELSE ${NORMALIZED_CONTAINS_SQL_FUNCTION}(text, ?) END`;
    }
    if (useWordMatchers) {
      registerSubstringSqlFunction(params.db, terms, shortWords);
      if (wholeWordOrder) {
        resolveSearchSqlFunctions(params.db).wholeWords =
          wordSearch?.matchers ??
          queryTokens.map((word) =>
            UNSPACED_SCRIPT_WORD.test(word) ? literalSearchMatcher(word) : wholeWordMatcher(word),
          );
      }
    }
    const match = matchQuery ? fullText.match(index, matchQuery).compile(dialect) : undefined;
    const wordClause = wordSearch
      ? ` AND +${params.ftsTable}.rowid IN (SELECT rowid FROM ${params.ftsTable}
          WHERE ${params.ftsTable} MATCH ? AND ${WHOLE_WORDS_SQL_FUNCTION}(text) >= ?)`
      : "";
    const matchClause = `${match?.sql ?? "1=1"}${wordClause}`;
    const columns = "id, path, source, start_line, end_line, text";
    const ranked = `SELECT ${columns}, ${rank} AS rank
      FROM ${params.ftsTable}
      WHERE ${matchClause}${mixedOr ? "" : filter}${liveChunkClause}${sourceFilter.sql}
      ORDER BY ${wholeWordOrder && !mixedOr ? `${wholeWordOrder}, ` : ""}rank ${rankOrder} LIMIT +?`;
    const shortWordClause =
      shortWords.length > 0 ? " AND id NOT IN (SELECT id FROM short_words)" : "";
    const selectSubstrings = (where: string, excluded: string) =>
      `SELECT ${columns}, NULL AS rank FROM memory_index_chunks AS ${params.ftsTable}
      WHERE 1=1${where}${sourceFilter.sql}
      ${excluded}
      ${wholeWordOrder ? `ORDER BY ${wholeWordOrder}` : ""}`;
    const substrings = selectSubstrings(
      filter,
      mixedOr ? `AND id NOT IN (SELECT id FROM matches)${shortWordClause}` : "",
    );
    const sql = mixedOr
      ? /* pg-sqlite-only: manager-search.worker.ts:130 returns the PostgreSQL reader first. */ `WITH matches AS MATERIALIZED (${ranked}),${
          shortWords.length > 0
            ? ` short_words AS MATERIALIZED (
           ${selectSubstrings(
             buildSubstringFilter(shortWords.map(wholeTermKey), "text", true),
             "AND id NOT IN (SELECT id FROM matches)",
           )} LIMIT ?
         ),`
            : ""
        } substrings AS (
           ${substrings} LIMIT ${prioritizeCoverage ? "?" : "max(0, ? - (SELECT count(*) FROM matches))"}
         )
         SELECT * FROM matches${shortWords.length > 0 ? " UNION ALL SELECT * FROM short_words" : ""}
         UNION ALL SELECT * FROM substrings
         ORDER BY rank ${rankOrder} NULLS LAST`
      : matchQuery
        ? ranked
        : `${substrings} LIMIT +?`;
    return executeSqliteQuerySync<MemorySearchRow & { rank: number | null }>(params.db, {
      compile: () =>
        CompiledQuery.raw(sql, [
          ...(match?.parameters ?? []),
          ...(wordSearch ? [wordSearch.starts, wordSearch.minimum] : []),
          ...(mixedOr ? [...sourceFilter.params, params.limit] : []),
          ...(shortWords.length > 0
            ? [...shortWords.map(wholeTermKey), ...sourceFilter.params, params.limit]
            : []),
          ...(asciiTerm ? [escapeLikePattern(asciiTerm)] : []),
          ...terms,
          ...sourceFilter.params,
          params.limit,
        ]),
    }).rows;
  };

  const { rows, usedMatch } = loadKeywordRowsWithFallback(
    plan,
    loadRows,
    () => plan.tokens,
    "memory search: FTS5 MATCH failed, falling back to substring search",
  );

  const words =
    params.boostFallbackRanking &&
    params.ftsTokenizer === "trigram" &&
    !matchesOneShortWord &&
    (params.matchAny || plan.substringTerms.length === 0) &&
    rows.filter((row) => row.rank !== null).length === params.limit
      ? [
          ...new Map(
            tokenizeFtsQuery(params.query.normalize("NFC")).map((word) => [
              word.toLowerCase(),
              word,
            ]),
          ).values(),
        ]
          .filter(
            (word) =>
              !params.matchAny ||
              prioritizeCoverage ||
              !/^\p{L}+$/u.test(word) ||
              extractKeywords(word, params).length > 0,
          )
          .map((word) => ({
            word,
            matcher: UNSPACED_SCRIPT_WORD.test(word)
              ? literalSearchMatcher(word)
              : wholeWordMatcher(word.toLowerCase()),
          }))
      : [];
  const missingWords = (row: MemorySearchRow) => {
    const text = normalizeWordText(row.text);
    return words.filter(({ matcher }) => !matcher.test(text));
  };
  const countsForCoverage = (row: { rank: number | null }) =>
    prioritizeCoverage || row.rank !== null;
  let minimum = 0;
  let rescued: typeof rows = [];
  if (words.length > 0) {
    const missing = rows.filter(countsForCoverage).map(missingWords);
    const fewest = missing.reduce((best, entry) => (entry.length < best.length ? entry : best));
    minimum = params.matchAny ? words.length - fewest.length + 1 : words.length;
    const lookup = (
      params.matchAny ? fewest : words.filter((word) => missing.flat().includes(word))
    )
      .map(({ word }) => word)
      .filter((word) => Array.from(word).length >= 3 && !UNSPACED_SCRIPT_WORD.test(word));
    if (lookup.length > 0) {
      const ids = new Set(rows.filter(countsForCoverage).map((row) => row.id));
      rescued = loadRows(plan.matchQuery, [], {
        starts: wordStartQuery(lookup, params.matchAny),
        matchers: words.map(({ matcher }) => matcher),
        minimum,
      }).filter((row) => !ids.has(row.id));
      const recovered = new Set(rescued.map((row) => row.id));
      rows.splice(0, rows.length, ...rows.filter((row) => !recovered.has(row.id)), ...rescued);
    }
  }

  const queryMatchers = queryTokens.map((token) => ({
    word: literalSearchMatcher(token, !UNSPACED_SCRIPT_WORD.test(token)),
    substring: literalSearchMatcher(token),
  }));
  const snippetQuery =
    usedMatch && params.ftsTokenizer !== "trigram"
      ? prepareUnicode61SnippetQuery(plan.tokens)
      : undefined;
  const results = rows.map((row) => {
    const textScore = usedMatch && row.rank !== null ? bm25RankToScore(row.rank) : 0;
    const score = params.boostFallbackRanking
      ? scoreFallbackKeywordResult({
          queryMatchers,
          prioritizeCoverage: usedMatch && prioritizeCoverage,
          path: row.path,
          text: row.text,
          ftsScore: textScore,
        })
      : textScore;
    const result = projectMemorySearchRow(row, params.snippetMaxChars, score);
    if (snippetQuery) {
      Object.assign(
        result,
        selectKeywordSnippet(row.text, result.snippet, params.snippetMaxChars, snippetQuery),
      );
    }
    return Object.assign(result, {
      textScore,
      hasBodyMatch: true as const,
    });
  });
  const initial = results.slice(0, results.length - rescued.length);
  const kept =
    initial.length > params.limit
      ? initial.toSorted((left, right) => right.score - left.score).slice(0, params.limit)
      : initial;
  if (rescued.length === 0) {
    return kept;
  }
  const isWhole = rows.map(
    (row) => countsForCoverage(row) && words.length - missingWords(row).length >= minimum,
  );
  const partial = Math.max(
    0,
    ...results.filter((_, position) => !isWhole[position]).map((result) => result.score),
  );
  const whole = results
    .filter((_, position) => isWhole[position])
    .map((result) =>
      result.score > partial
        ? result
        : Object.assign({}, result, { score: partial + (1 - partial) * result.score * 1e-6 }),
    );
  return [...kept, ...whole];
}

export async function searchPathKeyword(
  params: MemoryKeywordWorkerQuery["path"] & { db: DatabaseSync },
): Promise<PathKeywordSearchResult[]> {
  if (params.limit <= 0) {
    return [];
  }
  const sourceFilter = buildSqliteMemorySourceFilter(params.sourceFilter, params.pathFtsTable);
  const snippet = resolveSnippetProjection("c.text", params.snippetMaxChars);
  const search = admitStoreSearch(params.db, {
    text: { path: { table: params.pathFtsTable, fields: ["path"] } },
  });
  if (!search.fullText) {
    throw new Error(search.diagnostics.join("; "));
  }
  const fullText = search.fullText;
  const index = search.text.path!;
  const dialect = getNodeSqliteKysely(params.db);
  const ranking = fullText.rank(index);
  const rank = ranking.value.compile(dialect).sql;
  const rankOrder = ranking.order === "asc" ? "ASC" : "DESC";
  const pathColumn = `${params.pathFtsTable}.path`;
  const pathPlans = planPathKeywordSearch({
    query: params.query,
    ftsTokenizer: params.ftsTokenizer,
  });
  const plan = pathPlans[0] ?? { query: params.query, matchQuery: null, substringTerms: [] };
  const planSubstringFilter = buildSubstringFilter(plan.substringTerms, pathColumn);
  registerSubstringSqlFunction(params.db, plan.substringTerms);
  const matchExactPath = prepareExactPathMatcher(params.query);
  resolveSearchSqlFunctions(params.db).matchExactPath = matchExactPath;
  const projectPathRow = (
    row: MemorySearchRow,
    pathScore: number,
    exactPathSpecificity = matchExactPath(row.path),
  ): PathKeywordSearchResult =>
    Object.assign(projectMemorySearchRow(row, params.snippetMaxChars, pathScore), {
      textScore: 0 as const,
      pathScore,
      exactPathSpecificity,
      hasBodyMatch: false as const,
    });
  const projectFirstChunks = (
    paths: "exact_paths" | "retained_paths",
    score: "exact_path_specificity" | "rank",
    direction: "ASC" | "DESC",
  ) =>
    `SELECT c.id, ${paths}.path, ${paths}.source,\n` +
    `       c.start_line, c.end_line, ${snippet.sql} AS text, ${paths}.${score}\n` +
    `  FROM ${paths}\n` +
    `  CROSS JOIN memory_index_chunks c INDEXED BY sqlite_autoindex_memory_index_chunks_1 ON c.id = (\n` +
    `    SELECT candidate.id FROM memory_index_chunks candidate INDEXED BY idx_memory_index_chunks_path_source\n` +
    `     WHERE candidate.path = ${paths}.path\n` +
    `       AND candidate.source = ${paths}.source\n` +
    `     ORDER BY candidate.start_line, candidate.end_line, candidate.id\n` +
    `     LIMIT 1\n` +
    `  )\n` +
    ` ORDER BY ${paths}.${score} ${direction}, ${paths}.path ASC, ${paths}.source ASC`;
  const hasExplicitExactPathHeadroom = params.exactPathLimit !== undefined;
  const exactPathLimit = Math.max(0, Math.floor(params.exactPathLimit ?? params.limit));
  const exactCandidatePatterns = buildExactPathCandidatePatterns(params.query);
  type ExactPathRow = MemorySearchRow & {
    exact_path_specificity: ExactPathSpecificity;
  };
  const loadExactRows = (useLexicalCandidates: boolean): ExactPathRow[] => {
    const qualifiedPatternClause = exactCandidatePatterns
      .map(() => `${pathColumn} LIKE (? || '') ESCAPE '\\'`)
      .join(" OR ");
    const match = plan.matchQuery
      ? fullText.match(index, plan.matchQuery).compile(dialect)
      : undefined;
    const candidateCtes = useLexicalCandidates
      ? `candidates AS MATERIALIZED (\n` +
        `  SELECT ${params.pathFtsTable}.path, ${params.pathFtsTable}.source\n` +
        `    FROM ${params.pathFtsTable}\n` +
        `   WHERE ${match?.sql ?? "1=1"}${planSubstringFilter}${sourceFilter.sql}\n` +
        `), pattern_candidates AS MATERIALIZED (\n` +
        `  SELECT path, source FROM candidates\n` +
        `   WHERE (${exactCandidatePatterns.map(() => "path LIKE (? || '') ESCAPE '\\'").join(" OR ")})\n` +
        `)`
      : `pattern_candidates AS MATERIALIZED (\n` +
        `  SELECT ${params.pathFtsTable}.path, ${params.pathFtsTable}.source\n` +
        `    FROM ${params.pathFtsTable}\n` +
        `   WHERE (${qualifiedPatternClause})${sourceFilter.sql}\n` +
        `)`;
    const candidateParams = useLexicalCandidates
      ? [
          ...(match?.parameters ?? []),
          ...plan.substringTerms,
          ...sourceFilter.params,
          ...exactCandidatePatterns,
        ]
      : [...exactCandidatePatterns, ...sourceFilter.params];
    const statement =
      `WITH ${candidateCtes}, scored_paths AS MATERIALIZED (\n` +
      `  SELECT path, source,\n` +
      `         ${EXACT_PATH_SPECIFICITY_SQL_FUNCTION}(path) AS exact_path_specificity\n` +
      `    FROM pattern_candidates\n` +
      `), exact_paths AS MATERIALIZED (\n` +
      `  SELECT path, source, exact_path_specificity FROM scored_paths\n` +
      `   WHERE exact_path_specificity > 0\n` +
      `     AND EXISTS (SELECT 1 FROM memory_index_chunks live\n` +
      `                  WHERE live.path = scored_paths.path\n` +
      `                    AND live.source = scored_paths.source)\n` +
      `   ORDER BY exact_path_specificity DESC, path ASC, source ASC\n` +
      `   LIMIT +?\n` +
      `)\n` +
      projectFirstChunks("exact_paths", "exact_path_specificity", "DESC");
    return executeSqliteQuerySync<ExactPathRow>(params.db, {
      compile: () =>
        CompiledQuery.raw(statement, [...candidateParams, exactPathLimit, ...snippet.params]),
    }).rows;
  };
  const useLexicalExactCandidates =
    isAscii(params.query) && (plan.matchQuery !== null || plan.substringTerms.length > 0);
  let exactRows: ExactPathRow[] = [];
  if (exactCandidatePatterns.length > 0 && exactPathLimit > 0) {
    try {
      exactRows = loadExactRows(useLexicalExactCandidates);
    } catch (err) {
      if (!useLexicalExactCandidates) {
        throw err;
      }
      exactRows = loadExactRows(false);
    }
  }
  const exactResults = exactRows.map((row) => projectPathRow(row, 0, row.exact_path_specificity));
  if (!pathPlans.some((entry) => entry.matchQuery || entry.substringTerms.length > 0)) {
    return exactResults;
  }
  type PathLexicalRow = MemorySearchRow & { rank: number };
  const loadFilteredLexicalRows = (
    matchQuery: TextQuery | null,
    terms: string[],
    specificity: "exact" | "non-exact",
    resultLimit: number,
  ) => {
    const filter = buildSubstringFilter(terms, pathColumn);
    const match = matchQuery ? fullText.match(index, matchQuery).compile(dialect) : undefined;
    const specificityOperator = specificity === "exact" ? ">" : "=";
    const qualifiedSpecificityClause = ` AND ${EXACT_PATH_SPECIFICITY_SQL_FUNCTION}(${pathColumn}) ${specificityOperator} 0`;
    const queryParams = [...(match?.parameters ?? []), ...terms, ...sourceFilter.params];
    const statement =
      `WITH retained_paths AS MATERIALIZED (\n` +
      `  SELECT ${params.pathFtsTable}.path, ${params.pathFtsTable}.source,\n` +
      `         ${matchQuery ? rank : "0"} AS rank\n` +
      `    FROM ${params.pathFtsTable}\n` +
      `   WHERE ${match?.sql ?? "1=1"}${filter}${sourceFilter.sql}${qualifiedSpecificityClause}\n` +
      `     AND EXISTS (SELECT 1 FROM memory_index_chunks live\n` +
      `                  WHERE live.path = ${params.pathFtsTable}.path\n` +
      `                    AND live.source = ${params.pathFtsTable}.source)\n` +
      `   ORDER BY rank ${rankOrder}, ${params.pathFtsTable}.path ASC, ${params.pathFtsTable}.source ASC\n` +
      `   LIMIT +?\n` +
      `)\n` +
      projectFirstChunks("retained_paths", "rank", rankOrder);
    return executeSqliteQuerySync<PathLexicalRow>(params.db, {
      compile: () => CompiledQuery.raw(statement, [...queryParams, resultLimit, ...snippet.params]),
    }).rows;
  };
  const loadLexicalRows = (lexicalPlan: (typeof pathPlans)[number]) => {
    const loadPartitions = (matchQuery: TextQuery | null, terms: string[]) => {
      registerSubstringSqlFunction(params.db, terms);
      return [
        ...(exactPathLimit > 0
          ? loadFilteredLexicalRows(matchQuery, terms, "exact", exactPathLimit)
          : []),
        ...loadFilteredLexicalRows(matchQuery, terms, "non-exact", params.limit),
      ];
    };
    return loadKeywordRowsWithFallback(
      lexicalPlan,
      loadPartitions,
      () => tokenizeFtsQuery(lexicalPlan.query, true),
      "memory search: path FTS5 MATCH failed, falling back to substring search",
    );
  };

  const lexicalById = new Map<string, PathKeywordSearchResult>();
  for (const lexicalPlan of pathPlans) {
    if (!lexicalPlan.matchQuery && lexicalPlan.substringTerms.length === 0) {
      continue;
    }
    const { rows, usedMatch } = loadLexicalRows(lexicalPlan);
    for (const row of rows) {
      const pathScore = usedMatch ? bm25RankToScore(row.rank) : 1;
      const result = projectPathRow(row, pathScore);
      const existing = lexicalById.get(result.id);
      if (!existing) {
        lexicalById.set(result.id, result);
        continue;
      }
      mergePathKeywordScores(existing, result);
    }
  }

  const byId = new Map(exactResults.map((entry) => [entry.id, entry]));
  let nonExactCount = 0;
  for (const entry of [...lexicalById.values()].toSorted(comparePathKeywordSearchResults)) {
    const exact = byId.get(entry.id);
    if (entry.exactPathSpecificity > 0) {
      if (!exact) {
        continue;
      }
      mergePathKeywordScores(exact, entry);
      continue;
    }
    if (nonExactCount >= params.limit) {
      continue;
    }
    byId.set(entry.id, entry);
    nonExactCount += 1;
  }
  const resultLimit = hasExplicitExactPathHeadroom ? exactPathLimit + params.limit : params.limit;
  return [...byId.values()].toSorted(comparePathKeywordSearchResults).slice(0, resultLimit);
}
