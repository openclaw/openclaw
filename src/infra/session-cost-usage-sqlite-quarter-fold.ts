import type { DatabaseSync } from "node:sqlite";
import { runTranscriptSelectionScratchTransaction } from "../config/sessions/session-accessor.sqlite-archive-selection.js";
import { quarterUsageBucket, USAGE_COST_QUARTER_MS } from "./session-cost-usage-partitions.js";
import {
  appendSessionUsageRollupContribution,
  createSessionUsageRollupData,
  mergeSessionUsageRollupBucket,
  type SessionUsageRollupContribution,
  type SessionUsageRollupData,
} from "./session-cost-usage-rollup.js";

/** Replay exact groups in timestamp order, preserving billing order within each millisecond. */
export function createSqliteUsageQuarterFold(
  database: DatabaseSync,
  rollup: SessionUsageRollupData,
  checkProgress?: () => void,
) {
  // sqlite-allow-raw: the private scratch uses an external sort, not a durable report table.
  database.exec(
    "CREATE TABLE contribution (ordinal INTEGER PRIMARY KEY, ts INTEGER NOT NULL, facts TEXT NOT NULL)",
  );
  const insert = database.prepare("INSERT INTO contribution VALUES (?, ?, ?)"); // sqlite-allow-raw: scratch insert.
  let pending: Array<[number, number, string]> = [];
  let bytes = 0;
  let ordinal = 0;
  const flush = () => {
    if (pending.length !== 0) {
      runTranscriptSelectionScratchTransaction(database, () => {
        for (const row of pending) {
          insert.run(...row);
        }
      });
      pending = [];
      bytes = 0;
    }
  };
  return {
    add(this: void, contribution: SessionUsageRollupContribution) {
      if (contribution.timestamp === undefined) {
        appendSessionUsageRollupContribution(rollup, contribution);
        return;
      }
      const facts = JSON.stringify(contribution);
      pending.push([ordinal++, contribution.timestamp, facts]);
      bytes += facts.length;
      if (pending.length === 1024 || bytes >= 1024 * 1024) {
        flush();
      }
    },
    finish() {
      flush();
      // An append may start with already published quarter buckets. A new
      // contribution at the exact quarter boundary belongs to that same bucket;
      // later milliseconds must be added after it, as in a full partition fold.
      const exact = createSessionUsageRollupData();
      let currentMs: number | undefined;
      const flushExact = () => {
        if (currentMs === undefined) {
          return;
        }
        const bucket = exact.buckets[String(currentMs)]!;
        const quarter = Math.floor(currentMs / USAGE_COST_QUARTER_MS) * USAGE_COST_QUARTER_MS;
        const existing = rollup.buckets[String(quarter)];
        if (existing) {
          mergeSessionUsageRollupBucket(existing, bucket);
        } else {
          rollup.buckets[String(quarter)] = quarterUsageBucket(bucket);
        }
        delete exact.buckets[String(currentMs)];
      };
      let count = 0;
      const sorted = database.prepare("SELECT ts, facts FROM contribution ORDER BY ts, ordinal"); // sqlite-allow-raw: scratch sort.
      // SAFETY: the scratch schema writes a non-null integer ts and JSON text facts.
      for (const row of sorted.iterate() as Iterable<{ ts: number; facts: string }>) {
        if (count++ % 1024 === 0) {
          checkProgress?.();
        }
        if (row.ts !== currentMs) {
          flushExact();
          currentMs = row.ts;
          if (currentMs % USAGE_COST_QUARTER_MS === 0) {
            const key = String(currentMs);
            const existing = rollup.buckets[key];
            if (existing) {
              exact.buckets[key] = existing;
              delete rollup.buckets[key];
            }
          }
        }
        // SAFETY: add serialized a SessionUsageRollupContribution into facts.
        const contribution = JSON.parse(row.facts) as SessionUsageRollupContribution;
        appendSessionUsageRollupContribution(exact, contribution);
      }
      flushExact();
    },
  };
}
