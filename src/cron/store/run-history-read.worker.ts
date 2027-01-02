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
  jsonExtractText,
  jsonLastStringValue,
  jsonNativeFieldsValid,
  jsonPickObject,
  jsonValid,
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
import { cronRunRecordStoreKey, cronRunRecordToRunLogEntry } from "../run-history-detail.js";
import {
  cronRunHistoryMatchesQuery,
  normalizeCronRunHistoryPageOptions,
  projectCronRunHistoryPage,
  selectCronRunHistoryPage,
} from "../run-history.js";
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
const taskRunsEb = expressionBuilder<Pick<DB, "task_runs">, "task_runs">();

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

function validCronRunDetailPredicate(
  db: EngineConnection,
  detail: Expression<string | null>,
  storeKey: string,
): RawBuilder<number> {
  const detailText = taskRunsEb.fn.coalesce(detail, taskRunsEb.val(""));
  if (isPostgresSqlConnection(db)) {
    return /* kysely-allow-raw: Guarded JSONB predicate preserves last-key semantics on PostgreSQL. */ sql<number>`CASE WHEN ${jsonNativeFieldsValid(db, detail)} THEN
      CASE WHEN jsonb_typeof(${detail}::jsonb) = 'object'
        AND ${jsonLastStringValue(db, detailText, ["kind"])} = 'cron-run'
        AND ${jsonLastStringValue(db, detailText, ["storeKey"])} = ${sql.val(storeKey)}
      THEN 1 ELSE 0 END
    ELSE 0 END`;
  }
  const containerStoreKey = storeKey.startsWith("{") || storeKey.startsWith("[");
  const fastCheck = containerStoreKey
    ? sql`${jsonLastStringValue(db, detailText, ["kind"])} = 'cron-run' AND ${jsonLastStringValue(db, detailText, ["storeKey"])} = ${sql.val(storeKey)}`
    : sql`CASE WHEN ${engineStringPosition(db, detailText, sql.val("\\u"))} = 0
        AND NOT (${detailText} GLOB '*"kind"*"kind"*' OR ${detailText} GLOB '*"storeKey"*"storeKey"*')
      THEN ${jsonExtractText(db, detail, "kind")} = 'cron-run' AND ${jsonExtractText(db, detail, "storeKey")} = ${sql.val(storeKey)}
      ELSE ${jsonLastStringValue(db, detailText, ["kind"])} = 'cron-run' AND ${jsonLastStringValue(db, detailText, ["storeKey"])} = ${sql.val(storeKey)} END`;
  return /* kysely-allow-raw: Single json_valid with zero-copy GLOB duplicate guard preserves JSON.parse semantics. */ sql<number>`CASE WHEN ${jsonValid(db, detail)} AND substr(ltrim(${detailText}, ' ' || char(9) || char(10) || char(13)), 1, 1) = '{' THEN
    CASE WHEN ${fastCheck} THEN 1 ELSE 0 END
  ELSE 0 END`;
}

function hasNonAsciiExpr(db: EngineConnection, expr: Expression<string>): RawBuilder<boolean> {
  return isPostgresSqlConnection(db)
    ? /* kysely-allow-raw: Portable non-ASCII detection preserves Unicode case/NFC matching. */ sql<boolean>`octet_length(${expr}) != char_length(${expr})`
    : /* kysely-allow-raw: Portable non-ASCII detection preserves Unicode case/NFC matching. */ sql<boolean>`length(CAST(${expr} AS BLOB)) != length(${expr})`;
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
    const slashEscapeClause = token.includes("/")
      ? sql`OR ${engineStringPosition(db, detailText, sql.val("\\/"))} > 0`
      : sql``;
    predicates.push(/* kysely-allow-raw: Sound ASCII pre-filter preserves Unicode, NFC, slash/unicode escape, and jobName matches. */ sql<number>`CASE WHEN (
        ${jobClause}${engineStringPosition(db, sql`lower(${detailText})`, sql.val(token))} > 0
        OR ${engineStringPosition(db, sql`lower(${errorText})`, sql.val(token))} > 0
        OR ${engineStringPosition(db, sql`lower(${summaryText})`, sql.val(token))} > 0
        OR ${engineStringPosition(db, sql`lower(${sourceText})`, sql.val(token))} > 0
        OR ${engineStringPosition(db, detailText, sql.val("\\u"))} > 0
        ${slashEscapeClause}
        OR ${hasNonAsciiExpr(db, detailText)}
        OR ${hasNonAsciiExpr(db, errorText)}
        OR ${hasNonAsciiExpr(db, summaryText)}
        OR ${hasNonAsciiExpr(db, sourceText)}
      ) THEN 1 ELSE 0 END`);
  }
  return predicates;
}

function applyRawSubstringPrefilters<O>(
  db: EngineConnection,
  select: SelectQueryBuilder<Pick<DB, "task_runs">, "task_runs", O>,
  options: {
    storeKey: string;
    statuses?: readonly string[] | null;
    deliveryStatuses?: readonly string[] | null;
    runId?: string;
    includeRunIdAliases?: boolean;
    runAtMs?: number;
  },
): SelectQueryBuilder<Pick<DB, "task_runs">, "task_runs", O> {
  const detailText = taskRunsEb.fn.coalesce("detail_json", taskRunsEb.val(""));
  const hasAnyEscape = /* kysely-allow-raw: Exempts JSON-escaped strings from raw substring prefiltering. */ sql<boolean>`${engineStringPosition(db, detailText, sql.val("\\"))} > 0`;
  const hasUnicodeEscape = /* kysely-allow-raw: Exempts Unicode-escaped keys/values from raw substring prefiltering. */ sql<boolean>`${engineStringPosition(db, detailText, sql.val("\\u"))} > 0`;
  const hasRawWhitespace = isPostgresSqlConnection(db)
    ? /* kysely-allow-raw: Exempts multi-line/tabbed JSON from minified value prefix prefiltering. */ sql<boolean>`(${engineStringPosition(db, detailText, sql.val("\n"))} > 0 OR ${engineStringPosition(db, detailText, sql.val("\t"))} > 0)`
    : /* kysely-allow-raw: Exempts multi-line/tabbed JSON from minified value prefix prefiltering. */ sql<boolean>`(instr(${detailText}, char(10)) > 0 OR instr(${detailText}, char(9)) > 0)`;

  let next = select;
  if (!isPostgresSqlConnection(db) || !options.storeKey.includes("\0")) {
    next = next.where((eb) =>
      eb(
        /* kysely-allow-raw: Sound raw-text prefilter skips unrelated stores and non-cron-run rows before JSON parsing. */ sql<number>`CASE WHEN (
          ${hasAnyEscape}
          OR (
            ${engineStringPosition(db, detailText, sql.val('"cron-run"'))} > 0
            AND ${engineStringPosition(db, detailText, sql.val(options.storeKey))} > 0
          )
        ) THEN 1 ELSE 0 END`,
        "=",
        1,
      ),
    );
  }

  if (options.statuses && options.statuses.length > 0) {
    const statusChecks = options.statuses.flatMap((status) => {
      const quoted = JSON.stringify(status);
      return [
        sql`${engineStringPosition(db, detailText, sql.val(`:${quoted}`))} > 0`,
        sql`${engineStringPosition(db, detailText, sql.val(` ${quoted}`))} > 0`,
      ];
    });
    next = next.where((eb) =>
      eb(
        /* kysely-allow-raw: Sound status value prefilter skips unrelated rows without matching "error":null keys. */ sql<number>`CASE WHEN (${sql.join(statusChecks, sql` OR `)} OR ${hasUnicodeEscape} OR ${hasRawWhitespace}) THEN 1 ELSE 0 END`,
        "=",
        1,
      ),
    );
  }

  if (
    options.deliveryStatuses &&
    options.deliveryStatuses.length > 0 &&
    !options.deliveryStatuses.includes("not-requested")
  ) {
    const deliveryChecks = options.deliveryStatuses.flatMap((status) => {
      const quoted = JSON.stringify(status);
      if (status === "delivered") {
        return [sql`${engineStringPosition(db, detailText, sql.val(quoted))} > 0`];
      }
      return [
        sql`${engineStringPosition(db, detailText, sql.val(`:${quoted}`))} > 0`,
        sql`${engineStringPosition(db, detailText, sql.val(` ${quoted}`))} > 0`,
      ];
    });
    next = next.where((eb) =>
      eb(
        /* kysely-allow-raw: Sound delivery prefilter keeps explicit deliveryStatus and legacy delivered:true rows. */ sql<number>`CASE WHEN (${sql.join(deliveryChecks, sql` OR `)} OR ${hasUnicodeEscape} OR ${hasRawWhitespace}) THEN 1 ELSE 0 END`,
        "=",
        1,
      ),
    );
  }

  if (options.runId && (!isPostgresSqlConnection(db) || !options.runId.includes("\0"))) {
    const runId = options.runId;
    const linkMatch = options.includeRunIdAliases ? CRON_EXECUTION_ID_RE.exec(runId) : null;
    const linkClause =
      linkMatch !== null
        ? sql` OR (source_id = ${sql.val(linkMatch[1]!)} AND (${engineStringPosition(db, detailText, sql.val(linkMatch[2]!))} > 0 OR ${engineStringPosition(db, detailText, sql.val("e"))} > 0 OR ${engineStringPosition(db, detailText, sql.val("E"))} > 0))`
        : sql``;
    next = next.where((eb) =>
      eb(
        /* kysely-allow-raw: Sound runId prefilter keeps exact runId, fallback run_id, alias, and escaped rows. */ sql<number>`CASE WHEN (
          ${engineStringPosition(db, detailText, sql.val(runId))} > 0
          OR run_id = ${sql.val(runId)}
          OR ${hasAnyEscape}${linkClause}
        ) THEN 1 ELSE 0 END`,
        "=",
        1,
      ),
    );
  }

  if (options.runAtMs !== undefined && Number.isSafeInteger(options.runAtMs)) {
    const runAtStr = String(options.runAtMs);
    next = next.where((eb) =>
      eb(
        /* kysely-allow-raw: Sound runAtMs prefilter keeps exact decimal, scientific notation, and escaped rows. */ sql<number>`CASE WHEN (
          ${engineStringPosition(db, detailText, sql.val(runAtStr))} > 0
          OR ${engineStringPosition(db, detailText, sql.val("e"))} > 0
          OR ${engineStringPosition(db, detailText, sql.val("E"))} > 0
          OR ${hasUnicodeEscape}
        ) THEN 1 ELSE 0 END`,
        "=",
        1,
      ),
    );
  }

  return next;
}

function* iterateKeysetRows<Row extends { created_at: number; task_id: string }>(
  db: EngineConnection,
  select: SelectQueryBuilder<Pick<DB, "task_runs">, "task_runs", Row>,
  batchSize = CANDIDATE_BATCH_SIZE,
): IterableIterator<Row> {
  if (!isPostgresSqlConnection(db)) {
    yield* iterateSqliteQuerySync(db, select);
    return;
  }
  const bounded = select.limit(batchSize);
  const snapshot = db.isTransaction ? undefined : beginOwnedReadSnapshot(db);
  let failed = false;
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
        return;
      }
      const last = rows[rows.length - 1]!;
      cursor = { createdAt: last.created_at, id: last.task_id };
    }
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    snapshot?.close(!failed);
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
  for (const row of iterateKeysetRows(db, select)) {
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
  let select = applyRawSubstringPrefilters(
    db,
    historyQuery(db, SELECTION_KEYS, false).orderBy("created_at", "asc").orderBy("task_id", "asc"),
    {
      storeKey,
      runId: selector.runId,
      includeRunIdAliases: false,
      runAtMs: selector.runAtMs,
    },
  );
  if (jobId !== undefined) {
    select = select.where("source_id", "=", jobId);
  }
  const matched: CronRunRecord[] = [];
  for (const row of iterateKeysetRows(db, select, 8)) {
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
  const normalized = normalizeCronRunHistoryPageOptions({
    ...page,
    jobId,
    query: search,
  });
  const hasDetailFilter = Boolean(
    normalized.statuses || normalized.deliveryStatuses || normalized.runId || normalized.query,
  );
  const hasNarrowingFilter = Boolean(normalized.agentId || hasDetailFilter);

  return runOwnedReadSnapshotSync(db, () => {
    const projectWinners = (taskIds: string[]) => {
      const hydrated = readCronRunHistoryRecordsInDatabase(db, storeKey, taskIds, normalized.view);
      return projectCronRunHistoryPage(hydrated, {
        storeKey,
        jobId: normalized.jobId,
        sortDir: normalized.sortDir,
        limit: normalized.limit,
        offset: 0,
        view: normalized.view,
        jobNameById,
      }).entries;
    };

    if (hasDetailFilter) {
      const hasQuery = Boolean(normalized.query);
      const keys = hasQuery ? [...SELECTION_KEYS, ...SEARCH_KEYS] : SELECTION_KEYS;
      let select = applyRawSubstringPrefilters(
        db,
        historyQuery(db, keys, hasQuery).orderBy("created_at", "asc").orderBy("task_id", "asc"),
        {
          storeKey,
          statuses: normalized.runId ? null : normalized.statuses,
          deliveryStatuses: normalized.runId ? null : normalized.deliveryStatuses,
          runId: normalized.runId,
          includeRunIdAliases: true,
        },
      );
      if (normalized.jobId !== undefined) {
        select = select.where("source_id", "=", normalized.jobId);
      }
      if (normalized.agentId !== undefined) {
        select = select.where("agent_id", "=", normalized.agentId);
      }
      let queryMatchedTaskIds: Set<string> | undefined;
      if (hasQuery) {
        queryMatchedTaskIds = new Set<string>();
        if (!normalized.runId) {
          for (const predicate of asciiQueryPrefilterPredicates(
            db,
            normalized.query,
            jobNameById,
          )) {
            select = select.where((eb) => eb(predicate, "=", 1));
          }
        }
      }
      const records: CronRunRecord[] = [];
      for (const row of iterateKeysetRows(db, select)) {
        const record = decodeCronRunHistoryRow(row);
        if (cronRunRecordStoreKey(record) !== storeKey) {
          continue;
        }
        if (queryMatchedTaskIds) {
          const entry = cronRunRecordToRunLogEntry(record);
          if (entry && cronRunHistoryMatchesQuery(entry, search!, jobNameById)) {
            queryMatchedTaskIds.add(record.id);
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
      const selected = selectCronRunHistoryPage(records, {
        storeKey,
        jobId: normalized.jobId,
        agentId: normalized.agentId,
        runId: normalized.runId,
        statuses: normalized.statuses ?? undefined,
        deliveryStatuses: normalized.deliveryStatuses ?? undefined,
        query: normalized.query || undefined,
        queryMatchedTaskIds,
        sortDir: normalized.sortDir,
        limit: normalized.limit,
        offset: normalized.offset,
        view: normalized.view,
        jobNameById,
      });
      return {
        ...selected.page,
        entries: projectWinners(selected.records.map((record) => record.id)),
        hasAnyJobRow:
          selected.page.total > 0 ||
          (normalized.jobId !== undefined &&
            hasAnyValidCronRunForJob(db, storeKey, normalized.jobId)),
      };
    }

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
      if (normalized.jobId !== undefined) {
        next = next.where("source_id", "=", normalized.jobId);
      }
      if (normalized.agentId !== undefined) {
        next = next.where("agent_id", "=", normalized.agentId);
      }
      return next;
    };

    const emptyPage = (total = 0): CronRunHistoryHydratedPage => {
      const boundedOffset = Math.min(total, normalized.offset);
      return {
        entries: [],
        total,
        offset: boundedOffset,
        limit: normalized.limit,
        hasMore: false,
        nextOffset: null,
        hasAnyJobRow:
          total > 0 ||
          (normalized.jobId !== undefined &&
            hasNarrowingFilter &&
            hasAnyValidCronRunForJob(db, storeKey, normalized.jobId)),
      };
    };

    const readCount = () => {
      const countRow = executeSqliteQueryTakeFirstSync(
        db,
        applyBaseScope(
          getNodeSqliteKysely<Pick<DB, "task_runs">>(db)
            .selectFrom("task_runs")
            .select(
              /* kysely-allow-raw: Count matches filtered rows when offset exceeds total. */ sql<SqlIntValue>`COUNT(*)`.as(
                "total",
              ),
            ),
        ),
      );
      return toSqlInt(countRow?.total);
    };

    if (normalized.offset > MAX_SQL_OFFSET) {
      return emptyPage(readCount());
    }

    const windowOffset = normalized.offset > 0 ? normalized.offset - 1 : 0;
    const windowLimit = normalized.offset > 0 ? normalized.limit + 2 : normalized.limit + 1;
    const orderedRows = executeSqliteQuerySync(
      db,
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
      )
        .orderBy(normTs, normalized.sortDir)
        .orderBy(normC, normalized.sortDir)
        .orderBy("task_id", normalized.sortDir)
        .limit(windowLimit)
        .offset(windowOffset),
    ).rows;

    if (orderedRows.length === 0) {
      return emptyPage(normalized.offset === 0 ? 0 : readCount());
    }

    const total = toSqlInt(orderedRows[0]!.total_count);
    const boundedOffset = Math.min(total, normalized.offset);
    const beforeRow = normalized.offset > 0 ? orderedRows[0] : undefined;
    const pageStartIdx = normalized.offset > 0 ? 1 : 0;
    const pageRows = orderedRows.slice(pageStartIdx, pageStartIdx + normalized.limit);
    const afterRow = orderedRows[pageStartIdx + normalized.limit];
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
      const sortMultiplier = normalized.sortDir === "asc" ? -1 : 1;
      for (const [key, group] of tieGroups) {
        const beforeCountRow = executeSqliteQueryTakeFirstSync(
          db,
          applyBaseScope(
            getNodeSqliteKysely<Pick<DB, "task_runs">>(db)
              .selectFrom("task_runs")
              .select(
                /* kysely-allow-raw: Count rows strictly preceding a timestamp tie group. */ sql<SqlIntValue>`COUNT(*)`.as(
                  "cnt",
                ),
              )
              .where((eb) =>
                normalized.sortDir === "desc"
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
        );
        const groupRows = executeSqliteQuerySync(
          db,
          applyBaseScope(
            getNodeSqliteKysely<Pick<DB, "task_runs">>(db)
              .selectFrom("task_runs")
              .select("task_id")
              .where((eb) => eb(normTs, "=", group.ts))
              .where((eb) => eb(normC, "=", group.c)),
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

    const entries = projectWinners(selectedIds);
    const nextOffset = boundedOffset + entries.length;
    return {
      entries,
      total,
      offset: boundedOffset,
      limit: normalized.limit,
      hasMore: nextOffset < total,
      nextOffset: nextOffset < total ? nextOffset : null,
      hasAnyJobRow: true,
    };
  });
}
