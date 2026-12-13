import {
  readSessionPendingInputWorkerReceipt,
  runWithSessionPendingInputWorkerCustody,
} from "../../config/sessions/session-accessor.sqlite-pending-inputs.js";
import {
  resolveSqliteTranscriptScope,
  toDatabaseOptions,
} from "../../config/sessions/session-accessor.sqlite-scope.js";
import type {
  SessionPendingInputWorkerFacts,
  SessionPendingInputWorkerReceipt,
} from "../../config/sessions/session-pending-input.types.js";
import type { InternalSessionEntry as SessionEntry } from "../../config/sessions/types.js";
import { runSqliteReadSnapshotSync } from "../../infra/sqlite-transaction.js";
import { bindSqliteWorkerDatabase } from "../../infra/sqlite-worker-binding.js";
import type { SqliteWorkerBackend } from "../../infra/sqlite-worker-contract.js";
import type { SqliteWorkerDatabaseContext } from "../../infra/sqlite-worker-database-context.js";
import { getSqliteWorkerStateContext } from "../../infra/sqlite-worker-state-context.js";
import { runOpenClawAgentWriteTransaction } from "../../state/openclaw-agent-db.js";
import { readTranscriptMessageIdempotencyKey } from "../session-transcript-entry-message.js";
import type { PreparedTranscriptCommit } from "./transcript-commit-policy.js";
import {
  applyPreparedTranscriptCommit,
  prepareTranscriptCommit,
} from "./transcript-commit.kernel.js";
import type {
  ApplyTranscriptCommitResult,
  CommittedAgentMessage,
  TranscriptCommitInput,
} from "./transcript-commit.types.js";

export type WorkerTranscriptOperations = {
  "transcript.prepare": {
    input: TranscriptCommitInput;
    output: ApplyTranscriptCommitResult;
  };
  "transcript.commit": {
    input: {
      messages: readonly CommittedAgentMessage[];
      /** Pending inputs these rows consume in the same transaction, by idempotency key. */
      custody?: readonly WorkerTranscriptCustody[];
    };
    output: {
      result: ApplyTranscriptCommitResult;
      projectionNeedsReconcile: boolean;
      entry?: SessionEntry;
      custody?: { idempotencyKey: string; receipt: SessionPendingInputWorkerReceipt }[];
    };
  };
};

export type WorkerTranscriptCustody = {
  idempotencyKey: string;
  facts: SessionPendingInputWorkerFacts;
  relocation?: string;
};

/** The canonical agent actor owns the connection and writer admission. */
export function bindSqliteWorkerBackend(
  _input: undefined,
  context: SqliteWorkerDatabaseContext,
): SqliteWorkerBackend<WorkerTranscriptOperations> {
  let prepared: { input: TranscriptCommitInput; plan: PreparedTranscriptCommit } | undefined;
  return bindSqliteWorkerDatabase<WorkerTranscriptOperations>(context.database, {
    execute(command) {
      if (command.type === "transcript.prepare") {
        if (prepared) {
          throw new Error("Worker transcript batch is already prepared");
        }
        const input = {
          ...command.input,
          scope: {
            ...command.input.scope,
            storePath: context.databasePath,
            env: getSqliteWorkerStateContext().environment,
          },
        };
        if (command.input.scope.storePath !== context.databasePath) {
          throw new Error("Worker transcript target changed its database owner");
        }
        const plan = runSqliteReadSnapshotSync(context.database, () =>
          prepareTranscriptCommit(input),
        );
        prepared = { input, plan };
        return plan.result;
      }
      if (!prepared) {
        throw new Error("Worker transcript batch was not prepared");
      }
      const { input, plan } = prepared;
      prepared = undefined;
      return runOpenClawAgentWriteTransaction(
        (database) => {
          if (database.db !== context.database) {
            throw new Error("Worker transcript lost its canonical connection");
          }
          context.admit("transaction");
          let projectionNeedsReconcile = false;
          let entry: SessionEntry | undefined;
          const custody = new Map(
            (command.input.custody ?? []).map((item) => [item.idempotencyKey, item]),
          );
          const receipts: { idempotencyKey: string; receipt: SessionPendingInputWorkerReceipt }[] =
            [];
          const result = applyPreparedTranscriptCommit(
            input,
            plan,
            command.input.messages,
            () => {
              projectionNeedsReconcile = true;
            },
            (updatedEntry) => {
              entry = updatedEntry;
            },
            (message, append) => {
              const key = readTranscriptMessageIdempotencyKey(message)?.trim();
              const owner = key ? custody.get(key) : undefined;
              if (!key || !owner) {
                return append();
              }
              // Every live check crosses back to the host's admitted pending input.
              const consumed = runWithSessionPendingInputWorkerCustody(
                owner.facts,
                owner.relocation,
                () => context.admit("transaction"),
                () => ({
                  value: append(),
                  receipt: readSessionPendingInputWorkerReceipt(database),
                }),
              ).value;
              if (!consumed.receipt) {
                throw new Error("Worker transcript lost its pending-input custody");
              }
              receipts.push({ idempotencyKey: key, receipt: consumed.receipt });
              return consumed.value;
            },
          );
          context.admit("commit");
          return {
            result,
            projectionNeedsReconcile,
            entry,
            ...(receipts.length > 0 ? { custody: receipts } : {}),
          };
        },
        toDatabaseOptions(resolveSqliteTranscriptScope(input.scope)),
        { operationLabel: "worker.transcript.commit" },
      );
    },
    close() {
      prepared = undefined;
    },
  });
}
