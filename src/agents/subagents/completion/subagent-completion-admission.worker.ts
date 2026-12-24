import { isDeepStrictEqual } from "node:util";
import {
  bindDeliveryQueueEntry,
  loadDeliveryQueueEntryInDatabase,
  upsertBoundDeliveryQueueEntryInDatabase,
} from "../../../infra/delivery-queue-sqlite-bound.js";
import {
  getDeliveryQueueEntryOwnersInDatabase,
  type DeliveryQueueStoredStatus,
} from "../../../infra/delivery-queue-sqlite.kernel.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../../../infra/kysely-sync.js";
import {
  SESSION_DELIVERY_QUEUE_NAME,
  type QueuedSessionDelivery,
} from "../../../infra/session-delivery-queue.records.js";
import type { EngineConnection } from "../../../infra/sql-connection.js";
import {
  deferCapturedSqliteWorkerCommitReceipt,
  deferSqliteWorkerCommitReceipt,
  requestSqliteWorkerOperationAdmission,
} from "../../../infra/sqlite-worker-operation-admission.js";
import { captureSqliteWorkerCommitReceipt } from "../../../infra/sqlite-worker-operation-settlement.js";
import { getSqliteWorkerStateContext } from "../../../infra/sqlite-worker-state-context.js";
import { createSqliteWorkerTransferOwner } from "../../../infra/sqlite-worker-transfer.js";
import type { DB } from "../../../state/openclaw-state-db.generated.js";
import {
  runOpenClawStateWriteTransaction,
  type OpenClawStateDatabase,
} from "../../../state/openclaw-state-db.js";
import type {
  WorkerOperationHandlers,
  WorkerWriteOperationContext,
} from "../../../state/worker-operation-registry.js";
import {
  bindSubagentRunRecord,
  rowToSubagentRunRecord,
} from "../registry/subagent-registry.store.codec.js";
import { writeSubagentRunValuesInDatabase } from "../registry/subagent-registry.store.kernel.js";
import { readSubagentRunRow } from "../registry/subagent-registry.store.sqlite.js";
import type { SubagentRunRecord } from "../registry/subagent-registry.types.js";
import {
  compareSubagentRunGeneration,
  isSubagentRunGenerationCandidate,
} from "../registry/subagent-run-generation.js";
import {
  decodeSubagentCompletionRecord,
  mutateSubagentCompletionInDatabase,
} from "./subagent-completion-mutation.kernel.js";
import type {
  SubagentCompletionMutation,
  SubagentCompletionMutationResult,
  SubagentCompletionRecord,
} from "./subagent-completion-mutation.types.js";

const query = (db: EngineConnection) => getNodeSqliteKysely<Pick<DB, "subagent_runs">>(db);

function transferRequesterReceipt(
  database: OpenClawStateDatabase,
  writeId: string,
  serialized: Uint8Array,
): undefined {
  const transfer = createSqliteWorkerTransferOwner();
  const kind = "requester-completion";
  const handle = transfer.start([{ kind, serialized }].values(), { kinds: [kind] });
  try {
    for (;;) {
      const frame = transfer.next(handle.id);
      if (frame.done) {
        deferSqliteWorkerCommitReceipt(database.db, { kind, writeId, transferId: handle.id });
      }
      requestSqliteWorkerOperationAdmission(
        {
          stage: frame.done ? "commit" : "transaction",
          facts: { kind, writeId, transfer: { handle, frames: [frame] } },
        },
        !frame.done && frame.bytes.buffer instanceof ArrayBuffer ? [frame.bytes.buffer] : [],
      );
      if (frame.done) {
        return;
      }
    }
  } finally {
    transfer.cancel();
  }
}

function commitCompletionWrite<T extends object, Transferred = never>(
  input: { writeId: string },
  database: OpenClawStateDatabase,
  operationLabel: string,
  mutate: () => T,
  transfer?: (serialized: Uint8Array) => Transferred,
): (T & { writeId: string }) | Transferred {
  const { writeId } = input;
  return runOpenClawStateWriteTransaction(
    () => {
      requestSqliteWorkerOperationAdmission({ stage: "transaction", facts: writeId });
      const receipt = { writeId, ...mutate() };
      const captured = transfer && captureSqliteWorkerCommitReceipt(receipt);
      if (transfer && captured?.kind === "oversized") {
        return transfer(captured.serialized);
      }
      requestSqliteWorkerOperationAdmission({ stage: "commit", facts: writeId });
      if (captured?.kind === "inline") {
        deferCapturedSqliteWorkerCommitReceipt(database.db, captured);
      } else {
        deferSqliteWorkerCommitReceipt(database.db, receipt);
      }
      return receipt;
    },
    { database, path: database.path, env: getSqliteWorkerStateContext().environment },
    { operationLabel },
  );
}

/** The shared-state worker owns queue insertion and its exact native completion owner. */
function admitSubagentCompletionInWorker(
  input: {
    writeId: string;
    queueEntry: QueuedSessionDelivery;
    expected: SubagentRunRecord;
    subagent: SubagentRunRecord;
  },
  database: OpenClawStateDatabase,
): {
  writeId: string;
  claimed: boolean;
  status: DeliveryQueueStoredStatus;
  record: SubagentCompletionRecord;
} {
  const { expected, subagent, queueEntry } = input;
  const owner = queueEntry.kind === "agentTurn" ? queueEntry.owner : undefined;
  const delivery = subagent.delivery;
  if (
    !owner ||
    owner.kind !== "subagent_completion" ||
    owner.runId !== subagent.runId ||
    subagent.runId !== expected.runId ||
    owner.generation !== delivery?.generation ||
    owner.deadlineAt !== delivery.deadlineAt ||
    queueEntry.id !== delivery.queueId
  ) {
    throw new Error("subagent completion admission records do not share one owner generation");
  }
  const boundQueue = bindDeliveryQueueEntry({
    queueName: SESSION_DELIVERY_QUEUE_NAME,
    entry: queueEntry,
    insertOnly: true,
  });
  const boundSubagent = bindSubagentRunRecord(subagent);
  return commitCompletionWrite(input, database, "subagent completion delivery admission", () => {
    const originalRow = readSubagentRunRow(database, expected.runId);
    const current = originalRow && rowToSubagentRunRecord(originalRow);
    if (
      !originalRow ||
      !current ||
      compareSubagentRunGeneration(current, expected) !== 0 ||
      current.childSessionKey !== expected.childSessionKey ||
      current.requesterSessionKey !== expected.requesterSessionKey ||
      current.requesterStorePath !== expected.requesterStorePath
    ) {
      throw new Error("subagent completion owner changed before admission");
    }
    const siblings = executeSqliteQuerySync(
      database.db,
      query(database.db)
        .selectFrom("subagent_runs")
        .selectAll()
        .where("child_session_key", "=", expected.childSessionKey),
    ).rows;
    for (const row of siblings) {
      const candidate = rowToSubagentRunRecord(row);
      if (
        !candidate ||
        (isSubagentRunGenerationCandidate(
          candidate,
          expected.childSessionKey,
          expected.childAgentId,
        ) &&
          compareSubagentRunGeneration(candidate, expected) > 0)
      ) {
        throw new Error("subagent completion owner was replaced before admission");
      }
    }
    const claimed = upsertBoundDeliveryQueueEntryInDatabase(boundQueue, database);
    const status = claimed
      ? "pending"
      : (getDeliveryQueueEntryOwnersInDatabase(
          database,
          [SESSION_DELIVERY_QUEUE_NAME],
          queueEntry.id,
        ).get(SESSION_DELIVERY_QUEUE_NAME)?.status ?? "pending");
    if (claimed) {
      writeSubagentRunValuesInDatabase(database, [boundSubagent], []);
    } else {
      // The namespace owns this payload; a duplicate may acknowledge only its original generation.
      const existing = loadDeliveryQueueEntryInDatabase(
        database,
        SESSION_DELIVERY_QUEUE_NAME,
        queueEntry.id,
        // SAFETY: The exact session queue namespace is written only with its typed delivery payload.
      ) as QueuedSessionDelivery | null;
      const existingOwner = existing?.kind === "agentTurn" ? existing.owner : undefined;
      if (
        !existingOwner ||
        existingOwner.kind !== owner.kind ||
        existingOwner.runId !== owner.runId ||
        existingOwner.taskId !== owner.taskId ||
        existingOwner.generation !== owner.generation ||
        existingOwner.deadlineAt !== owner.deadlineAt ||
        existing?.sessionKey !== queueEntry.sessionKey ||
        (existing.kind === "agentTurn" &&
          queueEntry.kind === "agentTurn" &&
          !isDeepStrictEqual(existing.requesterBinding, queueEntry.requesterBinding)) ||
        (current.delivery?.generation ?? 1) !== owner.generation ||
        (status === "pending" &&
          (current.delivery?.queueId !== queueEntry.id ||
            current.delivery.deadlineAt !== owner.deadlineAt))
      ) {
        throw new Error(`session delivery queue conflict for ${queueEntry.id}`);
      }
    }
    return {
      claimed,
      status,
      record: decodeSubagentCompletionRecord(claimed ? boundSubagent : originalRow),
    };
  });
}

function mutateSubagentCompletionInWorker(
  input: {
    writeId: string;
    mutation: SubagentCompletionMutation;
  },
  database: OpenClawStateDatabase,
): (SubagentCompletionMutationResult & { writeId: string }) | undefined {
  return commitCompletionWrite(
    input,
    database,
    "subagent completion " + input.mutation.kind,
    () => mutateSubagentCompletionInDatabase(database, input.mutation),
    input.mutation.kind === "requesterBatch" || input.mutation.kind === "requesterWake"
      ? (serialized) => transferRequesterReceipt(database, input.writeId, serialized)
      : undefined,
  );
}

export const subagentCompletionDeliveryOperations = {
  "sessionDelivery.mutateSubagentCompletion": (
    input: Parameters<typeof mutateSubagentCompletionInWorker>[0],
    { open },
  ) => mutateSubagentCompletionInWorker(input, open()),
  "sessionDelivery.admitSubagentCompletion": (
    input: Parameters<typeof admitSubagentCompletionInWorker>[0],
    { open },
  ) => admitSubagentCompletionInWorker(input, open()),
} satisfies WorkerOperationHandlers<WorkerWriteOperationContext>;
