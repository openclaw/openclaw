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
import { collectCodexSafeDenyRequiredDisabledFeatures } from "../../native-tool-policy.js";
import { normalizeCodexAppServerBindingModelProvider } from "./auth-profile.js";
import { readCodexThreadToolResultMaxBytes } from "./client-fork-settings.js";
import {
  CODEX_SESSION_OVERRIDABLE_LAYER_TYPES,
  readCodexConfigValue,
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
  const unavailable = () =>
    new AgentHarnessPreflightError(
      "This Codex connection cannot enforce your operator role's model policy. Use an OpenClaw-managed connection with an owned inference route; no turn was sent.",
    );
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
      throw unavailable();
    }
  } finally {
    source.release();
  }
}

/** Preserve the selected provider when only its physical thread must be replaced. */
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
        timeoutMs: Math.min(params.appServer.requestTimeoutMs, 2500),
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
  // Each retry starts from caller configuration, never a previously injected private URL.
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
      // Body-only limits exclude the initial prefix, which can exceed the serving ceiling.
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
  // Supervision threads render for the native model they resume on, not the outer route's.
  const resumeAttempt = (binding: CodexAppServerThreadBinding) =>
    binding.connectionScope === "supervision" && binding.model
      ? { ...params.params, modelId: binding.model }
      : params.params;
  // Rendering and request construction reuse one preparation per selected native identity.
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
      // A fresh supervised branch learns its identity from its native probe response.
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
        // A model profile does not grant prompt ownership to an adopted native thread.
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
    // Start requests take their prompt options from `params`, as this omitted binding does.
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
    return {
      ...binding,
      preparedServiceTier: params.appServer.serviceTier,
      preparedToolResultMaxBytes: readCodexThreadToolResultMaxBytes(
        params.client,
        binding.threadId,
      ),
      // Preflight stored its effective config here; reporting reuses it instead of re-reading.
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

/** A run's own prompt-cache key, scoped to its agent: equal keys never share a route across agents. */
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
): JsonObject | undefined {
  return applyCodexNativeSkillIsolation(
    mergeCodexThreadConfigs(
      params.config,
      context.userMcpServersConfigPatch,
      pluginConfigPatch,
      finalConfigPatch,
    ),
    context.nativeSkillIsolation,
  );
}

export async function prepareCodexThreadLifecyclePreflight(params: CodexStartOrResumeThreadParams) {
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
  // Slow resumes must be diagnosable without enabling a profiler beforehand.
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
  const webSearchPlan = lifecycleTiming.measureSync("web-search-plan", () =>
    resolveCodexWebSearchPlan({
      config: params.params.config,
      disableTools: params.params.disableTools,
      nativeToolSurfaceEnabled: params.nativeCodeModeEnabled,
      nativeProviderWebSearchSupport: params.nativeProviderWebSearchSupport,
      webSearchAllowed: params.webSearchAllowed,
    }),
  );
  const webSearchThreadConfigFingerprint = fingerprintJsonObject(webSearchPlan.threadConfig);
  const networkProxyConfigFingerprint = params.appServer.networkProxy?.configFingerprint;
  const contextEngineBinding = lifecycleTiming.measureSync("context-engine-binding", () =>
    buildContextEngineBinding(params.params, params.contextEngineProjection),
  );
  const userMcpServersConfigPatch =
    params.userMcpServersEnabled === false
      ? undefined
      : await buildCodexUserMcpServersThreadConfigPatchForRun({
          run: params.params,
          cwd: params.cwd,
          agentId: params.agentId ?? params.params.agentId,
          allowLiteralOAuthProjection: params.appServer.connectionClass !== "remote",
          warn: (message) => embeddedAgentLog.warn(message),
          onServerUnavailable: (serverName, error) =>
            embeddedAgentLog.warn("skipping unavailable MCP OAuth server", {
              serverName,
              error: formatErrorMessage(error),
            }),
        });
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
  const legacyUserMcpServersFingerprint =
    legacyFingerprintUserMcpServersConfigPatch(userMcpServersConfigPatch);
  const userMcpServersFingerprint = fingerprintUserMcpServersConfigPatch(userMcpServersConfigPatch);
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
  // A hidden child at its current depth cap cannot delegate through Codex either.
  const leafSubagent = params.nativeExecutionPolicy?.subagentControlScope === "none";
  const additionalDeniedFeatures = [
    ...collectCodexSafeDenyRequiredDisabledFeatures(
      params.params.pluginHarnessToolPolicySafeDeniedTools,
    ),
    ...(leafSubagent ? ["multi_agent", "multi_agent_v2"] : []),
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
          allowedManagedRequirementsFingerprint:
            params.params.requireWorkspaceOnly === true
              ? undefined
              : readScheduledCodexAppManagedRequirementsFingerprint(
                  params.params.scheduledRuntimeAuthority,
                ),
          // Plugin policy restricts model-visible tools, while configured hooks are
          // administrator policy. Stricter and detached surfaces remain fail closed.
          allowConfiguredManagedHooks,
        },
        params.signal,
      ),
    );
  }
  const features = effectiveConfig?.config.features;
  // Legacy managed layers outrank session flags without appearing in requirements.
  // Their effective shell denial must fence native capture before thread startup.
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
  // Legacy managed layers can also pin denied features on outside requirements, as a
  // boolean, an alias such as collab, or a table such as [features.multi_agent_v2].
  // The same holds for plugins this thread disables, such as Computer Use under a
  // `computer` deny.
  const threadPlugins = params.config?.plugins;
  const deniedPluginIds = isJsonObject(threadPlugins)
    ? Object.keys(threadPlugins).filter((id) => {
        const plugin = threadPlugins[id];
        return isJsonObject(plugin) && plugin.enabled === false;
      })
    : [];
  if (additionalDeniedFeatures.length > 0 || deniedPluginIds.length > 0) {
    assertCodexManagedConfigDoesNotPinDeniedFeatures(
      effectiveConfig.config,
      effectiveConfig.origins,
      effectiveConfig.layers,
      [
        ...additionalDeniedFeatures.map((feature) => ({
          label: `feature ${feature}`,
          paths: [feature, ...(CODEX_LEGACY_FEATURE_ALIASES.get(feature) ?? [])].map(
            (key) => `features.${key}`,
          ),
        })),
        ...deniedPluginIds.map((id) => ({ label: `plugin ${id}`, paths: [`plugins.${id}`] })),
      ],
    );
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
    webSearchThreadConfigFingerprint,
  };
}

/** Refresh async requester facts after lifecycle preparation, before binding write admission. */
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

const CODEX_LEGACY_FEATURE_ALIASES: ReadonlyMap<string, readonly string[]> = new Map([
  ["multi_agent", ["collab"]],
  ["image_generation", ["imagegenext"]],
]);

const isCodexSettingEnabled = (value: unknown) =>
  value === true || (isJsonObject(value) && value.enabled === true);

/** Whether an active layer that session flags cannot override itself enables one of these settings. */
function codexManagedLayerEnablesSetting(
  layers: readonly unknown[] | null | undefined,
  paths: readonly string[],
): boolean {
  return (
    layers?.some((layer) => {
      if (
        !isJsonObject(layer) ||
        layer.disabledReason ||
        !isJsonObject(layer.name) ||
        typeof layer.name.type !== "string" ||
        CODEX_SESSION_OVERRIDABLE_LAYER_TYPES.has(layer.name.type) ||
        !isJsonObject(layer.config)
      ) {
        return false;
      }
      const config = layer.config;
      return paths.some((path) => isCodexSettingEnabled(readCodexConfigValue(config, path)));
    }) === true
  );
}

/** Rejects a non-overridable effective setting that enables a denied feature or plugin. */
function assertCodexManagedConfigDoesNotPinDeniedFeatures(
  config: JsonObject,
  origins: Record<string, { name: { type: string } } | undefined> | undefined,
  layers: readonly unknown[] | null | undefined,
  denied: readonly { label: string; paths: readonly string[] }[],
): void {
  for (const { label, paths } of denied) {
    for (const path of paths) {
      if (!isCodexSettingEnabled(readCodexConfigValue(config, path))) {
        continue;
      }
      // Codex reports a table's (and a boolean's) origin on its enabled field.
      // Built-in defaults have no origin and remain overridable by session flags, so
      // an origin-less value is managed only when an active managed layer enables it.
      const origin = origins?.[`${path}.enabled`] ?? origins?.[path];
      const nonOverridable = origin
        ? !CODEX_SESSION_OVERRIDABLE_LAYER_TYPES.has(origin.name.type)
        : codexManagedLayerEnablesSetting(layers, paths);
      if (nonOverridable) {
        throw new Error(`Codex tool policy cannot override managed ${label}`);
      }
    }
  }
}
