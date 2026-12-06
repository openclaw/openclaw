import { sql, type RawBuilder } from "kysely";
import {
  admitStoreSearch,
  type EngineConnection,
  type FullTextCapability,
  type TextIndex,
  type TextQuery,
} from "openclaw/plugin-sdk/database-engine-worker-runtime";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { memoryPathPostgresExpressions } from "openclaw/plugin-sdk/memory-core-host-engine-schema";
import {
  DatabaseSearchCapabilityUnavailableError,
  type MemorySource,
} from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import {
  executeSqliteQuerySync,
  getNodeSqliteKysely,
  sqliteStringSet,
} from "openclaw/plugin-sdk/sqlite-worker-runtime";
import { buildMatchQueryFromTerms, planKeywordSearch } from "./keyword-query.js";
import { memoryTextSearchSchema, memoryVectorSearchSchema } from "./manager-search-schema.js";
import {
  projectMemorySearchRow,
  type MemorySearchRow,
  type SearchRowResult,
} from "./manager-search-shared.js";
import type {
  BodyKeywordSearchResult,
  ExactPathSpecificity,
  MemoryKeywordWorkerQuery,
  MemoryVectorWorkerQuery,
  PathKeywordSearchResult,
} from "./manager-search-types.js";

type SearchDatabase = {
  memory_index_chunks: MemorySearchRow & { model: string; openclaw_search: unknown };
  memory_index_chunks_vec: { id: string; embedding: unknown };
  memory_index_sources: {
    id: number;
    path: string;
    source: MemorySource;
    openclaw_search: unknown;
  };
};
type VectorRow = MemorySearchRow & { dist: number };
type KeywordRow = MemorySearchRow & { rank: number };
type PathRow = KeywordRow & { specificity: ExactPathSpecificity };
type KeywordBranchRow = PathRow & { branch: number };

const KEYWORD_BRANCH = {
  body: 0,
  exactPath: 1,
  path: 2,
  fallbackBody: 3,
} as const;

function sessionExclusion(paths: readonly string[], alias?: string): RawBuilder<boolean> {
  const source = sql.ref(alias ? `${alias}.source` : "source");
  const path = sql.ref(alias ? `${alias}.path` : "path");
  return sql<boolean>`(${source} != 'sessions' OR ${path} NOT IN ${sqliteStringSet(paths)})`;
}

function textIntent(
  query: string,
  tokenizer: "unicode61" | "trigram" | undefined,
  matchAny = false,
): TextQuery | undefined {
  const plan = planKeywordSearch({ query, ftsTokenizer: tokenizer, matchAny });
  const rank = buildMatchQueryFromTerms(plan.tokens, undefined, matchAny);
  if (!rank) {
    return undefined;
  }
  return tokenizer === "trigram"
    ? {
        kind: matchAny ? "any" : "all",
        clauses: plan.tokens.map((text) => ({ kind: "contains", text })),
      }
    : rank;
}

function textCapability(database: EngineConnection, tokenizer?: "unicode61" | "trigram") {
  const search = admitStoreSearch(database, memoryTextSearchSchema(tokenizer ?? "unicode61"));
  if (!search.fullText) {
    throw new DatabaseSearchCapabilityUnavailableError("fullText", search.diagnostics.join("; "));
  }
  return { fullText: search.fullText, indexes: search.text };
}

// PostgreSQL returns only the retained payloads; it never transfers corpus embeddings to JS.
export async function searchPostgresMemoryVector(
  database: EngineConnection,
  query: MemoryVectorWorkerQuery,
): Promise<SearchRowResult[]> {
  if (query.limit <= 0 || query.candidateIds?.length === 0 || query.queryVec.length === 0) {
    return [];
  }
  const search = admitStoreSearch(database, memoryVectorSearchSchema(query.queryVec.length));
  if (!search.vector) {
    throw new DatabaseSearchCapabilityUnavailableError("vector", search.diagnostics.join("; "));
  }
  const k = getNodeSqliteKysely<SearchDatabase>(database);
  const models = [
    ...new Set([query.providerModel, ...(query.providerModelAliases ?? []).filter(Boolean)]),
  ];
  const scoped = () => {
    let selected = k
      .selectFrom("memory_index_chunks_vec as v")
      .innerJoin("memory_index_chunks as c", "c.id", "v.id")
      .where("c.model", "in", models);
    if (query.sourceFilter.params.length) {
      selected = selected.where("c.source", "in", query.sourceFilter.params);
    }
    if (query.sourceFilter.excludedSessionPaths?.length) {
      selected = selected.where(sessionExclusion(query.sourceFilter.excludedSessionPaths, "c"));
    }
    if (query.candidateIds) {
      selected = selected.where("c.id", "in", query.candidateIds);
    }
    return selected;
  };
  const result = await search.vector.nearest<VectorRow>({
    index: search.vectors.chunks!,
    vector: query.queryVec,
    limit: query.limit,
    textPrefix: { column: "text", maxChars: query.snippetMaxChars },
    scopeCount: scoped().select(k.fn.countAll<number>().as("count")),
    isRow: (value): value is VectorRow =>
      typeof value === "object" &&
      value !== null &&
      "dist" in value &&
      typeof value.dist === "number",
    candidates: ({ match, distance, limit }) =>
      query.candidateIds && query.candidateIds.length <= limit
        ? undefined
        : scoped().select("v.id").where(match).orderBy(distance).orderBy("v.id").limit(limit),
    query: ({ match, distance }) =>
      scoped()
        .select([
          "c.id",
          "c.path",
          "c.start_line",
          "c.end_line",
          "c.source",
          sql<string>`left(c.text, ${query.snippetMaxChars})`.as("text"),
          distance.as("dist"),
        ])
        .where(match)
        .orderBy("dist")
        .orderBy("c.id")
        .limit(query.limit),
  });
  return result.rows.map((row) => projectMemorySearchRow(row, query.snippetMaxChars, 1 - row.dist));
}

function bodyStatement(
  database: EngineConnection,
  query: MemoryKeywordWorkerQuery["body"],
  matchAny = false,
) {
  const intent = textIntent(query.query, query.ftsTokenizer, matchAny);
  if (query.limit <= 0 || !intent) {
    return undefined;
  }
  const { fullText, indexes } = textCapability(database, query.ftsTokenizer);
  const index = indexes.body!;
  const rank = textRank(fullText, index, intent, query.ftsTokenizer);
  const k = getNodeSqliteKysely<SearchDatabase>(database);
  let selected = k
    .selectFrom("memory_index_chunks")
    .select(["id", rank.as("rank")])
    .where(textMatch(fullText, index, intent));
  if (query.sourceFilter.params.length) {
    selected = selected.where("source", "in", query.sourceFilter.params);
  }
  if (query.sourceFilter.excludedSessionPaths?.length) {
    selected = selected.where(sessionExclusion(query.sourceFilter.excludedSessionPaths));
  }
  // Rank each match once; fetch payloads and calibrate scores only after LIMIT.
  // Calibration is monotone, so native rank retains the same ordering and ties.
  return k
    .with(
      (cte) => cte("ranked").materialized(),
      () => selected.orderBy("rank", "desc").orderBy("id").limit(query.limit),
    )
    .selectFrom("ranked as r")
    .innerJoin("memory_index_chunks as c", "c.id", "r.id")
    .select([
      "c.id",
      "c.path",
      "c.source",
      "c.start_line",
      "c.end_line",
      sql<string>`left(c.text, ${query.snippetMaxChars})`.as("text"),
      calibrateTextRank(sql<number>`r.rank`, query.ftsTokenizer).as("rank"),
      sql<ExactPathSpecificity>`0`.as("specificity"),
      sql<number>`${sql.lit(matchAny ? KEYWORD_BRANCH.fallbackBody : KEYWORD_BRANCH.body)}`.as(
        "branch",
      ),
    ])
    .orderBy("r.rank", "desc")
    .orderBy("c.id");
}

function projectBodyRows(
  rows: KeywordRow[],
  query: MemoryKeywordWorkerQuery["body"],
): BodyKeywordSearchResult[] {
  // Native ranking stays engine-local; the manager keeps its shared hybrid weights.
  return rows.map((row) =>
    Object.assign(projectMemorySearchRow(row, query.snippetMaxChars, row.rank), {
      textScore: row.rank,
      hasBodyMatch: true as const,
    }),
  );
}

function searchBody(
  database: EngineConnection,
  query: MemoryKeywordWorkerQuery["body"],
  matchAny = false,
): BodyKeywordSearchResult[] {
  const statement = bodyStatement(database, query, matchAny);
  return projectBodyRows(
    statement ? executeSqliteQuerySync<KeywordRow>(database, statement).rows : [],
    query,
  );
}

function textMatch(
  fullText: FullTextCapability,
  index: TextIndex,
  query: TextQuery,
): RawBuilder<boolean> {
  // Compose contains predicates here; the engine's compound tsquery accepts lexical terms only.
  if (query.kind === "all" || query.kind === "any") {
    const clauses = query.clauses.map((clause) => textMatch(fullText, index, clause));
    return query.kind === "all"
      ? sql<boolean>`(${sql.join(clauses, sql` AND `)})`
      : sql<boolean>`(${sql.join(clauses, sql` OR `)})`;
  }
  return fullText.match(index, query);
}

function textRank(
  fullText: FullTextCapability,
  index: TextIndex,
  query: TextQuery,
  tokenizer?: "unicode61" | "trigram",
): RawBuilder<number> {
  if (tokenizer !== "trigram") {
    return fullText.rank(index, query, { postgres: { normalization: 0, rank: "frequency" } }).value;
  }
  if (query.kind !== "all" && query.kind !== "any") {
    return fullText.rank(index, query).value;
  }
  // Give each query term equal weight while keeping substring relevance inside PostgreSQL.
  const ranks = query.clauses.map((clause) => textRank(fullText, index, clause, tokenizer));
  return sql<number>`(${sql.join(ranks, sql` + `)}) / ${ranks.length}`;
}

function calibrateTextRank(
  rank: RawBuilder<number>,
  tokenizer?: "unicode61" | "trigram",
): RawBuilder<number> {
  // Fixed median/p90 least-squares fit to the old cover-density scale using
  // 28,100 PGSEARCHPATH body scores, rounded to two significant digits.
  return tokenizer === "trigram" ? rank : sql<number>`${rank} / (${rank} + 0.0027)`;
}

function pathSpecificity(normalized: string): RawBuilder<ExactPathSpecificity> {
  if (!normalized || normalized === ".") {
    return sql<ExactPathSpecificity>`0`;
  }
  const expressions = memoryPathPostgresExpressions("s.path");
  const path = sql.raw<string>(expressions.normalized);
  if (normalized.includes("/")) {
    return sql<ExactPathSpecificity>`CASE WHEN ${path} = ${normalized} THEN 3 ELSE 0 END`;
  }
  const basename = sql.raw<string>(expressions.basename);
  const stem = sql.raw<string>(expressions.stem);
  return sql<ExactPathSpecificity>`CASE WHEN ${path} = ${normalized} THEN 3 WHEN ${basename} = ${normalized} THEN 2 WHEN ${stem} = ${normalized} THEN 1 ELSE 0 END`;
}

function pathStatements(database: EngineConnection, query: MemoryKeywordWorkerQuery["path"]) {
  const exactLimit = Math.max(0, Math.floor(query.exactPathLimit ?? query.limit));
  if (query.limit <= 0 && exactLimit <= 0) {
    return [];
  }
  const intent = textIntent(query.query, query.ftsTokenizer);
  const { fullText, indexes } = textCapability(database, query.ftsTokenizer);
  const index = { ...indexes.paths!, alias: "s" };
  const rank = intent
    ? calibrateTextRank(textRank(fullText, index, intent, query.ftsTokenizer), query.ftsTokenizer)
    : sql<number>`0`;
  const k = getNodeSqliteKysely<SearchDatabase>(database);
  const normalized = query.query
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\.\//, "")
    .normalize("NFC")
    .toLowerCase();
  const specificity = pathSpecificity(normalized);
  const select = (exact: boolean, limit: number) => {
    if (limit <= 0 || (!exact && !intent)) {
      return undefined;
    }
    // Fresh-table estimates must not choose a broad source index before the exact-path lookup.
    let candidates = k
      .selectFrom("memory_index_sources as s")
      .select(["s.path", "s.source", rank.as("rank")]);
    if (!exact && intent) {
      candidates = candidates.where(textMatch(fullText, index, intent));
    }
    const source = exact
      ? k
          .with(
            (cte) => cte("exact_candidates").materialized(),
            () =>
              candidates.where(
                sql<boolean>`(${sql.join(
                  memoryPathPostgresExpressions("s.path")
                    .keys.slice(0, normalized.includes("/") ? 1 : undefined)
                    .map((key) => sql`${sql.raw(key)} = pg_catalog.md5(${normalized})`),
                  sql` OR `,
                )})`,
              ),
          )
          .selectFrom("exact_candidates")
          .selectAll()
          .as("s")
      : candidates.as("s");
    let paths = k
      .selectFrom(source)
      .select(["s.path", "s.source", "s.rank", specificity.as("specificity")])
      .where(specificity, exact ? ">" : "=", 0)
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom("memory_index_chunks as live")
            .select("live.id")
            .whereRef("live.path", "=", "s.path")
            .whereRef("live.source", "=", "s.source"),
        ),
      );
    if (query.sourceFilter.params.length) {
      paths = paths.where("s.source", "in", query.sourceFilter.params);
    }
    if (query.sourceFilter.excludedSessionPaths?.length) {
      paths = paths.where(sessionExclusion(query.sourceFilter.excludedSessionPaths, "s"));
    }
    const retained = paths
      .orderBy(exact ? specificity : "s.rank", "desc")
      .orderBy("s.path")
      .orderBy("s.source")
      .limit(limit);
    return k
      .with(
        (cte) => cte("retained").materialized(),
        () => retained,
      )
      .selectFrom("retained as p")
      .innerJoinLateral(
        (eb) =>
          eb
            .selectFrom("memory_index_chunks as first")
            .select([
              "first.id",
              "first.start_line",
              "first.end_line",
              sql<string>`left(first.text, ${query.snippetMaxChars})`.as("text"),
            ])
            .whereRef("first.path", "=", "p.path")
            .whereRef("first.source", "=", "p.source")
            .orderBy("first.start_line")
            .orderBy("first.end_line")
            .orderBy("first.id")
            .limit(1)
            .as("c"),
        (join) => join.onTrue(),
      )
      .select([
        "c.id",
        "p.path",
        "p.source",
        "c.start_line",
        "c.end_line",
        "c.text",
        "p.rank",
        "p.specificity",
        sql<number>`${sql.lit(exact ? KEYWORD_BRANCH.exactPath : KEYWORD_BRANCH.path)}`.as(
          "branch",
        ),
      ])
      .orderBy(exact ? "p.specificity" : "p.rank", "desc")
      .orderBy("p.path")
      .orderBy("p.source");
  };
  return [select(true, exactLimit), select(false, query.limit)].filter(
    (statement) => statement !== undefined,
  );
}

function projectPathRows(
  rows: PathRow[],
  query: MemoryKeywordWorkerQuery["path"],
): PathKeywordSearchResult[] {
  const exactLimit = Math.max(0, Math.floor(query.exactPathLimit ?? query.limit));
  return rows
    .map((row): PathKeywordSearchResult =>
      Object.assign(projectMemorySearchRow(row, query.snippetMaxChars, row.rank), {
        textScore: 0 as const,
        pathScore: row.rank,
        exactPathSpecificity: row.specificity,
        hasBodyMatch: false as const,
      }),
    )
    .slice(0, query.exactPathLimit === undefined ? query.limit : exactLimit + query.limit);
}

function searchPaths(
  database: EngineConnection,
  query: MemoryKeywordWorkerQuery["path"],
): PathKeywordSearchResult[] {
  return projectPathRows(
    pathStatements(database, query).flatMap(
      (statement) => executeSqliteQuerySync<PathRow>(database, statement).rows,
    ),
    query,
  );
}

function searchIndependentBranches(database: EngineConnection, query: MemoryKeywordWorkerQuery) {
  const statements = [
    bodyStatement(database, query.body),
    ...pathStatements(database, query.path),
  ].filter((statement) => statement !== undefined);
  // Each branch retains its own ORDER BY/LIMIT; UNION ALL must not deduplicate
  // a chunk that independently matches both its body and path.
  const union = sql<KeywordBranchRow>`(${sql.join(
    statements.map((statement) => sql`(${statement})`),
    sql` UNION ALL `,
  )})`;
  const fallback =
    query.body.fallback === "disabled" ? undefined : bodyStatement(database, query.body, true);
  // Relax the body query only if every primary branch is empty in this snapshot.
  const matches = fallback
    ? sql<KeywordBranchRow>`(WITH primary_matches AS MATERIALIZED ${union}
        SELECT * FROM primary_matches
        UNION ALL (${fallback.where(sql<boolean>`NOT EXISTS (SELECT 1 FROM primary_matches)`)}))`
    : union;
  const rows = statements.length
    ? executeSqliteQuerySync<KeywordBranchRow>(
        database,
        getNodeSqliteKysely<SearchDatabase>(database)
          .selectFrom(matches.as("matches"))
          .selectAll()
          .orderBy("branch")
          .orderBy(
            sql`CASE WHEN branch = ${KEYWORD_BRANCH.exactPath} THEN specificity ELSE rank END`,
            "desc",
          )
          .orderBy(
            sql`CASE WHEN branch IN (${KEYWORD_BRANCH.body}, ${KEYWORD_BRANCH.fallbackBody}) THEN id ELSE path END`,
          )
          .orderBy("source"),
      ).rows
    : [];
  return {
    body: {
      rows: projectBodyRows(
        rows.filter(
          (row) => row.branch === KEYWORD_BRANCH.body || row.branch === KEYWORD_BRANCH.fallbackBody,
        ),
        query.body,
      ),
      ...(rows.some((row) => row.branch === KEYWORD_BRANCH.fallbackBody)
        ? { usedFallback: true }
        : {}),
    },
    path: {
      rows: projectPathRows(
        rows.filter(
          (row) => row.branch === KEYWORD_BRANCH.exactPath || row.branch === KEYWORD_BRANCH.path,
        ),
        query.path,
      ),
    },
  };
}

export async function searchPostgresMemoryKeyword(
  database: EngineConnection,
  query: MemoryKeywordWorkerQuery,
) {
  const run = <T>(operation: () => T[]): { rows: T[]; error?: string } => {
    try {
      return { rows: operation() };
    } catch (error) {
      return { rows: [], error: formatErrorMessage(error) };
    }
  };
  let result: {
    body: { rows: BodyKeywordSearchResult[]; error?: string; usedFallback?: boolean };
    path: { rows: PathKeywordSearchResult[]; error?: string };
  };
  try {
    return searchIndependentBranches(database, query);
  } catch {
    // Recover independent results and errors if only one branch is unavailable.
    result = {
      body: run(() => searchBody(database, query.body)),
      path: run(() => searchPaths(database, query.path)),
    };
  }
  let { body } = result;
  const { path } = result;
  if (!body.rows.length && !path.rows.length && !body.error && !path.error) {
    if (query.body.fallback !== "disabled") {
      body = { ...run(() => searchBody(database, query.body, true)), usedFallback: true };
    }
  }
  return { body, path };
}
