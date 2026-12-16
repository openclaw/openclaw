import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { normalizeOptionalTrimmedStringList } from "@openclaw/normalization-core/string-normalization";
import { resolveFastModeState } from "../../agents/fast-mode.js";
import {
  findModelInCatalog,
  prepareModelRunCapabilities,
  type PreparedModelThinkingCapability,
} from "../../agents/model-catalog-lookup.js";
import type { ModelFallbackProbeOptions } from "../../agents/model-fallback-attempt.js";
import type { PreparedCandidateModelProfile } from "../../agents/model-profile.types.js";
import { buildThinkingCatalog } from "../../agents/model-thinking-default-core.js";
import { resolveConfiguredThinkingDefault } from "../../agents/model-thinking-default.js";
import {
  normalizeThinkingCatalogProviders,
  resolveCandidateAgentRuntime,
  resolveCandidateThinkingLevel,
} from "../../agents/thinking-runtime.js";
import { normalizeChatType } from "../../channels/chat-type.js";
import { getChannelPlugin } from "../../channels/plugins/index.js";
import type { ChannelId } from "../../channels/plugins/types.public.js";
import { normalizeAnyChannelId, normalizeChatChannelId } from "../../channels/registry.js";
import type { InternalChannelThreadingToolContext } from "../../channels/threading-tool-context-internal.js";
import { resolveCommandSecretRefsViaGateway } from "../../cli/command-secret-gateway.js";
import {
  getAgentRuntimeCommandSecretTargetIds,
  getAgentRuntimeOptionalCommandSecretPaths,
  getScopedChannelsCommandSecretTargets,
} from "../../cli/command-secret-targets.js";
import { resolveMessageSecretScope } from "../../cli/message-secret-scope.js";
import { selectLiveRuntimeConfig, type OpenClawConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions.js";
import {
  isTrustedMessageActionTurnIngress,
  mintMessageActionTurnCapability,
  resolveMessageActionTurnCapabilityLifetime,
} from "../../gateway/message-action-turn-capability.js";
import {
  buildAgentHookContextChannelFields,
  buildAgentHookContextIdentityFields,
} from "../../plugins/hook-agent-context.js";
import type { PluginHookAgentContext } from "../../plugins/hook-types.js";
import { readUserTurnPromptReactionSource } from "../../sessions/user-turn-transcript-admission.js";
import { isInternalMessageChannel } from "../../utils/message-channel.js";
import { isReasoningTagProvider } from "../../utils/provider-utils.js";
import type { TemplateContext } from "../templating.js";
import {
  normalizeThinkLevel,
  resolveThinkingSelectionForModel,
  type ThinkLevel,
} from "../thinking.js";
import { resolveRunAuthProfile } from "./agent-runner-auth-profile.js";
import type { AgentTurnParams } from "./agent-runner-execution.types.js";
import {
  buildReplyRunStateParams,
  resolveModelFallbackOptions,
  resolveReplyScheduledToolPolicy,
  resolveRunModelHasVision,
} from "./agent-runner-run-params.js";
import { hasInboundAudio } from "./inbound-media.js";
import { resolveOriginMessageProvider } from "./origin-routing.js";
import type { FollowupRun } from "./queue.js";
import { readChannelSourceTurnId } from "./source-turn-id.js";
export { resolveModelFallbackOptions } from "./agent-runner-run-params.js";

type EmbeddedReplyRoute = Pick<
  FollowupRun,
  | "originatingChannel"
  | "originatingTo"
  | "originatingAccountId"
  | "originatingChatType"
  | "originatingThreadId"
  | "originatingReplyToId"
  | "originatingReplyToMode"
>;

export async function resolveQueuedReplyExecutionConfig(
  config: OpenClawConfig,
  params?: {
    originatingChannel?: string;
    messageProvider?: string;
    originatingAccountId?: string;
    agentAccountId?: string;
  },
): Promise<OpenClawConfig> {
  const runtimeConfig = selectLiveRuntimeConfig(config);
  const { resolvedConfig } = await resolveCommandSecretRefsViaGateway({
    config: runtimeConfig,
    commandName: "reply",
    targetIds: getAgentRuntimeCommandSecretTargetIds({ config: runtimeConfig }),
    optionalActivePaths: getAgentRuntimeOptionalCommandSecretPaths(runtimeConfig),
  });
  const baseResolvedConfig = resolvedConfig ?? runtimeConfig;

  const scope = resolveMessageSecretScope({
    channel: params?.originatingChannel,
    fallbackChannel: params?.messageProvider,
    accountId: params?.originatingAccountId,
    fallbackAccountId: params?.agentAccountId,
  });
  if (!scope.channel) {
    return baseResolvedConfig;
  }

  const scopedTargets = getScopedChannelsCommandSecretTargets({
    config: baseResolvedConfig,
    channel: scope.channel,
    accountId: scope.accountId,
  });
  if (scopedTargets.targetIds.size === 0) {
    return baseResolvedConfig;
  }

  const scopedResolved = await resolveCommandSecretRefsViaGateway({
    config: baseResolvedConfig,
    commandName: "reply",
    targetIds: scopedTargets.targetIds,
    ...(scopedTargets.allowedPaths ? { allowedPaths: scopedTargets.allowedPaths } : {}),
  });
  return scopedResolved.resolvedConfig ?? baseResolvedConfig;
}

export function buildThreadingToolContext(params: {
  sessionCtx: TemplateContext;
  config: OpenClawConfig | undefined;
  hasRepliedRef: { value: boolean } | undefined;
}): InternalChannelThreadingToolContext {
  const { sessionCtx, config, hasRepliedRef } = params;
  const isRestartSentinelContinuation =
    sessionCtx.InputProvenance?.kind === "internal_system" &&
    sessionCtx.InputProvenance.sourceTool === "restart-sentinel";
  // Gateway chat IDs identify admitted runs, not messages on the inherited channel.
  // Keep that identity in sessionCtx for recovery, but never use it as a reply target.
  const currentMessageId = isRestartSentinelContinuation
    ? sessionCtx.ReplyToId
    : isInternalMessageChannel(sessionCtx.Provider ?? sessionCtx.Surface)
      ? undefined
      : (sessionCtx.MessageSidFull ?? sessionCtx.MessageSid);
  const currentSourceTurnId = readChannelSourceTurnId(sessionCtx);
  const originProvider = resolveOriginMessageProvider({
    originatingChannel: sessionCtx.OriginatingChannel,
    provider: sessionCtx.Provider,
  });
  const originTo = sessionCtx.OriginatingTo ?? sessionCtx.To;
  const rawProvider = config ? normalizeOptionalLowercaseString(originProvider) : undefined;
  if (!config || !rawProvider) {
    return {
      currentMessageId,
      currentSourceTurnId,
      replyToMode: sessionCtx.ReplyToMode,
    };
  }
  const provider = normalizeChatChannelId(rawProvider) ?? normalizeAnyChannelId(rawProvider);
  // Fallback for unrecognized/plugin channels (e.g., iMessage before plugin registry init)
  const threading = provider ? getChannelPlugin(provider)?.threading : undefined;
  const context: InternalChannelThreadingToolContext = threading?.buildToolContext
    ? (threading.buildToolContext({
        cfg: config,
        accountId: sessionCtx.AccountId,
        context: {
          Channel: originProvider,
          From: sessionCtx.From,
          To: originTo,
          ChatType: sessionCtx.ChatType,
          CurrentMessageId: currentMessageId,
          ReplyToMode: sessionCtx.ReplyToMode,
          ReplyToId: sessionCtx.ReplyToId,
          ReplyToIdFull: sessionCtx.ReplyToIdFull,
          ThreadLabel: sessionCtx.ThreadLabel,
          MessageThreadId: sessionCtx.MessageThreadId,
          TransportThreadId: sessionCtx.TransportThreadId,
          NativeChannelId: sessionCtx.NativeChannelId,
        },
        hasRepliedRef,
      }) ?? {})
    : { currentChannelId: normalizeOptionalString(originTo), hasRepliedRef };
  const hasAdapterCurrentMessageId = Object.hasOwn(context, "currentMessageId");
  return {
    ...context,
    currentChannelProvider: provider ?? (rawProvider as ChannelId),
    // Some providers expose only thread resources as reply targets; explicit
    // `undefined` means the adapter rejected the generic message-id fallback.
    currentMessageId: hasAdapterCurrentMessageId ? context.currentMessageId : currentMessageId,
    currentSourceTurnId,
    replyToMode: context.replyToMode ?? sessionCtx.ReplyToMode,
  };
}

export function resolveFollowupCurrentMessageId(queued: FollowupRun): string | undefined {
  return queued.run.inputProvenance?.kind === "internal_system" &&
    queued.run.inputProvenance.sourceTool === "restart-sentinel"
    ? queued.originatingReplyToId
    : queued.messageId;
}

/** Preserves a pinned request while resolving defaults for the model actually attempted. */
export function resolveRunThinkingForFallbackCandidate(
  params: Omit<Parameters<typeof resolveCandidateThinkingLevel>[0], "level"> & {
    run: FollowupRun["run"];
    sessionThinkLevel?: SessionEntry["thinkingLevel"];
    preparedModelProfile?: PreparedCandidateModelProfile;
    /** Reason configured for this attempt's chain entry; overrides the run's level. */
    thinkingOverride?: ThinkLevel;
  },
) {
  const { run, sessionThinkLevel, preparedModelProfile, thinkingOverride, ...candidate } = params;
  // A chain entry's reasoning level is this attempt's explicit request.
  if (thinkingOverride !== undefined) {
    return {
      level: resolveCandidateThinkingLevel({ ...candidate, level: thinkingOverride }),
      requestedLevel: thinkingOverride,
      thinkingExplicit: true,
    };
  }
  const sameModel =
    normalizeProviderId(candidate.provider) === normalizeProviderId(run.provider) &&
    candidate.modelId === run.model;
  if (sameModel && (run.thinkLevel !== undefined || run.thinkingExplicit !== false)) {
    const override = run.thinkLevelOverride === "default" ? undefined : run.thinkLevelOverride;
    return {
      level: resolveCandidateThinkingLevel({ ...candidate, level: override ?? run.thinkLevel }),
      requestedLevel: run.thinkLevel,
      thinkingExplicit: run.thinkingExplicit,
    };
  }

  const pinnedLevel =
    run.thinkLevelOverride === "default"
      ? undefined
      : (run.thinkLevelOverride ?? normalizeThinkLevel(sessionThinkLevel));
  const { cfg = run.config, agentId, provider, modelId: model, catalog } = candidate;
  const request =
    pinnedLevel ?? resolveConfiguredThinkingDefault({ cfg, agentId, provider, model });
  const row =
    findModelInCatalog(catalog ?? [], provider, model) ??
    findModelInCatalog(buildThinkingCatalog({ cfg, provider, model }), provider, model);
  const agentRuntime = resolveCandidateAgentRuntime(candidate);
  // Don't clamp a preference against a missing row. The embedded attempt has the provider's model.
  const level =
    !row && request !== undefined && agentRuntime === "openclaw"
      ? request
      : resolveThinkingSelectionForModel({
          provider,
          model,
          level: request,
          catalogResolver: () => row,
          preparedModelProfile,
          agentRuntime,
        }).level;
  return { level, requestedLevel: pinnedLevel, thinkingExplicit: request !== undefined };
}

export function resolveRunFastModeForFallbackCandidate(params: {
  run: FollowupRun["run"];
  config: OpenClawConfig;
  provider: string;
  model: string;
  sessionEntry?: Pick<SessionEntry, "fastMode">;
  sessionModel?: { provider: string; model: string };
}) {
  const state = resolveFastModeState({
    cfg: params.config,
    provider: params.provider,
    model: params.model,
    agentId: params.run.agentId,
    sessionEntry: params.sessionEntry,
    sessionModel: params.sessionModel ?? params.run,
  });
  return {
    fastMode: params.run.fastModeOverride ? params.run.fastMode : state.requestMode,
    fastModeAutoOnSeconds: params.run.fastModeAutoOnSecondsOverride
      ? params.run.fastModeAutoOnSeconds
      : state.fastAutoOnSeconds,
  };
}
function applyReplyRouteToTemplate(params: {
  run: FollowupRun["run"];
  replyRoute?: EmbeddedReplyRoute;
  sessionCtx: TemplateContext;
}) {
  return {
    ...params.sessionCtx,
    OriginatingChannel:
      params.replyRoute?.originatingChannel ?? params.sessionCtx.OriginatingChannel,
    OriginatingTo: params.replyRoute?.originatingTo ?? params.sessionCtx.OriginatingTo,
    AccountId:
      params.replyRoute?.originatingAccountId ??
      params.sessionCtx.AccountId ??
      params.run.agentAccountId,
    ChatType:
      normalizeChatType(params.replyRoute?.originatingChatType) ??
      normalizeChatType(params.sessionCtx.ChatType) ??
      params.run.chatType,
    MessageThreadId: params.replyRoute?.originatingThreadId ?? params.sessionCtx.MessageThreadId,
    ReplyToId: params.replyRoute?.originatingReplyToId ?? params.sessionCtx.ReplyToId,
    ReplyToMode: params.replyRoute?.originatingReplyToMode ?? params.sessionCtx.ReplyToMode,
  };
}

/**
 * Builds message-tool threading context for the queued reply route. Embedded
 * and CLI runtimes share it so the channel adapter decides the default thread.
 */
export function buildReplyRouteThreadingToolContext(params: {
  run: FollowupRun["run"];
  replyRoute?: EmbeddedReplyRoute;
  sessionCtx: TemplateContext;
  hasRepliedRef: { value: boolean } | undefined;
}): InternalChannelThreadingToolContext {
  return buildThreadingToolContext({
    sessionCtx: applyReplyRouteToTemplate(params),
    config: params.run.config,
    hasRepliedRef: params.hasRepliedRef,
  });
}

function buildEmbeddedContextFromTemplate(params: {
  run: FollowupRun["run"];
  replyRoute?: EmbeddedReplyRoute;
  sessionCtx: TemplateContext;
  hasRepliedRef: { value: boolean } | undefined;
}) {
  const sessionCtx = applyReplyRouteToTemplate(params);
  return {
    sessionId: params.run.sessionId,
    sessionKey: params.run.sessionKey,
    sandboxSessionKey: params.run.runtimePolicySessionKey,
    agentId: params.run.agentId,
    messageProvider: resolveOriginMessageProvider({
      originatingChannel: sessionCtx.OriginatingChannel,
      provider: sessionCtx.Provider,
    }),
    ...(sessionCtx.ChatType ? { chatType: sessionCtx.ChatType } : {}),
    agentAccountId: sessionCtx.AccountId,
    conversationRoutePeerId: params.run.conversationRoutePeerId,
    messageTo: sessionCtx.OriginatingTo ?? sessionCtx.To,
    messageThreadId: sessionCtx.MessageThreadId,
    chatId:
      normalizeOptionalString(sessionCtx.NativeChannelId) ??
      normalizeOptionalString(sessionCtx.ChatId),
    memberRoleIds: normalizeOptionalTrimmedStringList(sessionCtx.MemberRoleIds),
    ...buildThreadingToolContext({
      sessionCtx,
      config: params.run.config,
      hasRepliedRef: params.hasRepliedRef,
    }),
    currentInboundAudio: hasInboundAudio(sessionCtx),
  };
}

function buildTemplateSenderContext(sessionCtx: TemplateContext) {
  return {
    senderId: normalizeOptionalString(sessionCtx.SenderId),
    channelContext: sessionCtx.ChannelContext,
    senderName: normalizeOptionalString(sessionCtx.SenderName),
    senderUsername: normalizeOptionalString(sessionCtx.SenderUsername),
    senderE164: normalizeOptionalString(sessionCtx.SenderE164),
  };
}

/** Share the executed turn's conversation facts with preflight consumers. */
export function buildEmbeddedRunContext(
  params: Parameters<typeof buildEmbeddedContextFromTemplate>[0],
) {
  return {
    ...buildEmbeddedContextFromTemplate(params),
    ...buildTemplateSenderContext(params.sessionCtx),
    ...buildReplyRunStateParams(params.run),
  };
}

/** Reuse the candidate's channel and sender projection for early model routing. */
export function buildModelResolveContext(
  params: Parameters<typeof buildEmbeddedContextFromTemplate>[0] & {
    trigger: PluginHookAgentContext["trigger"];
  },
) {
  const context = {
    ...buildEmbeddedRunContext(params),
    trigger: params.trigger,
  };
  return {
    trigger: context.trigger,
    ...buildAgentHookContextChannelFields(context),
    ...buildAgentHookContextIdentityFields(context),
  };
}

/** Bind either runtime to the same trusted source turn and requester. */
export function mintReplyMessageActionTurnCapability(
  turn: Pick<AgentTurnParams, "followupRun" | "sessionCtx" | "opts" | "runtimePolicySessionKey">,
  runId: string,
): string | undefined {
  // An event's captured delivery route is not a new trusted channel turn, including
  // for successors detached from the event occurrence.
  if (turn.followupRun.run.internalEventExecution || turn.followupRun.run.sessionEventOrigin) {
    return undefined;
  }
  const channelIngress = isTrustedMessageActionTurnIngress(turn.sessionCtx.Provider);
  const dashboardAdmission = turn.opts?.dashboardReadAdmission;
  if (!channelIngress && turn.sessionCtx.Provider !== "webchat") {
    return undefined;
  }
  const context = buildEmbeddedContextFromTemplate({
    run: turn.followupRun.run,
    replyRoute: turn.followupRun,
    sessionCtx: turn.sessionCtx,
    hasRepliedRef: turn.opts?.hasRepliedRef,
  });
  const sessionKey = turn.runtimePolicySessionKey ?? context.sessionKey;
  if (!context.agentId || !sessionKey) {
    return undefined;
  }
  if (!channelIngress) {
    // Read permission stays tied to its original run. A queued prompt instead
    // brings its own native source custody, bound below to this new execution.
    const dashboard =
      dashboardAdmission?.runId === runId &&
      dashboardAdmission.agentId === context.agentId &&
      dashboardAdmission.sessionKey === sessionKey &&
      dashboardAdmission.sessionId === context.sessionId
        ? dashboardAdmission
        : undefined;
    const recorder = turn.followupRun.userTurnTranscriptRecorder;
    const source = readUserTurnPromptReactionSource(recorder);
    const promptSource =
      source && source.agentId === context.agentId && source.sessionKey === sessionKey
        ? source
        : undefined;
    if (!dashboard && !promptSource) {
      return undefined;
    }
    dashboard?.assertCurrent();
    promptSource?.assertCurrent();
    return mintMessageActionTurnCapability({
      agentId: context.agentId,
      runId,
      sessionKey,
      sessionId: context.sessionId,
      assertDashboardReadCurrent: dashboard?.assertCurrent,
      promptReactionSource:
        promptSource && recorder ? { source: promptSource, recorder } : undefined,
      expiresWithRun: true,
    });
  }
  if (!context.messageProvider || !context.currentChannelId) {
    return undefined;
  }
  const sender = buildTemplateSenderContext(turn.sessionCtx);
  return mintMessageActionTurnCapability({
    agentId: context.agentId,
    runId,
    sessionKey,
    sourceReplySessionKey: context.sessionKey,
    sessionId: context.sessionId,
    requesterAccountId: context.agentAccountId,
    requesterSenderId: sender.senderId,
    requesterSenderName: sender.senderName,
    requesterSenderUsername: sender.senderUsername,
    requesterSenderE164: sender.senderE164,
    toolContext: {
      currentChannelId: context.currentChannelId,
      currentChatType: context.chatType,
      currentMessagingTarget: context.currentMessagingTarget,
      currentGraphChannelId: context.currentGraphChannelId,
      currentChannelProvider: context.currentChannelProvider,
      currentThreadTs: context.currentThreadTs,
      currentMessageId: context.currentMessageId,
      currentSourceTurnId: context.currentSourceTurnId,
      replyToMode: context.replyToMode,
      hasRepliedRef: context.hasRepliedRef,
      sameChannelThreadRequired: context.sameChannelThreadRequired,
    },
    ...resolveMessageActionTurnCapabilityLifetime(turn.followupRun.run.timeoutMs),
  });
}

export async function buildEmbeddedRunExecutionParams(params: {
  run: FollowupRun["run"];
  replyRoute?: EmbeddedReplyRoute;
  sessionCtx: TemplateContext;
  hasRepliedRef: { value: boolean } | undefined;
  provider: string;
  model: string;
  agentRuntime?: string;
  runId: string;
  promptCacheKey?: string;
  cooldownProbe?: ModelFallbackProbeOptions;
}) {
  const authProfile = resolveRunAuthProfile(params.run, params.provider);
  const embeddedContext = buildEmbeddedRunContext(params);
  const config = params.run.config;
  const automation = params.run.scheduledAutomation;
  automation?.assertCurrent();
  const job = automation?.job;
  const scheduledToolPolicy = resolveReplyScheduledToolPolicy(params.run);
  const { modelFallbackAvailability, fallbacksOverride: modelFallbacksOverride } =
    resolveModelFallbackOptions(params.run);
  let modelThinkingCapability: PreparedModelThinkingCapability | undefined;
  if (params.agentRuntime) {
    // Keep the lifecycle-owned catalog module lazy until this turn has a selected runtime.
    const { loadProviderScopedThinkingCatalog } =
      await import("../../agents/model-catalog.runtime.js");
    const observedCatalog = normalizeThinkingCatalogProviders(
      await loadProviderScopedThinkingCatalog({
        config,
        provider: params.provider,
        model: params.model,
        agentRuntime: params.agentRuntime,
        agentId: params.run.agentId,
        agentDir: params.run.agentDir,
        workspaceDir: params.run.workspaceDir,
      }),
    );
    const thinkingCatalog = findModelInCatalog(observedCatalog, params.provider, params.model)
      ? observedCatalog
      : params.run.thinkingCatalog;
    modelThinkingCapability = prepareModelRunCapabilities(
      [thinkingCatalog, []],
      [params.provider, params.model, params.agentRuntime],
    ).modelThinkingCapability;
  }
  const enforceFinalTag =
    !params.run.skipProviderRuntimeHints &&
    (params.run.enforceFinalTag ||
      isReasoningTagProvider(params.provider, {
        config,
        workspaceDir: params.run.workspaceDir,
        modelId: params.model,
      }));
  const modelHasVision = await resolveRunModelHasVision(params);
  automation?.assertCurrent();
  // Runtime policy keys may differ from session keys for direct-message scoped policy.
  return {
    ...embeddedContext,
    providerReviewAcknowledgment: params.run.providerReviewAcknowledgment,
    permissionMode: params.run.permissionMode,
    sessionRoot: params.run.sessionRoot,
    blindPrompt: params.run.blindPrompt,
    agentDir: params.run.agentDir,
    config,
    trustedInternalHandoff: params.run.trustedInternalHandoff,
    scheduledToolPolicy,
    ...(job
      ? {
          jobId: job.id,
          // An explicit account pin on a scheduled run never rotates onto another account.
          ...(authProfile.authProfileIdSource === "user"
            ? { allowAuthProfileFallback: false }
            : {}),
          scheduledRuntimeAuthority: job.runtimeAuthority,
          scheduledRuntimeAuthorityRecoveryRequired: job.runtimeAuthorityRecoveryRequired === true,
        }
      : {}),
    runtimePluginToolGrant: params.run.runtimePluginToolGrant,
    enforceFinalTag,
    silentExpected: params.run.silentExpected,
    silentReplyPromptMode: params.run.silentReplyPromptMode,
    sourceReplyDeliveryMode: params.run.sourceReplyDeliveryMode,
    toolBindings: params.run.toolBindings,
    workContext: params.run.workContext,
    skillLibraryAuthoring: params.run.skillLibraryAuthoring,
    provider: params.provider,
    model: params.model,
    modelHasVision,
    ...(modelThinkingCapability ? { modelThinkingCapability } : {}),
    requestedRouteResolution: "resolved" as const,
    modelSelectionLocked: params.run.modelSelectionLocked,
    modelFallbackAvailability,
    modelFallbacksOverride,
    ...authProfile,
    thinkLevel: params.run.thinkLevel,
    thinkingExplicit: params.run.thinkingExplicit,
    cyberAccessProgram: params.run.cyberAccessProgram,
    fastMode: params.run.fastMode,
    fastModeAutoOnSeconds: params.run.fastModeAutoOnSeconds,
    verboseLevel: params.run.verboseLevel,
    reasoningLevel: params.run.reasoningLevel,
    execOverrides: params.run.execOverrides,
    bashElevated: params.run.bashElevated,
    timeoutMs: params.run.timeoutMs,
    runTimeoutOverrideMs: params.run.runTimeoutOverrideMs,
    runId: params.runId,
    promptCacheKey: params.promptCacheKey,
    allowTransientCooldownProbe: params.cooldownProbe?.allowTransientCooldownProbe,
    releaseUnstartedProbe: params.cooldownProbe?.releaseUnstartedProbe,
  };
}
