import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import type { GatewayContextResolver } from "../../../gateway/server-methods/types.js";
import { hasRetainedPluginRuntimeCloseError } from "../../../plugins/runtime-close-error.js";
import { getCanonicalGatewayContextResolver } from "../../../plugins/runtime/gateway-request-scope.js";
import {
  GatewayDrainingError,
  runWithGatewayDetachedWorkContinuation,
  runWithGatewayIndependentRootWorkContinuation,
} from "../../../process/gateway-work-admission.js";
import { getAsyncWorkSignal } from "../../../shared/async-work-scope.js";
import { createDeferredCore } from "../../../shared/deferred.js";
import type { AdmittedRunOperatorAuthority } from "../../admitted-run-context.js";
import { summarizeSpawnError } from "../../spawn-pipeline.js";
import {
  completeCollectorLaunchCleanup,
  settleFailedQueuedSubagentLaunch,
  startQueuedSubagentRun,
} from "../registry/subagent-registry.js";
import type { SubagentRegistrationScope } from "../registry/subagent-registry.types.js";
import type { holdQueuedSwarmRun, activateSwarmRun } from "../swarm/swarm-scheduler.js";
import {
  type bindSubagentSpawnCleanup,
  type cleanupFailedSpawnBeforeAgentStart,
  terminateAcceptedCollectorRun,
} from "./subagent-spawn-cleanup.js";
import type { PreparedContextEngineSubagentSpawn } from "./subagent-spawn-context.js";
import { readGatewayRunId } from "./subagent-spawn-gateway.js";
import { emitSessionLifecycleEvent } from "./subagent-spawn.runtime.js";

type CollectorLaunchCallbacks = Pick<
  Parameters<typeof activateSwarmRun>[0],
  "start" | "onStartFailure" | "onRemoved" | "signal"
>;
export type CollectorCleanupOptions = Pick<
  Parameters<typeof cleanupFailedSpawnBeforeAgentStart>[0],
  "waitForSessionDeletion" | "waitForCleanup"
>;

export function createCollectorPreparationHold(params: {
  reservation: ReturnType<typeof holdQueuedSwarmRun>;
  gatewayContextResolver?: GatewayContextResolver;
}) {
  const { reservation } = params;
  const removal = reservation
    ? createDeferredCore<CollectorLaunchCallbacks["onRemoved"]>()
    : undefined;
  if (reservation && removal) {
    reservation.bindPreparation({
      onRemoved: removal.promise,
      lifecycleOwner: params.gatewayContextResolver
        ? getCanonicalGatewayContextResolver(params.gatewayContextResolver)
        : undefined,
    });
  }
  let handedOff = false;
  let releaseAuthority: (() => void) | undefined;
  const release = () => {
    const retained = releaseAuthority;
    releaseAuthority = undefined;
    retained?.();
  };
  return {
    retainAuthority: (retained: (() => void) | undefined) => {
      releaseAuthority = retained;
    },
    releaseAuthority: release,
    prepared(
      preparation: PreparedContextEngineSubagentSpawn | undefined,
      isCurrent: () => boolean,
    ) {
      if (!removal) {
        return;
      }
      handedOff = true;
      removal.resolve(async (reason) => {
        try {
          if (reason === "shutdown" || !isCurrent()) {
            await preparation?.dispose();
          } else {
            await preparation?.rollback();
          }
        } finally {
          release();
        }
      });
    },
    finish() {
      if (!handedOff) {
        release();
        removal?.resolve(undefined);
      }
    },
  };
}

export function createCollectorLaunchCallbacks(params: {
  childRunId: string;
  childSessionKey: string;
  requesterSessionKey: string;
  gatewayContextResolver?: GatewayContextResolver;
  operatorAuthority?: AdmittedRunOperatorAuthority;
  releaseOperatorAuthority?: () => void;
  cleanupOwner?: ReturnType<typeof bindSubagentSpawnCleanup>;
  registrationScope?: SubagentRegistrationScope;
  preparation?: PreparedContextEngineSubagentSpawn;
  provisionalSessionIdentity: {
    expectedSessionId?: string;
    expectedLifecycleRevision?: string;
  };
  launchChildRun: (
    assertDispatchCurrent: () => void,
  ) => Promise<{ response: Parameters<typeof readGatewayRunId>[0] }>;
  recordParticipant: () => void;
  emitSpawnLifecycleHooks: (runId: string) => Promise<void>;
  cleanupFailedSpawn: (
    options?: CollectorCleanupOptions,
  ) => ReturnType<typeof cleanupFailedSpawnBeforeAgentStart>;
}): CollectorLaunchCallbacks {
  const {
    childRunId,
    childSessionKey,
    gatewayContextResolver,
    registrationScope,
    preparation,
    provisionalSessionIdentity,
  } = params;
  const canLaunchQueuedRegistration = registrationScope?.canLaunch;
  const canCleanupCreatedSession =
    params.cleanupOwner?.isCurrent ?? registrationScope?.canCleanupSession;
  const callCleanupGateway = params.cleanupOwner?.callGateway;
  let releaseOperatorAuthority = params.releaseOperatorAuthority;
  const releaseAuthority = () => {
    const release = releaseOperatorAuthority;
    releaseOperatorAuthority = undefined;
    release?.();
  };
  let launchTerminationConfirmed = false;
  let pendingLaunchTermination: string | undefined;
  let dispatchAttempted = false;
  let launchRegistered = false;
  const startOnce = async () => {
    await runWithGatewayIndependentRootWorkContinuation(async () => {
      for (
        let claim = registrationScope?.waitForClaim();
        claim;
        claim = registrationScope?.waitForClaim()
      ) {
        await claim;
      }
      const assertLaunchCurrent = () => {
        if (canLaunchQueuedRegistration?.() === false) {
          throw new Error("Collector registration no longer owns this launch");
        }
      };
      assertLaunchCurrent();
      dispatchAttempted = true;
      const launch = await params.launchChildRun(assertLaunchCurrent);
      const response = asOptionalObjectRecord(launch.response);
      if (
        response?.runId === childRunId &&
        response.status === "timeout" &&
        response.summary === "aborted" &&
        response.timeoutPhase === "queue" &&
        response.providerStarted === false
      ) {
        throw new Error("Collector launch aborted before admission");
      }
      const gatewayRunId = readGatewayRunId(launch.response) ?? childRunId;
      if (registrationScope?.canAcceptLaunch() === false) {
        await terminateAcceptedCollectorRun({
          childSessionKey,
          gatewayRunId,
          ...provisionalSessionIdentity,
          isCurrent: canCleanupCreatedSession,
          ...(callCleanupGateway ? { callGateway: callCleanupGateway } : {}),
          sessionCleanup: "preserve",
        });
        launchTerminationConfirmed = true;
        throw new Error("Collector registration changed during launch");
      }
      params.recordParticipant();
      try {
        const started = gatewayContextResolver
          ? await startQueuedSubagentRun(
              childRunId,
              gatewayRunId,
              undefined,
              gatewayContextResolver,
            )
          : await startQueuedSubagentRun(childRunId, gatewayRunId);
        if (!started) {
          throw new Error("collector registry row could not transition from queued to running");
        }
        launchRegistered = true;
      } catch (error) {
        pendingLaunchTermination = gatewayRunId;
        throw error;
      }
      await params.emitSpawnLifecycleHooks(gatewayRunId);
    }, "subagents:spawn");
    await disposeFailedPreparation();
    releaseAuthority();
  };
  const cleanupOnce = async () =>
    await Promise.allSettled([
      Promise.resolve().then(() => preparation?.rollback()),
      params.cleanupFailedSpawn({
        waitForSessionDeletion: !launchTerminationConfirmed,
        waitForCleanup: () =>
          registrationScope?.waitForClaim() ?? registrationScope?.waitForRetirementPublication(),
      }),
    ]);
  let cleanupAttempt: ReturnType<typeof cleanupOnce> | undefined;
  const cleanupSucceeded = ([contextRollback, sessionCleanup]: Awaited<
    ReturnType<typeof cleanupOnce>
  >) =>
    contextRollback.status === "fulfilled" &&
    sessionCleanup.status === "fulfilled" &&
    sessionCleanup.value.attachmentsRemoved &&
    sessionCleanup.value.sessionDeleted;
  const publishCleanupCompletion = async (cleanup: Awaited<ReturnType<typeof cleanupOnce>>) => {
    if (cleanupSucceeded(cleanup) && canCleanupCreatedSession?.() !== false) {
      emitSessionLifecycleEvent({
        sessionKey: childSessionKey,
        reason: "delete",
        parentSessionKey: params.requesterSessionKey,
      });
      await completeCollectorLaunchCleanup(childRunId);
    }
  };
  const disposeFailedPreparation = async () => {
    try {
      await preparation?.dispose();
    } catch (error) {
      if (hasRetainedPluginRuntimeCloseError(error)) {
        throw error;
      }
    }
  };
  const settleLaunchFailure = async (error: unknown) => {
    if (launchRegistered && hasRetainedPluginRuntimeCloseError(error)) {
      throw error;
    }
    if (error instanceof GatewayDrainingError) {
      return false;
    }
    const callerSignal = getAsyncWorkSignal();
    if (!dispatchAttempted && callerSignal?.aborted) {
      return false;
    }
    return await runWithGatewayDetachedWorkContinuation(async () => {
      for (;;) {
        if (!dispatchAttempted && callerSignal?.aborted) {
          return false;
        }
        const claim = registrationScope?.waitForClaim();
        if (!claim) {
          break;
        }
        await claim;
      }
      for (
        let publication = registrationScope?.waitForRetirementPublication();
        publication;
        publication = registrationScope?.waitForRetirementPublication()
      ) {
        await publication;
      }
      if (pendingLaunchTermination && !launchTerminationConfirmed) {
        await terminateAcceptedCollectorRun({
          childSessionKey,
          gatewayRunId: pendingLaunchTermination,
          ...provisionalSessionIdentity,
          isCurrent: canCleanupCreatedSession,
          ...(callCleanupGateway ? { callGateway: callCleanupGateway } : {}),
        });
        launchTerminationConfirmed = true;
      }
      const launchError = summarizeSpawnError(error);
      const settleFailure = async () => {
        if (registrationScope) {
          await registrationScope.settleFailedLaunch(launchError);
          return;
        }
        await settleFailedQueuedSubagentLaunch(childRunId, launchError);
      };
      if (!dispatchAttempted && registrationScope) {
        await settleFailure();
      }
      const ownsSessionCleanup = canCleanupCreatedSession?.() !== false;
      if (!ownsSessionCleanup) {
        await disposeFailedPreparation();
      }
      const cleanup = ownsSessionCleanup ? await (cleanupAttempt ??= cleanupOnce()) : undefined;
      if (dispatchAttempted || !registrationScope) {
        await settleFailure();
      }
      const completedCleanup = cleanup ?? (cleanupAttempt && (await cleanupAttempt));
      if (completedCleanup) {
        await publishCleanupCompletion(completedCleanup);
      }
      if (ownsSessionCleanup) {
        await disposeFailedPreparation();
      }
      releaseAuthority();
      return true;
    }, "subagents:spawn-cleanup");
  };
  return {
    signal: params.operatorAuthority?.signal,
    start: startOnce,
    onStartFailure: settleLaunchFailure,
    onRemoved: async (reason) => {
      try {
        if (launchRegistered) {
          await preparation?.dispose();
        } else if (reason === "cancelled" && params.operatorAuthority?.signal?.aborted) {
          const [settlement] = await Promise.allSettled([
            settleLaunchFailure(params.operatorAuthority.signal.reason),
          ]);
          try {
            await preparation?.dispose();
          } catch (error) {
            if (settlement.status === "rejected" && settlement.reason !== error) {
              throw new AggregateError(
                [settlement.reason, error],
                "Collector source revocation settlement and disposal failed",
                { cause: error },
              );
            }
            throw error;
          }
          if (settlement.status === "rejected") {
            throw settlement.reason;
          }
          if (!settlement.value) {
            throw new Error("Collector source revocation settlement is pending");
          }
          const cleanup = cleanupAttempt && (await cleanupAttempt);
          if (!cleanup || !cleanupSucceeded(cleanup)) {
            const failed = cleanup?.find((result) => result.status === "rejected");
            if (failed) {
              throw failed.reason;
            }
            throw new Error("Collector source revocation cleanup is incomplete");
          }
        } else if (canCleanupCreatedSession?.() === false) {
          await preparation?.dispose();
        } else {
          await preparation?.rollback();
        }
      } finally {
        releaseAuthority();
      }
    },
  };
}
