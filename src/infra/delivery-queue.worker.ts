import { randomUUID } from "node:crypto";
import type { CommandReplyPages } from "../channels/message/command-reply-pages.types.js";
import { createRenderedMessageBatchPlan } from "../channels/message/rendered-batch.js";
import type { OpenClawStateDatabase } from "../state/openclaw-state-db-contract.js";
import { runOpenClawStateWriteTransaction } from "../state/openclaw-state-db.js";
import type {
  WorkerOperationContext,
  WorkerOperationHandlers,
} from "../state/worker-operation-registry.js";
import { loadDeliveryQueueEntryInDatabase } from "./delivery-queue-sqlite-bound.js";
import {
  claimDeliveryQueueEntryPlatformSendInDatabase,
  renewDeliveryQueueEntryPlatformSendLeaseInDatabase,
  dispatchDeliveryQueueEntryPlatformSendInDatabase,
  promoteDeliveryQueueEntryPlatformSendInDatabase,
  transitionOwnedDeliveryQueueEntryInDatabase,
} from "./delivery-queue-sqlite-claim.kernel.js";
import {
  completePendingDeliveryQueueEntryInDatabase,
  replacePendingDeliveryQueueEntryInDatabase,
  upsertDeliveryQueueEntryOnceAcrossNamespacesInDatabase,
} from "./delivery-queue-sqlite-namespace.kernel.js";
import {
  countFailedDeliveryQueueEntriesInDatabase,
  countPendingDeliveryQueueEntriesInDatabase,
  inspectDeliveryQueueReceiptInDatabase,
  deleteDeliveryQueueEntryInDatabase,
  pruneExpiredDeliveryQueueTombstonesInDatabase,
  prepareDeliveryQueueTerminalEntry,
  reserveDeliveryQueueEntryAttemptInDatabase,
  terminalizePendingDeliveryQueueEntryInDatabase,
  updateDeliveryQueueEntryInDatabase,
  upsertDeliveryQueueEntryInDatabase,
} from "./delivery-queue-sqlite.kernel.js";
import {
  ackDeliveryInDatabase,
  retireUnsentDeliveryInDatabase,
} from "./outbound/delivery-queue-ack.kernel.js";
import { executeDeliveryQueueEnqueue } from "./outbound/delivery-queue-enqueue.worker.js";
import {
  createDeliveryQueueMediaRetentionInDatabase,
  loadDeliveryQueueMediaRetentionSnapshotInDatabase,
} from "./outbound/delivery-queue-media-staging.kernel.js";
import {
  DELIVERY_QUEUE_MEDIA_STAGING_QUEUE_NAME,
  OUTBOUND_DELIVERY_PREPARATION_QUEUE_NAME,
  OUTBOUND_DELIVERY_QUEUE_NAME,
  OUTBOUND_DELIVERY_MIGRATION_QUEUE_NAME,
  OUTBOUND_LEGACY_PREPARATION_QUEUE_NAME,
  LEGACY_OUTBOUND_DELIVERY_QUEUE_NAME,
  OUTBOUND_EXECUTABLE_QUEUE_NAMES,
  outboundDeliveryQueueName,
} from "./outbound/delivery-queue-namespaces.js";
import {
  findDeliveryIntentOwnersInDatabase,
  resolveOutboundDeliveryQueueNameInDatabase,
} from "./outbound/delivery-queue-ownership.kernel.js";
import { executePendingDeliveryFailure } from "./outbound/delivery-queue-pending-failure.worker.js";
import {
  decodeOutboundDeliverySnapshot,
  encodeOutboundDeliverySnapshot,
  projectOutboundDelivery,
} from "./outbound/delivery-queue-projection.js";
import type { AckDeliveryOptions } from "./outbound/delivery-queue-settlement.types.js";
import {
  loadOutboundDeliveryInDatabase,
  restoreDeliveryAttemptBeforeDispatchInDatabase,
} from "./outbound/delivery-queue-storage.kernel.js";
import type {
  StableDeliveryPreparation,
  OutboundDeliverySnapshot,
} from "./outbound/delivery-queue-storage.types.js";
import {
  FINAL_TEXT_RECOVERY_MAX_ATTEMPTS,
  hasActiveDeliveryOwner,
  type QueuedDelivery,
  type DeliveryFailureSettlement,
} from "./outbound/delivery-queue-types.js";
import { isFormattedCommandPage, preparedCommandText } from "./outbound/prepared-batch.js";

type OutboundDeliveryMutation = {
  id: string;
  expectedPlatformSendAttemptId?: string | null;
} & (
  | {
      kind: "fail" | "fail-before-send" | "fail-after-send";
      error: string;
      ambiguousTransportError?: true;
    }
  | { kind: "start" | "dispatch"; route?: { replyToId?: string | null } }
  | { kind: "unknown" }
  | ({
      kind: "page-result";
      expectedPlatformSendAttemptId: string;
      position: number;
      // Expansion keeps the position but replaces a formatted head with plain transport.
      expectedFormatted: boolean;
    } & (
      | { outcome: "sent"; messageId: string }
      | { outcome: "skip" | "expand"; messageId?: never }
    ))
);

function claimPreparation(
  database: OpenClawStateDatabase,
  id: string,
): { status: "claimed"; entry: StableDeliveryPreparation } | { status: "existing" } {
  const now = Date.now();
  const proposed: StableDeliveryPreparation = {
    id,
    enqueuedAt: now,
    retryCount: 0,
    attemptCount: 0,
    retainOnFailure: true,
    preparationState: "claimed",
    preparationOwnerId: randomUUID(),
    preparationLeaseExpiresAt: now + 5 * 60_000,
  };
  const queueName = OUTBOUND_DELIVERY_PREPARATION_QUEUE_NAME;
  if (
    upsertDeliveryQueueEntryOnceAcrossNamespacesInDatabase(database, {
      queueName,
      entry: proposed,
      conflictQueueNames: [
        ...OUTBOUND_EXECUTABLE_QUEUE_NAMES,
        OUTBOUND_DELIVERY_MIGRATION_QUEUE_NAME,
        OUTBOUND_LEGACY_PREPARATION_QUEUE_NAME,
        LEGACY_OUTBOUND_DELIVERY_QUEUE_NAME,
      ],
    })
  ) {
    return { status: "claimed", entry: proposed };
  }
  const stored = loadDeliveryQueueEntryInDatabase(database, queueName, id, "pending");
  // SAFETY: Only this preparation owner writes the payload-free namespace.
  const current = stored as StableDeliveryPreparation | null;
  if (!current || (current.preparationLeaseExpiresAt ?? 0) > Date.now()) {
    return { status: "existing" };
  }
  if (current.preparationState !== "claimed") {
    terminalizePendingDeliveryQueueEntryInDatabase(
      database,
      prepareDeliveryQueueTerminalEntry({ queueName, id, entry: current }),
    );
    return { status: "existing" };
  }
  return replacePendingDeliveryQueueEntryInDatabase(database, {
    queueName,
    expectedEntry: current,
    replacementEntry: proposed,
  })
    ? { status: "claimed", entry: proposed }
    : { status: "existing" };
}

function mutateOutbound(
  database: OpenClawStateDatabase,
  input: OutboundDeliveryMutation,
): CommandReplyPages | undefined {
  let updatedPages: CommandReplyPages | undefined;
  const queueName = resolveOutboundDeliveryQueueNameInDatabase(database, input.id);
  const claimId = input.expectedPlatformSendAttemptId;
  if ((input.kind === "start" || input.kind === "dispatch") && typeof claimId === "string") {
    const mutate =
      input.kind === "start"
        ? promoteDeliveryQueueEntryPlatformSendInDatabase
        : dispatchDeliveryQueueEntryPlatformSendInDatabase;
    if (!mutate(database, { queueName, id: input.id, claimId, route: input.route })) {
      throw new Error(`Delivery platform claim was lost: ${input.id}`);
    }
    return undefined;
  }
  const update = (entry: QueuedDelivery): QueuedDelivery => {
    const now = Date.now();
    switch (input.kind) {
      case "page-result": {
        const pages = preparedCommandText(entry.preparedBatch);
        const head = entry.preparedBatch.entries[0];
        if (
          !claimId ||
          !pages?.remaining.length ||
          pages.accepted + (pages.skipped ?? 0) !== input.position ||
          head?.status !== "accepted" ||
          entry.platformSendAttemptId !== claimId
        ) {
          throw new Error("Command page no longer owns the pending reply");
        }
        const page = pages.remaining[0]!;
        const formatted = isFormattedCommandPage(page);
        if (input.expectedFormatted !== formatted) {
          throw new Error("Command result does not match the active page transport");
        }
        if (input.outcome !== "sent" && input.messageId !== undefined) {
          throw new Error("Unsent command page cannot carry a receipt");
        }
        const next = { ...pages, remaining: pages.remaining.slice(1) };
        switch (input.outcome) {
          case "sent":
            if (typeof input.messageId !== "string" || !/^[1-9]\d*$/u.test(input.messageId)) {
              throw new Error("Command page acceptance needs a Telegram message ID");
            }
            next.accepted++;
            next.lastMessageId = input.messageId;
            break;
          case "skip":
            next.skipped = (pages.skipped ?? 0) + 1;
            break;
          case "expand": {
            if (!formatted) {
              throw new Error("Cannot expand a plain command page");
            }
            // Older single-part formatted heads have no frozen fallback list.
            const fallback = page.fallback?.length
              ? page.fallback
              : [
                  {
                    plainText: page.plainText,
                    sourceText: page.plainText,
                    sourceTextMode: "markdown" as const,
                    ...(page.literalOnly ? { literalOnly: true as const } : {}),
                  },
                ];
            next.remaining = [...fallback, ...next.remaining];
            break;
          }
          default:
            throw new Error("Unknown command page outcome");
        }
        updatedPages = next;
        // Replace the executable payload itself, not just a new-reader cursor.
        // An older binary has no copy of the checkpointed prefix to replay.
        const payload = {
          ...head.payload,
          channelData: undefined,
          text: next.remaining.map((part) => part.plainText).join("\n"),
        };
        return {
          ...entry,
          preparedBatch: {
            ...entry.preparedBatch,
            entries: [{ ...head, payload, preparedText: next }],
          },
          renderedBatchPlan: createRenderedMessageBatchPlan(next.remaining.length ? [payload] : []),
          // The current producer owns the tail, but has not dispatched its head.
          recoveryState: "producer_claimed",
          producerClaimId: input.expectedPlatformSendAttemptId,
          platformSendAttemptId: undefined,
          platformSendStartedAt: undefined,
          ambiguousTransportError: undefined,
          lastError: undefined,
          lastAttemptAt: undefined,
        };
      }
      case "fail":
      case "fail-before-send":
      case "fail-after-send": {
        // Receipts for earlier pages do not make an undispatched remainder ambiguous.
        const beforeSend =
          input.kind === "fail-before-send" ||
          (preparedCommandText(entry.preparedBatch) && entry.recoveryState === "producer_claimed");
        return {
          ...entry,
          retryCount: entry.retryCount + 1,
          lastAttemptAt: now,
          lastError: input.error,
          ambiguousTransportError: beforeSend ? undefined : input.ambiguousTransportError,
          maxRetries:
            entry.retryAmbiguousFinalText === true && input.ambiguousTransportError === true
              ? FINAL_TEXT_RECOVERY_MAX_ATTEMPTS
              : entry.maxRetries,
          availableAt: undefined,
          producerClaimId: undefined,
          ...(beforeSend
            ? {
                platformSendAttemptId: undefined,
                platformSendStartedAt: undefined,
                recoveryState: undefined,
              }
            : input.kind === "fail-after-send"
              ? {
                  platformSendStartedAt: entry.platformSendStartedAt ?? now,
                  recoveryState: "unknown_after_send",
                }
              : {
                  recoveryState:
                    entry.recoveryState === "producer_claimed" ? undefined : entry.recoveryState,
                }),
        };
      }
      case "start":
      case "dispatch":
        return {
          ...entry,
          availableAt: undefined,
          producerClaimId: undefined,
          platformSendStartedAt:
            input.kind === "dispatch" ? now : (entry.platformSendStartedAt ?? now),
          ...(input.route && "replyToId" in input.route
            ? { effectiveReplyToId: input.route.replyToId ?? null }
            : {}),
          recoveryState:
            input.kind === "dispatch" && entry.recoveryState === "unknown_after_send"
              ? entry.recoveryState
              : "send_attempt_started",
        };
      case "unknown":
        return {
          ...entry,
          availableAt:
            claimId &&
            entry.requiresProducerClaim === true &&
            entry.platformSendAttemptId === claimId
              ? entry.availableAt
              : undefined,
          producerClaimId: undefined,
          platformSendStartedAt: entry.platformSendStartedAt ?? now,
          recoveryState: "unknown_after_send",
        };
    }
    return input satisfies never;
  };
  if (claimId !== undefined) {
    const changed = transitionOwnedDeliveryQueueEntryInDatabase(
      database,
      { queueName, id: input.id, platformSendAttemptId: claimId },
      (entry) => {
        upsertDeliveryQueueEntryInDatabase(
          { queueName, entry: update(projectOutboundDelivery(queueName, entry)) },
          database,
        );
      },
    );
    if (!changed) {
      throw new Error(`Delivery platform claim was lost: ${input.id}`);
    }
  } else {
    updateDeliveryQueueEntryInDatabase(database, queueName, input.id, (entry) => {
      return update(projectOutboundDelivery(queueName, entry));
    });
  }
  return updatedPages;
}

function stageFailure(
  database: OpenClawStateDatabase,
  input: {
    entry: QueuedDelivery;
    settlement: DeliveryFailureSettlement;
    claimedAttemptId?: string;
  },
): QueuedDelivery | undefined {
  const { entry, settlement, claimedAttemptId } = input;
  const queueName = outboundDeliveryQueueName(entry);
  if (entry.settlement) {
    const current = loadOutboundDeliveryInDatabase(database, entry.id, "unfinished");
    return current && JSON.stringify(current) === JSON.stringify(entry) ? current : undefined;
  }
  const reclaim = entry.recoveryState === "producer_claimed" && claimedAttemptId === undefined;
  const attemptId = reclaim
    ? claimDeliveryQueueEntryPlatformSendInDatabase(database, { queueName, id: entry.id })
    : (claimedAttemptId ?? entry.platformSendAttemptId ?? null);
  if (reclaim && !attemptId) {
    return undefined;
  }
  let staged: QueuedDelivery | undefined;
  transitionOwnedDeliveryQueueEntryInDatabase(
    database,
    { queueName, id: entry.id, platformSendAttemptId: attemptId ?? null },
    (current) => {
      if (
        !reclaim &&
        claimedAttemptId === undefined &&
        hasActiveDeliveryOwner(current, Date.now())
      ) {
        return;
      }
      staged = {
        ...projectOutboundDelivery(queueName, current),
        recoveryState: "settlement_pending",
        settlement,
      };
      upsertDeliveryQueueEntryInDatabase(
        { queueName, entry: staged, status: "failed", updatePendingOnly: true },
        database,
      );
    },
  );
  return staged;
}

function writeOperation<Input, Output>(
  operationLabel: string,
  operation: (database: OpenClawStateDatabase, input: Input) => Output,
) {
  return (input: Input, { open, stateOptions }: WorkerOperationContext): Output =>
    runOpenClawStateWriteTransaction(
      (database) => operation(database, input),
      { database: open(), ...stateOptions() },
      { operationLabel },
    );
}

function readOperation<Input, Output>(
  operation: (database: OpenClawStateDatabase, input: Input) => Output,
) {
  return (input: Input, { open }: WorkerOperationContext): Output => operation(open(), input);
}

export const deliveryQueueOperations = {
  "deliveryQueue.claimPreparation": writeOperation(
    "deliveryQueue.claimPreparation",
    (database, input: { id: string }) => claimPreparation(database, input.id),
  ),
  "deliveryQueue.replacePreparation": writeOperation(
    "deliveryQueue.replacePreparation",
    (
      database,
      input: {
        expectedEntry: StableDeliveryPreparation;
        replacementEntry: StableDeliveryPreparation;
      },
    ) =>
      replacePendingDeliveryQueueEntryInDatabase(database, {
        queueName: OUTBOUND_DELIVERY_PREPARATION_QUEUE_NAME,
        ...input,
      }),
  ),
  "deliveryQueue.completePreparation": writeOperation(
    "deliveryQueue.completePreparation",
    (database, input: { expectedEntry: StableDeliveryPreparation }) =>
      completePendingDeliveryQueueEntryInDatabase(database, {
        queueName: OUTBOUND_DELIVERY_PREPARATION_QUEUE_NAME,
        ...input,
      }),
  ),
  "deliveryQueue.failPreparation": writeOperation(
    "deliveryQueue.failPreparation",
    (database, input: { entry: StableDeliveryPreparation }) => {
      terminalizePendingDeliveryQueueEntryInDatabase(
        database,
        prepareDeliveryQueueTerminalEntry({
          queueName: OUTBOUND_DELIVERY_PREPARATION_QUEUE_NAME,
          id: input.entry.id,
          entry: input.entry,
        }),
      );
    },
  ),
  "deliveryQueue.mutateOutbound": writeOperation("deliveryQueue.mutateOutbound", mutateOutbound),
  "deliveryQueue.reserveOutbound": writeOperation(
    "deliveryQueue.reserveOutbound",
    (
      database,
      input: { id: string; maxAttempts: number; expectedPlatformSendAttemptId?: string },
    ) =>
      reserveDeliveryQueueEntryAttemptInDatabase(database, {
        ...input,
        queueName: resolveOutboundDeliveryQueueNameInDatabase(database, input.id),
      }),
  ),
  "deliveryQueue.restoreOutbound": writeOperation(
    "deliveryQueue.restoreOutbound",
    (
      database,
      input: {
        entry: OutboundDeliverySnapshot;
        reservedAttemptCount: number;
        claimedAttemptId?: string;
      },
    ) =>
      restoreDeliveryAttemptBeforeDispatchInDatabase(
        database,
        decodeOutboundDeliverySnapshot(input.entry),
        input.reservedAttemptCount,
        input.claimedAttemptId,
      ),
  ),
  "deliveryQueue.stageFailure": writeOperation(
    "deliveryQueue.stageFailure",
    (
      database,
      input: {
        entry: OutboundDeliverySnapshot;
        settlementEntry: OutboundDeliverySnapshot;
        claimedAttemptId?: string;
      },
    ) => {
      const entry = decodeOutboundDeliverySnapshot(input.entry);
      const settlementEntry = decodeOutboundDeliverySnapshot(input.settlementEntry);
      if (
        settlementEntry.id !== entry.id ||
        input.settlementEntry.queueName !== input.entry.queueName ||
        !settlementEntry.settlement
      ) {
        throw new Error(`Invalid outbound delivery settlement snapshot: ${entry.id}`);
      }
      const staged = stageFailure(database, {
        entry,
        settlement: settlementEntry.settlement,
        claimedAttemptId: input.claimedAttemptId,
      });
      return staged && encodeOutboundDeliverySnapshot(staged);
    },
  ),
  "deliveryQueue.finalizeFailure": writeOperation(
    "deliveryQueue.finalizeFailure",
    (database, input: { entry: OutboundDeliverySnapshot }) => {
      const entry = decodeOutboundDeliverySnapshot(input.entry);
      return (
        terminalizePendingDeliveryQueueEntryInDatabase(
          database,
          prepareDeliveryQueueTerminalEntry({
            queueName: outboundDeliveryQueueName(entry),
            id: entry.id,
            entry,
            expectedStatus: "failed",
          }),
        ).status === "terminalized"
      );
    },
  ),
  "deliveryQueue.retireUnsent": writeOperation(
    "deliveryQueue.retireUnsent",
    (
      database,
      input: { id: string; producerClaimId: string; stateDir?: string; terminalOutcome?: "failed" },
    ) => retireUnsentDeliveryInDatabase(database, input, input.terminalOutcome),
  ),
  "deliveryQueue.claimPlatformSend": writeOperation(
    "deliveryQueue.claimPlatformSend",
    (
      database,
      input: Omit<
        Parameters<typeof claimDeliveryQueueEntryPlatformSendInDatabase>[1],
        "queueName"
      > & { claimId: string; reserveBlindReplayUpTo?: number },
    ) => {
      const queueName = resolveOutboundDeliveryQueueNameInDatabase(database, input.id);
      const claimId = claimDeliveryQueueEntryPlatformSendInDatabase(
        database,
        { ...input, queueName },
        input.claimId,
      );
      if (claimId && input.reserveBlindReplayUpTo !== undefined) {
        const reservation = reserveDeliveryQueueEntryAttemptInDatabase(database, {
          queueName,
          id: input.id,
          expectedPlatformSendAttemptId: claimId,
          maxAttempts: Math.min(FINAL_TEXT_RECOVERY_MAX_ATTEMPTS, input.reserveBlindReplayUpTo),
        });
        if (reservation.status === "exhausted") {
          // Roll back the claim too: a paid-looking producer cannot escape this transaction.
          throw new Error("delivery retry budget exhausted");
        }
      }
      return claimId;
    },
  ),
  "deliveryQueue.renewPlatformSendLease": writeOperation(
    "deliveryQueue.renewPlatformSendLease",
    (
      database,
      input: Omit<
        Parameters<typeof renewDeliveryQueueEntryPlatformSendLeaseInDatabase>[1],
        "queueName"
      >,
    ) =>
      renewDeliveryQueueEntryPlatformSendLeaseInDatabase(database, {
        ...input,
        queueName: resolveOutboundDeliveryQueueNameInDatabase(database, input.id),
      }),
  ),
  "deliveryQueue.ack": writeOperation(
    `mutate owned ${OUTBOUND_DELIVERY_QUEUE_NAME} delivery platform send`,
    (database, input: { id: string; stateDir: string; options?: AckDeliveryOptions }) =>
      ackDeliveryInDatabase(database, input.id, input.stateDir, input.options),
  ),
  "deliveryQueue.enqueue": (
    input: Parameters<typeof executeDeliveryQueueEnqueue>[0],
    { open, stateOptions },
  ) => executeDeliveryQueueEnqueue(input, { database: open(), ...stateOptions() }),
  "deliveryQueue.failPending": (
    input: Parameters<typeof executePendingDeliveryFailure>[0],
    { open, stateOptions },
  ) => executePendingDeliveryFailure(input, { database: open(), ...stateOptions() }),
  "deliveryQueue.findIntentOwners": readOperation(findDeliveryIntentOwnersInDatabase),
  "deliveryQueue.inspectReceipt": readOperation(inspectDeliveryQueueReceiptInDatabase),
  "deliveryQueue.countFailed": (_input: undefined, { open }) =>
    countFailedDeliveryQueueEntriesInDatabase(open()),
  "deliveryQueue.countPending": (input: { queueNames: string[] }, { open }) =>
    countPendingDeliveryQueueEntriesInDatabase(open(), input.queueNames),
  "deliveryQueue.pruneTombstones": (_input: undefined, { open }) =>
    pruneExpiredDeliveryQueueTombstonesInDatabase(open()),
  "deliveryQueue.createMediaRetention": writeOperation(
    "deliveryQueue.createMediaRetention",
    (
      database,
      input: {
        artifacts: string[];
        entryKind: Parameters<typeof createDeliveryQueueMediaRetentionInDatabase>[2];
        prepared: { id: string; enqueuedAt: number };
      },
    ) =>
      createDeliveryQueueMediaRetentionInDatabase(
        database,
        input.artifacts,
        input.entryKind,
        input.prepared,
      ),
  ),
  "deliveryQueue.cancelMediaRetention": writeOperation(
    "deliveryQueue.cancelMediaRetention",
    (database, input: { id: string }) =>
      deleteDeliveryQueueEntryInDatabase(
        database,
        DELIVERY_QUEUE_MEDIA_STAGING_QUEUE_NAME,
        input.id,
      ),
  ),
  "deliveryQueue.mediaRetentionSnapshot": readOperation(
    loadDeliveryQueueMediaRetentionSnapshotInDatabase,
  ),
} satisfies WorkerOperationHandlers;
