// Gateway-scoped tool resolution for HTTP and loopback tool surfaces.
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
import {
  prepareConversationCapabilityProfile,
  resolveConversationQuestionInputMode,
  resolveManifestToolProfileNames,
} from "../agents/conversation-capability-profile.js";
import { applyDelegationCapability } from "../agents/delegation-capability.js";
import { prepareExecDefaults, resolvePreparedExecDefaultsAsync } from "../agents/exec-defaults.js";
import { applyGatewayToolPolicy } from "../agents/gateway-tool-policy.js";
import { bindMemoryImportWorkspace } from "../agents/knowledge-memory-scribe.js";
import { createLazyExecTool, resolveExecToolConfig } from "../agents/lazy-exec-tool.js";
import { createOpenClawToolsAsync } from "../agents/openclaw-tools.js";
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
import {
  applyToolPolicyPipeline,
  buildDefaultToolPolicyPipelineSteps,
} from "../agents/tool-policy-pipeline.js";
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
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveEventSessionRoutingPolicy } from "../infra/event-session-routing.js";
import { loadExecApprovalsReadOnlyAsync } from "../infra/exec-approvals-store.js";
import { resolveExactExecModeFromPolicy } from "../infra/exec-approvals.js";
import { logWarn } from "../logger.js";
import { loadManifestContractSnapshot } from "../plugins/manifest-contract-eligibility.js";
import type { MemoryAudience } from "../plugins/memory-provider-types.js";
import { getPluginToolMeta } from "../plugins/tool-metadata.js";
import { resolveOperatorScopedToolDenylist } from "../security/dangerous-tools.js";
import type { SkillLibraryAuthoringCapability } from "../skills/library/authoring.js";
import type { SkillSnapshot } from "../skills/types.js";
import type { McpLoopbackRequestContext } from "./mcp-grant-store.js";
import {
  captureGatewayToolResolutionAuthority,
  resolveDefaultGatewayHttpDeny,
  resolveGatewayRequesterToolPolicies,
  resolveGatewaySenderAuthority,
} from "./tool-resolution-authority.js";
import {
  filterPersonalReminderOwnerDeny,
  resolvePersonalReminderSubagentPolicy,
} from "./tool-resolution.personal-reminder.js";

type GatewayScopedToolSurface = "http" | "loopback";

/** Resolve the tools visible to a gateway caller after agent, channel, and surface policy. */
export async function resolveGatewayScopedTools(
  params: Omit<
    McpLoopbackRequestContext,
    | "senderIsOwner"
    | "currentMessageId"
    | "nativeCronCreatorToolAllowlist"
    | "cronCreatorCallerOrigin"
  > & {
    cfg: OpenClawConfig;
    /** Workspace from the invocation owner's exact session read. */
    preparedSessionWorkspaceDir?: string;
    messageActionTurnCapability?: string;
    /** Host-minted audience from a run-bound loopback grant; ignored on other surfaces. */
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
    conversationReadOrigin?: ConversationReadInvocationOrigin;
    allowGatewaySubagentBinding?: boolean;
    allowMediaInvokeCommands?: boolean;
    surface?: GatewayScopedToolSurface;
    /**
     * Liveness of the client grant this request authenticated with, supplied by
     * the loopback server. Run-contract tools re-check it before they write.
     */
    isGrantCurrent?: () => boolean;
    /** Authenticated standalone invocation lifetime supplied by its HTTP/RPC owner. */
    assertInvocationCurrent?: () => void;
    /** SQL-safe input policy, separate from invocation authority that may read state. */
    assertInputCommitAllowed?: () => void;
    excludeToolNames?: Iterable<string>;
    /** Server-minted coding tools that must be mediated through the loopback surface. */
    mediatedToolNames?: Iterable<string>;
    preparedSandbox?: SandboxContext;
    memoryImportRead?: boolean;
    /** Host-projected canonical authority for native CLI tools absent from this bridge. */
    nativeCronCreatorToolAllowlist?: readonly string[];
    disablePluginTools?: boolean;
    /** Add the CLI-only, node-forced exec tool before applying the shared policy pipeline. */
    includeNodeExecTool?: boolean;
    /** Current node inventory predicate; evaluated with the resolved exec binding. */
    nodeExecAvailable?: (node?: string) => boolean;
    pairedNodeComputerUse?: import("../agents/computer-use-node-capabilities.js").PreparedPairedComputerUse;
    skillLibraryAuthoring?: SkillLibraryAuthoringCapability;
    skillsSnapshot?: SkillSnapshot;
    /**
     * Configured MCP tools owned by the caller: a run for an exclusive CLI grant,
     * or one standalone invocation. They enter the same policy pipeline as
     * Gateway tools; core names always win collisions.
     */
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
    // A capped tool set drops node exec; the CLI run's grant keeps the embedded sender policy.
    embeddedRunPolicy:
      nodeExecSurface || (surface === "loopback" && params.nodeExecAllowed === true),
    accountId: gatewayCaller.accountId,
  });
  const { groupPolicy, senderPolicy, inheritedToolPolicy } = requesterPolicies;
  const personalChild =
    surface === "loopback" &&
    params.personalReminder &&
    params.admittedRunContext &&
    params.isGrantCurrent;
  const subagentPolicy = resolvePersonalReminderSubagentPolicy(
    requesterPolicies.subagentPolicy,
    params.cfg.tools?.subagents?.tools?.deny ?? [],
    Boolean(personalChild),
  );
  const completionHandoff =
    stableSessionSurface && requesterPolicies.requesterPolicySource === "completion-handoff";
  // The Gateway runs these tools, so it enforces the session's permission mode for every caller,
  // on every runtime; a runtime's own sandbox only covers that runtime's own tools.
  const sessionPermissionPolicy = params.sessionPermissionPolicy;
  const sandboxRuntime = await resolveSandboxRuntimeStatusAsync({
    cfg: params.cfg,
    sessionKey: params.sessionKey,
    agentId: sessionAgentId,
    classificationSessionKey: runtimePolicySessionKey,
    classificationAgentId: policyAgentId,
  });
  const sandboxed = sandboxRuntime.sandboxed;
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
    ...filterPersonalReminderOwnerDeny(
      scheduledTools.ownerOnlyDeny(senderIsOwner, sessionPortalTarget !== undefined),
      Boolean(personalChild),
    ),
    ...resolveOperatorScopedToolDenylist(senderIsOwner, sessionControlAuthority),
    // Attach grants also use loopback; session binding is not run authority.
    ...(senderIsOwner !== true &&
    !assignmentAdmitted &&
    !(surface === "loopback" && hasSessionControlAuthority(sessionControlAuthority))
      ? ["sessions"]
      : []),
  ];
  // HTTP callers start with additional surface denies because they cross auth only.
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
    globalPolicy,
    globalProviderPolicy,
    agentPolicy,
    agentProviderPolicy,
    profilePolicy,
    providerProfilePolicy,
    gatewayManagementActionsAllowed,
  } = configuredToolPolicies;
  const sessionPolicies = [
    profilePolicy,
    providerProfilePolicy,
    globalPolicy,
    globalProviderPolicy,
    agentPolicy,
    agentProviderPolicy,
    groupPolicy,
    senderPolicy,
    sandboxPolicy,
    subagentPolicy,
  ];
  const basePolicies = [...sessionPolicies, inheritedToolPolicy];
  const catalogPolicies = [...sessionPolicies, completionHandoff ? undefined : inheritedToolPolicy];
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
    ...explicitDenylist,
    ...(requesterPolicies.inheritedToolPolicyForSpawn?.deny ?? []),
  ];
  // Passed by reference to sessions_spawn and populated after the final policy
  // pass so child sessions inherit the actual parent tool surface.
  const inheritedToolAllowlist: string[] = [];
  const cronCreatorToolAllowlist: CronCreatorToolAllowlistEntry[] = [];
  const cronCreatorToolAllowlistCaptureRef: CronToolsAllowCaptureRef | undefined =
    surface === "loopback" ? {} : undefined;
  const shouldInheritEffectiveToolAllowlist = basePolicies.some(hasRestrictiveAllowPolicy);

  // CLI backends reach OpenClaw tools through this resolver instead of the
  // embedded runner, and the loopback grant carries no collector fields, so the
  // subagent registry supplies the collector run contract for this child.
  //
  // Authority is the admitted collector run, not the transport. `params.runId`
  // reaches this resolver only from `McpLoopbackRequestContext.runId`, which
  // `resolveMcpRequestContext` copies out of a Gateway-minted, run-bound CLI
  // client grant; the session-scoped `openclaw attach` branch and the
  // header-derived branch never set it, and the `http` caller never passes one.
  // Requiring that id to match the registry's collector record therefore admits
  // the collector child's own run and nobody else, including an attach client
  // bound to that same collector session.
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
    requireExplicitMessageTarget: params.requireExplicitMessageTarget,
    toolBindings: bindMemoryImportWorkspace(params.toolBindings, sandbox),
    senderIsOwner,
    gitContributorProfileId: params.gitContributorProfileId,
    config: params.cfg,
    sessionConfigSource: "runtime" as const,
    modelProvider: params.modelProvider,
    modelId: params.modelId,
    webSearchModelSelection: params.webSearchModelSelection,
    modelHasVision: params.modelHasVision,
    requesterModel: params.requesterModel,
    pairedNodeComputerUse: params.pairedNodeComputerUse,
    clientCaps: params.clientCaps,
    gatewayUiCommandTarget: params.gatewayUiCommandTarget,
    workspaceDir,
    sessionPermissionPolicy,
    // Transport dispatchers own hooks for both tool factories.
    wrapBeforeToolCallHook: false,
    agentAccountId: params.accountId,
  });
  const delegatedExecPolicy = projectAgentToolsExecPolicy({
    options: { config: params.cfg, exec: params.execOverrides, sessionPermissionPolicy },
    execConfig: resolveExecToolConfig({ cfg: params.cfg, agentId: policyAgentId }),
    agentId: policyAgentId,
    model: { provider: params.modelProvider, id: params.modelId },
  });
  let messageToolAvailable = true;
  const openClawToolOptions: Parameters<typeof createOpenClawToolsAsync>[0] = {
    ...commonToolOptions(),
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
    // Exported MCP tools do not certify the client's effective execution policy.
    // Explicit OpenClaw Full Access and standing delegation grants remain independent.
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
    sourceReplyOnly: params.sourceReplyOnly,
    agentTo: params.agentTo,
    agentThreadId: params.agentThreadId,
    loopbackDeliveryThreadId: surface === "loopback" ? params.currentThreadTs : undefined,
    currentChannelId: params.currentChannelId ?? params.agentTo,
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
    sandboxed,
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
    personalReminder:
      surface === "loopback" && params.admittedRunContext && params.isGrantCurrent
        ? params.personalReminder
        : undefined,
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
    params.nodeExecAvailable?.(execDefaults.node) === true
      ? {
          ...execDefaults,
          // Prepared defaults already include session overrides and host floors.
          // Bind the turn model last without replaying those policy layers.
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
          sessionEventSourcePolicy: params.sessionEventSourcePolicy,
          agentId: policyAgentId,
          sessionKey: runtimePolicySessionKey,
          runSessionKey: params.sessionKey,
          operationalRunInstance: params.admittedRunContext?.operationalRunInstance,
          cwd: params.cwd?.trim() || workspaceDir,
          messageProvider: params.messageProvider,
          messageChannel: params.messageProvider,
          currentChannelId: params.currentChannelId,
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
                // A display mode must not replace an unrepresentable exact policy.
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
  // CLI backends already own their local shell. This extra surface is deliberately
  // fixed to node so it cannot become a second path to Gateway-local execution.
  const baseTools = nodeExecSurface
    ? openClawTools.filter((tool) => tool.name.trim().toLowerCase() !== "exec")
    : openClawTools;
  const toolsWithMediatedCoding = [
    // Once a name is server-minted as mediated, only the canonical coding
    // factory may supply it. A policy-filtered tool must not fall back to a
    // coincidentally named Gateway/plugin implementation.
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
  // A turn that grants no tools cannot make any configured allowlist entry available, so
  // skip the unknown-entry analysis instead of warning (or caching a warning) for it.
  const toolLessTurn = Array.isArray(params.toolsAllow) && params.toolsAllow.length === 0;
  function filterGatewayToolPolicies(
    config: OpenClawConfig,
    onFilter?: Parameters<typeof applyToolPolicyPipeline>[0]["onFilter"],
    scope: "turn" | "session" = "turn",
  ): AnyAgentTool[] {
    const current =
      config === params.cfg ? configuredToolPolicies : resolveConfiguredToolPolicies(config);
    return applyToolPolicyPipeline({
      tools: toolsForMessageProvider,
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
          policy: scope === "session" && completionHandoff ? undefined : inheritedToolPolicy,
          label: "inherited tools",
        },
      ],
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
  // Run-bound CLI catalogs share the session surface; authority only changes executors.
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
  // The loopback exec tool is node-only. Do not let a raw `exec` capability get
  // reinterpreted as generic Gateway/sandbox exec by spawned sessions or cron jobs.
  const inheritableTools = exportedTools.filter(
    (tool) =>
      isAgentToolExecutionAvailable(tool) &&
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
    // The loopback grant carries native authority only for Gateway-placed CLI runs.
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
    // Only route omission needs a separate candidate surface for MCP grant/schema capture.
    ...(messageToolAvailable ? {} : { permissionTools }),
    workspaceDir,
    // Only the MCP owner knows which tools survived its grant and schema gates.
    captureFinalToolAllowlists: cronCreatorToolAllowlistCaptureRef
      ? (callableToolNames: ReadonlySet<string>) => {
          const grantedTools = filterToolOperations(inheritableTools, (name) =>
            callableToolNames.has(name.trim()),
          );
          // A finite MCP grant caps children even when the parent has no configured allowlist.
          if (params.toolsAllow !== undefined) {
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
