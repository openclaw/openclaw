import { engineUnboundedRowLimit } from "../../infra/database-engine/row-limit.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
  sqliteStringSet,
} from "../../infra/kysely-sync.js";
import { isPostgresSqlConnection, type EngineConnection } from "../../infra/sql-connection.js";
import type { DB } from "../../state/openclaw-state-db.generated.js";
import { INGRESS_QUEUE_CAP_DROP_REASONS } from "./ingress-queue-cap-drop.js";
import type { ChannelIngressQueuePruneOptions } from "./ingress-queue.types.js";

type PruneInput = {
  queueName: string;
  options: Omit<ChannelIngressQueuePruneOptions, "protectIds"> & { protectIds?: string[] };
  now: number;
};

const PRUNE_PAGE_SIZE = 500;

function prunePolicies(input: PruneInput) {
  return [
    {
      status: "pending",
      column: "updated_at",
      ttl: input.options.pendingTtlMs,
      max: input.options.pendingMaxEntries,
    },
    {
      status: "completed",
      column: "completed_at",
      ttl: input.options.completedTtlMs,
      max: input.options.completedMaxEntries,
    },
    {
      status: "failed",
      column: "failed_at",
      ttl: input.options.failedTtlMs,
      max: input.options.failedMaxEntries,
      policyDrops: false,
    },
    {
      status: "failed",
      column: "failed_at",
      ttl: undefined,
      max: input.options.failedMaxEntries,
      policyDrops: true,
    },
  ] as const;
}

export function hasChannelIngressPruneCandidates(db: EngineConnection, input: PruneInput): boolean {
  const kysely = getNodeSqliteKysely<Pick<DB, "channel_ingress_events">>(db);
  for (const policy of prunePolicies(input)) {
    // Count both kinds of failed rows together. Only the writer needs to distinguish
    // policy drops or protected IDs, which can only reduce the number of removals.
    if (policy.status === "failed" && policy.policyDrops) {
      continue;
    }
    const rows = kysely
      .selectFrom("channel_ingress_events")
      .select("status")
      .where("queue_name", "=", input.queueName)
      .where("status", "=", policy.status)
      .limit(1);
    if (
      policy.max !== undefined &&
      executeSqliteQueryTakeFirstSync(db, rows.offset(Math.max(0, Math.floor(policy.max))))
    ) {
      return true;
    }
    if (
      policy.ttl !== undefined &&
      executeSqliteQueryTakeFirstSync(db, rows.where(policy.column, "<", input.now - policy.ttl))
    ) {
      return true;
    }
  }
  return false;
}

export function pruneChannelIngressInDatabase(db: EngineConnection, input: PruneInput): number {
  const kysely = getNodeSqliteKysely<Pick<DB, "channel_ingress_events">>(db);
  const protectedIds = (input.options.protectIds ?? []).map((id) => id.trim()).filter(Boolean);
  const protectedMaxIds = protectedIds.filter((id) => id.isWellFormed());
  let deleted = 0;
  for (const policy of prunePolicies(input)) {
    if (policy.ttl !== undefined) {
      let query = kysely
        .deleteFrom("channel_ingress_events")
        .where("queue_name", "=", input.queueName)
        .where("status", "=", policy.status)
        .where(policy.column, "<", input.now - policy.ttl);
      if (protectedIds.length) {
        query = query.where("event_id", "not in", protectedIds);
      }
      deleted += Number(executeSqliteQuerySync(db, query).numAffectedRows ?? 0n);
    }
    if (policy.max === undefined) {
      continue;
    }
    let overflow = kysely
      .selectFrom("channel_ingress_events")
      .select("event_id")
      .where("queue_name", "=", input.queueName)
      .where("status", "=", policy.status)
      .orderBy("updated_at", "desc")
      .orderBy("event_id", "desc")
      .limit(engineUnboundedRowLimit(db))
      .offset(Math.max(0, Math.floor(policy.max)));
    if (policy.status === "failed") {
      overflow = overflow.where((eb) =>
        policy.policyDrops
          ? eb("failed_reason", "in", INGRESS_QUEUE_CAP_DROP_REASONS)
          : eb.or([
              eb("failed_reason", "is", null),
              eb("failed_reason", "not in", INGRESS_QUEUE_CAP_DROP_REASONS),
            ]),
      );
    }
    let candidates = kysely
      .selectFrom(overflow.as("overflow"))
      .select("event_id")
      .limit(PRUNE_PAGE_SIZE);
    if (protectedMaxIds.length) {
      candidates = candidates.where("event_id", "not in", sqliteStringSet(protectedMaxIds));
    }
    const query = kysely
      .deleteFrom("channel_ingress_events")
      .where("queue_name", "=", input.queueName)
      .where("status", "=", policy.status)
      .where("event_id", "in", candidates);
    while (true) {
      const removed = Number(executeSqliteQuerySync(db, query).numAffectedRows ?? 0n);
      deleted += removed;
      if (!removed || (removed < PRUNE_PAGE_SIZE && !isPostgresSqlConnection(db))) {
        break;
      }
    }
  }
  return deleted;
}
