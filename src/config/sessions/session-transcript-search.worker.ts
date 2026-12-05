import type { DatabaseSync } from "node:sqlite";
import { expressionBuilder, sql, type Compilable, type Expression, type InferResult } from "kysely";
import { admitStoreSearch } from "../../infra/database-engine/adapters.js";
import { DatabaseSearchCapabilityUnavailableError } from "../../infra/database-engine/capability-unavailable.js";
import { engineUnboundedRowLimit } from "../../infra/database-engine/row-limit.js";
import { engineStringPosition } from "../../infra/database-engine/scalar.js";
import { hasFullTextWordTokens } from "../../infra/database-engine/text-tokens.worker.js";
import {
  createSqliteQueryCache,
  encodeSqliteStringSet,
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
  iterateSqliteQuerySync,
  sqliteStringSet,
  sqliteStringSetEntries,
} from "../../infra/kysely-sync.js";
import { isPostgresSqlConnection } from "../../infra/sql-connection.js";
import { runSqliteReadSnapshotSync } from "../../infra/sqlite-transaction.js";
import type { WorkerTaskChannel } from "../../infra/worker-task-server.js";
import { toAgentStoreSessionKey } from "../../routing/session-key.js";
import type { OpenClawAgentDatabaseOptions } from "../../state/openclaw-agent-db-contract.js";
import {
  retainOpenClawAgentDatabaseReadOnly,
  withOpenClawAgentDatabaseReadOnly,
  type OpenClawAgentReadOnlyDatabase,
} from "../../state/openclaw-agent-db-readonly.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import {
  agentTranscriptSearchSchema,
  TRANSCRIPT_CJK_POSTINGS,
} from "../../state/openclaw-agent-search-schema.js";
import { tableExists } from "../../state/openclaw-state-db-schema-helpers.js";
import { resolveSqliteReadScope, toDatabaseOptions } from "./session-accessor.sqlite-scope.js";
import {
  unindexedTranscriptRows,
  transcriptCjkCandidates,
  type CjkDatabase,
} from "./session-transcript-cjk-index.js";
import {
  boundSessionTranscriptSearchSnippet,
  compareSessionTranscriptSearchHits,
  isTranscriptSearchSubstringTerm,
  SESSION_SEARCH_MATCH_MARKERS,
  SESSION_SEARCH_SNIPPET_MAX_CHARS,
  SESSION_SEARCH_SNIPPET_TOKENS,
  TRANSCRIPT_CJK_RUN,
  sessionTranscriptSearchFtsQuery,
  sessionTranscriptSearchLimit,
  transcriptLineAt,
  validateSessionTranscriptSearchQuery,
} from "./session-transcript-search-policy.js";
import { transcriptLiteralPattern } from "./session-transcript-search-tokens.js";
import type {
  SessionTranscriptSearchParams,
  SessionTranscriptSearchReadResult,
  SessionTranscriptSearchResult,
} from "./session-transcript-search.types.js";

const literalReader = createSqliteQueryCache((connection: DatabaseSync) => {
  const name = "openclaw_transcript_literal_match";
  // Bind each statement's own terms: interleaved visibility cursors may share this connection.
  let previous: string | undefined;
  let patterns: RegExp[] = [];
  connection.function(name, { deterministic: true, directOnly: true }, (source, terms) => {
    if (typeof source !== "string" || typeof terms !== "string") {
      return 0;
    }
    if (terms !== previous) {
      patterns = terms.split(" ").map(transcriptLiteralPattern);
      previous = terms;
    }
    return Number(patterns.every((pattern) => pattern.test(source)));
  });
  const eb = expressionBuilder();
  return (source: Expression<string | null>, terms: string[]) => {
    const folded = eb(eb.fn<number>(name, [source, eb.val(terms.join(" "))]), "=", 1);
    if (terms.length !== 1) {
      return folded;
    }
    // SQLite's ASCII-only fold can prove a hit, never a miss. Verify other spellings in the callback.
    const needle = eb.val(terms[0]!);
    const ascii = /[A-Za-z]/u.test(terms[0]!);
    const position = engineStringPosition(
      connection,
      ascii ? eb.fn<string>("lower", [source]) : source,
      ascii ? eb.fn<string>("lower", [needle]) : needle,
    );
    return eb.or([eb(position, ">", 0), folded]);
  };
});

/** Native query kernel; projection readiness belongs to the maintenance owner. */
export function searchSessionTranscriptsReadOnlySync(
  params: SessionTranscriptSearchParams,
  preparedDatabase?: OpenClawAgentDatabaseOptions,
): SessionTranscriptSearchReadResult {
  const validated = { ...params, query: validateSessionTranscriptSearchQuery(params.query) };
  const options = preparedDatabase ?? toDatabaseOptions(resolveSqliteReadScope(params));
  const result = withOpenClawAgentDatabaseReadOnly(
    (database) =>
      runSqliteReadSnapshotSync(
        database.db,
        () => {
          const step = readSessionTranscriptSearch(database, validated, false).next();
          if (!step.done) {
            throw new Error("Unfiltered search requested host authorization");
          }
          return step.value;
        },
        { databaseLabel: database.path, operationLabel: "session transcript search" },
      ),
    options,
  );
  return result.found ? result.value : { found: false, hits: [], truncated: false };
}

/** One worker owns the cursor; only bounded candidate keys cross to the visibility owner. */
export async function searchSessionTranscriptsFiltered(
  params: SessionTranscriptSearchParams,
  options: OpenClawAgentDatabaseOptions,
  channel: WorkerTaskChannel,
  assertCurrent: () => void,
): Promise<SessionTranscriptSearchReadResult> {
  const validated = { ...params, query: validateSessionTranscriptSearchQuery(params.query) };
  const retained = retainOpenClawAgentDatabaseReadOnly(options);
  if (!retained.found) {
    return { found: false, hits: [], truncated: false };
  }
  const cursor = readSessionTranscriptSearch(retained.database, validated, true);
  // A host visibility round-trip can yield between word and substring reads. Hold
  // one native read snapshot so a delete/reused rowid cannot mix generations.
  const connection = retained.database.db;
  const pin =
    !isPostgresSqlConnection(connection) && isTranscriptSearchSubstringTerm(validated.query)
      ? iterateSqliteQuerySync(
          connection,
          getNodeSqliteKysely<DB>(connection)
            .selectFrom("session_transcript_fts_rows")
            .select((eb) => eb.cast<string | null>(eb.fn.max("id"), "text").as("last")),
        )
      : undefined;
  try {
    pin?.next();
    let step = cursor.next();
    while (!step.done) {
      assertCurrent();
      const response = await channel.request(step.value);
      try {
        if (
          !Array.isArray(response.input) ||
          response.input.length !== step.value.length ||
          !response.input.every((value): value is boolean => typeof value === "boolean")
        ) {
          throw new Error("Invalid transcript search authorization response");
        }
        retained.claim.assertCurrent();
        step = cursor.next(response.input);
      } finally {
        response.consumed();
      }
    }
    return step.value;
  } finally {
    try {
      cursor.return({ found: false, hits: [], truncated: false });
    } finally {
      try {
        pin?.return?.();
      } finally {
        retained.claim.release();
      }
    }
  }
}

function* readSessionTranscriptSearch(
  database: OpenClawAgentReadOnlyDatabase,
  params: SessionTranscriptSearchParams,
  filtered: boolean,
): Generator<string[], SessionTranscriptSearchReadResult, boolean[]> {
  const query = params.query;
  const limit = sessionTranscriptSearchLimit(params.limit);
  // Shared databases hold multiple logical agents. Filter before LIMIT;
  // reserved global/unknown sentinels retain their store-wide scope.
  const db = getNodeSqliteKysely<CjkDatabase>(database.db);
  const connection = database.db;
  const postgres = isPostgresSqlConnection(connection);
  type PageQuery<Row> = Compilable<Row> & {
    limit(count: number): PageQuery<Row>;
    offset(count: number): PageQuery<Row>;
  };
  function* iterateRows<Row>(statement: PageQuery<Row>): IterableIterator<Row> {
    if (!postgres) {
      yield* iterateSqliteQuerySync(database.db, statement);
      return;
    }
    // The PostgreSQL adapter buffers each statement; keep its authorized-candidate windows bounded too.
    for (let offset = 0; ; offset += limit + 1) {
      const page = executeSqliteQuerySync(
        database.db,
        statement.limit(limit + 1).offset(offset),
      ).rows;
      yield* page;
      if (page.length <= limit) {
        return;
      }
    }
  }
  const fullQuery = sessionTranscriptSearchFtsQuery(query, params.match);
  const cjkTerms = [
    ...new Set(
      fullQuery.clauses.map((clause) => clause.text).filter(isTranscriptSearchSubstringTerm),
    ),
  ];
  const sqliteCjk = !postgres && cjkTerms.length > 0;
  const search = admitStoreSearch(database.db, agentTranscriptSearchSchema);
  const fullText = search.fullText;
  if (!fullText) {
    throw new DatabaseSearchCapabilityUnavailableError("fullText", search.diagnostics.join("; "));
  }
  const textIndex = search.text.transcript!;
  const agentPrefix = toAgentStoreSessionKey({
    agentId: params.agentId,
    requestKey: "*",
  }).slice(0, -1);
  const selectedWindows = db
    .selectFrom("session_windows")
    .select(["session_id", "session_key"])
    .where((eb) =>
      params.sessionKeys === undefined
        ? eb.or([
            isPostgresSqlConnection(database.db)
              ? /* kysely-allow-raw: starts_with keeps underscores literal and, unlike left(), has planner selectivity, so the GIN match can drive the join. The prefix is a literal so reused prepared statements keep that estimate in their generic plan. */ sql<boolean>`${eb.ref("session_key")} ^@ ${sql.lit(agentPrefix)}`
              : /* kysely-allow-raw: GLOB preserves literal underscores in SQLite agent namespaces. */ sql<boolean>`${eb.ref("session_key")} GLOB ${toAgentStoreSessionKey({ agentId: params.agentId, requestKey: "*" })}`,
            eb("session_key", "in", ["global", "unknown"]),
          ])
        : params.sessionKeys.length > 0
          ? eb("session_key", "in", sqliteStringSet(params.sessionKeys))
          : eb.and([]),
    )
    .$if(params.sessionId !== undefined, (builder) =>
      builder.where("session_id", "=", params.sessionId!),
    );
  const cold = db
    .selectFrom("session_transcript_cold_archives as cold")
    .innerJoin(selectedWindows.as("window"), "window.session_id", "cold.session_id");
  let archivedTranscriptsExcluded = 0;
  if (filtered) {
    let keys: string[] = [];
    for (const row of iterateRows(
      cold
        .select("window.session_key")
        .$if(postgres, (builder) => builder.orderBy("window.session_id")),
    )) {
      keys.push(row.session_key);
      if (keys.length === 25) {
        archivedTranscriptsExcluded += (yield keys).filter(Boolean).length;
        keys = [];
      }
    }
    if (keys.length) {
      archivedTranscriptsExcluded += (yield keys).filter(Boolean).length;
    }
  } else {
    archivedTranscriptsExcluded =
      executeSqliteQueryTakeFirstSync(
        database.db,
        cold.select((eb) => eb.fn.countAll<number>().as("count")),
      )?.count ?? 0;
  }
  // Until this snapshot covers every mapped row, use the word-first search and its scan on a miss.
  const useCjkIndex =
    sqliteCjk &&
    tableExists(connection, TRANSCRIPT_CJK_POSTINGS) &&
    !executeSqliteQueryTakeFirstSync(
      connection,
      unindexedTranscriptRows(db).select(sql.lit(1).as("pending")).limit(1),
    );
  let substringTerms: string[] = [];
  type Candidate = { hit: SessionTranscriptSearchResult["hits"][number]; rowId: string };
  let wordHits: Candidate[] = [];
  let hits: Candidate[];
  do {
    const indexedSubstring = useCjkIndex && substringTerms.length > 0;
    // The picker passes its entire visible roster as sessionKeys. Probe mapped
    // rows only for a single chat or generation; otherwise start at the postings.
    const scopedPostings =
      indexedSubstring && (params.sessionKeys?.length === 1 || params.sessionId !== undefined);
    const literalQuery = {
      ...fullQuery,
      clauses: fullQuery.clauses.filter((clause) => !substringTerms.includes(clause.text)),
    };
    const useFts =
      literalQuery.clauses.length > 0 &&
      (substringTerms.length === 0 ||
        hasFullTextWordTokens(
          database.db,
          literalQuery.clauses.map((clause) => clause.text).join(" "),
        ));
    const ranking = fullText.rank(textIndex, literalQuery);
    const expression = expressionBuilder<DB, "session_transcript_fts">();
    const foldedText = expression.fn<string>("lower", ["text"]);
    // SQLite lower() cannot compare Unicode case variants. Verify the original text before
    // counting a literal hit, whether the candidates came from postings or a word-miss scan.
    const patterns =
      !postgres && substringTerms.some((term) => /\p{Cased}/u.test(term))
        ? substringTerms.map(transcriptLiteralPattern)
        : undefined;
    const needles = patterns ? [] : substringTerms.map((term) => term.toLowerCase());
    const substringPosition = (needle: string) =>
      engineStringPosition(
        database.db,
        patterns ? expression.ref("text") : foldedText,
        expression.val(needle),
      );
    // A single scalar or adjacent pair is proven by its posting. Other terms
    // must occur literally: sharing all pairs does not prove order, gaps, or repeats.
    const verify = indexedSubstring
      ? needles.filter((_, i) => {
          const term = substringTerms[i]!;
          return (
            term.length > 4 ||
            Array.from(term).length > 2 ||
            term.match(TRANSCRIPT_CJK_RUN)?.[0] !== term
          );
        })
      : patterns
        ? // The legacy scan can still reject rows missing this uncased CJK run in SQLite;
          // compare the complete mixed literal against the original text of the remaining rows.
          [substringTerms[0]!.match(TRANSCRIPT_CJK_RUN)![0]!]
        : needles;
    const matchLiteral =
      indexedSubstring && patterns && !postgres
        ? (source: Expression<string | null>) => literalReader(connection)(source, substringTerms)
        : undefined;
    const wordMatch = useFts ? fullText.match(textIndex, literalQuery) : undefined;
    const match = expression.and([
      ...(wordMatch ? [wordMatch] : []),

      ...(indexedSubstring && verify.length > 1
        ? [
            expression.not(
              expression.exists(
                expression
                  .selectFrom(sqliteStringSetEntries(encodeSqliteStringSet(verify)).as("needle"))
                  .select("needle.value")
                  .where((eb) =>
                    eb(
                      engineStringPosition(connection, foldedText, eb.ref("needle.value")),
                      "=",
                      0,
                    ),
                  ),
              ),
            ),
          ]
        : verify.map((needle) => expression(substringPosition(needle), ">", 0))),
    ]);
    const order =
      params.order === "recent"
        ? sql`session_transcript_fts.timestamp desc, fts_rowid desc`
        : sql`rank ${/* kysely-allow-raw: Capability order is the closed asc/desc union. */ sql.raw(ranking.order)}, session_transcript_fts.timestamp desc, session_transcript_fts.message_id asc`;
    // session_key lives on the window row so key renames
    // never leave stale keys inside the index. Sessions flagged needs_rebuild
    // are excluded: their rows may still hold rewound-away branch text that
    // sessions_history no longer exposes, so they stay hidden until reconcile
    // rebuilds them (indexing=true tells the caller to retry).
    // Both SQLite indexes produce row IDs before the original text is read.
    const candidates = (
      useFts && !indexedSubstring
        ? db
            .selectFrom("session_transcript_fts")
            .crossJoin("session_transcript_fts_rows as mapped")
            .crossJoin(selectedWindows.as("window"))
        : scopedPostings
          ? db
              .selectFrom(selectedWindows.as("window"))
              .crossJoin("session_transcript_fts_rows as mapped")
              .crossJoin("session_transcript_fts")
          : db
              .selectFrom("session_transcript_fts_rows as mapped")
              .crossJoin(selectedWindows.as("window"))
              .crossJoin("session_transcript_fts")
    )
      .where("mapped.id", "=", fullText.identity(textIndex))
      .whereRef("window.session_id", "=", "mapped.session_id")
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom("session_transcript_cold_archives as cold")
              .select("cold.session_id")
              .whereRef("cold.session_id", "=", "mapped.session_id"),
          ),
        ),
      )
      .where(match)
      .$if(indexedSubstring, (builder) =>
        builder.where((eb) => {
          if (!scopedPostings) {
            return eb("mapped.id", "in", transcriptCjkCandidates(connection, substringTerms));
          }
          const posting = transcriptCjkCandidates(connection, substringTerms, eb.ref("mapped.id"));
          // A scoped probe returns at most its one mapped ID. Don't let SQLite flatten EXISTS
          // after the mixed literal verifier and inspect source rows that have no posting.
          return matchLiteral ? eb(posting, "is not", null) : eb.exists(posting);
        }),
      )
      .$if(matchLiteral !== undefined, (builder) =>
        builder.where((eb) =>
          // Verify at the scoped posting's rowid before opening a potentially broad FTS5 MATCH
          // cursor for ranking. A MATCH+rowid probe for each literal miss can re-read its word list.
          useFts
            ? eb(
                eb
                  .selectFrom("session_transcript_fts as source")
                  .select(sql.lit(1).as("matched"))
                  .whereRef("source.rowid", "=", "mapped.id")
                  .whereRef("mapped.session_id", "=", "window.session_id")
                  .where((q) => matchLiteral!(q.ref("source.text"))),
                "=",
                1,
              )
            : matchLiteral!(eb.ref("text")),
        ),
      )
      // Depend on the scoped window so SQLite cannot read role before excluding sessions.
      .$if(Boolean(params.role), (builder) =>
        isPostgresSqlConnection(database.db)
          ? builder.where("role", "=", params.role!)
          : builder.where((eb) =>
              eb
                .case()
                .when("window.session_key", "is not", null)
                .then(eb("role", "=", params.role!))
                .else(false)
                .end(),
            ),
      )
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom("session_transcript_index_state")
              .select("session_id")
              .whereRef("session_id", "=", "mapped.session_id")
              .where("needs_rebuild", "!=", 0),
          ),
        ),
      )
      .select([
        "window.session_key",
        fullText.identity(textIndex).as("fts_rowid"),
        // A numeric literal keeps PostgreSQL's fallback score numeric; an untyped bind returns text.
        useFts ? ranking.value.as("rank") : sql.lit(0).as("rank"),
      ]);
    const orderedStream = Boolean(useFts || postgres || indexedSubstring || patterns);
    const recentStream = Boolean(useCjkIndex || patterns) && params.order === "recent";
    const ordered = candidates
      .select([
        "session_transcript_fts.session_id",
        "session_transcript_fts.message_id",
        "session_transcript_fts.role",
        "session_transcript_fts.timestamp",
      ])
      .$if(orderedStream, (builder) =>
        builder.orderBy(order).orderBy(fullText.identity(textIndex)),
      );
    const nativeSnippet = (markers?: { start: string; end: string; omission?: string }) =>
      fullText.snippet(
        textIndex,
        "text",
        SESSION_SEARCH_SNIPPET_TOKENS,
        literalQuery,
        undefined,
        markers,
      );
    const pgLocatedSnippet =
      params.includeMatchLines && useFts
        ? fullText.postgresLocatedSnippet?.(
            textIndex,
            nativeSnippet(),
            { kind: "any", clauses: literalQuery.clauses },
            SESSION_SEARCH_SNIPPET_TOKENS,
          )
        : undefined;
    const readFtsExcerpt = useFts && (!substringTerms.length || params.includeMatchLines);
    const snippet = (readFtsExcerpt ? (pgLocatedSnippet ?? nativeSnippet()) : sql.lit("")).as(
      "snippet",
    );
    // UTF-8 bytes bound the source's UTF-16 units. SQLite can add two omission
    // markers. Only interactive navigation needs match spans in short messages.
    const snippetFocus =
      !readFtsExcerpt || postgres
        ? expression.lit(null).as("snippet_focus")
        : params.includeMatchLines
          ? nativeSnippet(SESSION_SEARCH_MATCH_MARKERS).as("snippet_focus")
          : expression
              .case()
              .when(
                expression.fn<number>("octet_length", ["text"]),
                ">",
                SESSION_SEARCH_SNIPPET_MAX_CHARS - 2 * " … ".length,
              )
              .then(nativeSnippet(SESSION_SEARCH_MATCH_MARKERS))
              .else(null)
              .end()
              .as("snippet_focus");
    // Locate the native excerpt in the selected FTS row without returning the full message.
    // An empty omission marker keeps a literal source ellipsis distinct from a crop mark.
    const text = expression.ref("text");
    let snippetLine = sql.lit<number | null>(null);
    if (params.includeMatchLines && !postgres && useFts) {
      const excerpt = nativeSnippet({ start: "", end: "", omission: "" });
      const position = engineStringPosition(database.db, text, excerpt);
      // OFFSET fences keep SQLite from computing the excerpt/prefix twice. A repeated identical
      // excerpt refers to equivalent matching text; don't resolve a missing excerpt to line zero.
      snippetLine = /* kysely-allow-raw: Count source newlines before the native FTS fragment, bounded to the selected rows. */ sql<
        number | null
      >`(SELECT length(pre) - length(replace(pre, ${"\n"}, '')) FROM
        (SELECT substr(${text}, 1, pos - 1) AS pre FROM
          (SELECT ${position} AS pos LIMIT 1 OFFSET 0) WHERE pos > 0 LIMIT 1 OFFSET 0))`;
    }
    const snippets = [
      useCjkIndex
        ? expression.cast<string>(fullText.identity(textIndex), "text").as("sort_id")
        : sql.lit("").as("sort_id"),
      snippet,
      snippetFocus,
      snippetLine.as("snippet_line"),
      needles.length
        ? substringPosition(needles[0]!).as("substring_focus")
        : sql.lit(null).as("substring_focus"),
      substringTerms.length ? text.as("substring_text") : sql.lit(null).as("substring_text"),
      needles.length && params.includeMatchLines
        ? foldedText.as("folded_text")
        : sql.lit(null).as("folded_text"),
    ] as const;
    const stream =
      patterns ||
      (filtered && !postgres && ((useFts && substringTerms.length === 0) || indexedSubstring))
        ? db
            // OFFSET prevents flattening: SQLite sorts metadata in a coroutine,
            // then computes snippets only as the visibility cursor consumes hits.
            .selectFrom(ordered.limit(engineUnboundedRowLimit(database.db)).offset(0).as("ordered"))
            .crossJoin("session_transcript_fts")
            .where((eb) => eb(fullText.identity(textIndex), "=", eb.ref("ordered.fts_rowid")))
            .$if(wordMatch !== undefined, (builder) => builder.where(wordMatch!))
            .select([
              "ordered.session_key",
              "ordered.session_id",
              "ordered.message_id",
              "ordered.role",
              "ordered.timestamp",
              "ordered.rank",
            ])
            .select(snippets)
        : ordered.select(snippets);
    const decode = (
      row: Omit<InferResult<typeof stream>[number], "fts_rowid">,
    ): Candidate | undefined => {
      if (
        typeof row.session_key !== "string" ||
        typeof row.session_id !== "string" ||
        typeof row.message_id !== "string" ||
        (row.role !== "user" && row.role !== "assistant") ||
        typeof row.snippet !== "string" ||
        (patterns && typeof row.substring_text !== "string")
      ) {
        return undefined;
      }
      const timestamp = Number(row.timestamp);
      const focus = row.snippet_focus;
      // This JSON is constructed by the admitted PostgreSQL expression, not stored user JSON.
      const located: { snippet: string; firstLine: number | null; lines: number[] } | undefined =
        pgLocatedSnippet ? JSON.parse(row.snippet) : undefined;
      let preview = boundSessionTranscriptSearchSnippet(
        located?.snippet ?? row.snippet,
        typeof focus === "string" ? { markedSnippet: focus } : undefined,
        params.includeMatchLines ? (row.snippet_line ?? undefined) : undefined,
      );
      if (located && located.firstLine !== null && located.lines.length) {
        // The SQL limit counts Unicode characters; the displayed preview is bounded in UTF-16.
        const cropped = located.snippet.length > SESSION_SEARCH_SNIPPET_MAX_CHARS;
        const visibleLength = preview.snippet.length - (cropped ? 1 : 0); // exclude the added ellipsis
        const last = transcriptLineAt(located.snippet, visibleLength - 1);
        const lines = located.lines.filter((line) => line <= last);
        if (lines.length) {
          const first = located.firstLine;
          preview.matchLines = lines.map((line) => first + line);
        }
      }
      if (
        typeof row.substring_text === "string" &&
        (patterns || typeof row.substring_focus === "number")
      ) {
        const source = row.substring_text;
        const first = patterns?.[0]?.exec(source);
        if (
          patterns &&
          (!first || !patterns.every((pattern, i) => i === 0 || pattern.test(source)))
        ) {
          return undefined;
        }
        // The first literal still centers the visible preview. It must not replace the
        // locations that satisfied the native phrase or any of the other substrings.
        const literal = boundSessionTranscriptSearchSnippet(
          source,
          first
            ? { literalRange: { start: first.index, end: first.index + first[0].length } }
            : { scalarPosition: row.substring_focus!, term: substringTerms[0]! },
        );
        const lines = new Set(preview.matchLines);
        const folded = patterns && params.includeMatchLines ? source : row.folded_text;
        if (typeof folded === "string") {
          for (let start = 0, line = 0; start < folded.length; line++) {
            const end = folded.indexOf("\n", start);
            const body = folded.slice(start, end < 0 ? undefined : end);
            if (
              patterns
                ? patterns.some((pattern) => pattern.test(body))
                : needles.some((needle) => body.includes(needle))
            ) {
              lines.add(line);
            }
            if (lines.size >= SESSION_SEARCH_SNIPPET_TOKENS) {
              break;
            }
            start += body.length + 1;
          }
        }
        preview = lines.size
          ? {
              ...literal,
              matchLines: [...lines]
                .toSorted((a, b) => a - b)
                .slice(0, SESSION_SEARCH_SNIPPET_TOKENS),
            }
          : literal;
      }
      const score = ranking.toRank(row.rank);
      return {
        rowId: row.sort_id,
        hit: {
          sessionKey: row.session_key,
          sessionId: row.session_id,
          messageId: row.message_id,
          role: row.role,
          timestamp: Number.isFinite(timestamp) ? timestamp : 0,
          ...preview,
          // Keep remaining word relevance within the interior tier, including
          // when the Gateway merges results from multiple stores by score.
          score: indexedSubstring && useFts ? -1 / (1 + score) : score,
        },
      };
    };
    if (filtered || (patterns && !indexedSubstring)) {
      hits = [];
      let batch: Candidate[] = [];
      function* retainBatch(pending: Candidate[]): Generator<string[], void, boolean[]> {
        const allowed = yield pending.map(({ hit }) => hit.sessionKey);
        for (const [index, candidate] of pending.entries()) {
          if (!allowed[index]) {
            continue;
          }
          const position = recentStream
            ? -1
            : hits.findIndex(
                (current) => compareSessionTranscriptSearchHits(candidate.hit, current.hit) < 0,
              );
          hits.splice(position < 0 ? hits.length : position, 0, candidate);
          if (hits.length > limit + 1) {
            hits.pop();
          }
        }
      }
      // Retain only a visibility batch and the authorized top N (plus the truncation witness).
      for (const row of iterateRows(stream)) {
        const candidate = decode(row);
        if (!candidate) {
          continue;
        }
        if (!filtered) {
          hits.push(candidate);
          if (hits.length > limit) {
            break;
          }
          continue;
        }
        const last = hits[limit];
        if (
          orderedStream &&
          last &&
          (recentStream ||
            candidate.hit.score < last.hit.score ||
            (candidate.hit.score === last.hit.score &&
              candidate.hit.timestamp < last.hit.timestamp))
        ) {
          break;
        }
        batch.push(candidate);
        if (batch.length === limit + 1) {
          yield* retainBatch(batch);
          batch = [];
        }
      }
      if (batch.length) {
        yield* retainBatch(batch);
      }
    } else {
      const selectedHits =
        params.order === "recent" || !useFts || indexedSubstring
          ? candidates.orderBy(order).limit(limit + 1)
          : db
              .with(
                (cte) => cte("scores").materialized(),
                () => candidates,
              )
              .selectFrom("scores")
              .crossJoin("session_transcript_fts")
              .where((eb) => eb(fullText.identity(textIndex), "=", eb.ref("scores.fts_rowid")))
              // Keep every tie at the cutoff before reading metadata for the final ordering.
              .where("scores.rank", "in", (eb) =>
                eb
                  .selectFrom("scores")
                  .select("rank")
                  .orderBy("rank", ranking.order)
                  .limit(limit + 1),
              )
              .select(["scores.session_key", "scores.fts_rowid", "scores.rank"])
              .orderBy("scores.rank", ranking.order)
              .orderBy("session_transcript_fts.timestamp", "desc")
              .orderBy("session_transcript_fts.message_id", "asc")
              .limit(limit + 1);
      const rows = executeSqliteQuerySync(
        database.db,
        db
          .with(
            (cte) => cte("hits").materialized(),
            () => selectedHits,
          )
          .selectFrom("hits")
          .crossJoin("session_transcript_fts")
          .where((eb) => eb(fullText.identity(textIndex), "=", eb.ref("hits.fts_rowid")))
          // FTS5 needs its MATCH cursor to render snippets. PostgreSQL reads the
          // already-selected row by identity in the same statement snapshot.
          .$if(!postgres && wordMatch !== undefined, (builder) => builder.where(wordMatch!))
          .select([
            "hits.session_key",
            "session_transcript_fts.session_id",
            "message_id",
            "role",
            "timestamp",
            "hits.rank as rank",
            ...snippets,
          ])
          .orderBy(order),
      ).rows;
      hits = rows.flatMap((row) => {
        const hit = decode(row);
        return hit ? [hit] : [];
      });
    }
    if (
      substringTerms.length > 0 ||
      (useCjkIndex ? params.order !== "recent" && hits.length > limit : hits.length > 0)
    ) {
      break;
    }
    wordHits = hits;
    substringTerms = cjkTerms;
  } while (substringTerms.length > 0);
  if (wordHits.length) {
    const seen = new Set(wordHits.map((hit) => hit.rowId));
    hits = wordHits.concat(hits.filter((hit) => !seen.has(hit.rowId)));
    if (params.order === "recent") {
      hits.sort(
        (a, b) => b.hit.timestamp - a.hit.timestamp || (BigInt(a.rowId) < BigInt(b.rowId) ? 1 : -1),
      );
    }
  }
  return {
    found: true,
    hits: hits.slice(0, limit).map(({ hit }) => hit),
    ...(sqliteCjk && !useCjkIndex ? { cjkPending: true } : {}),
    truncated: hits.length > limit,
    ...(archivedTranscriptsExcluded > 0 ? { archivedTranscriptsExcluded } : {}),
  };
}
