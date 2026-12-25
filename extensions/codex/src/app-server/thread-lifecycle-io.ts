import { embeddedAgentLog } from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  CODEX_APP_SERVER_UNSUBSCRIBE_TIMEOUT_MS,
  closeCodexStartupClientBestEffort,
  retireUnsafeCodexTurnClientBestEffort,
  CodexAppServerUnsafeSubscriptionError,
  unsubscribeCodexThreadBestEffort,
} from "./attempt-client-cleanup.js";
import { usesManagedCodexThreadUnloading } from "./auth-start-options.js";
import { recordCodexThreadForkSettings } from "./client-fork-settings.js";
import { hasCodexAppServerSiblingThreadWork } from "./client-runtime.js";
import { createCodexPersistentThreadPolicy } from "./client-thread-owner.js";
import { CodexAppServerRpcError, isCodexAppServerOverloadError } from "./client.js";
import { buildCodexAppServerConnectionFingerprint } from "./plugin-app-cache-key.js";
import { attestCodexThreadToolSurface } from "./plugin-thread-attestation.js";
import type { CodexPluginThreadConfig } from "./plugin-thread-config.js";
import {
  assertCodexThreadAcceptsDirectInput,
  resolveCodexThreadRolloutPath,
} from "./protocol-validators.js";
import type { CodexThreadResumeParams } from "./protocol.js";
import {
  CodexAppServerScopedRequestRejectedError,
  isCodexThreadArchivedError,
  isCodexThreadClosingError,
  isCodexThreadMissingError,
  isCodexThreadReadMissingError,
} from "./rpc-error.js";
import type { CodexAppServerThreadBinding } from "./session-binding.js";
import { getCurrentSharedClientEntry } from "./shared-client-lifecycle.js";
import {
  fingerprintCodexThreadConfig,
  readActiveCodexTurnIdsFromResume,
} from "./thread-fingerprints.js";
import {
  CodexThreadArchivedError,
  CodexThreadBindingConflictError,
  CodexThreadClientReplacementError,
} from "./thread-lifecycle-errors.js";
import {
  buildCodexThreadBindingPolicy,
  buildCodexThreadRequestConfig,
  prepareCodexThreadFinalConfigPatch,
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
import {
  CodexThreadPolicyHandoffError,
  fingerprintCodexThreadPolicy,
  refreshCodexThreadPolicy,
} from "./thread-policy.js";
import { isRestrictedThreadConfigCompatible } from "./thread-restricted-resume.js";
import { resumeCodexAppServerThread } from "./thread-resume.js";
import { hasCodexAppServerSiblingRouteWork } from "./turn-router.js";
export { startFreshCodexThread } from "./thread-lifecycle-start.js";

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
    recordCodexThreadForkSettings(params.client, resumeBinding.threadId, resumeParams);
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
    if (isCodexThreadArchivedError(error, resumeBinding.threadId)) {
      throw new CodexThreadArchivedError();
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
      // Error normalization drops custom fields; retain the failed RPC at the recovery boundary.
      rpcMethod: error instanceof CodexAppServerRpcError ? error.method : undefined,
    });
    stageBindingReplacement("rotating a stale thread binding");
  } finally {
    disposeConfiguration?.();
  }

  return undefined;
}
