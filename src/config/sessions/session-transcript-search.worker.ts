import { expressionBuilder, sql, type Compilable, type InferResult } from "kysely";
import { admitStoreSearch } from "../../infra/database-engine/adapters.js";
import { DatabaseSearchCapabilityUnavailableError } from "../../infra/database-engine/capability-unavailable.js";
import { engineUnboundedRowLimit } from "../../infra/database-engine/row-limit.js";
import { engineStringPosition } from "../../infra/database-engine/scalar.js";
import { hasFullTextWordTokens } from "../../infra/database-engine/text-tokens.worker.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
  iterateSqliteQuerySync,
  sqliteStringSet,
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
import { agentTranscriptSearchSchema } from "../../state/openclaw-agent-search-schema.js";
import { resolveSqliteReadScope, toDatabaseOptions } from "./session-accessor.sqlite-scope.js";
import {
  boundSessionTranscriptSearchSnippet,
  compareSessionTranscriptSearchHits,
  isTranscriptSearchSubstringTerm,
  SESSION_SEARCH_MATCH_MARKERS,
  SESSION_SEARCH_SNIPPET_MAX_CHARS,
  SESSION_SEARCH_SNIPPET_TOKENS,
  sessionTranscriptSearchFtsQuery,
  sessionTranscriptSearchLimit,
  transcriptLineAt,
  validateSessionTranscriptSearchQuery,
} from "./session-transcript-search-policy.js";
import type {
  SessionTranscriptSearchParams,
  SessionTranscriptSearchReadResult,
  SessionTranscriptSearchResult,
} from "./session-transcript-search.types.js";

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
  try {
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
      retained.claim.release();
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
  const db = getNodeSqliteKysely<DB>(database.db);
  const postgres = isPostgresSqlConnection(database.db);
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
  const search = admitStoreSearch(database.db, agentTranscriptSearchSchema);
  const fullText = search.fullText;
  if (!fullText) {
    throw new DatabaseSearchCapabilityUnavailableError("fullText", search.diagnostics.join("; "));
  }
  const textIndex = search.text.transcript!;
  const fullQuery = sessionTranscriptSearchFtsQuery(query, params.match);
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
    .$if(params.windows !== undefined, (builder) =>
      builder.where(
        "session_id",
        "in",
        sqliteStringSet(params.windows!.map((window) => window.sessionId)),
      ),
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
  let substringTerms: string[] = [];
  let hits: SessionTranscriptSearchResult["hits"];
  do {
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
    const needles = substringTerms.map((term) => term.toLowerCase());
    const substringPositions = needles.map((needle) =>
      engineStringPosition(database.db, foldedText, expression.val(needle)),
    );
    const match = expression.and([
      ...(useFts ? [fullText.match(textIndex, literalQuery)] : []),
      ...substringPositions.map((position) => expression(position, ">", 0)),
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
    // MATCH drives indexed reads; substring scans scope map rows before reading text.
    const candidates = (
      useFts
        ? db
            .selectFrom("session_transcript_fts")
            .crossJoin("session_transcript_fts_rows as mapped")
            .crossJoin(selectedWindows.as("window"))
        : db
            .selectFrom("session_transcript_fts_rows as mapped")
            .crossJoin(selectedWindows.as("window"))
            .crossJoin("session_transcript_fts")
    )
      .where("mapped.id", "=", fullText.identity(textIndex))
      .whereRef("window.session_id", "=", "mapped.session_id")
      .$if(params.windows !== undefined, (builder) =>
        builder.where((eb) =>
          eb.exists(
            eb
              .selectFrom("transcript_event_identities as bound")
              .innerJoin("session_transcript_active_events as activeBound", (join) =>
                join
                  .onRef("activeBound.session_id", "=", "bound.session_id")
                  .onRef("activeBound.event_seq", "=", "bound.seq"),
              )
              .innerJoin("transcript_event_identities as hit", (join) =>
                join
                  .onRef("hit.session_id", "=", "bound.session_id")
                  .onRef("hit.seq", "<=", "bound.seq"),
              )
              .select("bound.seq")
              .whereRef("hit.session_id", "=", "mapped.session_id")
              .whereRef("hit.event_id", "=", "mapped.message_id")
              .where((windowFilter) =>
                windowFilter.or(
                  params.windows!.map((w) =>
                    windowFilter.and([
                      windowFilter("bound.session_id", "=", w.sessionId),
                      windowFilter("window.session_key", "=", w.sessionKey),
                      windowFilter("bound.event_id", "=", w.throughEntryId),
                    ]),
                  ),
                ),
              ),
          ),
        ),
      )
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
    const ordered = candidates
      .select([
        "session_transcript_fts.session_id",
        "session_transcript_fts.message_id",
        "session_transcript_fts.role",
        "session_transcript_fts.timestamp",
      ])
      .$if(useFts || postgres, (builder) =>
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
      snippet,
      snippetFocus,
      snippetLine.as("snippet_line"),
      (substringPositions[0] ?? sql.lit(null)).as("substring_focus"),
      substringTerms.length ? text.as("substring_text") : sql.lit(null).as("substring_text"),
      substringTerms.length && params.includeMatchLines
        ? foldedText.as("folded_text")
        : sql.lit(null).as("folded_text"),
    ] as const;
    const stream =
      filtered && !postgres && useFts && substringTerms.length === 0
        ? db
            // OFFSET prevents flattening: SQLite sorts metadata in a coroutine,
            // then computes snippets only as the visibility cursor consumes hits.
            .selectFrom(ordered.limit(engineUnboundedRowLimit(database.db)).offset(0).as("ordered"))
            .crossJoin("session_transcript_fts")
            .where((eb) => eb(fullText.identity(textIndex), "=", eb.ref("ordered.fts_rowid")))
            .where(match)
            .selectAll("ordered")
            .select(snippets)
        : ordered.select(snippets);
    const decode = (
      row: Omit<InferResult<typeof stream>[number], "fts_rowid">,
    ): SessionTranscriptSearchResult["hits"][number] | undefined => {
      if (
        typeof row.session_key !== "string" ||
        typeof row.session_id !== "string" ||
        typeof row.message_id !== "string" ||
        (row.role !== "user" && row.role !== "assistant") ||
        typeof row.snippet !== "string"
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
      if (typeof row.substring_text === "string" && typeof row.substring_focus === "number") {
        // The first literal still centers the visible preview. It must not replace the
        // locations that satisfied the native phrase or any of the other substrings.
        const literal = boundSessionTranscriptSearchSnippet(row.substring_text, {
          scalarPosition: row.substring_focus,
          term: substringTerms[0]!,
        });
        const lines = new Set(preview.matchLines);
        if (typeof row.folded_text === "string") {
          const folded = row.folded_text;
          for (let start = 0, line = 0; start < folded.length; line++) {
            const end = folded.indexOf("\n", start);
            const body = folded.slice(start, end < 0 ? undefined : end);
            if (needles.some((needle) => body.includes(needle))) {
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
      return {
        sessionKey: row.session_key,
        sessionId: row.session_id,
        messageId: row.message_id,
        role: row.role,
        timestamp: Number.isFinite(timestamp) ? timestamp : 0,
        ...preview,
        score: ranking.toRank(row.rank),
      };
    };
    if (filtered) {
      type Candidate = SessionTranscriptSearchResult["hits"][number];
      hits = [];
      let batch: Candidate[] = [];
      function* retainBatch(pending: Candidate[]): Generator<string[], void, boolean[]> {
        const allowed = yield pending.map((hit) => hit.sessionKey);
        for (const [index, hit] of pending.entries()) {
          if (!allowed[index]) {
            continue;
          }
          const position = hits.findIndex(
            (current) => compareSessionTranscriptSearchHits(hit, current) < 0,
          );
          hits.splice(position < 0 ? hits.length : position, 0, hit);
          if (hits.length > limit + 1) {
            hits.pop();
          }
        }
      }
      // Short-CJK substring fallback must finish one text pass even after finding hits:
      // timestamps are unindexed, so later rows can enter the exact newest-first top-N.
      // Only one authorization batch and limit+1 ordered hits are retained (the extra hit
      // preserves truncated); insertion keeps memory bounded independently of corpus size.
      for (const row of iterateRows(stream)) {
        const hit = decode(row);
        if (!hit) {
          continue;
        }
        const last = hits[limit];
        if (
          (useFts || postgres) &&
          last &&
          (hit.score < last.score || (hit.score === last.score && hit.timestamp < last.timestamp))
        ) {
          break;
        }
        batch.push(hit);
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
        params.order === "recent" || !useFts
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
          .$if(!postgres, (builder) => builder.where(match))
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
    if (hits.length > 0 || substringTerms.length > 0) {
      break;
    }
    // unicode61 cannot address interior CJK text. Retry only misses; changing
    // the persisted tokenizer would rebuild every existing transcript index.
    substringTerms = fullQuery.clauses
      .map((clause) => clause.text)
      .filter(isTranscriptSearchSubstringTerm);
  } while (substringTerms.length > 0);
  return {
    found: true,
    hits: hits.slice(0, limit),
    truncated: hits.length > limit,
    ...(archivedTranscriptsExcluded > 0 ? { archivedTranscriptsExcluded } : {}),
  };
}
