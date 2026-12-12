// Owns durable outbound admission, immutable payload custody, and media staging.
import { createRenderedMessageBatchPlan } from "../../channels/message/rendered-batch.js";
import type { RenderedMessageBatchPlan } from "../../channels/message/types.js";
import { resolveOutboundMediaMaxBytes } from "../../media/configured-max-bytes.js";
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
import {
  omitOversizedPayloadMedia,
  releaseSpoolArtifacts,
  stageQueuePayloadMedia,
} from "./delivery-queue-media-spool.js";
import { cancelDeliveryQueueMediaRetention } from "./delivery-queue-media-staging.js";
import { projectQueuedDeliveryOptions } from "./delivery-queue-projection.js";
import {
  loadPendingDelivery,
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
import { resolveSendableOutboundReplyParts } from "./reply-payload-parts.js";
import { normalizeOutboundReplyFacts } from "./reply-policy.js";

export function restoreQueuedDeliveryCustody(
  params: InternalDeliverOutboundPayloadsParams,
  entry: QueuedDelivery,
): InternalDeliverOutboundPayloadsParams {
  // A regenerated caller owns current runtime authority, never the durable
  // effect. Recipient, staged payload, and completion stay with the first row.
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

/** Stages producer-owned media and atomically admits one durable outbound intent. */
export async function stageAndEnqueueOutboundDelivery(
  params: InternalDeliverOutboundPayloadsParams,
  preparedBatch: PreparedOutboundBatch,
  options?: {
    getStablePreparation?: () => Promise<StableDeliveryPreparation>;
    claimForLiveDelivery?: boolean;
  },
): Promise<{
  id: string;
  created: boolean;
  producerClaimId?: string;
  liveBatch?: { preparedBatch: PreparedOutboundBatch; renderedBatchPlan: RenderedMessageBatchPlan };
} | null> {
  const { channel, to } = params;
  const stateDir = params.deliveryQueueStateDir;
  const queuePolicy = params.queuePolicy ?? "best_effort";
  const acceptedPayloads = acceptedPreparedOutboundEntries(preparedBatch).map((entry) =>
    stripInternalRuntimeScaffoldingFromPayload(entry.payload),
  );
  let renderedBatchPlan =
    params.renderedBatchPlan ?? createRenderedMessageBatchPlan(acceptedPayloads);

  if (params.deliveryIntentId && params.reusePendingDeliveryIntent) {
    const existing = await loadPendingDelivery(
      params.deliveryIntentId,
      stateDir,
      params.deliveryQueueStateContext,
    );
    if (existing) {
      // Durable custody owns its already-staged media. A regenerated TTS or
      // producer file may have vanished, so claim the row before staging it.
      return { id: existing.id, created: false };
    }
  }
  // A durable row must not outlive its media. Producer-owned local sources
  // (TTS temps above all) are deleted when this process exits, so the queue
  // takes its own copy first and the row references that; the live send below
  // keeps the original path and stays copy-free.
  const staged = await stageQueuePayloadMedia(
    {
      stateDir,
      payloads: acceptedPayloads,
      omitOversizedMedia: true,
      ...(params.deliveryCompletion?.kind === "pending-final" &&
      params.deliveryCompletion.commandOwnerReference !== undefined
        ? { artifactFormat: "command-owner-v1" as const }
        : params.sessionGeneration
          ? { artifactFormat: "session-generation-v1" as const }
          : {}),
      // Resolved exactly as the live send resolves it: staging must neither
      // reject media the send would deliver (agent workspace sources are only
      // reachable through the agent-scoped roots) nor read more than the send may.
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
    // Sensitive media must reach neither the spool nor the row, so there is no
    // replayable copy to promise. Required sends fail closed instead of
    // persisting an unreplayable row; best-effort degrades to a live-only send.
    if (queuePolicy === "required") {
      throw new Error(
        `Required durable message send is unsupported for ${channel}: ${staged.reason} cannot be persisted`,
      );
    }
    return null;
  }
  const oversizedMedia = staged.oversizedMedia;
  let liveBatch: PreparedOutboundBatch | undefined;
  if (oversizedMedia) {
    liveBatch = {
      ...preparedBatch,
      entries: preparedBatch.entries.map((entry) => {
        if (entry.status !== "accepted") {
          return entry;
        }
        const payload = omitOversizedPayloadMedia(entry.payload, oversizedMedia);
        return {
          ...entry,
          payload,
          preparedMediaCount: resolveSendableOutboundReplyParts(payload).mediaCount,
        };
      }),
    };
    renderedBatchPlan = createRenderedMessageBatchPlan(
      acceptedPayloads.map((payload) => omitOversizedPayloadMedia(payload, oversizedMedia)),
    );
  }
  const live = liveBatch ? { liveBatch: { preparedBatch: liveBatch, renderedBatchPlan } } : {};
  // Take custody before checking generation: temporary lifecycle mutations must
  // leave a completed result available for recovery.
  try {
    const initialProducerClaim = options?.claimForLiveDelivery
      ? createInitialDeliveryProducerClaim()
      : undefined;
    const queuedPreparedBatch = mapPreparedOutboundAcceptedPayloads(
      liveBatch ?? preparedBatch,
      staged.payloads,
    );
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
        ...live,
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
      ...live,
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
