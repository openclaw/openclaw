import { AsyncLocalStorage } from "node:async_hooks";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { messageToolOwnsVisibleReply } from "../../auto-reply/source-reply-delivery-mode.js";
import { getRuntimeConfig } from "../../config/config.js";
import { canonicalizeMainSessionAlias } from "../../config/sessions/main-session.js";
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
import { resolveUserPath } from "../../utils.js";
import { readRunOperatorAuthority } from "../admitted-run-context.js";
import { hasAgentRosterProperty, resolveAgentWorkspaceDir } from "../agent-scope-config.js";
import { resolveAgentDir, resolveSessionAgentIds } from "../agent-scope.js";
import { isAgentToolRunPolicyDenied } from "../agent-tool-availability.js";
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
import {
  resolvePromptBuildHookResult,
  type ResolvedPromptBuildHookResult,
} from "../embedded-agent-runner/run/attempt-prompt-helpers.js";
import {
  applyEmbeddedAttemptToolsAllow,
  mergeForcedEmbeddedAttemptToolsAllow,
} from "../embedded-agent-runner/run/attempt-tool-construction-plan.js";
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
import { buildSystemPromptReport } from "../system-prompt-report.js";
import { boundToolOperations, toolPolicyNames } from "../tool-operation-identity.js";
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
import { withBundleMcpEventSourceReach } from "./bundle-mcp-event-source.js";
import { prepareCliBundleMcpConfig, resolveCliNativeWebSearchEnabled } from "./bundle-mcp.js";
import { prepareClaudeCliSkillsPlugin } from "./claude-skills-plugin.js";
import { runCliCleanup, sequenceCliCleanups, throwCliPreparationFailure } from "./cleanup.js";
import { resolveBundledCliBackendAuthPolicy } from "./cli-backend-auth-policy.js";
import { getCliLiveSessionGeneration } from "./cli-live-session-registry.js";
import { resolveCliSessionId } from "./cli-run-recovery.js";
import { prepareCliContextEngine } from "./context-engine-turn.js";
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
  /** Ring-zero tool transport supplied only by the OpenClaw orchestrator. */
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
  let params = inputParams.config ? inputParams : { ...inputParams, config: getRuntimeConfig() };
  const cliSessionResumeAt =
    params.cliSessionResumeAt ?? params.cliSessionBinding?.resumeCheckpointId;
  if (cliSessionResumeAt !== params.cliSessionResumeAt) {
    params = { ...params, cliSessionResumeAt };
  }
  if (params.sessionManager) {
    // Caller-owned memory is authoritative even when empty. Correlation and native
    // bindings survive; borrowed durable paths, writers, and turn leases do not.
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
  const runConfig = params.config!;
  const sessionOwner = normalizeAgentId(
    parseAgentSessionKey(params.sessionKey)?.agentId ||
      params.agentId?.trim() ||
      LEGACY_IMPLICIT_AGENT_ID,
  );
  // Direct CLI-runner callers predate roster-aware ownership. Adapt that SDK
  // input only for strict workspace admission; keep the original config object
  // for backend hooks, sandboxing, and context-engine identity contracts.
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
  // Recovery retry budgets measure elapsed time; keep a monotonic anchor so a
  // wall-clock correction cannot shorten or extend an operator-configured timeout.
  const executionMode = params.executionMode ?? "agent";
  const isSideQuestion = executionMode === "side-question";
  const isControlOperation = params.controlOperation !== undefined;
  // Control bytes must reach the resumed backend without turn hooks, prompts,
  // tools, MCP, skills, or context-engine setup changing their execution.
  const skipsTurnPreparation = isSideQuestion || isControlOperation;
  // Manual compaction resumes the session's cached native transcript, so it keeps the turn's
  // request prefix (tool selection, MCP tool list, system prompt) for the provider cache to
  // hit; hooks, history, context engine and prompt bytes stay skipped, and its MCP grant
  // refuses every call. Node-placed Claude strips those transports, so it keeps skipping.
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
    // Native questions and MCP tools share explicit aliases; absent native keys stay sessionless.
    params = {
      ...params,
      sessionKey: canonicalizeMainSessionAlias({
        cfg: runConfig,
        agentId: workspaceResolution.agentId,
        sessionKey: suppliedSessionKey,
      }),
    };
  }
  // Every prompt/history read must observe prior deferred rewrites. Caller-owned
  // memory remains independent of durable work sharing its correlation key.
  if (!params.isolatedCompletion && !isControlOperation && !params.sessionManager) {
    await waitForSessionMaintenance(params.sessionKey ?? params.sessionId);
  }
  const policySessionKey = params.runtimePolicySessionKey ?? params.sessionKey;
  // Capture the requester before admission replaces agentId with the execution owner.
  const policyAgentId = resolveSessionAgentIds({
    sessionKey: policySessionKey,
    config: runConfig,
    fallbackAgentId: params.runtimePolicySessionKey ? params.agentId : workspaceResolution.agentId,
  }).sessionAgentId;
  const cwd = params.cwd ? resolveUserPath(params.cwd) : workspaceDir;
  const cwdHash = hashCliSessionText(cwd);

  // params.agentId may identify a distinct runtime-policy requester. Backend
  // config and managed process reuse must key from the resolved session owner.
  const backendResolved = resolveCliBackendConfig(params.provider, params.config, {
    agentId: workspaceResolution.agentId,
  });
  if (!backendResolved) {
    throw new Error(`Unknown CLI backend: ${params.provider}`);
  }
  params = prepareCliRunModelAuthority(params);
  const backendAuthPolicy = resolveBundledCliBackendAuthPolicy(backendResolved.id);
  const canEnforceExactToolAvailability = cliBackendSupportsExactToolAvailability(backendResolved);
  using callerToolAuthorityResources = new DisposableStack();
  const callerToolAuthority = callerToolAuthorityResources.use(
    captureCliRunToolAuthority(params, {
      agentId: workspaceResolution.agentId,
      workspaceDir,
      cwd,
    }),
  );
  const finishPreparation = (prepared: PreparedCliRunContext): PreparedCliRunContext => {
    const resources = callerToolAuthorityResources.move();
    prepared.preparedBackend.cleanup = sequenceCliCleanups(prepared.preparedBackend.cleanup, () =>
      resources.dispose(),
    );
    return prepared;
  };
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
      nativeTools: params.cliToolAvailability?.native,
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
  const internalParams = params as RunCliAgentPrepareParams;
  params.assertCurrent?.();
  params.abortSignal?.throwIfAborted();
  if (nodeClaudePlacement && params.cliToolAvailability) {
    // Only the personal library has an invocation-bound node callback adapter.
    params = {
      ...params,
      cliToolAvailability: {
        native: params.cliToolAvailability.native,
        openClaw: params.cliToolAvailability.openClaw.filter((name) => name === "skill_library"),
      },
    };
  }
  if (params.cliToolAvailability !== undefined && !canEnforceExactToolAvailability) {
    // Cron persists this verbatim and failure alerts truncate at 200 characters,
    // so keep the upgrade recovery and fail-closed outcome compact.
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
  const { sessionAgentId } = resolveSessionAgentIds({
    sessionKey: params.sessionKey,
    config: params.config,
    agentId: sessionOwner,
  });
  const agentDir = params.agentDir ?? resolveAgentDir(params.config ?? {}, sessionAgentId);
  const requestedAuthProfileId = params.authProfileId?.trim() || undefined;
  let effectiveAuthProfileId =
    requestedAuthProfileId ?? backendResolved.defaultAuthProfileId?.trim() ?? undefined;
  let authStore: AuthProfileStore | undefined;
  let resolvedProfileAuth: ResolvedProviderAuth | undefined;
  const loadScopedAuthStore = (options: { profileId?: string } = {}) => {
    params.assertCurrent?.();
    return loadAuthProfileStoreForRuntimeAsync(agentDir, {
      readOnly: true,
      profileId: options.profileId,
      externalCli: externalCliDiscoveryForProviderAuth({
        cfg: params.config,
        provider: params.provider,
        ...(options.profileId ? { profileId: options.profileId } : {}),
      }),
    });
  };
  if (effectiveAuthProfileId) {
    authStore = await loadScopedAuthStore({ profileId: effectiveAuthProfileId });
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
  // A later removal must not exempt the credential already copied for this turn.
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
  // Claude owns its native login and single-use refresh-token family. Never
  // preflight, refresh, or forward OpenClaw's snapshot; the installed Claude
  // process validates and refreshes its own current login.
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
    const selectedAuthStore = await loadScopedAuthStore({ profileId: authProfileId });
    selectedAuthStore.runtimePersistedProfileIds?.forEach((id) => savedAuthProfileIds.add(id));
    const resolvedAuth = await resolveApiKeyForProfile({
      cfg: params.config,
      store: selectedAuthStore,
      profileId: authProfileId,
      agentDir,
      // Claude's selected profile is an account boundary. Never refresh or
      // substitute a sibling account while preparing this run.
      ...(backendAuthPolicy?.strictSelectedProfile ? { allowProfileFallback: false } : {}),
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
    authStore = await loadScopedAuthStore({ profileId: resolvedAuthProfileId });
    authCredential = resolvedAuth?.credential ?? authStore.profiles[resolvedAuthProfileId];
    if (
      backendAuthPolicy?.strictSelectedProfile &&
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
      // Apply resolved strings only to static credentials with secret refs.
      // OAuth CLI bridges need raw refreshed fields from the reloaded store.
      if (authCredential.type === "api_key") {
        authCredential = { ...authCredential, key: resolvedAuth.apiKey };
      } else if (authCredential.type === "token") {
        authCredential = { ...authCredential, token: resolvedAuth.apiKey };
      }
    }
  }
  const extraSystemPrompt = params.extraSystemPrompt?.trim() ?? "";
  // A producer-marked turn section (conversation metadata, a returned session result) goes
  // beside this turn; the session's reusable system prompt keeps only the rest.
  const extraPrompt = splitExtraSystemPrompt(params);
  const persistentExtraSystemPrompt = extraPrompt.persistent?.trim() ?? "";
  const bindingFacts = params.cliSessionBindingFacts;
  const bindingExtraSystemPromptStatic =
    bindingFacts?.extraSystemPromptStatic ?? params.extraSystemPromptStatic;
  const baseExtraSystemPromptHash =
    bindingExtraSystemPromptStatic !== undefined
      ? hashCliSessionText(bindingExtraSystemPromptStatic.trim() || undefined)
      : hashCliSessionText(persistentExtraSystemPrompt);
  const requireExplicitMessageTarget =
    params.requireExplicitMessageTarget ?? isSubagentSessionKey(params.sessionKey);
  const hasCliSessionBindingFacts = bindingFacts !== undefined;
  // Per-turn background restrictions must not replace the session-stable binding policy.
  const bindingRequireExplicitMessageTarget =
    bindingFacts?.requireExplicitMessageTarget ??
    (hasCliSessionBindingFacts
      ? isSubagentSessionKey(params.sessionKey)
      : requireExplicitMessageTarget);
  const bindingSourceReplyDeliveryMode = hasCliSessionBindingFacts
    ? bindingFacts.sourceReplyDeliveryMode
    : params.sourceReplyDeliveryMode;
  const hasBindingMessageToolPolicy =
    bindingSourceReplyDeliveryMode !== undefined ||
    bindingRequireExplicitMessageTarget ||
    (bindingFacts ?? params).requireExplicitMessageTarget !== undefined;
  const messageToolPolicyHash = hasBindingMessageToolPolicy
    ? hashCliSessionText(
        JSON.stringify({
          sourceReplyDeliveryMode: bindingSourceReplyDeliveryMode,
          requireExplicitMessageTarget: bindingRequireExplicitMessageTarget,
        }),
      )
    : undefined;

  const modelId = (params.model ?? "default").trim() || "default";
  const { modelId: normalizedCatalogModel, contextWindow: selectorWindow } =
    resolveCliModelSelection(modelId, backendResolved);
  const isClaudeCli = isClaudeCliBackendId(params.provider);
  const localFork = params.controlOperation === "fork" && !skipsTurnPrefix;
  if (
    isClaudeCli &&
    !nodeClaudePlacement &&
    !params.nativeModelId &&
    (!skipsTurnPreparation || localFork)
  ) {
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
  const modelDisplay = `${selectedModel.provider}/${selectedModel.model}`;
  // A CLI-native alias (Claude Code's `fable`) sizes context from the model the
  // CLI's own menu resolves it to; OpenClaw keeps no alias table of its own.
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
  // Callers without a prepared answer (session forks, compaction) list the same media tools as
  // the session's turns, so their tool list and system prompt keep the turns' cached prefix.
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
    try {
      promptBuildHookResult = await resolvePromptBuildHookResult({
        config: runConfig,
        prompt: params.prompt,
        messages: (openClawHistoryMessages ??= await loadCliSessionHistoryMessages(params)),
        hookCtx: promptBuildHookContext,
        hookRunner: promptBuildHookRunner,
        projectMemoryBudget,
      });
    } catch (error) {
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
    resolveAgentWorkspaceDir(params.config ?? {}, workspaceResolution.agentId),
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
  // Ring-zero OpenClaw runs replace the bundle MCP surface entirely: no
  // loopback server, no plugin/user servers. A selectable backend also removes
  // its native tools, leaving only this openclaw stdio server.
  const memoryScribe = createMemoryScribeWork(params.toolBindings?.knowledge_scribe);
  const systemAgentMcpConfig = internalParams.systemAgentTool
    ? buildSystemAgentToolsMcpServerConfig(internalParams.systemAgentTool)
    : undefined;
  const canUseGatewayTools = !nodeClaudePlacement && !skipsTurnPrefix && !systemAgentMcpConfig;
  const bundleMcpEnabled =
    canUseGatewayTools && backendResolved.bundleMcp && params.disableTools !== true;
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
    runtimeToolsAllowPolicy !== undefined && canUseGatewayTools && params.disableTools !== true;
  const skillLibraryAuthoring: RunCliAgentParams["skillLibraryAuthoring"] =
    resolveStableCliSkillAuthoring(
      params.sessionKey,
      nodeWorkshopEnabled && params.skillLibraryAuthoring
        ? { ...params.skillLibraryAuthoring, defaultTarget: "personal" }
        : params.skillLibraryAuthoring,
    );
  const nativeWebSearchSelected =
    resolveCliNativeWebSearchEnabled(params, backendResolved) &&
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
            modelProvider,
            modelId,
          }),
          ...(nativeWebSearchSelected ? { webSearchDisabled: true as const } : {}),
        }
      : undefined;
  const mcpToolAuthAgentDir = mcpContextBase
    ? resolveRuntimeAuthProfileAgentDir(agentDir)
    : undefined;
  const mcpToolAuth = mcpContextBase
    ? {
        ...(mcpToolAuthAgentDir ? { agentDir: mcpToolAuthAgentDir } : {}),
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
  // Keep configured MCP on the bridge even when local Claude retains native
  // tools for node exec. Exact tool selection remains a separate policy.
  const storeAdmission = params.sessionManager
    ? undefined
    : (params.admittedRunContext ?? params.preparedRunAdmission)?.operationalRunInstance;
  await using loopbackBundleMcp =
    mcpLoopbackRuntime &&
    mcpContextBase &&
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
  const mcpProjection = mcpContextBase
    ? await mcp.prepareCliMcpToolProjection(params, {
        agentId: workspaceResolution.agentId,
        context: mcpContextBase,
        runtimeToolsAllowPolicy,
        defaultMediatedToolNames: hostOwnedTools,
        resources: callerToolAuthorityResources,
        policySessionKey,
        policyAgentId,
        scope: {
          cfg: runConfig,
          ...(skillLibraryAuthoring ? { skillLibraryAuthoring } : {}),
          ...(loopbackBundleMcp ? { bundledTools: loopbackBundleMcp.tools } : {}),
          ...(mcpToolAuth ? { authProfileStore: mcpToolAuth.store } : {}),
          ...(mcpToolAuth?.agentDir ? { authProfileStoreAgentDir: mcpToolAuth.agentDir } : {}),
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
  // The CLI runner mints its grant from these names: a tool the grant refuses is not authority.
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
        native: params.cliToolAvailability?.native ?? [], // empty or operator-managed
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
  // Mirror the embedded runner's bootstrap routing for backends that transport
  // OpenClaw's system prompt, using the final native or mediated file access.
  params = withCliToolSearch(params, backendResolved.nativeToolSearch);
  const hasBootstrapFileAccess = resolveCliBootstrapFileAccess({
    backend: backendResolved,
    params,
    managedNativeTools,
    projectedToolNames: projectedTools.map((tool) => tool.name),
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
  const cliMcpSchemaHash =
    bundleMcpEnabled &&
    !nodeExec &&
    canEnforceExactToolAvailability &&
    backendResolved.id !== "claude-cli" &&
    (params.cliMcpStartup || promptTools.some(({ name }) => name === "sessions_spawn"))
      ? hashCliSessionText(JSON.stringify(buildMcpToolSchema(promptTools)))
      : undefined;
  if (params.cliMcpStartup && params.cliMcpStartup.schemaHash !== cliMcpSchemaHash) {
    throw new Error(
      "Cannot resume the CLI requester: its MCP tool definitions or execution host changed",
    );
  }
  const toolAuthorityFingerprint = params.toolAuthorityFingerprint;
  // The MCP grant below needs admitted params. Authorized enrichment itself runs after the
  // session continuity decision so it can report that decision for this same turn.
  if (promptBuildHookRunner && toolAuthorityFingerprint) {
    params = await admitCliRunParams(params, workspaceResolution.agentId);
  }
  params.assertCurrent?.();
  const messageToolAvailable = promptTools.some(
    (tool) => normalizeToolPolicyName(tool.name) === "message",
  );
  const resultContentSourceByToolName = new Map(
    promptTools.flatMap((tool) =>
      tool.resultContentSource ? [[tool.name, tool.resultContentSource] as const] : [],
    ),
  );
  // Exec completion notifications persist this source policy, and a wake turn
  // intersects with it before re-admitting runtimes; record the bundled MCP
  // carrier exactly when this turn materialized its bundle MCP surface so the
  // wake chain keeps re-admitting the runtime (with its own final full-name
  // policy grants).
  const sessionEventSourcePolicy = withBundleMcpEventSourceReach(
    callerToolAuthority.finalizeSessionEventSourcePolicy(params, promptBuildToolsAllow),
    mcpLoopbackRuntime !== undefined,
  );
  const { mcpGrant, projectNativeToolAuthority, exclusiveTools } = mcp.prepareCliMcpGrant(params, {
    context: mcpContextBase,
    tools: projectedTools,
    promptBuildRestrictsTools,
    hostOwnedTools,
    nativeAuthorityAllowed: !skipsTurnPrefix && !nodeClaudePlacement,
    projectNativeToolAuthority: backendResolved.projectNativeToolAuthority,
  });
  // The grant and continuation carry operation IDs. The CLI itself enables the
  // model-facing MCP names, which need not match those IDs for a grouped tool.
  if (params.cliToolAvailability && projectedTools.some((tool) => boundToolOperations(tool))) {
    params = {
      ...params,
      cliToolAvailability: {
        ...params.cliToolAvailability,
        openClaw: projectedTools.map((tool) => tool.name),
      },
    };
  }
  const extraSystemPromptHash = resolveCliBootstrapPromptHash({
    baseHash: resolveCliToolAvailabilityHash(
      baseExtraSystemPromptHash,
      params.cliMcpStartup?.implicit ? undefined : params.cliToolAvailability,
    ),
    bootstrapMode,
    bootstrapTruncationNotice,
    contextFiles,
  });
  // A retired live child takes its bearer with it. Mint from this turn's original
  // projection and request scope, with a separate capture and on-disk overlay per child.
  const prepareProcessGrant = async (
    runtime: NonNullable<typeof mcpLoopbackRuntime>,
    projection: NonNullable<typeof mcpGrant>,
  ) => {
    const mcpClient = await mintCliMcpClientGrant(
      { ...params, config: runConfig },
      sessionAgentId,
      {
        ...projection,
        sessionEventSourcePolicy,
        preparedSandbox: mcpProjection.preparedSandbox,
        runtimeOwnerToken: runtime.ownerToken,
        bindQuestionAnswerAuthority: (assertActive) =>
          bindQuestionAnswerAuthorityForSession(projection.context.sessionKey, assertActive),
        ...(skillLibraryAuthoring ? { skillLibraryAuthoring } : {}),
        ...(loopbackBundleMcp ? { bundledTools: loopbackBundleMcp.tools } : {}),
        ...(mcpToolAuth ? { toolAuth: mcpToolAuth } : {}),
        observeMemoryImport: memoryScribe?.observe,
        turnAudience: mcpProjection.grantAudience,
      },
    );
    const mcpClientGrant = mcpClient.grant;
    const bindMcpClientGrantAdmission = (
      admittedRunContext: NonNullable<RunCliAgentParams["admittedRunContext"]>,
      skillsSnapshot: RunCliAgentParams["skillsSnapshot"],
    ) => {
      if (
        !bindMcpLoopbackClientGrantAdmission({
          token: mcpClientGrant.token,
          runtimeOwnerToken: runtime.ownerToken,
          admittedRunContext,
          ...(skillsSnapshot?.resolvedSkills?.length ? { skillsSnapshot } : {}),
        })
      ) {
        throw new Error("CLI MCP client grant is no longer valid for this admitted run");
      }
    };
    let activeToken = mcpClientGrant.token;
    let activeCapture: ReturnType<typeof activateMcpLoopbackClientGrantCapture> = false;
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
      },
      deactivate: (captureKey: string) => {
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
              if (!activeCapture || !activeCapture.captureNativeToolAuthority(null)) {
                throw new Error("Native tool authority capture is no longer active.");
              }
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
              const allowed = resolveCliNativeWebSearchEnabled(params, backendResolved)
                ? capabilities
                : capabilities.filter((name) => name !== "web_search");
              if (!activeCapture.captureNativeToolAuthority(allowed)) {
                throw new Error("Native tool authority capture is no longer active.");
              }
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
    const loopbackServerConfig =
      rawLoopbackServerConfig && backendResolved.bundleMcpMode === "claude-config-file"
        ? applyClaudeManagedMcpTimeout(rawLoopbackServerConfig)
        : rawLoopbackServerConfig;
    const exclusiveMcp = exclusiveTools || bridgeConfiguredMcp;
    const nativeMcpCapabilityProfile = await resolveNativeMcpCapabilityProfile();
    const preparedBackend = await prepareCliBundleMcpConfig({
      enabled: bundleMcpEnabled || systemAgentMcpConfig !== undefined,
      mode: backendResolved.bundleMcpMode,
      backend: backendResolved.config,
      workspaceDir,
      config: params.config,
      // The bridged catalog already applies configured-server overrides.
      toolOverrides:
        exclusiveMcp && !systemAgentMcpConfig
          ? { ...params.toolOverrides, mcpServers: undefined, mcpToolsDeny: undefined }
          : params.toolOverrides,
      agentDir,
      // Bridged and restricted runs exclude native servers outside their catalog.
      ...(systemAgentMcpConfig
        ? { exclusiveConfig: systemAgentMcpConfig }
        : exclusiveMcp && loopbackServerConfig
          ? { exclusiveConfig: loopbackServerConfig }
          : {}),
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
              capabilityProfile: nativeMcpCapabilityProfile,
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
      // Bundled owners may project this through a native per-process system-prompt
      // channel. Keep it private so exact isolated inference does not expand the SDK.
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
      // Only bundled backends receive this private credential bridge.
      const backendPrepareContext = backendAuthPolicy
        ? { ...prepareExecutionContext, authCredential }
        : prepareExecutionContext;
      preparedExecution =
        (await backendResolved.prepareExecution?.(backendPrepareContext)) ?? undefined;
    } catch (error) {
      if (error instanceof CliBackendAuthProfilePreparationError && effectiveAuthProfileId) {
        // Preserve the selected-profile fact across lazy plugin preparation so
        // the generic runner can settle it once without backend-owned writes.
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
    const pluginExecutionConsumer = retainCliPluginExecutionConsumer(preparedExecution?.execute);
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
    const skipLocalCredentialEpoch = Boolean(
      backendResolved.authEpochMode === "profile-only" &&
      effectiveAuthProfileId &&
      authCredential &&
      preparedExecution,
    );
    const authEpoch = await resolveCliAuthEpoch({
      provider: params.provider,
      agentDir,
      authProfileId: effectiveAuthProfileId,
      skipLocalCredential: skipLocalCredentialEpoch,
    });
    const authBindingFingerprint = params.onSuccessfulAuthBinding
      ? await resolveCliAuthBindingFingerprint({
          provider: params.provider,
          config: runConfig,
          agentDir,
          ...(effectiveAuthProfileId ? { authProfileId: effectiveAuthProfileId } : {}),
          ...(resolvedProfileAuth ? { resolvedAuth: resolvedProfileAuth } : {}),
          ...(skipLocalCredentialEpoch ? { skipLocalCredential: true } : {}),
        })
      : undefined;
    const prepareNativeSkills = async () => {
      // Exact Claude execution strips native plugins; keep those skills in the host prompt.
      const plugin =
        skipsTurnPrefix || nodeClaudePlacement || params.cliToolAvailability !== undefined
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
    const preparedCleanup = sequenceCliCleanups(
      preparedBackendCleanup || claudeSkillsPlugin.args.length > 0
        ? async () => {
            if (!nativeSkills.claimed) {
              await nativeSkills.plugin.cleanup();
            }
          }
        : undefined,
      preparedBackendCleanup,
    );
    cleanupPreparedResources = preparedCleanup;
    const preparedBackendEnv =
      preparedExecution?.env && Object.keys(preparedExecution.env).length > 0
        ? { ...preparedBackend.env, ...preparedExecution.env }
        : preparedBackend.env;
    const preparedBackendBeforeExecution =
      preparedBackend.beforeExecution || preparedExecution?.beforeExecution
        ? async () => {
            await preparedBackend.beforeExecution?.();
            await preparedExecution?.beforeExecution?.();
          }
        : undefined;
    const { liveSession: _liveSession, ...processPerTurnBackend } = preparedBackend.backend;
    const preparedBackendFinal = {
      ...preparedBackend,
      ...(backendAuthPolicy &&
      effectiveAuthProfileId &&
      savedAuthProfileIds.has(effectiveAuthProfileId)
        ? { prepareCredentialUse: createCliCredentialUseCheck(effectiveAuthProfileId, agentDir) }
        : {}),
      backend: isSideQuestion
        ? { ...processPerTurnBackend, sessionMode: "none" as const }
        : params.disableCliLiveSession
          ? processPerTurnBackend
          : preparedBackend.backend,
      ...(preparedExecution?.clearEnv ? { resetEnv: preparedExecution.clearEnv } : {}),
      ...(preparedBackendEnv ? { env: preparedBackendEnv } : {}),
      ...(preparedBackendBeforeExecution
        ? { beforeExecution: preparedBackendBeforeExecution }
        : {}),
      ...(nativeSkills.claim ? { claimLiveSessionResources: nativeSkills.claim } : {}),
      ...(preparedExecution?.secretInput ? { secretInput: preparedExecution.secretInput } : {}),
      ...(mcpClientGrantCapture ? { mcpClientGrantCapture } : {}),
      ...(preparedCleanup ? { cleanup: preparedCleanup } : {}),
    };
    const executionTarget = resolveCliExecutionTarget({
      params,
      backendId: backendResolved.id,
      execute: preparedExecution?.execute,
    });
    // These tools follow the turn's client (Control UI caps, gateway task delivery), so
    // subagent-completion and channel turns drop them. Their flips still change the system
    // prompt, which restarts a warm process, and a resumed CLI lists the current tools; only
    // the native session and its context must survive.
    const sessionPromptToolNames = promptTools
      .map((tool) => tool.name)
      .filter((name) => !CALLER_SURFACE_TOOL_NAMES.has(name))
      .toSorted();
    const promptToolNamesHash = bundleMcpEnabled
      ? hashCliSessionText(JSON.stringify(sessionPromptToolNames))
      : undefined;
    // `sessionMode: none` may still use a live transport in-process, but neither a
    // returned nor previously stored id is authority for cross-process continuity.
    const ignoreCliSessionCandidate = preparedBackendFinal.backend.sessionMode === "none";
    // Native controls target the already-owned transcript without rebuilding its turn-time MCP
    // topology. Re-validating that topology here would discard the session being compacted.
    const controlOperationCliSessionId = isControlOperation
      ? params.cliSessionBinding?.sessionId?.trim() || params.cliSessionId?.trim()
      : undefined;
    const reusableCliSessionCandidate: CliReusableSession = ignoreCliSessionCandidate
      ? { mode: "none" }
      : controlOperationCliSessionId
        ? { mode: "reuse", sessionId: controlOperationCliSessionId }
        : params.cliSessionBinding
          ? resolveCliSessionReuse({
              binding: params.cliSessionBinding,
              authProfileId: effectiveAuthProfileId,
              authEpoch,
              authEpochVersion: CLI_AUTH_EPOCH_VERSION,
              extraSystemPromptHash,
              messageToolPolicyHash,
              promptToolNamesHash,
              cwdHash,
              mcpConfigHash: preparedBackendFinal.mcpConfigHash,
              mcpResumeHash: preparedBackendFinal.mcpResumeHash,
            })
          : params.cliSessionId
            ? { mode: "reuse", sessionId: params.cliSessionId }
            : { mode: "none" };
    const backendReusableCliSession: CliReusableSession =
      reusableCliSessionCandidate.mode === "reuse-with-drift" &&
      !canTransportSystemPrompt(preparedBackendFinal.backend)
        ? { mode: "invalidate", invalidatedReason: "system-prompt" }
        : reusableCliSessionCandidate;
    const candidateClaudeCliSessionId =
      resolveCliSessionId(backendReusableCliSession)?.trim() || undefined;
    // Control operations must keep the exact native session they were asked to mutate.
    // Ordinary-turn transcript recovery must not turn `/compact` into a fresh session.
    const hasClaudeCliCandidate =
      !isControlOperation &&
      !nodeClaudePlacement &&
      candidateClaudeCliSessionId !== undefined &&
      isClaudeCliBackendId(params.provider);
    const claudeCliTranscriptMissing =
      hasClaudeCliCandidate &&
      !(await claudeCliSessionTranscriptHasContent({
        sessionId: candidateClaudeCliSessionId,
        workspaceDir: cwd,
      }));
    const managedClaudeLiveSessionGeneration =
      claudeCliTranscriptMissing &&
      backendResolved.id === "claude-cli" &&
      "liveSession" in preparedBackendFinal.backend &&
      preparedBackendFinal.backend.liveSession === "claude-stdio" &&
      preparedBackendFinal.backend.output === "jsonl" &&
      preparedBackendFinal.backend.input === "stdin" &&
      getCliLiveSessionGeneration({
        backendId: backendResolved.id,
        agentId: workspaceResolution.agentId,
        sessionId: params.sessionId,
        sessionKey: params.sessionKey,
      });
    const hasManagedClaudeLiveSession = Boolean(managedClaudeLiveSessionGeneration);
    const claudeCliTranscriptOrphanedToolUse =
      hasClaudeCliCandidate &&
      !claudeCliTranscriptMissing &&
      (await claudeCliSessionTranscriptHasOrphanedToolUse({
        sessionId: candidateClaudeCliSessionId,
        workspaceDir: cwd,
        throughCheckpointId: params.forkCliSessionOnResume ? params.cliSessionResumeAt : undefined,
      }));
    const claudeCliInvalidatedReason: "missing-transcript" | "orphaned-tool-use" | undefined =
      claudeCliTranscriptMissing && !hasManagedClaudeLiveSession
        ? "missing-transcript"
        : claudeCliTranscriptOrphanedToolUse
          ? "orphaned-tool-use"
          : undefined;
    const reusableCliSession: CliReusableSession = claudeCliInvalidatedReason
      ? { mode: "invalidate", invalidatedReason: claudeCliInvalidatedReason }
      : backendReusableCliSession;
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
            preparedTtsPreferences: params.preparedTtsPreferences,
            preparedSessionEntry: params.sessionEntry,
            requester: { operatorAuthority, senderIsOwner: params.senderIsOwner },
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
            sourcePath: openClawReferences.sourcePath ?? undefined,
            skillsPrompt: preparedSkills.prompt,
            tools: promptTools,
            contextFiles,
            bootstrap: bootstrapRouting,
            bootstrapTruncationNotice,
            modelDisplay,
            agentId: sessionAgentId,
            sessionKey: params.sessionKey,
            sessionId: params.sessionId,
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
              ? projectedTools.map((tool) => tool.name)
              : [],
        }) ?? builtSystemPrompt)
      : builtSystemPrompt;
    const allowRawTranscriptReseed =
      backendResolved.config.reseedFromRawTranscriptWhenUncompacted === true;
    const historyParams = (params = await admitCliRunParams(params, workspaceResolution.agentId));
    const historyIdentity = { credential: authCredential, preparedBackend: preparedBackendFinal };
    const forkSource =
      isClaudeCli && params.sessionManager ? params.cliForkHistorySource : undefined;
    const cliHistoryAdmission = !isSideQuestion
      ? await admitCliHistoryAccount(historyParams, historyIdentity, forkSource)
      : undefined;
    if (forkSource && !cliHistoryAdmission?.replaysHistory && params.controlOperation !== "fork") {
      throw new Error(CLI_FORK_HISTORY_REFUSAL);
    }
    // Saved history replays unless another account already ran this session. Caller-owned
    // memory cannot authorize durable history; a session-less backend's only continuity is
    // the session transcript, and its raw-reseed opt-in still decides delivery.
    const rawTranscriptReseedReason = !(params.sessionManager || cliHistoryAdmission?.target)
      ? "auth-unknown"
      : reusableCliSessionId
        ? "session-expired"
        : (invalidatedReason ?? (ignoreCliSessionCandidate ? "stateless" : "missing-transcript"));
    const sessionPromptContext =
      skipsTurnPreparation || params.isolatedCompletion
        ? undefined
        : await loadCliSessionPromptContext({
            ...params,
            allowRawTranscriptReseed,
            rawTranscriptReseedReason,
            nativeSessionId: reusableCliSessionId,
            forkRequesterUserEntryId: cliHistoryAdmission?.forkRequesterUserEntryId,
            liveForkRequester: cliHistoryAdmission?.liveForkRequester,
            recoverForkImages:
              Boolean(forkSource) &&
              !reusableCliSessionId &&
              !cliHistoryAdmission?.forkRequesterUserEntryId &&
              executionTarget.kind === "plugin",
            forkImageInput:
              (params.forkCliSessionOnResume ||
                (!reusableCliSessionId && cliHistoryAdmission?.forkRequesterUserEntryId)) &&
              executionTarget.kind === "plugin"
                ? { workspaceDir, config: runConfig }
                : undefined,
            tools: promptTools,
          });
    // Fresh native sessions receive only account-owned history via stdin.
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
      activeToolNames: promptTools.map((tool) => tool.name),
      invalidatedReason,
      nativeSessionId: reusableCliSessionId,
      history: {
        replayed: Boolean(
          sessionPromptContext?.resumeContext ||
          (shouldPrepareOpenClawHistoryPrompt && sessionPromptContext?.reseedMessages.length),
        ),
        gapNotice: Boolean(sessionPromptContext?.sessionGapContext),
      },
    });
    params.assertCurrent?.();
    const effectiveReplyGuidance =
      skipsTurnPreparation || params.isolatedCompletion
        ? undefined
        : buildCliVisibleReplyGuidance(params, {
            messageToolAvailable,
            requireExplicitMessageTarget,
          });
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
    let promptForHooks: string | undefined;
    let preparedPrompt = prepareCliToolResolvedPrompt(params, messageToolAvailable, preparedSkills);
    let historyPromptCurrentTurn = preparedPrompt;
    if (skipsTurnPreparation && !skipsSystemPromptBuild) {
      // A control operation resumes the session's native transcript: its system prompt leaves
      // out the facts the session's turns moved into their messages, as theirs does.
      systemPrompt =
        splitCliRuntimeFacts(systemPrompt, {
          backendId: backendResolved.id,
          privateContext: executionTarget.kind === "plugin",
        })?.remainingPrompt ?? systemPrompt;
    } else if (!skipsTurnPreparation) {
      const current = buildCliCurrentPrompt(params, reusableCliSession, {
        ...sessionPromptContext,
        privateContext: executionTarget.kind === "plugin",
      });
      ({
        prompt: preparedPrompt,
        systemPrompt,
        promptContext,
        promptForHooks,
      } = await prepareCliTurnPromptContext({
        configuredTimezone: params.config?.agents?.defaults?.userTimezone,
        userMessage: params.userTurnTranscriptRecorder?.message,
        prompt: preparedPrompt,
        systemPrompt,
        privateContext: executionTarget.kind === "plugin",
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
        capabilityToolNames: new Set(promptTools.map((tool) => tool.name)),
        sessionKey: params.sessionKey,
        agentId: sessionAgentId,
        backend: preparedBackendFinal.backend,
        isNewSession:
          !reusableCliSessionId?.trim() || reusableCliSession.mode === "reuse-with-drift",
        thinkLevel: params.thinkLevel,
        // Operator-kept orchestration tools that survived every later native-tool cap.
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
      preparedPrompt = current.renderPrompt(preparedPrompt, preferResumableText);
      if (promptForHooks !== undefined) {
        promptForHooks = current.renderPrompt(promptForHooks, preferResumableText);
      }
    }
    const historyInput = shouldPrepareOpenClawHistoryPrompt
      ? await prepareCliSessionHistoryInput({
          messages: sessionPromptContext?.reseedMessages ?? [],
          prompt: historyPromptCurrentTurn,
          maxHistoryChars: autoReseedHistoryChars,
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
    const buildPreparedContext = (preparedParams: PreparedCliRunContext["params"]) => ({
      params: preparedParams,
      memoryScribe,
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
      // Materialized reads use the sandbox path map to credit the original installation.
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
      ...(loopbackServerConfig &&
      !systemAgentMcpConfig &&
      backendResolved.bundleMcpMode === "claude-config-file"
        ? { managedMcpToolTimeoutMs: CLAUDE_MANAGED_MCP_TIMEOUT_MS }
        : {}),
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
      cliMcpCatalog: cliMcpSchemaHash
        ? { schemaHash: cliMcpSchemaHash, toolsAllow: promptTools.flatMap(toolPolicyNames) }
        : undefined,
      claudeSkillsPlugin,
      ...(cliHistoryAdmission ? { cliHistoryAdmission } : {}),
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
    });
    const admitFinalParams = async () => {
      const preparedParams = await admitCliRunParams(
        {
          ...params,
          config: runConfig,
          prompt: preparedPrompt,
          // History and runtime context may mention images already delivered to the native session.
          imagePrompt: params.imagePrompt ?? params.prompt,
          transcriptPrompt: finalizedTranscriptPrompt,
          ...(requireExplicitMessageTarget ? { requireExplicitMessageTarget: true } : {}),
        },
        workspaceResolution.agentId,
      );
      grant?.bindMcpClientGrantAdmission(
        preparedParams.admittedRunContext,
        preparedSkills.skillsSnapshot,
      );
      if (!isControlOperation) {
        recordAdmittedModelRoutingDecision({
          admittedRunContext: preparedParams.admittedRunContext,
          abortSignal: preparedParams.abortSignal,
          requestedProvider:
            params.modelRoutingProvenance?.requestedProvider ??
            params.modelProvider ??
            params.provider,
          requestedModel:
            params.modelRoutingProvenance?.requestedModel ?? params.model ?? "default",
          selectedProvider: params.modelProvider ?? params.provider,
          selectedModel: normalizedModel,
          selectionMode: requestedAuthProfileId ? "explicit" : "automatic",
          credentialProfileId: effectiveAuthProfileId,
          fallbackSelected: params.modelRoutingProvenance?.stage === "fallback",
          fallbackReason: params.modelRoutingProvenance?.fallbackReason,
        });
      }
      return preparedParams;
    };
    if (skipsTurnPreparation) {
      const preparedParams = await admitFinalParams();
      return finishPreparation({ ...buildPreparedContext(preparedParams), hadSessionFile: false });
    }
    // Context remains session-owned. Trusted helper runs may borrow a different
    // agentDir only for model/auth execution.
    const contextEngineAgentDir = resolveAgentDir(runConfig, sessionAgentId);
    const contextEngineHostSupport = buildGenericCliContextEngineHostSupport({
      backendId: backendResolved.id,
      capabilities: backendResolved.contextEngineHostCapabilities,
    });
    const preparedContextEngine = await prepareCliContextEngine({
      run: params,
      config: runConfig,
      agentDir: contextEngineAgentDir,
      workspaceDir,
      host: contextEngineHostSupport,
    });
    if (preparedContextEngine.cleanup) {
      cleanupPreparedResources = sequenceCliCleanups(
        preparedContextEngine.cleanup,
        cleanupPreparedResources,
      );
      preparedBackendFinal.cleanup = cleanupPreparedResources;
    }
    const contextEngine =
      preparedContextEngine.engine.info.id !== "legacy" ? preparedContextEngine.engine : undefined;
    if (contextEngine) {
      assertContextEngineHostSupport({
        contextEngine,
        operation: "agent-run",
        host: contextEngineHostSupport,
      });
    }
    const hadSessionFile = await hasCliSessionTranscript(params);
    const preparedParams = await admitFinalParams();
    return finishPreparation({
      ...buildPreparedContext(preparedParams),
      ...(managedClaudeLiveSessionGeneration
        ? { requiredClaudeLiveSessionGeneration: managedClaudeLiveSessionGeneration }
        : {}),
      hadSessionFile,
      contextEngine,
      deferContextEngineDisposalUntil: preparedContextEngine.deferDisposalUntil,
      contextEngineTurnPrompt: params.transcriptPrompt ?? params.prompt,
      ...(promptContext ? { promptContext } : {}),
      ...(promptForHooks !== undefined ? { promptForHooks } : {}),
      ...(nodeSkillWorkshop ? { nodeSkillWorkshop } : {}),
      ...historyInput,
    });
  } catch (err) {
    // Keep caller authority alive until the composed preparation cleanup settles.
    return await throwCliPreparationFailure(params, err, cleanupPreparedResources);
  }
}
