import { sql } from "kysely";
import { isInternalSessionEffectsKey } from "../config/sessions/internal-session-key.js";
import type { SqliteSessionFileMarker } from "../config/sessions/legacy-sqlite-marker.js";
import { listTranscriptArchiveIdentitiesFromDatabase } from "../config/sessions/session-accessor.sqlite-archive-metadata.js";
import { getSessionKysely } from "../config/sessions/session-accessor.sqlite-scope.js";
import {
  assertCanonicalSqliteSessionKeysCurrent,
  readWithCanonicalSessionAdmission,
} from "../config/sessions/session-canonical-key.js";
import { transcriptEventHeaderReadBytesSql } from "../config/sessions/session-transcript-read-bytes.js";
import { createTranscriptQueryCache } from "../config/sessions/transcript-v2-reads.js";
import { resolveAgentIdFromSessionKey } from "../routing/session-key.js";
import type { OpenClawAgentDatabaseReadOnlyResult } from "../state/openclaw-agent-db-readonly-open.js";
import { withOpenClawAgentDatabaseReadOnly } from "../state/openclaw-agent-db-readonly.js";
import { SessionMetadataUnavailableError } from "../state/session-metadata-unavailable-error.js";
import { chunkItems } from "../utils/chunk-items.js";
import { executeSqliteQuerySync, prepareSqliteQueryTakeFirstSync } from "./kysely-sync.js";
import { LruCache } from "./lru-cache.js";
import type { SessionCostUsageRollupRow } from "./session-cost-usage-cache.kernel.js";
import type {
  UsageCostCollectionAccess,
  UsageCostSqliteStats,
} from "./session-cost-usage-collection.js";
import {
  isInheritedHistoryHeader,
  liveForkHeadersQuery,
} from "./session-cost-usage-fork-recount.worker.js";
import type { UsageCostPartition } from "./session-cost-usage-partitions.js";
import {
  USAGE_COST_ROLLUP_SCOPE,
  type UsageCostSqliteCheckpoint,
} from "./session-cost-usage-rollup-codec.js";
import type {
  UsageCostWorkerInput,
  UsageCostWorkerDatabase,
} from "./session-cost-usage-worker.types.js";
import { readSqliteDatabaseScopedWriteTokenForPath } from "./sqlite-database-admission.js";

type TranscriptStats = UsageCostSqliteStats & {
  generation: string | null;
  cold: boolean;
  rewriteUpdatedAtMs?: number;
};
type StatsCheckpoint = Pick<
  UsageCostSqliteCheckpoint,
  "eventCount" | "maxSeq" | "size" | "mtimeMs" | "generation" | "rewriteUpdatedAtMs"
> & { appliedSeq?: number };
type RollupInput = {
  row: SessionCostUsageRollupRow;
  body?: {
    blob: Uint8Array | null;
    partitions: UsageCostPartition[];
    quarterDates: ReadonlySet<string>;
  };
};

type CachedTranscriptStats = {
  eventCount: number;
  maxSeq: number;
  sizeBytes: number;
  mtimeMs: number;
  generation: string | null;
  rewriteUpdatedAtMs?: number;
  cold: boolean;
};

const STATS_PAGE_ROWS = 128;

const rollups = new LruCache<{ receipt: string; value: RollupInput }>(64, {
  maxBytes: 8 * 1024 * 1024,
  sizeOf: ({ value }) =>
    2 * value.row.valueJson.length +
    (value.body?.blob?.byteLength ?? 0) +
    (value.body?.partitions.reduce(
      (bytes, partition) => bytes + 2 * partition.valueJson.length + partition.blob.byteLength,
      0,
    ) ?? 0),
});
const transcriptStatsCache = new LruCache<CachedTranscriptStats>(8_192);

const transcriptStatsQueries = createTranscriptQueryCache((database) => ({
  header: prepareSqliteQueryTakeFirstSync<
    string,
    {
      maxSeq: number | null;
      generation: string | null;
      rewriteUpdatedAtMs: number | null;
      mtimeMs: number | null;
      coldCount: number | null;
      coldBytes: number | null;
      coldLastSeq: number | null;
    }
  >(database, (parameter) => {
    const sessionId = parameter((id) => id);
    return getSessionKysely(database)
      .selectFrom("session_windows as window")
      .leftJoin(
        "transcript_rewrite_watermarks as rewrite",
        "rewrite.session_id",
        "window.session_id",
      )
      .leftJoin("session_transcript_cold_archives as cold", "cold.session_id", "window.session_id")
      .select([
        "rewrite.generation",
        "rewrite.updated_at as rewriteUpdatedAtMs",
        "window.transcript_updated_at as mtimeMs",
        "cold.event_count as coldCount",
        "cold.raw_bytes as coldBytes",
        "cold.last_seq as coldLastSeq",
      ])
      .select((eb) =>
        eb
          .selectFrom("transcript_events")
          .select("seq")
          .where("session_id", "=", sessionId)
          .where("seq", ">", -1)
          .orderBy("seq", "desc")
          .limit(1)
          .as("maxSeq"),
      )
      .where("window.session_id", "=", sessionId);
  }),
  pageSummary: prepareSqliteQueryTakeFirstSync<
    { sessionId: string; afterSeq: number; maxSeq: number },
    { count: number; bytes: number; lastSeq: number | null }
  >(database, (parameter) => {
    const db = getSessionKysely(database);
    // Sequence numbers can have large gaps. Bound the aggregate by stored rows.
    const page = db
      .selectFrom("transcript_events")
      .select(["seq", transcriptEventHeaderReadBytesSql().as("event_bytes")])
      .where(
        "session_id",
        "=",
        parameter((input) => input.sessionId),
      )
      .where(
        "seq",
        ">",
        parameter((input) => input.afterSeq),
      )
      .where(
        "seq",
        "<=",
        parameter((input) => input.maxSeq),
      )
      .orderBy("seq", "asc")
      .limit(STATS_PAGE_ROWS)
      .as("page");
    return db.selectFrom(page).select((eb) => [
      eb.fn.countAll<number>().as("count"),
      // kysely-allow-raw: PostgreSQL returns numeric for SUM(bigint), so retain the integer result.
      sql<number>`CAST(COALESCE(${eb.fn.sum("event_bytes")}, 0) AS BIGINT)`.as("bytes"),
      eb.fn.max<number>("seq").as("lastSeq"),
    ]);
  }),
}));

export function usageRefreshInputs(databasePath: string) {
  const key = (id: string) => JSON.stringify([databasePath, id]);
  return {
    rollupReceipt: () =>
      readSqliteDatabaseScopedWriteTokenForPath(databasePath, USAGE_COST_ROLLUP_SCOPE),
    readRollup(filePath: string, receipt: string | undefined) {
      const entry = rollups.get(key(filePath));
      return receipt !== undefined && entry?.receipt === receipt ? entry.value : undefined;
    },
    retainRollup(receipt: string | undefined, value: RollupInput) {
      if (receipt !== undefined) {
        rollups.set(key(value.row.key), { receipt, value });
      }
    },
  };
}

export function matchesUsageCostSqliteGeneration(
  checkpoint: Pick<StatsCheckpoint, "generation">,
  generation: string | null | undefined,
): boolean {
  return (checkpoint.generation ?? null) === (generation ?? null);
}

export function matchesUsageCostSqliteMutation(
  checkpoint: Pick<StatsCheckpoint, "mtimeMs" | "generation">,
  mutation: { mtimeMs: number; generation?: string | null },
): boolean {
  return (
    checkpoint.mtimeMs === mutation.mtimeMs &&
    matchesUsageCostSqliteGeneration(checkpoint, mutation.generation)
  );
}

type TranscriptRewrite = {
  generation: string | null;
  rewriteUpdatedAtMs?: number | null;
};

function sameTranscriptRewrite(previous: TranscriptRewrite, current: TranscriptRewrite): boolean {
  return (
    previous.generation === current.generation &&
    previous.rewriteUpdatedAtMs === current.rewriteUpdatedAtMs
  );
}

export function sameUsageCostSqliteRewrite(
  checkpoint: { kind: string; generation?: string | null; rewriteUpdatedAtMs?: number } | undefined,
  file: { kind: string; generation?: string | null; rewriteUpdatedAtMs?: number },
): boolean {
  if (!checkpoint || checkpoint.kind !== "sqlite" || file.kind !== "sqlite") {
    return true;
  }
  return sameTranscriptRewrite(
    {
      generation: checkpoint.generation ?? null,
      rewriteUpdatedAtMs: checkpoint.rewriteUpdatedAtMs,
    },
    {
      generation: file.generation ?? null,
      rewriteUpdatedAtMs: file.rewriteUpdatedAtMs,
    },
  );
}

export function createUsageCostCollectionAccess(params: {
  input: UsageCostWorkerInput;
  target: (agentId: string, storePath: string) => UsageCostWorkerDatabase;
  readStore: <T>(agentId: string, storePath: string, read: () => T) => Promise<T>;
  yieldRead: (bytes: number, startedAt: number, kind: "stats") => Promise<void>;
  readCheckpoints?: (
    markers: readonly SqliteSessionFileMarker[],
  ) => Promise<Array<StatsCheckpoint | undefined>>;
}) {
  const { input, target, readStore } = params;
  const { location, operation } = input;
  const { env } = location;
  const sourceRows = <T>(read: OpenClawAgentDatabaseReadOnlyResult<T[]>): T[] => {
    if (read.found) {
      return read.value;
    }
    if (operation.kind === "refresh" && read.reason === "schema-missing") {
      throw new SessionMetadataUnavailableError(read.reason);
    }
    return [];
  };
  const transcriptFacts = new Map<string, { generation: string | null; cold: boolean }>();
  const transcriptKey = (marker: SqliteSessionFileMarker) => {
    const database = target(marker.agentId, marker.storePath);
    return JSON.stringify([database.path, database.agentId, marker.sessionId]);
  };
  const readStats = <T>(
    marker: SqliteSessionFileMarker,
    query: (queries: ReturnType<typeof transcriptStatsQueries>) => T,
  ) =>
    readStore(marker.agentId, marker.storePath, () => {
      const opened = withOpenClawAgentDatabaseReadOnly(
        ({ db }) => [query(transcriptStatsQueries(db))],
        { ...target(marker.agentId, marker.storePath), env },
      );
      return sourceRows(opened)[0];
    });
  const readHeader = (marker: SqliteSessionFileMarker) =>
    readStats(marker, (queries) => queries.header(marker.sessionId));
  const scanTranscriptStats = async (
    marker: SqliteSessionFileMarker,
    checkpoint?: StatsCheckpoint,
    cached?: CachedTranscriptStats,
  ): Promise<TranscriptStats | undefined> => {
    let header = await readHeader(marker);
    if (!header) {
      return undefined;
    }
    type AppendPrefixCandidate = {
      eventCount: number;
      maxSeq: number;
      sizeBytes: number;
      generation: string | null;
      rewriteUpdatedAtMs?: number;
      appliedSeq?: number;
      cold?: boolean;
    };
    const isValidAppendPrefix = (
      currentHeader: NonNullable<typeof header>,
      candidate: AppendPrefixCandidate | undefined,
    ): candidate is AppendPrefixCandidate =>
      Boolean(
        candidate &&
        candidate.eventCount > 0 &&
        !candidate.cold &&
        currentHeader.generation !== null &&
        Number.isSafeInteger(candidate.rewriteUpdatedAtMs) &&
        sameTranscriptRewrite(candidate, currentHeader) &&
        currentHeader.maxSeq !== null &&
        (candidate.appliedSeq ?? candidate.maxSeq) <= currentHeader.maxSeq &&
        candidate.maxSeq < currentHeader.maxSeq,
      );
    if (operation.kind === "refresh" && header.coldCount === null) {
      const facts = {
        maxSeq: header.maxSeq ?? 0,
        lastMutationAtMs: header.mtimeMs ?? 0,
        generation: header.generation,
        rewriteUpdatedAtMs: header.rewriteUpdatedAtMs ?? undefined,
        cold: false,
      };
      if (header.maxSeq === null) {
        return { ...facts, eventCount: 0, sizeBytes: 0 };
      }
      return checkpoint
        ? { ...facts, eventCount: Math.max(1, checkpoint.eventCount), sizeBytes: checkpoint.size }
        : { ...facts, eventCount: undefined, sizeBytes: undefined };
    }
    // A rewrite or archival can invalidate pages between reads. Restart only this transcript once.
    for (let attempt = 0; attempt < 2; attempt++) {
      const currentHeader = header;
      const cold = currentHeader.coldCount !== null;
      let prefix: AppendPrefixCandidate | undefined;
      if (attempt === 0 && !cold && isValidAppendPrefix(currentHeader, cached)) {
        prefix = cached;
      }
      let eventCount = cold ? header.coldCount! : (prefix?.eventCount ?? 0);
      let sizeBytes = cold ? header.coldBytes! : (prefix?.sizeBytes ?? 0);
      let afterSeq = prefix?.maxSeq ?? -1;
      const maxSeq = (cold ? header.coldLastSeq : header.maxSeq) ?? 0;
      if (!cold && header.maxSeq !== null) {
        while (afterSeq < maxSeq) {
          const startedAt = performance.now();
          const page = await readStats(marker, (queries) =>
            queries.pageSummary({ sessionId: marker.sessionId, afterSeq, maxSeq }),
          );
          if (!page || page.count === 0 || page.lastSeq === null || page.lastSeq <= afterSeq) {
            break;
          }
          sizeBytes += page.bytes + page.count - (eventCount === 0 ? 1 : 0);
          eventCount += page.count;
          afterSeq = page.lastSeq;
          await params.yieldRead(page.count * 4096, startedAt, "stats");
        }
      }
      if (!cold) {
        const latest = await readHeader(marker);
        if (!latest) {
          break;
        }
        if (
          (header.maxSeq !== null && afterSeq < maxSeq) ||
          !sameTranscriptRewrite(header, latest) ||
          latest.coldCount !== null
        ) {
          header = latest;
          continue;
        }
      }
      return {
        eventCount,
        sizeBytes,
        maxSeq,
        lastMutationAtMs: header.mtimeMs ?? 0,
        generation: header.generation,
        rewriteUpdatedAtMs: header.rewriteUpdatedAtMs ?? undefined,
        cold,
      };
    }
    throw new Error("Chat history changed while reading usage statistics");
  };
  const access: UsageCostCollectionAccess = {
    env,
    archiveScope: {
      agentId: location.agentId,
      storePath: location.storePath,
      includePrimaryAliases: operation.kind === "refresh",
    },
    listSqliteMetadataStores: () => input.archiveStorePaths,
    resolveSqliteStorePath: (agentId, storePath) => target(agentId, storePath).path,
    readSqliteArchives: (agentId, storePath, archiveNames) => {
      const database = target(agentId, storePath);
      return readStore(agentId, storePath, () => {
        const result = withOpenClawAgentDatabaseReadOnly(
          (opened) => listTranscriptArchiveIdentitiesFromDatabase(opened, archiveNames),
          { ...database, env },
        );
        return sourceRows(result);
      });
    },
    listSqliteInstances: async (agentId, storePath) => {
      const database = target(agentId, storePath);
      return readStore(agentId, storePath, () => {
        const result = withOpenClawAgentDatabaseReadOnly(
          (opened) =>
            readWithCanonicalSessionAdmission(opened, () => {
              assertCanonicalSqliteSessionKeysCurrent(opened);
              return executeSqliteQuerySync(
                opened.db,
                getSessionKysely(opened.db)
                  .selectFrom("session_windows")
                  .select(["session_id", "session_key", "transcript_updated_at"])
                  .$if(operation.kind === "refresh", (query) =>
                    query.select((eb) =>
                      eb
                        .selectFrom("transcript_rewrite_watermarks as rewrite")
                        .select("rewrite.generation")
                        .whereRef("rewrite.session_id", "=", "session_windows.session_id")
                        .as("generation"),
                    ),
                  )
                  .where("transcript_updated_at", "is not", null)
                  .$narrowType<{ transcript_updated_at: number }>()
                  .orderBy("transcript_updated_at", "desc")
                  .orderBy("session_id", "asc"),
              )
                .rows.filter((row) => !isInternalSessionEffectsKey(row.session_key))
                .map((row) => ({
                  agentId: resolveAgentIdFromSessionKey(row.session_key, opened.agentId),
                  sessionId: row.session_id,
                  updatedAtMs: row.transcript_updated_at,
                  generation: row.generation,
                }));
            }),
          { ...database, env },
        );
        return sourceRows(result);
      });
    },
    readSqliteStats: async (markers) => {
      const result: Array<TranscriptStats | undefined> = Array(markers.length);
      const checkpoints: Array<StatsCheckpoint | undefined> = [];
      if (params.readCheckpoints) {
        for (const batch of chunkItems(markers, 200)) {
          checkpoints.push(...(await params.readCheckpoints(batch)));
        }
      }
      const cachedEntries = markers.map((marker) =>
        transcriptStatsCache.get(transcriptKey(marker)),
      );
      const mutations =
        checkpoints.some(Boolean) || cachedEntries.some(Boolean)
          ? await readFreshness(markers)
          : [];
      const scanned = new Map<string, TranscriptStats>();
      for (const [index, marker] of markers.entries()) {
        const checkpoint = checkpoints[index];
        const cached = cachedEntries[index];
        const mutation = mutations[index];
        const key = transcriptKey(marker);
        if (
          checkpoint &&
          mutation &&
          (checkpoint.appliedSeq ?? checkpoint.maxSeq) === checkpoint.maxSeq &&
          matchesUsageCostSqliteMutation(checkpoint, mutation)
        ) {
          const facts: TranscriptStats = {
            eventCount: checkpoint.eventCount,
            maxSeq: checkpoint.maxSeq,
            sizeBytes: checkpoint.size,
            rewriteUpdatedAtMs: checkpoint.rewriteUpdatedAtMs,
            lastMutationAtMs: mutation.mtimeMs,
            generation: mutation.generation,
            cold: mutation.cold,
          };
          if (mutation.mtimeMs > 0) {
            transcriptStatsCache.set(key, {
              eventCount: facts.eventCount,
              maxSeq: facts.maxSeq,
              sizeBytes: facts.sizeBytes,
              rewriteUpdatedAtMs: facts.rewriteUpdatedAtMs,
              mtimeMs: mutation.mtimeMs,
              generation: facts.generation,
              cold: facts.cold,
            });
          }
          result[index] = facts;
          continue;
        }
        if (
          cached &&
          mutation &&
          mutation.mtimeMs > 0 &&
          cached.cold === mutation.cold &&
          matchesUsageCostSqliteMutation(cached, mutation)
        ) {
          const facts: TranscriptStats = {
            eventCount: cached.eventCount,
            maxSeq: cached.maxSeq,
            sizeBytes: cached.sizeBytes,
            rewriteUpdatedAtMs: cached.rewriteUpdatedAtMs,
            lastMutationAtMs: mutation.mtimeMs,
            generation: mutation.generation,
            cold: mutation.cold,
          };
          scanned.set(key, facts);
          transcriptFacts.set(key, facts);
          result[index] = facts;
          continue;
        }
        const previous = scanned.get(key);
        if (previous) {
          result[index] = previous;
          continue;
        }
        try {
          const facts = await scanTranscriptStats(marker, checkpoint, cached);
          if (!facts) {
            continue;
          }
          scanned.set(key, facts);
          transcriptFacts.set(key, facts);
          if (
            facts.sizeBytes !== undefined &&
            facts.lastMutationAtMs !== undefined &&
            facts.lastMutationAtMs > 0 &&
            (facts.cold || checkpoint === undefined)
          ) {
            transcriptStatsCache.set(key, {
              eventCount: facts.eventCount,
              maxSeq: facts.maxSeq,
              sizeBytes: facts.sizeBytes,
              mtimeMs: facts.lastMutationAtMs,
              generation: facts.generation,
              rewriteUpdatedAtMs: facts.rewriteUpdatedAtMs,
              cold: facts.cold,
            });
          }
          result[index] = facts;
        } catch (error) {
          if (operation.kind === "refresh" || !(error instanceof SessionMetadataUnavailableError)) {
            throw error;
          }
        }
      }
      return result;
    },
  };

  const groupByStore = (markers: readonly SqliteSessionFileMarker[]) => {
    const groups = new Map<string, Array<{ marker: SqliteSessionFileMarker; index: number }>>();
    for (const [index, marker] of markers.entries()) {
      const key = JSON.stringify(target(marker.agentId, marker.storePath));
      const group = groups.get(key) ?? [];
      group.push({ marker, index });
      groups.set(key, group);
    }
    return groups.values();
  };

  const readLiveForks = async (
    markers: readonly SqliteSessionFileMarker[],
    everySession: boolean,
  ) => {
    const result: boolean[] = Array(markers.length).fill(false);
    for (const group of groupByStore(markers)) {
      const { marker } = group[0]!;
      const database = target(marker.agentId, marker.storePath);
      const ids = [...new Set(group.map((item) => item.marker.sessionId))];
      const rows = await readStore(marker.agentId, marker.storePath, () =>
        sourceRows(
          withOpenClawAgentDatabaseReadOnly(
            (opened) => {
              const query = liveForkHeadersQuery(opened.db);
              return everySession
                ? executeSqliteQuerySync(opened.db, query).rows
                : chunkItems(ids, 2_000).flatMap(
                    (chunk) =>
                      executeSqliteQuerySync(
                        opened.db,
                        query.where("window.session_id", "in", chunk),
                      ).rows,
                  );
            },
            { ...database, env },
          ),
        ),
      );
      const forks = new Set(
        rows.flatMap((row) =>
          row.event_json !== null && isInheritedHistoryHeader(JSON.parse(row.event_json))
            ? [row.session_id]
            : [],
        ),
      );
      for (const { marker: item, index } of group) {
        result[index] = forks.has(item.sessionId);
      }
    }
    return result;
  };

  const readFreshness = async (
    markers: readonly SqliteSessionFileMarker[],
    includeLastSeq = false,
  ) => {
    const result: Array<
      { mtimeMs: number; generation: string | null; cold: boolean; lastSeq?: number } | undefined
    > = Array(markers.length);
    for (const group of groupByStore(markers)) {
      const { marker } = group[0]!;
      const database = target(marker.agentId, marker.storePath);
      const ids = [...new Set(group.map((item) => item.marker.sessionId))];
      const rows = await readStore(marker.agentId, marker.storePath, () => {
        const read = withOpenClawAgentDatabaseReadOnly(
          (opened) => {
            const query = getSessionKysely(opened.db)
              .selectFrom("session_windows as window")
              .leftJoin(
                "transcript_rewrite_watermarks as rewrite",
                "rewrite.session_id",
                "window.session_id",
              )
              .leftJoin(
                "session_transcript_cold_archives as cold",
                "cold.session_id",
                "window.session_id",
              )
              .select([
                "window.session_id",
                "window.transcript_updated_at",
                "rewrite.generation",
                "cold.session_id as coldSessionId",
              ])
              .$if(includeLastSeq, (header) =>
                header.select((eb) => [
                  "cold.last_seq as coldLastSeq",
                  eb
                    .selectFrom("transcript_events as event")
                    .select("event.seq")
                    .whereRef("event.session_id", "=", "window.session_id")
                    .orderBy("event.seq", "desc")
                    .limit(1)
                    .as("lastSeq"),
                ]),
              );
            const scanAll =
              !includeLastSeq &&
              ids.length > 1 &&
              ids.length * 4 >=
                (executeSqliteQuerySync(
                  opened.db,
                  getSessionKysely(opened.db)
                    .selectFrom("session_windows")
                    .select((eb) => eb.fn.countAll<number>().as("count")),
                ).rows[0]?.count ?? 0);
            return scanAll
              ? executeSqliteQuerySync(opened.db, query).rows
              : chunkItems(ids, 2_000).flatMap(
                  (chunk) =>
                    executeSqliteQuerySync(opened.db, query.where("window.session_id", "in", chunk))
                      .rows,
                );
          },
          { ...database, env },
        );
        return sourceRows(read);
      });
      const bySession = new Map(rows.map((row) => [row.session_id, row]));
      for (const { marker: item, index } of group) {
        const row = bySession.get(item.sessionId);
        if (row) {
          const facts = {
            mtimeMs: row.transcript_updated_at ?? 0,
            generation: row.generation ?? null,
            cold: row.coldSessionId !== null,
            lastSeq: row.coldLastSeq ?? row.lastSeq ?? undefined,
          };
          result[index] = facts;
          transcriptFacts.set(transcriptKey(item), facts);
        }
      }
    }
    return result;
  };
  return {
    access,
    readFreshness,
    readLiveForks,
    async verifyReplay(
      marker: SqliteSessionFileMarker,
      maxSeq: number,
      rewrite: TranscriptRewrite,
      options?: { empty?: boolean; cold?: boolean },
    ): Promise<boolean> {
      const latest = await readHeader(marker);
      if (!latest) {
        return false;
      }
      const latestCold = latest.coldCount !== null;
      const latestMaxSeq = latestCold ? latest.coldLastSeq : latest.maxSeq;
      const expectCold = options?.cold ?? false;
      const expectEmpty = options?.empty ?? false;
      return (
        latestCold === expectCold &&
        (expectEmpty
          ? latestCold
            ? latest.coldCount === 0
            : latest.maxSeq === null
          : latestMaxSeq !== null && latestMaxSeq >= maxSeq) &&
        sameTranscriptRewrite(rewrite, latest)
      );
    },
    async refreshReplay(marker: SqliteSessionFileMarker) {
      const latest = await readHeader(marker);
      if (!latest) {
        return undefined;
      }
      const cold = latest.coldCount !== null;
      transcriptFacts.set(transcriptKey(marker), {
        generation: latest.generation,
        cold,
      });
      return {
        maxSeq: (cold ? latest.coldLastSeq : latest.maxSeq) ?? 0,
        mtimeMs: latest.mtimeMs ?? 0,
        generation: latest.generation,
        rewriteUpdatedAtMs: latest.rewriteUpdatedAtMs ?? undefined,
        empty: cold ? latest.coldCount === 0 : latest.maxSeq === null,
        cold,
      };
    },
    readFacts: (marker: SqliteSessionFileMarker) => transcriptFacts.get(transcriptKey(marker)),
  };
}
