import { codexCatalogHomeId } from "../session-catalog-home-id.js";
import {
  closeCodexStartupClientBestEffort,
  CodexAppServerUnsafeSubscriptionError,
} from "./attempt-client-cleanup.js";
import { resolveCodexAppServerLocalHomeDir } from "./auth-start-options.js";
import { recordCodexThreadForkSettings } from "./client-fork-settings.js";
import {
  createCodexEphemeralThreadPolicy,
  createCodexPersistentThreadPolicy,
} from "./client-thread-owner.js";
import { CodexAppServerRpcError } from "./client.js";
import { seedCodexHistory } from "./context-engine-history.js";
import {
  attestCodexThreadToolSurface,
  discardUnattestedCodexPluginThread,
} from "./plugin-thread-attestation.js";
import type { CodexPluginThreadConfig } from "./plugin-thread-config.js";
import {
  assertCodexThreadStartResponse,
  resolveCodexThreadRolloutPath,
} from "./protocol-validators.js";
import type { CodexAppServerThreadBinding } from "./session-binding.js";
import { buildContextEngineBinding } from "./thread-context-engine.js";
import { fingerprintCodexThreadConfig } from "./thread-fingerprints.js";
import {
  CodexThreadBindingConflictError,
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
} from "./thread-lifecycle-types.js";
import { resolveCodexAppServerModelProvider } from "./thread-model-selection.js";
import { fingerprintCodexThreadPolicy } from "./thread-policy.js";
import { buildCodexThreadGenericInstructions, buildThreadStartParams } from "./thread-requests.js";
import { buildRestrictedThreadConfigFingerprint } from "./thread-restricted-resume.js";
export type CodexStartThreadContext = CodexThreadRequestContext & {
  prebuiltPluginThreadConfig?: CodexPluginThreadConfig;
  preserveExistingBinding: boolean;
  rotatedContextEngineBinding: boolean;
  replacementPredecessor?: CodexAppServerThreadBinding;
};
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
  recordCodexThreadForkSettings(params.client, response.thread.id, startParams);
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
