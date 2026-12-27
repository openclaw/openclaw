import { embeddedAgentLog, formatErrorMessage } from "openclaw/plugin-sdk/agent-harness-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { defineCodexBuildState } from "../build-state.js";
import { refreshCodexAppServerAuthTokens } from "./auth-bridge.js";
import { createCodexChatgptAuthHandoff } from "./auth-handoff.js";
import type { CodexAppServerAuthRuntimeContext as ClientRuntimeContext } from "./auth-profile.js";
import type { CodexAppServerAuthHandoff } from "./auth-types.js";
import {
  initializeCodexClientForkSettings,
  forgetCodexClientForkSettings,
} from "./client-fork-settings.js";
import * as threadClosure from "./client-thread-closure.js";
import {
  createThreadOwnerToken,
  isThreadBackgroundOnly,
  waitForThreadBackgroundCleanup,
  releaseThreadProtection,
  forgetThreadOwnership,
  hasSiblingThreadWork,
  hasThreadOwnership,
  invalidateThreadOwnership,
  isEphemeralThreadPolicy,
  revertRetainedThreadInstructions,
  type RetainedLiveThread,
  type CodexEphemeralThreadPolicy,
  type CodexAppServerLiveThreadOwnership,
  type ThreadOwnershipState,
  type ThreadOwnerToken,
  type ThreadReleaseTransition,
} from "./client-thread-owner.js";
import {
  prepareCodexWorkspaceReferenceState,
  type CodexClientWorkspaceState,
} from "./client-workspace-state.js";
import type { CodexAppServerClient } from "./client.js";
import { isJsonObject, type CodexServiceTier } from "./protocol.js";
import { mergeCodexRateLimitsUpdate } from "./rate-limit-cache.js";
import { withTimeout } from "./timeout.js";

type ThreadRelease = CodexAppServerLiveThreadOwnership["release"];

function defaultThreadRelease(client: CodexAppServerClient): ThreadRelease {
  return async (threadId, assertCurrent, withCurrent) => {
    await unsubscribeCodexAppServerLiveThread(
      client,
      threadId,
      resolveTimeoutMs(
        "plugin.codex.thread.unsubscribe",
        5_000,
        configuredClients.get(client)?.context.config ?? client.timeoutConfig,
      ),
      assertCurrent,
      withCurrent,
    );
  };
}

type ClientRuntime = ThreadOwnershipState &
  CodexClientWorkspaceState & {
    context: ClientRuntimeContext;
    authHandoff?: CodexAppServerAuthHandoff;
    evictionTimer?: ReturnType<typeof setTimeout>;
    onThreadOwnershipChange?: () => void;
  };

const CODEX_APP_SERVER_LIVE_THREAD_IDLE_TIMEOUT_MS = 30 * 60_000;
const CODEX_APP_SERVER_LIVE_THREAD_MAX_IDLE = 64;
const CODEX_EXTERNAL_AUTH_REFRESH_TIMEOUT_MS = 9_000;

const { configuredClients, physicalThreadReleases, claimedThreadReleaseTokens } =
  defineCodexBuildState("openclaw.codexAppServerClientRuntime", () => ({
    configuredClients: new WeakMap<CodexAppServerClient, ClientRuntime>(),
    physicalThreadReleases: new WeakMap<ThreadRelease, ThreadRelease>(),
    claimedThreadReleaseTokens: new WeakMap<ThreadRelease, ThreadOwnerToken>(),
  }))();

export function isCodexAppServerClientRuntimeLive(client: CodexAppServerClient): boolean {
  const runtime = configuredClients.get(client);
  return runtime !== undefined && !runtime.closed;
}

export function recordCodexAppServerAuthHandoff(
  client: CodexAppServerClient,
  handoff: CodexAppServerAuthHandoff | undefined,
): void {
  const runtime = configuredClients.get(client);
  if (runtime && !runtime.closed && handoff) {
    runtime.authHandoff = handoff;
  }
}

export function readCodexAppServerAuthHandoff(client: CodexAppServerClient) {
  return configuredClients.get(client)?.authHandoff;
}

export function forgetCodexWorkspaceReferences(
  client: CodexAppServerClient,
  threadId: string,
): void {
  configuredClients.get(client)?.workspaceReferences.delete(threadId);
}

export function prepareCodexWorkspaceReferences(
  client: CodexAppServerClient,
  threadId: string,
  reference: string | undefined,
) {
  return prepareCodexWorkspaceReferenceState(configuredClients.get(client), threadId, reference);
}

export function withCodexClientWorkspace<T>(
  client: CodexAppServerClient,
  read: (state: CodexClientWorkspaceState | undefined, maxCachedSessions: number) => Promise<T>,
): Promise<T> {
  return read(configuredClients.get(client), CODEX_APP_SERVER_LIVE_THREAD_MAX_IDLE);
}

export function ensureCodexAppServerClientRuntime(
  client: CodexAppServerClient,
  context: ClientRuntimeContext,
  onThreadOwnershipChange?: () => void,
): void {
  const existing = configuredClients.get(client);
  if (existing) {
    if (existing.closed) {
      return;
    }
    existing.context = { ...existing.context, config: context.config };
    return;
  }
  const runtime: ClientRuntime = {
    context,
    onThreadOwnershipChange,
    closed: false,
    retainedThreads: new Map(),
    claimedThreads: new Map(),
    releasingThreads: new Map(),
    protectedThreads: new Map(),
    sessionMetadata: new Map(),
    modelContextScans: new Map(),
    workspaceReferences: new Map(),
  };
  configuredClients.set(client, runtime);
  threadClosure.ensureCodexAppServerThreadClosureTracking(client);
  initializeCodexClientForkSettings(client);
  client.addCloseHandler(() => {
    runtime.closed = true;
    clearTimeout(runtime.evictionTimer);
    runtime.evictionTimer = undefined;
    for (const threadId of new Set([
      ...runtime.retainedThreads.keys(),
      ...runtime.claimedThreads.keys(),
      ...runtime.releasingThreads.keys(),
    ])) {
      invalidateThreadOwnership(runtime, threadId);
    }
    runtime.protectedThreads.clear();
    runtime.sessionMetadata.clear();
    runtime.modelContextScans.clear();
    runtime.workspaceReferences.clear();
    forgetCodexClientForkSettings(client);
    updateThreadOwnership(client, runtime);
  });
  client.addRequestHandler(async (request) => {
    if (request.method !== "account/chatgptAuthTokens/refresh") {
      return undefined;
    }
    if (runtime.context.authMode === "prepared-api-key") {
      throw new Error("ChatGPT token refresh is unavailable for prepared Codex API-key auth.");
    }
    if (!runtime.context.agentDir) {
      throw new Error("ChatGPT token refresh requires an OpenClaw-owned auth profile.");
    }
    const previousAccountId =
      isJsonObject(request.params) && typeof request.params.previousAccountId === "string"
        ? request.params.previousAccountId.trim() || undefined
        : undefined;
    const authHandoff = runtime.authHandoff;
    try {
      const tokens = await withTimeout(
        refreshCodexAppServerAuthTokens({
          agentDir: runtime.context.agentDir,
          authProfileId: runtime.context.authProfileId,
          ...(authHandoff ? { authHandoff } : {}),
          ...(previousAccountId ? { previousAccountId } : {}),
          ...(runtime.context.authProfileStore
            ? { authProfileStore: runtime.context.authProfileStore }
            : {}),
          config: runtime.context.config,
        }),
        resolveTimeoutMs(
          "plugin.codex.external-auth-refresh",
          CODEX_EXTERNAL_AUTH_REFRESH_TIMEOUT_MS,
        ),
        "Codex app-server ChatGPT token refresh timed out before its external-auth deadline. Retry the request; if it persists, sign in again with OpenClaw.",
      );
      if (runtime.closed) {
        throw new Error("Codex app-server client closed during ChatGPT token refresh.");
      }
      runtime.authHandoff = {
        ...authHandoff,
        ...createCodexChatgptAuthHandoff(tokens),
      };
      return { ...tokens };
    } catch (error) {
      runtime.context.onAuthRefreshFailure?.();
      throw error;
    }
  });
  client.addNotificationHandler((notification) => {
    if (
      notification.method === "item/completed" &&
      isJsonObject(notification.params) &&
      isJsonObject(notification.params.item) &&
      notification.params.item.type === "contextCompaction" &&
      typeof notification.params.threadId === "string"
    ) {
      const threadId = notification.params.threadId;
      const previous = runtime.workspaceReferences.get(threadId);
      if (previous) {
        runtime.workspaceReferences.set(threadId, { ...previous, needsReintroduction: true });
      }
    }
    if (notification.method === "account/rateLimits/updated") {
      mergeCodexRateLimitsUpdate(client, notification.params);
      return;
    }
    if (
      notification.method === "thread/archived" ||
      notification.method === "thread/deleted" ||
      notification.method === "thread/closed"
    ) {
      const threadId = (notification.params as { threadId?: unknown } | undefined)?.threadId;
      if (typeof threadId === "string") {
        invalidateThreadOwnership(runtime, threadId);
        runtime.sessionMetadata.delete(threadId);
        forgetCodexClientForkSettings(client, threadId);
        runtime.workspaceReferences.delete(threadId);
        updateThreadOwnership(client, runtime);
      }
    }
  });
}

function updateThreadOwnership(client: CodexAppServerClient, runtime: ClientRuntime): void {
  clearTimeout(runtime.evictionTimer);
  runtime.evictionTimer = undefined;
  for (const listener of runtime.threadOwnershipListeners ?? []) {
    listener();
  }
  if (runtime.closed) {
    return;
  }
  runtime.onThreadOwnershipChange?.();
  let expiresAt = Number.POSITIVE_INFINITY;
  for (const [threadId, thread] of runtime.retainedThreads) {
    if (!runtime.protectedThreads.has(threadId)) {
      expiresAt = Math.min(expiresAt, thread.expiresAt);
    }
  }
  if (!Number.isFinite(expiresAt)) {
    return;
  }
  runtime.evictionTimer = setTimeout(
    () => {
      runtime.evictionTimer = undefined;
      void evictExpiredRetainedThreads(client, runtime).catch((error: unknown) => {
        embeddedAgentLog.warn("codex retained thread expiry failed", {
          reason: formatErrorMessage(error),
        });
      });
    },
    Math.max(0, Math.floor(expiresAt - performance.now())),
  );
  runtime.evictionTimer.unref?.();
}

async function releaseRetainedThread(
  client: CodexAppServerClient,
  runtime: ClientRuntime,
  threadId: string,
  assertCurrent?: () => void,
  withCurrent?: (write: () => void) => Promise<void>,
): Promise<boolean> {
  const pendingRelease = runtime.releasingThreads.get(threadId);
  if (pendingRelease) {
    await pendingRelease.completion;
    assertCurrent?.();
    return false;
  }
  const retained = runtime.retainedThreads.get(threadId);
  if (!retained) {
    return false;
  }
  runtime.retainedThreads.delete(threadId);
  const transition: ThreadReleaseTransition = {
    retainedOwnerToken: retained.ownerToken,
    completion: Promise.resolve().then(() => {
      assertCurrent?.();
      return retained.release(threadId, assertCurrent, withCurrent);
    }),
  };
  runtime.releasingThreads.set(threadId, transition);
  updateThreadOwnership(client, runtime);
  try {
    await transition.completion;
    runtime.workspaceReferences.delete(threadId);
    forgetCodexClientForkSettings(client, threadId);
    retained.ownerToken?.invalidate();
    return true;
  } catch (error) {
    if (
      !runtime.closed &&
      !transition.invalidated &&
      runtime.releasingThreads.get(threadId) === transition &&
      !runtime.retainedThreads.has(threadId) &&
      !runtime.claimedThreads.has(threadId)
    ) {
      if (!isEphemeralThreadPolicy(retained.ephemeralPolicy)) {
        retained.expiresAt = performance.now() + CODEX_APP_SERVER_LIVE_THREAD_IDLE_TIMEOUT_MS;
      }
      runtime.retainedThreads.set(threadId, retained);
    }
    throw error;
  } finally {
    if (runtime.releasingThreads.get(threadId) === transition) {
      runtime.releasingThreads.delete(threadId);
    }
    updateThreadOwnership(client, runtime);
  }
}

async function evictExpiredRetainedThreads(
  client: CodexAppServerClient,
  runtime: ClientRuntime,
): Promise<void> {
  const now = performance.now();
  for (const [threadId, thread] of runtime.retainedThreads) {
    if (thread.expiresAt <= now && !runtime.protectedThreads.has(threadId)) {
      await releaseRetainedThread(client, runtime, threadId);
    }
  }
  updateThreadOwnership(client, runtime);
}

async function evictExcessIdleThreads(
  client: CodexAppServerClient,
  runtime: ClientRuntime,
): Promise<void> {
  const idleThreads = () =>
    [...runtime.retainedThreads].filter(
      ([threadId, thread]) =>
        !isEphemeralThreadPolicy(thread.ephemeralPolicy) && !runtime.protectedThreads.has(threadId),
    );
  let idleThreadIds = idleThreads();
  while (idleThreadIds.length > CODEX_APP_SERVER_LIVE_THREAD_MAX_IDLE) {
    await releaseRetainedThread(client, runtime, idleThreadIds[0]![0]);
    idleThreadIds = idleThreads();
  }
}

export async function retainCodexAppServerLiveThread(
  client: CodexAppServerClient,
  threadId: string,
  releaseThread?: ThreadRelease,
  configFingerprint?: string,
  serviceTier?: CodexServiceTier | null,
  ephemeralPolicy?: CodexEphemeralThreadPolicy,
): Promise<boolean> {
  const runtime = configuredClients.get(client);
  if (!runtime || runtime.closed) {
    return false;
  }
  const claimed = runtime.claimedThreads.get(threadId);
  const ownerToken = releaseThread ? claimedThreadReleaseTokens.get(releaseThread) : undefined;
  if (claimed !== ownerToken || ownerToken?.invalidated) {
    return false;
  }
  const pendingRelease = runtime.releasingThreads.get(threadId);
  if (pendingRelease) {
    await pendingRelease.completion;
    return false;
  }
  const previousOwner = runtime.retainedThreads.get(threadId)?.ownerToken;
  threadClosure.clearCodexAppServerThreadClosed(client, threadId);
  runtime.retainedThreads.delete(threadId);
  const retained: RetainedLiveThread = {
    ownerToken,
    configFingerprint,
    ephemeralPolicy,
    serviceTier,
    expiresAt: isEphemeralThreadPolicy(ephemeralPolicy)
      ? Number.POSITIVE_INFINITY
      : performance.now() + CODEX_APP_SERVER_LIVE_THREAD_IDLE_TIMEOUT_MS,
    release:
      (releaseThread ? (physicalThreadReleases.get(releaseThread) ?? releaseThread) : undefined) ??
      defaultThreadRelease(client),
  };
  runtime.retainedThreads.set(threadId, retained);
  if (previousOwner !== ownerToken) {
    previousOwner?.invalidate();
  }

  try {
    await evictExcessIdleThreads(client, runtime);
  } catch (error) {
    if (runtime.retainedThreads.get(threadId) === retained) {
      runtime.retainedThreads.delete(threadId);
    }
    updateThreadOwnership(client, runtime);
    embeddedAgentLog.warn("codex retained thread capacity eviction failed", {
      threadId,
      reason: formatErrorMessage(error),
    });
    return false;
  }
  if (runtime.closed) {
    return false;
  }
  if (claimed !== undefined && runtime.claimedThreads.get(threadId) === claimed) {
    runtime.claimedThreads.delete(threadId);
  }
  updateThreadOwnership(client, runtime);
  return true;
}

export function readCodexLiveThreadEphemeralPolicy(
  client: CodexAppServerClient,
  threadId: string,
): Readonly<CodexEphemeralThreadPolicy> | undefined {
  return configuredClients.get(client)?.retainedThreads.get(threadId)?.ephemeralPolicy;
}

export async function consumeCodexAppServerLiveThread(
  client: CodexAppServerClient,
  threadId: string,
  configFingerprint?: string,
): Promise<CodexAppServerLiveThreadOwnership | undefined> {
  const runtime = configuredClients.get(client);
  if (!runtime || runtime.closed) {
    return undefined;
  }
  const pendingRelease = runtime.releasingThreads.get(threadId);
  if (pendingRelease) {
    await pendingRelease.completion;
    return undefined;
  }
  const retained = runtime.retainedThreads.get(threadId);
  if (
    !retained ||
    (configFingerprint !== undefined && retained.configFingerprint !== configFingerprint)
  ) {
    return undefined;
  }
  return claimCodexAppServerThreadOwnership(client, runtime, threadId, retained);
}

export async function claimCodexAppServerLiveThread(
  client: CodexAppServerClient,
  threadId: string,
  onInvalidated?: () => void,
): Promise<CodexAppServerLiveThreadOwnership | undefined> {
  const runtime = configuredClients.get(client);
  if (!runtime || runtime.closed || runtime.claimedThreads.has(threadId)) {
    return undefined;
  }
  const pendingRelease = runtime.releasingThreads.get(threadId);
  if (pendingRelease) {
    await pendingRelease.completion;
    return undefined;
  }
  const retained = runtime.retainedThreads.get(threadId) ?? {
    expiresAt: performance.now() + CODEX_APP_SERVER_LIVE_THREAD_IDLE_TIMEOUT_MS,
    release: defaultThreadRelease(client),
  };
  return claimCodexAppServerThreadOwnership(client, runtime, threadId, retained, onInvalidated);
}

function claimCodexAppServerThreadOwnership(
  client: CodexAppServerClient,
  runtime: ClientRuntime,
  threadId: string,
  retained: RetainedLiveThread,
  onInvalidated?: () => void,
): CodexAppServerLiveThreadOwnership {
  const previousClaim = runtime.claimedThreads.get(threadId);
  runtime.retainedThreads.delete(threadId);
  const claimed = createThreadOwnerToken(threadId, onInvalidated);
  claimed.configFingerprint = retained.configFingerprint;
  runtime.claimedThreads.set(threadId, claimed);
  previousClaim?.invalidate();
  retained.ownerToken?.invalidate();
  updateThreadOwnership(client, runtime);
  const assertCurrent = () => {
    if (claimed.invalidated || runtime.closed || runtime.claimedThreads.get(threadId) !== claimed) {
      throw new Error(`Codex thread subscription ownership changed: ${threadId}`);
    }
  };
  const release = async (
    releasedThreadId: string,
    assertReleaseCurrent?: () => void,
    withCurrent?: (write: () => void) => Promise<void>,
  ): Promise<void> => {
    if (releasedThreadId !== threadId || claimed.invalidated) {
      assertReleaseCurrent?.();
      return;
    }
    if (runtime.claimedThreads.get(threadId) !== claimed) {
      if (runtime.retainedThreads.get(threadId)?.ownerToken === claimed) {
        await releaseRetainedThread(client, runtime, threadId, assertReleaseCurrent, withCurrent);
      } else {
        const pendingRelease = runtime.releasingThreads.get(threadId);
        if (pendingRelease?.retainedOwnerToken === claimed) {
          await pendingRelease.completion;
        }
        assertReleaseCurrent?.();
      }
      return;
    }
    if (runtime.protectedThreads.has(threadId)) {
      claimed.releaseAfterProtection = () =>
        release(releasedThreadId, assertReleaseCurrent, withCurrent);
      return;
    }
    const pendingRelease = runtime.releasingThreads.get(threadId);
    if (pendingRelease) {
      await pendingRelease.completion;
      return;
    }
    const transition: ThreadReleaseTransition = {
      completion: Promise.resolve().then(async () => {
        if (runtime.closed || runtime.claimedThreads.get(threadId) !== claimed) {
          assertReleaseCurrent?.();
          return;
        }
        assertReleaseCurrent?.();
        await retained.release(releasedThreadId, assertReleaseCurrent, withCurrent);
      }),
    };
    runtime.releasingThreads.set(threadId, transition);
    try {
      await transition.completion;
      if (runtime.claimedThreads.get(threadId) === claimed) {
        runtime.claimedThreads.delete(threadId);
        runtime.workspaceReferences.delete(threadId);
        forgetCodexClientForkSettings(client, threadId);
        claimed.invalidate();
      }
    } finally {
      if (runtime.releasingThreads.get(threadId) === transition) {
        runtime.releasingThreads.delete(threadId);
      }
      updateThreadOwnership(client, runtime);
    }
  };
  physicalThreadReleases.set(release, retained.release);
  claimedThreadReleaseTokens.set(release, claimed);
  return {
    assertCurrent,
    configFingerprint: retained.configFingerprint,
    ephemeralPolicy: retained.ephemeralPolicy,
    serviceTier: retained.serviceTier,
    release,
    forget: () => {
      if (forgetThreadOwnership(runtime, threadId, claimed)) {
        runtime.workspaceReferences.delete(threadId);
        forgetCodexClientForkSettings(client, threadId);
        updateThreadOwnership(client, runtime);
      }
    },
  };
}

export function revertCodexAppServerLiveThreadInstructions(
  client: CodexAppServerClient,
  threadId: string,
): void {
  revertRetainedThreadInstructions(configuredClients.get(client), threadId);
}

export function hasCodexAppServerThreadOwnership(client: CodexAppServerClient): boolean {
  return hasThreadOwnership(configuredClients.get(client));
}

export function hasCodexAppServerLiveThread(
  client: CodexAppServerClient,
  threadId: string,
): boolean {
  return hasThreadOwnership(configuredClients.get(client), threadId);
}

export function isCodexAppServerLiveThreadClaimed(
  client: CodexAppServerClient,
  threadId: string,
): boolean {
  const runtime = configuredClients.get(client);
  return runtime !== undefined && !runtime.closed && runtime.claimedThreads.has(threadId);
}

export function isCodexAppServerLiveThreadBackgroundOnly(
  client: CodexAppServerClient,
  threadId: string,
  configFingerprint?: string,
): boolean {
  return isThreadBackgroundOnly(configuredClients.get(client), threadId, configFingerprint);
}

export function isCodexAppServerLiveThreadProtected(
  client: CodexAppServerClient,
  threadId: string,
): boolean {
  const runtime = configuredClients.get(client);
  return runtime !== undefined && !runtime.closed && runtime.protectedThreads.has(threadId);
}

export function hasCodexAppServerSiblingThreadWork(
  client: CodexAppServerClient,
  threadId: string,
): boolean {
  return hasSiblingThreadWork(configuredClients.get(client), threadId);
}

export async function unsubscribeCodexAppServerLiveThread(
  client: CodexAppServerClient,
  threadId: string,
  timeoutMs: number,
  assertCurrent?: () => void,
  withCurrent?: (write: () => void) => Promise<void>,
): Promise<void> {
  const runtime = configuredClients.get(client);
  const claimed = runtime?.claimedThreads.get(threadId);
  const retained = runtime?.retainedThreads.get(threadId);
  let transition = runtime?.releasingThreads.get(threadId);
  if (transition?.physicalRelease) {
    await transition.physicalRelease;
    assertCurrent?.();
    return;
  }
  const physicalRelease = Promise.resolve().then(async () => {
    if (
      (claimed !== undefined && runtime?.claimedThreads.get(threadId) !== claimed) ||
      (retained !== undefined && runtime?.retainedThreads.get(threadId) !== retained)
    ) {
      assertCurrent?.();
      return;
    }
    assertCurrent?.();
    await client.request(
      "thread/unsubscribe",
      { threadId },
      { timeoutMs, assertCurrent, ...(withCurrent ? { withCurrent } : {}) },
    );
    assertCurrent?.();
    runtime?.workspaceReferences.delete(threadId);
    forgetCodexClientForkSettings(client, threadId);
  });
  const ownsTransition = runtime !== undefined && transition === undefined;
  if (transition) {
    transition.physicalRelease = physicalRelease;
  } else if (runtime) {
    transition = { completion: physicalRelease, physicalRelease };
    runtime.releasingThreads.set(threadId, transition);
    updateThreadOwnership(client, runtime);
  }
  try {
    await physicalRelease;
    if (retained !== undefined && runtime?.retainedThreads.get(threadId) === retained) {
      runtime.retainedThreads.delete(threadId);
      retained.ownerToken?.invalidate();
      updateThreadOwnership(client, runtime);
    }
    if (claimed !== undefined && runtime?.claimedThreads.get(threadId) === claimed) {
      runtime.claimedThreads.delete(threadId);
      claimed.invalidate();
    }
  } finally {
    if (ownsTransition && runtime.releasingThreads.get(threadId) === transition) {
      runtime.releasingThreads.delete(threadId);
      updateThreadOwnership(client, runtime);
    }
  }
}

export function waitForCodexAppServerThreadBackgroundCleanup(
  client: CodexAppServerClient,
  threadId: string,
  signal: AbortSignal,
): Promise<void> {
  return waitForThreadBackgroundCleanup(configuredClients.get(client), threadId, signal);
}

export async function releaseCodexAppServerLiveThread(
  client: CodexAppServerClient,
  threadId: string,
  assertCurrent?: () => void,
  withCurrent?: (write: () => void) => Promise<void>,
): Promise<boolean> {
  const runtime = configuredClients.get(client);
  return runtime
    ? await releaseRetainedThread(client, runtime, threadId, assertCurrent, withCurrent)
    : false;
}

export function protectCodexAppServerLiveThread(
  client: CodexAppServerClient,
  threadId: string,
): () => void {
  const runtime = configuredClients.get(client);
  if (!runtime || runtime.closed) {
    return () => undefined;
  }
  runtime.protectedThreads.set(threadId, (runtime.protectedThreads.get(threadId) ?? 0) + 1);
  updateThreadOwnership(client, runtime);
  let protectedThread = true;
  return () => {
    if (!protectedThread) {
      return;
    }
    protectedThread = false;
    if (runtime.closed) {
      return;
    }
    if (releaseThreadProtection(runtime, threadId)) {
      const retained = runtime.retainedThreads.get(threadId);
      if (retained) {
        if (!isEphemeralThreadPolicy(retained.ephemeralPolicy)) {
          retained.expiresAt = performance.now() + CODEX_APP_SERVER_LIVE_THREAD_IDLE_TIMEOUT_MS;
        }
        runtime.retainedThreads.delete(threadId);
        runtime.retainedThreads.set(threadId, retained);
      }
    }
    updateThreadOwnership(client, runtime);
    void evictExcessIdleThreads(client, runtime).catch((error: unknown) => {
      embeddedAgentLog.warn("codex retained thread unpin eviction failed", {
        threadId,
        reason: formatErrorMessage(error),
      });
    });
  };
}
