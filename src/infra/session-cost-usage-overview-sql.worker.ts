import { expressionBuilder, sql, type NotNull, type RawBuilder, type SqlBool } from "kysely";
import { INTERNAL_SESSION_EFFECTS_SEGMENT } from "../config/sessions/internal-session-key.js";
import {
  parseSqliteSessionFileMarker,
  type SqliteSessionFileMarker,
} from "../config/sessions/legacy-sqlite-marker.js";
import {
  parseSessionEntryJson,
  selectSessionEntryRows,
} from "../config/sessions/session-accessor.sqlite-status.js";
import { admitCanonicalSessionEntry } from "../config/sessions/session-entry-json.js";
import { sessionCreatorProfileId } from "../config/sessions/session-entry-provenance.js";
import { getTranscriptKysely } from "../config/sessions/transcript-v2-reads.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { isIncognitoSessionKey, normalizeAgentId } from "../routing/session-key.js";
import { resolvePreferredSessionKeyForSessionIdMatches } from "../sessions/session-id-resolution.js";
import { usageCreatorKey } from "../sessions/usage-session-owners.js";
import { createUsageCalendar, type UsageCalendar } from "../shared/usage-calendar.js";
import { ambiguousUsageId } from "../shared/usage-creator-model.js";
import { rankUsageOverviewPageRows } from "../shared/usage-overview.js";
import type { UsageCreatorModel, UsageCreatorModelCheck } from "../shared/usage-types.js";
import type { DB } from "../state/openclaw-agent-db.generated.js";
import {
  decodeSessionNodeUsageFacts,
  hasSessionUsageIndex,
  hasSessionUsageTables,
  SESSION_NODE_USAGE_FACT_FIELDS,
  SESSION_NODE_USAGE_RESTRICTED_INDEX,
  sessionNodeUsageFactsQuery,
  sessionNodeUsageRestrictedQuery,
  type UsageTablesDatabase,
} from "../state/openclaw-agent-session-usage-schema.js";
import { tableHasColumn } from "../state/openclaw-state-db-schema-helpers.js";
import { sessionDeliveryChannel, sessionDeliveryOrigin } from "../utils/delivery-context.read.js";
import { jsonExtractText, jsonOrderedArray, jsonType } from "./database-engine/json-values.js";
import { engineLeast } from "./database-engine/scalar.js";
import {
  encodeSqliteStringSet,
  executeSqliteQuerySync,
  iterateSqliteQuerySync,
  sqliteStringSet,
  sqliteStringSetEntries,
} from "./kysely-sync.js";
import {
  createUsageArchiveIndex,
  matchesUsageArchiveSource,
} from "./session-cost-usage-collection.js";
import {
  createUsageOverviewBatchBuilder,
  type UsageOverviewBatch,
} from "./session-cost-usage-overview-batch.js";
import {
  readSessionUsageArchiveUpdatesInDatabase,
  readSessionUsageGroupedRowsInDatabase,
  readSessionUsageSourceCheckpointsInDatabase,
  readUsageFileKeysInRange,
  type SessionUsageGroupedRows,
  type SessionUsageSourceSelection,
} from "./session-cost-usage-partitions.worker.js";
import { createUsageOverviewFold } from "./session-cost-usage-quarters-fold.js";
import {
  createUsageQuarterRange,
  QUARTER_MS,
  type UsageQuarterRange,
} from "./session-cost-usage-quarters.js";
import {
  decodeUsageCostRollupFacts,
  matchesUsageJsonlCheckpoint,
  USAGE_COST_ROLLUP_FACTS_PREFIXES,
} from "./session-cost-usage-rollup-codec.js";
import {
  TOTAL_COLUMNS,
  UNTIMESTAMPED_USAGE_QUARTER,
  type UsageTotalsColumns,
} from "./session-cost-usage-rows.js";
import type { UsageCostTranscriptFile, UsageDailyBucket } from "./session-cost-usage.types.js";
import { isPostgresSqlConnection, type EngineConnection } from "./sql-connection.js";
import { runSqliteReadSnapshotSync } from "./sqlite-transaction.js";

type OverviewDatabase = UsageTablesDatabase &
  Pick<DB, "session_windows" | "session_nodes" | "session_entry_snapshots">;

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
  recordedArchive?: true;
};

export type UsageOverviewSqlViewer = {
  creatorIds: string[];
  sessionCap: "write" | "suggest" | "view" | "invited" | "none";
};

type KeptFacts = {
  created_actor_type: string | null;
  created_actor_id: string | null;
  private: number | null;
};

function keptActor(facts: KeptFacts): SessionEntry["createdActor"] {
  const type = facts.created_actor_type;
  const id = facts.created_actor_id ?? undefined;
  return type === "human" && id
    ? { type, source: "profile", id }
    : type === "agent" || type === "system"
      ? { type, ...(id ? { id } : {}) }
      : undefined;
}

type UsageOverviewSqlReport = {
  requiresSqlTotals?: true;
  creatorScoped?: boolean;
  creatorModelTokens?: Array<UsageOverviewSqlCreator & { tokens: number }>;
  creatorModelChecks?: Array<
    UsageOverviewSqlCreator &
      Pick<UsageCreatorModelCheck, "sessionFile" | "sessionId" | "possibleTokens" | "calls">
  >;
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
  k4: string | null;
  num: number | string | null;
  sessions: number;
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

function decodeOverviewEntry(facts: string): OverviewEntry {
  return admitCanonicalSessionEntry(decodeSessionNodeUsageFacts(facts));
}

type OverviewEntries = {
  keys: () => IterableIterator<string>;
  has: (key: string) => boolean;
  get: (key: string) => OverviewEntry;
  sessionId: (key: string) => string;
};

function readOverviewEntries(db: EngineConnection, ids: ReadonlySet<string>) {
  const stored = new Map<string, string | OverviewEntry>();
  const history = new Set<string>();
  const sessionIds = new Map<string, string>();
  const related = new Set<string>();
  for (const row of iterateStatement(db, sessionNodeUsageFactsQuery(db, [...ids], true))) {
    if (!row.history) {
      stored.set(row.session_key, row.facts);
      sessionIds.set(row.session_key, row.session_id);
      continue;
    }
    try {
      const entry = decodeOverviewEntry(row.facts);
      for (const id of entry.usageFamilySessionIds ?? []) {
        if (!ids.has(id)) {
          related.add(id);
        }
      }
      history.add(row.session_key);
      stored.set(row.session_key, entry);
    } catch {
      continue;
    }
  }
  if (related.size) {
    for (const row of iterateStatement(db, sessionNodeUsageFactsQuery(db, [...related]))) {
      if (!stored.has(row.session_key)) {
        stored.set(row.session_key, row.facts);
        sessionIds.set(row.session_key, row.session_id);
      }
    }
  }
  const entries: OverviewEntries = {
    keys: () => stored.keys(),
    has: (key) => stored.has(key),
    get: (key) => {
      const value = stored.get(key)!;
      if (typeof value !== "string") {
        return value;
      }
      const entry = decodeOverviewEntry(value);
      stored.set(key, entry);
      return entry;
    },
    sessionId: (key) => {
      const value = stored.get(key)!;
      return typeof value === "string" ? sessionIds.get(key)! : value.sessionId;
    },
  };
  return { entries, history };
}

function readVisibleOverviewKeys(
  db: EngineConnection,
  stored: OverviewEntries,
  viewer: UsageOverviewSqlViewer,
): Set<string> {
  const creatorIds = new Set(viewer.creatorIds);
  const keys = [...stored.keys()].filter((key) => !isIncognitoSessionKey(key));
  const visible = new Set<string>();
  const includeIfVisible = (sessionKey: string, shared: number, member: number) => {
    if (viewer.sessionCap !== "none" && member === 1 && shared === 1) {
      visible.add(sessionKey);
      return;
    }
    const creator = sessionCreatorProfileId(stored.get(sessionKey).createdActor);
    if (creator !== undefined && creatorIds.has(creator)) {
      visible.add(sessionKey);
    }
  };
  if (hasSessionUsageIndex(db, SESSION_NODE_USAGE_RESTRICTED_INDEX)) {
    const draftKeys = new Set<string>();
    const incognitoKeys = new Set<string>();
    for (const row of iterateStatement(db, sessionNodeUsageRestrictedQuery(db, keys))) {
      if (row.kind === 2) {
        incognitoKeys.add(row.session_key);
      } else if (row.kind === 1) {
        draftKeys.add(row.session_key);
      }
    }
    let memberKeys: Set<string> | undefined;
    if (viewer.sessionCap === "invited") {
      memberKeys = new Set<string>();
      if (viewer.creatorIds.length > 0 && keys.length > 0) {
        const query = /* kysely-allow-raw: scoped membership lookup using the identity index. */ sql<{
          session_key: string;
        }>`SELECT session_key FROM session_members
          WHERE identity_id IN ${sqliteStringSet(viewer.creatorIds)}
            AND session_key IN ${sqliteStringSet(keys)}`;
        for (const row of iterateStatement(db, query)) {
          memberKeys.add(row.session_key);
        }
      }
    }
    for (const key of keys) {
      if (incognitoKeys.has(key)) {
        continue;
      }
      includeIfVisible(
        key,
        draftKeys.has(key) ? 0 : 1,
        memberKeys === undefined || memberKeys.has(key) ? 1 : 0,
      );
    }
    return visible;
  }
  const entry = expressionBuilder<{ n: DB["session_nodes"] }, "n">().ref("n.entry_json");
  for (const row of iterateStatement(
    db,
    /* kysely-allow-raw: visibility facts of the range's session rows, by primary key. */
    sql<{ session_key: string; shared: number; member: number }>`SELECT n.session_key,
      ${jsonExtractText(db, entry, "visibility")} IS NOT 'draft' AS shared, ${
        viewer.sessionCap === "invited"
          ? sql`EXISTS (SELECT 1 FROM session_members m WHERE m.session_key = n.session_key
            AND m.identity_id IN ${sqliteStringSet(viewer.creatorIds)})`
          : sql`1`
      } AS member
      FROM session_nodes n WHERE n.session_key IN ${sqliteStringSet(keys)}
        AND ${jsonType(db, entry, ["incognito"])} IS NOT 'true'`,
  )) {
    includeIfVisible(row.session_key, row.shared, row.member);
  }
  return visible;
}

function overviewOwnerKeys(
  stored: OverviewEntries,
  history: ReadonlySet<string>,
  visible?: ReadonlySet<string>,
) {
  const current = new Map<string, string>();
  const aliases = new Map<string, string[]>();
  const entry = stored.get;
  const resolve = (keys: string[], id: string) =>
    resolvePreferredSessionKeyForSessionIdMatches(
      keys.map((key) => [key, entry(key)]),
      id,
    );
  for (const key of stored.keys()) {
    if (visible && !visible.has(key)) {
      continue;
    }
    const sessionId = stored.sessionId(key);
    if (!sessionId) {
      continue;
    }
    const first = current.get(sessionId);
    if (first === undefined) {
      current.set(sessionId, key);
    } else {
      const keys = aliases.get(sessionId) ?? [first];
      keys.push(key);
      aliases.set(sessionId, keys);
    }
  }
  for (const [id, keys] of aliases) {
    const preferred = resolve(keys, id);
    if (preferred) {
      current.set(id, preferred);
    } else {
      current.delete(id);
    }
  }
  const families = new Map<string, string[]>();
  for (const key of history) {
    const owner = entry(key);
    if (current.get(owner.sessionId) !== key) {
      continue;
    }
    for (const id of owner.usageFamilySessionIds ?? []) {
      if (!current.has(id)) {
        const keys = families.get(id) ?? [];
        keys.push(key);
        families.set(id, keys);
      }
    }
  }
  const historical = new Map<string, string>();
  for (const [id, keys] of families) {
    const preferred = keys.length === 1 ? keys[0] : resolve(keys, id);
    if (preferred) {
      historical.set(id, preferred);
    }
  }
  return { current, historical };
}

function readUsageFileChanges(
  db: EngineConnection,
  visible: readonly UsageCostTranscriptFile[],
  covered: readonly UsageOverviewSqlFile[],
  older: readonly UsageOverviewSqlFile[],
  startMs: number,
) {
  const changed = new Set<string>();
  const excluded = new Set(covered.map((file) => file.rollupKey));
  const archiveIndex = createUsageArchiveIndex([
    ...visible.map((file) => [file.filePath, file] as const),
    ...[...covered, ...older].flatMap((file) =>
      file.observed ? [[file.rollupKey, file.observed] as const] : [],
    ),
  ]);
  const updates = archiveIndex
    ? readSessionUsageArchiveUpdatesInDatabase(db, archiveIndex)
    : undefined;
  const olderKeys = new Set(older.map((file) => file.rollupKey));
  const predecessors = new Map<string, string>();
  if (archiveIndex && updates && olderKeys.size) {
    for (const key of updates.keys()) {
      const primary = archiveIndex.currentKey(key);
      if (primary && primary !== key && olderKeys.has(primary)) {
        predecessors.set(key, primary);
      }
    }
  }
  const candidates = new Set<string>();
  for (const key of readUsageFileKeysInRange(db, [...olderKeys, ...predecessors.keys()], startMs)) {
    candidates.add(predecessors.get(key) ?? key);
  }
  const files = [
    ...visible,
    ...older.flatMap((file) =>
      file.observed && candidates.has(file.rollupKey) ? [file.observed] : [],
    ),
  ];
  const retained = new Map<string, string>();
  const olderRefresh = new Set<string>();
  if (!files.length && !covered.length && !older.length) {
    return { changedFiles: [], excludedFiles: [], retained, olderRefresh, candidates };
  }
  const checkpoints = readSessionUsageSourceCheckpointsInDatabase(
    db,
    files.map((file) => file.filePath),
  );
  const counted = new Set<string>();
  const selectedUpdates = new Map<string, number>();
  for (const file of files) {
    const row = checkpoints?.get(file.filePath);
    if (!row) {
      continue;
    }
    const checkpoint = decodeUsageCostRollupFacts(
      row.rollupFacts,
      row.updatedAt,
      row.pricingFingerprint,
    )?.checkpoint;
    if (checkpoint?.kind !== "jsonl" || !matchesUsageJsonlCheckpoint(checkpoint, file)) {
      changed.add(file.filePath);
    }
    if (row.factsValid) {
      counted.add(file.filePath);
      if (
        updates?.size &&
        checkpoint?.kind === "jsonl" &&
        matchesUsageArchiveSource(checkpoint, file)
      ) {
        selectedUpdates.set(file.filePath, row.updatedAt);
      }
    }
  }
  // Old files have no page row. Their matching checkpoints can still have in-range charges.
  for (const key of candidates) {
    if (changed.has(key) || !counted.has(key)) {
      excluded.add(key);
      olderRefresh.add(key);
    }
  }
  if (archiveIndex && updates) {
    const pending = new Map<string, string>();
    for (const [key, updatedAt] of updates) {
      const primary = archiveIndex.currentKey(key);
      if (!primary || primary === key) {
        continue;
      }
      excluded.add(key);
      if (excluded.has(primary)) {
        continue;
      }
      pending.set(key, primary);
      archiveIndex.remember(key, updatedAt);
    }
    if (pending.size) {
      const previous = readSessionUsageSourceCheckpointsInDatabase(db, [...pending.keys()], {
        includeFacts: false,
      });
      for (const primary of new Set(pending.values())) {
        const kept = archiveIndex
          .recoveryKeys(primary, selectedUpdates.get(primary))
          .find((key) => (key === primary ? counted.has(key) : previous?.get(key)?.factsValid));
        if (kept) {
          if (kept !== primary) {
            retained.set(primary, kept);
            excluded.add(primary);
            excluded.delete(kept);
          }
          changed.add(kept);
        }
      }
    }
  }
  return {
    changedFiles: [...changed],
    excludedFiles: [...excluded],
    retained,
    olderRefresh,
    candidates,
  };
}

function readUsageOverviewSqlInDatabase(
  db: EngineConnection,
  params: {
    agentId: string;
    startMs: number;
    endMs: number;
    dayStarts: readonly number[];
    selectedDays?: readonly number[];
    grouping: "instance" | "family";
    page: UsageOverviewSqlPageOrder;
    files: readonly UsageOverviewSqlFile[];
    viewer?: UsageOverviewSqlViewer;
    creatorKeys?: readonly string[];
    includeUntimestamped?: boolean;
    isCacheStore: (marker: SqliteSessionFileMarker) => boolean | undefined;
    sessionFileOf: (sessionId: string) => string;
  },
):
  | {
      report: UsageOverviewSqlReport;
      tools: SessionUsageGroupedRows["tools"];
      sources?: SessionUsageSourceSelection;
      selection?: { sources: SessionUsageSourceSelection; tools: SessionUsageGroupedRows["tools"] };
    }
  | UsageOverviewSqlRefusal {
  const hasRows = hasSessionUsageTables(db);
  if (hasRows && !tableHasColumn(db, "session_usage_sources", "applied_seq")) {
    return "no-fact-columns";
  }
  const run = <T>(query: RawBuilder<T>) => runStatement(db, query);
  const restricted = params.viewer !== undefined || params.creatorKeys !== undefined;
  const usageFrom = params.includeUntimestamped ? UNTIMESTAMPED_USAGE_QUARTER : params.startMs;
  const internal = internalKey();
  const windows = getTranscriptKysely<OverviewDatabase>(db)
    .selectFrom("session_windows as w")
    .where("w.transcript_updated_at", ">=", params.startMs)
    .where(sql`NOT ${internal}`.$castTo<SqlBool>());
  const agentPrefix = `agent:${params.agentId}:`;
  const sourcePrefix = `sqlite:${normalizeAgentId(params.agentId)}:`;
  const foreign = windows
    .select("w.session_id")
    .where("w.session_key", "like", "agent:%")
    .where(sql`substr(w.session_key, 1, ${agentPrefix.length})`, "!=", agentPrefix)
    .limit(1);
  if (executeSqliteQuerySync(db, foreign).rows.length > 0) {
    return "foreign-keys";
  }

  const windowRows = windows
    .select(["w.session_id", "w.transcript_updated_at as mtime_ms"])
    .$narrowType<{ mtime_ms: NotNull }>();
  const { kept: keptSources, foreignKeys } = readKeptUsageSourcesInDatabase(
    db,
    { startMs: usageFrom, endMs: params.endMs },
    params.isCacheStore,
  );
  const fileIds = params.files.flatMap((file) => (file.sessionId ? [file.sessionId] : []));
  const windowMtimes = new Map<string, number>();
  for (const row of iterateSqliteQuerySync(db, windowRows)) {
    windowMtimes.set(row.session_id, row.mtime_ms);
  }
  const ids = new Set(windowMtimes.keys());
  for (const id of fileIds) {
    ids.add(id);
  }
  for (const source of keptSources) {
    ids.add(source.session_id);
  }
  const { entries: storedFacts, history } = readOverviewEntries(db, ids);
  const entryOf = storedFacts.get;
  const everyOwner = overviewOwnerKeys(storedFacts, history);
  const visible = params.viewer && readVisibleOverviewKeys(db, storedFacts, params.viewer);
  const visibleOwner = visible ? overviewOwnerKeys(storedFacts, history, visible) : everyOwner;
  const ownerOf = (id: string, owner = visibleOwner) =>
    owner.current.get(id) ?? (params.grouping === "family" ? owner.historical.get(id) : undefined);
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
      : run<{ value: string }>(
          sql`SELECT value FROM ${sqliteStringSet(fileIds)} WHERE value IN (SELECT session_id FROM session_windows)`,
        ).map((row) => row.value)),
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
  const channelIds = new Map<string, number>();
  const creators: UsageOverviewSqlCreator[] = [];
  const creatorIds = new Map<string, number>();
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
  const rowAttributes: string[] = [];
  const filters: string[] = [];
  const rowCreators: number[] = [];
  const rowUpdatedAt: number[] = [];
  const dropped = new Set<number>();
  for (const [rowId, key] of rowKeys.entries()) {
    const unowned = ownerless.get(rowId);
    const entry = unowned === undefined ? entryOf(key) : undefined;
    const historyOwner = unowned === undefined ? undefined : visibleOwner.historical.get(unowned);
    const creatorId = creatorFor(historyOwner ? entryOf(historyOwner) : entry);
    const updatedAt = entry?.updatedAt ?? windowMtimes.get(unowned!)!;
    rowCreators[rowId] = creatorId;
    rowUpdatedAt[rowId] = updatedAt;
    if (!params.page.creatorsOnly && !creatorKept[creatorId]) {
      dropped.add(rowId);
      continue;
    }
    if (!entry || params.page.creatorsOnly) {
      rowAttributes.push(`${rowId}:${updatedAt}::${creatorId}`);
      continue;
    }
    const channel = sessionDeliveryChannel(entry);
    const origin = sessionDeliveryOrigin(entry);
    let channelId: number | undefined;
    if (channel) {
      channelId = channelIds.get(channel) ?? channelIds.size;
      channelIds.set(channel, channelId);
    }
    rowAttributes.push(`${rowId}:${updatedAt}:${channelId ?? ""}:${creatorId}`);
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
  const keptStart = rowKeys.length;
  let nextRow = keptStart;
  const viewerIds = params.viewer && new Set(params.viewer.creatorIds);
  const keptCreatorRow = (creatorId: number) => {
    const rowId = nextRow++;
    rowCreators[rowId] = creatorId;
    rowUpdatedAt[rowId] = 0;
    if (params.page.creatorsOnly || creatorKept[creatorId]) {
      rowAttributes.push(`${rowId}:0::${creatorId}`);
    } else {
      dropped.add(rowId);
    }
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
  const memberRowIds = params.page.creatorsOnly ? undefined : new Set(memberRows.values());
  const keptMembers: string[] = [];
  for (const [index, source] of keptSources.entries()) {
    const rowId = keptSourceRows[index] === undefined ? keptRow(source) : keptSourceRows[index];
    if (rowId !== null) {
      memberRowIds?.add(rowId);
      if (!dropped.has(rowId)) {
        keptMembers.push(`${rowId}:${source.source_id}`);
      }
    }
  }
  const visibleFiles: { rowId: number; index: number }[] = [];
  const observedFiles: UsageCostTranscriptFile[] = [];
  for (const [index, file] of files.entries()) {
    const rowId =
      fileRows[index] === undefined
        ? keptRow({ created_actor_type: null, created_actor_id: null, private: 1 })
        : fileRows[index];
    if (rowId !== null) {
      memberRowIds?.add(rowId);
      if (!dropped.has(rowId)) {
        visibleFiles.push({ rowId, index });
        if (file.observed) {
          observedFiles.push(file.observed);
        }
      }
    }
  }
  const { changedFiles, excludedFiles, retained, olderRefresh, candidates } = readUsageFileChanges(
    db,
    observedFiles,
    coveredFiles,
    olderFiles,
    usageFrom,
  );
  const refreshFiles: string[] = [];
  // A restored file can contribute to the filtered totals without adding a live page row.
  for (const file of olderFiles) {
    if (!candidates.has(file.rollupKey)) {
      continue;
    }
    const owner = ownerRowOf(file.sessionId, (key) => keptCreatorRow(creatorFor(entryOf(key))));
    const rowId =
      owner === undefined
        ? keptRow({ created_actor_type: null, created_actor_id: null, private: 1 })
        : owner;
    if (rowId === null || dropped.has(rowId)) {
      continue;
    }
    if (olderRefresh.has(file.rollupKey)) {
      if (!params.page.creatorsOnly) {
        refreshFiles.push(file.sessionFile);
      }
    } else {
      memberRowIds?.add(rowId);
      visibleFiles.push({ rowId, index: files.length });
      files.push(file);
    }
  }
  const fileMembers = visibleFiles.map(({ rowId, index }) => {
    const file = files[index]!;
    const key = retained.get(file.rollupKey) ?? file.rollupKey;
    return `${rowId}:${Math.trunc(file.mtimeMs)}:${index}:${key}`;
  });
  const options = new Map<number, { sessions: number; latest: number }>();
  for (const rowId of memberRowIds ?? []) {
    const creatorId = rowCreators[rowId]!;
    const option = options.get(creatorId) ?? { sessions: 0, latest: 0 };
    option.sessions += 1;
    option.latest = Math.max(option.latest, rowUpdatedAt[rowId]!);
    options.set(creatorId, option);
  }
  const creatorOptions = [...options]
    .toSorted(([, left], [, right]) => right.latest - left.latest)
    .map(([creatorId, option]) => Object.assign({}, creators[creatorId]!, option));
  const members: string[] = [];
  for (const [member, rowId] of memberRows) {
    if (!dropped.has(rowId)) {
      members.push(`${rowId}:${member}`);
    }
  }
  const selectedRows = params.page.selected.flatMap((key) => {
    const id = rowIds.get(key);
    return id === undefined || dropped.has(id) ? [] : [String(id)];
  });
  const ties = params.page.creatorsOnly
    ? []
    : Array.from(rowKeys.keys())
        .filter((rowId) => !dropped.has(rowId))
        .toSorted((left, right) => (rowKeys[left]! < rowKeys[right]! ? 1 : -1))
        .map((rowId, tie) => `${rowId}:${tie}`);
  const entries = (values: readonly string[]) =>
    sqliteStringSetEntries(encodeSqliteStringSet(values));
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
  const timedDay = (column: RawBuilder<unknown>) =>
    sql`CASE WHEN ${column} >= 0 THEN ${dayOf(column)} END`;
  const day = timedDay(sql`q.quarter_time`);
  const quarterRange = sql`q.quarter_time BETWEEN ${usageFrom} AND ${params.endMs}`;
  const reported = (column: RawBuilder<unknown>) =>
    sql`(${column} BETWEEN ${usageFrom} AND ${params.endMs})`;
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
  const counted = sql`(ps.state < 2 AND (ps.active_days <> '' OR ps.messages > 0))`;
  const duration = sql`(ps.last_at - ps.first_at)`;
  const live = sql`ps.row_id < ${keptStart}`;
  const pageMetric = {
    recent: sql`ps.updated_at`,
    tokens: sql`ps.total_tokens`,
    cost: sql`ps.total_cost`,
    messages: sql`ps.messages`,
    errors: sql`ps.errors`,
  }[params.page.sort];
  const pageOrder = params.page.ascending ? sql`ASC` : sql`DESC`;
  const pageThrough = params.page.ascending ? sql`<=` : sql`>=`;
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
  const summedMatch = params.page.selected.length === 0 ? matched : undefined;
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
  const creatorTotals = params.page.creatorsOnly
    ? sql`
UNION ALL SELECT ${columns({
        kind: "creator",
        k1: sql`c.creator_id`,
        rest: sql`c.sessions, c.cached, c.counted, 0 AS pending, c.latest, 0 AS messages, 0 AS errors, NULL AS longest, 0 AS duration, 0 AS duration_count`,
        totals: totals("rdays"),
      })} FROM (
    SELECT ps.creator_id, count(*) AS sessions, sum(ps.state < 2) AS cached, sum(${counted}) AS counted, max(ps.updated_at) AS latest
    FROM ps GROUP BY ps.creator_id
  ) c LEFT JOIN rdays ON rdays.creator_id = c.creator_id GROUP BY c.creator_id
UNION ALL SELECT ${columns({
        kind: "creator-day",
        k1: sql`rdays.creator_id`,
        num: sql`rdays.day`,
        rest: sql`0 AS sessions, 0 AS cached, 0 AS counted, 0 AS pending, NULL AS latest, 0 AS messages, 0 AS errors, NULL AS longest, 0 AS duration, 0 AS duration_count`,
        totals: sql.join(TOTAL_COLUMNS.map((name) => ref(name, "rdays"))),
      })} FROM rdays WHERE rdays.day IS NOT NULL`
    : sql`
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
      })} FROM rdays JOIN ps ON ps.row_id = rdays.row_id${prefixes} WHERE ${admitted} AND rdays.day IS NOT NULL GROUP BY ${byPrefix}${creator}, rdays.day`;
  const pair = params.page.creatorModel;
  const verifyPair = pair && (ambiguousUsageId(pair.provider) || ambiguousUsageId(pair.model));
  const pairMatches = (legacy: boolean) =>
    sql.join(
      (["provider", "model"] as const).map((key) => {
        const selected = pair?.[key];
        const column = key === "provider" ? sql`m.provider` : sql`m.model`;
        return selected === undefined
          ? sql`1`
          : legacy && ambiguousUsageId(selected)
            ? sql`${column} IN ('', 'unknown')`
            : sql`${column} = ${selected ?? ""}`;
      }),
      sql` AND `,
    );
  const needsCheck = sql`max(m.calls) > 1 AND s.rollup_facts IS NOT NULL`;
  const modelSources =
    pair && !restricted && !matched
      ? sql`(
    SELECT r.source_id, p.row_id, p.session_id, p.file_idx, p.mtime_ms, 0 AS state
    FROM range_sources r LEFT JOIN pop p ON p.source_id = r.source_id AND p.state < 2
    WHERE r.counted
  )`
      : sql`pop`;
  const modelCreator = pair ? sql`coalesce(ps.creator_id, ${creatorFor(undefined)})` : creator;
  const modelGroup = pair
    ? sql`
UNION ALL SELECT ${columns(
        verifyPair
          ? {
              kind: sql`CASE WHEN ${needsCheck} THEN 'creator-model-check' ELSE 'creator-model' END`,
              k1: modelCreator,
              k2: sql`pop.session_id`,
              k3: sql`pop.file_idx`,
              k4: sql`CASE WHEN pop.mtime_ms IS NOT NULL THEN 'live' END`,
              num: sql`CASE WHEN ${needsCheck} THEN sum(m.total_tokens) ELSE sum(CASE WHEN ${pairMatches(false)} THEN m.total_tokens END) END`,
              rest: sql`sum(m.calls) AS sessions, 0 AS cached, 0 AS counted, 0 AS pending, NULL AS latest, 0 AS messages, 0 AS errors, NULL AS longest, 0 AS duration, 0 AS duration_count`,
            }
          : { kind: "creator-model", k1: modelCreator, num: sql`sum(m.total_tokens)` },
      )}
  FROM ${modelSources} pop LEFT JOIN ps ON ps.row_id = pop.row_id
  CROSS JOIN session_usage_models m ON m.source_id = pop.source_id
  ${verifyPair ? sql`JOIN session_usage_sources s ON s.source_id = pop.source_id` : sql``}
  WHERE pop.state < 2 AND ${reported(sql`m.quarter_time`)} AND ${pairMatches(Boolean(verifyPair))}
    ${matched ? sql`AND (${matched}) AND ${timedDay(sql`m.quarter_time`)} IN ${selectedDays}` : sql``}
  GROUP BY ps.creator_id${verifyPair ? sql`, pop.source_id` : sql``}`
    : sql``;
  const attributionGroups = sql`${creatorTotals}${modelGroup}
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
    ${params.page.creatorsOnly ? sql`AND EXISTS (SELECT 1 FROM rdays WHERE missing_cost_entries > 0)` : sql``}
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
UNION ALL SELECT ${columns({ kind: "sel-source", k1: sql`json_group_array(DISTINCT pop.source_id)` })}
  FROM pop WHERE pop.state < 2 AND pop.row_id IN ${selRows}`
      : sql``;
  const rangeSources = restricted
    ? sql`SELECT DISTINCT source_id FROM pop WHERE state < 2 AND source_id IS NOT NULL`
    : sql`SELECT source_id FROM range_sources WHERE counted`;
  const sourceId = expressionBuilder<
    Pick<UsageTablesDatabase, "session_usage_sources">,
    "session_usage_sources"
  >().ref("source_id");
  const noRows = (names: readonly string[]) =>
    sql`SELECT ${sql.join(
      names.map(
        (name) =>
          sql`NULL AS ${/* kysely-allow-raw: literal usage table column names of this statement. */ sql.ref(name)}`,
      ),
    )} LIMIT 0`;
  const activityCreators =
    params.page.creatorsOnly && keptKeys
      ? sqliteStringSet(creatorKept.flatMap((keep, id) => (keep ? [String(id)] : [])))
      : undefined;
  const scoped = sql`EXISTS (SELECT 1 FROM pop WHERE state > 0)`;
  const activityFilter = activityCreators
    ? sql` AND (NOT ${scoped} OR ps.creator_id IN ${activityCreators})`
    : sql``;
  const ownedPopulation = activityCreators
    ? sql`SELECT row_id FROM rowattr WHERE creator_id IN ${activityCreators}`
    : undefined;
  const statement = /* kysely-allow-raw: one analytic statement; MATERIALIZED CTEs read each session's rows once for every group below. transcript-allow-stored-rows: usage counts only events a session appended itself. */ sql<ReportRow>`WITH${
    hasRows
      ? sql``
      : sql`
session_usage_sources AS (${noRows(["source_id", "session_id", "rollup_key", "rollup_facts", "rollup_updated_at", "facts_updated_at", "pricing_fingerprint", "checkpoint_generation", "applied_seq", "timed", "scanned_at"])}),
session_usage_quarters AS (${noRows(["source_id", "quarter_time", "messages_total", "errors", "first_offset_ms", "last_offset_ms", "missing_cost_entries", ...TOTAL_COLUMNS])}),
session_usage_models AS (${noRows(["source_id", "quarter_time", "provider", "model", "calls", "total_tokens", "missing_cost_entries"])}),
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
  FROM ${entries(members)}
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
    coalesce(s.scanned_at, 0) AS scanned_at, NULL AS file_idx, s.rollup_facts IS NULL AS native_only
  FROM attr a CROSS JOIN session_windows w ON w.session_id = a.session_id
  LEFT JOIN session_usage_sources s ON s.rollup_key >= ${sourcePrefix} || w.session_id || ':'
    AND s.rollup_key < ${sourcePrefix} || w.session_id || ';' AND s.session_id = w.session_id
  LEFT JOIN transcript_rewrite_watermarks rw ON rw.session_id = w.session_id
  UNION ALL
  SELECT k.row_id, s.session_id, NULL, k.source_id, 0, coalesce(s.scanned_at, 0), NULL, 1
  FROM kmem k JOIN session_usage_sources s ON s.source_id = k.source_id
  UNION ALL
  SELECT f.row_id, NULL, f.mtime_ms, s.source_id,
    CASE WHEN s.source_id IS NULL OR NOT ${COUNTED_RULES} THEN 2
      ${changedFiles.length ? sql`WHEN f.rollup_key IN ${sqliteStringSet(changedFiles)} THEN 1` : sql``}
      ELSE 0 END,
    coalesce(s.scanned_at, 0), f.file_idx, s.rollup_facts IS NULL
  FROM fmem f LEFT JOIN session_usage_sources s ON s.rollup_key = f.rollup_key
),
${
  params.page.creatorsOnly
    ? sql`
rdays AS MATERIALIZED (
  SELECT a.creator_id, ${day} AS day, ${totals("q")}
  FROM pop JOIN rowattr a ON a.row_id = pop.row_id
  CROSS JOIN session_usage_quarters q ON q.source_id = pop.source_id
  WHERE pop.state < 2 AND ${quarterRange}
  GROUP BY a.creator_id, day
),
ps AS MATERIALIZED (
  SELECT p.row_id, a.updated_at, a.channel, a.creator_id,
    max(p.state) AS state, max(p.scanned_at) AS scanned_at,
    ${params.includeUntimestamped ? sql`sum(q.messages_total)` : sql`0`} AS messages,
    coalesce(group_concat(DISTINCT ${day} ORDER BY ${day}), '') AS active_days
  FROM pop p JOIN rowattr a ON a.row_id = p.row_id
  LEFT JOIN session_usage_quarters q ON p.state < 2 AND q.source_id = p.source_id AND ${quarterRange}
  GROUP BY p.row_id
),`
    : sql`
rdays AS MATERIALIZED (
  SELECT pop.row_id, ${day} AS day, ${totals("q")},
    sum(q.messages_total) AS messages, sum(q.errors) AS errors,
    min(CASE WHEN q.quarter_time >= 0 THEN q.quarter_time + q.first_offset_ms END) AS first_at,
    max(CASE WHEN q.quarter_time >= 0 THEN q.quarter_time + q.last_offset_ms END) AS last_at
  FROM pop CROSS JOIN session_usage_quarters q ON q.source_id = pop.source_id
  WHERE pop.state < 2 AND ${quarterRange}
  GROUP BY pop.row_id, day
),
pop_state AS MATERIALIZED (
  SELECT row_id, max(state) AS state, max(scanned_at) AS scanned_at FROM pop GROUP BY row_id
),
ps AS MATERIALIZED (
  SELECT p.row_id, a.updated_at, a.channel, a.creator_id, p.state, p.scanned_at, ${totals("u")},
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
  FROM pop_state p JOIN rowattr a ON a.row_id = p.row_id
  LEFT JOIN rdays u ON u.row_id = p.row_id
  GROUP BY p.row_id
),
bound AS MATERIALIZED (
  SELECT ${pageMetric} AS metric, ps.updated_at, t.tie FROM ps JOIN tie t ON t.row_id = ps.row_id
  WHERE ${live} ORDER BY 1 ${pageOrder}, 2 ${pageOrder}, 3 ${pageOrder}
  LIMIT 1 OFFSET ${Math.max(0, params.page.size - 1)}
),`
}
-- CROSS JOIN keeps the population outer: each source seeks its model rows by primary key,
-- never a scan of every stored model row.
models AS MATERIALIZED (
  SELECT DISTINCT pop.row_id, m.provider, m.model
  FROM pop CROSS JOIN session_usage_models m ON m.source_id = pop.source_id
  WHERE pop.state < 2 AND ${reported(sql`m.quarter_time`)}
),
range_quarter_sources AS MATERIALIZED (
  SELECT q.source_id, max(q.missing_cost_entries) AS missing
  FROM ${restricted ? sql`(${rangeSources}) p CROSS JOIN session_usage_quarters q ON q.source_id = p.source_id` : sql`session_usage_quarters q`}
  WHERE ${quarterRange}
  GROUP BY q.source_id
),
mq AS MATERIALIZED (
  SELECT m.source_id, m.quarter_time,
    coalesce(nullif(m.provider, ''), 'unknown') || '/' || coalesce(nullif(m.model, ''), 'unknown') AS label,
    sum(m.missing_cost_entries) AS n
  FROM range_quarter_sources p
    CROSS JOIN session_usage_models m ON m.source_id = p.source_id
  WHERE p.missing > 0${restricted ? sql`` : sql` AND p.source_id IN (SELECT source_id FROM pop WHERE state < 2)`}
    AND m.missing_cost_entries > 0 AND ${reported(sql`m.quarter_time`)}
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
range_sources AS MATERIALIZED (
  SELECT r.source_id, ${COUNTED_RULES}
    AND NOT EXISTS (SELECT 1 FROM session_windows w WHERE w.session_id = s.session_id AND ${internal})
    AND s.rollup_key NOT IN ${sqliteStringSet([...excludedFiles, ...foreignKeys])} AS counted
  FROM range_quarter_sources r JOIN session_usage_sources s ON s.source_id = r.source_id
),
tq AS MATERIALIZED (
  SELECT t.source_id, t.tool, min(t.quarter_time) AS quarter_time, sum(t.calls) AS calls
  FROM ${
    restricted
      ? sql`(${rangeSources}) r CROSS JOIN session_usage_tools t ON t.source_id = r.source_id`
      : sql`session_usage_tools t JOIN (${rangeSources}) r ON r.source_id = t.source_id`
  }
  WHERE ${reported(sql`t.quarter_time`)}
  GROUP BY t.source_id, t.tool
)
SELECT ${columns({
    kind: "summary",
    k1: activityCreators ? sql`CASE WHEN ${scoped} THEN 'creator' END` : undefined,
    k2: params.page.creatorsOnly
      ? undefined
      : sql`CASE WHEN EXISTS (
          ${rangeSources}
          EXCEPT SELECT source_id FROM pop WHERE state = 0 AND row_id < ${keptStart} AND NOT native_only
        ) THEN 'sql-only' END`,
    num: ownedPopulation
      ? sql`CASE WHEN ${scoped} THEN (SELECT count(*) FROM pop WHERE row_id IN (${ownedPopulation})) ELSE (SELECT count(*) FROM pop) END`
      : sql`(SELECT count(*) FROM pop)`,
    rest: sql`count(*) AS sessions, sum(ps.state < 2) AS cached, sum(${counted}) AS counted,
      (SELECT count(*) FROM ps WHERE state = 2${activityFilter}) AS pending,
      max(CASE WHEN ps.state < 2 THEN ps.scanned_at END) AS latest,
      ${params.page.creatorsOnly ? sql`0 AS messages, 0 AS errors, NULL AS longest, 0 AS duration, 0 AS duration_count` : summaryRest}`,
    totals: params.page.creatorsOnly ? undefined : totals("ps"),
  })} FROM ps WHERE ${live}${activityFilter}${attributionGroups}${matchedGroups}
${
  params.page.creatorsOnly
    ? sql``
    : sql`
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
`
}
UNION ALL SELECT ${columns({ kind: "refresh", k1: sql`pop.session_id`, k3: sql`pop.file_idx` })}
  FROM pop WHERE pop.state > 0${ownedPopulation ? sql` AND pop.row_id IN (${ownedPopulation})` : sql``}
  GROUP BY pop.session_id, pop.file_idx${
    params.page.creatorsOnly
      ? sql``
      : sql`
UNION ALL SELECT ${columns({
          kind: "source",
          k1: sql`${jsonOrderedArray(db, sourceId, [])}`,
        })}
  FROM (${restricted ? rangeSources : sql`SELECT source_id FROM range_sources WHERE NOT counted`})`
  }`;
  const groupedRows = new Map<string, ReportRow[]>();
  const refresh: string[] = [];
  const missing = new Map<string, Record<string, number>>();
  for (const row of iterateStatement(db, statement)) {
    if (row.kind.endsWith("-missing")) {
      const key = JSON.stringify([row.kind, row.k1, row.k2, row.k3, row.num]);
      const counts = missing.get(key) ?? {};
      counts[row.k4!] = (counts[row.k4!] ?? 0) + row.sessions;
      missing.set(key, counts);
      continue;
    }
    switch (row.kind) {
      case "refresh":
        if (row.k3 === null) {
          refresh.push(row.k1!);
        } else {
          refreshFiles.push(files[Number(row.k3)]!.sessionFile);
        }
        break;
      default: {
        const rows = groupedRows.get(row.kind) ?? [];
        rows.push(row);
        groupedRows.set(row.kind, rows);
      }
    }
  }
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
  const missingOf = (kind: string, row: ReportRow) =>
    missing.get(JSON.stringify([`${kind}-missing`, row.k1, row.k2, row.k3, row.num]));
  const of = (kind: string) => groupedRows.get(kind) ?? [];
  const summary = of("summary")[0];
  const sourceIds = (kind: "source" | "sel-source"): number[] =>
    JSON.parse(of(kind)[0]?.k1 ?? "[]");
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
  const selSummary = of("sel-summary")[0];
  const selDays = of("sel-days")[0];
  const archived =
    verifyPair && of("creator-model-check").length
      ? new Map(
          coveredFiles.flatMap((file) =>
            file.recordedArchive && file.sessionId
              ? [[file.sessionId, file.sessionFile] as const]
              : [],
          ),
        )
      : undefined;
  const report: UsageOverviewSqlReport = {
    ...(summary?.k2 === "sql-only" ? { requiresSqlTotals: true as const } : {}),
    ...(summary?.k1 === "creator" ? { creatorScoped: true } : {}),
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
    ...(pair
      ? {
          creatorModelTokens: of("creator-model").flatMap((row) =>
            row.num === null
              ? []
              : [Object.assign({}, creatorOf(row), { tokens: Number(row.num) })],
          ),
          ...(verifyPair
            ? {
                creatorModelChecks: of("creator-model-check").map((row) => {
                  const file = row.k3 === null ? undefined : files[Number(row.k3)];
                  return Object.assign({}, creatorOf(row), {
                    sessionId: file?.sessionId ?? row.k2 ?? undefined,
                    sessionFile:
                      file?.sessionFile ??
                      (row.k2
                        ? row.k4
                          ? params.sessionFileOf(row.k2)
                          : archived?.get(row.k2)
                        : undefined),
                    possibleTokens: Number(row.num),
                    calls: row.sessions,
                  });
                }),
              }
            : {}),
        }
      : {}),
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
        sessionFile: file?.sessionFile ?? params.sessionFileOf(row.k1!),
        historyOwnerKey: unowned ? visibleOwner.historical.get(unowned) : undefined,
        metric: row.longest ?? 0,
        updatedAt: row.latest ?? 0,
      };
    }),
    entries: {},
    rangeKeys: [],
    refresh,
    refreshFiles,
  };
  const hydrate = params.page.hydrate;
  const wanted =
    hydrate &&
    new Set(
      rankUsageOverviewPageRows(new Map(report.page.map((row) => [row.sessionKey, row])), {
        ...params.page,
        ...hydrate,
      }).concat(params.page.selected),
    );
  const pageKeys = new Set<string>();
  for (const row of report.page) {
    if (wanted && !wanted.has(row.sessionKey)) {
      continue;
    }
    if (storedFacts.has(row.sessionKey)) {
      pageKeys.add(row.sessionKey);
    }
    if (row.historyOwnerKey) {
      pageKeys.add(row.historyOwnerKey);
    }
  }
  const fileOf = new Map(
    files.flatMap((file) => (file.sessionId ? [[file.sessionId, file.sessionFile]] : [])),
  );
  report.entries = readUsageOverviewPageEntriesInDatabase(
    db,
    pageKeys,
    (sessionId) => fileOf.get(sessionId) ?? params.sessionFileOf(sessionId),
  );
  if (params.grouping === "family") {
    report.families = {};
    for (const sessionKey of new Set(report.page.map((row) => row.sessionKey))) {
      if (!storedFacts.has(sessionKey)) {
        continue;
      }
      const { sessionId, usageFamilySessionIds } = entryOf(sessionKey);
      report.families[sessionKey] = [
        ...new Set(
          [
            sessionId,
            ...(usageFamilySessionIds ?? []).filter((id) => ownerOf(id) === sessionKey),
          ].filter(Boolean),
        ),
      ];
    }
  }
  report.rangeKeys = [...storedFacts.keys()];
  const selection =
    summedMatch && hasRows
      ? {
          selection: {
            sources: { include: sourceIds("sel-source") },
            tools: toolsOf("sel-tool"),
          },
        }
      : {};
  if (!hasRows || params.page.creatorsOnly) {
    return { report, tools };
  }
  const sources = sourceIds("source");
  return {
    report,
    tools,
    sources: restricted ? { include: sources } : { exclude: sources },
    ...selection,
  };
}

export function internalKey() {
  return sql`(w.session_key LIKE 'agent:%' AND substr(w.session_key, 7 + instr(substr(w.session_key, 7), ':'), ${INTERNAL_SESSION_EFFECTS_SEGMENT.length + 1}) = ${`${INTERNAL_SESSION_EFFECTS_SEGMENT}:`})`;
}

function overviewQuery<T>(db: EngineConnection, query: RawBuilder<T>) {
  return getTranscriptKysely<OverviewDatabase>(db)
    .selectFrom(
      /* kysely-allow-raw: the caller's statement types its own rows. */ sql<T>`(${query})`.as("q"),
    )
    .selectAll()
    .$castTo<T>();
}

function runStatement<T>(db: EngineConnection, query: RawBuilder<T>): T[] {
  return executeSqliteQuerySync(db, overviewQuery(db, query)).rows;
}

function iterateStatement<T>(db: EngineConnection, query: RawBuilder<T>): Iterable<T> {
  return iterateSqliteQuerySync(db, overviewQuery(db, query));
}

const COUNTED_RULES = sql`((s.rollup_facts IS NULL AND s.applied_seq IS NOT NULL)
  OR coalesce(substr(s.rollup_facts, 1, ${USAGE_COST_ROLLUP_FACTS_PREFIXES[0].length}) IN (${sql.join(USAGE_COST_ROLLUP_FACTS_PREFIXES)}), 0))`;

export function readKeptUsageSourcesInDatabase(
  db: EngineConnection,
  range: { startMs: number; endMs: number },
  isCacheStore: (marker: SqliteSessionFileMarker) => boolean | undefined,
): {
  kept: Array<
    KeptFacts & {
      source_id: number;
      session_id: string;
      rollup_key: string;
      rollup_updated_at: number;
    }
  >;
  foreignKeys: string[];
} {
  if (
    !hasSessionUsageTables(db) ||
    !tableHasColumn(db, "session_usage_sources", "applied_seq") ||
    !tableHasColumn(db, "session_windows", "session_id")
  ) {
    return { kept: [], foreignKeys: [] };
  }
  const foreignKeys: string[] = [];
  const kept = runStatement(
    db,
    /* kysely-allow-raw: sources with rows in the range, read from the quarter time index. */ sql<
      KeptFacts & {
        source_id: number;
        session_id: string;
        rollup_key: string;
        rollup_updated_at: number;
        family_key: string | null;
      }
    >`SELECT s.source_id, s.session_id, s.rollup_key, s.rollup_updated_at,
        s.created_actor_type, s.created_actor_id, s.private, s.family_key
      FROM (SELECT DISTINCT q.source_id FROM session_usage_quarters q
        WHERE q.quarter_time > ${range.startMs - QUARTER_MS} AND q.quarter_time <= ${range.endMs}) r
      JOIN session_usage_sources s ON s.source_id = r.source_id
      WHERE s.session_id IS NOT NULL AND s.rollup_key LIKE 'sqlite:%' AND ${COUNTED_RULES}
        AND NOT EXISTS (SELECT 1 FROM session_windows w WHERE w.session_id = s.session_id)`,
  ).filter((source) => {
    const marker = parseSqliteSessionFileMarker(source.rollup_key);
    if (!marker) {
      return false;
    }
    const inCacheStore = isCacheStore(marker);
    if (inCacheStore === undefined && source.family_key === null) {
      foreignKeys.push(source.rollup_key);
      return false;
    }
    return inCacheStore ?? true;
  });
  return { kept, foreignKeys };
}

function readUsageOverviewPageEntriesInDatabase(
  db: EngineConnection,
  keys: ReadonlySet<string>,
  sessionFileOf: (sessionId: string) => string,
): UsageOverviewSqlReport["entries"] {
  const entries: UsageOverviewSqlReport["entries"] = {};
  if (keys.size === 0) {
    return entries;
  }
  const pageEntries = selectSessionEntryRows({ db }, "list")
    .select((eb) =>
      eb
        .exists(
          eb
            .selectFrom("session_entry_snapshots")
            .select(sql.lit(1).as("one"))
            .whereRef("session_entry_snapshots.session_key", "=", "session_nodes.session_key")
            .where("field", "=", "systemPromptReport"),
        )
        .as("has_context"),
    )
    .where("session_key", "in", sqliteStringSet([...keys]));
  for (const row of iterateSqliteQuerySync(db, pageEntries)) {
    const entry = parseSessionEntryJson(row, "list");
    if (entry) {
      entries[row.session_key] = {
        entry,
        hasContext: Number(row.has_context) === 1,
        sessionFile: sessionFileOf(entry.sessionId),
      };
    }
  }
  return entries;
}

export type UsageOverviewSqlPageOrder = {
  creatorModel?: UsageCreatorModel;
  creatorsOnly?: boolean;
  size: number;
  sort: "recent" | "tokens" | "cost" | "messages" | "errors";
  ascending: boolean;
  selected: string[];
  days?: string[];
  hydrate?: { offset: number; limit: number };
};

type UsageOverviewSqlPageRow = {
  sessionId: string;
  sessionKey: string;
  mtimeMs: number;
  sessionFile: string;
  historyOwnerKey?: string;
  metric: number;
  updatedAt: number;
};

function wholeQuarterDayStarts(range: UsageQuarterRange, startMs: number, endMs: number) {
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
    if (day > days.length) {
      return undefined;
    }
    days[day] ??= quarter;
  }
  return days.length > 0 ? days : undefined;
}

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

export type UsageOverviewSqlOperation = {
  kind: "overview-sql";
  startMs: number;
  endMs: number;
  dayBucket: UsageDailyBucket;
  grouping: "instance" | "family";
  page: UsageOverviewSqlPageOrder;
  viewer?: UsageOverviewSqlViewer;
  creatorKeys?: string[];
  includeUntimestamped?: boolean;
};

export type UsageOverviewSqlResult =
  | { kind: "overview-sql"; refusal: UsageOverviewSqlRefusal }
  | {
      kind: "overview-sql";
      report: UsageOverviewSqlReport;
      aggregate?: UsageOverviewBatch;
      matchedAggregate?: UsageOverviewBatch;
      dates: string[];
      staleSessionFiles: string[];
    };

export async function readUsageOverviewSqlInWorker(params: {
  operation: UsageOverviewSqlOperation;
  agentId: string;
  listFiles: () => Promise<UsageOverviewSqlFile[]>;
  sessionFileOf: (sessionId: string) => string;
  readCache: <T>(read: (db: EngineConnection) => T, empty: () => T) => Promise<T>;
  isCacheStore: (marker: SqliteSessionFileMarker) => boolean | undefined;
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
      return runSqliteReadSnapshotSync(db, () => {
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
      });
    },
    () => "busy" as const,
  );
  if (typeof read === "string") {
    return { kind: "overview-sql", refusal: read };
  }
  const { range } = read;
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
