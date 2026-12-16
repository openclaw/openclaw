import {
  getAgentToolExecutionContext,
  resolveAgentAssistantTurnId,
} from "../../../../packages/agent-core/src/tool-execution-context.js";
import type { SessionPermissionMode } from "../../../../packages/gateway-protocol/src/schema/sessions-row.js";
import { messageToolOwnsVisibleReply } from "../../../auto-reply/source-reply-delivery-mode.js";
import { captureRuntimeConfig } from "../../../config/runtime-source-projection.js";
import { getAgentRunContext } from "../../../infra/agent-run-registry.js";
import type { DiagnosticTraceContext } from "../../../infra/diagnostic-trace-context.js";
import { isEmbeddedMode } from "../../../infra/embedded-mode.js";
import { materializeErrorStack } from "../../../infra/error-graph-internal.js";
import {
  isCodeModeDiagnosticEnabled,
  logCodeModeDiagnostic,
} from "../../../logging/code-mode-diagnostic.js";
import { resolveStagedInputMediaPaths } from "../../../media/staged-inputs.js";
import { extractModelCompat } from "../../../plugins/provider-model-compat.js";
import { getPluginToolMeta } from "../../../plugins/tool-metadata.js";
import { isSubagentSessionKey } from "../../../routing/session-key.js";
import { getReplyOperationSessionReader } from "../../../sessions/session-controller.session-reader.js";
import {
  readAdmittedRunOperatorAuthority,
  resolveAdmittedRunActiveAssertion,
} from "../../admitted-run-context.js";
import { createOpenClawCodingToolsInternalAsync } from "../../agent-tools.async.js";
import { assertMemoryFlushPersistenceToolAvailable } from "../../agent-tools.memory-flush.js";
import { getChannelAgentToolMeta } from "../../channel-tool-metadata.js";
import { createCodeModePermissionChangeReason } from "../../code-mode-permission-change.js";
import type { CodeModeSkill } from "../../code-mode-skills.js";
import { loadPairedComputerUseAvailabilityForSurface } from "../../computer-use-node-capabilities.js";
import { prepareConversationCapabilityProfile } from "../../conversation-capability-profile.js";
import { projectConversationToolNames } from "../../conversation-tool-policy-pipeline.js";
import { TOOL_CALL_RAW_TOOL_NAME } from "../../core-tool-facts.js";
import { classifyGoalWaitInvocation } from "../../goal-wait-invocation.js";
import { gateBoundTool } from "../../harness/host-bound-tool.js";
import { isWorkspaceTool } from "../../harness/host-capability-workspace.js";
import { createAgentHarnessToolSurfaceRuntimeCore } from "../../harness/tool-surface-bridge.js";
import { createConversationScribeToolBindings } from "../../knowledge-conversation-scribe.js";
import {
  isLocalModelLeanEnabled,
  resolveLocalModelLeanPreserveToolNames,
} from "../../local-model-lean.js";
import { supportsModelTools } from "../../model-tool-support.js";
import { resolveNativeWebSearchRoute } from "../../native-web-search.js";
import { participationAllowsTool } from "../../participation-ceiling.js";
import { getPreparedModelRuntimePolicyConfigReader } from "../../prepared-model-runtime-auth.js";
import { recordAgentCleanupFailure, runOwnedAgentCleanup } from "../../run-cleanup-timeout.js";
import { prepareRunSessionPermissionPolicy } from "../../session-permission-policy.js";
import { resolveSessionPlacementComputer } from "../../session-placement-computer.js";
import {
  resolveSessionPermissionExecMode,
  type PreparedSessionPermissionPolicy,
} from "../../tool-fs-policy.js";
import { isToolExecutionAllowed } from "../../tool-policy-shared.js";
import { toolPolicyRestrictsTools } from "../../tool-policy.js";
import { listsFixedToolSet } from "../../tool-search-config.js";
import { TOOL_SEARCH_CONTROL_TOOL_NAMES } from "../../tool-search-protocol.js";
import type { ToolSearchCatalogToolExecutor } from "../../tool-search.js";
import type { ComputerContextEpoch } from "../../tools/computer-tool.js";
import type {
  CronCreatorToolAllowlistEntry,
  CronToolsAllowCaptureRef,
} from "../../tools/cron-tool.js";
import { getGatewayToolCallerIdentity } from "../../tools/gateway-caller-context.js";
import { captureAgentWorkspaceReadiness } from "../../workspace-readiness.js";
import { log } from "../logger.js";
import { createAttemptNestedToolActivityState } from "./attempt-nested-tool-activity.js";
import type { EmbeddedAttemptSetup } from "./attempt-setup.js";
import { createShellCallAdmission } from "./attempt-shell-call.js";
import { resolveAttemptSpawnWorkspaceDir } from "./attempt-thread-helpers.js";
import {
  applyEmbeddedAttemptToolsAllow,
  mergeForcedEmbeddedAttemptToolsAllow,
  resolveEmbeddedAttemptToolConstructionPlan,
} from "./attempt-tool-construction-plan.js";
import { buildEmbeddedAttemptToolRunContext } from "./attempt-tool-run-context.js";
import { gateEmbeddedAttemptToolsAllow } from "./attempt-tools-allow-gate.js";
import type { EmbeddedRunAttemptInternalParams } from "./internal-params.js";
import type { EmbeddedRunAttemptParams } from "./types.js";

type OpenClawCodingToolsOptions = NonNullable<
  Parameters<typeof createOpenClawCodingToolsInternalAsync>[0]
>;
type SkillUsagePaths = OpenClawCodingToolsOptions["skillUsagePaths"];

// One structured dispatch invokes one child. Code Mode can invoke several distinct children.
function knowledgeRememberCallKey(toolCallId: string) {
  const call = getAgentToolExecutionContext();
  return (
    call &&
    JSON.stringify([
      resolveAgentAssistantTurnId(call.assistantMessage) ?? call.assistantMessage.timestamp,
      call.toolCall.name === TOOL_CALL_RAW_TOOL_NAME ? call.toolCall.id : toolCallId,
    ])
  );
}

export async function prepareEmbeddedAttemptToolBase(params: {
  agentDir: string;
  attempt: EmbeddedRunAttemptInternalParams;
  setup: EmbeddedAttemptSetup;
  markCoreToolStage: (name: string) => void;
  onYield: NonNullable<OpenClawCodingToolsOptions["onYield"]>;
  runAbortController: AbortController;
  runTrace: DiagnosticTraceContext;
  skillUsagePaths: SkillUsagePaths;
  skillReadResources?: Parameters<typeof createOpenClawCodingToolsInternalAsync>[1];
  skillsSnapshot: EmbeddedRunAttemptParams["skillsSnapshot"];
  codeModeSkills: readonly CodeModeSkill[];
  installedSkills?: OpenClawCodingToolsOptions["installedSkills"];
  reviewTranscript?: NonNullable<OpenClawCodingToolsOptions["exec"]>["reviewTranscript"];
  toolSearchCatalogExecutor: ToolSearchCatalogToolExecutor;
}) {
  const { attempt } = params;
  let getRunAbortDeadlineAtMs: (() => number | undefined) | undefined;
  const pluginExecutionAuthority = readAdmittedRunOperatorAuthority(attempt.admittedRunContext);
  const participationCeiling = pluginExecutionAuthority?.participationCeiling;
  // Host classification for `goal_wait`. It is resolved once per attempt from
  // host-authored facts: the scheduler's ingress authority, the embedded run
  // trigger, a spawn provenance, the operator start grant and the run registry's
  // scheduled-origin flag. The tool refuses anything but an eligible
  // conversation turn, so a scheduler admission, a scheduled-origin successor, a
  // cron envelope and every spawned subagent run never store a wait here.
  const goalWaitInvocation = classifyGoalWaitInvocation({
    admissionSource: attempt.admittedRunContext.admissionSource,
    trigger: attempt.trigger,
    spawnedBy: attempt.spawnedBy ?? null,
    operatorOriginStartGrant: pluginExecutionAuthority?.originStartGrant,
    sessionEventScheduledOrigin:
      getAgentRunContext(attempt.runId)?.sessionEventScheduledOrigin === true,
  });
  const pluginExecutionSkillsSnapshot = attempt.skillsSnapshot;
  const workspaceReadiness = captureAgentWorkspaceReadiness(attempt.sessionKey);
  const captureBaseline = attempt.awaitSessionDiffBaseline;
  const assertBaselineSource = captureBaseline
    ? resolveAdmittedRunActiveAssertion(
        attempt.admittedRunContext,
        params.runAbortController.signal,
      )
    : undefined;
  const awaitSessionDiffBaseline = captureBaseline
    ? async () => {
        try {
          if (!assertBaselineSource) {
            throw new Error("session attribution requires active admitted run authority");
          }
          assertBaselineSource();
          await captureBaseline();
          assertBaselineSource();
        } catch (error) {
          params.runAbortController.abort(error);
          throw error;
        }
      }
    : undefined;
  const completionCheck = attempt.completionCheck;
  const requireExplicitMessageTarget =
    attempt.requireExplicitMessageTarget ?? isSubagentSessionKey(attempt.sessionKey);
  const forceDirectMessageTool = messageToolOwnsVisibleReply(attempt);
  const toolRunContext = buildEmbeddedAttemptToolRunContext(attempt, {
    forceMessageTool: forceDirectMessageTool,
    trace: params.runTrace,
  });
  const toolsAllowWithForcedRuntimeTools = toolRunContext.runtimeToolAllowlist;
  const toolsEnabled = supportsModelTools(attempt.model);
  const isRawModelRun = attempt.modelRun === true || attempt.promptMode === "none";
  const toolSurfaceRuntime = createAgentHarnessToolSurfaceRuntimeCore(
    {
      runtimePlan: attempt.runtimePlan,
      config: attempt.config,
      trigger: attempt.trigger,
      // Only restore discovery for a pinned plugin plan. Its catalog is built after the
      // ordinary flush policy projection, from that plan's writers and lookup tools alone.
      memoryFlushDispatcher: attempt.memoryFlushPin?.dispatcher,
      agentId: params.setup.sessionAgentId,
      sessionKey: params.setup.sandboxSessionKey,
      forceMessageTool: forceDirectMessageTool,
      model: attempt.model,
      modelProvider: attempt.provider,
      modelId: attempt.modelId,
      codeModeOverride: participationCeiling ? false : attempt.codeModeOverride,
      // Without its controls, discovery would hide allowed tools or re-add forbidden ones.
      disableToolSearch:
        attempt.disableToolSearch ||
        (participationCeiling && attempt.swarmCollector) ||
        (participationCeiling &&
          [...TOOL_SEARCH_CONTROL_TOOL_NAMES].some(
            (name) => !participationAllowsTool(participationCeiling!, name),
          ))
          ? true
          : undefined,
      modelToolsEnabled: toolsEnabled,
      disableTools: attempt.disableTools,
      isRawModelRun,
      toolsAllow: attempt.toolsAllow,
      runtimeToolAllowlist: toolsAllowWithForcedRuntimeTools,
      sessionId: attempt.sessionId,
      runId: attempt.runId,
      contextTokenBudget: attempt.contextTokenBudget,
      executeTool: params.toolSearchCatalogExecutor,
    },
    pluginExecutionAuthority,
  );
  const {
    codeModeControlsEnabled: codeModeControlsEnabledForRun,
    toolSearchConfig,
    toolSearchProfileDefaults,
    toolSearchControlsEnabled: toolSearchControlsEnabledForRun,
    toolSearchRuntimeConfig,
  } = toolSurfaceRuntime.plan;
  // Memory flushes and bounded auxiliary runs need only their own tools, not the parent session's set.
  const fixedListing =
    attempt.trigger !== "memory" &&
    !attempt.disableToolSearch &&
    listsFixedToolSet(attempt.sessionKey);
  const toolsAllowGated = attempt.toolsAllow !== undefined && fixedListing;
  const toolConstructionPlan = resolveEmbeddedAttemptToolConstructionPlan({
    disableTools: attempt.disableTools,
    isRawModelRun,
    toolsEnabled,
    toolsAllow: toolsAllowGated ? undefined : toolsAllowWithForcedRuntimeTools,
  });
  if (isCodeModeDiagnosticEnabled()) {
    logCodeModeDiagnostic(log, "activation", {
      runId: attempt.runId,
      modelProvider: attempt.provider,
      modelId: attempt.modelId,
      modelCodeMode: extractModelCompat(attempt.model)?.codeMode ?? "unflagged",
      active: codeModeControlsEnabledForRun,
      toolsEnabled,
      rawRun: isRawModelRun,
      toolsDisabled: attempt.disableTools === true,
      fallbackActive: attempt.fallbackActive === true,
      allowlist:
        attempt.toolsAllow === undefined
          ? "unset"
          : attempt.toolsAllow.length === 0
            ? "empty"
            : "nonempty",
    });
  }
  const effectiveToolsAllow = mergeForcedEmbeddedAttemptToolsAllow(
    toolsAllowWithForcedRuntimeTools,
    {
      forceToolNames: toolSearchControlsEnabledForRun ? [...TOOL_SEARCH_CONTROL_TOOL_NAMES] : [],
    },
  );
  const shouldConstructTools =
    toolConstructionPlan.constructTools ||
    toolSearchControlsEnabledForRun ||
    codeModeControlsEnabledForRun;
  // Compaction summaries omit screenshot image blocks. Frames are bound to this
  // generation so retained tool-result text cannot authorize stale coordinates.
  const computerContextEpoch: ComputerContextEpoch = { value: 0 };
  const spillOwner = { agentId: params.setup.sessionAgentId, sessionId: attempt.sessionId };
  const skillInstructionDeliveryCache = new Map<string, Promise<boolean>>();
  const toolSearchCatalogRef = toolSurfaceRuntime.toolSearchCatalogRef;
  const nestedToolActivityState = createAttemptNestedToolActivityState();
  const codeModeSkills = toolPolicyRestrictsTools({ allow: attempt.toolsAllow })
    ? []
    : params.codeModeSkills;
  const cronCreatorToolAllowlist: CronCreatorToolAllowlistEntry[] = [];
  const cronCreatorToolAllowlistCaptureRef: CronToolsAllowCaptureRef = {};
  const inheritedToolAllowlist: string[] = [];
  const additionalInheritedToolNamesRef: string[] = [];
  const generationCleanups: Array<(reason: string) => Promise<void>> = [];
  const retiringGenerations = new Set<Promise<void>>();
  let retiredCleanupFailed = false;
  const retireToolGeneration = (reason: string) => {
    const cleanups = generationCleanups.splice(0);
    const settled = Promise.allSettled(cleanups.map(async (cleanup) => await cleanup(reason))).then(
      (results) => {
        retiredCleanupFailed ||= results.some((result) => result.status === "rejected");
      },
    );
    retiringGenerations.add(settled);
    void settled.then(() => retiringGenerations.delete(settled));
  };
  const spawnWorkspaceDir =
    params.setup.effectiveCwd !== params.setup.effectiveWorkspace
      ? params.setup.resolvedWorkspace
      : resolveAttemptSpawnWorkspaceDir({
          sandbox: params.setup.sandbox,
          resolvedWorkspace: params.setup.resolvedWorkspace,
        });
  // Tool construction binds these; the catalog reuses those bindings only when they match.
  const toolConfig = toolSearchRuntimeConfig && captureRuntimeConfig(toolSearchRuntimeConfig);
  const runSessionKey = attempt.sessionKey?.trim() || attempt.sessionId;
  // Rebuild at each call: permission refresh observes the current attempt fields.
  const buildConversationContext = () => ({
    ...toolRunContext,
    requireExplicitMessageTarget,
    config: toolConfig,
    sessionKey: params.setup.sandboxSessionKey,
    runSessionKey,
    sessionId: attempt.sessionId,
    runId: attempt.runId,
    agentDir: params.agentDir,
    messageProvider: attempt.messageProvider ?? attempt.messageChannel,
    messageChannel: attempt.messageChannel,
    modelProvider: attempt.provider,
    modelId: attempt.modelId,
    modelAuthProfileId: attempt.authProfileId,
    modelApi: attempt.model.api,
    modelBaseUrl: attempt.model.baseUrl,
    modelParams: attempt.model.params,
    modelContextWindowTokens: attempt.contextTokenBudget ?? attempt.model.contextWindow,
    modelHasVision: attempt.model.input?.includes("image") ?? false,
    workspaceDir: params.setup.effectiveWorkspace,
    cwd: params.setup.effectiveCwd,
    spawnWorkspaceDir,
    skillsSnapshot: params.skillsSnapshot,
    runtimeToolAllowlist: effectiveToolsAllow,
  });
  const runtimeCapabilityProfile = await prepareConversationCapabilityProfile({
    ...buildConversationContext(),
    agentId: attempt.sandboxAgentId ?? params.setup.sessionAgentId,
    conversationToolPolicy: attempt.conversationToolPolicy,
    sandboxToolPolicy: params.setup.sandbox?.tools,
    inheritRuntimeToolAllowlist: true,
    runtimePluginToolGrant: attempt.runtimePluginToolGrant,
    inputProvenance: attempt.inputProvenance,
    trustedInternalHandoff: attempt.trustedInternalHandoff,
    pluginMetadataSnapshot: attempt.preparedModelRuntime?.metadataSnapshot,
  });
  const computerTransport = resolveSessionPlacementComputer(
    attempt.admittedRunContext.operationalRunInstance,
  );
  const allowsConversationTool = (name: string, policy = runtimeCapabilityProfile.policy) =>
    projectConversationToolNames({
      capabilityProfile: { ...runtimeCapabilityProfile, policy },
      toolNames: [name],
      warn: () => undefined,
    }).length === 1;
  const resolveWebSearchRoute = () =>
    resolveNativeWebSearchRoute({
      ...buildConversationContext(),
      agentId: params.setup.sessionAgentId,
      webSearchEnabled: attempt.toolOverrides?.webSearch !== false,
      sandboxToolPolicy: params.setup.sandbox?.tools,
      authStore: attempt.authProfileStore,
      preparedRequesterPolicy: runtimeCapabilityProfile.policy,
      pluginMetadataSnapshot: attempt.preparedModelRuntime?.metadataSnapshot,
    });
  // A fixed listing decides the computer schema from session facts; the turn policy gates calls.
  const { policy } = runtimeCapabilityProfile;
  const computerAllowed =
    shouldConstructTools &&
    allowsConversationTool(
      "computer",
      fixedListing
        ? {
            ...policy,
            groupPolicy: undefined,
            senderPolicy: undefined,
            runtimeToolPolicyForInheritance: undefined,
          }
        : policy,
    );
  const pairedNodeComputerUse = (
    await loadPairedComputerUseAvailabilityForSurface({
      computerAllowed,
      modelHasVision: attempt.model.input?.includes("image") ?? true,
      computerTransport,
      embeddedMode: isEmbeddedMode(),
      signal: params.runAbortController.signal,
    })
  )?.prepared;
  const localModelLeanEnabled = isLocalModelLeanEnabled({
    config: attempt.config,
    agentId: params.setup.sessionAgentId,
    sessionKey: attempt.sessionKey,
  });
  const localModelLeanPreserveToolNames = resolveLocalModelLeanPreserveToolNames({
    toolNames: runtimeCapabilityProfile.policy.explicitToolOverrideAllowlist,
    forceMessageTool: attempt.forceMessageTool,
    sourceReplyDeliveryMode: attempt.sourceReplyDeliveryMode,
  });
  const replaySafetyOptions = {
    declaredReplaySafe: (candidate: { name?: string }) => {
      const pluginMeta = getPluginToolMeta(candidate as Parameters<typeof getPluginToolMeta>[0]);
      if (pluginMeta) {
        return pluginMeta.replaySafe === true;
      }
      return getChannelAgentToolMeta(candidate as never) ? false : undefined;
    },
  };
  let webSearchUnconfigured = false;
  let messageToolAvailable = true;
  const toolHookContext = {
    getRunAbortDeadlineAtMs: () => getRunAbortDeadlineAtMs?.(),
    awaitSessionDiffBaseline,
    watchdogAttempt: getGatewayToolCallerIdentity()?.watchdogAttempt,
    agentId: params.setup.sessionAgentId,
    config: toolConfig,
    cwd: params.setup.effectiveCwd,
    sessionKey: runSessionKey,
    sessionId: attempt.sessionId,
    runId: attempt.runId,
    approvalReviewerDeviceId: participationCeiling ? undefined : attempt.approvalReviewerDeviceId,
    channelId: attempt.currentChannelId,
    trace: toolRunContext.trace,
    onToolOutcome: attempt.onToolOutcome,
    allocateToolOutcomeOrdinal: attempt.allocateToolOutcomeOrdinal,
  };
  const constructTools = async (
    sessionPermissionPolicy: PreparedSessionPermissionPolicy | undefined,
    abortSignal: AbortSignal,
  ) => {
    webSearchUnconfigured = false;
    messageToolAvailable = true;
    additionalInheritedToolNamesRef.length = 0;
    let constructedToolsRaw: Awaited<ReturnType<typeof createOpenClawCodingToolsInternalAsync>> =
      [];
    if (shouldConstructTools) {
      const assertActive = resolveAdmittedRunActiveAssertion(
        attempt.admittedRunContext,
        abortSignal,
      );
      const codingToolOptions: OpenClawCodingToolsOptions = {
        goalWaitInvocation,
        awaitSessionDiffBaseline,
        getRunAbortDeadlineAtMs: toolHookContext.getRunAbortDeadlineAtMs,
        watchdogAttempt: toolHookContext.watchdogAttempt,
        pluginExecutionSkillsSnapshot,
        assertInvocationCurrent: assertActive,
        prepareHostFileMutation: assertActive?.prepareSessionSourceStorageEffect,
        agentId: params.setup.sessionAgentId,
        spillOwner,
        ...buildConversationContext(),
        toolBindings: {
          ...attempt.toolBindings,
          knowledge_remember: knowledgeRememberCallKey,
          ...(attempt.toolBindings?.knowledge_scribe === "conversations" && completionCheck
            ? createConversationScribeToolBindings(() => completionCheck.conversationScribe)
            : {}),
        },
        exec: {
          ...attempt.execOverrides,
          admitShellCall: createShellCallAdmission(attempt),
          ...(sessionPermissionPolicy
            ? { mode: resolveSessionPermissionExecMode(sessionPermissionPolicy) }
            : {}),
          config: attempt.config,
          elevated: attempt.bashElevated,
          reviewTranscript: params.reviewTranscript,
        },
        sandbox: params.setup.sandbox,
        stagedMediaPaths: resolveStagedInputMediaPaths(attempt.media),
        sessionPermissionPolicy,
        channelContext: attempt.channelContext,
        allowGatewaySubagentBinding: attempt.allowGatewaySubagentBinding,
        operationalRunInstance: attempt.admittedRunContext.operationalRunInstance,
        computerTransport,
        pairedNodeComputerUse,
        boundComputerClose: attempt.replyOperation && !attempt.oneShotCliRun ? true : undefined,
        conversationRecall: attempt.conversationRecall,
        memoryAudience: attempt.memoryAudience,
        oneShotCliRun: attempt.oneShotCliRun,
        toolSearchCatalogRef,
        codeModeSkills,
        installedSkills: params.installedSkills,
        trackSkillExposure: attempt.skillExposure !== undefined,
        preparedModelRuntime: attempt.preparedModelRuntime,
        readDelegationConfig: getPreparedModelRuntimePolicyConfigReader(
          attempt.preparedModelRuntime,
        ),
        requireWorkspaceOnly: attempt.requireWorkspaceOnly,
        sessionReadScopeKey: attempt.sessionReadScopeKey,
        sessionConfigSource: attempt.oneShotCliRun ? "pinned" : "runtime",
        webSearchEnabled: attempt.toolOverrides?.webSearch !== false,
        onWebSearchConfiguration: (configured) => {
          webSearchUnconfigured =
            !configured &&
            allowsConversationTool("web_search") &&
            resolveWebSearchRoute().kind === "managed";
        },
        githubPublicationAvailable: attempt.githubPublicationAvailable,
        sessionProjectMoveEligible: attempt.sessionProjectMoveEligible,
        githubPublicationConfigurationAware:
          !isRawModelRun && attempt.operation !== "settled-tool-finalization" ? true : undefined,
        abortSignal,
        deferToolAbortWrapping: true,
        skillLibraryAuthoring: attempt.skillLibraryAuthoring,
        modelCompat: extractModelCompat(attempt.model),
        delegationCapability: attempt.delegationCapability,
        includeCoreTools: toolConstructionPlan.includeCoreTools,
        includeToolSearchControls: attempt.trigger !== "memory" && toolSearchControlsEnabledForRun,
        toolSearchConfig,
        toolSearchCatalogExecutor: params.toolSearchCatalogExecutor,
        toolConstructionPlan: toolConstructionPlan.codingToolConstructionPlan,
        computerContextEpoch,
        skillInstructionDeliveryCache,
        registerRunCleanup: (cleanup) => generationCleanups.push(cleanup),
        inboundEventKind: attempt.currentInboundEventKind,
        inputProvenance: attempt.inputProvenance,
        disableMessageTool: attempt.disableMessageTool,
        retainUnavailableMessageTool: true,
        onMessageToolAvailability: (available) => {
          messageToolAvailable = available;
        },
        forceMessageTool: attempt.forceMessageTool,
        inheritedToolAllowlistRef: inheritedToolAllowlist,
        additionalInheritedToolNamesRef,
        cronCreatorToolAllowlistRef: cronCreatorToolAllowlist,
        cronCreatorToolAllowlistCaptureRef,
        authProfileStore: attempt.authProfileStore,
        recordToolPrepStage: params.markCoreToolStage,
        onToolOutcome: attempt.onToolOutcome,
        isTurnTainted: attempt.isTurnTainted,
        allocateToolOutcomeOrdinal: attempt.allocateToolOutcomeOrdinal,
        skillUsagePaths: params.skillUsagePaths,
        conversationCapabilityProfile: runtimeCapabilityProfile,
        onProgressCardPlanSaved: completionCheck
          ? (unfinished) => {
              completionCheck.unfinishedPlan = unfinished;
            }
          : undefined,
        onYield: params.onYield,
      };
      const allTools = await createOpenClawCodingToolsInternalAsync(
        codingToolOptions,
        params.skillReadResources,
        undefined,
        undefined,
        {
          reader: getReplyOperationSessionReader(attempt.replyOperation),
          assertCurrent: assertActive,
        },
      );
      // Built-in tools retain their own authority wrappers; both harness paths share readiness.
      let boundTools = allTools;
      if (attempt.hostCapabilities) {
        boundTools = attempt.hostCapabilities.bindToolSurface(allTools);
      } else if (workspaceReadiness) {
        if (!assertActive) {
          throw new Error("Workspace tools require active run authority");
        }
        boundTools = allTools.map((tool) =>
          isWorkspaceTool(tool)
            ? gateBoundTool(tool, assertActive, () => {}, workspaceReadiness)
            : tool,
        );
      }
      params.markCoreToolStage("attempt:create-openclaw-coding-tools");
      // A fixed listing keeps what the allowlist omits, including host ring-zero tools that
      // join after the assembly's turn policy, and refuses their calls.
      constructedToolsRaw = toolsAllowGated
        ? gateEmbeddedAttemptToolsAllow(boundTools, effectiveToolsAllow, {
            toolMeta: getPluginToolMeta,
          })
        : applyEmbeddedAttemptToolsAllow(boundTools, effectiveToolsAllow, {
            toolMeta: getPluginToolMeta,
          });
      params.markCoreToolStage("attempt:tools-allow");
    }
    const toolsRaw = constructedToolsRaw;
    assertMemoryFlushPersistenceToolAvailable(toolsRaw, attempt.memoryFlushTools);
    return toolsRaw;
  };
  let toolAbortController = new AbortController();
  let toolAbortSignal = AbortSignal.any([
    params.runAbortController.signal,
    toolAbortController.signal,
  ]);
  const baseExecOverrides = {
    ...(attempt.permissionChange?.baseExecOverrides ?? attempt.execOverrides),
  };
  const releaseTools = async (reason: string) => {
    toolAbortController.abort();
    // Retained cancellation signals must not keep this run's lazy stack frames alive.
    materializeErrorStack(toolAbortController.signal.reason);
    retireToolGeneration(reason);
    await Promise.all(retiringGenerations);
    if (retiredCleanupFailed) {
      recordAgentCleanupFailure();
    }
  };

  // Until preparation returns, the attempt cannot own these registered resources.
  try {
    const toolsRaw = await constructTools(params.setup.sessionPermissionPolicy, toolAbortSignal);
    return {
      bindRunAbortDeadline: (source: () => number | undefined) => {
        getRunAbortDeadlineAtMs = source;
      },
      toolHookContext,
      get toolAbortSignal() {
        return toolAbortSignal;
      },
      refreshPermissionMode: async (
        mode: SessionPermissionMode | null,
        revokeApprovals: () => void,
      ) => {
        // Revoke prepared calls before resolving approval waiters; their old
        // signal must already be closed when an allowed decision wakes them.
        toolAbortController.abort(createCodeModePermissionChangeReason());
        materializeErrorStack(toolAbortController.signal.reason);
        revokeApprovals();
        retireToolGeneration("cancel");
        params.runAbortController.signal.throwIfAborted();
        toolAbortController = new AbortController();
        toolAbortSignal = AbortSignal.any([
          params.runAbortController.signal,
          toolAbortController.signal,
        ]);
        attempt.permissionMode = mode ?? undefined;
        attempt.execOverrides = { ...baseExecOverrides };
        const permission = await prepareRunSessionPermissionPolicy({
          root: params.setup.sessionPermissionRoot,
          mode: attempt.permissionMode,
          fullAccessConsentSessionId: attempt.permissionChange?.fullAccessConsentSessionId,
          pluginExecutionAuthority,
          config: attempt.config,
          agentId: params.setup.sessionAgentId,
          sandboxAvailable: params.setup.sandbox?.enabled === true,
          execOverrides: attempt.execOverrides,
        });
        const nextTools = await constructTools(permission, toolAbortSignal);
        toolsRaw.splice(0, toolsRaw.length, ...nextTools);
      },
      get webSearchUnconfigured() {
        return webSearchUnconfigured;
      },
      get hasNativeWebSearch() {
        return (
          toolConstructionPlan.constructTools &&
          allowsConversationTool("web_search") &&
          (!attempt.toolExecutionAllow ||
            isToolExecutionAllowed(attempt.toolExecutionAllow, "web_search")) &&
          resolveWebSearchRoute().kind === "native"
        );
      },
      codeModeControlsEnabledForRun,
      codeModeSkills,
      computerContextEpoch,
      spillOwner,
      skillInstructionDeliveryCache,
      get messageToolAvailable() {
        return messageToolAvailable;
      },
      cronCreatorToolAllowlist,
      cronCreatorToolAllowlistCaptureRef,
      effectiveToolsAllow,
      forceDirectMessageTool,
      requireExplicitMessageTarget,
      inheritedToolAllowlist,
      additionalInheritedToolNamesRef,
      localModelLeanEnabled,
      localModelLeanPreserveToolNames,
      replaySafetyOptions,
      runtimeCapabilityProfile,
      releaseTools,
      toolSearchCatalogRef,
      toolSurfaceRuntime,
      fixedListing,
      toolSearchConfig,
      toolSearchProfileDefaults,
      toolSearchControlsEnabledForRun,
      toolSearchRuntimeConfig,
      nestedToolActivityState,
      toolsEnabled,
      toolsRaw,
    };
  } catch (error) {
    try {
      await runOwnedAgentCleanup({
        runId: attempt.runId,
        sessionId: attempt.sessionId,
        oneShotCliRun: attempt.oneShotCliRun,
        step: "embedded-tool-preparation",
        cleanup: () => releaseTools("error"),
        log,
      });
    } catch {
      recordAgentCleanupFailure();
    }
    throw error;
  }
}
