import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { isChannelPartialDeliveryError } from "../../channels/turn/partial-delivery-error.js";
import type { HumanDelayConfig } from "../../config/types.js";
import {
  isDeliveryRecoveryOwnedRetry,
  isRetryableDeliveryNotSentError,
  resolveDeliveryNotSentRetryability,
} from "../../infra/delivery-recovery.shared.js";
import { toErrorObject } from "../../infra/errors.js";
import { createStructuredOutboundPayloadPlan } from "../../infra/outbound/payloads.js";
import { generateSecureInt } from "../../infra/secure-random.js";
import { pluginInvocationContext } from "../../plugins/plugin-instance-scope.js";
import { runWithAsyncStore } from "../../shared/async-store.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { sleep } from "../../utils.js";
import { getGroupThreadParticipant } from "../group-thread-context.js";
import {
  copyReplyPayloadMetadata,
  getReplyPayloadMetadata,
  setReplyPayloadMetadata,
} from "../reply-payload.js";
import type { GetReplyOptions, ReplyPayload } from "../types.js";
import { settleReplyPendingFinalDelivery } from "./dispatch-from-config.pending-final.js";
import {
  noteSettledReplyFailure,
  takeFailedReplySettlement,
  type DispatchProcessedNote,
} from "./dispatch-processed-outcome.js";
import { registerDispatcher } from "./dispatcher-registry.js";
import { normalizeReplyPayloadOutcome, type NormalizeReplyOutcome } from "./normalize-reply.js";
import {
  composeReplyDispatchBeforeDeliver,
  DEFAULT_BEFORE_DELIVER_TIMEOUT_MS,
  markReplyDispatchBeforeDeliverDeadlineOwned,
  runReplyDispatchBeforeDeliverStage,
} from "./reply-dispatch-before-deliver.js";
import {
  createReplyDispatchSettledCounts,
  isReplyDispatchDeliveryPending,
  REPLY_DISPATCH_OUTCOME_COUNTS,
  resolveReplyDispatchDeliveryOutcome,
  resolveReplyDispatchErrorOutcome,
  shouldRetryReplyDispatch,
  type ReplyDispatchDeliveryOutcome,
} from "./reply-dispatch-outcome.js";
import {
  mapReplyDispatchCounts,
  type ReplyDispatchBeforeDeliver,
  type ReplyDispatchKind,
  type ReplyDispatchOperation,
  type ReplyDispatchReceipt,
  type ReplyDispatchRuntimeInfo,
  type ReplyDispatcher,
  type ReplyDispatcherOptions,
  type ReplyDispatcherWithTypingOptions,
} from "./reply-dispatcher.types.js";
import type { TypingController } from "./typing.js";

export type { ReplyDispatchDeliveryOutcome };
export type { ReplyDispatcherOptions } from "./reply-dispatcher.types.js";

const DEFAULT_RANGE = { min: 800, max: 2500 };

function resolveHumanDelayRange(config: HumanDelayConfig | undefined) {
  if (!config?.mode || config.mode === "off") {
    return undefined;
  }
  return config.mode === "custom"
    ? { min: config.minMs ?? DEFAULT_RANGE.min, max: config.maxMs ?? DEFAULT_RANGE.max }
    : DEFAULT_RANGE;
}

function getHumanDelay(config: HumanDelayConfig | undefined): number {
  const range = resolveHumanDelayRange(config);
  if (!range || range.max <= range.min) {
    return range?.min ?? 0;
  }
  return range.min + generateSecureInt(range.max - range.min + 1);
}

function getHumanDelayMax(config: HumanDelayConfig | undefined): number {
  const range = resolveHumanDelayRange(config);
  return range ? Math.max(range.min, range.max) : 0;
}

type ReplyDispatchFailure = {
  errorType: NonNullable<DispatchProcessedNote["errorType"]>;
  needsNotice: boolean;
};

type ReplyDispatchDeliveryOutcomeTracker = {
  promise: Promise<ReplyDispatchDeliveryOutcome>;
  resolve: (outcome: ReplyDispatchDeliveryOutcome) => void;
  tracked: boolean;
  pending: boolean;
  failure?: ReplyDispatchFailure;
  deliveredPayload?: ReplyPayload;
  attemptedPayload?: ReplyPayload;
};

function invokeReplyDispatcherObserver(
  observer: () => unknown,
  onError: (error: unknown) => void = () => undefined,
): Promise<unknown> {
  try {
    return Promise.resolve(observer()).catch(onError);
  } catch (error) {
    onError(error);
    return Promise.resolve();
  }
}

function replaceDispatchPayload(
  input: ReplyDispatchOperation,
  payload: ReplyPayload,
): ReplyDispatchOperation | null {
  if (input.kind === "raw") {
    return { kind: "raw", payload };
  }
  const [plan] = createStructuredOutboundPayloadPlan([payload]);
  return plan ? { kind: "prepared", plan: { ...plan, sourceIndex: input.plan.sourceIndex } } : null;
}

export type { ReplyDispatchBeforeDeliver };
export { composeReplyDispatchBeforeDeliver, markReplyDispatchBeforeDeliverDeadlineOwned };

const { deliveryOutcomeTrackers, undeliveredFallbacks, conversationContextsByDispatcher } =
  resolveGlobalSingleton(Symbol.for("openclaw.replyDispatcherState"), () => ({
    deliveryOutcomeTrackers: new WeakMap<ReplyPayload, ReplyDispatchDeliveryOutcomeTracker>(),
    undeliveredFallbacks: new WeakMap<ReplyPayload, ReplyPayload>(),
    conversationContextsByDispatcher: new WeakMap<ReplyDispatcher, string>(),
  }));

export function bindReplyDispatcherConversationContext(
  dispatcher: ReplyDispatcher,
  conversationContext: string,
): void {
  conversationContextsByDispatcher.set(dispatcher, conversationContext);
}

export function captureReplyDispatchDeliveryOutcome(payload: ReplyPayload): {
  promise: Promise<ReplyDispatchDeliveryOutcome>;
  isTracked: () => boolean;
  hasPendingDelivery: () => boolean;
  needsFailureNotice: () => boolean;
  getFailureType: () => DispatchProcessedNote["errorType"];
  getDeliveredPayload: () => ReplyPayload | undefined;
  getAttemptedPayload: () => ReplyPayload | undefined;
} {
  let tracker = deliveryOutcomeTrackers.get(payload);
  if (!tracker) {
    tracker = {
      ...createDeferredCore<ReplyDispatchDeliveryOutcome>(),
      tracked: false,
      pending: false,
    };
    deliveryOutcomeTrackers.set(payload, tracker);
  }
  return {
    promise: tracker.promise,
    isTracked: () => tracker.tracked,
    hasPendingDelivery: () => tracker.pending,
    needsFailureNotice: () => tracker.failure?.needsNotice === true,
    getFailureType: () => tracker.failure?.errorType,
    getDeliveredPayload: () => tracker.deliveredPayload,
    getAttemptedPayload: () => tracker.attemptedPayload,
  };
}

export function attachReplyDispatchUndeliveredFallback(
  payload: ReplyPayload,
  fallback: ReplyPayload,
): void {
  undeliveredFallbacks.set(payload, fallback);
}

function buildReplyDispatchRuntimeInfo(
  payload: ReplyPayload,
  kind: ReplyDispatchKind,
): ReplyDispatchRuntimeInfo {
  const assistantMessageIndex = getReplyPayloadMetadata(payload)?.assistantMessageIndex;
  const participant = getGroupThreadParticipant();
  return {
    kind,
    ...(assistantMessageIndex !== undefined ? { assistantMessageIndex } : {}),
    ...(participant ? { participant } : {}),
  };
}

type ReplyDispatcherWithTypingResult = {
  dispatcher: ReturnType<typeof createReplyDispatcher>;
  replyOptions: Pick<GetReplyOptions, "onReplyStart" | "onTypingController" | "onTypingCleanup">;
  markDispatchIdle: () => void;
  markRunComplete: () => void;
};

export function prepareReplyPayloadForDispatcher(
  dispatcher: ReplyDispatcher,
  kind: ReplyDispatchKind,
  payload: ReplyPayload,
): NormalizeReplyOutcome {
  return dispatcher.prepareReplyPayload
    ? dispatcher.prepareReplyPayload(kind, payload)
    : { kind: "deliver", payload };
}

export function createReplyDispatcher(
  options: ReplyDispatcherOptions,
): ReplyDispatcher & Required<Pick<ReplyDispatcher, "sendPreparedReply">> {
  const invocationContext = pluginInvocationContext.getStore();
  const runInDispatcherContext = <T>(run: () => T): T =>
    invocationContext
      ? runWithAsyncStore(pluginInvocationContext, invocationContext, run)
      : pluginInvocationContext.exit(run);
  let beforeDeliver = composeReplyDispatchBeforeDeliver(
    options.beforeDeliver
      ? { hook: options.beforeDeliver, options: options.beforeDeliverOptions }
      : undefined,
  );
  const pendingState = { pending: 1 };
  let completeCalled = false;
  let sentFirstBlock = false;
  const queuedCounts: Record<ReplyDispatchKind, number> = {
    tool: 0,
    block: 0,
    final: 0,
  };
  const settledCounts = mapReplyDispatchCounts(queuedCounts, createReplyDispatchSettledCounts);
  let retryableNoSendError: Error | undefined;
  let hasPendingDelivery = false;
  let sendChain: Promise<void> = Promise.resolve();
  let settlementChain: Promise<void> = Promise.resolve();
  let pendingFinalizations = 0;
  let idleNotified = false;
  const ignoreResult = () => undefined;
  const notifyIdle = () => {
    if (idleNotified) {
      return;
    }
    idleNotified = true;
    void runInDispatcherContext(() => invokeReplyDispatcherObserver(() => options.onIdle?.()));
  };
  const scheduleDelivery = <T>(run: () => Promise<T>): Promise<T> =>
    runInDispatcherContext(() => {
      idleNotified = false;
      const delivery = sendChain.then(run);
      sendChain = delivery.then(ignoreResult, ignoreResult);
      const drained = sendChain;
      void drained.then(() => drained === sendChain && pendingFinalizations > 0 && notifyIdle());
      return delivery;
    });
  const waitForIdle = async () => {
    let sent: Promise<void>;
    let settled: Promise<void>;
    do {
      sent = sendChain;
      settled = settlementChain;
      await Promise.all([sent, settled]);
    } while (sent !== sendChain || settled !== settlementChain);
  };

  const unregister = registerDispatcher(pendingState);
  const releasePending = () => {
    pendingState.pending -= 1;
    if (pendingState.pending === 1 && completeCalled) {
      pendingState.pending -= 1;
    }
    if (pendingState.pending === 0) {
      unregister();
      notifyIdle();
    }
  };

  const reportObserverError = (err: unknown, info: ReplyDispatchRuntimeInfo) => {
    void invokeReplyDispatcherObserver(() => options.onError?.(err, info));
  };

  const normalizeForDispatch = (
    kind: ReplyDispatchKind,
    payload: ReplyPayload,
    notifySkip: boolean,
  ) =>
    normalizeReplyPayloadOutcome(payload, {
      preserveLeadingSourceBoundary:
        kind === "block" && getReplyPayloadMetadata(payload)?.streamedSourceBoundary === true,
      ...(getReplyPayloadMetadata(payload)?.replyDispatcherNormalizationOwner === dispatcher
        ? { prepared: true }
        : {
            responsePrefix: options.responsePrefix,
            responsePrefixContext:
              options.responsePrefixContextProvider?.() ?? options.responsePrefixContext,
            transformReplyPayload: options.transformReplyPayload,
            conversationContext: conversationContextsByDispatcher.get(dispatcher),
            onHeartbeatStrip: options.onHeartbeatStrip,
            onSkip: notifySkip
              ? (reason) =>
                  options.onSkip?.(payload, {
                    ...buildReplyDispatchRuntimeInfo(payload, kind),
                    reason,
                  })
              : undefined,
          }),
    });

  const notifyBeforeDeliverCancelled = async (
    payload: ReplyPayload,
    info: ReplyDispatchRuntimeInfo,
  ) => {
    const observer = options.onBeforeDeliverCancelled;
    if (!observer) {
      return;
    }
    try {
      await runReplyDispatchBeforeDeliverStage(
        {
          hook: async (current, currentInfo) => {
            await observer(current, currentInfo);
            return current;
          },
          timeoutMs: DEFAULT_BEFORE_DELIVER_TIMEOUT_MS,
        },
        payload,
        info,
      );
    } catch (err: unknown) {
      reportObserverError(err, info);
    }
  };

  const deliverOnce = async (
    input: ReplyDispatchOperation,
    info: ReplyDispatchRuntimeInfo,
  ): Promise<{
    settlement: Promise<ReplyDispatchDeliveryOutcome>;
    deferred?: boolean;
    pendingDelivery?: boolean;
    getFailure?: () => ReplyDispatchFailure | undefined;
    payload?: ReplyPayload;
  }> => {
    const payload = input.kind === "prepared" ? input.plan.payload : input.payload;
    let deliveryInput: ReplyDispatchOperation | null = input;
    let deliveryStarted = false;
    let deliveryInfo = info;
    let pendingDelivery = false;
    let failure: ReplyDispatchFailure | undefined;
    let deliveredInFull = false;
    let custodyWriteFailed = false;
    const metadata = getReplyPayloadMetadata(payload);
    const custody = metadata?.pendingFinalDeliveryCompletion;
    const settleCustody =
      custody &&
      ((
        state: Parameters<typeof settleReplyPendingFinalDelivery>[1],
        expectedStates: Parameters<typeof settleReplyPendingFinalDelivery>[2] = ["queued"],
      ) =>
        settleReplyPendingFinalDelivery(payload, state, expectedStates).catch((error: unknown) => {
          custodyWriteFailed = true;
          throw error;
        }));
    const settleFailure = async (error: unknown): Promise<ReplyDispatchDeliveryOutcome> => {
      const retryableNoSend = isRetryableDeliveryNotSentError(error);
      const queueHeld = isDeliveryRecoveryOwnedRetry(error);
      pendingDelivery ||=
        queueHeld ||
        (deliveryStarted &&
          !retryableNoSend &&
          resolveDeliveryNotSentRetryability(error) !== false);
      hasPendingDelivery ||= pendingDelivery;
      const rejectedBlock =
        info.kind === "block" && resolveDeliveryNotSentRetryability(error) === false;
      const outcome =
        deliveryStarted && !rejectedBlock
          ? resolveReplyDispatchErrorOutcome(error)
          : "failed-before-deliver";
      const partialDelivery = isChannelPartialDeliveryError(error);
      const fullyDelivered = deliveredInFull || (isRecord(error) && error.deliveredInFull === true);
      const settlementFailed = takeFailedReplySettlement(deliveryInfo);
      failure = {
        errorType:
          fullyDelivered || settlementFailed || custodyWriteFailed
            ? "REPLY_SETTLEMENT_FAILED"
            : partialDelivery
              ? "CHANNEL_PARTIAL_DELIVERY"
              : "CHANNEL_DELIVERY_FAILED",
        needsNotice:
          info.kind === "final" &&
          outcome === "failed-deliver" &&
          !options.handlesFinalDeliveryFailure &&
          !fullyDelivered &&
          (partialDelivery || !queueHeld),
      };
      if (retryableNoSend) {
        retryableNoSendError ??= toErrorObject(error, "reply delivery failed before dispatch");
      }
      if (
        settleCustody &&
        deliveryStarted &&
        !queueHeld &&
        options.pendingFinalDeliveryAdmission !== "deliver"
      ) {
        await settleCustody(
          outcome === "failed-deliver" ? "unknown" : "prepared",
          outcome === "failed-deliver" ? ["queued"] : ["queued", "unknown"],
        );
      }
      return outcome;
    };
    try {
      if (beforeDeliver) {
        const originalText = payload.text;
        let deliverPayload: ReplyPayload | null;
        try {
          deliverPayload = await beforeDeliver(payload, info);
        } catch (error) {
          await notifyBeforeDeliverCancelled(payload, info);
          throw error;
        }
        if (deliverPayload?.textMode === "delta" && deliverPayload.text !== originalText) {
          const { textMode: _textMode, ...snapshot } = deliverPayload;
          deliverPayload = snapshot;
        }
        deliveryInput = deliverPayload
          ? replaceDispatchPayload(input, copyReplyPayloadMetadata(payload, deliverPayload))
          : null;
        if (!deliveryInput && settleCustody) {
          await settleCustody("suppressed", ["prepared"]);
        }
      }
      if (deliveryInput && settleCustody && options.pendingFinalDeliveryAdmission !== "deliver") {
        const claim = await settleCustody("queued", ["prepared"]);
        if (claim?.state !== "queued") {
          deliveryInput = null;
        }
      }
      if (!deliveryInput) {
        await notifyBeforeDeliverCancelled(payload, info);
        return { settlement: Promise.resolve<ReplyDispatchDeliveryOutcome>("cancelled") };
      }
      deliveryStarted = true;
      const deliveredPayload =
        deliveryInput.kind === "prepared" ? deliveryInput.plan.payload : deliveryInput.payload;
      const continuation =
        info.kind === "final"
          ? getReplyPayloadMetadata(deliveredPayload)?.progressContinuation
          : undefined;
      if (continuation) {
        deliveryInfo = { ...info, adoptProgressDraft: continuation.adopt };
      }
      const result =
        deliveryInput.kind === "prepared" && options.deliverPrepared
          ? await options.deliverPrepared(deliveryInput.plan, deliveryInfo)
          : await options.deliver(deliveredPayload, deliveryInfo);
      const finalization =
        isRecord(result) && result.finalization instanceof Promise
          ? result.finalization
          : undefined;
      pendingFinalizations += finalization ? 1 : 0;
      return {
        payload: deliveredPayload,
        deferred: Boolean(finalization),
        get pendingDelivery() {
          return pendingDelivery;
        },
        getFailure: () => failure,
        settlement: (async (): Promise<ReplyDispatchDeliveryOutcome> => {
          try {
            const finalized = finalization ? await finalization : undefined;
            const settledResult =
              finalization && isRecord(result) && isRecord(finalized)
                ? { ...result, ...finalized, finalization: undefined }
                : result;
            const outcome = resolveReplyDispatchDeliveryOutcome(settledResult);
            pendingDelivery = isReplyDispatchDeliveryPending(settledResult);
            deliveredInFull = outcome === "delivered" && !pendingDelivery;
            hasPendingDelivery ||= pendingDelivery;
            await settleCustody?.(
              pendingDelivery || outcome === "failed-deliver"
                ? "unknown"
                : outcome === "channel-transform"
                  ? "suppressed"
                  : "delivered",
            );
            return outcome;
          } catch (error) {
            return await settleFailure(error);
          } finally {
            pendingFinalizations -= finalization ? 1 : 0;
          }
        })(),
      };
    } catch (error) {
      const outcome = await settleFailure(error);
      await invokeReplyDispatcherObserver(() => options.onError?.(error, info));
      return {
        payload:
          deliveryStarted && deliveryInput
            ? deliveryInput.kind === "prepared"
              ? deliveryInput.plan.payload
              : deliveryInput.payload
            : undefined,
        settlement: Promise.resolve(outcome),
        pendingDelivery,
        getFailure: () => failure,
      };
    }
  };

  const enqueue = (kind: ReplyDispatchKind, input: ReplyDispatchOperation) => {
    const payload = input.kind === "prepared" ? input.plan.payload : input.payload;
    const deliveryOutcomeTracker = deliveryOutcomeTrackers.get(payload);
    deliveryOutcomeTrackers.delete(payload);
    const fallback = undeliveredFallbacks.get(payload);
    undeliveredFallbacks.delete(payload);
    const normalizedPrimary = normalizeForDispatch(kind, payload, true);
    const normalizedFallback =
      fallback &&
      !(normalizedPrimary.kind === "suppress" && normalizedPrimary.reason === "channel_transform")
        ? normalizeForDispatch(kind, fallback, false)
        : undefined;
    const normalized =
      normalizedPrimary.kind === "deliver"
        ? normalizedPrimary.payload
        : normalizedFallback?.kind === "deliver"
          ? normalizedFallback.payload
          : null;
    const normalizedInput = normalized ? replaceDispatchPayload(input, normalized) : null;
    if (!normalizedInput) {
      return false;
    }
    let deliveryFallback =
      normalizedPrimary.kind === "deliver" && normalizedFallback?.kind === "deliver"
        ? replaceDispatchPayload(input, normalizedFallback.payload)
        : null;
    queuedCounts[kind] += 1;
    pendingState.pending += 1;
    if (deliveryOutcomeTracker) {
      deliveryOutcomeTracker.tracked = true;
    }

    const shouldDelay = kind === "block" && sentFirstBlock;
    if (kind === "block") {
      sentFirstBlock = true;
    }
    let deliveryOutcome: ReplyDispatchDeliveryOutcome = "failed-before-deliver";
    const dispatchInfo = buildReplyDispatchRuntimeInfo(
      normalizedInput.kind === "prepared" ? normalizedInput.plan.payload : normalizedInput.payload,
      kind,
    );
    const delivery = scheduleDelivery(async () => {
      if (shouldDelay) {
        const delayMs = getHumanDelay(options.humanDelay);
        if (delayMs > 0) {
          await sleep(delayMs);
        }
      }
      const attempt = await deliverOnce(normalizedInput, dispatchInfo);
      if (
        deliveryFallback &&
        !attempt.deferred &&
        shouldRetryReplyDispatch(await attempt.settlement) &&
        !attempt.pendingDelivery
      ) {
        const fallbackInput = deliveryFallback;
        deliveryFallback = null;
        return await deliverOnce(fallbackInput, dispatchInfo);
      }
      return attempt;
    });
    settlementChain = runInDispatcherContext(() =>
      settlementChain.then(async () => {
        let attempt: Awaited<typeof delivery> | undefined;
        try {
          attempt = await delivery;
          deliveryOutcome = await attempt.settlement;
          if (
            deliveryFallback &&
            !attempt.pendingDelivery &&
            shouldRetryReplyDispatch(deliveryOutcome)
          ) {
            const fallbackInput = deliveryFallback;
            attempt = await scheduleDelivery(() => deliverOnce(fallbackInput, dispatchInfo));
            deliveryOutcome = await attempt.settlement;
          }
          settledCounts[kind][REPLY_DISPATCH_OUTCOME_COUNTS[deliveryOutcome]] += 1;
        } catch (err: unknown) {
          settledCounts[kind].failedBeforeSend += 1;
          await invokeReplyDispatcherObserver(() => options.onError?.(err, dispatchInfo));
          deliveryOutcome = "failed-before-deliver";
        } finally {
          const failure = attempt?.getFailure?.();
          const count = REPLY_DISPATCH_OUTCOME_COUNTS[deliveryOutcome];
          if (count === "failedBeforeSend" || count === "failedAfterSend") {
            noteSettledReplyFailure(failure?.errorType ?? "CHANNEL_DELIVERY_FAILED");
          }
          if (deliveryOutcomeTracker) {
            deliveryOutcomeTracker.pending = attempt?.pendingDelivery === true;
            deliveryOutcomeTracker.failure = failure;
            deliveryOutcomeTracker.attemptedPayload = attempt?.payload;
            deliveryOutcomeTracker.deliveredPayload =
              deliveryOutcome === "delivered" ? attempt?.payload : undefined;
            deliveryOutcomeTracker.resolve(deliveryOutcome);
          }
          void invokeReplyDispatcherObserver(
            () => options.onDeliverySettled?.(dispatchInfo),
            (error) => reportObserverError(error, dispatchInfo),
          );
          releasePending();
        }
      }),
    );
    return true;
  };

  const markComplete = () => {
    if (completeCalled) {
      return;
    }
    completeCalled = true;
    if (pendingState.pending === 1) {
      releasePending();
    }
  };

  const dispatcher: ReturnType<typeof createReplyDispatcher> = {
    prepareReplyPayload: (kind, payload) => {
      const outcome = normalizeForDispatch(kind, payload, true);
      return outcome.kind === "deliver"
        ? {
            kind: "deliver",
            payload: setReplyPayloadMetadata(outcome.payload, {
              replyDispatcherNormalizationOwner: dispatcher,
            }),
          }
        : outcome;
    },
    sendToolResult: (payload) => enqueue("tool", { kind: "raw", payload }),
    sendBlockReply: (payload) => enqueue("block", { kind: "raw", payload }),
    sendFinalReply: (payload) => enqueue("final", { kind: "raw", payload }),
    sendPreparedReply: (kind, plan) => enqueue(kind, { kind: "prepared", plan }),
    appendBeforeDeliver: (hook, stageOptions) => {
      beforeDeliver = composeReplyDispatchBeforeDeliver(beforeDeliver, {
        hook,
        options: stageOptions,
      });
    },
    supportsSettledReceipt: true,
    waitForIdle: async () => {
      await waitForIdle();
      const receipt: ReplyDispatchReceipt = {
        counts: mapReplyDispatchCounts(settledCounts, (counts) => ({ ...counts })),
        anyVisibleDelivered: Object.values(settledCounts).some(
          (counts) => counts.delivered > 0 || counts.failedAfterSend > 0,
        ),
        ...(hasPendingDelivery ? { hasPendingDelivery: true } : {}),
      };
      if (
        options.propagateRetryableNoSendFailure === true &&
        !hasPendingDelivery &&
        !receipt.anyVisibleDelivered &&
        retryableNoSendError !== undefined
      ) {
        throw retryableNoSendError;
      }
      return receipt;
    },
    getQueuedCounts: () => ({ ...queuedCounts }),
    getCancelledCounts: () => mapReplyDispatchCounts(settledCounts, (counts) => counts.cancelled),
    getFailedCounts: () =>
      mapReplyDispatchCounts(
        settledCounts,
        (counts) => counts.failedBeforeSend + counts.failedAfterSend,
      ),
    markComplete,
    resolveFollowupAdmissionBarrierTimeoutPolicy:
      options.resolveFollowupAdmissionBarrierTimeoutPolicy
        ? () =>
            options.resolveFollowupAdmissionBarrierTimeoutPolicy?.({
              queuedCounts: { ...queuedCounts },
              humanDelayBudgetMs:
                Math.max(0, queuedCounts.block - 1) * getHumanDelayMax(options.humanDelay),
            })
        : undefined,
  };
  return dispatcher;
}

export async function waitForReplyDispatcherIdle(
  dispatcher: Pick<ReplyDispatcher, "waitForIdle">,
  abortSignal?: AbortSignal,
): Promise<ReplyDispatchReceipt | undefined> {
  if (!abortSignal) {
    return (await dispatcher.waitForIdle()) || undefined;
  }
  if (abortSignal.aborted) {
    return undefined;
  }
  const aborted = createDeferredCore<undefined>();
  const onAbort = () => aborted.resolve(undefined);
  abortSignal.addEventListener("abort", onAbort, { once: true });
  try {
    return (await Promise.race([dispatcher.waitForIdle(), aborted.promise])) || undefined;
  } finally {
    abortSignal.removeEventListener("abort", onAbort);
  }
}

export function createReplyDispatcherWithTyping(
  options: ReplyDispatcherWithTypingOptions,
): ReplyDispatcherWithTypingResult {
  const {
    typingCallbacks,
    onReplyStart,
    onIdle,
    onSettled,
    onFreshSettledDelivery: _onFreshSettledDelivery,
    onCleanup,
    ...dispatcherOptions
  } = options;
  const resolvedOnReplyStart = onReplyStart ?? typingCallbacks?.onReplyStart;
  const resolvedOnIdle = onIdle ?? typingCallbacks?.onIdle;
  const resolvedOnCleanup = onCleanup ?? typingCallbacks?.onCleanup;
  let typingController: TypingController | undefined;
  const dispatcher = createReplyDispatcher({
    ...dispatcherOptions,
    onIdle: async () => {
      typingController?.markDispatchIdle();
      const idle = resolvedOnIdle?.();
      if (idle) {
        await Promise.resolve(idle);
      }
      await onSettled?.();
    },
  });

  return {
    dispatcher,
    replyOptions: {
      onReplyStart: resolvedOnReplyStart,
      onTypingCleanup: resolvedOnCleanup,
      onTypingController: (typing) => {
        typingController = typing;
      },
    },
    markDispatchIdle: () => {
      typingController?.markDispatchIdle();
      resolvedOnIdle?.();
    },
    markRunComplete: () => {
      typingController?.markRunComplete();
    },
  };
}
