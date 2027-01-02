import { createRenderedMessageBatchPlan } from "../../channels/message/rendered-batch.js";
import { resolveOutboundMediaMaxBytes } from "../../media/configured-max-bytes.js";
import { withPostgresWriter } from "../database-engine/writer-operation.js";
import { createInitialDeliveryProducerClaim } from "../delivery-queue-sqlite-claim.kernel.js";
import { isDeliveryRecoveryOwnedRetry } from "../delivery-recovery.shared.js";
import { throwSqliteLifecycleErrors } from "../sqlite-lifecycle-errors.js";
import type { InternalDeliverOutboundPayloadsParams } from "./deliver-contracts.js";
import { stripInternalRuntimeScaffoldingFromPayload } from "./deliver-payload-normalize.js";
import {
  collectPayloadMediaSources,
  resolveOutboundMediaAccessForSend,
} from "./deliver-payload.js";
import { resolveConversationDeliveryScope } from "./delivery-completion.js";
import { releaseSpoolArtifacts, stageQueuePayloadMedia } from "./delivery-queue-media-spool.js";
import { cancelDeliveryQueueMediaRetention } from "./delivery-queue-media-staging.js";
import { projectQueuedDeliveryOptions } from "./delivery-queue-projection.js";
import {
  loadPendingDelivery,
  findDeliveryIntentOwner,
  type QueuedDelivery,
  enqueueDelivery,
  enqueueDeliveryOnce,
  enqueuePreparedDeliveryOnce,
} from "./delivery-queue-storage.js";
import type { StableDeliveryPreparation } from "./delivery-queue-storage.types.js";
import {
  acceptedPreparedOutboundEntries,
  mapPreparedOutboundAcceptedPayloads,
  preparedOutboundPayloads,
  type PreparedOutboundBatch,
} from "./prepared-batch.js";
import { normalizeOutboundReplyFacts } from "./reply-policy.js";

export function loadPendingDeliveryForSend(...args: Parameters<typeof loadPendingDelivery>) {
  return withPostgresWriter(() => loadPendingDelivery(...args));
}

export function findDeliveryOwnerForSend(...args: Parameters<typeof findDeliveryIntentOwner>) {
  return withPostgresWriter(() => findDeliveryIntentOwner(...args));
}

export function restoreQueuedDeliveryCustody(
  params: InternalDeliverOutboundPayloadsParams,
  entry: QueuedDelivery,
): InternalDeliverOutboundPayloadsParams {
  const {
    id: _id,
    enqueuedAt: _enqueuedAt,
    retryCount: _retryCount,
    attemptCount: _attemptCount,
    requiresProducerClaim: _requiresProducerClaim,
    availableAt: _availableAt,
    producerClaimId: _producerClaimId,
    lastAttemptAt: _lastAttemptAt,
    lastError: _lastError,
    onlyUnsentFailures: _onlyUnsentFailures,
    platformSendAttemptId: _platformSendAttemptId,
    platformSendStartedAt: _platformSendStartedAt,
    effectiveReplyToId: _effectiveReplyToId,
    recoveryState: _recoveryState,
    maxRetries: _maxRetries,
    legacyUnknownSendReconciliation: _legacyUnknownSendReconciliation,
    legacyPreparedContentUnavailable: _legacyPreparedContentUnavailable,
    ...custody
  } = entry;
  const target = params.conversationDeliveryTarget;
  const completion = custody.deliveryCompletion;
  if (target) {
    if (completion?.kind !== "conversation") {
      throw new Error("Conversation delivery target does not match durable custody");
    }
    resolveConversationDeliveryScope(
      completion,
      params.deliveryQueueStateDir,
      params.deliveryQueueStateContext,
      target,
    );
  }
  const payloads = preparedOutboundPayloads(custody.preparedBatch);
  return {
    ...params,
    ...custody,
    payloads,
    sessionGeneration: entry.sessionGeneration,
    cronRunReceipt: entry.cronRunReceipt,
  };
}

export async function stageAndEnqueueOutboundDelivery(
  params: InternalDeliverOutboundPayloadsParams,
  preparedBatch: PreparedOutboundBatch,
  options?: {
    getStablePreparation?: () => Promise<StableDeliveryPreparation>;
    claimForLiveDelivery?: boolean;
  },
): Promise<{ id: string; created: boolean; producerClaimId?: string } | null> {
  const { channel, to } = params;
  const stateDir = params.deliveryQueueStateDir;
  const queuePolicy = params.queuePolicy ?? "best_effort";
  const acceptedPayloads = acceptedPreparedOutboundEntries(preparedBatch).map((entry) =>
    stripInternalRuntimeScaffoldingFromPayload(entry.payload),
  );
  const renderedBatchPlan =
    params.renderedBatchPlan ?? createRenderedMessageBatchPlan(acceptedPayloads);

  if (params.deliveryIntentId && params.reusePendingDeliveryIntent) {
    const existing = await loadPendingDeliveryForSend(
      params.deliveryIntentId,
      stateDir,
      params.deliveryQueueStateContext,
    );
    if (existing) {
      return { id: existing.id, created: false };
    }
  }
  const staged = await stageQueuePayloadMedia(
    {
      stateDir,
      payloads: acceptedPayloads,
      forceDocument: params.forceDocument,
      ...(params.deliveryCompletion?.kind === "pending-final" &&
      params.deliveryCompletion.commandOwnerReference !== undefined
        ? { artifactFormat: "command-owner-v1" as const }
        : params.sessionGeneration
          ? { artifactFormat: "session-generation-v1" as const }
          : {}),
      mediaAccess: resolveOutboundMediaAccessForSend(
        params,
        collectPayloadMediaSources(acceptedPayloads),
      ),
      maxBytes: resolveOutboundMediaMaxBytes({
        cfg: params.cfg,
        channel,
        accountId: params.accountId,
      }),
    },
    params.deliveryQueueStateContext,
  );
  if (staged.status !== "staged") {
    if (queuePolicy === "required") {
      throw new Error(
        `Required durable message send is unsupported for ${channel}: ${staged.reason} cannot be persisted`,
      );
    }
    return null;
  }
  try {
    const initialProducerClaim = options?.claimForLiveDelivery
      ? createInitialDeliveryProducerClaim()
      : undefined;
    const queuedPreparedBatch = mapPreparedOutboundAcceptedPayloads(preparedBatch, staged.payloads);
    const delivery = {
      ...projectQueuedDeliveryOptions(params),
      channel,
      to,
      queuePolicy,
      requireUnknownSendReconciliation: params.requireUnknownSendReconciliation,
      retryAmbiguousFinalText: params.retryAmbiguousFinalText,
      ...(params.reusePendingDeliveryIntent ? { requiresProducerClaim: true } : {}),
      ...(initialProducerClaim ? { initialProducerClaim } : {}),
      preparedBatch: queuedPreparedBatch,
      renderedBatchPlan,
      reply: normalizeOutboundReplyFacts(params),
      sessionGeneration: params.sessionGeneration,
      completionRetention: params.completionRetention,
      cronRunReceipt: params.cronRunReceipt,
      maxRetries: params.maxRetries,
      deliveryCompletion: params.deliveryCompletion,
    };
    if (params.deliveryIntentId) {
      const preparation = await options?.getStablePreparation?.();
      const queued = preparation
        ? await enqueuePreparedDeliveryOnce(
            delivery,
            params.deliveryIntentId,
            preparation,
            stateDir,
            staged.mediaStageId,
            params.deliveryQueueStateContext,
          )
        : await enqueueDeliveryOnce(
            delivery,
            params.deliveryIntentId,
            stateDir,
            staged.mediaStageId,
            params.deliveryQueueStateContext,
          );
      if (!queued.created) {
        await cancelDeliveryQueueMediaRetention(
          staged.mediaStageId,
          stateDir,
          params.deliveryQueueStateContext,
        );
        await releaseSpoolArtifacts(staged.artifacts, stateDir);
      }
      return {
        ...queued,
        ...(queued.created && initialProducerClaim
          ? { producerClaimId: initialProducerClaim.producerClaimId }
          : {}),
      };
    }
    const id = await enqueueDelivery(
      delivery,
      stateDir,
      staged.mediaStageId,
      params.deliveryQueueStateContext,
    );
    return {
      id,
      created: true,
      ...(initialProducerClaim ? { producerClaimId: initialProducerClaim.producerClaimId } : {}),
    };
  } catch (err) {
    if (isDeliveryRecoveryOwnedRetry(err)) {
      throw err;
    }
    const errors: unknown[] = [err];
    try {
      await cancelDeliveryQueueMediaRetention(
        staged.mediaStageId,
        stateDir,
        params.deliveryQueueStateContext,
      );
    } catch (cleanupError) {
      errors.push(cleanupError);
    }
    try {
      await releaseSpoolArtifacts(staged.artifacts, stateDir);
    } catch (cleanupError) {
      errors.push(cleanupError);
    }
    throwSqliteLifecycleErrors(errors, "Delivery queue admission and media cleanup failed");
    throw err;
  }
}
