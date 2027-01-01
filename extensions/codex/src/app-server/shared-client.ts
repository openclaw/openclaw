import fs from "node:fs";
import path from "node:path";
import {
  AgentHarnessPreflightError,
  resolveDefaultAgentDir,
} from "openclaw/plugin-sdk/agent-harness-registration";
import type { AgentHarnessRuntimeArtifactBinding } from "openclaw/plugin-sdk/agent-harness-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { resolveGlobalSingleton } from "openclaw/plugin-sdk/global-singleton";
import { resolveNodeHostExecutable } from "openclaw/plugin-sdk/node-host";
import type { AuthProfileStore } from "openclaw/plugin-sdk/provider-auth";
import { resolvePreferredOpenClawTmpDir, tempWorkspace } from "openclaw/plugin-sdk/temp-path";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import { codexBuildSymbol } from "../build-state.js";
import { observeCodexCatalogClient } from "../session-catalog-events.js";
import {
  CODEX_APP_SERVER_INITIALIZE_TIMEOUT_MESSAGE,
  buildCodexAppServerInitializeTimeoutError,
  CodexAppServerStartupError,
  resolveCodexStartupTimeoutMs,
} from "./attempt-timeouts.js";
import {
  applyCodexAppServerAuthProfile,
  resolveCodexAppServerPreparedAuthProfileSnapshot,
} from "./auth-bridge.js";
import {
  CodexAppServerAuthProfileUnavailableError,
  formatCodexAuthProfileUnavailableMessage,
} from "./auth-profile-recovery.js";
import {
  resolveCodexAppServerAuthProfileIdForAgent,
  resolveCodexAppServerAuthProfileStore,
} from "./auth-profile.js";
import type * as codexAuth from "./auth-types.js";
import {
  ensureCodexAppServerClientRuntime,
  hasCodexAppServerThreadOwnership,
  recordCodexAppServerAuthHandoff,
} from "./client-runtime.js";
import {
  resolveRemainingAcquireTimeout,
  withCodexWebSocketOpenRetry,
  withCodexAppServerAcquireDeadline,
} from "./client-startup-retry.js";
import { CodexAppServerClient, isUnsupportedCodexAppServerVersionError } from "./client.js";
import { reconcileCodexComputerUseStartArtifacts } from "./computer-use-artifacts.js";
import type { CodexAppServerStartOptions, CodexPluginConfig } from "./config-contracts.js";
import {
  resolveCodexAppServerRuntimeOptions,
  resolveCodexAppServerStartOptionsForAgent,
} from "./config-runtime.js";
import type { CodexDesktopGeneration } from "./desktop-generation-owner.js";
import { waitForCodexDesktopGeneration } from "./desktop-generation.js";
import { ownCodexInferenceClient } from "./inference-routing.js";
import { isCodexAppServerProxyLaunch, resolveCodexPrivateLauncher } from "./launch-args.js";
import {
  isManagedCodexDesktopCommand,
  assertInstalledCodexAppServerVersion,
  INSTALLED_CODEX_START_TIMEOUT_MS,
  readInstalledCodexAppServerStatus,
  rejectInstalledCodexAppServer,
  resolveManagedCodexAppServerStartOptions,
  resolveManagedCodexNativeCommand,
} from "./managed-binary.js";
import {
  isCodexComputerUseCandidateArtifactsUnavailableError,
  resolveManagedFallbackStartOptions,
} from "./managed-fallback.js";
import { nativeHookRelayUnregisterQueue } from "./native-hook-relay-state.js";
import { resolveCodexControlRequestTimeoutMs } from "./request-timeout.js";
import { createCodexResponsesOAuth, isCodexResponsesOAuth } from "./responses-oauth.js";
import { createSharedCodexAppServerClientKeyResolver } from "./shared-client-key.js";
import {
  SharedCodexFallbackJoinError,
  isSharedCodexFallbackJoinError,
  retainSharedClientEntry,
  releaseSharedClientEntry,
  refreshSharedClientIdleRetirement,
  createCodexAppServerStartupLifetime,
  getCurrentSharedClientEntry,
  getOrCreateSharedClientEntry,
  getSharedCodexAppServerClientState,
  ownCodexStartup,
  trackIsolatedCodexAppServerClient,
  rekeySharedClientEntry,
  retireSharedCodexAppServerClientIfCurrent,
  type CodexAppServerStartupLifetime,
  type SharedCodexAppServerClientEntry,
  type SharedCodexAppServerClientStartup,
} from "./shared-client-lifecycle.js";
import * as codexStartup from "./shared-client-start-policy.js";
import {
  resolveCodexAppServerSpawnIdentity,
  type CodexAppServerClientProcessIdentity,
} from "./spawn-identity.js";
import { CodexAdoptedThreadActiveError } from "./thread-lifecycle-errors.js";
import {
  resolveCodexAppServerSpawnEnv,
  resolveCodexAppServerSpawnInvocation,
} from "./transport-stdio.js";

export {
  clearSharedCodexAppServerClientIfCurrentAndUnclaimed,
  retireSharedCodexAppServerClientIfCurrent,
  retainSharedCodexAppServerClientByInstanceId,
} from "./shared-client-lifecycle.js";
type CodexAppServerClientStartupOptions = Omit<
  Awaited<ReturnType<typeof resolveCodexAppServerClientStartContext>>,
  "usesNativeAuth" | "authProfileId"
> &
  Pick<
    CodexAppServerClientOptions,
    | "runtimeArtifactMode"
    | "expectedRuntimeArtifact"
    | "config"
    | "timeoutMs"
    | "abandonSignal"
    | "onStartedClient"
    | "requireConfirmedStartupCleanup"
    | "assertCurrent"
    | "assertCurrentAsync"
  > & {
    lifetime: CodexAppServerStartupLifetime;
    authProfileId: string | null | undefined;
    onInitializedClient?: () => void;
    onManagedFallback?: (startOptions: CodexAppServerStartOptions) => boolean;
  };

export async function prepareCodexAppServerClient(options?: CodexAppServerClientOptions) {
  const lifetime = getSharedCodexAppServerClientState().startup;
  const abandonSignal = options?.abandonSignal
    ? AbortSignal.any([lifetime.controller.signal, options.abandonSignal])
    : lifetime.controller.signal;
  const assertCurrent = () => {
    if (abandonSignal.aborted) {
      throw new CodexAppServerStartupError("aborted", "codex app-server initialize aborted");
    }
  };
  assertCurrent();
  const startedAt = performance.now();
  const context = await withCodexAppServerAcquireDeadline(
    options?.timeoutMs ?? 0,
    ownCodexStartup(lifetime, resolveCodexAppServerClientStartContext(options, startedAt)),
    abandonSignal,
  );
  return { context, lifetime, abandonSignal, startedAt, assertCurrent };
}

export function readCodexAppServerClientProcessIdentity(
  client: CodexAppServerClient,
): CodexAppServerClientProcessIdentity | undefined {
  const metadata = getSharedCodexAppServerClientState().startMetadata.get(client);
  if (!metadata) {
    return undefined;
  }
  const runtimeIdentity = client.getRuntimeIdentity();
  return {
    clientId: client.getInstanceId(),
    ...resolveCodexAppServerSpawnIdentity(metadata.startOptions, metadata.nativeCommand),
    ...(runtimeIdentity?.serverVersion ? { serverVersion: runtimeIdentity.serverVersion } : {}),
    ...(runtimeIdentity?.userAgent ? { userAgent: runtimeIdentity.userAgent } : {}),
  };
}

export function readCodexAppServerClientDesktopGenerationFingerprint(
  client: CodexAppServerClient,
): string | undefined {
  return readCodexAppServerClientDesktopGeneration(client)?.fingerprint;
}

export function readCodexAppServerClientDesktopGeneration(
  client: CodexAppServerClient,
): CodexDesktopGeneration | undefined {
  return getSharedCodexAppServerClientState().startMetadata.get(client)?.desktopGeneration;
}

export type CodexAppServerClientOptions = {
  startOptions?: CodexAppServerStartOptions;
  pluginConfig?: CodexPluginConfig;
  timeoutMs?: number;
  authProfileId?: string | null;
  authProfileStore?: AuthProfileStore;
  authBindingFingerprint?: string;
  runtimeArtifactMode?: "capture";
  expectedRuntimeArtifact?: AgentHarnessRuntimeArtifactBinding;
  preparedAuth?: codexAuth.CodexAppServerPreparedAuth;
  authRequirement?: codexAuth.CodexAppServerAuthRequirement;
  agentId?: string;
  agentDir?: string;
  config?: Parameters<typeof resolveCodexAppServerAuthProfileIdForAgent>[0]["config"];
  onStartedClient?: (client: CodexAppServerClient) => void;
  requireConfirmedStartupCleanup?: boolean;
  abandonSignal?: AbortSignal;
  assertCurrent?: () => void;
  assertCurrentAsync?: () => Promise<void>;
  privateWorkspaceScope?: readonly (string | undefined)[];
};

export function readCodexAppServerClientHome(client: CodexAppServerClient): string | undefined {
  return getSharedCodexAppServerClientState().startMetadata.get(client)?.startOptions.env
    ?.CODEX_HOME;
}

export type CodexAppServerClientFactory = (
  options?: CodexAppServerClientOptions,
) => Promise<CodexAppServerClient>;

async function resolveCodexAppServerClientStartContext(
  options: CodexAppServerClientOptions | undefined,
  startedAt: number,
) {
  const requestedStartOptions =
    options?.startOptions ??
    resolveCodexAppServerRuntimeOptions({ pluginConfig: options?.pluginConfig }).start;
  const agentDir =
    options?.agentDir ??
    (requestedStartOptions.homeScope === "user"
      ? undefined
      : resolveDefaultAgentDir(options?.config ?? {}));
  const desktopGeneration = codexStartup.shouldTrackDesktopGeneration(
    requestedStartOptions,
    options?.pluginConfig,
  )
    ? await waitForCodexDesktopGeneration()
    : undefined;
  const preparedAuth = options?.preparedAuth;
  const preparedApiKey = preparedAuth?.kind === "api-key" ? preparedAuth.apiKey.trim() : undefined;
  if (preparedAuth && options?.authProfileId !== undefined) {
    throw new Error("Prepared Codex auth cannot also select a legacy auth profile.");
  }
  if (preparedAuth?.kind === "profile" && !preparedAuth.store.profiles[preparedAuth.profileId]) {
    throw new CodexAppServerAuthProfileUnavailableError(
      formatCodexAuthProfileUnavailableMessage(preparedAuth.profileId),
    );
  }
  if (preparedAuth?.kind === "api-key" && !preparedApiKey) {
    throw new Error("Prepared Codex API-key auth is missing its resolved key.");
  }
  if (preparedAuth && requestedStartOptions.homeScope === "user") {
    throw new Error("Prepared Codex auth requires an isolated app-server home.");
  }
  const preparedAuthRequirement =
    preparedAuth &&
    (preparedAuth.kind === "api-key" || isCodexResponsesOAuth(preparedAuth)
      ? "api-key"
      : "subscription");
  if (
    options?.authRequirement &&
    preparedAuthRequirement &&
    options.authRequirement !== preparedAuthRequirement
  ) {
    throw new Error("Prepared Codex auth does not satisfy the requested auth requirement.");
  }
  let authRequirement = options?.authRequirement ?? preparedAuthRequirement;
  const usesNativeAuth =
    !preparedAuth &&
    (options?.authProfileId === null || requestedStartOptions.homeScope === "user");
  const requestedAuthProfileId =
    preparedAuth?.kind === "profile"
      ? preparedAuth.profileId
      : (options?.authProfileId ?? undefined);
  const authProfileStore =
    preparedAuth?.kind === "profile"
      ? preparedAuth.store
      : !usesNativeAuth && preparedAuth?.kind !== "api-key"
        ? await resolveCodexAppServerAuthProfileStore({
            agentDir,
            authProfileId: requestedAuthProfileId,
            authProfileStore: options?.authProfileStore,
            config: options?.config,
          })
        : options?.authProfileStore;
  const authProfileId =
    preparedAuth?.kind === "profile"
      ? preparedAuth.profileId
      : usesNativeAuth || preparedAuth?.kind === "api-key"
        ? undefined
        : await resolveCodexAppServerAuthProfileIdForAgent({
            authProfileId: requestedAuthProfileId,
            agentDir,
            config: options?.config,
            ...(authProfileStore ? { authProfileStore } : {}),
          });
  const preparedAuthProfileSnapshot =
    !usesNativeAuth && authProfileId
      ? ((preparedAuth?.kind === "profile" ? preparedAuth.snapshot : undefined) ??
        (await resolveCodexAppServerPreparedAuthProfileSnapshot({
          authProfileId,
          authProfileStore,
          agentDir,
          config: options?.config,
        })))
      : undefined;
  if (preparedAuth?.kind === "profile" && !preparedAuthProfileSnapshot) {
    throw new CodexAppServerAuthProfileUnavailableError(
      `Prepared Codex auth profile "${preparedAuth.profileId}" is unusable. Repair or replace the selected OpenAI profile, then retry.`,
    );
  }
  const resolvedPreparedAuth: codexAuth.CodexAppServerResolvedPreparedAuth | undefined =
    preparedAuth?.kind === "api-key"
      ? { kind: "api-key", apiKey: preparedApiKey as string }
      : preparedAuthProfileSnapshot && authProfileId && authProfileStore
        ? {
            kind: "profile",
            profileId: authProfileId,
            store: authProfileStore,
            snapshot: preparedAuthProfileSnapshot,
          }
        : undefined;
  if (isCodexResponsesOAuth(resolvedPreparedAuth)) {
    if (authRequirement && authRequirement !== "api-key") {
      throw new Error("ChatGPT subscription sharing requires the public OpenAI API route.");
    }
    authRequirement = "api-key";
  }
  const agentStartOptions = resolveCodexAppServerStartOptionsForAgent({
    startOptions: requestedStartOptions,
    agentDir,
  });
  const remainingMs = resolveRemainingAcquireTimeout(options?.timeoutMs ?? 0, startedAt);
  const managedStartOptions = await resolveManagedCodexAppServerStartOptions(agentStartOptions, {
    config: options?.config,
    selectionTimeoutMs: remainingMs > 0 ? remainingMs / 2 : undefined,
  });
  const startOptions = await codexStartup.prepareClientStartOptions({
    startOptions: managedStartOptions,
    agentId: options?.agentId,
    agentDir,
    authProfileId: usesNativeAuth || preparedAuth?.kind === "api-key" ? null : authProfileId,
    ...((preparedAuth || isCodexResponsesOAuth(resolvedPreparedAuth)) && resolvedPreparedAuth
      ? { preparedAuth: resolvedPreparedAuth }
      : {}),
    authRequirement,
    config: options?.config,
    privateWorkspace: options?.privateWorkspaceScope !== undefined,
    ...(authProfileStore ? { authProfileStore } : {}),
  });
  return {
    agentDir,
    usesNativeAuth,
    authProfileId,
    authProfileStore,
    requestedStartOptions,
    preparedAuth: resolvedPreparedAuth,
    authRequirement,
    startOptions,
    ...(options?.pluginConfig !== undefined ? { pluginConfig: options.pluginConfig } : {}),
    ...(desktopGeneration ? { desktopGeneration } : {}),
  };
}

export function getSharedCodexAppServerClient(
  options?: CodexAppServerClientOptions,
): Promise<CodexAppServerClient> {
  return acquireSharedCodexAppServerClient(options);
}

export function getLeasedSharedCodexAppServerClient(
  options?: CodexAppServerClientOptions,
): Promise<CodexAppServerClient> {
  return acquireSharedCodexAppServerClient(options, true);
}

export function releaseLeasedSharedCodexAppServerClient(client: CodexAppServerClient): boolean {
  const entry = getSharedCodexAppServerClientState().entriesByClient.get(client);
  if (!entry || entry.anonymousLeases === 0) {
    return false;
  }
  entry.anonymousLeases -= 1;
  releaseSharedClientEntry(entry, "activeLeases");
  return true;
}

export async function releaseCodexProbeClient(
  client: CodexAppServerClient,
  factory: CodexAppServerClientFactory,
  callerOwned = factory === createIsolatedCodexAppServerClient,
): Promise<void> {
  if (callerOwned) {
    await client.closeAndWait();
  } else {
    releaseLeasedSharedCodexAppServerClient(client);
  }
}

export type CodexAppServerClientLease = { client?: CodexAppServerClient };

export function releaseCodexAppServerClientLease(lease: CodexAppServerClientLease): boolean {
  const client = lease.client;
  lease.client = undefined;
  return client ? releaseLeasedSharedCodexAppServerClient(client) : false;
}

export type CodexAppServerLeasedRequestOptions = {
  timeoutMs: number;
  signal?: AbortSignal;
  assertCurrent?: () => void;
  withCurrent?: (write: () => void) => Promise<void>;
};

export async function withCodexAppServerClientRequestScope<T>(params: {
  lease: CodexAppServerClientLease;
  options?: CodexAppServerClientOptions;
  signal?: AbortSignal;
  run: (
    client: CodexAppServerClient,
    requestOptions: () => CodexAppServerLeasedRequestOptions,
  ) => Promise<T>;
}): Promise<T> {
  const client = params.lease.client;
  if (!client) {
    throw new Error("Codex app-server request scope requires an active client lease");
  }
  const timeoutMs =
    params.options?.timeoutMs ??
    resolveCodexControlRequestTimeoutMs(params.options?.pluginConfig, params.options?.config);
  const deadline = performance.now() + timeoutMs;
  const signal = params.signal ?? params.options?.abandonSignal;
  const assertCurrent = params.options?.assertCurrent;
  const assertCurrentAsync = params.options?.assertCurrentAsync;
  const withCurrent = assertCurrentAsync
    ? async (write: () => void) => {
        await assertCurrentAsync();
        assertCurrent?.();
        write();
      }
    : undefined;
  const requestOptions = () => {
    if (signal?.aborted) {
      throw new CodexAppServerStartupError("aborted", "Codex app-server request aborted");
    }
    const remainingTimeoutMs = deadline - performance.now();
    if (remainingTimeoutMs <= 0) {
      throw new CodexAppServerStartupError("timed_out", "Codex app-server request timed out");
    }
    return {
      timeoutMs: remainingTimeoutMs,
      ...(signal ? { signal } : {}),
      ...(assertCurrent ? { assertCurrent } : {}),
      ...(withCurrent ? { withCurrent } : {}),
    };
  };
  requestOptions();
  return await params.run(client, requestOptions);
}

async function acquireSharedCodexAppServerClient(
  options?: CodexAppServerClientOptions,
  leased = false,
): Promise<CodexAppServerClient> {
  const timeoutMs = options?.timeoutMs ?? 0;
  const state = getSharedCodexAppServerClientState();
  const { context, lifetime, abandonSignal, startedAt, assertCurrent } =
    await prepareCodexAppServerClient(options);
  assertCurrent();
  const { usesNativeAuth, ...startContext } = context;
  const {
    agentDir,
    authProfileId,
    authProfileStore,
    preparedAuth,
    authRequirement,
    startOptions,
    desktopGeneration,
  } = startContext;
  const remainingTimeoutMs = resolveRemainingAcquireTimeout(timeoutMs, startedAt);
  const runtimeArtifactMode =
    options?.runtimeArtifactMode ?? (options?.expectedRuntimeArtifact ? "capture" : undefined);
  const keyFor = createSharedCodexAppServerClientKeyResolver({
    startOptions,
    agentDir,
    authProfileId,
    authBindingFingerprint: options?.authBindingFingerprint,
    preparedAuth,
    authRequirement,
    usesNativeAuth,
    desktopGeneration,
    runtimeArtifactMode,
    expectedRuntimeArtifact: options?.expectedRuntimeArtifact,
  });
  const privateWorkspaceScope = options?.privateWorkspaceScope;
  const assertPrivateAcquire = privateWorkspaceScope
    ? () => {
        assertCurrent();
        resolveRemainingAcquireTimeout(timeoutMs, startedAt);
        options?.assertCurrent?.();
      }
    : undefined;
  assertPrivateAcquire?.();
  const keyForContext = privateWorkspaceScope
    ? (start: CodexAppServerStartOptions) => {
        const env = Object.fromEntries(
          Object.entries(resolveCodexAppServerSpawnEnv(start)).filter(
            (entry): entry is [string, string] =>
              entry[0].toUpperCase() !== "CODEX_HOME" && entry[1] !== undefined,
          ),
        );
        const invocation = resolveCodexAppServerSpawnInvocation(start, env);
        const executablePath = path.isAbsolute(invocation.command)
          ? invocation.command
          : resolveNodeHostExecutable(invocation.command, {
              env,
              strategy: "direct",
              useCache: false,
            })?.executable;
        const { launcherFiles } = resolveCodexPrivateLauncher({
          command: invocation.resolution === "node-entrypoint" ? "node" : invocation.command,
          args: invocation.argv,
          cwd: start.cwd ?? process.cwd(),
        });
        const nativePath = resolveManagedCodexNativeCommand(start.command);
        const launchFiles = [executablePath, nativePath, ...launcherFiles].map((file) => {
          const stat = file ? fs.statSync(file, { throwIfNoEntry: false }) : undefined;
          return [file, stat?.dev, stat?.ino, stat?.mtimeMs, stat?.size];
        });
        return JSON.stringify([
          "bounded-turn",
          privateWorkspaceScope,
          launchFiles,
          agentDir,
          keyFor({ ...start, cwd: undefined, env, codexHome: undefined }),
        ]);
      }
    : keyFor;
  const key = keyForContext(startOptions);
  const entry = getOrCreateSharedClientEntry(state, key);
  if (assertPrivateAcquire) {
    (entry.privateAcquireGuards ??= new Set()).add(assertPrivateAcquire);
  }
  entry.closeWhenIdle = false;
  const releasePendingAcquire = retainSharedClientEntry(entry, "pendingAcquires");
  const startedCallback = options?.onStartedClient;
  if (startedCallback) {
    entry.onStartedClientCallbacks.add(startedCallback);
    if (entry.client) {
      startedCallback(entry.client);
    }
  }
  const startup =
    entry.startup ??
    (entry.startup = createSharedCodexAppServerClientStartup({
      ...startContext,
      lifetime,
      entry,
      onManagedFallback: rekeySharedClientEntry.bind(undefined, entry, keyForContext),
      authProfileId: usesNativeAuth || preparedAuth?.kind === "api-key" ? null : authProfileId,
      runtimeArtifactMode,
      expectedRuntimeArtifact: options?.expectedRuntimeArtifact,
      timeoutMs: resolveCodexStartupTimeoutMs({
        config: options?.config,
        requestTimeoutMs: resolveCodexControlRequestTimeoutMs(
          options?.pluginConfig,
          options?.config,
        ),
      }),
      config: options?.config,
      privateWorkspace: privateWorkspaceScope !== undefined,
    }));
  try {
    await withCodexAppServerAcquireDeadline(
      remainingTimeoutMs,
      startup.initialized,
      abandonSignal,
      CODEX_APP_SERVER_INITIALIZE_TIMEOUT_MESSAGE,
      () => buildCodexAppServerInitializeTimeoutError(entry.client),
    );
    const client = await withCodexAppServerAcquireDeadline(
      resolveRemainingAcquireTimeout(timeoutMs, startedAt),
      startup.ready,
      abandonSignal,
      "codex app-server authentication timed out",
    );
    assertPrivateAcquire?.();
    ensureCodexAppServerClientRuntime(client, {
      agentDir,
      authProfileId: usesNativeAuth ? undefined : authProfileId,
      ...(authProfileStore ? { authProfileStore } : {}),
      authMode:
        preparedAuth?.kind === "api-key" || isCodexResponsesOAuth(preparedAuth)
          ? "prepared-api-key"
          : "profile",
      config: options?.config,
    });
    if (leased) {
      entry.anonymousLeases += 1;
      entry.activeLeases += 1;
    }
    return client;
  } catch (error) {
    if (isSharedCodexFallbackJoinError(error)) {
      return acquireSharedCodexAppServerClient(
        { ...options, timeoutMs: resolveRemainingAcquireTimeout(timeoutMs, startedAt) },
        leased,
      );
    }
    throw error;
  } finally {
    if (assertPrivateAcquire) {
      entry.privateAcquireGuards?.delete(assertPrivateAcquire);
    }
    if (startedCallback) {
      entry.onStartedClientCallbacks.delete(startedCallback);
    }
    releasePendingAcquire();
  }
}

function createSharedCodexAppServerClientStartup(
  params: CodexAppServerClientStartupOptions & {
    entry: SharedCodexAppServerClientEntry;
    privateWorkspace: boolean;
  },
): SharedCodexAppServerClientStartup {
  const initialized = createDeferred<void>();
  const start = params.privateWorkspace
    ? startPrivateWorkspaceCodexAppServerClient
    : startInitializedCodexAppServerClient;
  const assertPrivateStartup = () => {
    for (const assertAcquire of params.entry.privateAcquireGuards ?? []) {
      try {
        assertAcquire();
        return;
      } catch {
        continue;
      }
    }
    throw new CodexAppServerStartupError("aborted", "codex app-server initialize aborted");
  };
  const ready = ownCodexStartup(
    params.lifetime,
    start({
      ...params,
      assertCurrent: params.privateWorkspace ? assertPrivateStartup : params.assertCurrent,
      onStartedClient: (startedClient) => {
        const state = getSharedCodexAppServerClientState();
        if (params.entry.client) {
          state.entriesByClient.delete(params.entry.client);
        }
        params.entry.client = startedClient;
        state.entriesByClient.set(startedClient, params.entry);
        state.liveClients.add(startedClient);
        startedClient.addTransportExitHandler((exitedClient) => {
          state.liveClients.delete(exitedClient);
        });
        for (const callback of params.entry.onStartedClientCallbacks) {
          callback(startedClient);
        }
      },
      onInitializedClient: () => initialized.resolve(),
    }).then(
      (client) => {
        const state = getSharedCodexAppServerClientState();
        params.entry.client = client;
        params.entry.ready = true;
        params.entry.hasOwnedThreads = () => hasCodexAppServerThreadOwnership(client);
        client.addCloseHandler((closedClient) => {
          clearTimeout(params.entry.idleTimer);
          params.entry.idleTimer = undefined;
          const entry = getCurrentSharedClientEntry(closedClient);
          if (entry) {
            state.clients.delete(entry.key);
          }
        });
        refreshSharedClientIdleRetirement(client);
        return client;
      },
      (error: unknown) => {
        const state = getSharedCodexAppServerClientState();
        if (state.clients.get(params.entry.key) === params.entry) {
          state.clients.delete(params.entry.key);
        }
        initialized.reject(error);
        throw error;
      },
    ),
  );
  void initialized.promise.catch(() => undefined);
  void ready.catch(() => undefined);
  return { initialized: initialized.promise, ready };
}

async function startPrivateWorkspaceCodexAppServerClient(
  params: CodexAppServerClientStartupOptions,
) {
  params.assertCurrent?.();
  const workspace = await tempWorkspace({
    rootDir: resolvePreferredOpenClawTmpDir(),
    prefix: "codex-bounded-server-",
  });
  try {
    const codexHome = path.join(workspace.dir, "codex-home");
    await fs.promises.mkdir(codexHome);
    const client = await startInitializedCodexAppServerClient({
      ...params,
      requestedStartOptions: {
        ...params.requestedStartOptions,
        env: { ...params.requestedStartOptions.env, CODEX_HOME: codexHome },
      },
      startOptions: {
        ...params.startOptions,
        cwd: workspace.dir,
        codexHome,
        env: { ...params.startOptions.env, CODEX_HOME: codexHome },
      },
    });
    client.addTransportExitHandler(() => {
      void ownCodexStartup(params.lifetime, workspace.cleanup()).catch(() => undefined);
    });
    return client;
  } catch (error) {
    await workspace.cleanup();
    throw error;
  }
}

export async function createIsolatedCodexAppServerClient(
  options?: CodexAppServerClientOptions,
): Promise<CodexAppServerClient> {
  await options?.assertCurrentAsync?.();
  options?.assertCurrent?.();
  const { context, lifetime, abandonSignal, startedAt, assertCurrent } =
    await prepareCodexAppServerClient(options);
  assertCurrent();
  const timeoutMs = options?.timeoutMs ?? 0;
  const { usesNativeAuth, ...startContext } = context;
  return await ownCodexStartup(
    lifetime,
    startInitializedCodexAppServerClient({
      ...startContext,
      lifetime,
      authProfileId:
        usesNativeAuth || context.preparedAuth?.kind === "api-key" ? null : context.authProfileId,
      runtimeArtifactMode:
        options?.runtimeArtifactMode ?? (options?.expectedRuntimeArtifact ? "capture" : undefined),
      expectedRuntimeArtifact: options?.expectedRuntimeArtifact,
      config: options?.config,
      timeoutMs: resolveRemainingAcquireTimeout(timeoutMs, startedAt),
      abandonSignal,
      assertCurrent: options?.assertCurrent,
      assertCurrentAsync: options?.assertCurrentAsync,
      requireConfirmedStartupCleanup: options?.requireConfirmedStartupCleanup,
      onStartedClient: (client) => {
        trackIsolatedCodexAppServerClient(client);
        options?.onStartedClient?.(client);
      },
    }),
  );
}

function startInitializedCodexAppServerClient(params: CodexAppServerClientStartupOptions) {
  return withCodexWebSocketOpenRetry({
    timeoutMs: params.timeoutMs ?? 0,
    signal: params.abandonSignal ?? params.lifetime.controller.signal,
    start: (timeoutMs) => startInitializedCodexAppServerClientOnce({ ...params, timeoutMs }),
  });
}

async function startInitializedCodexAppServerClientOnce(
  params: CodexAppServerClientStartupOptions,
): Promise<CodexAppServerClient> {
  const acquireStartedAt = performance.now();
  const closeFailedClient = async (client: CodexAppServerClient) => {
    if (params.requireConfirmedStartupCleanup) {
      await client.closeForCatalogRecovery();
    } else {
      await client.closeAndWait();
    }
  };
  const timeoutMs = params.timeoutMs ?? 0;
  const abandonSignal = params.abandonSignal ?? params.lifetime.controller.signal;
  const waitForStartup = <T>(
    operation: () => Promise<T>,
    timeoutErrorFactory?: () => CodexAppServerStartupError,
    candidateLimitMs?: number,
  ) => {
    if (abandonSignal.aborted) {
      throw new CodexAppServerStartupError("aborted", "codex app-server initialize aborted");
    }
    const remainingMs = resolveRemainingAcquireTimeout(timeoutMs, acquireStartedAt);
    return withCodexAppServerAcquireDeadline(
      candidateLimitMs === undefined
        ? remainingMs
        : remainingMs > 0
          ? Math.min(remainingMs / 2, candidateLimitMs)
          : candidateLimitMs,
      ownCodexStartup(params.lifetime, operation()),
      abandonSignal,
      CODEX_APP_SERVER_INITIALIZE_TIMEOUT_MESSAGE,
      timeoutErrorFactory,
    );
  };
  const startOptionsCandidates = resolveManagedFallbackStartOptions(params.startOptions);
  const yieldInstalledCodex = (index: number, command: string, error: unknown) => {
    if (
      params.startOptions.commandSource !== "resolved-managed" ||
      index + 1 >= startOptionsCandidates.length ||
      readInstalledCodexAppServerStatus(command) === undefined ||
      abandonSignal.aborted
    ) {
      return false;
    }
    try {
      params.assertCurrent?.();
    } catch {
      return false;
    }
    const ownsFallback = params.onManagedFallback?.(startOptionsCandidates[index + 1]!) ?? true;
    rejectInstalledCodexAppServer(
      command,
      error,
      error instanceof CodexAppServerStartupError && error.reason === "timed_out"
        ? "timed-out"
        : "unknown",
    );
    if (!ownsFallback) {
      throw new SharedCodexFallbackJoinError();
    }
    return true;
  };
  for (const [index, startOptions] of startOptionsCandidates.entries()) {
    params.assertCurrent?.();
    const desktopCommand = isManagedCodexDesktopCommand(startOptions.command);
    const desktopGeneration =
      params.desktopGeneration ??
      (desktopCommand ? await waitForStartup(waitForCodexDesktopGeneration) : undefined);
    const assertStartupCurrent = () => {
      params.assertCurrent?.();
      if (abandonSignal.aborted) {
        throw new CodexAppServerStartupError("aborted", "codex app-server initialize aborted");
      }
      resolveRemainingAcquireTimeout(timeoutMs, acquireStartedAt);
    };
    const ownsIsolatedCodexHome =
      params.requestedStartOptions.homeScope !== "user" &&
      !params.requestedStartOptions.env?.CODEX_HOME?.trim();
    try {
      await waitForStartup(() =>
        reconcileCodexComputerUseStartArtifacts({
          config: params.config,
          startOptions,
          agentDir: params.agentDir,
          pluginConfig: params.pluginConfig,
          ...(desktopGeneration ? { desktopGeneration } : {}),
          assertCurrent: assertStartupCurrent,
          ownsIsolatedCodexHome,
        }),
      );
    } catch (error) {
      if (isCodexComputerUseCandidateArtifactsUnavailableError(error)) {
        if (index + 1 < startOptionsCandidates.length) {
          continue;
        }
        throw new AgentHarnessPreflightError(
          "Codex Computer Use artifacts are unavailable from the installed desktop apps.",
          { cause: error, scope: "harness" },
        );
      }
      throw error;
    }
    const runtimeArtifactModule = params.runtimeArtifactMode
      ? await waitForStartup(codexStartup.loadRuntimeArtifact)
      : undefined;
    const runtimeArtifactBeforeStart = runtimeArtifactModule
      ? await waitForStartup(() =>
          runtimeArtifactModule.captureCodexAppServerRuntimeArtifactBeforeStart({
            startOptions,
            spawnIdentity: resolveCodexAppServerSpawnIdentity(startOptions),
            signal: abandonSignal,
          }),
        )
      : undefined;
    if (
      runtimeArtifactModule &&
      runtimeArtifactBeforeStart &&
      params.expectedRuntimeArtifact &&
      !runtimeArtifactModule.validateCodexAppServerRuntimeArtifactCapture(
        params.expectedRuntimeArtifact,
        runtimeArtifactBeforeStart,
      )
    ) {
      if (index + 1 < startOptionsCandidates.length) {
        continue;
      }
      throw new Error("Codex app-server runtime artifact does not match verified inference");
    }
    assertStartupCurrent();
    let starting: Promise<CodexAppServerClient> | undefined;
    let startupSuperseded = false;
    let client: CodexAppServerClient;
    try {
      client = await waitForStartup(() => {
        const launchReason =
          startOptions.launchReason ??
          (params.onManagedFallback ? "shared-client" : "isolated-client");
        starting = CodexAppServerClient.start(
          {
            ...startOptions,
            ...(params.config ? { timeoutConfig: { timeouts: params.config.timeouts } } : {}),
            launchReason: index === 0 ? launchReason : `${launchReason}/managed-fallback`,
          },
          async () => {
            try {
              await params.assertCurrentAsync?.();
              assertStartupCurrent();
            } catch (error) {
              startupSuperseded = true;
              throw error;
            }
          },
        );
        return starting;
      });
    } catch (initialError) {
      let error = initialError;
      if (starting) {
        await ownCodexStartup(
          params.lifetime,
          starting.then(closeFailedClient, (startupError: unknown) => {
            error = startupError;
          }),
        );
      }
      if (!startupSuperseded && yieldInstalledCodex(index, startOptions.command, error)) {
        continue;
      }
      throw error;
    }
    client.addCloseHandler((closedClient) => {
      void ownCodexStartup(params.lifetime, closedClient.waitForCloseWork());
    });
    let ready = false;
    try {
      const nativeCommandAtStart =
        startOptions.commandSource === "resolved-managed"
          ? resolveManagedCodexNativeCommand(startOptions.command)
          : undefined;
      getSharedCodexAppServerClientState().startMetadata.set(client, {
        requestedStartOptions: params.requestedStartOptions,
        startOptions,
        agentDir: params.agentDir,
        ...(nativeCommandAtStart ? { nativeCommand: nativeCommandAtStart } : {}),
        ...(desktopGeneration ? { desktopGeneration } : {}),
      });
      assertStartupCurrent();
      params.onStartedClient?.(client);
      try {
        await waitForStartup(
          () => client.initialize(),
          () => buildCodexAppServerInitializeTimeoutError(client),
          startOptions.commandSource === "resolved-managed" &&
            index + 1 < startOptionsCandidates.length &&
            readInstalledCodexAppServerStatus(startOptions.command) !== undefined
            ? resolveTimeoutMs(
                "plugin.codex.installed.start",
                INSTALLED_CODEX_START_TIMEOUT_MS,
                params.config,
              )
            : undefined,
        );
        if (startOptions.commandSource === "resolved-managed") {
          assertInstalledCodexAppServerVersion(startOptions.command, client.getServerVersion());
        }
      } catch (error) {
        if (
          yieldInstalledCodex(index, startOptions.command, error) ||
          (startOptions.commandSource === "resolved-managed" &&
            index < startOptionsCandidates.length - 1 &&
            isUnsupportedCodexAppServerVersionError(error))
        ) {
          continue;
        }
        throw error;
      }
      assertStartupCurrent();
      params.onInitializedClient?.();
      await waitForStartup(() =>
        observeCodexCatalogClient(client, {
          startOptions: params.requestedStartOptions,
          agentDir: params.agentDir,
        }),
      );

      let runtimeArtifact: AgentHarnessRuntimeArtifactBinding | undefined;
      if (runtimeArtifactModule && runtimeArtifactBeforeStart) {
        runtimeArtifact = await waitForStartup(() =>
          runtimeArtifactModule.finalizeCodexAppServerRuntimeArtifact({
            before: runtimeArtifactBeforeStart,
            startOptions,
            spawnIdentity: resolveCodexAppServerSpawnIdentity(startOptions),
            runtimeIdentity: client.getRuntimeIdentity(),
            signal: abandonSignal,
          }),
        );
        if (
          params.expectedRuntimeArtifact &&
          (runtimeArtifact.id !== params.expectedRuntimeArtifact.id ||
            runtimeArtifact.fingerprint !== params.expectedRuntimeArtifact.fingerprint)
        ) {
          throw new Error("Codex app-server runtime artifact does not match verified inference");
        }
      }
      ensureCodexAppServerClientRuntime(
        client,
        {
          agentDir: params.agentDir,
          authProfileId: params.authProfileId ?? undefined,
          authMode:
            params.preparedAuth?.kind === "api-key" || isCodexResponsesOAuth(params.preparedAuth)
              ? "prepared-api-key"
              : "profile",
          ...(params.authProfileStore ? { authProfileStore: params.authProfileStore } : {}),
          config: params.config,
          onAuthRefreshFailure: () => retireSharedCodexAppServerClientIfCurrent(client),
        },
        () => refreshSharedClientIdleRetirement(client),
      );

      assertStartupCurrent();
      const authHandoff = await waitForStartup(() =>
        applyCodexAppServerAuthProfile({
          client,
          agentDir: params.agentDir,
          authProfileId: params.authProfileId,
          preparedAuth: params.preparedAuth,
          authRequirement: params.authRequirement,
          startOptions,
          config: params.config,
          assertCurrent: assertStartupCurrent,
          assertCurrentAsync: params.assertCurrentAsync,
          ...(params.authProfileStore ? { authProfileStore: params.authProfileStore } : {}),
        }),
      );
      const ownsInference =
        startOptions.transport === "stdio" &&
        nativeCommandAtStart &&
        !isCodexAppServerProxyLaunch(startOptions.args);
      if (
        isCodexResponsesOAuth(params.preparedAuth) &&
        (!ownsInference || desktopGeneration || desktopCommand)
      ) {
        throw new Error("ChatGPT subscription sharing requires a managed local Codex process.");
      }
      if (ownsInference) {
        const prepared = params.preparedAuth;
        ownCodexInferenceClient(
          client,
          startOptions,
          isCodexResponsesOAuth(prepared) && prepared?.kind === "profile"
            ? await waitForStartup(() =>
                createCodexResponsesOAuth({
                  profileId: prepared.profileId,
                  store: prepared.store,
                  fingerprint: prepared.snapshot.secretFreeCacheKey,
                  agentDir: params.agentDir,
                  config: params.config,
                }),
              )
            : undefined,
        );
      }
      recordCodexAppServerAuthHandoff(client, authHandoff);
      if (runtimeArtifactModule && runtimeArtifact) {
        runtimeArtifactModule.bindCodexAppServerRuntimeArtifact(client, runtimeArtifact);
      }
      assertStartupCurrent();
      ready = true;
      return client;
    } finally {
      if (!ready) {
        await ownCodexStartup(params.lifetime, closeFailedClient(client));
      }
    }
  }
  throw new Error("Managed Codex app-server fallback candidates were exhausted.");
}

function detachCurrentSharedClient(
  client: CodexAppServerClient | undefined,
): client is CodexAppServerClient {
  const entry = client && getCurrentSharedClientEntry(client);
  return Boolean(entry && getSharedCodexAppServerClientState().clients.delete(entry.key));
}

export function captureSharedCodexAppServerCatalogLifetime(
  client: CodexAppServerClient,
): () => boolean {
  const isCurrent = captureSharedClientRegistration(client);
  const revision = client.getModelCatalogRevision();
  return () => isCurrent() && client.getModelCatalogRevision() === revision;
}

export function captureSharedClientRegistration(client: CodexAppServerClient): () => boolean {
  const state = getSharedCodexAppServerClientState();
  const entry = getCurrentSharedClientEntry(client);
  return () =>
    entry !== undefined &&
    state.clients.get(entry.key) === entry &&
    entry.client === client &&
    !entry.closeWhenIdle &&
    !client.getCloseError();
}

export function retainSharedCodexAppServerClientIfCurrent(
  client: CodexAppServerClient | undefined,
): (() => void) | undefined {
  const entry = getCurrentSharedClientEntry(client);
  return entry ? retainSharedClientEntry(entry) : undefined;
}

export function captureCodexAppServerClientLifetime(
  client: CodexAppServerClient,
  requiredOwnership: "connection" | "thread-configuration" | "native-process",
): () => void {
  const state = getSharedCodexAppServerClientState();
  const start = state.startMetadata.get(client)?.startOptions;
  if (
    requiredOwnership === "native-process" &&
    (start?.transport !== "stdio" || isCodexAppServerProxyLaunch(start.args))
  ) {
    throw new AgentHarnessPreflightError(
      "Codex manual thread adoption requires an OpenClaw-managed local stdio process, not an external socket or app-server proxy. No turn was sent; reconnect through managed local stdio before continuing.",
    );
  }
  const isolated = state.isolatedClients.has(client);
  const isCurrent = isolated
    ? () => state.isolatedClients.has(client) && !client.getCloseError()
    : captureSharedClientRegistration(client);
  const assertCurrent = () => {
    if (!isCurrent()) {
      throw new CodexAdoptedThreadActiveError(
        "Codex app-server connection changed during thread preparation; reconnect before continuing",
      );
    }
  };
  assertCurrent();
  return assertCurrent;
}

export async function clearSharedCodexAppServerClientIfCurrentAndWait(
  client: CodexAppServerClient | undefined,
  options?: Parameters<CodexAppServerClient["closeAndWait"]>[0],
): Promise<boolean> {
  if (!detachCurrentSharedClient(client)) {
    return false;
  }
  await client.closeAndWait(options);
  return true;
}

export async function clearSharedCodexAppServerClientAndWait(
  options?: Parameters<CodexAppServerClient["closeAndWait"]>[0],
): Promise<void> {
  const state = getSharedCodexAppServerClientState();
  const lifetime = state.startup;
  lifetime.controller.abort();
  state.clients.clear();
  const closing = Promise.all(
    [...state.liveClients].map((client) => ownCodexStartup(lifetime, client.closeAndWait(options))),
  );
  void closing.catch(() => undefined);
  try {
    while (lifetime.pending.size > 0) {
      await Promise.allSettled(lifetime.pending);
    }
    await closing;
    await nativeHookRelayUnregisterQueue.flush();
  } finally {
    if (state.startup === lifetime) {
      state.startup = createCodexAppServerStartupLifetime();
    }
  }
}

resolveGlobalSingleton(
  codexBuildSymbol("openclaw.codexAppServerClientDisposer"),
  () => clearSharedCodexAppServerClientAndWait,
  (dispose) => dispose(),
);
