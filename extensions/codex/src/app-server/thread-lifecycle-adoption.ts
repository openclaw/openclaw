import path from "node:path";
import { AgentHarnessPreflightError } from "openclaw/plugin-sdk/agent-harness-runtime";
import { isIncognitoSessionKey } from "openclaw/plugin-sdk/session-key-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import { readCodexSessionMeta } from "../session-catalog-provenance.js";
import { resolveCodexUnsubscribeTimeoutMs } from "./attempt-client-cleanup.js";
import {
  resolveCodexAppServerHomeDir,
  resolveCodexAppServerLocalHomeDir,
  usesManagedCodexThreadUnloading,
} from "./auth-start-options.js";
import { assertCodexSessionRuntimeOwnership } from "./binding-connection.js";
import {
  isCodexAppServerLiveThreadClaimed,
  isCodexAppServerLiveThreadProtected,
  unsubscribeCodexAppServerLiveThread,
} from "./client-runtime.js";
import { CODEX_THREAD_UNLOAD_CONFIRMATION_TIMEOUT_MS } from "./client-thread-closure.js";
import { getCodexInferenceThread } from "./inference-routing.js";
import { parseCodexNativeToolCatalog } from "./native-tool-catalog.js";
import { assertCodexThreadAcceptsDirectInput } from "./protocol-validators.js";
import { isJsonObject, type CodexThread } from "./protocol.js";
import {
  sessionBindingIdentity,
  resolveCodexSessionBinding,
  type CodexBindingAuthority,
  type CodexAppServerBindingIdentity,
  type CodexAppServerThreadBinding,
} from "./session-binding.js";
import { captureCodexAppServerClientLifetime } from "./shared-client.js";
import { shouldRotateCodexMultiAgentBinding } from "./thread-binding-policy.js";
import { isContextEngineBindingCompatible } from "./thread-context-engine.js";
import {
  CodexAdoptedThreadActiveError,
  CodexThreadBindingConflictError,
} from "./thread-lifecycle-errors.js";
import { resumeExistingCodexThread } from "./thread-lifecycle-io.js";
import {
  resolveCodexThreadAgentDir,
  withCodexThreadWriteCurrent,
  type CodexThreadRequestContext,
} from "./thread-lifecycle-preflight.js";
import type {
  CodexAppServerThreadLifecycleBinding,
  CodexStartOrResumeThreadParams,
  CodexThreadResumePreparation,
} from "./thread-lifecycle-types.js";
import { releaseCodexConsumedLiveThread } from "./thread-lifecycle-warm.js";
import {
  withCodexAppServerThreadMutation,
  withExclusiveCodexAppServerThread,
} from "./thread-ownership.js";
import {
  assertAdoptedCodexThreadResumeAllowed,
  assertCodexSupervisionThreadLineage,
} from "./thread-policy.js";

export async function withCodexThreadLifecycleBinding(
  params: CodexStartOrResumeThreadParams,
  run: (
    identity: CodexAppServerBindingIdentity,
    binding: CodexAppServerThreadBinding | undefined,
    authority: CodexBindingAuthority,
  ) => Promise<CodexAppServerThreadLifecycleBinding>,
  onFailure?: (error: unknown) => Promise<never>,
): Promise<CodexAppServerThreadLifecycleBinding> {
  const identity = sessionBindingIdentity({
    sessionId: params.params.sessionId,
    sessionKey: params.params.sessionKey,
    agentId: params.agentId ?? params.params.agentId,
    config: params.params.config,
  });
  const {
    binding: snapshot,
    authority,
    release,
  } = await resolveCodexSessionBinding({
    reclaimStale: true,
    authority: params.authority,
    bindingStore: params.bindingStore,
    identity,
    config: params.params.config,
    storePath: params.params.sessionTarget?.storePath,
    assertCurrent: () => {
      params.params.hostCapabilities.assertActive();
      params.assertCurrent?.();
    },
    signal: params.signal,
    assertBinding: params.params.expectedSessionRuntimeOwnership
      ? (binding) =>
          assertCodexSessionRuntimeOwnership(binding, params.params.expectedSessionRuntimeOwnership)
      : undefined,
  });
  using _ = { [Symbol.dispose]: release };
  const assertCurrent = authority.assertCurrent;
  const runWithLease = () =>
    params.bindingStore.withLease(
      identity,
      async () => {
        const binding = await params.bindingStore.readAsync(identity);
        assertCodexSessionRuntimeOwnership(binding, params.params.expectedSessionRuntimeOwnership);
        if (binding?.threadId !== snapshot?.threadId || binding?.clientId !== snapshot?.clientId) {
          throw new CodexThreadBindingConflictError(
            binding?.threadId ?? snapshot?.threadId ?? params.params.sessionId,
            "acquiring thread lifecycle ownership",
          );
        }
        assertCurrent();
        return await run(identity, binding, authority);
      },
      { assertCurrent, authority },
    );
  try {
    return snapshot?.pendingResumeConfiguration
      ? await withExclusiveCodexAppServerThread({
          bindingStore: params.bindingStore,
          identity,
          threadId: snapshot.threadId,
          run: runWithLease,
        })
      : snapshot
        ? await withCodexAppServerThreadMutation(snapshot.threadId, runWithLease)
        : await runWithLease();
  } catch (error) {
    if (onFailure) {
      return await onFailure(error);
    }
    throw error;
  }
}

type PendingResumeContext = CodexThreadRequestContext & {
  binding: CodexAppServerThreadBinding;
  stageBindingReplacement: (operation: string) => void;
  releaseRetainedThread: (threadId: string, assertCurrent: () => void) => Promise<boolean>;
  transientRestriction: boolean;
};

export async function resumePendingCodexThread(
  params: CodexStartOrResumeThreadParams,
  context: PendingResumeContext,
): Promise<CodexAppServerThreadLifecycleBinding> {
  const { binding, contextEngineBinding, lifecycleTiming, restrictedToolSurface } = context;
  if (
    isIncognitoSessionKey(params.params.sessionKey) ||
    context.transientRestriction ||
    (!restrictedToolSurface && binding.nativeToolPolicyRestricted === true) ||
    (contextEngineBinding
      ? !isContextEngineBindingCompatible(binding.contextEngine, contextEngineBinding)
      : binding.contextEngine !== undefined) ||
    (await shouldRotateCodexMultiAgentBinding({
      config: params.params.config,
      client: params.client,
      signal: params.signal,
      binding,
      requestedModel: params.params.modelId,
    }))
  ) {
    throw new Error(
      `Cannot configure resumed Codex thread ${binding.threadId} under a transient or incompatible session policy. ` +
        "The thread is preserved; retry from its normal session or use /new for the current policy.",
    );
  }
  const prebuiltPluginThreadConfig = params.pluginThreadConfig?.enabled
    ? await lifecycleTiming.measure("plugin-config-build", () => params.pluginThreadConfig?.build())
    : undefined;
  const clientId = params.client.getInstanceId();
  const resumed = await resumeExistingCodexThread(params, {
    ...context,
    prebuiltPluginThreadConfig,
    prepareResume: () =>
      preparePendingCodexThreadResume(params, binding, context.dynamicToolsFingerprint),
    releaseRetainedThread: async (assertCurrent) => {
      const released = await context.releaseRetainedThread(binding.threadId, assertCurrent);
      assertCurrent();
      if (!released || (binding.clientId && binding.clientId !== clientId)) {
        await releaseCodexConsumedLiveThread({
          config: params.params.config,
          client: params.client,
          abandonClient: params.abandonClient,
          lifecycleTiming,
          threadId: binding.threadId,
          assertCurrent,
          withCurrent: params.authority?.withCurrent,
        });
      }
      return true;
    },
  });
  if (!resumed) {
    throw new Error(`Codex did not configure resumed thread ${binding.threadId}.`);
  }
  return resumed;
}

async function preparePendingCodexThreadResume(
  params: CodexStartOrResumeThreadParams,
  binding: CodexAppServerThreadBinding,
  dynamicToolsFingerprint: string,
): Promise<CodexThreadResumePreparation> {
  const fail = (reason: string) =>
    new Error(
      `Cannot configure resumed Codex thread ${binding.threadId}: ${reason}. ` +
        "The thread is preserved; continue it in native Codex or use /new for the current OpenClaw tools.",
    );
  const agentDir = resolveCodexThreadAgentDir(params);
  const localHome = resolveCodexAppServerLocalHomeDir(params.appServer.start, agentDir);
  if (
    params.appServer.start.transport !== "stdio" ||
    params.appServer.start.homeScope === "user" ||
    path.resolve(localHome) !== resolveCodexAppServerHomeDir(agentDir) ||
    binding.connectionScope === "supervision" ||
    binding.preserveNativeModel === true
  ) {
    throw fail("configuration adoption requires an OpenClaw-owned local Codex home");
  }
  const assertCurrent = captureCodexThreadResumeAuthority(params, binding, "native-process");
  assertCurrent();
  const { thread } = await params.client.request(
    "thread/read",
    { threadId: binding.threadId, includeTurns: false },
    { signal: params.signal, assertCurrent, withCurrent: params.authority?.withCurrent },
  );
  assertCurrent();
  if (thread.id !== binding.threadId || !isCodexThreadNonRunning(thread.status)) {
    throw fail("the native thread is not idle; wait for its current run to finish");
  }
  assertCodexThreadAcceptsDirectInput(thread);
  const observation = observeCodexThreadConfiguration(params, thread, assertCurrent);
  try {
    const rolloutPath = thread.path ?? binding.rolloutPath;
    const metadata = rolloutPath
      ? await readCodexSessionMeta(path.join(localHome, "sessions"), rolloutPath, binding.threadId)
      : undefined;
    if (!metadata) {
      throw fail("its native tool catalog could not be read from the selected Codex home");
    }
    try {
      parseCodexNativeToolCatalog(metadata, binding.threadId, dynamicToolsFingerprint);
    } catch {
      throw fail("its immutable native tool catalog does not match the current OpenClaw tools");
    }
    assertCurrent();
    return { ...observation, assertCurrent };
  } catch (error) {
    observation.dispose();
    throw error;
  }
}

export async function prepareCodexThreadResume(
  params: CodexStartOrResumeThreadParams,
  binding: CodexAppServerThreadBinding,
  context: Pick<CodexThreadRequestContext, "lifecycleTiming" | "throwIfAborted">,
): Promise<CodexThreadResumePreparation> {
  const assertCurrent = captureCodexThreadResumeAuthority(
    params,
    binding,
    binding.connectionScope === "supervision" ? "connection" : "thread-configuration",
  );
  assertCurrent();
  let thread: CodexThread;
  try {
    thread = await assertAdoptedCodexThreadResumeAllowed(
      params,
      binding.threadId,
      context,
      assertCurrent,
    );
  } finally {
    assertCurrent();
  }
  if (
    params.inferenceRoute &&
    binding.clientId === params.client.getInstanceId() &&
    !getCodexInferenceThread(params.client, binding.threadId) &&
    thread.status?.type !== "notLoaded"
  ) {
    throw new Error("Codex loaded thread has no owned inference route; reconnect before retrying");
  }
  assertCodexSupervisionThreadLineage(binding, thread);
  return { ...observeCodexThreadConfiguration(params, thread, assertCurrent), assertCurrent };
}

function captureCodexThreadResumeAuthority(
  params: CodexStartOrResumeThreadParams,
  binding: CodexAppServerThreadBinding,
  scope: Parameters<typeof captureCodexAppServerClientLifetime>[1],
): () => void {
  const assertClient = captureCodexAppServerClientLifetime(params.client, scope);
  return () => {
    params.params.hostCapabilities.assertActive();
    params.assertCurrent?.();
    params.signal?.throwIfAborted();
    assertClient();
    if (isCodexAppServerLiveThreadClaimed(params.client, binding.threadId)) {
      throw new CodexAdoptedThreadActiveError();
    }
  };
}

function isCodexThreadNonRunning(
  status: CodexThread["status"],
): status is Exclude<NonNullable<CodexThread["status"]>, { type: "active" }> {
  return status?.type === "idle" || status?.type === "notLoaded" || status?.type === "systemError";
}

const CODEX_NATIVE_THREAD_UNLOAD_DELAY_MS = 60_000;

function remoteCodexRecoveryError(
  userMessage: string,
  cause?: unknown,
): AgentHarnessPreflightError {
  return new AgentHarnessPreflightError(userMessage, { userMessage, cause });
}

function observeCodexThreadConfiguration(
  params: CodexStartOrResumeThreadParams,
  thread: CodexThread,
  assertCurrent: () => void,
) {
  if (!isCodexThreadNonRunning(thread.status)) {
    throw new CodexAdoptedThreadActiveError();
  }
  const settledSystemError = thread.status.type === "systemError";
  const remoteSystemError = settledSystemError && params.appServer.start.transport === "websocket";
  if (remoteSystemError && thread.ephemeral === true) {
    throw remoteCodexRecoveryError(
      "Codex cannot unload this in-memory thread without losing its history. Continue it on its current Codex client.",
    );
  }
  const managedThreadUnloading = usesManagedCodexThreadUnloading(params.appServer.start);
  const nativeOAuthUnload =
    params.mcpOAuthProjection?.hasRoutes === true &&
    !managedThreadUnloading &&
    params.appServer.connectionClass === "local-loopback";
  let unloaded = thread.status.type === "notLoaded";
  let closed = false;
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onUnload: (() => void) | undefined;
  const dispose = params.client.addNotificationHandler((notification) => {
    const isClosed = notification.method === "thread/closed";
    if (
      isJsonObject(notification.params) &&
      notification.params.threadId === thread.id &&
      (isClosed ||
        (!managedThreadUnloading &&
          notification.method === "thread/status/changed" &&
          isJsonObject(notification.params.status) &&
          notification.params.status.type === "notLoaded"))
    ) {
      closed ||= isClosed;
      unloaded = true;
      onUnload?.();
    }
  });
  const waitForUnload = async (requireClosed = false) => {
    assertCurrent();
    const timeoutMs =
      resolveTimeoutMs(
        "plugin.codex.thread.unload-confirmation",
        CODEX_THREAD_UNLOAD_CONFIRMATION_TIMEOUT_MS,
        params.params.config,
      ) + (remoteSystemError || nativeOAuthUnload ? CODEX_NATIVE_THREAD_UNLOAD_DELAY_MS : 0);
    timer ??= setTimeout(
      () => {
        expired = true;
        onUnload?.();
      },
      Math.min(2_147_483_647, timeoutMs),
    );
    if (!(requireClosed ? closed : unloaded) && !expired) {
      await new Promise<void>((resolve) => {
        const finish = () => {
          removeCloseHandler?.();
          params.signal?.removeEventListener("abort", finish);
          onUnload = undefined;
          resolve();
        };
        const removeCloseHandler =
          remoteSystemError || nativeOAuthUnload
            ? params.client.addCloseHandler(finish)
            : undefined;
        onUnload = finish;
        params.signal?.addEventListener("abort", finish, { once: true });
        if (params.signal?.aborted) {
          finish();
        }
      });
    }
    assertCurrent();
    return (requireClosed ? closed : unloaded) && !expired;
  };
  const releaseFailedRemoteRuntime = async (releasedOnCurrentClient: boolean) => {
    if (!remoteSystemError) {
      return;
    }
    const assertReleaseCurrent = () => {
      assertCurrent();
      if (isCodexAppServerLiveThreadProtected(params.client, thread.id)) {
        throw new CodexAdoptedThreadActiveError();
      }
    };
    const options = {
      signal: params.signal,
      timeoutMs: resolveCodexUnsubscribeTimeoutMs(params.params.config),
      assertCurrent: assertReleaseCurrent,
      withCurrent: params.authority?.withCurrent,
    };
    const readUnloaded = async () => {
      const { thread: current } = await params.client.request(
        "thread/read",
        { threadId: thread.id, includeTurns: false },
        options,
      );
      assertReleaseCurrent();
      if (current.id !== thread.id) {
        throw new Error("Codex returned another thread during remote unload");
      }
      assertCodexThreadAcceptsDirectInput(current);
      if (current.status?.type === "active") {
        throw new CodexAdoptedThreadActiveError();
      }
      if (!isCodexThreadNonRunning(current.status)) {
        throw new Error("Codex returned an unknown thread status during remote unload");
      }
      return current.status.type === "notLoaded";
    };
    try {
      if (!releasedOnCurrentClient) {
        await unsubscribeCodexAppServerLiveThread(
          params.client,
          thread.id,
          resolveCodexUnsubscribeTimeoutMs(params.params.config),
          assertReleaseCurrent,
          (write) => withCodexThreadWriteCurrent(params, write),
        );
        assertReleaseCurrent();
      }
      if (await readUnloaded()) {
        unloaded = true;
      } else {
        await waitForUnload();
        unloaded = await readUnloaded();
      }
    } catch (cause) {
      assertReleaseCurrent();
      if (cause instanceof AgentHarnessPreflightError) {
        throw cause;
      }
      throw remoteCodexRecoveryError(
        "Codex could not confirm release of the previous remote thread runtime. The saved thread is preserved. Reconnect before retrying.",
        cause,
      );
    }
    if (!unloaded) {
      throw remoteCodexRecoveryError(
        "Codex still retains the previous remote thread runtime. The saved thread is preserved. Close it in other Codex clients and retry after the app-server unloads it.",
      );
    }
    throw remoteCodexRecoveryError(
      "Codex unloaded the failed remote runtime. Retry your message to continue the saved conversation.",
    );
  };
  return {
    model: thread.model,
    modelProvider: thread.modelProvider,
    dispose: () => {
      clearTimeout(timer);
      dispose();
    },
    settledSystemError,
    releaseFailedRemoteRuntime,
    waitForUnload,
    assertConfigured: () => {
      assertCurrent();
      if (!unloaded) {
        throw new Error(
          "Codex did not confirm unloading its previous configuration. The thread is preserved; stop competing native work and reconnect before retrying.",
        );
      }
    },
  };
}
