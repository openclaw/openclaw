import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { DeliveryQueueStateContext } from "../delivery-queue-sqlite.js";
import {
  findPlatformMessageRejectedError,
  isProvenDeliveryNotSentError,
  hasDeliverySendEvidence,
  resolveDeliveryNotSentRetryability,
} from "../delivery-recovery.shared.js";
import { formatErrorMessage } from "../errors.js";
import { hasSqliteWorkerOutcomeUnknown } from "../sqlite-worker-contract.js";
import { OutboundHandoffRejectedError } from "./deliver-handoff.js";
import {
  OutboundDeliveryError,
  OutboundDeliveryQueueStartError,
  type OutboundDeliveryQueuePolicy,
  type OutboundPayloadDeliveryOutcome,
  type PlatformMessageNotDispatchedError,
  type PlatformSendRoute,
} from "./deliver-types.js";
import { settleDurableDelivery, type ConversationDeliveryTarget } from "./delivery-completion.js";
import { retireUnsentDelivery } from "./delivery-queue-ack.js";
import { collectEntrySpoolPaths, releaseSpoolArtifacts } from "./delivery-queue-media-spool.js";
import { cleanupRejectedQueuedDelivery } from "./delivery-queue-reconciliation.js";
import {
  ackDelivery,
  failDelivery,
  failDeliveryAfterPlatformSend,
  failDeliveryBeforePlatformSend,
  failDeliveryAfterPartialSend,
  finalizeDeliveryFailureSettlement,
  findDeliveryIntentOwner,
  loadPendingDelivery,
  markDeliveryPlatformOutcomeUnknown,
  markDeliveryPlatformSendAttemptStarted,
  moveToFailed,
  stageDeliveryFailureSettlement,
} from "./delivery-queue-storage.js";
import type { DeliveryFailureSettlement, QueuedDelivery } from "./delivery-queue-types.js";
import { preparedOutboundPayloads } from "./prepared-batch.js";

const log = createSubsystemLogger("outbound/deliver");

export type QueuedPostSendState = "marked" | "acked" | "failed";

export type QueuedPreSendState = "marked" | "acked";

type QueuedDeliveryFailureRecorder = (
  id: string,
  error: string,
  stateDir?: string,
  expectedPlatformSendAttemptId?: string | null,
) => Promise<void>;

export function createQueuedDeliveryOwner(
  params: {
    queueId: string;
    stateDir?: string;
    expectedPlatformSendAttemptId?: string | null;
    signal?: AbortSignal;
  },
  context?: DeliveryQueueStateContext,
) {
  let custody: "held" | "released" = "held";
  const owner = {
    queueId: params.queueId,
    stateDir: context?.stateDir ?? params.stateDir,
    claimId: params.expectedPlatformSendAttemptId,
    signal: params.signal,
    get custody() {
      return custody;
    },
    project(
      error: unknown,
      evidence?: Omit<ConstructorParameters<typeof OutboundDeliveryError>[1], "cause">,
    ): OutboundDeliveryError {
      const failure =
        error instanceof OutboundDeliveryError
          ? error
          : new OutboundDeliveryError(formatErrorMessage(error), {
              cause: error,
              ...evidence,
            });
      failure.queueCustody = custody;
      return failure;
    },
    async retireUnsent(terminalOutcome?: "failed"): ReturnType<typeof retireUnsentDelivery> {
      owner.signal?.throwIfAborted();
      if (!owner.claimId) {
        return undefined;
      }
      const release = await retireUnsentDelivery(
        {
          id: owner.queueId,
          producerClaimId: owner.claimId,
          stateDir: owner.stateDir,
        },
        context,
        terminalOutcome,
      ).catch(async (error: unknown) => {
        if (
          terminalOutcome ||
          !hasSqliteWorkerOutcomeUnknown(error) ||
          (await findDeliveryIntentOwner(owner.queueId, owner.stateDir, context))
        ) {
          throw error;
        }
        owner.signal?.throwIfAborted();
        custody = "released";
        return undefined;
      });
      if (release) {
        custody = "released";
      }
      return release;
    },
    async ack(options?: Parameters<typeof ackDelivery>[2]): Promise<void> {
      owner.signal?.throwIfAborted();
      await ackDelivery(
        owner.queueId,
        owner.stateDir,
        {
          ...options,
          ...(owner.claimId !== undefined ? { expectedPlatformSendAttemptId: owner.claimId } : {}),
        },
        context,
      );
      custody = "released";
    },
    async finalizeFailure(entry: QueuedDelivery): Promise<boolean> {
      if (
        entry.id !== owner.queueId ||
        !(await finalizeDeliveryFailureSettlement(entry, owner.stateDir, context))
      ) {
        return false;
      }
      custody = "released";
      return true;
    },
    fail(
      record: QueuedDeliveryFailureRecorder,
      error: string,
      ambiguousTransportError?: true,
    ): Promise<void> {
      owner.signal?.throwIfAborted();
      const recordInState = [
        failDelivery,
        failDeliveryAfterPlatformSend,
        failDeliveryBeforePlatformSend,
        failDeliveryAfterPartialSend,
      ].find((candidate) => candidate === record);
      return recordInState
        ? recordInState(
            owner.queueId,
            error,
            owner.stateDir,
            owner.claimId,
            context,
            ambiguousTransportError,
          )
        : record(owner.queueId, error, owner.stateDir, owner.claimId);
    },
    async retire(): Promise<void> {
      owner.signal?.throwIfAborted();
      const spooled = await moveToFailed(
        owner.queueId,
        owner.stateDir,
        owner.claimId ?? null,
        context,
      );
      custody = "released";
      await releaseSpoolArtifacts(spooled, owner.stateDir);
    },
  };
  return owner;
}

export type QueuedDeliveryOwner = ReturnType<typeof createQueuedDeliveryOwner>;

export function findTerminalBatchRejection(errors: readonly unknown[]) {
  if (errors.length === 0 || !errors.every(isProvenDeliveryNotSentError)) {
    return undefined;
  }
  return (
    errors.find((error) => error instanceof OutboundHandoffRejectedError) ??
    (errors.every((error) => resolveDeliveryNotSentRetryability(error) === false)
      ? findPlatformMessageRejectedError(errors[0])
      : undefined)
  );
}

export function resolveNotSentFailureRecorder(...errors: unknown[]) {
  return errors.some(hasDeliverySendEvidence)
    ? failDeliveryAfterPartialSend
    : failDeliveryBeforePlatformSend;
}

export function isProvenBatchNotSent(
  error: unknown,
  outcomes: readonly OutboundPayloadDeliveryOutcome[],
  provesNoSend = isProvenDeliveryNotSentError,
): boolean {
  return (
    provesNoSend(error) &&
    outcomes.every((outcome) =>
      outcome.status === "failed"
        ? !outcome.sentBeforeError && provesNoSend(outcome.error)
        : outcome.status === "suppressed" && outcome.reason !== "adapter_returned_no_identity",
    )
  );
}

export async function rejectQueuedDelivery(
  owner: QueuedDeliveryOwner,
  rejection: PlatformMessageNotDispatchedError,
  params: {
    cfg: OpenClawConfig;
    deliveryQueueStateContext?: DeliveryQueueStateContext;
    conversationDeliveryTarget?: ConversationDeliveryTarget;
  },
  terminals: DeliveryFailureSettlement["terminals"],
): Promise<boolean> {
  try {
    owner.signal?.throwIfAborted();
    const pending = await loadPendingDelivery(
      owner.queueId,
      owner.stateDir,
      params.deliveryQueueStateContext,
    );
    if (!pending || !owner.claimId) {
      return false;
    }
    let entry: QueuedDelivery | undefined;
    try {
      entry = await stageDeliveryFailureSettlement(
        pending,
        {
          outcome: "failed",
          error: rejection.message,
          rejectionError: rejection.message,
          terminals,
        },
        owner.stateDir,
        owner.claimId,
        params.deliveryQueueStateContext,
      );
    } catch (error) {
      const release = await owner.retireUnsent("failed");
      if (!release) {
        throw error;
      }
      await cleanupRejectedQueuedDelivery({
        entry: pending,
        cfg: params.cfg,
        warn: (message) => log.warn(message),
        assertCurrent: () => owner.signal?.throwIfAborted(),
      });
      await release();
      return true;
    }
    if (!entry) {
      return false;
    }
    if (entry.deliveryCompletion) {
      await settleDurableDelivery(
        entry.deliveryCompletion,
        { rejectionError: rejection.message },
        owner.stateDir,
        params.deliveryQueueStateContext,
        params.conversationDeliveryTarget,
      );
    }
    const spoolPaths = collectEntrySpoolPaths(
      preparedOutboundPayloads(entry.preparedBatch),
      owner.stateDir,
    );
    if (!(await owner.finalizeFailure(entry))) {
      return false;
    }
    await cleanupRejectedQueuedDelivery({
      entry,
      cfg: params.cfg,
      warn: (message) => log.warn(message),
      assertCurrent: () => owner.signal?.throwIfAborted(),
    });
    await releaseSpoolArtifacts(spoolPaths, owner.stateDir);
  } catch (error) {
    log.warn(
      `failed to finalize permanently rejected delivery ${owner.queueId}: ${formatErrorMessage(error)}`,
    );
  }
  return owner.custody === "released";
}

export async function persistQueuedPreSendState(
  params: {
    owner: QueuedDeliveryOwner;
    queuePolicy: OutboundDeliveryQueuePolicy;
    route: PlatformSendRoute;
    retainSpoolArtifacts?: boolean;
  },
  context?: DeliveryQueueStateContext,
): Promise<QueuedPreSendState> {
  const { owner } = params;
  owner.signal?.throwIfAborted();
  try {
    await markDeliveryPlatformSendAttemptStarted(
      owner.queueId,
      owner.stateDir,
      { replyToId: params.route.replyToId ?? null },
      owner.claimId || undefined,
      context,
    );
    return "marked";
  } catch (markErr: unknown) {
    if (params.queuePolicy === "required") {
      throw new OutboundDeliveryQueueStartError(formatErrorMessage(markErr), { cause: markErr });
    }
    log.warn(
      `failed to mark queued delivery ${owner.queueId} as platform-send-attempt-started; removing replay intent before best-effort send: ${formatErrorMessage(markErr)}`,
    );
    await owner.ack(params.retainSpoolArtifacts ? { retainSpoolArtifacts: true } : undefined);
    return "acked";
  }
}

export async function persistQueuedPostSendState(
  params: {
    owner: QueuedDeliveryOwner;
    queuePolicy: OutboundDeliveryQueuePolicy;
    preserveBatch?: boolean;
    retainSpoolArtifacts?: boolean;
    onPostSendMarkerError?: (error: unknown) => void;
  },
  context?: DeliveryQueueStateContext,
): Promise<QueuedPostSendState> {
  const { owner } = params;
  owner.signal?.throwIfAborted();
  try {
    await markDeliveryPlatformOutcomeUnknown(owner.queueId, owner.stateDir, owner.claimId, context);
    return "marked";
  } catch (markErr: unknown) {
    params.onPostSendMarkerError?.(markErr);
    if (params.preserveBatch) {
      await owner.fail(
        failDeliveryAfterPlatformSend,
        `post-send state persistence failed: ${formatErrorMessage(markErr)}`,
      );
      return "failed";
    }
    log.warn(
      `failed to mark queued delivery ${owner.queueId} as platform-outcome-unknown; falling back to direct ack (${params.queuePolicy}): ${formatErrorMessage(markErr)}`,
    );
    try {
      await owner.ack(params.retainSpoolArtifacts ? { retainSpoolArtifacts: true } : undefined);
      return "acked";
    } catch (ackErr: unknown) {
      const error = `post-send state persistence failed: marker=${formatErrorMessage(markErr)}; ack=${formatErrorMessage(ackErr)}`;
      await owner.fail(failDeliveryAfterPlatformSend, error);
      return "failed";
    }
  }
}
