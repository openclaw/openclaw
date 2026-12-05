import { collectNestedErrorCandidates } from "@openclaw/normalization-core/error-coercion";
// Owns durable queue admission and hands stable custody to the execution loop.
import { getReplyPayloadMetadata, readAskUserQuestionId } from "../../auto-reply/reply-payload.js";
import { deriveDurableFinalDeliveryRequirementsForBatch } from "../../channels/message/capabilities.js";
import { resolveIngressReplyHandoff } from "../../channels/message/ingress-reply-handoff.js";
import { createRenderedMessageBatchPlan } from "../../channels/message/rendered-batch.js";
import type { ChannelMessageDeferredDeliveryAdmissionResult } from "../../channels/message/types.js";
import { resolveChannelDefaultAccountId } from "../../channels/plugins/helpers.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { getGlobalHookRunner } from "../../plugins/hook-runner-global.js";
import {
  captureDeliveryQueueStateContext,
  type DeliveryQueueStateContext,
} from "../delivery-queue-sqlite.js";
import { isDeliveryRecoveryOwnedRetry } from "../delivery-recovery.shared.js";
import { formatErrorMessage } from "../errors.js";
import { runWithQuestionChannelDeliveries } from "../question-channel-runtime.js";
import { throwIfAborted } from "./abort.js";
import {
  resolveOutboundChannelMessageAdapter,
  resolveOutboundChannelPluginAsync,
} from "./channel-resolution.js";
import { prepareDeferredDeliveryAdmission } from "./deferred-delivery-admission.js";
import { resolveOutboundDurableFinalDeliverySupport } from "./deliver-channel.js";
import type {
  DeliverOutboundPayloadsParams,
  InternalDeliverOutboundPayloadsParams,
} from "./deliver-contracts.js";
import { OUTBOUND_DELIVERY_LOG_SCOPE } from "./deliver-log.js";
import { buildPayloadSummary } from "./deliver-payload.js";
import {
  prepareOutboundPayloadBatch,
  prepareStructuredOutboundPayloadBatch,
} from "./deliver-prepare.js";
import {
  restoreQueuedDeliveryCustody,
  stageAndEnqueueOutboundDelivery,
} from "./deliver-queue-admission.js";
import { deliverOutboundPayloadsWithQueueCleanup } from "./deliver-queue-execute.js";
import { createCommandPageProgress, createQueuedDeliveryOwner } from "./deliver-queue-state.js";
import type { OutboundDeliveryResult, OutboundPayloadDeliveryOutcome } from "./deliver-types.js";
import { markDurableDeliveryQueued } from "./delivery-completion.js";
import { startDeliveryProducerLease } from "./delivery-queue-lease.js";
import {
  claimReusableDeliveryPlatformSendAttempt,
  renewDeliveryPlatformSendLease,
} from "./delivery-queue-platform-lease.js";
import {
  StableDeliveryPreparationLostError,
  withStableDeliveryPreparation,
  type StableDeliveryPreparationOwner,
} from "./delivery-queue-preparation.js";
import { isOrdinaryFinalText, resolveMaxRetries } from "./delivery-queue-recovery-policy.js";
import { recoverLiveFinalDelivery, withActiveDeliveryClaim } from "./delivery-queue-recovery.js";
import {
  findDeliveryIntentOwner,
  loadPendingDelivery,
  reserveDeliveryAttempt,
} from "./delivery-queue-storage.js";
import { FINAL_TEXT_RECOVERY_MAX_ATTEMPTS } from "./delivery-queue-types.js";
import { createMessageSentEmitter } from "./message-sent-hook.js";
import {
  emitOutboundAuditLifecycle,
  emitOutboundAuditTerminals,
  uniformOutboundAuditTerminals,
} from "./outbound-audit.js";
import { preparedOutboundPayloads } from "./prepared-batch.js";
import type { OutboundPayloadPlan } from "./reply-payload-parts.js";
import { normalizeOutboundReplyFacts } from "./reply-policy.js";

const log = createSubsystemLogger("outbound/deliver");

function isReusablePreparedDeliveryOwner(
  owner: Awaited<ReturnType<typeof findDeliveryIntentOwner>>,
): boolean {
  // Pending recovery or a retained completion receipt already owns the effect.
  // A replaying producer accepts that custody instead of creating another send.
  return (
    owner?.namespace === "prepared" && (owner.status === "pending" || owner.status === "completed")
  );
}

export async function runOutboundDelivery(
  params: DeliverOutboundPayloadsParams,
): Promise<OutboundDeliveryResult[]> {
  return await runOutboundDeliveryInternal({
    ...params,
    conversationDeliveryTarget: undefined,
    commandProgress: undefined,
    sessionGeneration: undefined,
    deliveryQueueStateContext: undefined,
  });
}

export async function runOutboundDeliveryInternal(
  initialInput: InternalDeliverOutboundPayloadsParams,
  stateContext?: DeliveryQueueStateContext,
  admittedReasoning?: true,
): Promise<OutboundDeliveryResult[]> {
  return await runDelivery(
    initialInput,
    (delivery, options) => prepareOutboundPayloadBatch(delivery, { ...options, admittedReasoning }),
    stateContext,
  );
}

export async function runStructuredOutboundDeliveryInternal(
  input: Omit<InternalDeliverOutboundPayloadsParams, "payloads"> & {
    plan: readonly OutboundPayloadPlan[];
  },
): Promise<OutboundDeliveryResult[]> {
  const { plan, ...params } = input;
  // This batch owns the supplied entries; queue outcome indexes refer to this
  // batch rather than the earlier producer array from which entries were selected.
  const batchPlan = plan.map((entry, sourceIndex) => Object.assign({}, entry, { sourceIndex }));
  return await runDelivery(
    { ...params, payloads: batchPlan.map((entry) => entry.payload) },
    (delivery, options) => prepareStructuredOutboundPayloadBatch(delivery, batchPlan, options),
  );
}

async function runDelivery(
  initialInput: InternalDeliverOutboundPayloadsParams,
  prepare: typeof prepareOutboundPayloadBatch,
  stateContext?: DeliveryQueueStateContext,
): Promise<OutboundDeliveryResult[]> {
  const context =
    initialInput.conversationDeliveryTarget ??
    stateContext ??
    captureDeliveryQueueStateContext(
      initialInput.deliveryQueueId ? initialInput.deliveryQueueStateDir : undefined,
    );
  const input = {
    ...initialInput,
    deliveryQueueStateContext: context,
    deliveryQueueStateDir: context.stateDir,
  };
  const owner =
    input.deliveryQueueOwner ??
    (input.deliveryQueueId
      ? createQueuedDeliveryOwner(
          {
            queueId: input.deliveryQueueId,
            stateDir: input.deliveryQueueStateDir,
            expectedPlatformSendAttemptId: input.deliveryProducerClaimId,
          },
          input.deliveryQueueStateContext,
        )
      : undefined);
  try {
    return await runWithQuestionChannelDeliveries(input.payloads.map(readAskUserQuestionId), () =>
      runOutboundDeliveryWithIntent({ ...input, deliveryQueueOwner: owner }, prepare),
    );
  } catch (error) {
    throw owner ? owner.project(error) : error;
  }
}

async function runOutboundDeliveryWithIntent(
  input: InternalDeliverOutboundPayloadsParams,
  prepare: typeof prepareOutboundPayloadBatch,
): Promise<OutboundDeliveryResult[]> {
  const { replyToId, replyToMode, ...currentParams } = input;
  const reply = normalizeOutboundReplyFacts({ reply: input.reply, replyToId, replyToMode });
  const params = { ...currentParams, ...(reply ? { reply } : {}) };
  const stableIntentId = params.deliveryIntentId?.trim();
  if (stableIntentId) {
    params.deliveryIntentId = stableIntentId;
    // Serializing preparation prevents concurrent producers from running
    // stateful modifiers before SQLite chooses the stable delivery owner.
    const claim = await withActiveDeliveryClaim(stableIntentId, async () => {
      const preparation = await withStableDeliveryPreparation(
        {
          id: stableIntentId,
          stateDir: params.deliveryQueueStateDir,
          run: async (owner) => await runOutboundDeliveryWithQueue(params, prepare, true, owner),
        },
        params.deliveryQueueStateContext,
      );
      return preparation.status === "claimed"
        ? preparation.value
        : await runOutboundDeliveryWithQueue(params, prepare, true);
    });
    if (claim.status === "claimed") {
      return claim.value;
    }
    const owner = params.reusePendingDeliveryIntent
      ? await findDeliveryIntentOwner(
          stableIntentId,
          params.deliveryQueueStateDir,
          params.deliveryQueueStateContext,
        )
      : null;
    throwIfAborted(params.abortSignal);
    if (isReusablePreparedDeliveryOwner(owner)) {
      return [];
    }
    throw new Error(`Stable delivery intent is already queued: ${stableIntentId}`);
  }
  return await runOutboundDeliveryWithQueue(params, prepare, false);
}

async function deliverWithProducerLease(
  params: InternalDeliverOutboundPayloadsParams,
  queueId: string | null,
  auditStartedAt: number,
  producerClaimId: string | undefined,
  questionBinding: "captured" | "unbound",
): Promise<OutboundDeliveryResult[]> {
  return await runWithQuestionChannelDeliveries(
    params.payloads.map(readAskUserQuestionId),
    async () => {
      if (params.deliveryProducerLeaseRequired !== true) {
        return await deliverOutboundPayloadsWithQueueCleanup(
          params,
          queueId,
          auditStartedAt,
          producerClaimId,
        );
      }
      const platformQueueId = queueId ?? params.deliveryQueueId;
      if (!platformQueueId || !producerClaimId) {
        throw new Error("Delivery producer lease requires an exact queue owner");
      }
      const stateDir = params.deliveryQueueStateDir;
      const lease = await startDeliveryProducerLease({
        id: platformQueueId,
        renew: async () =>
          await renewDeliveryPlatformSendLease(
            platformQueueId,
            stateDir,
            producerClaimId,
            params.deliveryQueueStateContext,
          ),
      });
      if (params.deliveryQueueOwner) {
        params.deliveryQueueOwner.signal = lease.signal;
      }
      const abortSignal = params.abortSignal
        ? AbortSignal.any([params.abortSignal, lease.signal])
        : lease.signal;
      try {
        return await deliverOutboundPayloadsWithQueueCleanup(
          { ...params, abortSignal },
          queueId,
          auditStartedAt,
          producerClaimId,
          lease,
        );
      } finally {
        await lease.stop();
      }
    },
    { unbound: questionBinding === "unbound" },
  );
}

async function runOutboundDeliveryWithQueue(
  initialParams: InternalDeliverOutboundPayloadsParams,
  prepare: typeof prepareOutboundPayloadBatch,
  stableIntentClaimHeld: boolean,
  stablePreparationOwner?: StableDeliveryPreparationOwner,
): Promise<OutboundDeliveryResult[]> {
  let params = initialParams;
  const auditStartedAt = Date.now();
  const { channel, to, payloads } = params;
  const assertDeliveryCurrent = (): void => {
    throwIfAborted(params.abortSignal);
    params.deliveryQueueOwner?.signal?.throwIfAborted();
    params.deliveryQueueStateContext?.workerContext.admission.assertCurrent();
  };
  const emitPreQueueFailure = (): void => {
    // Recovery owns the stable queue terminal for replayed intents.
    if (params.deliveryQueueId !== undefined) {
      return;
    }
    emitOutboundAuditTerminals({
      context: params,
      terminals: () =>
        uniformOutboundAuditTerminals(params.payloads.length, {
          outcome: "failed",
          failureStage: "queue",
        }),
      startedAt: auditStartedAt,
    });
  };
  const emitPreparationFailure = (error: unknown): void => {
    emitPreQueueFailure();
    // Preparation aborts the whole batch, so hooks get one failure per
    // logical payload — matching the per-payload audit terminals above and
    // the recovery sibling's queuedTerminalFailureEvents.
    if (params.payloads.length > 0) {
      const { emitMessageSent } = createMessageSentEmitter({
        hookRunner: getGlobalHookRunner(),
        channel,
        to,
        accountId: params.accountId,
        sessionKeyForInternalHooks: params.session?.key,
        isGroup: params.session?.conversationType === "group",
        runId: params.replyPayloadSendingHook?.runId,
        logPrefix: OUTBOUND_DELIVERY_LOG_SCOPE,
      });
      for (const payload of params.payloads) {
        const summary = buildPayloadSummary(payload);
        emitMessageSent({
          success: false,
          content: summary.hookContent ?? summary.text,
          error: formatErrorMessage(error),
        });
      }
    }
  };
  if (params.requireUnknownSendReconciliation === true && payloads.length !== 1) {
    emitPreQueueFailure();
    throw new Error(
      `Required durable message send is unsupported for ${channel}: unknown-send reconciliation requires exactly one payload`,
    );
  }
  if (params.deferredDeliveryAdmissionPassed !== true) {
    let admission: ChannelMessageDeferredDeliveryAdmissionResult;
    try {
      const resolveAdmission = await prepareDeferredDeliveryAdmission(
        {
          cfg: params.cfg,
          channel,
          to,
          accountId: params.accountId,
          phase: "live",
        },
        {
          agentId: params.session?.agentId,
          assertCurrent: assertDeliveryCurrent,
        },
      );
      admission = resolveAdmission();
    } catch (error) {
      emitPreparationFailure(error);
      throw error;
    }
    if (admission.status === "permanent_rejection") {
      emitPreQueueFailure();
      throw new Error(admission.reason);
    }
  }
  if (!params.skipQueue && params.accountId === undefined) {
    const plugin = await resolveOutboundChannelPluginAsync({
      channel,
      cfg: params.cfg,
      agentId: params.session?.agentId,
      allowBootstrap: true,
      assertCurrent: assertDeliveryCurrent,
    });
    assertDeliveryCurrent();
    if (plugin) {
      // Queue custody retains this sender even if the configured default changes before retry.
      params = {
        ...params,
        accountId: resolveChannelDefaultAccountId({ plugin, cfg: params.cfg }),
      };
    }
  }
  const queuePolicy = params.queuePolicy ?? "best_effort";
  const existingStableDelivery = params.deliveryIntentId
    ? await loadPendingDelivery(
        params.deliveryIntentId,
        params.deliveryQueueStateDir,
        params.deliveryQueueStateContext,
      )
    : null;
  if (params.deliveryIntentId && !existingStableDelivery && !stablePreparationOwner) {
    const owner = await findDeliveryIntentOwner(
      params.deliveryIntentId,
      params.deliveryQueueStateDir,
      params.deliveryQueueStateContext,
    );
    assertDeliveryCurrent();
    if (owner) {
      if (params.reusePendingDeliveryIntent && isReusablePreparedDeliveryOwner(owner)) {
        return [];
      }
      throw new Error(
        owner.namespace === "legacy"
          ? `Stable delivery intent is awaiting queue migration: ${params.deliveryIntentId}`
          : `Stable delivery intent is already queued: ${params.deliveryIntentId}`,
      );
    }
    if (stableIntentClaimHeld) {
      throw new Error(`Stable delivery intent is already queued: ${params.deliveryIntentId}`);
    }
  }
  if (existingStableDelivery && !params.reusePendingDeliveryIntent) {
    throw new Error(`Stable delivery intent is already queued: ${params.deliveryIntentId}`);
  }
  let preparedBatch;
  try {
    // Modifying policy is intentionally a pre-admission boundary. Persisting
    // raw content before it is cancelled or redacted would recreate the leak
    // this queue contract removes; queue durability begins at prepared custody.
    preparedBatch =
      existingStableDelivery?.preparedBatch ??
      params.preparedBatch ??
      (await prepare(params, {
        onBeforeFirstModifier: stablePreparationOwner?.beforeFirstModifier,
      }));
    await stablePreparationOwner?.markPrepared();
  } catch (error) {
    emitPreparationFailure(error);
    throw error;
  }
  const preparedPayloads = preparedOutboundPayloads(preparedBatch);
  const preparedRenderedBatchPlan =
    existingStableDelivery?.renderedBatchPlan ??
    (params.preparedBatch ? params.renderedBatchPlan : undefined) ??
    createRenderedMessageBatchPlan(preparedPayloads);
  let unknownSendReconciliationEnabled = params.requireUnknownSendReconciliation === true;
  if (params.requireUnknownSendReconciliation !== false && preparedPayloads.length === 1) {
    const requirements = deriveDurableFinalDeliveryRequirementsForBatch({
      payloads: preparedPayloads,
      replyToId: params.reply?.replyToId,
      threadId: params.threadId,
      silent: params.silent,
      reconcileUnknownSend: true,
    });
    delete requirements.messageSendingHooks;
    const support = await resolveOutboundDurableFinalDeliverySupport({
      cfg: params.cfg,
      agentId: params.session?.agentId,
      channel,
      requirements,
    });
    if (params.requireUnknownSendReconciliation === true && !support.ok) {
      emitPreQueueFailure();
      throw new Error(
        `Required durable message send is unsupported for ${channel}: prepared payload capability mismatch${support.capability ? ` (${support.capability})` : ""}`,
      );
    }
    unknownSendReconciliationEnabled =
      support.ok &&
      (params.requireUnknownSendReconciliation === true ||
        support.automaticUnknownSendReconciliation);
  }
  // The caller marks an agent final; recovery may resend its ordinary text once when unconfirmed.
  // The channel only classifies its inert text metadata.
  const isTextOnlyChannelData =
    params.retryAmbiguousFinalText === true
      ? (
          await resolveOutboundChannelMessageAdapter({
            cfg: params.cfg,
            agentId: params.session?.agentId,
            channel,
          })
        )?.durableFinal?.isTextOnlyChannelData
      : undefined;
  const deliveryParams: InternalDeliverOutboundPayloadsParams = {
    ...params,
    payloads: preparedPayloads,
    preparedBatch,
    retryAmbiguousFinalText:
      params.retryAmbiguousFinalText === true &&
      isOrdinaryFinalText(preparedPayloads, isTextOnlyChannelData)
        ? true
        : undefined,
    // Recovery must preserve the provider-facing plan captured before local
    // media was rewritten to spool paths; reconciliation uses that same plan.
    renderedBatchPlan: preparedRenderedBatchPlan,
    ...(unknownSendReconciliationEnabled ? { requireUnknownSendReconciliation: true } : {}),
  };

  // Invocation authority is not queued; recovery must re-enter delegated after restart.
  // Write-ahead delivery queue: persist before sending, remove after success.
  const shouldPersistSuppressedIntent = Boolean(
    params.deliveryIntentId || params.deliveryCompletion || params.completionRetention,
  );
  const command =
    payloads.length === 1 && payloads[0]
      ? getReplyPayloadMetadata(payloads[0])?.commandReplyIngress
      : undefined;
  const source =
    command?.to === to &&
    !params.skipQueue &&
    !shouldPersistSuppressedIntent &&
    deliveryParams.retryAmbiguousFinalText &&
    preparedBatch.entries.length === 1
      ? resolveIngressReplyHandoff(
          command.signal,
          channel,
          params.accountId,
          params.deliveryQueueStateContext?.workerContext,
          command.abortSignal,
        )
      : undefined;
  const commandPayload = preparedPayloads[0];
  const pages =
    source && commandPayload && command
      ? command.preparePages(commandPayload, params.formatting)
      : undefined;
  const head = preparedBatch.entries[0];
  const preparedText =
    source && pages?.remaining.length && head?.status === "accepted"
      ? { ...pages, accepted: 0 }
      : undefined;
  if (preparedText && head?.status === "accepted") {
    preparedBatch = { ...preparedBatch, entries: [{ ...head, preparedText }] };
    deliveryParams.preparedBatch = preparedBatch;
  }
  const ingress = preparedText ? source : undefined;
  const queued =
    params.skipQueue || (preparedPayloads.length === 0 && !shouldPersistSuppressedIntent)
      ? null
      : await stageAndEnqueueOutboundDelivery(deliveryParams, preparedBatch, {
          claimForLiveDelivery: true,
          ingress,
          ...(stablePreparationOwner
            ? { getStablePreparation: stablePreparationOwner.current }
            : {}),
        }).catch((err: unknown) => {
          if (isDeliveryRecoveryOwnedRetry(err)) {
            throw err;
          }
          if (
            ingress ||
            queuePolicy === "required" ||
            collectNestedErrorCandidates(err).some(
              (candidate) => candidate instanceof StableDeliveryPreparationLostError,
            )
          ) {
            emitPreQueueFailure();
            throw err;
          }
          // Best-effort delivery continues live-only, but a crash mid-send now
          // loses the message — record why the write-ahead row is missing.
          log.warn(
            `outbound queue write failed; continuing without durability (channel=${params.channel} to=${params.to}): ${formatErrorMessage(err)}`,
          );
          return null;
        });

  const queueId = queued?.id ?? null;
  const commandProgress =
    preparedText && queueId ? createCommandPageProgress(preparedText) : params.commandProgress;
  deliveryParams.commandProgress = commandProgress;
  const queueOwner = queueId
    ? createQueuedDeliveryOwner(
        {
          queueId,
          stateDir: params.deliveryQueueStateDir,
          expectedPlatformSendAttemptId: queued?.producerClaimId,
          commandProgress,
        },
        params.deliveryQueueStateContext,
      )
    : params.deliveryQueueOwner;
  deliveryParams.deliveryQueueOwner = queueOwner;
  let recoveredFailure: Error | undefined;
  try {
    if (queued?.created && stablePreparationOwner) {
      stablePreparationOwner.markPublished();
    }
    if (queueId && queueOwner && params.deliveryCompletion) {
      const completion = await markDurableDeliveryQueued(
        params.deliveryCompletion,
        queueId,
        queued?.created ? "prepared" : undefined,
        params.deliveryQueueStateDir,
        params.deliveryQueueStateContext,
        params.conversationDeliveryTarget,
      );
      if (completion.state !== "queued") {
        await queueOwner.ack({ suppressCompletionReceipt: true });
        return [];
      }
    }
    if (queueId) {
      if (ingress) {
        await command?.onAdopted();
      }
      emitOutboundAuditLifecycle({
        context: deliveryParams,
        outcome: "queued",
        queueId,
        startedAt: auditStartedAt,
      });
      params.onDeliveryIntent?.({
        id: queueId,
        channel,
        to,
        ...(params.accountId ? { accountId: params.accountId } : {}),
        queuePolicy,
      });
    }

    if (!queueId) {
      return await deliverWithProducerLease(
        deliveryParams,
        null,
        auditStartedAt,
        params.deliveryProducerClaimId,
        existingStableDelivery || params.deliveryQueueId !== undefined ? "unbound" : "captured",
      );
    }

    if (!queued?.created && !params.reusePendingDeliveryIntent) {
      throw new Error(`Stable delivery intent is already queued: ${queueId}`);
    }
    const deliverClaimedIntent = async (): Promise<OutboundDeliveryResult[]> => {
      const producerClaimId =
        queued?.producerClaimId ??
        (params.reusePendingDeliveryIntent
          ? await claimReusableDeliveryPlatformSendAttempt(
              queueId,
              params.deliveryQueueStateDir,
              params.deliveryQueueStateContext,
            )
          : undefined);
      if (!producerClaimId) {
        throw new Error(
          queued?.created
            ? `Delivery platform claim was lost: ${queueId}`
            : `Stable delivery intent is already queued: ${queueId}`,
        );
      }
      if (queueOwner) {
        queueOwner.claimId = producerClaimId;
      }
      let claimedDeliveryParams = deliveryParams;
      // A caller's own retry of a proven-unsent attempt keeps the row's normal budget.
      let maxAttempts = FINAL_TEXT_RECOVERY_MAX_ATTEMPTS;
      if (queued?.created !== true) {
        const queuedEntry = await loadPendingDelivery(
          queueId,
          params.deliveryQueueStateDir,
          params.deliveryQueueStateContext,
        );
        if (!queuedEntry || queuedEntry.producerClaimId !== producerClaimId) {
          throw new Error(`Delivery platform claim was lost: ${queueId}`);
        }
        claimedDeliveryParams = restoreQueuedDeliveryCustody(deliveryParams, queuedEntry);
        maxAttempts = resolveMaxRetries(queuedEntry);
      }
      if (claimedDeliveryParams.retryAmbiguousFinalText !== true) {
        return await deliverWithProducerLease(
          { ...claimedDeliveryParams, deliveryProducerLeaseRequired: true },
          queueId,
          auditStartedAt,
          producerClaimId,
          queued?.created === true ? "captured" : "unbound",
        );
      }
      const outcomes: OutboundPayloadDeliveryOutcome[] = [];
      let finalError: Parameters<NonNullable<typeof claimedDeliveryParams.onError>> | undefined;
      try {
        const reservation = await reserveDeliveryAttempt(
          queueId,
          maxAttempts,
          params.deliveryQueueStateDir,
          producerClaimId,
          params.deliveryQueueStateContext,
        );
        if (reservation.status === "exhausted") {
          throw new Error("delivery retry budget exhausted");
        }
        const results = await deliverWithProducerLease(
          {
            ...claimedDeliveryParams,
            deliveryProducerLeaseRequired: true,
            onPayloadDeliveryOutcome: (outcome) => outcomes.push(outcome),
            onError: (error, payload) => {
              finalError = [error, payload];
            },
          },
          queueId,
          auditStartedAt,
          producerClaimId,
          queued?.created === true ? "captured" : "unbound",
        );
        for (const outcome of outcomes) {
          claimedDeliveryParams.onPayloadDeliveryOutcome?.(outcome);
        }
        if (finalError) {
          claimedDeliveryParams.onError?.(...finalError);
        }
        return results;
      } catch (error) {
        const recovered = params.deliveryQueueStateContext
          ? await recoverLiveFinalDelivery(
              {
                entryId: queueId,
                cfg: params.cfg,
                stateDir: params.deliveryQueueStateDir,
                log,
                shouldContinue: () => !params.abortSignal?.aborted,
                deliver: (recoveryParams) =>
                  runOutboundDeliveryInternal(
                    {
                      ...recoveryParams,
                      deps: claimedDeliveryParams.deps,
                      abortSignal:
                        claimedDeliveryParams.abortSignal && recoveryParams.abortSignal
                          ? AbortSignal.any([
                              claimedDeliveryParams.abortSignal,
                              recoveryParams.abortSignal,
                            ])
                          : (claimedDeliveryParams.abortSignal ?? recoveryParams.abortSignal),
                      assertDirectAdapterHandoff: () => {
                        recoveryParams.assertDirectAdapterHandoff?.();
                        claimedDeliveryParams.assertDirectAdapterHandoff?.();
                      },
                      onPlatformSendDispatch: async () => {
                        await recoveryParams.onPlatformSendDispatch?.();
                        await claimedDeliveryParams.onPlatformSendDispatch?.();
                      },
                      onDeliveryResult: async (result) => {
                        await recoveryParams.onDeliveryResult?.(result);
                        await claimedDeliveryParams.onDeliveryResult?.(result);
                      },
                      onDeliveredPayload: claimedDeliveryParams.onDeliveredPayload,
                      transcriptRoute: claimedDeliveryParams.transcriptRoute,
                      onTranscriptDiagnostic: claimedDeliveryParams.onTranscriptDiagnostic,
                      assertTranscriptCurrent: claimedDeliveryParams.assertTranscriptCurrent,
                      onError: (retryError, payload) => {
                        finalError = [retryError, payload];
                      },
                    },
                    params.deliveryQueueStateContext,
                  ),
              },
              params.deliveryQueueStateContext,
            )
          : { status: "not-attempted" as const };
        if (recovered.status !== "not-attempted") {
          outcomes.length = 0;
          outcomes.push(...recovered.payloadOutcomes);
        }
        for (const outcome of outcomes) {
          claimedDeliveryParams.onPayloadDeliveryOutcome?.(outcome);
        }
        if (recovered.status === "recovered") {
          return recovered.results;
        }
        if (finalError) {
          claimedDeliveryParams.onError?.(...finalError);
        }
        if (recovered.status === "failed") {
          recoveredFailure = recovered.error;
          throw recovered.error;
        }
        throw error;
      }
    };
    if (stableIntentClaimHeld) {
      return await deliverClaimedIntent();
    }
    const claimResult = await withActiveDeliveryClaim(queueId, deliverClaimedIntent);
    if (claimResult.status === "claimed") {
      return claimResult.value;
    }
    if (params.reusePendingDeliveryIntent) {
      return [];
    }
    throw new Error(`Delivery intent is already claimed: ${queueId}`);
  } catch (error) {
    if (recoveredFailure !== undefined && error === recoveredFailure) {
      throw error;
    }
    throw queueOwner
      ? queueOwner.project(error, {
          sentBeforeError:
            existingStableDelivery?.recoveryState === "send_attempt_started" ||
            existingStableDelivery?.recoveryState === "unknown_after_send",
        })
      : error;
  }
}
