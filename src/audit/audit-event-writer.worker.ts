import { assertTransactionUsable } from "../infra/sqlite-transaction.js";
import { runOpenClawStateWriteTransaction } from "../state/openclaw-state-db.js";
import { isOpenClawStateWriteContentionError } from "../state/openclaw-state-ownership.js";
import type {
  WorkerOperationHandlers,
  WorkerOperations,
} from "../state/worker-operation-registry.js";
import { listAuditEventsInDatabase } from "./audit-event-read.kernel.js";
import {
  pruneExpiredAuditEventsInDatabase,
  recordAuditEventInDatabase,
  recordAuditRunInDatabase,
} from "./audit-event-store.js";
import type { AuditEventListQuery } from "./audit-event-types.js";
import { isOutboundMessageProgressInput } from "./audit-event-types.js";
import {
  formatAuditWriterError,
  formatAuditWriterRequestError,
} from "./audit-event-writer.errors.js";
import type { AuditWriterRequest, AuditWriterResult } from "./audit-event-writer.types.js";
import {
  pruneExecutionDecisionFactsAfterBatchInDatabase,
  pruneExpiredExecutionDecisionFactsInDatabase,
  recordExecutionDecisionFactInDatabase,
} from "./execution-decision-facts.js";
import { processExecutionDecisionWorkInDatabase } from "./execution-decision-work.js";
import {
  processExecutionIdentityAdmissionWorkInDatabase,
  pruneExpiredExecutionIdentityContextsInDatabase,
} from "./execution-identity-context.js";
import {
  pruneExpiredOutboundMessageProgressInDatabase,
  recordOutboundMessageProgressInDatabase,
} from "./message-delivery-progress-store.js";

class DeferredDecisionPruneError extends Error {}

function executeAuditAttempt(
  execute: () => AuditWriterResult,
  formatError: (error: unknown) => string,
): AuditWriterResult {
  try {
    return execute();
  } catch (error) {
    if (isOpenClawStateWriteContentionError(error)) {
      return { status: "retry" };
    }
    return { status: "settled", error: formatError(error) };
  }
}

export const auditOperations = {
  "audit.events.list": (input: AuditEventListQuery, { open }) =>
    listAuditEventsInDatabase(open().db, input),
  "audit.writer.prune": (_input: undefined, context) => {
    const results: AuditWriterResult[] = [];
    for (const maintenance of [
      pruneExpiredAuditEventsInDatabase,
      pruneExpiredExecutionIdentityContextsInDatabase,
      pruneExpiredExecutionDecisionFactsInDatabase,
      pruneExpiredOutboundMessageProgressInDatabase,
    ]) {
      const result = executeAuditAttempt(
        () => ({
          status: "settled",
          deleted: maintenance({
            database: { ...context.stateOptions(), database: context.open() },
          }),
        }),
        formatAuditWriterError,
      );
      results.push(result);
      if (result.status === "retry") {
        break;
      }
    }
    return results;
  },
  "audit.writer.process": (requests: AuditWriterRequest[], context) => {
    if (requests.length === 0) {
      return [];
    }
    try {
      const database = { ...context.stateOptions(), database: context.open() };
      const batched = requests.length > 1;
      const plainBatch =
        batched &&
        requests.every(
          (request) => request.type === "record-event" && request.input.kind !== "message",
        );
      const runBatch = (deferDecisionPrune: boolean): AuditWriterResult[] => {
        const batchResults: AuditWriterResult[] = [];
        let decisionInsertedCount = 0;
        let decisionMinOccurredAt = Number.POSITIVE_INFINITY;
        const batchDatabase = deferDecisionPrune ? { ...database, deferPrune: true } : database;
        for (const request of requests) {
          const result = executeAuditAttempt(
            () => {
              if (request.type === "record-event") {
                if (isOutboundMessageProgressInput(request.input)) {
                  recordOutboundMessageProgressInDatabase(request.input, database);
                } else {
                  recordAuditEventInDatabase(request.input, database, request.eventId, plainBatch);
                }
              } else if (request.type === "record-run") {
                recordAuditRunInDatabase(request.start, request.finish, database, request.eventIds);
              } else if (request.type === "record-execution-identity") {
                processExecutionIdentityAdmissionWorkInDatabase(request.work, database);
              } else if (request.type === "record-execution-decision-work") {
                if (
                  processExecutionDecisionWorkInDatabase(request.work, batchDatabase) === "inserted"
                ) {
                  decisionInsertedCount += 1;
                  decisionMinOccurredAt = Math.min(
                    decisionMinOccurredAt,
                    request.work.receipt.occurredAt,
                  );
                }
              } else {
                if (
                  recordExecutionDecisionFactInDatabase(request.receipt, batchDatabase) ===
                  "inserted"
                ) {
                  decisionInsertedCount += 1;
                  decisionMinOccurredAt = Math.min(
                    decisionMinOccurredAt,
                    request.receipt.occurredAt,
                  );
                }
              }
              return { status: "settled" };
            },
            (error) => formatAuditWriterRequestError(request, error),
          );
          assertTransactionUsable(database.database.db);
          if (batched && !database.database.db.isTransaction) {
            throw new Error("Audit batch transaction was rolled back");
          }
          batchResults.push(result);
          if (result.status === "retry") {
            break;
          }
        }
        if (deferDecisionPrune && decisionInsertedCount > 0 && database.database.db.isTransaction) {
          try {
            pruneExecutionDecisionFactsAfterBatchInDatabase(
              database.database.db,
              decisionInsertedCount,
              decisionMinOccurredAt,
            );
          } catch (error) {
            if (isOpenClawStateWriteContentionError(error)) {
              throw error;
            }
            throw new DeferredDecisionPruneError("Deferred decision fact prune failed", {
              cause: error,
            });
          }
        }
        return batchResults;
      };
      if (!batched) {
        return runBatch(false);
      }
      try {
        return runOpenClawStateWriteTransaction(() => runBatch(true), database);
      } catch (error) {
        if (error instanceof DeferredDecisionPruneError) {
          return runOpenClawStateWriteTransaction(() => runBatch(false), database);
        }
        throw error;
      }
    } catch (error) {
      return isOpenClawStateWriteContentionError(error)
        ? [{ status: "retry" as const }]
        : requests.map((request) => ({
            status: "settled" as const,
            error: formatAuditWriterRequestError(request, error),
          }));
    }
  },
} satisfies WorkerOperationHandlers;

export type AuditWorkerOperations = WorkerOperations<typeof auditOperations>;
export type AuditWriterOperations = Pick<
  AuditWorkerOperations,
  "audit.writer.process" | "audit.writer.prune"
>;
