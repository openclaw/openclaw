import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../../infra/kysely-sync.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import { insertSessionInboxRowsInDatabase } from "../../sessions/session-inbox.kernel.js";
import { tableExists } from "../../state/openclaw-state-db-schema-helpers.js";
import type { DB } from "../../state/openclaw-state-db.generated.js";
import type { WorkerWriteOperationContext } from "../../state/worker-operation-registry.js";
import {
  bindSubagentRunRecord,
  rowToSubagentRunRecord,
} from "./registry/subagent-registry.store.codec.js";
import type { SubagentRunRecord } from "./registry/subagent-registry.types.js";
import {
  buildSubagentCompletionInboxRow,
  owesSubagentCompletion,
} from "./subagent-completion-inbox.kernel.js";

type ImportDatabase = Pick<DB, "subagent_runs" | "delivery_queue_entries">;
const LEGACY_OWED_STATUSES = new Set(["pending", "in_progress", "failed", "suspended"]);

export function importLegacySubagentCompletionsInDatabase(db: EngineConnection): number {
  if (!tableExists(db, "subagent_runs")) {
    return 0;
  }
  const kysely = getNodeSqliteKysely<ImportDatabase>(db);
  const moved: { entry: SubagentRunRecord; state: "pending" | "appended" }[] = [];
  for (const row of executeSqliteQuerySync(db, kysely.selectFrom("subagent_runs").selectAll())
    .rows) {
    const entry = rowToSubagentRunRecord(row);
    const delivery = entry?.delivery;
    if (!entry || !delivery || entry.endedReason === "subagent-killed") {
      continue;
    }
    // Only a consumed requester-input receipt proves the requester already ran on the result.
    const consumed = delivery.requesterDelivery?.state === "consumed";
    const owesWake =
      entry.requesterSettleWake !== undefined &&
      !entry.requesterSettleWake.pauseNotice &&
      (delivery.status === "delivered" || consumed);
    const owed = (LEGACY_OWED_STATUSES.has(delivery.status) || owesWake) && !consumed;
    if ((owed || owesWake) && owesSubagentCompletion(entry)) {
      moved.push({ entry, state: owed ? "pending" : "appended" });
    }
  }
  if (moved.length === 0) {
    return 0;
  }
  insertSessionInboxRowsInDatabase(
    db,
    moved.map(({ entry, state }) => buildSubagentCompletionInboxRow(entry, state)),
  );
  for (const { entry, state } of moved) {
    // A wake still owed keeps its cohort facts; its continuation drains the imported row.
    const closed = bindSubagentRunRecord({
      ...entry,
      delivery: { status: "not_required" },
      requesterSettleWake: state === "pending" ? entry.requesterSettleWake : undefined,
    });
    executeSqliteQuerySync(
      db,
      kysely
        .updateTable("subagent_runs")
        .set({ payload_json: closed.payload_json })
        .where("run_id", "=", entry.runId),
    );
  }
  if (tableExists(db, "delivery_queue_entries")) {
    const runIds = new Set(moved.map(({ entry }) => entry.runId));
    const queued = executeSqliteQuerySync(
      db,
      kysely
        .selectFrom("delivery_queue_entries")
        .select(["id", "entry_json"])
        .where("queue_name", "=", "session"),
    ).rows.filter((row) => {
      const parsed: unknown = JSON.parse(row.entry_json);
      const owner = isRecord(parsed) && isRecord(parsed.owner) ? parsed.owner : undefined;
      return owner?.kind === "subagent_completion" && runIds.has(String(owner.runId));
    });
    if (queued.length > 0) {
      executeSqliteQuerySync(
        db,
        kysely
          .deleteFrom("delivery_queue_entries")
          .where("queue_name", "=", "session")
          .where(
            "id",
            "in",
            queued.map((row) => row.id),
          ),
      );
    }
  }
  return moved.length;
}

export const subagentInboxOperations = {
  "subagentInbox.importLegacy": (
    _input: Record<string, never>,
    context: WorkerWriteOperationContext,
  ) => context.write(({ db }) => importLegacySubagentCompletionsInDatabase(db)),
};
