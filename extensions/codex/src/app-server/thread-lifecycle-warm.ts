import { addAbortListener } from "node:events";
import {
  AgentHarnessPreflightError,
  embeddedAgentLog,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { isIncognitoSessionKey } from "openclaw/plugin-sdk/session-key-runtime";
import {
  racePromiseWithAbortSignal,
  raceWithTimeout,
  resolveTimeoutMs,
} from "openclaw/plugin-sdk/time-runtime";
import {
  resolveCodexInterruptTimeoutMs,
  resolveCodexUnsubscribeTimeoutMs,
  closeCodexStartupClientBestEffort,
  CodexAppServerUnsafeSubscriptionError,
  unsubscribeCodexThreadBestEffort,
} from "./attempt-client-cleanup.js";
import { CodexAppServerStartupError } from "./attempt-timeouts.js";
import { usesManagedCodexThreadUnloading } from "./auth-start-options.js";
import {
  consumeCodexAppServerLiveThread,
  isCodexAppServerClientRuntimeLive,
  isCodexAppServerLiveThreadClaimed,
  isCodexAppServerLiveThreadBackgroundOnly,
  isCodexAppServerLiveThreadProtected,
  releaseCodexAppServerLiveThread,
  readCodexLiveThreadEphemeralPolicy,
  waitForCodexAppServerThreadBackgroundCleanup,
} from "./client-runtime.js";
import {
  CODEX_THREAD_UNLOAD_CONFIRMATION_TIMEOUT_MS,
  wasCodexAppServerThreadClosed,
} from "./client-thread-closure.js";
import { createCodexEphemeralThreadPolicy } from "./client-thread-owner.js";
import type { CodexAppServerClient } from "./client.js";
import {
  getCodexInferenceThread,
  getCodexInferenceThreadQualification,
} from "./inference-routing.js";
import { isCodexThreadHeldByRetainedCommands } from "./native-process-authority.js";
import { attestCodexThreadToolSurface } from "./plugin-thread-attestation.js";
import {
  buildCodexPluginAppsConfigPatchFromPolicyContext,
  type CodexPluginThreadConfig,
} from "./plugin-thread-config.js";
import { isJsonObject, type CodexThread } from "./protocol.js";
import { instructionPathKey } from "./remote-workspace-path.js";
import { CodexAppServerScopedRequestRejectedError } from "./rpc-error.js";
import type { CodexAppServerThreadBinding } from "./session-binding.js";
import { retainSharedCodexAppServerClientByInstanceId } from "./shared-client.js";
import {
  fingerprintCodexThreadConfig,
  fingerprintRestrictedThreadConfig,
} from "./thread-fingerprints.js";
import {
  CodexThreadBackgroundCommandError,
  CodexThreadBindingConflictError,
  CodexThreadBusyError,
} from "./thread-lifecycle-errors.js";
import {
  buildCodexThreadRequestConfig,
  prepareCodexThreadFinalConfigPatch,
  type CodexThreadRequestContext,
} from "./thread-lifecycle-preflight.js";
import type { CodexThreadLifecycleTimingTracker } from "./thread-lifecycle-timing.js";
import type {
  CodexAppServerThreadLifecycleBinding,
  CodexStartOrResumeThreadParams,
  CodexThreadFinalConfigPatchResult,
} from "./thread-lifecycle-types.js";
import {
  isSameCodexAppServerThreadOwner,
  retainCodexAppServerBindingSubscription,
} from "./thread-ownership.js";
import {
  assertAdoptedCodexThreadResumeAllowed,
  CodexIncognitoPolicyChangeError,
  isCodexNativeSectionStale,
  refreshCodexThreadInstructions,
} from "./thread-policy.js";
import { buildCodexThreadGenericInstructions } from "./thread-requests.js";

type CodexWarmThreadReuseParams = CodexThreadRequestContext & {
  params: CodexStartOrResumeThreadParams;
  binding: CodexAppServerThreadBinding;
  clientId?: string;
  requireRestrictedThreadConfigFingerprint?: boolean;
  buildLoadedPluginThreadConfig: (
    binding: CodexAppServerThreadBinding,
  ) => Promise<CodexPluginThreadConfig | undefined>;
};

type CodexWarmThreadReuseResult =
  | {
      kind: "ready";
      binding: CodexAppServerThreadLifecycleBinding;
      cleanupOnFailure?: () => Promise<void>;
    }
  | { kind: "rotate" }
  | { kind: "resume"; prebuiltFinalConfigPatch?: CodexThreadFinalConfigPatchResult };

type CodexLiveThreadReleaseParams = {
  config?: CodexStartOrResumeThreadParams["params"]["config"];
  client: CodexAppServerClient;
  abandonClient?: () => Promise<void>;
  lifecycleTiming: CodexThreadLifecycleTimingTracker;
  threadId: string;
  assertCurrent?: () => void;
  withCurrent?: (write: () => void) => Promise<void>;
  signal?: AbortSignal;
};

export function throwIfCodexThreadLifecycleAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw codexThreadLifecycleAbortError(signal);
  }
}

function codexThreadLifecycleAbortError(signal: AbortSignal): Error {
  const reason = signal.reason;
  if (reason instanceof Error) {
    return reason;
  }
  const error = new Error(
    typeof reason === "string" && reason.length > 0
      ? reason
      : "codex app-server thread lifecycle aborted",
  );
  error.name = "AbortError";
  return error;
}

export async function releaseCodexConsumedLiveThread(
  options: CodexLiveThreadReleaseParams,
): Promise<void> {
  const released = await options.lifecycleTiming.measure("retained-thread-unsubscribe", () =>
    unsubscribeCodexThreadBestEffort(options.client, {
      threadId: options.threadId,
      timeoutMs: resolveCodexUnsubscribeTimeoutMs(options.config),
      assertCurrent: options.assertCurrent,
      withCurrent: options.withCurrent,
    }),
  );
  if (released) {
    return;
  }
  return await abandonCodexLiveThreadRelease(options);
}

async function abandonCodexLiveThreadRelease(
  options: CodexLiveThreadReleaseParams,
  cause?: unknown,
): Promise<never> {
  options.assertCurrent?.();
  await (options.abandonClient ?? (() => closeCodexStartupClientBestEffort(options.client)))();
  throw new CodexAppServerUnsafeSubscriptionError(
    `Codex retained thread subscription could not be released: ${options.threadId}`,
    cause !== undefined ? { cause } : undefined,
  );
}

async function releaseCodexRetainedLiveThread(
  options: CodexLiveThreadReleaseParams,
): Promise<boolean> {
  try {
    return await options.lifecycleTiming.measure("retained-thread-unsubscribe", () =>
      releaseCodexAppServerLiveThread(
        options.client,
        options.threadId,
        options.assertCurrent,
        options.withCurrent,
      ),
    );
  } catch (error) {
    if (error instanceof CodexAppServerUnsafeSubscriptionError) {
      throw error;
    }
    return await abandonCodexLiveThreadRelease(options, error);
  }
}

const CODEX_HANDOFF_RECHECK_MS = 1_000;

type RetiredWriterRead = {
  lastObservation: "unknown" | "read_pending" | "read_unavailable" | "thread_loaded";
};

async function confirmRetiredThreadUnloaded(
  options: CodexLiveThreadReleaseParams & { onHandoffCancelled?: () => void },
  client: CodexAppServerClient,
  signal: AbortSignal,
  unloadHint: Promise<void>,
  ownerExit: Promise<void>,
  read: RetiredWriterRead,
): Promise<void> {
  let wake: Promise<"hint" | "exit"> = unloadHint.then(() => "hint");
  while (!signal.aborted && !client.getCloseError()) {
    read.lastObservation = "read_pending";
    const response = await client
      .request(
        "thread/read",
        { threadId: options.threadId, includeTurns: false },
        { signal, assertCurrent: options.assertCurrent, withCurrent: options.withCurrent },
      )
      .catch((error: unknown) => {
        if (error instanceof CodexAppServerScopedRequestRejectedError) {
          options.onHandoffCancelled?.();
          throw error;
        }
        return undefined;
      });
    if (!response) {
      read.lastObservation = "read_unavailable";
      break;
    }
    if (response.thread.id !== options.threadId) {
      throw new Error("Codex returned another thread during retired-owner handoff");
    }
    const status = response.thread.status?.type;
    if (status === "notLoaded") {
      return;
    }
    read.lastObservation =
      status === "idle" || status === "active" || status === "systemError"
        ? "thread_loaded"
        : "unknown";
    const reason = await raceWithTimeout(wake, CODEX_HANDOFF_RECHECK_MS, () => undefined, {
      signal,
      onAbort: (aborted) => {
        throw codexThreadLifecycleAbortError(aborted);
      },
    });
    if (reason === "exit") {
      return;
    }
    if (reason === "hint") {
      wake = ownerExit.then(() => "exit");
    }
  }
  return ownerExit;
}

export async function releaseCodexBoundLiveThread(
  options: CodexLiveThreadReleaseParams & {
    clientId?: string;
    ownerClientId?: string;
    resumeStart?: CodexStartOrResumeThreadParams["appServer"]["start"];
    onHandoffCancelled?: () => void;
  },
): Promise<boolean> {
  const changedClient = options.ownerClientId && options.ownerClientId !== options.clientId;
  using _ =
    changedClient && options.signal && options.onHandoffCancelled
      ? addAbortListener(options.signal, options.onHandoffCancelled)
      : undefined;
  const read: RetiredWriterRead = { lastObservation: "unknown" };
  const waitForShutdown = (shutdown: Promise<void>, retired: CodexAppServerClient) =>
    options.lifecycleTiming.measure("retired-thread-runtime-release", () =>
      raceWithTimeout(
        shutdown,
        resolveTimeoutMs(
          "plugin.codex.thread.unload-confirmation",
          CODEX_THREAD_UNLOAD_CONFIRMATION_TIMEOUT_MS,
          options.config,
        ),
        () => {
          embeddedAgentLog.debug("codex app-server retired writer shutdown timed out", {
            lastObservation: retired.getCloseError()
              ? "transport_closed_without_exit"
              : read.lastObservation,
          });
          options.onHandoffCancelled?.();
          throw new CodexAppServerStartupError(
            "timed_out",
            "The previous Codex thread did not confirm shutdown before the handoff timed out. Try sending your message again in a few seconds. If the conversation still cannot resume, start a new chat.",
          );
        },
        {
          signal: options.signal,
          onAbort: (signal) => {
            throw codexThreadLifecycleAbortError(signal);
          },
        },
      ),
    );
  const previous = changedClient
    ? await retainSharedCodexAppServerClientByInstanceId(options.ownerClientId!, {
        waitForExit: waitForShutdown,
      })
    : undefined;
  if (changedClient && !previous) {
    return false;
  }
  const client = previous?.client ?? options.client;
  const unloadHint = createDeferred<void>();
  let threadClosed: Promise<void> | undefined;
  let released: boolean | undefined;
  let stopWatching: (() => void) | undefined;
  let stopWaitingForExit: (() => void) | undefined;
  let stopReading: (() => void) | undefined;
  if (previous) {
    threadClosed = new Promise<void>((resolve) => {
      stopWatching = client.addNotificationHandler((notification) => {
        if (
          !isJsonObject(notification.params) ||
          notification.params.threadId !== options.threadId
        ) {
          return;
        }
        if (notification.method === "thread/closed") {
          resolve();
        } else if (
          notification.method === "thread/status/changed" &&
          isJsonObject(notification.params.status) &&
          notification.params.status.type === "notLoaded"
        ) {
          unloadHint.resolve();
        }
      });
    });
    if (wasCodexAppServerThreadClosed(client, options.threadId)) {
      threadClosed = Promise.resolve();
    }
  }
  try {
    if (
      options.resumeStart &&
      !isCodexAppServerLiveThreadClaimed(client, options.threadId) &&
      isCodexAppServerLiveThreadBackgroundOnly(client, options.threadId)
    ) {
      const deadline = AbortSignal.timeout(resolveCodexInterruptTimeoutMs(options.config));
      const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
      try {
        await options.lifecycleTiming.measure("background-thread-cleanup", () =>
          waitForCodexAppServerThreadBackgroundCleanup(client, options.threadId, signal),
        );
      } catch (error) {
        throwIfCodexThreadLifecycleAborted(options.signal);
        if (!deadline.aborted) {
          throw error;
        }
      }
      options.assertCurrent?.();
      const closed = client.getCloseError();
      if (closed) {
        throw closed;
      }
    }
    const claimed = isCodexAppServerLiveThreadClaimed(client, options.threadId);
    const protectedWork = isCodexAppServerLiveThreadProtected(client, options.threadId);
    if (claimed || protectedWork) {
      embeddedAgentLog.debug("codex app-server retained thread release blocked", {
        threadId: options.threadId,
        changedClient: Boolean(changedClient),
        claimed,
        protected: protectedWork,
        backgroundOnly: isCodexAppServerLiveThreadBackgroundOnly(client, options.threadId),
      });
      const message =
        options.resumeStart && !claimed && protectedWork
          ? `Codex thread ${options.threadId} still has background work after waiting for cleanup; stop its running work and retry.`
          : `Codex thread ${options.threadId} is claimed by active work; stop it first.`;
      if (isCodexThreadHeldByRetainedCommands(client, options.threadId)) {
        throw new CodexThreadBackgroundCommandError(message);
      }
      throw new CodexThreadBusyError(message);
    }
    released = await releaseCodexRetainedLiveThread({
      ...options,
      client,
      abandonClient: previous ? undefined : options.abandonClient,
      assertCurrent: options.assertCurrent
        ? () => {
            options.assertCurrent?.();
            const closed = previous?.client.getCloseError();
            if (closed) {
              throw closed;
            }
          }
        : undefined,
    });
    return released;
  } finally {
    try {
      let ownerExit = previous?.release(
        !isCodexAppServerLiveThreadClaimed(client, options.threadId) &&
          !isCodexAppServerLiveThreadProtected(client, options.threadId),
      );
      if (
        !ownerExit &&
        previous &&
        released !== undefined &&
        options.resumeStart &&
        usesManagedCodexThreadUnloading(options.resumeStart)
      ) {
        ownerExit = new Promise<void>((resolve) => {
          stopWaitingForExit = client.addTransportExitHandler(() => resolve());
        });
      }
      if (ownerExit) {
        const stopped = threadClosed ? [ownerExit, threadClosed] : [ownerExit];
        if (!client.getCloseError() && !wasCodexAppServerThreadClosed(client, options.threadId)) {
          const readController = new AbortController();
          stopReading = () => readController.abort();
          const signal = options.signal
            ? AbortSignal.any([options.signal, readController.signal])
            : readController.signal;
          stopped.push(
            confirmRetiredThreadUnloaded(
              options,
              client,
              signal,
              unloadHint.promise,
              ownerExit,
              read,
            ),
          );
        }
        await waitForShutdown(Promise.race(stopped), client);
      } else if (released && threadClosed) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await racePromiseWithAbortSignal(
          Promise.race([
            threadClosed,
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, resolveCodexUnsubscribeTimeoutMs(options.config));
            }),
          ]),
          options.signal,
          codexThreadLifecycleAbortError,
        ).finally(() => clearTimeout(timer));
      }
    } finally {
      stopReading?.();
      stopWaitingForExit?.();
      stopWatching?.();
    }
  }
}

export async function tryReuseCodexLiveThread(
  options: CodexWarmThreadReuseParams,
): Promise<CodexWarmThreadReuseResult> {
  const {
    params,
    binding,
    bindingIdentity,
    clientId,
    dynamicToolsFingerprint,
    environmentSelectionFingerprint,
    lifecycleTiming,
    ringZeroActive,
    restrictedToolSurface,
    startModelSelection,
    throwIfAborted,
  } = options;
  const incognito = isIncognitoSessionKey(params.params.sessionKey);
  const reuseInstructionSources = (
    sources: CodexAppServerThreadLifecycleBinding["preparedInstructionSources"],
  ) => {
    if (
      instructionPathKey(binding.cwd) !== instructionPathKey(params.cwd) ||
      binding.environmentSelectionFingerprint !== environmentSelectionFingerprint
    ) {
      return null;
    }
    return sources && !("observedPaths" in sources) ? { observedPaths: sources } : sources;
  };
  const creationPolicy = incognito
    ? readCodexLiveThreadEphemeralPolicy(params.client, binding.threadId)
    : undefined;
  if (creationPolicy && options.admittedNativeThread?.status?.type !== "notLoaded") {
    const effectivePolicy = createCodexEphemeralThreadPolicy(
      params,
      options.effectiveConfig.config,
    );
    if (
      creationPolicy.autoCompactTokenLimit !== effectivePolicy.autoCompactTokenLimit ||
      creationPolicy.autoCompactTokenLimitScope !== effectivePolicy.autoCompactTokenLimitScope
    ) {
      throw new CodexIncognitoPolicyChangeError("compaction settings");
    }
  }

  if (incognito && (binding.preserveNativeModel || binding.connectionScope === "supervision")) {
    if (options.admittedNativeThread?.status?.type === "notLoaded") {
      return { kind: "rotate" };
    }
    if (
      binding.clientId === clientId &&
      binding.clientId &&
      ((await options.buildLoadedPluginThreadConfig(binding))?.fingerprint ??
        binding.pluginAppsFingerprint) === binding.pluginAppsFingerprint
    ) {
      if (!creationPolicy && params.appServer.serviceTier === "ultrafast") {
        throw new CodexIncognitoPolicyChangeError("compaction settings");
      }
      await prepareCodexThreadFinalConfigPatch(params, options.nativeModelInputTools, binding);
      throwIfAborted();
      params.assertCurrent?.();
      return {
        kind: "ready",
        binding: {
          ...binding,
          admittedModelIdentity: options.admittedNativeThread
            ? {
                model: options.admittedNativeThread.model ?? undefined,
                modelProvider: options.admittedNativeThread.modelProvider ?? undefined,
              }
            : undefined,
          preparedOpenClawBaseInstructions: creationPolicy?.baseInstructions,
          preparedInstructionSources: reuseInstructionSources(creationPolicy?.instructionSources),
          lifecycle: { action: "resumed" },
        },
      };
    }
    return { kind: "rotate" };
  }

  if (
    !binding.clientId ||
    binding.clientId !== clientId ||
    (params.inferenceRoute && !getCodexInferenceThread(params.client, binding.threadId)) ||
    (ringZeroActive && !incognito)
  ) {
    return { kind: "resume" };
  }

  const retainedThread = await consumeCodexAppServerLiveThread(params.client, binding.threadId);
  if (!retainedThread) {
    return { kind: "resume" };
  }
  const assertWarmOwner = () => {
    throwIfAborted();
    if (!isCodexAppServerClientRuntimeLive(params.client)) {
      throw params.client.getCloseError() ?? new Error("codex app-server client is closed");
    }
    try {
      retainedThread.assertCurrent();
      params.params.hostCapabilities.assertActive();
      params.assertCurrent?.();
    } catch (cause) {
      throw new AgentHarnessPreflightError(
        "Codex warm thread ownership changed before this turn could run. No turn was sent; reconnect before continuing, or start a new conversation if the original thread was closed.",
        { cause },
      );
    }
  };
  let ownershipTransferred = false;
  let preserveSubscription = false;
  let nativeThread: CodexThread | undefined;
  const cleanup = async (
    retainSubscription: boolean,
    ownership = retainedThread,
  ): Promise<void> => {
    let failure: { cause: unknown } | undefined;
    try {
      let pendingRetention: Promise<boolean> | undefined;
      if (retainSubscription) {
        try {
          const currentBinding = await params.bindingStore.readAsync(bindingIdentity);
          const retain = () => {
            assertWarmOwner();
            if (isSameCodexAppServerThreadOwner(currentBinding, binding)) {
              pendingRetention = retainCodexAppServerBindingSubscription(
                params.client,
                binding.threadId,
                ownership,
              );
            }
          };
          if (params.authority) {
            await params.authority.withCurrent(retain);
          } else {
            retain();
          }
        } catch {}
      }
      if (pendingRetention) {
        if (!(await pendingRetention)) {
          failure = {
            cause: new Error("Codex live thread ownership could not be returned to its session"),
          };
        }
      } else {
        await retainedThread.release(binding.threadId);
      }
    } catch (cause) {
      failure = { cause };
    }
    if (failure) {
      await abandonCodexLiveThreadRelease(
        {
          client: params.client,
          abandonClient: params.abandonClient,
          lifecycleTiming,
          threadId: binding.threadId,
        },
        failure.cause,
      );
    }
  };
  try {
    assertWarmOwner();
    if (binding.preserveNativeModel || binding.connectionScope === "supervision") {
      try {
        nativeThread =
          options.admittedNativeThread ??
          (await assertAdoptedCodexThreadResumeAllowed(
            params,
            binding.threadId,
            options,
            assertWarmOwner,
          ));
      } catch (error) {
        assertWarmOwner();
        const currentBinding = await params.bindingStore.readAsync(bindingIdentity);
        assertWarmOwner();
        preserveSubscription = isSameCodexAppServerThreadOwner(currentBinding, binding);
        throw error;
      }
      assertWarmOwner();
      if (nativeThread.status?.type === "notLoaded") {
        preserveSubscription = true;
        return { kind: "resume" };
      }
    }
    const nativeModel =
      binding.connectionScope === "supervision" ? nativeThread?.model?.trim() : undefined;
    const promptBinding = nativeModel ? { ...binding, model: nativeModel } : binding;
    const pluginThreadConfig = await options.buildLoadedPluginThreadConfig(binding);
    assertWarmOwner();
    if (pluginThreadConfig && pluginThreadConfig.fingerprint !== binding.pluginAppsFingerprint) {
      preserveSubscription = true;
      return { kind: "rotate" };
    }

    const prebuiltFinalConfigPatch = await prepareCodexThreadFinalConfigPatch(
      params,
      options.nativeModelInputTools,
      binding,
    );
    const pluginAppsConfigPatch =
      pluginThreadConfig?.configPatch ??
      (params.pluginThreadConfig?.enabled && binding.pluginAppPolicyContext
        ? buildCodexPluginAppsConfigPatchFromPolicyContext(binding.pluginAppPolicyContext)
        : undefined);
    const resumeAuthProfileId =
      binding.connectionScope === "supervision"
        ? undefined
        : (params.params.authProfileId ?? binding.authProfileId);
    const resumeConfig = buildCodexThreadRequestConfig(
      params,
      options,
      pluginAppsConfigPatch,
      prebuiltFinalConfigPatch.configPatch,
      promptBinding.threadId,
    );
    const resumeParams = await lifecycleTiming.measure("warm-thread-resume-params", () =>
      options.buildResumeParams(promptBinding, resumeAuthProfileId, resumeConfig),
    );
    options.assertInferenceConfig(
      resumeParams.config,
      resumeParams.modelProvider ??
        (binding.preserveNativeModel
          ? nativeThread?.modelProvider?.trim() || binding.modelProvider
          : undefined),
    );
    const ephemeralPolicy = retainedThread.ephemeralPolicy;
    if (
      incognito &&
      (!ephemeralPolicy ||
        ephemeralPolicy.developerInstructions !==
          buildCodexThreadGenericInstructions(params.params, {
            ...params,
            config: resumeParams.config,
          }) ||
        ephemeralPolicy.baseInstructions !==
          options.resolveOpenClawBaseInstructions(promptBinding) ||
        getCodexInferenceThread(params.client, binding.threadId) !== params.inferenceRoute ||
        [...(params.inferenceProviderRoutes?.keys() ?? [])].some(
          (provider) =>
            !getCodexInferenceThreadQualification(params.client, binding.threadId)?.hasProvider(
              provider,
            ),
        ))
    ) {
      preserveSubscription = true;
      throw new CodexIncognitoPolicyChangeError();
    }
    if (
      options.requireRestrictedThreadConfigFingerprint &&
      (Boolean(binding.nativeToolPolicyRestricted) !== restrictedToolSurface ||
        params.nativeCodeModeEnabled !== false ||
        binding.restrictedThreadConfigFingerprint !==
          fingerprintRestrictedThreadConfig(
            resumeParams,
            resumeAuthProfileId,
            dynamicToolsFingerprint,
            params.params,
            options.hostSystemAgentActive,
            binding,
            params,
          ))
    ) {
      preserveSubscription = true;
      if (incognito) {
        throw new CodexIncognitoPolicyChangeError("creation policy");
      }
      return { kind: "rotate" };
    }
    const liveThreadConfigFingerprint = incognito
      ? retainedThread.configFingerprint
      : fingerprintCodexThreadConfig(
          resumeParams,
          resumeAuthProfileId,
          dynamicToolsFingerprint,
          binding,
          params,
        );
    const staleSection = isCodexNativeSectionStale(params, binding.threadId, ephemeralPolicy);
    if (staleSection || retainedThread.configFingerprint !== liveThreadConfigFingerprint) {
      preserveSubscription = true;
      return { kind: "resume", prebuiltFinalConfigPatch };
    }
    try {
      await attestCodexThreadToolSurface({
        client: params.client,
        threadId: binding.threadId,
        appIds: pluginThreadConfig?.provisionalAppIds ?? [],
        signal: params.signal,
        threadConfig: resumeParams.config,
        restrictedToolSurface,
        lifecycleTiming,
        assertCurrent: assertWarmOwner,
        withCurrent: params.authority?.withCurrent,
      });
    } catch (error) {
      assertWarmOwner();
      throw error;
    }
    assertWarmOwner();
    const refreshesInstructions =
      ephemeralPolicy !== undefined &&
      ephemeralPolicy.refreshableInstructions !== params.refreshableInstructions;
    if (refreshesInstructions) {
      try {
        if (!incognito && binding.threadPolicyFingerprint !== undefined) {
          const invalidated = await lifecycleTiming.measure("warm-thread-invalidate-policy", () =>
            params.bindingStore.mutate(
              bindingIdentity,
              {
                kind: "patch",
                threadId: binding.threadId,
                patch: { threadPolicyFingerprint: undefined },
              },
              assertWarmOwner,
              params.authority,
            ),
          );
          if (!invalidated) {
            throw new CodexThreadBindingConflictError(
              binding.threadId,
              "refreshing reused thread instructions",
            );
          }
          assertWarmOwner();
        }
        await refreshCodexThreadInstructions({
          client: params.client,
          threadId: binding.threadId,
          refreshableInstructions: params.refreshableInstructions,
          timeoutMs: params.appServer.requestTimeoutMs,
          signal: params.signal,
          assertCurrent: assertWarmOwner,
          withCurrent: params.authority?.withCurrent,
        });
      } catch (error) {
        preserveSubscription = true;
        throw error;
      }
    }
    const nativeHookRelayGeneration =
      prebuiltFinalConfigPatch.nativeHookRelayGeneration ?? binding.nativeHookRelayGeneration;
    const model = binding.preserveNativeModel
      ? nativeThread?.model?.trim() || binding.model
      : startModelSelection.model;
    const modelProvider = binding.preserveNativeModel
      ? nativeThread?.modelProvider?.trim() || binding.modelProvider
      : binding.modelProvider;
    const bindingPatch = {
      cwd: params.cwd,
      model,
      modelProvider,
      nativeHookRelayGeneration,
      environmentSelectionFingerprint,
      userMcpServersFingerprint: options.userMcpServersFingerprint,
      mcpOAuthFingerprint: options.mcpOAuthFingerprint,
      mcpOAuthIdentityVersion: params.mcpOAuthProjection?.hasRoutes ? 1 : undefined,
      webSearchThreadConfigFingerprint: options.webSearchThreadConfigFingerprint,
      ...(refreshesInstructions ? { threadPolicyFingerprint: undefined } : {}),
    } satisfies Partial<CodexAppServerThreadBinding>;
    const committed =
      incognito ||
      (await lifecycleTiming.measure("warm-thread-write-binding", () =>
        params.bindingStore.mutate(
          bindingIdentity,
          {
            kind: "patch",
            threadId: binding.threadId,
            patch: bindingPatch,
          },
          assertWarmOwner,
          params.authority,
        ),
      ));
    if (!committed) {
      throw new CodexThreadBindingConflictError(binding.threadId, "committing a reused thread");
    }
    assertWarmOwner();
    lifecycleTiming.mark("thread-ready");
    lifecycleTiming.logSummary({
      runId: params.params.runId,
      sessionId: params.params.sessionId,
      sessionKey: params.params.sessionKey,
      threadId: binding.threadId,
      action: "resumed",
    });
    const liveThreadEphemeralPolicy = ephemeralPolicy && {
      ...ephemeralPolicy,
      instructionSources: reuseInstructionSources(ephemeralPolicy.instructionSources),
      refreshableInstructions: params.refreshableInstructions,
    };
    ownershipTransferred = true;
    return {
      kind: "ready",
      cleanupOnFailure: () =>
        cleanup(isCodexAppServerLiveThreadProtected(params.client, binding.threadId), {
          ...retainedThread,
          configFingerprint: liveThreadConfigFingerprint,
          ephemeralPolicy: liveThreadEphemeralPolicy,
        }),
      binding: {
        ...binding,
        ...(!incognito ? bindingPatch : {}),
        admittedModelIdentity: nativeThread
          ? {
              model: nativeThread.model ?? undefined,
              modelProvider: nativeThread.modelProvider ?? undefined,
            }
          : undefined,
        liveThreadConfigFingerprint,
        liveThreadEphemeralPolicy,
        liveThreadOwnership: retainedThread,
        preparedOpenClawBaseInstructions: options.resolveOpenClawBaseInstructions(promptBinding),
        ...(!incognito && retainedThread.serviceTier && resumeParams.serviceTier === undefined
          ? { clearInheritedServiceTier: true }
          : {}),
        preparedInstructionSources: liveThreadEphemeralPolicy?.instructionSources,
        lifecycle: { action: "resumed" },
      },
    };
  } finally {
    if (!ownershipTransferred) {
      await cleanup(preserveSubscription);
    }
  }
}
