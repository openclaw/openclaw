import { captureSessionMcpRuntimeRetirement } from "../../agents/agent-bundle-mcp-manager-cleanup.js";
import { captureExecRequestCancellation } from "../../agents/bash-process-control.js";
import type { SubagentRequestSessionOrigin } from "../../agents/subagents/registry/subagent-exec-request-ownership.js";
import { getAgentEventLifecycleGeneration } from "../../infra/agent-events.js";
import { isCurrentSessionControllerTurnInput } from "../../sessions/session-controller.context.js";
import type { ReplyOperation } from "../../sessions/session-controller.contracts.js";
import { getSessionControllerSourceIdentity } from "../../sessions/session-controller.identity.js";
import { effectMatchesSessionId } from "../../sessions/session-controller.lifecycle-projections.js";
import { captureSessionTarget } from "../../sessions/session-controller.lifecycle.js";
import type { SessionControllerInput } from "../../sessions/session-controller.mailbox.js";
import {
  isRpcSourceQueued,
  isRpcSourceRegistered,
  listRpcSourceEntries,
  listRpcSourceEntriesForSession,
  listRpcSourceEntriesForTarget,
} from "../../sessions/session-controller.rpc-sources.js";
import { getAttachedBackend } from "../../sessions/session-controller.state.js";
import { inputMatchesStopIncarnation } from "../../sessions/session-controller.stop-capture.js";
import {
  captureSessionControllerStop,
  stopSession,
  type SessionStopRequest,
  type SessionStopExecution,
} from "../../sessions/session-controller.stop.js";
import {
  isExplicitRunStopSource,
  notifySessionRunStopped,
} from "../../sessions/session-run-stopped.js";
import {
  waitForChatAbortAcknowledgment,
  waitForChatAbortTerminalPersistence,
} from "../chat-abort-lifecycle-internal.js";
import { abortChatRunById, createChatAbortSignalReason } from "../chat-abort.js";
import { sessionEventPublicationRows } from "../session-event-prepared-row.js";
import { getSessionRowProjection } from "../session-row-projection-access.js";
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
import { emitSessionsChanged } from "./session-change-event.js";

/** Resolve once at the cancellation boundary; persist captured partials only after Stop. */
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
  // Metadata failure cannot erase one unambiguous captured cancellation owner.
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
  const commands = captureExecRequestCancellation(
    {
      sessionKey: params.sessionKey,
      sessionId: params.requiredSessionId ?? params.sessionId,
      agentId: params.agentId,
    },
    acceptsRequest,
  );
  const sessionOrigin = captureSessionAbortRequestOrigin(params, acceptsRequest);
  // A lifecycle disposer must not join the source whose cleanup it is performing.
  const includesSource = (input: SessionControllerInput) =>
    params.stopSource !== "mutation" || !isCurrentSessionControllerTurnInput(input);
  // Narrow admission limits a full-session Stop to the admitted incarnation. The target carries
  // no incarnation: as an alias it would also select other chats that share that transcript id.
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
  // Membership in the chat's controller selects its sources; authority is the request's.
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
  const keepQueued = params.keepQueued === true;
  const queuedPlan = selectAuthorizedRpcSourceRuns(
    keepQueued ? [] : chatSources.filter(({ entry }) => isRpcSourceQueued(entry)),
    authority,
  );
  const {
    authorizedRuns,
    matchedRunIds: matchedActiveRunIds,
    hasUnauthorizedRuns: hasUnauthorizedActiveRuns,
    hasUnauthorizedProtectedRuns: hasUnauthorizedProtectedActiveRuns,
    hasProtectedRuns: hasProtectedActiveRuns,
  } = selectAuthorizedRpcSourceRuns(
    chatSources.filter(({ entry }) => !isRpcSourceQueued(entry)),
    authority,
  );
  const hasAuthorizedGatewayRuns =
    authorizedRuns.length > 0 || queuedPlan.authorizedRuns.length > 0;
  const isLifecycleAbort = Boolean(params.cascadeDescendants);
  const hasWorkerRun = Boolean(
    (!hasAuthorizedGatewayRuns || isLifecycleAbort) && workerCancellation?.runIds.length,
  );
  // The worker manager admits at most one active inference per session, and a
  // worker-backed turn shares its controller's runId. One exact match therefore
  // represents the only worker owner instead of inventing a second owner.
  const hasControllerRepresentedWorkerRun =
    hasWorkerRun && matchedActiveRunIds.some((runId) => workerCancellation?.runIds.includes(runId));
  const capturedTargets = [...queuedPlan.authorizedRuns, ...authorizedRuns];
  const targetByInput = new Map(capturedTargets.map((target) => [target.entry.input, target]));
  const candidates = captureSessionControllerStop({
    targets,
    resolveGatewayContext,
    ...(keepQueued ? { includeQueued: false } : {}),
  });
  const candidateInputs = candidates.inputs.filter(
    (input) => includesSource(input) && inIncarnation(input),
  );
  const candidateOperations = params.requester.participationOnly
    ? []
    : candidates.operations.filter(operationInIncarnation);
  // Native inputs and bare operations that record no owner follow the RPC sources' rule: a refused
  // one is reported as unauthorized and never selected, announced or stopped.
  const rpcInputs = new Set(listRpcSourceEntries().map(([, entry]) => entry.input));
  const refusedInputs = new Set(
    candidateInputs.filter((input) => {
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
    }),
  );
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
    (hasWorkerRun && !hasControllerRepresentedWorkerRun && !params.requester.isAdmin);
  const hasProtectedLifecycleRuns = hasProtectedActiveRuns || queuedPlan.hasProtectedRuns;
  const hasUnauthorizedProtectedOwner =
    hasUnauthorizedProtectedActiveRuns || queuedPlan.hasUnauthorizedProtectedRuns;
  const hasUnauthorizedLifecycleOwner = isLifecycleAbort && hasUnauthorizedProtectedOwner;
  const canRunLifecycleCleanup =
    !params.requester.participationOnly && !hasUnauthorizedOwner && !hasProtectedLifecycleRuns;
  // Keep ordinary chat.abort's admin worker behavior; only the injected broad
  // lifecycle path must preserve hidden or explicitly preserved Gateway runs.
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
    sessionKey: params.sessionKey,
    agentId: params.agentId,
    lifecycleRevision: session?.entry?.lifecycleRevision,
    lifecycleGeneration: getAgentEventLifecycleGeneration(),
    startedAt: session?.entry?.startedAt,
    stopReason: params.stopReason,
    assertCurrent: params.assertCurrent,
  });
  const controllerRuns = new Map<
    SessionControllerInput | ReplyOperation,
    Parameters<typeof persistSessionAbort>[0]
  >();
  // Capture direct-host identity before cancellation detaches its native backend.
  // RPC sources retain their own terminal-persistence path.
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

  // Preview the identities this prepared Stop can cancel so an explicit-stop bridge can
  // register suppression before the abort effect. The final result.runIds still records
  // only what actually committed; these are the same selected identities.
  const selectedRunIds = [
    ...new Set([
      ...capturedTargets.map(({ runId }) => runId),
      ...[...controllerRuns.values()].map(({ runId }) => runId),
      ...stopCapture.effects.flatMap((effect) => (effect.run?.runId ? [effect.run.runId] : [])),
      ...(params.requester.isAdmin && canCancelWorkerSession
        ? (workerCancellation?.runIds ?? [])
        : []),
    ]),
  ];

  let workerCancellationPersistence: Promise<string[]> | undefined;
  let stopExecution: SessionStopExecution | undefined;
  // Reentrant cancellation can revoke the next effect. Keep committed outcomes
  // available to the partial-persistence owner even when abort() then throws.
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
    // The synchronous abort owner must return before persistence settles. Observe
    // rejection now, but finish() still joins the original operation and its cause.
    void workerCancellationPersistence?.catch(() => undefined);
  };
  const abortAuthorizedRuns = () => {
    params.assertCurrent?.();
    const rpcSourceByInput = new Map(
      listRpcSourceEntries().map(([, entry]) => [entry.input, entry]),
    );
    params.onControllerTargets?.([...capturedTargets]);
    if (!hasAuthorizedGatewayRuns) {
      // A persisted session id must not bypass a matching connection or protected run owner.
      if (hasUnauthorizedOwner || hasUnauthorizedLifecycleOwner) {
        result.unauthorized = true;
        return result;
      }
    }
    const onCancelled: NonNullable<SessionStopRequest["onCancelled"]> = (target) => {
      for (const retirement of mcpRetirements.get(target) ?? []) {
        const closing = retirement.retire(() => {});
        terminalWrites.push(closing);
        void closing.catch(() => undefined);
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
        // Channel input has no Gateway source but may carry its accepted protocol run id.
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
      if (!result.unauthorized && !result.error) {
        params.assertCurrent?.();
        if (
          params.requester.isAdmin &&
          canCancelWorkerSession &&
          workerCancellation?.runIds.length
        ) {
          cancelWorker();
        }
        // Newly stopped commands name the runs that started them, so the reply is never
        // aborted with an empty run list; a repeat Stop finds them already cancelled.
        if (commands.cancel()) {
          commands.requestRunIds.forEach(recordRun);
        }
      }
    };
    const isCommandStop = isExplicitRunStopSource(params.stopSource);
    if (!params.hookContext && isCommandStop) {
      throw new Error(`Stop source ${params.stopSource} requires command hook context`);
    }
    // Accepted Stop with confirmed authority. The notification never precedes this gate, so a
    // rejected Stop announces nothing.
    if (params.announceRunStopped === true && isExplicitRunStopSource(params.stopSource)) {
      notifySessionRunStopped({
        source: params.stopSource,
        sessions: [{ agentId: params.agentId, sessionKey: params.sessionKey }],
        runIds: selectedRunIds,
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
  const hasOtherWork =
    matchedActiveRunIds.some((runId) => runId !== selectedRunId) ||
    queuedPlan.matchedRunIds.some((runId) => runId !== selectedRunId) ||
    stopCapture.effects.some((effect) => effect.run?.runId !== selectedRunId) ||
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
    async finish() {
      let stopFailure: unknown;
      try {
        await stopExecution?.completed;
      } catch (error) {
        // Cancellation can commit for an earlier exact target before authority
        // revocation blocks a later one. Preserve the committed target's output.
        stopFailure = error;
      }
      const abortedRunIds = new Set(result.runIds);
      const [worker, terminal, exec] = await waitForChatAbortAcknowledgment(
        Promise.allSettled([
          workerCancellationPersistence,
          Promise.all([
            ...terminalWrites,
            ...capturedTargets
              .filter(({ runId }) => abortedRunIds.has(runId))
              .map(({ entry }) => waitForChatAbortTerminalPersistence(entry)),
          ]),
          commands.settle(),
        ]),
      );

      const failures = new Set<unknown>();
      if (stopFailure !== undefined) {
        failures.add(stopFailure);
      }
      for (const settled of [worker, terminal, exec]) {
        if (settled.status === "rejected") {
          failures.add(settled.reason);
        }
      }
      if (params.session && !params.session.ok) {
        failures.add(params.session.error);
      }
      if (failures.size > 0) {
        const errors = [...failures];
        throw errors.length === 1
          ? errors[0]
          : new AggregateError(errors, "Chat cancellation persistence failed");
      }
      const projection = getSessionRowProjection(params.context);
      if (
        stopExecution &&
        !result.aborted &&
        !result.unauthorized &&
        !result.error &&
        !selectedRunId &&
        params.stopSource === "client-session" &&
        params.announceRunStopped &&
        session &&
        projection
      ) {
        await sessionEventPublicationRows(projection).withPreparedExactRows(
          () => [{ key: session.canonicalKey, agentId: session.agentId }],
          (rows) => {
            params.assertCurrent?.();
            emitSessionsChanged(
              params.context,
              {
                sessionKey: session.canonicalKey,
                sessionId: session.entry?.sessionId,
                agentId: session.agentId,
                reason: "abort",
              },
              { preparedPublication: true, sessionRows: rows, accessChanged: false },
            );
          },
          { includeAncestors: true },
        );
      }
    },
  };
}
