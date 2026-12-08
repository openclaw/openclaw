/** Scribe checkpoints: per-source progress in the Knowledge store's own database, outside the vault's pages. */
import type { DatabaseSync } from "node:sqlite";
import {
  executeSqliteQuerySync,
  getNodeSqliteKysely,
  runSqliteImmediateTransactionSync,
} from "openclaw/plugin-sdk/sqlite-worker-runtime";
import type { Static } from "typebox";
import type {
  ScribeCheckpointInput,
  ScribeCheckpointOutput,
} from "./scribe-checkpoint-contract.js";
import type { StorageTables } from "./storage-tables.js";

type Input = Static<typeof ScribeCheckpointInput>;
type Output = Static<typeof ScribeCheckpointOutput>;
type Owner = { scope: string; agentId: string };

const PAGE = 200;
const DAY_MS = 86_400_000;
// Above every character a checkpoint key may contain, so `prefix + END` bounds a prefix read.
const END = "~";

// Midnight UTC after the given date, so an entry lasts through the day it names.
const endOfDay = (date: string) => Date.parse(`${date}T00:00:00Z`) + DAY_MS;

/** Read, record or remove one scribe's entries for one agent and scope. Expired entries are
 * never returned; a record also deletes that scribe's expired entries. */
export function scribeCheckpoint(
  db: DatabaseSync,
  owner: Owner,
  input: Input,
  now = Date.now(),
  page = PAGE,
): Output {
  const kysely = getNodeSqliteKysely<StorageTables>(db);
  const rows = () =>
    kysely
      .selectFrom("scribe_checkpoints_v1")
      .where("scope", "=", owner.scope)
      .where("agent_id", "=", owner.agentId)
      .where("scribe", "=", input.scribe);
  if (input.operation === "record") {
    if (!input.entries) {
      throw new Error("record needs entries.");
    }
    const entries = input.entries;
    const removed = runSqliteImmediateTransactionSync(db, () => {
      for (const entry of entries) {
        const expires = entry.expiresAt ? endOfDay(entry.expiresAt) : null;
        const state = JSON.stringify(entry.state);
        executeSqliteQuerySync(
          db,
          kysely
            .insertInto("scribe_checkpoints_v1")
            .values({
              scope: owner.scope,
              agent_id: owner.agentId,
              scribe: input.scribe,
              key: entry.key,
              state,
              updated_at: now,
              expires_at: expires,
            })
            .onConflict((oc) =>
              oc
                .columns(["scope", "agent_id", "scribe", "key"])
                .doUpdateSet({ state, updated_at: now, expires_at: expires }),
            ),
        );
      }
      const swept = executeSqliteQuerySync(
        db,
        kysely
          .deleteFrom("scribe_checkpoints_v1")
          .where("scope", "=", owner.scope)
          .where("agent_id", "=", owner.agentId)
          .where("scribe", "=", input.scribe)
          .where("expires_at", "<=", now),
      );
      return Number(swept.numAffectedRows ?? 0n);
    });
    // An entry recorded already past its date is swept in the same write.
    const recorded = entries.filter(
      (entry) => !entry.expiresAt || endOfDay(entry.expiresAt) > now,
    ).length;
    return { recorded, ...(removed ? { removed } : {}) };
  }
  if (input.operation === "remove") {
    if (!input.keys) {
      throw new Error("remove needs keys.");
    }
    const keys = input.keys;
    const result = executeSqliteQuerySync(
      db,
      kysely
        .deleteFrom("scribe_checkpoints_v1")
        .where("scope", "=", owner.scope)
        .where("agent_id", "=", owner.agentId)
        .where("scribe", "=", input.scribe)
        .where("key", "in", keys),
    );
    return { removed: Number(result.numAffectedRows ?? 0n) };
  }
  const live = rows()
    .select(["key", "state", "updated_at", "expires_at"])
    .where((eb) => eb.or([eb("expires_at", "is", null), eb("expires_at", ">", now)]));
  const show = (row: {
    key: string;
    state: string;
    updated_at: number;
    expires_at: number | null;
  }) => ({
    key: row.key,
    state: JSON.parse(row.state) as NonNullable<Output["entries"]>[number]["state"],
    updatedAt: new Date(row.updated_at).toISOString(),
    ...(row.expires_at !== null
      ? { expiresAt: new Date(row.expires_at - DAY_MS).toISOString().slice(0, 10) }
      : {}),
  });
  if (input.keys) {
    const found = executeSqliteQuerySync(db, live.where("key", "in", input.keys)).rows;
    return { entries: found.map(show) };
  }
  const prefix = input.prefix ?? "";
  let range = live.where("key", ">=", prefix).where("key", "<", prefix + END);
  if (input.after !== undefined) {
    range = range.where("key", ">", input.after);
  }
  const found = executeSqliteQuerySync(db, range.orderBy("key").limit(page + 1)).rows;
  const entries = found.slice(0, page).map(show);
  return { entries, ...(found.length > page ? { next: entries.at(-1)!.key } : {}) };
}
