import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  SessionRecipientAuthoritySchema,
  type SessionRecipientAuthority,
} from "../config/sessions/session-recipient-authority-types.js";
import type { OpenClawStateDatabase } from "../state/openclaw-state-db-contract.js";
import { tableExists } from "../state/openclaw-state-db-schema-helpers.js";
import type { DB as StateTables } from "../state/openclaw-state-db.generated.js";
import type {
  WorkerOperationHandlers,
  WorkerWriteOperationContext,
} from "../state/worker-operation-registry.js";
import { sha256Hex } from "./crypto-digest.js";
import {
  bindDeliveryQueueEntry,
  type DeliveryQueueDatabase,
  upsertBoundDeliveryQueueEntryInDatabase,
} from "./delivery-queue-sqlite-bound.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "./kysely-sync.js";
import { SESSION_DELIVERY_QUEUE_NAME } from "./session-delivery-queue.records.js";
import { takeSqliteWorkerOperationAdmissionAttachment } from "./sqlite-worker-operation-admission.js";

type Item = { id: string; sourceSessionKey: string };
const decisionSchema = z.object({
  role: z.literal("operator.admin"),
  actor: z.string().min(1),
  entryId: z.string(),
  at: z.number(),
  action: z.enum(["drop", "release"]),
  destination: SessionRecipientAuthoritySchema.optional(),
  releaseId: z.string().optional(),
  approvalId: z.string().optional(),
  originalSha256: z.string().optional(),
});
const disposed = z.object({ decision: decisionSchema, originalEntryJson: z.string() });
const storedNotice = z.object({
  kind: z.literal("systemEvent"),
  text: z.string(),
  sessionKey: z.string(),
  id: z.string(),
  idempotencyKey: z.string().startsWith("continuation-spawn-interrupted:"),
});
function readStored<T>(json: string, schema: z.ZodType<T>): T | undefined {
  try {
    const result = schema.safeParse(JSON.parse(json));
    return result.success ? result.data : undefined;
  } catch {
    return undefined;
  }
}
type Decide = Item & { actor: string } & (
    | { action: "drop" }
    | { action: "release"; destination: SessionRecipientAuthority }
  );
export type HeldNoticeApprovalCommand = Decide | (Item & { actor: string; action: "audit" });

export function holdPendingSessionNoticeInDatabase(
  { db }: OpenClawStateDatabase,
  id: string,
  now: number,
  expectedEntryJson?: string,
) {
  const hold = getNodeSqliteKysely<DeliveryQueueDatabase>(db)
    .updateTable("delivery_queue_entries")
    .set({ status: "held", updated_at: now })
    .where("queue_name", "=", SESSION_DELIVERY_QUEUE_NAME)
    .where("id", "=", id)
    .where("status", "=", "pending");
  executeSqliteQuerySync(
    db,
    expectedEntryJson === undefined ? hold : hold.where("entry_json", "=", expectedEntryJson),
  );
}

const grantSchema = z
  .object({
    kind: z.literal("held-notice-disposition"),
    approvalId: z.string().min(1),
    digest: z.string().length(64),
    command: z.discriminatedUnion("action", [
      z
        .object({
          id: z.string(),
          sourceSessionKey: z.string(),
          actor: z.string(),
          action: z.literal("drop"),
        })
        .strict(),
      z
        .object({
          id: z.string(),
          sourceSessionKey: z.string(),
          actor: z.string(),
          action: z.literal("release"),
          destination: SessionRecipientAuthoritySchema,
        })
        .strict(),
    ]),
  })
  .strict();

export const heldNoticeOperations = {
  "sessionDelivery.drainInventory": (_input: undefined, { open }) => {
    const { db } = open();
    const tables =
      getNodeSqliteKysely<Pick<StateTables, "delivery_queue_entries" | "continuation_records">>(db);
    const queued = (status: "pending" | "held") =>
      tables
        .selectFrom("delivery_queue_entries")
        .select((builder) => builder.fn.countAll().as("count"))
        .where("queue_name", "=", SESSION_DELIVERY_QUEUE_NAME)
        .where("status", "=", status);
    const row = executeSqliteQueryTakeFirstSync(
      db,
      tables.selectNoFrom((select) => [
        queued("pending").as("pending"),
        queued("held").as("held"),
        tableExists(db, "continuation_records")
          ? tables
              .selectFrom("continuation_records")
              .select((eb) => eb.fn.countAll().as("count"))
              .where("terminal_notice_pending", "=", "delegate-spawn-interrupted")
              .as("owed")
          : select.val(0).as("owed"),
      ]),
    );
    if (!row) {
      throw new Error("Session delivery drain inventory is unavailable.");
    }
    return { pending: Number(row.pending), held: Number(row.held), owed: Number(row.owed) };
  },
  "sessionDelivery.listHeld": ({ sourceSessionKey }: Pick<Item, "sourceSessionKey">, { open }) => {
    const { db } = open();
    return executeSqliteQuerySync(
      db,
      getNodeSqliteKysely<DeliveryQueueDatabase>(db)
        .selectFrom("delivery_queue_entries")
        .select(["id", "entry_json"])
        .where("queue_name", "=", SESSION_DELIVERY_QUEUE_NAME)
        .where("status", "=", "held")
        .where("session_key", "=", sourceSessionKey)
        .orderBy("enqueued_at")
        .orderBy("id"),
    ).rows.map((row) => {
      const notice = readStored(row.entry_json, storedNotice);
      const prefix = "continuation-spawn-interrupted:record:";
      return {
        id: row.id,
        sourceRecordId: notice?.idempotencyKey.startsWith(prefix)
          ? notice.idempotencyKey.slice(prefix.length)
          : undefined,
      };
    });
  },
  "sessionDelivery.inspectHeld": ({ id, sourceSessionKey }: Item, { open }) => {
    const { db } = open();
    const query = getNodeSqliteKysely<DeliveryQueueDatabase>(db)
      .selectFrom("delivery_queue_entries")
      .where("queue_name", "=", SESSION_DELIVERY_QUEUE_NAME)
      .where("id", "=", id)
      .where("session_key", "=", sourceSessionKey);
    const item = executeSqliteQueryTakeFirstSync(db, query.select(["status", "entry_json"]));
    if (item?.status === "held") {
      return { status: "held", digest: sha256Hex(item.entry_json) } as const;
    }
    if (item?.status !== "notice_disposed") {
      return { status: "not_found" } as const;
    }
    const saved = readStored(item.entry_json, disposed);
    return saved
      ? ({ status: "disposed", decision: saved.decision } as const)
      : ({ status: "unverified" } as const);
  },
  "sessionDelivery.auditHeld": (command: Item & { actor: string; action: "audit" }, { open }) => {
    const grant = z
      .object({
        kind: z.literal("held-notice-audit"),
        approvalId: z.string().min(1),
        digest: z.string().length(64),
        command: z
          .object({
            id: z.string(),
            sourceSessionKey: z.string(),
            actor: z.string(),
            action: z.literal("audit"),
          })
          .strict(),
      })
      .parse(takeSqliteWorkerOperationAdmissionAttachment());
    if (!isDeepStrictEqual(grant.command, command)) {
      throw new Error("Held notice audit is not authorized.");
    }
    const { id, sourceSessionKey } = command;
    const { db } = open();
    const row = executeSqliteQueryTakeFirstSync(
      db,
      getNodeSqliteKysely<DeliveryQueueDatabase>(db)
        .selectFrom("delivery_queue_entries")
        .select(["status", "entry_json"])
        .where("queue_name", "=", SESSION_DELIVERY_QUEUE_NAME)
        .where("id", "=", id)
        .where("session_key", "=", sourceSessionKey)
        .where("status", "in", ["held", "notice_disposed"]),
    );
    if (!row) {
      return { status: "not_found" } as const;
    }
    try {
      const archived =
        row.status === "notice_disposed" ? disposed.parse(JSON.parse(row.entry_json)) : undefined;
      const bytes = archived?.originalEntryJson ?? row.entry_json;
      const notice = storedNotice.parse(JSON.parse(bytes));
      const digest = sha256Hex(bytes);
      if (
        digest !== grant.digest ||
        notice.id !== id ||
        notice.sessionKey !== sourceSessionKey ||
        (archived &&
          (archived.decision.entryId !== id ||
            archived.decision.originalSha256 !== digest ||
            !archived.decision.approvalId))
      ) {
        return { status: "unverified" } as const;
      }
      return {
        status: "receipt",
        item: sha256Hex(id),
        source: sha256Hex(JSON.stringify([sourceSessionKey, notice.idempotencyKey])),
        bytes: Buffer.byteLength(bytes),
        digest,
        decision: archived
          ? {
              action: archived.decision.action,
              actor: sha256Hex(archived.decision.actor),
              approval: archived.decision.approvalId,
              at: archived.decision.at,
              ...(archived.decision.destination
                ? { audience: sha256Hex(JSON.stringify(archived.decision.destination)) }
                : {}),
            }
          : undefined,
      } as const;
    } catch {
      return { status: "unverified" } as const;
    }
  },
  "sessionDelivery.decideHeld": (command: Decide, { writeAdmitted }) =>
    writeAdmitted(
      (database) => {
        const grant = grantSchema.safeParse(takeSqliteWorkerOperationAdmissionAttachment());
        if (!grant.success || !isDeepStrictEqual(grant.data.command, command)) {
          throw new Error(
            "Held notice approval does not authorize this item, action and audience.",
          );
        }
        const db = database.db;
        const table = getNodeSqliteKysely<DeliveryQueueDatabase>(db);
        const row = executeSqliteQueryTakeFirstSync(
          db,
          table
            .selectFrom("delivery_queue_entries")
            .select(["entry_json", "status"])
            .where("queue_name", "=", SESSION_DELIVERY_QUEUE_NAME)
            .where("id", "=", command.id)
            .where("session_key", "=", command.sourceSessionKey),
        );
        if (row?.status === "notice_disposed") {
          const saved = readStored(row.entry_json, disposed);
          return saved
            ? ({ status: "already_decided", decision: saved.decision } as const)
            : ({ status: "unverified" } as const);
        }
        if (row?.status !== "held") {
          return { status: "not_held" } as const;
        }
        if (sha256Hex(row.entry_json) !== grant.data.digest) {
          return { status: "item_changed" } as const;
        }
        const notice = readStored(row.entry_json, storedNotice);
        if (!notice || notice.id !== command.id || notice.sessionKey !== command.sourceSessionKey) {
          return { status: "unverified" } as const;
        }
        const now = Date.now();
        const decision: z.infer<typeof decisionSchema> = {
          entryId: command.id,
          role: "operator.admin",
          actor: command.actor,
          at: now,
          action: command.action,
          approvalId: grant.data.approvalId,
          originalSha256: grant.data.digest,
        };
        if (command.action === "release") {
          const parsed = SessionRecipientAuthoritySchema.safeParse(command.destination);
          const destination = parsed.success ? parsed.data : undefined;
          const target = destination?.noticeTarget;
          if (!target || !destination.noticeOccurrence) {
            throw new Error("A release requires a bound destination.");
          }
          const idempotencyKey = `continuation-spawn-interrupted:admin:${command.id}`;
          decision.releaseId = sha256Hex(idempotencyKey);
          decision.destination = destination;
          const entry = {
            kind: "systemEvent",
            text: notice.text,
            sessionKey: target.sessionKey,
            agentId: target.agentId,
            recipientAuthority: destination,
            awaitPromptAdoption: true,
            id: decision.releaseId,
            idempotencyKey,
            enqueuedAt: now,
            retryCount: 0,
          };
          if (
            !upsertBoundDeliveryQueueEntryInDatabase(
              bindDeliveryQueueEntry(
                {
                  queueName: SESSION_DELIVERY_QUEUE_NAME,
                  entry,
                  insertOnly: true,
                },
                now,
              ),
              database,
            )
          ) {
            throw new Error("Release identity already exists without an admin decision.");
          }
        }
        const result = executeSqliteQuerySync(
          db,
          table
            .updateTable("delivery_queue_entries")
            .set({
              status: "notice_disposed",
              updated_at: now,
              entry_json: JSON.stringify({ originalEntryJson: row.entry_json, decision }),
            })
            .where("queue_name", "=", SESSION_DELIVERY_QUEUE_NAME)
            .where("id", "=", command.id)
            .where("session_key", "=", command.sourceSessionKey)
            .where("status", "=", "held"),
        );
        if (result.numAffectedRows !== 1n) {
          throw new Error("Held notice was no longer eligible for disposition.");
        }
        return { status: "decided", decision } as const;
      },
      { operationLabel: "sessionDelivery.decideHeld" },
    ),
} satisfies WorkerOperationHandlers<WorkerWriteOperationContext>;
