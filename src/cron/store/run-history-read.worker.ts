import { MAX_DATE_TIMESTAMP_MS } from "@openclaw/normalization-core/number-coercion";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { uniqueValues } from "@openclaw/normalization-core/string-normalization";
import {
  expressionBuilder,
  sql,
  type Expression,
  type RawBuilder,
  type SelectQueryBuilder,
} from "kysely";
import {
  jsonLastStringValue,
  jsonNativeFieldsValid,
  jsonPickObject,
  jsonType,
  jsonValid,
  jsonExtractText,
} from "../../infra/database-engine/json-values.js";
import {
  beginOwnedReadSnapshot,
  runOwnedReadSnapshotSync,
} from "../../infra/database-engine/owned-read-snapshot.js";
import {
  engineGreatest,
  engineLeast,
  engineStringPosition,
} from "../../infra/database-engine/scalar.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
  iterateSqliteQuerySync,
} from "../../infra/kysely-sync.js";
import { isPostgresSqlConnection, type EngineConnection } from "../../infra/sql-connection.js";
import { foldSearchCase } from "../../shared/search-case.js";
import type { DB } from "../../state/openclaw-state-db.generated.js";
import {
  compareCronRunRecordsNewestFirst,
  cronRunRecordStoreKey,
  cronRunRecordToRunLogEntry,
} from "../run-history-detail.js";
import {
  cronRunHistoryMatchesQuery,
  normalizeCronRunHistoryPageOptions,
  projectCronRunHistoryPage,
  selectCronRunHistoryPage,
} from "../run-history.js";
import { cronRunEntryMatchesLink } from "../run-link.js";
import type {
  CronRunHistoryCandidates,
  CronRunHistoryHydratedPage,
  CronRunHistoryPageQuery,
  CronRunHistorySelector,
} from "./read-only.types.js";
import { decodeCronRunHistoryRow } from "./run-history.kernel.js";
import type { CronRunRecord } from "./run-history.types.js";

const SELECTION_KEYS = [
  "kind",
  "storeKey",
  "status",
  "delivered",
  "deliveryStatus",
  "runId",
  "runAtMs",
  "sessionId",
];
const SEARCH_KEYS = ["error", "summary", "deliveryError", "errorReason", "diagnostics", "delivery"];
const RESPONSE_KEYS = [
  ...SELECTION_KEYS,
  "completionStatus",
  "error",
  "summary",
  "result",
  "errorReason",
  "deliveryError",
  "deliverySuppressionReason",
  "durationMs",
  "nextRunAtMs",
  "triggerFired",
  "model",
  "provider",
  "usage",
];
const TRACE_KEYS = ["diagnostics", "delivery", "failureNotificationDelivery"];
const CANDIDATE_BATCH_SIZE = 512;
const MAX_SQL_OFFSET = 2_147_483_647;
const MAX_QUERY_PREFILTER_TOKENS = 8;
const MAX_QUERY_PREFILTER_JOB_IDS = 64;
const CRON_EXECUTION_ID_RE = /^cron:(.+):(\d+)$/u;
const ASCII_QUERY_TOKEN_RE = /^[\x21-\x7e]+$/u;
type SqlIntValue = number | string | bigint;
type SearchMatchSortKey = Pick<
  CronRunRecord,
  "id" | "createdAt" | "startedAt" | "endedAt" | "lastEventAt"
>;

function toSqlInt(value: SqlIntValue | null | undefined): number {
  return Number(value ?? 0);
}

function historyQuery(db: EngineConnection, keys: string[], search: boolean) {
  const query = getNodeSqliteKysely<Pick<DB, "task_runs">>(db);
  return query
    .selectFrom("task_runs")
    .select((eb) => [
      "task_id",
      "source_id",
      "run_id",
      "agent_id",
      "child_session_key",
      "created_at",
      "started_at",
      "ended_at",
      "last_event_at",
      "status",
      /* kysely-allow-raw: Portable CASE bounds large JSON before it crosses the driver. */
      sql<string | null>`CASE WHEN ${jsonValid(db, eb.ref("detail_json"))}
      THEN ${jsonPickObject(db, eb.ref("detail_json"), keys)} END`.as("detail_json"),
      ...(search ? (["error", "terminal_summary"] as const) : []),
    ])
    .where("runtime", "=", "cron");
}

type HistoryRow = Awaited<ReturnType<ReturnType<typeof historyQuery>["execute"]>>[number];

function sqliteNeedsLastKeyScan(
  db: EngineConnection,
  detail: Expression<string | null>,
  key: string,
): RawBuilder<number> {
  const needle = JSON.stringify(key);
  const firstPos = engineStringPosition(db, detail, sql.val(needle));
  const hasEscape = engineStringPosition(db, detail, sql.val("\\u"));
  return /* kysely-allow-raw: Fast duplicate-or-escape guard preserves JSON.parse last-key semantics without json_each on normal rows. */ sql<number>`CASE WHEN ${hasEscape} > 0 OR (${firstPos} > 0 AND instr(substr(${detail}, ${firstPos} + ${sql.val(needle.length)}), ${sql.val(needle)}) > 0) THEN 1 ELSE 0 END`;
}

function jsonLastTextFast(
  db: EngineConnection,
  detail: Expression<string | null>,
  key: string,
): RawBuilder<string | null> {
  const detailText = taskRunsEb.fn.coalesce(detail, taskRunsEb.val(""));
  if (isPostgresSqlConnection(db)) {
    return jsonLastStringValue(db, detailText, [key]);
  }
  const needsScan = sqliteNeedsLastKeyScan(db, detail, key);
  return /* kysely-allow-raw: Use json_extract when key is unique and unescaped; fall back to jsonLastStringValue otherwise. */ sql<
    string | null
  >`CASE WHEN ${needsScan} = 1 THEN ${jsonLastStringValue(db, detailText, [key])}
    WHEN ${jsonType(db, detail, [key])} = 'text' THEN ${jsonExtractText(db, detail, key)}
    ELSE NULL END`;
}

function jsonLastDeliveredTrueFast(
  db: EngineConnection,
  detail: Expression<string | null>,
): RawBuilder<number> {
  if (isPostgresSqlConnection(db)) {
    return /* kysely-allow-raw: Native JSONB boolean check preserves last-key semantics on PostgreSQL. */ sql<number>`CASE WHEN (${detail}::jsonb -> 'delivered') = 'true'::jsonb THEN 1 ELSE 0 END`;
  }
  const needsScan = sqliteNeedsLastKeyScan(db, detail, "delivered");
  return /* kysely-allow-raw: Use json_type when delivered is unique and unescaped; fall back to last json_each member otherwise. */ sql<number>`CASE WHEN ${needsScan} = 1 THEN coalesce((SELECT CASE WHEN type = 'true' THEN 1 ELSE 0 END FROM json_each(${detail}) WHERE key = 'delivered' ORDER BY id DESC LIMIT 1), 0)
    WHEN ${jsonType(db, detail, ["delivered"])} = 'true' THEN 1
    ELSE 0 END`;
}

function jsonLastRunAtMsEqualsFast(
  db: EngineConnection,
  detail: Expression<string | null>,
  runAtMs: number,
): RawBuilder<number> {
  if (isPostgresSqlConnection(db)) {
    return /* kysely-allow-raw: Native JSONB numeric equality avoids double precision overflow on out-of-range JSON numbers. */ sql<number>`CASE WHEN (${detail}::jsonb -> 'runAtMs') = to_jsonb(${sql.val(runAtMs)}::bigint) THEN 1 ELSE 0 END`;
  }
  const needsScan = sqliteNeedsLastKeyScan(db, detail, "runAtMs");
  return /* kysely-allow-raw: Use json_extract when runAtMs is unique and unescaped; fall back to last json_each member otherwise. */ sql<number>`CASE WHEN ${needsScan} = 1 THEN coalesce((SELECT CASE WHEN type IN ('integer', 'real') AND value = ${sql.val(runAtMs)} THEN 1 ELSE 0 END FROM json_each(${detail}) WHERE key = 'runAtMs' ORDER BY id DESC LIMIT 1), 0)
    WHEN ${jsonType(db, detail, ["runAtMs"])} IN ('integer', 'real') AND json_extract(${detail}, '$.runAtMs') = ${sql.val(runAtMs)} THEN 1
    ELSE 0 END`;
}

const taskRunsEb = expressionBuilder<Pick<DB, "task_runs">, "task_runs">();

function normalizedCreatedAtExpr(db: EngineConnection): RawBuilder<number> {
  const c = taskRunsEb.ref("created_at");
  const s = taskRunsEb.fn.coalesce("started_at", "created_at");
  const l = taskRunsEb.fn.coalesce("last_event_at", "created_at");
  const e = taskRunsEb.fn.coalesce("ended_at", "created_at");
  return /* kysely-allow-raw: Portable timestamp floor matching normalizeCronRunTimestamps. */ sql<number>`${engineLeast(db, [c, s, l, e])}`;
}

function normalizedTimestampExpr(
  db: EngineConnection,
  normC: RawBuilder<number>,
): RawBuilder<number> {
  const rawE = /* kysely-allow-raw: Portable terminal fallback matching normalizeCronRunTimestamps. */ sql<number>`CASE WHEN status NOT IN ('queued', 'running') THEN coalesce(ended_at, last_event_at, created_at) ELSE ended_at END`;
  const floorRef = /* kysely-allow-raw: Portable timestamp floor for ended/last-event clamping. */ sql<number>`coalesce(started_at, ${normC})`;
  return /* kysely-allow-raw: Portable resolved run timestamp matching resolveCronRunRecordTimestamp. */ sql<number>`CASE
    WHEN (${rawE}) IS NOT NULL THEN ${engineGreatest(db, [rawE, floorRef])}
    WHEN last_event_at IS NOT NULL THEN ${engineGreatest(db, [taskRunsEb.fn.coalesce("last_event_at", "created_at"), floorRef])}
    ELSE ${normC}
  END`;
}

function nonBlankSourceIdPredicate(db: EngineConnection): RawBuilder<number> {
  return isPostgresSqlConnection(db)
    ? /* kysely-allow-raw: Portable non-blank jobId check matching readNonBlankString. */ sql<number>`CASE WHEN source_id IS NOT NULL AND btrim(source_id, E' \t\n\r') != '' THEN 1 ELSE 0 END`
    : /* kysely-allow-raw: Portable non-blank jobId check matching readNonBlankString. */ sql<number>`CASE WHEN source_id IS NOT NULL AND trim(source_id, ' ' || char(9) || char(10) || char(13)) != '' THEN 1 ELSE 0 END`;
}

function hasNonAsciiExpr(db: EngineConnection, expr: Expression<string>): RawBuilder<boolean> {
  return isPostgresSqlConnection(db)
    ? /* kysely-allow-raw: Portable non-ASCII detection preserves Unicode case/NFC matching. */ sql<boolean>`octet_length(${expr}) != char_length(${expr})`
    : /* kysely-allow-raw: Portable non-ASCII detection preserves Unicode case/NFC matching. */ sql<boolean>`length(CAST(${expr} AS BLOB)) != length(${expr})`;
}

function validCronRunDetailPredicate(
  db: EngineConnection,
  detail: Expression<string | null>,
  storeKey: string,
): RawBuilder<number> {
  return /* kysely-allow-raw: Guarded JSON1/JSONB predicate avoids json_each on non-matching rows. */ sql<number>`CASE WHEN ${jsonNativeFieldsValid(db, detail)} THEN
    CASE WHEN ${jsonType(db, detail)} = 'object'
      AND ${jsonLastTextFast(db, detail, "kind")} = 'cron-run'
      AND ${jsonLastTextFast(db, detail, "storeKey")} = ${sql.val(storeKey)}
    THEN 1 ELSE 0 END
  ELSE 0 END`;
}

function exactRunIdPredicate(
  db: EngineConnection,
  detail: Expression<string | null>,
  runId: string,
): RawBuilder<number> {
  const detailRunId = jsonLastTextFast(db, detail, "runId");
  const fallbackRunId = taskRunsEb.fn.coalesce("run_id", taskRunsEb.val(""));
  return /* kysely-allow-raw: Guarded JSON runId fallback matches cronRunRecordToRunLogEntry last-key semantics. */ sql<number>`CASE WHEN ${jsonNativeFieldsValid(db, detail)} THEN
    CASE WHEN (
      (${detailRunId} IS NOT NULL AND ${detailRunId} = ${sql.val(runId)})
      OR (${detailRunId} IS NULL AND ${fallbackRunId} = ${sql.val(runId)})
    ) THEN 1 ELSE 0 END
  ELSE 0 END`;
}

function aliasRunIdPredicate(
  db: EngineConnection,
  detail: Expression<string | null>,
  runId: string,
): RawBuilder<number> {
  const detailSessionId = jsonLastTextFast(db, detail, "sessionId");
  const sessionClause = sql`(${detailSessionId} IS NOT NULL AND ${detailSessionId} = ${sql.val(runId)})`;
  const linkMatch = CRON_EXECUTION_ID_RE.exec(runId);
  if (!linkMatch) {
    return /* kysely-allow-raw: Guarded sessionId alias check matches cronRunEntryMatchesLink. */ sql<number>`CASE WHEN ${jsonNativeFieldsValid(db, detail)} THEN CASE WHEN ${sessionClause} THEN 1 ELSE 0 END ELSE 0 END`;
  }
  const linkedJobId = linkMatch[1]!;
  const linkedRunAtMs = Number(linkMatch[2]!);
  if (
    !Number.isSafeInteger(linkedRunAtMs) ||
    linkedRunAtMs < 0 ||
    linkedRunAtMs > MAX_DATE_TIMESTAMP_MS
  ) {
    return /* kysely-allow-raw: Guarded sessionId alias check matches cronRunEntryMatchesLink. */ sql<number>`CASE WHEN ${jsonNativeFieldsValid(db, detail)} THEN CASE WHEN ${sessionClause} THEN 1 ELSE 0 END ELSE 0 END`;
  }
  return /* kysely-allow-raw: Guarded alias check matches cronRunEntryMatchesLink. */ sql<number>`CASE WHEN ${jsonNativeFieldsValid(db, detail)} THEN
    CASE WHEN ${sessionClause} OR (source_id = ${sql.val(linkedJobId)} AND ${jsonLastRunAtMsEqualsFast(db, detail, linkedRunAtMs)} = 1)
    THEN 1 ELSE 0 END
  ELSE 0 END`;
}

function statusesPredicate(
  db: EngineConnection,
  detail: Expression<string | null>,
  statuses: readonly string[],
): RawBuilder<number> {
  return /* kysely-allow-raw: Guarded status predicate matches selectCronRunHistoryPage. */ sql<number>`CASE WHEN ${jsonNativeFieldsValid(db, detail)} THEN
    CASE WHEN ${jsonLastTextFast(db, detail, "status")} IN (${sql.join(statuses.map((value) => sql.val(value)))})
    THEN 1 ELSE 0 END
  ELSE 0 END`;
}

function deliveryStatusesPredicate(
  db: EngineConnection,
  detail: Expression<string | null>,
  deliveryStatuses: readonly string[],
): RawBuilder<number> {
  const deliveryStatusText = jsonLastTextFast(db, detail, "deliveryStatus");
  return /* kysely-allow-raw: Guarded effective deliveryStatus matches legacy delivered fallback. */ sql<number>`CASE WHEN ${jsonNativeFieldsValid(db, detail)} THEN
    CASE WHEN (
      CASE
        WHEN ${deliveryStatusText} IN ('delivered', 'not-delivered', 'unknown', 'not-requested')
          THEN ${deliveryStatusText}
        WHEN ${jsonLastDeliveredTrueFast(db, detail)} = 1 THEN 'delivered'
        ELSE 'not-requested'
      END
    ) IN (${sql.join(deliveryStatuses.map((value) => sql.val(value)))})
    THEN 1 ELSE 0 END
  ELSE 0 END`;
}

function asciiQueryPrefilterPredicates(
  db: EngineConnection,
  normalizedQuery: string,
  jobNameById?: Record<string, string>,
): RawBuilder<number>[] {
  const tokens = uniqueValues(
    normalizedQuery
      .split(/\s+/u)
      .filter(
        (token) =>
          ASCII_QUERY_TOKEN_RE.test(token) && !token.includes('"') && !token.includes("\\"),
      ),
  )
    .toSorted((left, right) => right.length - left.length)
    .slice(0, MAX_QUERY_PREFILTER_TOKENS);
  if (tokens.length === 0) {
    return [];
  }
  const predicates: RawBuilder<number>[] = [];
  const detailText = taskRunsEb.fn.coalesce("detail_json", taskRunsEb.val(""));
  const errorText = taskRunsEb.fn.coalesce("error", taskRunsEb.val(""));
  const summaryText = taskRunsEb.fn.coalesce("terminal_summary", taskRunsEb.val(""));
  const sourceText = taskRunsEb.fn.coalesce("source_id", taskRunsEb.val(""));
  for (const token of tokens) {
    const matchingJobIds: string[] = [];
    if (jobNameById) {
      for (const [id, name] of Object.entries(jobNameById)) {
        if (
          foldSearchCase(normalizeLowercaseStringOrEmpty(name)).normalize("NFC").includes(token)
        ) {
          matchingJobIds.push(id);
          if (matchingJobIds.length > MAX_QUERY_PREFILTER_JOB_IDS) {
            break;
          }
        }
      }
    }
    if (matchingJobIds.length > MAX_QUERY_PREFILTER_JOB_IDS) {
      continue;
    }
    const jobClause =
      matchingJobIds.length > 0
        ? sql`source_id IN (${sql.join(matchingJobIds.map((id) => sql.val(id)))}) OR `
        : sql``;
    predicates.push(/* kysely-allow-raw: Sound ASCII pre-filter preserves Unicode, NFC, escape, and jobName matches. */ sql<number>`CASE WHEN (
        ${jobClause}${engineStringPosition(db, sql`lower(${detailText})`, sql.val(token))} > 0
        OR ${engineStringPosition(db, sql`lower(${errorText})`, sql.val(token))} > 0
        OR ${engineStringPosition(db, sql`lower(${summaryText})`, sql.val(token))} > 0
        OR ${engineStringPosition(db, sql`lower(${sourceText})`, sql.val(token))} > 0
        OR ${engineStringPosition(db, detailText, sql.val("\\u"))} > 0
        OR ${hasNonAsciiExpr(db, detailText)}
        OR ${hasNonAsciiExpr(db, errorText)}
        OR ${hasNonAsciiExpr(db, summaryText)}
        OR ${hasNonAsciiExpr(db, sourceText)}
      ) THEN 1 ELSE 0 END`);
  }
  return predicates;
}

function* readHistoryCandidateRows(
  db: EngineConnection,
  select: ReturnType<typeof historyQuery>,
  batchSize = CANDIDATE_BATCH_SIZE,
): IterableIterator<HistoryRow> {
  if (!isPostgresSqlConnection(db)) {
    yield* iterateSqliteQuerySync(db, select);
    return;
  }
  const bounded = select.limit(batchSize);
  const snapshot = db.isTransaction ? undefined : beginOwnedReadSnapshot(db);
  let success = false;
  try {
    let cursor: { createdAt: number; id: string } | undefined;
    for (;;) {
      const after = cursor;
      const rows = executeSqliteQuerySync(
        db,
        after
          ? bounded.where((eb) =>
              eb(eb.refTuple("created_at", "task_id"), ">", eb.tuple(after.createdAt, after.id)),
            )
          : bounded,
      ).rows;
      yield* rows;
      if (rows.length < batchSize) {
        success = true;
        return;
      }
      const last = rows[rows.length - 1]!;
      cursor = { createdAt: last.created_at, id: last.task_id };
    }
  } finally {
    snapshot?.close(success);
  }
}

export function readCronRunHistoryCandidatesInDatabase(
  db: EngineConnection,
  storeKey: string,
  jobId?: string,
  search?: string,
  jobNameById?: Record<string, string>,
): CronRunHistoryCandidates {
  const keys = search?.trim() ? [...SELECTION_KEYS, ...SEARCH_KEYS] : SELECTION_KEYS;
  let select = historyQuery(db, keys, Boolean(search?.trim()))
    .orderBy("created_at", "asc")
    .orderBy("task_id", "asc");
  if (jobId !== undefined) {
    select = select.where("source_id", "=", jobId);
  }
  const records: CronRunRecord[] = [];
  const queryMatches: string[] | undefined = search?.trim() ? [] : undefined;
  for (const row of readHistoryCandidateRows(db, select)) {
    const record = decodeCronRunHistoryRow(row);
    if (cronRunRecordStoreKey(record) === storeKey) {
      if (queryMatches) {
        const entry = cronRunRecordToRunLogEntry(record);
        if (entry && cronRunHistoryMatchesQuery(entry, search!, jobNameById)) {
          queryMatches.push(record.id);
        }
        if (record.detail && typeof record.detail === "object" && !Array.isArray(record.detail)) {
          for (const key of SEARCH_KEYS) {
            delete record.detail[key];
          }
        }
        delete record.error;
        delete record.summary;
      }
      records.push(record);
    }
  }
  return { records, queryMatches };
}

export function readCronRunHistoryRecordsInDatabase(
  db: EngineConnection,
  storeKey: string,
  taskIds: string[],
  view?: "full" | "summary",
): CronRunRecord[] {
  if (taskIds.length === 0) {
    return [];
  }
  const keys = view === "summary" ? RESPONSE_KEYS : [...RESPONSE_KEYS, ...TRACE_KEYS];
  return executeSqliteQuerySync(
    db,
    historyQuery(db, keys, true).where("task_id", "in", taskIds).limit(taskIds.length),
  )
    .rows.map(decodeCronRunHistoryRow)
    .filter((row) => cronRunRecordStoreKey(row) === storeKey);
}

function hasAnyValidCronRunForJob(db: EngineConnection, storeKey: string, jobId: string): boolean {
  const normC = normalizedCreatedAtExpr(db);
  const normTs = normalizedTimestampExpr(db, normC);
  const row = executeSqliteQueryTakeFirstSync(
    db,
    getNodeSqliteKysely<Pick<DB, "task_runs">>(db)
      .selectFrom("task_runs")
      .select("task_id")
      .where("runtime", "=", "cron")
      .where("source_id", "=", jobId)
      .where((eb) => eb(nonBlankSourceIdPredicate(db), "=", 1))
      .where((eb) => eb(validCronRunDetailPredicate(db, eb.ref("detail_json"), storeKey), "=", 1))
      .where((eb) => eb(normTs, ">=", 0))
      .where((eb) => eb(normTs, "<=", MAX_DATE_TIMESTAMP_MS))
      .limit(1),
  );
  return row !== undefined;
}

export function readCronRunHistoryBindingInDatabase(
  db: EngineConnection,
  storeKey: string,
  jobId: string | undefined,
  selector: CronRunHistorySelector,
): CronRunRecord[] {
  if (isPostgresSqlConnection(db) && selector.runId?.includes("\0")) {
    return [];
  }
  if (
    selector.runAtMs !== undefined &&
    (!Number.isSafeInteger(selector.runAtMs) ||
      selector.runAtMs < 0 ||
      selector.runAtMs > MAX_DATE_TIMESTAMP_MS)
  ) {
    return [];
  }
  const normC = normalizedCreatedAtExpr(db);
  const normTs = normalizedTimestampExpr(db, normC);
  let select = historyQuery(db, SELECTION_KEYS, false)
    .where((eb) => eb(nonBlankSourceIdPredicate(db), "=", 1))
    .where((eb) => eb(validCronRunDetailPredicate(db, eb.ref("detail_json"), storeKey), "=", 1))
    .where((eb) => eb(normTs, ">=", 0))
    .where((eb) => eb(normTs, "<=", MAX_DATE_TIMESTAMP_MS));
  if (jobId !== undefined) {
    select = select.where("source_id", "=", jobId);
  }
  if (selector.runId) {
    select = select.where((eb) =>
      eb(exactRunIdPredicate(db, eb.ref("detail_json"), selector.runId!), "=", 1),
    );
  }
  if (selector.runAtMs !== undefined) {
    const runAtMs = selector.runAtMs;
    select = select.where((eb) =>
      eb(
        /* kysely-allow-raw: Guarded runAtMs equality matches selectTranscriptBinding. */ sql<number>`CASE WHEN ${jsonNativeFieldsValid(db, eb.ref("detail_json"))} THEN ${jsonLastRunAtMsEqualsFast(db, eb.ref("detail_json"), runAtMs)} ELSE 0 END`,
        "=",
        1,
      ),
    );
  }
  const ordered = select.orderBy("created_at", "asc").orderBy("task_id", "asc");
  const matched: CronRunRecord[] = [];
  for (const row of readHistoryCandidateRows(db, ordered, 8)) {
    const record = decodeCronRunHistoryRow(row);
    if (cronRunRecordStoreKey(record) !== storeKey) {
      continue;
    }
    const entry = cronRunRecordToRunLogEntry(record);
    if (
      !entry ||
      (selector.runId && entry.runId !== selector.runId) ||
      (selector.runAtMs !== undefined && entry.runAtMs !== selector.runAtMs)
    ) {
      continue;
    }
    matched.push(record);
    if (matched.length >= 2) {
      break;
    }
  }
  return matched;
}

export function readCronRunHistoryPageInDatabase(
  db: EngineConnection,
  storeKey: string,
  jobId: string | undefined,
  search: string | undefined,
  jobNameById: Record<string, string> | undefined,
  page: CronRunHistoryPageQuery,
): CronRunHistoryHydratedPage {
  const {
    jobId: normalizedJobId,
    limit,
    offset,
    statuses,
    deliveryStatuses,
    runId,
    agentId,
    query: normalizedQuery,
    sortDir,
    view,
  } = normalizeCronRunHistoryPageOptions({
    ...page,
    jobId,
    query: search,
  });
  const hasNarrowingFilter = Boolean(
    agentId || statuses || deliveryStatuses || runId || normalizedQuery,
  );
  const projectPageEntries = (records: CronRunRecord[]) =>
    projectCronRunHistoryPage(records, {
      storeKey,
      jobId: normalizedJobId,
      limit,
      offset: 0,
      sortDir,
      view,
      jobNameById,
    }).entries;

  return runOwnedReadSnapshotSync(db, () => {
    const normC = normalizedCreatedAtExpr(db);
    const normTs = normalizedTimestampExpr(db, normC);

    const applyBaseScope = <O>(
      query: SelectQueryBuilder<Pick<DB, "task_runs">, "task_runs", O>,
    ): SelectQueryBuilder<Pick<DB, "task_runs">, "task_runs", O> => {
      let next = query
        .where("runtime", "=", "cron")
        .where((eb) => eb(nonBlankSourceIdPredicate(db), "=", 1))
        .where((eb) => eb(validCronRunDetailPredicate(db, eb.ref("detail_json"), storeKey), "=", 1))
        .where((eb) => eb(normTs, ">=", 0))
        .where((eb) => eb(normTs, "<=", MAX_DATE_TIMESTAMP_MS));
      if (normalizedJobId !== undefined) {
        next = next.where("source_id", "=", normalizedJobId);
      }
      if (agentId !== undefined) {
        next = next.where("agent_id", "=", agentId);
      }
      return next;
    };

    const applyStatusFilters = <O>(
      query: SelectQueryBuilder<Pick<DB, "task_runs">, "task_runs", O>,
    ): SelectQueryBuilder<Pick<DB, "task_runs">, "task_runs", O> => {
      let next = query;
      if (statuses) {
        next = next.where((eb) =>
          eb(statusesPredicate(db, eb.ref("detail_json"), statuses), "=", 1),
        );
      }
      if (deliveryStatuses) {
        next = next.where((eb) =>
          eb(deliveryStatusesPredicate(db, eb.ref("detail_json"), deliveryStatuses), "=", 1),
        );
      }
      return next;
    };

    const emptyPage = (total = 0): CronRunHistoryHydratedPage => {
      const boundedOffset = Math.min(total, offset);
      return {
        entries: [],
        total,
        offset: boundedOffset,
        limit,
        hasMore: false,
        nextOffset: null,
        hasAnyJobRow:
          total > 0 ||
          (normalizedJobId !== undefined &&
            hasNarrowingFilter &&
            hasAnyValidCronRunForJob(db, storeKey, normalizedJobId)),
      };
    };

    if (runId) {
      if (isPostgresSqlConnection(db) && runId.includes("\0")) {
        return emptyPage(0);
      }
      const keys = normalizedQuery ? [...SELECTION_KEYS, ...SEARCH_KEYS] : SELECTION_KEYS;
      const queryMatchedTaskIds = normalizedQuery ? new Set<string>() : undefined;
      const collectRunIdCandidates = (
        select: ReturnType<typeof historyQuery>,
        predicate: (
          record: CronRunRecord,
          entry: NonNullable<ReturnType<typeof cronRunRecordToRunLogEntry>>,
        ) => boolean,
        maxMatches?: number,
        batchSize?: number,
      ): CronRunRecord[] => {
        const matched: CronRunRecord[] = [];
        for (const row of readHistoryCandidateRows(db, select, batchSize)) {
          const record = decodeCronRunHistoryRow(row);
          const entry = cronRunRecordToRunLogEntry(record);
          if (!entry || !predicate(record, entry)) {
            continue;
          }
          if (queryMatchedTaskIds) {
            if (cronRunHistoryMatchesQuery(entry, search!, jobNameById)) {
              queryMatchedTaskIds.add(record.id);
            }
            if (
              record.detail &&
              typeof record.detail === "object" &&
              !Array.isArray(record.detail)
            ) {
              for (const key of SEARCH_KEYS) {
                delete record.detail[key];
              }
            }
            delete record.error;
            delete record.summary;
          }
          matched.push(record);
          if (maxMatches !== undefined && matched.length >= maxMatches) {
            break;
          }
        }
        return matched;
      };
      const exactRows = collectRunIdCandidates(
        applyBaseScope(historyQuery(db, keys, Boolean(normalizedQuery)))
          .where((eb) => eb(exactRunIdPredicate(db, eb.ref("detail_json"), runId), "=", 1))
          .orderBy("created_at", "asc")
          .orderBy("task_id", "asc"),
        (_record, entry) => entry.runId === runId,
      );

      let candidateRecords: CronRunRecord[];
      if (exactRows.length > 0) {
        candidateRecords = exactRows;
      } else {
        queryMatchedTaskIds?.clear();
        const aliasRows = collectRunIdCandidates(
          applyBaseScope(historyQuery(db, keys, Boolean(normalizedQuery)))
            .where((eb) => eb(aliasRunIdPredicate(db, eb.ref("detail_json"), runId), "=", 1))
            .orderBy("created_at", "asc")
            .orderBy("task_id", "asc"),
          (_record, entry) => cronRunEntryMatchesLink(runId, entry),
          2,
          8,
        );
        candidateRecords = aliasRows.length === 1 ? aliasRows : [];
      }
      if (candidateRecords.length === 0) {
        return emptyPage(0);
      }
      const selected = selectCronRunHistoryPage(candidateRecords, {
        storeKey,
        jobId: normalizedJobId,
        agentId,
        runId,
        statuses: statuses ?? undefined,
        deliveryStatuses: deliveryStatuses ?? undefined,
        query: normalizedQuery || undefined,
        queryMatchedTaskIds,
        sortDir,
        limit,
        offset,
        view,
        jobNameById,
      });
      const hydrated = readCronRunHistoryRecordsInDatabase(
        db,
        storeKey,
        selected.records.map((record) => record.id),
        view,
      );
      return {
        ...selected.page,
        entries: projectPageEntries(hydrated),
        hasAnyJobRow:
          selected.page.total > 0 ||
          (normalizedJobId !== undefined &&
            hasAnyValidCronRunForJob(db, storeKey, normalizedJobId)),
      };
    }

    if (normalizedQuery) {
      let select = applyStatusFilters(
        applyBaseScope(historyQuery(db, [...SELECTION_KEYS, ...SEARCH_KEYS], true)),
      )
        .orderBy("created_at", "asc")
        .orderBy("task_id", "asc");
      for (const predicate of asciiQueryPrefilterPredicates(db, normalizedQuery, jobNameById)) {
        select = select.where((eb) => eb(predicate, "=", 1));
      }
      const matched: SearchMatchSortKey[] = [];
      for (const row of readHistoryCandidateRows(db, select)) {
        const record = decodeCronRunHistoryRow(row);
        const entry = cronRunRecordToRunLogEntry(record);
        if (entry && cronRunHistoryMatchesQuery(entry, search!, jobNameById)) {
          matched.push({
            id: record.id,
            createdAt: record.createdAt,
            startedAt: record.startedAt,
            endedAt: record.endedAt,
            lastEventAt: record.lastEventAt,
          });
        }
      }
      const total = matched.length;
      if (total === 0) {
        return emptyPage(0);
      }
      const sortMultiplier = sortDir === "asc" ? -1 : 1;
      matched.sort((left, right) => sortMultiplier * compareCronRunRecordsNewestFirst(left, right));
      const boundedOffset = Math.min(total, offset);
      const pageRecords = matched.slice(boundedOffset, boundedOffset + limit);
      const hydrated = readCronRunHistoryRecordsInDatabase(
        db,
        storeKey,
        pageRecords.map((record) => record.id),
        view,
      );
      const entries = projectPageEntries(hydrated);
      const nextOffset = boundedOffset + entries.length;
      return {
        entries,
        total,
        offset: boundedOffset,
        limit,
        hasMore: nextOffset < total,
        nextOffset: nextOffset < total ? nextOffset : null,
        hasAnyJobRow: true,
      };
    }

    const readFilteredCount = () => {
      const countRow = executeSqliteQueryTakeFirstSync(
        db,
        applyStatusFilters(
          applyBaseScope(
            getNodeSqliteKysely<Pick<DB, "task_runs">>(db)
              .selectFrom("task_runs")
              .select(
                /* kysely-allow-raw: Count matches filtered rows when offset exceeds total. */ sql<SqlIntValue>`COUNT(*)`.as(
                  "total",
                ),
              ),
          ),
        ),
      );
      return toSqlInt(countRow?.total);
    };

    if (offset > MAX_SQL_OFFSET) {
      return emptyPage(readFilteredCount());
    }

    const baseSelect = applyStatusFilters(
      applyBaseScope(
        getNodeSqliteKysely<Pick<DB, "task_runs">>(db)
          .selectFrom("task_runs")
          .select([
            "task_id",
            /* kysely-allow-raw: Alias normalized timestamp for tie-boundary inspection. */ sql<SqlIntValue>`${normTs}`.as(
              "norm_ts",
            ),
            /* kysely-allow-raw: Alias normalized created_at for tie-boundary inspection. */ sql<SqlIntValue>`${normC}`.as(
              "norm_c",
            ),
            /* kysely-allow-raw: Window count avoids a second full scan on normal pages. */ sql<SqlIntValue>`COUNT(*) OVER()`.as(
              "total_count",
            ),
          ]),
      ),
    );

    const windowOffset = offset > 0 ? offset - 1 : 0;
    const windowLimit = offset > 0 ? limit + 2 : limit + 1;
    const orderedRows = executeSqliteQuerySync(
      db,
      baseSelect
        .orderBy(normTs, sortDir)
        .orderBy(normC, sortDir)
        .orderBy("task_id", sortDir)
        .limit(windowLimit)
        .offset(windowOffset),
    ).rows;

    if (orderedRows.length === 0) {
      return emptyPage(offset === 0 ? 0 : readFilteredCount());
    }

    const total = toSqlInt(orderedRows[0]!.total_count);
    const boundedOffset = Math.min(total, offset);
    const beforeRow = offset > 0 ? orderedRows[0] : undefined;
    const pageStartIdx = offset > 0 ? 1 : 0;
    const pageRows = orderedRows.slice(pageStartIdx, pageStartIdx + limit);
    const afterRow = orderedRows[pageStartIdx + limit];
    const samePair = (
      a: { norm_ts: SqlIntValue; norm_c: SqlIntValue } | undefined,
      b: { norm_ts: SqlIntValue; norm_c: SqlIntValue } | undefined,
    ) =>
      a !== undefined &&
      b !== undefined &&
      toSqlInt(a.norm_ts) === toSqlInt(b.norm_ts) &&
      toSqlInt(a.norm_c) === toSqlInt(b.norm_c);

    let selectedIds: string[];
    if (
      pageRows.length > 0 &&
      (samePair(beforeRow, pageRows[0]) || samePair(pageRows[pageRows.length - 1], afterRow))
    ) {
      const tieGroups = new Map<string, { ts: number; c: number }>();
      if (samePair(beforeRow, pageRows[0])) {
        const ts = toSqlInt(pageRows[0]!.norm_ts);
        const c = toSqlInt(pageRows[0]!.norm_c);
        tieGroups.set(`${ts}:${c}`, { ts, c });
      }
      const lastPageRow = pageRows[pageRows.length - 1]!;
      if (samePair(lastPageRow, afterRow)) {
        const ts = toSqlInt(lastPageRow.norm_ts);
        const c = toSqlInt(lastPageRow.norm_c);
        tieGroups.set(`${ts}:${c}`, { ts, c });
      }
      const resolvedByKey = new Map<string, { startOffset: number; ids: string[] }>();
      const sortMultiplier = sortDir === "asc" ? -1 : 1;
      for (const [key, group] of tieGroups) {
        const beforeCountRow = executeSqliteQueryTakeFirstSync(
          db,
          applyStatusFilters(
            applyBaseScope(
              getNodeSqliteKysely<Pick<DB, "task_runs">>(db)
                .selectFrom("task_runs")
                .select(
                  /* kysely-allow-raw: Count rows strictly preceding a timestamp tie group. */ sql<SqlIntValue>`COUNT(*)`.as(
                    "cnt",
                  ),
                )
                .where((eb) =>
                  sortDir === "desc"
                    ? eb.or([
                        eb(normTs, ">", group.ts),
                        eb.and([eb(normTs, "=", group.ts), eb(normC, ">", group.c)]),
                      ])
                    : eb.or([
                        eb(normTs, "<", group.ts),
                        eb.and([eb(normTs, "=", group.ts), eb(normC, "<", group.c)]),
                      ]),
                ),
            ),
          ),
        );
        const groupRows = executeSqliteQuerySync(
          db,
          applyStatusFilters(
            applyBaseScope(
              getNodeSqliteKysely<Pick<DB, "task_runs">>(db)
                .selectFrom("task_runs")
                .select("task_id")
                .where((eb) => eb(normTs, "=", group.ts))
                .where((eb) => eb(normC, "=", group.c)),
            ),
          ),
        ).rows;
        const sortedGroupIds = groupRows
          .map((row) => row.task_id)
          .toSorted((left, right) => sortMultiplier * right.localeCompare(left));
        resolvedByKey.set(key, {
          startOffset: toSqlInt(beforeCountRow?.cnt),
          ids: sortedGroupIds,
        });
      }
      selectedIds = [];
      for (let idx = 0; idx < pageRows.length; idx += 1) {
        const row = pageRows[idx]!;
        const key = `${toSqlInt(row.norm_ts)}:${toSqlInt(row.norm_c)}`;
        const resolved = resolvedByKey.get(key);
        if (resolved) {
          const globalPos = boundedOffset + idx;
          const resolvedId = resolved.ids[globalPos - resolved.startOffset];
          if (resolvedId !== undefined) {
            selectedIds.push(resolvedId);
          }
        } else {
          selectedIds.push(row.task_id);
        }
      }
    } else {
      selectedIds = pageRows.map((row) => row.task_id);
    }

    const hydrated = readCronRunHistoryRecordsInDatabase(db, storeKey, selectedIds, view);
    const entries = projectPageEntries(hydrated);
    const nextOffset = boundedOffset + entries.length;
    return {
      entries,
      total,
      offset: boundedOffset,
      limit,
      hasMore: nextOffset < total,
      nextOffset: nextOffset < total ? nextOffset : null,
      hasAnyJobRow: true,
    };
  });
}
