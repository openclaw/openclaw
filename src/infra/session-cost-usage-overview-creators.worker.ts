import { sql, type RawBuilder, type SqlBool } from "kysely";
import type { SqliteSessionFileMarker } from "../config/sessions/legacy-sqlite-marker.js";
import { admitCanonicalSessionEntry } from "../config/sessions/session-entry-json.js";
import { getTranscriptKysely } from "../config/sessions/transcript-v2-reads.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { usageCreatorKey } from "../sessions/usage-session-owners.js";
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
import { executeSqliteQuerySync, iterateSqliteQuerySync, sqliteStringSet } from "./kysely-sync.js";
import { UNTIMESTAMPED_USAGE_QUARTER, type UsageTotalsColumns } from "./session-cost-usage-rows.js";
import type { UsageCostTranscriptFile } from "./session-cost-usage.types.js";
import type { EngineConnection } from "./sql-connection.js";

export type UsageOverviewSqlCreator = {
  actor: string | null;
  channel: string | null;
  accountId: string | null;
};

export type UsageOverviewSqlFile = {
  rollupKey: string;
  sessionFile: string;
  sessionId?: string;
  mtimeMs: number;
  observed?: UsageCostTranscriptFile;
};

export type UsageOverviewSqlViewer = {
  creatorIds: string[];
  sessionCap: "write" | "suggest" | "view" | "invited" | "none";
};

export type UsageOverviewSqlPageRow = {
  sessionId: string;
  sessionKey: string;
  mtimeMs: number;
  sessionFile: string;
  historyOwnerKey?: string;
  metric: number;
  updatedAt: number;
};

export type UsageOverviewSqlReport = {
  creatorScoped?: boolean;
  creatorModelTokens?: Array<UsageOverviewSqlCreator & { tokens: number; provider?: string }>;
  population: number;
  instances: number;
  pending: number;
  refreshedAt: number;
  counted: number;
  longestDurationMs: number;
  durationMs: number;
  durationCount: number;
  tableTotals: { tokens: number; cost: number; errors: number };
  channels: Array<{
    channel: string;
    sessions: number;
    latest: number;
    totals: UsageTotalsColumns | null;
    missing?: Record<string, number>;
  }>;
  creators: Array<
    UsageOverviewSqlCreator & {
      counted: number;
      latest: number;
      totals: UsageTotalsColumns | null;
      missing?: Record<string, number>;
    }
  >;
  creatorOptions: Array<UsageOverviewSqlCreator & { sessions: number; latest: number }>;
  creatorDays: Array<
    UsageOverviewSqlCreator & {
      day: number;
      totals: UsageTotalsColumns;
      missing?: Record<string, number>;
    }
  >;
  creatorActivity: Array<UsageOverviewSqlCreator & { days: string; sessions: number }>;
  filters: Record<"provider" | "model" | "tool", Array<{ value: string; sessions: number }>>;
  page: UsageOverviewSqlPageRow[];
  matched?: UsageOverviewSqlMatched;
  entries: Record<string, { entry: SessionEntry; sessionFile: string; hasContext: boolean }>;
  families?: Record<string, string[]>;
  rangeKeys: string[];
  refresh: string[];
  refreshFiles: string[];
};

export type UsageOverviewSqlMatched = Pick<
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

export type UsageOverviewSqlRefusal =
  | "unsupported-engine"
  | "no-fact-columns"
  | "foreign-keys"
  | "split-quarters"
  | "busy"
  | "private-sessions";

export type UsageOverviewSqlIncremental = {
  epoch: string;
  fromRevision?: number;
  toRevision: number;
  dirtySessionIds?: string[];
  dirtySessionKeys?: string[];
};

type OverviewDatabase = UsageTablesDatabase &
  Pick<DB, "session_windows" | "session_nodes" | "session_entry_snapshots">;

type KeptFacts = {
  created_actor_type: string | null;
  created_actor_id: string | null;
  private: number | null;
};

type OverviewEntry = Pick<SessionEntry, (typeof SESSION_NODE_USAGE_FACT_FIELDS)[number]>;

type OverviewEntries = {
  keys: () => IterableIterator<string>;
  has: (key: string) => boolean;
  get: (key: string) => OverviewEntry;
  sessionId: (key: string) => string;
};

type CreatorsWorkerHelpers = {
  countedRules: RawBuilder<unknown>;
  internalKey: () => RawBuilder<unknown>;
  runStatement: <T>(db: EngineConnection, query: RawBuilder<T>) => T[];
  iterateStatement: <T>(db: EngineConnection, query: RawBuilder<T>) => Iterable<T>;
  readOverviewEntries: (
    db: EngineConnection,
    ids: ReadonlySet<string>,
  ) => { entries: OverviewEntries; history: Set<string> };
  readVisibleOverviewKeys: (
    db: EngineConnection,
    stored: OverviewEntries,
    viewer: UsageOverviewSqlViewer,
  ) => Set<string>;
  overviewOwnerKeys: (
    stored: OverviewEntries,
    history: ReadonlySet<string>,
    visible?: ReadonlySet<string>,
  ) => { current: Map<string, string>; historical: Map<string, string> };
  readKeptUsageSourcesInDatabase: (
    db: EngineConnection,
    range: { startMs: number; endMs: number },
    isCacheStore: (marker: SqliteSessionFileMarker) => boolean | undefined,
  ) => {
    kept: Array<
      KeptFacts & {
        source_id: number;
        session_id: string;
        rollup_key: string;
        rollup_updated_at: number;
        scanned_at: number;
      }
    >;
    foreignKeys: string[];
  };
  readUsageFileChanges: (
    db: EngineConnection,
    visible: readonly NonNullable<UsageOverviewSqlFile["observed"]>[],
    covered: readonly UsageOverviewSqlFile[],
    older: readonly UsageOverviewSqlFile[],
    startMs: number,
  ) => {
    changedFiles: string[];
    excludedFiles: string[];
    retained: Map<string, string>;
    olderRefresh: Set<string>;
    candidates: Set<string>;
  };
};

type QuarterRow = {
  source_id: number;
  quarter_time: number;
  messages_total?: number;
} & UsageTotalsColumns;

type MissingModelRow = {
  source_id: number;
  quarter_time: number;
  label: string;
  n: number;
};

type WindowSourceRow = {
  session_id: string;
  mtime_ms: number;
  source_id: number | null;
  scanned_at: number;
  state: number;
};

type MissingQuarterRef = {
  sourceId: number;
  quarterTime: number;
  creatorId: number;
  day: number | null;
  missingCostEntries: number;
};

type LiveDayTotals = {
  day: number;
  totals: UsageTotalsColumns;
};

type LiveMissingEntry = {
  day: number | null;
  label: string;
  count: number;
};

type LiveWindowSession = {
  sessionId: string;
  ownerKey: string | null;
  creatorId: number;
  updatedAt: number;
  mtimeMs: number;
  state: number;
  scannedAt: number;
  instanceCount: number;
  counted: boolean;
  activeDays: string;
  totals: UsageTotalsColumns | null;
  days: LiveDayTotals[];
  missing: LiveMissingEntry[];
};

type FrozenCreatorBucket = {
  sessions: number;
  cached: number;
  counted: number;
  instances: number;
  latest: number;
  totals: UsageTotalsColumns;
  missing: Map<string, number>;
  days: Map<number, { totals: UsageTotalsColumns; missing: Map<string, number> }>;
  activity: Map<string, number>;
};

type CreatorsBaseline = {
  epoch: string;
  revision: number;
  maxWindowMtimeMs: number;
  maxNodeUpdatedAt: number;
  dayStarts: readonly number[];
  dayStep: number;
  evenDays: boolean;
  creators: UsageOverviewSqlCreator[];
  creatorIds: Map<string, number>;
  creatorKeyStrings: string[];
  keptByCreator: Map<number, FrozenCreatorBucket>;
  keptSourceIds: Set<number>;
  keptSessionIds: Set<string>;
  keptMaxScannedAt: number;
  windows: Map<string, LiveWindowSession>;
  ownerKeyToSessionId: Map<string, string>;
  nonFreshSessionIds: Set<string>;
  rangeKeys: Set<string>;
  aliasedSessionIds: Set<string>;
  historySessionIds: Set<string>;
  retainedDayBuckets: number;
  retainedMissingEntries: number;
};

const MAX_BASELINES_PER_DB = 4;
const MAX_INCREMENTAL_DIRTY_SESSIONS = 256;
const MAX_BASELINE_LIVE_SESSIONS = 20_000;
const MAX_BASELINE_DAY_BUCKETS = 200_000;
const MAX_BASELINE_MISSING_ENTRIES = 50_000;
const baselinesByDb = new WeakMap<EngineConnection, Map<string, CreatorsBaseline>>();

function emptyTotals(): UsageTotalsColumns {
  return {
    input: 0,
    output: 0,
    cache_read: 0,
    cache_write: 0,
    total_tokens: 0,
    total_cost: 0,
    input_cost: 0,
    output_cost: 0,
    cache_read_cost: 0,
    cache_write_cost: 0,
    missing_cost_entries: 0,
    cache_unmeasured_input: 0,
  };
}

function addTotalsInto(target: UsageTotalsColumns, source: UsageTotalsColumns): void {
  target.input += source.input;
  target.output += source.output;
  target.cache_read += source.cache_read;
  target.cache_write += source.cache_write;
  target.total_tokens += source.total_tokens;
  target.total_cost += source.total_cost;
  target.input_cost += source.input_cost;
  target.output_cost += source.output_cost;
  target.cache_read_cost += source.cache_read_cost;
  target.cache_write_cost += source.cache_write_cost;
  target.missing_cost_entries += source.missing_cost_entries;
  target.cache_unmeasured_input += source.cache_unmeasured_input;
}

function cloneTotals(source: UsageTotalsColumns): UsageTotalsColumns {
  return { ...source };
}

function keptActor(facts: KeptFacts): SessionEntry["createdActor"] {
  const type = facts.created_actor_type;
  const id = facts.created_actor_id ?? undefined;
  return type === "human" && id
    ? { type, source: "profile", id }
    : type === "agent" || type === "system"
      ? { type, ...(id ? { id } : {}) }
      : undefined;
}

function resolveDayIndex(
  quarterTime: number,
  dayStarts: readonly number[],
  dayStep: number,
  evenDays: boolean,
): number | null {
  if (quarterTime < 0) {
    return null;
  }
  const count = dayStarts.length;
  if (count <= 1) {
    return 0;
  }
  if (evenDays) {
    const index = Math.trunc((quarterTime - dayStarts[0]!) / dayStep);
    return index < 0 ? 0 : index >= count ? count - 1 : index;
  }
  let low = 0;
  let high = count - 1;
  while (low < high) {
    const mid = (low + high + 1) >>> 1;
    if (quarterTime < dayStarts[mid]!) {
      high = mid - 1;
    } else {
      low = mid;
    }
  }
  return low;
}

function decodeBitsetDays(
  bits: Uint32Array,
  offset: number,
  wordsPerRow: number,
  cache: Map<string, string>,
): string {
  let nonZero = false;
  for (let word = 0; word < wordsPerRow; word += 1) {
    if (bits[offset + word]! !== 0) {
      nonZero = true;
      break;
    }
  }
  if (!nonZero) {
    return "";
  }
  let key = String(bits[offset]!);
  for (let word = 1; word < wordsPerRow; word += 1) {
    key += `,${bits[offset + word]!}`;
  }
  const cached = cache.get(key);
  if (cached !== undefined) {
    return cached;
  }
  const days: number[] = [];
  for (let word = 0; word < wordsPerRow; word += 1) {
    let value = bits[offset + word]!;
    const base = word << 5;
    while (value !== 0) {
      const bit = 31 - Math.clz32(value & -value);
      days.push(base + bit);
      value &= value - 1;
    }
  }
  const result = days.join(",");
  if (cache.size < 4096) {
    cache.set(key, result);
  }
  return result;
}

function baselineCacheKey(params: {
  agentId: string;
  startMs: number;
  endMs: number;
  dayStarts: readonly number[];
  grouping: "instance" | "family";
  includeUntimestamped?: boolean;
  viewer?: UsageOverviewSqlViewer;
}): string {
  return JSON.stringify([
    params.agentId,
    params.startMs,
    params.endMs,
    params.dayStarts,
    params.grouping,
    params.includeUntimestamped === true,
    params.viewer ? [params.viewer.sessionCap, [...params.viewer.creatorIds].toSorted()] : null,
  ]);
}

function readMissingModelsForQuarters(
  db: EngineConnection,
  helpers: CreatorsWorkerHelpers,
  quarters: readonly MissingQuarterRef[],
  usageFrom: number,
  endMs: number,
): Map<string, Array<{ label: string; count: number }>> {
  const bySourceQuarter = new Map<string, Array<{ label: string; count: number }>>();
  if (quarters.length === 0) {
    return bySourceQuarter;
  }
  const sourceIds = [...new Set(quarters.map((item) => item.sourceId))];
  const modelQuery = /* kysely-allow-raw: targeted missing-cost model lookup for quarters with missing_cost_entries > 0. */ sql<MissingModelRow>`
    SELECT m.source_id, m.quarter_time,
      coalesce(nullif(m.provider, ''), 'unknown') || '/' || coalesce(nullif(m.model, ''), 'unknown') AS label,
      sum(m.missing_cost_entries) AS n
    FROM session_usage_models m
    WHERE m.source_id IN ${sqliteStringSet(sourceIds.map(String))}
      AND m.quarter_time BETWEEN ${usageFrom} AND ${endMs}
      AND m.missing_cost_entries > 0
    GROUP BY m.source_id, m.quarter_time, label`;
  for (const row of helpers.iterateStatement(db, modelQuery)) {
    const key = `${row.source_id}:${row.quarter_time}`;
    const list = bySourceQuarter.get(key) ?? [];
    list.push({ label: row.label, count: row.n });
    bySourceQuarter.set(key, list);
  }
  return bySourceQuarter;
}

function addMissingCounts(target: Map<string, number>, label: string, count: number): void {
  target.set(label, (target.get(label) ?? 0) + count);
}

function toMissingRecord(map: Map<string, number>): Record<string, number> | undefined {
  if (map.size === 0) {
    return undefined;
  }
  return Object.fromEntries(map);
}

function ensureCreatorBucket(
  map: Map<number, FrozenCreatorBucket>,
  creatorId: number,
): FrozenCreatorBucket {
  let bucket = map.get(creatorId);
  if (!bucket) {
    bucket = {
      sessions: 0,
      cached: 0,
      counted: 0,
      instances: 0,
      latest: 0,
      totals: emptyTotals(),
      missing: new Map(),
      days: new Map(),
      activity: new Map(),
    };
    map.set(creatorId, bucket);
  }
  return bucket;
}

function addQuarterMissingToTarget(
  quarter: MissingQuarterRef,
  modelsBySourceQuarter: Map<string, Array<{ label: string; count: number }>>,
  onMissing: (day: number | null, label: string, count: number) => void,
): void {
  const key = `${quarter.sourceId}:${quarter.quarterTime}`;
  const models = modelsBySourceQuarter.get(key);
  let accounted = 0;
  if (models) {
    for (const model of models) {
      accounted += model.count;
      onMissing(quarter.day, model.label, model.count);
    }
  }
  if (quarter.missingCostEntries > accounted) {
    onMissing(quarter.day, "unknown/unknown", quarter.missingCostEntries - accounted);
  }
}

function projectBaselineReport(
  baseline: CreatorsBaseline,
  creatorKeys: readonly string[] | undefined,
): UsageOverviewSqlReport {
  const keptKeys = creatorKeys ? new Set(creatorKeys) : undefined;
  const scoped = baseline.nonFreshSessionIds.size > 0;
  const creatorIncluded = (creatorId: number) =>
    !keptKeys || keptKeys.has(baseline.creatorKeyStrings[creatorId]!);
  const summaryIncluded = (creatorId: number) => !scoped || !keptKeys || creatorIncluded(creatorId);

  const buckets = new Map<number, FrozenCreatorBucket>();
  let population = 0;
  let instances = 0;
  let pending = 0;
  let counted = 0;
  let refreshedAt = 0;
  const refresh: string[] = [];

  for (const [creatorId, frozen] of baseline.keptByCreator) {
    const bucket = ensureCreatorBucket(buckets, creatorId);
    bucket.sessions += frozen.sessions;
    bucket.cached += frozen.cached;
    bucket.counted += frozen.counted;
    bucket.instances += frozen.instances;
    bucket.latest = Math.max(bucket.latest, frozen.latest);
    addTotalsInto(bucket.totals, frozen.totals);
    for (const [label, count] of frozen.missing) {
      addMissingCounts(bucket.missing, label, count);
    }
    for (const [day, dayData] of frozen.days) {
      let dest = bucket.days.get(day);
      if (!dest) {
        dest = { totals: cloneTotals(dayData.totals), missing: new Map(dayData.missing) };
        bucket.days.set(day, dest);
      } else {
        addTotalsInto(dest.totals, dayData.totals);
        for (const [label, count] of dayData.missing) {
          addMissingCounts(dest.missing, label, count);
        }
      }
    }
    for (const [activeDays, count] of frozen.activity) {
      bucket.activity.set(activeDays, (bucket.activity.get(activeDays) ?? 0) + count);
    }
    if (summaryIncluded(creatorId)) {
      instances += frozen.instances;
    }
  }
  if (baseline.keptMaxScannedAt > 0) {
    void baseline.keptMaxScannedAt;
  }

  for (const row of baseline.windows.values()) {
    const bucket = ensureCreatorBucket(buckets, row.creatorId);
    bucket.sessions += 1;
    if (row.state < 2) {
      bucket.cached += 1;
    }
    if (row.counted) {
      bucket.counted += 1;
      bucket.activity.set(row.activeDays, (bucket.activity.get(row.activeDays) ?? 0) + 1);
    }
    bucket.latest = Math.max(bucket.latest, row.updatedAt);
    if (row.totals) {
      addTotalsInto(bucket.totals, row.totals);
    }
    for (const dayEntry of row.days) {
      let dest = bucket.days.get(dayEntry.day);
      if (!dest) {
        dest = { totals: cloneTotals(dayEntry.totals), missing: new Map() };
        bucket.days.set(dayEntry.day, dest);
      } else {
        addTotalsInto(dest.totals, dayEntry.totals);
      }
    }
    for (const miss of row.missing) {
      addMissingCounts(bucket.missing, miss.label, miss.count);
      if (miss.day !== null) {
        let dest = bucket.days.get(miss.day);
        if (!dest) {
          dest = { totals: emptyTotals(), missing: new Map() };
          bucket.days.set(miss.day, dest);
        }
        addMissingCounts(dest.missing, miss.label, miss.count);
      }
    }
    if (summaryIncluded(row.creatorId)) {
      population += 1;
      instances += row.instanceCount;
      if (row.state === 2) {
        pending += 1;
      } else {
        refreshedAt = Math.max(refreshedAt, row.scannedAt);
      }
      if (row.counted) {
        counted += 1;
      }
    }
    if (row.state > 0 && creatorIncluded(row.creatorId)) {
      refresh.push(row.sessionId);
    }
  }

  const creators: UsageOverviewSqlReport["creators"] = [];
  const creatorDays: UsageOverviewSqlReport["creatorDays"] = [];
  const creatorActivity: UsageOverviewSqlReport["creatorActivity"] = [];

  const sortedBuckets = [...buckets.entries()].toSorted(
    ([, left], [, right]) => right.latest - left.latest,
  );
  for (const [creatorId, bucket] of sortedBuckets) {
    const meta = baseline.creators[creatorId]!;
    creators.push({
      ...meta,
      counted: bucket.counted,
      latest: bucket.latest,
      totals: bucket.cached > 0 ? bucket.totals : null,
      missing: toMissingRecord(bucket.missing),
    });
  }
  const byCreatorId = [...buckets.entries()].toSorted(([left], [right]) => left - right);
  for (const [creatorId, bucket] of byCreatorId) {
    const meta = baseline.creators[creatorId]!;
    for (const [day, dayData] of [...bucket.days.entries()].toSorted(([a], [b]) => a - b)) {
      creatorDays.push({
        ...meta,
        day,
        totals: dayData.totals,
        missing: toMissingRecord(dayData.missing),
      });
    }
    for (const [days, sessions] of [...bucket.activity.entries()].toSorted(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    )) {
      creatorActivity.push({
        ...meta,
        days,
        sessions,
      });
    }
  }

  return {
    ...(scoped && keptKeys ? { creatorScoped: true } : {}),
    population,
    instances,
    pending,
    refreshedAt,
    counted,
    longestDurationMs: 0,
    durationMs: 0,
    durationCount: 0,
    tableTotals: { tokens: 0, cost: 0, errors: 0 },
    channels: [],
    creators,
    creatorOptions: [],
    creatorDays,
    creatorActivity,
    filters: { provider: [], model: [], tool: [] },
    page: [],
    entries: {},
    rangeKeys: [...baseline.rangeKeys],
    refresh,
    refreshFiles: [],
  };
}

function tryUpdateBaselineIncrementally(
  db: EngineConnection,
  baseline: CreatorsBaseline,
  params: {
    agentId: string;
    startMs: number;
    endMs: number;
    includeUntimestamped?: boolean;
    viewer?: UsageOverviewSqlViewer;
    incremental: UsageOverviewSqlIncremental;
  },
  helpers: CreatorsWorkerHelpers,
): boolean {
  const { incremental } = params;
  if (
    baseline.epoch !== incremental.epoch ||
    incremental.fromRevision === undefined ||
    baseline.revision !== incremental.fromRevision
  ) {
    return false;
  }
  const dirtySessionIds = new Set<string>(baseline.nonFreshSessionIds);
  for (const sessionId of incremental.dirtySessionIds ?? []) {
    dirtySessionIds.add(sessionId);
  }
  const dirtySessionKeys = new Set<string>(incremental.dirtySessionKeys ?? []);
  for (const key of dirtySessionKeys) {
    const existingId = baseline.ownerKeyToSessionId.get(key);
    if (existingId) {
      dirtySessionIds.add(existingId);
    }
  }

  const internal = helpers.internalKey();
  const newerWindows = helpers.runStatement<{ session_id: string; mtime_ms: number }>(
    db,
    /* kysely-allow-raw: indexed watermark check on session_windows.transcript_updated_at. */ sql<{
      session_id: string;
      mtime_ms: number;
    }>`SELECT w.session_id, w.transcript_updated_at AS mtime_ms
      FROM session_windows w
      WHERE w.transcript_updated_at > ${baseline.maxWindowMtimeMs}
        AND NOT ${internal}`,
  );
  let nextMaxWindowMtimeMs = baseline.maxWindowMtimeMs;
  for (const row of newerWindows) {
    dirtySessionIds.add(row.session_id);
    if (row.mtime_ms > nextMaxWindowMtimeMs) {
      nextMaxWindowMtimeMs = row.mtime_ms;
    }
  }

  const newerNodes = helpers.runStatement<{
    session_key: string;
    current_session_id: string | null;
    updated_at: number;
  }>(
    db,
    /* kysely-allow-raw: indexed watermark check on session_nodes.updated_at. */ sql<{
      session_key: string;
      current_session_id: string | null;
      updated_at: number;
    }>`SELECT session_key, current_session_id, updated_at
      FROM session_nodes
      WHERE updated_at > ${baseline.maxNodeUpdatedAt}`,
  );
  let nextMaxNodeUpdatedAt = baseline.maxNodeUpdatedAt;
  for (const row of newerNodes) {
    dirtySessionKeys.add(row.session_key);
    if (row.current_session_id) {
      dirtySessionIds.add(row.current_session_id);
    }
    const existingId = baseline.ownerKeyToSessionId.get(row.session_key);
    if (existingId) {
      dirtySessionIds.add(existingId);
    }
    if (row.updated_at > nextMaxNodeUpdatedAt) {
      nextMaxNodeUpdatedAt = row.updated_at;
    }
  }

  if (dirtySessionIds.size === 0 && dirtySessionKeys.size === 0) {
    baseline.revision = incremental.toRevision;
    baseline.maxWindowMtimeMs = nextMaxWindowMtimeMs;
    baseline.maxNodeUpdatedAt = nextMaxNodeUpdatedAt;
    return true;
  }
  if (dirtySessionIds.size > MAX_INCREMENTAL_DIRTY_SESSIONS) {
    return false;
  }

  for (const sessionId of dirtySessionIds) {
    if (
      baseline.aliasedSessionIds.has(sessionId) ||
      baseline.historySessionIds.has(sessionId) ||
      baseline.keptSessionIds.has(sessionId)
    ) {
      return false;
    }
  }

  if (dirtySessionKeys.size > 0) {
    const keyRows = helpers.runStatement<{
      session_key: string;
      current_session_id: string | null;
    }>(
      db,
      /* kysely-allow-raw: primary key lookup of dirty session_nodes rows. */ sql<{
        session_key: string;
        current_session_id: string | null;
      }>`SELECT session_key, current_session_id FROM session_nodes
        WHERE session_key IN ${sqliteStringSet([...dirtySessionKeys])}`,
    );
    for (const row of keyRows) {
      if (row.current_session_id) {
        dirtySessionIds.add(row.current_session_id);
      }
    }
  }
  if (dirtySessionIds.size > MAX_INCREMENTAL_DIRTY_SESSIONS) {
    return false;
  }
  for (const sessionId of dirtySessionIds) {
    if (
      baseline.aliasedSessionIds.has(sessionId) ||
      baseline.historySessionIds.has(sessionId) ||
      baseline.keptSessionIds.has(sessionId)
    ) {
      return false;
    }
  }

  const dirtyIdList = [...dirtySessionIds];
  const sourcePrefix = `sqlite:${normalizeAgentId(params.agentId)}:`;
  const usageFrom = params.includeUntimestamped ? UNTIMESTAMPED_USAGE_QUARTER : params.startMs;

  const winRows = helpers.runStatement<WindowSourceRow>(
    db,
    /* kysely-allow-raw: targeted primary-key lookup of dirty session_windows + usage source state. transcript-allow-stored-rows: usage counts only events a session appended itself. */ sql<WindowSourceRow>`
      SELECT w.session_id, w.transcript_updated_at AS mtime_ms,
        s.source_id, coalesce(s.scanned_at, 0) AS scanned_at,
        CASE WHEN s.source_id IS NULL OR NOT ${helpers.countedRules} THEN 2
          WHEN s.checkpoint_generation IS NOT rw.generation THEN 1
          WHEN w.transcript_updated_at > coalesce(s.scanned_at, 0) AND s.applied_seq <
            (SELECT max(e.seq) FROM transcript_events e WHERE e.session_id = w.session_id) THEN 1
          ELSE 0 END AS state
      FROM session_windows w
      LEFT JOIN session_usage_sources s
        ON s.rollup_key >= ${sourcePrefix} || w.session_id || ':'
        AND s.rollup_key < ${sourcePrefix} || w.session_id || ';'
        AND +s.session_id = w.session_id
      LEFT JOIN transcript_rewrite_watermarks rw ON rw.session_id = w.session_id
      WHERE w.session_id IN ${sqliteStringSet(dirtyIdList)}
        AND w.transcript_updated_at >= ${params.startMs}
        AND NOT ${internal}`,
  );

  const presentWindowIds = new Set<string>();
  const sourcesBySession = new Map<string, WindowSourceRow[]>();
  for (const row of winRows) {
    presentWindowIds.add(row.session_id);
    if (row.source_id !== null && baseline.keptSourceIds.has(row.source_id)) {
      return false;
    }
    const list = sourcesBySession.get(row.session_id) ?? [];
    list.push(row);
    sourcesBySession.set(row.session_id, list);
  }
  for (const sessionId of dirtySessionIds) {
    if (baseline.windows.has(sessionId) && !presentWindowIds.has(sessionId)) {
      return false;
    }
  }

  const nodeRows = helpers.runStatement<{
    session_key: string;
    session_id: string;
    facts: string;
    history: number;
  }>(db, sessionNodeUsageFactsQuery(db, dirtyIdList, false));
  const nodeBySessionId = new Map<string, { key: string; entry: OverviewEntry }>();
  const dirtyNodeEntries = new Map<string, OverviewEntry>();
  for (const row of nodeRows) {
    const entry = admitCanonicalSessionEntry(decodeSessionNodeUsageFacts(row.facts));
    if (entry.usageFamilySessionIds?.length) {
      return false;
    }
    if (nodeBySessionId.has(row.session_id)) {
      return false;
    }
    nodeBySessionId.set(row.session_id, { key: row.session_key, entry });
    dirtyNodeEntries.set(row.session_key, entry);
  }

  let visibleDirtyKeys: Set<string> | undefined;
  if (params.viewer && dirtyNodeEntries.size > 0) {
    const dirtyOverviewEntries: OverviewEntries = {
      keys: () => dirtyNodeEntries.keys(),
      has: (key) => dirtyNodeEntries.has(key),
      get: (key) => dirtyNodeEntries.get(key)!,
      sessionId: (key) => dirtyNodeEntries.get(key)!.sessionId,
    };
    visibleDirtyKeys = helpers.readVisibleOverviewKeys(db, dirtyOverviewEntries, params.viewer);
  }

  const dirtySourceIds: number[] = [];
  for (const [sessionId, rows] of sourcesBySession) {
    if (params.viewer) {
      const node = nodeBySessionId.get(sessionId);
      if (!node || !visibleDirtyKeys?.has(node.key)) {
        continue;
      }
    }
    for (const row of rows) {
      if (row.source_id !== null && row.state < 2) {
        dirtySourceIds.push(row.source_id);
      }
    }
  }

  const quartersBySource = new Map<number, QuarterRow[]>();
  if (dirtySourceIds.length > 0) {
    const distinctSourceIds = [...new Set(dirtySourceIds)];
    const quarterQuery = params.includeUntimestamped
      ? /* kysely-allow-raw: primary-key lookup of quarters for dirty sessions only. */ sql<QuarterRow>`
          SELECT q.source_id, q.quarter_time, q.messages_total,
            q.input, q.output, q.cache_read, q.cache_write, q.total_tokens,
            q.total_cost, q.input_cost, q.output_cost, q.cache_read_cost, q.cache_write_cost,
            q.missing_cost_entries, q.cache_unmeasured_input
          FROM session_usage_quarters q
          WHERE q.source_id IN ${sqliteStringSet(distinctSourceIds.map(String))}
            AND q.quarter_time BETWEEN ${usageFrom} AND ${params.endMs}`
      : /* kysely-allow-raw: primary-key lookup of quarters for dirty sessions only. */ sql<QuarterRow>`
          SELECT q.source_id, q.quarter_time,
            q.input, q.output, q.cache_read, q.cache_write, q.total_tokens,
            q.total_cost, q.input_cost, q.output_cost, q.cache_read_cost, q.cache_write_cost,
            q.missing_cost_entries, q.cache_unmeasured_input
          FROM session_usage_quarters q
          WHERE q.source_id IN ${sqliteStringSet(distinctSourceIds.map(String))}
            AND q.quarter_time BETWEEN ${usageFrom} AND ${params.endMs}`;
    for (const q of helpers.iterateStatement(db, quarterQuery)) {
      const list = quartersBySource.get(q.source_id) ?? [];
      list.push(q);
      quartersBySource.set(q.source_id, list);
    }
  }

  const creatorFor = (
    entry: Partial<Pick<SessionEntry, "createdActor" | "delivery">> | undefined,
  ) => {
    const creator: UsageOverviewSqlCreator = {
      actor: entry?.createdActor ? JSON.stringify(entry.createdActor) : null,
      channel: (entry && sessionDeliveryChannel(entry)) ?? null,
      accountId: (entry && sessionDeliveryOrigin(entry)?.accountId) ?? null,
    };
    const key = JSON.stringify([creator.actor, creator.channel, creator.accountId]);
    let creatorId = baseline.creatorIds.get(key);
    if (creatorId === undefined) {
      creatorId = baseline.creators.push(creator) - 1;
      baseline.creatorIds.set(key, creatorId);
      baseline.creatorKeyStrings.push(usageCreatorKey(entry, params.agentId));
    }
    return creatorId;
  };

  const dirtyMissingRefs: Array<MissingQuarterRef & { sessionId: string }> = [];
  const nextSessions = new Map<string, LiveWindowSession | null>();

  for (const sessionId of dirtySessionIds) {
    const rows = sourcesBySession.get(sessionId);
    if (!rows || rows.length === 0) {
      nextSessions.set(sessionId, null);
      continue;
    }
    const owned = nodeBySessionId.get(sessionId);
    if (owned && visibleDirtyKeys && !visibleDirtyKeys.has(owned.key)) {
      nextSessions.set(sessionId, null);
      continue;
    }
    if (!owned && params.viewer) {
      nextSessions.set(sessionId, null);
      continue;
    }
    const creatorId = creatorFor(owned?.entry);
    const mtimeMs = rows[0]!.mtime_ms;
    const updatedAt = owned?.entry.updatedAt ?? mtimeMs;
    let maxState = 0;
    let maxScannedAt = 0;
    let totals: UsageTotalsColumns | null = null;
    let untimestampedMessages = 0;
    const dayMap = new Map<number, UsageTotalsColumns>();
    const activeDaySet = new Set<number>();

    for (const src of rows) {
      if (src.state > maxState) {
        maxState = src.state;
      }
      if (src.scanned_at > maxScannedAt) {
        maxScannedAt = src.scanned_at;
      }
      if (src.state >= 2 || src.source_id === null) {
        continue;
      }
      for (const q of quartersBySource.get(src.source_id) ?? []) {
        totals ??= emptyTotals();
        addTotalsInto(totals, q);
        if (params.includeUntimestamped && q.messages_total) {
          untimestampedMessages += q.messages_total;
        }
        const day = resolveDayIndex(
          q.quarter_time,
          baseline.dayStarts,
          baseline.dayStep,
          baseline.evenDays,
        );
        if (day !== null) {
          activeDaySet.add(day);
          let dayTotals = dayMap.get(day);
          if (!dayTotals) {
            dayTotals = emptyTotals();
            dayMap.set(day, dayTotals);
          }
          addTotalsInto(dayTotals, q);
        }
        if (q.missing_cost_entries > 0) {
          dirtyMissingRefs.push({
            sessionId,
            sourceId: src.source_id,
            quarterTime: q.quarter_time,
            creatorId,
            day,
            missingCostEntries: q.missing_cost_entries,
          });
        }
      }
    }

    const activeDays =
      activeDaySet.size > 0 ? [...activeDaySet].toSorted((a, b) => a - b).join(",") : "";
    const counted = maxState < 2 && (activeDays !== "" || untimestampedMessages > 0);
    nextSessions.set(sessionId, {
      sessionId,
      ownerKey: owned?.key ?? null,
      creatorId,
      updatedAt,
      mtimeMs,
      state: maxState,
      scannedAt: maxScannedAt,
      instanceCount: rows.length,
      counted,
      activeDays,
      totals,
      days: [...dayMap.entries()].map(([day, value]) => ({ day, totals: value })),
      missing: [],
    });
  }

  if (dirtyMissingRefs.length > 0) {
    const modelsBySourceQuarter = readMissingModelsForQuarters(
      db,
      helpers,
      dirtyMissingRefs,
      usageFrom,
      params.endMs,
    );
    for (const ref of dirtyMissingRefs) {
      const target = nextSessions.get(ref.sessionId);
      if (!target) {
        continue;
      }
      addQuarterMissingToTarget(ref, modelsBySourceQuarter, (day, label, count) => {
        target.missing.push({ day, label, count });
      });
    }
  }

  let nextWindowCount = baseline.windows.size;
  let nextDayBuckets = baseline.retainedDayBuckets;
  let nextMissingEntries = baseline.retainedMissingEntries;
  for (const [sessionId, next] of nextSessions) {
    const prev = baseline.windows.get(sessionId);
    if (prev) {
      nextWindowCount -= 1;
      nextDayBuckets -= prev.days.length;
      nextMissingEntries -= prev.missing.length;
    }
    if (next) {
      nextWindowCount += 1;
      nextDayBuckets += next.days.length;
      nextMissingEntries += next.missing.length;
    }
  }
  if (
    nextWindowCount > MAX_BASELINE_LIVE_SESSIONS ||
    nextDayBuckets > MAX_BASELINE_DAY_BUCKETS ||
    nextMissingEntries > MAX_BASELINE_MISSING_ENTRIES
  ) {
    return false;
  }

  for (const [sessionId, next] of nextSessions) {
    const prev = baseline.windows.get(sessionId);
    if (prev?.ownerKey && prev.ownerKey !== next?.ownerKey) {
      baseline.ownerKeyToSessionId.delete(prev.ownerKey);
    }
    baseline.nonFreshSessionIds.delete(sessionId);
    if (!next) {
      baseline.windows.delete(sessionId);
    } else {
      baseline.windows.set(sessionId, next);
      if (next.ownerKey) {
        baseline.ownerKeyToSessionId.set(next.ownerKey, sessionId);
        baseline.rangeKeys.add(next.ownerKey);
      }
      if (next.state > 0) {
        baseline.nonFreshSessionIds.add(sessionId);
      }
    }
  }
  baseline.retainedDayBuckets = nextDayBuckets;
  baseline.retainedMissingEntries = nextMissingEntries;
  for (const key of dirtyNodeEntries.keys()) {
    baseline.rangeKeys.add(key);
  }
  baseline.revision = incremental.toRevision;
  baseline.maxWindowMtimeMs = nextMaxWindowMtimeMs;
  baseline.maxNodeUpdatedAt = nextMaxNodeUpdatedAt;
  return true;
}

export function readCreatorsOnlyOverviewSqlInDatabase(
  db: EngineConnection,
  params: {
    agentId: string;
    startMs: number;
    endMs: number;
    dayStarts: readonly number[];
    grouping: "instance" | "family";
    files: readonly UsageOverviewSqlFile[];
    viewer?: UsageOverviewSqlViewer;
    creatorKeys?: readonly string[];
    includeUntimestamped?: boolean;
    incremental?: UsageOverviewSqlIncremental;
    isCacheStore: (marker: SqliteSessionFileMarker) => boolean | undefined;
    sessionFileOf: (sessionId: string) => string;
  },
  helpers: CreatorsWorkerHelpers,
): { report: UsageOverviewSqlReport } | UsageOverviewSqlRefusal {
  const hasRows = hasSessionUsageTables(db);
  if (hasRows && !tableHasColumn(db, "session_usage_sources", "applied_seq")) {
    return "no-fact-columns";
  }

  const internal = helpers.internalKey();
  const agentPrefix = `agent:${params.agentId}:`;
  const foreign = getTranscriptKysely<OverviewDatabase>(db)
    .selectFrom("session_windows as w")
    .where("w.transcript_updated_at", ">=", params.startMs)
    .where(sql`NOT ${internal}`.$castTo<SqlBool>())
    .select("w.session_id")
    .where("w.session_key", "like", "agent:%")
    .where(sql`substr(w.session_key, 1, ${agentPrefix.length})`, "!=", agentPrefix)
    .limit(1);
  if (executeSqliteQuerySync(db, foreign).rows.length > 0) {
    return "foreign-keys";
  }

  const canIncremental =
    hasRows && params.grouping === "instance" && params.files.length === 0 && params.incremental;
  const cacheKey = canIncremental ? baselineCacheKey(params) : undefined;
  const dbCache = cacheKey ? baselinesByDb.get(db) : undefined;
  if (canIncremental && cacheKey && dbCache) {
    const existing = dbCache.get(cacheKey);
    if (
      existing &&
      tryUpdateBaselineIncrementally(
        db,
        existing,
        {
          agentId: params.agentId,
          startMs: params.startMs,
          endMs: params.endMs,
          includeUntimestamped: params.includeUntimestamped,
          viewer: params.viewer,
          incremental: params.incremental!,
        },
        helpers,
      )
    ) {
      dbCache.delete(cacheKey);
      dbCache.set(cacheKey, existing);
      return { report: projectBaselineReport(existing, params.creatorKeys) };
    }
    if (existing) {
      dbCache.delete(cacheKey);
    }
  }

  const usageFrom = params.includeUntimestamped ? UNTIMESTAMPED_USAGE_QUARTER : params.startMs;
  const sourcePrefix = `sqlite:${normalizeAgentId(params.agentId)}:`;
  const dayStarts = params.dayStarts;
  const dayStep = dayStarts.length > 1 ? dayStarts[1]! - dayStarts[0]! : 0;
  const evenDays = dayStarts.every((start, index) => start === dayStarts[0]! + index * dayStep);

  const windowSourcesBySession = new Map<string, WindowSourceRow[]>();
  const windowMtimes = new Map<string, number>();
  let maxWindowMtimeMs = 0;
  if (hasRows) {
    const winQuery = /* kysely-allow-raw: single-pass range scan of session_windows joined via existing rollup_key index. transcript-allow-stored-rows: usage counts only events a session appended itself. */ sql<WindowSourceRow>`
      SELECT w.session_id, w.transcript_updated_at AS mtime_ms,
        s.source_id, coalesce(s.scanned_at, 0) AS scanned_at,
        CASE WHEN s.source_id IS NULL OR NOT ${helpers.countedRules} THEN 2
          WHEN s.checkpoint_generation IS NOT rw.generation THEN 1
          WHEN w.transcript_updated_at > coalesce(s.scanned_at, 0) AND s.applied_seq <
            (SELECT max(e.seq) FROM transcript_events e WHERE e.session_id = w.session_id) THEN 1
          ELSE 0 END AS state
      FROM session_windows w
      LEFT JOIN session_usage_sources s
        ON s.rollup_key >= ${sourcePrefix} || w.session_id || ':'
        AND s.rollup_key < ${sourcePrefix} || w.session_id || ';'
        AND +s.session_id = w.session_id
      LEFT JOIN transcript_rewrite_watermarks rw ON rw.session_id = w.session_id
      WHERE w.transcript_updated_at >= ${params.startMs}
        AND NOT ${internal}`;
    for (const row of helpers.iterateStatement(db, winQuery)) {
      windowMtimes.set(row.session_id, row.mtime_ms);
      if (row.mtime_ms > maxWindowMtimeMs) {
        maxWindowMtimeMs = row.mtime_ms;
      }
      const list = windowSourcesBySession.get(row.session_id) ?? [];
      list.push(row);
      windowSourcesBySession.set(row.session_id, list);
    }
  } else {
    const winRows = getTranscriptKysely<OverviewDatabase>(db)
      .selectFrom("session_windows as w")
      .where("w.transcript_updated_at", ">=", params.startMs)
      .where(sql`NOT ${internal}`.$castTo<SqlBool>())
      .select(["w.session_id", "w.transcript_updated_at as mtime_ms"]);
    for (const row of iterateSqliteQuerySync(db, winRows)) {
      if (row.mtime_ms === null) {
        continue;
      }
      windowMtimes.set(row.session_id, row.mtime_ms);
      if (row.mtime_ms > maxWindowMtimeMs) {
        maxWindowMtimeMs = row.mtime_ms;
      }
      windowSourcesBySession.set(row.session_id, [
        {
          session_id: row.session_id,
          mtime_ms: row.mtime_ms,
          source_id: null,
          scanned_at: 0,
          state: 2,
        },
      ]);
    }
  }

  const { kept: keptSources } = helpers.readKeptUsageSourcesInDatabase(
    db,
    { startMs: usageFrom, endMs: params.endMs },
    params.isCacheStore,
  );
  const fileIds = params.files.flatMap((file) => (file.sessionId ? [file.sessionId] : []));
  const ids = new Set(windowMtimes.keys());
  for (const id of fileIds) {
    ids.add(id);
  }
  for (const source of keptSources) {
    ids.add(source.session_id);
  }

  const { entries: storedFacts, history } = helpers.readOverviewEntries(db, ids);
  const entryOf = storedFacts.get;
  const everyOwner = helpers.overviewOwnerKeys(storedFacts, history);
  const visible = params.viewer && helpers.readVisibleOverviewKeys(db, storedFacts, params.viewer);
  const visibleOwner = visible
    ? helpers.overviewOwnerKeys(storedFacts, history, visible)
    : everyOwner;
  const ownerOf = (id: string, owner = visibleOwner) =>
    owner.current.get(id) ?? (params.grouping === "family" ? owner.historical.get(id) : undefined);

  const aliasedSessionIds = new Set<string>();
  const historySessionIds = new Set<string>();
  const seenSessionKeysById = new Map<string, string>();
  let maxNodeUpdatedAt = 0;
  for (const key of storedFacts.keys()) {
    const sid = storedFacts.sessionId(key);
    if (sid) {
      if (seenSessionKeysById.has(sid)) {
        aliasedSessionIds.add(sid);
      } else {
        seenSessionKeysById.set(sid, key);
      }
    }
    if (history.has(key)) {
      const entry = entryOf(key);
      historySessionIds.add(entry.sessionId);
      for (const id of entry.usageFamilySessionIds ?? []) {
        historySessionIds.add(id);
      }
    }
  }
  if (canIncremental) {
    const maxNodeRow = helpers.runStatement<{ max_updated: number | null }>(
      db,
      /* kysely-allow-raw: indexed max(updated_at) watermark on session_nodes. */ sql<{
        max_updated: number | null;
      }>`SELECT max(updated_at) AS max_updated FROM session_nodes`,
    )[0];
    maxNodeUpdatedAt = maxNodeRow?.max_updated ?? 0;
  }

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
  const ownerless = new Map<number, string>();
  for (const sessionId of windowMtimes.keys()) {
    const owner = ownerOf(sessionId);
    if (owner) {
      memberRows.set(sessionId, rowOf(owner));
    } else if (!visible) {
      const rowId = rowOf(`agent:${params.agentId}:${sessionId}`);
      ownerless.set(rowId, sessionId);
      memberRows.set(sessionId, rowId);
    }
  }

  const covered = new Set([
    ...keptSources.map((source) => source.session_id),
    ...(fileIds.length === 0
      ? []
      : helpers
          .runStatement<{ value: string }>(
            db,
            sql`SELECT value FROM ${sqliteStringSet(fileIds)} WHERE value IN (SELECT session_id FROM session_windows)`,
          )
          .map((row) => row.value)),
  ]);
  const coveredByStore = (file: UsageOverviewSqlFile) =>
    file.sessionId !== undefined && covered.has(file.sessionId);
  const files = params.files.filter(
    (file) => !coveredByStore(file) && file.mtimeMs >= params.startMs,
  );
  const coveredFiles = params.files.filter(coveredByStore);
  const olderFiles = params.files.filter(
    (file) => !coveredByStore(file) && file.mtimeMs < params.startMs,
  );
  const ownerRowOf = (sessionId: string | null | undefined, rowFor = rowOf) => {
    if (!sessionId) {
      return undefined;
    }
    const owner = ownerOf(sessionId);
    if (owner) {
      return rowFor(owner);
    }
    return ownerOf(sessionId, everyOwner) !== undefined ? null : undefined;
  };
  const fileRows = files.map((file) => ownerRowOf(file.sessionId));
  const keptSourceRows = keptSources.map((source) => ownerRowOf(source.session_id));
  if (params.grouping === "family") {
    for (const [rowId, key] of rowKeys.entries()) {
      if (!ownerless.has(rowId)) {
        memberRows.set(storedFacts.sessionId(key), rowId);
      }
    }
  }

  const creators: UsageOverviewSqlCreator[] = [];
  const creatorIds = new Map<string, number>();
  const creatorKeyStrings: string[] = [];
  const creatorFor = (
    entry: Partial<Pick<SessionEntry, "createdActor" | "delivery">> | undefined,
  ) => {
    const creator: UsageOverviewSqlCreator = {
      actor: entry?.createdActor ? JSON.stringify(entry.createdActor) : null,
      channel: (entry && sessionDeliveryChannel(entry)) ?? null,
      accountId: (entry && sessionDeliveryOrigin(entry)?.accountId) ?? null,
    };
    const creatorKey = JSON.stringify([creator.actor, creator.channel, creator.accountId]);
    let creatorId = creatorIds.get(creatorKey);
    if (creatorId === undefined) {
      creatorId = creators.push(creator) - 1;
      creatorIds.set(creatorKey, creatorId);
      creatorKeyStrings.push(usageCreatorKey(entry, params.agentId));
    }
    return creatorId;
  };

  const rowCreators: number[] = [];
  const rowUpdatedAt: number[] = [];
  for (const [rowId, key] of rowKeys.entries()) {
    const unowned = ownerless.get(rowId);
    const entry = unowned === undefined ? entryOf(key) : undefined;
    const historyOwner = unowned === undefined ? undefined : visibleOwner.historical.get(unowned);
    rowCreators[rowId] = creatorFor(historyOwner ? entryOf(historyOwner) : entry);
    rowUpdatedAt[rowId] = entry?.updatedAt ?? windowMtimes.get(unowned!)!;
  }

  const keptStart = rowKeys.length;
  let nextRow = keptStart;
  const viewerIds = params.viewer && new Set(params.viewer.creatorIds);
  const keptCreatorRow = (creatorId: number) => {
    const rowId = nextRow++;
    rowCreators[rowId] = creatorId;
    rowUpdatedAt[rowId] = 0;
    return rowId;
  };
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
    return keptCreatorRow(creatorFor({ createdActor: keptActor(facts) }));
  };

  type PopEntry = {
    rowId: number;
    sessionId: string | null;
    sourceId: number | null;
    state: number;
    scannedAt: number;
    fileIdx: number | null;
    isKept: boolean;
  };
  const popEntries: PopEntry[] = [];
  const sourceTargets = new Map<
    number,
    Array<{ rowId: number; creatorId: number; isKept: boolean; sessionId: string | null }>
  >();
  const keptSourceIds = new Set<number>();
  const keptSessionIds = new Set<string>();
  let keptMaxScannedAt = 0;

  const windowRowIds = new Map<string, number>();
  for (const [sessionId, rowId] of memberRows) {
    const rows = windowSourcesBySession.get(sessionId);
    if (!rows) {
      continue;
    }
    windowRowIds.set(sessionId, rowId);
    const creatorId = rowCreators[rowId]!;
    for (const src of rows) {
      popEntries.push({
        rowId,
        sessionId,
        sourceId: src.source_id,
        state: src.state,
        scannedAt: src.scanned_at,
        fileIdx: null,
        isKept: false,
      });
      if (src.source_id !== null && src.state < 2) {
        const list = sourceTargets.get(src.source_id) ?? [];
        list.push({ rowId, creatorId, isKept: false, sessionId });
        sourceTargets.set(src.source_id, list);
      }
    }
  }

  for (const [index, source] of keptSources.entries()) {
    keptSessionIds.add(source.session_id);
    const rowId = keptSourceRows[index] === undefined ? keptRow(source) : keptSourceRows[index];
    if (rowId === null) {
      continue;
    }
    keptSourceIds.add(source.source_id);
    if (source.scanned_at > keptMaxScannedAt) {
      keptMaxScannedAt = source.scanned_at;
    }
    popEntries.push({
      rowId,
      sessionId: source.session_id,
      sourceId: source.source_id,
      state: 0,
      scannedAt: source.scanned_at,
      fileIdx: null,
      isKept: rowId >= keptStart,
    });
    const list = sourceTargets.get(source.source_id) ?? [];
    list.push({
      rowId,
      creatorId: rowCreators[rowId]!,
      isKept: rowId >= keptStart,
      sessionId: null,
    });
    sourceTargets.set(source.source_id, list);
  }

  const visibleFiles: Array<{ rowId: number; index: number }> = [];
  const observedFiles: NonNullable<UsageOverviewSqlFile["observed"]>[] = [];
  for (const [index, file] of files.entries()) {
    const rowId =
      fileRows[index] === undefined
        ? keptRow({ created_actor_type: null, created_actor_id: null, private: 1 })
        : fileRows[index];
    if (rowId !== null) {
      visibleFiles.push({ rowId, index });
      if (file.observed) {
        observedFiles.push(file.observed);
      }
    }
  }
  if (files.length > 0 || coveredFiles.length > 0 || olderFiles.length > 0) {
    const { changedFiles, retained, olderRefresh, candidates } = helpers.readUsageFileChanges(
      db,
      observedFiles,
      coveredFiles,
      olderFiles,
      usageFrom,
    );
    for (const file of olderFiles) {
      if (!candidates.has(file.rollupKey)) {
        continue;
      }
      const owner = ownerRowOf(file.sessionId, (key) => keptCreatorRow(creatorFor(entryOf(key))));
      const rowId =
        owner === undefined
          ? keptRow({ created_actor_type: null, created_actor_id: null, private: 1 })
          : owner;
      if (rowId === null || olderRefresh.has(file.rollupKey)) {
        continue;
      }
      visibleFiles.push({ rowId, index: files.length });
      files.push(file);
    }
    if (visibleFiles.length > 0) {
      const changedSet = new Set(changedFiles);
      const rollupKeys = visibleFiles.map(({ index }) => {
        const file = files[index]!;
        return retained.get(file.rollupKey) ?? file.rollupKey;
      });
      const fileSources = new Map<
        string,
        { source_id: number; scanned_at: number; counted: number }
      >();
      if (hasRows) {
        const fQuery = /* kysely-allow-raw: exact rollup_key lookup for on-disk transcript files. */ sql<{
          rollup_key: string;
          source_id: number;
          scanned_at: number;
          counted: number;
        }>`SELECT s.rollup_key, s.source_id, coalesce(s.scanned_at, 0) AS scanned_at,
            CASE WHEN ${helpers.countedRules} THEN 1 ELSE 0 END AS counted
          FROM session_usage_sources s
          WHERE s.rollup_key IN ${sqliteStringSet(rollupKeys)}`;
        for (const row of helpers.iterateStatement(db, fQuery)) {
          fileSources.set(row.rollup_key, row);
        }
      }
      for (let i = 0; i < visibleFiles.length; i += 1) {
        const { rowId, index } = visibleFiles[i]!;
        const rollupKey = rollupKeys[i]!;
        const src = fileSources.get(rollupKey);
        const state = !src || src.counted === 0 ? 2 : changedSet.has(rollupKey) ? 1 : 0;
        popEntries.push({
          rowId,
          sessionId: null,
          sourceId: src?.source_id ?? null,
          state,
          scannedAt: src?.scanned_at ?? 0,
          fileIdx: index,
          isKept: false,
        });
        if (src && state < 2) {
          const list = sourceTargets.get(src.source_id) ?? [];
          list.push({ rowId, creatorId: rowCreators[rowId]!, isKept: false, sessionId: null });
          sourceTargets.set(src.source_id, list);
        }
      }
    }
  }

  const totalRows = nextRow;
  const rowState = new Uint8Array(totalRows);
  const rowScannedAt = new Float64Array(totalRows);
  const rowPresent = new Uint8Array(totalRows);
  const rowInstanceCount = new Uint32Array(totalRows);
  let anyNonFresh = false;
  for (const pop of popEntries) {
    rowPresent[pop.rowId] = 1;
    rowInstanceCount[pop.rowId] = rowInstanceCount[pop.rowId]! + 1;
    if (pop.state > rowState[pop.rowId]!) {
      rowState[pop.rowId] = pop.state;
    }
    if (pop.scannedAt > rowScannedAt[pop.rowId]!) {
      rowScannedAt[pop.rowId] = pop.scannedAt;
    }
    if (pop.state > 0) {
      anyNonFresh = true;
    }
  }

  const wordsPerRow = Math.max(1, Math.ceil(dayStarts.length / 32));
  const rowDayBits = new Uint32Array(totalRows * wordsPerRow);
  const rowUntimestampedMsg = params.includeUntimestamped ? new Uint8Array(totalRows) : undefined;
  const missingQuarters: Array<MissingQuarterRef & { rowId: number; isKept: boolean }> = [];

  const keptByCreator = new Map<number, FrozenCreatorBucket>();
  const keptHasOwnerNode = keptSourceRows.some((id) => id !== null && id !== undefined);
  const storeLiveBaseline = Boolean(
    canIncremental &&
    cacheKey &&
    !keptHasOwnerNode &&
    windowRowIds.size <= MAX_BASELINE_LIVE_SESSIONS,
  );
  const liveRowTotals = storeLiveBaseline ? new Map<number, UsageTotalsColumns>() : undefined;
  const liveRowDays = storeLiveBaseline
    ? new Map<number, Map<number, UsageTotalsColumns>>()
    : undefined;
  const liveRowMissing = storeLiveBaseline ? new Map<number, LiveMissingEntry[]>() : undefined;

  if (hasRows && sourceTargets.size > 0) {
    const cols = params.includeUntimestamped
      ? /* kysely-allow-raw: static column list for session_usage_quarters scan. */ sql`q.source_id, q.quarter_time, q.messages_total, q.input, q.output, q.cache_read, q.cache_write, q.total_tokens, q.total_cost, q.input_cost, q.output_cost, q.cache_read_cost, q.cache_write_cost, q.missing_cost_entries, q.cache_unmeasured_input`
      : /* kysely-allow-raw: static column list for session_usage_quarters scan. */ sql`q.source_id, q.quarter_time, q.input, q.output, q.cache_read, q.cache_write, q.total_tokens, q.total_cost, q.input_cost, q.output_cost, q.cache_read_cost, q.cache_write_cost, q.missing_cost_entries, q.cache_unmeasured_input`;
    const quartersQuery = params.viewer
      ? /* kysely-allow-raw: primary-key lookup of quarters scoped to sources visible to the restricted viewer. */ sql<QuarterRow>`
          SELECT ${cols}
          FROM session_usage_quarters q
          WHERE q.source_id IN ${sqliteStringSet([...sourceTargets.keys()].map(String))}
            AND q.quarter_time BETWEEN ${usageFrom} AND ${params.endMs}`
      : /* kysely-allow-raw: single covering-index range scan of session_usage_quarters_by_time. */ sql<QuarterRow>`
          SELECT ${cols}
          FROM session_usage_quarters q
          WHERE q.quarter_time BETWEEN ${usageFrom} AND ${params.endMs}`;
    for (const q of helpers.iterateStatement(db, quartersQuery)) {
      const targets = sourceTargets.get(q.source_id);
      if (!targets) {
        continue;
      }
      const day = resolveDayIndex(q.quarter_time, dayStarts, dayStep, evenDays);
      const wordOffset = day !== null ? day >>> 5 : 0;
      const bitMask = day !== null ? 1 << (day & 31) : 0;
      for (const target of targets) {
        const { rowId, creatorId } = target;
        if (day !== null) {
          const bitIndex = rowId * wordsPerRow + wordOffset;
          rowDayBits[bitIndex] = rowDayBits[bitIndex]! | bitMask;
        }
        if (rowUntimestampedMsg && q.messages_total) {
          rowUntimestampedMsg[rowId] = 1;
        }
        if (storeLiveBaseline && rowId < keptStart) {
          let rTotals = liveRowTotals!.get(rowId);
          if (!rTotals) {
            rTotals = emptyTotals();
            liveRowTotals!.set(rowId, rTotals);
          }
          addTotalsInto(rTotals, q);
          if (day !== null) {
            let dMap = liveRowDays!.get(rowId);
            if (!dMap) {
              dMap = new Map();
              liveRowDays!.set(rowId, dMap);
            }
            let dTotals = dMap.get(day);
            if (!dTotals) {
              dTotals = emptyTotals();
              dMap.set(day, dTotals);
            }
            addTotalsInto(dTotals, q);
          }
        } else {
          const bucket = ensureCreatorBucket(keptByCreator, creatorId);
          addTotalsInto(bucket.totals, q);
          if (day !== null) {
            let dayData = bucket.days.get(day);
            if (!dayData) {
              dayData = { totals: emptyTotals(), missing: new Map() };
              bucket.days.set(day, dayData);
            }
            addTotalsInto(dayData.totals, q);
          }
        }
        if (q.missing_cost_entries > 0) {
          missingQuarters.push({
            sourceId: q.source_id,
            quarterTime: q.quarter_time,
            creatorId,
            day,
            missingCostEntries: q.missing_cost_entries,
            rowId,
            isKept: rowId >= keptStart,
          });
        }
      }
    }
  }

  if (missingQuarters.length > 0) {
    const modelsBySourceQuarter = readMissingModelsForQuarters(
      db,
      helpers,
      missingQuarters,
      usageFrom,
      params.endMs,
    );
    for (const ref of missingQuarters) {
      addQuarterMissingToTarget(ref, modelsBySourceQuarter, (day, label, count) => {
        if (storeLiveBaseline && ref.rowId < keptStart) {
          const list = liveRowMissing!.get(ref.rowId) ?? [];
          list.push({ day, label, count });
          liveRowMissing!.set(ref.rowId, list);
        } else {
          const bucket = ensureCreatorBucket(keptByCreator, ref.creatorId);
          addMissingCounts(bucket.missing, label, count);
          if (day !== null) {
            let dayData = bucket.days.get(day);
            if (!dayData) {
              dayData = { totals: emptyTotals(), missing: new Map() };
              bucket.days.set(day, dayData);
            }
            addMissingCounts(dayData.missing, label, count);
          }
        }
      });
    }
  }

  const bitsetCache = new Map<string, string>();

  if (storeLiveBaseline && cacheKey) {
    const windows = new Map<string, LiveWindowSession>();
    const ownerKeyToSessionId = new Map<string, string>();
    const nonFreshSessionIds = new Set<string>();

    for (let rowId = keptStart; rowId < totalRows; rowId += 1) {
      if (!rowPresent[rowId]) {
        continue;
      }
      const creatorId = rowCreators[rowId]!;
      const bucket = ensureCreatorBucket(keptByCreator, creatorId);
      const state = rowState[rowId]!;
      const activeDays = decodeBitsetDays(
        rowDayBits,
        rowId * wordsPerRow,
        wordsPerRow,
        bitsetCache,
      );
      const isCounted = state < 2 && (activeDays !== "" || Boolean(rowUntimestampedMsg?.[rowId]));
      bucket.sessions += 1;
      bucket.instances += rowInstanceCount[rowId]!;
      if (state < 2) {
        bucket.cached += 1;
      }
      if (isCounted) {
        bucket.counted += 1;
        bucket.activity.set(activeDays, (bucket.activity.get(activeDays) ?? 0) + 1);
      }
    }

    for (const [sessionId, rowId] of windowRowIds) {
      const state = rowState[rowId]!;
      const activeDays = decodeBitsetDays(
        rowDayBits,
        rowId * wordsPerRow,
        wordsPerRow,
        bitsetCache,
      );
      const isCounted = state < 2 && (activeDays !== "" || Boolean(rowUntimestampedMsg?.[rowId]));
      const ownerKey = ownerless.has(rowId) ? null : rowKeys[rowId]!;
      const dayMap = liveRowDays!.get(rowId);
      const entry: LiveWindowSession = {
        sessionId,
        ownerKey,
        creatorId: rowCreators[rowId]!,
        updatedAt: rowUpdatedAt[rowId]!,
        mtimeMs: windowMtimes.get(sessionId)!,
        state,
        scannedAt: rowScannedAt[rowId]!,
        instanceCount: rowInstanceCount[rowId]!,
        counted: isCounted,
        activeDays,
        totals: liveRowTotals!.get(rowId) ?? null,
        days: dayMap ? [...dayMap.entries()].map(([day, totals]) => ({ day, totals })) : [],
        missing: liveRowMissing!.get(rowId) ?? [],
      };
      windows.set(sessionId, entry);
      if (ownerKey) {
        ownerKeyToSessionId.set(ownerKey, sessionId);
      }
      if (state > 0) {
        nonFreshSessionIds.add(sessionId);
      }
    }

    let retainedDayBuckets = 0;
    let retainedMissingEntries = 0;
    for (const row of windows.values()) {
      retainedDayBuckets += row.days.length;
      retainedMissingEntries += row.missing.length;
    }

    const baseline: CreatorsBaseline = {
      epoch: params.incremental!.epoch,
      revision: params.incremental!.toRevision,
      maxWindowMtimeMs,
      maxNodeUpdatedAt,
      dayStarts,
      dayStep,
      evenDays,
      creators,
      creatorIds,
      creatorKeyStrings,
      keptByCreator,
      keptSourceIds,
      keptSessionIds,
      keptMaxScannedAt,
      windows,
      ownerKeyToSessionId,
      nonFreshSessionIds,
      rangeKeys: new Set(storedFacts.keys()),
      aliasedSessionIds,
      historySessionIds,
      retainedDayBuckets,
      retainedMissingEntries,
    };

    const withinBudget =
      retainedDayBuckets <= MAX_BASELINE_DAY_BUCKETS &&
      retainedMissingEntries <= MAX_BASELINE_MISSING_ENTRIES;
    if (withinBudget) {
      let map = baselinesByDb.get(db);
      if (!map) {
        map = new Map();
        baselinesByDb.set(db, map);
      }
      map.delete(cacheKey);
      if (map.size >= MAX_BASELINES_PER_DB) {
        const oldest = map.keys().next().value;
        if (oldest !== undefined) {
          map.delete(oldest);
        }
      }
      map.set(cacheKey, baseline);
    }
    return { report: projectBaselineReport(baseline, params.creatorKeys) };
  }

  const keptKeys = params.creatorKeys ? new Set(params.creatorKeys) : undefined;
  const scoped = anyNonFresh;
  const creatorIncluded = (creatorId: number) =>
    !keptKeys || keptKeys.has(creatorKeyStrings[creatorId]!);
  const summaryIncluded = (creatorId: number) => !scoped || !keptKeys || creatorIncluded(creatorId);

  let population = 0;
  let instances = 0;
  let pending = 0;
  let counted = 0;
  let refreshedAt = 0;

  for (let rowId = 0; rowId < totalRows; rowId += 1) {
    if (!rowPresent[rowId]) {
      continue;
    }
    const creatorId = rowCreators[rowId]!;
    const state = rowState[rowId]!;
    const scannedAt = rowScannedAt[rowId]!;
    const activeDays = decodeBitsetDays(rowDayBits, rowId * wordsPerRow, wordsPerRow, bitsetCache);
    const isCounted = state < 2 && (activeDays !== "" || Boolean(rowUntimestampedMsg?.[rowId]));
    const bucket = ensureCreatorBucket(keptByCreator, creatorId);
    bucket.sessions += 1;
    bucket.latest = Math.max(bucket.latest, rowUpdatedAt[rowId]!);
    if (state < 2) {
      bucket.cached += 1;
    }
    if (isCounted) {
      bucket.counted += 1;
      bucket.activity.set(activeDays, (bucket.activity.get(activeDays) ?? 0) + 1);
    }
    if (summaryIncluded(creatorId)) {
      instances += rowInstanceCount[rowId]!;
      if (rowId < keptStart) {
        population += 1;
        if (state < 2) {
          refreshedAt = Math.max(refreshedAt, scannedAt);
        }
        if (isCounted) {
          counted += 1;
        }
      }
      if (state === 2) {
        pending += 1;
      }
    }
  }

  const refreshSet = new Set<string>();
  const refreshFileSet = new Set<string>();
  for (const pop of popEntries) {
    if (pop.state <= 0 || !creatorIncluded(rowCreators[pop.rowId]!)) {
      continue;
    }
    if (pop.fileIdx === null && pop.sessionId !== null) {
      refreshSet.add(pop.sessionId);
    } else if (pop.fileIdx !== null) {
      refreshFileSet.add(files[pop.fileIdx]!.sessionFile);
    }
  }

  const reportCreators: UsageOverviewSqlReport["creators"] = [];
  const creatorDays: UsageOverviewSqlReport["creatorDays"] = [];
  const creatorActivity: UsageOverviewSqlReport["creatorActivity"] = [];
  const sortedBuckets = [...keptByCreator.entries()].toSorted(
    ([, left], [, right]) => right.latest - left.latest,
  );
  for (const [creatorId, bucket] of sortedBuckets) {
    const meta = creators[creatorId]!;
    reportCreators.push({
      ...meta,
      counted: bucket.counted,
      latest: bucket.latest,
      totals: bucket.cached > 0 ? bucket.totals : null,
      missing: toMissingRecord(bucket.missing),
    });
  }
  const byCreatorId = [...keptByCreator.entries()].toSorted(([left], [right]) => left - right);
  for (const [creatorId, bucket] of byCreatorId) {
    const meta = creators[creatorId]!;
    for (const [day, dayData] of [...bucket.days.entries()].toSorted(([a], [b]) => a - b)) {
      creatorDays.push({
        ...meta,
        day,
        totals: dayData.totals,
        missing: toMissingRecord(dayData.missing),
      });
    }
    for (const [days, sessions] of [...bucket.activity.entries()].toSorted(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    )) {
      creatorActivity.push({
        ...meta,
        days,
        sessions,
      });
    }
  }

  return {
    report: {
      ...(scoped && keptKeys ? { creatorScoped: true } : {}),
      population,
      instances,
      pending,
      refreshedAt,
      counted,
      longestDurationMs: 0,
      durationMs: 0,
      durationCount: 0,
      tableTotals: { tokens: 0, cost: 0, errors: 0 },
      channels: [],
      creators: reportCreators,
      creatorOptions: [],
      creatorDays,
      creatorActivity,
      filters: { provider: [], model: [], tool: [] },
      page: [],
      entries: {},
      rangeKeys: [...storedFacts.keys()],
      refresh: [...refreshSet],
      refreshFiles: [...refreshFileSet],
    },
  };
}
