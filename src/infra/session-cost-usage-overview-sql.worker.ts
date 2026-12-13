import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { sql, type RawBuilder } from "kysely";
import { INTERNAL_SESSION_EFFECTS_SEGMENT } from "../config/sessions/internal-session-key.js";
import {
  parseSqliteSessionFileMarker,
  type SqliteSessionFileMarker,
} from "../config/sessions/legacy-sqlite-marker.js";
import { admitCanonicalSessionEntry } from "../config/sessions/session-entry-json.js";
import { sessionCreatorProfileId } from "../config/sessions/session-entry-provenance.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { isIncognitoSessionKey, normalizeAgentId } from "../routing/session-key.js";
import {
  buildUsageSessionOwners,
  usageCreatorKey,
  usageSessionIdentity,
} from "../sessions/usage-session-owners.js";
import { createUsageCalendar, type UsageCalendar } from "../shared/usage-calendar.js";
import type { DB } from "../state/openclaw-agent-db.generated.js";
import {
  decodeSessionNodeUsageFacts,
  hasSessionUsageTables,
  SESSION_NODE_USAGE_FACT_FIELDS,
  sessionNodeUsageFactsQuery,
  type UsageTablesDatabase,
} from "../state/openclaw-agent-session-usage-schema.js";
import { tableHasColumn } from "../state/openclaw-state-db-schema-helpers.js";
import { sessionDeliveryChannel, sessionDeliveryOrigin } from "../utils/delivery-context.read.js";
import { engineLeast } from "./database-engine/scalar.js";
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
  readSessionUsageGroupedRowsInDatabase,
  type SessionUsageGroupedRows,
  type SessionUsageSourceSelection,
} from "./session-cost-usage-partitions.worker.js";
import { createUsageOverviewFold } from "./session-cost-usage-quarters-fold.js";
import {
  createUsageQuarterRange,
  QUARTER_MS,
  type UsageQuarterRange,
} from "./session-cost-usage-quarters.js";
import { USAGE_COST_ROLLUP_FACTS_PREFIXES } from "./session-cost-usage-rollup-codec.js";
import {
  TOTAL_COLUMNS,
  UNTIMESTAMPED_USAGE_QUARTER,
  type UsageTotalsColumns,
} from "./session-cost-usage-rows.js";
import type { UsageDailyBucket } from "./session-cost-usage.types.js";
import { isPostgresSqlConnection, type EngineConnection } from "./sql-connection.js";

type OverviewDatabase = UsageTablesDatabase & Pick<DB, "session_windows" | "session_nodes">;

/** Raw creator inputs: the created actor JSON and the external delivery channel and account. */
export type UsageOverviewSqlCreator = {
  actor: string | null;
  channel: string | null;
  accountId: string | null;
};

/** A retained transcript file usage discovery counts, and the session id it records. */
export type UsageOverviewSqlFile = {
  rollupKey: string;
  /** The transcript the usage refresh reads. */
  sessionFile: string;
  sessionId?: string;
  mtimeMs: number;
};

/**
 * What an operator with a session boundary sees: live sessions as the session filter decides
 * them (with membership), and deleted ones by `createProfileSessionEntryFilter`'s rule over
 * their stored facts. A deleted session has no membership: its creator sees it, and so does a
 * role that sees every shared session unless it was a draft.
 */
export type UsageOverviewSqlViewer = {
  /** The operator's profile and its aliases: a kept human creator among them is theirs. */
  creatorIds: string[];
  sessionCap: "write" | "suggest" | "view" | "invited" | "none";
};

/** Stored creator and privacy of a source (`bindSessionUsageSourceFacts`). */
type KeptFacts = {
  created_actor_type: string | null;
  created_actor_id: string | null;
  private: number | null;
};

/**
 * The creator of a kept source. Stored facts hold the actor's type and id only; a human id is
 * read as a profile, so a channel sender without that profile projects as unknown.
 */
function keptActor(facts: KeptFacts): SessionEntry["createdActor"] {
  const type = facts.created_actor_type;
  const id = facts.created_actor_id ?? undefined;
  return type === "human" && id
    ? { type, source: "profile", id }
    : type === "agent" || type === "system"
      ? { type, ...(id ? { id } : {}) }
      : undefined;
}

/** The unfiltered overview of one agent database, decided and summed in SQL. */
type UsageOverviewSqlReport = {
  /** Report rows: sessions, or session families, with a transcript written since the range start. */
  population: number;
  /** Transcripts the rows fold. */
  instances: number;
  /** Sessions without usage rows yet (refresh pending). */
  pending: number;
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
      counted: number;
      /** Newest session's `updated_at`. */
      latest: number;
      totals: UsageTotalsColumns | null;
      missing?: Record<string, number>;
    }
  >;
  /** Every creator group's sessions and newest `updated_at`, before a creator selection. */
  creatorOptions: Array<UsageOverviewSqlCreator & { sessions: number; latest: number }>;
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
  /** Sessions through the page end in table order (`usageOverviewPage`). */
  page: UsageOverviewSqlPageRow[];
  /** The rows a date selection matches: their sums and groups. */
  matched?: UsageOverviewSqlMatched;
  /**
   * Recorded history of page rows that the agent's whole store gives to another owner, or
   * to none: the page selection sees only page keys and cannot decide that itself.
   */
  pageHistoryElsewhere: Array<{ sessionKey: string; sessionId: string }>;
  /** Sessions without usage rows, for the usage refresh. */
  refresh: string[];
  /** Transcript files without usage rows, for the usage refresh. */
  refreshFiles: string[];
};

/** The report's sums and groups over the rows a date selection matches. */
type UsageOverviewSqlMatched = Pick<
  UsageOverviewSqlReport,
  | "population"
  | "counted"
  | "longestDurationMs"
  | "durationMs"
  | "durationCount"
  | "tableTotals"
  | "channels"
  | "creators"
  | "creatorDays"
  | "creatorActivity"
>;

/** Why a store keeps the per-session overview path. */
type UsageOverviewSqlRefusal =
  | "unsupported-engine"
  | "no-fact-columns"
  | "foreign-keys"
  | "split-quarters"
  | "busy"
  | "private-sessions";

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
  latest: number | null;
  messages: number | null;
  errors: number | null;
  longest: number | null;
  duration: number;
  duration_count: number;
} & UsageTotalsColumns;

type OverviewEntry = Pick<SessionEntry, (typeof SESSION_NODE_USAGE_FACT_FIELDS)[number]>;

/**
 * The stored sessions that can own a transcript of `sessionIds`, keyed by session key.
 * Ownership of those ids over these rows equals ownership over the whole store: every row
 * recording history, and the rows whose current session is one of the ids or one that history
 * claims. Each row's facts pass the canonical admission, as the resident projection reads
 * them; rows that fail it are skipped.
 */
function readOverviewEntries(
  db: EngineConnection,
  sessionIds: Iterable<string>,
): Map<string, OverviewEntry> {
  const entries = new Map<string, OverviewEntry>();
  const decode = (query: ReturnType<typeof sessionNodeUsageFactsQuery>) => {
    for (const row of runStatement(db, query)) {
      try {
        entries.set(
          row.session_key,
          admitCanonicalSessionEntry(decodeSessionNodeUsageFacts(row.facts)),
        );
      } catch {
        continue;
      }
    }
  };
  decode(sessionNodeUsageFactsQuery("history"));
  const ids = new Set(sessionIds);
  for (const entry of entries.values()) {
    for (const id of entry.usageFamilySessionIds ?? []) {
      ids.add(id);
    }
  }
  decode(sessionNodeUsageFactsQuery([...ids]));
  return entries;
}

/**
 * Keys of `stored` the viewer's session boundary shows, by the session filter's rule
 * (`createProfileSessionEntryFilter`): never incognito; its own sessions; others' non-draft
 * sessions under a cap that shares them, and under `invited` only the sessions it joined.
 */
function readVisibleOverviewKeys(
  db: EngineConnection,
  stored: ReadonlyMap<string, OverviewEntry>,
  viewer: UsageOverviewSqlViewer,
): Set<string> {
  const creatorIds = new Set(viewer.creatorIds);
  const keys = [...stored.keys()].filter((key) => !isIncognitoSessionKey(key));
  const rows = runStatement(
    db,
    /* kysely-allow-raw: visibility facts of the range's session rows, by primary key. */
    sql<{ session_key: string; entry_json: string; member: number }>`SELECT n.session_key,
      n.entry_json, ${
        viewer.sessionCap === "invited"
          ? sql`EXISTS (SELECT 1 FROM session_members m WHERE m.session_key = n.session_key
            AND m.identity_id IN ${sqliteStringSet(viewer.creatorIds)})`
          : sql`1`
      } AS member
      FROM session_nodes n WHERE n.session_key IN ${sqliteStringSet(keys)}`,
  );
  const visible = new Set<string>();
  for (const row of rows) {
    const entry: unknown = JSON.parse(row.entry_json);
    if (!isRecord(entry) || entry.incognito === true) {
      continue;
    }
    const creator = sessionCreatorProfileId(stored.get(row.session_key)!.createdActor);
    if (
      (creator !== undefined && creatorIds.has(creator)) ||
      (viewer.sessionCap !== "none" && row.member === 1 && entry.visibility !== "draft")
    ) {
      visible.add(row.session_key);
    }
  }
  return visible;
}

/**
 * The unfiltered overview of `agentId` from report rows and session rows of this database in
 * the caller's read snapshot, or the reason the store needs per-session rows instead. The
 * population follows usage discovery: windows whose transcript changed since the range
 * start, without internal session-effects keys. Each window belongs to the stored session
 * that owns it (`buildUsageSessionOwners`): its current session in instance grouping, also
 * its recorded history in family grouping, where a row also holds the owner's current
 * session. Session metadata comes from the stored entry, as the resident projection reads it.
 * Session rows are read for the population's ids only, so the work follows the range rather
 * than every session the store keeps.
 */
function readUsageOverviewSqlInDatabase(
  db: EngineConnection,
  params: {
    agentId: string;
    startMs: number;
    endMs: number;
    /** Ascending start of each report day; a quarter belongs to the last day starting at or before it. */
    dayStarts: readonly number[];
    /** Report day indexes the request selects (`UsageOverviewSqlPageOrder.days`). */
    selectedDays?: readonly number[];
    grouping: "instance" | "family";
    page: UsageOverviewSqlPageOrder;
    /** Retained transcript files beside the store since the range start, from usage discovery. */
    files: readonly UsageOverviewSqlFile[];
    viewer?: UsageOverviewSqlViewer;
    /** Stored creator keys (`usageCreatorKey`) whose sessions the overview keeps. */
    creatorKeys?: readonly string[];
    /** All time: untimestamped usage counts too, on no report day. */
    includeUntimestamped?: boolean;
    /** Whether a session marker's store is this database, so its window lives here. */
    isCacheStore: (marker: SqliteSessionFileMarker) => boolean;
    sessionFileOf: (sessionId: string) => string;
  },
):
  | {
      report: UsageOverviewSqlReport;
      tools: SessionUsageGroupedRows["tools"];
      sources?: SessionUsageSourceSelection;
      /** A date selection's rows: their sources and tools. */
      selection?: { sources: SessionUsageSourceSelection; tools: SessionUsageGroupedRows["tools"] };
    }
  | UsageOverviewSqlRefusal {
  // A store no usage refresh has written yet has no rows to count: the statement reads empty
  // tables, and every source reads as pending. `applied_seq` arrived with the last source fact
  // columns; stores written before them get the columns on their next usage write.
  const hasRows = hasSessionUsageTables(db);
  if (hasRows && !tableHasColumn(db, "session_usage_sources", "applied_seq")) {
    return "no-fact-columns";
  }
  const run = <T>(query: RawBuilder<T>) => runStatement(db, query);
  const restricted = params.viewer !== undefined || params.creatorKeys !== undefined;
  const usageFrom = params.includeUntimestamped ? UNTIMESTAMPED_USAGE_QUARTER : params.startMs;
  const one = (query: RawBuilder<{ count: number }>) => run(query)[0]?.count ?? 0;
  const internal = internalKey();
  const windows = sql`session_windows w WHERE w.transcript_updated_at >= ${params.startMs} AND NOT ${internal}`;
  const agentPrefix = `agent:${params.agentId}:`;
  const sourcePrefix = `sqlite:${normalizeAgentId(params.agentId)}:`;
  /* kysely-allow-raw: eligibility count over the usage discovery population. */
  if (
    one(
      sql`SELECT count(*) AS count FROM ${windows} AND w.session_key LIKE 'agent:%' AND substr(w.session_key, 1, ${agentPrefix.length}) != ${agentPrefix}`,
    ) > 0
  ) {
    return "foreign-keys";
  }

  const windowRows = run<{ session_id: string; mtime_ms: number }>(
    sql`SELECT w.session_id, w.transcript_updated_at AS mtime_ms FROM ${windows}`,
  );
  const windowIds = windowRows.map((row) => row.session_id);
  // Sources of deleted sessions with usage in the range.
  const keptSources = readKeptUsageSourcesInDatabase(
    db,
    { startMs: usageFrom, endMs: params.endMs },
    params.isCacheStore,
  );
  const fileIds = params.files.flatMap((file) => (file.sessionId ? [file.sessionId] : []));
  // Stored entries decode in JS through the canonical entry parser, as the resident session
  // projection reads them; SQL groups transcripts by the small row ids assigned here.
  const stored = readOverviewEntries(db, [
    ...windowIds,
    ...keptSources.map((source) => source.session_id),
    ...fileIds,
  ]);
  const targets = new Map([...stored.keys()].map((key) => [key, { agentId: params.agentId }]));
  const ownersOf = (entries: Record<string, OverviewEntry>) => {
    const { storeByIdentity, familyOwners } = buildUsageSessionOwners(entries, targets);
    return { familyOwners, owners: params.grouping === "family" ? familyOwners : storeByIdentity };
  };
  const everyOwner = ownersOf(Object.fromEntries(stored));
  // A restricted view resolves each session among the rows it may see, as the session filter
  // does: aliases sharing a session id (a cron job and its run) settle on the visible one.
  const visible = params.viewer && readVisibleOverviewKeys(db, stored, params.viewer);
  const store = Object.fromEntries(
    visible ? [...stored].filter(([key]) => visible.has(key)) : stored,
  );
  const { owners, familyOwners } = visible ? ownersOf(store) : everyOwner;
  const rowIds = new Map<string, number>();
  const rowKeys: string[] = [];
  const memberRows = new Map<string, number>();
  const rowOf = (key: string) => {
    let id = rowIds.get(key);
    if (id === undefined) {
      id = rowKeys.push(key) - 1;
      rowIds.set(key, id);
    }
    return id;
  };
  const ownerless = new Map<
    number,
    { sessionId: string; mtimeMs: number; historyOwnerKey?: string; creator?: OverviewEntry }
  >();
  for (const { session_id, mtime_ms } of windowRows) {
    const identity = usageSessionIdentity(params.agentId, session_id);
    const owner = owners.get(identity);
    if (owner) {
      memberRows.set(session_id, rowOf(owner.key));
    } else if (!visible) {
      const rowId = rowOf(`agent:${params.agentId}:${session_id}`);
      const history = familyOwners.get(identity);
      ownerless.set(rowId, {
        sessionId: session_id,
        mtimeMs: mtime_ms,
        ...(history ? { historyOwnerKey: history.key, creator: history.entry } : {}),
      });
      memberRows.set(session_id, rowId);
    }
  }
  // Discovery drops a file whose session has a SQLite transcript. The kept SQLite rows of a
  // session (a deleted session keeps its own) cover its archive too, so that archive never
  // counts a second time.
  const covered = new Set([
    ...keptSources.map((source) => source.session_id),
    ...(fileIds.length === 0
      ? []
      : run<{ value: string }>(
          sql`SELECT value FROM ${sqliteStringSet(fileIds)} WHERE value IN (SELECT session_id FROM session_windows)`,
        ).map((row) => row.value)),
  ]);
  const files = params.files.filter((file) => !file.sessionId || !covered.has(file.sessionId));
  const coveredFiles = params.files.flatMap((file) =>
    file.sessionId && covered.has(file.sessionId) ? [file.rollupKey] : [],
  );
  // A counted file joins the row of the session that owns its id (`null` when only a row the
  // operator may not see owns it); an ownerless file counts like a deleted session.
  const ownerRowOf = (sessionId: string | null | undefined) => {
    if (!sessionId) {
      return undefined;
    }
    const identity = usageSessionIdentity(params.agentId, sessionId);
    const owner = owners.get(identity);
    if (owner) {
      return rowOf(owner.key);
    }
    return everyOwner.owners.has(identity) ? null : undefined;
  };
  const fileRows = files.map((file) => ownerRowOf(file.sessionId));
  // Recorded history a live family still claims joins that family's row.
  const keptSourceRows = keptSources.map((source) => ownerRowOf(source.session_id));
  if (params.grouping === "family") {
    // A family row always folds its owner's current session.
    for (const [rowId, key] of rowKeys.entries()) {
      if (!ownerless.has(rowId)) {
        memberRows.set(store[key]!.sessionId, rowId);
      }
    }
  }
  const channelIds = new Map<string, number>();
  const creators: UsageOverviewSqlCreator[] = [];
  const creatorIds = new Map<string, number>();
  // A creator selection keeps the rows of the stored creators whose key it names.
  const keptKeys = params.creatorKeys && new Set(params.creatorKeys);
  const creatorKept: boolean[] = [];
  const creatorFor = (
    entry: Partial<Pick<SessionEntry, "createdActor" | "delivery">> | undefined,
  ) => {
    const creator = {
      actor: entry?.createdActor ? JSON.stringify(entry.createdActor) : null,
      channel: (entry && sessionDeliveryChannel(entry)) ?? null,
      accountId: (entry && sessionDeliveryOrigin(entry)?.accountId) ?? null,
    };
    const creatorKey = JSON.stringify([creator.actor, creator.channel, creator.accountId]);
    let creatorId = creatorIds.get(creatorKey);
    if (creatorId === undefined) {
      creatorId = creators.push(creator) - 1;
      creatorIds.set(creatorKey, creatorId);
      creatorKept.push(!keptKeys || keptKeys.has(usageCreatorKey(entry, params.agentId)));
    }
    return creatorId;
  };
  // Strings SQL reads once: per row `<row>:<updated at>:<channel>:<creator>`, per member
  // `<row>:<session id>`, and per entry filter value `<p|m><row>:<value>`.
  const rowAttributes: string[] = [];
  const filters: string[] = [];
  // Each row's creator and `updated_at`, for the creator picker, which lists every creator.
  const rowCreators: number[] = [];
  const rowUpdatedAt: number[] = [];
  const dropped = new Set<number>();
  for (const [rowId, key] of rowKeys.entries()) {
    const row = ownerless.get(rowId);
    const creatorId = creatorFor(row ? row.creator : store[key]);
    rowCreators[rowId] = creatorId;
    rowUpdatedAt[rowId] = row ? row.mtimeMs : store[key]!.updatedAt;
    if (!creatorKept[creatorId]) {
      dropped.add(rowId);
      continue;
    }
    if (row) {
      rowAttributes.push(`${rowId}:${row.mtimeMs}::${creatorId}`);
      continue;
    }
    const entry = store[key]!;
    const channel = sessionDeliveryChannel(entry);
    const origin = sessionDeliveryOrigin(entry);
    let channelId: number | undefined;
    if (channel) {
      channelId = channelIds.get(channel) ?? channelIds.size;
      channelIds.set(channel, channelId);
    }
    rowAttributes.push(`${rowId}:${entry.updatedAt}:${channelId ?? ""}:${creatorId}`);
    for (const [kind, value] of [
      ["p", entry.modelProvider],
      ["p", entry.providerOverride],
      ["p", origin?.provider],
      ["m", entry.model],
    ] as const) {
      if (value) {
        filters.push(`${kind}${rowId}:${value}`);
      }
    }
  }
  // Kept rows: deleted sessions and ownerless files. Each one is a report row of its stored
  // creator, outside the session table and its filters.
  const keptStart = rowKeys.length;
  let nextRow = keptStart;
  const viewerIds = params.viewer && new Set(params.viewer.creatorIds);
  const keptRow = (facts: KeptFacts) => {
    if (
      viewerIds &&
      !(
        facts.created_actor_type === "human" &&
        facts.created_actor_id !== null &&
        viewerIds.has(facts.created_actor_id)
      ) &&
      !(
        params.viewer!.sessionCap !== "none" &&
        params.viewer!.sessionCap !== "invited" &&
        facts.private === 0
      )
    ) {
      return null;
    }
    const rowId = nextRow++;
    const creatorId = creatorFor({ createdActor: keptActor(facts) });
    rowCreators[rowId] = creatorId;
    rowUpdatedAt[rowId] = 0;
    if (creatorKept[creatorId]) {
      rowAttributes.push(`${rowId}:0::${creatorId}`);
    } else {
      dropped.add(rowId);
    }
    return rowId;
  };
  // Rows with members: the report rows of every creator before a creator selection drops some.
  const memberRowIds = new Set(memberRows.values());
  const keptMembers: string[] = [];
  for (const [index, source] of keptSources.entries()) {
    const rowId = keptSourceRows[index] === undefined ? keptRow(source) : keptSourceRows[index];
    if (rowId !== null) {
      memberRowIds.add(rowId);
      if (!dropped.has(rowId)) {
        keptMembers.push(`${rowId}:${source.source_id}`);
      }
    }
  }
  const fileMembers: string[] = [];
  for (const [index, file] of files.entries()) {
    const rowId =
      fileRows[index] === undefined
        ? keptRow({ created_actor_type: null, created_actor_id: null, private: 1 })
        : fileRows[index];
    if (rowId !== null) {
      memberRowIds.add(rowId);
      if (!dropped.has(rowId)) {
        fileMembers.push(`${rowId}:${Math.trunc(file.mtimeMs)}:${index}:${file.rollupKey}`);
      }
    }
  }
  const options = new Map<number, { sessions: number; latest: number }>();
  for (const rowId of memberRowIds) {
    const creatorId = rowCreators[rowId]!;
    const option = options.get(creatorId) ?? { sessions: 0, latest: 0 };
    option.sessions += 1;
    option.latest = Math.max(option.latest, rowUpdatedAt[rowId]!);
    options.set(creatorId, option);
  }
  const creatorOptions = [...options]
    .toSorted(([, left], [, right]) => right.latest - left.latest)
    .map(([creatorId, option]) => Object.assign({}, creators[creatorId]!, option));
  const members = [...memberRows].flatMap(([member, rowId]) =>
    dropped.has(rowId) ? [] : [member],
  );
  const selectedRows = params.page.selected.flatMap((key) => {
    const id = rowIds.get(key);
    return id === undefined || dropped.has(id) ? [] : [String(id)];
  });
  // The table's last order key: the session key, ascending in a descending table.
  const ties = rowKeys
    .map((key, rowId) => [key, rowId] as const)
    .filter(([, rowId]) => !dropped.has(rowId))
    .toSorted(([left], [right]) => (left < right ? 1 : left > right ? -1 : 0))
    .map(([, rowId], tie) => `${rowId}:${tie}`);
  const entries = (values: readonly string[]) =>
    sqliteStringSetEntries(encodeSqliteStringSet(values));
  // TOTAL_COLUMNS is a closed tuple of report columns; `from` names a CTE of this statement.
  const ref = (name: (typeof TOTAL_COLUMNS)[number], from?: "q" | "u" | "ps" | "rdays") =>
    /* kysely-allow-raw: closed TOTAL_COLUMNS names and statement-local aliases. */ sql.ref(
      from ? `${from}.${name}` : name,
    );
  const totals = (from: "q" | "u" | "ps" | "rdays") =>
    sql.join(
      TOTAL_COLUMNS.map((name) => sql`coalesce(sum(${ref(name, from)}), 0) AS ${ref(name)}`),
    );
  const dayStarts = params.dayStarts;
  const dayStep = dayStarts.length > 1 ? dayStarts[1]! - dayStarts[0]! : 0;
  const evenDays = dayStarts.every((start, index) => start === dayStarts[0]! + index * dayStep);
  const dayOf = (column: RawBuilder<unknown>) =>
    dayStarts.length <= 1
      ? sql`0`
      : evenDays
        ? engineLeast(db, [
            /* kysely-allow-raw: day index of a bound timestamp, a number by construction. */
            sql<number>`CAST((${column} - ${dayStarts[0]}) / ${dayStep} AS INTEGER)`,
            /* kysely-allow-raw: the last day index, a bound number. */
            sql<number>`${dayStarts.length - 1}`,
          ])
        : sql`CASE ${sql.join(
            dayStarts.slice(1).map((start, index) => sql`WHEN ${column} < ${start} THEN ${index}`),
            sql` `,
          )} ELSE ${dayStarts.length - 1} END`;
  // Untimestamped usage (quarter -1) counts in sums, models, tools and missing prices, on no day.
  const timedDay = (column: RawBuilder<unknown>) =>
    sql`CASE WHEN ${column} >= 0 THEN ${dayOf(column)} END`;
  const day = timedDay(sql`q.quarter_time`);
  const quarterRange = sql`q.quarter_time BETWEEN ${usageFrom} AND ${params.endMs}`;
  const reported = (column: RawBuilder<unknown>) =>
    sql`(${column} BETWEEN ${usageFrom} AND ${params.endMs})`;
  // Generic report row: kind, three keys, a number, and every sum the groups need.
  const columns = (parts: {
    kind: string | RawBuilder<unknown>;
    k1?: RawBuilder<unknown>;
    k2?: RawBuilder<unknown>;
    k3?: RawBuilder<unknown>;
    k4?: RawBuilder<unknown>;
    num?: RawBuilder<unknown>;
    totals?: RawBuilder<unknown>;
    rest?: RawBuilder<unknown>;
  }) =>
    sql`${parts.kind} AS kind, ${parts.k1 ?? sql`NULL`} AS k1, ${parts.k2 ?? sql`NULL`} AS k2, ${parts.k3 ?? sql`NULL`} AS k3, ${parts.k4 ?? sql`NULL`} AS k4, ${parts.num ?? sql`NULL`} AS num, ${parts.rest ?? sql`count(*) AS sessions, 0 AS cached, 0 AS counted, 0 AS pending, NULL AS latest, 0 AS messages, 0 AS errors, NULL AS longest, 0 AS duration, 0 AS duration_count`}, ${parts.totals ?? sql.join(TOTAL_COLUMNS.map((name) => sql`0 AS ${ref(name)}`))}`;
  const missingCount = sql`sum(miss.n) AS sessions, 0 AS cached, 0 AS counted, 0 AS pending, NULL AS latest, 0 AS messages, 0 AS errors, NULL AS longest, 0 AS duration, 0 AS duration_count`;
  const creator = sql`ps.creator_id`;
  const counted = sql`(ps.state < 2 AND (ps.first_at IS NOT NULL OR ps.messages > 0))`;
  const duration = sql`(ps.last_at - ps.first_at)`;
  // Rows of the session table; kept rows add to totals and groups only.
  const live = sql`ps.row_id < ${keptStart}`;
  // The table metric of a session row (`usageOverviewPage`), read from its summed usage.
  const pageMetric = {
    recent: sql`ps.updated_at`,
    tokens: sql`ps.total_tokens`,
    cost: sql`ps.total_cost`,
    messages: sql`ps.messages`,
    errors: sql`ps.errors`,
  }[params.page.sort];
  const pageOrder = params.page.ascending ? sql`ASC` : sql`DESC`;
  const pageThrough = params.page.ascending ? sql`<=` : sql`>=`;
  // Rows of the table page through its end. A date selection orders its matching rows by their
  // usage on the selected days; with a session selection too, every matching row returns.
  const selectedDays =
    params.selectedDays &&
    sql`(${sql.join(params.selectedDays.length > 0 ? params.selectedDays : [-1])})`;
  const matched =
    selectedDays &&
    sql`${live} AND (ps.sel_day
      OR (ps.active_days = '' AND ps.updated_at BETWEEN ${dayStarts[0]} AND ${params.endMs} AND ${dayOf(sql`ps.updated_at`)} IN ${selectedDays}))`;
  const daySum = (column: "total_tokens" | "total_cost") =>
    column === "total_tokens" ? sql`ps.day_tokens` : sql`ps.day_cost`;
  const dayMetric =
    params.page.sort === "tokens"
      ? daySum("total_tokens")
      : params.page.sort === "cost"
        ? daySum("total_cost")
        : pageMetric;
  const pageRows = !matched
    ? sql`SELECT ps.row_id, ${pageMetric} AS metric, ps.updated_at FROM ps JOIN tie t ON t.row_id = ps.row_id LEFT JOIN bound ON 1
    WHERE ${live} AND (bound.metric IS NULL
      OR (${pageMetric}, ps.updated_at, t.tie) ${pageThrough} (bound.metric, bound.updated_at, bound.tie)
      OR ps.row_id IN ${sqliteStringSet(selectedRows)})`
    : params.page.selected.length > 0
      ? sql`SELECT ps.row_id, ${dayMetric} AS metric, ps.updated_at FROM ps
    WHERE (${matched}) OR ps.row_id IN ${sqliteStringSet(selectedRows)}`
      : sql`SELECT row_id, metric, updated_at FROM (
    SELECT ps.row_id, ${dayMetric} AS metric, ps.updated_at FROM ps JOIN tie t ON t.row_id = ps.row_id
    WHERE ${matched} ORDER BY 2 ${pageOrder}, 3 ${pageOrder}, t.tie ${pageOrder} LIMIT ${params.page.size})`;
  // A date selection's rows: their sums over the whole range, their sums on the selected days,
  // their groups, tools, and sources. A session selection too keeps per-session rows.
  const summedMatch = params.page.selected.length === 0 ? matched : undefined;
  // Each reference to a CTE expands its body again, and SQLite refuses a statement whose
  // expansions reach 1000 cursors. The selection's groups therefore share the scans of the
  // whole-range groups: prefix `k.p` is '' for every row and 'sel-' for the selection's.
  const prefixed = (kind: string | RawBuilder<unknown>) =>
    summedMatch ? sql`k.p || ${kind}` : kind;
  const prefixes = summedMatch
    ? sql` CROSS JOIN (SELECT '' AS p UNION ALL SELECT 'sel-' AS p) k`
    : sql``;
  const admitted = summedMatch ? sql`(k.p = '' OR (${summedMatch}))` : sql`1`;
  const byPrefix = summedMatch ? sql`k.p, ` : sql``;
  const grain = (kinds: readonly string[]) =>
    sql` CROSS JOIN (${sql.join(
      kinds.map((kind) => sql`SELECT ${kind} AS kind`),
      sql` UNION ALL `,
    )}) g`;
  const attributionGroups = sql`
UNION ALL SELECT ${columns({
    kind: prefixed(sql`g.kind`),
    k1: sql`CASE g.kind WHEN 'channel' THEN ps.channel ELSE ${creator} END`,
    rest: sql`count(*) AS sessions, sum(ps.state < 2) AS cached, CASE g.kind WHEN 'creator' THEN sum(${counted}) ELSE 0 END AS counted, 0 AS pending, max(ps.updated_at) AS latest, 0 AS messages, 0 AS errors, NULL AS longest, 0 AS duration, 0 AS duration_count`,
    totals: totals("ps"),
  })} FROM ps${prefixes}${grain(["channel", "creator"])}
  WHERE ${admitted} AND (g.kind = 'creator' OR ps.channel IS NOT NULL)
  GROUP BY ${byPrefix}g.kind, 2
UNION ALL SELECT ${columns({
    kind: prefixed("creator-day"),
    k1: creator,
    num: sql`rdays.day`,
    totals: totals("rdays"),
  })} FROM rdays JOIN ps ON ps.row_id = rdays.row_id${prefixes} WHERE ${admitted} AND rdays.day IS NOT NULL GROUP BY ${byPrefix}${creator}, rdays.day
UNION ALL SELECT ${columns({
    kind: prefixed("creator-activity"),
    k1: creator,
    num: sql`ps.active_days`,
  })} FROM ps${prefixes} WHERE ${admitted} AND ${counted} GROUP BY ${byPrefix}${creator}, ps.active_days
UNION ALL SELECT ${columns({
    kind: prefixed(sql`g.kind`),
    k1: sql`CASE g.kind WHEN 'channel-missing' THEN ps.channel ELSE ${creator} END`,
    k4: sql`miss.label`,
    num: sql`CASE g.kind WHEN 'creator-day-missing' THEN ${timedDay(sql`miss.quarter_time`)} END`,
    rest: missingCount,
  })} FROM miss JOIN ps ON ps.row_id = miss.row_id${prefixes}${grain(["channel-missing", "creator-missing", "creator-day-missing"])}
  WHERE ${admitted} AND (g.kind <> 'channel-missing' OR ps.channel IS NOT NULL)
  GROUP BY ${byPrefix}g.kind, 2, 6, miss.label`;
  const summaryRest = sql`sum(CASE WHEN ps.state < 2 THEN ps.messages END) AS messages,
      sum(CASE WHEN ps.state < 2 THEN ps.errors END) AS errors,
      max(CASE WHEN ps.state < 2 THEN ${duration} END) AS longest,
      coalesce(sum(CASE WHEN ps.state < 2 AND ${duration} > 0 THEN ${duration} END), 0) AS duration,
      count(CASE WHEN ps.state < 2 AND ${duration} > 0 THEN 1 END) AS duration_count`;
  const selRows = summedMatch && sql`(SELECT ps.row_id FROM ps WHERE ${summedMatch})`;
  const matchedGroups =
    summedMatch && selRows
      ? sql`
UNION ALL SELECT ${columns({
          kind: "sel-summary",
          rest: sql`count(*) AS sessions, sum(ps.state < 2) AS cached, sum(${counted}) AS counted, 0 AS pending, NULL AS latest, ${summaryRest}`,
          totals: totals("ps"),
        })} FROM ps WHERE ${summedMatch}
UNION ALL SELECT ${columns({ kind: "sel-days", totals: totals("rdays") })}
  FROM rdays JOIN ps ON ps.row_id = rdays.row_id WHERE ${summedMatch} AND rdays.day IN ${selectedDays}
UNION ALL SELECT ${columns({
          kind: "sel-tool",
          k1: sql`tq.tool`,
          rest: sql`count(*) AS sessions, 0 AS cached, 0 AS counted, 0 AS pending, min(tq.quarter_time) AS latest, sum(tq.calls) AS messages, 0 AS errors, NULL AS longest, 0 AS duration, 0 AS duration_count`,
        })} FROM tq WHERE tq.source_id IN (SELECT pop.source_id FROM pop
    WHERE pop.state < 2 AND pop.row_id IN ${selRows}) GROUP BY tq.tool
UNION ALL SELECT ${columns({ kind: "sel-source", num: sql`pop.source_id` })}
  FROM pop WHERE pop.state < 2 AND pop.row_id IN ${selRows} GROUP BY pop.source_id`
      : sql``;
  const noRows = (names: readonly string[]) =>
    sql`SELECT ${sql.join(
      names.map(
        (name) =>
          sql`NULL AS ${/* kysely-allow-raw: literal usage table column names of this statement. */ sql.ref(name)}`,
      ),
    )} LIMIT 0`;
  const statement = /* kysely-allow-raw: one analytic statement; MATERIALIZED CTEs read each session's rows once for every group below. */ sql<ReportRow>`WITH${
    hasRows
      ? sql``
      : sql`
session_usage_sources AS (${noRows(["source_id", "session_id", "rollup_key", "rollup_facts", "rollup_updated_at", "facts_updated_at", "pricing_fingerprint", "checkpoint_generation", "applied_seq", "timed", "scanned_at"])}),
session_usage_quarters AS (${noRows(["source_id", "quarter_time", "messages_total", "errors", "first_offset_ms", "last_offset_ms", "missing_cost_entries", ...TOTAL_COLUMNS])}),
session_usage_models AS (${noRows(["source_id", "quarter_time", "provider", "model", "missing_cost_entries"])}),
session_usage_tools AS (${noRows(["source_id", "quarter_time", "tool", "calls"])}),`
  }
rowattr AS MATERIALIZED (
  SELECT CAST(substr(value, 1, p1 - 1) AS INTEGER) AS row_id,
    CAST(substr(r1, 1, instr(r1, ':') - 1) AS INTEGER) AS updated_at,
    nullif(substr(r2, 1, instr(r2, ':') - 1), '') AS channel,
    substr(r2, instr(r2, ':') + 1) AS creator_id
  FROM (
    SELECT value, p1, r1, substr(r1, instr(r1, ':') + 1) AS r2
    FROM (
      SELECT value, instr(value, ':') AS p1, substr(value, instr(value, ':') + 1) AS r1
      FROM ${entries(rowAttributes)}
    )
  )
),
attr AS MATERIALIZED (
  SELECT CAST(substr(value, 1, instr(value, ':') - 1) AS INTEGER) AS row_id,
    substr(value, instr(value, ':') + 1) AS session_id
  FROM ${entries(members.map((member) => `${memberRows.get(member)}:${member}`))}
),
tie AS MATERIALIZED (
  SELECT CAST(substr(value, 1, instr(value, ':') - 1) AS INTEGER) AS row_id,
    CAST(substr(value, instr(value, ':') + 1) AS INTEGER) AS tie
  FROM ${entries(ties)}
),
kmem AS MATERIALIZED (
  SELECT CAST(substr(value, 1, instr(value, ':') - 1) AS INTEGER) AS row_id,
    CAST(substr(value, instr(value, ':') + 1) AS INTEGER) AS source_id
  FROM ${entries(keptMembers)}
),
fmem AS MATERIALIZED (
  SELECT CAST(substr(value, 1, p1 - 1) AS INTEGER) AS row_id,
    CAST(substr(r1, 1, instr(r1, ':') - 1) AS INTEGER) AS mtime_ms,
    CAST(substr(r2, 1, instr(r2, ':') - 1) AS INTEGER) AS file_idx,
    substr(r2, instr(r2, ':') + 1) AS rollup_key
  FROM (
    SELECT value, p1, r1, substr(r1, instr(r1, ':') + 1) AS r2
    FROM (
      SELECT value, instr(value, ':') AS p1, substr(value, instr(value, ':') + 1) AS r1
      FROM ${entries(fileMembers)}
    )
  )
),
filt AS MATERIALIZED (
  SELECT substr(value, 1, 1) AS kind, CAST(substr(value, 2, instr(value, ':') - 2) AS INTEGER) AS row_id,
    substr(value, instr(value, ':') + 1) AS value
  FROM ${entries(filters)}
),
-- Every source of this build's counting rules counts with its stored rows, whatever its
-- refresh state: appends add to them in their transaction, and the refresh repairs a broken
-- chain from its tail. State 1: the transcript was rewritten since the rows were counted, or an
-- event appended since the source's last scan is missing from them (a failed usage write), so
-- they count and the refresh recounts them. State 2: no such rows yet, nothing to count.
pop AS MATERIALIZED (
  SELECT a.row_id, w.session_id, w.transcript_updated_at AS mtime_ms, s.source_id,
    CASE WHEN s.source_id IS NULL OR NOT ${COUNTED_RULES} THEN 2
      WHEN s.checkpoint_generation IS NOT rw.generation THEN 1
      WHEN w.transcript_updated_at > coalesce(s.scanned_at, 0) AND s.applied_seq <
        (SELECT max(e.seq) FROM transcript_events e WHERE e.session_id = w.session_id) THEN 1
      ELSE 0 END AS state,
    coalesce(s.scanned_at, 0) AS scanned_at, NULL AS file_idx
  FROM attr a CROSS JOIN session_windows w ON w.session_id = a.session_id
  LEFT JOIN session_usage_sources s ON s.rollup_key >= ${sourcePrefix} || w.session_id || ':'
    AND s.rollup_key < ${sourcePrefix} || w.session_id || ';' AND s.session_id = w.session_id
  LEFT JOIN transcript_rewrite_watermarks rw ON rw.session_id = w.session_id
  UNION ALL
  SELECT k.row_id, s.session_id, NULL, k.source_id, 0, coalesce(s.scanned_at, 0), NULL
  FROM kmem k JOIN session_usage_sources s ON s.source_id = k.source_id
  UNION ALL
  SELECT f.row_id, NULL, f.mtime_ms, s.source_id,
    CASE WHEN s.source_id IS NULL OR NOT ${COUNTED_RULES} THEN 2 ELSE 0 END,
    coalesce(s.scanned_at, 0), f.file_idx
  FROM fmem f LEFT JOIN session_usage_sources s ON s.rollup_key = f.rollup_key
),
rdays AS MATERIALIZED (
  SELECT pop.row_id, ${day} AS day, ${totals("q")},
    sum(q.messages_total) AS messages, sum(q.errors) AS errors,
    min(CASE WHEN q.quarter_time >= 0 THEN q.quarter_time + q.first_offset_ms END) AS first_at,
    max(CASE WHEN q.quarter_time >= 0 THEN q.quarter_time + q.last_offset_ms END) AS last_at
  FROM session_usage_quarters q JOIN pop ON pop.source_id = q.source_id AND pop.state < 2
  WHERE ${quarterRange}
  GROUP BY pop.row_id, day
),
-- One row per report row from one grouping: its usage by day, its members' state, and its
-- attributes. HAVING keeps rows with members and attributes.
ps AS MATERIALIZED (
  SELECT row_id, max(updated_at) AS updated_at, max(channel) AS channel, max(creator_id) AS creator_id,
    max(state) AS state, max(scanned_at) AS scanned_at, ${totals("u")},
    coalesce(sum(u.messages), 0) AS messages, coalesce(sum(u.errors), 0) AS errors,
    min(u.first_at) AS first_at, max(u.last_at) AS last_at,
    coalesce(group_concat(u.day, ',' ORDER BY u.day), '') AS active_days${
      selectedDays
        ? sql`,
    coalesce(max(u.day IN ${selectedDays}), 0) AS sel_day,
    coalesce(sum(CASE WHEN u.day IN ${selectedDays} THEN u.total_tokens END), 0) AS day_tokens,
    coalesce(sum(CASE WHEN u.day IN ${selectedDays} THEN u.total_cost END), 0) AS day_cost`
        : sql``
    }
  FROM (
    SELECT row_id, day, ${sql.join(TOTAL_COLUMNS.map((name) => ref(name)))}, messages, errors, first_at, last_at,
      NULL AS updated_at, NULL AS channel, NULL AS creator_id, NULL AS state, NULL AS scanned_at
    FROM rdays
    UNION ALL
    SELECT row_id, NULL, ${sql.join(TOTAL_COLUMNS.map(() => sql`NULL`))}, NULL, NULL, NULL, NULL,
      NULL, NULL, NULL, state, scanned_at
    FROM pop
    UNION ALL
    SELECT row_id, NULL, ${sql.join(TOTAL_COLUMNS.map(() => sql`NULL`))}, NULL, NULL, NULL, NULL,
      updated_at, channel, creator_id, NULL, NULL
    FROM rowattr
  ) u
  GROUP BY row_id
  HAVING count(state) > 0 AND count(creator_id) > 0
),
bound AS MATERIALIZED (
  SELECT ${pageMetric} AS metric, ps.updated_at, t.tie FROM ps JOIN tie t ON t.row_id = ps.row_id
  WHERE ${live} ORDER BY 1 ${pageOrder}, 2 ${pageOrder}, 3 ${pageOrder}
  LIMIT 1 OFFSET ${Math.max(0, params.page.size - 1)}
),
-- CROSS JOIN keeps the population outer: each source seeks its model rows by primary key,
-- never a scan of every stored model row.
models AS MATERIALIZED (
  SELECT DISTINCT pop.row_id, m.provider, m.model
  FROM pop CROSS JOIN session_usage_models m ON m.source_id = pop.source_id
  WHERE pop.state < 2 AND ${reported(sql`m.quarter_time`)}
),
mq AS MATERIALIZED (
  SELECT m.source_id, m.quarter_time,
    coalesce(nullif(m.provider, ''), 'unknown') || '/' || coalesce(nullif(m.model, ''), 'unknown') AS label,
    sum(m.missing_cost_entries) AS n
  FROM (SELECT DISTINCT q.source_id FROM session_usage_quarters q
    WHERE ${reported(sql`q.quarter_time`)} AND q.missing_cost_entries > 0
      AND q.source_id IN (SELECT source_id FROM pop WHERE state < 2)) p
    CROSS JOIN session_usage_models m ON m.source_id = p.source_id
  WHERE m.missing_cost_entries > 0 AND ${reported(sql`m.quarter_time`)}
  GROUP BY m.source_id, m.quarter_time, label
),
miss AS MATERIALIZED (
  SELECT pop.row_id, x.quarter_time, x.label, x.n FROM (
    SELECT source_id, quarter_time, label, n FROM mq
    UNION ALL
    SELECT q.source_id, q.quarter_time, 'unknown/unknown', q.missing_cost_entries - coalesce(a.n, 0)
    FROM session_usage_quarters q JOIN pop ON pop.source_id = q.source_id AND pop.state < 2
    LEFT JOIN (SELECT source_id, quarter_time, sum(n) AS n FROM mq GROUP BY source_id, quarter_time) a
      ON a.source_id = q.source_id AND a.quarter_time = q.quarter_time
    WHERE ${reported(sql`q.quarter_time`)} AND q.missing_cost_entries > 0
      AND q.missing_cost_entries > coalesce(a.n, 0)
  ) x JOIN pop ON pop.source_id = x.source_id
),
-- Range tool rows are read once: per source for the filter's session counts, per tool for
-- the series. Its sources are exactly the summed ones, the selection the sums read below.
tq AS MATERIALIZED (
  SELECT t.source_id, t.tool, min(t.quarter_time) AS quarter_time, sum(t.calls) AS calls
  FROM (${
    restricted
      ? sql`SELECT DISTINCT source_id FROM pop WHERE state < 2 AND source_id IS NOT NULL`
      : sql`SELECT r.source_id FROM (SELECT DISTINCT q.source_id FROM session_usage_quarters q WHERE ${quarterRange}) r
    JOIN session_usage_sources s ON s.source_id = r.source_id
    WHERE ${COUNTED_RULES}
      AND coalesce(s.session_id IN (SELECT w.session_id FROM session_windows w WHERE ${internal}), 0) = 0
      AND s.rollup_key NOT IN ${sqliteStringSet(coveredFiles)}`
  }) r CROSS JOIN session_usage_tools t ON t.source_id = r.source_id
  WHERE ${reported(sql`t.quarter_time`)}
  GROUP BY t.source_id, t.tool
)
SELECT ${columns({
    kind: "summary",
    // Refresh state covers every counted source: session rows, kept sources and ownerless
    // files, so a file the refresh has not summarized yet keeps the report pending.
    num: sql`(SELECT count(*) FROM pop)`,
    rest: sql`count(*) AS sessions, sum(ps.state < 2) AS cached, sum(${counted}) AS counted,
      (SELECT coalesce(sum(state = 2), 0) FROM ps) AS pending,
      max(CASE WHEN ps.state < 2 THEN ps.scanned_at END) AS latest,
      ${summaryRest}`,
    totals: totals("ps"),
  })} FROM ps WHERE ${live}${attributionGroups}${matchedGroups}
UNION ALL SELECT ${columns({ kind: "provider", k1: sql`value` })} FROM (
    SELECT row_id, value FROM filt WHERE kind = 'p'
    UNION SELECT row_id, provider FROM models WHERE provider != '' AND row_id < ${keptStart}
  ) GROUP BY value
UNION ALL SELECT ${columns({ kind: "model", k1: sql`value` })} FROM (
    SELECT row_id, value FROM filt WHERE kind = 'm'
    UNION SELECT row_id, model FROM models WHERE model != '' AND row_id < ${keptStart}
  ) GROUP BY value
UNION ALL SELECT ${columns({
    kind: "tool",
    k1: sql`tq.tool`,
    rest: sql`count(DISTINCT CASE WHEN pop.row_id < ${keptStart} THEN pop.row_id END) AS sessions, 0 AS cached, 0 AS counted, 0 AS pending, min(tq.quarter_time) AS latest, sum(tq.calls) AS messages, 0 AS errors, NULL AS longest, 0 AS duration, 0 AS duration_count`,
  })} FROM tq LEFT JOIN pop ON pop.source_id = tq.source_id AND pop.state < 2 GROUP BY tq.tool
UNION ALL SELECT ${columns({
    kind: "page",
    k1: sql`pop.session_id`,
    k2: sql`pop.row_id`,
    k3: sql`pop.file_idx`,
    num: sql`pop.mtime_ms`,
    rest: sql`count(*) AS sessions, 0 AS cached, 0 AS counted, 0 AS pending, max(pg.updated_at) AS latest, 0 AS messages, 0 AS errors, max(pg.metric) AS longest, 0 AS duration, 0 AS duration_count`,
  })} FROM pop JOIN (
    ${pageRows}
  ) pg ON pg.row_id = pop.row_id GROUP BY pop.session_id, pop.file_idx
UNION ALL SELECT ${columns({ kind: "refresh", k1: sql`pop.session_id`, k3: sql`pop.file_idx` })}
  FROM pop WHERE pop.state > 0 GROUP BY pop.session_id, pop.file_idx${
    restricted
      ? sql`
UNION ALL SELECT ${columns({ kind: "source", num: sql`pop.source_id` })}
  FROM pop WHERE pop.state < 2 GROUP BY pop.source_id`
      : sql``
  }`;
  const rows = run(statement);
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
    of(kind).flatMap((row) =>
      row.sessions > 0 ? [{ value: row.k1!, sessions: row.sessions }] : [],
    );
  const toolsOf = (kind: string) =>
    of(kind).map((row) => ({
      quarter_time: row.latest!,
      tool: row.k1!,
      calls: row.messages!,
    }));
  const tools = toolsOf("tool");
  const groupsOf = (prefix: string) => ({
    channels: of(`${prefix}channel`).map((row) => ({
      channel: channelNames[Number(row.k1)]!,
      sessions: row.sessions,
      latest: row.latest ?? 0,
      totals: (row.cached ?? 0) > 0 ? totalsOf(row) : null,
      missing: missingOf(`${prefix}channel`, row),
    })),
    creators: of(`${prefix}creator`)
      .toSorted((left, right) => (right.latest ?? 0) - (left.latest ?? 0))
      .map((row) =>
        Object.assign({}, creatorOf(row), {
          counted: row.counted ?? 0,
          latest: row.latest ?? 0,
          totals: (row.cached ?? 0) > 0 ? totalsOf(row) : null,
          missing: missingOf(`${prefix}creator`, row),
        }),
      ),
    creatorDays: of(`${prefix}creator-day`).map((row) =>
      Object.assign({}, creatorOf(row), {
        day: Number(row.num),
        totals: totalsOf(row),
        missing: missingOf(`${prefix}creator-day`, row),
      }),
    ),
    creatorActivity: of(`${prefix}creator-activity`).map((row) =>
      Object.assign({}, creatorOf(row), {
        days: String(row.num ?? ""),
        sessions: row.sessions,
      }),
    ),
  });
  const selSummary = rows.find((row) => row.kind === "sel-summary");
  const selDays = rows.find((row) => row.kind === "sel-days");
  const report: UsageOverviewSqlReport = {
    population: summary?.sessions ?? 0,
    instances: Number(summary?.num ?? 0),
    pending: summary?.pending ?? 0,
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
    ...groupsOf(""),
    creatorOptions,
    ...(summedMatch
      ? {
          matched: {
            population: selSummary?.sessions ?? 0,
            counted: selSummary?.counted ?? 0,
            longestDurationMs: Math.max(0, selSummary?.longest ?? 0),
            durationMs: selSummary?.duration ?? 0,
            durationCount: selSummary?.duration_count ?? 0,
            tableTotals: {
              tokens: selDays?.total_tokens ?? 0,
              cost: selDays?.total_cost ?? 0,
              errors: selSummary?.errors ?? 0,
            },
            ...groupsOf("sel-"),
          },
        }
      : {}),
    filters: { provider: filter("provider"), model: filter("model"), tool: filter("tool") },
    page: of("page").map((row) => {
      const file = row.k3 === null ? undefined : files[Number(row.k3)]!;
      const rowId = Number(row.k2);
      const unowned = ownerless.get(rowId);
      return {
        sessionId: file ? file.sessionId! : row.k1!,
        sessionKey: rowKeys[rowId]!,
        mtimeMs: Number(row.num),
        sessionFile: file?.sessionFile ?? (unowned && params.sessionFileOf(unowned.sessionId)),
        historyOwnerKey: unowned?.historyOwnerKey,
        metric: row.longest ?? 0,
        updatedAt: row.latest ?? 0,
      };
    }),
    pageHistoryElsewhere: [],
    refresh: of("refresh").flatMap((row) => (row.k3 === null ? [row.k1!] : [])),
    refreshFiles: of("refresh").flatMap((row) =>
      row.k3 === null ? [] : [files[Number(row.k3)]!.sessionFile],
    ),
  };
  if (params.grouping === "family") {
    for (const sessionKey of new Set(report.page.map((row) => row.sessionKey))) {
      for (const sessionId of store[sessionKey]?.usageFamilySessionIds ?? []) {
        if (owners.get(usageSessionIdentity(params.agentId, sessionId))?.key !== sessionKey) {
          report.pageHistoryElsewhere.push({ sessionKey, sessionId });
        }
      }
    }
  }
  const selection =
    summedMatch && hasRows
      ? {
          selection: {
            sources: { include: of("sel-source").map((row) => Number(row.num)) },
            tools: toolsOf("sel-tool"),
          },
        }
      : {};
  if (!hasRows) {
    return { report, tools };
  }
  if (restricted) {
    // A restricted overview sums exactly the sources of the rows it keeps.
    return {
      report,
      tools,
      sources: { include: of("source").map((row) => Number(row.num)) },
      ...selection,
    };
  }
  // The sums cover every stored source but internal effect sessions and archives whose
  // session's SQLite rows count instead. Sources of deleted sessions keep their rows (and count).
  const excluded = run<{ source_id: number }>(
    sql`SELECT s.source_id FROM (SELECT DISTINCT q.source_id FROM session_usage_quarters q
        WHERE ${quarterRange}) r
      JOIN session_usage_sources s ON s.source_id = r.source_id
      WHERE NOT ${COUNTED_RULES}
        OR s.session_id IN (SELECT w.session_id FROM session_windows w WHERE ${internal})
        OR s.rollup_key IN ${sqliteStringSet(coveredFiles)}`,
  ).map((row) => row.source_id);
  return { report, tools, sources: { exclude: excluded }, ...selection };
}

/** `isInternalSessionEffectsKey` over `w.session_key`: the segment right after `agent:<id>:`. */
export function internalKey() {
  return sql`(w.session_key LIKE 'agent:%' AND substr(w.session_key, 7 + instr(substr(w.session_key, 7), ':'), ${INTERNAL_SESSION_EFFECTS_SEGMENT.length + 1}) = ${`${INTERNAL_SESSION_EFFECTS_SEGMENT}:`})`;
}

function runStatement<T>(db: EngineConnection, query: RawBuilder<T>): T[] {
  return executeSqliteQuerySync(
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
}

/**
 * Whether source `s` follows this build's counting rules: its facts carry a read version, or
 * the append write-through created it (`applied_seq` without facts yet). Rows of other rules
 * are rebuilt by the refresh, never summed.
 */
const COUNTED_RULES = sql`((s.rollup_facts IS NULL AND s.applied_seq IS NOT NULL)
  OR coalesce(substr(s.rollup_facts, 1, ${USAGE_COST_ROLLUP_FACTS_PREFIXES[0].length}) IN (${sql.join(USAGE_COST_ROLLUP_FACTS_PREFIXES)}), 0))`;

/**
 * Sources of deleted sessions with usage in the range, with their stored creator and privacy:
 * a session of this database whose window is gone keeps its usage rows, and they count.
 */
export function readKeptUsageSourcesInDatabase(
  db: EngineConnection,
  range: { startMs: number; endMs: number },
  isCacheStore: (marker: SqliteSessionFileMarker) => boolean,
): Array<
  KeptFacts & {
    source_id: number;
    session_id: string;
    rollup_key: string;
    rollup_updated_at: number;
  }
> {
  if (
    !hasSessionUsageTables(db) ||
    !tableHasColumn(db, "session_usage_sources", "applied_seq") ||
    !tableHasColumn(db, "session_windows", "session_id")
  ) {
    return [];
  }
  return runStatement(
    db,
    /* kysely-allow-raw: sources with rows in the range, read from the quarter time index. */ sql<
      KeptFacts & {
        source_id: number;
        session_id: string;
        rollup_key: string;
        rollup_updated_at: number;
      }
    >`SELECT s.source_id, s.session_id, s.rollup_key, s.rollup_updated_at,
        s.created_actor_type, s.created_actor_id, s.private
      FROM (SELECT DISTINCT q.source_id FROM session_usage_quarters q
        WHERE q.quarter_time > ${range.startMs - QUARTER_MS} AND q.quarter_time <= ${range.endMs}) r
      JOIN session_usage_sources s ON s.source_id = r.source_id
      WHERE s.session_id IS NOT NULL AND s.rollup_key LIKE 'sqlite:%' AND ${COUNTED_RULES}
        AND NOT EXISTS (SELECT 1 FROM session_windows w WHERE w.session_id = s.session_id)`,
  ).filter((source) => {
    const marker = parseSqliteSessionFileMarker(source.rollup_key);
    return marker !== undefined && isCacheStore(marker);
  });
}

/** Table order of the overview page: the row metric, then `updated_at`, in one direction. */
export type UsageOverviewSqlPageOrder = {
  /** Rows through the page end (`offset + limit`). */
  size: number;
  sort: "recent" | "tokens" | "cost" | "messages" | "errors";
  ascending: boolean;
  /** Session keys the request selects; their rows return wherever they sort. */
  selected: string[];
  /**
   * Report dates the request selects: the page then holds every row active on one of them
   * (or, without activity in range, updated on one), as `selectUsageOverviewSessions` matches.
   */
  days?: string[];
};

/**
 * A transcript of a page row: the row's owner key and the transcript's last mutation, with
 * the file a retained or ownerless transcript is read from, and the row's table order keys.
 */
type UsageOverviewSqlPageRow = {
  sessionId: string;
  sessionKey: string;
  mtimeMs: number;
  sessionFile?: string;
  historyOwnerKey?: string;
  /** The row's value of the page sort metric, and its `updatedAt`. */
  metric: number;
  updatedAt: number;
};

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

/**
 * Start of the report day holding the store's first timed quarter, or the range end's day
 * without any. Days before it carry no usage, so All time needs no epoch-long day table.
 */
function firstUsageDayStart(
  db: EngineConnection,
  calendar: UsageCalendar,
  range: { startMs: number; endMs: number },
): number {
  const first = hasSessionUsageTables(db)
    ? runStatement(
        db,
        /* kysely-allow-raw: the first timed quarter, read from the quarter time index. */ sql<{
          first: number | null;
        }>`SELECT min(quarter_time) AS first FROM session_usage_quarters WHERE quarter_time >= ${range.startMs}`,
      )[0]?.first
    : undefined;
  const quarter = first ?? Math.floor(range.endMs / QUARTER_MS) * QUARTER_MS;
  const local = calendar.at(quarter);
  return Math.max(range.startMs, quarter - (local.hour * 60 + local.minute) * 60_000);
}

/** The unfiltered overview of one agent database, summed in SQL. */
export type UsageOverviewSqlOperation = {
  kind: "overview-sql";
  startMs: number;
  endMs: number;
  dayBucket: UsageDailyBucket;
  /** One row per current session, or per session family with its recorded history. */
  grouping: "instance" | "family";
  page: UsageOverviewSqlPageOrder;
  /** The operator's view when a session boundary limits it. */
  viewer?: UsageOverviewSqlViewer;
  /** Stored creator keys (`usageCreatorKey`) whose sessions the overview keeps. */
  creatorKeys?: string[];
  /** All time: untimestamped usage counts too, on no report day. */
  includeUntimestamped?: boolean;
};

export type UsageOverviewSqlResult =
  | { kind: "overview-sql"; refusal: UsageOverviewSqlRefusal }
  | {
      kind: "overview-sql";
      report: UsageOverviewSqlReport;
      /** One packed row with the usage of every summed session; absent without any. */
      aggregate?: UsageOverviewBatch;
      /** The same over the rows a date selection matches. */
      matchedAggregate?: UsageOverviewBatch;
      /** Report day dates by day index. */
      dates: string[];
      /** Transcripts of sessions without usage rows, for the usage refresh. */
      staleSessionFiles: string[];
    };

/**
 * The unfiltered overview of the worker's agent database in one read snapshot: the SQL
 * report, the usage of every summed source folded into one packed row, and the newest
 * sessions for the table page. Refuses whatever needs per-session rows.
 */
export async function readUsageOverviewSqlInWorker(params: {
  operation: UsageOverviewSqlOperation;
  agentId: string;
  /** Retained transcript files beside the database since `startMs`, from usage discovery. */
  listFiles: () => Promise<UsageOverviewSqlFile[]>;
  /** The transcript marker of a session in this database. */
  sessionFileOf: (sessionId: string) => string;
  readCache: <T>(read: (db: EngineConnection) => T, empty: () => T) => Promise<T>;
  /** Whether a session marker's store is the cache database, so its window lives there. */
  isCacheStore: (marker: SqliteSessionFileMarker) => boolean;
}): Promise<UsageOverviewSqlResult> {
  const { operation } = params;
  const calendar = createUsageCalendar(operation.dayBucket);
  const usageFrom = operation.includeUntimestamped
    ? UNTIMESTAMPED_USAGE_QUARTER
    : operation.startMs;
  const files = await params.listFiles();
  const read = await params.readCache(
    (db) => {
      if (isPostgresSqlConnection(db)) {
        return "unsupported-engine" as const;
      }
      // All time reports days from the store's first quarter, not from the epoch.
      const dayStart = operation.includeUntimestamped
        ? firstUsageDayStart(db, calendar, operation)
        : operation.startMs;
      const range = createUsageQuarterRange({
        startMs: dayStart,
        endMs: operation.endMs,
        calendar,
      });
      const dayStarts = wholeQuarterDayStarts(range, dayStart, operation.endMs);
      if (!dayStarts) {
        return "split-quarters" as const;
      }
      const dates = dayStarts.map((start) => calendar.at(start).date);
      const selectedDays = operation.page.days?.flatMap((date) => {
        const day = dates.indexOf(date);
        return day < 0 ? [] : [day];
      });
      const overview = readUsageOverviewSqlInDatabase(db, {
        agentId: params.agentId,
        startMs: operation.startMs,
        endMs: operation.endMs,
        dayStarts,
        ...(selectedDays ? { selectedDays } : {}),
        grouping: operation.grouping,
        page: operation.page,
        files,
        ...(operation.viewer ? { viewer: operation.viewer } : {}),
        ...(operation.creatorKeys ? { creatorKeys: operation.creatorKeys } : {}),
        ...(operation.includeUntimestamped ? { includeUntimestamped: true } : {}),
        isCacheStore: params.isCacheStore,
        sessionFileOf: params.sessionFileOf,
      });
      if (typeof overview === "string") {
        return overview;
      }
      const grouped =
        overview.sources &&
        readSessionUsageGroupedRowsInDatabase(db, {
          sources: overview.sources,
          startMs: usageFrom,
          endMs: operation.endMs,
        });
      const matched =
        overview.selection &&
        readSessionUsageGroupedRowsInDatabase(db, {
          sources: overview.selection.sources,
          startMs: usageFrom,
          endMs: operation.endMs,
        });
      return {
        range,
        dates,
        report: overview.report,
        grouped: grouped && { ...grouped, tools: overview.tools },
        matched: matched && { ...matched, tools: overview.selection!.tools },
      };
    },
    () => "busy" as const,
  );
  if (typeof read === "string") {
    return { kind: "overview-sql", refusal: read };
  }
  const { range } = read;
  // Every summed source's rows folded into one packed usage row.
  const foldAll = (grouped: SessionUsageGroupedRows | undefined) => {
    if (!grouped || grouped.quarters.length === 0) {
      return undefined;
    }
    const fold = createUsageOverviewFold(range);
    fold.addInstance({ computedAt: read.report.refreshedAt });
    const untimestamped = grouped.quarters.find(
      (row) => row.quarter_time === UNTIMESTAMPED_USAGE_QUARTER,
    );
    fold.addSourceRows({
      // Whole-quarter ranges give every timed quarter in range a report slot.
      quarters: grouped.quarters.flatMap((row) =>
        row === untimestamped ? [] : [{ row, slot: range.slotAt(row.quarter_time)! }],
      ),
      ...(untimestamped ? { untimestamped } : {}),
      models: grouped.models,
      tools: grouped.tools,
    });
    const builder = createUsageOverviewBatchBuilder();
    fold.finishInto(builder);
    return builder.finish();
  };
  const aggregate = foldAll(read.grouped);
  const matchedAggregate = foldAll(read.matched);
  return {
    kind: "overview-sql",
    report: read.report,
    ...(aggregate ? { aggregate } : {}),
    ...(matchedAggregate ? { matchedAggregate } : {}),
    dates: read.dates,
    staleSessionFiles: [
      ...read.report.refresh.map(params.sessionFileOf),
      ...read.report.refreshFiles,
    ],
  };
}
