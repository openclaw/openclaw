import { AsyncLocalStorage } from "node:async_hooks";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { messageToolOwnsVisibleReply } from "../../auto-reply/source-reply-delivery-mode.js";
import { getRuntimeConfig } from "../../config/config.js";
import { canonicalizeMainSessionAlias } from "../../config/sessions/main-session.js";
import { sessionEntryForkedFromParent } from "../../config/sessions/session-entry-lineage.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  assertContextEngineHostSupport,
  buildGenericCliContextEngineHostSupport,
} from "../../context-engine/host-compat.js";
import {
  activateMcpLoopbackClientGrantCapture,
  bindMcpLoopbackClientGrantAdmission,
  deactivateMcpLoopbackClientGrantCapture,
  revokeMcpLoopbackClientGrant,
  transferMcpLoopbackClientGrant,
} from "../../gateway/mcp-grant-store.js";
import {
  createMcpLoopbackServerConfig,
  getActiveMcpLoopbackRuntime,
} from "../../gateway/mcp-http.loopback-runtime.js";
import {
  resolveMcpLoopbackPolicyTools,
  resolveMcpLoopbackScopedTools,
} from "../../gateway/mcp-http.runtime.js";
import { buildMcpToolSchema } from "../../gateway/mcp-http.schema.js";
import { getAgentRunContext } from "../../infra/agent-run-registry.js";
import { buildSystemAgentToolsMcpServerConfig } from "../../mcp/openclaw-tools-serve-config.js";
import { CliBackendAuthProfilePreparationError } from "../../plugins/cli-backend-errors.js";
import type {
  CliBackendPreparedExecution,
  CliBackendPromptContext,
} from "../../plugins/cli-backend.types.js";
import { getGlobalHookRunner } from "../../plugins/hook-runner-global.js";
import { projectMemoryBudgetForRun } from "../../plugins/project-memory-budget.js";
import {
  LEGACY_IMPLICIT_AGENT_ID,
  isSubagentSessionKey,
  normalizeAgentId,
  parseAgentSessionKey,
} from "../../routing/session-key.js";
import { resolveSkillEnvFromSnapshot, type SkillEnv } from "../../skills/runtime/env-overrides.js";
import { resolveUserPath } from "../../utils.js";
import { readRunOperatorAuthority } from "../admitted-run-context.js";
import { hasAgentRosterProperty, resolveAgentWorkspaceDir } from "../agent-scope-config.js";
import { resolveAgentDir, resolveSessionAgentIds } from "../agent-scope.js";
import {
  isAgentToolExecutionAvailable,
  isAgentToolRunPolicyDenied,
} from "../agent-tool-availability.js";
import { hasUsableOAuthCredential } from "../auth-profiles/credential-state.js";
import { externalCliDiscoveryForProviderAuth } from "../auth-profiles/external-cli-discovery.js";
import { resolveApiKeyForProfile } from "../auth-profiles/oauth.js";
import { resolveAuthProfileOrder } from "../auth-profiles/order.js";
import { isSetupCredentialAccessible } from "../auth-profiles/setup-access.js";
import { loadAuthProfileStoreForRuntimeAsync } from "../auth-profiles/store-runtime.js";
import { resolveRuntimeAuthProfileAgentDir } from "../auth-profiles/store.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import {
  buildBootstrapBudgetState,
  buildBootstrapInjectionStats,
  buildBootstrapPromptWarningNotice,
  buildBootstrapTruncationReportMeta,
} from "../bootstrap-budget.js";
import {
  makeBootstrapWarn as makeBootstrapWarnImpl,
  resolveBootstrapContextForRun as resolveBootstrapContextForRunImpl,
} from "../bootstrap-files.js";
import { isPrimaryBootstrapRun, resolveWorkspaceBootstrapRouting } from "../bootstrap-routing.js";
import {
  CLI_AUTH_EPOCH_VERSION,
  resolveCliAuthBindingFingerprint,
  resolveCliAuthEpoch,
} from "../cli-auth-epoch.js";
import {
  cliBackendSupportsExactToolAvailability,
  resolveCliBackendConfig,
} from "../cli-backends.js";
import { cliRuntimeExecutionMetadata } from "../cli-runtime-execution.js";
import { hashCliSessionText, resolveCliSessionReuse } from "../cli-session.js";
import {
  claudeCliSessionTranscriptHasContent,
  claudeCliSessionTranscriptHasOrphanedToolUse,
} from "../command/attempt-execution.helpers.js";
import { resolveClaudeCliProjectsDir } from "../command/claude-cli-project-dir.js";
import {
  resolvePromptBuildHookResult,
  type ResolvedPromptBuildHookResult,
} from "../embedded-agent-runner/run/attempt-prompt-helpers.js";
import {
  applyEmbeddedAttemptToolsAllow,
  mergeForcedEmbeddedAttemptToolsAllow,
} from "../embedded-agent-runner/run/attempt-tool-construction-plan.js";
import { applyEmbeddedToolGrant } from "../embedded-agent-runner/run/attempt-tool-grant.js";
import { AgentHarnessToolPolicyError } from "../harness/errors.js";
import { assertAgentHarnessExecutionEnvironment } from "../harness/execution-environment.js";
import {
  buildCurrentTurnInstructions,
  splitExtraSystemPrompt,
} from "../internal-runtime-context.js";
import { createMemoryScribeWork } from "../knowledge-memory-scribe.js";
import type { ResolvedProviderAuth } from "../model-auth-runtime-shared.js";
import { findModelByNativeAlias } from "../model-catalog-lookup.js";
import { recordAdmittedModelRoutingDecision } from "../model-routing-decision.js";
import type { OpenClawSharedToolsOptions } from "../openclaw-tools.types.js";
import {
  resolveRuntimeChannelPromptContext,
  resolveSessionPromptRoute,
} from "../runtime-capabilities.js";
import { waitForSessionMaintenance } from "../session-maintenance/coordinator.js";
import { resolveStableCliSkillAuthoring } from "../stable-skill-authoring.js";
import { withSubagentStandingInstructions } from "../subagents/spawn/subagent-session-instructions.js";
import { buildSystemPromptReport } from "../system-prompt-report.js";
import { boundToolOperations, toolPolicyNames } from "../tool-operation-identity.js";
import { isSessionEventSteerEligible } from "../tool-policy-scope.js";
import { normalizeToolPolicyName } from "../tool-policy.js";
import { assertNativeCronCreatorCapabilities } from "../tools/cron-tool-creator-cap.js";
import {
  redactRunIdentifier,
  resolveRunBootstrapWorkspaceDir,
  resolveRunWorkspaceDir,
} from "../workspace-run.js";
import {
  DEFAULT_BOOTSTRAP_FILENAME,
  isWorkspaceBootstrapPending as isWorkspaceBootstrapPendingImpl,
} from "../workspace.js";
import {
  CliAuthProfilePreparationError,
  createCliCredentialUseCheck,
  createCliProfileResolutionError,
} from "./auth-profile-preparation-error.js";
import { canTransportSystemPrompt, resolveCliBootstrapPromptHash } from "./bootstrap-transport.js";
import {
  applyClaudeManagedMcpTimeout,
  CLAUDE_MANAGED_MCP_TIMEOUT_MS,
} from "./bundle-mcp-claude.js";
import { prepareCliBundleMcpConfig, resolveCliNativeWebSearchEnabled } from "./bundle-mcp.js";
import { prepareClaudeCliSkillsPlugin } from "./claude-skills-plugin.js";
import { runCliCleanup, sequenceCliCleanups, throwCliPreparationFailure } from "./cleanup.js";
import { resolveBundledCliBackendAuthPolicy } from "./cli-backend-auth-policy.js";
import { acceptsCliLiveSession, getCliLiveSessionGeneration } from "./cli-live-session-registry.js";
import { resolveCliSessionId } from "./cli-run-recovery.js";
import { prepareCliContextEngine } from "./context-engine-turn.js";
import { resolveCliChildEnv } from "./execution-env.js";
import {
  resolveCliExecutionTarget,
  retainCliPluginExecutionConsumer,
  unsupportedIsolatedCompletionError,
} from "./execution-target.js";
import { isClaudeCliBackendId } from "./helpers.js";
import { admitCliHistoryAccount, CLI_FORK_HISTORY_REFUSAL } from "./history-boundary.js";
import { cliBackendLog } from "./log.js";
import { prepareCliLoopbackBundleMcp } from "./loopback-bundle-mcp.js";
import { mintCliMcpClientGrant } from "./mcp-client-grant.js";
import { buildCliMcpGrantContext } from "./mcp-grant-context.js";
import { resolveCliModelCapabilities } from "./model-capabilities.js";
import { readNativeReplyPrompt, resolveCliModelSelection } from "./native-session-system-prompt.js";
import { detectNodeClaudePlacement } from "./prepare-claude.js";
import { prepareCliTurnHookContext, runCliAuthorizedPromptBuild } from "./prepare-hook-context.js";
import * as mcp from "./prepare-mcp.js";
import { runWithCliPreparationSource } from "./prepare-source.js";
import {
  capCliToolAvailability,
  retainPolicyAllowedManagedNativeTools,
  keptManagedNativeTools,
  withCliToolSearch,
  resolveCliBootstrapFileAccess,
  resolveCliRuntimeToolPolicy,
  resolveCliToolAvailabilityHash,
} from "./prepare-tool-policy.js";
import {
  buildCliVisibleReplyGuidance,
  finalizeCliSystemPrompt,
  composeCliPromptContext,
  buildCliCurrentPrompt,
  prepareCliPromptSources,
  prepareCliToolResolvedPrompt,
  prepareCliSystemPrompt,
  prepareCliTurnPromptContext,
  resolveCliModelProfilePrompt,
  splitCliRuntimeFacts,
} from "./prompt-context.js";
import { admitCliRunParams, prepareCliRunModelAuthority } from "./run-admission.js";
import {
  prepareCliSessionHistoryInput,
  hasCliSessionTranscript,
  loadCliSessionHistoryMessages,
  loadCliSessionPromptContext,
  resolveAutoCliSessionReseedHistoryChars,
} from "./session-history.js";
import { captureCliRunToolAuthority } from "./tool-authority.js";
import { isCliNativeToolCallable, normalizeCliToolName } from "./tool-policy.js";
import { startCliPromptHook } from "./turn-admission.js";
import {
  captureCliRunStartTime,
  type CliReusableSession,
  type CliSecretInput,
  type PreparedCliRunContext,
  type RunCliAgentParams,
} from "./types.js";

const CALLER_SURFACE_TOOL_NAMES = new Set([
  "screen",
  "show_widget",
  "suggest_task",
  "dismiss_task",
]);

type PrivateCliBackendPreparedExecution = CliBackendPreparedExecution & {
  isolatedCompletionEnforced?: true;
  secretInput?: CliSecretInput;
};

type RunCliAgentPrepareParams = RunCliAgentParams & {
  systemAgentTool?: import("../tools/system-agent-tool.js").SystemAgentToolOptions;
};

export async function prepareCliRunContext(
  inputParams: RunCliAgentParams,
): Promise<PreparedCliRunContext> {
  return runWithCliPreparationSource(inputParams, () =>
    prepareCliRunContextWithinReadFence(inputParams),
  );
}

async function prepareCliRunContextWithinReadFence(
  inputParams: RunCliAgentParams,
): Promise<PreparedCliRunContext> {
  const runConfig = inputParams.config ?? getRuntimeConfig();
  let params: RunCliAgentParams = {
    ...inputParams,
    config: runConfig,
    cliSessionResumeAt:
      inputParams.cliSessionResumeAt ?? inputParams.cliSessionBinding?.resumeCheckpointId,
  };
  if (params.sessionManager) {
    params = {
      ...params,
      sessionFile: `in-memory:${params.sessionManager.getSessionId()}`,
      sessionTarget: undefined,
      storePath: undefined,
      expectedLifecycleRevision: undefined,
      expectedWriterRunId: undefined,
      userTurnTranscriptRecorder: undefined,
      persistAssistantTranscript: undefined,
      prepareAssistantTranscriptMessage: undefined,
      contextEngineLogicalTurnLease: undefined,
      onContextEngineTurnCandidate: undefined,
    };
  }
  const sessionOwner = normalizeAgentId(
    parseAgentSessionKey(params.sessionKey)?.agentId ||
      params.agentId?.trim() ||
      LEGACY_IMPLICIT_AGENT_ID,
  );
  const workspaceConfig = hasAgentRosterProperty(runConfig)
    ? runConfig
    : ({
        ...runConfig,
        agents: {
          ...runConfig.agents,
          entries: { [sessionOwner]: {} },
        },
      } satisfies OpenClawConfig);
  const { started, startedMonotonicMs } = captureCliRunStartTime();
  const executionMode = params.executionMode ?? "agent";
  const isSideQuestion = executionMode === "side-question";
  const isControlOperation = params.controlOperation !== undefined;
  const skipsTurnPreparation = isSideQuestion || isControlOperation;
  const skipsTurnPrefix =
    isSideQuestion || (isControlOperation && params.sessionEntry?.execHost === "node");
  const runtimeChatType = params.chatType ?? params.sessionEntry?.chatType;
  const workspaceResolution = resolveRunWorkspaceDir({
    workspaceDir: params.workspaceDir,
    sessionKey: params.sessionKey,
    agentId: sessionOwner,
    config: workspaceConfig,
  });
  const workspaceDir = workspaceResolution.workspaceDir;
  const redactedSessionId = redactRunIdentifier(params.sessionId);
  const redactedSessionKey = redactRunIdentifier(params.sessionKey);
  const redactedWorkspace = redactRunIdentifier(workspaceDir);
  if (workspaceResolution.usedFallback) {
    cliBackendLog.warn(
      `[workspace-fallback] caller=runCliAgent reason=${workspaceResolution.fallbackReason} run=${params.runId} session=${redactedSessionId} sessionKey=${redactedSessionKey} agent=${workspaceResolution.agentId} workspace=${redactedWorkspace}`,
    );
  }
  const suppliedSessionKey = params.sessionKey?.trim();
  if (suppliedSessionKey) {
    params = {
      ...params,
      sessionKey: canonicalizeMainSessionAlias({
        cfg: runConfig,
        agentId: workspaceResolution.agentId,
        sessionKey: suppliedSessionKey,
      }),
    };
  }
  if (!params.isolatedCompletion && !isControlOperation && !params.sessionManager) {
    await waitForSessionMaintenance(params.sessionKey ?? params.sessionId);
  }
  const policySessionKey = params.runtimePolicySessionKey ?? params.sessionKey;
  const policyAgentId = resolveSessionAgentIds({
    sessionKey: policySessionKey,
    config: runConfig,
    fallbackAgentId: params.runtimePolicySessionKey ? params.agentId : workspaceResolution.agentId,
  }).sessionAgentId;
  const cwd = params.cwd ? resolveUserPath(params.cwd) : workspaceDir;
  const cwdHash = hashCliSessionText(cwd);

  const backendResolved = resolveCliBackendConfig(params.provider, params.config, {
    agentId: workspaceResolution.agentId,
  });
  if (!backendResolved) {
    throw new Error(`Unknown CLI backend: ${params.provider}`);
  }
  params = prepareCliRunModelAuthority(params);
  const backendAuthPolicy = resolveBundledCliBackendAuthPolicy(backendResolved.id);
  const canEnforceExactToolAvailability = cliBackendSupportsExactToolAvailability(backendResolved);
  const { sessionAgentId } = resolveSessionAgentIds({
    sessionKey: params.sessionKey,
    config: params.config,
    agentId: sessionOwner,
  });
  const agentDir = params.agentDir ?? resolveAgentDir(runConfig, sessionAgentId);
  using callerToolAuthorityResources = new DisposableStack();
  const callerToolAuthority = callerToolAuthorityResources.use(
    captureCliRunToolAuthority(params, {
      agentId: workspaceResolution.agentId,
      workspaceDir,
      cwd,
      agentDir,
    }),
  );
  const toolPolicy = await resolveCliRuntimeToolPolicy({
    params,
    policySessionKey,
    policyAgentId,
    backendId: backendResolved.id,
    bundleMcp: backendResolved.bundleMcp,
    canEnforceExactToolAvailability,
    projectNativeToolAuthority: backendResolved.projectNativeToolAuthority,
    resolveManagedNativeTools: backendResolved.resolveManagedNativeTools,
    sideQuestionToolMode: backendResolved.sideQuestionToolMode,
    isSideQuestion,
    skipsTurnPreparation: skipsTurnPrefix,
  });
  params = toolPolicy.params;
  const { runtimeToolsAllowPolicy, managedNativeTools } = toolPolicy;
  const nodeClaudePlacement = detectNodeClaudePlacement({
    backendId: backendResolved.id,
    execHost: params.sessionEntry?.execHost,
    execNode: params.sessionEntry?.execNode,
  });
  const sideQuestionDisablesNativeTools =
    isSideQuestion && backendResolved.sideQuestionToolMode === "disabled";
  await assertAgentHarnessExecutionEnvironment(
    cliRuntimeExecutionMetadata(backendResolved, {
      nativeTools: toolPolicy.nativeExecutionTools,
      toolsDisabled: sideQuestionDisablesNativeTools,
      nodePlacement: nodeClaudePlacement,
    }),
    {
      ...params,
      agentId: workspaceResolution.agentId,
      sandboxSessionKey: policySessionKey,
      sandboxAgentId: policyAgentId,
      permissionMode: params.sessionEntry?.permissionMode,
    },
  );
  const internalParams: RunCliAgentPrepareParams = params;
  params.assertCurrent?.();
  params.abortSignal?.throwIfAborted();
  if (nodeClaudePlacement && params.cliToolAvailability) {
    params = {
      ...params,
      cliToolAvailability: {
        native: params.cliToolAvailability.native,
        openClaw: runtimeToolsAllowPolicy
          ? applyEmbeddedToolGrant([{ name: "skill_library" }], runtimeToolsAllowPolicy).map(
              ({ name }) => name,
            )
          : params.cliToolAvailability.openClaw.filter((name) => name === "skill_library"),
      },
    };
  }
  if (params.cliToolAvailability !== undefined && !canEnforceExactToolAvailability) {
    throw new AgentHarnessToolPolicyError(
      `CLI backend "${backendResolved.id}" cannot enforce this run's tool cap. Upgrade its plugin and retry; if current, ask its maintainer to add exact-cap support. OpenClaw did not start the run.`,
    );
  }
  const requestedNoNativeTools = params.cliToolAvailability?.native.length === 0;
  if (
    params.disableTools === true &&
    (backendResolved.nativeToolMode === "always-on" ||
      (backendResolved.nativeToolMode === "selectable" && !requestedNoNativeTools)) &&
    !sideQuestionDisablesNativeTools
  ) {
    throw new Error(
      `CLI backend ${backendResolved.id} cannot run with tools disabled because it exposes native tools`,
    );
  }
  const requestedAuthProfileId = params.authProfileId?.trim() || undefined;
  let effectiveAuthProfileId =
    requestedAuthProfileId ?? backendResolved.defaultAuthProfileId?.trim() ?? undefined;
  let authStore: AuthProfileStore | undefined;
  let resolvedProfileAuth: ResolvedProviderAuth | undefined;
  const loadScopedAuthStore = (profileId?: string) => {
    params.assertCurrent?.();
    return loadAuthProfileStoreForRuntimeAsync(agentDir, {
      readOnly: true,
      profileId,
      externalCli: externalCliDiscoveryForProviderAuth({
        cfg: params.config,
        provider: params.provider,
        profileId,
      }),
    });
  };
  if (effectiveAuthProfileId) {
    authStore = await loadScopedAuthStore(effectiveAuthProfileId);
  } else if (
    backendResolved.autoSelectAuthProfile !== false &&
    (backendResolved.authEpochMode === "profile-only" || backendResolved.prepareExecution)
  ) {
    authStore = await loadScopedAuthStore();
    effectiveAuthProfileId =
      resolveAuthProfileOrder({
        cfg: params.config,
        store: authStore,
        provider: params.provider,
        includePendingOAuthRefresh: true,
      })[0]?.trim() || undefined;
  }
  let authCredential = effectiveAuthProfileId
    ? authStore?.profiles[effectiveAuthProfileId]
    : undefined;
  const savedAuthProfileIds = new Set(authStore?.runtimePersistedProfileIds);
  if (
    effectiveAuthProfileId &&
    authCredential &&
    !isSetupCredentialAccessible({
      profileId: effectiveAuthProfileId,
      credential: authCredential,
      agentDir,
    })
  ) {
    throw new Error("This saved sign-in is inactive. Test and activate it in Model Setup.");
  }
  const usesNativeAuthProfile =
    effectiveAuthProfileId !== undefined &&
    backendAuthPolicy?.nativeAuthProfileIds?.includes(effectiveAuthProfileId);
  if (usesNativeAuthProfile) {
    effectiveAuthProfileId = undefined;
    authCredential = undefined;
  } else if (
    effectiveAuthProfileId &&
    backendAuthPolicy &&
    (authCredential
      ? authCredential.type !== "oauth" || backendAuthPolicy.oauthRefreshOwner === "core"
      : backendAuthPolicy.strictSelectedProfile)
  ) {
    const authProfileId = effectiveAuthProfileId;
    const profileResolutionError = createCliProfileResolutionError(
      backendResolved.id,
      authProfileId,
      agentDir,
    );
    const selectedAuthStore = await loadScopedAuthStore(authProfileId);
    selectedAuthStore.runtimePersistedProfileIds?.forEach((id) => savedAuthProfileIds.add(id));
    const resolvedAuth = await resolveApiKeyForProfile({
      cfg: params.config,
      store: selectedAuthStore,
      profileId: authProfileId,
      agentDir,
      ...(backendAuthPolicy.strictSelectedProfile ? { allowProfileFallback: false } : {}),
    });
    params.assertCurrent?.();
    if (backendAuthPolicy.strictSelectedProfile && resolvedAuth?.profileId !== authProfileId) {
      throw profileResolutionError(
        resolvedAuth?.provider ??
          selectedAuthStore.profiles[authProfileId]?.provider ??
          params.provider,
        resolvedAuth?.profileId,
      );
    }
    const resolvedAuthProfileId = resolvedAuth?.profileId ?? authProfileId;
    authStore = await loadScopedAuthStore(resolvedAuthProfileId);
    authCredential = resolvedAuth?.credential ?? authStore.profiles[resolvedAuthProfileId];
    if (
      backendAuthPolicy.strictSelectedProfile &&
      (!authCredential ||
        (authCredential.type === "oauth" && !hasUsableOAuthCredential(authCredential)))
    ) {
      throw profileResolutionError(resolvedAuth?.provider ?? params.provider);
    }
    if (resolvedAuth && authCredential) {
      effectiveAuthProfileId = resolvedAuthProfileId;
      resolvedProfileAuth = {
        apiKey: resolvedAuth.apiKey,
        profileId: resolvedAuthProfileId,
        source: `profile:${resolvedAuthProfileId}`,
        mode: resolvedAuth.profileType === "api_key" ? "api-key" : resolvedAuth.profileType,
      };
      if (authCredential.type === "api_key") {
        authCredential = { ...authCredential, key: resolvedAuth.apiKey };
      } else if (authCredential.type === "token") {
        authCredential = { ...authCredential, token: resolvedAuth.apiKey };
      }
    }
  }
  const extraSystemPrompt = params.extraSystemPrompt?.trim() ?? "";
  const extraPrompt = splitExtraSystemPrompt(params);
  const persistentExtraSystemPrompt =
    (
      await withSubagentStandingInstructions({
        sessionKey: params.sessionKey,
        agentId: sessionAgentId,
        config: runConfig,
        spawnDepth: params.sessionEntry?.spawnDepth,
        persistent: extraPrompt.persistent,
      })
    )?.trim() ?? "";
  const bindingFacts = params.cliSessionBindingFacts;
  const baseExtraSystemPromptHash = hashCliSessionText(
    bindingFacts?.extraSystemPromptStatic ??
      params.extraSystemPromptStatic ??
      persistentExtraSystemPrompt,
  );
  const subagent = isSubagentSessionKey(params.sessionKey);
  const requireExplicitMessageTarget = params.requireExplicitMessageTarget ?? subagent;
  const bindingPolicy = bindingFacts ?? params;
  const bindingRequireExplicitMessageTarget =
    bindingPolicy.requireExplicitMessageTarget ?? subagent;
  const bindingSourceReplyDeliveryMode = bindingPolicy.sourceReplyDeliveryMode;
  const hasBindingMessageToolPolicy =
    bindingSourceReplyDeliveryMode !== undefined ||
    bindingRequireExplicitMessageTarget ||
    bindingPolicy.requireExplicitMessageTarget !== undefined;
  const messageToolPolicyHash = hasBindingMessageToolPolicy
    ? hashCliSessionText(
        JSON.stringify({
          sourceReplyDeliveryMode: bindingSourceReplyDeliveryMode,
          requireExplicitMessageTarget: bindingRequireExplicitMessageTarget,
        }),
      )
    : undefined;

  const modelId = params.model?.trim() || "default";
  const { modelId: normalizedCatalogModel, contextWindow: selectorWindow } =
    resolveCliModelSelection(modelId, backendResolved);
  const isClaudeCli = isClaudeCliBackendId(params.provider);
  const localClaude = isClaudeCli && !nodeClaudePlacement;
  const localFork = params.controlOperation === "fork" && !skipsTurnPrefix;
  if (localClaude && !params.nativeModelId && (!skipsTurnPreparation || localFork)) {
    const { getPublishedPreparedModelCatalogOwnerSnapshot } =
      await import("../prepared-model-catalog.js");
    const owner = getPublishedPreparedModelCatalogOwnerSnapshot({
      config: runConfig,
      agentId: workspaceResolution.agentId,
      agentDir: params.agentDir,
      workspaceDir,
    });
    const catalog = owner?.readFullModelCatalog?.() ?? owner?.modelCatalog;
    const native =
      catalog &&
      findModelByNativeAlias(
        catalog.routeVariants.length ? catalog.routeVariants : catalog.entries,
        backendResolved.id,
        normalizedCatalogModel,
      );
    if (native) {
      params = { ...params, nativeModelId: native.id };
    }
  }
  const normalizedContextModelId = params.nativeModelId ?? normalizedCatalogModel;
  const forkPrompt =
    localFork && params.cliSessionId && params.cliSessionResumeAt
      ? readNativeReplyPrompt(
          backendResolved,
          params.cliSessionId,
          normalizedContextModelId,
          params.cliSessionResumeAt,
        )
      : undefined;
  const contextWindow = forkPrompt
    ? forkPrompt.contextWindow
    : (params.contextWindow ?? selectorWindow);
  if (contextWindow !== params.contextWindow) {
    params = { ...params, contextWindow };
  }
  const modelProvider =
    normalizeOptionalString(params.modelProvider) ??
    normalizeOptionalString(params.provider) ??
    params.provider;
  const boundModel = { provider: modelProvider, model: modelId };
  const normalizedModel =
    backendResolved.resolveModelId?.({
      modelId: normalizedCatalogModel,
      contextWindow: params.contextWindow,
    }) ?? normalizedCatalogModel;
  const {
    fingerprint: questionFingerprint,
    bindQuestionAnswerAuthority,
    bindQuestionAnswerAuthorityForSession,
  } = await callerToolAuthority.bindQuestions(boundModel, () => readRunOperatorAuthority(params));
  if (callerToolAuthority.hasReplyOperation) {
    params = { ...params, toolAuthorityFingerprint: questionFingerprint };
  }
  const selectedModel = params.requesterModel ?? boundModel;
  const includeTurnContext = !skipsTurnPreparation && !params.isolatedCompletion;
  const profile = includeTurnContext
    ? resolveCliModelProfilePrompt({
        config: runConfig,
        agentId: sessionAgentId,
        provider: selectedModel.provider,
        modelId: selectedModel.model,
        wireModelId: normalizedModel,
        runtime: backendResolved.id,
        previous: params.preparedModelProfile,
      })
    : undefined;
  const promptContribution = profile?.promptContribution;
  const modelDisplay = `${selectedModel.provider}/${selectedModel.model}`;
  const requestedContextModelId = params.nativeModelId ?? modelId;
  const { contextWindowInfo, providerThinkingLevel, modelHasVision } = resolveCliModelCapabilities({
    run: params,
    runConfig,
    workspaceDir,
    backend: backendResolved,
    modelId,
    normalizedModel: normalizedCatalogModel,
    contextModelIds: [requestedContextModelId, normalizedContextModelId],
  });
  params = { ...params, modelHasVision: params.modelHasVision ?? modelHasVision };
  let openClawHistoryMessages: unknown[] | undefined;
  const { turnAudience, promptBuildHookContext } = await prepareCliTurnHookContext(
    { ...params, config: runConfig },
    {
      agentId: sessionAgentId,
      workspaceDir,
      modelId,
      contextTokenBudget: contextWindowInfo.tokens,
      skip: skipsTurnPreparation,
      resources: callerToolAuthorityResources,
    },
  );
  const promptBuildHookRunner = skipsTurnPreparation ? undefined : getGlobalHookRunner();
  const projectMemoryBudget = projectMemoryBudgetForRun(getAgentRunContext(params.runId));
  let promptBuildHookResult: ResolvedPromptBuildHookResult | undefined;
  if (!skipsTurnPreparation) {
    let handingOff = false;
    const beforePromptHooks = async () => {
      if (
        promptBuildHookRunner?.hasBeforePromptBuildHooks(promptBuildHookContext) ||
        promptBuildHookRunner?.hasHooks("agent_turn_prepare", promptBuildHookContext)
      ) {
        handingOff = true;
        await startCliPromptHook(params);
        handingOff = false;
      }
    };
    try {
      promptBuildHookResult = await resolvePromptBuildHookResult({
        config: runConfig,
        prompt: params.prompt,
        messages: (openClawHistoryMessages ??= await loadCliSessionHistoryMessages(params)),
        hookCtx: promptBuildHookContext,
        hookRunner: promptBuildHookRunner,
        beforePromptHooks:
          params.beforePrompt || params.onCommandStart || params.replyOperation
            ? beforePromptHooks
            : undefined,
        projectMemoryBudget,
      });
    } catch (error) {
      if (handingOff) {
        throw error;
      }
      cliBackendLog.warn(`cli prompt-build hook preparation failed: ${String(error)}`);
    }
  }
  const promptBuildToolsAllow = mergeForcedEmbeddedAttemptToolsAllow(
    promptBuildHookResult?.toolsAllow,
    {
      forceMessageTool: messageToolOwnsVisibleReply({
        sourceReplyDeliveryMode: bindingSourceReplyDeliveryMode,
      }),
    },
  );
  const promptBuildRestrictsTools =
    promptBuildToolsAllow !== undefined &&
    !promptBuildToolsAllow.some((toolName) => normalizeToolPolicyName(toolName) === "*");
  const autoReseedHistoryChars = isClaudeCli
    ? resolveAutoCliSessionReseedHistoryChars(contextWindowInfo.tokens)
    : undefined;

  const sessionLabel = params.sessionKey ?? params.sessionId;
  const canonicalWorkspace = resolveUserPath(
    resolveAgentWorkspaceDir(runConfig, workspaceResolution.agentId),
  );
  const bootstrapWorkspaceDir = await resolveRunBootstrapWorkspaceDir(
    { ...params, ...workspaceResolution, sessionRoot: params.sessionEntry?.sessionRoot },
    params.bootstrapWorkspaceDir ?? canonicalWorkspace,
  );
  const { bootstrapFiles, contextFiles: resolvedContextFiles } = skipsTurnPrefix
    ? { bootstrapFiles: [], contextFiles: [] }
    : await resolveBootstrapContextForRunImpl({
        workspaceDir: bootstrapWorkspaceDir,
        executionWorkspaceDir: params.sessionEntry?.sessionRoot ?? workspaceDir,
        config: params.config,
        sessionKey: params.sessionKey,
        sessionId: params.sessionId,
        bootstrapUserProfileId: params.bootstrapUserProfileId,
        chatType: runtimeChatType,
        agentId: sessionAgentId,
        contextMode: params.bootstrapContextMode,
        runKind: params.bootstrapContextRunKind,
        warn: makeBootstrapWarnImpl({
          sessionLabel,
          workspaceDir: bootstrapWorkspaceDir,
          warn: (message) => cliBackendLog.warn(message),
        }),
      });
  const memoryScribe = createMemoryScribeWork(params.toolBindings?.knowledge_scribe);
  const systemAgentMcpConfig = internalParams.systemAgentTool
    ? buildSystemAgentToolsMcpServerConfig(internalParams.systemAgentTool)
    : undefined;
  const localTurnPrefix = !nodeClaudePlacement && !skipsTurnPrefix;
  const canUseGatewayTools =
    localTurnPrefix && !systemAgentMcpConfig && params.disableTools !== true;
  const bundleMcpEnabled = canUseGatewayTools && backendResolved.bundleMcp;
  const mcpLoopbackRuntime = bundleMcpEnabled
    ? (getActiveMcpLoopbackRuntime() ?? (await mcp.startCliMcpLoopbackRuntime()))
    : undefined;
  const { nodeWorkshopEnabled, hostOwnedTools, nodeExec, bridgeConfiguredMcp } =
    mcp.resolveCliMcpToolOwnership(params, {
      backend: backendResolved,
      enabled: bundleMcpEnabled,
      nodePlacement: nodeClaudePlacement,
      skipPreparation: skipsTurnPrefix,
    });
  const shouldMaterializeRuntimePolicy =
    runtimeToolsAllowPolicy !== undefined && canUseGatewayTools;
  const skillLibraryAuthoring: RunCliAgentParams["skillLibraryAuthoring"] =
    resolveStableCliSkillAuthoring(
      params.sessionKey,
      nodeWorkshopEnabled && params.skillLibraryAuthoring
        ? { ...params.skillLibraryAuthoring, defaultTarget: "personal" }
        : params.skillLibraryAuthoring,
    );
  const nativeWebSearchEnabled = resolveCliNativeWebSearchEnabled(params, backendResolved);
  const nativeWebSearchSelected =
    nativeWebSearchEnabled &&
    managedNativeTools.some((name) =>
      backendResolved.projectNativeToolAuthority?.([name]).includes("web_search"),
    );
  const mcpContextBase =
    mcpLoopbackRuntime || shouldMaterializeRuntimePolicy || nodeWorkshopEnabled
      ? {
          ...buildCliMcpGrantContext({
            run: { ...params, workspaceDir },
            config: runConfig,
            requireExplicitMessageTarget,
            agentId: sessionAgentId,
            runtimePolicyAgentId: params.runtimePolicySessionKey ? policyAgentId : undefined,
            explicitToolsAllow: inputParams.toolsAllow,
            forceMessageTool: messageToolOwnsVisibleReply({
              sourceReplyDeliveryMode: bindingSourceReplyDeliveryMode,
            }),
            modelProvider,
            modelId,
          }),
          ...(nativeWebSearchSelected ? { webSearchDisabled: true as const } : {}),
        }
      : undefined;
  const mcpToolAuth = mcpContextBase
    ? {
        agentDir: resolveRuntimeAuthProfileAgentDir(agentDir),
        store: authStore ?? (await loadScopedAuthStore()),
      }
    : undefined;
  params.assertCurrent?.();
  const resolveNativeMcpCapabilityProfile = () =>
    mcp.resolveCliNativeMcpPolicy(params, {
      config: runConfig,
      policySessionKey,
      policyAgentId,
      modelProvider,
      modelId,
      workspaceDir,
      cwd,
      runtimeToolsAllowPolicy,
    });
  const storeAdmission = params.sessionManager
    ? undefined
    : (params.admittedRunContext ?? params.preparedRunAdmission)?.operationalRunInstance;
  await using loopbackBundleMcp =
    mcpLoopbackRuntime &&
    (bridgeConfiguredMcp ||
      params.cliToolAvailability !== undefined ||
      shouldMaterializeRuntimePolicy ||
      promptBuildRestrictsTools)
      ? await prepareCliLoopbackBundleMcp({
          run: params,
          storeAdmission,
          config: runConfig,
          workspaceDir,
          agentId: sessionAgentId,
          agentDir,
          resolveCapabilityProfile: resolveNativeMcpCapabilityProfile,
          runtimeToolsAllow: runtimeToolsAllowPolicy,
        })
      : undefined;
  params.assertCurrent?.();
  const scopedMcpTools = {
    observeMemoryImport: memoryScribe?.observe,
    ...(skillLibraryAuthoring ? { skillLibraryAuthoring } : {}),
    ...(loopbackBundleMcp ? { bundledTools: loopbackBundleMcp.tools } : {}),
  };
  const mcpProjection = mcpContextBase
    ? await mcp.prepareCliMcpToolProjection(params, {
        agentId: workspaceResolution.agentId,
        context: mcpContextBase,
        runtimeToolsAllowPolicy: nodeClaudePlacement ? undefined : runtimeToolsAllowPolicy,
        defaultMediatedToolNames: hostOwnedTools,
        resources: callerToolAuthorityResources,
        policySessionKey,
        policyAgentId,
        scope: {
          cfg: runConfig,
          ...scopedMcpTools,
          authProfileStore: mcpToolAuth?.store,
          authProfileStoreAgentDir: mcpToolAuth?.agentDir,
          getCurrentUserMessages: () => {
            if (params.promptOrigin === "host" || params.trigger === "memory") {
              return [];
            }
            const message = params.userTurnTranscriptRecorder?.getPersistedMessage?.();
            return message ? [message] : [];
          },
        },
        forGrant: turnAudience.forGrant,
        resolvePolicyTools: resolveMcpLoopbackPolicyTools,
        resolveScopedTools: resolveMcpLoopbackScopedTools,
      })
    : { params, tools: [], grantAudience: undefined, preparedSandbox: undefined };
  params = await retainPolicyAllowedManagedNativeTools(
    mcpProjection.params,
    managedNativeTools,
    backendResolved,
    resolveNativeMcpCapabilityProfile,
  );
  params.assertCurrent?.();
  const hookFilteredProjectedTools = applyEmbeddedAttemptToolsAllow(
    mcpProjection.tools.filter((tool) => !isAgentToolRunPolicyDenied(tool)),
    promptBuildToolsAllow,
  );
  if (
    promptBuildRestrictsTools &&
    (backendResolved.nativeToolMode === "always-on" ||
      (backendResolved.nativeToolMode === "selectable" && !canEnforceExactToolAvailability))
  ) {
    throw new Error(
      `CLI backend "${backendResolved.id}" cannot enforce before_prompt_build tool restrictions. Use a backend with exact tool availability or remove the hook restriction. OpenClaw did not start the run.`,
    );
  }
  if (
    (promptBuildRestrictsTools &&
      params.cliToolAvailability === undefined &&
      backendResolved.nativeToolMode === "selectable") ||
    shouldMaterializeRuntimePolicy
  ) {
    params = {
      ...params,
      cliToolAvailability: {
        native: params.cliToolAvailability?.native ?? [],
        openClaw: hookFilteredProjectedTools.flatMap(toolPolicyNames),
      },
    };
  }
  params = capCliToolAvailability(
    params,
    promptBuildToolsAllow,
    backendResolved.projectNativeToolAuthority,
  );
  const projectedTools = applyEmbeddedAttemptToolsAllow(
    hookFilteredProjectedTools,
    params.cliToolAvailability?.openClaw,
  );
  params = withCliToolSearch(params, backendResolved.nativeToolSearch, sessionAgentId);
  const projectedToolNames = projectedTools.map((tool) => tool.name);
  const projectedToolAuthorities = new Set(projectedTools.flatMap(toolPolicyNames));
  const hasFileWriteAuthority = (names: Iterable<string>) =>
    [...names].some((name) => ["write", "edit", "apply_patch"].includes(name));
  const projectedWorktreeWrite = hasFileWriteAuthority(projectedToolAuthorities);
  let capturedNativeWorktreeWrite = false;
  const hasNativeWorktreeCreationAuthority = () =>
    params.disableTools !== true && (projectedWorktreeWrite || capturedNativeWorktreeWrite);
  const hasBootstrapFileAccess = resolveCliBootstrapFileAccess({
    backend: backendResolved,
    params,
    managedNativeTools,
    projectedToolNames,
  });
  const bootstrapRouting =
    skipsTurnPrefix || !canTransportSystemPrompt(backendResolved.config)
      ? undefined
      : await resolveWorkspaceBootstrapRouting({
          isWorkspaceBootstrapPending: isWorkspaceBootstrapPendingImpl,
          bootstrapFiles,
          bootstrapFilesProvideAccess: false,
          bootstrapContextRunKind: params.bootstrapContextRunKind,
          trigger: params.trigger,
          sessionKey: params.sessionKey,
          isPrimaryRun: isPrimaryBootstrapRun(params.sessionKey),
          isCanonicalWorkspace: canonicalWorkspace === workspaceDir,
          effectiveWorkspace: workspaceDir,
          resolvedWorkspace: workspaceDir,
          hasBootstrapFileAccess,
        });
  const bootstrapMode = bootstrapRouting?.bootstrapMode ?? "none";
  const includeBootstrapInSystemContext = bootstrapRouting?.includeBootstrapInSystemContext ?? true;
  const contextFiles = includeBootstrapInSystemContext
    ? resolvedContextFiles
    : resolvedContextFiles.filter((file) => !/(^|[\\/])BOOTSTRAP\.md$/iu.test(file.path.trim()));
  const bootstrapFilesForInjectionStats = includeBootstrapInSystemContext
    ? bootstrapFiles
    : bootstrapFiles.filter((file) => file.name !== DEFAULT_BOOTSTRAP_FILENAME);
  const bootstrapInjectionStats = buildBootstrapInjectionStats({
    bootstrapFiles: bootstrapFilesForInjectionStats,
    injectedFiles: contextFiles,
  });
  const { bootstrapAnalysis, bootstrapMaxChars, bootstrapPromptWarning, bootstrapTotalMaxChars } =
    buildBootstrapBudgetState({
      config: params.config,
      agentId: sessionAgentId,
      files: bootstrapInjectionStats,
      seenSignatures: params.bootstrapPromptWarningSignaturesSeen,
      previousSignature: params.bootstrapPromptWarningSignature,
    });
  const bootstrapTruncationNotice = buildBootstrapPromptWarningNotice(bootstrapPromptWarning.lines);
  const nodeSkillWorkshop = nodeWorkshopEnabled
    ? projectedTools.find((tool) => tool.name === "skill_library")
    : undefined;
  const promptTools = bundleMcpEnabled
    ? projectedTools
    : nodeSkillWorkshop
      ? [nodeSkillWorkshop]
      : [];
  const promptToolNames = bundleMcpEnabled
    ? projectedToolNames
    : promptTools.map((tool) => tool.name);
  const nativeFileTools = hasBootstrapFileAccess
    ? (params.cliToolAvailability?.native ?? ["read", "write"])
        .filter((name) => isCliNativeToolCallable(params, name, backendResolved))
        .map(normalizeCliToolName)
        .filter((name) => ["read", "write", "edit", "apply_patch"].includes(name))
    : [];
  const cliMcpSchemaHash =
    bundleMcpEnabled &&
    !nodeExec &&
    canEnforceExactToolAvailability &&
    backendResolved.id !== "claude-cli" &&
    (params.cliMcpStartup || promptToolNames.includes("sessions_spawn"))
      ? hashCliSessionText(JSON.stringify(buildMcpToolSchema(promptTools)))
      : undefined;
  if (params.cliMcpStartup && params.cliMcpStartup.schemaHash !== cliMcpSchemaHash) {
    throw new Error(
      "Cannot resume the CLI requester: its MCP tool definitions or execution host changed",
    );
  }
  const toolAuthorityFingerprint = params.toolAuthorityFingerprint;
  if (promptBuildHookRunner && toolAuthorityFingerprint) {
    params = await admitCliRunParams(params, workspaceResolution.agentId);
  }
  params.assertCurrent?.();
  const messageToolAvailable = promptToolNames.some(
    (name) => normalizeToolPolicyName(name) === "message",
  );
  const resultContentSourceByToolName = new Map(
    promptTools.flatMap((tool) =>
      tool.resultContentSource ? [[tool.name, tool.resultContentSource] as const] : [],
    ),
  );
  const sessionEventSourcePolicy = callerToolAuthority.finalizeSessionEventSourcePolicy(
    params,
    promptBuildToolsAllow,
  );
  const { mcpGrant, projectNativeToolAuthority, exclusiveTools } = mcp.prepareCliMcpGrant(params, {
    context: mcpContextBase,
    tools: projectedTools,
    runtimeToolsAllowPolicy,
    promptBuildRestrictsTools,
    hostOwnedTools,
    nativeAuthorityAllowed: localTurnPrefix,
    projectNativeToolAuthority: backendResolved.projectNativeToolAuthority,
  });
  if (params.cliToolAvailability && projectedTools.some((tool) => boundToolOperations(tool))) {
    params = {
      ...params,
      cliToolAvailability: {
        ...params.cliToolAvailability,
        openClaw: projectedToolNames,
      },
    };
  }
  let activeWorkspaceCapture: ReturnType<typeof activateMcpLoopbackClientGrantCapture> = false;
  const prepareNativeWorktreeWorkspaceBinding = () => {
    if (!mcpLoopbackRuntime || !mcpGrant) {
      throw new Error(
        "This CLI backend cannot bind tools to an isolated workspace. Use OpenClaw’s managed worktree action.",
      );
    }
    if (!activeWorkspaceCapture) {
      throw new Error("Worktree isolation needs an active OpenClaw run. Start a new turn.");
    }
    return activeWorkspaceCapture.prepareWorkspaceBinding();
  };
  const prepareProcessGrant = async (
    runtime: NonNullable<typeof mcpLoopbackRuntime>,
    projection: NonNullable<typeof mcpGrant>,
  ) => {
    const sessionEventSteerEligible =
      !promptBuildRestrictsTools &&
      isSessionEventSteerEligible({
        disableTools: params.disableTools,
        toolsAllow: runtimeToolsAllowPolicy,
        scheduled: params.scheduledToolPolicy !== undefined,
        policy: (await resolveNativeMcpCapabilityProfile()).policy,
      });
    const mcpClient = await mintCliMcpClientGrant(
      { ...params, config: runConfig },
      sessionAgentId,
      {
        ...projection,
        sessionEventSourcePolicy,
        ...(sessionEventSteerEligible ? { sessionEventSteerEligible: true as const } : {}),
        ...(promptBuildRestrictsTools ? { sessionEventSteerNarrowed: true as const } : {}),
        preparedSandbox: mcpProjection.preparedSandbox,
        runtimeOwnerToken: runtime.ownerToken,
        bindQuestionAnswerAuthority: (assertActive) =>
          bindQuestionAnswerAuthorityForSession(projection.context.sessionKey, assertActive),
        ...scopedMcpTools,
        toolAuth: mcpToolAuth,
        turnAudience: mcpProjection.grantAudience,
      },
    );
    const mcpClientGrant = mcpClient.grant;
    const bindMcpClientGrantAdmission = (
      admittedRunContext: NonNullable<RunCliAgentParams["admittedRunContext"]>,
      skillsSnapshot: RunCliAgentParams["skillsSnapshot"],
      skillEnv: SkillEnv | undefined,
    ) => {
      if (
        !bindMcpLoopbackClientGrantAdmission({
          token: mcpClientGrant.token,
          runtimeOwnerToken: runtime.ownerToken,
          admittedRunContext,
          ...(skillsSnapshot?.resolvedSkills?.length || skillsSnapshot?.discoverySkills?.length
            ? { skillsSnapshot }
            : {}),
          skillEnv,
        })
      ) {
        throw new Error("CLI MCP client grant is no longer valid for this admitted run");
      }
    };
    let activeToken = mcpClientGrant.token;
    let activeCapture: ReturnType<typeof activateMcpLoopbackClientGrantCapture> = false;
    const captureNativeAuthority = (names: readonly string[] | null) => {
      capturedNativeWorktreeWrite = false;
      if (!activeCapture || !activeCapture.captureNativeToolAuthority(names)) {
        throw new Error("Native tool authority capture is no longer active.");
      }
      capturedNativeWorktreeWrite = names !== null && hasFileWriteAuthority(names);
    };
    const mcpClientGrantCapture = {
      transportToken: mcpClientGrant.token,
      adoptProcessToken: (processToken: string) => {
        if (activeToken === processToken) {
          return;
        }
        if (
          !transferMcpLoopbackClientGrant({
            sourceToken: mcpClientGrant.token,
            targetToken: processToken,
            runtimeOwnerToken: runtime.ownerToken,
          })
        ) {
          throw new Error("CLI MCP client grant could not transfer onto the live process bearer");
        }
        activeToken = processToken;
      },
      revokeProcessToken: () => {
        capturedNativeWorktreeWrite = false;
        activeWorkspaceCapture = false;
        revokeMcpLoopbackClientGrant(activeToken);
      },
      activate: (
        captureKey: string,
        assertCurrent: () => void,
        getCurrentUserMessages?: OpenClawSharedToolsOptions["getCurrentUserMessages"],
      ) => {
        const activated = activateMcpLoopbackClientGrantCapture({
          token: activeToken,
          runtimeOwnerToken: runtime.ownerToken,
          captureKey,
          userTurnEntryId: params.userTurnTranscriptRecorder?.getAdmissionReceipt()?.entryId,
          getCurrentUserMessages,
          assertCurrent,
        });
        if (!activated) {
          throw new Error("CLI MCP client grant is no longer valid for this Gateway runtime");
        }
        activeCapture = activated;
        activeWorkspaceCapture = activated;
      },
      deactivate: (captureKey: string) => {
        capturedNativeWorktreeWrite = false;
        activeWorkspaceCapture = false;
        deactivateMcpLoopbackClientGrantCapture({
          token: activeToken,
          runtimeOwnerToken: runtime.ownerToken,
          captureKey,
        });
      },
      ...(projectNativeToolAuthority
        ? {
            captureNativeTools: (tools: unknown) => {
              params.assertCurrent?.();
              params.abortSignal?.throwIfAborted();
              captureNativeAuthority(null);
              if (
                !Array.isArray(tools) ||
                !tools.every((name): name is string => typeof name === "string")
              ) {
                throw new Error(
                  "Native runtime reported an invalid tool list; start a fresh session.",
                );
              }
              const selected = params.cliToolAvailability?.native;
              const capabilities = projectNativeToolAuthority(
                selected ? tools.filter((name) => selected.includes(name)) : tools,
              );
              assertNativeCronCreatorCapabilities(capabilities);
              const allowed = nativeWebSearchEnabled
                ? capabilities
                : capabilities.filter((name) => name !== "web_search");
              captureNativeAuthority(allowed);
            },
          }
        : {}),
    };
    return { mcpClientGrantCapture, bindMcpClientGrantAdmission, cleanup: mcpClient.cleanup };
  };
  const mintProcessGrant =
    mcpLoopbackRuntime && mcpGrant
      ? () => prepareProcessGrant(mcpLoopbackRuntime, mcpGrant)
      : undefined;
  let transportCleanup: (() => Promise<void>) | undefined;
  const releaseTransport = async () => {
    const cleanup = transportCleanup;
    transportCleanup = undefined;
    await cleanup?.();
  };
  const cleanupPreparedBackend = sequenceCliCleanups(
    releaseTransport,
    loopbackBundleMcp?.takeCleanup(),
  );
  let cleanupPreparedResources = cleanupPreparedBackend;
  let preparedExecution: PrivateCliBackendPreparedExecution | undefined;
  try {
    const grant = await mintProcessGrant?.();
    const mcpClientGrantCapture = grant?.mcpClientGrantCapture;
    transportCleanup = grant?.cleanup;
    const rawLoopbackServerConfig = mcpLoopbackRuntime
      ? createMcpLoopbackServerConfig(mcpLoopbackRuntime.port, {
          deferTools: Boolean(params.cliToolAvailability?.discovery?.length),
        })
      : undefined;
    const managedLoopback =
      rawLoopbackServerConfig && backendResolved.bundleMcpMode === "claude-config-file";
    const loopbackServerConfig = managedLoopback
      ? applyClaudeManagedMcpTimeout(rawLoopbackServerConfig)
      : rawLoopbackServerConfig;
    const exclusiveMcp = exclusiveTools || bridgeConfiguredMcp;
    const preparedBackend = await prepareCliBundleMcpConfig({
      enabled: bundleMcpEnabled || systemAgentMcpConfig !== undefined,
      mode: backendResolved.bundleMcpMode,
      backend: backendResolved.config,
      workspaceDir,
      config: params.config,
      toolOverrides:
        exclusiveMcp && !systemAgentMcpConfig
          ? { ...params.toolOverrides, mcpServers: undefined, mcpToolsDeny: undefined }
          : params.toolOverrides,
      agentDir,
      exclusiveConfig: systemAgentMcpConfig ?? (exclusiveMcp ? loopbackServerConfig : undefined),
      additionalConfig: exclusiveMcp ? undefined : loopbackServerConfig,
      env: mcpClientGrantCapture
        ? {
            OPENCLAW_MCP_TOKEN: mcpClientGrantCapture.transportToken,
            OPENCLAW_MCP_CLI_CAPTURE_KEY: "",
          }
        : undefined,
      warn: (message) => cliBackendLog.warn(message),
      nativeMcpPolicy:
        !systemAgentMcpConfig && !exclusiveMcp
          ? {
              storeAdmission,
              sessionId: params.sessionId,
              sessionKey: params.sessionKey,
              capabilityProfile: await resolveNativeMcpCapabilityProfile(),
              runtimeToolsAllow: runtimeToolsAllowPolicy,
            }
          : undefined,
    });
    transportCleanup = sequenceCliCleanups(preparedBackend.cleanup, grant?.cleanup);
    const prepareExecutionContext = {
      config: params.config,
      workspaceDir,
      agentDir,
      provider: params.provider,
      modelId,
      ...(params.contextWindow ? { contextWindow: params.contextWindow } : {}),
      contextTokenBudget: contextWindowInfo.tokens,
      thinkingLevel: providerThinkingLevel,
      authProfileId: effectiveAuthProfileId,
      executionMode,
      toolAvailability: params.cliToolAvailability,
      env: preparedBackend.env,
      ...(params.isolatedCompletion
        ? {
            isolatedCompletionCwd: cwd,
            isolatedCompletionModelId: normalizedModel,
            isolatedCompletionPrompt: params.prompt,
            isolatedCompletionSystemPrompt: params.extraSystemPrompt ?? "",
          }
        : {}),
    } satisfies Parameters<NonNullable<typeof backendResolved.prepareExecution>>[0];
    try {
      params.assertCurrent?.();
      const backendPrepareContext = backendAuthPolicy
        ? { ...prepareExecutionContext, authCredential }
        : prepareExecutionContext;
      preparedExecution =
        (await backendResolved.prepareExecution?.(backendPrepareContext)) ?? undefined;
    } catch (error) {
      if (error instanceof CliBackendAuthProfilePreparationError && effectiveAuthProfileId) {
        throw new CliAuthProfilePreparationError({
          message: error.message,
          profileId: effectiveAuthProfileId,
          provider: authStore?.profiles[effectiveAuthProfileId]?.provider ?? params.provider,
          agentDir,
          cause: error,
        });
      }
      throw error;
    }
    const execute = preparedExecution?.executeV2 ?? preparedExecution?.execute;
    const pluginExecutionConsumer = retainCliPluginExecutionConsumer(execute);
    const cleanupExecution = () => preparedExecution?.cleanup?.();
    const preparedBackendCleanup = sequenceCliCleanups(
      pluginExecutionConsumer
        ? () => pluginExecutionConsumer.run(cleanupExecution)
        : preparedExecution?.cleanup && cleanupExecution,
      cleanupPreparedBackend,
      pluginExecutionConsumer && (() => pluginExecutionConsumer.release()),
    );
    cleanupPreparedResources = preparedBackendCleanup;
    params.assertCurrent?.();
    if (params.isolatedCompletion && preparedExecution?.isolatedCompletionEnforced !== true) {
      throw unsupportedIsolatedCompletionError(backendResolved.id);
    }
    if (
      params.cliToolAvailability &&
      backendResolved.toolAvailabilityEnforcement === "prepare-execution" &&
      preparedExecution?.toolAvailabilityEnforced !== true
    ) {
      throw new AgentHarnessToolPolicyError(
        `CLI backend ${backendResolved.id} did not enforce exact per-run tool availability during execution preparation`,
      );
    }
    const executionTarget = resolveCliExecutionTarget({
      params,
      backendId: backendResolved.id,
      execute,
    });
    const { liveSession: _liveSession, ...processPerTurnBackend } = preparedBackend.backend;
    const backend: PreparedCliRunContext["preparedBackend"]["backend"] =
      isSideQuestion || preparedExecution?.singleUseSession
        ? { ...processPerTurnBackend, sessionMode: "none" as const }
        : params.disableCliLiveSession
          ? processPerTurnBackend
          : preparedBackend.backend;
    if (
      params.onCommandStart &&
      backendResolved.config.liveSession &&
      (params.onSuccessfulAuthBinding ||
        !acceptsCliLiveSession({ executionTarget, preparedBackend: { backend } }))
    ) {
      await params.onCommandStart();
      params.abortSignal?.throwIfAborted();
      params.assertCurrent?.();
      params = { ...params, onCommandStart: undefined };
    }
    const skipLocalCredentialEpoch = Boolean(
      backendResolved.authEpochMode === "profile-only" &&
      effectiveAuthProfileId &&
      authCredential &&
      preparedExecution,
    );
    const authIdentity = {
      provider: params.provider,
      agentDir,
      authProfileId: effectiveAuthProfileId,
      skipLocalCredential: skipLocalCredentialEpoch,
    };
    const authEpoch = await resolveCliAuthEpoch(authIdentity);
    const authBindingFingerprint = params.onSuccessfulAuthBinding
      ? await resolveCliAuthBindingFingerprint({
          ...authIdentity,
          config: runConfig,
          resolvedAuth: resolvedProfileAuth,
        })
      : undefined;
    const prepareNativeSkills = async () => {
      const plugin =
        !localTurnPrefix || params.cliToolAvailability !== undefined
          ? { args: [], cleanup: async () => {} }
          : await prepareClaudeCliSkillsPlugin({
              backendId: backendResolved.id,
              skillsSnapshot: params.skillsSnapshot,
            });
      let claimed = false;
      return {
        plugin,
        get claimed() {
          return claimed;
        },
        claim: plugin.args.length
          ? () => {
              if (claimed) {
                return undefined;
              }
              claimed = true;
              return plugin.cleanup;
            }
          : undefined,
      };
    };
    let nativeSkills = await prepareNativeSkills();
    const claudeSkillsPlugin = nativeSkills.plugin;
    cleanupPreparedResources = sequenceCliCleanups(async () => {
      if (!nativeSkills.claimed) {
        await nativeSkills.plugin.cleanup();
      }
    }, preparedBackendCleanup);
    const preparedBackendFinal: PreparedCliRunContext["preparedBackend"] = {
      ...preparedBackend,
      ...(backendAuthPolicy &&
      effectiveAuthProfileId &&
      savedAuthProfileIds.has(effectiveAuthProfileId)
        ? { prepareCredentialUse: createCliCredentialUseCheck(effectiveAuthProfileId, agentDir) }
        : {}),
      backend,
      ...(preparedExecution?.clearEnv ? { resetEnv: preparedExecution.clearEnv } : {}),
      ...(params.skillsSnapshot && !params.controlOperation
        ? {
            skillEnv: resolveSkillEnvFromSnapshot({
              snapshot: params.skillsSnapshot,
              config: runConfig,
            }),
          }
        : {}),
      backendPreparedEnv: preparedExecution?.env,
      claimLiveSessionResources: nativeSkills.claim,
      secretInput: preparedExecution?.secretInput,
      mcpClientGrantCapture,
      cleanup: cleanupPreparedResources,
    };
    if (preparedExecution?.env && Object.keys(preparedExecution.env).length > 0) {
      preparedBackendFinal.env = { ...preparedBackend.env, ...preparedExecution.env };
    }
    if (preparedBackend.beforeExecution || preparedExecution?.beforeExecution) {
      preparedBackendFinal.beforeExecution = async () => {
        await preparedBackend.beforeExecution?.();
        await preparedExecution?.beforeExecution?.();
      };
    }
    const promptToolNamesHash = bundleMcpEnabled
      ? hashCliSessionText(
          JSON.stringify(
            promptToolNames.filter((name) => !CALLER_SURFACE_TOOL_NAMES.has(name)).toSorted(),
          ),
        )
      : undefined;
    const carriesSystem = canTransportSystemPrompt(backend);
    const boundHook =
      executionTarget.kind !== "plugin" &&
      carriesSystem &&
      (backend.systemPromptWhen ?? "first") === "first"
        ? promptBuildHookResult
        : undefined;
    // Compact and fork may replay an older native prefix. Do not acknowledge a
    // profile change until an ordinary turn can actually deliver it.
    const extraSystemPromptHash =
      isControlOperation && params.cliSessionBinding
        ? params.cliSessionBinding.extraSystemPromptHash
        : resolveCliBootstrapPromptHash({
            promptContribution: carriesSystem ? promptContribution : undefined,
            baseHash: resolveCliToolAvailabilityHash(
              boundHook?.systemPrompt?.trim() ? undefined : baseExtraSystemPromptHash,
              params.cliMcpStartup?.implicit ? undefined : params.cliToolAvailability,
            ),
            bootstrapMode,
            hookResult: boundHook,
            bootstrapTruncationNotice:
              executionTarget.kind === "plugin" || carriesSystem
                ? bootstrapTruncationNotice
                : undefined,
            untransportedBindingHash:
              executionTarget.kind !== "plugin" && !carriesSystem
                ? params.cliSessionBinding?.extraSystemPromptHash
                : undefined,
            contextFiles,
          });
    const ignoreCliSessionCandidate = backend.sessionMode === "none";
    let reusableCliSession: CliReusableSession = { mode: "none" };
    if (!ignoreCliSessionCandidate) {
      const binding = params.cliSessionBinding;
      const controlSessionId = isControlOperation
        ? binding?.sessionId?.trim() || params.cliSessionId?.trim()
        : undefined;
      if (controlSessionId) {
        reusableCliSession = { mode: "reuse", sessionId: controlSessionId };
      } else if (binding) {
        reusableCliSession = resolveCliSessionReuse({
          binding,
          authProfileId: effectiveAuthProfileId,
          authEpoch,
          authEpochVersion: CLI_AUTH_EPOCH_VERSION,
          extraSystemPromptHash,
          messageToolPolicyHash,
          promptToolNamesHash,
          cwdHash,
          mcpConfigHash: preparedBackendFinal.mcpConfigHash,
          mcpResumeHash: preparedBackendFinal.mcpResumeHash,
        });
        if (reusableCliSession.mode === "reuse-with-drift" && !carriesSystem) {
          reusableCliSession = { mode: "invalidate", invalidatedReason: "system-prompt" };
        }
      } else if (params.cliSessionId) {
        reusableCliSession = { mode: "reuse", sessionId: params.cliSessionId };
      }
    }
    const candidateId = resolveCliSessionId(reusableCliSession)?.trim();
    let managedClaudeLiveSessionGeneration: string | undefined;
    if (candidateId && localClaude && !isControlOperation) {
      const transcript = {
        sessionId: candidateId,
        workspaceDir: cwd,
        env: resolveCliChildEnv(preparedBackendFinal).env,
      };
      if (await claudeCliSessionTranscriptHasContent(transcript)) {
        if (
          await claudeCliSessionTranscriptHasOrphanedToolUse({
            ...transcript,
            throughCheckpointId: params.forkCliSessionOnResume
              ? params.cliSessionResumeAt
              : undefined,
          })
        ) {
          reusableCliSession = { mode: "invalidate", invalidatedReason: "orphaned-tool-use" };
        }
      } else {
        if (
          backendResolved.id === "claude-cli" &&
          backend.liveSession === "claude-stdio" &&
          backend.output === "jsonl" &&
          backend.input === "stdin"
        ) {
          managedClaudeLiveSessionGeneration = getCliLiveSessionGeneration({
            backendId: backendResolved.id,
            agentId: workspaceResolution.agentId,
            sessionId: params.sessionId,
            sessionKey: params.sessionKey,
          });
        }
        if (!managedClaudeLiveSessionGeneration) {
          reusableCliSession = { mode: "invalidate", invalidatedReason: "missing-transcript" };
        }
      }
    }
    const reusableCliSessionId = resolveCliSessionId(reusableCliSession);
    const invalidatedReason =
      reusableCliSession.mode === "invalidate" ? reusableCliSession.invalidatedReason : undefined;
    if (invalidatedReason) {
      cliBackendLog.info(
        `cli session reset: provider=${params.provider} reason=${invalidatedReason}`,
      );
    }
    const { openClawReferences, preparedSkills } = await prepareCliPromptSources({
      run: params,
      workspaceDir,
      cwd,
      agentId: sessionAgentId,
      skipTurnPreparation: skipsTurnPrefix,
      skipSkills: nodeClaudePlacement || claudeSkillsPlugin.args.length > 0,
      moduleUrl: import.meta.url,
    });
    const promptRoute = resolveSessionPromptRoute(params.sessionEntry?.delivery, {
      channel: params.messageChannel ?? params.messageProvider,
      accountId: params.agentAccountId,
      requester: params,
      chatType: runtimeChatType,
    });
    const { runtimeChannel, runtimeCapabilities, customInlineButtonHint, messageToolHints } =
      resolveRuntimeChannelPromptContext({
        ...promptRoute,
        cfg: params.config,
        channel: skipsTurnPrefix ? undefined : promptRoute.channel,
      });
    const operatorAuthority = readRunOperatorAuthority(params);
    const skipsSystemPromptBuild = skipsTurnPrefix || forkPrompt !== undefined;
    const builtSystemPrompt = isSideQuestion
      ? extraSystemPrompt
      : skipsSystemPromptBuild
        ? (forkPrompt?.systemPrompt ?? "")
        : await prepareCliSystemPrompt({
            promptContribution,
            preparedTtsPreferences: params.preparedTtsPreferences,
            preparedSessionEntry: params.sessionEntry,
            requester: {
              operatorAuthority,
              senderIsOwner: params.senderIsOwner,
              operationalRunInstance: (params.admittedRunContext ?? params.preparedRunAdmission)
                ?.operationalRunInstance,
            },
            workspaceDir,
            cwd,
            config: params.config,
            extraSystemPrompt: persistentExtraSystemPrompt,
            sourceReplyDeliveryMode: bindingSourceReplyDeliveryMode,
            requireExplicitMessageTarget: bindingRequireExplicitMessageTarget,
            silentReplyPromptMode: params.silentReplyPromptMode,
            runtimeChannel,
            runtimeChatType: promptRoute.chatType,
            runtimeCapabilities,
            customInlineButtonHint,
            messageToolHints,
            ownerNumbers: params.ownerNumbers,
            docsPath: openClawReferences.docsPath ?? undefined,
            docsPathCandidates: openClawReferences.docsCandidates,
            sourcePath: openClawReferences.sourcePath ?? undefined,
            skillsPrompt: preparedSkills.prompt,
            tools: promptTools,
            capabilityToolNames: [...promptToolNames, ...nativeFileTools],
            nativeWebSearchAvailable:
              nativeWebSearchEnabled &&
              params.disableTools !== true &&
              (params.cliToolAvailability?.native ?? []).some(
                (name) =>
                  backendResolved.projectNativeToolAuthority?.([name]).includes("web_search") &&
                  isCliNativeToolCallable(params, name, backendResolved),
              ),
            scheduledExecTarget: params.scheduledToolPolicy?.execTarget,
            contextFiles,
            bootstrap: bootstrapRouting,
            bootstrapTruncationNotice,
            modelDisplay,
            agentId: sessionAgentId,
            sessionKey: params.sessionKey,
            sessionId: params.sessionId,
            execOverrides: params.execOverrides,
            provider: params.provider,
            modelId,
          });
    let systemPrompt = !skipsSystemPromptBuild
      ? (backendResolved.transformSystemPrompt?.({
          config: params.config,
          workspaceDir,
          provider: params.provider,
          modelId,
          modelDisplay,
          agentId: sessionAgentId,
          systemPrompt: builtSystemPrompt,
          openClawMcpToolNames: systemAgentMcpConfig
            ? ["openclaw"]
            : bundleMcpEnabled
              ? projectedToolNames
              : [],
        }) ?? builtSystemPrompt)
      : builtSystemPrompt;
    const freshFork = !reusableCliSessionId && sessionEntryForkedFromParent(params.sessionEntry);
    const preparingFork = freshFork || params.forkCliSessionOnResume;
    const allowRawTranscriptReseed =
      backendResolved.config.reseedFromRawTranscriptWhenUncompacted === true || freshFork;
    const historyParams = (params = await admitCliRunParams(params, workspaceResolution.agentId));
    const historyIdentity = { credential: authCredential, preparedBackend: preparedBackendFinal };
    const forkSource =
      isClaudeCli && params.sessionManager ? params.cliForkHistorySource : undefined;
    const cliHistoryAdmission = !isSideQuestion
      ? await admitCliHistoryAccount(historyParams, historyIdentity, forkSource)
      : undefined;
    if (
      forkSource &&
      !cliHistoryAdmission?.replaysHistory &&
      (params.controlOperation !== "fork" || params.enforceKnownForkAccount)
    ) {
      throw new Error(CLI_FORK_HISTORY_REFUSAL);
    }
    const rawTranscriptReseedReason = !(params.sessionManager || cliHistoryAdmission?.target)
      ? "auth-unknown"
      : reusableCliSessionId
        ? "session-expired"
        : (invalidatedReason ?? (ignoreCliSessionCandidate ? "stateless" : "missing-transcript"));
    const privateContext = executionTarget.kind === "plugin";
    const claudeForkHistory =
      preparingFork &&
      localClaude &&
      cliHistoryAdmission?.replaysHistory &&
      params.cliSessionBinding &&
      (params.cliSessionBinding.forkNextResume || localFork) &&
      params.cliSessionResumeAt
        ? {
            projectsDir: resolveClaudeCliProjectsDir(
              undefined,
              resolveCliChildEnv(preparedBackendFinal).env,
            ),
            cliSessionId: params.cliSessionBinding.sessionId,
            throughCheckpointId: params.cliSessionResumeAt,
          }
        : undefined;
    const sessionPromptContext = includeTurnContext
      ? await loadCliSessionPromptContext({
          ...params,
          allowRawTranscriptReseed,
          // Claude only; a context engine owns its own selection.
          switchRoute:
            isClaudeCli &&
            (params.contextEngineLogicalTurnLease?.engine.info.id ??
              runConfig.plugins?.slots?.contextEngine ??
              "legacy") === "legacy"
              ? `${params.provider}/${modelId}`
              : undefined,
          contextTokens: contextWindowInfo.tokens,
          config: runConfig,
          rawTranscriptReseedReason,
          nativeSessionId: reusableCliSessionId,
          claudeForkHistory,
          forkRequesterUserEntryId: cliHistoryAdmission?.forkRequesterUserEntryId,
          liveForkRequester: cliHistoryAdmission?.liveForkRequester,
          recoverForkImages:
            (Boolean(forkSource) &&
              !reusableCliSessionId &&
              !cliHistoryAdmission?.forkRequesterUserEntryId &&
              privateContext) ||
            (freshFork && executionTarget.kind === "process"),
          forkImageInput:
            (preparingFork ||
              (!reusableCliSessionId && cliHistoryAdmission?.forkRequesterUserEntryId)) &&
            privateContext
              ? { workspaceDir, config: runConfig }
              : undefined,
          tools: promptTools,
        })
      : undefined;
    const shouldPrepareOpenClawHistoryPrompt =
      !skipsTurnPreparation && (!reusableCliSessionId || allowRawTranscriptReseed);
    const authorizedPromptBuildResult = await runCliAuthorizedPromptBuild({
      hookRunner: promptBuildHookRunner,
      admitted: historyParams,
      toolAuthorityFingerprint,
      hookCtx: promptBuildHookContext,
      projectMemoryBudget,
      messages: async () =>
        (openClawHistoryMessages ??= await loadCliSessionHistoryMessages(params)),
      activeToolNames: promptToolNames,
      invalidatedReason,
      nativeSessionId: reusableCliSessionId,
      history: {
        replayed: Boolean(
          sessionPromptContext?.resumeContext ||
          (!reusableCliSessionId && sessionPromptContext?.reseedMessages.length),
        ),
        gapNotice: Boolean(sessionPromptContext?.sessionGapContext),
      },
    });
    params.assertCurrent?.();
    // Private completions carry their own instructions; automatic-delivery guidance contradicts them.
    const effectiveReplyGuidance =
      includeTurnContext && (!params.privateCompletion || messageToolOwnsVisibleReply(params))
        ? buildCliVisibleReplyGuidance(params, {
            messageToolAvailable,
            requireExplicitMessageTarget,
          })
        : undefined;
    const finalizedTranscriptPrompt =
      (params.finalizePromptForResolvedTools ||
        sessionPromptContext?.durableContext ||
        sessionPromptContext?.sessionGapContext ||
        sessionPromptContext?.resumeContext ||
        effectiveReplyGuidance) &&
      params.transcriptPrompt === undefined
        ? params.prompt
        : params.transcriptPrompt;
    let promptContext: CliBackendPromptContext | undefined;
    let admitsModelProfile = false;
    let promptForHooks: string | undefined;
    let preparedPrompt = prepareCliToolResolvedPrompt(params, messageToolAvailable, preparedSkills);
    let historyPromptCurrentTurn = preparedPrompt;
    if (skipsTurnPreparation && !skipsSystemPromptBuild) {
      systemPrompt =
        splitCliRuntimeFacts(systemPrompt, {
          backendId: backendResolved.id,
          privateContext,
        })?.remainingPrompt ?? systemPrompt;
    } else if (!skipsTurnPreparation) {
      const current = buildCliCurrentPrompt(params, reusableCliSession, {
        ...sessionPromptContext,
        privateContext,
      });
      ({
        prompt: preparedPrompt,
        systemPrompt,
        admitsModelProfile,
        promptContext,
        promptForHooks,
      } = await prepareCliTurnPromptContext({
        promptContribution,
        extraSystemPrompt: includeTurnContext ? extraPrompt.persistent : undefined,
        configuredTimezone: runConfig.agents?.defaults?.userTimezone,
        userMessage: params.userTurnTranscriptRecorder?.message,
        prompt: preparedPrompt,
        systemPrompt,
        privateContext,
        backendId: backendResolved.id,
        runtimeFactsInTurn: params.runtimeFactsInTurn,
        deliveryGuidance: effectiveReplyGuidance,
        hookResult: promptBuildHookResult,
        prependContext: [
          current.prependContext,
          sessionPromptContext?.durableContext,
          promptBuildHookResult?.prependContext,
          authorizedPromptBuildResult?.prependContext,
        ],
        requesterProfileId: operatorAuthority?.profileId,
        capabilityToolNames: new Set(promptToolNames),
        sessionKey: params.sessionKey,
        agentId: sessionAgentId,
        cfg: runConfig,
        execOverrides: params.execOverrides,
        sessionEntry: params.sessionEntry,
        bashElevated: params.bashElevated,
        backend,
        isNewSession:
          !reusableCliSessionId?.trim() || reusableCliSession.mode === "reuse-with-drift",
        thinkLevel: params.thinkLevel,
        nativeDelegationTools: keptManagedNativeTools(managedNativeTools, params, backendResolved),
        runtimeContextFragments: extraPrompt.turn
          ? [
              ...(params.runtimeContextFragments ?? []),
              buildCurrentTurnInstructions(extraPrompt.turn),
            ]
          : params.runtimeContextFragments,
        sessionTarget: params.isolatedCompletion ? undefined : cliHistoryAdmission?.target,
        context: [promptBuildHookResult?.appendContext, authorizedPromptBuildResult?.appendContext],
      }));
      params.assertCurrent?.();
      params.abortSignal?.throwIfAborted();
      const preferResumableText =
        params.currentInboundEventKind === "room_event" && Boolean(reusableCliSessionId);
      historyPromptCurrentTurn = current.renderPrompt(preparedPrompt);
      preparedPrompt = preferResumableText
        ? current.renderPrompt(preparedPrompt, true)
        : historyPromptCurrentTurn;
      if (promptForHooks !== undefined) {
        promptForHooks = current.renderPrompt(promptForHooks, preferResumableText);
      }
    }
    const quoted = historyPromptCurrentTurn.replace(/["\\$`!]/gu, "$&$&").replace(/['@]/gu, "0000");
    const room = Math.floor((114_000 - Buffer.byteLength(quoted)) / 4);
    const historyInput = shouldPrepareOpenClawHistoryPrompt
      ? await prepareCliSessionHistoryInput({
          messages: sessionPromptContext?.reseedMessages ?? [],
          forkRequesterImageUrls: sessionPromptContext?.forkRequesterImageUrls,
          preferRecentImageTurns: backendResolved.id === "google-gemini-cli",
          prompt: historyPromptCurrentTurn,
          maxHistoryChars:
            backendResolved.id === "google-gemini-cli"
              ? Math.min(resolveAutoCliSessionReseedHistoryChars(contextWindowInfo.tokens), room)
              : autoReseedHistoryChars,
          escapeFileReferences: backendResolved.config.imageArg === "@",
          workspaceDir,
          config: runConfig,
          abortSignal: params.abortSignal,
        })
      : undefined;
    systemPrompt = skipsSystemPromptBuild
      ? systemPrompt
      : finalizeCliSystemPrompt(systemPrompt, { modelDisplay, backendResolved, params });
    if (sessionPromptContext?.resumeContext) {
      promptForHooks = composeCliPromptContext(promptForHooks ?? preparedPrompt, {
        prependContext: sessionPromptContext.resumeContext,
      });
    }
    const systemPromptReport = buildSystemPromptReport({
      source: "run",
      modelProfile: admitsModelProfile ? profile?.modelProfile : undefined,
      generatedAt: Date.now(),
      sessionId: params.sessionId,
      sessionKey: params.sessionKey,
      provider: modelProvider,
      model: modelId,
      workspaceDir,
      bootstrapMaxChars,
      bootstrapTotalMaxChars,
      bootstrapTruncation: buildBootstrapTruncationReportMeta({
        analysis: bootstrapAnalysis,
        warning: bootstrapPromptWarning,
      }),
      sandbox: { mode: "off", sandboxed: false },
      systemPrompt,
      injectedWorkspaceFiles: bootstrapInjectionStats,
      skillsPrompt: preparedSkills.prompt,
      tools: promptTools,
      currentTurn: {
        ...(params.currentInboundEventKind ? { kind: params.currentInboundEventKind } : {}),
        promptChars: preparedPrompt.length,
        runtimeContextChars: [promptContext?.prependContext, promptContext?.appendContext]
          .filter(Boolean)
          .join("\n\n").length,
      },
    });
    let preparedEngine: Awaited<ReturnType<typeof prepareCliContextEngine>> | undefined;
    let contextEngine: PreparedCliRunContext["contextEngine"];
    if (!skipsTurnPreparation) {
      const host = buildGenericCliContextEngineHostSupport({
        backendId: backendResolved.id,
        capabilities: backendResolved.contextEngineHostCapabilities,
      });
      preparedEngine = await prepareCliContextEngine({
        run: params,
        config: runConfig,
        agentDir: resolveAgentDir(runConfig, sessionAgentId),
        workspaceDir,
        host,
      });
      cleanupPreparedResources = sequenceCliCleanups(
        preparedEngine.cleanup,
        cleanupPreparedResources,
      );
      if (preparedEngine.engine.info.id !== "legacy") {
        contextEngine = preparedEngine.engine;
        assertContextEngineHostSupport({ contextEngine, operation: "agent-run", host });
      }
    }
    const hadSessionFile = !skipsTurnPreparation && (await hasCliSessionTranscript(params));
    const preparedParams = await admitCliRunParams(
      {
        ...params,
        config: runConfig,
        prompt: preparedPrompt,
        imagePrompt: params.imagePrompt ?? params.prompt,
        transcriptPrompt: finalizedTranscriptPrompt,
        ...(requireExplicitMessageTarget ? { requireExplicitMessageTarget: true } : {}),
      },
      workspaceResolution.agentId,
    );
    grant?.bindMcpClientGrantAdmission(
      preparedParams.admittedRunContext,
      preparedSkills.skillsSnapshot,
      preparedBackendFinal.skillEnv,
    );
    if (!isControlOperation) {
      recordAdmittedModelRoutingDecision({
        admittedRunContext: preparedParams.admittedRunContext,
        abortSignal: preparedParams.abortSignal,
        requestedProvider:
          params.modelRoutingProvenance?.requestedProvider ??
          params.modelProvider ??
          params.provider,
        requestedModel: params.modelRoutingProvenance?.requestedModel ?? params.model ?? "default",
        selectedProvider: params.modelProvider ?? params.provider,
        selectedModel: normalizedModel,
        selectionMode: requestedAuthProfileId ? "explicit" : "automatic",
        credentialProfileId: effectiveAuthProfileId,
        fallbackSelected: params.modelRoutingProvenance?.stage === "fallback",
        fallbackReason: params.modelRoutingProvenance?.fallbackReason,
      });
    }
    const contextHandoff = shouldPrepareOpenClawHistoryPrompt
      ? sessionPromptContext?.contextHandoff
      : undefined;
    const prepared: PreparedCliRunContext = {
      params: preparedParams,
      ...(contextHandoff && { contextHandoff }),
      memoryScribe,
      memoryImportTools: memoryScribe?.sources ? projectedTools : undefined,
      bindQuestionAnswerAuthority,
      sessionEventSourcePolicy,
      effectiveAuthProfileId,
      ...(authStore ? { authProfileStore: authStore } : {}),
      agentDir,
      started,
      startedMonotonicMs,
      workspaceDir,
      cwd,
      backendResolved,
      hostOwnedTools,
      hasNativeWorktreeCreationAuthority,
      prepareNativeWorktreeWorkspaceBinding,
      mcpSkillReadContext: preparedSkills.usagePaths
        ? { skillUsagePaths: preparedSkills.usagePaths }
        : { skillsSnapshot: preparedSkills.skillsSnapshot ?? params.skillsSnapshot },
      ...(turnAudience.memoryAudience ? { memoryAudience: turnAudience.memoryAudience } : {}),
      preparedBackend: preparedBackendFinal,
      ...((mintProcessGrant && preparedBackend.renderRecoveryOverlay) || nativeSkills.claim
        ? {
            prepareRecoveryProcess: AsyncLocalStorage.bind(async () => {
              preparedParams.assertCurrent?.();
              preparedParams.abortSignal?.throwIfAborted();
              let processBackend = preparedBackendFinal;
              if (mintProcessGrant && preparedBackend.renderRecoveryOverlay) {
                await runCliCleanup(
                  preparedParams,
                  "cli-recovery-transport",
                  releaseTransport,
                  "required",
                );
                const replacement = await mintProcessGrant();
                transportCleanup = replacement.cleanup;
                replacement.bindMcpClientGrantAdmission(
                  preparedParams.admittedRunContext,
                  preparedSkills.skillsSnapshot,
                  preparedBackendFinal.skillEnv,
                );
                const capture = replacement.mcpClientGrantCapture;
                const overlay = await preparedBackend.renderRecoveryOverlay(capture.transportToken);
                transportCleanup = sequenceCliCleanups(overlay.cleanup, replacement.cleanup);
                processBackend = {
                  ...preparedBackendFinal,
                  backend: overlay.backend,
                  env: { ...preparedBackendFinal.env, OPENCLAW_MCP_TOKEN: capture.transportToken },
                  prepareCaptureAttempt: overlay.prepareCaptureAttempt,
                  mcpClientGrantCapture: capture,
                };
              }
              if (nativeSkills.claimed) {
                nativeSkills = await prepareNativeSkills();
              }
              return {
                preparedBackend: {
                  ...processBackend,
                  closeLiveSession: undefined,
                  claimLiveSessionResources: nativeSkills.claim,
                },
                claudeSkillsPlugin: nativeSkills.plugin,
              };
            }),
          }
        : {}),
      ...(managedLoopback ? { managedMcpToolTimeoutMs: CLAUDE_MANAGED_MCP_TIMEOUT_MS } : {}),
      executionTarget,
      ...(pluginExecutionConsumer ? { pluginExecutionConsumer } : {}),
      reusableCliSession,
      contextEngineConfig: runConfig,
      modelId,
      normalizedModel,
      providerThinkingLevel,
      contextWindowInfo,
      systemPrompt,
      systemPromptReport,
      toolNames: promptTools.filter(isAgentToolExecutionAvailable).map((tool) => tool.name),
      cliMcpCatalog: cliMcpSchemaHash
        ? { schemaHash: cliMcpSchemaHash, toolsAllow: promptTools.flatMap(toolPolicyNames) }
        : undefined,
      claudeSkillsPlugin,
      ...(cliHistoryAdmission ? { cliHistoryAdmission } : {}),
      claudeForkHistory,
      freshForkRetry:
        historyInput && sessionPromptContext?.recoverFork
          ? { prompt: historyPromptCurrentTurn, recover: sessionPromptContext.recoverFork }
          : undefined,
      resumeContext: sessionPromptContext?.resumeContext,
      freshForkImageContext: sessionPromptContext?.freshForkImageContext,
      forkReplay: sessionPromptContext?.forkReplay,
      forkImages: sessionPromptContext?.forkImages,
      forkImageSources: sessionPromptContext?.forkImageSources,
      transcriptCursor: sessionPromptContext?.transcriptCursor,
      authEpoch,
      authBindingFingerprint,
      ...(skipLocalCredentialEpoch ? { authBindingSkipsLocalCredential: true as const } : {}),
      authEpochVersion: CLI_AUTH_EPOCH_VERSION,
      extraSystemPromptHash,
      messageToolPolicyHash,
      promptToolNamesHash,
      ...(resultContentSourceByToolName.size > 0 ? { resultContentSourceByToolName } : {}),
      cwdHash,
      ...(bundleMcpEnabled ? { mcpDeliveryCapture: true as const } : {}),
      hadSessionFile,
      ...(preparedEngine
        ? {
            contextEngine,
            deferContextEngineDisposalUntil: preparedEngine.deferDisposalUntil,
            contextEngineTurnPrompt: params.transcriptPrompt ?? params.prompt,
            ...(managedClaudeLiveSessionGeneration
              ? { requiredClaudeLiveSessionGeneration: managedClaudeLiveSessionGeneration }
              : {}),
            ...(promptContext ? { promptContext } : {}),
            ...(promptForHooks !== undefined ? { promptForHooks } : {}),
            ...(nodeSkillWorkshop ? { nodeSkillWorkshop } : {}),
            ...historyInput,
          }
        : {}),
    };
    const resources = callerToolAuthorityResources.move();
    preparedBackendFinal.cleanup = sequenceCliCleanups(cleanupPreparedResources, () =>
      resources.dispose(),
    );
    return prepared;
  } catch (err) {
    return await throwCliPreparationFailure(params, err, cleanupPreparedResources);
  }
}
