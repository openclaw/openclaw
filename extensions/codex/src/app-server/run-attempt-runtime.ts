import {
  assertContextEngineHostSupport,
  CODEX_APP_SERVER_CONTEXT_ENGINE_HOST,
  embeddedAgentLog,
  loadCodexBundleMcpThreadConfig,
  supportsModelTools,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { resolveCodexMcpToolOverridesForAgent } from "openclaw/plugin-sdk/codex-mcp-projection";
import type { CodexRunAttemptParams } from "./attempt-params.js";
import { resolveCodexStartupTimeoutMs } from "./attempt-timeouts.js";
import { prepareCodexAppServerAuthBinding } from "./auth-binding.js";
import { resolveCodexAppServerAuthAccountCacheKey } from "./auth-bridge.js";
import {
  resolveCodexAppServerFallbackApiKeyCacheKey,
  resolveCodexAppServerPreparedApiKeyCacheKey,
} from "./auth-cache-key.js";
import type { CodexAppServerClient } from "./client.js";
import { isCodexSandboxExecServerEnabled } from "./config.js";
import {
  resolveCodexAppServerHookChannelId,
  shouldEnableCodexAppServerHostedWebSearchSurface,
  shouldEnableCodexAppServerNativeToolSurface,
} from "./dynamic-tool-build.js";
import {
  resolveCodexDynamicToolsLoading,
  shouldDisableCodexToolSearchForModel,
} from "./dynamic-tool-profile.js";
import { prepareCodexNativeExecutionPolicyForRun } from "./native-execution-policy.js";
import {
  assertCodexNativeHookRelayAllowed,
  CodexManagedHooksOnlyError,
} from "./native-hook-relay.js";
import { hasCodexNativeToolCatalog } from "./native-tool-catalog.js";
import { resolveCodexProviderWebSearchSupport } from "./provider-capabilities.js";
import { isCodexResponsesOAuth } from "./responses-oauth.js";
import type { CodexAttemptConnection } from "./run-attempt-connection.js";
import {
  assertScheduledCodexAppAuthorityRuntime,
  buildLegacyScheduledCodexAppRecoveryPrompt,
} from "./scheduled-app-authority.js";
import { canResolveScheduledConfiguredMcpCreatorAuthority } from "./scheduled-configured-mcp-authority.js";
import {
  getLeasedSharedCodexAppServerClient,
  getSharedCodexAppServerClient,
  releaseCodexProbeClient,
  type CodexAppServerClientOptions,
} from "./shared-client.js";
import { fingerprintJsonObject } from "./thread-fingerprints.js";
import { resolveCodexAppServerThreadModelSelection } from "./thread-model-selection.js";
import { prepareCodexThreadPrompt } from "./thread-prompt.js";
import {
  acquireCodexToolDiscoveryClient,
  createCodexToolDiscoveryRequest,
  isCodexDefaultProviderOpenAI,
  isCodexModelListedOnConnection,
} from "./tool-discovery.js";
import { resolveCodexWebSearchPlan, type CodexNativeWebSearchSupport } from "./web-search.js";

export async function prepareCodexAttemptRuntime(connection: CodexAttemptConnection) {
  const {
    params,
    pluginConfig,
    usesSupervisionConnection,
    appServer,
    startupAuthProfileId,
    startupPreparedAuth,
    startupClientAuthProfileId,
    agentDir,
    preDynamicStartupStages,
    effectiveWorkspace,
    contextSessionKey,
    sandboxSessionKey,
    sessionAgentId,
    policyAgentId,
    sandbox,
    attemptClientFactory,
    runAbortController,
    activeContextEngine,
    mutable,
  } = connection;
  const preparedAuthBinding =
    !usesSupervisionConnection && appServer.start.homeScope !== "user" && startupAuthProfileId
      ? await prepareCodexAppServerAuthBinding({
          authProfileId: startupAuthProfileId,
          authProfileStore: params.authProfileStore,
          agentDir,
          config: params.config,
        })
      : undefined;
  assertScheduledCodexAppAuthorityRuntime(connection, params);
  const attemptAuthProfileStore = preparedAuthBinding?.authProfileStore ?? params.authProfileStore;
  const clientOptions: CodexAppServerClientOptions = {
    startOptions: appServer.start,
    pluginConfig,
    ...(startupPreparedAuth
      ? { preparedAuth: startupPreparedAuth }
      : { authProfileId: startupClientAuthProfileId }),
    authRequirement: connection.startupAuthRequirement,
    authProfileStore: attemptAuthProfileStore,
    authBindingFingerprint: preparedAuthBinding?.fingerprint,
    ...(connection.runtimeArtifactRequest
      ? {
          runtimeArtifactMode: "capture" as const,
          ...(connection.runtimeArtifactRequest.expected
            ? { expectedRuntimeArtifact: connection.runtimeArtifactRequest.expected }
            : {}),
        }
      : {}),
    agentDir,
    config: params.config,
    abandonSignal: runAbortController.signal,
    timeoutMs: appServer.requestTimeoutMs,
  };
  if (
    !connection.options.clientFactory &&
    attemptClientFactory === getLeasedSharedCodexAppServerClient &&
    !connection.runtimeArtifactRequest
  ) {
    void getSharedCodexAppServerClient({
      ...clientOptions,
      assertCurrent: connection.assertLegacyCurrent,
    }).catch((error: unknown) => {
      embeddedAgentLog.debug("codex app-server client prewarm failed", { error });
    });
  }
  const effectiveContextWindowInfo = usesSupervisionConnection
    ? undefined
    : params.contextWindowInfo;
  const effectiveRuntimeProviderId = usesSupervisionConnection
    ? (mutable.startupBinding?.modelProvider ?? "codex")
    : params.provider;
  const effectiveRuntimeModelId = usesSupervisionConnection
    ? (mutable.startupBinding?.model ?? "codex-native")
    : (connection.options.runtimeModelId ?? params.modelId);
  const threadReportedContextTokens = isSameCodexModelId(
    mutable.startupBinding?.model,
    effectiveRuntimeModelId,
  )
    ? mutable.startupContextTokens
    : undefined;
  const effectiveContextTokenBudget = usesSupervisionConnection
    ? undefined
    : (params.contextTokenBudget ??
      (threadReportedContextTokens !== undefined && params.authoredContextTokenCap !== undefined
        ? Math.min(threadReportedContextTokens, params.authoredContextTokenCap)
        : (threadReportedContextTokens ?? params.authoredContextTokenCap)));
  const {
    authProfileId: _outerAuthProfileId,
    authoredContextTokenCap: _outerAuthoredContextTokenCap,
    contextWindowInfo: _outerContextWindowInfo,
    contextTokenBudget: _outerContextTokenBudget,
    model: _outerModel,
    modelId: _outerModelId,
    provider: _outerProvider,
    runtimePlan: _outerRuntimePlan,
    requestedModelId: _outerRequestedModelId,
    fallbackReason: _outerFallbackReason,
    degradedReason: _outerDegradedReason,
    fastMode: _outerFastMode,
    ...paramsWithoutOuterNativeOwnership
  } = params;
  const supervisedRuntimeModel = {
    id: effectiveRuntimeModelId,
    name: effectiveRuntimeModelId,
    provider: effectiveRuntimeProviderId,
    api: "openai-chatgpt-responses",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: undefined,
    maxTokens: undefined,
  } as unknown as CodexRunAttemptParams["model"];
  const legacyScheduledAppRecoveryPrompt = buildLegacyScheduledCodexAppRecoveryPrompt(params);
  const runtimeParams: CodexRunAttemptParams = usesSupervisionConnection
    ? {
        ...paramsWithoutOuterNativeOwnership,
        provider: "codex",
        modelId: effectiveRuntimeModelId,
        model: supervisedRuntimeModel,
        fastMode: _outerFastMode,
        sessionKey: contextSessionKey,
      }
    : {
        ...params,
        authProfileStore: attemptAuthProfileStore,
        sessionKey: contextSessionKey,
        ...(legacyScheduledAppRecoveryPrompt
          ? {
              extraSystemPrompt: [params.extraSystemPrompt, legacyScheduledAppRecoveryPrompt]
                .filter((value): value is string => Boolean(value?.trim()))
                .join("\n\n"),
            }
          : {}),
        ...(startupAuthProfileId ? { authProfileId: startupAuthProfileId } : {}),
      };
  const nativeBinding =
    usesSupervisionConnection && !mutable.startupBinding?.pendingSupervisionBranch
      ? mutable.startupBinding
      : undefined;
  const nativeModel = nativeBinding?.model?.trim();
  const nativeProvider = nativeBinding?.modelProvider?.trim();
  const preparedRuntimePrompt =
    nativeModel && nativeProvider
      ? prepareCodexThreadPrompt(runtimeParams, { provider: nativeProvider, modelId: nativeModel })
      : undefined;
  const startupAuthAccountCacheKey =
    usesSupervisionConnection || connection.workerHostedCloud || connection.nativeCommandAuth
      ? undefined
      : startupPreparedAuth?.kind === "api-key"
        ? resolveCodexAppServerPreparedApiKeyCacheKey(startupPreparedAuth.apiKey)
        : startupPreparedAuth?.kind === "profile"
          ? startupPreparedAuth.snapshot?.secretFreeCacheKey
          : await resolveCodexAppServerAuthAccountCacheKey({
              authProfileId: startupAuthProfileId,
              authProfileStore: attemptAuthProfileStore,
              agentDir,
              config: params.config,
            });
  const startupEnvApiKeyCacheKey =
    usesSupervisionConnection ||
    connection.workerHostedCloud ||
    connection.nativeCommandAuth ||
    startupPreparedAuth ||
    startupAuthProfileId
      ? undefined
      : resolveCodexAppServerFallbackApiKeyCacheKey({ startOptions: appServer.start });
  preDynamicStartupStages.mark("auth-cache");
  const codexMcpToolOverrides = resolveCodexMcpToolOverridesForAgent(params.config, {
    agentId: sessionAgentId,
    toolOverrides: params.toolOverrides,
  });
  const metadataSnapshot = params.preparedModelRuntime?.metadataSnapshot;
  const bundleManifestRegistry =
    metadataSnapshot?.pluginIds === undefined ? metadataSnapshot?.manifestRegistry : undefined;
  const toolsAllow = params.exactToolGrant?.allow ?? params.toolsAllow;
  const bundleMcpThreadConfig = await loadCodexBundleMcpThreadConfig({
    workspaceDir: effectiveWorkspace,
    agentId: sessionAgentId,
    cfg: params.config,
    toolsEnabled: usesSupervisionConnection || supportsModelTools(params.model),
    disableTools: params.disableTools || params.requireWorkspaceOnly === true,
    toolsAllow,
    manifestRegistry: bundleManifestRegistry,
    toolOverrides: codexMcpToolOverrides,
  });
  const authenticatedScheduledMode =
    params.trigger === "cron" &&
    params.scheduledToolPolicy !== undefined &&
    toolsAllow !== undefined;
  const scheduledConfiguredMcpSurface =
    authenticatedScheduledMode &&
    (bundleMcpThreadConfig.staticServerNames.length > 0 ||
      mutable.startupBinding?.configuredMcpOwnershipVersion === 1);
  const cronCreatorAuthorityCapability = params.cronCreatorAuthorityCapability;
  const hasFreshCreatorAuthority =
    cronCreatorAuthorityCapability?.active === true &&
    !(
      cronCreatorAuthorityCapability.managementEntitlement &&
      cronCreatorAuthorityCapability.callerOrigin.kind === "unknown"
    ) &&
    cronCreatorAuthorityCapability.runId === params.runId &&
    !cronCreatorAuthorityCapability.signal.aborted;
  const mayResolveScheduledConfiguredMcpCreatorAuthority =
    !authenticatedScheduledMode &&
    canResolveScheduledConfiguredMcpCreatorAuthority({
      trigger: params.trigger,
      connectionClass: appServer.connectionClass,
      bindingKind: connection.bindingIdentity.kind,
      bindingSessionKey:
        connection.bindingIdentity.kind === "session"
          ? connection.bindingIdentity.sessionKey
          : undefined,
      sessionKey: params.sessionKey,
      usesSupervisionConnection,
      preservesNativeModel: mutable.startupBinding?.preserveNativeModel === true,
      senderIsOwner: params.senderIsOwner,
      hasFreshCreatorAuthority,
      senderId: params.senderId,
      inputProvenance: params.inputProvenance,
      trustedInternalHandoff: params.trustedInternalHandoff,
      spawnedBy: params.spawnedBy,
      scheduledToolPolicy: params.scheduledToolPolicy,
      hasStaticConfiguredMcp: bundleMcpThreadConfig.staticServerNames.length > 0,
    });
  preDynamicStartupStages.mark("bundle-mcp");
  const sandboxExecServerEnabled = isCodexSandboxExecServerEnabled(pluginConfig, sandbox);
  const nativeExecutionPolicy = await prepareCodexNativeExecutionPolicyForRun(runtimeParams, {
    agentId: policyAgentId,
    runtimeSessionKey: sandboxSessionKey,
    sandbox,
  });
  let handedOff = false;
  let toolDiscoveryClient:
    | {
        client: CodexAppServerClient;
        release: () => void;
        modelListedOnConnection: boolean;
      }
    | undefined;
  try {
    connection.assertCurrent();
    let nativeToolSurfaceEnabled = shouldEnableCodexAppServerNativeToolSurface(
      runtimeParams,
      sandbox,
      {
        agentId: policyAgentId,
        runtimeSessionKey: sandboxSessionKey,
        sandboxExecServerEnabled,
        nativeExecutionPolicy,
      },
    );
    let hostedWebSearchSurfaceEnabled =
      nativeToolSurfaceEnabled ||
      shouldEnableCodexAppServerHostedWebSearchSurface(runtimeParams, sandbox, {
        agentId: policyAgentId,
        runtimeSessionKey: sandboxSessionKey,
        sandboxExecServerEnabled,
        nativeExecutionPolicy,
      });
    if (
      nativeToolSurfaceEnabled &&
      sandbox?.enabled &&
      sandbox.backend &&
      params.hostCapabilities.retainSourceAuthority
    ) {
      const client = await attemptClientFactory({
        ...clientOptions,
        assertCurrent: connection.assertCurrent,
        agentId: sessionAgentId,
      });
      try {
        connection.assertCurrent();
        await assertCodexNativeHookRelayAllowed(
          client,
          runAbortController.signal,
          appServer.requestTimeoutMs,
        );
        connection.assertCurrent();
      } catch (error) {
        if (!(error instanceof CodexManagedHooksOnlyError)) {
          throw error;
        }
        connection.assertCurrent();
        nativeToolSurfaceEnabled = false;
        hostedWebSearchSurfaceEnabled = false;
        embeddedAgentLog.info("Codex managed-only hooks require sandbox-backed OpenClaw tools");
      } finally {
        await releaseCodexProbeClient(
          client,
          attemptClientFactory,
          connection.callerOwnedAttemptClient,
        );
      }
    }
    const configuredMcpSurface =
      params.requireWorkspaceOnly === true
        ? undefined
        : scheduledConfiguredMcpSurface
          ? "scheduled"
          : !nativeToolSurfaceEnabled && bundleMcpThreadConfig.staticServerNames.length > 0
            ? "transient"
            : undefined;
    preDynamicStartupStages.mark("native-tool-surface");
    const webSearchPlan = resolveCodexWebSearchPlan({
      config: params.config,
      disableTools: params.disableTools,
      nativeToolSurfaceEnabled: hostedWebSearchSurfaceEnabled,
    });
    const supervisedSearchFingerprint =
      usesSupervisionConnection && !mutable.startupBinding?.pendingSupervisionBranch
        ? mutable.startupBinding?.webSearchThreadConfigFingerprint
        : undefined;
    let nativeProviderWebSearchSupport: CodexNativeWebSearchSupport;
    if (isCodexResponsesOAuth(startupPreparedAuth)) {
      nativeProviderWebSearchSupport = "supported";
    } else if (
      webSearchPlan.kind !== "native-hosted" ||
      supervisedSearchFingerprint ===
        fingerprintJsonObject(resolveCodexWebSearchPlan({ disableTools: true }).threadConfig)
    ) {
      nativeProviderWebSearchSupport = "unsupported";
    } else if (supervisedSearchFingerprint === fingerprintJsonObject(webSearchPlan.threadConfig)) {
      nativeProviderWebSearchSupport = "supported";
    } else {
      nativeProviderWebSearchSupport = await resolveCodexProviderWebSearchSupport({
        clientFactory: attemptClientFactory,
        callerOwnedClient: connection.callerOwnedAttemptClient,
        appServer,
        authProfileId: startupClientAuthProfileId,
        preparedAuth: startupPreparedAuth,
        agentDir,
        config: params.config,
        expectedNativeModelProvider: usesSupervisionConnection
          ? mutable.startupBinding?.modelProvider
          : undefined,
        modelProviderOverride: usesSupervisionConnection
          ? undefined
          : (
              await resolveCodexAppServerThreadModelSelection({
                homeScope: appServer.start.homeScope,
                provider: params.provider,
                model: params.modelId,
                binding: mutable.startupBinding,
                authProfileId: startupAuthProfileId,
                authProfileStore: attemptAuthProfileStore,
                agentDir,
                config: params.config,
              })
            ).modelProvider,
        signal: runAbortController.signal,
      });
    }
    preDynamicStartupStages.mark("provider-capabilities");
    for (const diagnostic of bundleMcpThreadConfig.diagnostics) {
      embeddedAgentLog.warn(`bundle-mcp: ${diagnostic.pluginId}: ${diagnostic.message}`);
    }
    if (activeContextEngine) {
      assertContextEngineHostSupport({
        contextEngine: activeContextEngine,
        operation: "agent-run",
        host: CODEX_APP_SERVER_CONTEXT_ENGINE_HOST,
      });
    }
    const hookChannelId = resolveCodexAppServerHookChannelId(params, sandboxSessionKey);
    preDynamicStartupStages.mark("context-engine-support");
    const discoverySelection =
      !nativeToolSurfaceEnabled &&
      !usesSupervisionConnection &&
      !mutable.startupBinding?.preserveNativeModel &&
      !hasCodexNativeToolCatalog(mutable.startupBinding) &&
      !isCodexResponsesOAuth(startupPreparedAuth) &&
      params.disableTools !== true &&
      params.toolsAllow?.length !== 0 &&
      supportsModelTools(params.model) &&
      appServer.connectionClass !== "remote" &&
      resolveCodexDynamicToolsLoading(pluginConfig) === "searchable" &&
      !shouldDisableCodexToolSearchForModel(effectiveRuntimeModelId)
        ? await resolveCodexAppServerThreadModelSelection({
            homeScope: appServer.start.homeScope,
            provider: runtimeParams.provider,
            model: effectiveRuntimeModelId,
            binding: mutable.startupBinding,
            authProfileId: runtimeParams.authProfileId,
            authProfileStore: runtimeParams.authProfileStore,
            agentDir,
            config: params.config,
          })
        : undefined;
    connection.assertCurrent();
    if (
      discoverySelection &&
      (discoverySelection.modelProvider === undefined ||
        discoverySelection.modelProvider === "openai")
    ) {
      const assertDiscoveryCurrent = () => {
        connection.assertCurrent();
        nativeExecutionPolicy.source?.();
        connection.authority.assertLegacyCurrent();
      };
      const lease = await acquireCodexToolDiscoveryClient({
        factory: attemptClientFactory,
        callerOwnedAttemptClient: connection.callerOwnedAttemptClient,
        options: {
          ...clientOptions,
          assertCurrent: assertDiscoveryCurrent,
          agentId: sessionAgentId,
        },
        timeoutMs: resolveCodexStartupTimeoutMs({
          timeoutMs: params.timeoutMs,
          requestTimeoutMs: appServer.requestTimeoutMs,
          timeoutFloorMs: connection.options.startupTimeoutFloorMs,
        }),
        signal: runAbortController.signal,
        onTimeout: () => runAbortController.abort("codex_startup_timeout"),
      });
      toolDiscoveryClient = { ...lease, modelListedOnConnection: false };
      const { client } = lease;
      connection.assertCurrent();
      const discovery = {
        request: createCodexToolDiscoveryRequest({
          client,
          signal: runAbortController.signal,
          timeoutMs: appServer.requestTimeoutMs,
          assertCurrent: assertDiscoveryCurrent,
        }),
        signal: runAbortController.signal,
      };
      toolDiscoveryClient.modelListedOnConnection =
        (await isCodexDefaultProviderOpenAI(discovery)) &&
        (await isCodexModelListedOnConnection({ ...discovery, model: discoverySelection.model }));
      connection.assertCurrent();
    }
    handedOff = true;
    return {
      connection,
      toolDiscoveryClient,
      clientOptions,
      preparedAuthBinding,
      runtimeParams,
      preparedRuntimePrompt,
      effectiveContextWindowInfo,
      effectiveContextTokenBudget,
      effectiveRuntimeProviderId,
      effectiveRuntimeModelId,
      startupAuthAccountCacheKey,
      startupEnvApiKeyCacheKey,
      bundleMcpThreadConfig,
      bundleManifestRegistry,
      authenticatedScheduledMode,
      configuredMcpSurface,
      canResolveScheduledConfiguredMcpCreatorAuthority:
        mayResolveScheduledConfiguredMcpCreatorAuthority,
      codexMcpToolOverrides,
      sandboxExecServerEnabled,
      nativeToolSurfaceEnabled,
      hostedWebSearchSurfaceEnabled,
      nativeExecutionPolicy,
      nativeProviderWebSearchSupport,
      hookChannelId,
    };
  } finally {
    if (!handedOff) {
      toolDiscoveryClient?.release();
      nativeExecutionPolicy.release();
    }
  }
}

export type CodexAttemptRuntime = Awaited<ReturnType<typeof prepareCodexAttemptRuntime>>;

function isSameCodexModelId(a: string | undefined, b: string | undefined): boolean {
  const left = a?.trim().toLowerCase();
  const right = b?.trim().toLowerCase();
  if (!left || !right) {
    return false;
  }
  return left === right || left.endsWith(`/${right}`) || right.endsWith(`/${left}`);
}
