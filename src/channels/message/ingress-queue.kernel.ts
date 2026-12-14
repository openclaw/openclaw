import { randomUUID } from "node:crypto";
import type { Expression } from "kysely";
import { engineGreatest } from "../../infra/database-engine/scalar.js";
import {
  createSqliteQueryCache,
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
  prepareSqliteQuerySync,
  prepareSqliteQueryTakeFirstSync,
} from "../../infra/kysely-sync.js";
import { isPostgresSqlConnection, type EngineConnection } from "../../infra/sql-connection.js";
import type { DB } from "../../state/openclaw-state-db.generated.js";
import {
  baseRecord,
  CHANNEL_INGRESS_CORRUPT_REPAIR_LIMIT,
  claimedRecord,
  decodeClaimColumns,
  FAILED_NULL_PAYLOAD_SENTINEL,
  parseFailedPayload,
} from "./ingress-queue.codec.js";
import type {
  ChannelIngressClaimRequest,
  ChannelIngressClaimSelection,
  ChannelIngressClaimSnapshot,
  ChannelIngressListInput,
  ChannelIngressQueueClaim,
  ChannelIngressRow,
  ChannelIngressScope,
} from "./ingress-queue.types.js";
import {
  readChannelIngressReceipt,
  type ChannelIngressReceiptTimeSource,
} from "./ingress-receipt.js";

const getQueue = (db: EngineConnection) =>
  getNodeSqliteKysely<Pick<DB, "channel_ingress_events">>(db);
const affectedRows = (result: { numAffectedRows?: bigint }) => Number(result.numAffectedRows ?? 0n);
const CLEARED_CLAIM_COLUMNS = {
  claim_token: null,
  claim_owner: null,
  claimed_at: null,
};

function executeMutation(
  db: EngineConnection,
  query: Parameters<typeof executeSqliteQuerySync>[1],
): boolean {
  return affectedRows(executeSqliteQuerySync(db, query)) > 0;
}

const LIST_PENDING_BATCH_SIZE = 100;

function normalizeLimit(limit: number | "all" | undefined): number {
  return limit === "all" ? Number.MAX_SAFE_INTEGER : Math.max(1, Math.floor(limit ?? 100));
}

function selectQueueRows(db: EngineConnection, queueName: string) {
  return getQueue(db)
    .selectFrom("channel_ingress_events")
    .selectAll()
    .where("queue_name", "=", queueName);
}

function selectRow(db: EngineConnection, queueName: string, id: string) {
  return executeSqliteQueryTakeFirstSync(
    db,
    selectQueueRows(db, queueName).where("event_id", "=", id),
  );
}

export function readChannelIngressClaimSnapshotInDatabase(
  db: EngineConnection,
  input: ChannelIngressClaimRequest,
): ChannelIngressClaimSnapshot {
  const base = selectQueueRows(db, input.queueName);
  const claimed = input.candidateIds?.length
    ? executeSqliteQuerySync(
        db,
        base
          .where("status", "=", "claimed")
          .where("event_id", "in", input.candidateIds)
          .orderBy("event_id", "asc"),
      ).rows
    : [];
  if (input.candidateIds?.length === 0) {
    return { pending: [], claimed };
  }
  let pending = base.where("status", "=", "pending");
  if (input.candidateIds) {
    pending = pending.where("event_id", "in", input.candidateIds);
  }
  const blocked = [
    ...new Set([
      ...input.blockedLaneKeys,
      ...claimed.flatMap((row) => (row.lane_key ? [row.lane_key] : [])),
    ]),
  ];
  if (!input.deriveLaneKey && blocked.length) {
    pending = pending.where((eb) =>
      eb.or([eb("lane_key", "is", null), eb("lane_key", "not in", blocked)]),
    );
  }
  const ordered =
    input.orderBy === "id"
      ? pending.orderBy("event_id", "asc")
      : pending.orderBy("received_at", "asc").orderBy("event_id", "asc");
  return {
    claimed,
    pending: executeSqliteQuerySync(
      db,
      ordered.limit(normalizeLimit(input.scanLimit) + CHANNEL_INGRESS_CORRUPT_REPAIR_LIMIT),
    ).rows,
  };
}

function tombstoneCorruptRow(
  db: EngineConnection,
  row: ChannelIngressRow,
  now: number,
  reason: "corrupt_payload" | "corrupt_claim",
) {
  return executeSqliteQueryTakeFirstSync(
    db,
    getQueue(db)
      .updateTable("channel_ingress_events")
      .set((eb) => ({
        status: "failed",
        failed_at: now,
        failed_reason: reason,
        last_error: null,
        ...(reason === "corrupt_payload"
          ? { payload_json: "null", metadata_json: null }
          : {
              payload_json: eb
                .case()
                .when("payload_json", "=", "null")
                .then(FAILED_NULL_PAYLOAD_SENTINEL)
                .else(eb.ref("payload_json"))
                .end(),
            }),
        ...CLEARED_CLAIM_COLUMNS,
        updated_at: now,
      }))
      .where("queue_name", "=", row.queue_name)
      .where("event_id", "=", row.event_id)
      .returningAll(),
  );
}

type IngressEvent = {
  id: string;
  payloadJson: string;
  metadataJson: string | null;
  receivedAt: number;
  preserveOrder?: boolean;
  laneKey?: string;
};

type IngressInsert = {
  input: ChannelIngressScope & { now: number };
  event: IngressEvent;
  claim?: ChannelIngressQueueClaim<unknown>["claim"];
};

type Receipt = Pick<ChannelIngressRow, "received_at">;
type LatestReceipts = { pending: number | null; claimed: number | null };

function receiptQuery(db: EngineConnection, queueName: Expression<string>) {
  return getQueue(db)
    .selectFrom("channel_ingress_events")
    .select("received_at")
    .where((eb) =>
      eb(
        "queue_name",
        "=",
        isPostgresSqlConnection(db) ? queueName : eb.cast<string>(queueName, "text"),
      ),
    )
    .limit(1);
}

const latestReceipt = createSqliteQueryCache((db) => {
  if (!isPostgresSqlConnection(db)) {
    const read = prepareSqliteQueryTakeFirstSync<string, { received_at: number | null }>(
      db,
      (bind) =>
        getQueue(db)
          .selectFrom("channel_ingress_events")
          .select((eb) => eb.fn.max<number>("received_at").as("received_at"))
          .where((eb) =>
            eb(
              "queue_name",
              "=",
              eb.cast<string>(
                bind((name) => name),
                "text",
              ),
            ),
          )
          .where("status", "in", ["pending", "claimed"]),
    );
    return (queueName: string) => read(queueName)?.received_at ?? -Infinity;
  }
  const read = prepareSqliteQueryTakeFirstSync<string, LatestReceipts>(db, (bind) => {
    const latest = receiptQuery(
      db,
      bind((name) => name),
    ).orderBy("received_at", "desc");
    return getQueue(db).selectNoFrom([
      latest.where("status", "=", "pending").as("pending"),
      latest.where("status", "=", "claimed").as("claimed"),
    ]);
  });
  return (queueName: string) => {
    const latest = read(queueName);
    return Math.max(latest?.pending ?? -Infinity, latest?.claimed ?? -Infinity);
  };
});

const unsettledReceipt = createSqliteQueryCache((db) =>
  prepareSqliteQueryTakeFirstSync<string, Receipt>(db, (bind) => {
    const queueName = bind((name) => name);
    return receiptQuery(db, queueName).where("status", "in", ["pending", "claimed"]);
  }),
);

function ingressValues(
  bind: <T extends string | number | null>(read: (row: IngressInsert) => T) => T | Expression<T>,
) {
  return {
    queue_name: bind((row) => row.input.queueName),
    event_id: bind((row) => row.event.id),
    channel_id: bind((row) => row.input.channelId),
    account_id: bind((row) => row.input.accountId),
    status: bind((row) => (row.claim ? "claimed" : "pending")),
    claim_token: bind((row) => row.claim?.token ?? null),
    claim_owner: bind((row) => row.claim?.ownerId ?? null),
    claimed_at: bind((row) => row.claim?.claimedAt ?? null),
    lane_key: bind((row) => row.event.laneKey ?? null),
    payload_json: bind((row) => row.event.payloadJson),
    metadata_json: bind((row) => row.event.metadataJson),
    received_at: bind((row) => row.event.receivedAt),
    updated_at: bind((row) => row.claim?.claimedAt ?? row.input.now),
    attempts: 0,
  };
}

function insertEvents(db: EngineConnection, rows: ReturnType<typeof ingressValues>[]) {
  return getQueue(db)
    .insertInto("channel_ingress_events")
    .values(rows)
    .onConflict((conflict) => conflict.columns(["queue_name", "event_id"]).doNothing())
    .returningAll();
}

const insertEvent = createSqliteQueryCache((db) =>
  prepareSqliteQuerySync<IngressInsert, ChannelIngressRow>(db, (bind) =>
    insertEvents(db, [ingressValues(bind)]),
  ),
);

const insertOrderedEvent = createSqliteQueryCache((db) =>
  prepareSqliteQuerySync<IngressInsert, ChannelIngressRow>(db, (bind) => {
    const values = ingressValues(bind);
    const queueName = bind((row) => row.input.queueName);
    const receivedAt = bind((row) => row.event.receivedAt);
    const next = receiptQuery(db, queueName)
      .clearSelect()
      .select((eb) => eb("received_at", "+", 1).as("next_receipt"))
      .orderBy("channel_ingress_events.received_at", "desc");
    const fn = getQueue(db).fn;
    const orderedReceivedAt = isPostgresSqlConnection(db)
      ? engineGreatest(db, [
          receivedAt,
          fn.coalesce(next.where("status", "=", "pending"), receivedAt),
          fn.coalesce(next.where("status", "=", "claimed"), receivedAt),
        ])
      : engineGreatest(db, [
          receivedAt,
          fn.coalesce(
            getQueue(db)
              .selectFrom("channel_ingress_events")
              .select((eb) => eb(eb.fn.max<number>("received_at"), "+", 1).as("next_receipt"))
              .where((eb) => eb("queue_name", "=", eb.cast<string>(queueName, "text")))
              .where("status", "in", ["pending", "claimed"]),
            receivedAt,
          ),
        ]);
    return insertEvents(db, [{ ...values, received_at: orderedReceivedAt }]);
  }),
);

function resolveDuplicateRow(db: EngineConnection, row: ChannelIngressRow, now: number) {
  if (row.status === "claimed" && !claimedRecord(row)) {
    throw new Error(`Corrupt claimed channel ingress event ${row.queue_name}/${row.event_id}`);
  }
  return row.status === "pending" && !baseRecord(row)
    ? tombstoneCorruptRow(db, row, now, "corrupt_payload")
    : row;
}

export function enqueueChannelIngressInDatabase(
  db: EngineConnection,
  input: ChannelIngressScope & {
    events: IngressEvent[];
    now: number;
    idleClaimOwnerId?: string;
  },
  transitionNow: () => number = Date.now,
): Array<{
  accepted: boolean;
  row: ChannelIngressRow;
  freshClaim?: ChannelIngressQueueClaim<unknown>["claim"];
}> {
  const claimOwnerId = input.events.length === 1 ? input.idleClaimOwnerId : undefined;
  const claimAt = claimOwnerId ? transitionNow() : undefined;
  let lastReceivedAt = -Infinity;
  const orderedSingleton =
    !claimOwnerId && input.events.length === 1 && input.events[0]?.preserveOrder === true;
  const preserveOrder = !orderedSingleton && input.events.some((event) => event.preserveOrder);
  if (preserveOrder) {
    lastReceivedAt = latestReceipt(db)(input.queueName);
  } else if (claimOwnerId) {
    lastReceivedAt = unsettledReceipt(db)(input.queueName)?.received_at ?? -Infinity;
  }
  const freshClaim =
    claimOwnerId !== undefined && claimAt !== undefined && lastReceivedAt === -Infinity
      ? {
          token: randomUUID(),
          ownerId: claimOwnerId,
          claimedAt: claimAt,
        }
      : undefined;
  const singleton = input.events[0];
  if (input.events.length === 1 && singleton) {
    const event =
      singleton.preserveOrder && !orderedSingleton
        ? { ...singleton, receivedAt: Math.max(singleton.receivedAt, lastReceivedAt + 1) }
        : singleton;
    const inserted = (orderedSingleton ? insertOrderedEvent : insertEvent)(db)({
      input,
      event,
      claim: freshClaim,
    }).rows[0];
    const existing = inserted ? undefined : selectRow(db, input.queueName, singleton.id);
    const row = inserted ?? (existing && resolveDuplicateRow(db, existing, input.now));
    if (!row || row.event_id !== singleton.id) {
      throw new Error(`Failed to read channel ingress event ${input.queueName}/${singleton.id}`);
    }
    return [{ accepted: Boolean(inserted), row, freshClaim: inserted ? freshClaim : undefined }];
  }
  const firstById = new Map<string, IngressEvent>();
  for (const event of input.events) {
    if (!firstById.has(event.id)) {
      if (event.preserveOrder) {
        lastReceivedAt = Math.max(event.receivedAt, lastReceivedAt + 1);
        firstById.set(event.id, { ...event, receivedAt: lastReceivedAt });
      } else {
        firstById.set(event.id, event);
      }
    }
  }
  const unique = [...firstById.values()];
  const rows = new Map<string, ChannelIngressRow>();
  const accepted = new Set<string>();
  for (let offset = 0; offset < unique.length; offset += 100) {
    const events = unique.slice(offset, offset + 100);
    const first = events[0];
    const inserted =
      events.length === 1 && first
        ? insertEvent(db)({ input, event: first }).rows
        : executeSqliteQuerySync(
            db,
            insertEvents(
              db,
              events.map((event) => {
                const row = { input, event };
                return ingressValues((read) => read(row));
              }),
            ),
          ).rows;
    for (const row of inserted) {
      rows.set(row.event_id, row);
      accepted.add(row.event_id);
    }
    const duplicates = events.filter((event) => !rows.has(event.id)).map((event) => event.id);
    if (duplicates.length) {
      for (const row of executeSqliteQuerySync(
        db,
        selectQueueRows(db, input.queueName).where("event_id", "in", duplicates),
      ).rows) {
        const resolved = resolveDuplicateRow(db, row, input.now);
        if (resolved) {
          rows.set(row.event_id, resolved);
        }
      }
    }
  }
  return input.events.map((event) => {
    const row = rows.get(event.id);
    if (!row) {
      throw new Error(`Failed to read channel ingress event ${input.queueName}/${event.id}`);
    }
    const inserted = accepted.delete(event.id);
    return { accepted: inserted, row, freshClaim: inserted ? freshClaim : undefined };
  });
}

export function claimChannelIngressInDatabase(
  db: EngineConnection,
  input: { queueName: string; id: string; ownerId: string; laneKey?: string },
  now: () => number = Date.now,
): ChannelIngressRow | null {
  const transitionAt = now();
  const row = executeSqliteQueryTakeFirstSync(
    db,
    getQueue(db)
      .updateTable("channel_ingress_events")
      .set({
        status: "claimed",
        claim_token: randomUUID(),
        claim_owner: input.ownerId,
        claimed_at: transitionAt,
        updated_at: transitionAt,
        ...(input.laneKey ? { lane_key: input.laneKey } : {}),
      })
      .where("queue_name", "=", input.queueName)
      .where("event_id", "=", input.id)
      .where("status", "=", "pending")
      .returningAll(),
  );
  if (!row) {
    return null;
  }
  if (!baseRecord(row)) {
    tombstoneCorruptRow(db, row, transitionAt, "corrupt_payload");
    return null;
  }
  return row;
}

export function claimNextChannelIngressInDatabase(
  db: EngineConnection,
  input: {
    request: ChannelIngressClaimRequest;
    snapshot: ChannelIngressClaimSnapshot;
    selection: ChannelIngressClaimSelection;
    ownerId: string;
  },
  now: () => number = Date.now,
): { kind: "conflict" } | { kind: "claimed"; row: ChannelIngressRow | null } {
  const current = readChannelIngressClaimSnapshotInDatabase(db, input.request);
  if (JSON.stringify(current) !== JSON.stringify(input.snapshot)) {
    return { kind: "conflict" };
  }
  const transitionAt = now();
  const corrupt = new Set(input.selection.corruptIds);
  for (const row of current.pending) {
    if (corrupt.has(row.event_id)) {
      tombstoneCorruptRow(db, row, transitionAt, "corrupt_payload");
    }
  }
  const selected = input.selection.selected;
  return {
    kind: "claimed",
    row: selected
      ? claimChannelIngressInDatabase(
          db,
          { queueName: input.request.queueName, ...selected, ownerId: input.ownerId },
          () => transitionAt,
        )
      : null,
  };
}

export function recoverChannelIngressClaimInDatabase(
  db: EngineConnection,
  input: { row: ChannelIngressRow; cutoff: number; now: number },
): boolean {
  const current = selectRow(db, input.row.queue_name, input.row.event_id);
  if (!current || JSON.stringify(current) !== JSON.stringify(input.row)) {
    return false;
  }
  const claim = decodeClaimColumns(current);
  if (!claim || !claimedRecord(current)) {
    tombstoneCorruptRow(db, current, input.now, claim ? "corrupt_payload" : "corrupt_claim");
    return true;
  }
  return executeMutation(
    db,
    getQueue(db)
      .updateTable("channel_ingress_events")
      .set({
        status: "pending",
        ...CLEARED_CLAIM_COLUMNS,
        updated_at: input.now,
      })
      .where("queue_name", "=", current.queue_name)
      .where("event_id", "=", current.event_id)
      .where("status", "=", "claimed")
      .where("claim_token", "=", claim.token)
      .where("claimed_at", "<=", input.cutoff),
  );
}

type ChannelIngressMutation = {
  queueName: string;
  id: string;
  token: string | null;
  now: number;
};

function selectedMutation(db: EngineConnection, input: ChannelIngressMutation) {
  const base = getQueue(db)
    .updateTable("channel_ingress_events")
    .where("queue_name", "=", input.queueName)
    .where("event_id", "=", input.id);
  return input.token === null
    ? base.where("status", "=", "pending")
    : base.where("status", "=", "claimed").where("claim_token", "=", input.token);
}

export function refreshChannelIngressClaimInDatabase(
  db: EngineConnection,
  input: ChannelIngressMutation,
): boolean {
  return executeMutation(
    db,
    selectedMutation(db, input).set({ claimed_at: input.now, updated_at: input.now }),
  );
}

export function completeChannelIngressInDatabase(
  db: EngineConnection,
  input: ChannelIngressMutation & ChannelIngressScope & { metadataJson: string | null },
): boolean {
  const update = executeSqliteQuerySync(
    db,
    selectedMutation(db, input).set({
      status: "completed",
      completed_at: input.now,
      completed_metadata_json: input.metadataJson,
      payload_json: "null",
      metadata_json: null,
      ...CLEARED_CLAIM_COLUMNS,
      last_attempt_at: null,
      last_error: null,
      updated_at: input.now,
    }),
  );
  if (affectedRows(update) > 0) {
    return true;
  }
  if (input.token !== null) {
    return false;
  }
  return executeMutation(
    db,
    getQueue(db)
      .insertInto("channel_ingress_events")
      .values({
        queue_name: input.queueName,
        event_id: input.id,
        channel_id: input.channelId,
        account_id: input.accountId,
        status: "completed",
        lane_key: null,
        payload_json: "null",
        metadata_json: null,
        received_at: input.now,
        updated_at: input.now,
        attempts: 0,
        completed_at: input.now,
        completed_metadata_json: input.metadataJson,
      })
      .onConflict((conflict) => conflict.columns(["queue_name", "event_id"]).doNothing()),
  );
}

export function releaseChannelIngressInDatabase(
  db: EngineConnection,
  input: ChannelIngressMutation & { recordAttempt?: boolean; lastError?: string },
): boolean {
  return executeMutation(
    db,
    selectedMutation(db, input).set((eb) => ({
      status: "pending",
      ...CLEARED_CLAIM_COLUMNS,
      ...(input.recordAttempt === false
        ? {}
        : { attempts: eb("attempts", "+", 1), last_attempt_at: input.now }),
      ...(input.lastError === undefined ? {} : { last_error: input.lastError }),
      updated_at: input.now,
    })),
  );
}

export function failChannelIngressInDatabase(
  db: EngineConnection,
  input: ChannelIngressMutation & { reason: string; message?: string },
): boolean {
  return executeMutation(
    db,
    selectedMutation(db, input).set((eb) => ({
      status: "failed",
      failed_at: input.now,
      failed_reason: input.reason,
      last_error: input.message ?? null,
      payload_json: eb
        .case()
        .when("payload_json", "=", "null")
        .then(FAILED_NULL_PAYLOAD_SENTINEL)
        .else(eb.ref("payload_json"))
        .end(),
      ...CLEARED_CLAIM_COLUMNS,
      updated_at: input.now,
    })),
  );
}

export function listStaleChannelIngressClaimsInDatabase(
  db: EngineConnection,
  input: { queueName: string; cutoff: number },
): ChannelIngressRow[] {
  return executeSqliteQuerySync(
    db,
    selectQueueRows(db, input.queueName)
      .where("status", "=", "claimed")
      .where((eb) =>
        eb.or([
          eb("claimed_at", "<=", input.cutoff),
          eb("claimed_at", "is", null),
          eb("claim_token", "is", null),
          eb("claim_owner", "is", null),
          eb("claim_token", "=", ""),
          eb("claim_owner", "=", ""),
        ]),
      ),
  ).rows;
}

export function deleteChannelIngressInDatabase(
  db: EngineConnection,
  input: ChannelIngressMutation,
): boolean {
  const base = getQueue(db)
    .deleteFrom("channel_ingress_events")
    .where("queue_name", "=", input.queueName)
    .where("event_id", "=", input.id);
  return executeMutation(
    db,
    input.token === null
      ? base.where("status", "=", "pending")
      : base.where("status", "=", "claimed").where("claim_token", "=", input.token),
  );
}

export function resubmitChannelIngressInDatabase(
  db: EngineConnection,
  input: {
    queueName: string;
    id: string;
    now: number;
    receiptTimeSource?: ChannelIngressReceiptTimeSource;
  },
):
  | { kind: "not-found" }
  | { kind: "completed" | "unrecoverable"; row: ChannelIngressRow }
  | { kind: "active"; status: "pending" | "claimed" }
  | { kind: "resubmitted"; row: ChannelIngressRow; previous: ChannelIngressRow } {
  const row = selectRow(db, input.queueName, input.id);
  if (!row) {
    return { kind: "not-found" };
  }
  if (row.status === "completed") {
    return { kind: "completed", row };
  }
  if (row.status !== "failed") {
    return { kind: "active", status: row.status === "claimed" ? "claimed" : "pending" };
  }
  const payload = parseFailedPayload(row.payload_json);
  if (row.payload_json === "null" || !payload.ok) {
    return { kind: "unrecoverable", row };
  }
  const receipt = readChannelIngressReceipt(payload.value, input.receiptTimeSource);
  const updated = executeSqliteQueryTakeFirstSync(
    db,
    getQueue(db)
      .updateTable("channel_ingress_events")
      .set({
        status: "pending",
        payload_json: receipt
          ? JSON.stringify({ ...receipt, receivedAt: input.now })
          : row.payload_json === FAILED_NULL_PAYLOAD_SENTINEL
            ? "null"
            : row.payload_json,
        received_at: input.now,
        updated_at: input.now,
        attempts: 0,
        last_attempt_at: null,
        last_error: null,
        failed_at: null,
        failed_reason: null,
        ...CLEARED_CLAIM_COLUMNS,
        completed_at: null,
        completed_metadata_json: null,
      })
      .where("queue_name", "=", input.queueName)
      .where("event_id", "=", input.id)
      .where("status", "=", "failed")
      .returningAll(),
  );
  if (!updated) {
    throw new Error(
      `Failed to read resubmitted channel ingress event ${input.queueName}/${input.id}`,
    );
  }
  return { kind: "resubmitted", row: updated, previous: row };
}

export function purgeChannelIngressInDatabase(
  db: EngineConnection,
  input: { queueName: string },
): number {
  return affectedRows(
    executeSqliteQuerySync(
      db,
      getQueue(db).deleteFrom("channel_ingress_events").where("queue_name", "=", input.queueName),
    ),
  );
}

export function listChannelIngressAccountsInDatabase(
  db: EngineConnection,
  input: { channelId: string },
): string[] {
  return executeSqliteQuerySync(
    db,
    getNodeSqliteKysely<Pick<DB, "channel_ingress_events">>(db)
      .selectFrom("channel_ingress_events")
      .select("account_id")
      .distinct()
      .where("channel_id", "=", input.channelId)
      .orderBy("account_id", "asc"),
  ).rows.map((row) => row.account_id);
}

export function listChannelIngressRowsInDatabase(
  db: EngineConnection,
  input: ChannelIngressListInput,
): ChannelIngressRow[] {
  let select = selectQueueRows(db, input.queueName).where(
    "status",
    "in",
    input.status === "unsettled" ? ["pending", "claimed"] : [input.status],
  );
  if (input.status === "unsettled" && input.laneKey !== undefined) {
    select = select.where((eb) =>
      eb.or([
        eb("lane_key", "in", [input.laneKey!, ...(input.laneKeyAliases ?? [])]),
        eb("lane_key", "is", null),
        ...(input.laneKeyPrefixes ?? []).map((prefix) => eb("lane_key", "like", `${prefix}%`)),
      ]),
    );
  }
  if (input.status === "claimed" || input.status === "failed") {
    const ordered = (
      input.status === "claimed"
        ? select.orderBy("claimed_at", "asc").orderBy("received_at", "asc")
        : select.orderBy("failed_at", (order) => order.asc().nullsFirst())
    ).orderBy("event_id", "asc");
    return executeSqliteQuerySync(
      db,
      input.status === "failed" ? ordered.limit(normalizeLimit(input.limit)) : ordered,
    ).rows;
  }
  const ordered =
    input.orderBy === "id"
      ? select.orderBy("event_id", "asc")
      : select.orderBy("received_at", "asc").orderBy("event_id", "asc");
  if (input.status === "unsettled") {
    return executeSqliteQuerySync(db, ordered).rows;
  }
  const limit = normalizeLimit(input.limit);
  const result: ChannelIngressRow[] = [];
  let last: ChannelIngressRow | undefined;
  while (result.length < limit) {
    let page = ordered;
    if (last) {
      const cursor = last;
      page =
        input.orderBy === "id"
          ? page.where("event_id", ">", cursor.event_id)
          : page.where((eb) =>
              eb.or([
                eb("received_at", ">", cursor.received_at),
                eb.and([
                  eb("received_at", "=", cursor.received_at),
                  eb("event_id", ">", cursor.event_id),
                ]),
              ]),
            );
    }
    const rows = executeSqliteQuerySync(db, page.limit(LIST_PENDING_BATCH_SIZE)).rows;
    for (const row of rows) {
      if (baseRecord(row)) {
        result.push(row);
        if (result.length === limit) {
          break;
        }
      }
    }
    if (rows.length < LIST_PENDING_BATCH_SIZE) {
      break;
    }
    last = rows.at(-1);
  }
  return result;
}
