import { isMainThread } from "node:worker_threads";
import type { DB } from "../state/openclaw-agent-db.generated.js";
import { chunkItems } from "../utils/chunk-items.js";
import {
  executeSqliteQuerySync,
  getNodeSqliteKysely,
  iterateSqliteQuerySync,
} from "./kysely-sync.js";
import {
  boundedUsagePayload,
  chargeUsagePayload,
  USAGE_CACHE_READ_BYTES,
} from "./session-cost-usage-expressions.js";
import {
  decodeUsageCostPartition,
  USAGE_COST_PARTITION_SCOPE,
  readUsageCostPartitionKey,
  usageCostPartitionKey,
  type UsageCostPartition,
} from "./session-cost-usage-partitions.js";
import {
  writeSessionUsageRowsInDatabase,
  type SessionUsageRowsWrite,
} from "./session-cost-usage-partitions.worker.js";
import {
  encodeUsageCostQuarters,
  USAGE_COST_QUARTER_SCOPE,
} from "./session-cost-usage-quarters.js";
import {
  decodeUsageCostRollupEnvelope,
  decodeUsageCostRollupFacts,
  USAGE_COST_ROLLUP_SCOPE,
  type UsageCostRollupEnvelope,
  type UsageCostRollupFacts,
} from "./session-cost-usage-rollup-codec.js";
import type { EngineConnection } from "./sql-connection.js";
import { withSqliteDatabaseWriteScope } from "./sqlite-database-admission.js";

type CacheDatabase = Pick<DB, "cache_entries">;

// Keys bind as one parameter each; stay well below SQLite and PostgreSQL limits.
const KEY_BATCH_SIZE = 2_000;

function assertUsageQuarterWorker(): void {
  if (isMainThread) {
    throw new Error("Usage quarter rows require the owning database worker");
  }
}

function monthKey(ms: number, fallback: string): string {
  return Number.isFinite(ms) ? `${new Date(ms).toISOString().slice(0, 7)}-01` : fallback;
}

export type UsageCostQuarterSnapshotEntry = {
  row: { key: string; valueJson: string; updatedAt: number; bodyBytes: number };
  /** Absent when the report rows carry the rollup facts; the envelope was not read. */
  envelope?: UsageCostRollupEnvelope;
  /** Validity and freshness facts: the envelope's, or the ones stored beside report rows. */
  facts?: UsageCostRollupFacts;
  /**
   * Validity and freshness already decided in SQL from the source's fact columns; the
   * envelope and facts were not read (`readSessionUsageSourceStatesInDatabase`).
   */
  checked?: { fresh: boolean; scannedAt: number };
  /** Present only when the caller asked for untimestamped usage. */
  body?: Uint8Array | null;
  /** Expected in-range months, each with its stored quarter row once paired with its partition. */
  months: Array<{ date: string; valueJson: string | null; blob: Uint8Array | null }>;
  missingMonths: number;
  /** Report table rows belong to this rollup update; months and body were not read. */
  currentRows?: true;
  /** The report rows' source id, with `currentRows`. */
  sourceId?: number;
};

/**
 * Requested rollups' partitions in the range's months, each paired with its quarter row
 * while both share `updated_at` (`null` otherwise: the month awaits its backfill).
 * Filter in SQLite so unrelated partition blobs never enter the worker heap.
 */
export function readUsageCostQuarterMonthsInDatabase(
  db: EngineConnection,
  params: {
    startMs: number;
    endMs: number;
    rollupKeys: readonly string[];
    budget: { remainingBytes: number };
  },
): Map<string, Pick<UsageCostQuarterSnapshotEntry, "months" | "missingMonths">> {
  const found = new Map<string, Pick<UsageCostQuarterSnapshotEntry, "months" | "missingMonths">>();
  if (params.rollupKeys.length === 0) {
    return found;
  }
  const startMonth = monthKey(params.startMs, "");
  const endMonth = monthKey(params.endMs, "\uffff");
  const query = getNodeSqliteKysely<CacheDatabase>(db)
    .selectFrom("cache_entries as p")
    .leftJoin("cache_entries as q", (join) =>
      join
        .on("q.scope", "=", USAGE_COST_QUARTER_SCOPE)
        .onRef("q.key", "=", "p.key")
        .onRef("q.updated_at", "=", "p.updated_at"),
    )
    .select((eb) => {
      // Partition keys are the quoted rollup key, ":" and the `YYYY-MM-01` month.
      const dateStart = eb(eb.fn<number>("length", ["p.key"]), "-", eb.val(9));
      const header = eb.fn<number>("octet_length", ["q.value_json"]);
      const body = eb.fn<number>("length", ["q.blob"]);
      return [
        eb
          .fn<string>("json_extract", [
            eb.fn<string>("substr", ["p.key", eb.val(1), eb(dateStart, "-", eb.val(2))]),
            eb.val("$"),
          ])
          .as("rollup_key"),
        eb.fn<string>("substr", ["p.key", dateStart]).as("date"),
        boundedUsagePayload(eb.ref("q.value_json"), header).as("value_json"),
        boundedUsagePayload(eb.ref("q.blob"), body).as("blob"),
        header.as("header_bytes"),
        body.as("body_bytes"),
      ];
    })
    .where("p.scope", "=", USAGE_COST_PARTITION_SCOPE)
    .where((eb) =>
      eb.or(
        params.rollupKeys.map((key) =>
          eb.and([
            eb("p.key", ">=", usageCostPartitionKey(key, startMonth)),
            eb("p.key", "<=", usageCostPartitionKey(key, endMonth)),
          ]),
        ),
      ),
    );
  for (const row of iterateSqliteQuerySync(db, query)) {
    chargeUsagePayload(params.budget, 2 * (row.header_bytes ?? 0) + (row.body_bytes ?? 0));
    let entry = found.get(row.rollup_key);
    if (!entry) {
      entry = { months: [], missingMonths: 0 };
      found.set(row.rollup_key, entry);
    }
    entry.months.push({ date: row.date, valueJson: row.value_json, blob: row.blob });
    if (row.value_json === null) {
      entry.missingMonths += 1;
    }
  }
  return found;
}

/** Rollup rows of the given keys, while each row keeps the observed `updated_at`. */
export function readUsageCostRollupRowsInDatabase(
  db: EngineConnection,
  rows: ReadonlyArray<{ key: string; updatedAt: number }>,
): Map<string, { valueJson: string; blob: Uint8Array | null }> {
  const kysely = getNodeSqliteKysely<CacheDatabase>(db);
  const observed = new Map(rows.map((row) => [row.key, row.updatedAt]));
  const found = new Map<string, { valueJson: string; blob: Uint8Array | null }>();
  for (const keys of chunkItems([...observed.keys()], KEY_BATCH_SIZE)) {
    const query = kysely
      .selectFrom("cache_entries")
      .select(["key", "value_json", "blob", "updated_at"])
      .where("scope", "=", USAGE_COST_ROLLUP_SCOPE)
      .where("key", "in", keys);
    for (const row of iterateSqliteQuerySync(db, query)) {
      if (observed.get(row.key) === row.updated_at && row.value_json !== null) {
        found.set(row.key, { valueJson: row.value_json, blob: row.blob });
      }
    }
  }
  return found;
}

/** Report sources keyed by rollup key, as `readSessionUsageSourcesInDatabase` returns them. */
type UsageReportSources = ReadonlyMap<
  string,
  { sourceId: number; updatedAt: number; facts: string | null }
>;

/**
 * Read rollup envelopes and their in-range quarter rows inside one read snapshot.
 * A quarter row counts only while its partition has the same `updated_at`.
 * With `reportSources`, a rollup whose report table rows belong to its current update is
 * marked `currentRows` instead; its quarter rows and body stay unread, and its envelope
 * too when the facts stored beside the rows answer validity and freshness.
 */
export function readUsageCostQuarterSnapshotInDatabase(
  db: EngineConnection,
  params: {
    filePaths: readonly string[];
    startMs: number;
    endMs: number;
    pricingFingerprint: string;
    includeBodies: boolean;
    reportSources?: UsageReportSources;
    windowBudget?: { remainingBytes: number };
    throwIfCancelled: () => void;
  },
): Map<string, UsageCostQuarterSnapshotEntry> {
  const kysely = getNodeSqliteKysely<CacheDatabase>(db);
  const startMonth = monthKey(params.startMs, "");
  const endMonth = monthKey(params.endMs, "\uffff");
  const requested = new Set(params.filePaths);
  const budget = params.windowBudget ?? { remainingBytes: USAGE_CACHE_READ_BYTES };
  const stored = params.windowBudget
    ? undefined
    : executeSqliteQuerySync(
        db,
        kysely
          .selectFrom("cache_entries")
          .select((eb) => eb.fn.countAll<number>().as("count"))
          .where("scope", "=", USAGE_COST_ROLLUP_SCOPE),
      ).rows[0]?.count;
  // Key probes cost several times a sequential read: scan the scopes when the report
  // asks for a large share of the cached sessions (the usual all-sessions overview).
  const scanShare = (count: number) => stored !== undefined && count * 4 >= stored;
  const entries = new Map<string, UsageCostQuarterSnapshotEntry>();
  const { reportSources } = params;
  if (reportSources?.size) {
    // Update times come from the index; the rollup values stay unread.
    for (const keys of scanShare(requested.size)
      ? [undefined]
      : chunkItems([...requested], KEY_BATCH_SIZE)) {
      const query = kysely
        .selectFrom("cache_entries")
        .select(["key", "updated_at"])
        .where("scope", "=", USAGE_COST_ROLLUP_SCOPE)
        .$if(keys !== undefined, (batch) => batch.where("key", "in", keys!));
      for (const row of iterateSqliteQuerySync(db, query)) {
        const source = requested.has(row.key) ? reportSources.get(row.key) : undefined;
        const facts =
          source?.updatedAt === row.updated_at
            ? decodeUsageCostRollupFacts(source.facts, source.updatedAt, params.pricingFingerprint)
            : undefined;
        if (facts) {
          entries.set(row.key, {
            row: { key: row.key, valueJson: "", updatedAt: row.updated_at, bodyBytes: 0 },
            facts,
            months: [],
            missingMonths: 0,
            currentRows: true,
            sourceId: source!.sourceId,
          });
        }
      }
    }
  }
  // Rollups answered by report rows never read their envelope or body.
  const unread = [...requested].filter((key) => !entries.has(key));
  const scan = scanShare(unread.length);
  const keyBatches = <T>(keys: readonly T[]) =>
    scan ? [undefined] : chunkItems(keys, KEY_BATCH_SIZE);
  const wanted = new Map<string, { entry: UsageCostQuarterSnapshotEntry; index: number }>();
  for (const keys of unread.length > 0 ? keyBatches(unread) : []) {
    params.throwIfCancelled();
    const query = kysely
      .selectFrom("cache_entries")
      .select(["key", "updated_at"])
      .select((eb) => {
        const header = eb.fn<number>("octet_length", ["value_json"]);
        const body = eb.fn<number>("coalesce", [eb.fn<number>("length", ["blob"]), eb.val(0)]);
        return [
          boundedUsagePayload(eb.ref("value_json"), header).as("value_json"),
          (params.includeBodies ? boundedUsagePayload(eb.ref("blob"), body) : eb.val(null)).as(
            "blob",
          ),
          header.as("header_bytes"),
          body.as("body_bytes"),
        ];
      })
      .where("scope", "=", USAGE_COST_ROLLUP_SCOPE)
      .$if(keys !== undefined, (batch) => batch.where("key", "in", keys!));
    for (const row of iterateSqliteQuerySync(db, query)) {
      if (!requested.has(row.key) || entries.has(row.key)) {
        continue;
      }
      chargeUsagePayload(
        budget,
        2 * (row.header_bytes ?? 0) + (params.includeBodies ? row.body_bytes : 0),
      );
      if (row.value_json === null) {
        continue;
      }
      const envelope = decodeUsageCostRollupEnvelope(row.value_json, params.pricingFingerprint);
      const entry: UsageCostQuarterSnapshotEntry = {
        row: {
          key: row.key,
          valueJson: row.value_json,
          updatedAt: row.updated_at,
          bodyBytes: row.body_bytes,
        },
        envelope,
        facts: envelope,
        ...(params.includeBodies ? { body: row.blob } : {}),
        months: [],
        missingMonths: 0,
      };
      entries.set(row.key, entry);
      const source = reportSources?.get(row.key);
      if (source?.updatedAt === row.updated_at) {
        entry.currentRows = true;
        entry.sourceId = source.sourceId;
        continue;
      }
      // Same bytes as usageCostPartitionKey, quoting the session key once.
      const prefix = `${JSON.stringify(row.key)}:`;
      for (const date of envelope?.projection?.dates ?? []) {
        if (date >= startMonth && date <= endMonth) {
          wanted.set(prefix + date, { entry, index: entry.months.length });
          entry.months.push({ date, valueJson: null, blob: null });
        }
      }
      entry.missingMonths = entry.months.length;
    }
  }
  for (const keys of wanted.size > 0 ? keyBatches([...wanted.keys()]) : []) {
    params.throwIfCancelled();
    const query = kysely
      .selectFrom("cache_entries as q")
      .innerJoin("cache_entries as p", (join) =>
        join
          .on("p.scope", "=", USAGE_COST_PARTITION_SCOPE)
          .onRef("p.key", "=", "q.key")
          .onRef("p.updated_at", "=", "q.updated_at"),
      )
      .select("q.key")
      .select((eb) => {
        const header = eb.fn<number>("octet_length", ["q.value_json"]);
        const body = eb.fn<number>("length", ["q.blob"]);
        return [
          boundedUsagePayload(eb.ref("q.value_json"), header).as("value_json"),
          boundedUsagePayload(eb.ref("q.blob"), body).as("blob"),
          header.as("header_bytes"),
          body.as("body_bytes"),
        ];
      })
      .where("q.scope", "=", USAGE_COST_QUARTER_SCOPE)
      .$if(keys !== undefined, (current) => current.where("q.key", "in", keys!))
      // Keys end with their month; skip other months before their blobs are read.
      .$if(keys === undefined, (current) =>
        current.where((eb) => {
          const month = eb.fn<string>("substr", [
            "q.key",
            eb(eb.fn<number>("length", ["q.key"]), "-", eb.val(9)),
          ]);
          return eb.and([eb(month, ">=", startMonth), eb(month, "<=", endMonth)]);
        }),
      );
    for (const row of iterateSqliteQuerySync(db, query)) {
      const target = wanted.get(row.key);
      if (!target) {
        continue;
      }
      chargeUsagePayload(budget, 2 * (row.header_bytes ?? 0) + (row.body_bytes ?? 0));
      target.entry.months[target.index] = {
        date: target.entry.months[target.index]!.date,
        valueJson: row.value_json,
        blob: row.blob,
      };
      target.entry.missingMonths -= 1;
    }
  }
  return entries;
}

function quarterPairsQuery(db: EngineConnection) {
  return getNodeSqliteKysely<CacheDatabase>(db)
    .selectFrom("cache_entries as p")
    .leftJoin("cache_entries as q", (join) =>
      join
        .on("q.scope", "=", USAGE_COST_QUARTER_SCOPE)
        .onRef("q.key", "=", "p.key")
        .onRef("q.updated_at", "=", "p.updated_at"),
    )
    .where("p.scope", "=", USAGE_COST_PARTITION_SCOPE);
}

/** Rollup ids whose partitions lack a paired quarter row (upgrade backfill or old-build writes). */
export function listUsageCostQuarterGapsInDatabase(
  db: EngineConnection,
  rollupIds?: readonly string[],
): Set<string> {
  const gaps = new Set<string>();
  const batches = rollupIds ? chunkItems([...new Set(rollupIds)], 100) : [undefined];
  for (const ids of batches) {
    const query = quarterPairsQuery(db)
      .select("p.key")
      .where("q.key", "is", null)
      .$if(ids !== undefined, (current) =>
        current.where((eb) =>
          eb.or(
            ids!.map((id) =>
              eb.and([
                eb("p.key", ">=", usageCostPartitionKey(id, "")),
                eb("p.key", "<=", usageCostPartitionKey(id, "\uffff")),
              ]),
            ),
          ),
        ),
      );
    for (const row of iterateSqliteQuerySync(db, query)) {
      gaps.add(readUsageCostPartitionKey(row.key).sessionFile);
    }
  }
  return gaps;
}

/** Months of one rollup whose quarter row is paired with the current partition. */
export function readUsageCostQuarterDatesInDatabase(
  db: EngineConnection,
  rollupId: string,
): Set<string> {
  const rows = executeSqliteQuerySync(
    db,
    quarterPairsQuery(db)
      .select("p.key")
      .where("q.key", "is not", null)
      .where("p.key", ">=", usageCostPartitionKey(rollupId, ""))
      .where("p.key", "<=", usageCostPartitionKey(rollupId, "\uffff")),
  ).rows;
  return new Set(rows.map((row) => readUsageCostPartitionKey(row.key).date));
}

export type UsageCostQuarterBackfillRow = {
  /** Partition key shared by the quarter row. */
  key: string;
  /** Partition header observed when the quarter row was derived. */
  partitionValueJson: string;
  valueJson: string;
  blob: Uint8Array<ArrayBuffer>;
};

/**
 * Derive missing quarter rows from a session's stored partitions, without a transcript
 * scan. `undefined` means a partition cannot be decoded and the session needs a rebuild.
 */
export function deriveUsageCostQuarterBackfill(
  rollupId: string,
  stored: { partitions: UsageCostPartition[]; quarterDates: ReadonlySet<string> } | undefined,
): UsageCostQuarterBackfillRow[] | undefined {
  const rows: UsageCostQuarterBackfillRow[] = [];
  for (const partition of stored?.partitions ?? []) {
    if (stored?.quarterDates.has(partition.date)) {
      continue;
    }
    const month = decodeUsageCostPartition(partition.valueJson, partition.blob);
    if (!month) {
      return undefined;
    }
    rows.push({
      key: usageCostPartitionKey(rollupId, partition.date),
      partitionValueJson: partition.valueJson,
      ...encodeUsageCostQuarters(partition.date, month),
    });
  }
  return rows;
}

/**
 * Add quarter rows derived from existing partitions. Each insert copies the
 * partition's `updated_at` and applies only while the partition header is the
 * one the worker decoded, so a concurrent rewrite is never paired with stale data.
 * Report table rows apply only while their rollup row keeps the observed `updated_at`.
 */
export function writeSessionCostUsageQuartersInDatabase(
  db: EngineConnection,
  input: {
    quarters: readonly UsageCostQuarterBackfillRow[];
    usage: readonly SessionUsageRowsWrite[];
  },
): boolean {
  assertUsageQuarterWorker();
  return withSqliteDatabaseWriteScope(db, [USAGE_COST_ROLLUP_SCOPE], () => {
    const kysely = getNodeSqliteKysely<CacheDatabase>(db);
    const current = input.usage.filter(
      (write) =>
        executeSqliteQuerySync(
          db,
          kysely
            .selectFrom("cache_entries")
            .select("key")
            .where("scope", "=", USAGE_COST_ROLLUP_SCOPE)
            .where("key", "=", write.rollupId)
            .where("updated_at", "=", write.updatedAt),
        ).rows.length > 0,
    );
    writeSessionUsageRowsInDatabase(db, current);
    for (const row of input.quarters) {
      executeSqliteQuerySync(
        db,
        kysely
          .insertInto("cache_entries")
          .columns(["scope", "key", "value_json", "blob", "expires_at", "updated_at"])
          .expression((eb) =>
            eb
              .selectFrom("cache_entries")
              .select((select) => [
                select.val(USAGE_COST_QUARTER_SCOPE).as("scope"),
                "key",
                select.val(row.valueJson).as("value_json"),
                select.val(row.blob).as("blob"),
                select.val(null).as("expires_at"),
                "updated_at",
              ])
              .where("scope", "=", USAGE_COST_PARTITION_SCOPE)
              .where("key", "=", row.key)
              .where("value_json", "=", row.partitionValueJson),
          )
          .onConflict((conflict) =>
            conflict.columns(["scope", "key"]).doUpdateSet((eb) => ({
              value_json: eb.ref("excluded.value_json"),
              blob: eb.ref("excluded.blob"),
              updated_at: eb.ref("excluded.updated_at"),
            })),
          ),
      );
    }
    return true;
  });
}
