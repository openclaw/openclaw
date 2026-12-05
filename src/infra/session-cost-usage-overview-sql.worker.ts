import { sql, type RawBuilder } from "kysely";
import { INTERNAL_SESSION_EFFECTS_SEGMENT } from "../config/sessions/internal-session-key.js";
import { parseCanonicalSqliteSessionEntry } from "../config/sessions/session-entry-json.js";
import { createUsageCalendar } from "../shared/usage-calendar.js";
import type { DB } from "../state/openclaw-agent-db.generated.js";
import { tableHasColumn } from "../state/openclaw-state-db-schema-helpers.js";
import { sessionDeliveryChannel, sessionDeliveryOrigin } from "../utils/delivery-context.read.js";
import {
  encodeSqliteStringSet,
  executeSqliteQuerySync,
  getNodeSqliteKysely,
  sqliteStringSet,
  sqliteStringSetEntries,
} from "./kysely-sync.js";
import {
  createUsageOverviewBatchBuilder,
  type UsageOverviewBatch,
} from "./session-cost-usage-overview-batch.js";
import {
  hasSessionUsageTables,
  readSessionUsageGroupedRowsInDatabase,
  readSessionUsageSourceIdsInDatabase,
  type UsageTablesDatabase,
} from "./session-cost-usage-partitions.worker.js";
import { createUsageOverviewFold } from "./session-cost-usage-quarters-fold.js";
import {
  createUsageQuarterRange,
  QUARTER_MS,
  type UsageQuarterRange,
} from "./session-cost-usage-quarters.js";
import {
  USAGE_COST_ROLLUP_FACTS_PREFIX,
  USAGE_COST_ROLLUP_SCOPE,
  USAGE_COST_UNPRICED_FINGERPRINT,
} from "./session-cost-usage-rollup-codec.js";
import {
  TOTAL_COLUMNS,
  UNTIMESTAMPED_USAGE_QUARTER,
  type SessionUsageQuarterRow,
  type UsageTotalsColumns,
} from "./session-cost-usage-rows.js";
import type { UsageDailyBucket } from "./session-cost-usage.types.js";
import type { EngineConnection } from "./sql-connection.js";
import { runSqliteReadSnapshotSync } from "./sqlite-transaction.js";

type OverviewDatabase = UsageTablesDatabase &
  Pick<DB, "session_windows" | "session_nodes" | "transcript_rewrite_watermarks">;

/** Raw creator inputs: the created actor JSON and the external delivery channel and account. */
export type UsageOverviewSqlCreator = {
  actor: string | null;
  channel: string | null;
  accountId: string | null;
};

/** The unfiltered overview of one agent database, decided and summed in SQL. */
type UsageOverviewSqlReport = {
  /** Sessions in the report: transcripts written since the range start, owned by a session. */
  population: number;
  /** Sessions without usage rows for their current transcript (refresh or backfill pending). */
  pending: number;
  /** Sessions whose transcript changed after their usage rows (their counted prefix stays). */
  stale: number;
  refreshedAt: number;
  /** Cached sessions with timed activity in the range or any message. */
  counted: number;
  longestDurationMs: number;
  durationMs: number;
  durationCount: number;
  tableTotals: { tokens: number; cost: number; errors: number };
  /** Every session's channel; `totals` sums the cached ones (`null` without any). */
  channels: Array<{
    channel: string;
    sessions: number;
    /** Newest session's `updated_at`. */
    latest: number;
    totals: UsageTotalsColumns | null;
    missing?: Record<string, number>;
  }>;
  /** Creator groups, newest session first; the caller projects each group once. */
  creators: Array<
    UsageOverviewSqlCreator & {
      sessions: number;
      counted: number;
      /** Newest session's `updated_at`. */
      latest: number;
      totals: UsageTotalsColumns | null;
      missing?: Record<string, number>;
    }
  >;
  creatorDays: Array<
    UsageOverviewSqlCreator & {
      day: number;
      totals: UsageTotalsColumns;
      missing?: Record<string, number>;
    }
  >;
  /** Counted sessions per creator and set of active report days (comma-joined day indexes). */
  creatorActivity: Array<UsageOverviewSqlCreator & { days: string; sessions: number }>;
  filters: Record<"provider" | "model" | "tool", Array<{ value: string; sessions: number }>>;
  /** Sessions through the page end in table order, with every session tied with the last. */
  page: UsageOverviewSqlPageRow[];
};

/** Why a store keeps the per-session overview path. */
type UsageOverviewSqlRefusal =
  | "no-fact-columns"
  | "orphan-windows"
  | "foreign-keys"
  | "shared-session-ids"
  | "file-sources"
  | "older-rows"
  | "split-quarters"
  | "summarizing"
  | "busy"
  | "private-sessions"
  | "unreadable-entries";

type ReportRow = {
  kind: string;
  k1: string | null;
  k2: string | null;
  k3: string | null;
  /** Missing-price label of the `*-missing` groups, whose count is `sessions`. */
  k4: string | null;
  /** A report day index, or the comma-joined active day indexes of `creator-activity`. */
  num: number | string | null;
  sessions: number;
  /** Sums are NULL over an empty population. */
  cached: number | null;
  counted: number | null;
  pending: number | null;
  stale: number | null;
  latest: number | null;
  messages: number | null;
  errors: number | null;
  longest: number | null;
  duration: number;
  duration_count: number;
} & UsageTotalsColumns;

/**
 * The unfiltered overview of `agentId` from report rows and session rows of this database in
 * the caller's read snapshot, or the reason the store needs per-session rows instead. The
 * session population follows usage discovery: windows whose transcript changed since the
 * range start, without internal session-effects keys, each owned by its current session.
 * Session metadata comes from the stored entry, as the resident session projection reads it.
 */
function readUsageOverviewSqlInDatabase(
  db: EngineConnection,
  params: {
    agentId: string;
    startMs: number;
    endMs: number;
    /** Ascending start of each report day; a quarter belongs to the last day starting at or before it. */
    dayStarts: readonly number[];
    pricingFingerprint: string;
    includeUntimestamped: boolean;
    page: UsageOverviewSqlPageOrder;
  },
): UsageOverviewSqlReport | UsageOverviewSqlRefusal {
  if (
    !hasSessionUsageTables(db) ||
    !tableHasColumn(db, "session_usage_sources", "facts_updated_at")
  ) {
    return "no-fact-columns";
  }
  const run = <T>(query: RawBuilder<T>) =>
    executeSqliteQuerySync(
      db,
      getNodeSqliteKysely<OverviewDatabase>(db)
        .selectFrom(
          /* kysely-allow-raw: the caller's statement types its own rows. */ sql<T>`(${query})`.as(
            "q",
          ),
        )
        .selectAll(),
      // SAFETY: `query` is this module's statement, typed with the row shape it selects.
    ).rows as T[];
  const one = (query: RawBuilder<{ count: number }>) => run(query)[0]?.count ?? 0;
  const internal = internalKey();
  const windows = sql`session_windows w WHERE w.transcript_updated_at >= ${params.startMs} AND NOT ${internal}`;
  const agentPrefix = `agent:${params.agentId}:`;
  /* kysely-allow-raw: eligibility counts over the usage discovery population. */
  const refusals: Array<[UsageOverviewSqlRefusal, RawBuilder<{ count: number }>]> = [
    [
      "orphan-windows",
      sql`SELECT count(*) AS count FROM ${windows} AND NOT EXISTS (SELECT 1 FROM session_nodes n WHERE n.session_key = w.session_key AND n.current_session_id = w.session_id)`,
    ],
    [
      "foreign-keys",
      sql`SELECT count(*) AS count FROM ${windows} AND w.session_key LIKE 'agent:%' AND substr(w.session_key, 1, ${agentPrefix.length}) != ${agentPrefix}`,
    ],
    [
      "shared-session-ids",
      sql`SELECT count(*) - count(DISTINCT current_session_id) AS count FROM session_nodes`,
    ],
    [
      "file-sources",
      sql`SELECT count(*) AS count FROM session_usage_sources WHERE session_id IS NULL`,
    ],
    [
      "older-rows",
      sql`SELECT count(*) AS count FROM session_usage_sources WHERE facts_updated_at IS NOT rollup_updated_at`,
    ],
  ];
  for (const [refusal, query] of refusals) {
    if (one(query) > 0) {
      return refusal;
    }
  }

  // Session metadata decodes in JS through the canonical entry parser, as the resident
  // session projection reads it; SQL groups sessions by the small ids assigned here.
  const channelIds = new Map<string, number>();
  const creators: UsageOverviewSqlCreator[] = [];
  const creatorIds = new Map<string, number>();
  // One string per session, `<channel id>:<creator id>:<session id>`, and per entry filter
  // value, `<p|m><session id length>:<session id><value>`: SQL reads each set once.
  const attributes: string[] = [];
  const filters: string[] = [];
  const metadata = executeSqliteQuerySync(
    db,
    getNodeSqliteKysely<OverviewDatabase>(db)
      .selectFrom(population(params.startMs).as("o"))
      .select(["session_id", "entry_json", "updated_at"]),
  ).rows;
  for (const row of metadata) {
    let entry: ReturnType<typeof parseCanonicalSqliteSessionEntry>;
    try {
      entry = parseCanonicalSqliteSessionEntry({
        current_session_id: row.session_id,
        entry_json: row.entry_json,
        updated_at: row.updated_at,
      });
    } catch {
      // Entries that need migration keep the per-session path and its own handling.
      return "unreadable-entries";
    }
    if (!entry) {
      // The resident projection skips this row, so its window has no current owner.
      return "orphan-windows";
    }
    const channel = sessionDeliveryChannel(entry);
    const origin = sessionDeliveryOrigin(entry);
    let channelId: number | undefined;
    if (channel) {
      channelId = channelIds.get(channel) ?? channelIds.size;
      channelIds.set(channel, channelId);
    }
    const creator = {
      actor: entry.createdActor ? JSON.stringify(entry.createdActor) : null,
      channel: channel ?? null,
      accountId: origin?.accountId ?? null,
    };
    const creatorKey = JSON.stringify([creator.actor, creator.channel, creator.accountId]);
    let creatorId = creatorIds.get(creatorKey);
    if (creatorId === undefined) {
      creatorId = creators.push(creator) - 1;
      creatorIds.set(creatorKey, creatorId);
    }
    attributes.push(`${channelId ?? ""}:${creatorId}:${row.session_id}`);
    for (const [kind, value] of [
      ["p", entry.modelProvider],
      ["p", entry.providerOverride],
      ["p", origin?.provider],
      ["m", entry.model],
    ] as const) {
      if (value) {
        // SQLite substr counts code points.
        filters.push(`${kind}${Array.from(row.session_id).length}:${row.session_id}${value}`);
      }
    }
  }
  const entries = (values: readonly string[]) =>
    sqliteStringSetEntries(encodeSqliteStringSet(values));
  // TOTAL_COLUMNS is a closed tuple of report columns; `from` names a CTE of this statement.
  const ref = (name: (typeof TOTAL_COLUMNS)[number], from?: "q" | "u" | "ps" | "days" | "usage") =>
    /* kysely-allow-raw: closed TOTAL_COLUMNS names and statement-local aliases. */ sql.ref(
      from ? `${from}.${name}` : name,
    );
  const totals = (from: "q" | "u" | "ps" | "days") =>
    sql.join(
      TOTAL_COLUMNS.map((name) => sql`coalesce(sum(${ref(name, from)}), 0) AS ${ref(name)}`),
    );
  const dayStarts = params.dayStarts;
  const dayOf = (column: RawBuilder<unknown>) =>
    dayStarts.length <= 1
      ? sql`0`
      : sql`CASE ${sql.join(
          dayStarts.slice(1).map((start, index) => sql`WHEN ${column} < ${start} THEN ${index}`),
          sql` `,
        )} ELSE ${dayStarts.length - 1} END`;
  const day = dayOf(sql`q.quarter_time`);
  const quarterRange = sql`q.quarter_time BETWEEN ${params.startMs} AND ${params.endMs}`;
  const reported = (column: RawBuilder<unknown>) =>
    sql`(${column} BETWEEN ${params.startMs} AND ${params.endMs}${params.includeUntimestamped ? sql` OR ${column} = ${UNTIMESTAMPED_USAGE_QUARTER}` : sql``})`;
  // Generic report row: kind, three keys, a number, and every sum the groups need.
  const columns = (parts: {
    kind: string;
    k1?: RawBuilder<unknown>;
    k2?: RawBuilder<unknown>;
    k3?: RawBuilder<unknown>;
    k4?: RawBuilder<unknown>;
    num?: RawBuilder<unknown>;
    totals?: RawBuilder<unknown>;
    rest?: RawBuilder<unknown>;
  }) =>
    sql`${parts.kind} AS kind, ${parts.k1 ?? sql`NULL`} AS k1, ${parts.k2 ?? sql`NULL`} AS k2, ${parts.k3 ?? sql`NULL`} AS k3, ${parts.k4 ?? sql`NULL`} AS k4, ${parts.num ?? sql`NULL`} AS num, ${parts.rest ?? sql`count(*) AS sessions, 0 AS cached, 0 AS counted, 0 AS pending, 0 AS stale, NULL AS latest, 0 AS messages, 0 AS errors, NULL AS longest, 0 AS duration, 0 AS duration_count`}, ${parts.totals ?? sql.join(TOTAL_COLUMNS.map((name) => sql`0 AS ${ref(name)}`))}`;
  const missingCount = sql`sum(miss.n) AS sessions, 0 AS cached, 0 AS counted, 0 AS pending, 0 AS stale, NULL AS latest, 0 AS messages, 0 AS errors, NULL AS longest, 0 AS duration, 0 AS duration_count`;
  const creator = sql`ps.creator_id`;
  const counted = sql`(ps.state < 2 AND (ps.first_at IS NOT NULL OR ps.messages > 0))`;
  const duration = sql`(ps.last_at - ps.first_at)`;
  // The table metric of a session row (`usageOverviewPage`), read from its summed usage.
  const pageMetric = {
    recent: sql`ps.updated_at`,
    tokens: sql`ps.total_tokens`,
    cost: sql`ps.total_cost`,
    messages: sql`ps.messages`,
    errors: sql`ps.errors`,
  }[params.page.sort];
  const pageOrder = params.page.ascending ? sql`ASC` : sql`DESC`;
  const pageBeyond = params.page.ascending ? sql`<` : sql`>`;
  const pageThrough = params.page.ascending ? sql`<=` : sql`>=`;
  const report = /* kysely-allow-raw: one analytic statement; MATERIALIZED CTEs read each session's rows once for every group below. */ sql<ReportRow>`WITH
attr AS MATERIALIZED (
  SELECT nullif(substr(value, 1, instr(value, ':') - 1), '') AS channel,
    substr(rest, 1, instr(rest, ':') - 1) AS creator_id,
    substr(rest, instr(rest, ':') + 1) AS session_id
  FROM (SELECT value, substr(value, instr(value, ':') + 1) AS rest FROM ${entries(attributes)})
),
filt AS MATERIALIZED (
  SELECT substr(value, 1, 1) AS kind, substr(value, sep + 1, len) AS session_id,
    substr(value, sep + 1 + len) AS value
  FROM (
    SELECT value, instr(value, ':') AS sep,
      CAST(substr(value, 2, instr(value, ':') - 2) AS INTEGER) AS len
    FROM ${entries(filters)}
  )
),
windowed AS MATERIALIZED (
  SELECT w.session_id, w.session_key, w.transcript_updated_at AS mtime_ms, n.updated_at, s.source_id,
    CASE WHEN rollup.key IS NULL OR s.checkpoint_mtime_ms IS NULL
        OR s.pricing_fingerprint NOT IN (${params.pricingFingerprint}, ${USAGE_COST_UNPRICED_FINGERPRINT})
        OR s.checkpoint_generation IS NOT rw.generation
        OR substr(s.rollup_facts, 1, ${USAGE_COST_ROLLUP_FACTS_PREFIX.length}) IS NOT ${USAGE_COST_ROLLUP_FACTS_PREFIX} THEN 2
      WHEN s.timed = 1 AND s.checkpoint_mtime_ms >= coalesce(w.transcript_updated_at, 0) THEN 0
      ELSE 1 END AS state,
    coalesce(s.scanned_at, 0) AS scanned_at
  FROM session_windows w
  JOIN session_nodes n ON n.session_key = w.session_key AND n.current_session_id = w.session_id
  LEFT JOIN session_usage_sources s ON s.session_id = w.session_id
  LEFT JOIN cache_entries rollup ON rollup.scope = ${USAGE_COST_ROLLUP_SCOPE}
    AND rollup.key = s.rollup_key AND rollup.updated_at = s.rollup_updated_at
  LEFT JOIN transcript_rewrite_watermarks rw ON rw.session_id = w.session_id
  WHERE w.transcript_updated_at >= ${params.startMs} AND NOT ${internal}
),
-- The attribute set drives the join: its estimated size is small, so SQLite indexes the windows.
pop AS MATERIALIZED (
  SELECT windowed.*, a.channel, a.creator_id FROM attr a JOIN windowed ON windowed.session_id = a.session_id
),
days AS MATERIALIZED (
  SELECT q.source_id, ${day} AS day, ${totals("q")},
    sum(q.messages_total) AS messages, sum(q.errors) AS errors,
    min(q.quarter_time + q.first_offset_ms) AS first_at, max(q.quarter_time + q.last_offset_ms) AS last_at
  FROM session_usage_quarters q JOIN pop ON pop.source_id = q.source_id AND pop.state < 2
  WHERE ${quarterRange}
  GROUP BY q.source_id, day
),
usage AS MATERIALIZED (
  SELECT source_id, ${totals("u")}, sum(u.messages) AS messages, sum(u.errors) AS errors,
    min(u.first_at) AS first_at, max(u.last_at) AS last_at,
    group_concat(u.day, ',' ORDER BY u.day) AS active_days
  FROM (
    SELECT source_id, day, ${sql.join(TOTAL_COLUMNS.map((name) => ref(name)))}, messages, errors, first_at, last_at FROM days
    UNION ALL
    SELECT q.source_id, NULL, ${sql.join(TOTAL_COLUMNS.map((name) => ref(name, "q")))}, q.messages_total, q.errors, NULL, NULL
    FROM session_usage_quarters q JOIN pop ON pop.source_id = q.source_id AND pop.state < 2
    WHERE ${params.includeUntimestamped ? sql`q.quarter_time = ${UNTIMESTAMPED_USAGE_QUARTER}` : sql`0`}
  ) u
  GROUP BY source_id
),
ps AS MATERIALIZED (
  SELECT pop.*, ${sql.join(TOTAL_COLUMNS.map((name) => sql`coalesce(${ref(name, "usage")}, 0) AS ${ref(name)}`))},
    coalesce(usage.messages, 0) AS messages, coalesce(usage.errors, 0) AS errors,
    usage.first_at, usage.last_at, coalesce(usage.active_days, '') AS active_days
  FROM pop LEFT JOIN usage ON usage.source_id = pop.source_id
),
bound AS MATERIALIZED (
  SELECT ${pageMetric} AS metric, ps.updated_at FROM ps
  ORDER BY 1 ${pageOrder}, ps.updated_at ${pageOrder} LIMIT 1 OFFSET ${Math.max(0, params.page.size - 1)}
),
models AS MATERIALIZED (
  SELECT DISTINCT pop.session_id, m.provider, m.model
  FROM session_usage_models m JOIN pop ON pop.source_id = m.source_id AND pop.state < 2
  WHERE ${reported(sql`m.quarter_time`)}
),
mq AS MATERIALIZED (
  SELECT m.source_id, m.quarter_time,
    coalesce(nullif(m.provider, ''), 'unknown') || '/' || coalesce(nullif(m.model, ''), 'unknown') AS label,
    sum(m.missing_cost_entries) AS n
  FROM session_usage_models m JOIN pop ON pop.source_id = m.source_id AND pop.state < 2
  WHERE m.missing_cost_entries > 0 AND ${reported(sql`m.quarter_time`)}
  GROUP BY m.source_id, m.quarter_time, label
),
miss AS MATERIALIZED (
  SELECT source_id, quarter_time, label, n FROM mq
  UNION ALL
  SELECT q.source_id, q.quarter_time, 'unknown/unknown', q.missing_cost_entries - coalesce(a.n, 0)
  FROM session_usage_quarters q JOIN pop ON pop.source_id = q.source_id AND pop.state < 2
  LEFT JOIN (SELECT source_id, quarter_time, sum(n) AS n FROM mq GROUP BY source_id, quarter_time) a
    ON a.source_id = q.source_id AND a.quarter_time = q.quarter_time
  WHERE ${reported(sql`q.quarter_time`)} AND q.missing_cost_entries > coalesce(a.n, 0)
)
SELECT ${columns({
    kind: "summary",
    rest: sql`count(*) AS sessions, sum(ps.state < 2) AS cached, sum(${counted}) AS counted,
      sum(ps.state = 2) AS pending, sum(ps.state = 1) AS stale,
      max(CASE WHEN ps.state < 2 THEN ps.scanned_at END) AS latest,
      sum(CASE WHEN ps.state < 2 THEN ps.messages END) AS messages,
      sum(CASE WHEN ps.state < 2 THEN ps.errors END) AS errors,
      max(CASE WHEN ps.state < 2 THEN ${duration} END) AS longest,
      coalesce(sum(CASE WHEN ps.state < 2 AND ${duration} > 0 THEN ${duration} END), 0) AS duration,
      count(CASE WHEN ps.state < 2 AND ${duration} > 0 THEN 1 END) AS duration_count`,
    totals: totals("ps"),
  })} FROM ps
UNION ALL SELECT ${columns({
    kind: "channel",
    k1: sql`ps.channel`,
    rest: sql`count(*) AS sessions, sum(ps.state < 2) AS cached, 0 AS counted, 0 AS pending, 0 AS stale, max(ps.updated_at) AS latest, 0 AS messages, 0 AS errors, NULL AS longest, 0 AS duration, 0 AS duration_count`,
    totals: totals("ps"),
  })} FROM ps WHERE ps.channel IS NOT NULL GROUP BY ps.channel
UNION ALL SELECT ${columns({
    kind: "creator",
    k1: creator,
    rest: sql`count(*) AS sessions, sum(ps.state < 2) AS cached, sum(${counted}) AS counted, 0 AS pending, 0 AS stale, max(ps.updated_at) AS latest, 0 AS messages, 0 AS errors, NULL AS longest, 0 AS duration, 0 AS duration_count`,
    totals: totals("ps"),
  })} FROM ps GROUP BY ${creator}
UNION ALL SELECT ${columns({
    kind: "creator-day",
    k1: creator,
    num: sql`days.day`,
    totals: totals("days"),
  })} FROM days JOIN ps ON ps.source_id = days.source_id GROUP BY ${creator}, days.day
UNION ALL SELECT ${columns({
    kind: "creator-activity",
    k1: creator,
    num: sql`ps.active_days`,
  })} FROM ps WHERE ${counted} GROUP BY ${creator}, ps.active_days
UNION ALL SELECT ${columns({ kind: "channel-missing", k1: sql`ps.channel`, k4: sql`miss.label`, rest: missingCount })}
  FROM miss JOIN ps ON ps.source_id = miss.source_id WHERE ps.channel IS NOT NULL GROUP BY ps.channel, miss.label
UNION ALL SELECT ${columns({
    kind: "creator-missing",
    k1: creator,
    k4: sql`miss.label`,
    rest: missingCount,
  })} FROM miss JOIN ps ON ps.source_id = miss.source_id GROUP BY ${creator}, miss.label
UNION ALL SELECT ${columns({
    kind: "creator-day-missing",
    k1: creator,
    k4: sql`miss.label`,
    num: dayOf(sql`miss.quarter_time`),
    rest: missingCount,
  })} FROM miss JOIN ps ON ps.source_id = miss.source_id
  WHERE miss.quarter_time != ${UNTIMESTAMPED_USAGE_QUARTER}
  GROUP BY ${creator}, ${dayOf(sql`miss.quarter_time`)}, miss.label
UNION ALL SELECT ${columns({ kind: "provider", k1: sql`value` })} FROM (
    SELECT session_id, value FROM filt WHERE kind = 'p'
    UNION SELECT session_id, provider FROM models WHERE provider != ''
  ) GROUP BY value
UNION ALL SELECT ${columns({ kind: "model", k1: sql`value` })} FROM (
    SELECT session_id, value FROM filt WHERE kind = 'm'
    UNION SELECT session_id, model FROM models WHERE model != ''
  ) GROUP BY value
UNION ALL SELECT ${columns({ kind: "tool", k1: sql`value` })} FROM (
    SELECT DISTINCT pop.session_id, t.tool AS value
    FROM session_usage_tools t JOIN pop ON pop.source_id = t.source_id AND pop.state < 2
    WHERE ${reported(sql`t.quarter_time`)}
  ) GROUP BY value
UNION ALL SELECT ${columns({
    kind: "page",
    k1: sql`ps.session_id`,
    k2: sql`ps.session_key`,
    num: sql`ps.mtime_ms`,
    rest: sql`0 AS sessions, 0 AS cached, 0 AS counted, 0 AS pending, 0 AS stale, ps.updated_at AS latest, 0 AS messages, 0 AS errors, NULL AS longest, 0 AS duration, 0 AS duration_count`,
  })} FROM ps LEFT JOIN bound ON 1
  WHERE bound.metric IS NULL OR ${pageMetric} ${pageBeyond} bound.metric
    OR (${pageMetric} = bound.metric AND ps.updated_at ${pageThrough} bound.updated_at)
    OR ps.session_key IN ${sqliteStringSet(params.page.selected)}`;
  const rows = run(report);
  const totalsOf = (row: ReportRow): UsageTotalsColumns => {
    // SAFETY: every TOTAL_COLUMNS key is assigned below before the record is read.
    const values = {} as Record<(typeof TOTAL_COLUMNS)[number], number>;
    for (const column of TOTAL_COLUMNS) {
      values[column] = row[column];
    }
    return values;
  };
  const creatorOf = (row: ReportRow) => creators[Number(row.k1)]!;
  const channelNames = [...channelIds.keys()];
  // Missing-price counts by group key and label.
  const missing = new Map<string, Record<string, number>>();
  for (const row of rows) {
    if (row.kind.endsWith("-missing")) {
      const key = JSON.stringify([row.kind, row.k1, row.k2, row.k3, row.num]);
      const counts = missing.get(key) ?? {};
      counts[row.k4!] = (counts[row.k4!] ?? 0) + row.sessions;
      missing.set(key, counts);
    }
  }
  const missingOf = (kind: string, row: ReportRow) =>
    missing.get(JSON.stringify([`${kind}-missing`, row.k1, row.k2, row.k3, row.num]));
  const summary = rows.find((row) => row.kind === "summary");
  const of = (kind: string) => rows.filter((row) => row.kind === kind);
  const filter = (kind: string) =>
    of(kind).map((row) => ({ value: row.k1!, sessions: row.sessions }));
  return {
    population: summary?.sessions ?? 0,
    pending: summary?.pending ?? 0,
    stale: summary?.stale ?? 0,
    refreshedAt: summary?.latest ?? 0,
    counted: summary?.counted ?? 0,
    longestDurationMs: Math.max(0, summary?.longest ?? 0),
    durationMs: summary?.duration ?? 0,
    durationCount: summary?.duration_count ?? 0,
    tableTotals: {
      tokens: summary?.total_tokens ?? 0,
      cost: summary?.total_cost ?? 0,
      errors: summary?.errors ?? 0,
    },
    channels: of("channel").map((row) => ({
      channel: channelNames[Number(row.k1)]!,
      sessions: row.sessions,
      latest: row.latest ?? 0,
      totals: (row.cached ?? 0) > 0 ? totalsOf(row) : null,
      missing: missingOf("channel", row),
    })),
    creators: of("creator")
      .toSorted((left, right) => (right.latest ?? 0) - (left.latest ?? 0))
      .map((row) =>
        Object.assign({}, creatorOf(row), {
          sessions: row.sessions,
          counted: row.counted ?? 0,
          latest: row.latest ?? 0,
          totals: (row.cached ?? 0) > 0 ? totalsOf(row) : null,
          missing: missingOf("creator", row),
        }),
      ),
    creatorDays: of("creator-day").map((row) =>
      Object.assign({}, creatorOf(row), {
        day: Number(row.num),
        totals: totalsOf(row),
        missing: missingOf("creator-day", row),
      }),
    ),
    creatorActivity: of("creator-activity").map((row) =>
      Object.assign({}, creatorOf(row), {
        days: String(row.num ?? ""),
        sessions: row.sessions,
      }),
    ),
    filters: { provider: filter("provider"), model: filter("model"), tool: filter("tool") },
    page: of("page").map((row) => ({
      sessionId: row.k1!,
      sessionKey: row.k2!,
      updatedAt: row.latest ?? 0,
      mtimeMs: Number(row.num),
    })),
  };
}

/** `isInternalSessionEffectsKey` over `w.session_key`: the segment right after `agent:<id>:`. */
function internalKey() {
  return sql`(w.session_key LIKE 'agent:%' AND substr(w.session_key, 7 + instr(substr(w.session_key, 7), ':'), ${INTERNAL_SESSION_EFFECTS_SEGMENT.length + 1}) = ${`${INTERNAL_SESSION_EFFECTS_SEGMENT}:`})`;
}

/** Table order of the overview page: the row metric, then `updated_at`, in one direction. */
export type UsageOverviewSqlPageOrder = {
  /** Rows through the page end (`offset + limit`). */
  size: number;
  sort: "recent" | "tokens" | "cost" | "messages" | "errors";
  ascending: boolean;
  /** Session keys the request selects; their rows return wherever they sort. */
  selected: string[];
};

type UsageOverviewSqlPageRow = {
  sessionId: string;
  sessionKey: string;
  updatedAt: number;
  /** The transcript's last mutation. */
  mtimeMs: number;
};

/** Sessions of the overview population with their report-row source. */
function population(startMs: number) {
  return /* kysely-allow-raw: the population shares the discovery predicate on internal session keys. */ sql<{
    session_id: string;
    updated_at: number;
    source_id: number | null;
    entry_json: string;
  }>`(SELECT w.session_id, n.updated_at, s.source_id, n.entry_json
    FROM session_windows w JOIN session_nodes n ON n.session_key = w.session_key AND n.current_session_id = w.session_id
    LEFT JOIN session_usage_sources s ON s.session_id = w.session_id
    WHERE w.transcript_updated_at >= ${startMs} AND NOT ${internalKey()})`;
}

/**
 * Start of each report day, or `undefined` when the range or its calendar splits a quarter
 * (unaligned ends, clock changes, zones off the quarter hour): those quarters need each
 * transcript's own rows.
 */
function wholeQuarterDayStarts(range: UsageQuarterRange, startMs: number, endMs: number) {
  // Unbounded and multi-year ranges keep per-session rows rather than one CASE arm per day.
  if (
    startMs % QUARTER_MS !== 0 ||
    (endMs + 1) % QUARTER_MS !== 0 ||
    endMs - startMs > 2 * 366 * 86_400_000
  ) {
    return undefined;
  }
  const days: number[] = [];
  for (let quarter = startMs; quarter <= endMs; quarter += QUARTER_MS) {
    const slot = range.slotAt(quarter);
    if (slot === undefined || slot < 0) {
      return undefined;
    }
    const day = slot >> 8;
    // Report days follow time order; a gap would mean the calendar skipped a day.
    if (day > days.length) {
      return undefined;
    }
    days[day] ??= quarter;
  }
  return days.length > 0 ? days : undefined;
}

/** The unfiltered overview of one agent database, summed in SQL. */
export type UsageOverviewSqlOperation = {
  kind: "overview-sql";
  pricingFingerprint: string;
  startMs: number;
  endMs: number;
  dayBucket: UsageDailyBucket;
  includeUntimestamped?: boolean;
  page: UsageOverviewSqlPageOrder;
};

export type UsageOverviewSqlResult =
  | { kind: "overview-sql"; refusal: UsageOverviewSqlRefusal }
  | {
      kind: "overview-sql";
      report: UsageOverviewSqlReport;
      /** One packed row with the usage of every summed session; absent without any. */
      aggregate?: UsageOverviewBatch;
      /** Report day dates by day index. */
      dates: string[];
    };

/**
 * The unfiltered overview of the worker's agent database in one read snapshot: the SQL
 * report, the usage of every summed session folded into one packed row, and the newest
 * sessions for the table page. Refuses whatever needs per-session rows.
 */
export async function readUsageOverviewSqlInWorker(params: {
  operation: UsageOverviewSqlOperation;
  agentId: string;
  /** Whether retained transcript files exist beside the database since `startMs`. */
  hasFileSources: () => Promise<boolean>;
  readCache: <T>(read: (db: EngineConnection) => T, empty: () => T) => Promise<T>;
}): Promise<UsageOverviewSqlResult> {
  const { operation } = params;
  const calendar = createUsageCalendar(operation.dayBucket);
  const range = createUsageQuarterRange({
    startMs: operation.startMs,
    endMs: operation.endMs,
    calendar,
  });
  const dayStarts = wholeQuarterDayStarts(range, operation.startMs, operation.endMs);
  if (!dayStarts) {
    return { kind: "overview-sql", refusal: "split-quarters" };
  }
  if (await params.hasFileSources()) {
    return { kind: "overview-sql", refusal: "file-sources" };
  }
  const read = await params.readCache(
    (db) =>
      runSqliteReadSnapshotSync(db, () => {
        const report = readUsageOverviewSqlInDatabase(db, {
          agentId: params.agentId,
          startMs: operation.startMs,
          endMs: operation.endMs,
          dayStarts,
          pricingFingerprint: operation.pricingFingerprint,
          includeUntimestamped: operation.includeUntimestamped === true,
          page: operation.page,
        });
        if (typeof report === "string") {
          return report;
        }
        // Refresh and backfill schedule from the per-session path.
        if (report.pending > 0 || report.stale > 0) {
          return "summarizing" as const;
        }
        const summed = new Set(
          executeSqliteQuerySync(
            db,
            getNodeSqliteKysely<OverviewDatabase>(db)
              .selectFrom(population(operation.startMs).as("o"))
              .select("source_id")
              .where("source_id", "is not", null),
          ).rows.map((row) => row.source_id!),
        );
        // Name whichever side of the summed set is smaller.
        const others = readSessionUsageSourceIdsInDatabase(db).filter((id) => !summed.has(id));
        const grouped =
          summed.size > 0
            ? readSessionUsageGroupedRowsInDatabase(db, {
                sources:
                  others.length < summed.size ? { exclude: others } : { include: [...summed] },
                startMs: operation.startMs,
                endMs: operation.endMs,
                includeUntimestamped: operation.includeUntimestamped === true,
              })
            : undefined;
        return { report, grouped };
      }),
    () => "busy" as const,
  );
  if (typeof read === "string") {
    return { kind: "overview-sql", refusal: read };
  }
  let aggregate: UsageOverviewBatch | undefined;
  if (read.grouped) {
    const fold = createUsageOverviewFold(range);
    fold.addInstance({ computedAt: read.report.refreshedAt });
    const rows: Parameters<typeof fold.addSourceRows>[0] & {
      quarters: Array<{ row: SessionUsageQuarterRow; slot: number }>;
    } = { quarters: [], models: read.grouped.models, tools: read.grouped.tools };
    for (const row of read.grouped.quarters) {
      if (row.quarter_time === UNTIMESTAMPED_USAGE_QUARTER) {
        rows.untimestamped = row;
      } else {
        // Whole-quarter ranges give every quarter in range a report slot.
        rows.quarters.push({ row, slot: range.slotAt(row.quarter_time)! });
      }
    }
    fold.addSourceRows(rows);
    const builder = createUsageOverviewBatchBuilder();
    fold.finishInto(builder);
    aggregate = builder.finish();
  }
  return {
    kind: "overview-sql",
    report: read.report,
    ...(aggregate ? { aggregate } : {}),
    dates: dayStarts.map((start) => calendar.at(start).date),
  };
}
