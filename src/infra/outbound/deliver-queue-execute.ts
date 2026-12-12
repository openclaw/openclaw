// Owns queued delivery execution, custody transitions, and terminal cleanup.
import type { AuditMessageFailureStage } from "../../audit/audit-event-types.js";
import {
  assertSessionWriterDeliveryAuthorized,
  prepareSessionWriterDeliveryAuthority,
} from "../../auto-reply/reply/session-writer-delivery-authority.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  isAmbiguousDeliveryTransportError,
  isProvenDeliveryNotSentError,
} from "../delivery-recovery.shared.js";
import { formatErrorMessage } from "../errors.js";
import { throwIfAborted } from "./abort.js";
import type {
  InternalDeliverOutboundPayloadsParams,
  PlatformSendRoute,
} from "./deliver-contracts.js";
import { deliverOutboundPayloadsCore } from "./deliver-core.js";
import { assertOutboundHandoffCurrent } from "./deliver-handoff.js";
import { OUTBOUND_DELIVERY_LOG_SCOPE } from "./deliver-log.js";
import {
  findTerminalBatchRejection,
  isProvenBatchNotSent,
  rejectQueuedDelivery,
  persistQueuedPostSendState,
  persistQueuedPreSendState,
  type QueuedPostSendState,
  type QueuedPreSendState,
  type QueuedDeliveryOwner,
} from "./deliver-queue-state.js";
import {
  areOutboundPayloadsIntentionallySuppressed,
  hasMissingDeliveryIdentity,
  OutboundDeliveryError,
  PlatformMessageNotDispatchedError,
  isOutboundDeliveryAdmissionClosedError,
  type OutboundDeliveryResult,
  type OutboundPayloadDeliveryOutcome,
} from "./deliver-types.js";
import { runOutboundDeliveryCommitHooks } from "./delivery-commit-hooks.js";
import { resolveConfirmedDeliveryEvidence, settleDurableDelivery } from "./delivery-completion.js";
import { prepareOutboundDeliveryGeneration } from "./delivery-generation.js";
import type { DeliveryProducerLease } from "./delivery-queue-lease.js";
import {
  failDelivery,
  failDeliveryAfterPlatformSend,
  failDeliveryBeforePlatformSend,
  markDeliveryPlatformSendDispatched,
} from "./delivery-queue-storage.js";
import { createOutboundMessageSentEmitter, type MessageSentEvent } from "./message-sent-hook.js";
import {
  completedOutboundAuditTerminals,
  emitOutboundAuditLifecycle,
  emitOutboundAuditTerminals,
  failedOutboundAuditTerminals,
} from "./outbound-audit.js";
import type { NormalizedOutboundPayload } from "./payloads.js";

const log = createSubsystemLogger("outbound/deliver");

export async function deliverOutboundPayloadsWithQueueCleanup(
  params: InternalDeliverOutboundPayloadsParams,
  queueId: string | null,
  auditStartedAt: number,
  producerClaimId?: string,
  producerLease?: DeliveryProducerLease,
): Promise<OutboundDeliveryResult[]> {
  // Lease loss stops initiation. Concrete receipts retain exact-claim settlement;
  // the combined abort signal still fences preparation and every later send.
  const throwIfProducerLeaseLost = (): void => producerLease?.signal.throwIfAborted();
  const payloadCount = params.preparedBatch?.sourcePayloadCount ?? params.payloads.length;
  const ownsAuditTerminal = params.deliveryQueueId === undefined;
  // Terminal evidence belongs to delivery custody, independently of audit subscribers.
  const payloadOutcomes: OutboundPayloadDeliveryOutcome[] = [];
  const reusableProducerClaimId = params.reusePendingDeliveryIntent ? producerClaimId : undefined;
  const queuePolicy = params.queuePolicy ?? "best_effort";
  const platformQueueId = queueId ?? params.deliveryQueueId;
  const platformQueuePolicy = queueId ? queuePolicy : (params.queuePolicy ?? "required");
  const platformQueueStateDir = params.deliveryQueueStateDir;
  const exactReconciliationRequired =
    params.requireUnknownSendReconciliation === true && platformQueueId !== undefined;
  let queuedPreSendState: QueuedPreSendState | undefined;
  let queuedPostSendState: QueuedPostSendState | undefined;
  let platformSendStarted = false;
  let platformSendRoute: PlatformSendRoute | undefined;
  let platformSendSourceIndex: number | undefined;
  const auditPlatformStartedPayloads = new Set<number>();
  const platformDispatchedPayloads = new Set<number>();
  let deliveredResults: OutboundDeliveryResult[] = [];
  let allPayloadsSuppressed = false;
  let commitHooksRun = false;
  const settleDeliveryCompletion = async (
    result: OutboundDeliveryResult | undefined,
  ): Promise<void> => {
    if (!params.deliveryCompletion) {
      return;
    }
    await settleDurableDelivery(
      params.deliveryCompletion,
      result
        ? { result, batch: { results: deliveredResults, payloadCount, payloadOutcomes } }
        : { platformSendStarted: platformSendStarted && !allPayloadsSuppressed },
      platformQueueStateDir,
      params.deliveryQueueStateContext,
      params.conversationDeliveryTarget,
    );
  };
  // Deliberately process-local: message_sent is best-effort after queue
  // settlement, not a durable plugin outbox or a reason to retry delivery.
  const messageSentEvents: MessageSentEvent[] = [];
  const { emitMessageSent, hasMessageSentHooks, sessionKeyForInternalHooks } =
    createOutboundMessageSentEmitter(params, OUTBOUND_DELIVERY_LOG_SCOPE);
  if (hasMessageSentHooks && params.session?.agentId && !sessionKeyForInternalHooks) {
    log.warn(
      `${OUTBOUND_DELIVERY_LOG_SCOPE}: session.agentId present without session key; internal message:sent hook will be skipped`,
      { channel: params.channel, to: params.to, agentId: params.session.agentId },
    );
  }
  const flushMessageSentEvents = (): void => {
    if (params.deferCommitHooks) {
      return;
    }
    for (const event of messageSentEvents) {
      emitMessageSent(event);
    }
    messageSentEvents.length = 0;
  };
  const queueOwner = queueId ? params.deliveryQueueOwner : undefined;
  const persistPostSendState = (owner: QueuedDeliveryOwner) =>
    persistQueuedPostSendState(
      {
        owner,
        queuePolicy,
        preserveBatch: Boolean(reusableProducerClaimId),
        onPostSendMarkerError: (error) => params.onDeliveryBatch?.(false, error),
      },
      params.deliveryQueueStateContext,
    );
  const failAfterPlatformSend = async (
    owner: QueuedDeliveryOwner,
    error: string,
    ambiguousTransportError?: true,
  ): Promise<void> => {
    await owner.fail(failDeliveryAfterPlatformSend, error, ambiguousTransportError);
    queuedPostSendState = "failed";
  };
  const emitTerminals = (
    terminals: Parameters<typeof emitOutboundAuditTerminals>[0]["terminals"],
  ): void => {
    if (!ownsAuditTerminal) {
      return;
    }
    emitOutboundAuditTerminals({
      context: params,
      terminals,
      startedAt: auditStartedAt,
      ...(queueId ? { queueId } : {}),
    });
  };
  const runCommitHooksAfterAck = async (): Promise<void> => {
    if (queuedPostSendState !== "acked" || params.deferCommitHooks || commitHooksRun) {
      return;
    }
    commitHooksRun = true;
    flushMessageSentEvents();
    await runOutboundDeliveryCommitHooks(deliveredResults);
  };
  const auditBatch = () => ({ payloadCount, results: deliveredResults, payloadOutcomes });
  const batchDecision: {
    decided: boolean;
    proof: ReturnType<typeof resolveConfirmedDeliveryEvidence>;
  } = { decided: false, proof: undefined };
  const decideDeliveryBatch = (settled = false): void => {
    if (
      batchDecision.decided ||
      (params.onDeliveryBatch === undefined && !(queueOwner && params.cronRunReceipt)) ||
      (!settled && payloadOutcomes.length < payloadCount)
    ) {
      return;
    }
    batchDecision.decided = true;
    batchDecision.proof = resolveConfirmedDeliveryEvidence(auditBatch(), wrappedParams);
    params.onDeliveryBatch?.(Boolean(batchDecision.proof));
  };
  const failedTerminals = (failureStage: AuditMessageFailureStage) =>
    failedOutboundAuditTerminals({ ...auditBatch(), failureStage });
  const emitFailedTerminals = (failureStage: AuditMessageFailureStage) =>
    emitTerminals(() => failedTerminals(failureStage));
  const completedTerminals = () => completedOutboundAuditTerminals(auditBatch());
  const finishAck = async (terminals: Parameters<typeof emitTerminals>[0]): Promise<void> => {
    queuedPostSendState = "acked";
    await runCommitHooksAfterAck();
    emitTerminals(terminals);
  };
  const finishPermanentRejection = async (
    owner: QueuedDeliveryOwner,
    rejection: PlatformMessageNotDispatchedError,
  ): Promise<void> => {
    const terminals = failedTerminals("platform_send");
    if (await rejectQueuedDelivery(owner, rejection, params, terminals)) {
      await finishAck(() => terminals);
    }
  };
  let generation: Awaited<ReturnType<typeof prepareOutboundDeliveryGeneration>> | undefined;
  let writer: Awaited<ReturnType<typeof prepareSessionWriterDeliveryAuthority>> | undefined;
  const assertPlatformSendAuthorized = (): void => {
    throwIfAborted(params.abortSignal);
    assertSessionWriterDeliveryAuthorized(writer?.authority);
  };
  const wrappedParams: InternalDeliverOutboundPayloadsParams = {
    ...params,
    transcriptDeliveryId: platformQueueId,
    transcriptStateDir: params.deliveryQueueStateDir,
    // A provider marker can represent the whole durable intent only when one payload owns it.
    // Adapters must narrow further when one payload can fan out into multiple platform sends.
    ...(exactReconciliationRequired && params.payloads.length === 1
      ? { deliveryQueueId: platformQueueId }
      : { deliveryQueueId: undefined }),
    requiredUnknownSendReconciliation: exactReconciliationRequired,
    onPlatformSendStart: async (route, sourceIndex) => {
      throwIfAborted(params.abortSignal);
      platformSendRoute = route;
      platformSendSourceIndex = sourceIndex;
      if (
        params.deliveryQueueOwner &&
        !exactReconciliationRequired &&
        queuedPreSendState === undefined
      ) {
        queuedPreSendState = await persistQueuedPreSendState(
          {
            owner: params.deliveryQueueOwner,
            queuePolicy: platformQueuePolicy,
            route,
            // Recovery sends read queue-owned media. Removing the row prevents a
            // duplicate replay, but the active adapter still needs the files.
            retainSpoolArtifacts: queueId === null && params.deliveryQueueId !== undefined,
          },
          params.deliveryQueueStateContext,
        );
        if (queueId && queuedPreSendState === "acked") {
          queuedPostSendState = "acked";
        }
      }
      if (
        platformQueueId &&
        sourceIndex !== undefined &&
        !auditPlatformStartedPayloads.has(sourceIndex)
      ) {
        auditPlatformStartedPayloads.add(sourceIndex);
        emitOutboundAuditLifecycle({
          context: params,
          outcome: "platform_started",
          queueId: platformQueueId,
          startedAt: auditStartedAt,
          payloadIndexes: [sourceIndex],
        });
      }
      throwIfAborted(params.abortSignal);
      await params.onPlatformSendStart?.(route);
      throwIfAborted(params.abortSignal);
      platformSendStarted = true;
    },
    onDirectAdapterHandoff: async () => {
      assertPlatformSendAuthorized();
      await params.onPlatformSendDispatch?.();
      throwIfAborted(params.abortSignal);
      generation?.assertCurrent();
    },
    assertDirectAdapterHandoff: () => {
      generation?.assertCurrent();
      params.assertDirectAdapterHandoff?.();
      assertPlatformSendAuthorized();
    },
    onPlatformSendDispatch: async () => {
      throwIfAborted(params.abortSignal);
      // Once any payload returns an identity, unknown-after-send protects the whole batch.
      // A later payload dispatch must not regress that durable evidence to attempt-started.
      if (platformQueueId && queuedPreSendState !== "acked" && queuedPostSendState === undefined) {
        try {
          await markDeliveryPlatformSendDispatched(
            platformQueueId,
            platformQueueStateDir,
            platformSendRoute,
            producerClaimId || undefined,
            params.deliveryQueueStateContext,
          );
          queuedPreSendState ??= "marked";
        } catch (dispatchMarkError) {
          // Any SQLite-fenced live producer must prove it still owns the row at
          // dispatch. Continuing after a failed refresh can outlive the lease and
          // let recovery duplicate a recipient-visible send.
          if (exactReconciliationRequired || producerClaimId) {
            throw dispatchMarkError;
          }
          log.warn(
            `failed to refresh queued delivery ${platformQueueId} at platform dispatch; continuing best-effort send: ${formatErrorMessage(dispatchMarkError)}`,
          );
        }
      }
      assertPlatformSendAuthorized();
      await params.onPlatformSendDispatch?.();
      throwIfAborted(params.abortSignal);
      generation?.assertCurrent();
      if (platformSendSourceIndex !== undefined) {
        platformDispatchedPayloads.add(platformSendSourceIndex);
      }
    },
    onError: (err: unknown, payload: NormalizedOutboundPayload) => {
      if (deliveredResults.length === 0) {
        throwIfProducerLeaseLost();
      }
      params.onError?.(err, payload);
    },
    onPayloadDeliveryOutcome: (outcome: OutboundPayloadDeliveryOutcome) => {
      if (
        outcome.status === "failed" &&
        platformDispatchedPayloads.has(outcome.index) &&
        !isProvenDeliveryNotSentError(outcome.error)
      ) {
        outcome.sentBeforeError = true;
      }
      payloadOutcomes.push(
        outcome.status === "sent" ? { ...outcome, results: [...outcome.results] } : { ...outcome },
      );
      decideDeliveryBatch();
      params.onPayloadDeliveryOutcome?.(outcome);
    },
    onDeliveryResult: async (result) => {
      deliveredResults.push(result);
      // A concrete receipt moves this owner to claim-fenced settlement. Recovery
      // shares this owner even when the nested execution has no local queueId.
      if (params.deliveryQueueOwner) {
        params.deliveryQueueOwner.signal = undefined;
      }
      if (queueOwner && queuedPostSendState === undefined) {
        queuedPostSendState = await persistPostSendState(queueOwner);
      }
      await params.onDeliveryResult?.(result);
    },
    onMessageSentEvent: (event, sourceIndex) => {
      messageSentEvents.push(event);
      params.onMessageSentEvent?.(event, sourceIndex);
    },
  };
  let platformResultsReturned = false;

  try {
    throwIfProducerLeaseLost();
    const send = () => deliverOutboundPayloadsCore(wrappedParams);
    let sendPrepared = send;
    if (queueOwner && params.beforeQueuedSend) {
      const preparedTo = await params.beforeQueuedSend(params.abortSignal);
      if (typeof preparedTo === "string") {
        // Keep the durable intent and replay key intact. Only this live attempt uses the confirmed recipient.
        wrappedParams.to = preparedTo;
      } else if (preparedTo) {
        sendPrepared = () => preparedTo.run(send);
      }
      throwIfProducerLeaseLost();
      throwIfAborted(params.abortSignal);
    }
    writer = await prepareSessionWriterDeliveryAuthority(
      params.deliveryCompletion?.kind === "pending-final"
        ? params.deliveryCompletion.sessionWriterDeliveryAuthority
        : undefined,
    );
    if (params.sessionGeneration !== undefined) {
      generation = await prepareOutboundDeliveryGeneration(params.sessionGeneration);
      throwIfProducerLeaseLost();
    }
    const conversationAttemptAuthority =
      params.deliveryCompletion?.kind === "conversation"
        ? params.deliveryCompletion
        : params.conversationDeliveryAttemptAuthority;
    if (conversationAttemptAuthority) {
      // Conversation delivery was not stable-shipped before route fingerprints. An unfinished
      // legacy intent cannot be rebound safely after upgrade, so missing authority fails closed.
      if (
        !conversationAttemptAuthority.routeFingerprint ||
        (!params.onDeliveryAttempt && !params.withDirectAdapterHandoff)
      ) {
        throw new PlatformMessageNotDispatchedError(
          "Conversation delivery is missing its current route authorization",
          { cause: undefined, retryable: false },
        );
      }
      // Released callbacks retain their attempt boundary. Bundled conversations also fence each
      // concrete platform invocation after asynchronous preparation through the handoff owner.
      await params.onDeliveryAttempt?.();
      throwIfProducerLeaseLost();
    }
    let results: OutboundDeliveryResult[];
    try {
      results = await sendPrepared();
      deliveredResults = results;
    } finally {
      decideDeliveryBatch(true);
    }
    const failedOutcomes = payloadOutcomes.filter((outcome) => outcome.status === "failed");
    allPayloadsSuppressed =
      results.length === 0 && areOutboundPayloadsIntentionallySuppressed(payloadOutcomes);
    if (deliveredResults.length === 0) {
      throwIfProducerLeaseLost();
    }
    platformResultsReturned = true;
    if (
      queueOwner &&
      reusableProducerClaimId &&
      results.length > 0 &&
      (payloadOutcomes.some(hasMissingDeliveryIdentity) ||
        ((params.cronRunReceipt !== undefined || params.onDeliveryBatch !== undefined) &&
          failedOutcomes.length === 0 &&
          !batchDecision.proof))
    ) {
      const error = "platform send returned no delivery identity for part of the delivery batch";
      await failAfterPlatformSend(queueOwner, error);
      throw new OutboundDeliveryError(error, {
        cause: new Error(error),
        results,
        payloadOutcomes,
        stage: "platform_send",
      });
    }
    if (!queueId) {
      await settleDeliveryCompletion(results.at(-1));
      if (!params.deferCommitHooks) {
        flushMessageSentEvents();
        await runOutboundDeliveryCommitHooks(results);
      }
      emitTerminals(
        failedOutcomes.length > 0 ? () => failedTerminals("platform_send") : completedTerminals,
      );
      return results;
    }
    if (queueOwner) {
      if (failedOutcomes.length > 0) {
        const partialFailuresAreProvenNotSent = failedOutcomes.every((outcome) =>
          isProvenDeliveryNotSentError(outcome.error),
        );
        const partialSendEvidence =
          results.length > 0 ||
          payloadOutcomes.some((outcome) =>
            outcome.status === "failed"
              ? outcome.sentBeforeError
              : outcome.status === "suppressed" &&
                outcome.reason === "adapter_returned_no_identity",
          );
        const postSendState =
          queuedPostSendState ??
          (partialSendEvidence ? await persistPostSendState(queueOwner) : undefined);
        const permanentRejection =
          !partialSendEvidence && postSendState === undefined
            ? findTerminalBatchRejection(failedOutcomes.map((outcome) => outcome.error))
            : undefined;
        if (permanentRejection) {
          await finishPermanentRejection(queueOwner, permanentRejection);
          return results;
        }
        const error = "partial delivery failure (bestEffort)";
        if (postSendState === undefined || postSendState === "marked") {
          const recordFailure =
            !partialSendEvidence && partialFailuresAreProvenNotSent
              ? failDeliveryBeforePlatformSend
              : failDelivery;
          await queueOwner.fail(recordFailure, error).catch((err: unknown) => {
            log.warn(
              `failed to mark queued delivery ${queueId} as failed after partial failure; continuing best-effort delivery: ${formatErrorMessage(err)}`,
            );
          });
        } else if (postSendState === "acked") {
          // Direct ack is the fallback when the post-send marker cannot be
          // written. Once the row is gone, recovery cannot run these hooks.
          await finishAck(() => failedTerminals("platform_send"));
        }
      } else {
        const postSendState =
          queuedPostSendState ??
          (results.length > 0 || (queuedPreSendState === "marked" && !allPayloadsSuppressed)
            ? await persistPostSendState(queueOwner)
            : queuedPreSendState === "acked"
              ? "acked"
              : undefined);
        await settleDeliveryCompletion(results.at(-1));
        if (results.length === 0 && postSendState === "marked") {
          // The provider was invoked but returned no recipient-visible identity;
          // never convert that ambiguous platform outcome into a success receipt.
          await failAfterPlatformSend(queueOwner, "platform send returned no delivery identity");
          // Durable custody remains with recovery. Publishing a terminal here
          // would make a later reconciliation reuse the same audit identity.
          return results;
        }
        const acked =
          postSendState === "acked" ||
          (postSendState !== "failed" &&
            (await queueOwner
              .ack(
                results.length === 0 && typeof params.completionRetention === "object"
                  ? { suppressCompletionReceipt: true }
                  : params.cronRunReceipt && batchDecision.proof
                    ? { confirmedDelivery: { ...batchDecision.proof, directDelivery: true } }
                    : undefined,
              )
              .then(() => true)
              .catch(async (err: unknown) => {
                const hasSendEvidence =
                  deliveredResults.length > 0 ||
                  (queuedPreSendState !== undefined && !allPayloadsSuppressed);
                try {
                  if (hasSendEvidence) {
                    await failAfterPlatformSend(
                      queueOwner,
                      `failed to ack sent delivery: ${formatErrorMessage(err)}`,
                    );
                  } else {
                    // Proven omission clears the handoff marker so recovery can safely retry.
                    await queueOwner.fail(
                      allPayloadsSuppressed ? failDeliveryBeforePlatformSend : failDelivery,
                      `failed to ack unsent delivery: ${formatErrorMessage(err)}`,
                    );
                  }
                } catch (persistErr: unknown) {
                  log.warn(
                    `failed to preserve queued delivery ${queueId} after ack failure: ${formatErrorMessage(persistErr)}`,
                  );
                }
                if (queuePolicy === "required") {
                  throw err;
                }
                params.onDeliveryBatch?.(Boolean(batchDecision.proof), err);
                log.warn(
                  hasSendEvidence
                    ? `failed to ack queued delivery ${queueId}; preserved unknown-after-send state: ${formatErrorMessage(err)}`
                    : `failed to ack unsent queued delivery ${queueId}; retained it for retry: ${formatErrorMessage(err)}`,
                );
                return false;
              })));
        if (acked) {
          await finishAck(completedTerminals);
        }
      }
    }
    return results;
  } catch (caughtError) {
    let err = caughtError;
    try {
      if (err instanceof OutboundDeliveryError && err.results.length > 0) {
        deliveredResults = err.results;
        if (params.deliveryQueueOwner) {
          params.deliveryQueueOwner.signal = undefined;
        }
      }
      if (deliveredResults.length === 0) {
        throwIfProducerLeaseLost();
      }
      if (isOutboundDeliveryAdmissionClosedError(err)) {
        throw err;
      }
      if (
        !platformSendStarted &&
        deliveredResults.length === 0 &&
        queuedPostSendState === undefined &&
        !(err instanceof OutboundDeliveryError && err.sentBeforeError)
      ) {
        // Initial handler/bootstrap failures precede every adapter handoff.
        try {
          assertOutboundHandoffCurrent(wrappedParams.assertDirectAdapterHandoff);
        } catch (rejection) {
          err = rejection;
        }
      }
      const failureIsProvenNotSent = isProvenBatchNotSent(err, payloadOutcomes);
      const hasPlatformSendEvidence =
        deliveredResults.length > 0 ||
        (!allPayloadsSuppressed &&
          (queuedPreSendState === "marked" || queuedPostSendState === "marked")) ||
        (err instanceof OutboundDeliveryError && err.sentBeforeError) ||
        (reusableProducerClaimId !== undefined &&
          payloadOutcomes.some((outcome) => outcome.status === "sent"));
      const platformSendFailureStage: AuditMessageFailureStage =
        err instanceof OutboundDeliveryError ? err.stage : "platform_send";
      if (queueOwner) {
        if (queueOwner.custody === "released") {
          // This process is now the only owner that can publish terminal observers.
          await runCommitHooksAfterAck();
          emitFailedTerminals(platformSendFailureStage);
        } else if (params.abortSignal?.aborted) {
          if (
            failureIsProvenNotSent &&
            deliveredResults.length === 0 &&
            params.deliveryCompletion
          ) {
            // A pre-I/O fence may abort after its durable dispatch marker was
            // written. Keep the wholly unsent final replayable, not ambiguous;
            // the next attempt still rechecks its persisted writer authority.
            await queueOwner.fail(failDeliveryBeforePlatformSend, formatErrorMessage(err));
            queuedPostSendState = "failed";
          } else if (hasPlatformSendEvidence) {
            if (queuedPostSendState !== "failed") {
              await failAfterPlatformSend(
                queueOwner,
                `delivery aborted after platform send: ${formatErrorMessage(err)}`,
              );
            }
          } else if (
            await queueOwner
              .ack(producerClaimId ? { suppressCompletionReceipt: true } : undefined)
              .then(() => true)
              .catch(() => false)
          ) {
            await finishAck(() => failedTerminals("queue"));
          }
        } else if (!platformResultsReturned) {
          const ambiguousFinalTransport =
            params.retryAmbiguousFinalText === true &&
            platformSendStarted &&
            deliveredResults.length === 0 &&
            isAmbiguousDeliveryTransportError(err);
          const sendEvidence =
            deliveredResults.length > 0 ||
            ambiguousFinalTransport ||
            (!failureIsProvenNotSent &&
              (platformDispatchedPayloads.size > 0 ||
                (err instanceof OutboundDeliveryError && err.sentBeforeError)));
          if (sendEvidence) {
            try {
              queuedPostSendState ??= await persistPostSendState(queueOwner);
              if (queuedPostSendState === "marked") {
                await failAfterPlatformSend(
                  queueOwner,
                  formatErrorMessage(err),
                  ambiguousFinalTransport ? true : undefined,
                );
              }
            } catch (persistErr: unknown) {
              // Do not convert concrete send evidence back into a generic retry.
              // All canonical state transitions failed, so retain the original row.
              log.warn(
                `failed to preserve queued delivery ${queueId} post-send evidence: ${formatErrorMessage(persistErr)}`,
              );
            }
            await runCommitHooksAfterAck();
            if (queuedPostSendState === "acked") {
              emitFailedTerminals(platformSendFailureStage);
            }
          } else {
            const permanentRejection =
              queuedPostSendState === undefined && failureIsProvenNotSent
                ? findTerminalBatchRejection([
                    err,
                    ...payloadOutcomes.flatMap((outcome) =>
                      outcome.status === "failed" ? [outcome.error] : [],
                    ),
                  ])
                : undefined;
            if (permanentRejection) {
              await finishPermanentRejection(queueOwner, permanentRejection);
            } else {
              // A caller that resends this failure itself must not leave a row
              // behind: the recovery drain would send the same message again
              // behind that retry. Callers that only report the error
              // (CLI, gateway RPC) and durable completions keep their own owner,
              // so their rows stay replayable.
              const callerOwnsRetry =
                failureIsProvenNotSent &&
                params.deliveryRetryOwner === "caller" &&
                !params.deliveryCompletion;
              if (callerOwnsRetry) {
                try {
                  throwIfProducerLeaseLost();
                  // Claim-fenced removal: the row is gone, so nothing replays it.
                  // That also retires recovery's chance to report this delivery,
                  // so the terminal audit fact is owed right here.
                  await queueOwner.retire();
                  emitFailedTerminals(platformSendFailureStage);
                } catch (failErr: unknown) {
                  // Claim loss or a failed removal leaves the row with its owner;
                  // no terminal is emitted because recovery still owns the entry.
                  log.warn(
                    `failed to dead-letter queued delivery ${queueId} after proven-not-sent failure: ${formatErrorMessage(failErr)}`,
                  );
                }
              } else {
                const recordFailure = failureIsProvenNotSent
                  ? failDeliveryBeforePlatformSend
                  : failDelivery;
                try {
                  await queueOwner.fail(recordFailure, formatErrorMessage(err));
                } catch (failErr) {
                  log.warn(
                    `failed to mark queued delivery ${queueId} as failed: ${formatErrorMessage(failErr)}`,
                  );
                }
              }
            }
          }
        }
      } else {
        flushMessageSentEvents();
        emitFailedTerminals(platformSendFailureStage);
      }
      throw err;
    } catch (error) {
      throw params.deliveryQueueOwner
        ? params.deliveryQueueOwner.project(error, {
            results: deliveredResults,
            payloadOutcomes,
            stage: error instanceof OutboundDeliveryError ? error.stage : "queue",
          })
        : error;
    }
  } finally {
    writer?.release();
    generation?.release();
    for (const outcome of payloadOutcomes) {
      if (outcome.status === "failed" && params.deliveryQueueOwner) {
        outcome.error = params.deliveryQueueOwner.project(outcome.error);
      }
    }
  }
}
