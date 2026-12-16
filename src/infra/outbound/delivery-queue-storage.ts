import { executeExistingOpenClawStateRead } from "../../state/openclaw-state-db-readonly.js";
// Delivery queue storage persists replayable outbound send intents and tracks
// platform-send recovery state in the shared SQLite queue.
import {
  hydrateOpenClawStateWorkerError,
  retainOpenClawStateWorkerErrorPayload,
} from "../../state/openclaw-state-worker-error.js";
import {
  emptyOutboundDeliveryQueueAdmission,
  notifyOutboundDeliveryEnqueued,
} from "../delivery-queue-cache.js";
import type { InitialDeliveryProducerClaim } from "../delivery-queue-sqlite-claim.kernel.js";
import {
  captureDeliveryQueueStateContext,
  type DeliveryQueueStateContext,
  loadDeliveryQueueEntries,
} from "../delivery-queue-sqlite.js";
import { executeDeliveryQueueOperation } from "../delivery-queue-worker-store.js";
import type { DeliveryQueueWorkerOperations } from "../delivery-queue.worker-contract.js";
import { generateSecureUuid } from "../secure-random.js";
import { getOrLoadSqliteDatabaseAdmissionForPath } from "../sqlite-database-admission.js";
import {
  createSqliteWorkerOperationAdmission,
  observeSqliteWorkerCommittedFacts,
} from "../sqlite-worker-operation-admission.js";
import type { SqliteWorkerOperationSettlement } from "../sqlite-worker-operation-settlement.js";
import { OutboundDeliveryError, PlatformMessageNotDispatchedError } from "./deliver-types.js";
import { failPendingDelivery } from "./delivery-queue-ack.js";
import { collectEntrySpoolPaths } from "./delivery-queue-media-spool.js";
import {
  LEGACY_OUTBOUND_DELIVERY_QUEUE_NAME,
  OUTBOUND_DELIVERY_MIGRATION_QUEUE_NAME,
  OUTBOUND_DELIVERY_QUEUE_NAME,
  OUTBOUND_LEGACY_PREPARATION_QUEUE_NAME,
} from "./delivery-queue-media-staging.js";
import { StableDeliveryPreparationLostError } from "./delivery-queue-preparation.js";
import {
  decodeOutboundDeliverySnapshot,
  encodeOutboundDeliverySnapshot,
  projectOutboundDelivery,
  projectQueuedDeliveryOptions,
} from "./delivery-queue-projection.js";
import type { StableDeliveryPreparation } from "./delivery-queue-storage.types.js";
import type {
  LegacyQueuedDelivery,
  LegacyQueuedDeliveryPreparation,
  DeliveryFailureSettlement,
  QueuedDelivery,
  QueuedDeliveryPayload,
} from "./delivery-queue-types.js";
import {
  preparedOutboundPayloads,
  createUnmodifiedPreparedOutboundBatch,
  projectPreparedOutboundBatchForStorage,
  type PreparedOutboundBatch,
} from "./prepared-batch.js";

export { ackDelivery } from "./delivery-queue-ack.js";

export type {
  LegacyQueuedDelivery,
  LegacyQueuedDeliveryPreparation,
  QueuedDelivery,
  QueuedReplyPayloadSendingHook,
} from "./delivery-queue-types.js";

export async function findDeliveryIntentOwner(
  id: string,
  stateDir?: string,
  context?: DeliveryQueueStateContext,
) {
  return (await findDeliveryIntentOwners([id], stateDir, context))[0] ?? null;
}

/** Resolve one ordered batch without reopening the store for each intent. */
async function findDeliveryIntentOwners(
  ids: readonly string[],
  stateDir?: string,
  context?: DeliveryQueueStateContext,
) {
  if (ids.length === 0) {
    return [];
  }
  const captured = context ?? captureDeliveryQueueStateContext(stateDir);
  return executeDeliveryQueueOperation(captured, stateDir, {
    type: "deliveryQueue.findIntentOwners",
    input: { ids: [...ids] },
  });
}

function preparedBatchFromLowLevelInput(params: QueuedDeliveryPayload): PreparedOutboundBatch {
  if (params.preparedBatch) {
    return params.preparedBatch;
  }
  if (!params.payloads) {
    throw new Error("Delivery queue entry requires a prepared payload batch");
  }
  return createUnmodifiedPreparedOutboundBatch(params.payloads);
}

type QueuedDeliveryAdmissionPayload = QueuedDeliveryPayload & {
  initialProducerClaim?: InitialDeliveryProducerClaim;
};

function createQueuedDelivery(
  params: QueuedDeliveryAdmissionPayload,
  id: string,
  retainOnFailure: boolean,
): QueuedDelivery {
  return {
    id,
    enqueuedAt: Date.now(),
    ...projectQueuedDeliveryOptions(params),
    queuePolicy: params.queuePolicy,
    requireUnknownSendReconciliation: params.requireUnknownSendReconciliation,
    retryAmbiguousFinalText: params.retryAmbiguousFinalText,
    ...(params.initialProducerClaim ??
      (params.requiresProducerClaim === true ? { requiresProducerClaim: true } : {})),
    preparedBatch: projectPreparedOutboundBatchForStorage(preparedBatchFromLowLevelInput(params)),
    reply: params.reply,
    sessionGeneration: params.sessionGeneration,
    deliveryCompletion: params.deliveryCompletion,
    completionRetention: params.completionRetention,
    cronRunReceipt: params.cronRunReceipt,
    ...(retainOnFailure ? { retainOnFailure: true as const } : {}),
    legacyUnknownSendReconciliation: params.legacyUnknownSendReconciliation,
    legacyPreparedContentUnavailable: params.legacyPreparedContentUnavailable,
    maxRetries: params.maxRetries,
    retryCount: 0,
    attemptCount: 0,
  };
}

/** Keep uncertain publication with recovery even when the broker returns a cleanup error. */
async function enqueueQueuedDelivery(
  input: DeliveryQueueWorkerOperations["deliveryQueue.enqueue"]["input"],
  context: DeliveryQueueStateContext,
) {
  let settlement: Promise<SqliteWorkerOperationSettlement> | undefined;
  let result: DeliveryQueueWorkerOperations["deliveryQueue.enqueue"]["output"];
  try {
    result = await executeDeliveryQueueOperation(
      context,
      context.stateDir,
      {
        type: "deliveryQueue.enqueue",
        input,
      },
      {
        createAdmission: (retained) => {
          settlement = retained.settled;
          // This operation observes native settlement; it grants no additional authority.
          const admission = createSqliteWorkerOperationAdmission(() => {
            throw new Error("Delivery enqueue does not request host transaction admission");
          });
          observeSqliteWorkerCommittedFacts(admission, () =>
            notifyOutboundDeliveryEnqueued(context.stateDir),
          );
          return { nativeLocations: [], admission };
        },
      },
    );
  } catch (cause) {
    if (settlement && (await settlement).kind !== "not-entered") {
      const error = new OutboundDeliveryError("Delivery queue publication could not be confirmed", {
        cause,
      });
      // Even a completed rejection may follow COMMIT and coordinator cleanup.
      error.queueCustody = "held";
      throw error;
    }
    throw cause;
  }
  if (typeof result !== "string") {
    const error = new Error("Delivery queue publication failed");
    retainOpenClawStateWorkerErrorPayload(error, result.error);
    // A full rollback result proves nonpublication; do not reclassify it as uncertain execution.
    const failure = new OutboundDeliveryError(
      "Delivery queue admission rejected before publication",
      {
        cause: new PlatformMessageNotDispatchedError("Delivery was not queued or sent", {
          cause: hydrateOpenClawStateWorkerError(error, { includeOrdinary: true }),
        }),
        stage: "queue",
      },
    );
    failure.queueCustody = "released";
    throw failure;
  }
  if (result === (input.kind === "prepared" ? "staging-missing" : "missing")) {
    throw new Error(`Delivery queue media stage expired before enqueue: ${input.mediaStageId}`);
  }
  return result;
}

/** Persist a delivery entry before attempting send. Returns the entry ID. */
export async function enqueueDelivery(
  params: QueuedDeliveryAdmissionPayload,
  stateDir?: string,
  mediaStageId?: string,
  context?: DeliveryQueueStateContext,
): Promise<string> {
  const captured = context ?? captureDeliveryQueueStateContext(stateDir);
  const id = generateSecureUuid();
  const entry = createQueuedDelivery(
    params,
    id,
    params.deliveryCompletion !== undefined || params.completionRetention !== undefined,
  );
  const result = await enqueueQueuedDelivery(
    { kind: "random", entryJson: JSON.stringify(entry), mediaStageId },
    captured,
  );
  if (result === "existing") {
    throw new Error(`Delivery queue entry already exists: ${OUTBOUND_DELIVERY_QUEUE_NAME}/${id}`);
  }
  return id;
}

/** Inserts one stable queue id without replacing prior pending or completed ownership. */
export async function enqueueDeliveryOnce(
  params: QueuedDeliveryAdmissionPayload,
  id: string,
  stateDir?: string,
  mediaStageId?: string,
  context?: DeliveryQueueStateContext,
): Promise<{ id: string; created: boolean }> {
  const normalizedId = id.trim();
  if (!normalizedId) {
    throw new Error("Stable delivery queue id is required");
  }
  const captured = context ?? captureDeliveryQueueStateContext(stateDir);
  const entry = createQueuedDelivery(params, normalizedId, true);
  const result = await enqueueQueuedDelivery(
    { kind: "stable", entryJson: JSON.stringify(entry), mediaStageId },
    captured,
  );
  return { id: normalizedId, created: result === "created" };
}

/** Atomically replaces a payload-free stable preparation owner with prepared custody. */
export async function enqueuePreparedDeliveryOnce(
  params: QueuedDeliveryAdmissionPayload,
  id: string,
  preparation: StableDeliveryPreparation,
  stateDir?: string,
  mediaStageId?: string,
  context?: DeliveryQueueStateContext,
): Promise<{ id: string; created: boolean }> {
  const normalizedId = id.trim();
  if (!normalizedId || normalizedId !== preparation.id) {
    throw new Error("Stable delivery preparation id is invalid");
  }
  const captured = context ?? captureDeliveryQueueStateContext(stateDir);
  const entry = createQueuedDelivery(params, normalizedId, true);
  const result = await enqueueQueuedDelivery(
    {
      kind: "prepared",
      entryJson: JSON.stringify(entry),
      preparationJson: JSON.stringify(preparation),
      mediaStageId,
    },
    captured,
  );
  if (result !== "moved") {
    throw new StableDeliveryPreparationLostError(normalizedId);
  }
  return { id: normalizedId, created: true };
}

/** Update retry evidence on the queue worker's exact namespace and claim. */
function deliveryFailureRecorder(kind: "fail" | "fail-before-send" | "fail-after-send") {
  return async (
    id: string,
    error: string,
    stateDir?: string,
    expectedPlatformSendAttemptId?: string | null,
    context?: DeliveryQueueStateContext,
    ambiguousTransportError?: true,
  ): Promise<void> => {
    await executeDeliveryQueueOperation(context, stateDir, {
      type: "deliveryQueue.mutateOutbound",
      input: { kind, id, error, expectedPlatformSendAttemptId, ambiguousTransportError },
    });
  };
}

export const failDelivery = deliveryFailureRecorder("fail");
export const failDeliveryBeforePlatformSend = deliveryFailureRecorder("fail-before-send");
export const failDeliveryAfterPlatformSend = deliveryFailureRecorder("fail-after-send");

export { claimDeliveryPlatformSendAttempt } from "./delivery-queue-platform-lease.js";

export async function reserveDeliveryAttempt(
  id: string,
  maxAttempts: number,
  stateDir?: string,
  expectedPlatformSendAttemptId?: string,
  context?: DeliveryQueueStateContext,
) {
  return await executeDeliveryQueueOperation(context, stateDir, {
    type: "deliveryQueue.reserveOutbound",
    input: { id, maxAttempts, expectedPlatformSendAttemptId },
  });
}

/** Restore only the exact reserved attempt before recipient-visible dispatch. */
export async function restoreDeliveryAttemptBeforeDispatch(
  entry: QueuedDelivery,
  reservedAttemptCount: number,
  stateDir?: string,
  claimedAttemptId?: string,
  context?: DeliveryQueueStateContext,
): Promise<void> {
  await executeDeliveryQueueOperation(context, stateDir, {
    type: "deliveryQueue.restoreOutbound",
    input: { entry: encodeOutboundDeliverySnapshot(entry), reservedAttemptCount, claimedAttemptId },
  });
}

function deliveryPlatformSendRecorder(kind: "start" | "dispatch") {
  return async (
    id: string,
    stateDir?: string,
    route?: { replyToId?: string | null },
    expectedPlatformSendAttemptId?: string | null,
    context?: DeliveryQueueStateContext,
  ): Promise<void> => {
    await executeDeliveryQueueOperation(context, stateDir, {
      type: "deliveryQueue.mutateOutbound",
      input: {
        kind,
        id,
        route: route && ("replyToId" in route ? { replyToId: route.replyToId } : {}),
        expectedPlatformSendAttemptId,
      },
    });
  };
}

export const markDeliveryPlatformSendAttemptStarted: (
  id: string,
  stateDir?: string,
  route?: { replyToId?: string | null },
  producerClaimId?: string,
  context?: DeliveryQueueStateContext,
) => Promise<void> = deliveryPlatformSendRecorder("start");
export const markDeliveryPlatformSendDispatched = deliveryPlatformSendRecorder("dispatch");

export async function markDeliveryPlatformOutcomeUnknown(
  id: string,
  stateDir?: string,
  expectedPlatformSendAttemptId?: string | null,
  context?: DeliveryQueueStateContext,
): Promise<void> {
  await executeDeliveryQueueOperation(context, stateDir, {
    type: "deliveryQueue.mutateOutbound",
    input: { kind: "unknown", id, expectedPlatformSendAttemptId },
  });
}

async function readOutboundDeliveries(
  input: { id?: string; mode: "pending" | "unfinished" },
  stateDir?: string,
  context?: DeliveryQueueStateContext,
): Promise<QueuedDelivery[]> {
  const captured = context ?? captureDeliveryQueueStateContext(stateDir);
  if (
    input.id === undefined &&
    input.mode === "unfinished" &&
    getOrLoadSqliteDatabaseAdmissionForPath(
      captured.workerContext.admission.databasePath,
      emptyOutboundDeliveryQueueAdmission,
      () => undefined,
    )
  ) {
    captured.workerContext.admission.assertCurrent();
    return [];
  }
  const reply = await executeExistingOpenClawStateRead(
    {
      path: captured.workerContext.admission.databasePath,
      env: captured.workerContext.environment,
    },
    { type: "deliveryQueue.outbound", ...input },
    { context: captured.workerContext, current: true },
  );
  if (!reply) {
    return [];
  }
  return reply.entries.map(({ queueName, entry }) => projectOutboundDelivery(queueName, entry));
}

function outboundDeliveryReader(mode: "pending" | "unfinished") {
  return async (
    id: string,
    stateDir?: string,
    context?: DeliveryQueueStateContext,
  ): Promise<QueuedDelivery | null> =>
    (await readOutboundDeliveries({ id, mode }, stateDir, context))[0] ?? null;
}

export const loadPendingDelivery = outboundDeliveryReader("pending");
export const loadUnfinishedDelivery = outboundDeliveryReader("unfinished");

/** Includes unfinished settlement in FIFO order across both executable formats. */
export async function loadUnfinishedDeliveries(
  stateDir?: string,
  context?: DeliveryQueueStateContext,
): Promise<QueuedDelivery[]> {
  return await readOutboundDeliveries({ mode: "unfinished" }, stateDir, context);
}

/** Close send custody before awaiting completion projection; retain its restart work. */
export async function stageDeliveryFailureSettlement(
  entry: QueuedDelivery,
  settlement: DeliveryFailureSettlement,
  stateDir?: string,
  claimedAttemptId?: string,
  context?: DeliveryQueueStateContext,
): Promise<QueuedDelivery | undefined> {
  const staged = await executeDeliveryQueueOperation(context, stateDir, {
    type: "deliveryQueue.stageFailure",
    input: {
      entry: encodeOutboundDeliverySnapshot(entry),
      settlementEntry: encodeOutboundDeliverySnapshot({ ...entry, settlement }),
      claimedAttemptId,
    },
  });
  return staged && decodeOutboundDeliverySnapshot(staged);
}

export async function finalizeDeliveryFailureSettlement(
  entry: QueuedDelivery,
  stateDir?: string,
  context?: DeliveryQueueStateContext,
): Promise<boolean> {
  return await executeDeliveryQueueOperation(context, stateDir, {
    type: "deliveryQueue.finalizeFailure",
    input: { entry: encodeOutboundDeliverySnapshot(entry) },
  });
}

/** One-time migration inventory; normal recovery never reads the legacy namespace. */
export function loadLegacyPendingDeliveries(stateDir?: string): LegacyQueuedDelivery[] {
  return loadDeliveryQueueEntries(
    LEGACY_OUTBOUND_DELIVERY_QUEUE_NAME,
    stateDir,
  ) as LegacyQueuedDelivery[];
}

/** Prepared legacy rows awaiting media staging and canonical publication. */
export function loadPendingDeliveryMigrations(stateDir?: string): QueuedDelivery[] {
  return loadDeliveryQueueEntries(
    OUTBOUND_DELIVERY_MIGRATION_QUEUE_NAME,
    stateDir,
  ) as QueuedDelivery[];
}

/** Claimed pre-D4 rows whose modifying policy has not safely published yet. */
export function loadPendingLegacyDeliveryPreparations(
  stateDir?: string,
): LegacyQueuedDeliveryPreparation[] {
  return loadDeliveryQueueEntries(
    OUTBOUND_LEGACY_PREPARATION_QUEUE_NAME,
    stateDir,
  ) as LegacyQueuedDeliveryPreparation[];
}

/**
 * Dead-letter the unsent replies of a deleted chat, so that a recreated key never
 * sends them. A send that started stays with its recovery owner.
 */
export async function failChatDeliveries(
  chat: { agentId: string; sessionKey: string },
  stateDir?: string,
  context?: DeliveryQueueStateContext,
): Promise<void> {
  const captured = context ?? captureDeliveryQueueStateContext(stateDir);
  const readLocation = {
    path: captured.workerContext.admission.databasePath,
    env: captured.workerContext.environment,
  };
  const idsReply = await executeExistingOpenClawStateRead(
    readLocation,
    {
      type: "deliveryQueue.pendingSessionIds",
      sessionGeneration: { agentId: chat.agentId, sessionKey: chat.sessionKey },
    },
    { context: captured.workerContext, current: true },
  );
  if (!idsReply || idsReply.type !== "deliveryQueue.pendingSessionIds") {
    return;
  }
  // Keep returned bodies bounded even when one deleted session owns a long backlog.
  const pageSize = 8;
  for (let offset = 0; offset < idsReply.ids.length; offset += pageSize) {
    const pageReply = await executeExistingOpenClawStateRead(
      readLocation,
      {
        type: "deliveryQueue.pendingSessionEntries",
        sessionGeneration: { agentId: chat.agentId, sessionKey: chat.sessionKey },
        ids: idsReply.ids.slice(offset, offset + pageSize).map(({ id }) => id),
      },
      { context: captured.workerContext, current: true },
    );
    if (!pageReply || pageReply.type !== "deliveryQueue.pendingSessionEntries") {
      continue;
    }
    for (const { queueName, entry: storedEntry } of pageReply.entries) {
      const entry = projectOutboundDelivery(queueName, storedEntry);
      if (
        entry.recoveryState === undefined &&
        entry.sessionGeneration?.agentId === chat.agentId &&
        entry.sessionGeneration.sessionKey === chat.sessionKey
      ) {
        await failPendingDelivery({ id: entry.id, entry }, captured.stateDir, captured);
      }
    }
  }
}

/** Move a queue entry out of the pending retry set. */
export async function moveToFailed(
  id: string,
  requestedStateDir?: string,
  expectedPlatformSendAttemptId?: string | null,
  context?: DeliveryQueueStateContext,
): Promise<string[]> {
  const stateDir = context?.stateDir ?? requestedStateDir;
  const entry = await loadPendingDelivery(id, stateDir, context);
  if (!entry) {
    throw new Error(`No pending outbound delivery queue entry ${id}`);
  }
  const result = await failPendingDelivery(
    {
      id,
      entry,
      retainSpoolArtifacts: true,
      ...(expectedPlatformSendAttemptId !== undefined ? { expectedPlatformSendAttemptId } : {}),
    },
    stateDir,
    context,
  );
  if (result.status !== "failed") {
    throw new Error(`Delivery platform claim was lost: ${id}`);
  }
  return collectEntrySpoolPaths(preparedOutboundPayloads(entry.preparedBatch), stateDir);
}
