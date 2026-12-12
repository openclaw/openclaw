import { isDeepStrictEqual } from "node:util";
import { embeddedAgentLog } from "openclaw/plugin-sdk/agent-harness-runtime";
import { isIncognitoSessionKey } from "openclaw/plugin-sdk/session-key-runtime";
import { closeCodexStartupClientBestEffort } from "./attempt-client-cleanup.js";
import {
  isCodexAppServerLiveThreadBackgroundOnly,
  isCodexAppServerLiveThreadClaimed,
  isCodexAppServerLiveThreadProtected,
} from "./client-runtime.js";
import { injectCodexHistoryDelta } from "./context-engine-history.js";
import { joinPresentSections } from "./developer-instruction-sections.js";
import { hasCodexNativeToolCatalog, loadCodexNativeToolCatalog } from "./native-tool-catalog.js";
import { buildCodexAppServerConnectionFingerprint } from "./plugin-app-cache-key.js";
import {
  isCodexPluginThreadBindingStale,
  type CodexPluginThreadConfig,
} from "./plugin-thread-config.js";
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
    const params: CodexStartOrResumeThreadParams = { ...input, assertCurrent: assert, authority };
    const expectedOwnership = params.params.expectedSessionRuntimeOwnership;
    let binding = assertReviewedThread(params.params.providerReviewAcknowledgment, saved);
    const assertReplacementAllowed = (operation: string) => {
      // Review validation runs after preparation; never replace its native history first.
      if (params.params.providerReviewAcknowledgment) {
        throw new Error(
          `Cannot acknowledge provider review while ${operation}. The reviewed thread is preserved; ` +
            "restore its original tools and runtime configuration, then retry the acknowledgment from the original conversation.",
        );
      }
      assertCodexBindingMayBeReplaced(binding, operation, expectedOwnership);
    };
    let replacementPredecessor: CodexAppServerThreadBinding | undefined;
    if (params.replacementPredecessor) {
      if (
        binding?.threadId !== params.replacementPredecessor.threadId ||
        binding?.clientId !== params.replacementPredecessor.clientId
      ) {
        throw new Error(
          "Codex startup binding changed during rotation; retry with its current owner.",
        );
      }
      assertReplacementAllowed("rotating a full native context");
      replacementPredecessor = binding;
      // Child work keeps its native subscription; the existing idle owner retires it.
      binding = undefined;
    }
    let selectionBinding = binding;
    if (hasCodexNativeToolCatalog(binding)) {
      // A resumed native catalog is immutable data. Run eligibility only changes
      // the bridge's available executors, never this thread's inherited history.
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
    const initialBoundThreadId = binding?.threadId;
    const initialBoundClientId = binding?.clientId;
    const initialBoundRestrictedThread = Boolean(binding?.restrictedThreadConfigFingerprint);
    const throwIfAborted = () => throwIfCodexThreadLifecycleAborted(params.signal);
    const turnContext = splitCodexExtraSystemPrompt(params.params).turn;
    // Rotation changes the physical binding, not this attempt's admitted tier.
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
      // Stable context always uses the cached native thread carrier. A relay carries
      // per-turn plugin context for this request only; recompute after route changes.
      params.refreshableInstructions = params.inferenceRoute
        ? input.refreshableInstructions
        : joinPresentSections(input.refreshableInstructions, input.turnRefreshableInstructions) ||
          undefined;
      // Only an actual relay can preserve current context through native compaction.
      params.developerInstructions =
        params.inferenceRoute || input.developerInstructions === undefined
          ? input.developerInstructions
          : joinPresentSections(input.developerInstructions, turnContext);
      return context;
    };
    const releaseRetainedThread = (
      threadId: string,
      ownerClientId = initialBoundClientId,
      assertCurrent?: () => void,
      { afterThreadWrite = false, waitForBackgroundCleanup = false } = {},
    ) =>
      releaseCodexBoundLiveThread({
        client: params.client,
        clientId,
        ownerClientId,
        abandonClient: params.abandonClient,
        lifecycleTiming,
        threadId,
        assertCurrent,
        withCurrent: authority.withCurrent,
        signal: params.signal,
        onExitWaitCancelled: afterThreadWrite ? undefined : params.onPrewriteHandoffCancelled,
        waitForBackgroundCleanup,
      });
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
            // Supervised threads stay on the native user-home connection. Never
            // persist an outer OpenClaw auth profile onto that private ownership.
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
      // Replacement CAS needs the predecessor row to preserve same-connection inventory.
      replacementPredecessor = current;
      binding = undefined;
    };
    const rotateStaleBinding = (
      current: CodexAppServerThreadBinding,
      changed: string,
      details?: Record<string, unknown>,
    ) => {
      embeddedAgentLog.debug(`codex app-server ${changed} changed; starting a new thread`, {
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
    // A temporary first turn must not establish the conversation's durable policy.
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
          releaseRetainedThread(threadId, initialBoundClientId, assertCurrent),
        transientRestriction:
          transientDelegationRestriction ||
          transientNativeToolRestriction ||
          transientWebSearchRestriction,
      });
      return publishCodexThreadInferenceBinding(params, resumed);
    }

    if (binding?.threadId) {
      // Preserve pending worker ownership across resume and durable parent rotation.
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
        // Resume config cannot safely change a loaded Codex thread. Reuse a
        // ring-zero thread only when its creation-time restrictions still match.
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
        // Codex locks the model-selected multi-agent version on the first turn.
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
    // Scoped inventory requires a loaded native thread. The warm/resume owner
    // calls this only after acquiring that exact subscription, before admission.
    const buildLoadedPluginThreadConfig = async (
      current: CodexAppServerThreadBinding,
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
      return prebuiltPluginThreadConfig;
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
      // Scheduled configured MCP moved from Codex-native config to OpenClaw dynamic tools.
      // A persistent main/named session has one binding: rotate its exact predecessor instead
      // of retaining native and scheduled variants that could diverge or widen authority.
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
    // A transient native-tool restriction must not replace a legacy binding just
    // because that binding predates search fingerprints. Explicit persistent
    // search denial still rotates first so the restricted thread can persist.
    const deferLegacyWebSearchRotationToTransientNativeSurface =
      params.nativeCodeModeEnabled === false &&
      binding?.webSearchThreadConfigFingerprint === undefined &&
      !persistentWebSearchRestriction;
    if (
      binding?.threadId &&
      webSearchBindingChanged &&
      !deferLegacyWebSearchRotationToTransientNativeSurface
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
        // Codex can ignore resume overrides for a loaded thread, so persistent
        // search-policy changes and legacy bindings without metadata rotate first.
        rotateStaleBinding(binding, "web search config");
      }
      binding = undefined;
    }
    if (binding?.threadId && transientDelegationRestriction) {
      assertReplacementAllowed("starting a delegation-restricted turn");
      // Loaded Codex threads ignore resume config overrides. Keep the normal
      // binding intact and start a transient thread with collaboration disabled.
      embeddedAgentLog.debug(
        "codex app-server delegation restricted for turn; starting transient thread",
        { threadId: binding.threadId },
      );
      binding = undefined;
    }
    if (binding?.threadId) {
      if (
        // A fork stores no MCP projection: its first turn resumes the same supervised
        // thread with that turn's filtered servers, and the binding records them.
        // Accepted: a supervised thread whose first projection was empty adopts a later
        // addition once, filtered by the same policy. If another subscriber keeps the
        // thread loaded, Codex ignores the resume override, so it gets fewer tools.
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
        // Only a projection refresh can hand the conversation forward while native
        // background work retains its original subscription and cleanup authority.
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
      // `/codex resume <thread>` writes a binding before the next turn can know
      // the dynamic tool catalog, so only invalidate fingerprints we actually have.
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
                { waitForBackgroundCleanup: true },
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
      // Preliminary app/MCP discovery can leave a restricted thread protected
      // while the same message starts its first reply. The discovery lease owns
      // cleanup, so rotating the restricted binding must not masquerade as a
      // claimed turn or strand the reply behind its own preparation borrow.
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
    // A transient thread does not inherit custody from the saved binding.
    if (preserveExistingBinding || restrictedToolSurface || ringZeroActive) {
      params.appServerRuntimeFingerprint = input.appServerRuntimeFingerprint;
    }
    const started = await startFreshCodexThread(params, {
      ...requestContext,
      prebuiltPluginThreadConfig,
      preserveExistingBinding,
      rotatedContextEngineBinding,
      replacementPredecessor,
    });
    if (replacementPredecessor && !preserveExistingBinding && configuredMcpOwnershipChanged) {
      // Configured MCP migration retains the prior subscription until its replacement commits.
      // That replacement already subscribed this client, so cancellation cannot keep it.
      await releaseRetainedThread(
        replacementPredecessor.threadId,
        replacementPredecessor.clientId,
        undefined,
        { afterThreadWrite: true },
      );
    }
    return publishCodexThreadInferenceBinding(params, started);
  };
  if (input.ephemeral) {
    // Not the session's thread: no binding read, lease or write.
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
    // Warm reuse transfers its claim before publication and lease settlement.
    // Until this function returns, a rejected preparation still owns cleanup.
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
