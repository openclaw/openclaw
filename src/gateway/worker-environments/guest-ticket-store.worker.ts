import type { Generated } from "kysely";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "../../infra/kysely-sync.js";
import { isPostgresSqlConnection, type EngineConnection } from "../../infra/sql-connection.js";
import { createSqliteSchemaEnsurer } from "../../infra/sqlite-schema-ensure.js";
import { ensureStatePostgresFragment } from "../../state/openclaw-state-db-engine.js";
import { getOpenClawStateFeatureSchemaSql } from "../../state/openclaw-state-feature-schema.js";
import {
  guestTicketPageSize,
  type GuestTicketCommand,
  type GuestWorkerTicket,
} from "./guest-ticket.js";

const table = "worker_guest_tickets";
const dayMs = 86_400_000;
const retentionMs = 7 * dayMs;
const ensureSchema = createSqliteSchemaEnsurer(() => getOpenClawStateFeatureSchemaSql(table), {
  tables: [table],
  indexes: [
    "worker_guest_tickets_live_person",
    "worker_guest_tickets_pending",
    "worker_guest_tickets_usage",
    "worker_guest_tickets_retention",
  ],
});

type Row = {
  operation_id: string;
  principal_id: string;
  chat_digest: string;
  intent_digest: string;
  expires_at_ms: number;
  granted_at_ms: number | null;
  held_seconds: number;
  stop_requested: number;
  outcome: GuestWorkerTicket["outcome"];
  settled_at_ms: number | null;
  charged_seconds: number;
  receipt_id: string | null;
};

function ticket(row: Row): GuestWorkerTicket {
  return {
    operationId: row.operation_id,
    principalId: row.principal_id,
    chatDigest: row.chat_digest,
    intentDigest: row.intent_digest,
    expiresAtMs: row.expires_at_ms,
    grantedAtMs: row.granted_at_ms,
    heldSeconds: row.held_seconds,
    stopRequested: row.stop_requested === 1,
    outcome: row.outcome,
    chargedSeconds: row.charged_seconds,
  };
}

function changedTicket(row: Row) {
  return Object.assign(ticket(row), { changed: true as const });
}

function ticketQuery(db: EngineConnection) {
  if (isPostgresSqlConnection(db)) {
    ensureStatePostgresFragment(db, table);
  } else {
    ensureSchema(db);
  }
  return getNodeSqliteKysely<{
    worker_guest_tickets: Row & { sequence: Generated<number> };
  }>(db);
}

function expireWaiting(db: EngineConnection, query: ReturnType<typeof ticketQuery>, now: number) {
  executeSqliteQuerySync(
    db,
    query
      .updateTable(table)
      .set({ outcome: "expired", settled_at_ms: now })
      .where("granted_at_ms", "is", null)
      .where("settled_at_ms", "is", null)
      .where("expires_at_ms", "<=", now),
  );
}

export function sweepGuestTickets(db: EngineConnection, now: number, beforeSequence?: number) {
  const query = ticketQuery(db);
  expireWaiting(db, query, now);
  const stale = query
    .selectFrom(table)
    .select("sequence")
    .where("settled_at_ms", "<=", now - retentionMs)
    .orderBy("settled_at_ms")
    .limit(256);
  executeSqliteQuerySync(db, query.deleteFrom(table).where("sequence", "in", stale));

  const live = query.selectFrom(table).where("settled_at_ms", "is", null);
  const waiting = live.where("granted_at_ms", "is", null).selectAll();
  const head = executeSqliteQuerySync(
    db,
    waiting.orderBy("sequence").limit(guestTicketPageSize),
  ).rows;
  const boundary = head.at(guestTicketPageSize - 1);
  let backlog: typeof head = [];
  if (boundary) {
    let page = waiting.where("sequence", ">", boundary.sequence);
    if (beforeSequence !== undefined) {
      page = page.where("sequence", "<", beforeSequence);
    }
    backlog = executeSqliteQuerySync(
      db,
      page.orderBy("sequence", "desc").limit(guestTicketPageSize),
    ).rows;
  }
  return {
    active: executeSqliteQuerySync(
      db,
      live.where("granted_at_ms", "is not", null).selectAll(),
    ).rows.map(ticket),
    head: head.map(ticket),
    backlog: backlog.map(ticket),
    nextBefore: backlog.at(guestTicketPageSize - 1)?.sequence,
  };
}

export function applyGuestTicketCommand(
  db: EngineConnection,
  now: number,
  command: GuestTicketCommand,
): Array<GuestWorkerTicket & { changed?: true }> {
  const query = ticketQuery(db);
  const live = query.selectFrom(table).where("settled_at_ms", "is", null);
  const active = live.where("granted_at_ms", "is not", null);
  const waiting = live.where("granted_at_ms", "is", null).orderBy("sequence");
  const byId = (id: string) =>
    executeSqliteQueryTakeFirstSync(
      db,
      query.selectFrom(table).selectAll().where("operation_id", "=", id),
    );
  const update = (id: string, patch: Partial<Row>, project = ticket) =>
    executeSqliteQuerySync(
      db,
      query.updateTable(table).set(patch).where("operation_id", "=", id).returningAll(),
    ).rows.map(project);

  const expire = (id: string) =>
    update(id, { outcome: "expired", settled_at_ms: now }, changedTicket);
  const pastQueueDeadline = (row: Pick<Row, "granted_at_ms" | "expires_at_ms">) =>
    row.granted_at_ms === null && row.expires_at_ms <= now;

  if (command.kind === "head") {
    return executeSqliteQuerySync(db, waiting.selectAll().limit(guestTicketPageSize)).rows.map(
      ticket,
    );
  }
  if (command.kind === "submit" || command.kind === "cancel") {
    const { job } = command;
    const previous = byId(job.operationId);
    if (previous) {
      if (
        previous.principal_id !== job.principalId ||
        previous.chat_digest !== job.chatDigest ||
        previous.intent_digest !== job.intentDigest
      ) {
        throw new Error("Guest worker operation already belongs to another request");
      }
      if (command.kind === "submit" && !previous.outcome && pastQueueDeadline(previous)) {
        return expire(job.operationId);
      }
      if (command.kind === "cancel" && !previous.outcome && !previous.stop_requested) {
        return update(
          job.operationId,
          previous.granted_at_ms === null
            ? { outcome: "cancelled", settled_at_ms: now }
            : { stop_requested: 1 },
          changedTicket,
        );
      }
      return [ticket(previous)];
    }
    if (command.kind === "cancel") {
      return [];
    }
    const issued = Number(/^(\d{1,16}):[a-zA-Z0-9_-]{1,128}$/.exec(job.operationId)?.[1]);
    if (!Number.isSafeInteger(issued) || issued > now || issued <= now - retentionMs) {
      throw new Error("Invalid or stale guest worker operation");
    }
    const outstanding = executeSqliteQueryTakeFirstSync(
      db,
      live
        .select(["operation_id", "granted_at_ms", "expires_at_ms"])
        .where("principal_id", "=", job.principalId),
    );
    if (outstanding) {
      if (!pastQueueDeadline(outstanding)) {
        throw new Error("Guest already has an outstanding worker request");
      }
      expire(outstanding.operation_id);
    }
    return executeSqliteQuerySync(
      db,
      query
        .insertInto(table)
        .values({
          operation_id: job.operationId,
          principal_id: job.principalId,
          chat_digest: job.chatDigest,
          intent_digest: job.intentDigest,
          expires_at_ms: now + command.queueSeconds * 1000,
          granted_at_ms: null,
          held_seconds: 0,
          stop_requested: 0,
          outcome: null,
          settled_at_ms: null,
          charged_seconds: 0,
          receipt_id: null,
        })
        .returningAll(),
    ).rows.map(changedTicket);
  }
  if (command.kind === "grant") {
    const { limits, operationId } = command;
    const first = executeSqliteQueryTakeFirstSync(db, waiting.selectAll().limit(1));
    if (!first || first.operation_id !== operationId) {
      return [];
    }
    if (first.expires_at_ms <= now) {
      return expire(operationId);
    }
    const count = executeSqliteQueryTakeFirstSync(
      db,
      active.select((eb) => eb.fn.countAll<number>().as("n")),
    );
    if (Number(count?.n) >= limits.slots) {
      return [ticket(first)];
    }
    const start = Math.floor(now / dayMs) * dayMs;
    const used = executeSqliteQueryTakeFirstSync(
      db,
      query
        .selectFrom(table)
        .select((eb) => eb.fn.sum<number | string>("charged_seconds").as("seconds"))
        .where("principal_id", "=", first.principal_id)
        .where("granted_at_ms", ">=", start)
        .where("granted_at_ms", "<", start + dayMs),
    );
    if (Number(used?.seconds ?? 0) + limits.leaseSeconds > limits.dailySeconds) {
      return update(operationId, { outcome: "denied", settled_at_ms: now });
    }
    return update(operationId, { granted_at_ms: now, held_seconds: limits.leaseSeconds });
  }
  const { operationId, receiptId, outcome, chargedSeconds } = command.receipt;
  const current = byId(operationId);
  if (
    !current ||
    current.granted_at_ms === null ||
    !receiptId.trim() ||
    !Number.isSafeInteger(chargedSeconds) ||
    chargedSeconds < 0 ||
    (outcome !== "destroyed" && !(outcome === "never-created" && chargedSeconds === 0))
  ) {
    throw new Error("Invalid guest worker settlement");
  }
  if (current.outcome) {
    if (
      current.receipt_id !== receiptId ||
      current.outcome !== outcome ||
      current.charged_seconds !== chargedSeconds
    ) {
      throw new Error("Conflicting guest worker settlement");
    }
    return [ticket(current)];
  }
  return update(
    operationId,
    {
      outcome,
      settled_at_ms: now,
      receipt_id: receiptId,
      charged_seconds: chargedSeconds,
      held_seconds: 0,
    },
    changedTicket,
  );
}
