import {
  AgentHarnessPreflightError,
  embeddedAgentLog,
  formatErrorMessage,
  isHostScopedAgentToolActive,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { resolveAgentDir } from "openclaw/plugin-sdk/agent-runtime";
import { resolveSessionAgentIdsStrict } from "openclaw/plugin-sdk/agent-scope-runtime";
import { buildCodexUserMcpServersThreadConfigPatchForRun } from "openclaw/plugin-sdk/codex-mcp-projection";
import { resolveModelServiceTierContextTokens } from "openclaw/plugin-sdk/provider-model-metadata";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import {
  collectCodexSafeDenyRequiredDisabledFeatures,
  deniesCodexNativeAskUser,
  deniesCodexNativeWebSearch,
} from "../../native-tool-policy.js";
import { normalizeCodexAppServerBindingModelProvider } from "./auth-profile.js";
import { readCodexThreadToolResultMaxBytes } from "./client-fork-settings.js";
import {
  assertCodexManagedConfigDoesNotPinDeniedSettings,
  CODEX_SESSION_OVERRIDABLE_LAYER_TYPES,
  readCodexEffectiveConfig,
} from "./config-layer-policy.js";
import { assertCodexModelBackedReviewerEffectiveConfig } from "./config-reviewer.js";
import {
  isMessageOnlyCodexSourceReply,
  isSystemAgentOnlyCodexDynamicToolAllowlist,
} from "./dynamic-tool-profile.js";
import {
  assertCodexInferenceRouteConfig,
  bindCodexInferenceThread,
  getCodexInferenceThread,
  prepareCodexInferenceThreadConfig,
} from "./inference-routing.js";
import { assertCodexNativeCommandAuthConfig } from "./native-auth-validation.js";
import {
  assertCodexNativeHookRelayAllowed,
  CodexManagedHooksOnlyError,
} from "./native-hook-relay.js";
import {
  resolveCodexNativeModelInputTools,
  type CodexNativeModelInputTools,
} from "./native-model-input-tools.js";
import {
  applyCodexNativeSkillIsolation,
  resolveCodexNativeSkillIsolation,
} from "./native-skill-isolation.js";
import { mergeCodexThreadConfigs } from "./plugin-thread-config.js";
import { isCodexAppServerProfilerEnabled } from "./profiler-flag.js";
import { mergeCodexNativeProjectDocThreadConfig } from "./project-doc-thread-config.js";
import {
  flattenCodexDynamicToolFunctions,
  isJsonObject,
  type CodexServiceTier,
  type JsonObject,
} from "./protocol.js";
import { isCodexResponsesOAuthRun } from "./responses-oauth.js";
import { readScheduledCodexAppManagedRequirementsFingerprint } from "./scheduled-app-authority.js";
import { resolveCodexUltrafastServiceTier } from "./service-tier.js";
import {
  hashCodexAppServerBindingFingerprint,
  type CodexAppServerBindingIdentity,
  type CodexAppServerThreadBinding,
} from "./session-binding.js";
import type { PreparedCodexThreadPrompt } from "./thread-configuration-options.js";
import { buildContextEngineBinding } from "./thread-context-engine.js";
import {
  codexLegacyDynamicToolsFingerprint as legacyFingerprintDynamicTools,
  fingerprintEnvironmentSelection,
  fingerprintJsonObject,
  fingerprintUserMcpServersConfigPatch,
  legacyFingerprintUserMcpServersConfigPatch,
} from "./thread-fingerprints.js";
import { createCodexThreadLifecycleTimingTracker } from "./thread-lifecycle-timing.js";
import type {
  CodexAppServerThreadLifecycleBinding,
  CodexStartOrResumeThreadParams,
  CodexThreadFinalConfigPatchResult,
} from "./thread-lifecycle-types.js";
import { resolveCodexAppServerThreadModelSelection } from "./thread-model-selection.js";
import { assertAdoptedCodexThreadResumeAllowed } from "./thread-policy.js";
import { prepareCodexThreadPrompt, resolveCodexOpenClawBaseInstructions } from "./thread-prompt.js";
import {
  assertCodexManagedRequirementsDoNotOverrideToolPolicy,
  buildCodexRingZeroThreadConfigPatch,
  buildThreadResumeParams,
  CODEX_RING_ZERO_BASE_INSTRUCTIONS,
  CODEX_RING_ZERO_RESTRICTED_FEATURES,
  readCodexInheritedMcpServerNames,
} from "./thread-requests.js";
import { mergeCodexNativeShellEnvironment } from "./thread-shell-environment.js";
import { resolveCodexWebSearchPlan } from "./web-search.js";

export type CodexThreadRequestContext = Awaited<
  ReturnType<typeof prepareCodexThreadRequestContext>
>;

function assertCodexThreadInferenceAuthority(
  params: CodexStartOrResumeThreadParams,
  modelPolicyEnforced: boolean,
): void {
  if (params.inferenceRoute && modelPolicyEnforced) {
    return;
  }
  const host = params.params.hostCapabilities;
  const unavailable = (accessOnly = false) => {
    const message = accessOnly
      ? "This Codex connection can't enforce your role's Access limits. Ask an admin to change the Access programs allowed for your role or choose a compatible connection. No turn was sent. Learn more: https://docs.openclaw.ai/gateway/operator-scopes#access-program-grants"
      : "This Codex connection cannot enforce your operator role's model policy. Use an OpenClaw-managed connection with an owned inference route; no turn was sent.";
    return new AgentHarnessPreflightError(
      message,
      accessOnly ? { userMessage: message, summaryAsTitle: true } : undefined,
    );
  };
  if (!host.retainSourceAuthority) {
    throw unavailable();
  }
  const source = host.retainSourceAuthority();
  if (source === undefined) {
    return;
  }
  try {
    source.assertCurrent();
    if (source.modelPolicyRequired !== false) {
      throw unavailable(source.modelPolicyConfigured === false);
    }
  } finally {
    source.release();
  }
}

export async function prepareCodexThreadRequestContext(
  params: CodexStartOrResumeThreadParams,
  options: {
    binding: CodexAppServerThreadBinding | undefined;
    selectionBinding: CodexAppServerThreadBinding | undefined;
    bindingIdentity: CodexAppServerBindingIdentity;
    clientId: string;
    config: CodexStartOrResumeThreadParams["config"];
    preflight: Awaited<ReturnType<typeof prepareCodexThreadLifecyclePreflight>>;
    serviceTierAdmission?: { tier: CodexServiceTier | null | undefined };
    assertCurrent: () => void;
    throwIfAborted: () => void;
  },
) {
  const startModelSelection = await resolveCodexAppServerThreadModelSelection({
    homeScope: params.appServer.start.homeScope,
    provider: params.params.provider,
    model: params.runtimeModelId ?? params.params.modelId,
    binding: options.selectionBinding,
    authProfileId: params.params.authProfileId,
    authProfileStore: params.params.authProfileStore,
    agentDir: params.params.agentDir,
    config: params.params.config,
  });
  const startModelProvider = startModelSelection.modelProvider;
  if (params.params.runtimePlan?.auth.selectedAuthMode === "native-command") {
    assertCodexNativeCommandAuthConfig({
      provider: params.params.provider,
      baseUrl: params.params.model?.baseUrl,
      effectiveConfig: options.preflight.effectiveConfig.config,
      threadConfig: options.config,
    });
  }
  const nativeProvider = options.preflight.effectiveConfig.config.model_provider;
  const fastMode =
    typeof params.params.fastMode === "function"
      ? params.params.fastMode()
      : params.params.fastMode;
  const preservedNativeBinding =
    options.selectionBinding?.preserveNativeModel ||
    options.selectionBinding?.connectionScope === "supervision"
      ? options.selectionBinding
      : undefined;
  const admittedNativeThread =
    fastMode === "ultrafast" && preservedNativeBinding
      ? await assertAdoptedCodexThreadResumeAllowed(
          params,
          preservedNativeBinding.threadId,
          { ...options.preflight, throwIfAborted: options.throwIfAborted },
          options.assertCurrent,
        )
      : undefined;
  const serviceTier = options.serviceTierAdmission
    ? options.serviceTierAdmission.tier
    : await resolveCodexUltrafastServiceTier({
        enabled: fastMode === "ultrafast" && params.appServer.enableUltrafast !== false,
        serviceTier:
          params.appServer.serviceTier === "ultrafast" ? "priority" : params.appServer.serviceTier,
        model:
          admittedNativeThread?.model ?? preservedNativeBinding?.model ?? startModelSelection.model,
        modelProvider:
          admittedNativeThread?.modelProvider ??
          preservedNativeBinding?.modelProvider ??
          startModelProvider ??
          options.selectionBinding?.modelProvider ??
          (typeof nativeProvider === "string"
            ? nativeProvider
            : params.params.provider === "codex"
              ? "openai"
              : params.params.provider),
        client: params.client,
        timeoutMs: Math.min(
          params.appServer.requestTimeoutMs,
          resolveTimeoutMs(
            "plugin.codex.ultrafast.service-tier-probe",
            2_500,
            params.params.config,
          ),
        ),
        signal: params.signal ?? new AbortController().signal,
        assertCurrent: options.assertCurrent,
        config: params.params.config,
      });
  params.appServer = { ...params.appServer, serviceTier };
  const source = params.params.hostCapabilities.retainSourceAuthority?.();
  const modelPolicyEnforced =
    params.nativeModelAdmission === undefined ||
    options.preflight.nativeModelInputTools !== undefined;
  let inference: Awaited<ReturnType<typeof prepareCodexInferenceThreadConfig>>;
  try {
    source?.assertCurrent();
    inference = await prepareCodexInferenceThreadConfig({
      ...params,
      config: options.config,
      binding: options.binding,
      clientId: options.clientId,
      operatorBacked: source !== undefined,
      modelPolicyEnforced,
      cacheKey: codexRunCacheKey(params),
      modelProvider:
        options.binding?.preserveNativeModel || options.binding?.connectionScope === "supervision"
          ? options.binding.modelProvider
          : startModelSelection.modelProvider,
      effectiveConfig: options.preflight.effectiveConfig,
      assertCurrent: () => {
        options.assertCurrent();
        source?.assertCurrent();
      },
    });
  } finally {
    source?.release();
  }
  params.config = inference?.config ?? options.config;
  const contextTokenCap = resolveModelServiceTierContextTokens("openai", serviceTier ?? undefined);
  if (contextTokenCap !== undefined) {
    const configuredLimit =
      params.config?.model_auto_compact_token_limit ??
      options.preflight.effectiveConfig.config.model_auto_compact_token_limit;
    params.config = {
      ...params.config,
      model_auto_compact_token_limit:
        typeof configuredLimit === "number"
          ? Math.min(configuredLimit, contextTokenCap)
          : contextTokenCap,
      model_auto_compact_token_limit_scope: "total",
    };
  }
  params.inferenceRoute = inference?.route;
  params.inferenceProviderRoutes = inference?.providers;
  params.assertCurrent = () => {
    options.throwIfAborted();
    options.assertCurrent();
    assertCodexThreadInferenceAuthority(params, modelPolicyEnforced);
  };
  params.assertCurrent();
  const resumeAttempt = (binding: CodexAppServerThreadBinding) =>
    binding.connectionScope === "supervision" && binding.model
      ? { ...params.params, modelId: binding.model }
      : params.params;
  const preparedPrompts = new Map<string, PreparedCodexThreadPrompt>();
  const carriedPrompt = params.preparedRuntimePrompt;
  const carriedContext = carriedPrompt?.modelProfile?.resolved.context;
  if (
    carriedPrompt &&
    carriedContext?.runtime === "codex" &&
    carriedContext.task === "chat" &&
    carriedContext.providerId &&
    carriedContext.canonicalModelId
  ) {
    preparedPrompts.set(
      JSON.stringify([carriedContext.providerId, carriedContext.canonicalModelId]),
      carriedPrompt,
    );
  }
  const preparedPrompt = (binding?: CodexAppServerThreadBinding) => {
    const attempt = binding ? resumeAttempt(binding) : params.params;
    const selectedBinding = binding ?? options.selectionBinding;
    const preservesNativeModel =
      selectedBinding?.preserveNativeModel || selectedBinding?.connectionScope === "supervision";
    if (
      selectedBinding?.pendingSupervisionBranch ||
      (attempt.provider === "codex" && !preservesNativeModel)
    ) {
      return undefined;
    }
    const provider = preservesNativeModel
      ? selectedBinding.modelProvider
      : (startModelProvider ?? (typeof nativeProvider === "string" ? nativeProvider : undefined));
    const modelId = preservesNativeModel ? selectedBinding.model : startModelSelection.model;
    if (!provider || !modelId) {
      return attempt.runtimePlan
        ? Object.freeze({
            modelProfile: attempt.runtimePlan.modelProfile,
            prompt: attempt.runtimePlan.prompt,
          })
        : undefined;
    }
    const key = JSON.stringify([provider, modelId]);
    let prepared = preparedPrompts.get(key);
    if (!prepared) {
      prepared = prepareCodexThreadPrompt(attempt, { provider, modelId });
      if (!attempt.runtimePlan && selectedBinding?.connectionScope !== "supervision") {
        prepared = Object.freeze({ modelProfile: prepared.modelProfile });
      }
      preparedPrompts.set(key, prepared);
    }
    return prepared;
  };
  params.preparedRuntimePrompt = preparedPrompt();
  const resumeOptions = (binding: CodexAppServerThreadBinding) => ({
    ...params,
    threadId: binding.threadId,
    model: startModelSelection.model,
    modelProvider: startModelProvider,
    preserveNativeModel: binding.preserveNativeModel === true,
    preserveNativeCollaboration: binding.connectionScope === "supervision",
    nativeModelProvider:
      binding.connectionScope === "supervision" ? binding.modelProvider : undefined,
    preparedRuntimePrompt: preparedPrompt(binding),
    hostSystemAgentActive: options.preflight.hostSystemAgentActive,
    restrictedToolSurfaceInheritedMcpServerNames:
      options.preflight.restrictedToolSurfaceInheritedMcpServerNames,
  });
  return {
    ...options.preflight,
    admittedNativeThread,
    serviceTierAdmission: options.serviceTierAdmission ?? { tier: serviceTier },
    bindingIdentity: options.bindingIdentity,
    startModelSelection,
    startModelProvider,
    normalizeBindingModelProvider: async (
      authProfileId: string | undefined,
      modelProvider: string | undefined,
    ) =>
      await normalizeCodexAppServerBindingModelProvider({
        authProfileId,
        modelProvider,
        authProfileStore: params.params.authProfileStore,
        agentDir: params.params.agentDir,
        config: params.params.config,
      }),
    assertInferenceConfig: (config: JsonObject | undefined, modelProvider?: string) =>
      assertCodexInferenceRouteConfig(
        params.client,
        params.inferenceRoute,
        config,
        modelProvider,
        params.inferenceProviderRoutes,
      ),
    buildResumeParams: async (
      binding: CodexAppServerThreadBinding,
      authProfileId: string | undefined,
      config: JsonObject | undefined,
    ) =>
      await buildThreadResumeParams(resumeAttempt(binding), {
        ...resumeOptions(binding),
        authProfileId,
        config,
      }),
    resolveOpenClawBaseInstructions: (binding?: CodexAppServerThreadBinding) =>
      resolveCodexOpenClawBaseInstructions(
        binding ? resumeAttempt(binding) : params.params,
        binding
          ? resumeOptions(binding)
          : { ...params, hostSystemAgentActive: options.preflight.hostSystemAgentActive },
      ),
    throwIfAborted: options.throwIfAborted,
  };
}

export async function publishCodexThreadInferenceBinding(
  params: CodexStartOrResumeThreadParams,
  binding: CodexAppServerThreadLifecycleBinding,
  reusedConfiguration = false,
): Promise<CodexAppServerThreadLifecycleBinding> {
  const publish = () => {
    params.assertCurrent?.();
    params.signal?.throwIfAborted();
    assertCodexInferenceRouteConfig(
      params.client,
      params.inferenceRoute,
      params.config,
      binding.modelProvider,
      params.inferenceProviderRoutes,
    );
    if (reusedConfiguration) {
      if (getCodexInferenceThread(params.client, binding.threadId) !== params.inferenceRoute) {
        throw new Error("Codex inference thread configuration changed before reuse");
      }
    } else {
      bindCodexInferenceThread(
        params.client,
        binding.threadId,
        params.inferenceRoute,
        params.inferenceProviderRoutes,
      );
    }
    params.mcpOAuthProjection?.commit(binding.threadId);
    return {
      ...binding,
      preparedServiceTier: params.appServer.serviceTier,
      preparedToolResultMaxBytes: readCodexThreadToolResultMaxBytes(
        params.client,
        binding.threadId,
      ),
      ...(params.nativeConfig ? { preparedEffectiveConfig: params.nativeConfig } : {}),
    };
  };
  return params.authority ? await params.authority.withCurrent(publish) : publish();
}

function codexThreadAgentId(params: CodexStartOrResumeThreadParams): string {
  return resolveSessionAgentIdsStrict({
    config: params.params.config,
    sessionKey: params.params.sessionKey,
    agentId: params.agentId ?? params.params.agentId,
  }).sessionAgentId;
}

function codexRunCacheKey(params: CodexStartOrResumeThreadParams): string | undefined {
  const key = params.params.promptCacheKey?.trim();
  return key ? JSON.stringify([codexThreadAgentId(params), key]) : undefined;
}

export function resolveCodexThreadAgentDir(params: CodexStartOrResumeThreadParams): string {
  const agentId = codexThreadAgentId(params);
  return (
    params.agentDir ??
    params.params.agentDir ??
    resolveAgentDir(params.params.config ?? {}, agentId)
  );
}

export function buildCodexThreadBindingPolicy(
  params: CodexStartOrResumeThreadParams,
  preflight: Pick<
    CodexThreadRequestContext,
    | "dynamicToolsFingerprint"
    | "dynamicToolsContainDeferred"
    | "nativeSkillIsolationFingerprint"
    | "userMcpServersFingerprint"
    | "mcpOAuthFingerprint"
    | "networkProxyConfigFingerprint"
    | "contextEngineBinding"
    | "environmentSelectionFingerprint"
  >,
) {
  return {
    dynamicToolsFingerprint: preflight.dynamicToolsFingerprint,
    dynamicToolsContainDeferred: preflight.dynamicToolsContainDeferred,
    nativeSkillIsolationFingerprint: preflight.nativeSkillIsolationFingerprint,
    userMcpServersFingerprint: preflight.userMcpServersFingerprint,
    mcpOAuthIdentityVersion: params.mcpOAuthProjection?.hasRoutes ? 1 : undefined,
    mcpOAuthFingerprint: preflight.mcpOAuthFingerprint,
    configuredMcpOwnershipVersion: params.configuredMcpOwnershipVersion,
    networkProxyProfileName: params.appServer.networkProxy?.profileName,
    networkProxyConfigFingerprint: preflight.networkProxyConfigFingerprint,
    contextEngine: preflight.contextEngineBinding,
    environmentSelectionFingerprint: preflight.environmentSelectionFingerprint,
  } satisfies Partial<CodexAppServerThreadBinding>;
}

export async function prepareCodexThreadFinalConfigPatch(
  params: CodexStartOrResumeThreadParams,
  nativeModelInputTools: CodexNativeModelInputTools | undefined,
  binding?: CodexAppServerThreadBinding,
): Promise<CodexThreadFinalConfigPatchResult> {
  return (
    (await params.buildFinalConfigPatch?.(
      {
        ...(binding ? { action: "resume", binding } : { action: "start" }),
        ...(nativeModelInputTools ? { nativeModelInputTools } : {}),
      },
      params.client,
    )) ?? { configPatch: undefined, nativeHookRelayGeneration: undefined }
  );
}

export function buildCodexThreadRequestConfig(
  params: CodexStartOrResumeThreadParams,
  context: Pick<CodexThreadRequestContext, "userMcpServersConfigPatch" | "nativeSkillIsolation">,
  pluginConfigPatch: JsonObject | undefined,
  finalConfigPatch: JsonObject | undefined,
  resumeThreadId?: string,
): JsonObject | undefined {
  const config = applyCodexNativeSkillIsolation(
    mergeCodexThreadConfigs(
      params.config,
      context.userMcpServersConfigPatch,
      pluginConfigPatch,
      finalConfigPatch,
    ),
    context.nativeSkillIsolation,
  );
  params.mcpOAuthProjection?.select(config, resumeThreadId);
  return config;
}

export async function prepareCodexThreadLifecyclePreflight(
  params: CodexStartOrResumeThreadParams,
  migrateOAuth = false,
) {
  let effectiveConfig = await assertCodexModelBackedReviewerEffectiveConfig({
    client: params.client,
    approvalsReviewer: params.appServer.approvalsReviewer,
    cwd: params.cwd,
    signal: params.signal,
  });
  const nativeHooksRequired =
    params.nativeHookRelayRequired || params.nativeModelAdmission === "required";
  let modelAdmissionAvailable =
    params.nativeModelAdmission !== undefined &&
    (params.nativeModelAdmission !== "disabled" || nativeHooksRequired);
  if (nativeHooksRequired || modelAdmissionAvailable) {
    try {
      await assertCodexNativeHookRelayAllowed(params.client, params.signal);
    } catch (error) {
      if (nativeHooksRequired || !(error instanceof CodexManagedHooksOnlyError)) {
        throw error;
      }
      modelAdmissionAvailable = false;
    }
  }
  const lifecycleTiming = createCodexThreadLifecycleTimingTracker(
    isCodexAppServerProfilerEnabled(params.params.config),
  );
  const legacyDynamicToolsFingerprint = lifecycleTiming.measureSync(
    "legacy-dynamic-tools-fingerprint",
    () => legacyFingerprintDynamicTools(params.dynamicTools),
  );
  const dynamicToolsFingerprint = lifecycleTiming.measureSync("dynamic-tools-fingerprint", () =>
    hashCodexAppServerBindingFingerprint(legacyDynamicToolsFingerprint),
  );
  const dynamicToolsContainDeferred = flattenCodexDynamicToolFunctions(params.dynamicTools).some(
    (tool) => tool.deferLoading === true,
  );
  const webSearchDenied = deniesCodexNativeWebSearch(
    params.params.pluginHarnessToolPolicySafeDeniedTools,
  );
  const askUserDenied = deniesCodexNativeAskUser(
    params.params.pluginHarnessToolPolicySafeDeniedTools,
  );
  const webSearchPlan = lifecycleTiming.measureSync("web-search-plan", () =>
    resolveCodexWebSearchPlan({
      config: params.params.config,
      disableTools: params.params.disableTools,
      nativeToolSurfaceEnabled:
        params.hostedWebSearchSurfaceEnabled ??
        (isCodexResponsesOAuthRun(params.params) || params.nativeCodeModeEnabled),
      nativeProviderWebSearchSupport: params.nativeProviderWebSearchSupport,
      webSearchAllowed: webSearchDenied ? false : params.webSearchAllowed,
    }),
  );
  const webSearchThreadConfigFingerprint = fingerprintJsonObject(webSearchPlan.threadConfig);
  const networkProxyConfigFingerprint = params.appServer.networkProxy?.configFingerprint;
  const contextEngineBinding = lifecycleTiming.measureSync("context-engine-binding", () =>
    buildContextEngineBinding(params.params, params.contextEngineProjection),
  );
  let originalConfig: JsonObject | undefined;
  let migrationFingerprint: string | undefined;
  const userMcpServersConfigPatch =
    params.userMcpServersEnabled === false
      ? undefined
      : await buildCodexUserMcpServersThreadConfigPatchForRun({
          run: params.params,
          cwd: params.cwd,
          agentId: params.agentId ?? params.params.agentId,
          allowLiteralOAuthProjection: params.appServer.connectionClass !== "remote",
          localCodex:
            params.appServer.connectionClass === "local-loopback"
              ? params.mcpOAuthProjection?.connection
              : undefined,
          migrateOAuth,
          onOriginalConfig: (config, previousHeaders) => {
            originalConfig = config;
            if (previousHeaders) {
              migrationFingerprint = fingerprintUserMcpServersConfigPatch(config, previousHeaders);
            }
          },
          warn: (message) => embeddedAgentLog.warn(message),
          onServerUnavailable: (serverName, error) =>
            embeddedAgentLog.warn("skipping unavailable MCP OAuth server", {
              serverName,
              error: formatErrorMessage(error),
            }),
        });
  if (params.mcpOAuthProjection?.hasRoutes) {
    await params.mcpOAuthProjection.register(async (registration) => {
      await params.client.request("environment/add", registration, {
        signal: params.signal,
        timeoutMs: params.appServer.requestTimeoutMs,
      });
    });
  }
  const nativeSkillIsolation = await lifecycleTiming.measure("native-skill-isolation", () =>
    resolveCodexNativeSkillIsolation({
      client: params.client,
      codexHome: params.appServer.start.codexHome ?? params.appServer.start.env?.CODEX_HOME,
      cwd: params.cwd,
      home: params.appServer.start.env?.HOME,
      signal: params.signal,
      userProfile: params.appServer.start.env?.USERPROFILE,
    }),
  );
  const nativeSkillIsolationFingerprint = nativeSkillIsolation
    ? fingerprintJsonObject({
        version: 1,
        disabledUserSkillPaths: nativeSkillIsolation.disabledUserSkillPaths,
      })
    : undefined;
  const legacyUserMcpServersFingerprint = legacyFingerprintUserMcpServersConfigPatch(
    originalConfig ?? userMcpServersConfigPatch,
  );
  const identityPatch = params.mcpOAuthProjection?.identity(userMcpServersConfigPatch);
  const userMcpServersFingerprint = fingerprintUserMcpServersConfigPatch(
    originalConfig ?? userMcpServersConfigPatch,
  );
  const mcpOAuthFingerprint = params.mcpOAuthProjection?.hasRoutes
    ? fingerprintUserMcpServersConfigPatch(
        isJsonObject(identityPatch) ? identityPatch : userMcpServersConfigPatch,
      )
    : undefined;
  const environmentSelectionFingerprint = fingerprintEnvironmentSelection(
    params.environmentSelection,
  );
  const hostSystemAgentActive =
    params.hostSystemAgentActive ?? isHostScopedAgentToolActive("openclaw");
  const ringZeroActive =
    hostSystemAgentActive && isSystemAgentOnlyCodexDynamicToolAllowlist(params.params.toolsAllow);
  const messageOnlySourceReply = isMessageOnlyCodexSourceReply(params.params);
  const restrictedToolSurface =
    ringZeroActive ||
    messageOnlySourceReply ||
    params.params.requireWorkspaceOnly === true ||
    params.params.pluginHarnessToolPolicyRestricted === true;
  const allowConfiguredManagedHooks =
    params.params.pluginHarnessToolPolicyRestricted === true &&
    params.params.requireWorkspaceOnly !== true &&
    !ringZeroActive &&
    !messageOnlySourceReply &&
    params.params.scheduledRuntimeAuthority === undefined;
  const leafSubagent = params.nativeExecutionPolicy?.subagentControlScope === "none";
  const depthLimitedFeatures = leafSubagent ? ["multi_agent", "multi_agent_v2"] : [];
  const additionalDeniedFeatures = [
    ...collectCodexSafeDenyRequiredDisabledFeatures(
      params.params.pluginHarnessToolPolicySafeDeniedTools,
    ),
    ...depthLimitedFeatures,
  ];
  if (restrictedToolSurface && params.nativeCodeModeEnabled !== false) {
    throw new Error("Codex restricted tool surfaces require native code mode to be disabled");
  }
  if (!effectiveConfig) {
    effectiveConfig = await lifecycleTiming.measure("effective-config-read", () =>
      readCodexEffectiveConfig(params.client, params.cwd, { signal: params.signal }),
    );
  }
  params.config = mergeCodexNativeProjectDocThreadConfig(params.config, effectiveConfig);
  params.nativeConfig = effectiveConfig;
  if (params.shellEnvironment || params.shellGitConfigParameters) {
    params.config = mergeCodexNativeShellEnvironment(
      params.config,
      effectiveConfig.config.shell_environment_policy,
    );
  }
  const restrictedToolSurfaceInheritedMcpServerNames = restrictedToolSurface
    ? await lifecycleTiming.measure("restricted-tool-surface-mcp-policy", () =>
        readCodexInheritedMcpServerNames(params.client, params.cwd, params.signal, effectiveConfig),
      )
    : [];
  if (
    restrictedToolSurface ||
    additionalDeniedFeatures.length > 0 ||
    webSearchDenied ||
    params.nativeCodeModeEnabled !== false
  ) {
    await lifecycleTiming.measure("tool-policy-config-requirements-read", () =>
      assertCodexManagedRequirementsDoNotOverrideToolPolicy(
        params.client,
        {
          restrictedToolSurface,
          requiredNativeShell: params.nativeCodeModeEnabled !== false,
          additionalDeniedFeatures:
            additionalDeniedFeatures.length > 0 ? additionalDeniedFeatures : undefined,
          depthLimitedFeatures: depthLimitedFeatures.length > 0 ? depthLimitedFeatures : undefined,
          denyWebSearch: webSearchDenied,
          allowedManagedRequirementsFingerprint:
            params.params.requireWorkspaceOnly === true
              ? undefined
              : readScheduledCodexAppManagedRequirementsFingerprint(
                  params.params.scheduledRuntimeAuthority,
                ),
          allowConfiguredManagedHooks,
        },
        params.signal,
      ),
    );
  }
  const features = effectiveConfig?.config.features;
  if (
    params.nativeCodeModeEnabled !== false &&
    isJsonObject(features) &&
    features.shell_tool === false &&
    !CODEX_SESSION_OVERRIDABLE_LAYER_TYPES.has(
      effectiveConfig?.origins?.["features.shell_tool"]?.name.type ?? "",
    )
  ) {
    throw new Error(
      "Codex native code mode requires shell_tool, but the effective shell setting cannot be overridden. Ask your administrator to allow the shell, or select a tool policy that disables native code mode; no automation authority was captured.",
    );
  }
  const threadPlugins = params.config?.plugins;
  const deniedPluginIds = isJsonObject(threadPlugins)
    ? Object.keys(threadPlugins).filter((id) => {
        const plugin = threadPlugins[id];
        return isJsonObject(plugin) && plugin.enabled === false;
      })
    : [];
  if (
    effectiveConfig &&
    (additionalDeniedFeatures.length > 0 ||
      deniedPluginIds.length > 0 ||
      askUserDenied ||
      webSearchDenied)
  ) {
    assertCodexManagedConfigDoesNotPinDeniedSettings(effectiveConfig, {
      deniedFeatures: additionalDeniedFeatures,
      depthLimitedFeatures,
      restrictedSurfaceFeatures: restrictedToolSurface
        ? CODEX_RING_ZERO_RESTRICTED_FEATURES
        : undefined,
      deniedPluginIds,
      askUserDenied,
      webSearchDenied,
    });
  }
  const ringZeroConfigFingerprint = ringZeroActive
    ? fingerprintJsonObject({
        version: 1,
        baseInstructions: CODEX_RING_ZERO_BASE_INSTRUCTIONS,
        config: buildCodexRingZeroThreadConfigPatch(
          params.params,
          true,
          restrictedToolSurfaceInheritedMcpServerNames,
        )!,
      })
    : undefined;
  const ringZeroClientInstanceId = ringZeroActive ? params.client.getInstanceId() : undefined;
  return {
    nativeModelInputTools:
      nativeHooksRequired || modelAdmissionAvailable
        ? resolveCodexNativeModelInputTools(effectiveConfig.config)
        : undefined,
    effectiveConfig,
    contextEngineBinding,
    dynamicToolsContainDeferred,
    dynamicToolsFingerprint,
    environmentSelectionFingerprint,
    hostSystemAgentActive,
    legacyDynamicToolsFingerprint,
    legacyUserMcpServersFingerprint,
    migrationFingerprint,
    lifecycleTiming,
    nativeSkillIsolation,
    nativeSkillIsolationFingerprint,
    networkProxyConfigFingerprint,
    ringZeroActive,
    ringZeroClientInstanceId,
    ringZeroConfigFingerprint,
    restrictedToolSurface,
    restrictedToolSurfaceInheritedMcpServerNames,
    userMcpServersConfigPatch,
    userMcpServersFingerprint,
    mcpOAuthFingerprint,
    webSearchThreadConfigFingerprint,
  };
}

export async function withCodexThreadWriteCurrent(
  params: CodexStartOrResumeThreadParams,
  write: () => void,
): Promise<void> {
  await params.assertCurrentAsync?.();
  if (params.authority) {
    await params.authority.withCurrent(write);
  } else {
    write();
  }
}
