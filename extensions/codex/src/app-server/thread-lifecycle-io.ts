import { embeddedAgentLog } from "openclaw/plugin-sdk/agent-harness-runtime";
import { codexCatalogHomeId } from "../session-catalog-home-id.js";
import {
  CODEX_APP_SERVER_UNSUBSCRIBE_TIMEOUT_MS,
  closeCodexStartupClientBestEffort,
  retireUnsafeCodexTurnClientBestEffort,
  CodexAppServerUnsafeSubscriptionError,
  unsubscribeCodexThreadBestEffort,
} from "./attempt-client-cleanup.js";
import {
  resolveCodexAppServerLocalHomeDir,
  usesManagedCodexThreadUnloading,
} from "./auth-start-options.js";
import { recordThreadSettings } from "./client-fork-settings.js";
import { hasCodexAppServerSiblingThreadWork } from "./client-runtime.js";
import {
  createCodexEphemeralThreadPolicy,
  createCodexPersistentThreadPolicy,
} from "./client-thread-owner.js";
import { CodexAppServerRpcError, isCodexAppServerOverloadError } from "./client.js";
import { seedCodexHistory } from "./context-engine-history.js";
import { retireReplacedCodexMcpRoutes } from "./mcp-oauth-projection.js";
import { buildCodexAppServerConnectionFingerprint } from "./plugin-app-cache-key.js";
import {
  attestCodexThreadToolSurface,
  discardUnattestedCodexPluginThread,
} from "./plugin-thread-attestation.js";
import type { CodexPluginThreadConfig } from "./plugin-thread-config.js";
import {
  assertCodexThreadAcceptsDirectInput,
  assertCodexThreadStartResponse,
  resolveCodexThreadRolloutPath,
} from "./protocol-validators.js";
import type { CodexThreadResumeParams } from "./protocol.js";
import { instructionPathKey } from "./remote-workspace-path.js";
import {
  CodexAppServerScopedRequestRejectedError,
  isCodexThreadArchivedError,
  isCodexThreadClosingError,
  isCodexThreadMissingError,
  isCodexThreadReadMissingError,
} from "./rpc-error.js";
import { bindingStoreKey, type CodexAppServerThreadBinding } from "./session-binding.js";
import { getCurrentSharedClientEntry } from "./shared-client-lifecycle.js";
import { buildContextEngineBinding } from "./thread-context-engine.js";
import {
  fingerprintCodexThreadConfig,
  readActiveCodexTurnIdsFromResume,
} from "./thread-fingerprints.js";
import {
  CodexThreadArchivedError,
  CodexThreadBindingConflictError,
  CodexThreadClientReplacementError,
  CodexThreadStartRequestError,
  CodexThreadStillLoadedError,
} from "./thread-lifecycle-errors.js";
import {
  buildCodexThreadBindingPolicy,
  buildCodexThreadRequestConfig,
  prepareCodexThreadFinalConfigPatch,
  resolveCodexThreadAgentDir,
  withCodexThreadWriteCurrent,
  type CodexThreadRequestContext,
} from "./thread-lifecycle-preflight.js";
import { recordCodexThreadReady } from "./thread-lifecycle-timing.js";
import type {
  CodexAppServerThreadLifecycleBinding,
  CodexStartOrResumeThreadParams,
  CodexThreadFinalConfigPatchResult,
  CodexThreadResumePreparation,
} from "./thread-lifecycle-types.js";
import { resolveCodexAppServerModelProvider } from "./thread-model-selection.js";
import {
  CodexThreadPolicyHandoffError,
  fingerprintCodexThreadPolicy,
  refreshCodexThreadPolicy,
} from "./thread-policy.js";
import { buildCodexThreadGenericInstructions, buildThreadStartParams } from "./thread-requests.js";
import {
  buildRestrictedThreadConfigFingerprint,
  isRestrictedThreadConfigCompatible,
} from "./thread-restricted-resume.js";
import { resumeCodexAppServerThread } from "./thread-resume.js";
import { hasCodexAppServerSiblingRouteWork } from "./turn-router.js";

export type CodexResumeThreadContext = CodexThreadRequestContext & {
  binding: CodexAppServerThreadBinding;
  requireRestrictedThreadConfigFingerprint?: boolean;
  stageBindingReplacement: (operation: string, reason?: "tools" | "runtime") => void;
  prebuiltPluginThreadConfig?: CodexPluginThreadConfig;
  buildLoadedPluginThreadConfig?: (
    binding: CodexAppServerThreadBinding,
  ) => Promise<CodexPluginThreadConfig | undefined>;
  prebuiltFinalConfigPatch?: CodexThreadFinalConfigPatchResult;
  prepareResume: () => Promise<CodexThreadResumePreparation>;
  releaseRetainedThread: (assertCurrent: () => void) => Promise<boolean>;
};

export type CodexStartThreadContext = CodexThreadRequestContext & {
  prebuiltPluginThreadConfig?: CodexPluginThreadConfig;
  preserveExistingBinding: boolean;
  rotatedContextEngineBinding: boolean;
  replacementPredecessor?: CodexAppServerThreadBinding;
  keepBackgroundRoutes: boolean;
};

export async function resumeExistingCodexThread(
  params: CodexStartOrResumeThreadParams,
  context: CodexResumeThreadContext,
): Promise<CodexAppServerThreadLifecycleBinding | undefined> {
  const {
    binding: resumeBinding,
    bindingIdentity,
    startModelProvider,
    dynamicToolsFingerprint,
    webSearchThreadConfigFingerprint,
    ringZeroConfigFingerprint,
    ringZeroClientInstanceId,
    restrictedToolSurface,
    lifecycleTiming,
    normalizeBindingModelProvider,
    throwIfAborted,
    stageBindingReplacement,
  } = context;
  let acceptedConfiguration: CodexThreadResumePreparation | undefined;
  let disposeConfiguration: (() => void) | undefined;
  let resumeReservation: { release: () => void } | undefined;
  let ordinaryAppConfigChanged = false;
  let policyOutcome: CodexThreadPolicyHandoffError["outcome"] = "not-written";
  const abandonClient =
    params.abandonClient ?? (() => closeCodexStartupClientBestEffort(params.client));
  try {
    const configuration = await context.prepareResume();
    const promptBinding =
      resumeBinding.connectionScope === "supervision" && configuration.model
        ? { ...resumeBinding, model: configuration.model }
        : resumeBinding;
    const assertHandoffCurrent = configuration.assertConfigured;
    disposeConfiguration = configuration.dispose;
    const releasedOnClient = await context.releaseRetainedThread(configuration.assertCurrent);
    configuration.assertCurrent();
    await configuration.releaseFailedRemoteRuntime(releasedOnClient);
    const clientBoundThread =
      ringZeroClientInstanceId !== undefined ||
      resumeBinding.ringZeroClientInstanceId !== undefined ||
      resumeBinding.ringZeroConfigFingerprint !== undefined ||
      context.ringZeroActive;
    const managedThreadUnloading = usesManagedCodexThreadUnloading(params.appServer.start);
    const requireUnloaded = managedThreadUnloading || params.mcpOAuthProjection?.hasRoutes === true;
    const threadUnloaded = requireUnloaded && (await configuration.waitForUnload());
    const sharedEntry = getCurrentSharedClientEntry(params.client);
    if (
      configuration.settledSystemError &&
      !threadUnloaded &&
      !clientBoundThread &&
      resumeBinding.connectionScope !== "supervision" &&
      (!sharedEntry || (sharedEntry.activeLeases <= 1 && sharedEntry.pendingAcquires === 0)) &&
      !hasCodexAppServerSiblingThreadWork(params.client, resumeBinding.threadId) &&
      !hasCodexAppServerSiblingRouteWork(params.client, resumeBinding.threadId)
    ) {
      await abandonClient();
      throw new CodexThreadClientReplacementError();
    }
    if (requireUnloaded) {
      configuration.assertConfigured();
    }
    const authProfileId =
      resumeBinding.connectionScope === "supervision"
        ? undefined
        : (params.params.authProfileId ?? resumeBinding.authProfileId);
    const finalConfigPatch =
      context.prebuiltFinalConfigPatch ??
      (await prepareCodexThreadFinalConfigPatch(
        params,
        context.nativeModelInputTools,
        resumeBinding,
      ));
    const pluginThreadConfig =
      context.prebuiltPluginThreadConfig ??
      (params.pluginThreadConfig?.enabled
        ? await lifecycleTiming.measure("plugin-config-build", () =>
            params.pluginThreadConfig?.build(),
          )
        : undefined);
    const resumeConfig = buildCodexThreadRequestConfig(
      params,
      context,
      pluginThreadConfig?.configPatch,
      finalConfigPatch.configPatch,
      promptBinding.threadId,
    );
    const resumeParams = await lifecycleTiming.measure("thread-resume-params", () =>
      context.buildResumeParams(promptBinding, authProfileId, resumeConfig),
    );
    if (!isRestrictedThreadConfigCompatible(params, context, resumeParams, authProfileId)) {
      stageBindingReplacement("rotating changed restricted thread configuration", "tools");
      return undefined;
    }
    const requestModelProvider =
      typeof resumeParams.modelProvider === "string" && resumeParams.modelProvider.trim()
        ? resumeParams.modelProvider
        : undefined;
    throwIfAborted();
    resumeReservation = params.reserveResumeThread?.(resumeBinding.threadId);
    const assertResumeCurrent = () => {
      configuration.assertCurrent();
      context.assertInferenceConfig(
        resumeParams.config,
        requestModelProvider ??
          (resumeBinding.preserveNativeModel
            ? (configuration.modelProvider ?? undefined)
            : undefined),
      );
    };
    const requestOptions = {
      signal: params.signal,
      withCurrent: (write: () => void) => withCodexThreadWriteCurrent(params, write),
      assertCurrent: assertResumeCurrent,
    };
    const response = await lifecycleTiming.measure("thread-resume-request", () =>
      resumeCodexAppServerThread({
        client: params.client,
        abandonClient,
        request: resumeParams,
        ...requestOptions,
        ...(managedThreadUnloading
          ? {
              requestResume: async (request: CodexThreadResumeParams) => {
                try {
                  return await params.client.request("thread/resume", request, requestOptions);
                } catch (error) {
                  if (!isCodexThreadClosingError(error, resumeBinding.threadId)) {
                    throw error;
                  }
                  let closed: boolean;
                  try {
                    closed = await configuration.waitForUnload(true);
                    assertResumeCurrent();
                  } catch (cause) {
                    throw new CodexAppServerScopedRequestRejectedError(
                      "Codex thread/resume handoff ended before replay",
                      { cause },
                    );
                  }
                  if (!closed) {
                    throw error;
                  }
                  return await params.client.request("thread/resume", request, requestOptions);
                }
              },
            }
          : {}),
      }),
    );
    acceptedConfiguration = configuration;
    recordThreadSettings(params.client, resumeBinding.threadId, resumeParams, params.nativeConfig);
    assertCodexThreadAcceptsDirectInput(response.thread);
    configuration.assertConfigured();
    if (requestModelProvider && response.modelProvider !== requestModelProvider) {
      throw new Error(
        "Codex resumed a different model provider than the one selected for this turn",
      );
    }
    if (params.pluginThreadConfig?.appsDenied && !resumeBinding.pluginAppsFingerprint) {
      const status = await params.client.request(
        "mcpServerStatus/list",
        { threadId: response.thread.id, serverName: "codex_apps", detail: "toolsAndAuthOnly" },
        requestOptions,
      );
      assertHandoffCurrent();
      if (!Array.isArray(status.data) || status.data.length !== 0 || status.nextCursor != null) {
        ordinaryAppConfigChanged =
          resumeBinding.connectionScope !== "supervision" &&
          !resumeBinding.pendingResumeConfiguration;
        throw new CodexThreadStillLoadedError(
          "Codex resumed without confirming connected apps are disabled",
        );
      }
    }
    const loadedPluginThreadConfig = await context.buildLoadedPluginThreadConfig?.(resumeBinding);
    if (
      loadedPluginThreadConfig &&
      loadedPluginThreadConfig.fingerprint !==
        (pluginThreadConfig?.fingerprint ?? resumeBinding.pluginAppsFingerprint)
    ) {
      ordinaryAppConfigChanged =
        resumeBinding.connectionScope !== "supervision" &&
        !resumeBinding.pendingResumeConfiguration;
      throw new Error("Codex thread app policy changed; a fresh thread configuration is required");
    }
    const provisionalAppIds =
      loadedPluginThreadConfig?.provisionalAppIds ?? pluginThreadConfig?.provisionalAppIds ?? [];
    await attestCodexThreadToolSurface({
      client: params.client,
      threadId: response.thread.id,
      appIds: provisionalAppIds,
      signal: params.signal,
      threadConfig: resumeParams.config,
      restrictedToolSurface,
      lifecycleTiming,
      assertCurrent: assertHandoffCurrent,
      withCurrent: params.authority?.withCurrent,
    });
    throwIfAborted();
    const managedCollaboration =
      resumeBinding.connectionScope !== "supervision" && params.params.trigger !== "cron";
    const threadPolicyFingerprint = fingerprintCodexThreadPolicy({
      developerInstructions: resumeParams.developerInstructions,
      managedCollaboration,
    });
    if (resumeBinding.threadPolicyFingerprint !== threadPolicyFingerprint) {
      if (resumeBinding.threadPolicyFingerprint !== undefined) {
        const invalidated = await lifecycleTiming.measure("thread-resume-invalidate-policy", () =>
          params.bindingStore.mutate(
            bindingIdentity,
            {
              kind: "patch",
              threadId: resumeBinding.threadId,
              patch: { threadPolicyFingerprint: undefined },
            },
            assertHandoffCurrent,
            params.authority,
          ),
        );
        if (!invalidated) {
          throw new CodexThreadBindingConflictError(
            resumeBinding.threadId,
            "changing a resumed thread policy",
          );
        }
      }
      await refreshCodexThreadPolicy({
        client: params.client,
        threadId: resumeBinding.threadId,
        developerInstructions: resumeParams.developerInstructions,
        managedCollaboration,
        timeoutMs: params.appServer.requestTimeoutMs,
        signal: params.signal,
        assertCurrent: assertHandoffCurrent,
        withCurrent: params.authority?.withCurrent,
      });
    }
    policyOutcome = "acknowledged";
    assertHandoffCurrent();
    const resumePatch = {
      clientId: params.client.getInstanceId(),
      pendingResumeConfiguration: undefined,
      threadPolicyFingerprint,
      ...(params.agentWorkspaceDeveloperInstructions !== undefined
        ? { agentWorkspaceDeveloperInstructions: params.agentWorkspaceDeveloperInstructions }
        : {}),
      cwd: params.cwd,
      rolloutPath: resolveCodexThreadRolloutPath(response.thread) ?? resumeBinding.rolloutPath,
      authProfileId,
      model: resumeParams.model ?? response.model ?? params.params.modelId,
      preserveNativeModel: resumeBinding.preserveNativeModel === true ? true : undefined,
      modelProvider: await normalizeBindingModelProvider(
        authProfileId,
        response.modelProvider ?? requestModelProvider ?? startModelProvider,
      ),
      ...buildCodexThreadBindingPolicy(params, context),
      reasoningEffort: response.reasoningEffort,
      webSearchThreadConfigFingerprint,
      mcpServersFingerprint:
        params.mcpServersFingerprintEvaluated === true
          ? params.mcpServersFingerprint
          : resumeBinding.mcpServersFingerprint,
      ringZeroConfigFingerprint,
      ringZeroClientInstanceId,
      nativeToolPolicyRestricted: restrictedToolSurface ? true : undefined,
      restrictedThreadConfigFingerprint: context.requireRestrictedThreadConfigFingerprint
        ? resumeBinding.restrictedThreadConfigFingerprint
        : undefined,
      nativeHookRelayGeneration:
        finalConfigPatch.nativeHookRelayGeneration ?? resumeBinding.nativeHookRelayGeneration,
      appServerRuntimeFingerprint:
        resumeBinding.connectionScope === "supervision"
          ? buildCodexAppServerConnectionFingerprint(params.appServer, params.params.agentDir)
          : params.appServerRuntimeFingerprint,
      pluginAppsFingerprint: pluginThreadConfig?.fingerprint ?? resumeBinding.pluginAppsFingerprint,
      pluginAppsInputFingerprint:
        pluginThreadConfig?.inputFingerprint ?? resumeBinding.pluginAppsInputFingerprint,
      pluginAppPolicyContext:
        pluginThreadConfig?.policyContext ?? resumeBinding.pluginAppPolicyContext,
    } satisfies Partial<Omit<CodexAppServerThreadBinding, "threadId">>;
    const committed = await lifecycleTiming.measure("thread-resume-write-binding", () =>
      params.bindingStore.mutate(
        bindingIdentity,
        { kind: "patch", threadId: resumeBinding.threadId, patch: resumePatch },
        assertHandoffCurrent,
        params.authority,
      ),
    );
    if (!committed) {
      throw new CodexThreadBindingConflictError(
        resumeBinding.threadId,
        "committing a resumed thread",
      );
    }
    if (resumeBinding.clientId && resumeBinding.clientId !== resumePatch.clientId) {
      retireReplacedCodexMcpRoutes(
        resumeBinding.clientId,
        resumeBinding.threadId,
        bindingStoreKey(bindingIdentity),
      );
    }
    assertHandoffCurrent();
    recordCodexThreadReady(params, context, response.thread.id, "resumed");
    const activeTurnIds = readActiveCodexTurnIdsFromResume(response);
    const sameWorkspace = instructionPathKey(response.cwd) === instructionPathKey(params.cwd);
    return {
      ...resumeBinding,
      threadId: response.thread.id,
      ...resumePatch,
      admittedModelIdentity: {
        model: response.model,
        modelProvider: response.modelProvider ?? undefined,
      },
      liveThreadConfigFingerprint: fingerprintCodexThreadConfig(
        resumeParams,
        authProfileId,
        dynamicToolsFingerprint,
        {
          model: response.model,
          modelProvider: resumePatch.modelProvider ?? null,
          preserveNativeModel: resumeBinding.preserveNativeModel,
        },
        params,
      ),
      liveThreadEphemeralPolicy: createCodexPersistentThreadPolicy(params.refreshableInstructions),
      preparedOpenClawBaseInstructions: context.resolveOpenClawBaseInstructions(promptBinding),
      preparedInstructionSources:
        params.environmentSelection ||
        resumeBinding.environmentSelectionFingerprint !== undefined ||
        !sameWorkspace
          ? null
          : response.instructionSources,
      lifecycle: {
        action: "resumed",
        resumeInstructionSources:
          params.environmentSelection?.length === 1 && sameWorkspace
            ? response.instructionSources
            : undefined,
        ...(activeTurnIds.length ? { activeTurnIds } : {}),
      },
    };
  } catch (error) {
    resumeReservation?.release();
    if (
      !acceptedConfiguration &&
      (!(error instanceof CodexAppServerRpcError) ||
        (error.method === "thread/read" &&
          !isCodexThreadReadMissingError(error, resumeBinding.threadId)) ||
        isCodexAppServerOverloadError(error) ||
        isCodexThreadClosingError(error, resumeBinding.threadId))
    ) {
      throw error;
    }
    if (acceptedConfiguration) {
      const handoffError =
        error instanceof CodexThreadPolicyHandoffError ||
        error instanceof CodexAppServerUnsafeSubscriptionError
          ? error
          : new CodexThreadPolicyHandoffError(policyOutcome, error);
      const subscriptionReleased = await unsubscribeCodexThreadBestEffort(params.client, {
        threadId: resumeBinding.threadId,
        timeoutMs: CODEX_APP_SERVER_UNSUBSCRIBE_TIMEOUT_MS,
        assertCurrent: acceptedConfiguration.assertCurrent,
        withCurrent: params.authority?.withCurrent,
      }).catch(() => false);
      if (
        !subscriptionReleased ||
        (handoffError instanceof CodexThreadPolicyHandoffError &&
          handoffError.outcome === "unknown")
      ) {
        if (resumeBinding.connectionScope === "supervision") {
          await retireUnsafeCodexTurnClientBestEffort(params.client, "session policy handoff");
        } else {
          try {
            await abandonClient();
          } catch (cause) {
            throw new CodexThreadPolicyHandoffError(
              handoffError instanceof CodexThreadPolicyHandoffError
                ? handoffError.outcome
                : policyOutcome,
              new AggregateError(
                [handoffError, cause],
                "Codex thread/resume client could not be retired",
              ),
            );
          }
        }
      }
      if (!ordinaryAppConfigChanged || !subscriptionReleased) {
        throw handoffError;
      }
      acceptedConfiguration.assertConfigured();
    }
    if (isCodexThreadArchivedError(error, resumeBinding.threadId)) {
      throw new CodexThreadArchivedError(resumeBinding.threadId, error);
    }
    if (
      (!acceptedConfiguration &&
        resumeBinding.historyCoveredThrough !== undefined &&
        !isCodexThreadMissingError(
          error,
          resumeBinding.threadId,
          params.client.getServerVersion(),
        )) ||
      resumeBinding.pendingResumeConfiguration ||
      resumeBinding.preserveNativeModel ||
      resumeBinding.connectionScope === "supervision" ||
      params.signal?.aborted
    ) {
      throw error;
    }
    embeddedAgentLog.warn("codex app-server thread resume failed; starting a new thread", {
      error,
      rpcMethod: error instanceof CodexAppServerRpcError ? error.method : undefined,
    });
    stageBindingReplacement(
      "rotating a stale thread binding",
      ordinaryAppConfigChanged ? "tools" : "runtime",
    );
  } finally {
    disposeConfiguration?.();
  }

  return undefined;
}

export async function startFreshCodexThread(
  params: CodexStartOrResumeThreadParams,
  context: CodexStartThreadContext,
): Promise<CodexAppServerThreadLifecycleBinding> {
  const clientId = params.client.getInstanceId();
  const {
    bindingIdentity,
    startModelSelection,
    startModelProvider,
    dynamicToolsFingerprint,
    webSearchThreadConfigFingerprint,
    ringZeroConfigFingerprint,
    ringZeroClientInstanceId,
    contextEngineBinding,
    hostSystemAgentActive,
    restrictedToolSurface,
    restrictedToolSurfaceInheritedMcpServerNames,
    lifecycleTiming,
    normalizeBindingModelProvider,
    throwIfAborted,
    prebuiltPluginThreadConfig,
    preserveExistingBinding,
    rotatedContextEngineBinding,
    replacementPredecessor,
  } = context;
  const pluginThreadConfig = params.pluginThreadConfig?.enabled
    ? (prebuiltPluginThreadConfig ??
      (await lifecycleTiming.measure("plugin-config-build", () =>
        params.pluginThreadConfig?.build(),
      )))
    : undefined;
  const finalConfigPatch = await prepareCodexThreadFinalConfigPatch(
    params,
    context.nativeModelInputTools,
  );
  const config = lifecycleTiming.measureSync("merge-thread-config", () =>
    buildCodexThreadRequestConfig(
      params,
      context,
      pluginThreadConfig?.configPatch,
      finalConfigPatch.configPatch,
    ),
  );
  const startParams = await lifecycleTiming.measure(
    "thread-start-params",
    async () =>
      await buildThreadStartParams(params.params, {
        ...params,
        config,
        model: startModelSelection.model,
        modelProvider: startModelProvider,
        hostSystemAgentActive,
        restrictedToolSurfaceInheritedMcpServerNames,
      }),
  );
  const requestModelProvider =
    typeof startParams.modelProvider === "string" && startParams.modelProvider.trim()
      ? startParams.modelProvider
      : undefined;
  const assertCurrent = () => {
    throwIfAborted();
    params.params.hostCapabilities.assertActive();
    params.assertCurrent?.();
  };
  const assertInferenceCurrent = () => {
    assertCurrent();
    context.assertInferenceConfig(startParams.config, requestModelProvider);
  };
  const threadStartResponse = await lifecycleTiming.measure("thread-start-request", async () => {
    try {
      assertCurrent();
      return await params.client.request("thread/start", startParams, {
        signal: params.signal,
        assertCurrent: assertInferenceCurrent,
        withCurrent: (write) => withCodexThreadWriteCurrent(params, write),
      });
    } catch (error) {
      if (error instanceof CodexAppServerRpcError) {
        throw new CodexThreadStartRequestError(error);
      }
      throw error;
    }
  });
  const response = assertCodexThreadStartResponse(threadStartResponse);
  recordThreadSettings(params.client, response.thread.id, startParams, params.nativeConfig);
  const provisionalAppIds = pluginThreadConfig?.provisionalAppIds;
  const rejectUncommittedThread = async (cause: unknown): Promise<never> => {
    const cleanupConfirmed = await discardUnattestedCodexPluginThread({
      client: params.client,
      threadId: response.thread.id,
      ephemeral: startParams.ephemeral === true,
    });
    if (!cleanupConfirmed) {
      await (params.abandonClient ?? (() => closeCodexStartupClientBestEffort(params.client)))();
      throw new CodexAppServerUnsafeSubscriptionError("Codex uncommitted thread cleanup failed", {
        cause,
      });
    }
    throw cause;
  };
  try {
    await attestCodexThreadToolSurface({
      client: params.client,
      threadId: response.thread.id,
      appIds: provisionalAppIds ?? [],
      signal: params.signal,
      threadConfig: startParams.config,
      restrictedToolSurface,
      lifecycleTiming,
      assertCurrent,
      withCurrent: params.authority?.withCurrent,
    });
    await seedCodexHistory(params, {
      response,
      expectedModel: startParams.model,
      expectedProvider: requestModelProvider ?? startModelProvider,
      lifecycleTiming,
      assertCurrent,
    });
    assertCurrent();
  } catch (error) {
    return await rejectUncommittedThread(error);
  }
  const rolloutPath = resolveCodexThreadRolloutPath(response.thread);
  const modelProvider = await resolveCodexAppServerModelProvider({
    homeScope: params.appServer.start.homeScope,
    provider: params.params.provider,
    authProfileId: params.params.authProfileId,
    authProfileStore: params.params.authProfileStore,
    agentDir: params.params.agentDir,
    config: params.params.config,
  });
  const bindingModelProvider = await normalizeBindingModelProvider(
    params.params.authProfileId,
    response.modelProvider ?? requestModelProvider ?? startModelProvider ?? modelProvider,
  );
  const nextMcpServersFingerprint =
    params.mcpServersFingerprintEvaluated === true ? params.mcpServersFingerprint : undefined;
  const restrictedThreadConfigFingerprint = buildRestrictedThreadConfigFingerprint(
    params,
    context,
    startParams,
    { model: response.model, modelProvider: bindingModelProvider ?? null },
  );
  const baseInstructions = context.resolveOpenClawBaseInstructions();
  const startedBinding: CodexAppServerThreadBinding = {
    threadId: response.thread.id,
    ...(clientId ? { clientId } : {}),
    cwd: params.cwd,
    ...(rolloutPath ? { rolloutPath } : {}),
    authProfileId: params.params.authProfileId,
    agentWorkspaceDeveloperInstructions: params.agentWorkspaceDeveloperInstructions,
    model: response.model ?? startParams.model ?? params.params.modelId,
    modelProvider: bindingModelProvider,
    ...buildCodexThreadBindingPolicy(params, context),
    ...(params.contextEngineProjection?.deliveredFingerprint
      ? {
          contextEngine: buildContextEngineBinding(
            params.params,
            params.contextEngineProjection,
            true,
          ),
        }
      : {}),
    reasoningEffort: response.reasoningEffort,
    restrictedThreadConfigFingerprint,
    threadPolicyFingerprint: fingerprintCodexThreadPolicy({
      developerInstructions: startParams.developerInstructions,
      managedCollaboration: params.params.trigger !== "cron",
    }),
    mcpServersFingerprint: nextMcpServersFingerprint,
    ringZeroConfigFingerprint,
    ringZeroClientInstanceId,
    nativeHookRelayGeneration: finalConfigPatch.nativeHookRelayGeneration,
    appServerRuntimeFingerprint: params.appServerRuntimeFingerprint,
    pluginAppsFingerprint: pluginThreadConfig?.fingerprint,
    pluginAppsInputFingerprint: pluginThreadConfig?.inputFingerprint,
    pluginAppPolicyContext: pluginThreadConfig?.policyContext,
  };
  if (!preserveExistingBinding) {
    const nextBinding: CodexAppServerThreadBinding = {
      ...startedBinding,
      webSearchThreadConfigFingerprint,
      nativeToolPolicyRestricted: restrictedToolSurface ? true : undefined,
    };
    const managedSourceHomeId = codexCatalogHomeId(
      resolveCodexAppServerLocalHomeDir(params.appServer.start, resolveCodexThreadAgentDir(params)),
    );
    let committed: boolean;
    try {
      await lifecycleTiming.measure("thread-start-mark-managed", () =>
        params.bindingStore.managedThreads?.mark({
          sourceHomeId: managedSourceHomeId,
          threadId: response.thread.id,
          ...(rolloutPath ? { rolloutPath } : {}),
        }),
      );
      committed = await lifecycleTiming.measure("thread-start-write-binding", () =>
        params.bindingStore.mutate(
          bindingIdentity,
          replacementPredecessor
            ? {
                kind: "replace-thread",
                expectedThreadId: replacementPredecessor.threadId,
                binding: nextBinding,
              }
            : { kind: "set", if: { kind: "absent" }, binding: nextBinding },
          assertCurrent,
          params.authority,
        ),
      );
    } catch (error) {
      return await rejectUncommittedThread(error);
    }
    if (!committed) {
      return await rejectUncommittedThread(
        new CodexThreadBindingConflictError(
          replacementPredecessor?.threadId ?? response.thread.id,
          "committing a fresh thread",
        ),
      );
    }
    if (replacementPredecessor && !context.keepBackgroundRoutes) {
      retireReplacedCodexMcpRoutes(
        replacementPredecessor.clientId,
        replacementPredecessor.threadId,
        bindingStoreKey(bindingIdentity),
      );
    }
  }
  recordCodexThreadReady(
    params,
    {
      lifecycleTiming,
      contextEngineBinding: preserveExistingBinding ? undefined : contextEngineBinding,
    },
    response.thread.id,
    rotatedContextEngineBinding ? "rotated" : "started",
  );
  return {
    ...startedBinding,
    admittedModelIdentity: {
      model: response.model,
      modelProvider: response.modelProvider ?? undefined,
    },
    modelProvider:
      response.modelProvider ?? requestModelProvider ?? startModelProvider ?? modelProvider,
    preparedOpenClawBaseInstructions: baseInstructions,
    liveThreadEphemeralPolicy: startParams.ephemeral
      ? createCodexEphemeralThreadPolicy(
          {
            ...params,
            baseInstructions,
            config: startParams.config,
            developerInstructions: buildCodexThreadGenericInstructions(params.params, {
              ...params,
              config: startParams.config,
            }),
          },
          context.effectiveConfig.config,
        )
      : createCodexPersistentThreadPolicy(params.refreshableInstructions),
    ...(!preserveExistingBinding
      ? {
          liveThreadConfigFingerprint: fingerprintCodexThreadConfig(
            startParams,
            params.params.authProfileId,
            dynamicToolsFingerprint,
            { model: response.model, modelProvider: bindingModelProvider ?? null },
            params,
          ),
        }
      : {}),
    preparedInstructionSources: response.instructionSources,
    lifecycle: {
      action: "started",
      ...(preserveExistingBinding ? { preserveExistingBinding: true as const } : {}),
      ...(rotatedContextEngineBinding ? { rotatedContextEngineBinding: true } : {}),
    },
  };
}
