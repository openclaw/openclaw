import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { isImplicitAcpWorkspaceCandidate } from "../../agents/agent-scope-config.js";
import {
  resolveAgentConfig,
  resolveAgentDir,
  resolveAgentWorkspaceDir,
  resolveAgentSkillsFilter,
} from "../../agents/agent-scope.js";
import { findModelInCatalog } from "../../agents/model-catalog-lookup.js";
import type { ModelCatalogSnapshot } from "../../agents/model-catalog.types.js";
import { prepareProvisionalModelProfile } from "../../agents/model-profile-selection.js";
import { NO_MODEL_CONFIGURED_MESSAGE } from "../../agents/model-selection-config.js";
import { resolveModelRefFromString } from "../../agents/model-selection.js";
import { publishedModelCatalogOwnerMatchesAgent } from "../../agents/prepared-model-catalog-owner.js";
import { resolveIngressWorkspaceOverrideForSessionRun } from "../../agents/spawned-context.js";
import { resolveEffectiveAgentRuntime } from "../../agents/thinking-runtime.js";
import { resolveAgentTimeoutMs } from "../../agents/timeout.js";
import { DEFAULT_AGENT_WORKSPACE_DIR } from "../../agents/workspace.js";
import { resolveSessionChannelModelOverride } from "../../channels/model-overrides.js";
import { type OpenClawConfig, getRuntimeConfig } from "../../config/config.js";
import { isSessionWorkStartInvalidatedError } from "../../config/sessions/lifecycle.js";
import { resolveSessionModelOverrideSource } from "../../config/sessions/model-override-provenance.js";
import { resolveSessionLimitSource } from "../../config/sessions/session-entry-provenance.js";
import { resolveCronSessionWorkspaceOwnershipError } from "../../cron/run-authority.js";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { measureDiagnosticsTimelineSpan } from "../../infra/diagnostics-timeline.js";
import { isFastTestRuntimeEnv } from "../../infra/env.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { ApplyMediaUnderstandingResult } from "../../media-understanding/apply.js";
import type { ExtractedFileImage } from "../../media-understanding/extracted-file-images.js";
import { hasStagedMediaFacts, isWorkspaceMediaCandidate } from "../../media/media-facts.js";
import { resolveProviderModelProfilePolicy } from "../../plugins/provider-model-profiles.js";
import { defaultRuntime } from "../../runtime.js";
import {
  isModelSelectionLocked,
  ModelSelectionLockedError,
} from "../../sessions/model-overrides.js";
import type { SessionControllerMailboxClaim } from "../../sessions/session-controller.contracts.js";
import {
  claimSessionControllerTask,
  releaseSessionControllerClaim,
} from "../../sessions/session-controller.mailbox.js";
import { createLazyImportLoader } from "../../shared/lazy-promise.js";
import { readToolGrant } from "../../shared/tool-grant.js";
import { readAgentDatabaseAdmissionRefusal } from "../../state/agent-database-admission.js";
import type { ReplyPayload } from "../reply-payload.js";
import { readChannelOperatorRefusal } from "../requester-profile.js";
import type { RuntimeMsgContext as MsgContext } from "../templating.js";
import { normalizeThinkLevel } from "../thinking.js";
import { finishCommandTurn } from "./command-turn-completion.js";
import { resolveDefaultModel } from "./directive-handling.defaults.js";
import { resolveActiveExplicitSteerSessionKey } from "./explicit-steer-routing.js";
import { resolveReplyDirectives } from "./get-reply-directives.js";
import {
  initFastReplySessionState,
  resolveGetReplyConfig,
  shouldUseReplyFastTestRuntime,
} from "./get-reply-fast-path.js";
import { handleInlineActions } from "./get-reply-inline-actions.js";
import { maybeResolveNativeSlashCommandFastReply } from "./get-reply-native-slash-fast-path.js";
import {
  applyLinkUnderstandingIfNeeded,
  canReadReplyAttachmentPaths,
  applyMediaUnderstandingIfNeeded,
  hasLinkCandidate,
  resolveReplyAgentScope,
} from "./get-reply-preprocessing.js";
import { runPreparedReply } from "./get-reply-run.js";
import { resolveActiveMediaModel } from "./get-reply-turn-model.js";
import {
  prepareInternalGetReplyOptions,
  withExtractedFileImages,
  type InternalGetReplyOptions,
} from "./get-reply.types.js";
import { finalizeInboundContext } from "./inbound-context.js";
import { hasInboundMedia, hasInboundMediaForUnderstanding } from "./inbound-media.js";
import { emitPreAgentMessageHooks } from "./message-preprocess-hooks.js";
import { createModelSelectionState, resolveTurnModelSelection } from "./model-selection.js";
import { getPreparedReplyDispatchRuntime } from "./prepared-reply-dispatch-context.js";
import { attachProgressNarratorToReplyOptions } from "./progress-narrator.js";
import { prepareReplyConversation } from "./prompt-session-context.js";
import { resolveQueueSettings } from "./queue/settings-runtime.js";
import { createReplyProbeModelLevelResolver } from "./reply-model-levels.js";
import { recordReplyPreparationFailure } from "./reply-operation-run-state.js";
import { assertReplyPreprocessingActive } from "./reply-preprocessing-abort.js";
import { prepareReplySourceInput, retireUnadoptedReplySource } from "./reply-source-binding.js";
import { createReplyTimingTracker, isReplyProfilerEnabled } from "./reply-timing-tracker.js";
import { resolveReplyTurnKind } from "./reply-turn-kind.js";
import { prepareReplyWorkspace, replyForUnavailableWorkspace } from "./reply-workspace.js";
import { withReplySessionDiffBaseline, type ReplyDiffBaseline } from "./session-diff-baseline.js";
import { resolveScheduledSessionModelSelection } from "./session-event-model-selection.js";
import { resolveReplySessionInitializationOptions } from "./session-initialization-admission.js";
import { SessionResetCleanupError } from "./session-reset-cleanup.js";
import { initSessionState, resolveReplySessionPreprocessingState } from "./session.js";
import { mergeSkillFilters } from "./skill-filter.js";
import { stageRemoteInboundMediaIfNeeded } from "./stage-remote-inbound-media.js";
import { resolveReplyStoredModelSelection } from "./stored-model-override.js";
import { createTypingController } from "./typing.js";

const stageReplyMediaRuntimeLoader = createLazyImportLoader(() => import("./stage-reply-media.js"));
const replyResolverTimingLog = createSubsystemLogger("auto-reply/reply-resolver-timing");

export async function getReplyFromConfig(
  ctx: MsgContext,
  options?: InternalGetReplyOptions,
  configOverride?: OpenClawConfig,
): Promise<ReplyPayload | ReplyPayload[] | undefined> {
  return withReplySessionDiffBaseline((baseline) =>
    resolveReplyFromConfig(ctx, options, configOverride, baseline),
  );
}

async function resolveReplyFromConfig(
  ctx: MsgContext,
  options: InternalGetReplyOptions | undefined,
  configOverride: OpenClawConfig | undefined,
  baseline: ReplyDiffBaseline,
): Promise<ReplyPayload | ReplyPayload[] | undefined> {
  const operatorRefusal = readChannelOperatorRefusal(ctx);
  if (operatorRefusal) {
    return operatorRefusal.text === undefined
      ? undefined
      : { text: operatorRefusal.text, isError: true };
  }
  let opts = prepareInternalGetReplyOptions(options, ctx);
  const isFastTestEnv = isFastTestRuntimeEnv();
  const preparedReplyDispatchRuntime = configOverride
    ? undefined
    : getPreparedReplyDispatchRuntime();
  const cfg =
    preparedReplyDispatchRuntime?.config ??
    resolveGetReplyConfig({
      getRuntimeConfig,
      isFastTestEnv,
      configOverride,
    });
  let source = await prepareReplySourceInput(ctx, cfg, opts);
  opts = source.options;
  let restoreClaim: SessionControllerMailboxClaim | undefined;
  try {
    const profilerEnabled = isReplyProfilerEnabled({ config: cfg });
    const resolverTiming = createReplyTimingTracker({
      log: replyResolverTimingLog,
      enabled: profilerEnabled,
    });
    const useFastTestBootstrap = resolverTiming.measureSync(
      "reply.resolve_fast_test_bootstrap",
      () =>
        shouldUseReplyFastTestRuntime({
          isFastTestEnv,
          cfg: configOverride,
        }),
    );
    const inboundMediaWasAlreadyStaged = hasStagedMediaFacts(ctx.media);
    const finalized = resolverTiming.measureSync("reply.finalize_context", () =>
      finalizeInboundContext(ctx),
    );
    const explicitSteerTargetSessionKey = resolverTiming.measureSync(
      "reply.resolve_explicit_steer_target",
      () => resolveActiveExplicitSteerSessionKey({ cfg, ctx: finalized }),
    );
    if (explicitSteerTargetSessionKey) {
      finalized.CommandTargetSessionKey = explicitSteerTargetSessionKey;
    }
    const initialAgentScope = await resolverTiming.measure("reply.resolve_agent_scope", () =>
      resolveReplyAgentScope({ cfg, ctx: finalized, signal: opts?.abortSignal }),
    );
    assertReplyPreprocessingActive(opts?.abortSignal);
    opts?.internalEventExecution?.assertCurrent?.();
    const refusal = readAgentDatabaseAdmissionRefusal(initialAgentScope.agentId);
    if (refusal) {
      return { text: `${refusal.reason}\n${refusal.repairHint}`, isError: true };
    }
    const agentSessionKey = initialAgentScope.agentSessionKey;
    const agentId = initialAgentScope.agentId;
    if (
      preparedReplyDispatchRuntime &&
      !publishedModelCatalogOwnerMatchesAgent(preparedReplyDispatchRuntime, agentId)
    ) {
      throw new Error(
        `reply model catalog owner changed from ${agentId} to ${preparedReplyDispatchRuntime.agentId}`,
      );
    }
    const preparedAgentDir = preparedReplyDispatchRuntime?.agentDir;
    const preparedWorkspaceDir = preparedReplyDispatchRuntime?.workspaceDir;
    const preparedModelCatalog: ModelCatalogSnapshot | undefined =
      preparedReplyDispatchRuntime?.modelCatalog;
    const traceAttributes = resolverTiming.measureSync("reply.resolve_trace_context", () => ({
      surface: normalizeOptionalString(finalized.Surface ?? finalized.Provider) ?? "unknown",
      hasSessionKey: Boolean(agentSessionKey),
      hasMedia: hasInboundMedia(finalized),
    }));
    const messageId = finalized.MessageSid ?? finalized.MessageSidFirst ?? finalized.MessageSidLast;
    let resolverTimingSessionKey = agentSessionKey;
    const logResolverTiming = (outcome: string, reason?: string, error?: string) =>
      resolverTiming.logIfSlow({
        message: `reply resolver timings surface=${traceAttributes.surface} messageId=${
          messageId ?? "unknown"
        } sessionKey=${resolverTimingSessionKey ?? "unknown"} agentId=${agentId}`,
        outcome,
        reason,
        error,
        details: {
          surface: traceAttributes.surface,
          messageId,
          sessionKey: resolverTimingSessionKey,
          agentId,
        },
      });
    const traceGetReplyPhase = <T>(name: string, run: () => Promise<T> | T): Promise<T> =>
      resolverTiming.measure(name, () =>
        measureDiagnosticsTimelineSpan(name, run, {
          phase: "agent-turn",
          config: cfg,
          attributes: traceAttributes,
        }),
      );
    const mergedSkillFilter = resolverTiming.measureSync("reply.resolve_skill_filter", () =>
      mergeSkillFilters(opts?.skillFilter, resolveAgentSkillsFilter(cfg, agentId)),
    );
    const optsWithSkillFilter =
      mergedSkillFilter !== undefined ? { ...opts, skillFilter: mergedSkillFilter } : opts;
    let extractedFileImages: ExtractedFileImage[] | undefined;
    let enableLocalPathSelfServe: ApplyMediaUnderstandingResult["enableLocalPathSelfServe"];
    const agentCfg = cfg.agents?.defaults;
    const agentEntry = resolveAgentConfig(cfg, agentId);
    const configuredThinkingDefault =
      normalizeThinkLevel(agentEntry?.thinkingDefault) ??
      normalizeThinkLevel(agentCfg?.thinkingDefault);
    const sessionCfg = cfg.session;
    const { defaultProvider, defaultModel, aliasIndex } = resolverTiming.measureSync(
      "reply.resolve_default_model",
      () =>
        resolveDefaultModel({
          cfg,
          agentId,
        }),
    );
    const turnModelOverride = resolveTurnModelSelection({
      cfg,
      agentId,
      defaultProvider,
      aliasIndex,
      options: opts,
    });
    let provider = turnModelOverride?.ref.provider ?? defaultProvider;
    let model = turnModelOverride?.ref.model ?? defaultModel;
    let hasResolvedTurnModelOverride = turnModelOverride !== undefined;
    let turnAuthProfile = turnModelOverride?.authProfile;

    const { workspaceDirRaw, workspaceDirForNativeCommand, agentDir, timeoutMs } =
      resolverTiming.measureSync("reply.resolve_workspace_agent_dir", () => {
        const workspaceDirRawLocal =
          resolveAgentWorkspaceDir(cfg, agentId) ?? DEFAULT_AGENT_WORKSPACE_DIR;
        return {
          workspaceDirRaw: workspaceDirRawLocal,
          workspaceDirForNativeCommand: preparedWorkspaceDir ?? workspaceDirRawLocal,
          agentDir: preparedAgentDir ?? resolveAgentDir(cfg, agentId),
          timeoutMs: resolveAgentTimeoutMs({
            cfg,
            overrideSeconds: opts?.timeoutOverrideSeconds,
            overrideMs: opts?.timeoutOverrideMs,
          }),
        };
      });
    const typing = resolverTiming.measureSync("reply.create_typing_controller", () => {
      const typingIntervalSeconds = agentCfg?.typingIntervalSeconds ?? 6;
      const controller = createTypingController({
        onReplyStart: opts?.onReplyStart,
        onCleanup: opts?.onTypingCleanup,
        typingIntervalSeconds,
        keepalive: opts?.typingKeepalive ?? true,
        log: defaultRuntime.log,
      });
      opts?.onTypingController?.(controller);
      return controller;
    });
    const rejectSessionPreparation = (error: Error): ReplyPayload => {
      typing.cleanup();
      recordReplyPreparationFailure(
        opts,
        error,
        error instanceof SessionResetCleanupError
          ? "session-directive-rejected"
          : error instanceof ModelSelectionLockedError
            ? "model-selection-locked"
            : undefined,
      );
      return { text: error.message };
    };

    const nativeSlashCommandFastReply = await traceGetReplyPhase(
      "reply.native_slash_command_fast_path",
      () =>
        maybeResolveNativeSlashCommandFastReply({
          ctx: finalized,
          cfg,
          agentId,
          agentDir,
          agentCfg,
          commandAuthorized: finalized.CommandAuthorized,
          defaultProvider,
          defaultModel,
          aliasIndex,
          provider,
          model,
          workspaceDir: workspaceDirForNativeCommand,
          preparedModelCatalog,
          typing,
          opts: optsWithSkillFilter,
          skillFilter: mergedSkillFilter,
        }),
    );
    if (nativeSlashCommandFastReply.handled) {
      logResolverTiming("completed", "native_slash_command_fast_path");
      return finishCommandTurn({
        opts,
        ctx: finalized,
        cfg,
        reply: nativeSlashCommandFastReply.reply,
      });
    }
    const optsWithCommandQueueOverride = nativeSlashCommandFastReply.queueModeOverride
      ? { ...optsWithSkillFilter, queueModeOverride: nativeSlashCommandFastReply.queueModeOverride }
      : optsWithSkillFilter;

    const acpWorkspaceProvisioningInput = isImplicitAcpWorkspaceCandidate(cfg, agentId)
      ? await traceGetReplyPhase("reply.resolve_acp_workspace_provisioning", async () => {
          const state = await resolveReplySessionPreprocessingState({ ctx: finalized, cfg });
          assertReplyPreprocessingActive(optsWithSkillFilter?.abortSignal);
          return {
            cfg,
            agentId,
            sessionKey: state.sessionKey,
            ...(state.sessionEntry ? { sessionEntry: state.sessionEntry } : {}),
          };
        })
      : { cfg, agentId, ...(agentSessionKey ? { sessionKey: agentSessionKey } : {}) };

    let workspace: Awaited<ReturnType<typeof prepareReplyWorkspace>>;
    try {
      workspace = await traceGetReplyPhase("reply.ensure_workspace", () =>
        prepareReplyWorkspace({
          dir: workspaceDirRaw,
          ensureBootstrapFiles: !agentCfg?.skipBootstrap && !isFastTestEnv,
          deferWorkspaceBootstrap: optsWithSkillFilter?.deferWorkspaceBootstrap,
          skipOptionalBootstrapFiles: agentCfg?.skipOptionalBootstrapFiles,
          useFastTestBootstrap,
          provisioningInput: acpWorkspaceProvisioningInput,
          abortSignal: optsWithSkillFilter?.abortSignal,
        }),
      );
    } catch (error) {
      const reply = replyForUnavailableWorkspace(error);
      if (!reply) {
        throw error;
      }
      typing.cleanup();
      return reply;
    }
    const workspaceDir = preparedWorkspaceDir ?? workspace.dir;
    const workspaceContext = { cfg, agentId, agentDir, workspaceDir };
    const skillSnapshotScope = { workspaceDir, config: cfg, agentId };

    const remoteMediaNeedsStaging =
      !isFastTestEnv &&
      !inboundMediaWasAlreadyStaged &&
      normalizeOptionalString(finalized.MediaRemoteHost) &&
      hasInboundMedia(finalized);
    const remoteMediaSessionState = remoteMediaNeedsStaging
      ? await resolveReplySessionPreprocessingState({ ctx: finalized, cfg })
      : undefined;
    if (remoteMediaSessionState) {
      const entry = remoteMediaSessionState.sessionEntry;
      const selectedSkills =
        entry?.skillLibrarySelections ??
        entry?.skillsSnapshot?.librarySelections ??
        finalized.SessionCreation?.skillLibrarySelections;
      const stagingSkillsSnapshot = selectedSkills?.length
        ? (
            await (
              await import("../../skills/runtime/session-snapshot.js")
            ).resolveReusableWorkspaceSkillSnapshot({
              ...skillSnapshotScope,
              executionWorkspaceDir: entry?.worktree?.canonicalWorkspaceDir ?? workspaceDir,
              existingSnapshot: entry?.skillsSnapshot,
              librarySelections: selectedSkills,
              skillFilter: mergedSkillFilter,
              skillOverrides: entry?.toolOverrides?.skills,
            })
          ).snapshot
        : undefined;
      assertReplyPreprocessingActive(optsWithSkillFilter?.abortSignal);
      await traceGetReplyPhase("reply.stage_remote_media_pre_understanding", () =>
        stageRemoteInboundMediaIfNeeded({
          ctx: finalized,
          cfg,
          agentId,
          sessionKey: remoteMediaSessionState.sessionKey,
          workspaceDir,
          skillsSnapshot: stagingSkillsSnapshot,
          abortSignal: optsWithSkillFilter?.abortSignal,
        }),
      );
    }

    const mediaUnderstandingRequested =
      !isFastTestEnv && hasInboundMediaForUnderstanding(finalized);
    const linkUnderstandingRequested = !isFastTestEnv && hasLinkCandidate(finalized);
    const preprocessingState =
      mediaUnderstandingRequested || linkUnderstandingRequested
        ? (remoteMediaSessionState ??
          (await traceGetReplyPhase("reply.resolve_session_preprocessing_state", () =>
            resolveReplySessionPreprocessingState({ ctx: finalized, cfg }),
          )))
        : undefined;
    assertReplyPreprocessingActive(optsWithSkillFilter?.abortSignal);
    const utilityModelSelectionLocked = isModelSelectionLocked(preprocessingState?.sessionEntry);

    if (mediaUnderstandingRequested) {
      let nativeMediaProvider = provider;
      let nativeMediaModel = model;
      if (
        preprocessingState?.sessionEntry &&
        !hasResolvedTurnModelOverride &&
        !utilityModelSelectionLocked
      ) {
        const { modelOverride: storedMediaModelOverride, autoFallbackPrimaryProbe } =
          await resolveReplyStoredModelSelection({
            sessionEntry: preprocessingState.sessionEntry,
            sessionStore: {},
            sessionKey: preprocessingState.sessionKey,
            parentSessionKey:
              preprocessingState.sessionEntry.parentSessionKey ??
              finalized.ModelParentSessionKey ??
              finalized.ParentSessionKey,
            defaultProvider,
            defaultModel,
            primaryProvider: provider,
            primaryModel: model,
            sessionModelSelectionLocked: utilityModelSelectionLocked,
            hasResolvedTurnModelOverride,
          });
        const nativeMediaSelection = autoFallbackPrimaryProbe ?? storedMediaModelOverride;
        if (nativeMediaSelection) {
          nativeMediaProvider = nativeMediaSelection.provider;
          nativeMediaModel = nativeMediaSelection.model;
        }
      }
      const mediaResult = await traceGetReplyPhase("reply.apply_media_understanding", () =>
        applyMediaUnderstandingIfNeeded({
          ctx: finalized,
          recordAudioApiKeyFailures:
            optsWithSkillFilter?.userTurnTranscriptRecorder?.recordAudioApiKeyFailures,
          ...workspaceContext,
          activeModel: resolveActiveMediaModel(provider, model, preparedModelCatalog?.entries),
          nativeCapabilityModel: resolveActiveMediaModel(
            nativeMediaProvider,
            nativeMediaModel,
            preparedModelCatalog?.entries,
          ),
          selfServeLocalPaths: false,
          restrictToConfiguredAudio: utilityModelSelectionLocked,
        }),
      );
      extractedFileImages = mediaResult?.extractedFileImages;
      enableLocalPathSelfServe = mediaResult?.enableLocalPathSelfServe;
    }
    let selectPreparedLinks: ((edited: string) => string) | undefined;
    if (linkUnderstandingRequested && !utilityModelSelectionLocked) {
      await traceGetReplyPhase("reply.apply_link_understanding", () =>
        applyLinkUnderstandingIfNeeded({
          onPreparedLinks: optsWithSkillFilter?.turnAdoptionLifecycle?.readQueuedEdit
            ? (select) => {
                selectPreparedLinks = select;
              }
            : undefined,
          ctx: finalized,
          cfg,
          signal: optsWithSkillFilter?.abortSignal,
        }),
      );
    }
    assertReplyPreprocessingActive(optsWithSkillFilter?.abortSignal);
    emitPreAgentMessageHooks({
      ctx: finalized,
      cfg,
      isFastTestEnv,
    });

    const commandAuthorized = finalized.CommandAuthorized;
    let sessionState: Awaited<ReturnType<typeof initSessionState>>;
    try {
      sessionState = useFastTestBootstrap
        ? await initFastReplySessionState({
            ctx: finalized,
            cfg,
            agentId,
            commandAuthorized,
            workspaceDir,
          })
        : await traceGetReplyPhase("reply.init_session_state", () =>
            initSessionState({
              ...resolveReplySessionInitializationOptions(optsWithSkillFilter),
              ctx: finalized,
              cfg,
              commandAuthorized,
            }),
          );
    } catch (error) {
      if (error instanceof ModelSelectionLockedError || error instanceof SessionResetCleanupError) {
        return rejectSessionPreparation(error);
      }
      throw error;
    }
    const awaitSessionDiffBaseline = useFastTestBootstrap
      ? undefined
      : baseline.start({ cfg, agentId, workspaceDir, sessionState }, traceGetReplyPhase);
    const {
      sessionCtx,
      sessionEntry,
      initialSessionEntry,
      sessionEntryHandle,
      previousSessionEntry,
      previousSessionMemory,
      previousSessionResetMessages,
      sessionStore,
      sessionKey,
      runtimePolicySessionKey,
      sessionId,
      isNewSession,
      resetTriggered,
      systemSent,
      storePath,
      sessionScope,
      groupResolution,
      isGroup,
      triggerBodyNormalized,
      bodyStripped,
    } = sessionState;
    const replySession = { sessionEntry, sessionStore, sessionKey, storePath };
    const replyContext = { ...workspaceContext, ...replySession };
    const sessionModelSelectionLocked = isModelSelectionLocked(sessionEntry);
    const scheduledModel = opts?.scheduledAutomation
      ? await resolveScheduledSessionModelSelection({
          automation: opts.scheduledAutomation,
          cfg,
          agentId,
          agentDir,
          workspaceDir,
          sessionKey,
          sessionEntry,
          publishedRuntime: preparedReplyDispatchRuntime,
        })
      : undefined;
    if (scheduledModel && !sessionModelSelectionLocked) {
      provider = scheduledModel.provider;
      model = scheduledModel.model;
      hasResolvedTurnModelOverride = true;
      turnAuthProfile = scheduledModel.configuredProfileId
        ? { provider, model, profileId: scheduledModel.configuredProfileId }
        : undefined;
    }
    if (sessionModelSelectionLocked && hasResolvedTurnModelOverride) {
      provider = defaultProvider;
      model = defaultModel;
      hasResolvedTurnModelOverride = false;
      turnAuthProfile = undefined;
    }
    const admittedSessionSettings = optsWithCommandQueueOverride?.admittedSessionSettings;
    const turnToolOverrides = admittedSessionSettings
      ? admittedSessionSettings.toolOverrides
      : sessionEntry.toolOverrides;
    const optsWithSessionSkillOverrides = {
      ...optsWithCommandQueueOverride,
      ...(scheduledModel ? { thinkingLevelOverride: scheduledModel.thinkingLevelOverride } : {}),
      ...(scheduledModel && opts?.scheduledAutomation && !sessionModelSelectionLocked
        ? {
            scheduledAutomation: {
              ...opts.scheduledAutomation,
              modelFallbackPolicy: {
                useSubagentFallbacks: scheduledModel.useSubagentFallbacks,
                inheritDefaultFallbacksForAgentStringModel:
                  scheduledModel.inheritDefaultFallbacksForAgentStringModel,
                sessionModelOverrideSource:
                  scheduledModel.modelSource === "session"
                    ? (resolveSessionModelOverrideSource(sessionEntry) ?? undefined)
                    : undefined,
              },
            },
          }
        : {}),
      ...(turnToolOverrides?.skills ? { skillOverrides: turnToolOverrides.skills } : {}),
      ...(awaitSessionDiffBaseline ? { awaitSessionDiffBaseline } : {}),
    };
    const resolvedOpts = attachProgressNarratorToReplyOptions({
      cfg,
      agentId,
      userMessage: finalized.agentText,
      opts: optsWithSessionSkillOverrides,
      disabled: sessionModelSelectionLocked,
    });
    let { abortedLastRun } = sessionState;
    resolverTimingSessionKey = sessionKey ?? resolverTimingSessionKey;
    resolvedOpts?.onSessionPrepared?.({
      sessionKey,
      sessionId,
      lifecycleRevision: sessionEntry.lifecycleRevision,
      storePath,
    });

    if (resetTriggered && normalizeOptionalString(bodyStripped)) {
      const { applyResetModelOverride } = await import("./session-reset-model.js");
      try {
        await applyResetModelOverride({
          ...replyContext,
          bodyStripped,
          sessionCtx,
          sessionEntryHandle,
          defaultProvider,
          defaultModel,
          aliasIndex,
        });
      } catch (error) {
        if (
          error instanceof ModelSelectionLockedError ||
          isSessionWorkStartInvalidatedError(error)
        ) {
          return rejectSessionPreparation(error);
        }
        throw error;
      }
    }

    const channelModelOverride = cfg.channels?.modelByChannel
      ? resolveSessionChannelModelOverride({
          cfg,
          sessionEntry,
          sessionKey,
          ctx: sessionCtx,
          groupResolution,
        })
      : null;
    const resolvedChannelModelOverride =
      channelModelOverride && !hasResolvedTurnModelOverride && !sessionModelSelectionLocked
        ? resolveModelRefFromString({
            cfg,
            agentId,
            raw: channelModelOverride.model,
            defaultProvider,
            aliasIndex,
          })
        : null;
    const primaryProvider = resolvedChannelModelOverride?.ref.provider ?? defaultProvider;
    const primaryModel = resolvedChannelModelOverride?.ref.model ?? defaultModel;
    const {
      modelOverride: storedModelOverride,
      autoFallbackPrimaryProbe,
      hasEffectiveStoredModelOverride,
    } = await resolveReplyStoredModelSelection({
      sessionEntry,
      sessionStore,
      sessionKey,
      parentSessionKey:
        sessionEntry.parentSessionKey ??
        sessionCtx.ModelParentSessionKey ??
        sessionCtx.ParentSessionKey,
      defaultProvider,
      defaultModel,
      primaryProvider,
      primaryModel,
      sessionModelSelectionLocked,
      hasResolvedTurnModelOverride,
    });
    if (storedModelOverride) {
      provider = storedModelOverride.provider;
      model = storedModelOverride.model;
    }
    if (
      !hasResolvedTurnModelOverride &&
      !hasEffectiveStoredModelOverride &&
      resolvedChannelModelOverride
    ) {
      provider = resolvedChannelModelOverride.ref.provider;
      model = resolvedChannelModelOverride.ref.model;
    }
    const producingRunModel = opts?.internalEventExecution?.producingRunModel;
    if (
      producingRunModel &&
      !sessionModelSelectionLocked &&
      !hasResolvedTurnModelOverride &&
      !hasEffectiveStoredModelOverride &&
      !resolvedChannelModelOverride
    ) {
      provider = producingRunModel.provider;
      model = producingRunModel.model;
    }

    const conversation =
      resolvedOpts?.replyConversation ??
      prepareReplyConversation({
        ctx: sessionCtx,
        sessionEntry: sessionStore[sessionKey] ?? sessionEntry,
        groupResolution,
      });

    const directiveResult = await traceGetReplyPhase("reply.resolve_directives", () =>
      resolveReplyDirectives({
        ctx: finalized,
        ...replyContext,
        agentCfg,
        sessionCtx,
        runtimePolicySessionKey,
        sessionScope,
        conversation,
        isGroup,
        triggerBodyNormalized,
        resetTriggered,
        commandAuthorized,
        defaultProvider,
        defaultModel,
        primaryProvider,
        primaryModel,
        aliasIndex,
        provider,
        model,
        hasResolvedTurnModelOverride,
        typing,
        opts: withExtractedFileImages(resolvedOpts, extractedFileImages),
        skillFilter: mergedSkillFilter,
        preparedModelCatalog,
      }),
    );
    if (directiveResult.kind === "reply") {
      logResolverTiming("completed", "directive_reply");
      return finishCommandTurn({ opts, ctx: finalized, cfg, reply: directiveResult.reply });
    }
    const {
      command,
      defaultActivation,
      provider: resolvedProvider,
      model: resolvedModel,
      requestedRouteResolution,
      modelState,
      resolveModelLevels,
      inlineStatusRequested,
      perMessageQueueMode,
    } = directiveResult.result;
    let { directives } = directiveResult.result;
    provider = resolvedProvider;
    model = resolvedModel;

    const maybeEmitMissingResetHooks = async () => {
      if (!resetTriggered || !command.isAuthorizedSender || command.resetHookTriggered) {
        return;
      }
      const resetMatch = command.commandBodyNormalized.match(/^\/(new|reset)(?:\s|$)/i);
      if (!resetMatch) {
        return;
      }
      const { emitResetCommandHooks } = await import("./commands-reset-hooks.js");
      const action = resetMatch[1]?.toLowerCase() === "reset" ? "reset" : "new";
      await resolvedOpts?.awaitSessionDiffBaseline?.();
      assertReplyPreprocessingActive(resolvedOpts?.abortSignal);
      await emitResetCommandHooks({
        action,
        agentId,
        ctx,
        cfg,
        command,
        sessionKey,
        storePath,
        sessionEntry,
        previousSessionEntry,
        previousSessionMemory,
        previousSessionResetMessages,
        onObservedReplyDelivery: resolvedOpts?.onObservedReplyDelivery,
        workspaceDir,
      });
    };

    const shouldPrepareStatusThinkingCatalog =
      inlineStatusRequested ||
      directives.hasStatusDirective ||
      command.commandBodyNormalized.trim() === "/status";
    const statusThinkingCatalog = shouldPrepareStatusThinkingCatalog
      ? await traceGetReplyPhase("reply.prepare_status_thinking_catalog", () => {
          assertReplyPreprocessingActive(resolvedOpts?.abortSignal);
          return racePromiseWithAbortSignal(
            modelState.resolveThinkingCatalog(),
            resolvedOpts?.abortSignal,
          );
        })
      : undefined;
    assertReplyPreprocessingActive(resolvedOpts?.abortSignal);

    const inlineActionResult = await traceGetReplyPhase("reply.handle_inline_actions", () =>
      handleInlineActions({
        ...directiveResult.result,
        ctx,
        sessionCtx,
        runtimePolicySessionKey,
        ...replyContext,
        ...(initialSessionEntry ? { initialSessionEntry } : {}),
        allowCreateSessionEntry: useFastTestBootstrap && initialSessionEntry === undefined,
        previousSessionEntry,
        previousSessionMemory,
        previousSessionResetMessages,
        sessionScope,
        isGroup,
        opts: withExtractedFileImages(resolvedOpts, extractedFileImages),
        typing,
        defaultActivation: () => defaultActivation,
        thinkingCatalog: statusThinkingCatalog,
        resolveDefaultThinkingLevel: modelState.resolveDefaultThinkingLevel,
        provider,
        model,
        execOverrides: undefined,
        abortedLastRun,
        skillFilter: mergedSkillFilter,
      }),
    );
    await maybeEmitMissingResetHooks();
    if (inlineActionResult.kind === "reply") {
      logResolverTiming("completed", "inline_action_reply");
      return finishCommandTurn({ opts, ctx: finalized, cfg, reply: inlineActionResult.reply });
    }
    directives = inlineActionResult.directives;
    const explicitSkillSelections = inlineActionResult.explicitSkillSelections;
    const queueModeOverride = inlineActionResult.queueModeOverride;
    let preparedReplyOpts = withExtractedFileImages(resolvedOpts, extractedFileImages);
    abortedLastRun = inlineActionResult.abortedLastRun ?? abortedLastRun;
    if (!model) {
      return rejectSessionPreparation(new Error(NO_MODEL_CONFIGURED_MESSAGE));
    }
    let runAutoFallbackPrimaryProbe =
      directives.hasModelDirective ||
      (autoFallbackPrimaryProbe &&
        resolvedOpts?.operatorAuthority?.modelPolicy &&
        !resolvedOpts.operatorAuthority.modelPolicy.allows(autoFallbackPrimaryProbe))
        ? undefined
        : autoFallbackPrimaryProbe;
    let runProvider = runAutoFallbackPrimaryProbe?.provider ?? provider;
    let runModel = runAutoFallbackPrimaryProbe?.model ?? model;
    let runModelState = modelState;
    let resolveRunModelLevels = resolveModelLevels;
    if (runAutoFallbackPrimaryProbe) {
      try {
        runModelState = await createModelSelectionState({
          cfg,
          agentId,
          agentCfg,
          ...replySession,
          parentSessionKey:
            sessionEntry.parentSessionKey ??
            sessionCtx.ModelParentSessionKey ??
            sessionCtx.ParentSessionKey,
          defaultProvider,
          defaultModel,
          primaryProvider,
          primaryModel,
          provider: runProvider,
          model: runModel,
          hasModelDirective: false,
          skipStoredModelOverride: true,
          hasResolvedTurnModelOverride,
          preparedModelCatalog,
          operatorAuthority: resolvedOpts?.operatorAuthority,
        });
      } catch (error) {
        if (
          error instanceof ModelSelectionLockedError ||
          isSessionWorkStartInvalidatedError(error)
        ) {
          return rejectSessionPreparation(error);
        }
        throw error;
      }
      const recording = finalized.media?.some((fact) => fact.nativeAudio);
      if (runModelState.model && (recording || runModelState.operatorModelOverride)) {
        if (
          recording &&
          (runProvider !== runModelState.provider || runModel !== runModelState.model)
        ) {
          runAutoFallbackPrimaryProbe = undefined;
        }
        runProvider = runModelState.provider;
        runModel = runModelState.model;
      }
    }
    const runRuntime = resolveEffectiveAgentRuntime({
      cfg,
      provider: runProvider,
      modelId: runModel,
      agentId,
      sessionKey: runtimePolicySessionKey,
      sessionEntry,
    });
    const thinkingModel = findModelInCatalog(
      runModelState.allowedModelCatalog,
      runProvider,
      runModel,
    );
    const preparedModelProfile = prepareProvisionalModelProfile({
      sessionEntry,
      config: cfg,
      agentId,
      provider: runProvider,
      modelId: runModel,
      wireModelId: thinkingModel?.id,
      selectedModel: thinkingModel,
      modelParams: thinkingModel?.params,
      runtime: runRuntime,
      policy: resolveProviderModelProfilePolicy({ provider: runProvider }),
    });
    if (runAutoFallbackPrimaryProbe) {
      resolveRunModelLevels = await createReplyProbeModelLevelResolver({
        modelState: runModelState,
        abortSignal: resolvedOpts?.abortSignal,
        previous: resolveModelLevels,
        directives,
        sessionEntry,
        thinkingLevelOverride: resolvedOpts?.thinkingLevelOverride,
        configuredThinkingDefault,
        hasConfiguredReasoningDefault:
          agentEntry?.reasoningDefault != null || agentCfg?.reasoningDefault != null,
      });
    }
    const modelLevels = await resolveRunModelLevels(preparedModelProfile);

    let workspaceNotice: string | undefined;
    let workspaceRestoreError: Error | undefined;
    const worktreeEntry = sessionEntryHandle?.getCurrent() ?? sessionEntry;
    const scheduledAutomation = preparedReplyOpts?.scheduledAutomation;
    if (scheduledAutomation) {
      if (!sessionKey) {
        throw new Error("A scheduled session turn requires its admitted session key");
      }
      const ownershipError = resolveCronSessionWorkspaceOwnershipError({
        cfg,
        agentId,
        sessionKey,
        admissionSource: scheduledAutomation.admissionSource,
        ownerSessionKey: scheduledAutomation.job.owner?.sessionKey,
        hasWorkspaceBinding: Boolean(
          worktreeEntry.worktree ||
          resolveIngressWorkspaceOverrideForSessionRun({
            spawnedBy: worktreeEntry.spawnedBy,
            workspaceDir: worktreeEntry.spawnedWorkspaceDir,
            cwd: worktreeEntry.spawnedCwd,
          }),
        ),
      });
      if (ownershipError) {
        throw new Error(ownershipError);
      }
      if (worktreeEntry.worktree) {
        await scheduledAutomation.occurrence.admitRequester({
          agentId,
          operatorAuthority: preparedReplyOpts?.operatorAuthority,
        });
      }
    }
    if (sessionKey && worktreeEntry.worktree) {
      const { resolveSessionWorktree } =
        await import("../../agents/worktrees/session-lifecycle.js");
      try {
        const prepared = await resolveSessionWorktree({
          binding: worktreeEntry.worktree,
          label: worktreeEntry.label ?? worktreeEntry.displayName,
          sessionKey,
          createdAt: worktreeEntry.createdAt,
          updatedAt: worktreeEntry.updatedAt,
          assertCurrent: () => {
            preparedReplyOpts?.abortSignal?.throwIfAborted();
            scheduledAutomation?.assertCurrent();
          },
          turn: true,
          restore: {
            signal: preparedReplyOpts?.abortSignal,
            runId: preparedReplyOpts?.runId,
            onStart: async () => {
              const input = source.input;
              const interrupts =
                finalized.InboundEventKind !== "room_event" &&
                (resetTriggered ||
                  command.softResetTriggered === true ||
                  resolveQueueSettings({
                    cfg,
                    channel: sessionCtx.Provider,
                    chatType: sessionCtx.ChatType,
                    sessionEntry: worktreeEntry,
                    inlineMode:
                      queueModeOverride ??
                      preparedReplyOpts?.queueModeOverride ??
                      perMessageQueueMode,
                  }).mode === "interrupt");
              if (input && !input.claim && input.mailbox.owner.active && !interrupts) {
                restoreClaim = await claimSessionControllerTask(
                  input,
                  () => {},
                  resolveReplyTurnKind(preparedReplyOpts),
                );
              }
              await typing.startTypingLoop();
            },
          },
        });
        workspaceNotice = prepared?.notice;
        baseline.resumeAfterRestore();
      } catch (error) {
        if (!isSessionWorkStartInvalidatedError(error)) {
          throw error;
        }
        workspaceRestoreError = error;
      }
    }

    let stagedAttachmentPaths: ReadonlyMap<number, string> = hasStagedMediaFacts(finalized.media)
      ? new Map(
          (finalized.media ?? []).flatMap((fact, index) =>
            fact.path && isWorkspaceMediaCandidate(fact) ? [[index, fact.path] as const] : [],
          ),
        )
      : new Map<number, string>();
    let unavailableMediaIndexes: ReadonlySet<number> | undefined;
    if (
      !useFastTestBootstrap &&
      !workspaceRestoreError &&
      sessionKey &&
      !inboundMediaWasAlreadyStaged &&
      !hasStagedMediaFacts(ctx.media) &&
      hasInboundMedia(ctx)
    ) {
      // Direct callers can derive a key during session preparation. Reserve the
      // same source a queued follow-up will consume before staging its files.
      if (!source.input) {
        source = await prepareReplySourceInput(
          { ...ctx, AgentId: agentId, SessionKey: sessionKey },
          cfg,
          preparedReplyOpts,
        );
        preparedReplyOpts = source.options;
      }
      const stagingSessionEntry =
        sessionEntryHandle?.getCurrent() ?? sessionStore?.[sessionKey] ?? sessionEntry;
      const stageResult = await traceGetReplyPhase("reply.stage_media", async () =>
        (await stageReplyMediaRuntimeLoader.load()).stageReplyMedia({
          run: preparedReplyOpts,
          sourceInput: source.input,
          ctx,
          sessionCtx,
          cfg,
          agentId,
          sessionKey,
          workspaceDir,
          sessionEntry: stagingSessionEntry,
          skillFilter: preparedReplyOpts?.skillFilter,
          skillOverrides: preparedReplyOpts?.skillOverrides,
          abortSignal: preparedReplyOpts?.abortSignal,
          awaitSessionDiffBaseline: preparedReplyOpts?.awaitSessionDiffBaseline,
        }),
      );
      stagedAttachmentPaths = stageResult.staged;
      unavailableMediaIndexes = stageResult.unavailable?.size
        ? new Set(stageResult.unavailable.keys())
        : undefined;
    }

    if (
      enableLocalPathSelfServe &&
      resolvedOpts?.disableTools !== true &&
      (await canReadReplyAttachmentPaths({
        cfg,
        agentId,
        sessionKey,
        runtimePolicySessionKey,
        sessionCtx,
        workspaceDir,
        stagedAttachmentCount: stagedAttachmentPaths.size,
        spawnedBy: resolveSessionLimitSource(sessionEntry).sessionKey,
        senderIsOwner: command.senderIsOwner,
        modelProvider: runProvider,
        modelId: runModel,
        operatorProfileId: resolvedOpts?.operatorAuthority?.profileId,
        toolsAllow: readToolGrant(resolvedOpts),
        sessionEntry,
      }))
    ) {
      enableLocalPathSelfServe(
        [finalized, sessionCtx],
        stagedAttachmentPaths.size > 0 ? stagedAttachmentPaths : undefined,
      );
    }

    logResolverTiming("milestone", "before_run_prepared_reply");
    const replyResult = await traceGetReplyPhase("reply.run_prepared_reply", () =>
      runPreparedReply({
        ...directiveResult.result,
        ...(selectPreparedLinks ? { selectPreparedLinks } : {}),
        ...(unavailableMediaIndexes ? { unavailableMediaIndexes } : {}),
        ...(workspaceNotice ? { workspaceNotice } : {}),
        ...(workspaceRestoreError ? { workspaceRestoreError } : {}),
        ctx,
        sessionCtx,
        runtimePolicySessionKey,
        conversation,
        ...replyContext,
        agentCfg,
        sessionCfg,
        commandAuthorized,
        directives,
        ...modelLevels,
        modelState: runModelState,
        provider: runProvider,
        preparedModelProfile: modelLevels.preparedModelProfile ?? preparedModelProfile,
        model: runModel,
        ...(hasResolvedTurnModelOverride &&
        turnAuthProfile?.provider === runProvider &&
        turnAuthProfile.model === runModel
          ? { configuredProfileId: turnAuthProfile.profileId }
          : {}),
        requestedRouteResolution: runAutoFallbackPrimaryProbe
          ? runModelState.requestedRouteResolution
          : requestedRouteResolution,
        typing,
        opts: queueModeOverride ? { ...preparedReplyOpts, queueModeOverride } : preparedReplyOpts,
        defaultModel: defaultModel ?? runModel,
        timeoutMs,
        isNewSession,
        resetTriggered,
        systemSent,
        sessionId,
        abortedLastRun,
        explicitSkillSelections,
        autoFallbackPrimaryProbe: runAutoFallbackPrimaryProbe,
      }),
    );
    if (profilerEnabled) {
      logResolverTiming("completed", "prepared_reply");
    }
    return replyResult;
  } finally {
    if (restoreClaim && !restoreClaim.operation) {
      releaseSessionControllerClaim(restoreClaim);
    }
    if (source.created) {
      retireUnadoptedReplySource(source.input);
    }
  }
}
