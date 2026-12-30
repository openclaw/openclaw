import {
  getAdmittedRunDelegatedAuthority,
  readAdmittedRunOperatorAuthority,
  type AdmittedRunContext,
} from "../agents/admitted-run-context.js";
import { resolveAgentWorkspaceDir, resolveSessionAgentIds } from "../agents/agent-scope.js";
import { isAgentToolExecutionAvailable } from "../agents/agent-tool-availability.js";
import { createOpenClawCodingToolsInternalAsync } from "../agents/agent-tools.async.js";
import { applyToolAvailabilityDescriptions } from "../agents/agent-tools.deferred-followup.js";
import { projectAgentToolsExecPolicy } from "../agents/agent-tools.execution-policy.js";
import { filterToolsByMessageProvider } from "../agents/agent-tools.message-provider-policy.js";
import { resolveEffectiveToolPolicy } from "../agents/agent-tools.policy.js";
import { isHostSystemTurn, resolveTurnToolSurface } from "../agents/agent-tools.turn-authority.js";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import { nodeExecSchema } from "../agents/bash-tools.schemas.js";
import { isDelegatedCliSession } from "../agents/command/attempt-sandbox-cli-admission.js";
import {
  prepareConversationCapabilityProfile,
  resolveConversationQuestionInputMode,
  resolveManifestToolProfileNames,
} from "../agents/conversation-capability-profile.js";
import { withSourceBoundCompletionMessage } from "../agents/conversation-tool-policy-pipeline.js";
import { applyDelegationCapability } from "../agents/delegation-capability.js";
import { prepareExecDefaults, resolvePreparedExecDefaultsAsync } from "../agents/exec-defaults.js";
import { applyGatewayToolPolicy } from "../agents/gateway-tool-policy.js";
import { bindHostSkillCatalog } from "../agents/harness/host-skills.js";
import { bindMemoryImportWorkspace } from "../agents/knowledge-memory-scribe.js";
import { createLazyExecTool, resolveExecToolConfig } from "../agents/lazy-exec-tool.js";
import {
  filterLocalModelLeanTools,
  resolveLocalModelLeanPreserveToolNames,
} from "../agents/local-model-lean.js";
import { resolveCapturedOpenClawToolsFsPolicy } from "../agents/openclaw-tools.fs-policy.js";
import { createOpenClawToolsAsync } from "../agents/openclaw-tools.js";
import { sessionSandboxToolOptions } from "../agents/openclaw-tools.plugin-context.js";
import {
  createSwarmCollectorWriteAuthority,
  resolveSwarmCollectorToolContext,
} from "../agents/openclaw-tools.swarm.js";
import type { OpenClawSharedToolsOptions } from "../agents/openclaw-tools.types.js";
import { resolveSandboxRuntimeStatusAsync } from "../agents/sandbox/runtime-status.js";
import { isToolAllowed } from "../agents/sandbox/tool-policy.js";
import type { SandboxContext } from "../agents/sandbox/types.js";
import { createScheduledMessageInvocationAdmission } from "../agents/scheduled-message-invocation.js";
import { resolveScheduledToolCallerContext } from "../agents/scheduled-tool-policy.js";
import { applySwarmCollectorToolContract } from "../agents/subagents/swarm/swarm-collector-capability.js";
import { resolveCoreToolFactoryFamily } from "../agents/tool-catalog.js";
import { filterToolOperations, filterToolsByPolicy } from "../agents/tool-operation-policy.js";
import { buildDeclaredToolAllowlistContext } from "../agents/tool-policy-declared-context.js";
import { isToolAllowedByPolicyName } from "../agents/tool-policy-match.js";
import {
  applyToolPolicyPipeline,
  buildDefaultToolPolicyPipelineSteps,
} from "../agents/tool-policy-pipeline.js";
import { explicitlyGrantsSkillRead } from "../agents/tool-policy-shared.js";
import {
  collectExplicitAllowlist,
  collectExplicitDenylist,
  hasRestrictiveAllowPolicy,
  mergeAlsoAllowPolicy,
  normalizeToolPolicyName,
  replaceWithEffectiveToolAllowlist,
  resolveToolProfilePolicy,
} from "../agents/tool-policy.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import {
  captureFinalEffectiveCronCreatorToolAllowlist,
  replaceWithEffectiveCronCreatorToolAllowlist,
  type CronCreatorToolAllowlistEntry,
  type CronToolsAllowCaptureRef,
} from "../agents/tools/cron-tool.js";
import { prepareSessionPortalToolTarget } from "../agents/tools/session-portal-target.js";
import {
  hasSessionControlAuthority,
  prepareSandboxSessionTools,
} from "../agents/tools/sessions-operator-authority.js";
import type { SourceReplyDeliveryMode } from "../auto-reply/get-reply-options.types.js";
import type { SessionEventSourcePolicy } from "../auto-reply/reply/session-event-contract.js";
import type { ConversationReadInvocationOrigin } from "../channels/plugins/conversation-read-origin.js";
import type { InferredRoutingChatType } from "../channels/threading-tool-context-internal.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { readSignedInRequester } from "../cron/execution-context-registry.js";
import { resolveEventSessionRoutingPolicy } from "../infra/event-session-routing.js";
import { loadExecApprovalsReadOnlyAsync } from "../infra/exec-approvals-store.js";
import { resolveExactExecModeFromPolicy } from "../infra/exec-approvals.js";
import { resolveEffectiveMessageToolsConfig } from "../infra/outbound/outbound-policy.js";
import { inferChatTypeFromTarget } from "../infra/outbound/targets.js";
import { logWarn } from "../logger.js";
import { loadManifestContractSnapshot } from "../plugins/manifest-contract-eligibility.js";
import type { MemoryAudience } from "../plugins/memory-provider-types.js";
import { getPluginToolMeta } from "../plugins/tool-metadata.js";
import { resolveOperatorScopedToolDenylist } from "../security/dangerous-tools.js";
import type { SkillLibraryAuthoringCapability } from "../skills/library/authoring.js";
import type { SkillEnv } from "../skills/runtime/env-overrides.js";
import type { SkillSnapshot } from "../skills/types.js";
import type { McpLoopbackRequestContext } from "./mcp-grant-store.js";
import {
  captureGatewayToolResolutionAuthority,
  resolveDefaultGatewayHttpDeny,
  resolveGatewayRequesterToolPolicies,
  resolveGatewaySenderAuthority,
} from "./tool-resolution-authority.js";

type GatewayScopedToolSurface = "http" | "loopback";

function inferRoutingChatType(channel: string, to: string): InferredRoutingChatType {
  try {
    const chatType = inferChatTypeFromTarget({ channel, to });
    return { chatType, confirmed: chatType === "direct" };
  } catch {
    // Some channels' target parsers throw on a malformed header.
    return { confirmed: false };
  }
}

export async function resolveGatewayScopedTools(
  params: Omit<
    McpLoopbackRequestContext,
    | "senderIsOwner"
    | "currentMessageId"
    | "nativeCronCreatorToolAllowlist"
    | "cronCreatorCallerOrigin"
  > & {
    cfg: OpenClawConfig;
    preparedSessionWorkspaceDir?: string;
    nativeWebSearch?: OpenClawSharedToolsOptions["nativeWebSearch"];
    messageActionTurnCapability?: string;
    memoryAudience?: MemoryAudience;
    getCurrentUserMessages?: OpenClawSharedToolsOptions["getCurrentUserMessages"];
    authProfileStore?: AuthProfileStore;
    agentDir?: string;
    onYield?: (message: string, acknowledgment?: string) => Promise<void> | void;
    currentMessageId?: string | number;
    agentTo?: string;
    agentThreadId?: string;
    senderIsOwner?: boolean;
    admittedRunContext?: AdmittedRunContext;
    sessionEventSourcePolicy?: SessionEventSourcePolicy;
    sessionEventSteerEligible?: true;
    sessionEventSteerNarrowed?: true;
    conversationReadOrigin?: ConversationReadInvocationOrigin;
    allowGatewaySubagentBinding?: boolean;
    allowMediaInvokeCommands?: boolean;
    surface?: GatewayScopedToolSurface;
    isGrantCurrent?: () => boolean;
    assertInvocationCurrent?: () => void;
    assertInputCommitAllowed?: () => void;
    excludeToolNames?: Iterable<string>;
    mediatedToolNames?: Iterable<string>;
    preparedSandbox?: SandboxContext;
    memoryImportRead?: boolean;
    nativeCronCreatorToolAllowlist?: readonly string[];
    disablePluginTools?: boolean;
    includeNodeExecTool?: boolean;
    nodeExecAvailable?: (
      node?: string,
      scope?: { config?: OpenClawConfig; agentId: string },
    ) => boolean;
    pairedNodeComputerUse?: import("../agents/computer-use-node-capabilities.js").PreparedPairedComputerUse;
    skillLibraryAuthoring?: SkillLibraryAuthoringCapability;
    skillsSnapshot?: SkillSnapshot;
    skillEnv?: SkillEnv;
    bundledTools?: readonly AnyAgentTool[];
  },
  assertPreparationCurrent?: () => void,
) {
  const { assertCurrent, assertInvocationCurrent, prepareHostFileMutation } =
    captureGatewayToolResolutionAuthority(params, assertPreparationCurrent);
  assertCurrent();
  const runtimePolicySessionKey = params.runtimePolicySessionKey?.trim() || params.sessionKey;
  const sessionAgentId = resolveSessionAgentIds({
    config: params.cfg,
    sessionKey: params.sessionKey,
    agentId: params.agentId,
  }).sessionAgentId;
  const hasSeparateRuntimePolicyIdentity = Boolean(
    params.runtimePolicySessionKey?.trim() || params.runtimePolicyAgentId?.trim(),
  );
  const runtimePolicyAgentId = hasSeparateRuntimePolicyIdentity
    ? resolveSessionAgentIds({
        config: params.cfg,
        sessionKey: runtimePolicySessionKey,
        agentId: params.runtimePolicyAgentId,
      }).sessionAgentId
    : sessionAgentId;
  const surface = params.surface ?? "http";
  const { senderIsOwner, scheduledTools } = resolveGatewaySenderAuthority(params, surface);
  const stableSessionSurface = surface === "loopback" && params.admittedRunContext !== undefined;
  const nodeExecSurface = surface === "loopback" && params.includeNodeExecTool === true;
  const messageProvider = params.messageProvider?.trim().toLowerCase();
  const gatewayCaller = resolveScheduledToolCallerContext({
    scheduledToolPolicy: params.scheduledToolPolicy,
    accountId: params.accountId,
    channel: messageProvider,
  });
  const sourceReplyDeliveryMode: SourceReplyDeliveryMode | undefined =
    params.sourceReplyDeliveryMode ??
    (params.inboundEventKind === "room_event" && messageProvider !== "webchat"
      ? "message_tool_only"
      : undefined);
  const runtimeAlsoAllow = sourceReplyDeliveryMode === "message_tool_only" ? ["message"] : [];
  const resolveConfiguredToolPolicy = (config: OpenClawConfig) =>
    resolveEffectiveToolPolicy({
      config,
      sessionKey: runtimePolicySessionKey,
      agentId: runtimePolicyAgentId,
      modelProvider: params.modelProvider,
      modelId: params.modelId,
    });
  const effectiveToolPolicy = resolveConfiguredToolPolicy(params.cfg);
  const policyAgentId = effectiveToolPolicy.agentId ?? runtimePolicyAgentId;
  const senderId = params.channelContext?.sender?.id;
  const requesterPolicies = await resolveGatewayRequesterToolPolicies(params, {
    runtimePolicySessionKey,
    policyAgentId,
    embeddedRunPolicy:
      nodeExecSurface || (surface === "loopback" && params.nodeExecAllowed === true),
    accountId: gatewayCaller.accountId,
  });
  const {
    groupPolicy,
    senderPolicy,
    subagentPolicy,
    inheritedToolPolicy,
    sessionInheritedToolPolicy,
  } = requesterPolicies;
  const completionHandoff =
    stableSessionSurface && requesterPolicies.requesterPolicySource === "completion-handoff";
  const sourceBoundCompletion =
    requesterPolicies.requesterPolicySource === "completion-handoff" &&
    sourceReplyDeliveryMode === "message_tool_only";
  const sessionPermissionPolicy = params.sessionPermissionPolicy;
  const sandboxRuntime = await resolveSandboxRuntimeStatusAsync({
    cfg: params.cfg,
    sessionKey: params.sessionKey,
    agentId: sessionAgentId,
    classificationSessionKey: runtimePolicySessionKey,
    classificationAgentId: policyAgentId,
  });
  const sandboxed = sandboxRuntime.sandboxed;
  const blocksHostSearch =
    params.nativeWebSearch &&
    (sandboxRuntime.sandboxRequired ||
      (sandboxed && isDelegatedCliSession(params.sessionKey, params.spawnedBy)));
  const sandbox = params.preparedSandbox?.enabled ? params.preparedSandbox : undefined;
  const preparedSandboxPolicy = sandboxRuntime.sandboxed ? sandboxRuntime.toolPolicy : undefined;
  const sessionControlAuthority = readAdmittedRunOperatorAuthority(params.admittedRunContext);
  const { policy: sandboxPolicy, renameOnly: sandboxSessionRenameOnly } =
    prepareSandboxSessionTools({
      policy: preparedSandboxPolicy,
      senderIsOwner:
        surface === "loopback" && params.admittedRunContext ? senderIsOwner : undefined,
      authority: sessionControlAuthority,
    });
  const excludedToolNames = params.excludeToolNames ? Array.from(params.excludeToolNames) : [];
  const mediatedToolNames = new Set(
    Array.from(params.mediatedToolNames ?? [], (name) => normalizeToolPolicyName(name)).filter(
      Boolean,
    ),
  );
  const gatewayToolsCfg = params.cfg.gateway?.tools;
  const sessionPortalTarget =
    surface === "loopback" && senderIsOwner === false && !sandboxed
      ? prepareSessionPortalToolTarget({
          sessionKey: params.sessionKey,
          agentId: sessionAgentId,
          sessionId: params.sessionId,
        })
      : undefined;
  const defaultGatewayDeny = resolveDefaultGatewayHttpDeny(surface, gatewayToolsCfg?.allow);
  const assignmentAdmitted =
    surface === "loopback" &&
    params.admittedRunContext &&
    getAdmittedRunDelegatedAuthority(params.admittedRunContext);
  const ownerOnlyGatewayDeny = [
    ...scheduledTools.ownerOnlyDeny(senderIsOwner, sessionPortalTarget !== undefined),
    ...resolveOperatorScopedToolDenylist(
      senderIsOwner,
      sessionControlAuthority ?? readSignedInRequester(params.admittedRunContext)?.requesterCeiling,
    ),
    ...(senderIsOwner !== true &&
    !assignmentAdmitted &&
    !(surface === "loopback" && hasSessionControlAuthority(sessionControlAuthority))
      ? ["sessions"]
      : []),
  ];
  const workspaceDir =
    (sessionPermissionPolicy || requesterPolicies.inheritedToolPolicySource === "sender"
      ? params.preparedSessionWorkspaceDir?.trim()
      : undefined) ||
    params.workspaceDir?.trim() ||
    resolveAgentWorkspaceDir(params.cfg, sessionAgentId);
  function resolveConfiguredToolPolicies(config: OpenClawConfig) {
    const effective =
      config === params.cfg ? effectiveToolPolicy : resolveConfiguredToolPolicy(config);
    const metadata = loadManifestContractSnapshot({ config, workspaceDir });
    const profilePolicy = mergeAlsoAllowPolicy(
      resolveToolProfilePolicy(effective.profile),
      resolveManifestToolProfileNames(metadata, effective.profile),
    );
    const providerProfilePolicy = mergeAlsoAllowPolicy(
      resolveToolProfilePolicy(effective.providerProfile),
      resolveManifestToolProfileNames(metadata, effective.providerProfile),
    );
    return {
      ...effective,
      overridePolicies: [
        effective.globalPolicy,
        effective.globalProviderPolicy,
        effective.agentPolicy,
        effective.agentProviderPolicy,
        groupPolicy,
        senderPolicy,
        sandboxPolicy,
        subagentPolicy,
      ],
      profilePolicy,
      providerProfilePolicy,
      profilePolicyWithAlsoAllow: mergeAlsoAllowPolicy(profilePolicy, [
        ...(effective.profileAlsoAllow ?? []),
        ...runtimeAlsoAllow,
      ]),
      providerProfilePolicyWithAlsoAllow: mergeAlsoAllowPolicy(providerProfilePolicy, [
        ...(effective.providerProfileAlsoAllow ?? []),
        ...runtimeAlsoAllow,
      ]),
    };
  }
  const configuredToolPolicies = resolveConfiguredToolPolicies(params.cfg);
  const {
    profilePolicy,
    providerProfilePolicy,
    gatewayManagementActionsAllowed,
    overridePolicies,
  } = configuredToolPolicies;
  const sessionPolicies = [profilePolicy, providerProfilePolicy, ...overridePolicies];
  const basePolicies = [...sessionPolicies, inheritedToolPolicy];
  const catalogPolicies = [
    ...sessionPolicies,
    completionHandoff ? sessionInheritedToolPolicy : inheritedToolPolicy,
  ];
  const gatewayDenyPolicies = [
    defaultGatewayDeny.length > 0 ? { deny: defaultGatewayDeny } : undefined,
    Array.isArray(gatewayToolsCfg?.deny) ? { deny: gatewayToolsCfg.deny } : undefined,
  ];
  const explicitDenylist = collectExplicitDenylist([
    ...basePolicies,
    ...gatewayDenyPolicies,
    ownerOnlyGatewayDeny.length > 0 ? { deny: ownerOnlyGatewayDeny } : undefined,
  ]);
  const catalogDenylist = stableSessionSurface
    ? collectExplicitDenylist([...catalogPolicies, ...gatewayDenyPolicies])
    : explicitDenylist;
  const inheritedToolDenylist = [
    ...new Set([
      ...explicitDenylist,
      ...scheduledTools.ownerOnlyDeny(senderIsOwner, sessionPortalTarget !== undefined, {
        authority: sessionControlAuthority,
      }),
    ]),
    ...(requesterPolicies.inheritedToolPolicyForSpawn?.deny ?? []),
  ];
  const inheritedToolAllowlist: string[] = [];
  const cronCreatorToolAllowlist: CronCreatorToolAllowlistEntry[] = [];
  const cronCreatorToolAllowlistCaptureRef: CronToolsAllowCaptureRef | undefined =
    surface === "loopback" ? {} : undefined;
  const shouldInheritEffectiveToolAllowlist = basePolicies.some(hasRestrictiveAllowPolicy);

  const swarmCollectorAdmission = {
    childSessionKey: params.sessionKey,
    childAgentId: sessionAgentId,
    admittedRunId: surface === "loopback" ? params.runId : undefined,
  };
  const swarmCollectorContext = resolveSwarmCollectorToolContext(swarmCollectorAdmission);
  const commonToolOptions = () => ({
    prepareHostFileMutation,
    requesterOrigin: params.requesterOrigin,
    operatorProfileId: params.operatorProfileId,
    conversationId: params.conversationId,
    chatType: params.chatType,
    runId: params.runId,
    inboundEventKind: params.inboundEventKind,
    sourceReplyDeliveryMode,
    taskSuggestionDeliveryMode: params.taskSuggestionDeliveryMode,
    currentMessageId: params.currentMessageId,
    currentConversationOrigin: params.currentConversationOrigin,
    currentInboundAudio: params.currentInboundAudio,
    sessionId: params.sessionId,
    spillOwner: params.sessionId
      ? { agentId: sessionAgentId, sessionId: params.sessionId }
      : undefined,
    requireExplicitMessageTarget: params.requireExplicitMessageTarget,
    toolBindings: bindMemoryImportWorkspace(params.toolBindings, sandbox),
    senderIsOwner,
    gitContributorProfileId: params.gitContributorProfileId,
    config: params.cfg,
    sessionConfigSource: "runtime" as const,
    modelProvider: params.modelProvider,
    modelId: params.modelId,
    webSearchModelSelection: params.webSearchModelSelection,
    webSearchEnabled: !params.webSearchDisabled,
    nativeWebSearch: blocksHostSearch ? undefined : params.nativeWebSearch,
    modelHasVision: params.modelHasVision,
    requesterModel: params.requesterModel,
    pairedNodeComputerUse: params.pairedNodeComputerUse,
    clientCaps: params.clientCaps,
    gatewayUiCommandTarget: params.gatewayUiCommandTarget,
    workspaceDir,
    sessionPermissionPolicy,
    wrapBeforeToolCallHook: false,
    agentAccountId: params.accountId,
  });
  const boundChannelId = params.currentChannelId ?? params.agentTo;
  const confinedChatTypes = resolveEffectiveMessageToolsConfig({
    cfg: params.cfg,
    agentId: sessionAgentId,
  })?.crossContext?.confineChatTypes;
  const inferredRoutingChatType =
    surface === "http" && messageProvider && boundChannelId && confinedChatTypes?.length
      ? inferRoutingChatType(messageProvider, boundChannelId)
      : undefined;
  const delegatedExecPolicy = projectAgentToolsExecPolicy({
    options: { config: params.cfg, exec: params.execOverrides, sessionPermissionPolicy },
    execConfig: resolveExecToolConfig({ cfg: params.cfg, agentId: policyAgentId }),
    agentId: policyAgentId,
    model: { provider: params.modelProvider, id: params.modelId },
  });
  let messageToolAvailable = true;
  const openClawToolOptions: Parameters<typeof createOpenClawToolsAsync>[0] = {
    ...commonToolOptions(),
    fsPolicy: resolveCapturedOpenClawToolsFsPolicy(
      {
        config: params.cfg,
        agentSessionKey: params.sessionKey,
        sessionPermissionPolicy,
        pluginExecutionAuthority: sessionControlAuthority,
      },
      sessionAgentId,
    ),
    installedSkills:
      (!sandboxed || sandbox) && explicitlyGrantsSkillRead(params)
        ? bindHostSkillCatalog({
            snapshot: params.skillsSnapshot,
            workspaceDir,
            sandbox,
            readable: true,
            assertCurrent: assertInvocationCurrent,
          })()
        : undefined,
    retainUnavailableMessageTool: true,
    onMessageToolAvailability: (available) => {
      messageToolAvailable = available;
    },
    computerExecutionId: params.admittedRunContext?.operationalRunInstance.instanceId,
    sessionPortalTarget,
    gatewayManagementActionsAllowed,
    requesterIsSubagent: subagentPolicy !== undefined,
    agentSessionKey: params.sessionKey,
    loopbackTurnCapability:
      surface === "loopback" && params.messageActionTurnCapability
        ? { token: params.messageActionTurnCapability, sessionKey: runtimePolicySessionKey }
        : undefined,
    admitScheduledMessageInvocation: params.messageActionTurnCapability
      ? createScheduledMessageInvocationAdmission({
          config: params.cfg,
          isAllowed: (config): boolean =>
            tools.some((tool) => tool.name === "message") &&
            filterGatewayToolPolicies(config).some((tool) => tool.name === "message"),
        })
      : undefined,
    assertInputCommitAllowed: params.assertInputCommitAllowed,
    assertInvocationCurrent,
    memoryAudience: surface === "loopback" ? params.memoryAudience : undefined,
    getCurrentUserMessages: surface === "loopback" ? params.getCurrentUserMessages : undefined,
    ...(swarmCollectorContext
      ? {
          swarmCollector: true,
          assertCollectorWriteAuthority: createSwarmCollectorWriteAuthority({
            admission: swarmCollectorAdmission,
            isGrantCurrent: params.isGrantCurrent,
          }),
          ...(swarmCollectorContext.swarmOutputSchema
            ? { swarmOutputSchema: swarmCollectorContext.swarmOutputSchema }
            : {}),
        }
      : {}),
    execSession: params.execSession,
    sessionProjectMoveEligible: params.sessionProjectMoveEligible,
    execOverrides: { ...params.execOverrides, ...delegatedExecPolicy },
    approvalReviewerDeviceIds: params.approvalReviewerDeviceId
      ? [params.approvalReviewerDeviceId]
      : undefined,
    requesterAgentIdOverride: sessionAgentId,
    agentChannel: params.messageProvider ?? undefined,
    questionInputMode: resolveConversationQuestionInputMode({
      messageProvider: params.messageProvider,
    }),
    gatewayCallerAccountId: gatewayCaller.accountId,
    gatewayCallerChannel: gatewayCaller.channel,
    gatewayCallerLocal: gatewayCaller.local,
    ...scheduledTools.toolOptions,
    sourceReplyOnly: params.sourceReplyOnly || sourceBoundCompletion,
    agentTo: params.agentTo,
    agentThreadId: params.agentThreadId,
    loopbackDeliveryThreadId: surface === "loopback" ? params.currentThreadTs : undefined,
    currentChannelId: boundChannelId,
    ...(inferredRoutingChatType ? { inferredRoutingChatType } : {}),
    currentMessagingTarget: params.currentMessagingTarget,
    nativeChannelId: surface === "loopback" ? params.nativeChannelId : undefined,
    currentThreadTs: params.currentThreadTs ?? params.agentThreadId,
    replyToMode: params.replyToMode,
    onYield: params.onYield,
    requesterSenderId: senderId,
    sessionControlAuthority,
    sandboxSessionRenameOnly,
    conversationReadOrigin: params.conversationReadOrigin,
    inputProvenance: params.inputProvenance,
    recordedInputProvenance: params.recordedInputProvenance,
    allowGatewaySubagentBinding: params.allowGatewaySubagentBinding,
    skillLibraryAuthoring: params.skillLibraryAuthoring,
    allowMediaInvokeCommands: params.allowMediaInvokeCommands,
    disablePluginTools: params.disablePluginTools,
    agentDir: params.agentDir,
    authProfileStore: params.authProfileStore,
    pinnedWidgetAuthoring: surface === "loopback" ? params.pinnedWidgetAuthoring : undefined,
    progressCardVisibleInChat:
      surface === "loopback" ? params.progressCardVisibleInChat : undefined,
    ...sessionSandboxToolOptions(
      sandboxRuntime,
      params.preparedSandbox ?? (surface === "http" ? "session" : undefined),
    ),
    pluginToolSandbox:
      params.memoryImportRead && sandbox
        ? { context: sandbox, pluginId: "knowledge", toolName: "knowledge_memory_import_progress" }
        : undefined,
    sandboxRoot: sandbox?.workspaceDir,
    sandboxAgentId: sandbox?.agentId,
    sandboxContainerWorkdir: sandbox?.containerWorkdir,
    sandboxFsBridge: sandbox?.fsBridge,
    sandboxReadOnlyResourceMounts: sandbox?.readOnlyResourceMounts,
    pluginToolAllowlist: collectExplicitAllowlist(catalogPolicies),
    pluginToolDenylist: catalogDenylist,
    cronCreatorToolAllowlist,
    cronCreatorToolAllowlistCaptureRef,
    inheritedToolAllowlist,
    inheritedToolDenylist,
    inheritedToolPolicySource: requesterPolicies.inheritedToolPolicySource,
    delegatedToolPolicyUnavailable: Boolean(requesterPolicies.delegatedToolPolicy),
  };
  const openClawTools = await createOpenClawToolsAsync(openClawToolOptions, { assertCurrent });
  assertCurrent();
  const execDefaults =
    nodeExecSurface || mediatedToolNames.size > 0
      ? await resolvePreparedExecDefaultsAsync(
          prepareExecDefaults(
            {
              cfg: params.cfg,
              sessionEntry: params.execSession,
              execOverrides: params.execOverrides,
              agentId: policyAgentId,
              sessionKey: runtimePolicySessionKey,
              sandboxAvailable: sandboxed,
            },
            sandboxRuntime,
          ),
          loadExecApprovalsReadOnlyAsync,
        )
      : undefined;
  const nodeExecDefaults =
    nodeExecSurface &&
    execDefaults?.canRequestNode === true &&
    params.nodeExecAvailable?.(execDefaults.node, {
      config: params.cfg,
      agentId: policyAgentId,
    }) === true
      ? {
          ...execDefaults,
          ...projectAgentToolsExecPolicy({
            options: { config: params.cfg },
            execConfig: {
              ...execDefaults,
              mode:
                resolveExactExecModeFromPolicy(execDefaults) === null
                  ? undefined
                  : execDefaults.mode,
            },
            agentId: policyAgentId,
            model: { provider: params.modelProvider, id: params.modelId },
          }),
        }
      : undefined;
  const includeNodeExecTool = nodeExecDefaults !== undefined;
  const execConfig = includeNodeExecTool
    ? resolveExecToolConfig({ cfg: params.cfg, agentId: policyAgentId })
    : undefined;
  async function createMediatedTools(
    options: NonNullable<Parameters<typeof createOpenClawCodingToolsInternalAsync>[0]>,
  ): Promise<AnyAgentTool[]> {
    if (!params.memoryImportRead || !sandbox || isToolAllowed(sandbox.tools, "read")) {
      return await createOpenClawCodingToolsInternalAsync(options);
    }
    const otherNames = [...mediatedToolNames].filter((name) => name !== "read");
    const tools = otherNames.length
      ? (
          await createOpenClawCodingToolsInternalAsync({
            ...options,
            runtimeToolAllowlist: otherNames,
          })
        ).filter((tool) => otherNames.includes(tool.name))
      : [];
    const reader = {
      ...options,
      runtimeToolAllowlist: ["read"],
      toolConstructionPlan: {
        includeBaseCodingTools: true,
        includeShellTools: false,
        includeChannelTools: false,
        includeOpenClawTools: false,
        includePluginTools: false,
      },
    };
    const readTools = await createOpenClawCodingToolsInternalAsync({
      ...reader,
      conversationCapabilityProfile: await prepareConversationCapabilityProfile({
        ...reader,
        sandboxToolPolicy: preparedSandboxPolicy,
      }),
    });
    return [...tools, ...readTools.filter((tool) => tool.name === "read")];
  }
  const mediatedToolFamilies = new Set(Array.from(mediatedToolNames, resolveCoreToolFactoryFamily));
  const includeMediatedBaseCodingTools = mediatedToolFamilies.has("base-coding");
  const includeMediatedShellTools = mediatedToolFamilies.has("shell");
  const mediatedCodingTools =
    surface === "loopback" &&
    (!sandboxed || sandbox !== undefined) &&
    (includeMediatedBaseCodingTools || includeMediatedShellTools)
      ? await createMediatedTools({
          ...commonToolOptions(),
          sandbox,
          skillsSnapshot: sandboxed ? undefined : params.skillsSnapshot,
          skillEnv: params.skillEnv,
          sessionEventSourcePolicy: params.sessionEventSourcePolicy,
          sessionEventSteerEligible: params.sessionEventSteerEligible,
          ...(params.sessionEventSteerNarrowed ? { sessionEventSteerNarrowed: () => true } : {}),
          agentId: policyAgentId,
          sessionKey: runtimePolicySessionKey,
          runSessionKey: params.sessionKey,
          operationalRunInstance: params.admittedRunContext?.operationalRunInstance,
          cwd: params.cwd?.trim() || workspaceDir,
          messageProvider: params.messageProvider,
          messageChannel: params.messageProvider,
          currentChannelId: params.currentChannelId,
          currentMessagingTarget: params.currentMessagingTarget,
          currentThreadTs: params.currentThreadTs,
          channelContext: params.channelContext,
          groupId: params.groupId,
          groupChannel: params.groupChannel,
          groupSpace: params.groupSpace,
          spawnedBy: params.spawnedBy,
          senderId: params.channelContext?.sender?.id,
          senderName: params.senderName,
          senderUsername: params.senderUsername,
          senderE164: params.senderE164,
          conversationToolPolicy: params.conversationToolPolicy,
          inputProvenance: params.inputProvenance,
          trustedInternalHandoff: params.trustedInternalHandoff,
          trigger: params.trigger,
          approvalReviewerDeviceId: params.approvalReviewerDeviceId,
          runtimeToolAllowlist: [...mediatedToolNames],
          exec: execDefaults
            ? {
                host: execDefaults.host,
                mode:
                  resolveExactExecModeFromPolicy(execDefaults) === null
                    ? undefined
                    : execDefaults.mode,
                security: execDefaults.security,
                ask: execDefaults.ask,
                node: execDefaults.node,
                elevated: params.bashElevated,
              }
            : undefined,
          scheduledToolPolicy: params.scheduledToolPolicy,
          toolConstructionPlan: {
            includeBaseCodingTools: includeMediatedBaseCodingTools,
            includeShellTools: includeMediatedShellTools,
            includeChannelTools: false,
            includeOpenClawTools: false,
            includePluginTools: false,
          },
        })
      : [];
  assertCurrent();
  const baseTools = nodeExecSurface
    ? openClawTools.filter((tool) => tool.name.trim().toLowerCase() !== "exec")
    : openClawTools;
  const toolsWithMediatedCoding = [
    ...baseTools.filter((tool) => !mediatedToolNames.has(normalizeToolPolicyName(tool.name))),
    ...mediatedCodingTools,
  ];
  const allTools = nodeExecDefaults
    ? [
        ...toolsWithMediatedCoding,
        createLazyExecTool(
          {
            host: "node",
            mode: nodeExecDefaults.mode,
            security: nodeExecDefaults.security,
            ask: nodeExecDefaults.ask,
            trigger: params.trigger,
            node: nodeExecDefaults.node,
            pathPrepend: execConfig?.pathPrepend,
            safeBins: execConfig?.safeBins,
            strictInlineEval: execConfig?.strictInlineEval,
            commandHighlighting: execConfig?.commandHighlighting,
            safeBinTrustedDirs: execConfig?.safeBinTrustedDirs,
            safeBinProfiles: execConfig?.safeBinProfiles,
            reviewer: execConfig?.reviewer,
            config: params.cfg,
            agentId: policyAgentId,
            elevated: params.bashElevated,
            cwd: workspaceDir,
            allowBackground: false,
            scopeKey: params.sessionKey,
            sessionKey: params.sessionKey,
            sessionId: params.sessionId,
            sessionStore: params.cfg.session?.store,
            eventRouting: resolveEventSessionRoutingPolicy({
              cfg: params.cfg,
              sessionKey: params.sessionKey,
              channel: params.messageProvider,
              accountId: params.accountId,
            }),
            messageProvider: params.messageProvider,
            currentChannelId: params.currentChannelId ?? params.agentTo,
            currentMessagingTarget: params.currentMessagingTarget,
            currentThreadTs: params.currentThreadTs ?? params.agentThreadId,
            channelContext: params.channelContext,
            accountId: params.accountId,
            approvalReviewerDeviceId: params.approvalReviewerDeviceId,
            backgroundMs: execConfig?.backgroundMs,
            timeoutSec: execConfig?.timeoutSec,
            approvalRunningNoticeMs: execConfig?.approvalRunningNoticeMs,
            notifyOnExit: execConfig?.notifyOnExit,
            notifyOnExitEmptySuccess: execConfig?.notifyOnExitEmptySuccess,
          },
          {
            description:
              "Execute a shell command on a connected OpenClaw node. This tool is node-only; use the CLI native shell for Gateway-local commands when it is available. Commands run synchronously. The sole connected node that can execute commands is selected automatically; set node when several can.",
            displaySummary: "Run commands on a connected node",
            parameters: nodeExecSchema,
          },
        ),
      ]
    : toolsWithMediatedCoding;

  const coreToolNames = new Set(allTools.map((tool) => normalizeToolPolicyName(tool.name)));
  if (params.memoryImportRead) {
    coreToolNames.add("read");
  }
  const bundledTools = (params.bundledTools ?? []).filter(
    (tool) => !coreToolNames.has(normalizeToolPolicyName(tool.name)),
  );
  const toolsForMessageProvider = filterToolsByMessageProvider(
    bundledTools.length > 0 ? [...allTools, ...bundledTools] : allTools,
    params.messageProvider,
  );
  let nativeCreatorTools = (params.nativeCronCreatorToolAllowlist ?? []).map((name) => ({ name }));
  let nativeSpawnTools = (params.nativeSpawnToolAllowlist ?? []).map((name) => ({ name }));
  const declaredToolAllowlist = buildDeclaredToolAllowlistContext({
    config: params.cfg,
    workspaceDir,
    toolDenylist: catalogDenylist,
  });
  const toolLessTurn = Array.isArray(params.toolsAllow) && params.toolsAllow.length === 0;
  function filterGatewayToolPolicies(
    config: OpenClawConfig,
    onFilter?: Parameters<typeof applyToolPolicyPipeline>[0]["onFilter"],
    scope: "turn" | "session" = "turn",
  ): AnyAgentTool[] {
    const current =
      config === params.cfg ? configuredToolPolicies : resolveConfiguredToolPolicies(config);
    // Use the same admission for the initial catalog and the bound loopback.
    // Profile and inherited allowlists restrict access without opting tools back in.
    const admittedTools =
      surface === "loopback" && params.localModelLeanPreserveToolNames
        ? filterLocalModelLeanTools({
            tools: toolsForMessageProvider,
            config,
            agentId: policyAgentId,
            sessionKey: runtimePolicySessionKey,
            preserveToolNames: resolveLocalModelLeanPreserveToolNames({
              sourceReplyDeliveryMode,
              toolNames: [
                ...collectExplicitAllowlist(current.overridePolicies),
                ...params.localModelLeanPreserveToolNames,
              ],
            }),
          })
        : toolsForMessageProvider;
    return applyToolPolicyPipeline({
      tools: admittedTools,
      toolMeta: (tool: AnyAgentTool) => getPluginToolMeta(tool),
      warn: logWarn,
      steps: [
        ...buildDefaultToolPolicyPipelineSteps({
          profilePolicy: current.profilePolicyWithAlsoAllow,
          profile: current.profile,
          profileUnavailableCoreWarningAllowlist: current.profilePolicy?.allow,
          providerProfilePolicy: current.providerProfilePolicyWithAlsoAllow,
          providerProfile: current.providerProfile,
          providerProfileUnavailableCoreWarningAllowlist: current.providerProfilePolicy?.allow,
          globalPolicy: current.globalPolicy,
          globalProviderPolicy: current.globalProviderPolicy,
          agentPolicy: current.agentPolicy,
          agentProviderPolicy: current.agentProviderPolicy,
          groupPolicy,
          senderPolicy,
          agentId: policyAgentId,
        }).map((step) =>
          toolLessTurn ? Object.assign(step, { stripPluginOnlyAllowlist: false }) : step,
        ),
        { policy: sandboxPolicy, label: "sandbox tools.allow" },
        { policy: subagentPolicy, label: "subagent tools.allow" },
        {
          policy:
            scope === "session" && completionHandoff
              ? sessionInheritedToolPolicy
              : inheritedToolPolicy,
          label: "inherited tools",
        },
      ].map((step) =>
        sourceBoundCompletion
          ? Object.assign(step, { policy: withSourceBoundCompletionMessage(step.policy) })
          : step,
      ),
      declaredToolAllowlist,
      onFilter,
    });
  }
  const policyFiltered = filterGatewayToolPolicies(params.cfg, ({ policy }) => {
    nativeCreatorTools = filterToolsByPolicy(nativeCreatorTools, policy);
    nativeSpawnTools = filterToolsByPolicy(nativeSpawnTools, policy);
  });

  const gatewayDenySet = new Set(
    [
      ...defaultGatewayDeny,
      ...(stableSessionSurface ? [] : ownerOnlyGatewayDeny),
      ...(Array.isArray(gatewayToolsCfg?.deny) ? gatewayToolsCfg.deny : []),
      ...excludedToolNames,
    ].map(normalizeToolPolicyName),
  );
  const completeTools = (filtered: AnyAgentTool[]) =>
    applyGatewayToolPolicy(
      applySwarmCollectorToolContract(
        applyDelegationCapability(
          filterToolOperations(
            filtered,
            (name) => !gatewayDenySet.has(normalizeToolPolicyName(name)),
          ),
          params.delegationCapability,
        ),
        {
          swarmCollector: Boolean(swarmCollectorContext),
          structuredOutputTool: openClawTools.find((tool) => tool.name === "structured_output"),
        },
      ),
      params.cfg,
    );
  const turnTools = completeTools(policyFiltered);
  const { tools, exportedTools } = stableSessionSurface
    ? resolveTurnToolSurface({
        turnTools,
        sessionTools: completionHandoff
          ? completeTools(filterGatewayToolPolicies(params.cfg, undefined, "session"))
          : undefined,
        ownerOnlyDenied: new Set(ownerOnlyGatewayDeny),
        hostSystemTurn: isHostSystemTurn(params),
      })
    : { tools: turnTools, exportedTools: turnTools };
  const messageInheritable =
    !sourceBoundCompletion ||
    [
      mergeAlsoAllowPolicy(profilePolicy, configuredToolPolicies.profileAlsoAllow),
      mergeAlsoAllowPolicy(providerProfilePolicy, configuredToolPolicies.providerProfileAlsoAllow),
      ...overridePolicies,
      inheritedToolPolicy,
    ].every((policy) => isToolAllowedByPolicyName("message", policy));
  const inheritableTools = exportedTools.filter(
    (tool) =>
      isAgentToolExecutionAvailable(tool) &&
      (messageInheritable || tool.name !== "message") &&
      (!includeNodeExecTool || tool.name.trim().toLowerCase() !== "exec"),
  );
  if (shouldInheritEffectiveToolAllowlist) {
    replaceWithEffectiveToolAllowlist(inheritedToolAllowlist, [
      ...inheritableTools,
      ...nativeCreatorTools,
      ...nativeSpawnTools,
    ]);
  }
  const nativeCapture = {
    canonicalToolNames: params.nativeCronCreatorToolAllowlist,
    nativeExecTarget: { host: "gateway" as const },
  };
  replaceWithEffectiveCronCreatorToolAllowlist(
    cronCreatorToolAllowlist,
    inheritableTools,
    (tool) => getPluginToolMeta(tool),
    nativeCapture,
  );

  const permissionTools = applyToolAvailabilityDescriptions(tools);
  return {
    agentId: sessionAgentId,
    tools: permissionTools.filter((tool) => messageToolAvailable || tool.name !== "message"),
    ...(messageToolAvailable ? {} : { permissionTools }),
    workspaceDir,
    captureFinalToolAllowlists: cronCreatorToolAllowlistCaptureRef
      ? (callableToolNames: ReadonlySet<string>) => {
          const grantedTools = filterToolOperations(inheritableTools, (name) =>
            callableToolNames.has(name.trim()),
          );
          if (
            params.toolsAllow !== undefined &&
            (params.toolsAllowCatalogOnly !== true || shouldInheritEffectiveToolAllowlist)
          ) {
            replaceWithEffectiveToolAllowlist(inheritedToolAllowlist, [
              ...grantedTools,
              ...nativeCreatorTools,
              ...nativeSpawnTools,
            ]);
          }
          captureFinalEffectiveCronCreatorToolAllowlist(
            cronCreatorToolAllowlist,
            cronCreatorToolAllowlistCaptureRef,
            grantedTools,
            (tool) => getPluginToolMeta(tool),
            {
              ...nativeCapture,
              canonicalToolNames: nativeCreatorTools.map((tool) => tool.name),
            },
          );
        }
      : undefined,
  };
}
