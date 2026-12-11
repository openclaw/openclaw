import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../../infra/kysely-sync.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import { scopeLegacySessionKeyToAgent } from "../../routing/session-key.js";
import {
  insertSessionInboxRowsInDatabase,
  type SessionInboxInsert,
} from "../../sessions/session-inbox.kernel.js";
import { isCronRunSessionKey } from "../../sessions/session-key-utils.js";
import { tableExists } from "../../state/openclaw-state-db-schema-helpers.js";
import type { DB } from "../../state/openclaw-state-db.generated.js";
import type { DeliveryContext } from "../../utils/delivery-context.types.js";
import { resolveSubagentCompletionResultText } from "./completion/subagent-completion-result.js";
import { resolveRecordedRequester } from "./registry/subagent-child-owner-match.js";
import { subagentWorkerOutcomeStatus } from "./registry/subagent-lifecycle-events.js";
import {
  bindSubagentRunRecord,
  rowToSubagentRunRecord,
} from "./registry/subagent-registry.store.codec.js";
import type { SubagentRunRecord } from "./registry/subagent-registry.types.js";

/** Everything the deliverer needs, frozen at the terminal commit; the run row may retire first. */
export type SubagentCompletionInboxPayload = {
  runId: string;
  childSessionKey: string;
  childAgentId?: string;
  childSessionId?: string;
  requesterSessionKey: string;
  requesterAgentId?: string;
  requesterOrigin?: DeliveryContext;
  label: string;
  status: ReturnType<typeof subagentWorkerOutcomeStatus>;
  error?: string;
  result?: string;
  modelRouteChange?: string;
  startedAt?: number;
  endedAt?: number;
  spawnMode?: SubagentRunRecord["spawnMode"];
  completionTarget?: "parent";
};

/** A terminal run owes its requester one completion unless it was closed, killed or collected. */
export function owesSubagentCompletion(entry: SubagentRunRecord | null | undefined): boolean {
  return Boolean(
    entry &&
    entry.expectsCompletionMessage === true &&
    !entry.collect &&
    entry.execution.status === "terminal" &&
    typeof entry.execution.endedAt === "number" &&
    entry.pauseReason === undefined &&
    entry.suppressCompletionDelivery !== true &&
    entry.suppressAnnounceReason !== "steer-restart" &&
    !entry.killIntent &&
    // A provisional kill owes nothing until its confirmation publishes the settled row.
    !entry.killReconciliation &&
    // A cron run reads its children itself; nothing wakes it.
    !isCronRunSessionKey(entry.requesterSessionKey),
  );
}

/** The inbox lane for a requester: its agent-scoped session key. */
export function subagentCompletionInboxTarget(entry: {
  requesterSessionKey: string;
  requesterAgentId?: string;
}): string {
  return (
    scopeLegacySessionKeyToAgent({
      agentId: resolveRecordedRequester(entry),
      sessionKey: entry.requesterSessionKey,
    }) ?? entry.requesterSessionKey
  );
}

export function buildSubagentCompletionInboxRow(
  entry: SubagentRunRecord,
  state?: SessionInboxInsert["state"],
): SessionInboxInsert {
  const requesterAgentId = resolveRecordedRequester(entry) ?? "main";
  const terminalReply = entry.completion?.terminalReply;
  const payload: SubagentCompletionInboxPayload = {
    runId: entry.runId,
    childSessionKey: entry.childSessionKey,
    childAgentId: entry.childAgentId,
    childSessionId: entry.childSessionIdentity?.sessionId,
    requesterSessionKey: entry.requesterSessionKey,
    requesterAgentId: entry.requesterAgentId,
    requesterOrigin: entry.requesterOrigin,
    label: entry.label?.trim() || entry.taskName?.trim() || entry.task?.trim() || "task",
    status: subagentWorkerOutcomeStatus(entry.endedReason, entry.execution.outcome),
    error: entry.execution.outcome?.error,
    result: resolveSubagentCompletionResultText(entry),
    modelRouteChange:
      terminalReply?.disposition === "visible" ? terminalReply.modelRouteChange : undefined,
    startedAt: entry.execution.startedAt,
    endedAt: entry.execution.endedAt,
    spawnMode: entry.spawnMode,
    completionTarget: entry.completionTarget,
  };
  return {
    targetAgentId: requesterAgentId,
    targetSessionKey: subagentCompletionInboxTarget(entry),
    kind: "subagent_completion",
    idempotencyKey: `subagent:${entry.runId}:${entry.delivery?.generation ?? 1}`,
    payload,
    ...(state ? { state } : {}),
  };
}

/** Rows a registry write moves into an owed completion; the worker inserts them with the write. */
export function collectSubagentCompletionInboxRows(
  postimages: ReadonlyMap<string, SubagentRunRecord | null>,
  previous: ReadonlyMap<string, SubagentRunRecord>,
): SessionInboxInsert[] {
  // Cleanup closes delivery to not_required; only a still-pending terminal row is newly owed.
  const owed = (entry: SubagentRunRecord | null | undefined) =>
    owesSubagentCompletion(entry) && entry?.delivery?.status === "pending";
  return [...postimages].flatMap(([runId, row]) =>
    row && owed(row) && !owed(previous.get(runId)) ? [buildSubagentCompletionInboxRow(row)] : [],
  );
}

type ImportDatabase = Pick<DB, "subagent_runs" | "delivery_queue_entries">;
const LEGACY_OWED_STATUSES = new Set(["pending", "in_progress", "failed", "suspended"]);

/**
 * Boot import of completions an older build left owed on run rows. Moves each into the inbox
 * (insert-or-ignore by key), closes the row's legacy delivery and drops its session-queue row.
 */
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
    const consumed = delivery.requesterDelivery?.state === "consumed";
    const owesWake =
      entry.requesterSettleWake !== undefined &&
      !entry.requesterSettleWake.pauseNotice &&
      (delivery.status === "delivered" || consumed);
    const owed = LEGACY_OWED_STATUSES.has(delivery.status) && !consumed;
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
  for (const { entry } of moved) {
    const closed = bindSubagentRunRecord({
      ...entry,
      delivery: { status: "not_required" },
      requesterSettleWake: undefined,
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
    context: import("../../state/worker-operation-registry.js").WorkerWriteOperationContext,
  ) => context.write(({ db }) => importLegacySubagentCompletionsInDatabase(db)),
};
