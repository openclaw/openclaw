import { ErrorCodes, errorShape } from "../../../packages/gateway-protocol/src/index.js";
import { createOperationalRunInstanceRef } from "../../agents/admitted-run-context.js";
import { buildAgentRunTerminalOutcome } from "../../agents/agent-run-terminal-outcome.js";
import { findModelInCatalog } from "../../agents/model-catalog-lookup.js";
import { createPreparedModelCatalogProviderNormalizer } from "../../agents/model-catalog-provider-normalizer.js";
import { getPublishedPreparedModelCatalogOwnerSnapshot } from "../../agents/prepared-model-catalog.js";
import { scopePreparedModelRuntimeLease } from "../../agents/prepared-model-runtime-generation-scope.js";
import {
  acquireAgentRunPreparedModelRuntime,
  loadPublishedGatewayReplyDispatchRuntime,
  type PreparedModelRuntimeLease,
  type PreparedReplyDispatchRuntime,
} from "../../agents/prepared-model-runtime.js";
import { registerPreparedModelRuntimePublicationListener } from "../../agents/prepared-model-runtime.publication-events.js";
import { resolveIngressWorkspaceOverrideForSessionRun } from "../../agents/spawned-context.js";
import type { FollowupCompletionOwner } from "../../agents/subagents/completion/session-followup-completion.types.js";
import type {
  SubagentRunRecord,
  SubagentAdmissionRejection,
} from "../../agents/subagents/registry/subagent-registry.types.js";
import { resolveAgentTimeoutMs } from "../../agents/timeout.js";
import { assertAgentRunLifecycleGenerationCurrent } from "../../infra/agent-events.js";
import {
  claimAgentRunContext,
  clearAgentRunContext,
  getAgentRunContext,
} from "../../infra/agent-run-registry.js";
import { isCronSessionKey } from "../../routing/session-key.js";
import {
  isCronExecutionInputProvenance,
  isSubagentCoordinationInputProvenance,
} from "../../sessions/input-provenance.js";
import { captureSessionTarget } from "../../sessions/session-controller.lifecycle.js";
import {
  getRpcSource,
  getRpcSourceIdentity,
  getRpcSourceForGateway,
  hasRpcSource,
  hasRpcSourceForController,
  isRpcSourceRegistered,
  updateRpcSourceSessionId,
} from "../../sessions/session-controller.rpc-sources.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { createChatAbortOps } from "../chat-abort-ops.js";
import { abortChatRunById, registerChatAbortController } from "../chat-abort.js";
import { getRoomPostBeforeInput } from "../in-process-session-run.js";
import { readInProcessSubagentResume } from "../in-process-subagent-resume.js";
import { prepareGatewayCronCreatorAuthorityAdmission } from "../server-methods/cron-creator-authority-admission.js";
import { createSessionModelCatalogWait } from "../server-methods/session-model-catalog-wait.js";
import { readSessionSendDeliveryAdmission } from "../session-send-delivery.js";
import { assertParentSubagentResumeSuccessorCurrent } from "../session-subagent-resume.js";
import { formatForLog } from "../ws-log.js";
import { createAgentPreacceptRefusal } from "./agent-admission-refusal.js";
import {
  isPreRegistrationAbortedAgentDedupeEntryForSession,
  readGatewayDedupeEntry,
  setGatewayDedupeEntries,
} from "./agent-dedupe.js";
import { canPrepareAgentSessionWorktree } from "./agent-handler-helpers.js";
import { resolveAgentRunAdmissionModel } from "./agent-run-admission-model.js";
import {
  createAgentRunAdmissionRevalidator,
  releaseFailedAgentRunAdmission,
  resolveAgentRunAdmissionError,
} from "./agent-run-admission-revalidation.js";
import type {
  PrepareAgentRunDispatchParams,
  PreparedAgentRunModelRuntime,
  PreparedAgentRunDispatch,
} from "./agent-run-admission-types.js";
import { isGatewayAgentAbortRejection } from "./agent-run-dispatch-outcome.js";
import {
  consumeGatewaySubagentCompletionToolHandoff,
  prepareGatewaySubagentRun,
  resolveRegisteredSubagentTimeoutSeconds,
  settleUnstartedGatewayFollowup,
  settleUnstartedGatewayParentResume,
} from "./agent-run-subagent.js";
import {
  AgentRunUserTurnCleanupError,
  prepareAgentRunUserTurn,
  recordAgentRunUserTurnParticipant,
  reconcileAgentRunUserTurnCompletion,
  releasePreparedAgentRunUserTurnAfterFailure,
  type PreparedAgentRunUserTurn,
} from "./agent-run-user-turn.js";
import {
  captureAgentTurnRequesterAuthority,
  retainAgentTurnOperatorRun,
} from "./agent-turn-source-admission.js";

function waitForPendingAgentModel(
  params: PrepareAgentRunDispatchParams,
  model: { provider: string; model: string; harness: string },
  signal: AbortSignal,
) {
  if (model.harness !== "openclaw" || params.request.thinking === "off") {
    return undefined;
  }
  const owner = getPublishedPreparedModelCatalogOwnerSnapshot({
    config: params.cfgForAgent ?? params.cfg,
    agentId: params.activeSessionAgentId,
  });
  if (!owner || !(owner.readFullModelCatalog?.() ?? owner.modelCatalog).pendingProviders?.length) {
    return undefined;
  }
  const provider = createPreparedModelCatalogProviderNormalizer(
    owner.metadataSnapshot,
    owner.config,
  )(model.provider);
  const pending = () => {
    if (!owner.isCurrent()) {
      return false;
    }
    const catalog = owner.readFullModelCatalog?.() ?? owner.modelCatalog;
    if (!catalog.pendingProviders?.includes(provider)) {
      return false;
    }
    const row =
      findModelInCatalog(catalog.entries, provider, model.model) ??
      findModelInCatalog(owner.modelCatalog.entries, provider, model.model);
    return (
      row?.reasoning === undefined ||
      (row.nativeRuntime !== undefined && row.nativeRuntime !== "openclaw")
    );
  };
  if (!pending()) {
    return undefined;
  }
  const ready = createDeferredCore();
  const unsubscribe = registerPreparedModelRuntimePublicationListener(() => {
    if (!pending()) {
      ready.resolve();
    }
  });
  return createSessionModelCatalogWait([signal], "The message was not sent")
    .run(() => ready.promise)
    .finally(unsubscribe);
}

export async function prepareAgentRunDispatch(
  params: PrepareAgentRunDispatchParams,
): Promise<PreparedAgentRunDispatch | undefined> {
  const assertRequesterCurrent = captureAgentTurnRequesterAuthority(params);
  const privateConversationWork =
    params.privateCompletion || isSubagentCoordinationInputProvenance(params.inputProvenance);
  const controlUiVisible = !params.suppressVisibleSessionEffects && !privateConversationWork;
  const parentResume = readInProcessSubagentResume(params.client?.internal);
  const preRegistrationAbort = readGatewayDedupeEntry({
    dedupe: params.context.dedupe,
    keys: params.agentDedupeKeys,
  });
  if (
    isPreRegistrationAbortedAgentDedupeEntryForSession({
      entry: preRegistrationAbort,
      runId: params.runId,
      sessionKey: params.resolvedSessionKey,
      alternateSessionKeys: [params.preAcceptedReservedSessionKey, params.requestedSessionKey],
      agentId: params.activeSessionAgentId,
    })
  ) {
    params.markAgentRunAccepted(true);
    params.io.emitAcceptance([true, preRegistrationAbort?.payload, undefined], {
      cached: true,
      runId: params.runId,
    });
    return undefined;
  }

  const admission = await resolveAgentRunAdmissionModel(params);
  if (!admission) {
    return undefined;
  }
  const { resolvedRuntime, providerFacts, modelSelection } = admission;
  const { lifecycleStorePath } = modelSelection;
  let timeoutSeconds: number | undefined;
  let preparing = true;
  let operationalRunInstance: ReturnType<typeof createOperationalRunInstanceRef> | undefined;
  try {
    if (lifecycleStorePath) {
      await params.acquireGatewayWorkAdmission(lifecycleStorePath);
    }
    const admittedSessionEntry = params.assertGatewayWorkAdmissionAllowed();
    if (!params.hasGatewayAdmissionOutcome()) {
      // Close may finish its cancellation sweep while session acquisition waits.
      // Reject before publishing a controller that the closing Gateway cannot cancel.
      params.context.requestEntryLifetime?.signal.throwIfAborted();
      const existing = params.getAdmittedRunAbort();
      operationalRunInstance =
        existing?.entry?.adapter.operationalRunInstance ??
        createOperationalRunInstanceRef(params.runId);
      timeoutSeconds =
        params.request.timeout ??
        resolveRegisteredSubagentTimeoutSeconds({
          sessionKey: params.isOneShotModelRun ? undefined : params.resolvedSessionKey,
          agentId: params.activeSessionAgentId,
          admittedSessionId: params.getAdmittedSessionId(),
          admittedSessionEntry,
        });
      const timeoutMs = resolveAgentTimeoutMs({
        cfg: params.cfgForAgent ?? params.cfg,
        overrideSeconds: timeoutSeconds,
      });
      if (existing?.entry) {
        // Retain the exact preparing input; admission adds presentation facts only.
        updateRpcSourceSessionId(existing.entry, params.getAdmittedSessionId());
        Object.assign(existing.entry.adapter, providerFacts);
      } else {
        params.setAdmittedRunAbort(
          registerChatAbortController({
            sourceWork: params.sourceWork,
            runId: params.runId,
            sessionId: params.getAdmittedSessionId(),
            sessionKey: params.resolvedSessionKey,
            ...(params.resolvedSessionKey && lifecycleStorePath
              ? {
                  target: captureSessionTarget({
                    storeScope: lifecycleStorePath,
                    sessionKey: params.resolvedSessionKey,
                    aliases: [params.requestedSessionKey],
                    agentId: params.admissionAgentId(),
                    incarnation: params.getAdmittedSessionId(),
                  }),
                }
              : {}),
            authority: {
              assertCurrent: () => {
                if (preparing) {
                  params.assertAdmissionCurrent?.();
                }
              },
            },
            agentId: params.admissionAgentId(),
            timeoutMs,
            ownerConnId: params.ownerConnId,
            ownerDeviceId: params.ownerDeviceId,
            ...providerFacts,
            controlUiVisible,
            kind: "agent",
            lifecycleGeneration: params.lifecycleGeneration,
            operationalRunInstance,
          }),
        );
      }
      params.getAdmittedRunAbort()?.initializeTiming({
        timeoutMs,
        onQueueTimeout: (entry) =>
          void abortChatRunById(createChatAbortOps(params.context), {
            runId: params.runId,
            stopReason: "timeout",
            diagnosticReason: "timeout",
            expectedEntry: entry,
          }),
      });
    }
  } catch (err) {
    params.io.emitAcceptance([
      false,
      undefined,
      errorShape(ErrorCodes.INVALID_REQUEST, formatForLog(err)),
    ]);
    return undefined;
  }
  if (params.respondToGatewayAdmissionOutcome()) {
    return undefined;
  }
  const activeGatewayWorkAdmission = params.getGatewayWorkAdmission();
  if (params.resolvedSessionKey && !activeGatewayWorkAdmission) {
    params.io.emitAcceptance([
      false,
      undefined,
      errorShape(ErrorCodes.UNAVAILABLE, "agent run admission failed"),
    ]);
    return undefined;
  }
  const activeRunAbort = params.getAdmittedRunAbort();
  if (!activeRunAbort || !operationalRunInstance) {
    activeRunAbort?.cleanup();
    activeGatewayWorkAdmission?.release();
    params.io.emitAcceptance([
      false,
      undefined,
      errorShape(ErrorCodes.UNAVAILABLE, "agent run admission failed"),
    ]);
    return undefined;
  }
  const existingRunAbort = activeRunAbort.existingEntry;
  if (!activeRunAbort.registered && existingRunAbort) {
    activeGatewayWorkAdmission?.release();
    params.markAgentRunAccepted(existingRunAbort.adapter.kind === "agent");
    params.io.emitAcceptance(
      [true, { runId: params.runId, status: "in_flight" as const }, undefined],
      {
        cached: true,
        runId: params.runId,
      },
    );
    return undefined;
  }
  const admittedRunIdentity = activeRunAbort.entry
    ? {
        controller: activeRunAbort.controller,
        operationalRunInstance,
        lifecycleGeneration: params.lifecycleGeneration,
        sessionKey: getRpcSourceIdentity(activeRunAbort.entry).sessionKey,
      }
    : undefined;
  let admittedRunContext: ReturnType<typeof getAgentRunContext>;
  if (!activeRunAbort.registered) {
    activeGatewayWorkAdmission?.release();
  } else {
    if (params.pendingChatRun) {
      params.context.addChatRun(params.runId, {
        ...params.pendingChatRun,
        clientRunId: params.runId,
      });
    }
    if (params.resolvedSessionKey) {
      const delivery = readSessionSendDeliveryAdmission({
        runId: params.runId,
        sessionKey: params.resolvedSessionKey,
        sessionId: params.getAdmittedSessionId(),
        agentId: params.activeSessionAgentId,
      })?.delivery;
      if (
        delivery &&
        (delivery.source.sessionKey !== delivery.target.sessionKey ||
          delivery.source.agentId !== delivery.target.agentId)
      ) {
        const { agentId, sessionKey } = delivery.source;
        activeRunAbort.entry.adapter.questionRequester = { agentId, sessionKey };
      }
      claimAgentRunContext(params.runId, {
        ...(params.suppressVisibleSessionEffects ? {} : { sessionKey: params.resolvedSessionKey }),
        agentId: getRpcSourceIdentity(activeRunAbort.entry).agentId,
        isControlUiVisible: controlUiVisible,
        // Retained watchdog and tool completions must not add delivery to private intake.
        ...(params.privateCompletion ? { sessionEventDelivery: false } : {}),
        ...(privateConversationWork
          ? { projectSessionMessages: false, projectSessionActive: false }
          : {}),
        lifecycleGeneration: params.lifecycleGeneration,
      });
      admittedRunContext = getAgentRunContext(params.runId);
    }
    params.io.emitStartOwner?.(params.runId, activeRunAbort.entry);
  }

  const workspaceOverride = resolveIngressWorkspaceOverrideForSessionRun({
    spawnedBy: params.sessionEntry?.spawnedBy,
    workspaceDir: params.sessionEntry?.spawnedWorkspaceDir,
    cwd: params.sessionEntry?.spawnedCwd,
  });
  let preparedModelRuntimeLease: PreparedModelRuntimeLease | undefined;
  let dispatchRuntimeLease: ReturnType<typeof scopePreparedModelRuntimeLease> | undefined;
  let capturedOperator: Awaited<ReturnType<typeof retainAgentTurnOperatorRun>> | undefined;
  let cronCreatorAuthority: ReturnType<typeof prepareGatewayCronCreatorAuthorityAdmission>;
  let callerAuthorityReleased = false;
  const releaseCallerAuthority = () => {
    if (callerAuthorityReleased) {
      return;
    }
    callerAuthorityReleased = true;
    try {
      cronCreatorAuthority?.release?.();
    } finally {
      capturedOperator?.release();
    }
  };
  let followupCompletion: FollowupCompletionOwner | undefined;
  let unstartedParentResume: SubagentRunRecord | undefined;
  let rejectPluginSubagentAdmission: SubagentAdmissionRejection | undefined;
  const cleanupPreaccept = async (admissionReleased = false, failure?: string) => {
    const lease = preparedModelRuntimeLease;
    const completion = followupCompletion;
    const adopted = unstartedParentResume;
    preparedModelRuntimeLease = undefined;
    followupCompletion = undefined;
    unstartedParentResume = undefined;
    const rejectPluginSubagent = rejectPluginSubagentAdmission;
    rejectPluginSubagentAdmission = undefined;
    try {
      await rejectPluginSubagent?.(failure ?? "Plugin subagent admission ended before acceptance.");
    } finally {
      try {
        if (adopted) {
          await settleUnstartedGatewayParentResume(adopted, failure);
        }
        if (completion) {
          await settleUnstartedGatewayFollowup({
            completion,
            runId: params.runId,
            admittedRunEntry: activeRunAbort.entry,
            admittedRunIdentity,
            context: params.context,
            isIncognito: params.sessionEntry?.incognito,
            outcome: buildAgentRunTerminalOutcome({
              status: activeRunAbort.controller.signal.aborted ? "timeout" : "error",
              stopReason: activeRunAbort.controller.signal.aborted
                ? (activeRunAbort.entry?.adapter.abortStopReason ?? "rpc")
                : undefined,
              error: failure ?? "Follow-up admission ended before acceptance.",
            }),
          });
        }
      } finally {
        try {
          await lease?.[Symbol.asyncDispose]();
        } finally {
          try {
            try {
              releaseCallerAuthority?.();
            } finally {
              // A retired source may release its context, but a successor with the
              // same protocol ID owns its own registration and must remain intact.
              if (
                admittedRunContext &&
                admittedRunIdentity &&
                getAgentRunContext(params.runId) === admittedRunContext &&
                (!hasRpcSource(params.runId) ||
                  getRpcSource(params.runId) === activeRunAbort.entry) &&
                activeRunAbort.entry?.adapter.operationalRunInstance ===
                  admittedRunIdentity.operationalRunInstance
              ) {
                clearAgentRunContext(params.runId, admittedRunIdentity.lifecycleGeneration);
              }
            }
            activeRunAbort.cleanup();
            if (!admissionReleased) {
              activeGatewayWorkAdmission?.release();
            }
          } finally {
            completion?.finishExecution(params.runId);
          }
        }
      }
    }
  };
  const rejectPreaccept = createAgentPreacceptRefusal(params, cleanupPreaccept);
  const revalidateAdmission = createAgentRunAdmissionRevalidator({
    source: params,
    activeRunAbort,
    parentResume,
    rejectPreaccept,
    cleanupPreaccept,
  });
  let replyDispatchRuntime: PreparedReplyDispatchRuntime;
  let preparedModelRuntime: PreparedAgentRunModelRuntime;
  try {
    const listing = waitForPendingAgentModel(
      params,
      resolvedRuntime,
      activeRunAbort.controller.signal,
    );
    if (listing) {
      await listing;
    }
    const loadReplyDispatchRuntime =
      params.context.loadReplyDispatchRuntime ?? loadPublishedGatewayReplyDispatchRuntime;
    const publishedRuntime = await loadReplyDispatchRuntime({
      agentId: params.activeSessionAgentId,
      abortSignal: activeRunAbort.controller.signal,
      onRuntimeLease: (lease) => {
        dispatchRuntimeLease = scopePreparedModelRuntimeLease(lease);
        preparedModelRuntimeLease = dispatchRuntimeLease;
      },
    });
    const publishedAdmission = revalidateAdmission();
    if (publishedAdmission !== true) {
      return publishedAdmission;
    }
    const runtimeLease = dispatchRuntimeLease;
    if (!publishedRuntime || !runtimeLease) {
      throw new Error(`published reply runtime missing for ${params.activeSessionAgentId}`);
    }
    replyDispatchRuntime = publishedRuntime;
    const acquireRuntime = (workspaceDir: string | undefined) =>
      runtimeLease.run(() =>
        acquireAgentRunPreparedModelRuntime(
          {
            config: replyDispatchRuntime.config,
            agentId: replyDispatchRuntime.agentId,
            agentDir: replyDispatchRuntime.agentDir,
            allowGatewaySubagentBinding: true,
            workspaceDir: workspaceDir ?? replyDispatchRuntime.workspaceDir,
            runtimePluginSelections: [
              {
                provider: resolvedRuntime.provider,
                modelId: resolvedRuntime.model,
                runtime: resolvedRuntime.harness,
              },
            ],
          },
          {
            catalogMode: "static",
            pluginGeneration: replyDispatchRuntime.pluginGeneration,
            abortSignal: activeRunAbort.controller.signal,
          },
        ),
      );
    if (canPrepareAgentSessionWorktree(params.resolvedSessionKey, params.sessionEntry)) {
      preparedModelRuntime = {
        preparedModelRuntimeLease: runtimeLease,
        acquireWorkspaceModelRuntime: acquireRuntime,
      };
    } else {
      preparedModelRuntimeLease = await acquireRuntime(workspaceOverride);
      await runtimeLease[Symbol.asyncDispose]();
      preparedModelRuntime = { preparedModelRuntimeLease };
      const runtimeAdmission = revalidateAdmission();
      if (runtimeAdmission !== true) {
        return runtimeAdmission;
      }
      replyDispatchRuntime = Object.freeze({
        ...replyDispatchRuntime,
        pluginGeneration: preparedModelRuntimeLease.pluginGeneration,
      });
    }
  } catch (err) {
    const failedAdmission = revalidateAdmission();
    if (failedAdmission !== true) {
      return failedAdmission;
    }
    return rejectPreaccept(resolveAgentRunAdmissionError(ErrorCodes.UNAVAILABLE, err));
  }

  rejectPreaccept.stage = "subagent-preparation";
  const resolvedThreadId =
    params.delivery.explicitThreadId ?? params.delivery.deliveryPlan.resolvedThreadId;
  let subagentAdmission: Awaited<ReturnType<typeof prepareGatewaySubagentRun>>;
  try {
    subagentAdmission = await prepareGatewaySubagentRun({
      ...params,
      agentDir: replyDispatchRuntime.agentDir,
      workspaceDir: replyDispatchRuntime.workspaceDir,
      lifecycleStorePath,
      retainPluginSubagentAdmission: (reject) => {
        rejectPluginSubagentAdmission = reject;
      },
      onParentResumeAdopted: (entry) => {
        unstartedParentResume = entry;
      },
      assertResumeAdmissionCurrent: () => {
        params.assertAdmissionCurrent?.();
        const sessionEntry = params.assertGatewayWorkAdmissionAllowed();
        activeRunAbort.controller.signal.throwIfAborted();
        assertAgentRunLifecycleGenerationCurrent(params.lifecycleGeneration);
        return sessionEntry;
      },
    });
    followupCompletion = subagentAdmission.followupCompletion;
    const registrationAdmission = revalidateAdmission();
    if (registrationAdmission !== true) {
      return registrationAdmission;
    }
  } catch (err) {
    return rejectPreaccept(resolveAgentRunAdmissionError(ErrorCodes.UNAVAILABLE, err));
  }
  const { pluginSubagent, reactivateSubagent, adoptParentResume, followupSuccessor } =
    subagentAdmission;
  rejectPreaccept.stage = "input-preparation";
  let assertInputAdmissionCurrent = params.assertAdmissionCurrent;
  let followupAdopted = false;
  let parentResumeOwner: SubagentRunRecord | undefined;
  let userTurn: PreparedAgentRunUserTurn | undefined;
  const assertInputOwnerCurrent = (terminal = false) => {
    assertInputAdmissionCurrent?.();
    assertRequesterCurrent?.();
    followupCompletion?.assertCurrent();
    if (!followupAdopted) {
      followupSuccessor?.assertCurrent();
    } else if (followupSuccessor && !followupSuccessor.owner.ownsExecution(params.runId)) {
      throw new Error("Follow-up input no longer owns its admitted execution.");
    }
    if (parentResume && parentResumeOwner && !terminal) {
      assertParentSubagentResumeSuccessorCurrent(parentResume, params.runId, parentResumeOwner);
    }
    assertAgentRunLifecycleGenerationCurrent(params.lifecycleGeneration);
    const capturedEntry = activeRunAbort.entry;
    if (
      (capturedEntry !== undefined &&
        !isRpcSourceRegistered(capturedEntry) &&
        (!terminal || hasRpcSourceForController(params.runId, capturedEntry))) ||
      (capturedEntry === undefined &&
        getRpcSourceForGateway(params.runId, params.context.resolveGatewayContext)) ||
      (capturedEntry !== undefined &&
        capturedEntry.adapter.operationalRunInstance !== operationalRunInstance) ||
      (!terminal && capturedEntry?.input.retirementRequested)
    ) {
      throw new Error("agent input admission no longer owns this run");
    }
  };
  const operatorRun = {
    ...params,
    lifecycleStorePath,
    assertInputCurrent: assertInputOwnerCurrent,
    entry: activeRunAbort.entry,
  };
  try {
    assertInputAdmissionCurrent?.();
    const context = params.context.resolveGatewayContext?.();
    // Only host System input may resolve a session owner; public provenance never grants it.
    const systemTurn =
      context &&
      params.canUseInternalRuntimeHandoff &&
      params.client?.internal?.syntheticClient === true &&
      params.client.internal.operatorRoleActor?.kind === "system" &&
      !params.client.internal.operatorRunAuthority &&
      !params.client.authenticatedUserProfile &&
      params.resolvedSessionKey &&
      !isCronSessionKey(params.resolvedSessionKey) &&
      params.inputProvenance?.kind === "internal_system" &&
      !isCronExecutionInputProvenance(params.inputProvenance)
        ? {
            context,
            agentId: params.activeSessionAgentId,
            sessionKey: params.resolvedSessionKey,
            sessionId: params.getAdmittedSessionId(),
            storePath: lifecycleStorePath,
            assertCurrent: () => {
              assertInputOwnerCurrent();
              activeRunAbort.controller.signal.throwIfAborted();
            },
          }
        : undefined;
    // Admit before input persistence yields: the recorded turn carries the grant's owner bit.
    capturedOperator = await retainAgentTurnOperatorRun({ ...operatorRun, systemTurn });
  } catch (error) {
    return rejectPreaccept(resolveAgentRunAdmissionError(ErrorCodes.INVALID_REQUEST, error));
  }
  try {
    assertInputAdmissionCurrent?.();
    const post = getRoomPostBeforeInput(params.request);
    if (post || params.inputProvenance?.sourceTool === "message.send_and_run") {
      if (!post) {
        throw new Error("Room handoff requires a host-bound post.");
      }
      const assertCurrent = () => {
        assertInputOwnerCurrent();
        activeRunAbort.controller.signal.throwIfAborted();
      };
      assertCurrent();
      await post({
        agentId: params.activeSessionAgentId,
        sessionKey: params.resolvedSessionKey,
        sessionId: params.getAdmittedSessionId(),
        channel: params.delivery.resolvedChannel,
        accountId: params.delivery.resolvedAccountId,
        to: params.delivery.resolvedTo,
        threadId: resolvedThreadId,
        deliver: params.delivery.deliver,
        assertCurrent,
      });
      assertCurrent();
    }
    userTurn = await prepareAgentRunUserTurn({
      ...params,
      senderIsOwner: capturedOperator.authority?.grant.owner === true,
      assertCurrent: () => {
        assertInputOwnerCurrent();
        activeRunAbort.controller.signal.throwIfAborted();
      },
      assertCompletionCurrent: () => assertInputOwnerCurrent(true),
      onTranscriptCommitted: activeRunAbort.entry?.input.onTranscriptCommitted,
      abortSignal: activeRunAbort.controller.signal,
      getAbortStopReason: () => activeRunAbort.entry?.adapter.abortStopReason ?? "rpc",
      admittedSessionId: params.getAdmittedSessionId(),
      freshChildStorePath: params.freshChild ? lifecycleStorePath : undefined,
      resolvedThreadId,
    });
    if (userTurn.recorder) {
      // Accepted input owns these media references before it enters the transcript.
      // Later admission rejection must preserve the files retained by that custody.
      params.onUserTurnMediaPersisted();
    }
  } catch (err) {
    const failure = userTurn
      ? await releasePreparedAgentRunUserTurnAfterFailure(
          userTurn,
          err,
          activeRunAbort.controller.signal,
        )
      : err;
    if (
      !(failure instanceof AgentRunUserTurnCleanupError) &&
      isGatewayAgentAbortRejection(failure, activeRunAbort.controller.signal)
    ) {
      const failedAdmission = revalidateAdmission();
      if (failedAdmission !== true) {
        return failedAdmission;
      }
    }
    return rejectPreaccept(resolveAgentRunAdmissionError(ErrorCodes.UNAVAILABLE, failure));
  }
  const inputAdmission = revalidateAdmission(userTurn);
  if (inputAdmission !== true) {
    return inputAdmission;
  }
  rejectPreaccept.stage = "acceptance";
  const accepted = {
    runId: params.runId,
    sessionKey: params.resolvedSessionKey,
    agentId: params.activeSessionAgentId,
    status: "accepted" as const,
    acceptedAt: Date.now(),
    ...(pluginSubagent ? { runtime: resolvedRuntime } : {}),
    ...(parentResume ? { taskRunId: parentResume.taskRunId } : {}),
  };
  const completedInput = reconcileAgentRunUserTurnCompletion(
    userTurn,
    accepted,
    cleanupPreaccept,
    params.io,
  );
  if (completedInput) {
    await completedInput;
    return undefined;
  }
  try {
    if (subagentAdmission.registerPluginSubagent) {
      await subagentAdmission.registerPluginSubagent();
      const registrationAdmission = revalidateAdmission(userTurn);
      if (registrationAdmission !== true) {
        return await registrationAdmission;
      }
      assertInputOwnerCurrent();
    }
  } catch (error) {
    const failure = await releasePreparedAgentRunUserTurnAfterFailure(
      userTurn,
      error,
      activeRunAbort.controller.signal,
    );
    return rejectPreaccept(resolveAgentRunAdmissionError(ErrorCodes.UNAVAILABLE, failure));
  }
  try {
    const trustedInternalHandoff = consumeGatewaySubagentCompletionToolHandoff(
      params,
      userTurn.inputProvenance,
      resolvedRuntime,
    );
    if (followupCompletion) {
      assertInputOwnerCurrent();
      params.assertGatewayWorkAdmissionAllowed();
      activeRunAbort.controller.signal.throwIfAborted();
      if (followupSuccessor) {
        // Final admission transfers this exact cohort synchronously with acceptance.
        followupCompletion.adopt(followupSuccessor);
        followupAdopted = true;
      }
    }
    if (adoptParentResume) {
      try {
        // All awaited preparation has succeeded. Transfer task ownership before
        // acceptance or dispatch; failed preparation must leave the paused owner intact.
        parentResumeOwner = await adoptParentResume();
        assertInputOwnerCurrent();
        params.assertGatewayWorkAdmissionAllowed();
        activeRunAbort.controller.signal.throwIfAborted();
      } catch (err) {
        const failure = await releasePreparedAgentRunUserTurnAfterFailure(
          userTurn,
          err,
          activeRunAbort.controller.signal,
        );
        return rejectPreaccept(resolveAgentRunAdmissionError(ErrorCodes.UNAVAILABLE, failure));
      }
    }
    cronCreatorAuthority = prepareGatewayCronCreatorAuthorityAdmission(
      {
        ...params,
        sessionId: params.getAdmittedSessionId(),
        spawnedBy: params.sessionEntry?.spawnedBy,
        inputProvenance: userTurn.inputProvenance,
        grant: capturedOperator.authority?.grant,
        operatorAuthority: capturedOperator.authority,
      },
      activeRunAbort.controller.signal,
    );
    followupCompletion?.markAccepted(params.runId);
    params.markAgentRunAccepted(true);
    unstartedParentResume = undefined;
    setGatewayDedupeEntries({
      dedupe: params.context.dedupe,
      keys: params.agentDedupeKeys,
      entry: {
        ts: Date.now(),
        ok: true,
        payload: {
          ...accepted,
          controlUiVisible,
          dedupeKeys: params.agentDedupeKeys,
          ownerConnId: params.ownerConnId,
          ownerDeviceId: params.ownerDeviceId,
        },
      },
    });
    // Pending input outlives admission; only the child controller and lifecycle
    // may reject its execution after this synchronous ownership transfer.
    assertInputAdmissionCurrent = undefined;
    preparing = false;
    params.io.emitAcceptance([true, accepted, undefined], { runId: params.runId });
    capturedOperator.armCancellation();
    if (lifecycleStorePath) {
      recordAgentRunUserTurnParticipant(
        { ...params, inputProvenance: userTurn.inputProvenance },
        userTurn,
        lifecycleStorePath,
      );
    }
    rejectPluginSubagentAdmission = undefined;
    return {
      activeGatewayWorkAdmission,
      activeRunAbort,
      ...(cronCreatorAuthority ? { cronCreatorAuthority } : {}),
      releaseCallerAuthority,
      ...(capturedOperator.authority ? { operatorAuthority: capturedOperator.authority } : {}),
      operationalRunInstance,
      timeoutSeconds,
      ...modelSelection,
      imageUnderstandingModel: params.needsImageUnderstanding ? resolvedRuntime : undefined,
      trustedInternalHandoff,
      resolvedThreadId,
      reactivateSubagent,
      followupCompletion,
      ...preparedModelRuntime,
      replyDispatchRuntime,
      unpersistedOffloadedRefs: userTurn.recorder ? [] : params.offloadedRefs,
      userTurn,
      workspaceOverride,
    };
  } catch (error) {
    return releaseFailedAgentRunAdmission(
      userTurn,
      error,
      cleanupPreaccept,
      activeRunAbort.controller.signal,
      !preparing,
    );
  }
}
