import {
  settleCronDeliveryInDatabase,
  settleRecoveredFailureAlertInDatabase,
} from "../../cron/store/run-receipt-delivery.js";
import type { OpenClawStateDatabase } from "../../state/openclaw-state-db-contract.js";
import { transitionOwnedDeliveryQueueEntryInDatabase } from "../delivery-queue-sqlite-claim.kernel.js";
import {
  completeLoadedDeliveryQueueEntryInDatabase,
  deleteDeliveryQueueEntryInDatabase,
  prepareDeliveryQueueTerminalEntry,
  terminalizePendingDeliveryQueueEntryInDatabase,
} from "../delivery-queue-sqlite.kernel.js";
import { hasLiveDeliveryQueueClaim } from "../delivery-queue-sqlite.types.js";
import { collectEntrySpoolPaths } from "./delivery-queue-media-paths.js";
import { createDeliveryQueueMediaRetentionInDatabase } from "./delivery-queue-media-staging.kernel.js";
import { outboundDeliveryQueueName } from "./delivery-queue-namespaces.js";
import { resolveOutboundDeliveryQueueNameInDatabase } from "./delivery-queue-ownership.kernel.js";
import type {
  AckDeliveryOptions,
  FailPendingDeliveryResult,
} from "./delivery-queue-settlement.types.js";
import type { QueuedDelivery } from "./delivery-queue-types.js";
import { preparedOutboundPayloads } from "./prepared-batch.js";

export function retireUnsentDeliveryInDatabase(
  database: OpenClawStateDatabase,
  params: {
    id: string;
    producerClaimId: string;
    stateDir?: string;
  },
  terminalOutcome?: "failed",
): { spoolPaths: string[]; retention?: string } | undefined {
  const stateDir = params.stateDir;
  const queueName = resolveOutboundDeliveryQueueNameInDatabase(database, params.id);
  let retired: { spoolPaths: string[]; retention?: string } | undefined;
  transitionOwnedDeliveryQueueEntryInDatabase(
    database,
    {
      queueName,
      id: params.id,
      platformSendAttemptId: params.producerClaimId,
    },
    (current) => {
      if (
        current.recoveryState !== "producer_claimed" ||
        current.platformSendAttemptId !== undefined ||
        current.platformSendStartedAt !== undefined ||
        !hasLiveDeliveryQueueClaim(current, params.producerClaimId, Date.now())
      ) {
        return;
      }
      // SAFETY: This namespace's pending rows contain the prepared outbound batch.
      const entry = current as QueuedDelivery;
      if (terminalOutcome === "failed" && entry.deliveryCompletion) {
        return;
      }
      const artifacts = collectEntrySpoolPaths(
        preparedOutboundPayloads(entry.preparedBatch),
        stateDir,
      );
      if (
        terminalOutcome === "failed" &&
        terminalizePendingDeliveryQueueEntryInDatabase(
          database,
          prepareDeliveryQueueTerminalEntry({
            queueName,
            id: entry.id,
            entry,
            expectedStatus: "pending",
          }),
        ).status !== "terminalized"
      ) {
        return;
      }
      const retention = artifacts.length
        ? createDeliveryQueueMediaRetentionInDatabase(
            database,
            artifacts,
            "outbound-media-recovery-lease",
          )
        : undefined;
      if (terminalOutcome !== "failed") {
        deleteDeliveryQueueEntryInDatabase(database, queueName, entry.id);
      }
      retired = { spoolPaths: artifacts, retention };
    },
  );
  return retired;
}

export function ackDeliveryInDatabase(
  database: OpenClawStateDatabase,
  id: string,
  requestedStateDir?: string,
  options?: AckDeliveryOptions,
): { spoolPaths: string[]; cronStoreKey?: string } {
  const stateDir = requestedStateDir;
  const queueName = resolveOutboundDeliveryQueueNameInDatabase(database, id);
  let spoolPaths: string[] = [];
  let cronStoreKey: string | undefined;
  const hasExpectedClaim = Boolean(options && "expectedPlatformSendAttemptId" in options);
  const settled = transitionOwnedDeliveryQueueEntryInDatabase(
    database,
    {
      queueName,
      id,
      platformSendAttemptId: options?.expectedPlatformSendAttemptId ?? null,
      allowMissingEntry: !hasExpectedClaim,
    },
    (entry) => {
      // SAFETY: Pending rows in this namespace retain the prepared outbound payload.
      const current = entry as QueuedDelivery;
      spoolPaths = collectEntrySpoolPaths(
        preparedOutboundPayloads(current.preparedBatch),
        stateDir,
      );
      const positive =
        hasExpectedClaim && options?.suppressCompletionReceipt !== true
          ? options?.confirmedDelivery
          : undefined;
      const canonicalTo = positive?.canonicalTo;
      const custody = current.cronRunReceipt;
      const cronRunReceipt =
        positive && custody && "receiptId" in custody
          ? {
              receiptId: custody.receiptId,
              storeKey: custody.storeKey,
              jobId: custody.jobId,
              startedAtMs: custody.startedAtMs,
              ...(custody.configRevision !== undefined
                ? { configRevision: custody.configRevision }
                : {}),
              ...(custody.scheduleActivatedAtMs !== undefined
                ? { scheduleActivatedAtMs: custody.scheduleActivatedAtMs }
                : {}),
              ...(positive.directDelivery ? { directDelivery: true as const } : {}),
              ...(typeof canonicalTo === "string" && canonicalTo !== current.to
                ? { resolvedTarget: { requestedTo: current.to, canonicalTo } }
                : {}),
            }
          : undefined;
      if (current.completionRetention && options?.suppressCompletionReceipt !== true) {
        completeLoadedDeliveryQueueEntryInDatabase(
          database,
          queueName,
          id,
          current,
          Date.now(),
          cronRunReceipt,
        );
      } else {
        deleteDeliveryQueueEntryInDatabase(database, queueName, id);
      }
      if (cronRunReceipt) {
        cronStoreKey = settleCronDeliveryInDatabase(database.db, cronRunReceipt);
      } else if (positive && !positive.directDelivery && custody && "notificationId" in custody) {
        cronStoreKey = settleRecoveredFailureAlertInDatabase(database.db, custody);
      }
    },
  );
  if (!settled) {
    throw new Error(`Delivery platform claim was lost: ${id}`);
  }
  return { spoolPaths, cronStoreKey };
}

export function failPendingDeliveryInDatabase(
  database: OpenClawStateDatabase,
  params: {
    id: string;
    entry: QueuedDelivery;
    retainSpoolArtifacts?: boolean;
    expectedPlatformSendAttemptId?: string | null;
  },
  preparedTerminal?: ReturnType<typeof prepareDeliveryQueueTerminalEntry>,
): FailPendingDeliveryResult {
  const queueName = outboundDeliveryQueueName(params.entry);
  const terminal = { queueName, id: params.id, entry: params.entry };
  const prepared =
    params.expectedPlatformSendAttemptId === undefined
      ? (preparedTerminal ?? prepareDeliveryQueueTerminalEntry(terminal))
      : undefined;
  let terminalized = false;
  const terminalize = (): undefined => {
    terminalized =
      terminalizePendingDeliveryQueueEntryInDatabase(
        database,
        prepared ?? prepareDeliveryQueueTerminalEntry(terminal),
      ).status === "terminalized";
  };
  if (params.expectedPlatformSendAttemptId !== undefined) {
    transitionOwnedDeliveryQueueEntryInDatabase(
      database,
      {
        queueName,
        id: params.id,
        platformSendAttemptId: params.expectedPlatformSendAttemptId,
      },
      terminalize,
    );
  } else {
    terminalize();
  }
  return { status: terminalized ? "failed" : "not_pending" };
}
