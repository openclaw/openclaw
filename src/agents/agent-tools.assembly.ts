/**
 * Builds one turn's tool list and records restrictions for work it can create.
 *
 * 1. Resolve the turn's identity, workspace and policy. For a child, this policy
 *    already includes restrictions inherited from its parent.
 * 2. Assemble coding, Gateway, channel and plugin tools, then apply policy.
 *    Apply deployment policy after ordinary grants so plugins cannot bypass it.
 * 3. Record tool limits for future children and scheduled runs. These records
 *    do not add callable tools to the current turn.
 * 4. Finalize schemas and execution hooks, and bind the Gateway caller identity.
 *
 * Tool factories and policy modules implement each rule; this module orders
 * their application. Sync and async callers share the same assembly.
 */
import { messageToolOwnsVisibleReply } from "../auto-reply/source-reply-delivery-mode.js";
import { createRuntimeConfigReader } from "../config/runtime-snapshot.js";
import { readScheduledToolTargets } from "../cron/execution-context-registry.js";
import { resolveEventSessionRoutingPolicy } from "../infra/event-session-routing.js";
import { mergeGatewayAgentCliPath } from "../infra/openclaw-cli-shim.js";
import { appendRuntimePluginToolGrant } from "../plugins/tool-grant-allowlist.js";
import { getPluginToolMeta } from "../plugins/tool-metadata.js";
import { readSessionForkSource } from "../sessions/input-provenance.js";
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
import { applyEmbeddedAttemptToolsAllow } from "./embedded-agent-runner/run/attempt-tool-construction-plan.js";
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
import { createMemoryWriteProvenanceObserver } from "./memory-write-provenance.js";
import { gateToolsByClientCaps } from "./openclaw-tools.client-caps.js";
import { filterParticipationTools } from "./participation-ceiling.js";
import { prepareCoreToolPolicy } from "./prepared-tool-surface.js";
import { resolveSandboxFileIdentity } from "./sandbox/file-mutation-identity.js";
import { createEmbeddedMessageInvocationPolicy } from "./scheduled-message-invocation.js";
import { resolveScheduledToolCallerContext } from "./scheduled-tool-policy.js";
import { resolveSessionPlacementComputer } from "./session-placement-computer.js";
import { subagentAttachmentRootForRun } from "./subagents/subagent-attachment-paths.js";
import { applySwarmCollectorToolContract } from "./subagents/swarm/swarm-collector-capability.js";
import { toolPolicyNames } from "./tool-operation-identity.js";
import { buildDeclaredToolAllowlistContext } from "./tool-policy-declared-context.js";
import type { ToolPolicyFilterEvent } from "./tool-policy-pipeline.js";
import {
  DEFAULT_PLUGIN_TOOLS_ALLOWLIST_ENTRY,
  expandToolGroups,
  normalizeToolPolicyName,
} from "./tool-policy.js";
import { boundPreparedToolSearchConfig, listsFixedToolSet } from "./tool-search-config.js";
import { TOOL_SEARCH_CONTROL_TOOL_NAMES } from "./tool-search-protocol.js";
import { createToolSearchTools, resolveToolSearchConfig } from "./tool-search.js";
import { AUTOMATIONS_TOOL_NAME } from "./tools/automations-tool-name.js";
import { replaceWithEffectiveCronCreatorToolAllowlist } from "./tools/cron-tool-creator-cap.js";
import { prepareSessionPortalToolAccess } from "./tools/session-portal-target.js";

// Yield preparation requests so sync and async entry points keep the same policy ordering.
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
  // Prefer the already-resolved sandbox context policy. Recomputing from
  // sessionKey/config can lose the real sandbox agent when callers pass a
  // legacy alias like `main` instead of an agent session key.
  const capabilityProfile =
    options?.conversationCapabilityProfile ??
    resolveConversationCapabilityProfile({
      ...options,
      agentId: options?.policyAgentId ?? options?.agentId,
      sandboxToolPolicy: sandbox?.tools,
      pluginMetadataSnapshot: options?.preparedModelRuntime?.metadataSnapshot,
    });
  const { agentId, runtimePluginToolGrant } = capabilityProfile.policy;
  // Global denial cannot be widened by tool grants. Keep collector construction:
  // its structured output and host-owned tools are restored after ordinary policy.
  const skipOrdinaryToolConstruction =
    capabilityProfile.policy.globalPolicy?.deny?.some((name) => name.trim() === "*") === true &&
    !(options?.swarmCollector && options.swarmOutputSchema);
  // Tool restrictions can belong to another agent. Never use that owner for
  // credentials, requester identity, or execution hooks.
  const executionAgentId =
    options?.agentId ??
    (options?.runSessionKey
      ? resolveSessionAgentId({ config: options.config, sessionKey: options.runSessionKey })
      : agentId);
  const executionSessionKey = options?.runSessionKey ?? options?.sessionKey;
  const attachmentReadRoot = subagentAttachmentRootForRun(executionAgentId, executionSessionKey);

  const toolSearchConfig = options?.toolSearchConfig
    ? boundPreparedToolSearchConfig(options.toolSearchConfig)
    : resolveToolSearchConfig(options?.config);
  const toolSearchControlsEnabled =
    options?.includeToolSearchControls === true && toolSearchConfig.enabled;
  const toolSearchControlAllowlist = toolSearchControlsEnabled
    ? [...TOOL_SEARCH_CONTROL_TOOL_NAMES]
    : [];
  // One listing per session: `message` is always offered; a scheduled allowlist gates calls.
  // A memory flush builds its own narrow set; its request reuses the session pin instead.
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
  // The verified requester profile owns completion authority; its delivery grant
  // stays source-bound even when parent tools remain available to the turn.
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
  // Borrowed tool restrictions do not transfer ownership of the policy session's processes.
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
  const memoryWriteProvenance = createMemoryWriteProvenanceObserver({
    mutationRoot: sandboxRoot ?? workspaceRoot,
    workspaceDir: sandboxRoot ?? workspaceRoot,
    resolvePath: sandboxFsBridge
      ? (filePath) =>
          resolveSandboxFileIdentity({
            bridge: sandboxFsBridge,
            filePath,
            cwd: sandboxRoot,
            signal: options?.abortSignal,
          })
      : undefined,
    resolveOriginClass: () =>
      options?.senderIsOwner === false || options?.isTurnTainted?.() === true
        ? "untrusted"
        : "agent",
    sessionId: options?.sessionId,
    sessionKey: options?.runSessionKey ?? options?.sessionKey,
  });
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
            spillOwner: options?.spillOwner,
            prepareHostFileMutation: options?.prepareHostFileMutation,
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
            memoryWriteProvenance,
            execDefaults: {
              ...options?.exec,
              ...effectiveExecPolicy,
              spillOwner: options?.spillOwner,
              config: options?.exec?.config ?? options?.config,
              preparedRunEnvironment: options?.exec?.preparedRunEnvironment,
              reviewer: options?.exec?.reviewer ?? execConfig.reviewer,
              participation: participationCeiling !== undefined,
              reviewTranscript: options?.exec?.reviewTranscript,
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
              // A hidden fork has nobody to ask; a command that needs approval is denied.
              nonInteractiveApproval:
                options?.swarmCollector ||
                readSessionForkSource(options?.inputProvenance) !== undefined,
              backgroundMs: options?.exec?.backgroundMs ?? execConfig.backgroundMs,
              timeoutSec: options?.exec?.timeoutSec ?? execConfig.timeoutSec,
              approvalRunningNoticeMs:
                options?.exec?.approvalRunningNoticeMs ?? execConfig.approvalRunningNoticeMs,
              // Participation cannot create an uncapped turn; a one-shot CLI has no next turn.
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
  // An ingress turn without a self scope gets no automations tool.
  const ownerOnlyCoreToolDenylist = automationsScope.denied
    ? [...sessionToolAccess.ownerOnlyCoreToolDenylist, AUTOMATIONS_TOOL_NAME]
    : sessionToolAccess.ownerOnlyCoreToolDenylist;
  // A fixed listing also builds the default plugin tools a narrowing allowlist would skip.
  const pluginToolAllowlist = appendRuntimePluginToolGrant(
    fixedListing
      ? [DEFAULT_PLUGIN_TOOLS_ALLOWLIST_ENTRY, ...capabilityProfile.policy.explicitToolAllowlist]
      : capabilityProfile.policy.explicitToolAllowlist,
    runtimePluginToolGrant,
  );
  // Owner-only tools stay listed; descendants and captured allowlists cannot inherit them.
  const pluginToolDenylist = fixedListing
    ? capabilityProfile.policy.sessionToolDenylist
    : capabilityProfile.policy.explicitToolDenylist;
  // Children inherit the turn's full denylist, including sender, group and run policy.
  const requesterToolDenylist = capabilityProfile.policy.explicitToolDenylist.concat(
    capabilityProfile.policy.inheritedToolPolicy?.deny ?? [],
    ownerOnlyCoreToolDenylist,
  );
  const inheritedToolDenylist = requesterToolDenylist.concat(
    capabilityProfile.policy.inheritedToolPolicyForSpawn?.deny ?? [],
  );
  const delegatedToolDenyFloor = prepareDelegatedToolDenyFloor(
    capabilityProfile,
    ownerOnlyCoreToolDenylist,
  );
  // Populate the spawn-captured array after final filtering.
  const inheritedToolAllowlist = options?.inheritedToolAllowlistRef ?? [];
  const cronCreatorToolAllowlist = options?.cronCreatorToolAllowlistRef ?? [];
  const gatewayCaller = resolveScheduledToolCallerContext({
    scheduledToolPolicy: options?.scheduledToolPolicy,
    accountId: options?.agentAccountId,
    channel: resolveGatewayMessageChannel(options?.messageChannel ?? options?.messageProvider),
  });
  let messageToolAvailable = true;
  const pluginToolOptions = {
    ...options,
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
    // Only the grant's owner reaches tool construction; the grant itself stays in the allowlist.
    ...(runtimePluginToolGrant
      ? { runtimePluginToolOwnerId: runtimePluginToolGrant.pluginId }
      : {}),
    disableMessageTool:
      options?.swarmCollector || (options?.disableMessageTool === true && !fixedListing),
    requesterAgentIdOverride: executionAgentId,
  };
  // Neither flush arm may regain execution tools outside its persistence projection.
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
                    ? (sandbox.workspaceCwd ?? ".")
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
            // The planning receipt belongs to a user conversation, not to scheduler or SDK calls.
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
            // Sandboxes execute against copied roots, but accepted suggestions create host
            // worktrees. Unsandboxed task-repo sessions must stay on their runtime cwd.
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
          memoryWriteProvenance,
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
  // A child's inherited restrictions are already in capabilityProfile, so it
  // goes through the same policy pipeline as a top-level turn.
  // Host-bound ring-zero tools carry their own authority checks. Agent policy
  // must not deadlock setup, but the tools still receive schema/hook wrappers.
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
      (tool) => tool.name !== "message" || options?.disableMessageTool !== true,
    ),
    // Participation narrows the provider schema as well as executable authority.
    sessionTools:
      !participationCeiling && (handoff || fixedListing)
        ? completeTurnTools(
            messageInvocationPolicy.filter(
              capabilityProfile,
              undefined,
              handoff ? "session" : "turn",
              fixedListing,
            ),
          )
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

  // Any turn can create children, including a turn that is itself a child.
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

  // Scheduled runs separately retain the creator's callable tools and plugin metadata.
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
    // Route omission is presentation, not a durable child or scheduled deny.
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
  return finalizedTools.map(
    createCodingToolsGatewayCaller({
      options,
      agentId: executionAgentId,
      sessionKey: executionSessionKey,
      accountId: gatewayCaller.accountId,
      capabilityProfile,
      tools: finalizedTools,
      sessionEventSourcePolicy: options?.sessionEventSourcePolicy ?? {
        // A native harness can narrow its catalog after assembly. Apply the same turn
        // limit to the event snapshot, including search supplied by the provider.
        toolsAllow: applyEmbeddedAttemptToolsAllow(
          [
            ...finalizedTools.filter(turnAuthorized),
            ...(!finalizedTools.some((tool) => tool.name === "web_search") &&
            isConversationToolAllowed(capabilityProfile, "web_search")
              ? [{ name: "web_search" }]
              : []),
          ],
          options?.toolPolicyScope === "turn" ? options.runtimeToolAllowlist : undefined,
          { toolMeta: getPluginToolMeta },
        ).flatMap(toolPolicyNames),
      },
    }),
  );
}
