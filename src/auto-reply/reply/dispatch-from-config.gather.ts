import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import {
  resolveAgentConfig,
  resolveAgentWorkspaceDir,
  resolveSessionAgentId,
} from "../../agents/agent-scope.js";
import type {
  PreparedModelRuntimeLease,
  PreparedReplyDispatchRuntime,
} from "../../agents/prepared-model-runtime.types.js";
import { normalizeExplicitSessionKey } from "../../config/sessions/explicit-session-key-normalization.js";
import {
  deriveInboundMessageHookContext,
  toPluginInboundClaimPair,
} from "../../hooks/message-hook-mappers.js";
import { isAbortError } from "../../infra/abort-signal.js";
import {
  assertAgentRunLifecycleGenerationCurrent,
  getAgentEventLifecycleGeneration,
} from "../../infra/agent-events.js";
import { isDiagnosticsEnabled } from "../../infra/diagnostic-events.js";
import { measureDiagnosticsTimelineSpan } from "../../infra/diagnostics-timeline.js";
import {
  logMessageDispatchCompleted,
  logMessageDispatchStarted,
  markDiagnosticSessionProgress,
} from "../../logging/diagnostic.js";
import { createDiagnosticMessageLifecycle } from "../../logging/message-lifecycle.js";
import { stripLegacyMediaContextFields } from "../../media/media-facts.js";
import { getGlobalHookRunner } from "../../plugins/hook-runner-global.js";
import type { PluginHookReplyDispatchContext } from "../../plugins/hook-types.js";
import { resolveSendPolicy } from "../../sessions/send-policy.js";
import { getSessionControllerOperation } from "../../sessions/session-controller.js";
import { captureSessionTarget } from "../../sessions/session-controller.target.js";
import { resolveSessionDispatchKind } from "../../sessions/session-key-utils.js";
import { prepareChannelParticipantObservation } from "../../sessions/session-participant-input.js";
import { readAgentDatabaseAdmissionRefusal } from "../../state/agent-database-admission.js";
import { waitForAgentInputAdmission } from "../../state/agent-database-preparation-context.js";
import { normalizeTtsAutoMode } from "../../tts/tts-config.js";
import { prepareTtsPreferences, type PreparedTtsPreferences } from "../../tts/tts-preferences.js";
import { sessionDeliveryChannel } from "../../utils/delivery-context.read.js";
import { observeAgentRunStart } from "../agent-run-start.js";
import { resolveCommandTurnTargetSessionKey } from "../command-turn-context.js";
import { readChannelOperatorRefusal } from "../requester-profile.js";
import type { FinalizedRuntimeMsgContext as FinalizedMsgContext } from "../templating.js";
import { normalizeVerboseLevel } from "../thinking.js";
import {
  resolveBoundAcpDispatchRuntimeOwner,
  resolveBoundAcpDispatchSessionKey,
  resolveSessionStoreLookup,
} from "./dispatch-from-config.context.js";
import { createShouldEmitVerboseProgress } from "./dispatch-from-config.harness-defaults.js";
import { createDispatchReplyOperationCoordinator } from "./dispatch-from-config.lifecycle.js";
import {
  loadPreparedModelRuntime,
  loadRuntimePlugins,
} from "./dispatch-from-config.runtime-loaders.js";
import { createReplyHotPathTimingTracker } from "./dispatch-from-config.timing.js";
import type {
  DispatchFromConfigParams,
  DispatchProcessedOptions,
  DispatchProcessedOutcome,
  InboundMessageAuditTerminalRecorder,
} from "./dispatch-from-config.types.js";
import { noteDispatchProcessedOutcome } from "./dispatch-processed-outcome.js";
import { resolveEffectiveReplyRoute } from "./effective-reply-route.js";
import type { ReplySessionBinding } from "./get-reply.types.js";
import { finalizeInboundContext, isFinalizedInboundContext } from "./inbound-context.js";
import { hasInboundAudio } from "./inbound-media.js";
import { bindReplyDispatcherConversationContext } from "./reply-dispatcher.js";
import {
  resolveReplyOperationRunState,
  type ReplyOperationRunState,
} from "./reply-operation-run-state.js";
import { readReplySourceInput } from "./reply-source-binding.js";
import { isReplyProfilerEnabled } from "./reply-timing-tracker.js";
import { resolveRoutedDeliveryThreadId } from "./routed-delivery-thread.js";
import { stageRemoteInboundMediaIfNeeded } from "./stage-remote-inbound-media.js";

export async function gatherDispatchRequest(
  params: DispatchFromConfigParams,
  messageAuditTerminal: InboundMessageAuditTerminalRecorder | undefined,
  allowActiveQueueResolution = false,
  onRuntimeLease?: (lease: PreparedModelRuntimeLease) => void,
  onDispose?: (dispose: () => void) => void,
) {
  const lifecycleGeneration = getAgentEventLifecycleGeneration();
  const ctx = isFinalizedInboundContext(params.ctx)
    ? params.ctx
    : finalizeInboundContext(params.ctx);
  const turnAdoptionLifecycle = params.replyOptions?.turnAdoptionLifecycle;
  prepareChannelParticipantObservation(ctx);
  const turnAdoptionState = { adopted: false };
  const diagnosticsEnabled = isDiagnosticsEnabled(params.cfg);
  let diagnosticRunId = params.replyOptions?.runId;
  const normalizedParams: DispatchFromConfigParams = {
    ...params,
    ctx,
    replyOptions: {
      ...params.replyOptions,
      ...(diagnosticsEnabled
        ? observeAgentRunStart(params.replyOptions, (start) => {
            diagnosticRunId = start.runId;
          })
        : {}),
      ...(turnAdoptionLifecycle
        ? {
            turnAdoptionLifecycle: {
              ...turnAdoptionLifecycle,
              onAdopted: async () => {
                // Adoption is durable only after this callback commits. Input
                // already retained by another run separately forbids replay.
                await turnAdoptionLifecycle.onAdopted();
                turnAdoptionState.adopted = true;
              },
            },
          }
        : {}),
    },
  };
  let turnAdoption: PluginHookReplyDispatchContext["turnAdoption"];
  const adoptInput = normalizedParams.replyOptions?.turnAdoptionLifecycle?.onAdopted;
  if (adoptInput) {
    let active = true;
    let pending: Promise<void> | undefined;
    let failure: { error: unknown } | undefined;
    const assertCurrent = () => {
      if (!active) {
        throw new Error("Reply input adoption is no longer active.");
      }
      if (failure) {
        throw failure.error;
      }
    };
    turnAdoption = {
      assertCurrent,
      adopt: () => {
        assertCurrent();
        return (pending ??= Promise.resolve()
          .then(adoptInput)
          .catch((error: unknown) => {
            failure = { error };
            throw error;
          }));
      },
    };
    onDispose?.(() => {
      active = false;
    });
  }
  const replyOperationRunState: ReplyOperationRunState =
    resolveReplyOperationRunState(normalizedParams.replyOptions) ?? {};
  let replayUnsafeActivity = false;
  const state = {
    params: normalizedParams,
    turnAdoption,
    messageAuditTerminal,
    allowInboundHandlers: !params.replyOptions?.internalEventExecution,
    get inboundDedupeReplayUnsafe() {
      // Read the recorded input outcome even when source adoption or cleanup fails.
      // Queued followups have not transferred custody to the active run yet.
      const admission = replyOperationRunState.admission;
      return (
        replayUnsafeActivity ||
        (admission?.status === "accepted" && admission.mode === "steer") ||
        (admission?.status === "skipped" &&
          (admission.reason === "question-response-indeterminate" ||
            admission.reason === "collaborative-steering-disabled"))
      );
    },
    turnAdoptionState: turnAdoptionLifecycle ? turnAdoptionState : undefined,
  };
  const { cfg, dispatcher } = normalizedParams;
  bindReplyDispatcherConversationContext(dispatcher, ctx.agentText);
  const targetSessionKey = resolveCommandTurnTargetSessionKey(ctx) ?? ctx.SessionKey;
  const targetAgentId = resolveSessionAgentId({
    sessionKey: targetSessionKey,
    config: cfg,
    fallbackAgentId: ctx.AgentId,
  });
  await waitForAgentInputAdmission(targetAgentId, {
    cfg,
    sessionKey: targetSessionKey,
    signal: params.replyOptions?.abortSignal,
  });
  const refusal = readAgentDatabaseAdmissionRefusal(targetAgentId);
  if (refusal) {
    const aborted = params.replyOptions?.abortSignal?.aborted === true;
    const queuedFinal =
      !aborted &&
      dispatcher.sendFinalReply({
        text: `${refusal.reason}\n${refusal.repairHint}`,
        isError: true,
      });
    const outcome = aborted ? "skipped" : "error";
    const reason = aborted ? "reply_operation_aborted" : refusal.code;
    noteDispatchProcessedOutcome({ outcome, reason });
    messageAuditTerminal?.note(outcome, { reason });
    return {
      status: "complete" as const,
      result: { queuedFinal, counts: dispatcher.getQueuedCounts() },
    };
  }
  const channel = normalizeLowercaseStringOrEmpty(ctx.Surface ?? ctx.Provider ?? "unknown");
  const chatId = ctx.To ?? ctx.From;
  const messageId =
    ctx.MessageSidFull ?? ctx.MessageSid ?? ctx.MessageSidFirst ?? ctx.MessageSidLast;
  const sessionKey =
    normalizeOptionalString(ctx.SessionKey) ?? normalizeOptionalString(ctx.CommandTargetSessionKey);
  const startTime = diagnosticsEnabled ? Date.now() : 0;
  const canTrackSession = diagnosticsEnabled && Boolean(sessionKey);
  const initialSessionStoreEntry = await resolveSessionStoreLookup(ctx, cfg);
  // resolveSessionStoreLookup is command-target-aware (it prefers
  // resolveCommandTurnTargetSessionKey), whereas the lifecycle's sessionKey is
  // source-first (ctx.SessionKey). On a native command turn that targets a
  // different session, the resolved entry can belong to the *target* while the
  // lifecycle reports the *source* key — so only carry the UUID when the entry
  // is for the same session the lifecycle reports, to avoid mis-associating a
  // session id with the wrong session key. When they diverge, emit sessionKey
  // only (prior behavior).
  const lifecycleSessionId =
    initialSessionStoreEntry.sessionKey === sessionKey
      ? initialSessionStoreEntry.entry?.sessionId
      : undefined;
  const operatorRefusal = readChannelOperatorRefusal(ctx);
  if (operatorRefusal) {
    const entry = initialSessionStoreEntry.entry;
    const sendPolicy = resolveSendPolicy({
      cfg,
      entry,
      sessionKey: initialSessionStoreEntry.sessionKey ?? sessionKey,
      channel: sessionDeliveryChannel(entry) ?? ctx.Surface ?? ctx.Provider,
      chatType: entry?.chatType,
    });
    const queuedFinal =
      operatorRefusal.text !== undefined &&
      sendPolicy === "allow" &&
      dispatcher.sendFinalReply({ text: operatorRefusal.text, isError: true });
    noteDispatchProcessedOutcome({ outcome: "error", reason: "operator-refused" });
    messageAuditTerminal?.note("error", { reason: "operator-refused" });
    return {
      status: "complete" as const,
      result: { queuedFinal, counts: dispatcher.getQueuedCounts() },
    };
  }
  const inboundText = ctx.Body ?? ctx.RawBody ?? "";
  const messageLifecycle = createDiagnosticMessageLifecycle({
    enabled: diagnosticsEnabled,
    channel,
    chatId,
    messageId,
    sessionKey,
    sessionId: lifecycleSessionId,
    // The target agent ingests the prompt for this turn even when a command
    // retargets execution to another session's agent.
    agentId: targetAgentId,
    source: "dispatch",
    get runId() {
      return diagnosticRunId;
    },
    processingReason: "message_start",
    startedAtMs: startTime,
    trackSessionState: canTrackSession,
    userPrompt: inboundText,
  });
  const traceAttributes = {
    surface: channel,
    hasSessionKey: Boolean(sessionKey),
    hasRunId: params.replyOptions?.runId !== undefined,
  };
  const replyHotPathTiming = createReplyHotPathTimingTracker({
    profilerEnabled: isReplyProfilerEnabled({ config: cfg }),
  });
  const traceReplyPhase = <T>(name: string, run: () => Promise<T> | T): Promise<T> =>
    replyHotPathTiming.measure(name, () =>
      measureDiagnosticsTimelineSpan(name, run, {
        phase: "agent-turn",
        config: cfg,
        attributes: traceAttributes,
      }),
    );
  let agentDispatchStartedAt = 0;

  // The model's own response is captured once, as soon as it is known, so error and
  // aborted terminals keep it even when later delivery or finalization throws.
  let capturedFinalResponse: string | undefined;
  const noteCapturedFinalResponse = (response: string) => {
    capturedFinalResponse = response;
  };
  const recordProcessed = (
    outcome: DispatchProcessedOutcome,
    processedOpts?: DispatchProcessedOptions,
  ) => {
    const opts =
      processedOpts?.finalResponse === undefined && capturedFinalResponse !== undefined
        ? { ...processedOpts, finalResponse: capturedFinalResponse }
        : processedOpts;
    noteDispatchProcessedOutcome({
      outcome,
      ...(opts?.reason !== undefined ? { reason: opts.reason } : {}),
    });
    messageAuditTerminal?.note(outcome, opts);
    if (diagnosticsEnabled) {
      replyHotPathTiming.logIfSlow(
        {
          channel,
          messageId,
          runId: diagnosticRunId,
          sessionId: lifecycleSessionId,
          sessionKey,
          outcome,
          reason: opts?.reason,
        },
        { beforeReplyResolver: agentDispatchStartedAt === 0 },
      );
    }
    // Admitted session identity: the agent turn owner is the operation admitted
    // for this turn — its sessionId is fresh when /new created a session mid-turn
    // (the pre-admission capture above is then stale) and present on a brand-new
    // session's first turn. Validate its key against the lifecycle's session key
    // so a command retarget or ACP binding never pairs another session's id with
    // this message; on divergence keep the prior captured value.
    const admittedTurnOwner = replyOperationRunState.agentTurnOwner;
    const admittedSessionId =
      admittedTurnOwner && admittedTurnOwner.key === sessionKey
        ? admittedTurnOwner.sessionId
        : undefined;
    messageLifecycle.markProcessed(outcome, {
      ...opts,
      ...(admittedSessionId !== undefined ? { sessionId: admittedSessionId } : {}),
    });
  };
  const finishReplyOperationAborted = () => {
    recordProcessed("skipped", { reason: "reply_operation_aborted" });
    return {
      status: "complete" as const,
      result: {
        queuedFinal: false,
        counts: dispatcher.getQueuedCounts(),
      },
    };
  };
  if (params.replyOptions?.abortSignal?.aborted) {
    return finishReplyOperationAborted();
  }

  const recordAgentDispatchStarted = () => {
    if (!diagnosticsEnabled || agentDispatchStartedAt > 0) {
      return;
    }
    agentDispatchStartedAt = Date.now();
    replyHotPathTiming.logPreparationIfSlow({
      channel,
      messageId,
      runId: params.replyOptions?.runId,
      sessionId: lifecycleSessionId,
      sessionKey,
    });
    logMessageDispatchStarted({
      channel,
      sessionKey: acpDispatchSessionKey,
      source: "replyResolver",
    });
  };

  const recordAgentDispatchCompleted = (
    outcome: DispatchProcessedOutcome,
    opts?: DispatchProcessedOptions,
  ) => {
    if (!diagnosticsEnabled || agentDispatchStartedAt <= 0) {
      return;
    }
    logMessageDispatchCompleted({
      channel,
      sessionKey: acpDispatchSessionKey,
      source: "replyResolver",
      durationMs: Date.now() - agentDispatchStartedAt,
      outcome,
      reason: opts?.reason,
      error: opts?.error,
    });
  };

  const markInboundDedupeReplayUnsafe = () => {
    replayUnsafeActivity = true;
  };

  const boundAcpDispatchSessionKey = state.allowInboundHandlers
    ? await resolveBoundAcpDispatchSessionKey({ ctx, cfg })
    : undefined;
  const acpDispatchSessionKey =
    boundAcpDispatchSessionKey ?? initialSessionStoreEntry.sessionKey ?? sessionKey;
  // initialSessionStoreEntry stays command-target-aware for handler/store
  // lookups (status/stop/model act on the target via CommandTargetSessionKey).
  // Reply-run ownership must stay SOURCE-keyed: a native command turn must not
  // wait on or contend with the target's active run. Bound ACP routing uses
  // acpDispatchSessionKey separately and must not move source admission.
  const sourceSessionKey = normalizeOptionalString(ctx.SessionKey);
  const dispatchOperationSessionKey =
    sourceSessionKey ?? initialSessionStoreEntry.sessionKey ?? sessionKey ?? acpDispatchSessionKey;
  const operationSessionStoreEntry =
    sourceSessionKey &&
    initialSessionStoreEntry.sessionKey &&
    sourceSessionKey !== initialSessionStoreEntry.sessionKey
      ? await resolveSessionStoreLookup(
          {
            ...ctx,
            // Strip target so store resolution follows the source SessionKey.
            CommandTargetSessionKey: undefined,
          },
          cfg,
        )
      : initialSessionStoreEntry;
  if (params.replyOptions?.abortSignal?.aborted) {
    return finishReplyOperationAborted();
  }
  const sourceInput = readReplySourceInput(normalizedParams.replyOptions);
  const initialDispatchReplyOperation = sourceInput
    ? sourceInput.mailbox.owner.active
    : dispatchOperationSessionKey
      ? getSessionControllerOperation(
          dispatchOperationSessionKey,
          operationSessionStoreEntry.storePath
            ? captureSessionTarget({
                storeScope: operationSessionStoreEntry.storePath,
                sessionKey: dispatchOperationSessionKey,
                agentId: operationSessionStoreEntry.agentId,
                incarnation: operationSessionStoreEntry.entry?.sessionId,
              })
            : undefined,
        )
      : undefined;
  const markProgress = () => {
    if (!canTrackSession || !sessionKey) {
      return;
    }
    markDiagnosticSessionProgress({ sessionKey });
    if (acpDispatchSessionKey && acpDispatchSessionKey !== sessionKey) {
      markDiagnosticSessionProgress({ sessionKey: acpDispatchSessionKey });
    }
  };
  const sessionStoreEntry = boundAcpDispatchSessionKey
    ? await resolveSessionStoreLookup({ ...ctx, SessionKey: boundAcpDispatchSessionKey }, cfg)
    : initialSessionStoreEntry;
  if (params.replyOptions?.abortSignal?.aborted) {
    return finishReplyOperationAborted();
  }
  const dispatchKind = resolveSessionDispatchKind(acpDispatchSessionKey, sessionStoreEntry.entry);
  const toSessionBinding = ({
    sessionKey: bindingSessionKey,
    entry,
    storePath,
  }: typeof sessionStoreEntry): ReplySessionBinding | undefined =>
    bindingSessionKey && entry?.sessionId
      ? {
          sessionKey: bindingSessionKey,
          sessionId: entry.sessionId,
          lifecycleRevision: entry.lifecycleRevision,
          storePath,
        }
      : undefined;
  let preparedSessionBinding = toSessionBinding(sessionStoreEntry);
  let preparedOperationSessionBinding = toSessionBinding(operationSessionStoreEntry);
  const sessionKeysMatch = (left?: string, right?: string) =>
    Boolean(
      left &&
      right &&
      normalizeExplicitSessionKey(left, ctx) === normalizeExplicitSessionKey(right, ctx),
    );
  const notePreparedSession = (binding: ReplySessionBinding) => {
    if (sessionKeysMatch(binding.sessionKey, sessionStoreEntry.sessionKey)) {
      preparedSessionBinding = binding;
    }
    if (sessionKeysMatch(binding.sessionKey, operationSessionStoreEntry.sessionKey)) {
      preparedOperationSessionBinding = binding;
    }
    params.replyOptions?.onSessionPrepared?.(binding);
  };
  const resolveOperationExpectedSessionId = () =>
    preparedOperationSessionBinding?.sessionId ?? operationSessionStoreEntry.entry?.sessionId;
  const resolvePreparedTranscriptBinding = (mirrorSessionKey?: string) =>
    preparedSessionBinding && sessionKeysMatch(mirrorSessionKey, preparedSessionBinding.sessionKey)
      ? preparedSessionBinding
      : undefined;
  const sessionAgentId = resolveSessionAgentId({
    sessionKey: acpDispatchSessionKey,
    config: cfg,
    fallbackAgentId: ctx.AgentId,
  });
  const sessionAgentCfg = resolveAgentConfig(cfg, sessionAgentId);
  const replyRoute = resolveEffectiveReplyRoute({ ctx, entry: sessionStoreEntry.entry });
  // Restore route thread context only from the active turn or the thread-scoped session key.
  // Do not read thread ids from the normalised session store here: `origin.threadId` can be
  // folded back into lastThreadId/deliveryContext during store normalisation and resurrect a
  // stale route after thread delivery was intentionally cleared.
  const routeThreadId = resolveRoutedDeliveryThreadId({
    ctx,
    sessionKey: acpDispatchSessionKey,
  });
  // Inherited sessions_send routes carry thread ids only when the stored route
  // proves the thread came from an explicit target, not session normalization.
  const routeReplyThreadId = replyRoute.threadId ?? routeThreadId;
  const inboundAudio = hasInboundAudio(ctx);
  const sessionTtsAuto = normalizeTtsAutoMode(sessionStoreEntry.entry?.ttsAuto);
  // A bound ACP key names an external harness, not a configured model-runtime owner.
  // Keep the source owner for Gateway dispatch while ACP execution uses the bound target below.
  const preparedReplyDispatchAgentId = boundAcpDispatchSessionKey
    ? resolveBoundAcpDispatchRuntimeOwner({ sessionKey, cfg, ctx })
    : sessionAgentId;
  let preparedReplyDispatchRuntime: PreparedReplyDispatchRuntime | undefined;
  let preparedTtsPreferences: PreparedTtsPreferences;
  try {
    // Channel monitors can retain an older config across hot reloads. The Gateway
    // publication owns admission; outside its lifecycle this returns undefined.
    preparedReplyDispatchRuntime = await traceReplyPhase(
      "reply.load_prepared_dispatch_runtime",
      async () => {
        const { loadPublishedGatewayReplyDispatchRuntime } = await loadPreparedModelRuntime();
        return await loadPublishedGatewayReplyDispatchRuntime({
          agentId: preparedReplyDispatchAgentId,
          demand: params.replyOptions?.scheduledAutomation ? "scheduled" : "interactive",
          abortSignal: params.replyOptions?.abortSignal,
          onRuntimeLease,
        });
      },
    );
    preparedTtsPreferences = await prepareTtsPreferences();
    params.replyOptions?.abortSignal?.throwIfAborted();
  } catch (error) {
    if (params.replyOptions?.abortSignal?.aborted && isAbortError(error)) {
      return finishReplyOperationAborted();
    }
    throw error;
  }
  const workspaceDir =
    preparedReplyDispatchRuntime?.workspaceDir ?? resolveAgentWorkspaceDir(cfg, sessionAgentId);
  const replyOperationCoordinator = createDispatchReplyOperationCoordinator({
    allowActiveQueueResolution,
    agentId: operationSessionStoreEntry.agentId ?? sessionAgentId,
    cfg,
    ctx,
    dispatcher,
    dispatchOperationSessionKey,
    initialDispatchReplyOperation,
    messageAuditTerminal,
    operationSessionStoreEntry,
    replyOptions: normalizedParams.replyOptions,
    resolveOperationExpectedSessionId,
    routeThreadId,
    sessionWorkerPlacementContext: normalizedParams.sessionWorkerPlacementContext,
  });
  const { getPreDispatchAbortSignal } = replyOperationCoordinator;
  const assertProgressCurrent = () => {
    assertAgentRunLifecycleGenerationCurrent(lifecycleGeneration);
    params.replyOptions?.abortSignal?.throwIfAborted();
    replyOperationCoordinator.getDispatchAbortSignal()?.throwIfAborted();
  };
  const verboseProgress = createShouldEmitVerboseProgress({
    agentId: sessionAgentId,
    sessionKey: acpDispatchSessionKey,
    storePath: sessionStoreEntry.storePath,
    initialExplicitLevel: sessionStoreEntry.entry?.verboseLevel,
    assertCurrent: assertProgressCurrent,
    fallbackLevel:
      normalizeVerboseLevel(
        sessionStoreEntry.entry?.verboseLevel ??
          sessionAgentCfg?.verboseDefault ??
          cfg.agents?.defaults?.verboseDefault ??
          "",
      ) ?? "off",
  });
  onDispose?.(verboseProgress.release);
  const pluginRegistry =
    preparedReplyDispatchRuntime?.inboundPluginRegistry ??
    (await traceReplyPhase("reply.load_runtime_plugin_registry_handle", async () => {
      const { loadAgentRuntimePluginRegistryHandle } = await traceReplyPhase(
        "reply.load_runtime_plugins",
        loadRuntimePlugins,
      );
      return loadAgentRuntimePluginRegistryHandle({
        config: cfg,
        workspaceDir,
        allowGatewaySubagentBinding: true,
      });
    }));
  const hookRunner = getGlobalHookRunner();
  const timestamp =
    ctx.Timestamp !== undefined && Number.isFinite(ctx.Timestamp) ? ctx.Timestamp : undefined;
  const messageIdForHook =
    ctx.MessageSidFull ?? ctx.MessageSid ?? ctx.MessageSidFirst ?? ctx.MessageSidLast;
  const hookCtx = { ...ctx };
  const buildHookState = (sourceCtx: FinalizedMsgContext) => {
    const nextHookContext = deriveInboundMessageHookContext(sourceCtx, {
      messageId: messageIdForHook,
    });
    const inboundClaim = toPluginInboundClaimPair(nextHookContext, {
      commandAuthorized: ctx.CommandAuthorized,
      wasMentioned: ctx.WasMentioned,
    });
    return {
      hookContext: nextHookContext,
      inboundClaimContext: inboundClaim.context,
      inboundClaimEvent: inboundClaim.event,
    };
  };
  const hookState = buildHookState(hookCtx);
  const { isGroup, groupId } = hookState.hookContext;
  let hookMediaPrepared = false;
  let hookMediaMetadataStaged = false;
  const prepareHookMediaMetadata = async () => {
    if (hookMediaPrepared) {
      return;
    }
    hookMediaPrepared = true;
    // Plugin hooks may run in a different Codex cwd from core dispatch, so
    // only actual hook/plugin-claim consumers get remote-cache media paths.
    // Keep ctx unstaged for the normal get-reply single-stage path.
    const staged = await traceReplyPhase("reply.stage_remote_media_for_dispatch", () =>
      stageRemoteInboundMediaIfNeeded({
        ctx: hookCtx,
        cfg,
        agentId: sessionAgentId,
        sessionKey: acpDispatchSessionKey,
        workspaceDir,
        remoteMediaMode: "cache",
        abortSignal: getPreDispatchAbortSignal(),
      }),
    );
    if (staged) {
      hookMediaMetadataStaged = true;
      Object.assign(hookState, buildHookState(hookCtx));
    }
  };
  const buildMessageReceivedHookContext = () => {
    const mediaRemoteHost = normalizeOptionalString(ctx.MediaRemoteHost);
    const { hookContext } = hookState;
    const hasUnstagedRemoteMediaMetadata = Boolean(hookContext.media?.length);
    if (hookMediaMetadataStaged || !mediaRemoteHost || !hasUnstagedRemoteMediaMetadata) {
      return hookContext;
    }
    const messageReceivedCtx = { ...hookCtx };
    // message_received hooks run before normal get-reply staging, so remote
    // host paths are not safe as live media. Keep originals as debug metadata.
    stripLegacyMediaContextFields(messageReceivedCtx);
    delete messageReceivedCtx.media;
    return {
      ...buildHookState(messageReceivedCtx).hookContext,
      mediaRemoteHost,
      mediaStagingPending: true,
      originalMedia: hookContext.media?.map((entry) => ({ ...entry })),
      originalMediaPath: hookContext.mediaPath,
      originalMediaUrl: hookContext.mediaUrl,
      originalMediaType: hookContext.mediaType,
      originalMediaPaths: hookContext.mediaPaths,
      originalMediaUrls: hookContext.mediaUrls,
      originalMediaTypes: hookContext.mediaTypes,
    };
  };
  const nextState = Object.assign(state, {
    ctx,
    cfg,
    dispatcher,
    sessionKey,
    traceReplyPhase,
    recordProcessed,
    noteCapturedFinalResponse,
    recordAgentDispatchStarted,
    recordAgentDispatchCompleted,
    markProcessing: () => messageLifecycle.markProcessing(),
    markIdle: (reason: string) => messageLifecycle.markIdle(reason),
    markInboundDedupeReplayUnsafe,
    acpDispatchSessionKey,
    dispatchKind,
    markProgress,
    sessionStoreEntry,
    notePreparedSession,
    resolvePreparedTranscriptBinding,
    sessionAgentId,
    dispatchOperationSessionKey,
    operationSessionStoreEntry,
    noteRunVerbosity: verboseProgress.noteRunVerbosity,
    assertProgressCurrent,
    shouldEmitVerboseProgress: verboseProgress.shouldEmit,
    shouldEmitFullVerboseProgress: verboseProgress.shouldEmitFull,
    shouldEmitVerboseProgressAsync: verboseProgress.shouldEmitAsync,
    shouldEmitFullVerboseProgressAsync: verboseProgress.shouldEmitFullAsync,
    replyRoute,
    routeReplyThreadId,
    inboundAudio,
    sessionTtsAuto,
    workspaceDir,
    preparedReplyDispatchRuntime,
    preparedTtsPreferences,
    pluginRegistry,
    replyOperationRunState,
    ...replyOperationCoordinator,
    hookRunner,
    timestamp,
    messageIdForHook,
    isGroup,
    groupId,
    hookState,
    prepareHookMediaMetadata,
    buildMessageReceivedHookContext,
  });
  return { status: "ready" as const, state: nextState };
}

type GatherDispatchRequestResult = Awaited<ReturnType<typeof gatherDispatchRequest>>;
export type GatherDispatchRequestReadyState = Extract<
  GatherDispatchRequestResult,
  { status: "ready" }
>["state"];
