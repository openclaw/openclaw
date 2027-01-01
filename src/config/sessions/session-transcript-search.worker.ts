import {
  expressionBuilder,
  sql,
  type Compilable,
  type Expression,
  type InferResult,
  type RawBuilder,
} from "kysely";
import { admitStoreSearch } from "../../infra/database-engine/adapters.js";
import { DatabaseSearchCapabilityUnavailableError } from "../../infra/database-engine/capability-unavailable.js";
import { runOwnedReadSnapshotSync } from "../../infra/database-engine/owned-read-snapshot.js";
import { engineStringPosition } from "../../infra/database-engine/scalar.js";
import type { TextQuery } from "../../infra/database-engine/text-contract.js";
import { hasFullTextWordTokens } from "../../infra/database-engine/text-tokens.worker.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
  iterateSqliteQuerySync,
  sqliteNumberSet,
  sqliteStringSet,
} from "../../infra/kysely-sync.js";
import { beginPostgresReadOnlyTransaction } from "../../infra/postgres-sync/transaction.js";
import { isPostgresSqlConnection } from "../../infra/sql-connection.js";
import type { WorkerTaskChannel } from "../../infra/worker-task-server.js";
import { toAgentStoreSessionKey } from "../../routing/session-key.js";
import { escapeRegExp } from "../../shared/regexp.js";
import type { OpenClawAgentDatabaseOptions } from "../../state/openclaw-agent-db-contract.js";
import {
  retainOpenClawAgentDatabaseReadOnly,
  withOpenClawAgentDatabaseReadOnly,
  type OpenClawAgentReadOnlyDatabase,
} from "../../state/openclaw-agent-db-readonly.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import { agentTranscriptSearchSchema } from "../../state/openclaw-agent-search-schema.js";
import { resolveSqliteReadScope, toDatabaseOptions } from "./session-accessor.sqlite-scope.js";
import { matchesDeletedSessionStateKey } from "./session-deleted-state-key.js";
import { selectSessionTranscriptIndexStatus } from "./session-transcript-index.js";
import {
  boundSessionTranscriptSearchSnippet,
  compareSessionTranscriptSearchHits,
  isTranscriptSearchSubstringTerm,
  SESSION_SEARCH_APP_SNIPPET_LEAD,
  SESSION_SEARCH_COLD_FILTER_BATCH_SIZE,
  SESSION_SEARCH_EXCERPT_MARKERS,
  SESSION_SEARCH_MATCH_MARKERS,
  SESSION_SEARCH_OTHER_FORKS_MAX,
  SESSION_SEARCH_SCAN_WINDOW,
  SESSION_SEARCH_SNIPPET_MAX_CHARS,
  SESSION_SEARCH_SNIPPET_TOKENS,
  sessionTranscriptSearchFtsQuery,
  sessionTranscriptSearchLimit,
  stripMarkedSnippet,
  takeSessionSpreadSearchHits,
  type LocatedSnippet,
  validateSessionTranscriptSearchQuery,
} from "./session-transcript-search-policy.js";
import type {
  SessionTranscriptSearchParams,
  SessionTranscriptSearchReadResult,
  SessionTranscriptSearchResult,
} from "./session-transcript-search.types.js";
import { hasTranscriptV2Storage } from "./transcript-v2-read.js";

type SearchPhrase = Extract<TextQuery, { kind: "phrase" }>;

function searchSpellings(text: string): string[] {
  const composed = text.normalize("NFC");
  return composed === text ? [text] : [text, composed];
}

function phraseSpellings(phrase: SearchPhrase): SearchPhrase[] {
  return searchSpellings(phrase.text).map((text) => ({
    kind: "phrase",
    text,
    prefix: phrase.prefix,
  }));
}

function matchEitherSpelling(phrase: SearchPhrase): TextQuery {
  const spellings = phraseSpellings(phrase);
  return spellings.length === 1 ? phrase : { kind: "any", clauses: spellings };
}

export function searchSessionTranscriptsReadOnlySync(
  params: SessionTranscriptSearchParams,
  preparedDatabase?: OpenClawAgentDatabaseOptions,
): SessionTranscriptSearchReadResult {
  const validated = { ...params, query: validateSessionTranscriptSearchQuery(params.query) };
  const options = preparedDatabase ?? toDatabaseOptions(resolveSqliteReadScope(params));
  const result = withOpenClawAgentDatabaseReadOnly(
    (database) =>
      runOwnedReadSnapshotSync(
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
  return result.found ? result.value : { hits: [], truncated: false };
}

export async function searchSessionTranscriptsFiltered(
  params: SessionTranscriptSearchParams,
  options: OpenClawAgentDatabaseOptions,
  channel: WorkerTaskChannel,
  assertCurrent: () => void,
): Promise<SessionTranscriptSearchReadResult> {
  const validated = { ...params, query: validateSessionTranscriptSearchQuery(params.query) };
  const retained = retainOpenClawAgentDatabaseReadOnly(options);
  if (!retained.found) {
    return { hits: [], truncated: false };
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
      cursor.return({ hits: [], truncated: false });
    } finally {
      retained.claim.release();
    }
  }
}

const SESSION_SEARCH_SCAN_STEP = 20_000;

type Hit = SessionTranscriptSearchResult["hits"][number];
type OtherFork = NonNullable<Hit["otherForks"]>[number];

function withOtherForks(hit: Hit, otherForks: OtherFork[] = []): Hit {
  return otherForks.length ? { ...hit, otherForks } : hit;
}

function* readSessionTranscriptSearch(
  database: OpenClawAgentReadOnlyDatabase,
  params: SessionTranscriptSearchParams,
  filtered: boolean,
): Generator<string[], SessionTranscriptSearchReadResult, boolean[]> {
  const query = params.query;
  const limit = sessionTranscriptSearchLimit(params.limit);
  const connection = database.db;
  const db = getNodeSqliteKysely<DB>(connection);
  const postgres = isPostgresSqlConnection(connection);
  const endSnapshot =
    filtered && postgres ? beginPostgresReadOnlyTransaction(connection) : undefined;
  let success = false;
  using _ = endSnapshot && { [Symbol.dispose]: () => endSnapshot(success) };
  type PageQuery<Row> = Compilable<Row> & {
    limit(count: number): PageQuery<Row>;
    offset(count: number): PageQuery<Row>;
  };
  function* iterateRows<Row>(statement: PageQuery<Row>): IterableIterator<Row> {
    if (!postgres) {
      yield* iterateSqliteQuerySync(database.db, statement);
      return;
    }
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
    .where((eb) => eb.not(matchesDeletedSessionStateKey(eb.ref("session_key"))))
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
  const shared = hasTranscriptV2Storage(connection);
  const searchedWindows = selectedWindows.$if(shared, (builder) =>
    builder.where((eb) =>
      eb.not(
        eb.or([
          eb.exists(
            eb
              .selectFrom("session_transcript_cold_archives as archive")
              .select("archive.session_id")
              .whereRef("archive.session_id", "=", "session_windows.session_id"),
          ),
          eb.exists(
            eb
              .selectFrom("session_transcript_index_state as state")
              .select("state.session_id")
              .whereRef("state.session_id", "=", "session_windows.session_id")
              .where("state.needs_rebuild", "!=", 0),
          ),
        ]),
      ),
    ),
  );
  /* kysely-allow-raw: A shared search row belongs to its owner and every fork whose range contains its event. */
  const sharedForks = (selected: RawBuilder<unknown>) => {
    const position = sql`(select i.seq from transcript_event_identities as i where i.session_id = mapped.session_id and i.event_id = mapped.message_id)`;
    return sql`select r.session_id from transcript_v2_ranges as r${selected} where r.owner_id = mapped.session_id and r.first_seq <= ${position} and r.end_seq > ${position}`;
  };
  const appearance = filtered
    ? /* kysely-allow-raw: fork membership compares indexed physical and logical owners. */ sql<boolean>`"window".session_id in (select mapped.session_id union all ${sharedForks(sql``)})`
    : /* kysely-allow-raw: one appearance represents all selected forks of a message. */ sql<boolean>`"window".session_id = coalesce((select own.session_id from ${searchedWindows} as own where own.session_id = mapped.session_id), (${sharedForks(sql` join ${searchedWindows} as fork on fork.session_id = r.session_id`)} order by r.session_id limit 1))`;
  const cold = db
    .selectFrom("session_transcript_cold_archives as cold")
    .innerJoin(selectedWindows.as("window"), "window.session_id", "cold.session_id");
  const recentWindow = params.recentWindow === true && params.order !== "recent";
  const metadataSessionKeys =
    recentWindow && params.sessionKeys && !filtered ? new Set<string>() : undefined;
  const snapshotRows =
    filtered && !postgres
      ? iterateSqliteQuerySync(connection, selectedWindows.limit(1))
      : undefined;
  using heldSnapshot = snapshotRows && {
    first: snapshotRows.next(),
    [Symbol.dispose]: () => {
      snapshotRows.return?.();
    },
  };
  if (heldSnapshot?.first.done) {
    return { hits: [], truncated: false };
  }
  const stale = executeSqliteQuerySync(
    connection,
    db
      .selectFrom(selectedWindows.as("window"))
      .select(["window.session_id", "window.session_key"])
      .where((eb) =>
        eb(
          eb
            .selectFrom(
              selectSessionTranscriptIndexStatus(connection, eb.ref("window.session_id")).as(
                "status",
              ),
            )
            .select("needs_reconcile"),
          "=",
          postgres ? sql.lit(true) : 1,
        ),
      ),
  ).rows;
  const staleSessionIds: string[] = [];
  for (let start = 0; start < stale.length; start += SESSION_SEARCH_COLD_FILTER_BATCH_SIZE) {
    const batch = stale.slice(start, start + SESSION_SEARCH_COLD_FILTER_BATCH_SIZE);
    const allowed = filtered ? yield batch.map((row) => row.session_key) : undefined;
    for (const [index, row] of batch.entries()) {
      if (!allowed || allowed[index]) {
        staleSessionIds.push(row.session_id);
      }
    }
  }
  let archivedTranscriptsExcluded = 0;
  if (filtered || metadataSessionKeys) {
    const flush = function* (
      batch: Array<{ session_key: string; count: number }>,
    ): Generator<string[], number, boolean[]> {
      if (!batch.length) {
        return 0;
      }
      const allowed = yield batch.map((entry) => entry.session_key);
      let excluded = 0;
      for (const [index, entry] of batch.entries()) {
        if (allowed[index]) {
          excluded += entry.count;
        }
      }
      return excluded;
    };
    const groupedCold = cold
      .select((eb) => [
        eb.ref("window.session_key").as("session_key"),
        eb.fn.countAll<number | string>().as("count"),
      ])
      .groupBy("window.session_key");
    if (metadataSessionKeys) {
      for (const row of executeSqliteQuerySync(database.db, groupedCold).rows) {
        metadataSessionKeys.add(row.session_key);
        archivedTranscriptsExcluded += Number(row.count);
      }
    } else if (postgres) {
      let afterSessionKey: string | undefined;
      for (;;) {
        const page = executeSqliteQuerySync(
          database.db,
          groupedCold
            .$if(afterSessionKey !== undefined, (builder) =>
              builder.where("window.session_key", ">", afterSessionKey!),
            )
            .orderBy("window.session_key")
            .limit(SESSION_SEARCH_COLD_FILTER_BATCH_SIZE),
        ).rows.map((row) => ({
          session_key: row.session_key,
          count: Number(row.count),
        }));
        archivedTranscriptsExcluded += yield* flush(page);
        if (page.length < SESSION_SEARCH_COLD_FILTER_BATCH_SIZE) {
          break;
        }
        afterSessionKey = page[page.length - 1]!.session_key;
      }
    } else {
      let batch: Array<{ session_key: string; count: number }> = [];
      for (const row of iterateSqliteQuerySync(database.db, groupedCold)) {
        batch.push({ session_key: row.session_key, count: Number(row.count) });
        if (batch.length === SESSION_SEARCH_COLD_FILTER_BATCH_SIZE) {
          archivedTranscriptsExcluded += yield* flush(batch);
          batch = [];
        }
      }
      archivedTranscriptsExcluded += yield* flush(batch);
    }
  } else {
    archivedTranscriptsExcluded = Number(
      executeSqliteQueryTakeFirstSync(
        database.db,
        cold.select((eb) => eb.fn.countAll<number | string>().as("count")),
      )?.count ?? 0,
    );
  }
  const readOtherForks = (id: number, sessionId: string): OtherFork[] =>
    shared
      ? executeSqliteQuerySync(
          database.db,
          db
            .selectFrom("session_transcript_fts_rows as mapped")
            .crossJoin(searchedWindows.as("window"))
            .select(["window.session_key as sessionKey", "window.session_id as sessionId"])
            .where("mapped.id", "=", id)
            .where("window.session_id", "!=", sessionId)
            .where(
              /* kysely-allow-raw: fork membership compares indexed physical and logical owners. */
              sql<boolean>`"window".session_id in (select mapped.session_id union all ${sharedForks(sql``)})`,
            )
            .orderBy("window.session_id")
            .limit(SESSION_SEARCH_OTHER_FORKS_MAX),
        ).rows
      : [];
  const substringClauses = new Map<string, (typeof fullQuery.clauses)[number]>();
  let hits: SessionTranscriptSearchResult["hits"];
  do {
    const substringTerms = [...substringClauses.keys()];
    const literalQuery = {
      ...fullQuery,
      clauses: fullQuery.clauses.filter((clause) => !substringClauses.has(clause.text)),
    };
    const useFts =
      literalQuery.clauses.length > 0 &&
      (substringTerms.length === 0 ||
        hasFullTextWordTokens(
          database.db,
          literalQuery.clauses.map((clause) => clause.text).join(" "),
        ));
    const spelledQuery = literalQuery.clauses.some((clause) => phraseSpellings(clause).length > 1)
      ? { kind: "all" as const, clauses: literalQuery.clauses.map(matchEitherSpelling) }
      : literalQuery;
    const ranking = fullText.rank(textIndex, spelledQuery);
    const expression = expressionBuilder<DB, "session_transcript_fts">();
    const termNeedles = substringTerms.map((term) =>
      searchSpellings(term).map((spelling) =>
        postgres
          ? spelling.toLowerCase()
          : spelling.replace(/[A-ZＡ-Ｚ]/g, (letter) => letter.toLowerCase()),
      ),
    );
    const needles = termNeedles.flat();
    const loweredText = expression.fn<string>("lower", ["text"]);
    let foldedText = loweredText;
    const hasFullWidth = !postgres && needles.some((needle) => /[ａ-ｚ]/.test(needle));
    if (hasFullWidth) {
      for (const letter of new Set(needles.join("").match(/[ａ-ｚ]/g) ?? [])) {
        foldedText = expression.fn<string>("replace", [
          foldedText,
          expression.val(letter.toUpperCase()),
          expression.val(letter),
        ]);
      }
    }
    const found = (positions: Expression<number | null>[]) =>
      positions.length === 1
        ? expression(positions[0]!, ">", 0)
        : expression.or(positions.map((position) => expression(position, ">", 0)));
    const termPositions = termNeedles.map((group) =>
      group.map((needle) => engineStringPosition(database.db, foldedText, expression.val(needle))),
    );
    const focusPositions = termPositions[0] ?? [];
    const [typedFocus, composedFocus] = focusPositions;
    const substringFocus =
      typedFocus && composedFocus
        ? expression
            .case()
            .when(
              expression.and([
                expression(composedFocus, ">", 0),
                expression.or([
                  expression(typedFocus, "=", 0),
                  expression(composedFocus, "<", typedFocus),
                ]),
              ]),
            )
            .then(composedFocus)
            .else(typedFocus)
            .end()
        : typedFocus;
    let substringMatches = termPositions.map(found);
    if (hasFullWidth) {
      const patterns: string[] = [];
      substringMatches = termNeedles.flatMap((group) => {
        if (group.some((needle) => /[ａ-ｚ]/.test(needle))) {
          const alternatives = group.map((needle) =>
            Array.from(needle, (letter) =>
              /[a-zａ-ｚ]/.test(letter)
                ? `[${letter}${letter.toUpperCase()}]`
                : escapeRegExp(letter),
            ).join(""),
          );
          patterns.push(
            alternatives.length === 1 ? alternatives[0]! : `(?:${alternatives.join("|")})`,
          );
          return [];
        }
        return [
          found(
            group.map((needle) =>
              engineStringPosition(database.db, loweredText, expression.val(needle)),
            ),
          ),
        ];
      });
      substringMatches.push(
        expression(
          expression.fn<number>("openclaw_transcript_match", [
            expression.ref("text"),
            expression.val(JSON.stringify(patterns)),
          ]),
          ">",
          0,
        ),
      );
    }
    const indexedMatch = useFts ? [fullText.match(textIndex, spelledQuery)] : [];
    const match = expression.and([...indexedMatch, ...substringMatches]);
    const recent = params.order === "recent";
    const timestampColumn = expression.ref("session_transcript_fts.timestamp");
    const orderedTimestamp = expression.fn.coalesce(
      postgres ? timestampColumn : expression.cast<number>(timestampColumn, "real"),
      expression.lit(0),
    );
    const order = recent
      ? sql`${orderedTimestamp} desc, fts_rowid desc`
      : sql`rank ${/* kysely-allow-raw: Capability order is the closed asc/desc union. */ sql.raw(ranking.order)}, ${orderedTimestamp} desc, session_transcript_fts.message_id asc`;
    const eligibleRows = (rowMatch: typeof match, indexed = useFts) =>
      (indexed
        ? db
            .selectFrom("session_transcript_fts")
            .crossJoin("session_transcript_fts_rows as mapped")
            .crossJoin(searchedWindows.as("window"))
        : db
            .selectFrom("session_transcript_fts_rows as mapped")
            .crossJoin(searchedWindows.as("window"))
            .crossJoin("session_transcript_fts")
      )
        .where("mapped.id", "=", fullText.identity(textIndex))
        .$if(!shared, (builder) => builder.whereRef("window.session_id", "=", "mapped.session_id"))
        .$if(shared, (builder) => builder.where(appearance))
        .$if(!shared, (builder) =>
          builder.where((eb) =>
            eb.not(
              eb.exists(
                eb
                  .selectFrom("session_transcript_cold_archives as cold")
                  .select("cold.session_id")
                  .whereRef("cold.session_id", "=", "mapped.session_id"),
              ),
            ),
          ),
        )
        .where(rowMatch)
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
        .$if(!shared, (builder) =>
          builder.where((eb) =>
            eb.not(
              eb.exists(
                eb
                  .selectFrom("session_transcript_index_state")
                  .select("session_id")
                  .whereRef("session_id", "=", "window.session_id")
                  .where("needs_rebuild", "!=", 0),
              ),
            ),
          ),
        );
    const candidates = eligibleRows(match).select([
      "window.session_key",
      "window.session_id",
      fullText.identity(textIndex).as("fts_rowid"),
      useFts ? ranking.value.as("rank") : sql.lit(0).as("rank"),
    ]);
    const ordered = candidates
      .select([
        "session_transcript_fts.message_id",
        "session_transcript_fts.role",
        "session_transcript_fts.timestamp",
      ])
      .$if(useFts || postgres || recent, (builder) =>
        builder.orderBy(order).orderBy(fullText.identity(textIndex)),
      )
      .$if(shared, (builder) =>
        builder
          .orderBy("mapped.id")
          .orderBy((eb) => eb("window.session_id", "=", eb.ref("mapped.session_id")), "desc")
          .orderBy("window.session_id"),
      );
    const lead = params.match === "prefix" ? SESSION_SEARCH_APP_SNIPPET_LEAD : undefined;
    const nativeSnippet = (markers?: { start: string; end: string; omission?: string }) =>
      fullText.snippet(
        textIndex,
        "text",
        SESSION_SEARCH_SNIPPET_TOKENS,
        spelledQuery,
        undefined,
        markers,
      );
    const pgLocatedSnippet =
      useFts && (params.includeMatchLines || (postgres && lead !== undefined))
        ? fullText.postgresLocatedSnippet?.(
            textIndex,
            nativeSnippet(),
            { kind: "any", clauses: literalQuery.clauses.flatMap(phraseSpellings) },
            params.includeMatchLines ? SESSION_SEARCH_SNIPPET_TOKENS : 0,
          )
        : undefined;
    const readFtsExcerpt = useFts && (!substringTerms.length || params.includeMatchLines);
    const text = expression.ref("text");
    const singleMarkedSnippet = !postgres && readFtsExcerpt && lead !== undefined;
    const markerPos = (marker: string) =>
      engineStringPosition(database.db, text, expression.val(marker));
    const markerFree = expression.and([
      expression(markerPos(SESSION_SEARCH_EXCERPT_MARKERS.start), "=", 0),
      expression(markerPos(SESSION_SEARCH_EXCERPT_MARKERS.end), "=", 0),
    ]);
    const markedOrPlain = /* kysely-allow-raw: Single conditional excerpt avoids calling SQLite snippet() twice per row. */ sql<string>`CASE WHEN ${markerFree} THEN ${sql.lit("M")} || ${nativeSnippet(SESSION_SEARCH_EXCERPT_MARKERS)} ELSE ${sql.lit("P")} || ${nativeSnippet()} END`;
    const snippet = (
      readFtsExcerpt
        ? singleMarkedSnippet
          ? markedOrPlain
          : (pgLocatedSnippet ?? nativeSnippet())
        : sql.lit("")
    ).as("snippet");
    let snippetFocus =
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
    if (singleMarkedSnippet) {
      snippetFocus = (
        params.includeMatchLines
          ? expression
              .case()
              .when(markerFree)
              .then(null)
              .else(nativeSnippet(SESSION_SEARCH_MATCH_MARKERS))
              .end()
          : expression.lit(null)
      ).as("snippet_focus");
    }
    let snippetLine = sql.lit<number | null>(null);
    if (params.includeMatchLines && !postgres && useFts) {
      const excerpt = nativeSnippet({ start: "", end: "", omission: "" });
      const position = engineStringPosition(database.db, text, excerpt);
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
      (substringFocus ?? sql.lit(null)).as("substring_focus"),
      substringTerms.length ? text.as("substring_text") : sql.lit(null).as("substring_text"),
      substringTerms.length && params.includeMatchLines
        ? foldedText.as("folded_text")
        : sql.lit(null).as("folded_text"),
    ] as const;
    const deferSnippets = filtered && !postgres && useFts && substringTerms.length === 0;
    const stream = ordered.$if(!deferSnippets, (builder) => builder.select(snippets));
    type Candidate = InferResult<typeof stream>[number];
    const decode = (row: Candidate): SessionTranscriptSearchResult["hits"][number] | undefined => {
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
      const located: LocatedSnippet | undefined = pgLocatedSnippet
        ? JSON.parse(row.snippet)
        : undefined;
      const tagged = singleMarkedSnippet ? row.snippet : undefined;
      const parsed = tagged?.startsWith("M") ? stripMarkedSnippet(tagged.slice(1)) : undefined;
      let preview = boundSessionTranscriptSearchSnippet(
        located?.snippet ?? parsed?.text ?? (tagged ? tagged.slice(1) : row.snippet),
        parsed
          ? { ranges: parsed.ranges }
          : (located ?? (typeof focus === "string" ? { markedSnippet: focus } : undefined)),
        params.includeMatchLines
          ? (located?.firstLine ?? row.snippet_line ?? undefined)
          : undefined,
        undefined,
        lead,
      );
      if (typeof row.substring_text === "string" && typeof row.substring_focus === "number") {
        const focusText = row.substring_text;
        const focusPosition = row.substring_focus;
        const [typed, composed] = searchSpellings(substringTerms[0]!);
        let focusStart = 0;
        if (composed !== undefined) {
          for (let scalar = 1; scalar < focusPosition && focusStart < focusText.length; scalar++) {
            focusStart += focusText.codePointAt(focusStart)! > 0xffff ? 2 : 1;
          }
        }
        const literal = boundSessionTranscriptSearchSnippet(
          focusText,
          {
            scalarPosition: focusPosition,
            term:
              composed !== undefined &&
              focusText.slice(focusStart, focusStart + composed.length).toLowerCase() ===
                composed.toLowerCase()
                ? composed
                : typed!,
          },
          undefined,
          undefined,
          lead,
        );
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
      hits = [];
      const groups = new Map<number, OtherFork[]>();
      const forks = new WeakMap<Hit, OtherFork[]>();
      let batch: Candidate[] = [];
      let batchSize = limit + 1;
      const pastEnd = (row: Candidate) => {
        const last = hits[limit];
        if (!last || (!useFts && !postgres && !recent)) {
          return false;
        }
        const score = ranking.toRank(row.rank);
        return (
          recent ||
          score < last.score ||
          (score === last.score && Number(row.timestamp) < last.timestamp)
        );
      };
      const rowId = fullText.identity(textIndex);
      function* readVisibleRows(visible: Candidate[]): Generator<Candidate> {
        if (!deferSnippets) {
          yield* visible;
          return;
        }
        // Authorization can grow after exclusions. Keep excerpt work at one result page.
        for (let start = 0; start < visible.length; start += limit + 1) {
          if (pastEnd(visible[start]!)) {
            return;
          }
          const page = visible.slice(start, start + limit + 1);
          const ids = sqliteNumberSet(page.map((row) => row.fts_rowid));
          const excerpts = executeSqliteQuerySync(
            database.db,
            db
              .selectFrom("session_transcript_fts")
              .where((eb) => eb(rowId, "in", ids))
              .where(match)
              .select([rowId.as("fts_rowid"), ...snippets]),
          ).rows;
          const byId = new Map(excerpts.map((row) => [row.fts_rowid, row]));
          for (const row of page) {
            yield { ...row, ...byId.get(row.fts_rowid) };
          }
        }
      }
      function* retainBatch(pending: Candidate[]): Generator<string[], void, boolean[]> {
        const allowed = yield pending.map((row) => row.session_key);
        const visible = pending.filter((_candidate, index) => allowed[index]);
        if (deferSnippets && !visible.length) {
          batchSize = Math.min(SESSION_SEARCH_COLD_FILTER_BATCH_SIZE, batchSize * 2);
          return;
        }
        batchSize = limit + 1;
        const distinct = visible.filter((row) => {
          if (!shared) {
            return true;
          }
          const group = groups.get(row.fts_rowid);
          if (!group) {
            groups.set(row.fts_rowid, []);
            return true;
          }
          if (row.session_key && group.length < SESSION_SEARCH_OTHER_FORKS_MAX) {
            group.push({ sessionKey: row.session_key, sessionId: row.session_id });
          }
          return false;
        });
        for (const row of readVisibleRows(distinct)) {
          const hit = decode(row);
          if (!hit) {
            continue;
          }
          const group = groups.get(row.fts_rowid);
          if (group) {
            forks.set(hit, group);
          }
          if (recent) {
            hits.push(hit);
            if (hits.length > limit) {
              return;
            }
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
        const kept = new Set(hits.map((hit) => forks.get(hit)));
        const last = visible.at(-1)?.fts_rowid;
        for (const [id, group] of groups) {
          if (id !== last && !kept.has(group)) {
            groups.delete(id);
          }
        }
      }
      for (const row of iterateRows(stream)) {
        if (pastEnd(row)) {
          break;
        }
        batch.push(row);
        if (batch.length === batchSize) {
          yield* retainBatch(batch);
          batch = [];
        }
      }
      if (batch.length) {
        yield* retainBatch(batch);
      }
      hits = hits.map((hit) => withOtherForks(hit, forks.get(hit)));
    } else {
      const windowedCandidates = candidates.$if(recentWindow, (builder) => {
        const matches = eligibleRows(match)
          .select(["mapped.id", "window.session_key"])
          .orderBy(useFts ? fullText.identity(textIndex) : "mapped.id", "desc")
          .limit(SESSION_SEARCH_SCAN_WINDOW);
        const recentRows = useFts
          ? []
          : executeSqliteQuerySync(
              connection,
              eligibleRows(expression.and([]), false)
                .select(["mapped.id", "window.session_key"])
                .orderBy("mapped.id", "desc")
                .limit(SESSION_SEARCH_SCAN_WINDOW),
            ).rows;
        const oldestRecent =
          recentRows.length === SESSION_SEARCH_SCAN_WINDOW ? recentRows.at(-1)!.id : undefined;
        const ids: number[] = [];
        const chats = new Set<string>();
        let before: number | undefined;
        for (let first = true; ; first = false) {
          if (params.stopFlag && Atomics.load(params.stopFlag, 0)) {
            throw new Error("Session search was replaced by a newer one");
          }
          const floor = first
            ? oldestRecent
            : useFts
              ? undefined
              : before! - SESSION_SEARCH_SCAN_STEP;
          const windowFull = ids.length >= SESSION_SEARCH_SCAN_WINDOW;
          const page = matches
            .$if(floor !== undefined, (rows) => rows.where("mapped.id", ">=", floor!))
            .$if(before !== undefined, (rows) => rows.where("mapped.id", "<", before!))
            .$if(windowFull, (rows) => rows.where("window.session_key", "not in", [...chats]));
          let read = 0;
          for (const row of postgres
            ? executeSqliteQuerySync(connection, page).rows
            : iterateSqliteQuerySync(connection, page)) {
            read++;
            before = row.id;
            if (windowFull && chats.has(row.session_key)) {
              continue;
            }
            ids.push(row.id);
            chats.add(row.session_key);
            if (!first && chats.size > limit) {
              break;
            }
          }
          const pageDone = read < SESSION_SEARCH_SCAN_WINDOW;
          before = pageDone ? (floor ?? before) : before;
          if (chats.size > limit || (pageDone && (floor ?? 0) <= 1)) {
            break;
          }
        }
        if (
          metadataSessionKeys &&
          (chats.size > limit || ids.length >= SESSION_SEARCH_SCAN_WINDOW)
        ) {
          for (const key of [...chats, ...recentRows.map((row) => row.session_key)]) {
            metadataSessionKeys.add(key);
          }
        }
        return builder
          .where("mapped.id", "in", sqliteNumberSet(ids))
          .where(fullText.identity(textIndex), ">=", ids.at(-1) ?? 0);
      });
      const withHits = db
        .with(
          (cte) => cte("scores").materialized(),
          () => windowedCandidates,
        )
        .with(
          (cte) => cte("hits").materialized(),
          (scored) =>
            recent || (!useFts && !recentWindow)
              ? windowedCandidates.orderBy(order).limit(limit + 1)
              : scored
                  .selectFrom("scores")
                  .crossJoin("session_transcript_fts")
                  .where((eb) => eb(fullText.identity(textIndex), "=", eb.ref("scores.fts_rowid")))
                  .$if(!recentWindow, (builder) =>
                    builder.where("scores.rank", "in", (eb) =>
                      eb
                        .selectFrom("scores")
                        .select("rank")
                        .orderBy("rank", ranking.order)
                        .limit(limit + 1),
                    ),
                  )
                  .$if(recentWindow, (builder) =>
                    builder.orderBy((eb) =>
                      eb.fn
                        .agg<number>("row_number")
                        .over((window) =>
                          window
                            .partitionBy("scores.session_key")
                            .orderBy("scores.rank", ranking.order)
                            .orderBy(orderedTimestamp, "desc")
                            .orderBy("session_transcript_fts.message_id", "asc")
                            .orderBy("scores.fts_rowid"),
                        ),
                    ),
                  )
                  .select([
                    "scores.session_key",
                    "scores.session_id",
                    "scores.fts_rowid",
                    "scores.rank",
                  ])
                  .orderBy("scores.rank", ranking.order)
                  .orderBy(orderedTimestamp, "desc")
                  .orderBy("session_transcript_fts.message_id", "asc")
                  .orderBy("scores.fts_rowid")
                  .limit(limit + 1),
        );
      const rowId = fullText.identity(textIndex);
      const rows = executeSqliteQuerySync(
        database.db,
        (postgres || !useFts
          ? withHits
              .selectFrom("hits")
              .crossJoin("session_transcript_fts")
              .$if(!postgres, (builder) => builder.where(match))
          : withHits
              .selectFrom("session_transcript_fts")
              .crossJoin("hits")
              .where(match)
              .where((eb) =>
                eb.and([
                  eb(
                    rowId,
                    ">=",
                    eb.selectFrom("hits").select((hit) => hit.fn.min("hits.fts_rowid").as("first")),
                  ),
                  eb(
                    rowId,
                    "<=",
                    eb.selectFrom("hits").select((hit) => hit.fn.max("hits.fts_rowid").as("last")),
                  ),
                ]),
              )
        )
          .where((eb) => eb(rowId, "=", eb.ref("hits.fts_rowid")))
          .select([
            "hits.session_key",
            "hits.fts_rowid",
            "hits.session_id",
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
        return hit ? [withOtherForks(hit, readOtherForks(row.fts_rowid, hit.sessionId))] : [];
      });
    }
    if (hits.length > 0 || substringTerms.length > 0) {
      break;
    }
    for (const clause of fullQuery.clauses) {
      if (isTranscriptSearchSubstringTerm(clause.text)) {
        substringClauses.set(clause.text, { ...clause, prefix: true });
      }
    }
  } while (substringClauses.size > 0);
  const pageHits = recentWindow
    ? takeSessionSpreadSearchHits(hits, limit, (hit) => hit.sessionKey)
    : hits.slice(0, limit);
  if (metadataSessionKeys && hits.length > limit) {
    for (const hit of hits) {
      if (!pageHits.includes(hit)) {
        metadataSessionKeys.add(hit.sessionKey);
      }
    }
  }
  success = true;
  return {
    hits: pageHits,
    truncated: hits.length > limit,
    ...(staleSessionIds.length > 0 ? { staleSessionIds } : {}),
    ...(metadataSessionKeys && { metadataSessionKeys: [...metadataSessionKeys] }),
    ...(archivedTranscriptsExcluded > 0 ? { archivedTranscriptsExcluded } : {}),
  };
}
