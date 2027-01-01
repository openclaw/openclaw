import {
  GATEWAY_CLIENT_CAPS,
  isNativeAppUiClient,
  hasGatewayClientCap,
} from "../../../packages/gateway-protocol/src/client-info.js";
import { ErrorCodes } from "../../../packages/gateway-protocol/src/index.js";
import { getAdmittedRunDelegatedAuthority } from "../../agents/admitted-run-context.js";
import {
  buildAgentRunTerminalOutcome,
  type AgentRunTerminalOutcome,
} from "../../agents/agent-run-terminal-outcome.js";
import { modelRunOutputObservers } from "../../agents/model-run-output-observers.js";
import {
  createPreparedModelRuntimeSnapshotBorrow,
  withPreparedModelRuntimePluginGenerationScope,
} from "../../agents/prepared-model-runtime-generation-scope.js";
import { PreparedModelRuntimePublicationSupersededError } from "../../agents/prepared-model-runtime.errors.js";
import { resolveIngressWorkspaceOverrideForSessionRun } from "../../agents/spawned-context.js";
import { getSubagentRunsForChildSession } from "../../agents/subagents/registry/subagent-registry-memory.js";
import { runWithAgentWorkspaceReadiness } from "../../agents/workspace-readiness.js";
import {
  resolveReplySourceTurnId,
  setChannelSourceTurnId,
} from "../../auto-reply/reply/source-turn-id.js";
import {
  getSessionActorStorageBinding,
  runWithSessionActorStorage,
} from "../../config/sessions/session-actor-storage-binding.js";
import { isAbortError } from "../../infra/abort-signal.js";
import { assertAgentRunLifecycleGenerationCurrent } from "../../infra/agent-events.js";
import { getAgentRunContext } from "../../infra/agent-run-registry.js";
import { runWithSubagentDiagnostics } from "../../infra/diagnostic-events.js";
import { adoptExecRequestSession } from "../../infra/exec-request-context.js";
import { runWithMainThreadTaskStep } from "../../infra/main-thread-stall.js";
import { PluginRuntimeCloseCompletedError } from "../../plugins/runtime-close-error.js";
import { bindGatewayContextResolver } from "../../plugins/runtime/gateway-request-scope.js";
import { retainGatewayRootWorkAdmissionContinuation } from "../../process/gateway-work-admission.js";
import { withSessionTurn } from "../../sessions/session-controller.admission.js";
import { runWithSessionControllerCleanup } from "../../sessions/session-controller.cleanup-context.js";
import { withSessionControllerSource } from "../../sessions/session-controller.context.js";
import { trackSessionControllerSourceWork } from "../../sessions/session-controller.mailbox.js";
import {
  getRpcSourceIdentity,
  getRpcSourceLifecycleGeneration,
  isRpcSourceRegistered,
  updateRpcSourceSessionId,
} from "../../sessions/session-controller.rpc-sources.js";
import { readWithdrawnUserTurnInputId } from "../../sessions/user-turn-transcript-admission.js";
import { completeUserTurnProcessing } from "../../sessions/user-turn-transcript-processing.js";
import { withCurrentUserTurnInput } from "../../sessions/user-turn-transcript-runtime-context.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { INTERNAL_MESSAGE_CHANNEL, isOperatorUiClient } from "../../utils/message-channel.js";
import { discardPreparedInboundMedia } from "../chat-attachments.js";
import { errorShapeFromError } from "../error-shape.js";
import { createAgentRunModelSelectionHandler } from "../server-methods/agent-run-model-selection.js";
import { resolveSessionRuntimeCwd } from "../server-methods/agent-session-reset.js";
import { isDirectGatewayUserClient } from "../server-methods/cron-creator-authority-admission.js";
import { resolveChatSendCallerContext } from "../server-methods/gateway-client-identity.js";
import { emitSessionsChanged } from "../server-methods/session-change-event.js";
import { prepareSessionWorkspaceForRun } from "../server-methods/session-create-project.js";
import { reactivateCompletedSubagentSession } from "../session-subagent-reactivation.js";
import { prepareGatewaySkillAuthoring } from "../skill-library-authoring.js";
import { captureGatewayUiCommandTarget } from "../ui-command-target.js";
import { buildAbortedAgentPayload, setGatewayDedupeEntries } from "./agent-dedupe.js";
import {
  adoptLeasedRuntimeGeneration,
  yieldAfterAgentAcceptedAck,
} from "./agent-handler-helpers.js";
import { captureAgentJobSession } from "./agent-job.js";
import { createAgentRunDiagnostics } from "./agent-run-diagnostics.js";
import { withAgentRunDispatchExecutionIdentity } from "./agent-run-dispatch-execution-identity.js";
import { projectWithdrawnAgentInput } from "./agent-run-dispatch-outcome.js";
import { prepareAgentRunExecutionIdentityFacts } from "./agent-run-execution-lineage.js";
import type { StartAgentRunExecutionParams } from "./agent-run-execution-types.js";
import { dispatchAgentRunWithMedia } from "./agent-run-media.js";
import {
  resolveGatewayPluginSubagentToolPolicy,
  settleUnstartedGatewayFollowup,
} from "./agent-run-subagent.js";
import {
  annotateAgentRunUserTurnPrompt,
  finalizePreparedAgentRunUserTurn,
  releasePreparedAgentRunUserTurn,
} from "./agent-run-user-turn.js";

export async function startAgentRunExecution(params: StartAgentRunExecutionParams): Promise<void> {
  const input = params.prepared.activeRunAbort.entry?.input;
  const cleanup = createDeferredCore();
  if (input) {
    trackSessionControllerSourceWork(input, cleanup.promise);
  }
  const run = () =>
    runWithAgentWorkspaceReadiness(undefined, () => executeAgentRun(params, cleanup.resolve));
  await runWithMainThreadTaskStep("agent.run", () =>
    runWithSessionControllerCleanup(() =>
      input ? withSessionControllerSource(input, run) : run(),
    ),
  );
  cleanup.resolve();
}

async function executeAgentRun(
  params: StartAgentRunExecutionParams,
  acknowledgeCleanup: () => void,
): Promise<void> {
  const { prepared } = params;
  let deliverFinal: (() => void) | undefined;
  const deferFinal = (...args: Parameters<typeof params.io.emitFinal>) => {
    deliverFinal = () => params.io.emitFinal(...args);
  };
  const diagnostics = createAgentRunDiagnostics(
    params.resolvedSessionKey,
    params.sessionEntry?.incognito,
    params.context.logGateway,
  );
  const captureJobSession = () =>
    captureAgentJobSession(
      prepared.activeRunAbort.entry
        ? {
            ...getRpcSourceIdentity(prepared.activeRunAbort.entry),
            lifecycleGeneration: getRpcSourceLifecycleGeneration(prepared.activeRunAbort.entry),
          }
        : {
            sessionKey: params.resolvedSessionKey,
            sessionId: params.resolvedSessionId,
            agentId: params.activeSessionAgentId,
            lifecycleGeneration: params.lifecycleGeneration,
          },
    );
  let unpersistedOffloadedRefs = prepared.unpersistedOffloadedRefs;
  const releaseGatewayRootContinuation = retainGatewayRootWorkAdmissionContinuation() ?? undefined;
  let dispatched = false;
  let executionSettled = false;
  let runtimeDisposed = false;
  if (params.io.emitModelOutput) {
    modelRunOutputObservers.set(prepared.operationalRunInstance, params.io.emitModelOutput);
  }
  try {
    await using runtimeResources = {
      stack: new AsyncDisposableStack(),
      async [Symbol.asyncDispose]() {
        try {
          await this.stack.disposeAsync();
          runtimeDisposed = true;
        } catch (error) {
          runtimeDisposed = error instanceof PluginRuntimeCloseCompletedError;
          throw error;
        }
      },
    };
    let preparedModelRuntimeLease = runtimeResources.stack.use(prepared.preparedModelRuntimeLease);
    let replyDispatchRuntime = prepared.replyDispatchRuntime;
    let workspaceOverride = prepared.workspaceOverride;
    let leaseActive = true;
    let snapshotBorrow: ReturnType<typeof createPreparedModelRuntimeSnapshotBorrow> | undefined;
    const { entry: abortEntry, controller: abortController } = prepared.activeRunAbort;
    const operationalRunInstance = prepared.operationalRunInstance;
    const sessionKey = abortEntry && getRpcSourceIdentity(abortEntry).sessionKey;
    const admittedRunIdentity = abortEntry
      ? {
          controller: abortController,
          operationalRunInstance,
          lifecycleGeneration: params.lifecycleGeneration,
          sessionKey: getRpcSourceIdentity(abortEntry).sessionKey,
        }
      : undefined;
    const assertSettlementCurrent = () => {
      params.assertGatewayLifetimeCurrent?.();
      assertAgentRunLifecycleGenerationCurrent(params.lifecycleGeneration);
      if (
        !leaseActive ||
        (prepared.activeRunAbort.registered &&
          prepared.activeGatewayWorkAdmission?.isActive() === false)
      ) {
        throw new Error("Agent settlement no longer owns this Gateway run");
      }
    };
    const assertDispatchCurrent = () => {
      params.assertGatewayLifetimeCurrent?.();
      params.executionSource?.();
      abortController.signal.throwIfAborted();
      assertAgentRunLifecycleGenerationCurrent(params.lifecycleGeneration);
      if (
        !leaseActive ||
        (prepared.activeRunAbort.registered &&
          (prepared.activeGatewayWorkAdmission?.isActive() === false ||
            !abortEntry ||
            !isRpcSourceRegistered(abortEntry) ||
            abortEntry.input.abortSignal !== abortController.signal ||
            abortEntry.adapter.operationalRunInstance !== operationalRunInstance ||
            getRpcSourceLifecycleGeneration(abortEntry) !== params.lifecycleGeneration ||
            getRpcSourceIdentity(abortEntry).sessionKey !== sessionKey ||
            abortEntry.input.retirementRequested))
      ) {
        throw new Error("agent dispatch no longer owns this Gateway run");
      }
    };
    // The pending input temporarily supplies its own actor during dispatch. Settlement
    // releases that actor before we announce it, while the turn still owns a live binding.
    const turnStorage = diagnostics.incognito ? getSessionActorStorageBinding({}) : undefined;
    let mediaCleanup: Promise<void> | undefined;
    let executionFailure: unknown;
    const cleanupAdmittedRun = async (failure = executionFailure) => {
      const refsToDiscard = unpersistedOffloadedRefs;
      unpersistedOffloadedRefs = [];
      try {
        await releasePreparedAgentRunUserTurn(
          prepared.userTurn,
          "cancelled",
          abortController.signal,
          failure,
        );
      } catch (error) {
        diagnostics.warning("failed to settle pending agent input")(error);
      }
      prepared.activeRunAbort.cleanup();
      prepared.activeGatewayWorkAdmission?.release();
      leaseActive = false;
      snapshotBorrow?.close();
      mediaCleanup ??= discardPreparedInboundMedia(refsToDiscard, params.context.logGateway);
      const settledKey = params.resolvedSessionKey;
      if (prepared.userTurn.recorder && settledKey) {
        const publish = () =>
          emitSessionsChanged(
            params.context,
            {
              sessionKey: settledKey,
              agentId: params.activeSessionAgentId,
              reason: "agent.input.settled",
            },
            { accessChanged: false, rowScope: "runtime" },
          );
        if (turnStorage) {
          runWithSessionActorStorage(turnStorage, publish);
        } else {
          publish();
        }
      }
    };
    const dispatchAdmittedAgentRun = (
      dispatch: Parameters<typeof dispatchAgentRunWithMedia>[0],
      borrow: ReturnType<typeof createPreparedModelRuntimeSnapshotBorrow>,
    ) =>
      withCurrentUserTurnInput(prepared.userTurn.recorder, () =>
        withSessionTurn(
          {
            controllerInput: abortEntry?.input,
            sessionKey: params.resolvedSessionKey,
            sessionId: params.resolvedSessionId,
            agentId: params.activeSessionAgentId,
            storePath: params.resolvedSessionKey ? prepared.lifecycleStorePath : undefined,
            abortSignal: abortController.signal,
          },
          async (_operation, turnSignal) =>
            preparedModelRuntimeLease.run(() =>
              withPreparedModelRuntimePluginGenerationScope(
                replyDispatchRuntime.pluginGeneration,
                () => {
                  dispatched = true;
                  const owner = params.client?.internal?.agentRunTracking;
                  dispatch.turnSignal = turnSignal;
                  const run = () => dispatchAgentRunWithMedia(dispatch, params);
                  return owner === "native_subagent" || owner === "plugin_subagent"
                    ? runWithSubagentDiagnostics(
                        (runId) =>
                          getAgentRunContext(runId)?.delegatedAuthority?.operationalRunInstance ===
                          operationalRunInstance,
                        run,
                      )
                    : run();
                },
                borrow.read,
              ),
            ),
        ),
      );
    const execute = async () => {
      await yieldAfterAgentAcceptedAck();
      const settleUnstartedFollowup = (outcome: AgentRunTerminalOutcome) =>
        !dispatched
          ? settleUnstartedGatewayFollowup({
              completion: prepared.followupCompletion,
              runId: params.runId,
              admittedRunEntry: abortEntry,
              admittedRunIdentity,
              context: params.context,
              isIncognito: diagnostics.incognito,
              outcome,
            })
          : undefined;
      let publishAfterCleanup: (() => void) | undefined;
      const finishFailure = async (err: unknown, recordCompletion = true) => {
        const error = errorShapeFromError(ErrorCodes.UNAVAILABLE, err);
        const renderedErr = error.message;
        const outcome = buildAgentRunTerminalOutcome({ status: "error", error: renderedErr });
        if (recordCompletion) {
          try {
            await completeUserTurnProcessing(prepared.userTurn.recorder, outcome);
            if (
              !dispatched &&
              prepared.nativePreparationModel &&
              err instanceof PreparedModelRuntimePublicationSupersededError &&
              prepared.userTurn.recorder?.isPendingInputConsumed?.() === false &&
              params.resolvedSessionKey &&
              params.resolvedSessionId
            ) {
              const { recordUndispatchedChildFailure } =
                await import("../../agents/subagents/registry/subagent-run-recovery-control.js");
              await recordUndispatchedChildFailure({
                runId: params.runId,
                agentId: params.activeSessionAgentId,
                sessionKey: params.resolvedSessionKey,
                sessionId: params.resolvedSessionId,
                model: prepared.nativePreparationModel,
                assertCurrent: assertDispatchCurrent,
              });
            }
          } catch (completionError) {
            diagnostics.warning("input completion persistence failed")(completionError);
          }
        }
        await settleUnstartedFollowup(outcome);
        const payload = { runId: params.runId, status: "error" as const, summary: renderedErr };
        publishAfterCleanup = () => {
          setGatewayDedupeEntries({
            dedupe: params.context.dedupe,
            keys: params.agentDedupeKeys,
            session: captureJobSession(),
            entry: diagnostics.forReplay({ ts: Date.now(), ok: false, payload, error }),
          });
          deferFinal([false, payload, error], {
            runId: params.runId,
            ...diagnostics.errorMeta(renderedErr),
          });
        };
      };
      const finishUndispatchedAbort = async () => {
        const stopReason = prepared.activeRunAbort.entry?.adapter.abortStopReason?.trim() || "rpc";
        const outcome = buildAgentRunTerminalOutcome({
          status: "timeout",
          stopReason,
          timeoutPhase: "queue",
          providerStarted: false,
        });
        try {
          await completeUserTurnProcessing(prepared.userTurn.recorder, outcome);
        } catch (error) {
          await finishFailure(error, false);
          return;
        }
        await settleUnstartedFollowup(outcome);
        publishAfterCleanup = () => {
          const payload = projectWithdrawnAgentInput(
            buildAbortedAgentPayload(params.runId, stopReason, {
              agentId: params.activeSessionAgentId,
            }),
            readWithdrawnUserTurnInputId(prepared.userTurn.recorder),
          );
          setGatewayDedupeEntries({
            dedupe: params.context.dedupe,
            keys: params.agentDedupeKeys,
            session: captureJobSession(),
            entry: diagnostics.forReplay({ ts: Date.now(), ok: true, payload }),
          });
          deferFinal([true, payload, undefined], { runId: params.runId });
        };
      };

      try {
        if (prepared.activeRunAbort.controller.signal.aborted) {
          await finishUndispatchedAbort();
          return;
        }

        if (prepared.acquireWorkspaceModelRuntime) {
          let entry = params.sessionEntry;
          const lifecycleStorePath = prepared.lifecycleStorePath;
          if (
            !entry ||
            !params.resolvedSessionKey ||
            !lifecycleStorePath ||
            entry.sessionId !==
              (abortEntry ? getRpcSourceIdentity(abortEntry).sessionId : undefined)
          ) {
            throw new Error("Session changed before preparing its worktree.");
          }
          params.sessionEntry = entry = { ...entry };
          await prepareSessionWorkspaceForRun({
            entry,
            cfg: params.cfgForAgent ?? params.cfg,
            agentId: params.activeSessionAgentId,
            runId: params.runId,
            sessionKey: params.resolvedSessionKey,
            storePath: lifecycleStorePath,
            context: params.context,
            signal: abortController.signal,
            assertCurrent: assertDispatchCurrent,
          });
          assertDispatchCurrent();
          workspaceOverride = resolveIngressWorkspaceOverrideForSessionRun({
            spawnedBy: entry.spawnedBy,
            workspaceDir: entry.spawnedWorkspaceDir,
            cwd: entry.spawnedCwd,
          });
          preparedModelRuntimeLease = runtimeResources.stack.use(
            await prepared.acquireWorkspaceModelRuntime(workspaceOverride),
          );
          assertDispatchCurrent();
          replyDispatchRuntime = adoptLeasedRuntimeGeneration(
            replyDispatchRuntime,
            preparedModelRuntimeLease,
          );
        }

        let { message, execApprovalContinuationPromptRange } = prepared.userTurn;
        const execApprovalContinuationTranscriptPromptRange = execApprovalContinuationPromptRange;

        if (prepared.reactivateSubagent && params.resolvedSessionKey) {
          await reactivateCompletedSubagentSession({
            operatorAuthority: prepared.operatorAuthority,
            sessionKey: params.resolvedSessionKey,
            runId: params.runId,
            task: message,
            gatewayContextResolver: params.context.resolveGatewayContext,
            assertCurrent: assertDispatchCurrent,
            session: params,
          });
        }
        if (
          !params.suppressVisibleSessionEffects &&
          params.requestedSessionKey &&
          params.resolvedSessionKey &&
          params.isNewSession
        ) {
          emitSessionsChanged(params.context, {
            sessionKey: params.resolvedSessionKey,
            agentId: params.activeSessionAgentId,
            reason: "create",
          });
        }
        if (!params.suppressVisibleSessionEffects && params.resolvedSessionKey) {
          emitSessionsChanged(
            params.context,
            {
              sessionKey: params.resolvedSessionKey,
              agentId: params.activeSessionAgentId,
              reason: "send",
            },
            { accessChanged: false },
          );
        }

        if (!params.isRawModelRun) {
          ({ message, execApprovalContinuationPromptRange } = annotateAgentRunUserTurnPrompt({
            message,
            inputProvenance: params.inputProvenance,
            execApprovalContinuationPromptRange,
          }));
        }
        const ingressAgentId = params.resolvedSessionKey
          ? params.activeSessionAgentId
          : params.agentId;
        const { runtimePluginToolGrant, pluginSubagentToolsAllow } =
          resolveGatewayPluginSubagentToolPolicy(params.client);
        if (prepared.activeRunAbort.entry) {
          prepared.activeRunAbort.entry.adapter.toolsAllow = pluginSubagentToolsAllow;
        }
        const directUserRequest =
          isDirectGatewayUserClient(params.client) &&
          !params.client?.internal?.agentToolCaller &&
          !params.inputProvenance &&
          !params.suppressVisibleSessionEffects &&
          !params.request.swarmCollector &&
          !params.request.internalEvents?.length;
        const runContext = {
          ...(directUserRequest ? { currentInboundEventKind: "user_request" as const } : {}),
          messageChannel: params.delivery.originMessageChannel,
          accountId: params.delivery.resolvedAccountId,
          groupId: params.groupId,
          groupChannel: params.groupChannel,
          groupSpace: params.groupSpace,
          currentThreadTs:
            prepared.resolvedThreadId != null ? String(prepared.resolvedThreadId) : undefined,
          currentChannelId:
            params.delivery.originMessageChannel === INTERNAL_MESSAGE_CHANNEL &&
            params.request.to?.trim() === params.resolvedSessionKey
              ? params.resolvedSessionKey
              : undefined,
        };
        setChannelSourceTurnId(
          runContext,
          resolveReplySourceTurnId({
            admissionRunId: params.runId,
            ingressProvider: runContext.messageChannel,
          }),
        );

        const executionIdentitySpawnFacts = prepareAgentRunExecutionIdentityFacts(
          params,
          runContext,
          prepared.operatorAuthority?.profileId,
        );
        params.assertGatewayLifetimeCurrent?.();
        const callerContext = resolveChatSendCallerContext(params.client);
        const clientCaps = [...(callerContext.GatewayClientCaps ?? [])];
        const gatewayUiCommandTarget = captureGatewayUiCommandTarget(params.client);
        const supportsTaskSuggestions =
          (isOperatorUiClient(params.client?.connect.client) ||
            isNativeAppUiClient(params.client?.connect.client)) &&
          params.client?.connect.scopes?.includes("operator.admin") === true &&
          hasGatewayClientCap(clientCaps, GATEWAY_CLIENT_CAPS.TASK_SUGGESTIONS);
        const gatewayContext = params.context.resolveGatewayContext?.();
        const skillLibraryAuthoring =
          gatewayContext && params.resolvedSessionKey
            ? await prepareGatewaySkillAuthoring(
                {
                  client: params.client,
                  context: gatewayContext,
                  sessionMutationCommitGuard: params.assertGatewayLifetimeCurrent,
                },
                params.resolvedSessionKey,
                prepared.operatorAuthority?.grant,
              )
            : undefined;
        finalizePreparedAgentRunUserTurn(prepared.userTurn);
        const borrow = createPreparedModelRuntimeSnapshotBorrow(preparedModelRuntimeLease.snapshot);
        snapshotBorrow = borrow;
        const key = params.resolvedSessionKey;
        if (key && prepared.userTurn.replyExpectation === "allow-authored-silence") {
          for (const run of getSubagentRunsForChildSession(key, params.activeSessionAgentId)) {
            const open =
              run.execution.status !== "terminal" || run.pauseReason === "sessions_yield";
            if (open && (run.completion?.required || run.expectsCompletionMessage)) {
              prepared.userTurn.replyExpectation = "result-required";
              break;
            }
          }
        }
        await dispatchAdmittedAgentRun(
          withAgentRunDispatchExecutionIdentity(
            {
              assertCurrent: assertDispatchCurrent,
              assertSettlementCurrent,
              admittedRunEntry: abortEntry,
              commandRuntimeContext: {
                config: replyDispatchRuntime.config,
                pluginGeneration: replyDispatchRuntime.pluginGeneration,
                nativeRecoveryModel: prepared.nativeRecoveryModel,
                ...(params.client?.internal?.agentRunTracking === "native_subagent"
                  ? { nativeSubagentLaunch: true }
                  : {}),
              },
              cronCreatorAuthority: prepared.cronCreatorAuthority,
              validateCommittedInput: directUserRequest
                ? prepared.userTurn.recorder?.validateCommittedReplay
                : undefined,
              ingressOpts: {
                assertSourceCurrent: params.executionSource,
                skillLibraryAuthoring,
                message,
                images: params.images,
                imageOrder: params.imageOrder,
                media: params.media,
                agentId: ingressAgentId,
                provider: prepared.effectiveProviderOverride,
                model: prepared.effectiveModelOverride,
                to: params.delivery.resolvedTo,
                sessionId: params.resolvedSessionId,
                sessionKey: params.resolvedSessionKey,
                oneShotCliRun:
                  gatewayContext?.oneShotCliSessionKey !== undefined &&
                  gatewayContext.oneShotCliSessionKey === params.resolvedSessionKey,
                thinking: prepared.effectiveThinking,
                deliver: params.delivery.deliver,
                deliveryTargetMode: params.delivery.deliveryTargetMode,
                channel: params.delivery.originMessageChannel
                  ? params.delivery.resolvedChannel
                  : undefined,
                accountId: params.delivery.resolvedAccountId,
                threadId: prepared.resolvedThreadId,
                runContext,
                clientCaps,
                gatewayUiCommandTarget,
                approvalReviewerDeviceId: callerContext.ApprovalReviewerDeviceId,
                taskSuggestionDeliveryMode: supportsTaskSuggestions ? "gateway" : undefined,
                ...(prepared.userTurn.bashElevated
                  ? { bashElevated: prepared.userTurn.bashElevated }
                  : {}),
                ...(execApprovalContinuationPromptRange
                  ? { execApprovalContinuationPromptRange }
                  : {}),
                execApprovalContinuationTranscriptPromptRange,
                groupId: params.groupId,
                groupChannel: params.groupChannel,
                groupSpace: params.groupSpace,
                spawnedBy: params.spawnedBy,
                timeout: prepared.timeoutSeconds?.toString(),
                bestEffortDeliver: params.bestEffortDeliver,
                messageChannel: params.delivery.originMessageChannel,
                runId: params.runId,
                lane: params.request.lane,
                swarmExecutionLane: params.swarmExecutionLane,
                modelRun: params.request.modelRun === true,
                promptMode: params.request.promptMode,
                extraSystemPrompt: params.request.extraSystemPrompt,
                bootstrapContextMode: params.request.bootstrapContextMode,
                bootstrapContextRunKind: params.effectiveBootstrapContextRunKind,
                toolsAllow: pluginSubagentToolsAllow,
                senderPermissionMode:
                  params.client?.internal?.agentToolCaller?.senderPermissionMode,
                runtimePluginToolGrant,
                trustedInternalHandoff: prepared.trustedInternalHandoff,
                acpTurnSource: params.request.acpTurnSource,
                configuredAcpTarget: prepared.configuredAcpTarget,
                internalEvents: params.request.internalEvents,
                runtimeContextFragments: prepared.userTurn.runtimeContextFragments,
                inputProvenance: params.inputProvenance,
                privateCompletion: prepared.userTurn.privateCompletion,
                replyExpectation: prepared.userTurn.replyExpectation,
                requesterOrigin: prepared.userTurn.requesterOrigin,
                runtimePolicySessionKey: prepared.userTurn.runtimePolicySessionKey,
                senderIsOwner: prepared.userTurn.senderIsOwner,
                sessionEffects: params.sessionEffects,
                skipInitialSessionTouch: params.skipAgentInitialSessionTouch,
                preserveUserFacingSessionModelState: params.preserveUserFacingSessionModelState,
                sourceReplyDeliveryMode: params.request.sourceReplyDeliveryMode,
                disableMessageTool: params.request.disableMessageTool,
                swarmCollector: params.request.swarmCollector,
                swarmOutputSchema: params.request.swarmOutputSchema,
                operationalRunInstance: prepared.operationalRunInstance,
                operatorAuthority: prepared.operatorAuthority,
                onAdmittedRunContext: (admittedRunContext) => {
                  skillLibraryAuthoring?.bind(admittedRunContext);
                  bindGatewayContextResolver(
                    admittedRunContext,
                    params.context.resolveGatewayContext,
                  );
                  const authority = getAdmittedRunDelegatedAuthority(admittedRunContext);
                  if (!authority) {
                    throw new Error("agent run delegated authority was not admitted");
                  }
                  if (prepared.activeRunAbort.registered) {
                    prepared.activeRunAbort.bindAgentRunDelegatedAuthority(authority);
                    if (prepared.activeRunAbort.entry) {
                      // Restart recovery resumes this run under the same ceiling.
                      prepared.activeRunAbort.entry.adapter.permissionCeiling =
                        admittedRunContext.executionGrant?.permissionCeiling;
                    }
                  }
                },
                internalDeliverySuppressErrors:
                  params.client?.internal?.internalDeliverySuppressErrors,
                suppressPromptPersistence: prepared.userTurn.suppressPromptPersistence,
                userTurnTranscriptRecorder: prepared.userTurn.recorder,
                cleanupBundleMcpOnRunEnd: params.request.cleanupBundleMcpOnRunEnd,
                abortSignal: prepared.activeRunAbort.controller.signal,
                lifecycleGeneration: params.lifecycleGeneration,
                getQueueDeadlineAtMs: () => {
                  const timing = prepared.activeRunAbort.entry?.adapter.timing;
                  return timing?.startedAtMs === undefined ? timing?.queueDeadlineAtMs : undefined;
                },
                onExecutionStarted: () => {
                  if (!prepared.activeRunAbort.markExecutionStarted()) {
                    return;
                  }
                  params.io.emitExecutionStarted?.();
                },
                onActiveModelSelected: createAgentRunModelSelectionHandler({
                  runId: params.runId,
                  resolveGatewayContext: params.context.resolveGatewayContext,
                  cfg: params.cfg,
                  cfgForAgent: params.cfgForAgent,
                  trustedInternalHandoff: prepared.trustedInternalHandoff,
                }),
                onSessionIdChanged: (sessionId) => {
                  if (prepared.activeRunAbort.entry) {
                    adoptExecRequestSession({
                      runId: params.runId,
                      previousSessionId: getRpcSourceIdentity(prepared.activeRunAbort.entry)
                        .sessionId,
                      sessionId,
                    });
                    updateRpcSourceSessionId(prepared.activeRunAbort.entry, sessionId);
                  }
                },
                workspaceDir: workspaceOverride ?? replyDispatchRuntime.workspaceDir,
                cwd: resolveSessionRuntimeCwd({
                  requestedCwd:
                    params.request.cwd ??
                    prepared.trustedInternalHandoff?.settleBatch?.requesterCwd,
                  sessionEntry: params.sessionEntry,
                }),
                allowGatewaySubagentBinding: true,
                allowModelOverride: prepared.effectiveAllowModelOverride,
              },
              runId: params.runId,
              dedupeKeys: params.agentDedupeKeys,
              abortController: prepared.activeRunAbort.controller,
              cleanupAbortController: cleanupAdmittedRun,
              io: { ...params.io, emitFinal: deferFinal },
              context: params.context,
              isIncognito: diagnostics.incognito,
              followupCompletion: prepared.followupCompletion,
            },
            executionIdentitySpawnFacts,
          ),
          borrow,
        );
      } catch (err) {
        executionFailure = err;
        if (
          prepared.activeRunAbort.controller.signal.aborted &&
          (!dispatched || isAbortError(err))
        ) {
          await finishUndispatchedAbort();
          return;
        }
        await finishFailure(err);
      } finally {
        try {
          if (!dispatched) {
            await cleanupAdmittedRun();
          }
        } finally {
          try {
            await mediaCleanup;
          } finally {
            publishAfterCleanup?.();
          }
        }
      }
    };
    await (prepared.activeGatewayWorkAdmission
      ? prepared.activeGatewayWorkAdmission.run(execute)
      : execute());
    executionSettled = true;
    deliverFinal?.();
  } finally {
    if (params.io.emitModelOutput) {
      modelRunOutputObservers.delete(prepared.operationalRunInstance);
    }
    try {
      prepared.releaseCallerAuthority?.();
      releaseGatewayRootContinuation?.();
    } finally {
      if (!dispatched) {
        prepared.followupCompletion?.finishExecution(params.runId);
      }
    }
    if (executionSettled && runtimeDisposed) {
      acknowledgeCleanup();
    }
  }
}
