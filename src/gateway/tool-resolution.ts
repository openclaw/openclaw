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
import { resolveConversationQuestionInputMode } from "../agents/conversation-capability-profile.js";
import { CORE_TOOL_DEFINITIONS, OPENCLAW_CORE_TOOL_NAMES } from "../agents/core-tool-facts.js";
import { applyDelegationCapability } from "../agents/delegation-capability.js";
import { prepareExecDefaults, resolvePreparedExecDefaultsAsync } from "../agents/exec-defaults.js";
import { applyGatewayToolPolicy } from "../agents/gateway-tool-policy.js";
import { compileGlobPatterns, matchesAnyGlobPattern } from "../agents/glob-pattern.js";
import { createLazyExecTool, resolveExecToolConfig } from "../agents/lazy-exec-tool.js";
import {
  collectConnectedNodePluginTools,
  formatNodePrefixedToolCandidate,
  NODE_PLUGIN_TOOL_NAME_RE,
  type ConnectedNodePluginToolSnapshot,
} from "../agents/openclaw-plugin-tools.collision-plan.js";
import { createOpenClawToolsAsync } from "../agents/openclaw-tools.js";
import {
  createSwarmCollectorWriteAuthority,
  resolveSwarmCollectorToolContext,
} from "../agents/openclaw-tools.swarm.js";
import { resolveSandboxRuntimeStatusAsync } from "../agents/sandbox/runtime-status.js";
import { createScheduledMessageInvocationAdmission } from "../agents/scheduled-message-invocation.js";
import { resolveScheduledToolCallerContext } from "../agents/scheduled-tool-policy.js";
import { applySwarmCollectorToolContract } from "../agents/subagents/swarm/swarm-collector-capability.js";
import { resolveCoreToolFactoryFamily } from "../agents/tool-catalog.js";
import { buildDeclaredToolAllowlistContext } from "../agents/tool-policy-declared-context.js";
import { filterToolsByPolicy } from "../agents/tool-policy-match.js";
import {
  applyToolPolicyPipeline,
  buildDefaultToolPolicyPipelineSteps,
} from "../agents/tool-policy-pipeline.js";
import {
  collectExplicitAllowlist,
  collectExplicitDenylist,
  type DeclaredToolAllowlistContext,
  expandShippedCoreToolPolicyNames,
  hasRestrictiveAllowPolicy,
  mergeAlsoAllowPolicy,
  normalizeToolPolicyName,
  readToolAllowlistIntersection,
  replaceWithEffectiveToolAllowlist,
  resolveToolProfilePolicy,
  type ToolPolicyLike,
} from "../agents/tool-policy.js";
import { AUTOMATIONS_TOOL_NAME } from "../agents/tools/automations-tool-name.js";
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
import type { MemoryAudience } from "../plugins/memory-provider-types.js";
import {
  createPluginToolConstructionCap,
  isPolicyGroupWitnessPluginId,
  type PluginToolConstructionCap,
} from "../plugins/tool-grant-allowlist.js";
import { getPluginToolMeta } from "../plugins/tool-metadata.js";
import { resolveOperatorScopedToolDenylist } from "../security/dangerous-tools.js";
import type { SkillLibraryAuthoringCapability } from "../skills/library/authoring.js";
import type { McpLoopbackRequestContext } from "./mcp-grant-store.js";
import {
  captureGatewayToolResolutionAuthority,
  resolveDefaultGatewayHttpDeny,
  resolveGatewayRequesterToolPolicies,
  resolveGatewaySenderAuthority,
} from "./tool-resolution-authority.js";

type GatewayScopedToolSurface = "http" | "loopback";

const INHERITED_ALLOWLIST_CONSUMER_TOOLS = [
  "sessions_spawn",
  "sessions_create",
  "github_publish",
] as const;

function collectExpandedPolicyEntries(list: readonly string[] | undefined, out: Set<string>): void {
  if (!list || list.length === 0) {
    return;
  }
  for (const entry of expandShippedCoreToolPolicyNames([...list]) ?? []) {
    if (entry && entry !== "group:plugins") {
      out.add(entry);
    }
  }
  for (const restriction of readToolAllowlistIntersection(list) ?? []) {
    for (const entry of expandShippedCoreToolPolicyNames([...restriction]) ?? []) {
      if (entry && entry !== "group:plugins") {
        out.add(entry);
      }
    }
  }
}

function collectPolicyGroupWitnessPluginIds(params: {
  policies: ReadonlyArray<ToolPolicyLike | undefined>;
  toolsAllow?: readonly string[];
}): string[] {
  const entries = new Set<string>();
  for (const policy of params.policies) {
    if (!policy) {
      continue;
    }
    collectExpandedPolicyEntries(policy.allow, entries);
    collectExpandedPolicyEntries(policy.deny, entries);
  }
  collectExpandedPolicyEntries(params.toolsAllow, entries);
  return [...entries];
}

function mergeConnectedNodeDeclaredToolAllowlist(params: {
  base: DeclaredToolAllowlistContext | undefined;
  toolDenylist: string[] | undefined;
  connectedNodeTools: ConnectedNodePluginToolSnapshot | undefined;
  nonPluginMaterializedToolNames: ReadonlySet<string>;
}): DeclaredToolAllowlistContext | undefined {
  const { base, toolDenylist, connectedNodeTools, nonPluginMaterializedToolNames } = params;
  const entries = connectedNodeTools?.entries ?? [];
  const nameCounts = connectedNodeTools?.nameCounts;
  if (entries.length === 0 || !nameCounts) {
    return base;
  }
  const denylist = compileGlobPatterns({
    raw: toolDenylist,
    normalize: normalizeToolPolicyName,
  });
  if (matchesAnyGlobPattern("group:plugins", denylist)) {
    return base;
  }
  const pluginIds = new Set(base?.pluginIds ?? []);
  const pluginToolNames = new Set(base?.pluginToolNames ?? []);
  // Track names that can already occupy `existingNormalized` before each paired-node
  // entry runs in uncapped resolution so suffix bounds cover local/core collisions
  // without suppressing genuine typo warnings.
  const occupiedNames = new Set<string>();
  for (const coreTool of CORE_TOOL_DEFINITIONS) {
    const normalized = normalizeToolPolicyName(coreTool.id);
    if (normalized) {
      occupiedNames.add(normalized);
    }
  }
  for (const name of base?.pluginToolNames ?? []) {
    const normalized = normalizeToolPolicyName(name);
    if (normalized) {
      occupiedNames.add(normalized);
    }
  }
  for (const name of nonPluginMaterializedToolNames) {
    if (name) {
      occupiedNames.add(name);
    }
  }
  let added = false;
  for (const entry of entries) {
    const descriptor = entry.descriptor;
    const pluginId = normalizeToolPolicyName(descriptor.pluginId);
    if (
      matchesAnyGlobPattern(pluginId, denylist) ||
      matchesAnyGlobPattern(entry.normalizedName, denylist)
    ) {
      continue;
    }
    let entryAdded = false;
    const needsPrefixedAlias =
      (nameCounts.get(entry.normalizedName) ?? 1) !== 1 || occupiedNames.has(entry.normalizedName);
    if ((nameCounts.get(entry.normalizedName) ?? 1) === 1) {
      pluginToolNames.add(entry.normalizedName);
      occupiedNames.add(entry.normalizedName);
      entryAdded = true;
    }
    if (needsPrefixedAlias) {
      for (let index = 0; index < 100; index += 1) {
        const candidate = formatNodePrefixedToolCandidate(entry.nodeId, descriptor.name, index);
        const normalized = normalizeToolPolicyName(candidate);
        if (!NODE_PLUGIN_TOOL_NAME_RE.test(candidate) || !normalized) {
          continue;
        }
        const denied = matchesAnyGlobPattern(normalized, denylist);
        if (!denied) {
          pluginToolNames.add(normalized);
          entryAdded = true;
        }
        if (!occupiedNames.has(normalized)) {
          if (!denied) {
            occupiedNames.add(normalized);
          }
          break;
        }
      }
    }
    if (entryAdded) {
      if (descriptor.pluginId.trim()) {
        pluginIds.add(descriptor.pluginId);
      }
      added = true;
    }
  }
  if (!added) {
    return base;
  }
  return {
    ...base,
    pluginIds: [...pluginIds],
    pluginToolNames: [...pluginToolNames],
  };
}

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
    /** Host-projected canonical authority for native CLI tools absent from this bridge. */
    nativeCronCreatorToolAllowlist?: readonly string[];
    disablePluginTools?: boolean;
    /** How `toolsAllow` narrows runtime construction; defaults to policy semantics. */
    toolsAllowMode?: PluginToolConstructionCap["mode"];
    gatewayRequestedTools?: string[];
    /** Add the CLI-only, node-forced exec tool before applying the shared policy pipeline. */
    includeNodeExecTool?: boolean;
    /** Current node inventory predicate; evaluated with the resolved exec binding. */
    nodeExecAvailable?: (node?: string) => boolean;
    pairedNodeComputerUse?: import("../agents/computer-use-node-capabilities.js").PreparedPairedComputerUse;
    skillLibraryAuthoring?: SkillLibraryAuthoringCapability;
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
  const gatewayRequestedTools = params.gatewayRequestedTools ?? [];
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
  function resolveConfiguredToolPolicies(config: OpenClawConfig) {
    const effective = resolveEffectiveToolPolicy({
      config,
      sessionKey: runtimePolicySessionKey,
      agentId: runtimePolicyAgentId,
      modelProvider: params.modelProvider,
      modelId: params.modelId,
    });
    const profilePolicy = resolveToolProfilePolicy(effective.profile);
    const providerProfilePolicy = resolveToolProfilePolicy(effective.providerProfile);
    return {
      ...effective,
      profilePolicy,
      providerProfilePolicy,
      profilePolicyWithAlsoAllow: mergeAlsoAllowPolicy(profilePolicy, [
        ...(effective.profileAlsoAllow ?? []),
        ...gatewayRequestedTools,
        ...runtimeAlsoAllow,
      ]),
      providerProfilePolicyWithAlsoAllow: mergeAlsoAllowPolicy(providerProfilePolicy, [
        ...(effective.providerProfileAlsoAllow ?? []),
        ...gatewayRequestedTools,
        ...runtimeAlsoAllow,
      ]),
    };
  }
  const configuredToolPolicies = resolveConfiguredToolPolicies(params.cfg);
  const {
    agentId: resolvedPolicyAgentId,
    globalPolicy,
    globalProviderPolicy,
    agentPolicy,
    agentProviderPolicy,
    profilePolicy,
    providerProfilePolicy,
    gatewayManagementActionsAllowed,
  } = configuredToolPolicies;
  const policyAgentId = resolvedPolicyAgentId ?? runtimePolicyAgentId;
  const senderId = params.channelContext?.sender?.id;
  const requesterPolicies = await resolveGatewayRequesterToolPolicies(params, {
    runtimePolicySessionKey,
    policyAgentId,
    // A capped tool set drops node exec; the CLI run's grant keeps the embedded sender policy.
    embeddedRunPolicy:
      nodeExecSurface || (surface === "loopback" && params.nodeExecAllowed === true),
    accountId: gatewayCaller.accountId,
  });
  const { groupPolicy, senderPolicy, subagentPolicy, inheritedToolPolicy } = requesterPolicies;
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
  const requestedToolPolicy =
    gatewayRequestedTools.length > 0 ? { allow: gatewayRequestedTools } : undefined;
  const requestedPolicies = [...basePolicies, requestedToolPolicy];
  const catalogPolicies = [
    ...sessionPolicies,
    completionHandoff ? undefined : inheritedToolPolicy,
    requestedToolPolicy,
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
    ...explicitDenylist,
    ...(requesterPolicies.inheritedToolPolicyForSpawn?.deny ?? []),
  ];
  // Passed by reference to sessions_spawn and populated after the final policy
  // pass so child sessions inherit the actual parent tool surface.
  const inheritedToolAllowlist: string[] = [];
  const cronCreatorToolAllowlist: CronCreatorToolAllowlistEntry[] = [];
  const cronCreatorToolAllowlistCaptureRef: CronToolsAllowCaptureRef | undefined =
    surface === "loopback" ? {} : undefined;
  const shouldInheritEffectiveToolAllowlist = requestedPolicies.some(hasRestrictiveAllowPolicy);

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
    toolBindings: params.toolBindings,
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
  const requestedConstructionMode = params.toolsAllowMode ?? "policy";
  const policyGroupWitnessPluginIds =
    params.toolsAllow !== undefined
      ? collectPolicyGroupWitnessPluginIds({
          policies: [
            configuredToolPolicies.profilePolicyWithAlsoAllow,
            configuredToolPolicies.providerProfilePolicyWithAlsoAllow,
            configuredToolPolicies.globalPolicy,
            configuredToolPolicies.globalProviderPolicy,
            configuredToolPolicies.agentPolicy,
            configuredToolPolicies.agentProviderPolicy,
            groupPolicy,
            senderPolicy,
            sandboxPolicy,
            subagentPolicy,
            inheritedToolPolicy,
          ],
          toolsAllow: requestedConstructionMode === "policy" ? params.toolsAllow : undefined,
        })
      : undefined;
  const baseRequestedConstructionCap: PluginToolConstructionCap | undefined =
    params.toolsAllow !== undefined
      ? {
          mode: requestedConstructionMode,
          allowlist: params.toolsAllow,
          policyGroupWitnessPluginIds,
        }
      : undefined;
  const initialConstructionCap = baseRequestedConstructionCap
    ? createPluginToolConstructionCap(baseRequestedConstructionCap)
    : undefined;
  // Scheduled message admission may re-run configured policy filtering on a future
  // reloaded config when `message` is allowed, so keep broad witness checks for that turn.
  const requestedConstructionCap: PluginToolConstructionCap | undefined =
    baseRequestedConstructionCap &&
    params.messageActionTurnCapability &&
    initialConstructionCap?.allowsCoreTool("message")
      ? {
          mode: baseRequestedConstructionCap.mode,
          allowlist: baseRequestedConstructionCap.allowlist,
        }
      : baseRequestedConstructionCap;
  const rawConstructionCap =
    requestedConstructionCap === baseRequestedConstructionCap
      ? initialConstructionCap
      : requestedConstructionCap
        ? createPluginToolConstructionCap(requestedConstructionCap)
        : undefined;
  const connectedNodeTools =
    rawConstructionCap?.isNarrowing && !rawConstructionCap.isEmpty && !params.disablePluginTools
      ? collectConnectedNodePluginTools()
      : undefined;
  let cachedBaseDeclaredToolAllowlist: DeclaredToolAllowlistContext | undefined;
  let hasBaseDeclaredToolAllowlist = false;
  const getBaseDeclaredToolAllowlist = (): DeclaredToolAllowlistContext | undefined => {
    if (!hasBaseDeclaredToolAllowlist) {
      hasBaseDeclaredToolAllowlist = true;
      cachedBaseDeclaredToolAllowlist = buildDeclaredToolAllowlistContext({
        config: params.cfg,
        workspaceDir,
        toolDenylist: catalogDenylist,
      });
    }
    return cachedBaseDeclaredToolAllowlist;
  };
  // Tools that capture the parent's full policy surface for spawned children
  // (or non-loopback cron jobs) must compute that inherited allowlist
  // independently of runtime construction pruning.
  const preservesUncappedInheritanceSurface = Boolean(
    rawConstructionCap?.isNarrowing &&
    ((shouldInheritEffectiveToolAllowlist &&
      INHERITED_ALLOWLIST_CONSUMER_TOOLS.some((name) => rawConstructionCap.allowsCoreTool(name))) ||
      (rawConstructionCap.allowsCoreTool(AUTOMATIONS_TOOL_NAME) &&
        (surface !== "loopback" || (params.nativeCronCreatorToolAllowlist?.length ?? 0) > 0))),
  );
  // Preserve uncapped collision parity when a bundled tool is admitted by plugin id
  // without allowing its bare name, or when its plugin id can act as a policy-group
  // witness whose shadowing by an earlier tool changes policy expansion.
  const policyModeBundledWitnessActiveNames =
    rawConstructionCap?.isNarrowing &&
    !rawConstructionCap.isEmpty &&
    requestedConstructionCap?.mode === "policy" &&
    (params.bundledTools?.length ?? 0) > 0
      ? new Set<string>(
          mergeConnectedNodeDeclaredToolAllowlist({
            base: getBaseDeclaredToolAllowlist(),
            toolDenylist: catalogDenylist,
            connectedNodeTools,
            nonPluginMaterializedToolNames: new Set([
              ...OPENCLAW_CORE_TOOL_NAMES,
              ...mediatedToolNames,
            ]),
          })?.pluginToolNames ?? [],
        )
      : undefined;
  const preservesBundledToolCollisions = Boolean(
    rawConstructionCap?.isNarrowing &&
    !rawConstructionCap.isEmpty &&
    params.bundledTools?.some((tool) => {
      const meta = getPluginToolMeta(tool);
      const allowed = meta
        ? rawConstructionCap.allowsTool(meta.pluginId, tool.name, {
            pluginIdTrusted: meta.ownerUnverified !== true,
          })
        : rawConstructionCap.allowsCoreTool(tool.name);
      if (allowed && !rawConstructionCap.allowsCoreTool(tool.name)) {
        return true;
      }
      if (!meta) {
        return false;
      }
      return (
        (rawConstructionCap.matchesPolicyGroupWitnessPluginId(meta.pluginId.trim().toLowerCase()) &&
          rawConstructionCap.allowsCoreTool(meta.pluginId)) ||
        isPolicyGroupWitnessPluginId({
          rawPluginId: meta.pluginId,
          constructionCap: rawConstructionCap,
          activeToolNames: policyModeBundledWitnessActiveNames,
        })
      );
    }),
  );
  const extraPolicyWitnessTargets =
    params.bundledTools && params.bundledTools.length > 0 && rawConstructionCap?.isNarrowing
      ? params.bundledTools
          .map((tool) => normalizeToolPolicyName(tool.name))
          .filter(
            (name) =>
              Boolean(name) &&
              (rawConstructionCap.allowsCoreTool(name) ||
                rawConstructionCap.isCoreCompanionTool(name)),
          )
      : undefined;
  const runtimeToolConstructionCap =
    !rawConstructionCap?.isNarrowing ||
    preservesUncappedInheritanceSurface ||
    preservesBundledToolCollisions
      ? undefined
      : requestedConstructionCap &&
          extraPolicyWitnessTargets &&
          extraPolicyWitnessTargets.length > 0
        ? { ...requestedConstructionCap, extraPolicyWitnessTargets }
        : requestedConstructionCap;
  const constructionCap = runtimeToolConstructionCap
    ? runtimeToolConstructionCap === requestedConstructionCap
      ? rawConstructionCap
      : createPluginToolConstructionCap(runtimeToolConstructionCap)
    : undefined;
  const includeCoreOpenClawTools =
    !constructionCap ||
    OPENCLAW_CORE_TOOL_NAMES.some(
      (name) => constructionCap.allowsCoreTool(name) || constructionCap.isCoreCompanionTool(name),
    );
  const includePluginTools = !params.disablePluginTools && !constructionCap?.isEmpty;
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
    messageToolTurnCapability:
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
    currentChannelId: params.currentChannelId ?? params.agentTo,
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
    disableCoreTools: !includeCoreOpenClawTools,
    disablePluginTools: !includePluginTools,
    agentDir: params.agentDir,
    authProfileStore: params.authProfileStore,
    pinnedWidgetAuthoring: surface === "loopback" ? params.pinnedWidgetAuthoring : undefined,
    sandboxed,
    pluginToolAllowlist: collectExplicitAllowlist(catalogPolicies),
    pluginToolDenylist: catalogDenylist,
    pluginToolConstructionCap: runtimeToolConstructionCap,
    cronCreatorToolAllowlist,
    cronCreatorToolAllowlistCaptureRef,
    inheritedToolAllowlist,
    inheritedToolDenylist,
    inheritedToolPolicySource: requesterPolicies.inheritedToolPolicySource,
    delegatedToolPolicyUnavailable: Boolean(requesterPolicies.delegatedToolPolicy),
  };
  const openClawTools =
    includeCoreOpenClawTools || includePluginTools
      ? await createOpenClawToolsAsync(openClawToolOptions, { assertCurrent, connectedNodeTools })
      : [];
  assertCurrent();
  const canBuildNodeExecTool =
    nodeExecSurface &&
    params.nodeExecAvailable !== undefined &&
    (!constructionCap ||
      constructionCap.allowsCoreTool("exec") ||
      constructionCap.isCoreCompanionTool("exec"));
  const execDefaults =
    canBuildNodeExecTool || mediatedToolNames.size > 0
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
    canBuildNodeExecTool &&
    execDefaults?.canRequestNode === true &&
    params.nodeExecAvailable?.(execDefaults.node) === true
      ? execDefaults
      : undefined;
  const includeNodeExecTool = nodeExecDefaults !== undefined;
  const execConfig = includeNodeExecTool
    ? resolveExecToolConfig({ cfg: params.cfg, agentId: policyAgentId })
    : undefined;
  const mediatedToolFamilies = new Set(Array.from(mediatedToolNames, resolveCoreToolFactoryFamily));
  const includeMediatedBaseCodingTools = mediatedToolFamilies.has("base-coding");
  const includeMediatedShellTools = mediatedToolFamilies.has("shell");
  const mediatedCodingTools =
    surface === "loopback" && (includeMediatedBaseCodingTools || includeMediatedShellTools)
      ? await createOpenClawCodingToolsInternalAsync({
          ...commonToolOptions(),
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
  const bundledTools = (params.bundledTools ?? []).filter(
    (tool) => !coreToolNames.has(normalizeToolPolicyName(tool.name)),
  );
  const toolsForMessageProvider = filterToolsByMessageProvider(
    bundledTools.length > 0 ? [...allTools, ...bundledTools] : allTools,
    params.messageProvider,
  );
  let nativeCreatorTools = (params.nativeCronCreatorToolAllowlist ?? []).map((name) => ({ name }));
  const baseDeclaredToolAllowlist = getBaseDeclaredToolAllowlist();
  const toolLessTurn = Array.isArray(params.toolsAllow) && params.toolsAllow.length === 0;
  const narrowedByConstructionCap = Boolean(constructionCap?.isNarrowing) && !toolLessTurn;
  const nonPluginMaterializedToolNames = new Set(
    allTools
      .filter((tool) => !getPluginToolMeta(tool))
      .map((tool) => normalizeToolPolicyName(tool.name))
      .filter(Boolean),
  );
  const declaredToolAllowlist = narrowedByConstructionCap
    ? mergeConnectedNodeDeclaredToolAllowlist({
        base: baseDeclaredToolAllowlist,
        toolDenylist: catalogDenylist,
        connectedNodeTools,
        nonPluginMaterializedToolNames,
      })
    : baseDeclaredToolAllowlist;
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
          toolLessTurn
            ? Object.assign(step, { stripPluginOnlyAllowlist: false })
            : narrowedByConstructionCap
              ? Object.assign(step, { suppressUnavailableCoreToolWarning: true })
              : step,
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
          filtered.filter((tool) => !gatewayDenySet.has(normalizeToolPolicyName(tool.name))),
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
    replaceWithEffectiveToolAllowlist(inheritedToolAllowlist, inheritableTools);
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
    captureFinalCronCreatorTools: cronCreatorToolAllowlistCaptureRef
      ? (callableToolNames: ReadonlySet<string>) =>
          captureFinalEffectiveCronCreatorToolAllowlist(
            cronCreatorToolAllowlist,
            cronCreatorToolAllowlistCaptureRef,
            inheritableTools.filter((tool) => callableToolNames.has(tool.name.trim())),
            (tool) => getPluginToolMeta(tool),
            {
              ...nativeCapture,
              canonicalToolNames: nativeCreatorTools.map((tool) => tool.name),
            },
          )
      : undefined,
  };
}
