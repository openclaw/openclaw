import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expressionBuilder, sql, type Compilable, type InferResult } from "kysely";
import { admitStoreSearch } from "../../infra/database-engine/adapters.js";
import { DatabaseSearchCapabilityUnavailableError } from "../../infra/database-engine/capability-unavailable.js";
import { jsonPathValue, jsonType } from "../../infra/database-engine/json-values.js";
import { engineStringPosition } from "../../infra/database-engine/scalar.js";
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
import { runSqliteReadSnapshotSync } from "../../infra/sqlite-transaction.js";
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
import {
  boundSessionTranscriptSearchSnippet,
  compareSessionTranscriptSearchHits,
  isTranscriptSearchSubstringTerm,
  SESSION_SEARCH_COLD_FILTER_BATCH_SIZE,
  SESSION_SEARCH_MATCH_MARKERS,
  SESSION_SEARCH_SCAN_WINDOW,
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
import { transcriptEventJsonSql } from "./transcript-payload-read.js";

const RECOVERY_WINDOW = 256;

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
  const connection = database.db;
  const db = getNodeSqliteKysely<DB>(connection);
  const postgres = isPostgresSqlConnection(connection);
  using _ =
    filtered && postgres
      ? { [Symbol.dispose]: beginPostgresReadOnlyTransaction(connection) }
      : null;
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
  const topic = params.recoveryTopic;
  let recoveryIds: number[] | undefined;
  let recoveryTruncated = false;
  if (topic) {
    if (
      params.sessionKeys?.length !== 1 ||
      params.sessionKeys[0] !== topic.sessionKey ||
      filtered
    ) {
      return { found: false, hits: [], truncated: false };
    }
    const candidates = db
      .selectFrom("session_transcript_fts_rows as mapped")
      .innerJoin(selectedWindows.as("window"), "window.session_id", "mapped.session_id")
      .innerJoin("transcript_event_identities as identity", (join) =>
        join
          .onRef("identity.session_id", "=", "mapped.session_id")
          .onRef("identity.event_id", "=", "mapped.message_id"),
      )
      .innerJoin("session_transcript_active_events as active", (join) =>
        join
          .onRef("active.session_id", "=", "identity.session_id")
          .onRef("active.event_seq", "=", "identity.seq"),
      )
      .innerJoin("session_transcript_index_state as state", "state.session_id", "mapped.session_id")
      .where("state.needs_rebuild", "=", 0)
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
      .where("active.context_eligible", "=", 1)
      .select(["mapped.id", "identity.session_id", "identity.seq", "identity.event_id"])
      .orderBy("mapped.id", "desc")
      .limit(RECOVERY_WINDOW + 1);
    const event = transcriptEventJsonSql(connection, "event");
    const originPath = sql.val("$.message.__openclaw.requesterOrigin");
    const events = db
      .selectFrom(candidates.as("candidate"))
      .innerJoin("transcript_events as event", (join) =>
        join
          .onRef("event.session_id", "=", "candidate.session_id")
          .onRef("event.seq", "=", "candidate.seq"),
      )
      .select((eb) => [
        "candidate.id",
        "candidate.event_id",
        eb
          .case()
          .when(
            eb.and([
              eb("event.message_role", "=", "user"),
              eb(jsonType(connection, event, originPath), "=", "object"),
            ]),
          )
          .then(jsonPathValue(connection, event, originPath, "json"))
          .else(null)
          .end()
          .as("origin"),
      ])
      .$if(Boolean(topic.verifyRoot), (builder) =>
        builder.select((eb) => [
          jsonPathValue(connection, event, eb.val("$.message.__openclaw.transport.messageId")).as(
            "messageId",
          ),
          jsonPathValue(connection, event, eb.val("$.message.__openclaw.transport.replyToId")).as(
            "replyToId",
          ),
        ]),
      )
      .orderBy("candidate.id", "desc");
    const rows = executeSqliteQuerySync(connection, events).rows;
    recoveryTruncated = rows.length > RECOVERY_WINDOW;
    recoveryIds = [];
    let verified = !topic.verifyRoot;
    for (const row of rows.slice(0, RECOVERY_WINDOW)) {
      if (!row.origin) {
        continue;
      }
      const origin: unknown = JSON.parse(row.origin);
      if (
        !isRecord(origin) ||
        origin.sessionKey !== topic.sessionKey ||
        origin.messageProvider !== topic.messageProvider ||
        origin.accountId !== topic.accountId ||
        origin.chatType !== topic.chatType ||
        origin.conversationId !== topic.conversationId ||
        origin.groupSpace !== topic.groupSpace
      ) {
        continue;
      }
      const thread =
        typeof origin.messageThreadId === "number" && Number.isSafeInteger(origin.messageThreadId)
          ? String(origin.messageThreadId)
          : origin.messageThreadId;
      if (topic.verifyRoot) {
        if (
          !row.messageId ||
          row.replyToId != null ||
          (thread !== undefined && thread !== row.messageId)
        ) {
          continue;
        }
        if (row.event_id === topic.currentEntryId && thread === topic.messageThreadId) {
          verified = true;
        }
      } else if (thread !== topic.messageThreadId) {
        continue;
      }
      if (row.event_id !== topic.currentEntryId) {
        recoveryIds.push(row.id);
      }
    }
    if (!verified || !recoveryIds.length) {
      return { found: true, hits: [], truncated: recoveryTruncated };
    }
  }
  const cold = db
    .selectFrom("session_transcript_cold_archives as cold")
    .innerJoin(selectedWindows.as("window"), "window.session_id", "cold.session_id");
  let archivedTranscriptsExcluded = 0;
  if (filtered) {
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
    if (postgres) {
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
  let substringTerms: string[] = [];
  let scanTruncated = false;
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
    const needles = substringTerms.map((term) =>
      postgres ? term.toLowerCase() : term.replace(/[A-ZＡ-Ｚ]/g, (letter) => letter.toLowerCase()),
    );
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
    const substringPositions = needles.map((needle) =>
      engineStringPosition(database.db, foldedText, expression.val(needle)),
    );
    let substringMatches = substringPositions;
    if (hasFullWidth) {
      const patterns: string[] = [];
      substringMatches = needles.flatMap((needle) => {
        if (/[ａ-ｚ]/.test(needle)) {
          patterns.push(
            Array.from(needle, (letter) =>
              /[a-zａ-ｚ]/.test(letter)
                ? `[${letter}${letter.toUpperCase()}]`
                : escapeRegExp(letter),
            ).join(""),
          );
          return [];
        }
        return [engineStringPosition(database.db, loweredText, expression.val(needle))];
      });
      substringMatches.push(
        expression.fn<number>("openclaw_transcript_match", [
          expression.ref("text"),
          expression.val(JSON.stringify(patterns)),
        ]),
      );
    }
    const indexedMatch = useFts ? [fullText.match(textIndex, literalQuery)] : [];
    const match = expression.and([
      ...indexedMatch,
      ...substringMatches.map((position) => expression(position, ">", 0)),
    ]);
    const recent = params.order === "recent";
    const timestampColumn = expression.ref("session_transcript_fts.timestamp");
    const orderedTimestamp = expression.fn.coalesce(
      postgres ? timestampColumn : expression.cast<number>(timestampColumn, "real"),
      expression.lit(0),
    );
    const order = recent
      ? sql`${orderedTimestamp} desc, fts_rowid desc`
      : sql`rank ${/* kysely-allow-raw: Capability order is the closed asc/desc union. */ sql.raw(ranking.order)}, ${orderedTimestamp} desc, session_transcript_fts.message_id asc`;
    const eligibleRows = (rowMatch: typeof match) =>
      (useFts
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
        .$if(recoveryIds !== undefined, (builder) =>
          builder
            .where("mapped.id", "in", sqliteNumberSet(recoveryIds!))
            .where("role", "=", "user"),
        )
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
        );
    const candidates = eligibleRows(match).select([
      "window.session_key",
      fullText.identity(textIndex).as("fts_rowid"),
      useFts ? ranking.value.as("rank") : sql.lit(0).as("rank"),
    ]);
    const ordered = candidates
      .select([
        "session_transcript_fts.session_id",
        "session_transcript_fts.message_id",
        "session_transcript_fts.role",
        "session_transcript_fts.timestamp",
      ])
      .$if(useFts || postgres || recent, (builder) =>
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
    const text = expression.ref("text");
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
      (substringPositions[0] ?? sql.lit(null)).as("substring_focus"),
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
      const located: { snippet: string; firstLine: number | null; lines: number[] } | undefined =
        pgLocatedSnippet ? JSON.parse(row.snippet) : undefined;
      let preview = boundSessionTranscriptSearchSnippet(
        located?.snippet ?? row.snippet,
        typeof focus === "string" ? { markedSnippet: focus } : undefined,
        params.includeMatchLines ? (row.snippet_line ?? undefined) : undefined,
      );
      if (located && located.firstLine !== null && located.lines.length) {
        const cropped = located.snippet.length > SESSION_SEARCH_SNIPPET_MAX_CHARS;
        const visibleLength = preview.snippet.length - (cropped ? 1 : 0);
        const last = transcriptLineAt(located.snippet, visibleLength - 1);
        const lines = located.lines.filter((line) => line <= last);
        if (lines.length) {
          const first = located.firstLine;
          preview.matchLines = lines.map((line) => first + line);
        }
      }
      if (typeof row.substring_text === "string" && typeof row.substring_focus === "number") {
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
      hits = [];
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
        for (const row of readVisibleRows(visible)) {
          const hit = decode(row);
          if (!hit) {
            continue;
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
      }
      // The final partial batch can outlive the ranking cursor. Keep its SQLite
      // snapshot open so a concurrent index rebuild cannot reuse a selected row ID.
      const snapshot = deferSnippets
        ? iterateSqliteQuerySync(database.db, selectedWindows.limit(1))
        : undefined;
      try {
        if (snapshot?.next().done) {
          break;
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
      } finally {
        snapshot?.return?.();
      }
    } else {
      const newestRows = (count: number) =>
        eligibleRows(expression.and(indexedMatch))
          .select("mapped.id")
          .orderBy("mapped.id", "desc")
          .limit(count);
      const recentWindow = params.recentWindow === true && !recent;
      const scanWindowed = recentWindow && substringTerms.length > 0;
      const scannedIds = scanWindowed
        ? executeSqliteQuerySync(database.db, newestRows(SESSION_SEARCH_SCAN_WINDOW + 1)).rows.map(
            (row) => row.id,
          )
        : [];
      if (scanWindowed) {
        scanTruncated = scannedIds.length > SESSION_SEARCH_SCAN_WINDOW;
      }
      const windowIds = scannedIds.slice(0, SESSION_SEARCH_SCAN_WINDOW);
      const windowedCandidates = candidates.$if(scanWindowed, (builder) =>
        builder.where((eb) =>
          windowIds.length > 0 ? eb("mapped.id", "in", windowIds) : eb.lit(false),
        ),
      );
      const selectedHits =
        recent || !useFts
          ? windowedCandidates.orderBy(order).limit(limit + 1)
          : db
              .with(
                (cte) => cte("scores").materialized(),
                () =>
                  windowedCandidates.$if(recentWindow, (builder) =>
                    builder
                      .orderBy(fullText.identity(textIndex), "desc")
                      .limit(SESSION_SEARCH_SCAN_WINDOW),
                  ),
              )
              .selectFrom("scores")
              .crossJoin("session_transcript_fts")
              .where((eb) => eb(fullText.identity(textIndex), "=", eb.ref("scores.fts_rowid")))
              .where("scores.rank", "in", (eb) =>
                eb
                  .selectFrom("scores")
                  .select("rank")
                  .orderBy("rank", ranking.order)
                  .limit(limit + 1),
              )
              .select(["scores.session_key", "scores.fts_rowid", "scores.rank"])
              .orderBy("scores.rank", ranking.order)
              .orderBy(orderedTimestamp, "desc")
              .orderBy("session_transcript_fts.message_id", "asc")
              .limit(limit + 1);
      const withHits = db.with(
        (cte) => cte("hits").materialized(),
        () => selectedHits,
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
    substringTerms = fullQuery.clauses
      .map((clause) => clause.text)
      .filter(isTranscriptSearchSubstringTerm);
  } while (substringTerms.length > 0);
  return {
    found: true,
    hits: hits.slice(0, limit),
    truncated: hits.length > limit || scanTruncated || recoveryTruncated,
    ...(archivedTranscriptsExcluded > 0 ? { archivedTranscriptsExcluded } : {}),
  };
}
