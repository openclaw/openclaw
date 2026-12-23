import {
  ErrorCodes,
  GatewayErrorDetailCodes,
  errorShape,
  type ErrorShape,
  type SessionWorkspaceRecoveryRequiredErrorDetails,
} from "../../../packages/gateway-protocol/src/index.js";
import { peekSessionMcpRuntimeManager } from "../../agents/agent-bundle-mcp-manager-cleanup.js";
import { listSessionExecProcesses } from "../../agents/bash-process-control.js";
import { hasExecYieldWake } from "../../agents/bash-process-registry.js";
import { hasPendingGeneratedMediaTaskForSessionKey } from "../../agents/media-generation-activity.js";
import { createAgentRunDirectAbortError } from "../../agents/run-termination.js";
import { hasPendingFollowupQueueWork } from "../../auto-reply/reply/queue/state.js";
import { hasBatchedSessionEvent } from "../../auto-reply/reply/session-event-batch.js";
import { memorySessionActorRegistry } from "../../config/sessions/session-actor-memory-registry.js";
import {
  archiveParentKey,
  IDLE_ARCHIVE_BUSY,
  type IdleArchiveGuard,
} from "../../config/sessions/session-idle-archive.js";
import { resolveRestartResumeScope } from "../../config/sessions/session-restart-resume-scope.js";
import {
  type createArchiveDiscovery,
  visitArchiveDescendants,
} from "../../config/sessions/session-subagent-archive.js";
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
import { parseAgentSessionKey } from "../../sessions/session-key-utils.js";
import { isIncognitoSessionKey } from "../../shared/incognito-session-key.js";
import { settlesWithin } from "../../shared/settle-within.js";
import { listAgentDatabaseAdmissionRefusals } from "../../state/agent-database-admission.js";
import {
  isIncognitoOpenClawAgentSqlitePath,
  resolveExplicitIncognitoAgentSqliteTarget,
} from "../../state/openclaw-agent-db.paths.js";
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
  discovery?: ReturnType<typeof createArchiveDiscovery>;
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

async function readLifecyclePlacement(params: SessionLifecycleParams) {
  const placementService:
    | (NonNullable<GatewayRequestContext["workerSessionPlacementService"]> &
        Partial<Pick<WorkerSessionPlacementStore, "waitForTurnClaimRelease" | "readProjection">>)
    | undefined = params.context.workerSessionPlacementService;
  let placement: WorkerSessionPlacementRecord | undefined;
  if (params.sessionId) {
    const projection = await placementService?.readProjection?.([params.sessionId], {
      current: true,
    });
    const preparedPlacement = projection
      ? undefined
      : await placementService?.prepareRuntimeRefresh?.(params.sessionId);
    let pending: WorkerWorkspacePendingResult | undefined;
    try {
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
  return { placementService, placement };
}

export async function prepareIdleSessionArchive(
  params: SessionLifecycleParams,
): Promise<SessionLifecycleDrain> {
  if (!params.session?.ok || !params.sessionId) {
    throw new Error(IDLE_ARCHIVE_BUSY);
  }
  const { cfg, entry } = params.session.value;
  const { sessionKey, sessionId, agentId } = params;
  const guard: IdleArchiveGuard = {
    targets: [{ sessionKey, sessionId, lifecycleRevision: entry?.lifecycleRevision }],
    restartScope: resolveRestartResumeScope(),
  };
  const memory = entry?.incognito === true || isIncognitoSessionKey(sessionKey);
  const privateRoot = memory
    ? resolveExplicitIncognitoAgentSqliteTarget(params.storePath, { agentId })
    : undefined;
  const family = new Set([sessionKey]);
  const crossStore = () =>
    new SessionLifecycleDrainError(
      errorShape(
        ErrorCodes.UNAVAILABLE,
        "Cannot verify helpers in another store, including archived helpers that could be restored. Skip this chat and leave it open; ordinary archive can stop work.",
        { retryable: false },
      ),
    );
  const assertComplete = () => {
    if (memory) {
      if (!privateRoot) {
        throw crossStore();
      }
      for (const owner of memorySessionActorRegistry.list()) {
        if (
          owner.path === params.storePath ||
          !isIncognitoOpenClawAgentSqlitePath(owner.path, {
            agentId: owner.agentId,
            env: privateRoot.env,
          })
        ) {
          continue;
        }
        const linked = owner
          .listChildEntries(
            family,
            { assertCurrent: owner.assertCurrent, authorize: owner.assertCurrent },
            "list",
          )
          .some((child) => family.has(archiveParentKey(child.sessionKey, child.entry) ?? ""));
        if (linked) {
          throw crossStore();
        }
      }
      return;
    }
    if (listAgentDatabaseAdmissionRefusals().length) {
      throw new SessionLifecycleDrainError(
        errorShape(
          ErrorCodes.UNAVAILABLE,
          "Cannot verify idle helpers while a session store is unavailable. Retry after recovery.",
          { retryable: true },
        ),
      );
    }
  };
  assertComplete();
  const physical = params.session.value.readSource?.path ?? params.storePath;
  const checks = [await prepareIdleCheck(params, physical, memory)];
  await visitArchiveDescendants({
    cfg,
    root: { agentId, sessionKey },
    discovery: params.discovery,
    memoryStorePath: memory ? params.storePath : undefined,
    visit: async (store, children) => {
      params.authorize?.();
      if (
        store.storePath !== params.storePath ||
        children.some(
          (child) => (parseAgentSessionKey(child.sessionKey)?.agentId ?? store.agentId) !== agentId,
        )
      ) {
        throw crossStore();
      }
      for (const { sessionKey: key, entry: child } of children) {
        if (memory) {
          family.add(key);
        }
        if (child.archivedAt !== undefined) {
          continue;
        }
        guard.targets.push({
          sessionKey: key,
          sessionId: child.sessionId,
          lifecycleRevision: child.lifecycleRevision,
        });
        checks.push(
          await prepareIdleCheck(
            {
              ...params,
              sessionKey: key,
              sessionId: child.sessionId,
              sessionKeys: [key],
              lifecycleIdentities: [key, child.sessionId],
              session: {
                ok: true,
                value: {
                  cfg,
                  entry: child,
                  agentId,
                  storePath: store.storePath,
                  canonicalKey: key,
                },
              },
            },
            physical,
            memory,
          ),
        );
      }
    },
  });
  params.authorize?.();
  assertComplete();
  params.onPrepared?.();
  return {
    idleArchive: guard,
    hasAuthoritativeWork: () => {
      assertComplete();
      return checks.some((check) => check());
    },
    handoffToMutation() {},
    release() {},
  };
}

async function prepareIdleCheck(params: SessionLifecycleParams, physical: string, memory: boolean) {
  const {
    buildSubagentSessionListReadIndex,
    hasLiveRequesterChildWait,
    hasArchiveBlockingSubagentWork,
    getSubagentChildControllerSessionKey,
  } = await import("../../agents/subagents/registry/subagent-registry-read.js");
  const { prepareSubagentSessionListReadCache } =
    await import("../../agents/subagents/registry/subagent-registry-state.js");
  const { context, sessionId, sessionKeys, agentId, storePath } = params;
  const placement = memory
    ? undefined
    : (
        await Promise.all([readLifecyclePlacement(params), prepareSubagentSessionListReadCache()])
      )[0].placement;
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
    const index = memory
      ? undefined
      : buildSubagentSessionListReadIndex(Date.now(), sessionKeys, undefined, agentId);
    return sessionKeys.some((key) => {
      const own = index?.latestRunsByChildSessionKey.get(key);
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
        (index?.countActiveDescendantRuns(key) ?? 0) > 0 ||
        index
          ?.listDescendantRunsForRequester(key)
          .some((run) => run.pauseReason === "sessions_yield")
      );
    });
  };
  const scopes = sessionId ? [...sessionKeys, sessionId] : sessionKeys;
  const worker = getWorkerInferenceSessionControl(context.workerEnvironmentService);
  const hasPlacementWork = () => {
    if (memory || !sessionId) {
      return false;
    }
    const current = context.workerSessionPlacementService?.getMany([sessionId]).get(sessionId);
    return Boolean(
      current?.turnClaim ||
      resolveWorkerPlacementArchiveRestoreError({
        context,
        key: params.sessionKey,
        placement: current,
      }),
    );
  };
  const hasAuthoritativeWork = () =>
    isSessionControllerWorkActive(storePath, params.lifecycleIdentities, agentId) ||
    hasSessionControllerQueuedWork(storePath, params.lifecycleIdentities, agentId) ||
    hasGatewaySessionAbortOwner(params) ||
    hasPlacementWork() ||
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
  if (hasAuthoritativeWork()) {
    throw new SessionLifecycleDrainError(
      errorShape(
        ErrorCodes.UNAVAILABLE,
        `Session ${params.sessionKey} is busy. Wait for active work to finish before archiving.`,
        { retryable: true },
      ),
    );
  }
  return hasAuthoritativeWork;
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
