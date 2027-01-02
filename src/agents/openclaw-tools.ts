import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { isCoreCanvasHostEnabled } from "../canvas/config.js";
import {
  createShowWidgetTool,
  resolveCurrentChannelWidgetPresenter,
} from "../canvas/widget-tool.js";
import { getRuntimeConfig, selectApplicableRuntimeConfig } from "../config/config.js";
import { resolveControlUiSessionLinkBase } from "../config/control-ui-link-base.js";
import { isTerminalConfigEnabled } from "../gateway/terminal/enabled.js";
import { isEmbeddedMode } from "../infra/embedded-mode.js";
import { gatewaySubsystems } from "../infra/gateway-subsystems.js";
import { resolveWidgetPresenters } from "../plugins/widget-presenters.js";
import { getActiveSecretsRuntimeConfigSnapshot } from "../secrets/runtime-state.js";
import { getActiveRuntimeWebToolsMetadataFromState } from "../secrets/runtime-web-tools-state.js";
import { isCronRunSessionKey } from "../sessions/session-key-utils.js";
import { hasMultipleSessionSharingIdentitiesNative } from "../state/user-profile-list.native.js";
import { normalizeDeliveryContext } from "../utils/delivery-context.shared.js";
import { hasConfiguredWebSearchProvider } from "../web-search/runtime.js";
import {
  resolveAgentDir,
  resolveAgentWorkspaceDir,
  resolveSessionAgentIds,
} from "./agent-scope.js";
import { gateAgentToolExecution } from "./agent-tool-availability.js";
import { ensureAuthProfileStoreWithoutExternalProfiles } from "./auth-profiles/store-runtime.js";
import { readGitHubPublicationConfiguration } from "./github-tool-identity-config.js";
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
  resolveAskUserTurnRefusal,
  resolveOptionalToolRegistrationPolicy,
  shouldIncludePrimarySessionToolForOpenClawTools,
  shouldIncludeProgressCardToolForOpenClawTools,
} from "./openclaw-tools.registration.js";
import {
  createRequesterAcknowledgmentGate,
  createRequesterYieldCallback,
} from "./openclaw-tools.requester-yield.js";
import { createOpenClawSwarmToolGroups } from "./openclaw-tools.swarm.js";
import { resolveTranscriptsTool } from "./openclaw-tools.transcripts.js";
import { resolveSessionReadInvocationPolicy } from "./session-read-invocation-policy.js";
import { withLegacySessionCapabilityRead } from "./subagents/spawn/subagent-session-store-legacy.js";
import {
  withPreparedToolConstruction,
  type PreparedToolConstruction,
  type ToolConstructionPreparationOptions,
} from "./tool-construction-preparation.js";
import { listsFixedToolSet } from "./tool-search-config.js";
import { createAgentsListTool } from "./tools/agents-list-tool.js";
import { createAskUserTool } from "./tools/ask-user-tool.js";
import { createChannelQuestionPromptDelivery } from "./tools/channel-question-prompt-delivery.js";
import type { AnyAgentTool } from "./tools/common.js";
import { createComputerTool } from "./tools/computer-tool.js";
import {
  createHostedConversationTools,
  resolveHostedSessionsSendOptions,
} from "./tools/conversation-tools.js";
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
import {
  callAgentToolGatewayRequest,
  getInProcessGatewayToolContext,
} from "./tools/in-process-gateway.js";
import { createInstalledSkillTools } from "./tools/installed-skill-tools.js";
import { createMessageTool, createMessageToolAsync } from "./tools/message-tool-execution.js";
import { createMobileUiTool } from "./tools/mobile-ui-tool.js";
import { createMusicGenerateTool } from "./tools/music-generate-tool.js";
import { createNodesTool } from "./tools/nodes-tool.js";
import { createPdfTool } from "./tools/pdf-tool.js";
import { createAvailablePortalTools } from "./tools/portal-tool.js";
import { createProgressCardTool } from "./tools/progress-card-tool.js";
import { resolveProgressCardVisibleInChat } from "./tools/progress-card-visibility.js";
import { createScreenTool } from "./tools/screen-tool.js";
import { createSecretsTool } from "./tools/secrets-tool.js";
import { createSessionProjectTool } from "./tools/session-project-tool.js";
import { createSessionStatusTool } from "./tools/session-status-tool.js";
import { createSessionsCreateTool } from "./tools/sessions-create-tool.js";
import { createSessionsHistoryTool } from "./tools/sessions-history-tool.js";
import { createSessionsListTool } from "./tools/sessions-list-tool.js";
import { createSessionsSearchTool } from "./tools/sessions-search-tool.js";
import { createStagedMediaAttachmentResolver } from "./tools/sessions-spawn-attachment-resolver.js";
import { createSessionsSpawnTool } from "./tools/sessions-spawn-tool.js";
import { createSessionsTool } from "./tools/sessions-tool.js";
import { createSessionsYieldTool } from "./tools/sessions-yield-tool.js";
import {
  createSkillLibraryTool,
  createUngrantedSkillLibraryTool,
} from "./tools/skill-library-tool.js";
import { createSubagentsTool } from "./tools/subagents-tool.js";
import { createTaskSuggestionTools } from "./tools/task-suggestion-tools.js";
import { createTerminalTool } from "./tools/terminal-tool.js";
import { createThemeTool } from "./tools/theme-tool.js";
import { createTtsTool } from "./tools/tts-tool.js";
import { createVideoGenerateTool } from "./tools/video-generate-tool.js";
import { createWebFetchTool, createWebSearchTool } from "./tools/web-tools.js";
import { resolveWorkspaceRoot } from "./workspace-dir.js";

export async function createOpenClawToolsAsync(
  options?: ToolFactoryOptions,
  preparation: ToolConstructionPreparationOptions = {},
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
      return createOpenClawToolsWithPreparation({ ...captured, listingClientCaps }, shared);
    },
  );
}

export async function createOpenClawToolsWithPreparation(
  options: ListedFactoryOptions,
  shared: PreparedToolConstruction,
): Promise<AnyAgentTool[]> {
  const prepared = await prepareOpenClawTools(options, shared);
  shared.assertCurrent();
  prepared.captured.assertInvocationCurrent?.();
  const steps = createOpenClawToolsSteps(prepared);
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
  captured.fsPolicy = resolveCapturedOpenClawToolsFsPolicy(captured, sessionAgentId);
  captured.authProfileStore ??= ensureAuthProfileStoreWithoutExternalProfiles(
    captured.agentDir ?? resolveAgentDir(captured.config ?? {}, sessionAgentId),
    { allowKeychainPrompt: false },
  );
  const steps = createOpenClawToolsSteps({
    captured,
    personalInstructionsEnabled: !isEmbeddedMode() && hasMultipleSessionSharingIdentitiesNative(),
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
    Partial<PreparedTools>,
): Generator<
  | { message: Parameters<typeof createMessageTool>[0] }
  | { plugins: Parameters<typeof resolveOpenClawPluginToolsForOptions>[0] },
  AnyAgentTool[],
  AnyAgentTool[]
> {
  const { captured: options, personalInstructionsEnabled } = prepared;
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
  const swarmToolGroups = createOpenClawSwarmToolGroups({
    ...options,
    config: sessionConfig ?? getRuntimeConfig(),
    effectiveRequesterAgentId: sessionAgentId,
  });
  const inferredWorkspaceDir =
    options?.workspaceDir || !resolvedConfig
      ? undefined
      : resolveAgentWorkspaceDir(resolvedConfig, sessionAgentId);
  const workspaceDir = resolveWorkspaceRoot(options?.workspaceDir ?? inferredWorkspaceDir);
  const spawnWorkspaceDir = resolveWorkspaceRoot(options?.spawnWorkspaceDir ?? workspaceDir);
  options?.recordToolPrepStage?.("openclaw-tools:session-workspace");
  const deliveryThreadId = options.agentThreadId ?? options.loopbackDeliveryThreadId;
  const widgetDeliveryContext = normalizeDeliveryContext({
    channel: options?.agentChannel,
    to: options?.agentTo ?? options?.currentMessagingTarget ?? options?.currentChannelId,
    accountId: options?.agentAccountId,
    threadId: deliveryThreadId,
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
  const widgetPresenters = resolveWidgetPresenters().map((registration) => registration.presenter);
  const currentChannelWidgetPresenter = resolveCurrentChannelWidgetPresenter(
    widgetPresenters,
    widgetPresenterContext,
  );
  const scheduledCaller = Boolean(options?.gatewayCallerScheduled || options?.scheduledToolTargets);
  const widgetClientCaps = scheduledCaller ? options?.clientCaps : options?.listingClientCaps;
  const inlineWidgetClientAvailable = [widgetClientCaps, options?.clientCaps].some((caps) =>
    caps?.includes("inline-widgets"),
  );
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
  const optionalMediaTools =
    prepared.mediaTools ??
    resolveOptionalMediaToolFactoryPlan({
      sandboxed: options?.sandboxed,
      sandboxRoot: options?.sandboxRoot,
      sandboxFsBridge: options?.sandboxFsBridge,
      config: availabilityConfig ?? resolvedConfig,
      workspaceDir,
      authStore: options?.authProfileStore,
      toolAllowlist: options?.pluginToolAllowlist,
      toolDenylist: options?.pluginToolDenylist,
      preparedModelRuntime: options?.preparedModelRuntime,
    });
  const trimmedRunSessionKey = options?.runSessionKey?.trim();
  const requesterSessionKey = trimmedRunSessionKey || options?.agentSessionKey;
  const scheduledTargets = options?.scheduledToolTargets;
  const mediaGenerationAgentSessionKey =
    trimmedRunSessionKey && isCronRunSessionKey(trimmedRunSessionKey)
      ? trimmedRunSessionKey
      : options?.agentSessionKey;
  const imageTool =
    options?.agentDir &&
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
    inputProvenance: options.inputProvenance ?? options.recordedInputProvenance,
    workspaceDir,
    sandbox,
  };
  const imageGenerateTool = optionalMediaTools.imageGenerate
    ? createImageGenerateTool(mediaGenerationToolOptions, prepared.mediaTools ? true : undefined)
    : null;
  options?.recordToolPrepStage?.("openclaw-tools:image-generate-tool");
  const videoGenerateTool = optionalMediaTools.videoGenerate
    ? createVideoGenerateTool(mediaGenerationToolOptions, prepared.mediaTools ? true : undefined)
    : null;
  options?.recordToolPrepStage?.("openclaw-tools:video-generate-tool");
  const musicGenerateTool = optionalMediaTools.musicGenerate
    ? createMusicGenerateTool(mediaGenerationToolOptions, prepared.mediaTools ? true : undefined)
    : null;
  options?.recordToolPrepStage?.("openclaw-tools:music-generate-tool");
  const pdfTool =
    optionalMediaTools.pdf && options?.agentDir?.trim()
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
  const searchContext = resolveWebSearchToolContext(resolvedConfig ?? {}, sessionAgentId, options);
  let webSearchTool = createWebSearchTool({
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
  options?.recordToolPrepStage?.("openclaw-tools:web-search-tool");
  const webFetchTool = createWebFetchTool({
    ...options,
    runtimeWebFetch: runtimeWebTools?.fetch,
    lateBindRuntimeConfig: true,
    hostnameAllowlistRef: options?.webFetchHostnameAllowlistRef,
  });
  options?.recordToolPrepStage?.("openclaw-tools:web-fetch-tool");
  const loopbackTurnCapabilityOptions = options?.loopbackTurnCapability
    ? {
        agentSessionKey: options.loopbackTurnCapability.sessionKey,
        runSessionKey: options.runSessionKey ?? options.agentSessionKey,
        messageActionTurnCapability: options.loopbackTurnCapability.token,
      }
    : undefined;
  let messageToolAvailable = false;
  const messageTool = options?.disableMessageTool
    ? null
    : ((yield {
        message: {
          ...options,
          ...loopbackTurnCapabilityOptions,
          agentId: sessionAgentId,
          admitScheduledInvocation: options?.admitScheduledMessageInvocation,
          preparedMessageToolCatalog: options?.preparedModelRuntime?.messageToolCatalog,
          onAvailability: (available) => {
            messageToolAvailable = available;
            options?.onMessageToolAvailability?.(available);
          },
          currentMessagingTarget:
            options?.currentMessagingTarget ??
            (options?.sourceReplyOnly ? options.agentTo : undefined),
          currentChannelProvider: options?.agentChannel,
          requireExplicitTarget: options?.requireExplicitMessageTarget,
          requesterSenderId: options?.requesterSenderId ?? undefined,
          workspaceDir,
          sessionsSend: isEmbeddedMode()
            ? undefined
            : resolveHostedSessionsSendOptions(options, sessionAgentId, sessionConfig),
        },
      })[0] ?? null);
  options?.recordToolPrepStage?.("openclaw-tools:message-tool");
  const nodesTool = gatewaySubsystems.nodes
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
  const headlessUiUnavailable = embedded || options?.oneShotCliRun === true;
  const { includeMessageTool, scheduledWidgetExplicitlyAllowed } =
    resolveOptionalToolRegistrationPolicy(options, embedded);
  const widgetBoardSessionKey = scheduledTargets?.boardSessionKey ?? sessionKey;
  const pinnedWidgetAuthoringAdmitted =
    ((options.pinnedWidgetAuthoring === true &&
      (scheduledCaller ? !widgetClientCaps?.length : widgetClientCaps === undefined)) ||
      (scheduledCaller ? scheduledWidgetExplicitlyAllowed : inlineWidgetClientAvailable)) &&
    !currentChannelWidgetPresenter &&
    Boolean(widgetBoardSessionKey) &&
    !isCronRunSessionKey(widgetBoardSessionKey);
  const pinnedWidgetOnly = pinnedWidgetAuthoringAdmitted && !inlineWidgetClientAvailable;
  const pinWidgetWithoutInlineClient =
    pinnedWidgetAuthoringAdmitted &&
    inlineWidgetClientAvailable &&
    options?.clientCaps?.includes("inline-widgets") !== true;
  const { sessionReadAgentOnly } = resolveSessionReadInvocationPolicy(options);
  const inventoryScan = options?.toolBindings?.knowledge_conversation_scan;
  const compactList = options?.toolBindings?.knowledge_conversation_compact;
  const historyAfter = options?.toolBindings?.knowledge_conversation_history_after;
  const historySkipWindow = options?.toolBindings?.knowledge_conversation_skip_window;
  const recoveryExhausted = options?.toolBindings?.knowledge_conversation_exhausted;
  const recoverBoundary = options?.toolBindings?.knowledge_conversation_recover_boundary;
  const sessionLookupToolOptions = {
    agentSessionKey: options?.runSessionKey ?? options?.agentSessionKey,
    sandboxed: options?.sandboxed,
    config: sessionConfig,
    callGateway: embedded ? createEmbeddedCallGateway() : callAgentToolGatewayRequest,
    sessionLinkBase: resolveControlUiSessionLinkBase(resolvedConfig),
  };
  const progressCardAvailable =
    prepared.progressCardAvailable ??
    shouldIncludeProgressCardToolForOpenClawTools({
      ...options,
      agentId: sessionAgentId,
    });
  const progressCardVisibleInChat = resolveProgressCardVisibleInChat({
    config: resolvedConfig,
    channel: options?.agentChannel ?? options?.gatewayCallerChannel,
    accountId: options?.agentAccountId ?? options?.gatewayCallerAccountId,
    explicitVisibleInChat: options?.progressCardVisibleInChat,
    inputProvenance: options?.inputProvenance,
  });
  const progressCardTool = progressCardAvailable
    ? createProgressCardTool({
        agentSessionKey: sessionKey,
        agentId: sessionAgentId,
        visibleInChat: progressCardVisibleInChat,
        onPlanSaved: options?.onProgressCardPlanSaved,
      })
    : null;
  const transcriptsTool = resolveTranscriptsTool(resolvedConfig, sessionAgentId, options);
  const sessionsSpawnToolOptions = {
    ...options,
    assertActive: options?.assertInvocationCurrent,
    resolveAttachmentReference: createStagedMediaAttachmentResolver(options?.stagedMediaPaths, {
      workspaceDir: options?.workspaceDir,
    }),
    expectedParentSessionId:
      (options?.runSessionKey ?? options?.agentSessionKey) ? options?.sessionId : undefined,
    agentSessionKey: options?.runSessionKey ?? options?.agentSessionKey,
    requesterTurnRunId: options?.runId,
    telegramPostingRestrictions: scheduledTargets?.telegramPostingRestrictions,
    senderIsOwner: scheduledTargets?.spawnSenderIsOwner ?? options?.senderIsOwner,
    completionOwnerKey: options?.runSessionKey,
    currentMessagingTarget: options?.currentMessagingTarget ?? options?.currentChannelId,
    currentChannelId: options?.nativeChannelId ?? options?.currentChannelId,
    config: sessionConfig,
    requesterAgentIdOverride: sessionAgentId,
    requesterRunId: options?.runId,
    workspaceDir: spawnWorkspaceDir,
  };
  const tools: AnyAgentTool[] = [
    ...createInstalledSkillTools(options?.installedSkills ?? [], {
      modelContextWindowTokens: options?.modelContextWindowTokens,
    }),
    headlessUiUnavailable
      ? null
      : createDashboardTool({
          agentSessionKey:
            scheduledTargets?.boardSessionKey ?? options?.runSessionKey ?? options?.agentSessionKey,
          assertTargetCurrent: scheduledTargets?.assertCurrent,
          agentId: sessionAgentId,
        }),
    ...(embedded
      ? []
      : [
          nodesTool,
          gatewaySubsystems.nodes ? createMobileUiTool({ idempotencyScope: options?.runId }) : null,
          options?.modelHasVision === false || options?.computerTransport === null
            ? null
            : createComputerTool({
                ...options,
                transport: options?.computerTransport,
                idempotencyScope: options?.runId,
                contextEpoch: options?.computerContextEpoch,
              }),
          createCronTool({
            ...options,
            requireCreationPlan: options?.requireCronCreationPlan,
            agentSessionKey: options?.runSessionKey ?? options?.agentSessionKey,
            agentId: sessionAgentId,
            agentAccountId: gatewayCallerAccountId,
            currentDeliveryContext: deliveryContext,
            repairsAutomation: options?.inputProvenance?.sourceTool === "cron_failure_repair",
            sandboxContext: options?.cronSandboxContext,
            creatorToolAllowlist: options?.cronCreatorToolAllowlist,
            creatorToolAllowlistCaptureRef: options?.cronCreatorToolAllowlistCaptureRef,
            resolveCreatorToolAuthority: options?.resolveCronCreatorToolAuthority,
            creatorAuthorityUnavailableReason: options?.cronCreatorAuthorityUnavailableReason,
            selfRemoveOnlyJobId: options?.cronSelfRemoveOnlyJobId,
          }),
          createSessionsCreateTool(sessionsSpawnToolOptions),
          createSessionsTool({
            ...options,
            stopAllowed: options?.swarmCollector !== true,
            agentSessionKey: options?.runSessionKey ?? options?.agentSessionKey,
            agentSessionId: options?.sessionId,
            requesterAgentIdOverride: sessionAgentId,
            config: sessionConfig,
          }),
          headlessUiUnavailable
            ? null
            : createScreenTool({
                agentSessionKey: options?.runSessionKey ?? options?.agentSessionKey,
                agentId: sessionAgentId,
                githubIdentitySettingsAvailable:
                  options?.clientCaps?.includes("ui-agent-github-settings") === true,
                clientCaps: options.listingClientCaps,
              }),
          resolvedConfig?.gateway?.controlUi?.enabled === false ? null : createThemeTool(),
          ...(options?.sandboxed
            ? []
            : [
                isTerminalConfigEnabled(resolvedConfig)
                  ? createTerminalTool({
                      ...options,
                      agentId: sessionAgentId,
                      agentSessionKey: options?.runSessionKey ?? options?.agentSessionKey,
                    })
                  : null,
                ...(headlessUiUnavailable || !gatewaySubsystems.portals
                  ? []
                  : createAvailablePortalTools(options)),
              ]),
        ]),
    ...(!embedded &&
    sessionKey &&
    (options?.taskSuggestionDeliveryMode === "gateway" || listsFixedToolSet(sessionKey))
      ? createTaskSuggestionTools({
          sessionKey,
          agentId: sessionAgentId,
          cwd: resolveWorkspaceRoot(options?.cwd ?? options?.workspaceDir ?? inferredWorkspaceDir),
        }).map((tool) =>
          options?.taskSuggestionDeliveryMode === "gateway"
            ? tool
            : gateAgentToolExecution(
                tool,
                `${tool.name} needs a Control UI that shows task suggestions, and this turn has none. Put the follow-up in your reply instead.`,
              ),
        )
      : []),
    includeMessageTool && (messageToolAvailable || options?.retainUnavailableMessageTool)
      ? messageTool
      : null,
    !currentChannelWidgetPresenter &&
    (headlessUiUnavailable || !isCoreCanvasHostEnabled(resolvedConfig))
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
    createDecisionTool(sessionAgentId, options),
    createTtsTool({ ...options, agentId: sessionAgentId }),
    options?.githubPublicationAvailable !== undefined
      ? createGitHubIdentityStatusTool(options)
      : null,
    options?.githubPublicationAvailable !== undefined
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
    !embedded && sessionKey && options?.sessionProjectMoveEligible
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
      prepared.delegated,
      personalInstructionsEnabled,
    ),
    createAgentsListTool({
      agentSessionKey: options?.agentSessionKey,
      requesterAgentIdOverride: sessionAgentId,
    }),
    ...[createGetGoalTool, createCreateGoalTool, createUpdateGoalTool].map((createTool) =>
      createTool({ ...options, sessionAgentId }),
    ),
    options?.skillLibraryAuthoring
      ? createSkillLibraryTool(options.skillLibraryAuthoring)
      : listsFixedToolSet(sessionKey)
        ? createUngrantedSkillLibraryTool()
        : null,
    progressCardTool,
    ...swarmToolGroups.structuredOutput,
    ...(
      [
        ["ask_user", createAskUserTool],
        ["secrets", createSecretsTool],
      ] as const
    ).map(([name, createTool]) => {
      const refusal = name === "ask_user" ? resolveAskUserTurnRefusal(options ?? {}) : undefined;
      if (
        !shouldIncludePrimarySessionToolForOpenClawTools(name, {
          ...options,
          agentSessionKey: sessionKey,
        }) ||
        (refusal && !listsFixedToolSet(sessionKey))
      ) {
        return null;
      }
      const tool = createTool({
        ...options,
        questionPrompt:
          options?.questionPrompt ??
          createChannelQuestionPromptDelivery({
            cfg: resolvedConfig ?? getRuntimeConfig(),
            ...deliveryContext,
          }),
        agentId: sessionAgentId,
        sessionKey,
      });
      return refusal ? gateAgentToolExecution(tool, refusal) : tool;
    }),
    createSessionsListTool({
      inventoryScan:
        typeof inventoryScan === "function" ? (...args) => inventoryScan(...args) : undefined,
      compact: typeof compactList === "function" ? (page) => compactList(page) === true : undefined,
      ...sessionLookupToolOptions,
      requesterAgentIdOverride: sessionAgentId,
      requesterProfileId: options?.gatewayUiCommandTarget?.profileId,
      sessionReadAgentOnly,
      excludeSessionKey: sessionReadAgentOnly ? requesterSessionKey : undefined,
      gatewayBacked: !embedded,
      requireSessionReadOwner: embedded,
    }),
    createSessionsHistoryTool({
      ...sessionLookupToolOptions,
      modelContextWindowTokens: options?.modelContextWindowTokens,
      getToolResultMaxBytes: options?.getToolResultMaxBytes,
      adaptiveRead: sessionReadAgentOnly && options?.toolBindings?.knowledge_adaptive_read === true,
      ...(sessionReadAgentOnly && typeof historyAfter === "function"
        ? {
            historySkipWindow:
              typeof historySkipWindow === "function"
                ? (key: string) => {
                    const value = historySkipWindow(key);
                    return value &&
                      typeof value === "object" &&
                      "after" in value &&
                      "through" in value &&
                      typeof value.after === "number" &&
                      typeof value.through === "number"
                      ? { after: value.after, through: value.through }
                      : undefined;
                  }
                : undefined,
            recoveryExhausted:
              typeof recoveryExhausted === "function"
                ? (key: string, offset: number) => recoveryExhausted(key, offset)
                : undefined,
            recoverBoundary: (key: string, offset: number) =>
              typeof recoverBoundary === "function" && recoverBoundary(key, offset) === true,
            historyAfter: (key: string, result: object) => {
              const stamp: unknown = historyAfter(key, result);
              return typeof stamp === "number" ? stamp : undefined;
            },
          }
        : {}),
      requesterAgentIdOverride: sessionAgentId,
      sessionReadScopeKey: options?.sessionReadScopeKey,
      sessionReadAgentOnly,
    }),
    createSessionsSearchTool({
      ...sessionLookupToolOptions,
      agentId: sessionAgentId,
      sessionReadScopeKey: options?.sessionReadScopeKey,
      sessionReadAgentOnly,
    }),
    ...(embedded ? [] : createHostedConversationTools(options, sessionAgentId, sessionConfig)),
    !embedded || options?.allowGatewaySubagentBinding === true
      ? createSessionsSpawnTool(sessionsSpawnToolOptions)
      : null,
    ...swarmToolGroups.agentsWait,
    createSessionsYieldTool({
      ...options,
      orchestrator:
        !options?.requesterIsSubagent &&
        getInProcessGatewayToolContext()?.startupRequiredAgentId === sessionAgentId,
      claimYield: createRequesterYieldCallback({
        ...options,
        requesterSessionKey,
        requesterAgentId: sessionAgentId,
        requesterTurnRunId: options?.runId,
      }),
      claimAcknowledgmentGate: createRequesterAcknowledgmentGate({
        ...options,
        requesterSessionKey,
        requesterTurnRunId: options?.runId,
      }),
    }),
    createSubagentsTool({
      agentSessionKey: options?.runSessionKey ?? options?.agentSessionKey,
      agentId: sessionAgentId,
      config: sessionConfig,
    }),
    createSessionStatusTool({
      ...options,
      requesterAgentIdOverride: sessionAgentId,
      config: sessionConfig,
      activeModelProvider: options?.modelProvider,
      activeModelId: options?.modelId,
      metadataSnapshot: options?.preparedModelRuntime?.metadataSnapshot,
      activeDeliveryContext: deliveryContext,
    }),
    webSearchTool,
    webFetchTool,
    imageTool,
    pdfTool,
  ].filter((tool): tool is AnyAgentTool => tool !== null && tool !== undefined);
  options?.recordToolPrepStage?.("openclaw-tools:core-tool-list");
  if (!options?.disablePluginTools) {
    tools.push(
      ...(yield {
        plugins: {
          options: {
            ...options,
            ...loopbackTurnCapabilityOptions,
            agentThreadId: deliveryThreadId,
            activeProjectKeys,
          },
          resolvedConfig,
          existingToolNames: new Set([
            ...(options?.existingToolNames ?? []),
            ...tools.map((tool) => tool.name),
          ]),
        },
      }),
    );
    options?.recordToolPrepStage?.("openclaw-tools:plugin-tools");
  }

  return finalizeOpenClawTools({
    tools,
    options,
    config: resolvedConfig,
    hookAgentId: options?.requesterAgentIdOverride ?? sessionAgentId,
    gatewayCallerAccountId,
  });
}
