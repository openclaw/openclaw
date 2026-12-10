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
import {
  CodexAppServerScopedRequestRejectedError,
  isCodexThreadClosingError,
  isCodexThreadReadMissingError,
} from "./rpc-error.js";
import type { CodexAppServerThreadBinding } from "./session-binding.js";
import { getCurrentSharedClientEntry } from "./shared-client-lifecycle.js";
import { buildContextEngineBinding } from "./thread-context-engine.js";
import {
  fingerprintCodexThreadConfig,
  readActiveCodexTurnIdsFromResume,
} from "./thread-fingerprints.js";
import {
  CodexThreadBindingConflictError,
  CodexThreadClientReplacementError,
  CodexThreadStartRequestError,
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
  stageBindingReplacement: (operation: string) => void;
  prebuiltPluginThreadConfig?: CodexPluginThreadConfig;
  buildLoadedPluginThreadConfig?: (
    binding: CodexAppServerThreadBinding,
  ) => Promise<CodexPluginThreadConfig | undefined>;
  prebuiltFinalConfigPatch?: CodexThreadFinalConfigPatchResult;
  prepareResume: () => Promise<CodexThreadResumePreparation>;
  /** Returns whether release acknowledged this physical connection’s subscription. */
  releaseRetainedThread: (assertCurrent: () => void) => Promise<boolean>;
};

export type CodexStartThreadContext = CodexThreadRequestContext & {
  prebuiltPluginThreadConfig?: CodexPluginThreadConfig;
  preserveExistingBinding: boolean;
  rotatedContextEngineBinding: boolean;
  replacementPredecessor?: CodexAppServerThreadBinding;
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
    // Preparation reads must share resume recovery, before any subscription is acquired.
    const configuration = await context.prepareResume();
    // Supervision resumes keep Codex's current selection, which a native switch can move
    // past the stored binding; render the prompt for that model, as the supervised start does.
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
    const threadUnloaded = managedThreadUnloading && (await configuration.waitForUnload());
    const sharedEntry = getCurrentSharedClientEntry(params.client);
    if (
      configuration.settledSystemError &&
      !threadUnloaded &&
      !clientBoundThread &&
      resumeBinding.connectionScope !== "supervision" &&
      // This attempt owns one lease. Other leases and pending startups can
      // keep the retired process, including its old writer, alive.
      (!sharedEntry || (sharedEntry.activeLeases <= 1 && sharedEntry.pendingAcquires === 0)) &&
      !hasCodexAppServerSiblingThreadWork(params.client, resumeBinding.threadId) &&
      !hasCodexAppServerSiblingRouteWork(params.client, resumeBinding.threadId)
    ) {
      // Native reload requires Idle. A sibling keeps the old writer alive after
      // retirement, so only an otherwise inactive client can recover this way.
      await abandonClient();
      throw new CodexThreadClientReplacementError();
    }
    // A timed-out managed teardown must preserve history, never rotate a closing thread.
    // External servers keep their native idle-thread reload path during resume.
    if (managedThreadUnloading) {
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
    // A cold thread has no scoped inventory yet. Build its complete config before
    // resume (including scheduled tool ceilings), then admit the loaded thread below.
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
    );
    const resumeParams = await lifecycleTiming.measure("thread-resume-params", () =>
      context.buildResumeParams(promptBinding, authProfileId, resumeConfig),
    );
    if (!isRestrictedThreadConfigCompatible(params, context, resumeParams, authProfileId)) {
      stageBindingReplacement("rotating changed restricted thread configuration");
      return undefined;
    }
    const requestModelProvider =
      typeof resumeParams.modelProvider === "string" && resumeParams.modelProvider.trim()
        ? resumeParams.modelProvider
        : undefined;
    // Keep ownership accounting atomic with the resume request: a
    // pre-aborted request retains no subscription, so it must not reserve.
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
        // Retiring the exact client keeps an indeterminate resume
        // subscription from ever re-entering the shared pool.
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
                  // Native can publish close before clearing its pending-unload guard.
                  // Only this definite rejection permits one identical admission replay.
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
    // Current-policy denial must release this subscription and stop, not retry
    // as a fresh thread. A confirmed config change still follows normal rotation.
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
    // Native history keeps the policy it already holds; only a change needs a handoff.
    if (resumeBinding.threadPolicyFingerprint !== threadPolicyFingerprint) {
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
      // Resume moves native subscription ownership to this physical client.
      // Keeping its previous client id disables warm reuse after every restart.
      clientId: params.client.getInstanceId(),
      pendingResumeConfiguration: undefined,
      threadPolicyFingerprint,
      ...(params.agentWorkspaceDeveloperInstructions !== undefined
        ? { agentWorkspaceDeveloperInstructions: params.agentWorkspaceDeveloperInstructions }
        : {}),
      cwd: params.cwd,
      rolloutPath: resolveCodexThreadRolloutPath(response.thread) ?? resumeBinding.rolloutPath,
      authProfileId,
      // Loaded native threads can ignore resume overrides; keep the prepared model for turn/start.
      model: resumeParams.model ?? response.model ?? params.params.modelId,
      preserveNativeModel: resumeBinding.preserveNativeModel === true ? true : undefined,
      modelProvider: await normalizeBindingModelProvider(
        authProfileId,
        response.modelProvider ?? requestModelProvider ?? startModelProvider,
      ),
      ...buildCodexThreadBindingPolicy(params, context),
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
    assertHandoffCurrent();
    recordCodexThreadReady(params, context, response.thread.id, "resumed");
    const activeTurnIds = readActiveCodexTurnIdsFromResume(response);
    return {
      ...resumeBinding,
      threadId: response.thread.id,
      ...resumePatch,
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
      lifecycle: {
        action: "resumed",
        ...(activeTurnIds.length ? { activeTurnIds } : {}),
      },
    };
  } catch (error) {
    resumeReservation?.release();
    // Pre-write ownership conflicts and unsafe helper outcomes cannot rotate
    // the binding. Overload is an exact pre-enqueue rejection, not a stale thread.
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
      // Resumed threads own native history. Release only this subscription;
      // deleting a rejected thread would also erase its history and descendants.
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
        // Revoked cleanup authority cannot block retiring the exact client;
        // detachment leaves sibling leases alive while preventing that client from being reacquired.
        if (resumeBinding.connectionScope === "supervision") {
          await retireUnsafeCodexTurnClientBestEffort(params.client, "session policy handoff");
        } else {
          try {
            await abandonClient();
          } catch (cause) {
            // A secondary cleanup failure must not erase the native policy-write outcome.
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
      // Only a confirmed ordinary app-config change may rotate after resume.
      // Supervised policy writes and failed admission never replay accepted history.
      if (!ordinaryAppConfigChanged || !subscriptionReleased) {
        throw handoffError;
      }
      acceptedConfiguration.assertConfigured();
    }
    // Missing native state cannot authorize discarding acknowledged conversation history.
    if (
      (!acceptedConfiguration && resumeBinding.historyCoveredThrough !== undefined) ||
      resumeBinding.pendingResumeConfiguration ||
      resumeBinding.preserveNativeModel ||
      resumeBinding.connectionScope === "supervision" ||
      params.signal?.aborted
    ) {
      throw error;
    }
    embeddedAgentLog.warn("codex app-server thread resume failed; starting a new thread", {
      error,
      // Error normalization drops custom fields; retain the failed RPC at the recovery boundary.
      rpcMethod: error instanceof CodexAppServerRpcError ? error.method : undefined,
    });
    stageBindingReplacement("rotating a stale thread binding");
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
  // A deny-by-default app becomes callable only under this exact thread's
  // allowlist. Never persist or run the thread before Codex confirms it.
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
  // An authored native base moves OpenClaw's base into the developer carrier.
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
    restrictedThreadConfigFingerprint,
    // Started threads hold this policy as their initial developer message.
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
    // Stored native-auth bindings omit redundant provider attribution; this
    // turn still reports the provider selected by the native runtime.
    modelProvider:
      response.modelProvider ?? requestModelProvider ?? startModelProvider ?? modelProvider,
    preparedOpenClawBaseInstructions: baseInstructions,
    // Restricted ephemeral threads also need creation policy for fenced warm reuse.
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
    // Transient starts do not own the persisted binding, so their native
    // subscriptions must be released instead of entering the warm cache.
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
    lifecycle: {
      action: "started",
      ...(preserveExistingBinding ? { preserveExistingBinding: true as const } : {}),
      ...(rotatedContextEngineBinding ? { rotatedContextEngineBinding: true } : {}),
    },
  };
}
