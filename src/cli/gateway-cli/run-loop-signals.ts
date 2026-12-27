import { AsyncLocalStorage } from "node:async_hooks";
import { performance } from "node:perf_hooks";
import { raceWithTimeout } from "../../../packages/retry/src/index.js";
import { formatErrorMessage } from "../../infra/errors.js";
import {
  consumeGatewaySuspendHandoff,
  type GatewaySuspendHandoffOwner,
} from "../../infra/gateway-suspend-coordinator.js";
import { resolveGatewayRestartDeferralTimeoutMs } from "../../infra/restart-budget.js";
import type { GatewayRestartIntent } from "../../infra/restart-intent.js";
import type { SubsystemLogger } from "../../logging/subsystem.js";
import {
  beginGatewayRestartSignalAdmission,
  getGatewayRestartDrainSignal,
  getGatewaySuspendAdmissionPhase,
  isGatewayWorkAdmissionClosed,
  onGatewaySuspendAdmissionChange,
  waitForGatewayWorkAdmissionChange,
} from "../../process/gateway-work-admission.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { sleep } from "../../utils/sleep.js";
import type { createGatewayHostLifecycle } from "./host-lifecycle.js";
import { createGatewaySignalObserver } from "./run-loop-exit.js";
import type {
  GatewayRunSignalAction,
  GatewayRunSignalContext,
  GatewayRunSignalRequest,
} from "./run-loop-request.js";
import type { GatewayUpdateSuccessor } from "./update-successor.js";

/** Owns signal capture, ordered consumption and settlement for one run loop. */
export function createGatewayRunSignals(params: {
  lifecycle: Pick<
    typeof import("./lifecycle.runtime.js"),
    | "prepareGatewayRestartIntentConsumption"
    | "consumeGatewayRestartAuthorization"
    | "consumeGatewayRestartIntent"
    | "peekGatewayRestartReason"
    | "markGatewayRestartHandled"
    | "rollbackGatewayRestartSignalAdmission"
    | "isGatewayRestartExternallyAllowed"
    | "abortPendingChannelReloads"
    | "scheduleGatewayRestart"
  >;
  logger: Pick<SubsystemLogger, "debug" | "info" | "warn" | "error">;
  timeoutMs: number;
  getIteration: () => object;
  isTerminal: () => boolean;
  isForcedExitStarted: () => boolean;
  isForegroundUpdateClosed: () => boolean;
  getRequest: () => GatewayRunSignalRequest | null;
  isRuntimeResetPending: () => boolean;
  isShuttingDown: () => boolean;
  getExternalRestartOwner: () => GatewaySuspendHandoffOwner | undefined;
  getTerminalHostedStop: () => ReturnType<typeof createGatewayHostLifecycle> | undefined;
  updateSuccessor: Pick<GatewayUpdateSuccessor, "stop" | "stopRequested">;
  canReplaceProcess: boolean;
  beforeRestart?: () => Promise<void>;
  request: (
    action: GatewayRunSignalAction,
    signal: GatewayRunSignalRequest["signal"],
    restartReason?: string,
    restartIntent?: GatewayRestartIntent,
    hostedStop?: ReturnType<typeof createGatewayHostLifecycle>,
    context?: GatewayRunSignalContext,
  ) => void;
}) {
  const { lifecycle: eagerLifecycleRuntime, logger: gatewayLog, request, updateSuccessor } = params;
  const observeSignal = createGatewaySignalObserver(gatewayLog);
  let intentSettlement: Promise<void> | undefined;
  let nativeRecovery: Promise<void> | undefined;
  let signalSettlement: Promise<void> | undefined;
  // Decisions serialize; an expired disk read belongs only to cleanup. Permit
  // one retry past a stalled read without accumulating unbounded native work.
  const validationReads = new Set<Promise<void>>();
  // Drain retires decisions, not their notice cleanup. Only the underlying
  // config reads may outlive the retained generation's bounded signal joins.
  let preflightRetained = false;
  const pending = () =>
    signalSettlement ?? (preflightRetained ? undefined : validationReads.values().next().value);
  let signalAdmission: ReturnType<typeof beginGatewayRestartSignalAdmission> = null;
  let signalStoreOpen = true;
  let signalStoreOpening: Promise<void> | undefined;
  let reopenSignalStore: (() => void) | undefined;
  let signalsActive = true;
  let sigtermIteration: object | undefined;
  let duplicateSigtermLogged = false;
  const sealSignalStore = () => {
    signalStoreOpen = false;
    signalStoreOpening ??= new Promise<void>((resolve) => {
      reopenSignalStore = resolve;
    });
  };
  const openSignalStore = () => {
    signalStoreOpen = true;
    reopenSignalStore?.();
    reopenSignalStore = undefined;
    signalStoreOpening = undefined;
  };
  const drainRestartSignals = async (sealStore = false) => {
    for (;;) {
      const work = pending();
      if (!work) {
        break;
      }
      await work;
    }
    if (sealStore && !preflightRetained) {
      // Captured signals wait for close to settle before reacquiring this file.
      sealSignalStore();
    }
  };
  const enqueueSignal = (
    readIntent: boolean,
    handle: (intent: GatewayRestartIntent | null, acceptedAtMs: number) => void | Promise<void>,
    failed: (error: unknown, acceptedAtMs: number) => void | Promise<void>,
    afterDecision?: () => Promise<void> | undefined,
  ) => {
    const iteration = params.getIteration();
    const acceptedAtMs = performance.now();
    const controller = new AbortController();
    let waitingFor = "earlier signal settlement";
    signalAdmission = beginGatewayRestartSignalAdmission() ?? signalAdmission;
    const isCurrent = () =>
      signalsActive &&
      !params.isTerminal() &&
      !params.isForcedExitStarted() &&
      params.getIteration() === iteration;
    const assertCurrent = () => {
      controller.signal.throwIfAborted();
      if (!isCurrent()) {
        throw new Error("Gateway signal belongs to a retired lifecycle iteration");
      }
    };
    let consumeIntent: (() => Promise<GatewayRestartIntent | null>) | undefined;
    let preparationFailure: { error: unknown } | undefined;
    try {
      consumeIntent = readIntent
        ? eagerLifecycleRuntime.prepareGatewayRestartIntentConsumption(
            undefined,
            undefined,
            assertCurrent,
            controller.signal,
          )
        : undefined;
    } catch (error) {
      preparationFailure = { error };
    }
    const processSignal = async () => {
      if (!isCurrent() || controller.signal.aborted) {
        return undefined;
      }
      if (preparationFailure) {
        throw preparationFailure.error;
      }
      waitingFor = "restart-intent store to reopen";
      for (;;) {
        if (!consumeIntent || signalStoreOpen) {
          break;
        }
        await signalStoreOpening;
        assertCurrent();
      }
      waitingFor = "restart-intent consumption";
      const restartIntent = consumeIntent ? await consumeIntent() : null;
      assertCurrent();
      // Invoke synchronous stop handlers before yielding, but do not spend the
      // intent-read deadline on an asynchronous restart preflight.
      return { handled: handle(restartIntent, acceptedAtMs) };
    };
    // Intent metadata must not spend the shutdown budget or prevent resume markers.
    // Native writes still settle with their owner; abort refuses any late consumption.
    const timeoutMs = Math.min(1_000, params.timeoutMs);
    const previousSettlement = signalSettlement;
    // Only the storage read waits on the prior intent. Shutdown must still be
    // able to consume its own durable request while config preflight is slow.
    const previousIntent = intentSettlement;
    const reading = raceWithTimeout(
      () => (previousIntent ? previousIntent.then(processSignal) : processSignal()),
      Math.max(0, timeoutMs - (performance.now() - acceptedAtMs)),
      () => {
        const error = new Error(
          `restart signal settlement exceeded ${timeoutMs}ms waiting for ${waitingFor}`,
        );
        controller.abort(error);
        throw error;
      },
      { ref: false },
    );
    const finishIntent = () => {
      if (intentSettlement === intent) {
        intentSettlement = undefined;
        // Only the ordered intent decision needs the reversible fence. A stop
        // or handoff has already committed drain; ordinary disk IO must not
        // block service work or native recovery waiting behind the emitter.
        signalAdmission?.rollback();
        signalAdmission = null;
      }
    };
    // A failed SIGTERM read still commits a stop before recovery can proceed.
    const handled = reading.then(
      (result) => result?.handled,
      (error: unknown) => (isCurrent() ? failed(error, acceptedAtMs) : undefined),
    );
    const intent = reading.then(finishIntent, finishIntent);
    intentSettlement = intent;
    // Notice cleanup belongs to signal settlement, not the intent-read deadline.
    const settleDecision = async () => {
      try {
        await handled;
      } finally {
        await afterDecision?.();
      }
    };
    const decision = afterDecision ? settleDecision() : handled;
    const settled = previousSettlement
      ? Promise.all([previousSettlement, decision]).then(() => {})
      : decision;
    signalSettlement = settled;
    void settled.then(() => {
      if (signalSettlement === settled) {
        signalSettlement = undefined;
      }
    });
  };
  // In-process emitters can retire their async scope during shutdown. The loop
  // owns signal consumption and restart, including the next state-lock acquisition.
  const onSigterm = AsyncLocalStorage.bind(() => {
    if (!signalsActive || params.isTerminal()) {
      return;
    }
    const terminalHostedStop = params.getTerminalHostedStop();
    if (terminalHostedStop) {
      // Kernel cleanup is already joined. A native stop signal belongs to this
      // terminal continuation, not to restart-intent storage in the closed kernel.
      terminalHostedStop.notifyStopSignal();
      return;
    }
    if (params.isForegroundUpdateClosed()) {
      updateSuccessor.stop("SIGTERM");
      return;
    }
    const iteration = params.getIteration();
    if (params.isShuttingDown() && sigtermIteration === iteration) {
      if (!duplicateSigtermLogged) {
        duplicateSigtermLogged = true;
        gatewayLog.info("duplicate SIGTERM ignored");
      }
      return;
    }
    sigtermIteration = iteration;
    duplicateSigtermLogged = false;
    if (params.isForcedExitStarted()) {
      request("stop", "SIGTERM");
      return;
    }
    if (params.isShuttingDown() && !params.getRequest()?.foregroundUpdate) {
      // Only a foreground updater's first SIGTERM can carry another restart intent.
      // Ordinary shutdown owns the sealed store; in-place restart stops directly.
      request("stop", "SIGTERM");
      return;
    }
    observeSignal("SIGTERM");
    let suspendHandoff: ReturnType<typeof consumeGatewaySuspendHandoff> | undefined;
    try {
      suspendHandoff = consumeGatewaySuspendHandoff(params.getExternalRestartOwner());
    } catch (error) {
      suspendHandoff = { ok: false, error: formatErrorMessage(error) };
    }
    enqueueSignal(
      true,
      (restartIntent, acceptedAtMs) => {
        // SIGTERM hands replacement to the caller (e.g. systemctl restart).
        request(
          restartIntent ? "external-restart" : "stop",
          "SIGTERM",
          restartIntent?.reason,
          restartIntent ?? undefined,
          undefined,
          { acceptedAtMs, suspendHandoff },
        );
      },
      (err, acceptedAtMs) => {
        gatewayLog.error(`failed to handle SIGTERM: ${String(err)}`);
        request("stop", "SIGTERM", undefined, undefined, undefined, {
          acceptedAtMs,
          suspendHandoff,
        });
      },
    );
  });
  const onSigint = AsyncLocalStorage.bind(() => {
    if (!signalsActive || params.isTerminal()) {
      return;
    }
    observeSignal("SIGINT");
    if (params.isForcedExitStarted()) {
      request("stop", "SIGINT");
      return;
    }
    enqueueSignal(
      false,
      (_intent, acceptedAtMs) =>
        request("stop", "SIGINT", undefined, undefined, undefined, { acceptedAtMs }),
      (error, acceptedAtMs) => {
        gatewayLog.error(`failed to handle SIGINT: ${formatErrorMessage(error)}`);
        request("stop", "SIGINT", undefined, undefined, undefined, { acceptedAtMs });
      },
    );
  });
  const restartSignalFailed = (err: unknown, releaseToken = true) => {
    gatewayLog.error(`SIGUSR2 handler failed: ${formatErrorMessage(err)}`);
    if (!releaseToken) {
      return;
    }
    try {
      eagerLifecycleRuntime.markGatewayRestartHandled();
    } catch {
      // Token recovery must not prevent admission recovery.
    }
    if (!signalAdmission && !updateSuccessor.stopRequested) {
      try {
        eagerLifecycleRuntime.rollbackGatewayRestartSignalAdmission();
      } catch {
        // Keep admission recovery independent from restart-token recovery.
      }
    }
  };
  const onRestartSignal = AsyncLocalStorage.bind(() => {
    if (!signalsActive || params.isTerminal()) {
      return;
    }
    observeSignal("SIGUSR2");
    if (params.isForegroundUpdateClosed()) {
      return;
    }
    try {
      // Capture this emitted cycle before yielding; a later signal owns a later
      // token and must not be consumed by this continuation.
      const authorized = eagerLifecycleRuntime.consumeGatewayRestartAuthorization();
      const captured = authorized ? eagerLifecycleRuntime.consumeGatewayRestartIntent() : null;
      const { onAdmissionRejected, checkDeferral, ...local } = captured ?? {};
      const localIntent = captured ? local : null;
      let rejectNotice = onAdmissionRejected;
      const reason = eagerLifecycleRuntime.peekGatewayRestartReason();
      const deferRestartDrain = params.isRuntimeResetPending();
      eagerLifecycleRuntime.markGatewayRestartHandled();
      const iteration = params.getIteration();
      const previous = signalSettlement;
      const handleRestart = async (
        durableIntent: GatewayRestartIntent | null,
        acceptedAtMs: number,
      ): Promise<void> => {
        const restartIntent = durableIntent
          ? {
              ...durableIntent,
              ...(localIntent?.successorOwner || localIntent?.requireFreshProcess
                ? localIntent
                : {}),
            }
          : localIntent;
        if (!durableIntent && !authorized) {
          if (!eagerLifecycleRuntime.isGatewayRestartExternallyAllowed()) {
            gatewayLog.warn("SIGUSR2 restart ignored (not authorized; commands.restart=false).");
            gatewayLog.warn(
              "An unauthorized SIGUSR2 restart signal was received and ignored. " +
                "If a pending gateway restart needs to be applied, run `openclaw gateway restart` " +
                "or restart the gateway through your service manager.",
            );
            return;
          }
          if (params.isShuttingDown()) {
            gatewayLog.info("received SIGUSR2 during shutdown; ignoring");
            return;
          }
          // Scheduling does not admit a restart. Cancel reloads only after the
          // authorized signal passes preflight and actually requests drain.
          eagerLifecycleRuntime.scheduleGatewayRestart({ delayMs: 0, reason: "SIGUSR2" });
          return;
        }
        const restart = (admittedAtMs = acceptedAtMs, intent = restartIntent) => {
          const previousRequest = params.getRequest();
          eagerLifecycleRuntime.abortPendingChannelReloads();
          request(
            "restart",
            "SIGUSR2",
            intent?.reason ?? (durableIntent ? "gateway.restart" : reason),
            intent ?? undefined,
            undefined,
            { acceptedAtMs: admittedAtMs, deferRestartDrain },
          );
          // The loop records a new request on acceptance or upgrade, not when ignored.
          if (params.getRequest() !== previousRequest) {
            rejectNotice = undefined;
          }
        };
        if (
          params.beforeRestart &&
          !params.isShuttingDown() &&
          !params.isRuntimeResetPending() &&
          // Only process-local owners supply these handoffs. RPC and stored
          // reasons are display text, not authority to skip disk validation.
          !localIntent?.requireFreshProcess &&
          !localIntent?.successorOwner
        ) {
          const drain = getGatewayRestartDrainSignal();
          const current = () =>
            signalsActive &&
            !params.isTerminal() &&
            !params.isForcedExitStarted() &&
            !params.isShuttingDown() &&
            !drain.aborted &&
            params.getIteration() === iteration;
          const timeoutMs = resolveGatewayRestartDeferralTimeoutMs();
          let expiresAt = acceptedAtMs + timeoutMs;
          const expired = () =>
            gatewayLog.error(
              "Restart validation expired; keeping the current Gateway running. Retry the restart.",
            );
          // Queueing, admission and every disk read share one validation budget.
          const wait = async (work: Promise<void>) => {
            const remaining = Math.min(timeoutMs, expiresAt - performance.now());
            // A committed shutdown retires the decision and its notice immediately.
            // validationReads still owns the actual IO through bounded cleanup.
            const completed = await raceWithTimeout(
              work.then(() => true),
              Math.max(0, remaining),
              () => false,
              {
                ref: false,
                signal: drain,
                onAbort: () => false,
              },
            );
            if (completed && performance.now() < expiresAt) {
              return true;
            }
            if (current()) {
              expired();
            }
            return false;
          };
          // Only the live-lock-verified, process-local RPC may cross a prepared
          // lease. It must not queue behind an ordinary restart waiting for resume.
          const targeted = () =>
            localIntent?.targetsCurrentGateway && getGatewaySuspendAdmissionPhase() === "prepared";
          let queued = previous?.then(() => {
            queued = undefined;
          });
          let checkIdle = restartIntent?.force ? undefined : checkDeferral;
          const bypassed = () => checkIdle && !captured?.checkDeferral;
          let validated: false | "idle" | "forced" = false;
          // Both success and failure from an idle read go stale at the force deadline.
          const crossedForceDeadline = (ready: GatewayRestartIntent | number | undefined) =>
            validated === "idle" && typeof ready === "object";
          while (current()) {
            if (performance.now() >= expiresAt) {
              expired();
              return;
            }
            // A delivered skip releases only this signal's work gate. Discard
            // any snapshot captured before the override and validate once more.
            if (bypassed()) {
              checkIdle = undefined;
              validated = false;
            }
            // A verified target can cross the lease blocking native recovery,
            // but never outranks an earlier intent decision.
            const priority =
              intentSettlement ?? (targeted() ? undefined : (queued ?? nativeRecovery));
            if (!priority && (!isGatewayWorkAdmissionClosed() || targeted())) {
              if (!validated) {
                // Poll work, not disk. An idle retry needs a fresh config read.
                const deferral = checkIdle?.();
                if (typeof deferral === "number") {
                  // Only the scheduler's bounded busy wait pauses validation.
                  // Its original deadline still forces a fresh read, not a fresh budget.
                  expiresAt += deferral;
                  if (!(await wait(sleep(deferral, drain)))) {
                    return;
                  }
                  continue;
                }
                if (validationReads.size >= 2) {
                  gatewayLog.error(
                    "Restart blocked; two config reads are still pending. Check config storage before retrying.",
                  );
                  return;
                }
                // A full suspend/resume can fit inside a single disk read.
                validated = deferral ? "forced" : "idle";
                const unsubscribe = onGatewaySuspendAdmissionChange(() => {
                  validated = false;
                });
                try {
                  const read = params.beforeRestart();
                  const release = () => {
                    validationReads.delete(settlement);
                  };
                  const settlement = read.then(release, release);
                  validationReads.add(settlement);
                  if (!(await wait(read))) {
                    return;
                  }
                } catch (error) {
                  if (!validated || bypassed() || crossedForceDeadline(checkIdle?.())) {
                    validated = false;
                    continue;
                  }
                  if (current()) {
                    gatewayLog.error(
                      `Restart blocked; keeping the current Gateway running: ${formatErrorMessage(error)}`,
                    );
                  }
                  return;
                } finally {
                  unsubscribe();
                }
                continue;
              }
              if (validationReads.size > 0 && !params.canReplaceProcess) {
                gatewayLog.error(
                  "Restart blocked; an earlier config read is still pending and the Gateway must restart in place. Retry after the read settles.",
                );
                return;
              }
              const admission = beginGatewayRestartSignalAdmission();
              if (admission) {
                try {
                  const ready = checkIdle?.();
                  if (typeof ready === "number" || crossedForceDeadline(ready)) {
                    validated = false;
                    continue;
                  }
                  restart(performance.now(), ready ?? restartIntent);
                } finally {
                  admission.rollback();
                }
                return;
              }
            }
            // Never carry a snapshot across suspension or a competing emitter's fence.
            validated = false;
            const controller = new AbortController();
            // A verified target may already be queued when its predecessor
            // becomes blocked on resume. Wake to recheck, never to grant admission.
            const prepared = localIntent?.targetsCurrentGateway ? createDeferredCore() : undefined;
            const unsubscribe =
              prepared &&
              onGatewaySuspendAdmissionChange((phase) => {
                if (phase === "prepared") {
                  prepared.resolve();
                }
              });
            try {
              const blocked = priority ?? waitForGatewayWorkAdmissionChange(controller.signal);
              if (!(await wait(prepared ? Promise.race([blocked, prepared.promise]) : blocked))) {
                return;
              }
            } finally {
              unsubscribe?.();
              controller.abort();
            }
          }
          return;
        }
        restart();
      };
      const dispatch = (intent: GatewayRestartIntent | null, acceptedAtMs: number) =>
        handleRestart(intent, acceptedAtMs).catch((error: unknown) =>
          restartSignalFailed(error, false),
        );
      enqueueSignal(
        true,
        dispatch,
        (error, acceptedAtMs) => {
          if (!authorized) {
            restartSignalFailed(error, false);
            return undefined;
          }
          gatewayLog.warn(
            `Restart intent could not be read; continuing the authorized local restart: ${formatErrorMessage(error)}`,
          );
          return dispatch(null, acceptedAtMs);
        },
        onAdmissionRejected ? () => rejectNotice?.() : undefined,
      );
    } catch (err) {
      restartSignalFailed(err);
    }
  });

  process.on("SIGTERM", onSigterm);
  process.on("SIGINT", onSigint);
  // SIGUSR1 belongs to Node's on-demand inspector; never register a listener for it.
  process.on("SIGUSR2", onRestartSignal);
  const retire = () => {
    signalsActive = false;
    openSignalStore();
  };
  return {
    get pending() {
      return pending();
    },
    onNativeRecovery: (work: Promise<unknown>) => {
      const clear = () => {
        nativeRecovery = undefined;
      };
      nativeRecovery = work.then(clear, clear);
    },
    retainPreflight() {
      preflightRetained = true;
      // Seal now, not when the superseded preflight eventually returns.
      sealSignalStore();
    },
    get active() {
      return signalsActive;
    },
    sealStore: sealSignalStore,
    openStore: openSignalStore,
    drain: () => drainRestartSignals(),
    settle: () => drainRestartSignals(true),
    retire,
    close() {
      retire();
      process.removeListener("SIGTERM", onSigterm);
      process.removeListener("SIGINT", onSigint);
      process.removeListener("SIGUSR2", onRestartSignal);
    },
  };
}
