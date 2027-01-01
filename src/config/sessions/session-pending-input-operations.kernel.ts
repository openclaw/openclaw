import { MAX_PAYLOAD_BYTES } from "../../gateway/payload-limits.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
} from "../../infra/kysely-sync.js";
import {
  sqliteSessionIdWriteScope,
  withoutSqliteDatabaseWriteScope,
  withSqliteDatabaseWriteScope,
} from "../../infra/sqlite-database-admission.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import type { AgentWorkerOperationContext } from "../../state/openclaw-agent-operation-context.js";
import {
  ensureSessionInputCompletionsSchema,
  ensureSessionPendingInputsSchema,
  SESSION_INPUT_COMPLETIONS_TABLE,
} from "../../state/openclaw-agent-pending-inputs-schema.js";
import { tableExists } from "../../state/openclaw-state-db-schema-helpers.js";
import {
  readSessionEntryIdentity,
  readSessionEntryRow,
} from "./session-accessor.sqlite-entry-read.js";
import {
  readSessionInputCompletion,
  readSessionPendingInputByKey,
  readSessionPendingInputCustodyByKey,
  writeSessionInputCompletion,
  type SessionPendingInputRow,
} from "./session-accessor.sqlite-pending-inputs.js";
import { getSessionKysely } from "./session-accessor.sqlite-scope.js";
import { readTranscriptMessageByScopedIdempotencyKey } from "./session-accessor.sqlite-transcript-identity.js";
import { assertRecordingLeaf } from "./session-accessor.sqlite-transcript-parent.js";
import {
  readSessionActorTransactionState,
  writableSessionActorMap,
} from "./session-actor-transaction.js";
import { readSessionPendingInputAuthorityFactsInTransaction } from "./session-pending-input-authority.kernel.js";
import { SessionPendingInputCustodyError } from "./session-pending-input-custody-error.js";
import { appendLegacyOwedOutputInTransaction } from "./session-pending-input-legacy-output.kernel.js";
import type {
  PendingInputCustodyGrant,
  PendingInputMutation,
  PendingInputMutationReceipt,
  PendingInputRead,
  PendingInputSnapshot,
} from "./session-pending-input-operations.types.js";
import { readPendingInputSourceInDatabase } from "./session-pending-input-source.kernel.js";
import {
  isFinalInputCompletion,
  parseSessionPendingInputMessage,
  projectSessionPendingInputCustody,
  readReplacedPendingInput,
  restagePendingInputMessageJson,
  withdrawnPendingInput,
  withoutPolicy,
} from "./session-pending-input-value.js";
import type { SessionPendingInputCustodyRow } from "./session-pending-input.types.js";

function readPendingInputStage(
  database: OpenClawAgentDatabase,
  input: Extract<PendingInputRead, { kind: "stage" }>,
  existing: SessionPendingInputRow | undefined,
): PendingInputSnapshot {
  const previous =
    input.trackCompletion && tableExists(database.db, SESSION_INPUT_COMPLETIONS_TABLE)
      ? readSessionInputCompletion(database, input)
      : undefined;
  const committed =
    existing?.consumed_event_id != null || (previous && isFinalInputCompletion(previous.outcome))
      ? undefined
      : readTranscriptMessageByScopedIdempotencyKey(
          database,
          { ...input, agentId: database.agentId, path: database.path },
          input.idempotencyKey,
          "scan",
        );
  const messageJson = committed ? JSON.stringify(committed.message) : undefined;
  if (
    (existing && Buffer.byteLength(existing.message_json, "utf8") > MAX_PAYLOAD_BYTES) ||
    (messageJson && Buffer.byteLength(messageJson, "utf8") > MAX_PAYLOAD_BYTES)
  ) {
    throw new Error("Pending input exceeds the Gateway payload limit");
  }
  return {
    kind: "stage",
    current: true,
    existing: existing ? { ...existing } : undefined,
    previous,
    committed:
      committed && messageJson
        ? { messageId: committed.messageId, message: parseSessionPendingInputMessage(messageJson) }
        : undefined,
  };
}

export function readPendingInput(database: OpenClawAgentDatabase, input: PendingInputRead) {
  if (input.kind === "source") {
    return readPendingInputSourceInDatabase(database, input);
  }
  if (readSessionEntryIdentity(database, input.sessionKey)?.sessionId !== input.sessionId) {
    return { kind: "stage", current: false } satisfies PendingInputSnapshot;
  }
  return readPendingInputStage(
    database,
    input,
    readSessionPendingInputByKey(database, input, input.idempotencyKey),
  );
}

export function mutatePendingInput(
  input: PendingInputMutation,
  {
    writeTransaction,
    admit,
  }: Pick<AgentWorkerOperationContext, "writeTransaction"> & {
    admit: (stage: "transaction" | "commit", publication?: unknown) => void;
  },
  publish: (database: OpenClawAgentDatabase["db"], receipt: PendingInputMutationReceipt) => void,
): PendingInputMutationReceipt {
  return writeTransaction(`session.pending-input.${input.kind}`, "Pending input", (current) =>
    withSqliteDatabaseWriteScope(
      current.db,
      [input.sessionKey, sqliteSessionIdWriteScope(input.sessionId)],
      () => {
        const actor = readSessionActorTransactionState(current, input);
        const needsBody =
          input.kind === "stage" ||
          (input.kind === "finish" &&
            (input.disposition === "cancelled" || input.legacyOwedOutput !== undefined));
        let row: SessionPendingInputRow | SessionPendingInputCustodyRow | undefined;
        let bodyRow: SessionPendingInputRow | undefined;
        if (needsBody) {
          bodyRow = readSessionPendingInputByKey(current, input, input.idempotencyKey);
          row = bodyRow;
        } else {
          row = readSessionPendingInputCustodyByKey(current, input, input.idempotencyKey);
        }
        const replayGeneration =
          input.kind === "finish" &&
          input.disposition === "cancelled" &&
          (input.endCause === "user-stop" || input.endCause === "failed")
            ? input.replayGeneration
            : undefined;
        const entry =
          input.kind === "finish" && replayGeneration === undefined
            ? undefined
            : input.authorityAgentId
              ? readSessionEntryRow(current, input.sessionKey, "list")?.entry
              : readSessionEntryIdentity(current, input.sessionKey);
        const receipt: PendingInputMutationReceipt = {
          kind: "pending-input-settlement",
          operation: input.kind,
          sessionKey: input.sessionKey,
          sessionId: input.sessionId,
          idempotencyKey: input.idempotencyKey,
          runId: input.runId,
          requestHash: input.requestHash,
          lifecycleGeneration:
            replayGeneration !== undefined && row?.lifecycle_generation === replayGeneration
              ? replayGeneration
              : input.lifecycleGeneration,
        };
        const grant: PendingInputCustodyGrant = {
          kind: "pending-input-settlement-custody",
          candidate: row && projectSessionPendingInputCustody(row),
          receipt,
          ...(input.kind !== "finish" && input.authorityAgentId
            ? {
                authority: readSessionPendingInputAuthorityFactsInTransaction(
                  current,
                  input.sessionKey,
                  input.authorityAgentId,
                  new Map([[input.sessionKey, entry]]),
                ),
              }
            : {}),
        };
        if (input.kind !== "finish" || replayGeneration !== undefined) {
          if (entry?.sessionId !== input.sessionId) {
            throw new SessionPendingInputCustodyError(
              "Pending input no longer owns the admitted session",
            );
          }
        }
        if (input.kind === "stage") {
          if (
            row?.input_id !== input.expected.existing?.input_id ||
            row?.run_id !== input.expected.existing?.run_id ||
            row?.state !== input.expected.existing?.state
          ) {
            throw new SessionPendingInputCustodyError(
              "Pending input changed before staging committed",
            );
          }
        } else if (
          row &&
          (row.run_id !== input.runId ||
            row.request_hash !== input.requestHash ||
            row.lifecycle_generation !== receipt.lifecycleGeneration ||
            (input.kind === "finish" && row.input_id !== input.inputId))
        ) {
          throw new SessionPendingInputCustodyError(
            "Pending input settlement lost its accepted owner",
          );
        }
        if (input.kind === "finish" && input.legacyOwedOutput && !row) {
          throw new SessionPendingInputCustodyError("Legacy output lost its accepted input");
        }
        withoutSqliteDatabaseWriteScope(current.db, () => admit("transaction", grant));
        if (input.kind === "stage") {
          if (!row && input.recordingLeaf !== undefined) {
            assertRecordingLeaf(current, input.sessionId, input.recordingLeaf);
          }
          ensureSessionPendingInputsSchema(current.db);
          if (input.trackCompletion && !tableExists(current.db, SESSION_INPUT_COMPLETIONS_TABLE)) {
            ensureSessionInputCompletionsSchema(current.db);
          }
          if (row) {
            receipt.stagedInput = executeSqliteQueryTakeFirstSync(
              current.db,
              getSessionKysely(current.db)
                .updateTable("session_pending_inputs")
                .set({
                  state: "queued",
                  message_json: restagePendingInputMessageJson(
                    bodyRow?.message_json ?? input.messageJson,
                    input.messageJson,
                  ),
                  run_id: input.runId,
                  lifecycle_generation: input.lifecycleGeneration,
                  end_cause: null,
                  origin_source_json: bodyRow?.origin_source_json ?? input.originSourceJson ?? null,
                })
                .where("input_id", "=", row.input_id)
                .returningAll(),
            );
          } else {
            const replaced = input.replacesIdempotencyKey
              ? readReplacedPendingInput(
                  readSessionPendingInputByKey(current, input, input.replacesIdempotencyKey),
                )
              : undefined;
            const db = getSessionKysely(current.db);
            const staged = {
              input_id: input.inputId,
              idempotency_key: input.idempotencyKey,
              run_id: input.runId,
              request_hash: input.requestHash,
              message_json: input.messageJson,
              lifecycle_generation: input.lifecycleGeneration,
              origin_source_json: input.originSourceJson ?? null,
            };
            receipt.stagedInput = executeSqliteQueryTakeFirstSync(
              current.db,
              replaced
                ? db
                    .updateTable("session_pending_inputs")
                    .set(staged)
                    .where("input_id", "=", replaced.input_id)
                    .returningAll()
                : db
                    .insertInto("session_pending_inputs")
                    .values({
                      ...staged,
                      session_key: input.sessionKey,
                      session_id: input.sessionId,
                      state: "queued",
                      accepted_at: Date.now(),
                    })
                    .returningAll(),
            );
            if (replaced) {
              const { seq: _seq, ...withdrawn } = withdrawnPendingInput(replaced);
              const saved = executeSqliteQueryTakeFirstSync(
                current.db,
                db.insertInto("session_pending_inputs").values(withdrawn).returningAll(),
              );
              if (actor && saved) {
                actor.pendingInputs = writableSessionActorMap(actor.pendingInputs);
                actor.pendingInputs.set(
                  saved.idempotency_key,
                  projectSessionPendingInputCustody(saved),
                );
              }
            }
          }
          if (!receipt.stagedInput) {
            throw new SessionPendingInputCustodyError(
              "Pending input staging omitted its postimage",
            );
          }
          if (actor && receipt.stagedInput.consumed_event_id === null) {
            actor.pendingInputs = writableSessionActorMap(actor.pendingInputs);
            actor.pendingInputs.set(
              input.idempotencyKey,
              projectSessionPendingInputCustody(receipt.stagedInput),
            );
          }
          const absorbed = input.absorbedIdempotencyKeys ?? [];
          if (absorbed.length > 0) {
            const removed = executeSqliteQuerySync(
              current.db,
              getSessionKysely(current.db)
                .deleteFrom("session_pending_inputs")
                .where("session_id", "=", input.sessionId)
                .where("session_key", "=", input.sessionKey)
                .where("idempotency_key", "in", [...absorbed])
                .where("idempotency_key", "!=", input.idempotencyKey)
                .where("state", "=", "queued")
                .where("consumed_event_id", "is", null),
            );
            if (removed.numAffectedRows !== BigInt(absorbed.length)) {
              throw new SessionPendingInputCustodyError("Shared exec result is no longer queued");
            }
            if (actor) {
              actor.pendingInputs = writableSessionActorMap(actor.pendingInputs);
              for (const key of absorbed) {
                actor.pendingInputs.delete(key);
              }
            }
          }
        } else if (input.kind === "complete") {
          if (!tableExists(current.db, SESSION_INPUT_COMPLETIONS_TABLE)) {
            ensureSessionInputCompletionsSchema(current.db);
          }
          receipt.outcome = writeSessionInputCompletion(current, input, input.outcome);
        } else if (row) {
          if (input.legacyOwedOutput) {
            if (!bodyRow) {
              throw new SessionPendingInputCustodyError(
                "Pending input body disappeared before legacy output recovery",
              );
            }
            receipt.legacyOwedOutputAppended = appendLegacyOwedOutputInTransaction(
              current,
              input,
              bodyRow,
            );
          }
          ensureSessionPendingInputsSchema(current.db);
          const changes = {
            state: input.disposition,
            end_cause: input.endCause,
            origin_source_json: null,
            ...(bodyRow && { message_json: withoutPolicy(bodyRow.message_json) }),
          };
          const result = executeSqliteQuerySync(
            current.db,
            getSessionKysely(current.db)
              .updateTable("session_pending_inputs")
              .set(changes)
              .where("input_id", "=", input.inputId)
              .where("state", "=", "queued")
              .where("consumed_event_id", "is", null),
          );
          if (input.disposition === "cancelled" && result.numAffectedRows === 1n) {
            receipt.withdrawnInputId = input.inputId;
          }
          if (result.numAffectedRows === 1n && actor) {
            actor.pendingInputs = writableSessionActorMap(actor.pendingInputs);
            actor.pendingInputs.set(
              input.idempotencyKey,
              projectSessionPendingInputCustody({ ...row, ...changes }),
            );
          }
        }
        withoutSqliteDatabaseWriteScope(current.db, () => {
          publish(current.db, receipt);
          admit("commit", grant);
        });
        return receipt;
      },
    ),
  );
}
