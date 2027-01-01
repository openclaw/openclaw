import { withTimeout } from "@openclaw/fs-safe/advanced";
import { sleepWithAbort } from "@openclaw/retry";
import {
  durableMessageBatchMayHaveReachedRecipient,
  sendDurableMessageBatchCore,
} from "../channels/message/runtime.js";
import type { CliDeps } from "../cli/deps.types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  captureDeliveryQueueStateContext,
  type DeliveryQueueStateContext,
} from "../infra/delivery-queue-sqlite.js";
import { isProvenDeliveryNotSentError } from "../infra/delivery-recovery.shared.js";
import { formatErrorMessage } from "../infra/errors.js";
import { admitLiveOutboundDelivery } from "../infra/outbound/deferred-delivery-admission.js";
import { OUTBOUND_DELIVERY_LOG_SCOPE } from "../infra/outbound/deliver-log.js";
import { prepareOutboundPayloadBatch } from "../infra/outbound/deliver-prepare.js";
import { stageAndEnqueueOutboundDelivery } from "../infra/outbound/deliver-queue-admission.js";
import {
  createQueuedDeliveryOwner,
  findTerminalBatchRejection,
} from "../infra/outbound/deliver-queue-state.js";
import type { OutboundDeliveryResult } from "../infra/outbound/deliver-types.js";
import { deliverOutboundPayloadsInternal } from "../infra/outbound/deliver.js";
import { runOutboundDeliveryCommitHooks } from "../infra/outbound/delivery-commit-hooks.js";
import {
  withStableDeliveryPreparation,
  type StableDeliveryPreparationOwner,
} from "../infra/outbound/delivery-queue-preparation.js";
import { needsUnknownSendReconciliation } from "../infra/outbound/delivery-queue-reconciliation.js";
import {
  drainPendingDeliveriesCore,
  settleQueuedFailure,
  withActiveDeliveryClaim,
} from "../infra/outbound/delivery-queue-recovery.js";
import {
  failDelivery,
  failDeliveryAfterPlatformSend,
  failDeliveryBeforePlatformSend,
  findDeliveryIntentOwner,
  loadPendingDelivery,
  reserveDeliveryAttempt,
} from "../infra/outbound/delivery-queue-storage.js";
import type { LifecycleNoticeRoute } from "../infra/outbound/lifecycle-notice-route.js";
import {
  createMessageSentEmitter,
  type MessageSentEvent,
} from "../infra/outbound/message-sent-hook.js";
import { acceptedPreparedOutboundEntries } from "../infra/outbound/prepared-batch.js";
import { buildOutboundSessionContext } from "../infra/outbound/session-context.js";
import type { LifecycleNoticeThread } from "../infra/update-run-schema.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getGlobalHookRunner } from "../plugins/hook-runner-global.js";
import { trackAsyncWork } from "../shared/async-work-scope.js";
import { getOrCreatePromise } from "../shared/lazy-promise.js";

const log = createSubsystemLogger("gateway/restart-sentinel");
const RESTART_NOTICE_RECOVERY_DELAY_MS = process.env.VITEST ? 1 : 1_000;
const RESTART_NOTICE_MAX_ATTEMPTS = 45;
const RESTART_NOTICE_RECOVERY_MAX_CYCLES = RESTART_NOTICE_MAX_ATTEMPTS + 1;

type GatewayLifecycleNotice = LifecycleNoticeRoute & {
  cfg: OpenClawConfig;
  message: string;
  noticeThread?: LifecycleNoticeThread;
  onThreadOwnerUnavailable?: () => void;
  sessionKey?: string;
};

export async function sendGatewayLifecycleNotice(
  params: GatewayLifecycleNotice & {
    deps: CliDeps;
    deliveryIntentId: string;
  },
  capturedContext?: DeliveryQueueStateContext,
): Promise<{ delivered: boolean; rejectionReason?: string }> {
  let delivered = false;
  let rejectionReason: string | undefined;
  try {
    const context = capturedContext ?? captureDeliveryQueueStateContext();
    await withTimeout(
      trackAsyncWork(async () => {
        const queued = await enqueueGatewayLifecycleNotice(
          params,
          params.deliveryIntentId,
          context,
        );
        if (queued.rejectionReason !== undefined) {
          rejectionReason = queued.rejectionReason;
          log.warn(`update.run notice skipped: ${queued.rejectionReason}`);
        }
        if (!queued.created) {
          return;
        }
        const claim = await deliverGatewayLifecycleNoticeAttempt(
          {
            ...params,
            summary: "update.run notice",
            queueId: queued.id,
          },
          () => {
            delivered = true;
          },
          context,
        );
        if (claim.status === "claimed" && typeof claim.value === "object") {
          rejectionReason = claim.value.rejectionReason;
        }
      }),
      10_000,
      "update.run notice",
    );
  } catch (error) {
    log.warn(`update.run notice failed: ${formatErrorMessage(error)}`);
  }
  return rejectionReason === undefined ? { delivered } : { delivered, rejectionReason };
}

type RestartSentinelNoticeEnqueueResult = {
  id: string;
  created: boolean;
  rejectionReason?: string;
};

export async function findGatewayLifecycleNoticeOwner(
  id: string,
  context: DeliveryQueueStateContext,
): Promise<{ status: string; rejectionReason?: string } | null> {
  const owner = await findDeliveryIntentOwner(id, undefined, context);
  if (owner?.namespace !== "preparing") {
    return owner;
  }
  if (owner.status === "pending") {
    return null;
  }
  return owner.status === "completed"
    ? { status: "skipped", rejectionReason: "notice previously rejected before publication" }
    : owner;
}

async function existingNotice(
  id: string,
  context: DeliveryQueueStateContext,
): Promise<RestartSentinelNoticeEnqueueResult> {
  const owner = await findGatewayLifecycleNoticeOwner(id, context);
  if (!owner) {
    throw new Error("Restart sentinel notice has an active producer without durable custody");
  }
  return { id, created: false, rejectionReason: owner.rejectionReason };
}

const activeRestartNoticeEnqueues = new Map<string, Promise<RestartSentinelNoticeEnqueueResult>>();

export async function enqueueRestartSentinelNotice(
  params: GatewayLifecycleNotice & {
    sessionKey: string;
    revision: number;
    deliveryIntentId?: string;
  },
  context = captureDeliveryQueueStateContext(),
): Promise<RestartSentinelNoticeEnqueueResult> {
  return await enqueueGatewayLifecycleNotice(
    params,
    params.deliveryIntentId ?? `restart-sentinel-notice:${params.sessionKey}:${params.revision}`,
    context,
  );
}

async function enqueueGatewayLifecycleNotice(
  params: GatewayLifecycleNotice,
  deliveryIntentId: string,
  context: DeliveryQueueStateContext,
): Promise<RestartSentinelNoticeEnqueueResult> {
  const active = activeRestartNoticeEnqueues.get(deliveryIntentId);
  if (active) {
    return { ...(await active), created: false };
  }
  return await getOrCreatePromise(
    activeRestartNoticeEnqueues,
    deliveryIntentId,
    () => enqueueRestartSentinelNoticeOwned(params, deliveryIntentId, context),
    { evictOnSettled: true },
  );
}

async function enqueueRestartSentinelNoticeOwned(
  params: GatewayLifecycleNotice,
  deliveryIntentId: string,
  context: DeliveryQueueStateContext,
): Promise<RestartSentinelNoticeEnqueueResult> {
  const claim = await withActiveDeliveryClaim(deliveryIntentId, async () => {
    const preparation = await withStableDeliveryPreparation(
      {
        id: deliveryIntentId,
        run: async (owner) =>
          await enqueueRestartSentinelNoticeClaimed(params, deliveryIntentId, owner, context),
      },
      context,
    );
    if (preparation.status === "claimed") {
      return preparation.value;
    }
    return existingNotice(deliveryIntentId, context);
  });
  if (claim.status === "claimed") {
    return claim.value;
  }
  return existingNotice(deliveryIntentId, context);
}

async function enqueueRestartSentinelNoticeClaimed(
  params: GatewayLifecycleNotice,
  deliveryIntentId: string,
  preparationOwner: StableDeliveryPreparationOwner,
  context: DeliveryQueueStateContext,
): Promise<RestartSentinelNoticeEnqueueResult> {
  const delivery = {
    cfg: params.cfg,
    channel: params.channel,
    to: params.to,
    accountId: params.accountId,
    replyToId: params.replyToId,
    threadId: params.threadId,
    payloads: [{ text: params.message }],
    session: buildOutboundSessionContext({ cfg: params.cfg, sessionKey: params.sessionKey }),
    bestEffort: false,
    queuePolicy: "required" as const,
    completionRetention: "permanent" as const,
    maxRetries: RESTART_NOTICE_MAX_ATTEMPTS,
    deliveryIntentId,
    deliveryQueueStateContext: context,
    deliveryQueueStateDir: context.stateDir,
  };
  const liveAdmission = await admitLiveOutboundDelivery(delivery, () =>
    context.workerContext.admission.assertCurrent(),
  );
  if (liveAdmission.status === "permanent_rejection") {
    return { id: deliveryIntentId, created: false, rejectionReason: liveAdmission.reason };
  }
  const captured = params.noticeThread;
  const prepareOwner = liveAdmission.prepareDeliveryThreadOwner;
  if (captured || prepareOwner) {
    const rejected = {
      id: deliveryIntentId,
      created: false,
      rejectionReason: !captured
        ? "The original notice thread owner was not recorded. Check the result locally before contacting the original chat."
        : "The original notice thread owner or destination could not be confirmed.",
    };
    if (
      !captured ||
      captured.ownerId === undefined ||
      !prepareOwner ||
      captured.channel !== params.channel ||
      captured.accountId !== params.accountId ||
      captured.to !== params.to ||
      captured.threadId !== params.threadId
    ) {
      return rejected;
    }
    try {
      if (captured.ownerId !== (await prepareOwner())) {
        return rejected;
      }
      // Keep authorization on the original address. A reassigned username
      // cannot take over delivery between capture, the first attempt and retry.
      const resolvedTo = await liveAdmission.resolveNoticeRecipient?.("verify");
      if (
        (liveAdmission.resolveNoticeRecipient && !resolvedTo) ||
        resolvedTo !== captured.resolvedTo
      ) {
        return rejected;
      }
      delivery.to = resolvedTo ?? captured.to;
    } catch (error) {
      // A temporary read failure can be retried before any hooks run.
      // Throwing releases the claim instead of settling an undelivered notice.
      params.onThreadOwnerUnavailable?.();
      throw error;
    }
  }
  const ownerId = captured?.ownerId;
  const preparedBatch = await prepareOutboundPayloadBatch(delivery, {
    liveAdmission:
      ownerId !== undefined
        ? { ...liveAdmission, prepareDeliveryThreadOwner: () => ownerId }
        : liveAdmission,
    onBeforeFirstModifier: preparationOwner.beforeFirstModifier,
  });
  await preparationOwner.markPrepared();
  const queued = await stageAndEnqueueOutboundDelivery(delivery, preparedBatch, {
    getStablePreparation: preparationOwner.current,
  });
  if (!queued?.created) {
    throw new Error("Restart sentinel notice could not acquire durable queue custody");
  }
  preparationOwner.markPublished();
  return queued;
}

async function drainFailedRestartSentinelNotice(
  params: {
    cfg: OpenClawConfig;
    queueId: string;
    sessionKey: string;
    summary: string;
  },
  context: DeliveryQueueStateContext,
): Promise<void> {
  for (let cycle = 1; cycle <= RESTART_NOTICE_RECOVERY_MAX_CYCLES; cycle += 1) {
    const beforeDrain = await loadPendingDelivery(params.queueId, undefined, context).catch(
      (error: unknown) => {
        log.warn(`${params.summary}: restart notice recovery reload failed: ${String(error)}`, {
          queueId: params.queueId,
          sessionKey: params.sessionKey,
          cycle,
        });
        return undefined;
      },
    );
    if (beforeDrain === null) {
      return;
    }
    const attemptCount = beforeDrain
      ? Math.max(beforeDrain.attemptCount ?? 0, beforeDrain.retryCount)
      : 0;
    if (attemptCount < RESTART_NOTICE_MAX_ATTEMPTS) {
      await sleepWithAbort(RESTART_NOTICE_RECOVERY_DELAY_MS, undefined, { ref: false });
    }
    await drainPendingDeliveriesCore(
      {
        drainKey: `restart-recovery:${params.queueId}`,
        logLabel: `${params.summary}: restart notice recovery`,
        cfg: params.cfg,
        log,
        deliver: deliverOutboundPayloadsInternal,
        selectEntry: (entry) => ({
          match: entry.id === params.queueId,
          bypassBackoff: true,
        }),
      },
      deliverOutboundPayloadsInternal,
      context,
    ).catch((error: unknown) => {
      log.warn(`${params.summary}: restart notice recovery drain failed: ${String(error)}`, {
        queueId: params.queueId,
        sessionKey: params.sessionKey,
        cycle,
      });
    });
  }
  const pending = await loadPendingDelivery(params.queueId, undefined, context).catch(
    (error: unknown) => {
      log.warn(`${params.summary}: restart notice terminal reload failed: ${String(error)}`, {
        queueId: params.queueId,
        sessionKey: params.sessionKey,
      });
      return undefined;
    },
  );
  if (pending === null) {
    return;
  }
  log.warn(`${params.summary}: restart notice remains queued after bounded recovery`, {
    queueId: params.queueId,
    sessionKey: params.sessionKey,
    retryCount: pending?.retryCount ?? null,
    attemptCount: pending?.attemptCount ?? null,
    maxAttempts: RESTART_NOTICE_MAX_ATTEMPTS,
  });
}

export async function deliverRestartSentinelNotice(
  params: GatewayLifecycleNotice & {
    deps: CliDeps;
    sessionKey: string;
    summary: string;
    queueId: string;
  },
  context = captureDeliveryQueueStateContext(),
): Promise<boolean> {
  let delivered = false;
  const claim = await deliverGatewayLifecycleNoticeAttempt(
    params,
    () => {
      delivered = true;
    },
    context,
  );
  if (claim.status === "claimed-by-other-owner") {
    log.info(`${params.summary}: durable restart notice claimed by recovery`, {
      sessionKey: params.sessionKey,
    });
  }
  if (claim.status === "claimed-by-other-owner" || !claim.value) {
    await drainFailedRestartSentinelNotice(params, context);
  }
  return delivered;
}

async function deliverGatewayLifecycleNoticeAttempt(
  params: GatewayLifecycleNotice & { deps: CliDeps; summary: string; queueId: string },
  onDelivered?: () => void,
  context = captureDeliveryQueueStateContext(),
) {
  const warn = (message: string) =>
    log.warn(message, {
      channel: params.channel,
      to: params.to,
      sessionKey: params.sessionKey,
    });
  const messageSentEvents: { sourceIndex: number; event: MessageSentEvent }[] = [];
  const flushTerminalObservers = async (
    results: readonly OutboundDeliveryResult[],
    to: string,
    runId?: string,
  ): Promise<void> => {
    const { emitMessageSent } = createMessageSentEmitter({
      hookRunner: getGlobalHookRunner(),
      channel: params.channel,
      to,
      accountId: params.accountId,
      sessionKeyForInternalHooks: params.sessionKey,
      runId,
      logPrefix: OUTBOUND_DELIVERY_LOG_SCOPE,
    });
    for (const { event } of messageSentEvents) {
      emitMessageSent(event);
    }
    messageSentEvents.length = 0;
    if (results.length > 0) {
      await runOutboundDeliveryCommitHooks(results);
    }
  };
  return await withActiveDeliveryClaim(params.queueId, async () => {
    const owner = createQueuedDeliveryOwner({ queueId: params.queueId }, context);
    try {
      const reservation = await reserveDeliveryAttempt(
        params.queueId,
        RESTART_NOTICE_MAX_ATTEMPTS,
        undefined,
        undefined,
        context,
      );
      if (reservation.status === "exhausted") {
        return false;
      }
    } catch (err) {
      warn(
        `${params.summary}: outbound delivery attempt reservation failed; queued for recovery: ${formatErrorMessage(err)}`,
      );
      return false;
    }
    try {
      const pending = await loadPendingDelivery(params.queueId, undefined, context);
      if (!pending) {
        return true;
      }
      const session = buildOutboundSessionContext({
        cfg: params.cfg,
        sessionKey: params.sessionKey,
      });
      const send = await sendDurableMessageBatchCore(
        {
          cfg: params.cfg,
          channel: params.channel,
          to: pending.to,
          accountId: params.accountId,
          replyToId: params.replyToId,
          threadId: params.threadId,
          payloads: acceptedPreparedOutboundEntries(pending.preparedBatch).map(
            (entry) => entry.payload,
          ),
          preparedBatch: pending.preparedBatch,
          session,
          deps: params.deps,
          bestEffort: false,
          skipQueue: true,
          deliveryQueueId: params.queueId,
          deliveryQueueOwner: owner,
          deferCommitHooks: true,
          onMessageSentEvent: (event, sourceIndex) =>
            messageSentEvents.push({ event, sourceIndex }),
        },
        undefined,
        context,
      );
      if (send.status === "failed" || send.status === "partial_failed") {
        const error = formatErrorMessage(send.error);
        if (durableMessageBatchMayHaveReachedRecipient(send)) {
          await owner.fail(failDeliveryAfterPlatformSend, error).catch(() => undefined);
          warn(`${params.summary}: delivery may have reached the chat: ${error}`);
          return false;
        }
        const rejection = findTerminalBatchRejection([
          send.error,
          ...(send.payloadOutcomes ?? []).flatMap((outcome) =>
            outcome.status === "failed" ? [outcome.error] : [],
          ),
        ]);
        if (!rejection) {
          throw send.error;
        }
        // Keep the pre-attempt snapshot. Only a proven rejection of this
        // entire batch can settle the notice and update status together.
        const settled = await settleQueuedFailure(
          {
            entry: pending,
            cfg: params.cfg,
            log,
            stateDir: context.stateDir,
            error,
            rejectionError: rejection.message,
            events: messageSentEvents,
          },
          context,
        );
        warn(`${params.summary}: outbound delivery permanently rejected: ${error}`);
        if (
          settled === "moved-to-failed" &&
          !pending.settlement &&
          !needsUnknownSendReconciliation(pending)
        ) {
          return { rejectionReason: "The channel rejected the notice before dispatch." };
        }
        return settled !== "failed";
      }
      const results = send.status === "sent" ? send.results : [];
      if (send.status === "sent" && results.length === 0) {
        throw new Error("outbound delivery returned no results");
      }
      if (results.length > 0) {
        onDelivered?.();
      }
      try {
        await owner.ack();
        await flushTerminalObservers(results, pending.to, pending.preparedBatch.runId);
        return true;
      } catch (err) {
        const error = formatErrorMessage(err);
        await owner
          .fail(results.length > 0 ? failDeliveryAfterPlatformSend : failDelivery, error)
          .catch(() => undefined);
        warn(`${params.summary}: outbound delivery ack failed; queued for recovery: ${error}`);
        return false;
      }
    } catch (err) {
      const error = formatErrorMessage(err);
      const recordFailure = isProvenDeliveryNotSentError(err)
        ? failDeliveryBeforePlatformSend
        : failDelivery;
      await owner.fail(recordFailure, error).catch(() => undefined);
      warn(`${params.summary}: outbound delivery failed; queued for recovery: ${String(err)}`);
      return false;
    }
  });
}
