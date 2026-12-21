import type { OpenClawStateDatabase } from "../state/openclaw-state-db-contract.js";
import { loadDeliveryQueueEntryInDatabase } from "./delivery-queue-sqlite-bound.js";
import { upsertDeliveryQueueEntryInDatabase } from "./delivery-queue-sqlite.kernel.js";
import {
  hasLiveDeliveryQueueClaim,
  type DeliveryQueueEntryState,
} from "./delivery-queue-sqlite.types.js";
import { FINAL_TEXT_RECOVERY_MAX_ATTEMPTS } from "./outbound/delivery-queue-types.js";
import { generateSecureUuid } from "./secure-random.js";
import { runSqliteImmediateTransactionSync } from "./sqlite-transaction.js";

type PlatformClaimParams = {
  queueName: string;
  id: string;
  requiresProducerClaim?: boolean;
  reconciledPlatformSendAttemptId?: string;
  reconciledPlatformSendStartedAt?: number;
  allowUnknownSendReplay?: true;
};

export const PLATFORM_SEND_OWNER_LEASE_MS = 60_000;

export function createInitialDeliveryProducerClaim(now = Date.now()) {
  return {
    requiresProducerClaim: true,
    availableAt: now + PLATFORM_SEND_OWNER_LEASE_MS,
    producerClaimId: generateSecureUuid(),
    recoveryState: "producer_claimed",
  } as const;
}

export type InitialDeliveryProducerClaim = ReturnType<typeof createInitialDeliveryProducerClaim>;

export function transitionOwnedDeliveryQueueEntryInDatabase(
  database: OpenClawStateDatabase,
  params: {
    queueName: string;
    id: string;
    platformSendAttemptId: string | null;
    allowMissingEntry?: boolean;
  },
  transition: (entry: DeliveryQueueEntryState, database: OpenClawStateDatabase) => undefined,
): boolean {
  return runSqliteImmediateTransactionSync(
    database.db,
    () => {
      const entry = loadDeliveryQueueEntryInDatabase(
        database,
        params.queueName,
        params.id,
        "pending",
      );
      if (!entry) {
        return params.allowMissingEntry === true;
      }
      if (
        params.platformSendAttemptId === null
          ? entry.platformSendAttemptId !== undefined || entry.producerClaimId !== undefined
          : entry.platformSendAttemptId !== params.platformSendAttemptId &&
            entry.producerClaimId !== params.platformSendAttemptId
      ) {
        return false;
      }
      transition(entry, database);
      return true;
    },
    {
      databaseLabel: database.path,
      operationLabel: `mutate owned ${params.queueName} delivery platform send`,
    },
  );
}

function transitionDeliveryQueueEntryPlatformSendInDatabase(
  database: OpenClawStateDatabase,
  params: PlatformClaimParams,
  operation: "claim" | "promote" | "dispatch" | "renew",
  transition: (entry: DeliveryQueueEntryState, now: number) => DeliveryQueueEntryState | undefined,
): boolean {
  return runSqliteImmediateTransactionSync(
    database.db,
    () => {
      const current = loadDeliveryQueueEntryInDatabase(
        database,
        params.queueName,
        params.id,
        "pending",
      );
      if (!current) {
        return false;
      }
      if (
        current.platformSendStartedAt !== undefined &&
        (operation === "promote" ||
          (operation === "claim" &&
            (current.platformSendStartedAt !== params.reconciledPlatformSendStartedAt ||
              current.platformSendAttemptId !== params.reconciledPlatformSendAttemptId ||
              typeof current.platformSendAttemptId !== "string")))
      ) {
        return false;
      }
      const updated = transition(current, Date.now());
      return updated
        ? upsertDeliveryQueueEntryInDatabase(
            {
              queueName: params.queueName,
              entry: updated,
              updatePendingOnly: true,
            },
            database,
          )
        : false;
    },
    {
      databaseLabel: database.path,
      operationLabel: `${operation} ${params.queueName} delivery platform send`,
    },
  );
}

export function claimDeliveryQueueEntryPlatformSendInDatabase(
  database: OpenClawStateDatabase,
  params: PlatformClaimParams,
  claimId = generateSecureUuid(),
): string | undefined {
  return transitionDeliveryQueueEntryPlatformSendInDatabase(
    database,
    params,
    "claim",
    (entry, now) => {
      const reconciledForReplay =
        (entry.recoveryState === "send_attempt_started" ||
          (entry.recoveryState === "unknown_after_send" &&
            params.allowUnknownSendReplay === true)) &&
        typeof params.reconciledPlatformSendStartedAt === "number" &&
        entry.platformSendStartedAt === params.reconciledPlatformSendStartedAt &&
        typeof params.reconciledPlatformSendAttemptId === "string" &&
        entry.platformSendAttemptId === params.reconciledPlatformSendAttemptId;
      if (
        entry.recoveryState &&
        !reconciledForReplay &&
        (entry.recoveryState !== "producer_claimed" ||
          typeof entry.availableAt !== "number" ||
          entry.availableAt > now)
      ) {
        return undefined;
      }
      return {
        ...entry,
        ...(params.requiresProducerClaim === true ? { requiresProducerClaim: true } : {}),
        availableAt: now + PLATFORM_SEND_OWNER_LEASE_MS,
        producerClaimId: claimId,
        platformSendAttemptId: undefined,
        platformSendStartedAt: undefined,
        recoveryState: "producer_claimed",
        ...(reconciledForReplay && params.allowUnknownSendReplay === true
          ? {
              priorSendUnconfirmed: true,
              maxRetries: Math.min(entry.maxRetries ?? Infinity, FINAL_TEXT_RECOVERY_MAX_ATTEMPTS),
            }
          : {}),
      };
    },
  )
    ? claimId
    : undefined;
}

export function renewDeliveryQueueEntryPlatformSendLeaseInDatabase(
  database: OpenClawStateDatabase,
  params: Pick<PlatformClaimParams, "queueName" | "id"> & {
    claimId: string;
  },
): number | undefined {
  let expiresAt: number | undefined;
  return transitionDeliveryQueueEntryPlatformSendInDatabase(
    database,
    params,
    "renew",
    (entry, now) => {
      if (
        entry.requiresProducerClaim !== true ||
        !hasLiveDeliveryQueueClaim(entry, params.claimId, now)
      ) {
        return undefined;
      }
      expiresAt = now + PLATFORM_SEND_OWNER_LEASE_MS;
      return { ...entry, availableAt: expiresAt };
    },
  )
    ? expiresAt
    : undefined;
}

function platformSendTransition(operation: "promote" | "dispatch") {
  return (
    database: OpenClawStateDatabase,
    params: PlatformClaimParams & {
      claimId: string;
      route?: { replyToId?: string | null };
    },
  ): boolean => {
    return transitionDeliveryQueueEntryPlatformSendInDatabase(
      database,
      params,
      operation,
      (entry, now) => {
        if (
          (operation === "promote" && entry.recoveryState !== "producer_claimed") ||
          !hasLiveDeliveryQueueClaim(entry, params.claimId, now)
        ) {
          return undefined;
        }
        return {
          ...entry,
          availableAt:
            entry.requiresProducerClaim === true
              ? entry.recoveryState === "producer_claimed"
                ? now + PLATFORM_SEND_OWNER_LEASE_MS
                : entry.availableAt
              : undefined,
          producerClaimId: undefined,
          platformSendAttemptId: params.claimId,
          platformSendStartedAt: now,
          ...(params.route && "replyToId" in params.route
            ? { effectiveReplyToId: params.route.replyToId ?? null }
            : {}),
          recoveryState:
            entry.recoveryState === "unknown_after_send"
              ? "unknown_after_send"
              : "send_attempt_started",
        };
      },
    );
  };
}

export const promoteDeliveryQueueEntryPlatformSendInDatabase = platformSendTransition("promote");
export const dispatchDeliveryQueueEntryPlatformSendInDatabase = platformSendTransition("dispatch");
