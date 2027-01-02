import {
  captureSessionMcpRuntimeRetirement,
  startSessionMcpRuntimeRetirement,
} from "../../agents/agent-bundle-mcp-manager-cleanup.js";
import { captureExecRequestCancellation } from "../../agents/bash-process-control.js";
import type { SubagentRequestSessionOrigin } from "../../agents/subagents/registry/subagent-exec-request-ownership.js";
import { getAgentEventLifecycleGeneration } from "../../infra/agent-events.js";
import { throwCollectedErrors } from "../../infra/error-graph-internal.js";
import { matchesExecRequestTurn } from "../../infra/exec-request-context.js";
import { isCurrentSessionControllerTurnInput } from "../../sessions/session-controller.context.js";
import type { ReplyOperation } from "../../sessions/session-controller.contracts.js";
import { getSessionControllerSourceIdentity } from "../../sessions/session-controller.identity.js";
import { effectMatchesSessionId } from "../../sessions/session-controller.lifecycle-projections.js";
import { captureSessionTarget } from "../../sessions/session-controller.lifecycle.js";
import {
  getExistingSessionControllerMailbox,
  isSessionControllerSourceQueued,
  type SessionControllerInput,
} from "../../sessions/session-controller.mailbox.js";
import {
  getRpcSourceIdentity,
  isRpcSourceQueued,
  isRpcSourceRegistered,
  saveQueuedAgentStops,
  listRpcSourceEntries,
  listRpcSourceEntriesForSession,
  listRpcSourceEntriesForTarget,
} from "../../sessions/session-controller.rpc-sources.js";
import { getAttachedBackend } from "../../sessions/session-controller.state.js";
import {
  inputMatchesStopIncarnation,
  isPreparingAgentInput,
} from "../../sessions/session-controller.stop-capture.js";
import {
  captureSessionControllerStop,
  stopSession,
  type SessionStopRequest,
  type SessionStopExecution,
} from "../../sessions/session-controller.stop.js";
import { captureWaitingRestartTurns } from "../../sessions/session-restart-waiting-turns.js";
import {
  isExplicitRunStopSource,
  notifySessionRunStopped,
} from "../../sessions/session-run-stopped.js";
import { isRequestedChatStop } from "../chat-abort-diagnostics.js";
import {
  waitForChatAbortAcknowledgment,
  waitForChatAbortTerminalPersistence,
  waitForUserStopPersistence,
} from "../chat-abort-lifecycle-internal.js";
import { abortChatRunById, createChatAbortSignalReason } from "../chat-abort.js";
import { SENDER_WITHOUT_PROFILE } from "../queued-chat-input-admission.js";
import { captureGatewayScopeMatcher } from "../session-runtime-scope.js";
import type { WorkerInferenceCancellation } from "../worker-environments/inference-control-internal.js";
import {
  bindChatAbortManagedSession,
  canRequesterAbortChatRun,
  captureSessionAbortRequestOrigin,
  inputStartedBy,
  selectAuthorizedRpcSourceRuns,
} from "./chat-abort-authorization.js";
import type { ChatSessionAbortParams, ChatSessionAbortResult } from "./chat-abort-runtime.types.js";
import { createSessionAbortPersistence } from "./session-abort-persistence.js";

export function prepareChatSessionAbort(
  params: ChatSessionAbortParams,
  workerCancellation: WorkerInferenceCancellation | undefined,
  selectedRunId?: string,
) {
  const requester = bindChatAbortManagedSession(params.requester, params.session);
  const sessionKeys = [params.sessionKey, ...(params.sessionKeyAliases ?? [])];
  const session = params.session?.ok ? params.session.value : undefined;
  const resolveGatewayContext = params.context.resolveGatewayContext;
  const matchesGateway = captureGatewayScopeMatcher(resolveGatewayContext);
  const sourceStores = new Set(
    listRpcSourceEntriesForSession({
      sessionKeys,
      sessionIds: [params.sessionId],
      agentId: params.agentId,
      defaultAgentId: params.defaultAgentId,
    }).flatMap(({ entry }) =>
      matchesGateway(entry.input) && entry.input.target ? [entry.input.target.storeScope] : [],
    ),
  );
  const storePath =
    params.controllerTargets?.[0]?.storeScope ??
    session?.storePath ??
    (sourceStores.size === 1 ? sourceStores.values().next().value : undefined);
  const acceptsRequest: SubagentRequestSessionOrigin["acceptsRequest"] = (identity) =>
    canRequesterAbortChatRun(
      {
        requester: { connectionId: identity.ownerConnId, deviceId: identity.ownerDeviceId },
        initiatingPersonalOperator: identity.initiatingPersonalOperator,
      },
      requester,
    ) &&
    (params.includeProtectedRuns === true ||
      (identity.controlUiVisible !== false &&
        !(params.preserveSideRuns && identity.turnKind === "btw")));
  const includesUnboundActions =
    params.stopSource === "client-session" || params.stopSource === "channel-user";
  const isCommandStop = isExplicitRunStopSource(params.stopSource);
  const isLifecycleAbort = Boolean(params.cascadeDescendants);
  const keepQueued = params.keepQueued === true;
  const clearWaitingQueue =
    params.stopSource !== "client-run" && isCommandStop && isLifecycleAbort && !keepQueued;
  const waitingTurns = captureWaitingRestartTurns(
    {
      sessionKeys: isCommandStop || selectedRunId !== undefined ? sessionKeys : [],
      runId: isCommandStop ? undefined : selectedRunId,
      clearQueued: clearWaitingQueue,
      agentId: params.agentId,
      storePath: session?.readSource?.path ?? params.controllerTargets?.[0]?.physicalStorePath,
      sessionId: params.requiredSessionId ?? params.sessionId,
    },
    resolveGatewayContext,
  );
  const sessionOrigin = captureSessionAbortRequestOrigin(params, acceptsRequest);
  const includesSource = (input: SessionControllerInput) =>
    params.stopSource !== "mutation" || !isCurrentSessionControllerTurnInput(input);
  const inIncarnation = (input: SessionControllerInput) =>
    inputMatchesStopIncarnation(input, params.requiredSessionId);
  const operationInIncarnation = (operation: ReplyOperation) =>
    params.requiredSessionId === undefined || operation.hasOwnedSessionId(params.requiredSessionId);
  const targets =
    params.controllerTargets ??
    (storePath
      ? [
          captureSessionTarget({
            storeScope: storePath,
            sessionKey: params.sessionKey,
            aliases: params.sessionKeyAliases,
            agentId: params.agentId,
          }),
        ]
      : []);
  const chatSources = [
    ...new Map(
      targets
        .flatMap((target) => listRpcSourceEntriesForTarget(target))
        .filter(
          ([, entry]) =>
            matchesGateway(entry.input) &&
            includesSource(entry.input) &&
            inIncarnation(entry.input),
        )
        .map(([runId, entry]) => [entry, { runId, entry }]),
    ).values(),
  ];
  const authority = {
    requester,
    preserveSideRuns: params.preserveSideRuns,
    includeProtectedRuns: params.includeProtectedRuns,
  };
  const queuedSources = chatSources.filter(
    ({ entry }) => isRpcSourceQueued(entry) && !isPreparingAgentInput(entry.input),
  );
  const queuedPlan = selectAuthorizedRpcSourceRuns(keepQueued ? [] : queuedSources, authority);
  const {
    authorizedRuns,
    matchedRunIds: matchedActiveRunIds,
    hasUnauthorizedRuns: hasUnauthorizedActiveRuns,
    hasUnauthorizedProtectedRuns: hasUnauthorizedProtectedActiveRuns,
    hasProtectedRuns: hasProtectedActiveRuns,
  } = selectAuthorizedRpcSourceRuns(
    chatSources.filter(
      ({ entry }) =>
        !isRpcSourceQueued(entry) ||
        isPreparingAgentInput(entry.input) ||
        (keepQueued && entry.adapter.foregroundInput && entry.input.phase === "preparing"),
    ),
    authority,
  );
  const hasAuthorizedGatewayRuns =
    authorizedRuns.length > 0 || queuedPlan.authorizedRuns.length > 0;
  const hasWorkerRun = Boolean(
    (!hasAuthorizedGatewayRuns || isLifecycleAbort) && workerCancellation?.runIds.length,
  );
  const hasControllerRepresentedWorkerRun =
    hasWorkerRun && matchedActiveRunIds.some((runId) => workerCancellation?.runIds.includes(runId));
  const capturedTargets = [...queuedPlan.authorizedRuns, ...authorizedRuns];
  const targetByInput = new Map(capturedTargets.map((target) => [target.entry.input, target]));
  const commands = captureExecRequestCancellation(
    {
      sessionKey: params.sessionKey,
      sessionId:
        params.requiredSessionId ??
        (params.stopSource === "operator-revocation" ? params.sessionId : undefined),
      agentId: params.agentId,
    },
    (identity) =>
      (identity.sessionId !== undefined ||
        params.sessionId === undefined ||
        (includesUnboundActions && identity.sessionAction === true)) &&
      acceptsRequest(identity) &&
      !(
        keepQueued &&
        queuedSources.some(({ runId, entry }) => {
          if (targetByInput.has(entry.input)) {
            return false;
          }
          const queued = getRpcSourceIdentity(entry);
          return (
            matchesExecRequestTurn(identity, { runId, sessionId: queued.sessionId }) &&
            queued.storePath === identity.storePath
          );
        })
      ),
  );
  const candidates = captureSessionControllerStop({
    targets,
    resolveGatewayContext,
    ...(keepQueued ? { includeQueued: false } : {}),
  });
  const candidateInputs = candidates.inputs.filter(
    (input) =>
      includesSource(input) &&
      inIncarnation(input) &&
      (!keepQueued || !isSessionControllerSourceQueued(input) || isPreparingAgentInput(input)),
  );
  const candidateOperations = params.requester.participationOnly
    ? []
    : candidates.operations.filter(operationInIncarnation);
  const rpcInputs = new Set(listRpcSourceEntries().map(([, entry]) => entry.input));
  const refusesStop = (input: SessionControllerInput) => {
    const adapter = input.sourceAdapter;
    return (
      !rpcInputs.has(input) &&
      !adapter?.requester?.deviceId &&
      !adapter?.requester?.connectionId &&
      !(
        params.includeProtectedRuns !== true &&
        (adapter?.controlUiVisible === false ||
          (params.preserveSideRuns && adapter?.turnKind === "btw"))
      ) &&
      !canRequesterAbortChatRun(
        {
          requester: adapter?.requester,
          initiatingPersonalOperator: inputStartedBy(input, adapter),
        },
        requester,
      )
    );
  };
  const refusedInputs = new Set(candidateInputs.filter(refusesStop));
  const isBareOperation = (operation: ReplyOperation) =>
    !candidates.inputs.some((input) => input.claim?.operation === operation);
  const canStopOperation = (operation: ReplyOperation) =>
    !isBareOperation(operation) || canRequesterAbortChatRun({}, requester);
  const refusedOperations = new Set(
    candidateOperations.filter((operation) => !canStopOperation(operation)),
  );
  const hasUnauthorizedOwner =
    hasUnauthorizedActiveRuns ||
    queuedPlan.hasUnauthorizedRuns ||
    refusedInputs.size > 0 ||
    refusedOperations.size > 0 ||
    waitingTurns.turns.some(() => !canRequesterAbortChatRun({}, requester)) ||
    (hasWorkerRun && !hasControllerRepresentedWorkerRun && !params.requester.isAdmin);
  const hasProtectedLifecycleRuns = hasProtectedActiveRuns || queuedPlan.hasProtectedRuns;
  const hasUnauthorizedProtectedOwner =
    hasUnauthorizedProtectedActiveRuns || queuedPlan.hasUnauthorizedProtectedRuns;
  const hasUnauthorizedLifecycleOwner = isLifecycleAbort && hasUnauthorizedProtectedOwner;
  const canRunLifecycleCleanup =
    !params.requester.participationOnly && !hasUnauthorizedOwner && !hasProtectedLifecycleRuns;
  const canCancelWorkerSession = !isLifecycleAbort || !hasProtectedLifecycleRuns;
  const controllerStop = captureSessionControllerStop({
    pendingCaptures: [candidates],
    inputs: candidateInputs.filter((input) => !refusedInputs.has(input)),
    operations: candidateOperations.filter((operation) => !refusedOperations.has(operation)),
    effects: canRunLifecycleCleanup
      ? candidates.effects.filter(
          (effect) =>
            effect.run !== undefined &&
            acceptsRequest(effect.run) &&
            effectMatchesSessionId(effect.effect, params.requiredSessionId),
        )
      : [],
  });
  const stopCapture = captureSessionControllerStop({
    pendingCaptures: canRunLifecycleCleanup ? [controllerStop] : [],
    inputs: [...targetByInput.keys(), ...(controllerStop?.inputs ?? [])],
    operations: controllerStop?.operations,
    effects: controllerStop.effects,
  });
  const mcpRetirements = new Map(
    (params.announceRunStopped ? [...stopCapture.activeInputs, ...stopCapture.operations] : []).map(
      (target) => {
        const operation = "instance" in target ? target.claim?.operation : target;
        const sessionIds = operation
          ? [...operation.captureOwnedSessionIds()]
          : "instance" in target
            ? [getSessionControllerSourceIdentity(target).sessionId]
            : [];
        return [
          target,
          sessionIds.flatMap(
            (sessionId) => captureSessionMcpRuntimeRetirement({ sessionId }) ?? [],
          ),
        ] as const;
      },
    ),
  );
  const terminalWrites: Promise<unknown>[] = [];
  const persistSessionAbort = createSessionAbortPersistence({
    chatRunState: params.context.chatRunState,
    stopRequested: isRequestedChatStop(params.diagnosticReason),
    sessionKey: params.sessionKey,
    agentId: params.agentId,
    lifecycleRevision: session?.entry?.lifecycleRevision,
    lifecycleGeneration: getAgentEventLifecycleGeneration(),
    stopReason: params.stopReason,
    assertCurrent: params.assertCurrent,
  });
  const controllerRuns = new Map<
    SessionControllerInput | ReplyOperation,
    Parameters<typeof persistSessionAbort>[0]
  >();
  for (const target of [...stopCapture.activeInputs, ...stopCapture.operations]) {
    const operation = "instance" in target ? target.claim?.operation : target;
    if (
      !operation ||
      capturedTargets.some(({ entry }) => entry.input.claim?.operation === operation)
    ) {
      continue;
    }
    const runId = getAttachedBackend(operation)?.runId;
    if (runId) {
      controllerRuns.set(target, {
        runId,
        sessionId: operation.sessionId,
        startedAtMs: operation.startedAtMs,
      });
    }
  }

  const selectedRunIds = [
    ...new Set([
      ...capturedTargets.map(({ runId }) => runId),
      ...[...controllerRuns.values()].map(({ runId }) => runId),
      ...stopCapture.effects.flatMap((effect) => (effect.run?.runId ? [effect.run.runId] : [])),
      ...waitingTurns.runIds,
      ...(params.requester.isAdmin && canCancelWorkerSession
        ? (workerCancellation?.runIds ?? [])
        : []),
    ]),
  ];

  let workerCancellationPersistence: Promise<string[]> | undefined;
  let stopExecution: SessionStopExecution | undefined;
  const failures = new Set<unknown>();
  const result: ChatSessionAbortResult = { aborted: false, runIds: [], unauthorized: false };
  const recordRun = (runId: string) => {
    result.aborted = true;
    if (!result.runIds.includes(runId)) {
      result.runIds.push(runId);
    }
  };
  const cancelWorker = () => {
    workerCancellationPersistence = workerCancellation?.cancel({
      assertCurrent: params.assertCurrent,
      onCancelled: recordRun,
    });
    void workerCancellationPersistence?.catch(() => undefined);
  };
  const abortAuthorizedRuns = () => {
    params.assertCurrent?.();
    const rpcSourceByInput = new Map(
      listRpcSourceEntries().map(([, entry]) => [entry.input, entry]),
    );
    params.onControllerTargets?.([...capturedTargets]);
    if (!hasAuthorizedGatewayRuns) {
      if (hasUnauthorizedOwner || hasUnauthorizedLifecycleOwner) {
        result.unauthorized = true;
        return result;
      }
    }
    const waitingSends = targets
      .flatMap(
        (target) => getExistingSessionControllerMailbox(target.sessionKey, target)?.entries ?? [],
      )
      .filter(
        (input) =>
          input.sentByChat &&
          !rpcInputs.has(input) &&
          isSessionControllerSourceQueued(input) &&
          matchesGateway(input) &&
          inIncarnation(input),
      );
    const waiting = [
      ...queuedSources.flatMap(({ entry }) =>
        entry.adapter.kind === "agent" && !entry.input.sentByChat ? [] : [entry.input],
      ),
      ...waitingSends,
    ].filter((input) => !targetByInput.has(input));
    const pausesOnlyFor =
      requester.isAdmin || requester.sessionAuthority
        ? undefined
        : requester.personalAuthority?.profileId;
    const held = waiting.filter((input) => {
      const initiatingPersonalOperator = inputStartedBy(input);
      return pausesOnlyFor && initiatingPersonalOperator
        ? initiatingPersonalOperator.profileId === pausesOnlyFor
        : canRequesterAbortChatRun(
            { requester: input.sourceAdapter?.requester, initiatingPersonalOperator },
            requester,
          );
    });
    if (
      pausesOnlyFor ||
      (held.length === waiting.length && (held.length || canRequesterAbortChatRun({}, requester)))
    ) {
      const holdsSendersWithoutProfile =
        canRequesterAbortChatRun({}, requester) &&
        waiting.every((input) => inputStartedBy(input) || held.includes(input));
      params.onStopAuthorized?.(
        held,
        pausesOnlyFor
          ? [pausesOnlyFor, ...(holdsSendersWithoutProfile ? [SENDER_WITHOUT_PROFILE] : [])]
          : undefined,
      );
    }
    const onCancelled: NonNullable<SessionStopRequest["onCancelled"]> = (target) => {
      for (const retirement of mcpRetirements.get(target) ?? []) {
        startSessionMcpRuntimeRetirement(retirement);
      }
      const source = "instance" in target ? targetByInput.get(target) : undefined;
      const controllerRun = controllerRuns.get(target);
      if (source) {
        recordRun(source.runId);
      } else if (controllerRun) {
        recordRun(controllerRun.runId);
        const persistence = persistSessionAbort(controllerRun);
        terminalWrites.push(persistence);
        void persistence.catch(() => undefined);
      } else if ("instance" in target && target.protocolRunId) {
        recordRun(target.protocolRunId);
      } else {
        result.aborted = true;
      }
    };
    const cancelInput: NonNullable<SessionStopRequest["cancelInput"]> = (input, cancel, queued) => {
      const target = targetByInput.get(input);
      if (!target) {
        if (!controllerStop.inputs.includes(input) && !(queued && canRunLifecycleCleanup)) {
          return false;
        }
        params.assertCurrent?.();
        if (!inIncarnation(input)) {
          return false;
        }
        const source = rpcSourceByInput.get(input);
        const adapter = source ? source.adapter : input.sourceAdapter;
        if (
          (source && !isRpcSourceRegistered(source)) ||
          (params.includeProtectedRuns !== true &&
            (adapter?.controlUiVisible === false ||
              (params.preserveSideRuns && adapter?.turnKind === "btw"))) ||
          !canRequesterAbortChatRun(
            {
              requester: adapter?.requester,
              initiatingPersonalOperator: inputStartedBy(input, adapter),
            },
            requester,
          )
        ) {
          return false;
        }
        return cancel();
      }
      const { runId, entry } = target;
      if (!isRpcSourceRegistered(entry)) {
        return false;
      }
      return abortChatRunById(params.ops, {
        runId,
        expectedEntry: entry,
        cancel,
        assertCurrent: params.assertCurrent,
        stopReason: params.stopReason,
        diagnosticReason: params.diagnosticReason,
        onAbortCommitted: () => recordRun(runId),
      }).aborted;
    };
    const afterParent = () => {
      params.onSessionQueueClearApplied?.();
      if (!result.unauthorized && !result.error) {
        params.assertCurrent?.();
        if (
          params.requester.isAdmin &&
          canCancelWorkerSession &&
          workerCancellation?.runIds.length
        ) {
          cancelWorker();
        }
        if (commands.cancel()) {
          result.aborted = true;
          commands.requestRunIds.forEach(recordRun);
        }
        if (
          !hasUnauthorizedOwner &&
          waitingTurns.stop(
            clearWaitingQueue
              ? { clearQueued: true, assertCurrent: params.assertCurrent }
              : {
                  runId:
                    params.stopSource === "client-run" && !isOtherRun(params.runId)
                      ? selectedRunId
                      : undefined,
                },
          )
        ) {
          result.aborted = true;
          waitingTurns.runIds.forEach(recordRun);
        }
      }
    };
    if (!params.hookContext && isCommandStop) {
      throw new Error(`Stop source ${params.stopSource} requires command hook context`);
    }
    if (params.announceRunStopped === true && isExplicitRunStopSource(params.stopSource)) {
      notifySessionRunStopped({
        source: params.stopSource,
        sessions: [{ agentId: params.agentId, sessionKey: params.sessionKey }],
        runIds: selectedRunIds,
        wholeChat: !params.requester.participationOnly && !hasUnauthorizedOwner,
        keptQueued: keepQueued,
      });
    }
    const stopRequest = {
      capture: stopCapture,
      assertCurrent: params.assertCurrent,
      reason: createChatAbortSignalReason(params.stopReason, params.diagnosticReason),
      hookContext: params.hookContext,
      onCancelled,
      onEffectCancelled: (effect) => {
        recordRun(effect.run.runId);
        const persistence = persistSessionAbort(effect.run);
        terminalWrites.push(persistence);
        void persistence.catch(() => undefined);
      },
      cancelInput,
      cancelOperation: (operation, cancel) => {
        if (
          !canRunLifecycleCleanup ||
          !canStopOperation(operation) ||
          !operationInIncarnation(operation)
        ) {
          return false;
        }
        params.assertCurrent?.();
        return cancel();
      },
      afterParent,
    } satisfies Omit<SessionStopRequest, "source" | "mutation">;
    stopExecution =
      params.stopSource === "mutation"
        ? stopSession({
            ...stopRequest,
            source: params.stopSource,
            mutation: { cancelQueued: true, stopChildren: false },
            cause: params.diagnosticReason,
          })
        : stopSession({ ...stopRequest, source: params.stopSource });
    return result;
  };
  const isOtherRun = (runId: string | undefined) => runId !== selectedRunId;
  const hasOtherWork =
    waitingTurns.turns.some((turn) => isOtherRun(turn.runId)) ||
    matchedActiveRunIds.some(isOtherRun) ||
    queuedPlan.matchedRunIds.some(isOtherRun) ||
    stopCapture.effects.some((effect) => isOtherRun(effect.run?.runId)) ||
    (hasWorkerRun && (!selectedRunId || !workerCancellation?.runIds.includes(selectedRunId)));
  return {
    canCascade: canRunLifecycleCleanup && !hasUnauthorizedLifecycleOwner,
    hasOtherWork,
    acceptsRequest,
    commands,
    sessionOrigin,
    selectedRunIds,
    result,
    abort: abortAuthorizedRuns,
    async stop() {
      if (!isExplicitRunStopSource(params.stopSource)) {
        return abortAuthorizedRuns();
      }
      return await saveQueuedAgentStops(
        targetByInput.keys(),
        (unsaved) => {
          unsaved.forEach((error) => failures.add(error));
          return abortAuthorizedRuns();
        },
        params.assertCurrent,
        recordRun,
      );
    },
    async finish() {
      params.markPhase?.("stopSettlement");
      try {
        await stopExecution?.completed;
      } catch (error) {
        failures.add(error);
      }
      params.markPhase?.("terminalPersistence");
      const abortedRunIds = new Set(result.runIds);
      const explicitStop = isExplicitRunStopSource(params.stopSource);
      const [worker, terminal, exec, waiting] = await waitForChatAbortAcknowledgment(
        Promise.allSettled([
          workerCancellationPersistence,
          Promise.all(
            [
              ...terminalWrites,
              ...capturedTargets
                .filter(({ runId }) => abortedRunIds.has(runId))
                .map(({ entry }) => waitForChatAbortTerminalPersistence(entry)),
            ].map((write) => (explicitStop ? waitForUserStopPersistence(write) : write)),
          ),
          commands.settle(),
          waitingTurns.settle(),
        ]),
      );

      for (const settled of [worker, terminal, exec, waiting]) {
        if (settled.status === "rejected") {
          failures.add(settled.reason);
        }
      }
      if (params.session && !params.session.ok) {
        failures.add(params.session.error);
      }
      throwCollectedErrors([...failures], "Chat cancellation persistence failed");
    },
  };
}
