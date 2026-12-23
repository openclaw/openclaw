import {
  ErrorCodes,
  GatewayErrorDetailCodes,
  errorShape,
  type ErrorShape,
  type SessionWorkspaceRecoveryRequiredErrorDetails,
} from "../../../packages/gateway-protocol/src/index.js";
import { readAcpSessionMetaForEntries } from "../../acp/runtime/session-meta-readonly.js";
import { peekSessionMcpRuntimeManager } from "../../agents/agent-bundle-mcp-manager-cleanup.js";
import { listSessionExecProcesses } from "../../agents/bash-process-control.js";
import { hasExecYieldWake } from "../../agents/bash-process-registry.js";
import { hasPendingGeneratedMediaTaskForSessionKey } from "../../agents/media-generation-activity.js";
import { createAgentRunDirectAbortError } from "../../agents/run-termination.js";
import { hasPendingFollowupQueueWork } from "../../auto-reply/reply/queue/state.js";
import { hasBatchedSessionEvent } from "../../auto-reply/reply/session-event-batch.js";
import { listSessionChildEntriesReadOnly } from "../../config/sessions/session-entry-children-read.js";
import {
  isArchiveHelper,
  isSimpleArchiveTarget,
  IDLE_ARCHIVE_BUSY,
  type IdleArchiveGuard,
} from "../../config/sessions/session-idle-archive.js";
import { resolveRestartResumeScope } from "../../config/sessions/session-restart-resume-scope.js";
import { captureSessionStoreTargetInventory } from "../../config/sessions/session-store-target-routing.js";
import { prepareSessionStoreTargetInventoryRead } from "../../config/sessions/session-store-target-runtime.js";
import { prepareSessionStoreCandidatesInWorker } from "../../config/sessions/session-transcript-worker-resources.js";
import { listConfiguredSessionStoreAgentIds } from "../../config/sessions/targets-configured-agents.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveSystemEventQueueKey } from "../../infra/system-event-ownership.js";
import { hasSystemEvents } from "../../infra/system-events.js";
import {
  captureSessionTarget,
  closeSessionControllerAdmission,
  hasSessionControllerQueuedWork,
  isCompetingSessionControllerWorkActive,
  isSessionControllerWorkActive,
  runSessionMutation,
  startSessionControllerInterruption,
  SESSION_CONTROLLER_DRAIN_TIMEOUT_MS,
} from "../../sessions/session-controller.lifecycle.js";
import { waitForReplyOperationOwnerSettlement } from "../../sessions/session-controller.settlement.js";
import { settlesWithin } from "../../shared/settle-within.js";
import {
  listAgentDatabaseAdmissionRefusals,
  readAgentDatabaseReadAdmissionRefusal,
} from "../../state/agent-database-admission.js";
import {
  findChatAbortDrainBlocker,
  waitForChatAbortControllerRemoval,
} from "../chat-abort-lifecycle-internal.js";
import { createChatAbortOps } from "../chat-abort-ops.js";
import { hasRetainedSessionContinuation } from "../session-continuation-lifetime.js";
import type { AgentTerminalSessionDrain } from "../terminal/session-manager.types.js";
import {
  getWorkerInferenceSessionControl,
  type AcceptedWorkerInferenceSessionDrain,
  type WorkerInferenceSessionDrain,
} from "../worker-environments/inference-control-internal.js";
import type {
  WorkerSessionPlacementStore,
  WorkerSessionPlacementRecord,
} from "../worker-environments/placement-store.js";
import { isCurrentWorkerWorkspacePendingResultOwner } from "../worker-environments/placement-workspace-result-owner.js";
import type { WorkerWorkspacePendingResult } from "../worker-environments/placement-workspace-result.types.js";
import {
  SessionWorkerPlacementStopError,
  prepareSessionWorkerPlacementArchiveCheckAsync,
  prepareSessionWorkerPlacementMutationCheckAsync,
  prepareSessionWorkerPlacementStop,
  readSessionWorkerPlacementAsync,
  resolveWorkerPlacementArchiveRestoreError,
} from "../worker-environments/session-placement-lifecycle.js";
import { hasGatewaySessionAbortOwner } from "./chat-abort-authorization.js";
import { abortChatRunsForSessionKeyWithPartials } from "./chat-abort-runtime.js";
import type { ChatAbortSessionSnapshot } from "./chat-aborted-partial.js";
import type { GatewayRequestContext } from "./types.js";

type SessionLifecycleParams = {
  archiveHelpers?: ReturnType<typeof createArchiveHelperLookup>;
  action: "archive" | "delete";
  authorize?: () => void;
  beforeCancel?: () => void | Promise<void>;
  onPrepared?: () => void;
  context: GatewayRequestContext;
  storePath: string;
  sessionKeys: string[];
  sessionId?: string;
  session?: ChatAbortSessionSnapshot;
  agentId: string;
  sessionKey: string;
  defaultAgentId?: string;
  lifecycleIdentities: string[];
};

export type SessionLifecycleDrain = {
  idleArchive?: IdleArchiveGuard;
  handoffToMutation(): void;
  release(): void;
  hasAuthoritativeWork(): boolean;
};

export class SessionLifecycleDrainError extends Error {
  constructor(
    readonly error: ErrorShape,
    options?: ErrorOptions,
  ) {
    super(error.message, options);
  }
}

function hasAuthoritativeSessionWork(
  params: SessionLifecycleParams,
  workerDrain: WorkerInferenceSessionDrain | undefined,
  terminalDrains: readonly AgentTerminalSessionDrain[],
): boolean {
  const sessionId = params.sessionId;
  return (
    isCompetingSessionControllerWorkActive(
      params.storePath,
      params.lifecycleIdentities,
      params.agentId,
    ) ||
    hasSessionControllerQueuedWork(params.storePath, params.lifecycleIdentities, params.agentId) ||
    hasGatewaySessionAbortOwner(params) ||
    Boolean(
      sessionId &&
      params.context.workerSessionPlacementService?.getMany([sessionId]).get(sessionId)?.turnClaim,
    ) ||
    workerDrain?.hasWork() === true ||
    terminalDrains.some((drain) => drain.hasWork())
  );
}

async function readLifecyclePlacement(params: SessionLifecycleParams, guarded = false) {
  const placementService:
    | (NonNullable<GatewayRequestContext["workerSessionPlacementService"]> &
        Partial<Pick<WorkerSessionPlacementStore, "waitForTurnClaimRelease" | "readProjection">>)
    | undefined = params.context.workerSessionPlacementService;
  let placement: WorkerSessionPlacementRecord | undefined;
  let recoveryPending = false;
  if (params.sessionId) {
    const projection = await placementService?.readProjection?.([params.sessionId], {
      current: true,
    });
    const preparedPlacement = projection
      ? undefined
      : await placementService?.prepareRuntimeRefresh?.(params.sessionId);
    let pending: WorkerWorkspacePendingResult | undefined;
    try {
      recoveryPending =
        guarded &&
        Boolean(
          projection?.moves.has(params.sessionId) ||
          projection?.workspaceRecoveryPendingSessionIds.has(params.sessionId) ||
          preparedPlacement?.move,
        );
      pending = projection
        ? projection.pendingResults.get(params.sessionId)
        : preparedPlacement
          ? preparedPlacement.pendingResult
          : (await placementService?.listPendingWorkspaceResultsAsync?.(params.sessionId))?.[0];
      placement = projection
        ? projection.placements.get(params.sessionId)
        : preparedPlacement
          ? preparedPlacement.placement
          : await readSessionWorkerPlacementAsync(params);
      params.authorize?.();
      preparedPlacement?.assertCurrent();
    } finally {
      preparedPlacement?.release();
    }
    if (
      pending &&
      pending.workspaceAcceptedAtMs === null &&
      isCurrentWorkerWorkspacePendingResultOwner(placement, pending) &&
      params.context.workerPlacementRunnerAvailabilityReader?.read(placement)?.status === "offline"
    ) {
      const details: SessionWorkspaceRecoveryRequiredErrorDetails = {
        code: GatewayErrorDetailCodes.SESSION_WORKSPACE_RECOVERY_REQUIRED,
        cause: "device_offline",
        recoveryAction: "continue_on_gateway",
        sessionId: params.sessionId,
        source: {
          generation: placement.generation,
          environmentId: placement.environmentId,
          ownerEpoch: placement.activeOwnerEpoch,
        },
      };
      throw new SessionLifecycleDrainError(
        errorShape(
          ErrorCodes.UNAVAILABLE,
          `Session ${params.sessionKey} has an unrecovered workspace result on an offline device. Reconnect the device to preserve its workspace, or use Continue on Gateway and accept that unsynced files may be lost.`,
          { details, retryable: false },
        ),
      );
    }
  }
  return { placementService, placement, recoveryPending };
}

export function createArchiveHelperLookup(cfg: OpenClawConfig, keys: string[]) {
  let shared: Promise<Set<string>> | undefined;
  return () => (shared ??= findArchiveHelperOwners(cfg, keys));
}

async function findArchiveHelperOwners(cfg: OpenClawConfig, keys: string[]) {
  const owners = new Set<string>();
  const { inventory } = await prepareSessionStoreCandidatesInWorker({
    inventory: true,
    requireReadablePaths: true,
    ...captureSessionStoreTargetInventory(
      cfg,
      listConfiguredSessionStoreAgentIds(cfg),
      undefined,
      "recovery",
      "read",
    ),
  });
  if (!inventory) {
    throw new Error(IDLE_ARCHIVE_BUSY);
  }
  const stores = await prepareSessionStoreTargetInventoryRead(inventory).withRead(
    async ({ agents }) =>
      agents.flatMap(({ result }) => {
        if (result.available) {
          return result.targets;
        }
        if (result.reason === "database-missing") {
          return [];
        }
        throw new Error(IDLE_ARCHIVE_BUSY);
      }),
  );
  for (const store of stores) {
    const children = await listSessionChildEntriesReadOnly(
      { ...store, sessionKey: "", projection: "list", archiveLinks: true },
      keys,
    );
    for (const { sessionKey, entry } of children) {
      if (!isArchiveHelper(sessionKey, entry)) {
        continue;
      }
      for (const owner of [
        entry.parentSessionKey,
        entry.spawnedBy,
        entry.completionOwnerSessionKey,
      ]) {
        if (owner && owner !== sessionKey) {
          owners.add(owner);
        }
      }
    }
  }
  return owners;
}

export async function prepareIdleSessionArchive(
  params: SessionLifecycleParams,
): Promise<SessionLifecycleDrain> {
  if (!params.session?.ok || !params.sessionId) {
    throw new Error(IDLE_ARCHIVE_BUSY);
  }
  const { cfg, entry, readSource } = params.session.value;
  const { context, sessionId, sessionKeys, sessionKey, agentId, storePath } = params;
  if (!entry || !isSimpleArchiveTarget(sessionKey, entry)) {
    throw new SessionLifecycleDrainError(
      errorShape(
        ErrorCodes.UNAVAILABLE,
        entry?.initializationPending
          ? "Session initialization is pending. Finish setup before archiving."
          : "Guarded archive requires an ordinary chat, not an Incognito, ACP or helper session.",
      ),
    );
  }
  const physical = readSource?.path ?? storePath;
  const {
    buildSubagentSessionListReadIndex,
    hasLiveRequesterChildWait,
    hasArchiveBlockingSubagentWork,
    getSubagentChildControllerSessionKey,
  } = await import("../../agents/subagents/registry/subagent-registry-read.js");
  const { prepareSubagentSessionListReadCache } =
    await import("../../agents/subagents/registry/subagent-registry-state.js");
  const [{ placement, recoveryPending }, [acp], { hasRetainedSessionSend }] = await Promise.all([
    readLifecyclePlacement(params, true),
    readAcpSessionMetaForEntries(
      { cfg, entries: [{ agentId, sessionKey, entry }] },
      { current: true },
    ),
    import("../../agents/tools/sessions-send-self-hold.js"),
    prepareSubagentSessionListReadCache(),
  ]);
  if (recoveryPending) {
    throw new SessionLifecycleDrainError(
      errorShape(
        ErrorCodes.UNAVAILABLE,
        "A worker move or workspace recovery is pending. Finish recovery before archiving.",
        { retryable: true },
      ),
    );
  }
  if (acp) {
    throw new SessionLifecycleDrainError(
      errorShape(
        ErrorCodes.UNAVAILABLE,
        "Guarded archive cannot verify an ACP session. Leave it open.",
      ),
    );
  }
  const goalTarget = captureSessionTarget({
    agentId,
    sessionKey: params.sessionKey,
    storeScope: storePath,
    incarnation: sessionId,
    physicalPaths: (locator) => [locator === storePath ? physical : locator],
  });
  params.authorize?.();
  const blocker = resolveWorkerPlacementArchiveRestoreError({
    context,
    key: params.sessionKey,
    placement,
  });
  if (placement?.state === "failed") {
    throw new SessionWorkerPlacementStopError(placement.state, "archive", params.sessionKey);
  }
  if (blocker) {
    throw new SessionLifecycleDrainError(
      errorShape(
        ErrorCodes.UNAVAILABLE,
        placement?.state === "active"
          ? `${blocker} Use Stop cloud worker after work finishes, then retry archive.`
          : `${blocker} Wait for the cloud worker transition to finish before trying again.`,
        { retryable: false },
      ),
    );
  }
  const hasHelperWork = () => {
    const index = buildSubagentSessionListReadIndex(Date.now(), sessionKeys, undefined, agentId);
    return sessionKeys.some((key) => {
      const own = index.latestRunsByChildSessionKey.get(key);
      const target = {
        agentId,
        storePath,
        sessionKey: key,
        goalTarget,
        entry: params.session?.ok ? params.session.value.entry : undefined,
      };
      return (
        hasArchiveBlockingSubagentWork(target) ||
        hasLiveRequesterChildWait(target, { now: Date.now() }) ||
        Boolean(
          getSubagentChildControllerSessionKey(key, {
            sessionId,
            lifecycleRevision: params.session?.ok
              ? params.session.value.entry?.lifecycleRevision
              : undefined,
          }),
        ) ||
        own?.pauseReason === "sessions_yield" ||
        (index.countActiveDescendantRuns(key) ?? 0) > 0 ||
        index
          .listDescendantRunsForRequester(key)
          .some((run) => run.pauseReason === "sessions_yield")
      );
    });
  };
  const scopes = sessionId ? [...sessionKeys, sessionId] : sessionKeys;
  const worker = getWorkerInferenceSessionControl(context.workerEnvironmentService);
  const hasPlacementWork = () => {
    const current = context.workerSessionPlacementService?.getMany([sessionId]).get(sessionId);
    return Boolean(
      current?.state === "failed" ||
      current?.turnClaim ||
      resolveWorkerPlacementArchiveRestoreError({
        context,
        key: params.sessionKey,
        placement: current,
      }),
    );
  };
  const assertArchiveQueuesReady = () => {
    if (sessionKeys.some((key) => hasSystemEvents(resolveSystemEventQueueKey(key, agentId)))) {
      throw new SessionLifecycleDrainError(
        errorShape(
          ErrorCodes.UNAVAILABLE,
          "A notification or system event is queued. Leave this chat open until a later turn consumes it. Waiting alone does not start a turn.",
        ),
      );
    }
    if (
      listAgentDatabaseAdmissionRefusals().some((store) =>
        readAgentDatabaseReadAdmissionRefusal(store.agentId),
      )
    ) {
      throw new SessionLifecycleDrainError(
        errorShape(
          ErrorCodes.UNAVAILABLE,
          "A session store is unavailable. Retry guarded archive when the store is readable.",
          { retryable: true },
        ),
      );
    }
  };
  const hasAuthoritativeWork = () =>
    isSessionControllerWorkActive(storePath, params.lifecycleIdentities, agentId) ||
    hasSessionControllerQueuedWork(storePath, params.lifecycleIdentities, agentId) ||
    hasGatewaySessionAbortOwner(params) ||
    hasPlacementWork() ||
    hasRetainedSessionSend(agentId, sessionKeys) ||
    hasPendingFollowupQueueWork(scopes, { storeScope: storePath, agentId }) ||
    listSessionExecProcesses(scopes, undefined, agentId).length > 0 ||
    sessionKeys.some(
      (key) =>
        hasExecYieldWake({ agentId, sessionKey: key }) ||
        hasBatchedSessionEvent(agentId, key) ||
        (context.resolveGatewayContext &&
          hasRetainedSessionContinuation(key, agentId, context.resolveGatewayContext)) ||
        hasPendingGeneratedMediaTaskForSessionKey(key, agentId),
    ) ||
    Boolean(
      sessionId &&
      (peekSessionMcpRuntimeManager()?.totalActiveLeasesForSession(sessionId) ||
        worker?.hasSession(sessionId, undefined, { includeOperations: true }) ||
        sessionKeys.some((agentSessionKey) =>
          context.terminalSessions?.hasAgentSessionWork({
            kind: "agent",
            agentSessionKey,
            agentSessionId: sessionId,
            agentId,
          }),
        )),
    ) ||
    hasHelperWork();
  params.authorize?.();
  assertArchiveQueuesReady();
  if (hasAuthoritativeWork()) {
    throw new SessionLifecycleDrainError(
      errorShape(
        ErrorCodes.UNAVAILABLE,
        `Session ${params.sessionKey} is busy. Wait for active work to finish before archiving.`,
        { retryable: true },
      ),
    );
  }
  if (!params.archiveHelpers || (await params.archiveHelpers()).has(sessionKey)) {
    throw new SessionLifecycleDrainError(
      errorShape(
        ErrorCodes.UNAVAILABLE,
        "This chat has a linked helper. Leave it open; guarded archive cannot verify the helper is finished.",
      ),
    );
  }
  params.authorize?.();
  params.onPrepared?.();
  return {
    idleArchive: {
      sessionKey,
      sessionId,
      lifecycleRevision: entry.lifecycleRevision,
      restartScope: resolveRestartResumeScope(),
    },
    hasAuthoritativeWork() {
      assertArchiveQueuesReady();
      return hasAuthoritativeWork();
    },
    handoffToMutation() {},
    release() {},
  };
}

export async function prepareSessionLifecycleDrain(
  params: SessionLifecycleParams,
): Promise<SessionLifecycleDrain> {
  const timeoutMs = SESSION_CONTROLLER_DRAIN_TIMEOUT_MS;
  const target = captureSessionTarget({
    storeScope: params.storePath,
    sessionKey: params.sessionKey,
    aliases: params.lifecycleIdentities,
    agentId: params.agentId,
    incarnation: params.sessionId,
  });
  const workerService = params.context.workerEnvironmentService;
  let workerDrain: AcceptedWorkerInferenceSessionDrain | undefined;
  let workerDrained: Promise<void> | undefined;
  const terminalDrains: AgentTerminalSessionDrain[] = [];
  let reclaimed: Promise<void> | undefined;
  let admittedWork: Promise<void> | undefined;
  let releaseAdmissions = () => {};
  let released = false;
  let controllerTargets: Parameters<typeof waitForChatAbortControllerRemoval>[0]["targets"] = [];
  const blocked = (message: string, cause?: unknown) =>
    new SessionLifecycleDrainError(
      errorShape(ErrorCodes.UNAVAILABLE, message, { retryable: false }),
      { cause },
    );
  const checkLogs = "Ask a Gateway administrator to check the logs for this session.";
  const waitForDrain = async (
    work: Promise<void> | undefined,
    owner: string,
    nextStep = checkLogs,
  ) => {
    if (work && !(await settlesWithin(work, timeoutMs))) {
      throw params.action === "archive"
        ? blocked(`Archive couldn't confirm ${owner} for session ${params.sessionKey}. ${nextStep}`)
        : new Error(`Timed out waiting for ${owner}`);
    }
  };
  const release = () => {
    if (released) {
      return;
    }
    released = true;
    try {
      for (const drain of terminalDrains) {
        drain.release();
      }
    } finally {
      try {
        workerDrain?.release();
      } finally {
        releaseAdmissions();
      }
    }
  };
  try {
    let preparedDrain:
      | {
          workerStop: Awaited<ReturnType<typeof prepareSessionWorkerPlacementStop>>;
          cancellation: ReturnType<typeof abortChatRunsForSessionKeyWithPartials>;
          controllerDrain: () => Promise<boolean>;
        }
      | undefined;
    const prepared = await runSessionMutation({
      diagnosticLabel: "drain",
      target,
      kind: "delete",
      policy: "allow-live",
      assertCurrent: params.authorize,
      prepare: async ({ operations }) => {
        params.authorize?.();
        if (params.beforeCancel) {
          await params.beforeCancel();
          params.authorize?.();
        }
        const workerStop = await prepareSessionWorkerPlacementStop(params);
        params.authorize?.();
        params.onPrepared?.();
        releaseAdmissions = closeSessionControllerAdmission({
          target,
          reason: createAgentRunDirectAbortError(params.action),
          assertCurrent: params.authorize,
        });
        params.authorize?.();
        if (params.sessionId) {
          workerDrain = getWorkerInferenceSessionControl(workerService)?.reserveSessionDrain(
            params.sessionId,
          );
          if (workerDrain) {
            workerDrained = workerDrain.drained;
            void workerDrained.catch(() => {});
            workerDrain.start(params.authorize);
          }
          params.authorize?.();
          if (params.context.terminalSessions) {
            for (const sessionKey of new Set([params.sessionKey, ...params.sessionKeys])) {
              const drain = params.context.terminalSessions.beginAgentSessionDrain(
                {
                  kind: "agent",
                  agentSessionKey: sessionKey,
                  agentSessionId: params.sessionId,
                  agentId: params.agentId,
                },
                params.authorize,
              );
              terminalDrains.push(drain);
              void drain.drained.catch(() => {});
            }
          }
        }

        if (workerStop.startBeforeDrain) {
          reclaimed = workerStop.stop();
          void reclaimed.catch(() => {});
        }
        const cancellation = abortChatRunsForSessionKeyWithPartials({
          context: params.context,
          ops: createChatAbortOps(params.context),
          sessionKey: params.sessionKey,
          sessionKeyAliases: params.sessionKeys.filter((key) => key !== params.sessionKey),
          sessionId: params.sessionId,
          session: params.session,
          controllerTargets: [target],
          agentId: params.agentId,
          defaultAgentId: params.defaultAgentId,
          stopReason: params.action,
          diagnosticReason: params.action,
          stopSource: "mutation",
          requester: { isAdmin: true },
          cascadeDescendants: true,
          includeProtectedRuns: true,
          assertCurrent: params.authorize,
          onControllerTargets: (targets) => {
            controllerTargets = targets;
          },
        });
        void cancellation.catch(() => {});
        preparedDrain = {
          workerStop,
          cancellation,
          controllerDrain: () =>
            Promise.all([
              waitForChatAbortControllerRemoval({ targets: controllerTargets, timeoutMs }),
              ...operations.map((operation) =>
                waitForReplyOperationOwnerSettlement(operation, timeoutMs),
              ),
            ]).then((results) => results.every(Boolean)),
        };
      },
      run: async () => {
        if (!preparedDrain) {
          throw new Error("Session lifecycle drain was not prepared");
        }
        return preparedDrain;
      },
    });
    const abortResult = await prepared.cancellation;
    if (abortResult.unauthorized) {
      throw new Error("Session cancellation lost ownership");
    }
    if (abortResult.error) {
      throw new Error(abortResult.error.message);
    }
    const controllerDrain = prepared.controllerDrain();
    void controllerDrain.catch(() => {});

    await reclaimed;
    params.authorize?.();
    const { placementService, placement } = await readLifecyclePlacement(params);
    params.authorize?.();
    admittedWork = startSessionControllerInterruption({
      target,
      admissionsOnly: true,
      assertCurrent: params.authorize,
    }).released;
    void admittedWork.catch(() => {});
    const turnClaim = placement?.turnClaim;
    const placementWork = async () => {
      if (!turnClaim) {
        return true;
      }
      try {
        const claimRelease = placementService?.waitForTurnClaimRelease?.(params.sessionId!, {
          timeoutMs,
        });
        if (claimRelease) {
          await claimRelease;
          return true;
        }
        if (params.action === "delete") {
          return false;
        }
        throw new Error("Turn claim release waiter is unavailable");
      } catch (error) {
        if (params.action === "delete") {
          throw error;
        }
        throw blocked(
          `Archive couldn't confirm release of worker placement claim ${turnClaim.claimId}. Ask a Gateway administrator to check worker connectivity and workspace recovery.`,
          error,
        );
      }
    };
    const [controllerSettled, claimReleased] = await Promise.all([
      controllerDrain,
      placementWork(),
      waitForDrain(workerDrained, "worker inference cleanup"),
      ...terminalDrains.map((drain) =>
        waitForDrain(
          drain.drained,
          "terminal shutdown",
          "Close the session's terminal and check the Gateway logs.",
        ),
      ),
    ]);
    if (!controllerSettled || !claimReleased) {
      if (params.action === "archive") {
        const run = findChatAbortDrainBlocker(controllerTargets);
        if (run?.kind === "terminal-persistence") {
          throw blocked(
            `Archive couldn't confirm the final save for run ${run.runId}. Ask a Gateway administrator to check session storage.`,
          );
        }
        throw blocked(
          `Archive couldn't confirm ${run ? `run cleanup for ${run.runId}` : "reply cleanup"} in session ${params.sessionKey}. Check the Gateway logs for the stalled run.`,
        );
      }
      throw new Error(
        `Session work is still active after the lifecycle drain for ${params.sessionKey}. Wait for active work to end, then retry; session storage has been preserved.`,
      );
    }
    await (reclaimed ?? prepared.workerStop.stop());
    await waitForDrain(admittedWork, "cleanup of pending session work");
    const placementTarget = { context: params.context, sessionId: params.sessionId };
    const assertPlacementCurrent =
      params.action === "archive"
        ? (await prepareSessionWorkerPlacementArchiveCheckAsync(placementTarget)).assertCurrent
        : await prepareSessionWorkerPlacementMutationCheckAsync(placementTarget);
    return {
      handoffToMutation: () => releaseAdmissions(),
      release,
      hasAuthoritativeWork: () => {
        try {
          assertPlacementCurrent();
        } catch {
          return true;
        }
        return hasAuthoritativeSessionWork(params, workerDrain, terminalDrains);
      },
    };
  } catch (error) {
    const settled = await Promise.allSettled([reclaimed, workerDrained]);
    const failures = new Set([
      error,
      ...settled.flatMap((result) => (result.status === "rejected" ? [result.reason] : [])),
    ]);
    try {
      release();
    } catch (releaseError) {
      failures.add(releaseError);
    }
    if (failures.size > 1) {
      throw new AggregateError([...failures], "Session lifecycle and settlement failed", {
        cause: error,
      });
    }
    throw error;
  }
}
