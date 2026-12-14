import { formatErrorMessage, toErrorObject } from "../../infra/errors.js";
import {
  GatewayDrainingError,
  getGatewayRestartDrainSignal,
  getGatewaySuspendAdmissionPhase,
  isGatewayRestartDraining,
  onGatewaySuspendAdmissionChange,
  onPendingGatewayTrialCommit,
  tryBeginGatewayIndependentRootWorkAdmission as tryBeginRootWork,
  waitForGatewayRestartFenceSettlement,
} from "../../process/gateway-work-admission.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { getLoadedChannelPluginForRead } from "../plugins/registry-loaded.js";
import {
  createChannelIngressDrainOwner,
  DEFAULT_INGRESS_START_LIMIT,
  type ChannelIngressDrain,
} from "./ingress-drain.js";
import {
  createChannelIngressAdmission,
  type ChannelIngressAdmissionContext,
} from "./ingress-monitor-admission.js";
import { createIngressMonitorOwner } from "./ingress-monitor-owner.js";
import { createAdmissionClaimLock, waitForPending } from "./ingress-monitor-tasks.js";
import type {
  ChannelIngressMonitorDeliveryResult,
  ChannelIngressMonitorFacts,
  ChannelIngressMonitorLifecycle,
  CreateChannelIngressMonitorOptions,
} from "./ingress-monitor-types.js";
import {
  DEFAULT_INGRESS_RETRY_DEAD_LETTER_MIN_AGE_MS,
  DEFAULT_INGRESS_RETRY_MAX_ATTEMPTS,
} from "./ingress-retry-policy.js";
import { ChannelIngressUnavailableError } from "./ingress-unavailable.js";

export type {
  ChannelIngressMonitorDeliveryResult,
  ChannelIngressMonitorDrainOptions,
  ChannelIngressMonitorFacts,
  ChannelIngressMonitorLifecycle,
  ChannelIngressMonitorPayloadCodec,
  CreateChannelIngressMonitorOptions,
} from "./ingress-monitor-types.js";

export { CHANNEL_INGRESS_RETENTION_DEFAULTS } from "./ingress-monitor-owner.js";

function canClaimDuringTrial(
  event: { channelId: string; laneKey?: string; metadata?: unknown },
  laneKey: string,
) {
  if (event.metadata !== undefined || event.laneKey !== laneKey) {
    return false;
  }
  try {
    return (
      getLoadedChannelPluginForRead(event.channelId)?.messaging?.inferTargetChatType?.({
        to: laneKey,
      }) === "direct"
    );
  } catch {
    return false;
  }
}

export function createChannelIngressMonitor<TRaw, TBody, TStoredPayload, TMetadata = unknown>(
  params: CreateChannelIngressMonitorOptions<TRaw, TBody, TStoredPayload, TMetadata>,
) {
  const monitorOwner = createIngressMonitorOwner(params);
  const { options, now, getQueue, getCustodyQueue, isPluginQuiesced, reportError } = monitorOwner;
  const waitForDeliveryIdleBeforeRepump = options.waitForDeliveryIdleBeforeRepump ?? false;
  const shutdown = new AbortController();
  const drainAbortSignal = params.abortSignal
    ? AbortSignal.any([shutdown.signal, params.abortSignal])
    : shutdown.signal;
  const activeDeliveries = new Set<Promise<unknown>>();
  const directDeliveries = new Set<Promise<void>>();
  const activeInspections = new Set<Promise<unknown>>();
  const startLimit = options.drain?.startLimit ?? DEFAULT_INGRESS_START_LIMIT;
  const deferredStartCapacityLimit =
    options.drain?.deferredLaneOccupancy === "release" ? startLimit : 0;
  let deferredStartCapacity = 0;
  const deferredClaims = new Set<Promise<void>>();
  type Drain = ReturnType<typeof createChannelIngressDrainOwner<TStoredPayload, TMetadata>>;
  let drain: Drain | undefined;
  let running = false;
  let stopped = false;
  let requested = false;
  let pumping: Promise<void> | undefined;
  let drainIdleWake: Promise<void> | undefined;
  let drainIdleWakeRequested = false;
  let restartFenceWake: Promise<void> | undefined;
  let releaseRestartFenceWake = () => {};
  let suspensionDrainPending = false;
  let unsubscribeTrial: (() => void) | undefined;
  let unsubscribeSuspension: (() => void) | undefined;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let admissionTail: Promise<void> = Promise.resolve();
  const withAdmissionClaimLock = createAdmissionClaimLock();
  let stopTask: Promise<void> | undefined;
  let lastReportedActive = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let recoveryRequested = true;

  const clearTrialSubscription = () => {
    unsubscribeTrial?.();
    unsubscribeTrial = undefined;
  };

  const clearSuspensionSubscription = (): void => {
    clearTrialSubscription();
    suspensionDrainPending = false;
    unsubscribeSuspension?.();
    unsubscribeSuspension = undefined;
  };

  const publishActivity = (): void => {
    const active =
      activeInspections.size + activeDeliveries.size + directDeliveries.size > 0 ||
      (running && (requested || pumping !== undefined));
    if (active === lastReportedActive) {
      return;
    }
    lastReportedActive = active;
    try {
      monitorOwner.maintenance.onActivityChange?.(active);
    } catch (error) {
      reportError(error);
    }
  };

  const createStoppedError = () =>
    monitorOwner.maintenance.stoppedError?.() ?? new Error("Channel ingress monitor is stopped.");

  const ensureQueueAvailable = (): void => {
    try {
      getQueue();
    } catch (error) {
      throw new ChannelIngressUnavailableError(
        `Channel ingress queue is unavailable: ${formatErrorMessage(error)}`,
        { cause: error },
      );
    }
  };

  const isAborted = () => drainAbortSignal.aborted;

  const inspect = options.inspectAsync ?? options.inspect;
  const waitForActiveDeliveries = () => waitForPending(() => activeDeliveries);
  const waitForPumpIdle = () => waitForPending(() => (pumping ? [pumping] : []), true);
  const waitForDeferredClaims = () => waitForPending(() => deferredClaims);

  const getDrain = (): Drain => {
    drain ??= createChannelIngressDrainOwner<TStoredPayload, TMetadata>(
      {
        ...options.drain,
        queue: getCustodyQueue(),
        abortSignal: drainAbortSignal,
        now,
        onClaimSettled: requestDrain,
        onRetryAt: (retryAt) => {
          clearTimeout(retryTimer);
          retryTimer = undefined;
          if (retryAt !== undefined && running && !isAborted()) {
            retryTimer = setTimeout(
              requestDrain,
              Math.min(2_147_483_647, Math.max(0, retryAt - now())),
            );
            retryTimer.unref?.();
          }
        },
        retryPolicy: options.drain?.retryPolicy ?? {
          maxAttempts: DEFAULT_INGRESS_RETRY_MAX_ATTEMPTS,
          deadLetterMinAgeMs: DEFAULT_INGRESS_RETRY_DEAD_LETTER_MIN_AGE_MS,
        },
        onLog: (message) => monitorOwner.maintenance.onLog?.(message),
        formatError: (error) =>
          monitorOwner.maintenance.formatError?.(error) ?? formatErrorMessage(error),
        resolveNonRetryableFailure: (error) =>
          monitorOwner.maintenance.resolveNonRetryableFailure?.(error) ?? null,
        dispatchClaimedEvent: async (claim, lifecycle, admittedLaneKey) => {
          const inspection = (async () => {
            if (shouldStopDispatch() || lifecycle.abortSignal.aborted) {
              await lifecycle.onCancelled?.();
              return undefined;
            }
            let decoded: { version: unknown; body: TBody };
            if (options.payload.storage === "raw-event") {
              const stored = claim.payload as { version?: unknown; rawEvent?: unknown };
              if (!stored || typeof stored.rawEvent !== "string") {
                throw options.payload.createClaimError("invalid-version", claim);
              }
              decoded = { version: stored.version, body: stored.rawEvent as TBody };
            } else {
              decoded = options.payload.decode(claim.payload, { claim });
            }
            if (decoded.version !== options.payload.version) {
              throw options.payload.createClaimError("invalid-version", claim);
            }
            const raw = options.payload.deserialize(decoded.body, { claim });
            if (admittedLaneKey === undefined) {
              const claimedLaneKey = claim.laneKey ?? options.drain?.deriveLaneKey?.(claim);
              const facts = await inspect(raw, {
                phase: "claim",
                claimedId: claim.id,
                claimedLaneKey,
              });
              if (shouldStopDispatch() || lifecycle.abortSignal.aborted) {
                await lifecycle.onCancelled?.();
                return undefined;
              }
              if (!facts || facts.eventId !== claim.id || facts.laneKey !== claimedLaneKey) {
                throw options.payload.createClaimError("identity-mismatch", claim);
              }
            }
            return { raw };
          })();
          activeInspections.add(inspection);
          publishActivity();
          let prepared: Awaited<typeof inspection>;
          try {
            prepared = await inspection;
          } finally {
            activeInspections.delete(inspection);
            if (!prepared) {
              publishActivity();
            }
          }
          if (!prepared) {
            return { kind: "deferred" };
          }
          const { raw } = prepared;

          let handedOff = false;
          let deferredHandoff = false;
          let releasedStartCapacity = false;
          let deliverySettled = false;
          const releaseStartCapacity = () => {
            if (
              releasedStartCapacity ||
              deliverySettled ||
              deferredStartCapacity >= deferredStartCapacityLimit
            ) {
              return;
            }
            releasedStartCapacity = true;
            deferredStartCapacity += 1;
            requestDrain();
          };
          const deferredClaim = options.deferredClaims ? createDeferredCore() : undefined;
          let deferredClaimSettled = false;
          const settleDeferredClaim = () => {
            if (!deferredClaim || deferredClaimSettled) {
              return;
            }
            deferredClaimSettled = true;
            lifecycle.abortSignal.removeEventListener("abort", settleDeferredClaim);
            deferredClaims.delete(deferredClaim.promise);
            deferredClaim.resolve();
          };
          if (options.deferredClaims === "settle-on-abort") {
            lifecycle.abortSignal.addEventListener("abort", settleDeferredClaim, { once: true });
            if (lifecycle.abortSignal.aborted) {
              settleDeferredClaim();
            }
          }
          const trackDeferredClaim = () => {
            if (deferredClaim && !deferredClaimSettled) {
              deferredClaims.add(deferredClaim.promise);
            }
          };
          const settleLifecycle = async (settle: () => void | Promise<void>, deferred = true) => {
            handedOff = true;
            if (deferred) {
              deferredHandoff = true;
            }
            trackDeferredClaim();
            try {
              await settle();
            } finally {
              settleDeferredClaim();
            }
          };
          const wrappedLifecycle: ChannelIngressMonitorLifecycle = {
            ...lifecycle,
            admission: "exclusive",
            onAdopted: () => settleLifecycle(() => lifecycle.onAdopted(), false),
            onDeferred: () => {
              handedOff = true;
              deferredHandoff = true;
              trackDeferredClaim();
              lifecycle.onDeferred();
              releaseStartCapacity();
            },
            onAdoptionFinalizing: () => {
              handedOff = true;
              deferredHandoff = true;
              trackDeferredClaim();
              lifecycle.onAdoptionFinalizing();
            },
            onFailed: (error) => settleLifecycle(() => lifecycle.onFailed?.(error)),
            onCancelled: () => settleLifecycle(() => lifecycle.onCancelled?.()),
            onAbandoned: () => settleLifecycle(() => lifecycle.onAbandoned()),
            onDropped: (reason) => settleLifecycle(() => lifecycle.onDropped?.(reason)),
          };

          const delivery = Promise.resolve()
            .then(() => {
              if (shouldStopDispatch() || lifecycle.abortSignal.aborted) {
                return wrappedLifecycle.onCancelled?.();
              }
              return options.deliver(raw, wrappedLifecycle, claim);
            })
            .finally(() => {
              deliverySettled = true;
              activeDeliveries.delete(delivery);
              if (releasedStartCapacity) {
                releasedStartCapacity = false;
                deferredStartCapacity -= 1;
              } else if (handedOff) {
                requestDrain();
              }
              publishActivity();
            });
          activeDeliveries.add(delivery);
          publishActivity();
          let result: ChannelIngressMonitorDeliveryResult | void;
          try {
            result = await delivery;
          } catch (error) {
            if (deferredHandoff && deferredClaim && !deferredClaimSettled) {
              await wrappedLifecycle.onFailed?.(error);
              return { kind: "deferred" };
            }
            if (isAborted() || lifecycle.abortSignal.aborted) {
              return { kind: "failed-retryable", error };
            }
            throw error;
          }
          if (result?.kind === "transferred" || result?.kind === "pending") {
            settleDeferredClaim();
            return result;
          }
          if (result?.kind === "failed-retryable") {
            if (deferredHandoff && deferredClaim && !deferredClaimSettled) {
              await wrappedLifecycle.onFailed?.(result.error);
              return { kind: "deferred" };
            }
            return result;
          }
          if (result?.kind === "completed" && !deferredHandoff) {
            return result;
          }
          if (result?.kind === "deferred" && !deferredHandoff) {
            wrappedLifecycle.onDeferred();
          }
          if (deferredHandoff) {
            return { kind: "deferred" };
          }
          if (isAborted() || lifecycle.abortSignal.aborted) {
            return { kind: "failed-retryable", error: createStoppedError() };
          }
          if (!handedOff) {
            await wrappedLifecycle.onAdopted();
          }
          return { kind: "completed" };
        },
      },
      true,
    );
    return drain;
  };

  const scheduleDrainIdleWake = (activeDrain: ChannelIngressDrain): void => {
    if (drainIdleWake) {
      drainIdleWakeRequested = true;
      return;
    }
    drainIdleWakeRequested = false;
    const wake = activeDrain.waitForIdle();
    drainIdleWake = wake;
    void wake.then(
      () => {
        if (drainIdleWake !== wake) {
          return;
        }
        const shouldRearm = drainIdleWakeRequested && running && !isAborted();
        drainIdleWake = undefined;
        drainIdleWakeRequested = false;
        if (shouldRearm) {
          scheduleDrainIdleWake(activeDrain);
        }
        requestDrain();
      },
      (error: unknown) => {
        if (drainIdleWake === wake) {
          drainIdleWake = undefined;
          drainIdleWakeRequested = false;
        }
        reportError(error);
      },
    );
  };

  const runPump = async (): Promise<void> => {
    try {
      for (;;) {
        requested = false;
        await monitorOwner.pruneIfDue("pump");
        if (shouldStopDispatch()) {
          break;
        }
        const activeDrain = getDrain();
        const { started } = await withAdmissionClaimLock(() => {
          const recoverStaleClaims = recoveryRequested;
          recoveryRequested = false;
          return activeDrain.drainOnce({
            recoverStaleClaims,
            canClaim: unsubscribeTrial ? canClaimDuringTrial : undefined,
            shouldStop: () =>
              shouldStopDispatch() ||
              activeDeliveries.size + activeInspections.size - deferredStartCapacity >= startLimit,
          });
        });
        if (isGatewayRestartDraining() || getGatewayRestartDrainSignal().aborted) {
          requestDrain();
          break;
        }
        if (waitForDeliveryIdleBeforeRepump) {
          await waitForActiveDeliveries();
          await activeDrain.waitForIdle();
        } else if (started > 0) {
          scheduleDrainIdleWake(activeDrain);
        }
        if (
          !running ||
          isAborted() ||
          (!requested && (!waitForDeliveryIdleBeforeRepump || started === 0))
        ) {
          break;
        }
      }
    } catch (error) {
      reportError(error);
    } finally {
      pumping = undefined;
      if (!running || isAborted()) {
        requested = false;
      } else if (requested) {
        requestDrain();
      }
      publishActivity();
    }
  };

  const scheduleRestartFenceWake = (): void => {
    if (restartFenceWake) {
      return;
    }
    const localWake = createDeferredCore();
    releaseRestartFenceWake = localWake.resolve;
    restartFenceWake = Promise.race([
      waitForGatewayRestartFenceSettlement(),
      localWake.promise,
    ]).then(() => {
      restartFenceWake = undefined;
      releaseRestartFenceWake = () => {};
      requestDrain();
    });
  };
  drainAbortSignal.addEventListener(
    "abort",
    () => {
      releaseRestartFenceWake();
      clearSuspensionSubscription();
    },
    { once: true },
  );

  const requestDrain = (): void => {
    if (!running || isAborted() || isPluginQuiesced() || getGatewayRestartDrainSignal().aborted) {
      requested = false;
      releaseRestartFenceWake();
      publishActivity();
      return;
    }
    if (isGatewayRestartDraining()) {
      requested = true;
      scheduleRestartFenceWake();
      publishActivity();
      return;
    }
    if (getGatewaySuspendAdmissionPhase() !== "accepting") {
      suspensionDrainPending = true;
      requested = false;
      publishActivity();
      return;
    }
    suspensionDrainPending = false;
    requested = true;
    if (pumping) {
      publishActivity();
      return;
    }
    try {
      const pump = () => (options.runPumpTask ? options.runPumpTask(runPump) : runPump());
      pumping = monitorOwner.runPump(pump);
    } catch (error) {
      requested = false;
      pumping = Promise.reject(toErrorObject(error, "Channel ingress pump failed"));
    }
    const pending = pumping;
    void pending.catch((error: unknown) => {
      if (pumping === pending) {
        pumping = undefined;
        requested = false;
      }
      reportError(error);
      publishActivity();
    });
    publishActivity();
  };

  const clearTimers = () => {
    clearInterval(pollTimer);
    pollTimer = undefined;
    clearTimeout(retryTimer);
    retryTimer = undefined;
  };

  const pause = async (): Promise<void> => {
    running = false;
    clearTrialSubscription();
    requested = false;
    releaseRestartFenceWake();
    clearTimers();
    publishActivity();
    await waitForPumpIdle();
  };

  const assertAdmissionOpen = (kind: "durable" | "direct"): void => {
    if (
      (kind === "direct" && isPluginQuiesced()) ||
      ((stopped || params.abortSignal?.aborted) &&
        (kind === "direct" || options.admissionMode !== "durable-after-stop")) ||
      (options.admissionMode === "while-running" && !running)
    ) {
      throw createStoppedError();
    }
  };

  const shouldStopDispatch = () =>
    !running ||
    isPluginQuiesced() ||
    isAborted() ||
    isGatewayRestartDraining() ||
    getGatewayRestartDrainSignal().aborted ||
    getGatewaySuspendAdmissionPhase() !== "accepting";
  const admitRawBatch = createChannelIngressAdmission<TRaw, TBody, TStoredPayload, TMetadata>({
    payload: options.payload,
    prepareAdmission: options.prepareAdmission,
    signal: drainAbortSignal,
    reuseAdmissionFactsForFreshClaims: options.reuseAdmissionFactsForFreshClaims,
    appendRetryDelaysMs: options.appendRetryDelaysMs,
    onDurableAdmission: options.onDurableAdmission,
    onAdmissionFailure: options.onAdmissionFailure,
    inspect: (raw) => inspect(raw, { phase: "admission" }),
    getQueue,
    pruneBeforeAdmission: () => monitorOwner.pruneIfDue("admission").catch(reportError),
    getIdleDrain: () =>
      !unsubscribeTrial &&
      !options.runPumpTask &&
      (!options.drain?.reconcileStoredLaneKey || options.reuseAdmissionFactsForFreshClaims) &&
      !waitForDeliveryIdleBeforeRepump &&
      !shouldStopDispatch() &&
      startLimit > 0 &&
      activeDeliveries.size === 0 &&
      activeInspections.size === 0 &&
      !pumping &&
      !requested &&
      !drainIdleWake
        ? getDrain()
        : undefined,
    recoverUntrackedClaim: (idleDrain) => {
      idleDrain.dispose();
      drain = undefined;
      recoveryRequested = true;
      requestDrain();
    },
    scheduleDrainIdleWake,
  });

  const scheduleAdmission = async <T>(
    work: (admitOptions: ChannelIngressAdmissionContext) => Promise<T>,
    admitOptions?: { receivedAt?: number },
  ): Promise<T> => {
    assertAdmissionOpen("durable");
    const receivedAt = admitOptions?.receivedAt ?? now();
    let needsDrain = false;
    const admission = admissionTail.then(() =>
      withAdmissionClaimLock(() =>
        work({
          receivedAt,
          onDurablyAdmitted: (alreadyClaimed) => {
            needsDrain ||= !alreadyClaimed;
          },
        }),
      ),
    );
    admissionTail = admission.then(
      () => undefined,
      () => undefined,
    );
    try {
      return await admission;
    } finally {
      if (needsDrain) {
        requestDrain();
      }
    }
  };

  const stop = () => {
    stopTask ??= (async () => {
      stopped = true;
      params.abortSignal?.removeEventListener("abort", stopOnAbort);
      running = false;
      requested = false;
      clearSuspensionSubscription();
      releaseRestartFenceWake();
      clearTimers();
      publishActivity();
      await admissionTail;
      shutdown.abort(createStoppedError());
      await waitForPumpIdle().catch(reportError);
      await waitForPending(() => activeInspections);
      if (options.waitForDeliveryIdleOnStop !== false) {
        await waitForActiveDeliveries();
        await drain?.waitForIdle();
      }
      if (options.deferredClaims && options.deferredClaims !== "manual") {
        await waitForDeferredClaims();
      }
      await waitForPending(() => directDeliveries);
      await drain?.dispose({ waitForSettlements: true }).catch(reportError);
      monitorOwner.release();
    })();
    return stopTask;
  };
  const stopOnAbort = () => {
    void stop().catch(reportError);
  };

  return {
    dispatchDirect: async (dispatch: () => Promise<void>): Promise<void> => {
      assertAdmissionOpen("direct");
      const root = tryBeginRootWork("channel:ingress", { detachedWork: true });
      if (!root) {
        throw new GatewayDrainingError();
      }
      const delivery = root.run(() => Promise.resolve().then(dispatch));
      directDeliveries.add(delivery);
      publishActivity();
      try {
        await delivery;
      } finally {
        directDeliveries.delete(delivery);
        root.release();
        publishActivity();
      }
    },
    admit: (
      raw: TRaw,
      admitOptions?: { receivedAt?: number; facts?: ChannelIngressMonitorFacts },
    ) =>
      scheduleAdmission(async (sharedOptions) => {
        const [result] = await admitRawBatch([raw], {
          ...sharedOptions,
          ...(admitOptions?.facts ? { facts: admitOptions.facts } : {}),
        });
        return result!;
      }, admitOptions),
    admitBatch: (rawEvents: readonly TRaw[], admitOptions?: { receivedAt?: number }) =>
      scheduleAdmission((sharedOptions) => admitRawBatch(rawEvents, sharedOptions), admitOptions),
    start: () => {
      if (running || stopped || isAborted()) {
        return;
      }
      ensureQueueAvailable();
      if (getQueue().updateMetadata) {
        unsubscribeTrial = onPendingGatewayTrialCommit(() => {
          unsubscribeTrial = undefined;
          requestDrain();
        });
      }
      monitorOwner.start(requestDrain);
      params.abortSignal?.addEventListener("abort", stopOnAbort, { once: true });
      running = true;
      unsubscribeSuspension ??= onGatewaySuspendAdmissionChange((phase) => {
        if (!running) {
          return;
        }
        if (phase !== "accepting") {
          if (requested || pumping) {
            suspensionDrainPending = true;
            requested = false;
            publishActivity();
          }
          return;
        }
        if (suspensionDrainPending) {
          requestDrain();
        }
      });
      recoveryRequested = true;
      pollTimer = setInterval(
        () => {
          recoveryRequested = true;
          requestDrain();
        },
        Math.max(5 * 60_000, options.pollIntervalMs),
      );
      pollTimer.unref?.();
      requestDrain();
    },
    ensureQueueAvailable,
    requestDrain,
    pause,
    stop,
    waitForIdle: async () => {
      for (;;) {
        await Promise.all([
          admissionTail,
          waitForPumpIdle(),
          waitForPending(() => directDeliveries),
        ]);
        await waitForPending(() => activeInspections);
        await waitForActiveDeliveries();
        await drain?.waitForIdle();
        await drainIdleWake;
        await restartFenceWake;
        if (
          !drainIdleWake &&
          !pumping &&
          activeInspections.size === 0 &&
          activeDeliveries.size === 0 &&
          directDeliveries.size === 0 &&
          !requested
        ) {
          return;
        }
      }
    },
    waitForDeferredClaims,
    waitForPumpIdle,
    isRunning: () => running,
    isStopped: () => stopped,
  };
}
