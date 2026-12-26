import { isDeepStrictEqual } from "node:util";
import { embeddedAgentLog } from "openclaw/plugin-sdk/agent-harness-runtime";
import { isIncognitoSessionKey } from "openclaw/plugin-sdk/session-key-runtime";
import { codexAppIdentityKey } from "./app-identity.js";
import { closeCodexStartupClientBestEffort } from "./attempt-client-cleanup.js";
import {
  isCodexAppServerLiveThreadBackgroundOnly,
  isCodexAppServerLiveThreadClaimed,
  isCodexAppServerLiveThreadProtected,
} from "./client-runtime.js";
import { CodexAppServerRpcError } from "./client.js";
import { injectCodexHistoryDelta } from "./context-engine-history.js";
import { joinPresentSections } from "./developer-instruction-sections.js";
import { hasCodexNativeToolCatalog, loadCodexNativeToolCatalog } from "./native-tool-catalog.js";
import { buildCodexAppServerConnectionFingerprint } from "./plugin-app-cache-key.js";
import { resolveCodexExplicitAppEnablement } from "./plugin-thread-app-admission.js";
import {
  differsOnlyByCodexAppOwnershipAlias,
  isCodexPluginThreadBindingStale,
  type CodexPluginThreadConfig,
} from "./plugin-thread-config.js";
import { isJsonObject } from "./protocol.js";
import { isCodexResponsesOAuthRun } from "./responses-oauth.js";
import {
  assertCodexBindingMayBeReplaced,
  type CodexAppServerPendingSupervisionBranch,
  type CodexAppServerThreadBinding,
  sessionBindingIdentity,
} from "./session-binding.js";
import {
  isTransientWebSearchRestriction,
  shouldRecheckRecoverablePluginBinding,
  shouldRotateCodexAppServerBindingForRuntime,
  shouldRotateCodexMultiAgentBinding,
} from "./thread-binding-policy.js";
import { isContextEngineBindingCompatible } from "./thread-context-engine.js";
import {
  areCodexDynamicToolFingerprintsCompatible,
  areUserMcpServersFingerprintsCompatible,
  fingerprintJsonObject,
  shouldStartTransientNoToolThread,
} from "./thread-fingerprints.js";
import {
  resumePendingCodexThread,
  prepareCodexThreadResume,
  withCodexThreadLifecycleBinding,
} from "./thread-lifecycle-adoption.js";
import { resumeExistingCodexThread, startFreshCodexThread } from "./thread-lifecycle-io.js";
import {
  buildCodexThreadBindingPolicy,
  buildCodexThreadRequestConfig,
  prepareCodexThreadLifecyclePreflight,
  prepareCodexThreadFinalConfigPatch,
  prepareCodexThreadRequestContext,
  publishCodexThreadInferenceBinding,
  resolveCodexThreadAgentDir,
  type CodexThreadRequestContext,
} from "./thread-lifecycle-preflight.js";
import { qualifyCodexProjectionBackgroundWork } from "./thread-lifecycle-projection.js";
import type {
  CodexAppServerThreadLifecycleBinding,
  CodexStartOrResumeThreadParams,
} from "./thread-lifecycle-types.js";
import {
  releaseCodexBoundLiveThread,
  throwIfCodexThreadLifecycleAborted,
  tryReuseCodexLiveThread,
} from "./thread-lifecycle-warm.js";
import { assertCodexNativeContextFallbackAllowed, assertReviewedThread } from "./thread-policy.js";
import { splitCodexExtraSystemPrompt } from "./thread-prompt.js";
import { matchCodexRemoteResumeRuntimeFingerprint } from "./thread-remote-runtime.js";
import { isTransientCodexRestrictedTurn } from "./thread-restricted-resume.js";
import { materializePendingSupervisionBranch } from "./thread-supervision.js";
import { resolveCodexWebSearchPlan } from "./web-search.js";

function lostAdmittedApps(
  previous: CodexAppServerThreadBinding | undefined,
  current: CodexPluginThreadConfig,
  nativeConfig: CodexStartOrResumeThreadParams["nativeConfig"],
  accountAppRecoveryEnabled: boolean,
): boolean {
  const admitted = previous?.pluginAppPolicyContext?.apps;
  if (!admitted || current.diagnostics.some((item) => item.code === "plugin_config_timeout")) {
    return false;
  }
  const layers =
    nativeConfig?.layers?.flatMap((layer) =>
      isJsonObject(layer) && layer.disabledReason == null && isJsonObject(layer.config)
        ? [layer.config]
        : [],
    ) ?? [];
  return Object.entries(admitted).some(
    ([id, app]) =>
      !Object.hasOwn(current.policyContext.apps, id) &&
      (app.source === "account"
        ? accountAppRecoveryEnabled
        : current.policyContext.pluginAppIds[app.configKey]?.some(
            (ownedId) => codexAppIdentityKey(ownedId) === codexAppIdentityKey(id),
          )) &&
      resolveCodexExplicitAppEnablement(layers, id) !== false,
  );
}

export async function startOrResumeThread(
  input: CodexStartOrResumeThreadParams,
): Promise<CodexAppServerThreadLifecycleBinding> {
  const incognito = isIncognitoSessionKey(input.params.sessionKey);
  const clientId = input.client.getInstanceId();
  let cleanupWarmBinding: (() => Promise<void>) | undefined;
  const prepare: Parameters<typeof withCodexThreadLifecycleBinding>[1] = async (
    bindingIdentity,
    saved,
    authority,
  ) => {
    const assert = authority.assertCurrent;
    const params: CodexStartOrResumeThreadParams = {
      ...input,
      assertCurrent: assert,
      authority,
    };
    const expectedOwnership = params.params.expectedSessionRuntimeOwnership;
    let binding = assertReviewedThread(params.params.providerReviewAcknowledgment, saved);
    let selectionBinding = binding;
    const assertReplacementAllowed = (operation: string) => {
      if (params.params.providerReviewAcknowledgment) {
        throw new Error(
          `Cannot acknowledge provider review while ${operation}. The reviewed thread is preserved; ` +
            "restore its original tools and runtime configuration, then retry the acknowledgment from the original conversation.",
        );
      }
      assertCodexBindingMayBeReplaced(binding, operation, expectedOwnership);
    };
    if (hasCodexNativeToolCatalog(binding)) {
      const nativeCatalog = await loadCodexNativeToolCatalog({
        client: params.client,
        binding,
        appServer: params.appServer,
        agentDir: resolveCodexThreadAgentDir(params),
        authority,
        assertCurrent: () => {
          params.signal?.throwIfAborted();
          assert();
        },
      });
      if (!isDeepStrictEqual(params.dynamicTools, nativeCatalog)) {
        throw new Error(
          "Saved Codex declarations changed after tool preparation; retry the turn on its preserved native thread.",
        );
      }
    }
    const preflight = await prepareCodexThreadLifecyclePreflight(params);
    const callerConfig = params.config;
    const {
      contextEngineBinding,
      dynamicToolsContainDeferred,
      dynamicToolsFingerprint,
      hostSystemAgentActive,
      legacyDynamicToolsFingerprint,
      legacyUserMcpServersFingerprint,
      lifecycleTiming,
      nativeSkillIsolationFingerprint,
      networkProxyConfigFingerprint,
      ringZeroActive,
      ringZeroClientInstanceId,
      ringZeroConfigFingerprint,
      restrictedToolSurface,
      restrictedToolSurfaceInheritedMcpServerNames,
      userMcpServersFingerprint,
      webSearchThreadConfigFingerprint,
    } = preflight;
    let retainBackgroundPredecessor = false;
    let replacementPredecessor: CodexAppServerThreadBinding | undefined;
    const initialBoundThreadId = binding?.threadId;
    const initialBoundClientId = binding?.clientId;
    const initialBoundRestrictedThread = Boolean(binding?.restrictedThreadConfigFingerprint);
    const throwIfAborted = () => throwIfCodexThreadLifecycleAborted(params.signal);
    const turnContext = splitCodexExtraSystemPrompt(params.params).turn;
    let serviceTierAdmission: CodexThreadRequestContext["serviceTierAdmission"] | undefined;
    const prepareRequestContext = async () => {
      const context = await prepareCodexThreadRequestContext(params, {
        binding,
        selectionBinding,
        bindingIdentity,
        clientId,
        config: callerConfig,
        preflight,
        serviceTierAdmission,
        assertCurrent: assert,
        throwIfAborted,
      });
      serviceTierAdmission = context.serviceTierAdmission;
      if (!params.inferenceRoute) {
        assertCodexNativeContextFallbackAllowed(
          params.client,
          binding?.threadId,
          turnContext,
          "before-thread-write",
        );
      }
      params.refreshableInstructions = params.inferenceRoute
        ? input.refreshableInstructions
        : joinPresentSections(input.refreshableInstructions, input.turnRefreshableInstructions) ||
          undefined;
      params.developerInstructions =
        params.inferenceRoute || input.developerInstructions === undefined
          ? input.developerInstructions
          : joinPresentSections(input.developerInstructions, turnContext);
      return context;
    };
    const releaseRetainedThread = async (
      threadId: string,
      ownerClientId = initialBoundClientId,
      assertCurrent?: () => void,
      phase: "release" | "resume" | "after-write" = "release",
    ) => {
      const wait =
        phase !== "after-write" && ownerClientId && ownerClientId !== clientId
          ? params.onPrewriteHandoffWait
          : undefined;
      wait?.(true);
      const released = await releaseCodexBoundLiveThread({
        client: params.client,
        clientId,
        ownerClientId,
        abandonClient: params.abandonClient,
        lifecycleTiming,
        threadId,
        assertCurrent,
        withCurrent: authority.withCurrent,
        signal: params.signal,
        onHandoffCancelled: phase === "after-write" ? undefined : params.onPrewriteHandoffCancelled,
        resumeStart: phase === "resume" ? params.appServer.start : undefined,
      });
      wait?.(false);
      return released;
    };
    if (binding?.pendingSupervisionBranch) {
      if (params.params.providerReviewAcknowledgment) {
        assertReplacementAllowed("branching the reviewed native thread");
      }
      const requestContext = await prepareRequestContext();
      await releaseRetainedThread(binding.threadId);
      const pendingBinding = binding as CodexAppServerThreadBinding & {
        pendingSupervisionBranch: CodexAppServerPendingSupervisionBranch;
      };
      const pluginThreadConfig = params.pluginThreadConfig?.enabled
        ? await lifecycleTiming.measure("plugin-config-build", () =>
            params.pluginThreadConfig?.build(),
          )
        : undefined;
      const finalConfigPatch = await prepareCodexThreadFinalConfigPatch(
        params,
        requestContext.nativeModelInputTools,
      );
      const config = lifecycleTiming.measureSync("merge-thread-config", () =>
        buildCodexThreadRequestConfig(
          params,
          preflight,
          pluginThreadConfig?.configPatch,
          finalConfigPatch.configPatch,
        ),
      );
      return publishCodexThreadInferenceBinding(
        params,
        await materializePendingSupervisionBranch({
          ...params,
          abandonClient:
            params.abandonClient ?? (() => closeCodexStartupClientBestEffort(params.client)),
          bindingIdentity,
          authority,
          binding: pendingBinding,
          attempt: params.params,
          config,
          hostSystemAgentActive,
          restrictedToolSurface,
          restrictedToolSurfaceInheritedMcpServerNames,
          provisionalAppIds: pluginThreadConfig?.provisionalAppIds,
          throwIfAborted: () => {
            params.assertCurrent?.();
            requestContext.assertInferenceConfig(config);
          },
          lifecycleTiming,
          normalizeBindingModelProvider: requestContext.normalizeBindingModelProvider,
          bindingPatch: {
            cwd: params.cwd,
            ...(clientId ? { clientId } : {}),
            authProfileId: undefined,
            agentWorkspaceDeveloperInstructions: params.agentWorkspaceDeveloperInstructions,
            preserveNativeModel: true,
            ...buildCodexThreadBindingPolicy(params, preflight),
            webSearchThreadConfigFingerprint,
            mcpServersFingerprint:
              params.mcpServersFingerprintEvaluated === true
                ? params.mcpServersFingerprint
                : pendingBinding.mcpServersFingerprint,
            nativeHookRelayGeneration: finalConfigPatch.nativeHookRelayGeneration,
            appServerRuntimeFingerprint: buildCodexAppServerConnectionFingerprint(
              params.appServer,
              params.params.agentDir,
            ),
            pluginAppsFingerprint: pluginThreadConfig?.fingerprint,
            pluginAppsInputFingerprint: pluginThreadConfig?.inputFingerprint,
            pluginAppPolicyContext: pluginThreadConfig?.policyContext,
            conversationSourceTransferComplete: true,
          },
        }),
      );
    }
    const stageBindingReplacement = (operation: string) => {
      const current = binding;
      if (!current?.threadId) {
        return;
      }
      assertReplacementAllowed(operation);
      assert();
      replacementPredecessor = current;
      binding = undefined;
    };
    const rotateStaleBinding = (
      current: CodexAppServerThreadBinding,
      changed: string,
      details?: Record<string, unknown>,
    ) => {
      embeddedAgentLog.info(`codex app-server ${changed} changed; starting a new thread`, {
        threadId: current.threadId,
        ...details,
      });
      stageBindingReplacement(`changing ${changed}`);
    };
    const transientDelegationRestriction =
      params.params.delegationCapability === "report_only" ||
      params.params.delegationCapability === "host_only";
    const persistentWebSearchRestriction =
      params.webSearchAllowed === false && params.persistentWebSearchAllowed === false;
    const transientNativeToolRestriction = isTransientCodexRestrictedTurn(
      params.params,
      hostSystemAgentActive,
    );
    const transientWebSearchRestriction =
      !ringZeroActive && isTransientWebSearchRestriction(params);
    let preserveExistingBinding =
      params.ephemeral === true ||
      transientNativeToolRestriction ||
      transientWebSearchRestriction ||
      transientDelegationRestriction ||
      (!ringZeroActive &&
        params.nativeProviderWebSearchSupport === "unknown" &&
        !binding?.threadId);
    let restrictedResumeCandidate = false;
    if (binding?.pendingResumeConfiguration) {
      const resumed = await resumePendingCodexThread(params, {
        ...(await prepareRequestContext()),
        binding,
        stageBindingReplacement,
        releaseRetainedThread: (threadId, assertCurrent) =>
          releaseRetainedThread(threadId, initialBoundClientId, assertCurrent, "resume"),
        transientRestriction:
          transientDelegationRestriction ||
          transientNativeToolRestriction ||
          transientWebSearchRestriction,
      });
      return publishCodexThreadInferenceBinding(params, resumed);
    }

    if (binding?.threadId) {
      if (!incognito && !preserveExistingBinding) {
        params.appServerRuntimeFingerprint =
          matchCodexRemoteResumeRuntimeFingerprint(params, binding) ??
          params.appServerRuntimeFingerprint;
      }
      if (binding.nativeSkillIsolationFingerprint !== nativeSkillIsolationFingerprint) {
        embeddedAgentLog.debug(
          "codex app-server native skill isolation changed; starting a new thread",
          { threadId: binding.threadId },
        );
        stageBindingReplacement("rotating stale native skill isolation");
      } else if (
        (binding.ringZeroConfigFingerprint !== ringZeroConfigFingerprint ||
          binding.ringZeroClientInstanceId !== ringZeroClientInstanceId) &&
        (ringZeroActive || binding.ringZeroConfigFingerprint !== undefined)
      ) {
        embeddedAgentLog.debug("codex app-server ring-zero restriction changed; rotating thread", {
          threadId: binding.threadId,
        });
        stageBindingReplacement("rotating a ring-zero thread binding");
      } else if (
        shouldRotateCodexAppServerBindingForRuntime({
          connectionClass: params.appServer.connectionClass,
          current:
            binding.connectionScope === "supervision"
              ? buildCodexAppServerConnectionFingerprint(params.appServer, params.params.agentDir)
              : params.appServerRuntimeFingerprint,
          binding: binding.appServerRuntimeFingerprint,
        })
      ) {
        rotateStaleBinding(binding, "runtime identity", {
          connectionClass: params.appServer.connectionClass,
        });
      } else if (
        await shouldRotateCodexMultiAgentBinding({
          client: params.client,
          signal: params.signal,
          binding,
          requestedModel: params.params.modelId,
        })
      ) {
        embeddedAgentLog.debug(
          "codex app-server multi-agent version changed; starting a new thread",
          {
            threadId: binding.threadId,
            bindingModel: binding.model,
            requestedModel: params.params.modelId,
          },
        );
        stageBindingReplacement("rotating a multi-agent version thread binding");
      }
    }
    selectionBinding = binding;
    if (
      binding?.threadId &&
      !restrictedToolSurface &&
      binding.nativeToolPolicyRestricted === true
    ) {
      stageBindingReplacement("rotating a host-policy-restricted thread binding");
    }
    if (binding?.threadId && (transientNativeToolRestriction || transientWebSearchRestriction)) {
      assertReplacementAllowed("starting a turn-restricted thread");
      preserveExistingBinding = true;
      binding = undefined;
    }

    let rotatedContextEngineBinding = false;
    let prebuiltPluginThreadConfig: CodexPluginThreadConfig | undefined;
    let refreshedPluginThreadConfig: CodexPluginThreadConfig | undefined;
    const scheduled = Boolean(
      params.params.scheduledRuntimeAuthority || params.params.trigger === "cron",
    );
    const recoverLostApps = async (previous: CodexAppServerThreadBinding | undefined) => {
      const provider = params.pluginThreadConfig;
      if (
        !scheduled &&
        provider?.enabled &&
        prebuiltPluginThreadConfig &&
        lostAdmittedApps(
          previous,
          prebuiltPluginThreadConfig,
          params.nativeConfig,
          provider.accountAppRecoveryEnabled ?? !provider.enabledPluginConfigKeys?.length,
        )
      ) {
        try {
          refreshedPluginThreadConfig ??= await lifecycleTiming.measure(
            "plugin-config-recovery",
            () => provider.build({ freshInventory: true }),
          );
        } catch (error) {
          throwIfAborted();
          const discoveryFailure =
            error instanceof CodexAppServerRpcError && error.method === "plugin/installed";
          const configFailure =
            error instanceof Error &&
            error.cause instanceof CodexAppServerRpcError &&
            error.cause.method === "config/read";
          if (!discoveryFailure && !configFailure) {
            throw error;
          }
          refreshedPluginThreadConfig = prebuiltPluginThreadConfig;
        }
        throwIfAborted();
        const needsPluginInventory = Object.values(
          previous?.pluginAppPolicyContext?.apps ?? {},
        ).some((app) => app.source !== "account");
        const unavailable = refreshedPluginThreadConfig.diagnostics.some(
          ({ code }) =>
            code === "plugin_config_timeout" ||
            code === "plugin_detail_unavailable" ||
            code === "plugin_search_failed" ||
            code === "account_app_inventory_unavailable" ||
            (needsPluginInventory &&
              (code === "app_inventory_missing" || code === "app_inventory_stale")),
        );
        return unavailable ? prebuiltPluginThreadConfig : refreshedPluginThreadConfig;
      }
      return prebuiltPluginThreadConfig;
    };
    const buildLoadedPluginThreadConfig = async (
      current: CodexAppServerThreadBinding,
      appliedConfig?: CodexPluginThreadConfig,
    ): Promise<CodexPluginThreadConfig | undefined> => {
      if (
        !params.pluginThreadConfig?.requiresCurrentPolicyCheck &&
        !shouldRecheckRecoverablePluginBinding({
          binding: current,
          pluginThreadConfig: params.pluginThreadConfig,
        })
      ) {
        return undefined;
      }
      try {
        prebuiltPluginThreadConfig = await lifecycleTiming.measure("plugin-config-recovery", () =>
          params.pluginThreadConfig?.build({ threadId: current.threadId }),
        );
      } catch (error) {
        throwIfAborted();
        if (params.pluginThreadConfig?.requiresCurrentPolicyCheck) {
          throw error;
        }
        embeddedAgentLog.warn("codex app-server plugin app config recovery check failed", {
          error,
          threadId: current.threadId,
        });
        return undefined;
      }
      throwIfAborted();
      if (scheduled || !appliedConfig || !prebuiltPluginThreadConfig) {
        return prebuiltPluginThreadConfig;
      }
      const matchesApplied = (loaded: CodexPluginThreadConfig) =>
        loaded.fingerprint === appliedConfig.fingerprint ||
        differsOnlyByCodexAppOwnershipAlias(appliedConfig, loaded);
      if (!matchesApplied(prebuiltPluginThreadConfig)) {
        return prebuiltPluginThreadConfig;
      }
      const recovered = await recoverLostApps(current);
      return recovered && matchesApplied(recovered) ? appliedConfig : recovered;
    };
    const webSearchBindingChanged =
      binding?.threadId &&
      binding.webSearchThreadConfigFingerprint !== webSearchThreadConfigFingerprint;
    const explicitTransientWebSearchRestriction =
      params.webSearchAllowed === false &&
      params.persistentWebSearchAllowed !== false &&
      transientWebSearchRestriction;
    const unknownProviderWebSearchSupport = params.nativeProviderWebSearchSupport === "unknown";
    const configuredMcpOwnershipChanged =
      binding?.threadId &&
      ((params.configuredMcpOwnershipVersion === 1 &&
        (binding.configuredMcpOwnershipVersion !== 1 ||
          binding.dynamicToolsFingerprint === undefined ||
          binding.mcpServersFingerprint !== undefined ||
          binding.userMcpServersFingerprint !== undefined)) ||
        (params.configuredMcpOwnershipVersion !== 1 &&
          binding.configuredMcpOwnershipVersion === 1));
    if (configuredMcpOwnershipChanged && binding?.threadId) {
      const predecessorBinding = binding;
      stageBindingReplacement("changing configured MCP ownership");
      embeddedAgentLog.debug(
        "codex app-server configured MCP ownership changed; starting a new thread",
        { threadId: predecessorBinding.threadId },
      );
      preserveExistingBinding = false;
    }
    if (binding?.restrictedThreadConfigFingerprint && params.nativeCodeModeEnabled !== false) {
      stageBindingReplacement("rotating a native-tool-disabled thread binding");
    }
    if (binding?.threadId && params.nativeCodeModeEnabled === false && !ringZeroActive) {
      if (!binding.restrictedThreadConfigFingerprint) {
        stageBindingReplacement("transitioning an unattested restricted binding");
      } else {
        restrictedResumeCandidate = true;
      }
    }
    if (
      binding?.threadId &&
      params.mcpServersFingerprintEvaluated === true &&
      binding.mcpServersFingerprint !== params.mcpServersFingerprint
    ) {
      assertReplacementAllowed("changing MCP configuration");
      if (
        !ringZeroActive &&
        (transientNativeToolRestriction ||
          (webSearchBindingChanged &&
            (explicitTransientWebSearchRestriction || unknownProviderWebSearchSupport)))
      ) {
        embeddedAgentLog.debug(
          "codex app-server MCP config changed during transient restricted turn; starting transient thread",
          {
            threadId: binding.threadId,
          },
        );
        preserveExistingBinding = true;
      } else {
        rotateStaleBinding(binding, "MCP config");
      }
      binding = undefined;
    }
    const disabledWebSearchThreadConfigFingerprint = fingerprintJsonObject(
      resolveCodexWebSearchPlan({ disableTools: true }).threadConfig,
    );
    const deferLegacyWebSearchRotationToTransientNativeSurface =
      params.nativeCodeModeEnabled === false &&
      binding?.webSearchThreadConfigFingerprint === undefined &&
      !persistentWebSearchRestriction;
    const deferLegacyTokenSharingWebSearchRotationToAttestation =
      restrictedResumeCandidate &&
      isCodexResponsesOAuthRun(params.params) &&
      binding?.webSearchThreadConfigFingerprint === disabledWebSearchThreadConfigFingerprint &&
      !transientWebSearchRestriction;
    if (
      binding?.threadId &&
      webSearchBindingChanged &&
      !deferLegacyWebSearchRotationToTransientNativeSurface &&
      !deferLegacyTokenSharingWebSearchRotationToAttestation
    ) {
      assertReplacementAllowed("changing web-search configuration");
      if (!ringZeroActive && transientWebSearchRestriction) {
        embeddedAgentLog.debug(
          "codex app-server tool surface restricted for turn; starting transient thread",
          {
            threadId: binding.threadId,
          },
        );
        preserveExistingBinding = true;
      } else {
        rotateStaleBinding(binding, "web search config");
      }
      binding = undefined;
    }
    if (binding?.threadId && transientDelegationRestriction) {
      assertReplacementAllowed("starting a delegation-restricted turn");
      embeddedAgentLog.debug(
        "codex app-server delegation restricted for turn; starting transient thread",
        { threadId: binding.threadId },
      );
      binding = undefined;
    }
    if (binding?.threadId) {
      if (
        !(
          binding.connectionScope === "supervision" &&
          binding.userMcpServersFingerprint === undefined
        ) &&
        !areUserMcpServersFingerprintsCompatible({
          previous: binding.userMcpServersFingerprint,
          next: userMcpServersFingerprint,
          nextLegacy: legacyUserMcpServersFingerprint,
        })
      ) {
        rotateStaleBinding(binding, "user MCP config");
      } else if (
        binding.networkProxyConfigFingerprint !== networkProxyConfigFingerprint ||
        binding.networkProxyProfileName !== params.appServer.networkProxy?.profileName
      ) {
        rotateStaleBinding(binding, "network proxy config");
      } else if (
        isCodexPluginThreadBindingStale({
          codexPluginsEnabled: params.pluginThreadConfig?.enabled ?? false,
          bindingFingerprint: binding.pluginAppsFingerprint,
          bindingInputFingerprint: binding.pluginAppsInputFingerprint,
          currentInputFingerprint: params.pluginThreadConfig?.inputFingerprint,
          hasBindingPolicyContext: Boolean(binding.pluginAppPolicyContext),
        })
      ) {
        rotateStaleBinding(binding, "plugin app config");
      } else if (
        binding.dynamicToolsFingerprint &&
        params.dynamicTools.length > 0 &&
        binding.dynamicToolsContainDeferred !== dynamicToolsContainDeferred &&
        (binding.dynamicToolsContainDeferred !== undefined || !dynamicToolsContainDeferred)
      ) {
        rotateStaleBinding(binding, "dynamic tool loading");
      }
    }
    if (binding?.threadId && (binding.contextEngine || contextEngineBinding)) {
      if (
        !contextEngineBinding ||
        !isContextEngineBindingCompatible(binding.contextEngine, contextEngineBinding)
      ) {
        const backgroundRetentionReason = await qualifyCodexProjectionBackgroundWork(
          params,
          binding,
          preflight,
          prepareRequestContext,
          buildLoadedPluginThreadConfig,
        );
        retainBackgroundPredecessor = backgroundRetentionReason === "retained";
        rotateStaleBinding(binding, "context-engine binding", {
          backgroundRetentionReason,
          engineId: contextEngineBinding?.engineId,
          previousEngineId: binding.contextEngine?.engineId,
          epoch: contextEngineBinding?.projection?.epoch,
          previousEpoch: binding.contextEngine?.projection?.epoch,
          fingerprint: contextEngineBinding?.projection?.fingerprint,
          previousFingerprint: binding.contextEngine?.projection?.fingerprint,
          policyFingerprint: contextEngineBinding?.policyFingerprint,
          previousPolicyFingerprint: binding.contextEngine?.policyFingerprint,
        });
        rotatedContextEngineBinding = true;
      }
    }
    if (binding?.threadId) {
      if (
        binding.dynamicToolsFingerprint &&
        !areCodexDynamicToolFingerprintsCompatible({
          previous: binding.dynamicToolsFingerprint,
          next: dynamicToolsFingerprint,
          nextLegacy: legacyDynamicToolsFingerprint,
        })
      ) {
        assertReplacementAllowed("changing the dynamic tool catalog");
        preserveExistingBinding =
          params.params.pluginHarnessToolPolicyScope !== "conversation" &&
          params.nativeCodeModeEnabled !== false &&
          shouldStartTransientNoToolThread({
            previous: binding.dynamicToolsFingerprint,
            nextHasDynamicTools: params.dynamicTools.length > 0,
          });
        if (preserveExistingBinding) {
          embeddedAgentLog.debug(
            "codex app-server dynamic tools unavailable for turn; starting transient thread",
            {
              threadId: binding.threadId,
            },
          );
        } else {
          rotateStaleBinding(binding, "dynamic tool catalog");
        }
      } else {
        const requestContext = await prepareRequestContext();
        const warmReuse = await tryReuseCodexLiveThread({
          ...requestContext,
          params,
          binding,
          clientId,
          requireRestrictedThreadConfigFingerprint: restrictedResumeCandidate,
          buildLoadedPluginThreadConfig,
        });
        if (warmReuse.kind === "ready") {
          cleanupWarmBinding = warmReuse.cleanupOnFailure;
          await injectCodexHistoryDelta(params, {
            thread: warmReuse.binding,
            context: requestContext,
            bindingIdentity,
            authority,
          });
          return publishCodexThreadInferenceBinding(params, warmReuse.binding, true);
        }
        if (incognito || warmReuse.kind === "rotate") {
          throwIfAborted();
          stageBindingReplacement(
            incognito
              ? "rotating an unavailable ephemeral thread binding"
              : "rotating a stale plugin app binding",
          );
        } else {
          const resumeBinding = binding;
          const resumed = await resumeExistingCodexThread(params, {
            ...requestContext,
            binding: resumeBinding,
            requireRestrictedThreadConfigFingerprint: restrictedResumeCandidate,
            stageBindingReplacement,
            prebuiltFinalConfigPatch: warmReuse.prebuiltFinalConfigPatch,
            prebuiltPluginThreadConfig,
            buildLoadedPluginThreadConfig,
            prepareResume: () => prepareCodexThreadResume(params, resumeBinding, requestContext),
            releaseRetainedThread: async (assertCurrent) => {
              const released = await releaseRetainedThread(
                resumeBinding.threadId,
                resumeBinding.clientId,
                assertCurrent,
                "resume",
              );
              return released && (!resumeBinding.clientId || resumeBinding.clientId === clientId);
            },
          });
          if (resumed) {
            await injectCodexHistoryDelta(params, {
              thread: resumed,
              context: requestContext,
              bindingIdentity,
              authority,
            });
            return publishCodexThreadInferenceBinding(params, resumed);
          }
        }
      }
    }

    assertReplacementAllowed("starting a fresh native thread");
    const requestContext = await prepareRequestContext();
    if (
      initialBoundThreadId &&
      !preserveExistingBinding &&
      !configuredMcpOwnershipChanged &&
      !(
        retainBackgroundPredecessor &&
        isCodexAppServerLiveThreadBackgroundOnly(params.client, initialBoundThreadId)
      )
    ) {
      const protectedRestrictedPredecessor =
        initialBoundRestrictedThread &&
        params.nativeCodeModeEnabled !== false &&
        isCodexAppServerLiveThreadProtected(params.client, initialBoundThreadId) &&
        !isCodexAppServerLiveThreadClaimed(params.client, initialBoundThreadId);
      if (protectedRestrictedPredecessor) {
        embeddedAgentLog.debug("codex app-server retaining a protected restricted predecessor", {
          threadId: initialBoundThreadId,
        });
      } else {
        await releaseRetainedThread(initialBoundThreadId);
      }
    }
    if (preserveExistingBinding || restrictedToolSurface || ringZeroActive) {
      params.appServerRuntimeFingerprint = input.appServerRuntimeFingerprint;
    }
    if (params.pluginThreadConfig?.enabled && !prebuiltPluginThreadConfig) {
      prebuiltPluginThreadConfig = await lifecycleTiming.measure("plugin-config-build", () =>
        params.pluginThreadConfig?.build(),
      );
      throwIfAborted();
    }
    const started = await startFreshCodexThread(params, {
      ...requestContext,
      pluginThreadConfig: await recoverLostApps(replacementPredecessor),
      preserveExistingBinding,
      rotatedContextEngineBinding,
      replacementPredecessor,
    });
    if (replacementPredecessor && !preserveExistingBinding && configuredMcpOwnershipChanged) {
      await releaseRetainedThread(
        replacementPredecessor.threadId,
        replacementPredecessor.clientId,
        undefined,
        "after-write",
      );
    }
    return publishCodexThreadInferenceBinding(params, started);
  };
  if (input.ephemeral) {
    if (!input.authority) {
      throw new Error("An ephemeral Codex thread needs the caller's admitted authority");
    }
    return await prepare(
      sessionBindingIdentity({
        sessionId: input.params.sessionId,
        sessionKey: input.params.sessionKey,
        agentId: input.agentId ?? input.params.agentId,
        config: input.params.config,
      }),
      undefined,
      input.authority,
    );
  }
  return withCodexThreadLifecycleBinding(input, prepare, async (error) => {
    if (cleanupWarmBinding) {
      try {
        await cleanupWarmBinding();
      } catch (releaseError) {
        throw new AggregateError(
          [error, releaseError],
          "Codex warm thread preparation and subscription cleanup failed",
          { cause: releaseError },
        );
      }
    }
    throw error;
  });
}
