import { messageToolOwnsVisibleReply } from "../auto-reply/source-reply-delivery-mode.js";
import { createRuntimeConfigReader } from "../config/runtime-snapshot.js";
import { readScheduledToolTargets } from "../cron/execution-context-registry.js";
import { resolveEventSessionRoutingPolicy } from "../infra/event-session-routing.js";
import { mergeGatewayAgentCliPath } from "../infra/openclaw-cli-shim.js";
import { appendRuntimePluginToolGrant } from "../plugins/tool-grant-allowlist.js";
import { getPluginToolMeta } from "../plugins/tool-metadata.js";
import { readSessionForkSource } from "../sessions/input-provenance.js";
import { createExactToolMatcher, exactToolGrant } from "../shared/tool-grant.js";
import type { SkillReadResources } from "../skills/runtime/skill-read-index.js";
import { resolveGatewayMessageChannel } from "../utils/message-channel.js";
import { resolveSessionAgentId } from "./agent-scope.js";
import {
  bindAssembledAgentToolActionDescriptor,
  copyAgentToolMetadata,
} from "./agent-tool-metadata.js";
import { createCodingToolsGatewayCaller } from "./agent-tools.caller.js";
import {
  captureLocalBrowserLoopbackConfig,
  createLocalBrowserLoopbackPreparation,
  projectAgentToolsExecPolicy,
} from "./agent-tools.execution-policy.js";
import { finalizeAgentTools } from "./agent-tools.finalize.js";
import { captureChildToolAllowlist } from "./agent-tools.inheritance.js";
import {
  assertMemoryFlushPersistenceToolAvailable,
  projectMemoryFlushTools,
  resolveMemoryFlushToolSetup,
  warnIfMemoryFlushFileWriterUnavailable,
} from "./agent-tools.memory-flush.js";
import { filterToolsByMessageProvider } from "./agent-tools.message-provider-policy.js";
import { applyModelProviderToolPolicy } from "./agent-tools.model-provider-policy.js";
import type { InternalCodingToolsOptions } from "./agent-tools.options.js";
import type { CodingToolAssembly } from "./agent-tools.preparation.js";
import {
  getActiveAgentRingZeroTools,
  mergeAgentRingZeroTools,
} from "./agent-tools.ring-zero-context.js";
import { isHostSystemTurn, resolveTurnToolSurface } from "./agent-tools.turn-authority.js";
import type { AnyAgentTool } from "./agent-tools.types.js";
import { resolveAutomationsRunScope } from "./automations-run-scope.js";
import { registerOneShotExecScopeCleanup } from "./bash-process-control.js";
import { resolveProcessToolScopeKey } from "./bash-process-scope.js";
import {
  prepareDelegatedToolDenyFloor,
  resolveConversationCapabilityProfile,
} from "./conversation-capability-profile.js";
import { isConversationToolAllowed } from "./conversation-tool-policy-pipeline.js";
import { applyDelegationCapability } from "./delegation-capability.js";
import { pinExecToolTarget } from "./exec-tool-target-pinning.js";
import { resolveGatewayExecAuthority } from "./execution-authority.js";
import { applyGatewayToolPolicy } from "./gateway-tool-policy.js";
import { buildHarnessHostRequester } from "./harness/host-requester.js";
import {
  bindMemoryImportWorkspace,
  isWorkspaceReadTool,
  wrapReadSourceCapture,
} from "./knowledge-memory-scribe.js";
import { isMemoryScribeSelection } from "./knowledge-scribe-scope.js";
import { resolveExecToolConfig } from "./lazy-exec-tool.js";
import { resolveLocalModelLeanPreserveToolNames } from "./local-model-lean.js";
import { gateToolsByClientCaps } from "./openclaw-tools.client-caps.js";
import { holdParticipationTool } from "./participation-access-hold.js";
import { filterParticipationTools } from "./participation-ceiling.js";
import { prepareCoreToolPolicy } from "./prepared-tool-surface.js";
import { createEmbeddedMessageInvocationPolicy } from "./scheduled-message-invocation.js";
import { resolveScheduledToolCallerContext } from "./scheduled-tool-policy.js";
import { resolveSessionPlacementComputer } from "./session-placement-computer.js";
import { subagentAttachmentRootForRun } from "./subagents/subagent-attachment-paths.js";
import { applySwarmCollectorToolContract } from "./subagents/swarm/swarm-collector-capability.js";
import { toolPolicyNames } from "./tool-operation-identity.js";
import { buildDeclaredToolAllowlistContext } from "./tool-policy-declared-context.js";
import { createRuntimeToolMatcher } from "./tool-policy-match.js";
import type { ToolPolicyFilterEvent } from "./tool-policy-pipeline.js";
import {
  DEFAULT_PLUGIN_TOOLS_ALLOWLIST_ENTRY,
  expandToolGroups,
  normalizeToolPolicyName,
} from "./tool-policy.js";
import {
  boundPreparedToolSearchConfig,
  listsFixedToolSet,
  resolveAgentToolSearchOverride,
} from "./tool-search-config.js";
import { TOOL_SEARCH_CONTROL_TOOL_NAMES } from "./tool-search-protocol.js";
import { createToolSearchTools, resolveToolSearchConfig } from "./tool-search.js";
import { AUTOMATIONS_TOOL_NAME } from "./tools/automations-tool-name.js";
import { replaceWithEffectiveCronCreatorToolAllowlist } from "./tools/cron-tool-creator-cap.js";
import { prepareSessionPortalToolAccess } from "./tools/session-portal-target.js";
import { observeWorkspaceWriter } from "./workspace-write-scope.js";

export function* assembleOpenClawCodingTools(
  options?: InternalCodingToolsOptions,
  skillReadResources?: SkillReadResources,
  onPolicyFilter?: (event: ToolPolicyFilterEvent) => void,
  preparedSurface?: { tools: AnyAgentTool[]; policy: ReturnType<typeof prepareCoreToolPolicy> },
  assertLoopbackConfigCurrent = captureLocalBrowserLoopbackConfig(options?.config),
): CodingToolAssembly {
  const participationCeiling = options?.pluginExecutionAuthority?.participationCeiling;
  const reviewerDeviceId = participationCeiling ? undefined : options?.approvalReviewerDeviceId;
  const preparedTools = preparedSurface?.tools;
  const listingClientCaps = options?.listingClientCaps;
  const sandbox = options?.sandbox?.enabled ? options.sandbox : undefined;
  const { isMemoryFlushRun, memoryFlush, memoryFlushWritePath } =
    resolveMemoryFlushToolSetup(options);
  const automationsScope = resolveAutomationsRunScope(options);
  const cronSelfRemoveOnlyJobId = automationsScope.selfJobId;
  const capabilityProfile =
    options?.conversationCapabilityProfile ??
    resolveConversationCapabilityProfile({
      ...options,
      agentId: options?.policyAgentId ?? options?.agentId,
      sandboxToolPolicy: sandbox?.tools,
      pluginMetadataSnapshot: options?.preparedModelRuntime?.metadataSnapshot,
    });
  const { agentId, runtimePluginToolGrant } = capabilityProfile.policy;
  const skipOrdinaryToolConstruction =
    capabilityProfile.policy.globalPolicy?.deny?.some((name) => name.trim() === "*") === true &&
    !(options?.swarmCollector && options.swarmOutputSchema);
  const executionAgentId =
    options?.agentId ??
    (options?.runSessionKey
      ? resolveSessionAgentId({ config: options.config, sessionKey: options.runSessionKey })
      : agentId);
  const executionSessionKey = options?.runSessionKey ?? options?.sessionKey;
  const spillOwner =
    options?.spillOwner ??
    (executionAgentId && options?.sessionId
      ? { agentId: executionAgentId, sessionId: options.sessionId }
      : undefined);
  const attachmentReadRoot = subagentAttachmentRootForRun(executionAgentId, executionSessionKey);

  const toolSearchConfig = options?.toolSearchConfig
    ? boundPreparedToolSearchConfig(options.toolSearchConfig)
    : resolveToolSearchConfig(
        options?.config,
        undefined,
        undefined,
        resolveAgentToolSearchOverride(options?.config, executionAgentId),
      );
  const toolSearchControlsEnabled =
    options?.includeToolSearchControls === true && toolSearchConfig.enabled;
  const toolSearchControlAllowlist = toolSearchControlsEnabled
    ? [...TOOL_SEARCH_CONTROL_TOOL_NAMES]
    : [];
  const fixedListing =
    !isMemoryFlushRun && listsFixedToolSet(options?.sessionKey)
      ? { profileAlsoAllow: ["message"], includeRuntimeToolPolicy: false }
      : undefined;
  const runtimeToolAllowlistIncludesMessage = expandToolGroups(
    options?.runtimeToolAllowlist ?? [],
  ).some((toolName) => {
    const normalized = normalizeToolPolicyName(toolName);
    return normalized === "*" || normalized === "message";
  });
  const sourceReplyOnly =
    capabilityProfile.policy.requesterPolicySource === "completion-handoff" &&
    options?.sourceReplyDeliveryMode === "message_tool_only";
  const localModelLeanPreserveToolNames = resolveLocalModelLeanPreserveToolNames({
    toolNames: capabilityProfile.policy.explicitToolOverrideAllowlist,
    forceMessageTool: options?.forceMessageTool,
    sourceReplyDeliveryMode: options?.sourceReplyDeliveryMode,
  });
  const runtimeProfileAlsoAllow = [
    ...(options && messageToolOwnsVisibleReply(options) ? ["message"] : []),
    ...(runtimeToolAllowlistIncludesMessage ? ["message"] : []),
    ...toolSearchControlAllowlist,
  ];
  const mediaReadAllowed = isConversationToolAllowed(capabilityProfile, "read");
  const scopeKey = resolveProcessToolScopeKey({
    scopeKey: options?.exec?.scopeKey,
    sessionKey: executionSessionKey,
    sessionId: options?.sessionId,
    agentId: executionAgentId,
  });
  registerOneShotExecScopeCleanup(options, scopeKey);
  options?.recordToolPrepStage?.("tool-policy");
  const execConfig = resolveExecToolConfig({ cfg: options?.config, agentId });
  const sessionPermissionPolicy = options?.sessionPermissionPolicy;
  const coreToolPolicy =
    preparedSurface?.policy ?? prepareCoreToolPolicy({ ...options, agentId }, execConfig);
  const sandboxRoot = sandbox?.workspaceDir;
  const sandboxFsBridge = sandbox?.fsBridge;
  const allowWorkspaceWrites = sandbox?.workspaceAccess !== "ro";
  const { workspaceRoot, runtimeRoot } = capabilityProfile.workspace;
  const codingRoot = sandboxRoot ?? runtimeRoot;
  const permissionRoot = participationCeiling?.source?.root ?? sessionPermissionPolicy?.root;
  const containmentRoot = sandboxRoot ?? permissionRoot ?? codingRoot;
  const includeCoreTools = options?.includeCoreTools !== false;
  const toolConstructionPlan = options?.toolConstructionPlan ?? {
    includeBaseCodingTools: includeCoreTools,
    includeShellTools: includeCoreTools,
    includeChannelTools: includeCoreTools,
    includeOpenClawTools: includeCoreTools,
    includePluginTools: true,
  };
  const includeBaseCodingTools = includeCoreTools && toolConstructionPlan.includeBaseCodingTools;
  const includeShellTools = includeCoreTools && toolConstructionPlan.includeShellTools;
  const includeOpenClawTools = includeCoreTools && toolConstructionPlan.includeOpenClawTools;
  const includeChannelTools = toolConstructionPlan.includeChannelTools;
  const includePluginTools = toolConstructionPlan.includePluginTools;
  const fsPolicy = {
    workspaceOnly: coreToolPolicy.workspaceOnly,
    readOnly: coreToolPolicy.readOnly,
    ...(sessionPermissionPolicy ? { root: sessionPermissionPolicy.root } : {}),
    ...(attachmentReadRoot ? { readOnlyRoots: [attachmentReadRoot] } : {}),
  };
  options?.recordToolPrepStage?.("workspace-policy");
  const scheduledExecTarget = options?.scheduledToolPolicy?.execTarget;
  const effectiveExecPolicy = projectAgentToolsExecPolicy({
    options,
    execConfig,
    agentId,
    model: capabilityProfile.model,
  });
  const browserLoopback = createLocalBrowserLoopbackPreparation({
    options,
    capabilityProfile,
    effectiveExecPolicy,
    sandboxed: Boolean(sandbox),
    workspaceOnly: coreToolPolicy.workspaceOnly,
    assertConfigCurrent: assertLoopbackConfigCurrent,
  });
  if (browserLoopback) {
    yield { prepareBrowserLoopback: browserLoopback };
  }
  const observe = options?.toolBindings?.knowledge_memory_import_progress;
  const scribe = options?.toolBindings?.knowledge_scribe;
  const coreTools =
    preparedTools === undefined && !skipOrdinaryToolConstruction
      ? yield {
          coreTools: {
            abortSignal: options?.abortSignal,
            spillOwner,
            prepareHostFileMutation: options?.prepareHostFileMutation,
            onReadAudio: options?.onReadAudio,
            attachmentReadRoot,
            codingRoot,
            containmentRoot,
            includeBaseCodingTools,
            shellTools: includeShellTools ? "full" : "disabled",
            ...coreToolPolicy,
            sandbox,
            skillsSnapshot: options?.skillsSnapshot,
            skillReadResources,
            skillInstructionPaths: options?.skillUsagePaths?.map((entry) => entry.readPath),
            skillInstructionDeliveryCache: options?.skillInstructionDeliveryCache,
            execDefaults: {
              ...options?.exec,
              ...effectiveExecPolicy,
              spillOwner,
              config: options?.exec?.config ?? options?.config,
              preparedRunEnvironment: options?.exec?.preparedRunEnvironment,
              reviewer: options?.exec?.reviewer ?? execConfig.reviewer,
              participation: participationCeiling !== undefined,
              trigger: options?.trigger,
              node: options?.exec?.node ?? execConfig.node,
              pathPrepend: mergeGatewayAgentCliPath(
                options?.exec?.pathPrepend ?? execConfig.pathPrepend,
              ),
              safeBins: options?.exec?.safeBins ?? execConfig.safeBins,
              strictInlineEval: options?.exec?.strictInlineEval ?? execConfig.strictInlineEval,
              commandHighlighting:
                options?.exec?.commandHighlighting ?? execConfig.commandHighlighting,
              safeBinTrustedDirs:
                options?.exec?.safeBinTrustedDirs ?? execConfig.safeBinTrustedDirs,
              safeBinProfiles: options?.exec?.safeBinProfiles ?? execConfig.safeBinProfiles,
              agentId,
              executionAgentId,
              cleanupMs: options?.exec?.cleanupMs ?? execConfig.cleanupMs,
              scopeKey,
              sessionKey: options?.sessionKey,
              runId: options?.runId,
              operationalRunInstance: options?.operationalRunInstance,
              runSessionKey: executionSessionKey,
              sessionId: options?.sessionId,
              sessionStore: options?.config?.session?.store,
              eventRouting: resolveEventSessionRoutingPolicy({
                cfg: options?.config,
                sessionKey: options?.runSessionKey ?? options?.sessionKey,
                channel: options?.messageProvider,
                accountId: options?.agentAccountId,
              }),
              messageProvider: options?.messageProvider,
              currentChannelId: options?.currentChannelId,
              currentMessagingTarget: options?.currentMessagingTarget,
              currentThreadTs: options?.currentThreadTs,
              channelContext: options?.channelContext,
              accountId: options?.agentAccountId,
              approvalReviewerDeviceId: reviewerDeviceId,
              nonInteractiveApproval:
                options?.swarmCollector ||
                readSessionForkSource(options?.inputProvenance) !== undefined,
              backgroundMs: options?.exec?.backgroundMs ?? execConfig.backgroundMs,
              runWaitsForJobs: options?.runWaitsForJobs,
              skillEnv: options?.skillEnv,
              timeoutSec: options?.exec?.timeoutSec ?? execConfig.timeoutSec,
              approvalRunningNoticeMs:
                options?.exec?.approvalRunningNoticeMs ?? execConfig.approvalRunningNoticeMs,
              notifyOnExit:
                participationCeiling || options?.oneShotCliRun
                  ? false
                  : (options?.exec?.notifyOnExit ?? execConfig.notifyOnExit),
              approvalFollowupMode: participationCeiling
                ? undefined
                : options?.exec?.approvalFollowupMode,
              notifyOnExitEmptySuccess:
                options?.exec?.notifyOnExitEmptySuccess ?? execConfig.notifyOnExitEmptySuccess,
            },
            processDefaults: {
              readOnly: Boolean(participationCeiling),
              includeAncestors: !participationCeiling,
              scopeKey,
              sessionKey: executionSessionKey,
              agentId: executionAgentId,
              sessionStore: options?.config?.session?.store,
            },
            recordToolPrepStage: options?.recordToolPrepStage,
          },
        }
      : [];
  const sessionToolAccess = prepareSessionPortalToolAccess({
    ...options,
    sessionKey: executionSessionKey,
    agentId: executionAgentId,
    sandboxed: Boolean(sandbox),
    cronSelfRemoveOnlyJobId,
  });
  const { sessionPortalTarget, cronCreatorAuthorityResolver } = sessionToolAccess;
  const deniedAutomations = automationsScope.denied ? [AUTOMATIONS_TOOL_NAME] : [];
  const ownerOnlyCoreToolDenylist = [
    ...sessionToolAccess.ownerOnlyCoreToolDenylist,
    ...deniedAutomations,
  ];
  const childOwnerOnlyToolDenylist = [
    ...sessionToolAccess.childOwnerOnlyToolDenylist,
    ...deniedAutomations,
  ];
  const pluginToolAllowlist = appendRuntimePluginToolGrant(
    fixedListing
      ? [DEFAULT_PLUGIN_TOOLS_ALLOWLIST_ENTRY, ...capabilityProfile.policy.explicitToolAllowlist]
      : capabilityProfile.policy.explicitToolAllowlist,
    runtimePluginToolGrant,
  );
  const pluginToolDenylist = fixedListing
    ? capabilityProfile.policy.sessionToolDenylist
    : capabilityProfile.policy.explicitToolDenylist;
  const requesterToolDenylist = capabilityProfile.policy.explicitToolDenylist.concat(
    capabilityProfile.policy.inheritedToolPolicy?.deny ?? [],
    childOwnerOnlyToolDenylist,
  );
  const inheritedToolDenylist = requesterToolDenylist.concat(
    capabilityProfile.policy.inheritedToolPolicyForSpawn?.deny ?? [],
  );
  const delegatedToolDenyFloor = prepareDelegatedToolDenyFloor(
    capabilityProfile,
    childOwnerOnlyToolDenylist,
  );
  const inheritedToolAllowlist = options?.inheritedToolAllowlistRef ?? [];
  const cronCreatorToolAllowlist = options?.cronCreatorToolAllowlistRef ?? [];
  const gatewayCaller = resolveScheduledToolCallerContext({
    scheduledToolPolicy: options?.scheduledToolPolicy,
    accountId: options?.agentAccountId,
    channel: resolveGatewayMessageChannel(options?.messageChannel ?? options?.messageProvider),
  });
  let messageToolAvailable = true;
  let sessionExec: AnyAgentTool | undefined;
  const pluginToolOptions = {
    ...options,
    resolveSessionExec:
      !sandbox?.enabled &&
      options?.pluginExecutionAuthority &&
      options.wrapBeforeToolCallHook !== false
        ? () => sessionExec
        : undefined,
    spillOwner,
    toolBindings: bindMemoryImportWorkspace(options?.toolBindings, sandbox),
    listingClientCaps,
    retainUnavailableMessageTool: true,
    onMessageToolAvailability: (available: boolean) => {
      messageToolAvailable = available;
      options?.onMessageToolAvailability?.(available);
    },
    agentSessionKey: options?.sessionKey,
    agentChannel: resolveGatewayMessageChannel(options?.messageChannel ?? options?.messageProvider),
    agentTo: options?.messageTo,
    agentThreadId: options?.messageThreadId,
    workspaceDir: workspaceRoot,
    fsPolicy,
    mediaHostReadAllowed: mediaReadAllowed,
    requesterSenderId: options?.senderId,
    memoryFlush,
    sandboxBrowserBridgeUrl: sandbox?.browser?.bridgeUrl,
    allowHostBrowserControl: sandbox ? sandbox.browserAllowHostControl : true,
    allowLocalBrowserLoopback: browserLoopback?.assertCurrent !== undefined,
    assertLocalBrowserLoopbackCurrent: browserLoopback?.assertCurrent,
    sandboxed: Boolean(sandbox),
    pluginToolAllowlist,
    pluginToolDenylist,
    fixedToolListing: fixedListing !== undefined,
    ...(runtimePluginToolGrant
      ? { runtimePluginToolOwnerId: runtimePluginToolGrant.pluginId }
      : {}),
    disableMessageTool:
      options?.swarmCollector || (options?.disableMessageTool === true && !fixedListing),
    requesterAgentIdOverride: executionAgentId,
    runTrigger: options?.runTrigger ?? options?.trigger,
    scheduledRun:
      options?.scheduledRun === true || gatewayCaller.scheduled === true ? true : undefined,
  };
  const ringZeroTools =
    includeOpenClawTools && !isMemoryFlushRun ? getActiveAgentRingZeroTools() : [];
  const toolSearchTools =
    toolSearchControlsEnabled && ringZeroTools.length === 0
      ? createToolSearchTools({
          ...options,
          runtimeConfig: options?.config,
          toolSearchConfig,
          agentId,
          catalogRef: options?.toolSearchCatalogRef,
          executeTool: options?.toolSearchCatalogExecutor,
        })
      : [];
  const scheduledCoreTools =
    scheduledExecTarget || typeof observe === "function"
      ? coreTools.map((tool) => {
          if (typeof observe === "function" && isWorkspaceReadTool(tool)) {
            return copyAgentToolMetadata(
              tool,
              wrapReadSourceCapture(
                tool,
                codingRoot,
                (readPage) => observe({ completed: [], readPage }),
                {
                  bridge: sandboxFsBridge,
                  workspaceDir: sandbox
                    ? isMemoryScribeSelection(scribe)
                      ? sandbox.agentWorkspaceDir
                      : (sandbox.workspaceCwd ?? ".")
                    : isMemoryScribeSelection(scribe)
                      ? workspaceRoot
                      : (fsPolicy.root ?? workspaceRoot),
                  sources: isMemoryScribeSelection(scribe) ? scribe.sources : undefined,
                },
              ),
            );
          }
          return scheduledExecTarget && tool.name === "exec"
            ? copyAgentToolMetadata(tool, pinExecToolTarget(tool, scheduledExecTarget))
            : tool;
        })
      : coreTools;
  const channelTools =
    !skipOrdinaryToolConstruction && includeChannelTools
      ? yield { channelTools: { cfg: options?.config } }
      : [];
  const existingToolNames = new Set(
    [...scheduledCoreTools, ...channelTools, ...ringZeroTools, ...toolSearchTools].map(
      (tool) => tool.name,
    ),
  );
  const pluginToolsOnly = gateToolsByClientCaps(
    skipOrdinaryToolConstruction || includeOpenClawTools || !includePluginTools
      ? []
      : yield {
          pluginTools: {
            options: pluginToolOptions,
            resolvedConfig: options?.config,
            existingToolNames,
          },
        },
    options?.clientCaps,
    fixedListing ? undefined : (listingClientCaps ?? []),
  );
  const messageInvocationPolicy = createEmbeddedMessageInvocationPolicy({
    config: options?.config,
    capabilityProfile,
    runtimeProfileAlsoAllow,
    toolSearchControlAllowlist,
    scheduledToolPolicy: options?.scheduledToolPolicy,
    pluginMetadataSnapshot: options?.preparedModelRuntime?.metadataSnapshot,
    catalog: () => ({
      tools: toolsForModelProvider,
      declaredToolAllowlist,
      unavailableCoreToolReason,
    }),
    isAvailable: (): boolean => turnAuthorized({ name: "message" }),
  });
  const assembledTools: AnyAgentTool[] = [
    ...scheduledCoreTools,
    ...channelTools,
    ...(!skipOrdinaryToolConstruction && includeOpenClawTools
      ? mergeAgentRingZeroTools(
          ringZeroTools,
          yield {
            ...pluginToolOptions,
            existingToolNames,
            requireCronCreationPlan:
              options?.trigger === "user" && Boolean(options.sessionKey) && !options.jobId,
            cronSandboxContext: sandbox,
            sessionPortalTarget,
            sandboxSessionRenameOnly: capabilityProfile.policy.sandboxSessionRenameOnly,
            questionInputMode: capabilityProfile.conversation.questionInputMode,
            sessionPermissionPolicy,
            requesterIsSubagent: capabilityProfile.policy.subagentPolicy !== undefined,
            execSession: sessionPermissionPolicy
              ? { permissionMode: sessionPermissionPolicy.mode }
              : undefined,
            delegationExecAuthority: () =>
              resolveGatewayExecAuthority(options, scheduledCoreTools, callableTools),
            execOverrides: {
              host: effectiveExecPolicy.host,
              mode: effectiveExecPolicy.mode,
              security: effectiveExecPolicy.security,
              ask: effectiveExecPolicy.ask,
              node: options?.exec?.node ?? execConfig.node,
            },
            approvalReviewerDeviceIds: reviewerDeviceId ? [reviewerDeviceId] : undefined,
            gatewayCallerAccountId: gatewayCaller.accountId,
            gatewayCallerChannel: gatewayCaller.channel,
            gatewayCallerLocal: gatewayCaller.local,
            gatewayCallerScheduled: gatewayCaller.scheduled,
            scheduledToolTargets: readScheduledToolTargets(options),
            admitScheduledMessageInvocation: options?.messageActionTurnCapability
              ? messageInvocationPolicy.admit
              : undefined,
            agentGroupId: options?.groupId ?? null,
            agentGroupChannel: options?.groupChannel ?? null,
            agentGroupSpace: options?.groupSpace ?? null,
            agentMemberRoleIds: options?.memberRoleIds,
            sandboxRoot,
            sandboxAgentId: sandbox?.agentId,
            sandboxContainerWorkdir: sandbox?.containerWorkdir,
            sandboxFsBridge,
            sandboxReadOnlyResourceMounts: sandbox?.readOnlyResourceMounts,
            sandboxWorkspaceMediaReadAllowed: mediaReadAllowed,
            spawnWorkspaceDir: capabilityProfile.workspace.spawnWorkspaceRoot,
            cwd: sandbox
              ? (capabilityProfile.workspace.spawnWorkspaceRoot ?? runtimeRoot)
              : runtimeRoot,
            gatewayManagementActionsAllowed:
              capabilityProfile.policy.gatewayManagementActionsAllowed,
            cronCreatorToolAllowlist,
            cronCreatorToolAllowlistCaptureRef: options?.cronCreatorToolAllowlistCaptureRef,
            resolveCronCreatorToolAuthority: cronCreatorAuthorityResolver,
            currentChatType: options?.chatType,
            isTurnTainted: options?.isTurnTainted,
            preparedModelRuntime: options?.preparedModelRuntime,
            computerTransport:
              options?.computerTransport === null
                ? null
                : (options?.computerTransport ??
                  resolveSessionPlacementComputer(options?.operationalRunInstance)),
            sourceReplyOnly,
            disablePluginTools: !includePluginTools,
            wrapBeforeToolCallHook: false,
            ...(cronSelfRemoveOnlyJobId ? { cronSelfRemoveOnlyJobId } : {}),
            inheritedToolAllowlist,
            inheritedToolDenylist,
            delegatedToolDenyFloor,
            requesterToolDenylist,
            readDelegationConfig:
              options?.readDelegationConfig ??
              (options?.config ? createRuntimeConfigReader(options.config) : undefined),
            inheritedToolPolicySource: capabilityProfile.policy.inheritedToolPolicySource,
            readInheritedToolPolicyScope: options?.childToolPolicyScope,
            processScopeKey: scopeKey,
          },
        )
      : pluginToolsOnly),
    ...toolSearchTools,
  ];
  options?.recordToolPrepStage?.("openclaw-tools");
  const tools = preparedTools
    ? [...new Map([...assembledTools, ...preparedTools].map((tool) => [tool.name, tool])).values()]
    : assembledTools;
  const swarmStructuredOutputTool =
    options?.swarmCollector && options.swarmOutputSchema
      ? tools.find((tool) => tool.name === "structured_output")
      : undefined;
  const toolsForMemoryFlush = projectMemoryFlushTools(
    tools,
    isMemoryFlushRun && memoryFlushWritePath
      ? {
          root: sandboxRoot ?? workspaceRoot,
          relativePath: memoryFlushWritePath,
          containerWorkdir: sandbox?.containerWorkdir,
          sandbox:
            sandboxRoot && sandboxFsBridge
              ? { root: sandboxRoot, bridge: sandboxFsBridge }
              : undefined,
        }
      : isMemoryFlushRun
        ? options?.memoryFlushTools
        : undefined,
  );
  const unavailableCoreToolReason =
    isMemoryFlushRun && memoryFlushWritePath
      ? "memory-triggered compaction runs expose only read and append-only write"
      : undefined;
  const toolsForMessageProvider = filterToolsByMessageProvider(
    toolsForMemoryFlush,
    options?.toolPolicyMessageProvider ?? options?.messageProvider,
  );
  options?.recordToolPrepStage?.("message-provider-policy");
  const toolsForModelProvider = applyModelProviderToolPolicy(toolsForMessageProvider, {
    ...options,
    agentId,
    preparedRequesterPolicy: capabilityProfile.policy,
    localModelLeanPreserveToolNames,
  });
  options?.recordToolPrepStage?.("model-provider-policy");
  const declaredToolAllowlist = buildDeclaredToolAllowlistContext({
    config: options?.config,
    metadataSnapshot: options?.preparedModelRuntime?.metadataSnapshot,
    workspaceDir: workspaceRoot,
    toolDenylist: pluginToolDenylist,
  });
  const completeTurnTools = (filtered: AnyAgentTool[]) =>
    applyGatewayToolPolicy(
      applySwarmCollectorToolContract(
        applyDelegationCapability(
          mergeAgentRingZeroTools(ringZeroTools, filtered),
          options?.delegationCapability,
        ),
        {
          swarmCollector: options?.swarmCollector,
          structuredOutputTool: swarmStructuredOutputTool,
        },
      ),
      options?.config,
    );
  const handoff = capabilityProfile.policy.requesterPolicySource === "completion-handoff";
  const turnTools = completeTurnTools(
    messageInvocationPolicy.filter(capabilityProfile, onPolicyFilter),
  );
  const participatingTools = filterParticipationTools(
    turnTools,
    participationCeiling,
    getPluginToolMeta,
  );
  if (
    options?.swarmCollector &&
    swarmStructuredOutputTool &&
    turnTools.includes(swarmStructuredOutputTool) &&
    !participatingTools.includes(swarmStructuredOutputTool)
  ) {
    participatingTools.push(swarmStructuredOutputTool);
  }
  const {
    tools: authorizedTools,
    turnAuthorized,
    callableTools,
    exportedTools,
  } = resolveTurnToolSurface({
    turnTools: participatingTools.filter(
      (tool) =>
        (tool.name !== "message" || options?.disableMessageTool !== true) &&
        (tool.name !== AUTOMATIONS_TOOL_NAME ||
          !automationsScope.denied ||
          fixedListing !== undefined),
    ),
    sessionTools:
      participationCeiling || handoff || fixedListing
        ? completeTurnTools(
            messageInvocationPolicy.filter(
              capabilityProfile,
              undefined,
              handoff ? "session" : "turn",
              fixedListing,
              participationCeiling === undefined,
            ),
          )
        : undefined,
    participation: participationCeiling
      ? {
          toolsBeforeParticipation: completeTurnTools(
            messageInvocationPolicy.filter(capabilityProfile, undefined, "turn", undefined, false),
          ).filter((tool) => tool.name !== "message" || options?.disableMessageTool !== true),
          gate: (tool, admitted) => holdParticipationTool(tool, participationCeiling, admitted),
        }
      : undefined,
    outsideTurnReason: handoff
      ? undefined
      : (name) =>
          name === "message"
            ? "message cannot send on this turn: its reply delivery or tool policy does not allow the message tool. Do not retry message."
            : `${name} is outside the tools this run allows. Do not retry ${name}.`,
    ownerOnlyDenied: new Set(ownerOnlyCoreToolDenylist),
    ownerToolCurrentAssertion: sessionToolAccess.ownerToolCurrentAssertion,
    hostSystemTurn: isHostSystemTurn(options ?? {}),
  });
  assertMemoryFlushPersistenceToolAvailable(authorizedTools, options?.memoryFlushTools);
  authorizedTools.forEach(bindAssembledAgentToolActionDescriptor);

  const refreshChildTools = captureChildToolAllowlist({
    options,
    capabilityProfile,
    tools: exportedTools,
    inheritedToolAllowlist,
    delegatedToolDenyFloor,
    inheritedToolDenylist,
    includeOpenClawTools,
    isMemoryFlushRun,
  });
  if (options?.childToolPolicyCapture) {
    options.childToolPolicyCapture.refresh = refreshChildTools;
  }

  replaceWithEffectiveCronCreatorToolAllowlist(cronCreatorToolAllowlist, callableTools, (tool) =>
    getPluginToolMeta(tool),
  );
  warnIfMemoryFlushFileWriterUnavailable({
    tools: authorizedTools,
    relativePath: memoryFlushWritePath,
    messageProvider: options?.toolPolicyMessageProvider ?? options?.messageProvider,
  });
  options?.recordToolPrepStage?.("authorization-policy");
  const turnSourceChannel = options?.messageChannel ?? options?.messageProvider;
  const turnSourceTo = options?.currentMessagingTarget ?? options?.currentChannelId;
  const requester = buildHarnessHostRequester(options ?? {});
  const hookContext = {
    awaitSessionDiffBaseline: options?.awaitSessionDiffBaseline,
    settleSandboxWorkspace: options?.settleSandboxWorkspace,
    watchdogAttempt: options?.watchdogAttempt,
    getRunAbortDeadlineAtMs: options?.getRunAbortDeadlineAtMs,
    agentId: executionAgentId,
    ...(options?.config ? { config: options.config } : {}),
    cwd: codingRoot,
    workspaceDir: workspaceRoot,
    ...(options?.skillsSnapshot ? { skillsSnapshot: options.skillsSnapshot } : {}),
    ...(options?.skillUsagePaths ? { skillUsagePaths: options.skillUsagePaths } : {}),
    ...(sandboxRoot && sandboxFsBridge && allowWorkspaceWrites
      ? { sandbox: { root: sandboxRoot, bridge: sandboxFsBridge } }
      : {}),
    sessionKey: executionSessionKey,
    sessionId: options?.sessionId,
    runId: options?.runId,
    trigger: options?.trigger,
    approvalReviewerDeviceId: reviewerDeviceId,
    channelId: options?.hookChannelId ?? options?.currentChannelId,
    ...(Object.keys(requester).length > 0 ? { requester } : {}),
    ...(turnSourceChannel ? { turnSourceChannel } : {}),
    ...(turnSourceTo ? { turnSourceTo } : {}),
    ...(options?.agentAccountId ? { turnSourceAccountId: options.agentAccountId } : {}),
    ...(options?.currentThreadTs ? { turnSourceThreadId: options.currentThreadTs } : {}),
    ...(options?.trace ? { trace: options.trace } : {}),
    onToolOutcome: options?.onToolOutcome,
    allocateToolOutcomeOrdinal: options?.allocateToolOutcomeOrdinal,
  };
  const finalizedTools = finalizeAgentTools({
    ...options,
    abortSignal: options?.deferToolAbortWrapping ? undefined : options?.abortSignal,
    tools:
      messageToolAvailable || options?.retainUnavailableMessageTool
        ? authorizedTools
        : authorizedTools.filter((tool) => tool.name !== "message"),
    wrapBeforeToolCallHook: preparedTools
      ? (tool) =>
          options?.wrapBeforeToolCallHook !== false &&
          !preparedTools.some((prepared) => prepared.name === tool.name)
      : options?.wrapBeforeToolCallHook,
    hookContext,
    ...(options?.swarmCollector ? { approvalMode: "deny" as const } : {}),
  });
  const sourceNames = [
    ...finalizedTools.filter(turnAuthorized).flatMap(toolPolicyNames),
    // Provider-hosted search has no function tool; keep this turn's decision for it.
    ...(!finalizedTools.some((tool) => tool.name === "web_search") &&
    isConversationToolAllowed(capabilityProfile, "web_search")
      ? ["web_search"]
      : []),
  ];
  const runGrant = options?.exactToolGrant;
  const sessionEventToolNames = options?.sessionEventToolNamesRef ?? [];
  sessionEventToolNames.splice(
    0,
    sessionEventToolNames.length,
    ...(runGrant ? sourceNames.filter(createExactToolMatcher(runGrant)) : sourceNames),
  );
  const sessionEventSourcePolicy = options?.sessionEventSourcePolicy ?? {
    toolsAllow: runGrant ? exactToolGrant(sessionEventToolNames) : sessionEventToolNames,
  };
  const boundTools = finalizedTools.map(
    createCodingToolsGatewayCaller({
      options,
      agentId: executionAgentId,
      sessionKey: executionSessionKey,
      accountId: gatewayCaller.accountId,
      capabilityProfile,
      readOnly: coreToolPolicy.readOnly,
      tools: finalizedTools,
      sessionEventSourcePolicy,
    }),
  );
  if (!coreToolPolicy.readOnly && allowWorkspaceWrites && !isMemoryFlushRun) {
    const granted = createRuntimeToolMatcher(runGrant ?? options?.runtimeToolAllowlist);
    for (const tool of boundTools) {
      if (tool.name !== "write" && tool.name !== "edit" && tool.name !== "apply_patch") {
        continue;
      }
      const workspaceOnly =
        tool.name === "apply_patch"
          ? coreToolPolicy.applyPatchWorkspaceOnly
          : coreToolPolicy.workspaceOnly;
      if (
        (workspaceOnly || sandboxFsBridge) &&
        granted(tool.name) &&
        !getPluginToolMeta(tool) &&
        callableTools.some((entry) => entry.name === tool.name)
      ) {
        observeWorkspaceWriter(
          {
            root: containmentRoot,
            strict: coreToolPolicy.strictWorkspaceRoot,
            bridge: sandboxFsBridge,
            workspaceOnly,
            signal: options?.abortSignal,
          },
          tool.execute,
        );
      }
    }
  }
  if (
    pluginToolOptions.resolveSessionExec &&
    (!runGrant || createExactToolMatcher(runGrant)("exec"))
  ) {
    sessionExec = boundTools.find(
      (tool) => tool.name === "exec" && !getPluginToolMeta(tool) && turnAuthorized(tool),
    );
  }
  return boundTools;
}
