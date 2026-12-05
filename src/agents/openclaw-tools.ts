import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { isCoreCanvasHostEnabled } from "../canvas/config.js";
import {
  createShowWidgetTool,
  resolveCurrentChannelWidgetPresenter,
} from "../canvas/widget-tool.js";
import { getRuntimeConfig, selectApplicableRuntimeConfig } from "../config/config.js";
import { resolveControlUiSessionLinkBase } from "../config/control-ui-link-base.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isTerminalConfigEnabled } from "../gateway/terminal/enabled.js";
import { isEmbeddedMode } from "../infra/embedded-mode.js";
import { createPluginToolConstructionCap } from "../plugins/tool-grant-allowlist.js";
import { resolveWidgetPresenters } from "../plugins/widget-presenters.js";
import { getActiveSecretsRuntimeConfigSnapshot } from "../secrets/runtime-state.js";
import { getActiveRuntimeWebToolsMetadataFromState } from "../secrets/runtime-web-tools-state.js";
import { isCronRunSessionKey } from "../sessions/session-key-utils.js";
import { hasMultipleSessionSharingIdentitiesNative } from "../state/user-profile-list.native.js";
import { SYSTEM_AGENT_ID } from "../system-agent/agent-id.js";
import { normalizeDeliveryContext } from "../utils/delivery-context.shared.js";
import { hasConfiguredWebSearchProvider } from "../web-search/runtime.js";
import {
  resolveAgentDir,
  resolveAgentWorkspaceDir,
  resolveSessionAgentIds,
} from "./agent-scope.js";
import {
  ensureAuthProfileStoreWithoutExternalProfiles,
  ensureAuthProfileStoreWithoutExternalProfilesAsync,
} from "./auth-profiles/store-runtime.js";
import { OPENCLAW_CORE_TOOL_NAMES } from "./core-tool-facts.js";
import { readGitHubPublicationConfiguration } from "./github-tool-identity-config.js";
import { isKnowledgeConversationScribe } from "./knowledge-conversation-scribe.js";
import {
  inspectPluginCoreCollisionCandidates,
  type ConnectedNodePluginToolSnapshot,
} from "./openclaw-plugin-tools.collision-plan.js";
import {
  resolveOpenClawPluginToolsForOptions,
  resolveOpenClawPluginToolsForOptionsAsync,
} from "./openclaw-plugin-tools.js";
import {
  prepareSessionToolListingClientCaps,
  resolveSessionToolListingClientCaps,
} from "./openclaw-tools.client-caps.js";
import { finalizeOpenClawTools } from "./openclaw-tools.finalize.js";
import { resolveCapturedOpenClawToolsFsPolicy } from "./openclaw-tools.fs-policy.js";
import { createHostedGatewayTools } from "./openclaw-tools.gateway.js";
import {
  resolveImageToolFactoryAvailable,
  resolveOptionalMediaToolFactoryPlan,
} from "./openclaw-tools.media-factory-plan.js";
import { resolveWebSearchToolContext } from "./openclaw-tools.model-context.js";
import type { ListedFactoryOptions, ToolFactoryOptions } from "./openclaw-tools.plugin-context.js";
import { prepareOpenClawTools } from "./openclaw-tools.preparation.js";
import {
  applyNodesToolWorkspaceGuard,
  resolveOptionalToolRegistrationPolicy,
  shouldIncludePrimarySessionToolForOpenClawTools,
  shouldIncludeProgressCardToolForOpenClawTools,
} from "./openclaw-tools.registration.js";
import { createRequesterYieldCallback } from "./openclaw-tools.requester-yield.js";
import { createOpenClawSwarmToolGroups } from "./openclaw-tools.swarm.js";
import { resolveTranscriptsTool } from "./openclaw-tools.transcripts.js";
import { getPreparedModelRuntimeAuthStore } from "./prepared-model-runtime-auth.js";
import { withLegacySessionCapabilityRead } from "./subagents/spawn/subagent-session-store-legacy.js";
import {
  withPreparedToolConstruction,
  type PreparedToolConstruction,
  type ToolConstructionPreparationOptions,
} from "./tool-construction-preparation.js";
import { normalizeToolPolicyName } from "./tool-policy.js";
import { createAgentsListTool } from "./tools/agents-list-tool.js";
import { createAskUserTool } from "./tools/ask-user-tool.js";
import { AUTOMATIONS_TOOL_NAME } from "./tools/automations-tool-name.js";
import { createChannelQuestionPromptDelivery } from "./tools/channel-question-prompt-delivery.js";
import type { AnyAgentTool } from "./tools/common.js";
import { createComputerTool } from "./tools/computer-tool.js";
import { createHostedConversationTools } from "./tools/conversation-tools.js";
import { createCronTool } from "./tools/cron-tool.js";
import { createDashboardTool } from "./tools/dashboard-tool.js";
import { createDecisionTool } from "./tools/decision-tool.js";
import { createEmbeddedCallGateway } from "./tools/embedded-gateway-stub.js";
import { createGitHubIdentityStatusTool } from "./tools/github-identity-status-tool.js";
import { createGitHubPublishTool } from "./tools/github-publish-tool.js";
import {
  createCreateGoalTool,
  createGetGoalTool,
  createUpdateGoalTool,
} from "./tools/goal-tools.js";
import { createImageGenerateTool } from "./tools/image-generate-tool.js";
import { createImageTool } from "./tools/image-tool.js";
import { callAgentToolGatewayRequest } from "./tools/in-process-gateway.js";
import { createInstalledSkillTools } from "./tools/installed-skill-tools.js";
import { createMessageTool, createMessageToolAsync } from "./tools/message-tool-execution.js";
import { createMobileUiTool } from "./tools/mobile-ui-tool.js";
import { createMusicGenerateTool } from "./tools/music-generate-tool.js";
import { createNodesTool } from "./tools/nodes-tool.js";
import { createPdfTool } from "./tools/pdf-tool.js";
import { createAvailablePortalTools } from "./tools/portal-tool.js";
import { createProgressCardTool } from "./tools/progress-card-tool.js";
import { createScreenTool } from "./tools/screen-tool.js";
import { createSecretsTool } from "./tools/secrets-tool.js";
import { createSessionProjectTool } from "./tools/session-project-tool.js";
import { createSessionStatusTool } from "./tools/session-status-tool.js";
import { createSessionsCreateTool } from "./tools/sessions-create-tool.js";
import { createSessionsHistoryTool } from "./tools/sessions-history-tool.js";
import { createSessionsListTool } from "./tools/sessions-list-tool.js";
import { createSessionsSearchTool } from "./tools/sessions-search-tool.js";
import { createSessionsSpawnTool } from "./tools/sessions-spawn-tool.js";
import { createSessionsTool } from "./tools/sessions-tool.js";
import { createSessionsYieldTool } from "./tools/sessions-yield-tool.js";
import { createSkillLibraryTool } from "./tools/skill-library-tool.js";
import { createSubagentsTool } from "./tools/subagents-tool.js";
import { createTaskSuggestionTools } from "./tools/task-suggestion-tools.js";
import { createTerminalTool } from "./tools/terminal-tool.js";
import { createThemeTool } from "./tools/theme-tool.js";
import { createTtsTool } from "./tools/tts-tool.js";
import { createVideoGenerateTool } from "./tools/video-generate-tool.js";
import { createWebFetchTool, createWebSearchTool } from "./tools/web-tools.js";
import { resolveWorkspaceRoot } from "./workspace-dir.js";

/**
 * Determines which core tools must still be constructed as collision witnesses
 * under a narrowing construction cap so plugin and paired-node names stay
 * identical to uncapped resolution.
 */
function resolveCoreCollisionPlan(params: {
  options: ListedFactoryOptions;
  resolvedConfig: OpenClawConfig | undefined;
  sessionAgentId: string;
  connectedNodeTools?: ConnectedNodePluginToolSnapshot;
}) {
  const rawConstructionCap = params.options.pluginToolConstructionCap
    ? createPluginToolConstructionCap(params.options.pluginToolConstructionCap)
    : undefined;
  const constructionCap = rawConstructionCap?.isNarrowing ? rawConstructionCap : undefined;
  if (!constructionCap?.isNarrowing || params.options.disablePluginTools) {
    return {
      constructionCap,
      hasSelectedPluginOrNode: !params.options.disablePluginTools && !constructionCap?.isEmpty,
      witnessCoreToolNames: new Set<string>(),
      extraExistingCoreToolNames: new Set<string>(),
      connectedNodeTools: params.connectedNodeTools,
    };
  }
  const inspection = inspectPluginCoreCollisionCandidates({
    options: params.options,
    resolvedConfig: params.resolvedConfig,
    coreToolNames: OPENCLAW_CORE_TOOL_NAMES,
    connectedNodeTools: params.connectedNodeTools,
  });
  const witnessCoreToolNames = new Set(inspection.collidingCoreToolNames);
  const extraExistingCoreToolNames = new Set<string>();
  // The delegate tool's availability depends only on embedded/sandbox/agent identity;
  // reserving its name avoids loading exec defaults when it is only a collision witness.
  if (witnessCoreToolNames.has("openclaw") && !constructionCap.allowsCoreTool("openclaw")) {
    witnessCoreToolNames.delete("openclaw");
    if (
      !isEmbeddedMode() &&
      !params.options.sandboxed &&
      params.sessionAgentId !== SYSTEM_AGENT_ID
    ) {
      extraExistingCoreToolNames.add("openclaw");
    }
  }
  return {
    constructionCap,
    hasSelectedPluginOrNode: inspection.hasSelectedPluginOrNode,
    witnessCoreToolNames,
    extraExistingCoreToolNames,
    connectedNodeTools: inspection.connectedNodeTools,
  };
}

export async function createOpenClawToolsAsync(
  options?: ToolFactoryOptions,
  preparation: ToolConstructionPreparationOptions & {
    connectedNodeTools?: ConnectedNodePluginToolSnapshot;
  } = {},
): Promise<AnyAgentTool[]> {
  return withPreparedToolConstruction(
    options?.config,
    {
      ...preparation,
      assertCurrent: () => {
        preparation.assertCurrent?.();
        options?.assertInvocationCurrent?.();
      },
    },
    async (shared) => {
      const captured = { ...options, config: shared.config };
      const listingClientCaps = await prepareSessionToolListingClientCaps(captured);
      return createOpenClawToolsWithPreparation(
        { ...captured, listingClientCaps },
        shared,
        preparation.connectedNodeTools,
      );
    },
  );
}

/** Coding-tool assembly retains this same scope across its construction boundary. */
export async function createOpenClawToolsWithPreparation(
  options: ListedFactoryOptions,
  shared: PreparedToolConstruction,
  connectedNodeTools?: ConnectedNodePluginToolSnapshot,
): Promise<AnyAgentTool[]> {
  const captured: ListedFactoryOptions = { ...options, config: shared.config };
  const { sessionAgentId } = resolveSessionAgentIds({
    sessionKey: captured.runSessionKey ?? captured.agentSessionKey,
    config: captured.config,
    agentId: captured.requesterAgentIdOverride,
  });
  const collisionPlan = resolveCoreCollisionPlan({
    options: captured,
    resolvedConfig: captured.config,
    sessionAgentId,
    connectedNodeTools,
  });
  if (captured.disableCoreTools) {
    if (captured.disablePluginTools) {
      return [];
    }
    if (collisionPlan.witnessCoreToolNames.size === 0) {
      if (collisionPlan.hasSelectedPluginOrNode) {
        captured.authProfileStore ??= captured.preparedModelRuntime
          ? getPreparedModelRuntimeAuthStore(captured.preparedModelRuntime)
          : undefined;
        captured.authProfileStore ??= await ensureAuthProfileStoreWithoutExternalProfilesAsync(
          captured.agentDir ?? resolveAgentDir(captured.config ?? {}, sessionAgentId),
          { allowKeychainPrompt: false },
        );
        captured.fsPolicy = resolveCapturedOpenClawToolsFsPolicy(captured, sessionAgentId);
      }
      shared.assertCurrent();
      captured.assertInvocationCurrent?.();
      const activeProjectKeys = captured.preparedModelRuntime?.activeProjectKeys ?? [];
      const pluginTools = await resolveOpenClawPluginToolsForOptionsAsync({
        options: { ...captured, activeProjectKeys },
        resolvedConfig: captured.config,
        existingToolNames: new Set(collisionPlan.extraExistingCoreToolNames),
        connectedNodeTools: collisionPlan.connectedNodeTools,
      });
      shared.assertCurrent();
      captured.assertInvocationCurrent?.();
      captured.recordToolPrepStage?.("openclaw-tools:plugin-tools");
      return finalizeOpenClawTools({
        tools: pluginTools,
        options: captured,
        config: captured.config,
        hookAgentId: captured.requesterAgentIdOverride ?? sessionAgentId,
        gatewayCallerAccountId: captured.gatewayCallerAccountId ?? captured.agentAccountId,
      });
    }
  }
  const prepared = await prepareOpenClawTools(captured, shared, {
    witnessCoreToolNames: collisionPlan.witnessCoreToolNames,
  });
  shared.assertCurrent();
  prepared.captured.assertInvocationCurrent?.();
  const steps = createOpenClawToolsSteps({
    ...prepared,
    witnessCoreToolNames: collisionPlan.witnessCoreToolNames,
    extraExistingCoreToolNames: collisionPlan.extraExistingCoreToolNames,
    connectedNodeTools: collisionPlan.connectedNodeTools,
  });
  let next = steps.next();
  while (!next.done) {
    const tools =
      "message" in next.value
        ? [await createMessageToolAsync(next.value.message)]
        : await resolveOpenClawPluginToolsForOptionsAsync(next.value.plugins);
    shared.assertCurrent();
    prepared.captured.assertInvocationCurrent?.();
    next = steps.next(tools);
  }
  return next.value;
}

type LegacyToolArgs = [ToolFactoryOptions?] | [ListedFactoryOptions, "prepared"];

/** @deprecated Use createOpenClawToolsAsync for runtime construction. */
export function createOpenClawTools(...[options = {}, source]: LegacyToolArgs): AnyAgentTool[] {
  const listingClientCaps =
    source === "prepared" || options.listingClientCaps
      ? options.listingClientCaps
      : withLegacySessionCapabilityRead(() => resolveSessionToolListingClientCaps(options));
  const captured = { ...options, listingClientCaps };
  const { sessionAgentId } = resolveSessionAgentIds({
    sessionKey: captured.runSessionKey ?? captured.agentSessionKey,
    config: captured.config,
    agentId: captured.requesterAgentIdOverride,
  });
  const collisionPlan = resolveCoreCollisionPlan({
    options: captured,
    resolvedConfig: captured.config,
    sessionAgentId,
  });
  if (captured.disableCoreTools) {
    if (captured.disablePluginTools) {
      return [];
    }
    if (collisionPlan.witnessCoreToolNames.size === 0) {
      if (collisionPlan.hasSelectedPluginOrNode) {
        captured.fsPolicy = resolveCapturedOpenClawToolsFsPolicy(captured, sessionAgentId);
        captured.authProfileStore ??= ensureAuthProfileStoreWithoutExternalProfiles(
          captured.agentDir ?? resolveAgentDir(captured.config ?? {}, sessionAgentId),
          { allowKeychainPrompt: false },
        );
      }
      const activeProjectKeys = captured.preparedModelRuntime?.activeProjectKeys ?? [];
      const pluginTools = resolveOpenClawPluginToolsForOptions({
        options: { ...captured, activeProjectKeys },
        resolvedConfig: captured.config,
        existingToolNames: new Set(collisionPlan.extraExistingCoreToolNames),
        connectedNodeTools: collisionPlan.connectedNodeTools,
      });
      captured.recordToolPrepStage?.("openclaw-tools:plugin-tools");
      return finalizeOpenClawTools({
        tools: pluginTools,
        options: captured,
        config: captured.config,
        hookAgentId: captured.requesterAgentIdOverride ?? sessionAgentId,
        gatewayCallerAccountId: captured.gatewayCallerAccountId ?? captured.agentAccountId,
      });
    }
  }
  captured.fsPolicy = resolveCapturedOpenClawToolsFsPolicy(captured, sessionAgentId);
  captured.authProfileStore ??= ensureAuthProfileStoreWithoutExternalProfiles(
    captured.agentDir ?? resolveAgentDir(captured.config ?? {}, sessionAgentId),
    { allowKeychainPrompt: false },
  );
  const needsPersonalInstructions =
    !collisionPlan.constructionCap ||
    (!captured.disableCoreTools &&
      (collisionPlan.constructionCap.allowsCoreTool("personal_instructions") ||
        collisionPlan.constructionCap.isCoreCompanionTool("personal_instructions"))) ||
    collisionPlan.witnessCoreToolNames.has("personal_instructions");
  const steps = createOpenClawToolsSteps({
    captured,
    personalInstructionsEnabled:
      !isEmbeddedMode() && needsPersonalInstructions && hasMultipleSessionSharingIdentitiesNative(),
    witnessCoreToolNames: collisionPlan.witnessCoreToolNames,
    extraExistingCoreToolNames: collisionPlan.extraExistingCoreToolNames,
    connectedNodeTools: collisionPlan.connectedNodeTools,
  });
  let next = steps.next();
  while (!next.done) {
    next = steps.next(
      "message" in next.value
        ? [createMessageTool(next.value.message)]
        : resolveOpenClawPluginToolsForOptions(next.value.plugins),
    );
  }
  return next.value;
}

type PreparedTools = Awaited<ReturnType<typeof prepareOpenClawTools>>;

function* createOpenClawToolsSteps(
  prepared: Pick<PreparedTools, "captured" | "personalInstructionsEnabled"> &
    Partial<PreparedTools> & {
      witnessCoreToolNames?: ReadonlySet<string>;
      extraExistingCoreToolNames?: ReadonlySet<string>;
      connectedNodeTools?: ConnectedNodePluginToolSnapshot;
    },
): Generator<
  | { message: Parameters<typeof createMessageTool>[0] }
  | { plugins: Parameters<typeof resolveOpenClawPluginToolsForOptions>[0] },
  AnyAgentTool[],
  AnyAgentTool[]
> {
  const { captured: options, personalInstructionsEnabled } = prepared;
  const rawConstructionCap = options.pluginToolConstructionCap
    ? createPluginToolConstructionCap(options.pluginToolConstructionCap)
    : undefined;
  const constructionCap = rawConstructionCap?.isNarrowing ? rawConstructionCap : undefined;
  const needsCoreTool = (toolName: string) =>
    !constructionCap ||
    (!options?.disableCoreTools &&
      (constructionCap.allowsCoreTool(toolName) ||
        constructionCap.isCoreCompanionTool(toolName))) ||
    prepared.witnessCoreToolNames?.has(normalizeToolPolicyName(toolName)) === true;
  const resolvedConfig = options.config;
  const sessionConfig = options?.sessionConfigSource === "runtime" ? undefined : resolvedConfig;
  const activeProjectKeys = options?.preparedModelRuntime?.activeProjectKeys ?? [];
  const runtimeSnapshot = getActiveSecretsRuntimeConfigSnapshot();
  const availabilityConfig = selectApplicableRuntimeConfig({
    inputConfig: resolvedConfig,
    runtimeConfig: runtimeSnapshot?.config,
    runtimeSourceConfig: runtimeSnapshot?.sourceConfig,
  });
  const { sessionAgentId } = resolveSessionAgentIds({
    sessionKey: options?.runSessionKey ?? options?.agentSessionKey,
    config: resolvedConfig,
    agentId: options?.requesterAgentIdOverride,
  });
  const needsStructuredOutput = needsCoreTool("structured_output");
  const needsAgentsWait = needsCoreTool("agents_wait");
  const swarmToolGroups =
    needsStructuredOutput || needsAgentsWait
      ? createOpenClawSwarmToolGroups({
          ...options,
          config: sessionConfig ?? getRuntimeConfig(),
          effectiveRequesterAgentId: sessionAgentId,
          includeStructuredOutput: needsStructuredOutput,
          includeAgentsWait: needsAgentsWait,
        })
      : { structuredOutput: [], agentsWait: [] };
  const inferredWorkspaceDir =
    options?.workspaceDir || !resolvedConfig
      ? undefined
      : resolveAgentWorkspaceDir(resolvedConfig, sessionAgentId);
  const workspaceDir = resolveWorkspaceRoot(options?.workspaceDir ?? inferredWorkspaceDir);
  const spawnWorkspaceDir = resolveWorkspaceRoot(options?.spawnWorkspaceDir ?? workspaceDir);
  options?.recordToolPrepStage?.("openclaw-tools:session-workspace");
  const widgetDeliveryContext = normalizeDeliveryContext({
    channel: options?.agentChannel,
    to: options?.agentTo ?? options?.currentMessagingTarget ?? options?.currentChannelId,
    accountId: options?.agentAccountId,
    threadId: options?.agentThreadId,
  });
  const widgetSessionKey = options?.runSessionKey ?? options?.agentSessionKey;
  const widgetPresenterContext = {
    messageChannel: options?.agentChannel,
    accountId: options?.agentAccountId,
    deliveryContext: widgetDeliveryContext,
    nativeChannelId: options?.nativeChannelId,
    currentChannelId: options?.currentChannelId,
    currentMessagingTarget: options?.currentMessagingTarget,
    ...(options?.currentMessageId !== undefined
      ? { currentMessageId: String(options.currentMessageId) }
      : {}),
    sessionKey: widgetSessionKey,
  };
  const needsShowWidget = needsCoreTool("show_widget");
  const widgetPresenters = needsShowWidget
    ? resolveWidgetPresenters().map((registration) => registration.presenter)
    : [];
  const currentChannelWidgetPresenter = needsShowWidget
    ? resolveCurrentChannelWidgetPresenter(widgetPresenters, widgetPresenterContext)
    : undefined;
  // Scheduled runs must not borrow a remembered client as an inline renderer.
  const scheduledCaller = Boolean(options?.gatewayCallerScheduled || options?.scheduledToolTargets);
  const widgetClientCaps = scheduledCaller ? options?.clientCaps : options?.listingClientCaps;
  const inlineWidgetClientAvailable = widgetClientCaps?.includes("inline-widgets") === true;
  const sessionKey = normalizeOptionalString(options?.runSessionKey ?? options?.agentSessionKey);
  const projectRouting = { config: availabilityConfig ?? {}, agentId: sessionAgentId };
  const gatewayCallerAccountId = options?.gatewayCallerAccountId ?? options?.agentAccountId;
  const deliveryContext = {
    channel: options?.agentChannel,
    to: options?.currentChannelId ?? options?.agentTo,
    accountId: options?.agentAccountId,
    threadId: options?.currentThreadTs ?? options?.agentThreadId,
  };
  const runtimeWebTools = getActiveRuntimeWebToolsMetadataFromState();
  const sandbox =
    options?.sandboxRoot && options?.sandboxFsBridge
      ? {
          root: options.sandboxRoot,
          bridge: options.sandboxFsBridge,
          readOnlyResourceMounts: options.sandboxReadOnlyResourceMounts,
          stagedMediaPaths: options.stagedMediaPaths,
        }
      : undefined;
  const needsImageGenerate = needsCoreTool("image_generate");
  const needsVideoGenerate = needsCoreTool("video_generate");
  const needsMusicGenerate = needsCoreTool("music_generate");
  const needsPdf = needsCoreTool("pdf");
  const optionalMediaTools =
    prepared.mediaTools ??
    (needsImageGenerate || needsVideoGenerate || needsMusicGenerate || needsPdf
      ? resolveOptionalMediaToolFactoryPlan({
          config: availabilityConfig ?? resolvedConfig,
          workspaceDir,
          authStore: options?.authProfileStore,
          toolAllowlist: options?.pluginToolAllowlist,
          toolDenylist: options?.pluginToolDenylist,
          preparedModelRuntime: options?.preparedModelRuntime,
        })
      : { imageGenerate: false, videoGenerate: false, musicGenerate: false, pdf: false });
  const trimmedRunSessionKey = options?.runSessionKey?.trim();
  const requesterSessionKey = trimmedRunSessionKey || options?.agentSessionKey;
  // A scheduled run's execution context names the session its board belongs to.
  const scheduledTargets = options?.scheduledToolTargets;
  const mediaGenerationAgentSessionKey =
    trimmedRunSessionKey && isCronRunSessionKey(trimmedRunSessionKey)
      ? trimmedRunSessionKey
      : options?.agentSessionKey;
  const imageTool =
    options?.agentDir &&
    needsCoreTool("view_image") &&
    resolveImageToolFactoryAvailable({
      ...options,
      config: availabilityConfig ?? resolvedConfig,
      workspaceDir,
      authStore: options?.authProfileStore,
    })
      ? createImageTool({
          ...options,
          config: availabilityConfig ?? options?.config,
          agentId: sessionAgentId,
          workspaceDir,
          sandbox,
        })
      : null;
  options?.recordToolPrepStage?.("openclaw-tools:image-tool");
  const mediaGenerationToolOptions = {
    ...options,
    sandboxSessionKey: options?.agentSessionKey,
    agentSessionKey: mediaGenerationAgentSessionKey,
    requesterRunSessionKey: trimmedRunSessionKey,
    requesterAgentId: sessionAgentId,
    requesterOrigin: widgetDeliveryContext,
    workspaceDir,
    sandbox,
  };
  const imageGenerateTool =
    optionalMediaTools.imageGenerate && needsImageGenerate
      ? createImageGenerateTool(mediaGenerationToolOptions, prepared.mediaTools ? true : undefined)
      : null;
  options?.recordToolPrepStage?.("openclaw-tools:image-generate-tool");
  const videoGenerateTool =
    optionalMediaTools.videoGenerate && needsVideoGenerate
      ? createVideoGenerateTool(mediaGenerationToolOptions, prepared.mediaTools ? true : undefined)
      : null;
  options?.recordToolPrepStage?.("openclaw-tools:video-generate-tool");
  const musicGenerateTool =
    optionalMediaTools.musicGenerate && needsMusicGenerate
      ? createMusicGenerateTool(mediaGenerationToolOptions, prepared.mediaTools ? true : undefined)
      : null;
  options?.recordToolPrepStage?.("openclaw-tools:music-generate-tool");
  const pdfTool =
    optionalMediaTools.pdf && needsPdf && options?.agentDir?.trim()
      ? createPdfTool({
          ...options,
          agentId: sessionAgentId,
          workspaceDir,
          sandbox,
          activeModel:
            options?.modelProvider && options.modelId
              ? {
                  provider: options.modelProvider,
                  model: options.modelId,
                  supportsImages: options.modelHasVision === true,
                }
              : undefined,
        })
      : null;
  options?.recordToolPrepStage?.("openclaw-tools:pdf-tool");
  let webSearchTool: AnyAgentTool | null = null;
  if (options?.onWebSearchConfiguration || needsCoreTool("web_search")) {
    const searchContext = resolveWebSearchToolContext(
      resolvedConfig ?? {},
      sessionAgentId,
      options,
    );
    webSearchTool = createWebSearchTool({
      ...options,
      ...searchContext,
      enabled: options?.webSearchEnabled,
      runtimeWebSearch: runtimeWebTools?.search,
      lateBindRuntimeConfig: true,
    });
    if (webSearchTool) {
      const configured =
        prepared.webSearchConfigured ??
        hasConfiguredWebSearchProvider({
          config: availabilityConfig ?? resolvedConfig,
          agentDir: searchContext.agentDir,
          authStore: options?.authProfileStore,
          runtimeWebSearch: runtimeWebTools?.search,
        });
      options?.onWebSearchConfiguration?.(configured);
      if (!configured) {
        webSearchTool = null;
      }
    }
  }
  options?.recordToolPrepStage?.("openclaw-tools:web-search-tool");
  const webFetchTool = needsCoreTool("web_fetch")
    ? createWebFetchTool({
        ...options,
        runtimeWebFetch: runtimeWebTools?.fetch,
        lateBindRuntimeConfig: true,
        hostnameAllowlistRef: options?.webFetchHostnameAllowlistRef,
      })
    : null;
  options?.recordToolPrepStage?.("openclaw-tools:web-fetch-tool");
  let messageToolAvailable = false;
  const messageTool =
    options?.disableMessageTool || !needsCoreTool("message")
      ? null
      : ((yield {
          message: {
            ...options,
            agentSessionKey:
              options?.messageToolTurnCapability?.sessionKey ?? options?.agentSessionKey,
            runSessionKey:
              options?.runSessionKey ??
              (options?.messageToolTurnCapability ? options.agentSessionKey : undefined),
            agentId: sessionAgentId,
            messageActionTurnCapability:
              options?.messageToolTurnCapability?.token ?? options?.messageActionTurnCapability,
            admitScheduledInvocation: options?.admitScheduledMessageInvocation,
            preparedMessageToolCatalog: options?.preparedModelRuntime?.messageToolCatalog,
            onAvailability: (available) => {
              messageToolAvailable = available;
              if (!constructionCap || constructionCap.allowsCoreTool("message")) {
                options?.onMessageToolAvailability?.(available);
              }
            },
            currentMessagingTarget:
              options?.currentMessagingTarget ??
              (options?.sourceReplyOnly ? options.agentTo : undefined),
            currentChannelProvider: options?.agentChannel,
            requireExplicitTarget: options?.requireExplicitMessageTarget,
            requesterSenderId: options?.requesterSenderId ?? undefined,
            workspaceDir,
          },
        })[0] ?? null);
  options?.recordToolPrepStage?.("openclaw-tools:message-tool");
  const nodesTool = needsCoreTool("nodes")
    ? applyNodesToolWorkspaceGuard(
        createNodesTool({
          ...options,
          agentId: sessionAgentId,
          agentSessionKey: requesterSessionKey,
        }),
        {
          ...options,
          workspaceDir,
        },
      )
    : null;
  options?.recordToolPrepStage?.("openclaw-tools:nodes-tool");
  const embedded = isEmbeddedMode();
  const { includeMessageTool, scheduledWidgetExplicitlyAllowed } =
    resolveOptionalToolRegistrationPolicy(options, embedded);
  const widgetBoardSessionKey = scheduledTargets?.boardSessionKey ?? sessionKey;
  // A recorded widget surface can keep authoring its durable board on internal
  // wakes. Tool policy and board authority still apply; this grants no renderer.
  // A restart can recover a board without a recorded client. Adding show_widget
  // to a known text-only catalog would replace the native thread and strand its workers.
  const pinnedWidgetAuthoringAdmitted =
    ((options.pinnedWidgetAuthoring === true &&
      (scheduledCaller ? !widgetClientCaps?.length : widgetClientCaps === undefined)) ||
      (scheduledCaller ? scheduledWidgetExplicitlyAllowed : inlineWidgetClientAvailable)) &&
    !currentChannelWidgetPresenter &&
    Boolean(widgetBoardSessionKey) &&
    !isCronRunSessionKey(widgetBoardSessionKey);
  const pinnedWidgetOnly = pinnedWidgetAuthoringAdmitted && !inlineWidgetClientAvailable;
  // The catalog follows the session's recorded caps; a recovered turn without that client still pins.
  const pinWidgetWithoutInlineClient =
    pinnedWidgetAuthoringAdmitted &&
    inlineWidgetClientAvailable &&
    options?.clientCaps?.includes("inline-widgets") !== true;
  // The UI uses this start request ID for both setup and run-once turns. A
  // caller-chosen ID can only narrow tools here; the owner is the admitted agent.
  const sessionReadAgentOnly = isKnowledgeConversationScribe(
    options?.runId,
    requesterSessionKey,
    scheduledTargets?.sessionReadAgentOnly === true,
  );
  const historyAfter = options?.toolBindings?.knowledge_conversation_history_after;
  const needsSessionsList = needsCoreTool("sessions_list");
  const needsSessionsHistory = needsCoreTool("sessions_history");
  const needsSessionsSearch = needsCoreTool("sessions_search");
  const sessionLookupToolOptions =
    needsSessionsList || needsSessionsHistory || needsSessionsSearch
      ? {
          agentSessionKey: options?.runSessionKey ?? options?.agentSessionKey,
          sandboxed: options?.sandboxed,
          config: sessionConfig,
          callGateway: embedded ? createEmbeddedCallGateway() : callAgentToolGatewayRequest,
          sessionLinkBase: resolveControlUiSessionLinkBase(resolvedConfig),
        }
      : undefined;
  const progressCardAvailable = needsCoreTool("progress_card")
    ? (prepared.progressCardAvailable ??
      shouldIncludeProgressCardToolForOpenClawTools({
        ...options,
        agentId: sessionAgentId,
      }))
    : false;
  const progressCardTool = progressCardAvailable
    ? createProgressCardTool({
        agentSessionKey: sessionKey,
        agentId: sessionAgentId,
        onPlanSaved: options?.onProgressCardPlanSaved,
      })
    : null;
  const transcriptsTool = needsCoreTool("transcripts")
    ? resolveTranscriptsTool(resolvedConfig, sessionAgentId, options)
    : null;
  const githubSettingsOffered = options?.listingClientCaps?.includes("ui-agent-github-settings");
  // sessions_create runs through the visible-spawn owner, so both tools share one trusted context.
  const sessionsSpawnToolOptions = {
    ...options,
    assertActive: options?.assertInvocationCurrent,
    // Only a keyed parent has a stored incarnation for spawn to check.
    expectedParentSessionId:
      (options?.runSessionKey ?? options?.agentSessionKey) ? options?.sessionId : undefined,
    agentSessionKey: options?.runSessionKey ?? options?.agentSessionKey,
    requesterTurnRunId: options?.runId,
    telegramPostingRestrictions: scheduledTargets?.telegramPostingRestrictions,
    // A scheduled owner run carries no sender bit; its children record the owner
    // bit the occurrence was admitted with, as the run's own memory audience does.
    senderIsOwner: scheduledTargets?.spawnSenderIsOwner ?? options?.senderIsOwner,
    completionOwnerKey: options?.runSessionKey,
    currentMessagingTarget: options?.currentMessagingTarget ?? options?.currentChannelId,
    currentChannelId: options?.nativeChannelId ?? options?.currentChannelId,
    config: sessionConfig,
    requesterAgentIdOverride: sessionAgentId,
    requesterRunId: options?.runId,
    workspaceDir: spawnWorkspaceDir,
  };
  const coreTools: AnyAgentTool[] = [
    ...(needsCoreTool("skills_search") || needsCoreTool("skills_read")
      ? createInstalledSkillTools(options?.installedSkills ?? [], {
          modelContextWindowTokens: options?.modelContextWindowTokens,
        })
      : []),
    needsCoreTool("dashboard")
      ? createDashboardTool({
          agentSessionKey:
            scheduledTargets?.boardSessionKey ?? options?.runSessionKey ?? options?.agentSessionKey,
          assertTargetCurrent: scheduledTargets?.assertCurrent,
          agentId: sessionAgentId,
        })
      : null,
    ...(embedded
      ? []
      : [
          nodesTool,
          needsCoreTool("mobile_ui")
            ? createMobileUiTool({ idempotencyScope: options?.runId })
            : null,
          !needsCoreTool("computer") ||
          options?.modelHasVision === false ||
          options?.computerTransport === null
            ? null
            : createComputerTool({
                ...options,
                transport: options?.computerTransport,
                // The tool combines this run scope with the assistant turn and provider call id.
                idempotencyScope: options?.runId,
                contextEpoch: options?.computerContextEpoch,
              }),
          needsCoreTool(AUTOMATIONS_TOOL_NAME)
            ? createCronTool({
                ...options,
                requireCreationPlan: options?.requireCronCreationPlan,
                // Use the durable runSessionKey; cleanup-retired policy keys leave cron jobs dangling.
                agentSessionKey: options?.runSessionKey ?? options?.agentSessionKey,
                agentId: sessionAgentId,
                agentAccountId: gatewayCallerAccountId,
                currentDeliveryContext: deliveryContext,
                sandboxContext: options?.cronSandboxContext,
                creatorToolAllowlist: options?.cronCreatorToolAllowlist,
                creatorToolAllowlistCaptureRef: options?.cronCreatorToolAllowlistCaptureRef,
                resolveCreatorToolAuthority: options?.resolveCronCreatorToolAuthority,
                creatorAuthorityUnavailableReason: options?.cronCreatorAuthorityUnavailableReason,
                selfRemoveOnlyJobId: options?.cronSelfRemoveOnlyJobId,
              })
            : null,
          needsCoreTool("sessions_create")
            ? createSessionsCreateTool(sessionsSpawnToolOptions)
            : null,
          needsCoreTool("sessions")
            ? createSessionsTool({
                ...options,
                stopAllowed: options?.swarmCollector !== true,
                agentSessionKey: options?.runSessionKey ?? options?.agentSessionKey,
                agentSessionId: options?.sessionId,
                requesterAgentIdOverride: sessionAgentId,
                config: sessionConfig,
              })
            : null,
          needsCoreTool("screen")
            ? createScreenTool({
                agentSessionKey: options?.runSessionKey ?? options?.agentSessionKey,
                agentId: sessionAgentId,
                githubIdentitySettingsAvailable: githubSettingsOffered,
              })
            : null,
          !needsCoreTool("theme") || resolvedConfig?.gateway?.controlUi?.enabled === false
            ? null
            : createThemeTool(),
          ...(options?.sandboxed
            ? []
            : [
                needsCoreTool("terminal") && isTerminalConfigEnabled(resolvedConfig)
                  ? createTerminalTool({
                      ...options,
                      agentId: sessionAgentId,
                      agentSessionKey: options?.runSessionKey ?? options?.agentSessionKey,
                    })
                  : null,
                ...(needsCoreTool("portal") ? createAvailablePortalTools(options) : []),
              ]),
        ]),
    ...(!embedded &&
    sessionKey &&
    options?.taskSuggestionDeliveryMode === "gateway" &&
    (needsCoreTool("suggest_task") || needsCoreTool("dismiss_task"))
      ? createTaskSuggestionTools({
          sessionKey,
          agentId: sessionAgentId,
          cwd: resolveWorkspaceRoot(options?.cwd ?? options?.workspaceDir ?? inferredWorkspaceDir),
        })
      : []),
    includeMessageTool && (messageToolAvailable || options?.retainUnavailableMessageTool)
      ? messageTool
      : null,
    !needsShowWidget || (!isCoreCanvasHostEnabled(resolvedConfig) && !currentChannelWidgetPresenter)
      ? null
      : createShowWidgetTool({
          sessionId: options?.sessionId,
          agentId: sessionAgentId,
          agentSessionKey: widgetBoardSessionKey,
          assertTargetCurrent: scheduledTargets?.assertCurrent,
          inlineHostEnabled: isCoreCanvasHostEnabled(resolvedConfig),
          inlineClientAvailable: inlineWidgetClientAvailable,
          pinnedOnly: pinnedWidgetOnly,
          pinWithoutInlineClient: pinWidgetWithoutInlineClient,
          presenters: widgetPresenters,
          presenterContext: widgetPresenterContext,
        }),
    needsCoreTool("decision_evaluate") ? createDecisionTool(sessionAgentId, options) : null,
    needsCoreTool("tts") ? createTtsTool({ ...options, agentId: sessionAgentId }) : null,
    options?.githubPublicationAvailable !== undefined && needsCoreTool("github_identity_status")
      ? createGitHubIdentityStatusTool(options)
      : null,
    options?.githubPublicationAvailable !== undefined && needsCoreTool("github_publish")
      ? createGitHubPublishTool({
          ...options,
          publicationAvailable: options.githubPublicationAvailable,
          observationOnly:
            options.githubPublicationConfigurationAware === true &&
            readGitHubPublicationConfiguration({
              config: availabilityConfig ?? {},
              agentId: sessionAgentId,
            }) === "unconfigured",
          preview: options.githubPublicationPreview,
        })
      : null,
    !embedded &&
    sessionKey &&
    options?.sessionProjectMoveEligible &&
    needsCoreTool("session_project")
      ? createSessionProjectTool(options, { ...projectRouting, sessionKey })
      : null,
    transcriptsTool,
    imageGenerateTool,
    musicGenerateTool,
    videoGenerateTool,
    ...createHostedGatewayTools(
      embedded,
      sessionAgentId,
      options,
      prepared.delegated ?? (needsCoreTool("openclaw") ? undefined : []),
      personalInstructionsEnabled && needsCoreTool("personal_instructions"),
      needsCoreTool,
    ),
    needsCoreTool("agents_list")
      ? createAgentsListTool({
          agentSessionKey: options?.agentSessionKey,
          requesterAgentIdOverride: sessionAgentId,
        })
      : null,
    ...(
      [
        ["get_goal", createGetGoalTool],
        ["create_goal", createCreateGoalTool],
        ["update_goal", createUpdateGoalTool],
      ] as const
    ).map(([name, createTool]) =>
      needsCoreTool(name) ? createTool({ ...options, sessionAgentId }) : null,
    ),
    options?.skillLibraryAuthoring && needsCoreTool("skill_library")
      ? createSkillLibraryTool(options.skillLibraryAuthoring)
      : null,
    progressCardTool,
    ...swarmToolGroups.structuredOutput,
    ...(
      [
        ["ask_user", createAskUserTool],
        ["secrets", createSecretsTool],
      ] as const
    ).map(([name, createTool]) =>
      needsCoreTool(name) &&
      shouldIncludePrimarySessionToolForOpenClawTools(name, {
        ...options,
        agentSessionKey: options?.runSessionKey ?? options?.agentSessionKey,
      })
        ? createTool({
            ...options,
            questionPrompt:
              options?.questionPrompt ??
              createChannelQuestionPromptDelivery({
                cfg: resolvedConfig ?? getRuntimeConfig(),
                ...deliveryContext,
              }),
            agentId: sessionAgentId,
            sessionKey: options?.runSessionKey ?? options?.agentSessionKey,
          })
        : null,
    ),
    needsSessionsList && sessionLookupToolOptions
      ? createSessionsListTool({
          ...sessionLookupToolOptions,
          requesterAgentIdOverride: sessionAgentId,
          requesterProfileId: options?.gatewayUiCommandTarget?.profileId,
          sessionReadAgentOnly,
          excludeSessionKey: sessionReadAgentOnly ? requesterSessionKey : undefined,
          gatewayBacked: !embedded,
          requireSessionReadOwner: embedded,
        })
      : null,
    needsSessionsHistory && sessionLookupToolOptions
      ? createSessionsHistoryTool({
          ...sessionLookupToolOptions,
          ...(sessionReadAgentOnly && typeof historyAfter === "function"
            ? {
                historyAfter: (key: string) => {
                  const stamp: unknown = historyAfter(key);
                  return typeof stamp === "number" ? stamp : undefined;
                },
              }
            : {}),
          requesterAgentIdOverride: sessionAgentId,
          sessionReadScopeKey: options?.sessionReadScopeKey,
          sessionReadAgentOnly,
        })
      : null,
    needsSessionsSearch && sessionLookupToolOptions
      ? createSessionsSearchTool({
          ...sessionLookupToolOptions,
          agentId: sessionAgentId,
          sessionReadScopeKey: options?.sessionReadScopeKey,
          sessionReadAgentOnly,
        })
      : null,
    ...(embedded ||
    !(
      needsCoreTool("conversations_list") ||
      needsCoreTool("conversations_send") ||
      needsCoreTool("conversations_turn") ||
      needsCoreTool("sessions_send")
    )
      ? []
      : createHostedConversationTools(options, sessionAgentId, sessionConfig, needsCoreTool)),
    needsCoreTool("sessions_spawn") && (!embedded || options?.allowGatewaySubagentBinding === true)
      ? createSessionsSpawnTool(sessionsSpawnToolOptions)
      : null,
    ...swarmToolGroups.agentsWait,
    needsCoreTool("sessions_yield")
      ? createSessionsYieldTool({
          ...options,
          claimYield: createRequesterYieldCallback({
            ...options,
            requesterSessionKey,
            requesterAgentId: sessionAgentId,
            requesterTurnRunId: options?.runId,
          }),
        })
      : null,
    needsCoreTool("subagents")
      ? createSubagentsTool({
          // Match the durable controller key the spawn tool registers runs under, so split-key
          // callers (e.g. Telegram DM with a policy key distinct from the durable run key) still
          // see their spawned runs in the active/recent list. Mirrors createSessionsSpawnTool above.
          agentSessionKey: options?.runSessionKey ?? options?.agentSessionKey,
          agentId: sessionAgentId,
          config: sessionConfig,
        })
      : null,
    needsCoreTool("session_status")
      ? createSessionStatusTool({
          ...options,
          requesterAgentIdOverride: sessionAgentId,
          config: sessionConfig,
          activeModelProvider: options?.modelProvider,
          activeModelId: options?.modelId,
          metadataSnapshot: options?.preparedModelRuntime?.metadataSnapshot,
          activeDeliveryContext: deliveryContext,
        })
      : null,
    webSearchTool,
    webFetchTool,
    imageTool,
    pdfTool,
  ].filter((tool): tool is AnyAgentTool => tool !== null && tool !== undefined);
  options?.recordToolPrepStage?.("openclaw-tools:core-tool-list");
  let pluginTools: AnyAgentTool[] = [];
  if (!options?.disablePluginTools) {
    const existingToolNames = new Set(coreTools.map((tool) => tool.name));
    for (const extraName of prepared.extraExistingCoreToolNames ?? []) {
      existingToolNames.add(extraName);
    }
    pluginTools = yield {
      plugins: {
        options: { ...options, activeProjectKeys },
        resolvedConfig,
        existingToolNames,
        connectedNodeTools: prepared.connectedNodeTools,
      },
    };
    options?.recordToolPrepStage?.("openclaw-tools:plugin-tools");
  }
  const finalCoreTools = options?.disableCoreTools
    ? []
    : constructionCap?.isNarrowing
      ? coreTools.filter(
          (tool) =>
            constructionCap.allowsCoreTool(tool.name) ||
            constructionCap.isCoreCompanionTool(tool.name),
        )
      : coreTools;
  const tools = [...finalCoreTools, ...pluginTools];

  return finalizeOpenClawTools({
    tools,
    options,
    config: resolvedConfig,
    hookAgentId: options?.requesterAgentIdOverride ?? sessionAgentId,
    gatewayCallerAccountId,
  });
}
