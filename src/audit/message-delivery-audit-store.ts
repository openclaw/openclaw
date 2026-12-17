import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "../infra/kysely-sync.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import { normalizeSqliteNumber } from "../infra/sqlite-number.js";
import { tableExists } from "../state/openclaw-state-db-schema-helpers.js";
import type { DB as OpenClawStateKyselyDatabase } from "../state/openclaw-state-db.generated.js";
import { rowToAuditEvent } from "./audit-event-row.js";
import { AUDIT_EVENT_RETENTION_MS } from "./audit-event-store.js";
import type { OutboundMessageAuditEventRecord } from "./audit-event-types.js";
import {
  countOutboundMessageProgressForRunInDatabase,
  hasOutboundMessageProgressCursorInDatabase,
  readOutboundMessageProgressForRunInDatabase,
} from "./message-delivery-progress-store.js";
import {
  selectMessageExecutionBinding,
  type MessageExecutionSelector,
} from "./message-execution-binding.js";

type MessageDeliveryAuditDatabase = Pick<
  OpenClawStateKyselyDatabase,
  "audit_events" | "outbound_message_execution_bindings"
>;

function deliveryAuditDb(db: EngineConnection) {
  return getNodeSqliteKysely<MessageDeliveryAuditDatabase>(db);
}

export type OutboundMessageAuditEventCursor = { occurredAt: number; rowId: number };

type OwnedMessageEvent = {
  event: OutboundMessageAuditEventRecord;
  rowId: number;
};

function terminalEventsBaseQuery(db: EngineConnection, params: MessageExecutionSelector) {
  const exact = selectMessageExecutionBinding(params);
  if (exact && !tableExists(db, "outbound_message_execution_bindings")) {
    return undefined;
  }
  const kysely = deliveryAuditDb(db);
  const query = kysely
    .selectFrom("audit_events")
    .where("kind", "=", "message")
    .where("direction", "=", "outbound")
    .where("action", "=", "message.outbound.finished")
    .where("run_id", "=", params.runId);
  if (!exact) {
    return query;
  }
  return query.where(
    "event_id",
    "in",
    kysely
      .selectFrom("outbound_message_execution_bindings")
      .select("event_id")
      .where("context_id", "=", exact.contextId)
      .where("execution_id", "=", exact.executionId)
      .where("run_id", "=", params.runId),
  );
}

const MESSAGE_CURSOR_STAGE_SPAN = 1_000_000_000_000;
const MESSAGE_STREAM_CHUNK_SIZE = 256;
type MessageStage = 0 | 1 | 2;
type MessageStream = {
  stage: MessageStage;
  after?: { occurredAt: number; sequence: number };
  buffered: OwnedMessageEvent[];
  exhausted: boolean;
};

function messageStage(event: OutboundMessageAuditEventRecord): MessageStage {
  return event.action === "message.outbound.queued"
    ? 0
    : event.action === "message.outbound.platform-started"
      ? 1
      : 2;
}

function compositeMessageRowId(event: OutboundMessageAuditEventRecord): number {
  if (event.sequence >= MESSAGE_CURSOR_STAGE_SPAN) {
    throw new Error("outbound message decision cursor is outside the supported integer range");
  }
  const rowId = messageStage(event) * MESSAGE_CURSOR_STAGE_SPAN + event.sequence;
  if (!Number.isSafeInteger(rowId)) {
    throw new Error("outbound message decision cursor is outside the supported integer range");
  }
  return rowId;
}

function readTerminalEventsForRun(
  db: EngineConnection,
  params: MessageExecutionSelector & {
    after?: { occurredAt: number; sequence: number };
    limit: number;
    now?: number;
  },
): OutboundMessageAuditEventRecord[] {
  const base = terminalEventsBaseQuery(db, params);
  if (!base) {
    return [];
  }
  let query = base
    .selectAll()
    .where("occurred_at", ">=", (params.now ?? Date.now()) - AUDIT_EVENT_RETENTION_MS);
  const after = params.after;
  if (after) {
    query = query.where((expression) =>
      expression.or([
        expression("occurred_at", ">", after.occurredAt),
        expression.and([
          expression("occurred_at", "=", after.occurredAt),
          expression("sequence", ">", after.sequence),
        ]),
      ]),
    );
  }
  return executeSqliteQuerySync(
    db,
    query.orderBy("occurred_at", "asc").orderBy("sequence", "asc").limit(params.limit),
  ).rows.map(
    // SAFETY: the query fixes the row to the validated outbound terminal-message variant.
    (row) => rowToAuditEvent(row) as OutboundMessageAuditEventRecord,
  );
}

function compareOwnedMessageEvents(left: OwnedMessageEvent, right: OwnedMessageEvent): number {
  return left.event.occurredAt === right.event.occurredAt
    ? left.rowId - right.rowId
    : left.event.occurredAt - right.event.occurredAt;
}

function streamAfterCursor(
  cursor: OutboundMessageAuditEventCursor | undefined,
  stage: MessageStage,
): MessageStream["after"] {
  if (!cursor) {
    return undefined;
  }
  const cursorStage = Math.floor(cursor.rowId / MESSAGE_CURSOR_STAGE_SPAN);
  const cursorSequence = cursor.rowId % MESSAGE_CURSOR_STAGE_SPAN;
  return {
    occurredAt: cursor.occurredAt,
    sequence:
      stage < cursorStage ? Number.MAX_SAFE_INTEGER : stage > cursorStage ? 0 : cursorSequence,
  };
}

function fillMessageStream(
  stream: MessageStream,
  db: EngineConnection,
  params: MessageExecutionSelector & {
    now: number;
  },
): void {
  if (stream.buffered.length > 0 || stream.exhausted) {
    return;
  }
  const query = { ...params, after: stream.after, limit: MESSAGE_STREAM_CHUNK_SIZE };
  const events =
    stream.stage === 2
      ? readTerminalEventsForRun(db, query)
      : readOutboundMessageProgressForRunInDatabase(db, {
          ...query,
          action:
            stream.stage === 0 ? "message.outbound.queued" : "message.outbound.platform-started",
        });
  stream.buffered = events.map((event) => ({ event, rowId: compositeMessageRowId(event) }));
  stream.exhausted = events.length < MESSAGE_STREAM_CHUNK_SIZE;
  const last = events.at(-1);
  if (last) {
    stream.after = { occurredAt: last.occurredAt, sequence: last.sequence };
  }
}

function takeNextMessageEvent(
  streams: MessageStream[],
  db: EngineConnection,
  params: MessageExecutionSelector & {
    now: number;
  },
): OwnedMessageEvent | undefined {
  for (const stream of streams) {
    fillMessageStream(stream, db, params);
  }
  let selected: MessageStream | undefined;
  for (const stream of streams) {
    const candidate = stream.buffered[0];
    const current = selected?.buffered[0];
    if (candidate && (!current || compareOwnedMessageEvents(candidate, current) < 0)) {
      selected = stream;
    }
  }
  return selected?.buffered.shift();
}

function hasTerminalCursor(
  db: EngineConnection,
  params: MessageExecutionSelector & {
    occurredAt: number;
    sequence: number;
  },
): boolean {
  const query = terminalEventsBaseQuery(db, params);
  if (!query) {
    return false;
  }
  return Boolean(
    executeSqliteQueryTakeFirstSync(
      db,
      query
        .select("sequence")
        .where("sequence", "=", params.sequence)
        .where("occurred_at", "=", params.occurredAt),
    ),
  );
}

export function countOutboundMessageAuditEventsForRunInDatabase(
  db: EngineConnection,
  params: MessageExecutionSelector & { now?: number },
): number {
  const base = terminalEventsBaseQuery(db, params);
  const terminalCount = base
    ? (normalizeSqliteNumber(
        executeSqliteQueryTakeFirstSync(
          db,
          base
            .select((expression) => expression.fn.countAll<number>().as("count"))
            .where("occurred_at", ">=", (params.now ?? Date.now()) - AUDIT_EVENT_RETENTION_MS),
        )?.count ?? null,
      ) ?? 0)
    : 0;
  return terminalCount + countOutboundMessageProgressForRunInDatabase(db, params);
}

export function pageOutboundMessageAuditEventsForRunInDatabase(
  db: EngineConnection,
  params: MessageExecutionSelector & {
    after?: OutboundMessageAuditEventCursor;
    offset?: number;
    limit: number;
    now?: number;
  },
): { entries: OwnedMessageEvent[]; nextCursor?: OutboundMessageAuditEventCursor } {
  const selector: MessageExecutionSelector = {
    runId: params.runId,
    ...(params.contextId ? { contextId: params.contextId } : {}),
    ...(params.executionId ? { executionId: params.executionId } : {}),
  };
  if (params.after) {
    const stage = Math.floor(params.after.rowId / MESSAGE_CURSOR_STAGE_SPAN);
    const sequence = params.after.rowId % MESSAGE_CURSOR_STAGE_SPAN;
    const retained =
      Number.isSafeInteger(sequence) && sequence >= 1 && stage >= 0 && stage <= 2
        ? stage === 2
          ? hasTerminalCursor(db, {
              ...selector,
              occurredAt: params.after.occurredAt,
              sequence,
            })
          : hasOutboundMessageProgressCursorInDatabase(db, {
              ...selector,
              occurredAt: params.after.occurredAt,
              sequence,
              action: stage === 0 ? "message.outbound.queued" : "message.outbound.platform-started",
            })
        : false;
    if (!retained) {
      throw new Error("outbound message decision cursor is no longer retained");
    }
  }
  const streams: MessageStream[] = ([0, 1, 2] as const).map((stage) => ({
    stage,
    after: streamAfterCursor(params.after, stage),
    buffered: [],
    exhausted: false,
  }));
  const streamParams = { ...selector, now: params.now ?? Date.now() };
  let remainingOffset = params.offset ?? 0;
  while (remainingOffset > 0 && takeNextMessageEvent(streams, db, streamParams)) {
    remainingOffset -= 1;
  }
  const rows: OwnedMessageEvent[] = [];
  while (rows.length <= params.limit) {
    const next = takeNextMessageEvent(streams, db, streamParams);
    if (!next) {
      break;
    }
    rows.push(next);
  }
  const pageRows = rows.slice(0, params.limit);
  const last = pageRows.at(-1);
  return {
    entries: pageRows,
    ...(rows.length > params.limit && last
      ? { nextCursor: { occurredAt: last.event.occurredAt, rowId: last.rowId } }
      : {}),
  };
}
