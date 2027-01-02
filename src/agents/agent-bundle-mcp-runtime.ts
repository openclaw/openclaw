import type { Tool } from "@modelcontextprotocol/client";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { stableStringify } from "@openclaw/normalization-core/stable-stringify";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { getActiveDiagnosticTraceContext } from "../infra/diagnostic-trace-context.js";
import {
  type McpToolTraceOptions,
  runWithRestoredMcpTrace,
  withMcpToolResultTrace,
} from "../infra/diagnostic-trace-propagation.js";
import {
  captureGuardedFetchRequestAuthority,
  withGuardedFetchRequestAuthority,
} from "../infra/net/fetch-request-authority.js";
import { logWarn } from "../logger.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { monotonicDeadlineAfter, monotonicNow } from "../shared/monotonic-time.js";
import type { McpToolCatalog } from "./agent-bundle-mcp-catalog.types.js";
import {
  getSessionMcpRequestSignal,
  getSessionMcpToolCallAuthority,
  isSessionMcpReadOnlyProbeUnavailableError,
  runInSessionMcpReadOnlyProbeContext,
  runWithSessionMcpRequestSignal,
  withSessionMcpCallerAuthority,
} from "./agent-bundle-mcp-request-context.js";
import type { loadSessionMcpConfig } from "./agent-bundle-mcp-runtime-config.js";
import { loadBundleMcpRuntimeModules } from "./agent-bundle-mcp-runtime-modules.js";
import { createSessionMcpRuntimeParts } from "./agent-bundle-mcp-runtime-parts.js";
import {
  projectServerCatalogFailure,
  projectBundleMcpCatalogRetry,
  type BundleMcpSession,
  type CreateSessionMcpRuntime,
  type McpServerBackoffState,
  type ServerMcpRuntime,
} from "./agent-bundle-mcp-runtime-shared.js";
import { createMcpSessionDisposals } from "./agent-bundle-mcp-session-disposals.js";
import type {
  McpFollowedTask,
  McpRequestOptions,
  SessionMcpRuntime,
} from "./agent-bundle-mcp-types.js";
import { scheduledScribe } from "./knowledge-scribe-scope.js";
import {
  getCatalogListTimeoutMs,
  listAllMcpTools,
  listenForMcpCatalogChanges,
  listMcpServerItems,
} from "./mcp-catalog-listing.js";
import { MCP_ELICITATION_TIMEOUT_MS } from "./mcp-client-elicitation.js";
import { applyMcpConnectionOverride } from "./mcp-connection-resolver.js";
import {
  buildMcpClientCapabilities,
  buildMcpClientProtocol,
  summarizeServerCapabilities,
} from "./mcp-metadata.js";
import { createMcpRequestLifecycle } from "./mcp-request-lifecycle.js";
import {
  mcpGetPromptResultSchema,
  mcpListResourceTemplatesResultSchema,
  mcpListToolsResultSchema,
  McpSdkCompatibilityError,
  toLegacyMcpCallToolResult,
  toLegacyMcpGetPromptResult,
  toLegacyMcpListResourceTemplatesResult,
  toLegacyMcpListToolsResult,
} from "./mcp-sdk-compatibility.js";
import { createMcpStartupBackoff, McpStartupBackoffError } from "./mcp-startup-backoff.js";
import { resolveStdioMcpServerLaunchConfig } from "./mcp-stdio.js";
import { recordModelFallbackStop } from "./model-fallback-stop.js";
import {
  acquireNativeMcpServer,
  nativeMcpRuntimeBindings,
  type NativeMcpClientContext,
} from "./native-mcp-runtime.js";
import { recordAgentCleanupFailure } from "./run-cleanup-timeout.js";

const BUNDLE_MCP_FAILURE_THRESHOLD = 3;
const BUNDLE_MCP_FAILURE_COOLDOWN_MS = 60_000;
const BUNDLE_MCP_CATALOG_FAILURE_RETRY_MS = 5_000;

type ActiveSessionValidation = {
  session: BundleMcpSession;
  promise: Promise<void>;
  failureRecorded: boolean;
  authorityAborted: boolean;
  callers: Set<{ assert?: () => void }>;
};

export function createSessionMcpRuntime(
  params: Parameters<CreateSessionMcpRuntime>[0],
  previous = new Map<string, ServerMcpRuntime>(),
): SessionMcpRuntime {
  return createSessionMcpRuntimeParts(params, createServerMcpRuntime, previous);
}

function createServerMcpRuntime(
  params: Parameters<CreateSessionMcpRuntime>[0] & {
    serverName: string;
    serverConfig: ReturnType<typeof loadSessionMcpConfig>;
  },
  nativeContext?: NativeMcpClientContext,
): ServerMcpRuntime {
  const { loaded, fingerprint: computedFingerprint } = params.serverConfig;
  const serverName = params.serverName;
  const configFingerprint = params.configFingerprint ?? computedFingerprint;
  let startupRetryAfterMs: number | undefined;
  const mcpAppsEnabled = params.cfg?.mcp?.apps?.enabled === true;
  const createdAt = Date.now();
  let lastUsedAt = createdAt;
  let activeLeases = 0;
  let retiredCatalog: McpToolCatalog | undefined;
  const lifecycleAbortController = new AbortController();
  const startup = createMcpStartupBackoff({
    identity: [
      params.workspaceDir,
      params.agentDir,
      params.requesterScope,
      serverName,
      configFingerprint,
    ],
    signal: lifecycleAbortController.signal,
    recoveryRetryMs: BUNDLE_MCP_CATALOG_FAILURE_RETRY_MS,
    runScoped: nativeContext !== undefined,
  });
  let catalog: McpToolCatalog | null = null;
  const listedCatalogs = nativeContext ? undefined : params.serverCatalogs;
  const startsOnFirstUse =
    !params.connectionOverrides?.has(serverName) &&
    resolveStdioMcpServerLaunchConfig(loaded.mcpServers[serverName]).ok;
  const safeServerName = params.safeServerNamesByServer?.get(serverName) ?? serverName;
  const projectFailure = projectServerCatalogFailure.bind(undefined, serverName, safeServerName);
  const catalogIdentity = stableStringify([
    params.agentDir,
    params.requesterScope,
    configFingerprint,
    loaded.pluginIdsByServer?.[serverName],
  ]);
  let lastListedCatalog = listedCatalogs?.get(catalogIdentity);
  let awaitSessionRecovery = Boolean(lastListedCatalog);
  let catalogRetryAfterMs: number | undefined;
  let calledBySession = false;
  let waitingSessionCalls = 0;
  const hasSessionDemand = () => calledBySession || waitingSessionCalls > 0;
  const followsShared = () =>
    !hasSessionDemand() && !currentSession && startsOnFirstUse && !catalog?.diagnostics?.length;
  let catalogInFlight: Promise<McpToolCatalog> | undefined;
  let processStart: Promise<McpToolCatalog> | undefined;
  const invalidateCatalog = () => {
    catalog = null;
    catalogRetryAfterMs = undefined;
  };
  const scheduleCatalogServerRetry = (message: string) => {
    invalidateCatalog();
    catalog = projectBundleMcpCatalogRetry(lastListedCatalog, serverName, message) ?? null;
    catalogRetryAfterMs = catalog ? monotonicNow() : undefined;
  };
  let currentSession: BundleMcpSession | undefined;
  let suspectSession: BundleMcpSession | undefined;
  let validationInFlight: ActiveSessionValidation | undefined;
  const nativeContextKey = nativeContext
    ? stableStringify({ capabilities: nativeContext.capabilities, roots: nativeContext.roots })
    : undefined;
  let nativeViewCount = 0;
  const nativeChildren = new Set<ServerMcpRuntime>();
  let disposal: Promise<void> | undefined;
  const disposals = createMcpSessionDisposals();

  let serverBackoff: McpServerBackoffState | undefined;
  const failIfDisposed = () => {
    if (retiredCatalog) {
      throw new Error(
        `bundle-mcp runtime disposed for session ${params.sessionId}. Retry MCP discovery on the next turn.`,
      );
    }
  };
  const requireConnectedSession = (): BundleMcpSession => {
    const session = currentSession;
    if (!session || !session.connected || !session.toolMetadata) {
      throw new Error(
        session?.disconnectReason
          ? `bundle-mcp server "${serverName}" is disconnected: ${session.disconnectReason}`
          : `bundle-mcp server "${serverName}" is not connected`,
      );
    }
    return session;
  };

  const retireSessionIfCurrent = async (session: BundleMcpSession): Promise<void> => {
    if (suspectSession === session) {
      suspectSession = undefined;
    }
    if (currentSession !== session) {
      return;
    }
    session.retiring = true;
    currentSession = undefined;
    session.nativeBridge?.emit({ kind: "closed" });
    await disposals.dispose(session);
  };
  const retireUnclaimedStdioSession = () => {
    if (
      startsOnFirstUse &&
      listedCatalogs &&
      !hasSessionDemand() &&
      !catalogInFlight &&
      currentSession
    ) {
      void retireSessionIfCurrent(currentSession).catch(() => undefined);
    }
  };
  const requests = createMcpRequestLifecycle(MCP_ELICITATION_TIMEOUT_MS);
  const recordServerFailure = (session: BundleMcpSession): number => {
    const failures = (serverBackoff?.session === session ? serverBackoff.failures : 0) + 1;
    serverBackoff = {
      session,
      failures,
      ...(failures >= BUNDLE_MCP_FAILURE_THRESHOLD
        ? { retryAfterMs: monotonicNow() + BUNDLE_MCP_FAILURE_COOLDOWN_MS }
        : {}),
    };
    return failures;
  };
  const runGuardedServerRequest = async <T>(
    session: BundleMcpSession,
    request: () => Promise<T>,
    options?: McpRequestOptions,
    toolDefinition?: Pick<Tool, "name" | "inputSchema">,
  ): Promise<T> => {
    const requestSignal = getSessionMcpRequestSignal();
    const tracksFailureBackoff = options?.failureBackoff !== "ignore";
    const nowMs = monotonicNow();
    const backoff = serverBackoff;
    if (
      tracksFailureBackoff &&
      backoff?.session === session &&
      backoff.retryAfterMs &&
      nowMs < backoff.retryAfterMs
    ) {
      throw new Error(
        `bundle-mcp server "${serverName}" is paused after repeated tool failures; retry after ${new Date(Date.now() - nowMs + backoff.retryAfterMs).toISOString()}`,
      );
    }
    if (backoff && backoff.session !== session) {
      serverBackoff = undefined;
    }
    const clearServerFailures = () => {
      if (tracksFailureBackoff && serverBackoff?.session === session) {
        serverBackoff = undefined;
      }
    };
    try {
      const result = await request();
      clearServerFailures();
      if (suspectSession === session) {
        suspectSession = undefined;
      }
      return result;
    } catch (error) {
      if (error instanceof McpStartupBackoffError) {
        throw error;
      }
      const {
        lifecycle: { isMcpHttpSessionExpired, shouldValidateMcpHttpSessionAfterError },
        errors: {
          isMcpToolParameterHeaderMismatch,
          McpSessionInputRefusalError,
          redactMcpDiagnosticError,
        },
      } = await loadBundleMcpRuntimeModules();
      if (
        error instanceof McpSessionInputRefusalError ||
        error instanceof McpSdkCompatibilityError
      ) {
        clearServerFailures();
        throw error;
      }
      if (currentSession !== session || session.retiring) {
        throw error;
      }
      if (
        toolDefinition &&
        !nativeContext &&
        session.client.getProtocolEra() === "modern" &&
        isMcpToolParameterHeaderMismatch(error)
      ) {
        session.toolMetadata?.rejectInputSchema(toolDefinition);
        invalidateCatalog();
        awaitSessionRecovery = true;
        clearServerFailures();
        throw error;
      }
      const sessionExpired = isMcpHttpSessionExpired(session, error);
      let recycleReason: "expired HTTP session" | "repeated request timeouts" | undefined;
      if (sessionExpired && !requestSignal?.aborted) {
        recycleReason = "expired HTTP session";
      } else if (tracksFailureBackoff && !requestSignal?.aborted) {
        const failures = recordServerFailure(session);
        if (requests.didTimeout(error) && failures >= BUNDLE_MCP_FAILURE_THRESHOLD) {
          recycleReason = "repeated request timeouts";
        }
      }
      if (recycleReason) {
        awaitSessionRecovery ||= sessionExpired;
        serverBackoff = undefined;
        scheduleCatalogServerRetry(recycleReason);
        logWarn(`bundle-mcp: recycling server "${serverName}" after ${recycleReason}`);
        void retireSessionIfCurrent(session).catch((retireError: unknown) => {
          logWarn(
            `bundle-mcp: failed to retire server "${serverName}" after ${recycleReason}: ${redactMcpDiagnosticError(retireError)}`,
          );
        });
      }
      if (
        !recycleReason &&
        !requestSignal?.aborted &&
        !requests.didTimeout(error) &&
        shouldValidateMcpHttpSessionAfterError(session, error)
      ) {
        suspectSession = session;
      }
      throw error;
    }
  };
  const runGuardedMcpRequest = <T>(
    session: BundleMcpSession,
    request: (signal: AbortSignal, holdForHumanInput: () => () => void) => Promise<T>,
    options?: McpRequestOptions,
    toolDefinition?: Pick<Tool, "name" | "inputSchema">,
  ) =>
    runGuardedServerRequest(
      session,
      () => requests.run(session, withSessionMcpCallerAuthority(request)),
      options,
      toolDefinition,
    );
  const runInteractiveMcpRequest = <T>(
    session: BundleMcpSession,
    request: (options: { signal: AbortSignal; timeout: number }) => Promise<T>,
    options?: McpRequestOptions,
    toolDefinition?: Pick<Tool, "name" | "inputSchema">,
  ) =>
    runGuardedMcpRequest(
      session,
      (signal, holdForHumanInput) => {
        const timeout =
          session.requestTimeoutMs +
          (mcpAppsEnabled && session.withElicitation ? MCP_ELICITATION_TIMEOUT_MS : 0);
        const invoke = () => request({ signal, timeout });
        return session.withElicitation
          ? session.withElicitation(signal, invoke, holdForHumanInput)
          : invoke();
      },
      options,
      toolDefinition,
    );
  const collectServerItems = (session: BundleMcpSession, kind: "prompts" | "resources") =>
    listMcpServerItems(kind, {
      client: session.client,
      timeoutMs: session.requestTimeoutMs,
      signal: lifecycleAbortController.signal,
      callerSignal: getSessionMcpRequestSignal(),
      runRequest: (request, signal) =>
        requests.run(session, withSessionMcpCallerAuthority(request), signal),
    });

  const runCatalogRequest = async <T>(request: () => Promise<T>): Promise<T> => {
    const backoff = startup.getCatalogBackoff();
    if (backoff) {
      throw backoff;
    }
    try {
      return await request();
    } catch (error) {
      throw (await startup.recordCatalogFailure(error)) ?? error;
    }
  };

  const loadCatalog = async (
    discoveryContext?: NativeMcpClientContext,
    options?: { shouldIgnoreFailure?: (error: unknown) => boolean },
  ): Promise<McpToolCatalog> => {
    failIfDisposed();
    if (catalogInFlight) {
      return catalogInFlight;
    }
    const inFlight = (async (): Promise<McpToolCatalog> => {
      const {
        client: { Client, SessionMcpClient, traceMcpHandshake, runDetachedMcpCatalogSetup },
        catalog: { projectBundleMcpServerCatalog },
        elicitation: { bindMcpClientElicitation },
        lifecycle: { ensureMcpSessionConnected, getMcpStdioLaunchHint, isMcpHttpSessionExpired },
        errors: { isMcpMethodNotFoundError, redactMcpDiagnosticError },
        validator: { createMcpJsonSchemaValidator },
        transport: { resolveMcpTransport },
        nativeConnect: { observeNativeMcpProbe },
        nativeClient: { createNativeMcpClientBridge },
      } = await loadBundleMcpRuntimeModules();
      failIfDisposed();
      const rawServer = loaded.mcpServers[serverName]!;
      const override = params.connectionOverrides?.get(serverName);
      const transportSource = override
        ? applyMcpConnectionOverride(rawServer, override)
        : rawServer;
      const resolveTransport = () =>
        resolveMcpTransport(serverName, transportSource, {
          cfg: params.cfg,
          agentDir: params.agentDir,
          prepareDataDir: loaded.prepareDataDirsByServer?.[serverName]?.dataDir,
          requesterScope: params.requesterScope,
          modernClientCapabilities: nativeContext
            ? undefined
            : buildMcpClientCapabilities(mcpAppsEnabled, "modern"),
        });
      const resolved = resolveTransport();
      if (!resolved) {
        return { version: 1, generatedAt: Date.now(), servers: {}, tools: [] };
      }
      const launchDescription = override
        ? `${serverName}: requester-scoped connection`
        : resolved.description;
      const initializeWithDiscoveryContext = async <T>(
        session: BundleMcpSession,
        initialize: () => Promise<T>,
      ): Promise<T> => {
        if (!session.nativeBridge || !discoveryContext) {
          return initialize();
        }
        const binding = session.nativeBridge.bind(discoveryContext);
        try {
          return await binding.initialize(initialize);
        } finally {
          await binding.detach();
        }
      };

      let session = currentSession;
      if (session && !session.connected && !session.connectPromise) {
        await retireSessionIfCurrent(session);
        session = undefined;
      }
      const reusedSession = Boolean(session);
      const schemaValidator = createMcpJsonSchemaValidator();
      const createSession = (
        transport: NonNullable<ReturnType<typeof resolveTransport>>,
        legacy = false,
      ) => {
        const ClientType = nativeContext ? Client : SessionMcpClient;
        const client = new ClientType(
          {
            name: "openclaw-bundle-mcp",
            version: "0.0.0",
          },
          {
            ...buildMcpClientProtocol(transport, mcpAppsEnabled, nativeContext, legacy),
            ...(nativeContext ? { inputRequired: { autoFulfill: false } } : {}),
            jsonSchemaValidator: schemaValidator,
            ...(nativeContext
              ? {}
              : {
                  listChanged: {
                    tools: {
                      autoRefresh: false,
                      debounceMs: 0,
                      onChanged: (error) => {
                        if (error) {
                          logWarn(
                            `bundle-mcp: failed to refresh changed tool list for server "${serverName}": ${redactMcpDiagnosticError(error)}`,
                          );
                        }
                        invalidateCatalog();
                      },
                    },
                  },
                }),
          },
        );
        client.traceTarget = { serverName: safeServerName, transport: transport.transportType };
        const createdSession: BundleMcpSession = {
          serverName,
          client,
          ...(nativeContext
            ? {}
            : { withElicitation: bindMcpClientElicitation(client, mcpAppsEnabled) }),
          transport: transport.transport,
          transportType: transport.transportType,
          requestTimeoutMs: transport.requestTimeoutMs,
          connected: false,
          retiring: false,
          detachStderr: transport.detachStderr,
        };
        if (nativeContext) {
          createdSession.nativeBridge = createNativeMcpClientBridge({
            client,
            transport: transport.transport,
            transportType: transport.transportType,
            context: nativeContext,
            signal: lifecycleAbortController.signal,
            invalidateCatalog,
            validatorForCall: (name) => createdSession.toolMetadata?.validatorForCall(name),
            retire: async () => {
              if (currentSession === createdSession) {
                invalidateCatalog();
                await retireSessionIfCurrent(createdSession);
              }
            },
            acquireLease: () => {
              runtime.markUsed();
              return runtime.acquireLease!();
            },
            runRequest: (signal, request, method) =>
              runWithSessionMcpRequestSignal(signal, () =>
                runGuardedServerRequest(createdSession, () =>
                  requests.run(
                    createdSession,
                    (requestSignal, holdForHumanInput) => {
                      const execute = () =>
                        request(
                          {
                            signal: requestSignal,
                            timeout: createdSession.requestTimeoutMs + MCP_ELICITATION_TIMEOUT_MS,
                          },
                          holdForHumanInput,
                        );
                      return method === "tools/list" ? runCatalogRequest(execute) : execute();
                    },
                    signal,
                  ),
                ),
              ),
          });
        }
        // oxlint-disable-next-line unicorn/prefer-add-event-listener -- MCP Client is not an EventTarget.
        client.onclose = () => {
          const wasConnected = createdSession.connected;
          createdSession.connected = false;
          createdSession.disconnectReason = "mcp transport closed";
          if (wasConnected) {
            createdSession.nativeBridge?.emit({ kind: "closed" });
          }
          if (
            wasConnected &&
            !retiredCatalog &&
            !createdSession.retiring &&
            currentSession === createdSession
          ) {
            awaitSessionRecovery ||= createdSession.transportType !== "stdio";
            scheduleCatalogServerRetry("mcp transport closed");
            logWarn(`bundle-mcp: server "${serverName}" closed; next request reconnects`);
          }
        };
        return createdSession;
      };
      if (!session) {
        session = createSession(resolved);
        currentSession = session;
      }

      try {
        failIfDisposed();
        if (!session.connected) {
          // The connection outlives the requesting run, and its open transport streams keep the
          // async context they started in, so connect outside the run's work and plugin scopes.
          const connect = (connectingSession: BundleMcpSession) =>
            traceMcpHandshake(
              {
                serverName: safeServerName,
                transportType: connectingSession.transportType,
                transport: connectingSession.transport,
              },
              () =>
                runDetachedMcpCatalogSetup(connectingSession.client, () =>
                  initializeWithDiscoveryContext(connectingSession, () =>
                    ensureMcpSessionConnected(connectingSession, resolved.connectionTimeoutMs),
                  ),
                ),
            );
          const probe = observeNativeMcpProbe(session.transport);
          try {
            const handshake = async () => {
              try {
                await connect(session!);
              } catch (error) {
                if (!probe?.canRestartLegacy(error)) {
                  throw error;
                }
                probe.detach();
                await retireSessionIfCurrent(session!);
                if (disposals.failed) {
                  throw new Error("MCP probe cleanup could not confirm closure", {
                    cause: error,
                  });
                }
                failIfDisposed();
                discoveryContext?.assertCurrent();
                lifecycleAbortController.signal.throwIfAborted();
                const replacement = resolveTransport();
                if (!replacement) {
                  throw new Error("MCP projection transport is unavailable", { cause: error });
                }
                session = createSession(replacement, true);
                currentSession = session;
                await connect(session);
              }
            };
            await startup.connect(
              handshake,
              (error, diagnostic) => getMcpStdioLaunchHint(session!.transport, error, diagnostic),
              options?.shouldIgnoreFailure,
            );
          } finally {
            probe?.detach();
          }
        }
        const catalogBackoff = startup.getCatalogBackoff();
        if (catalogBackoff) {
          throw catalogBackoff;
        }
        if (session.client.getProtocolEra() === "modern" && !session.catalogSubscription) {
          const subscribedSession = session;
          // The change stream is session-owned like the connection, so it starts detached too.
          await runDetachedMcpCatalogSetup(subscribedSession.client, async () => {
            const subscription = subscribedSession.nativeBridge
              ? await subscribedSession.nativeBridge.listenForCatalogChanges(
                  subscribedSession.requestTimeoutMs,
                )
              : await listenForMcpCatalogChanges(
                  subscribedSession.client,
                  subscribedSession.requestTimeoutMs,
                );
            subscribedSession.catalogSubscription = subscription;
            void subscription?.closed.then(() => {
              subscribedSession.catalogSubscription = undefined;
              if (!subscribedSession.retiring && !retiredCatalog) {
                invalidateCatalog();
                subscribedSession.nativeBridge?.emit({ kind: "invalidated" });
              }
            });
          });
        }
        startupRetryAfterMs = undefined;
        failIfDisposed();
        const capabilities = summarizeServerCapabilities(session.client.getServerCapabilities());
        let listedTools: Tool[];
        try {
          listedTools = await initializeWithDiscoveryContext(session, () =>
            listAllMcpTools(
              session!.client,
              getCatalogListTimeoutMs(rawServer, resolved.requestTimeoutMs),
              lifecycleAbortController.signal,
              runCatalogRequest,
            ),
          );
        } catch (error) {
          if (
            !capabilities.tools &&
            (capabilities.resources || capabilities.prompts) &&
            isMcpMethodNotFoundError(error)
          ) {
            listedTools = [];
          } else {
            throw error;
          }
        }
        failIfDisposed();
        const projected = projectBundleMcpServerCatalog({
          serverName,
          safeServerName,
          launchDescription,
          rawServer,
          listedTools,
          previousCatalog: listedCatalogs?.get(catalogIdentity) ?? lastListedCatalog,
          schemaValidator,
          denialMap: params.toolOverrides?.mcpToolsDeny,
          capabilities,
          serverVersion: session.client.getServerVersion(),
          serverCapabilities: session.client.getServerCapabilities(),
          instructions: session.client.getInstructions()?.trim() || undefined,
          pluginId: loaded.pluginIdsByServer?.[serverName],
          connection: resolved,
        });
        session.toolMetadata = projected.metadata;
        return projected.catalog;
      } catch (error) {
        if (options?.shouldIgnoreFailure?.(error)) {
          if (!session.connected || isMcpHttpSessionExpired(session, error) || !reusedSession) {
            await retireSessionIfCurrent(session);
          }
          throw error;
        }
        const message = redactMcpDiagnosticError(error);
        if (error instanceof McpStartupBackoffError && error.authorizationRequired) {
          lastListedCatalog = undefined;
          listedCatalogs?.forget(catalogIdentity);
        }
        startupRetryAfterMs =
          error instanceof McpStartupBackoffError ? error.retryAfterMs : undefined;
        if (
          !retiredCatalog &&
          (!(error instanceof McpStartupBackoffError) || error.reportFailure)
        ) {
          const action = reusedSession ? "refresh" : "start";
          logWarn(
            `bundle-mcp: failed to ${action} server "${serverName}" (${launchDescription}): ${message}`,
          );
        }
        if (!session.connected || isMcpHttpSessionExpired(session, error) || !reusedSession) {
          await retireSessionIfCurrent(session);
        }
        failIfDisposed();
        return projectFailure(lastListedCatalog, launchDescription, message, error);
      }
    })();
    catalogInFlight = inFlight;
    try {
      const nextCatalog = await inFlight;
      failIfDisposed();
      catalog = nextCatalog;
      if (!nextCatalog.diagnostics?.length) {
        lastListedCatalog = nextCatalog;
        awaitSessionRecovery = false;
        listedCatalogs?.remember(catalogIdentity, nextCatalog);
      }
      catalogRetryAfterMs = nextCatalog.diagnostics?.length
        ? (startupRetryAfterMs ?? monotonicDeadlineAfter(BUNDLE_MCP_CATALOG_FAILURE_RETRY_MS))
        : undefined;
      return nextCatalog;
    } finally {
      catalogInFlight = undefined;
      processStart = undefined;
      retireUnclaimedStdioSession();
    }
  };

  const getCatalog = async (
    discoveryContext?: NativeMcpClientContext,
    awaitStartupRetry = false,
  ): Promise<McpToolCatalog> => {
    failIfDisposed();
    if (startupRetryAfterMs === Infinity && !startup.get()) {
      startupRetryAfterMs = undefined;
      invalidateCatalog();
    }
    if (!catalog && !currentSession?.connected) {
      const backoff = startup.get();
      if (backoff) {
        if (backoff.authorizationRequired) {
          lastListedCatalog = undefined;
          listedCatalogs?.forget(catalogIdentity);
        }
        catalog = projectFailure(lastListedCatalog, serverName, backoff.message, backoff);
        startupRetryAfterMs = backoff.retryAfterMs;
        catalogRetryAfterMs = backoff.retryAfterMs;
      }
    }
    if (listedCatalogs && followsShared()) {
      const shared = await listedCatalogs.discover(catalogIdentity, () =>
        loadCatalog(discoveryContext),
      );
      failIfDisposed();
      lastListedCatalog = shared.diagnostics?.length ? lastListedCatalog : shared;
      return (catalog = shared);
    }
    if (catalog && (catalogRetryAfterMs === undefined || monotonicNow() < catalogRetryAfterMs)) {
      return catalog;
    }
    if (
      (!catalog &&
        (!lastListedCatalog ||
          (lastListedCatalog.tools.length === 0 && scheduledScribe.getStore()))) ||
      (!lastListedCatalog && awaitStartupRetry && startupRetryAfterMs !== undefined)
    ) {
      return loadCatalog(discoveryContext);
    }

    const staleCatalog = (catalog ??= lastListedCatalog!);
    const retryExitedProcess = currentSession?.transportType === "stdio";
    catalogRetryAfterMs = undefined;
    void loadCatalog(discoveryContext)
      .then((loadedCatalog) =>
        retryExitedProcess &&
        loadedCatalog.diagnostics?.length &&
        lastListedCatalog &&
        !currentSession
          ? loadCatalog(discoveryContext)
          : loadedCatalog,
      )
      .catch(() => {
        if (!retiredCatalog && catalog === staleCatalog && catalogRetryAfterMs === undefined) {
          catalogRetryAfterMs = monotonicDeadlineAfter(BUNDLE_MCP_CATALOG_FAILURE_RETRY_MS);
        }
      });
    return staleCatalog;
  };
  const resolveValidationCallerAuthority = (
    options?: McpRequestOptions & { assertCurrent?: () => void },
  ) => {
    const inheritedFetchAuthority = captureGuardedFetchRequestAuthority();
    const callerAuthority = getSessionMcpToolCallAuthority();
    return inheritedFetchAuthority || options?.assertCurrent || callerAuthority
      ? () => {
          inheritedFetchAuthority?.();
          options?.assertCurrent?.();
          callerAuthority?.();
        }
      : undefined;
  };
  const joinActiveValidation = async (
    activeValidation: ActiveSessionValidation,
    options?: McpRequestOptions & { assertCurrent?: () => void },
    preRegisteredCaller?: { assert?: () => void },
  ): Promise<void> => {
    const tracksFailureBackoff = options?.failureBackoff !== "ignore";
    const assertCallerAuthority = preRegisteredCaller
      ? preRegisteredCaller.assert
      : resolveValidationCallerAuthority(options);
    if (!preRegisteredCaller) {
      assertCallerAuthority?.();
    }
    const callerToken = preRegisteredCaller ?? { assert: assertCallerAuthority };
    activeValidation.callers.add(callerToken);
    const signal = getSessionMcpRequestSignal();
    try {
      await racePromiseWithAbortSignal(activeValidation.promise, signal);
    } catch (error) {
      if (!signal?.aborted) {
        assertCallerAuthority?.();
      }
      if (
        !activeValidation.failureRecorded &&
        tracksFailureBackoff &&
        !signal?.aborted &&
        !(error instanceof McpStartupBackoffError) &&
        !lifecycleAbortController.signal.aborted &&
        suspectSession === activeValidation.session &&
        currentSession === activeValidation.session &&
        !activeValidation.session.retiring &&
        !activeValidation.authorityAborted
      ) {
        activeValidation.failureRecorded = true;
        recordServerFailure(activeValidation.session);
      }
      throw error;
    } finally {
      activeValidation.callers.delete(callerToken);
    }
    assertCallerAuthority?.();
  };
  const validateSuspectSession = async (
    session: BundleMcpSession,
    options?: McpRequestOptions & { assertCurrent?: () => void },
  ): Promise<void> => {
    const tracksFailureBackoff = options?.failureBackoff !== "ignore";
    if (
      suspectSession !== session ||
      currentSession !== session ||
      session.retiring ||
      !session.connected
    ) {
      return;
    }
    if (
      tracksFailureBackoff &&
      serverBackoff?.session === session &&
      serverBackoff.retryAfterMs &&
      monotonicNow() < serverBackoff.retryAfterMs
    ) {
      return;
    }
    const assertCallerAuthority = resolveValidationCallerAuthority(options);
    assertCallerAuthority?.();
    const callerToken = { assert: assertCallerAuthority };
    if (!validationInFlight) {
      const activeEntry: ActiveSessionValidation = {
        session,
        promise: Promise.resolve(),
        failureRecorded: false,
        authorityAborted: false,
        callers: new Set<{ assert?: () => void }>([callerToken]),
      };
      const assertAnyCallerLive = () => {
        let lastError: unknown;
        for (const entry of activeEntry.callers) {
          if (!entry.assert) {
            return;
          }
          try {
            entry.assert();
            return;
          } catch (error) {
            lastError = error;
          }
        }
        activeEntry.authorityAborted = true;
        throw lastError instanceof Error ? lastError : new Error("MCP request authority expired");
      };
      activeEntry.promise = runInDetachedAsyncContext(() =>
        (async (): Promise<void> => {
          const {
            lifecycle: { isMcpHttpSessionExpired, isMcpHttpStatusError, isMcpProtocolError },
            errors: { isMcpRequestTimeoutError },
          } = await loadBundleMcpRuntimeModules();
          const clearSuspectSession = () => {
            if (suspectSession === session) {
              suspectSession = undefined;
            }
          };
          try {
            await withGuardedFetchRequestAuthority(assertAnyCallerLive, () =>
              runInSessionMcpReadOnlyProbeContext(() =>
                session.client.ping({
                  timeout: session.requestTimeoutMs,
                  maxTotalTimeout: session.requestTimeoutMs,
                  signal: lifecycleAbortController.signal,
                }),
              ),
            );
          } catch (error) {
            if (activeEntry.authorityAborted) {
              throw error;
            }
            if (isMcpProtocolError(error)) {
              clearSuspectSession();
              return;
            }
            const sessionExpired = isMcpHttpSessionExpired(session, error);
            if (
              sessionExpired ||
              (currentSession === session && !session.retiring && !session.connected)
            ) {
              assertAnyCallerLive();
              suspectSession = undefined;
              serverBackoff = undefined;
              awaitSessionRecovery = true;
              if (sessionExpired) {
                scheduleCatalogServerRetry("expired HTTP session");
                logWarn(`bundle-mcp: recycling server "${serverName}" after expired HTTP session`);
              }
              await retireSessionIfCurrent(session);
              if (catalogInFlight) {
                await catalogInFlight;
              }
              failIfDisposed();
              if (!currentSession?.connected) {
                const recoveredCatalog = await withGuardedFetchRequestAuthority(
                  assertAnyCallerLive,
                  () =>
                    loadCatalog(undefined, {
                      shouldIgnoreFailure: () => activeEntry.authorityAborted,
                    }),
                );
                if (!currentSession?.connected && !activeEntry.authorityAborted) {
                  const diagnostic = recoveredCatalog.diagnostics?.[0];
                  const reason = diagnostic?.promptMessage ?? diagnostic?.message;
                  if (reason) {
                    throw new Error(
                      `bundle-mcp server "${serverName}" is not connected: ${reason}`,
                      {
                        cause: error,
                      },
                    );
                  }
                }
              }
              return;
            }
            if (currentSession !== session || session.retiring) {
              if (suspectSession === session) {
                suspectSession = undefined;
              }
              if (catalogInFlight) {
                await catalogInFlight;
              }
              return;
            }
            if (
              isSessionMcpReadOnlyProbeUnavailableError(error) ||
              isMcpHttpStatusError(error) ||
              isMcpRequestTimeoutError(error)
            ) {
              return;
            }
            throw error;
          }
          clearSuspectSession();
        })(),
      ).finally(() => {
        if (validationInFlight === activeEntry) {
          validationInFlight = undefined;
        }
      });
      void activeEntry.promise.catch(() => undefined);
      validationInFlight = activeEntry;
    }
    const activeValidation = validationInFlight;
    await joinActiveValidation(activeValidation, options, callerToken);
  };
  const getActiveSession = async (
    requestedServer: string,
    options?: McpRequestOptions & { assertCurrent?: () => void },
  ) => {
    if (requestedServer !== serverName) {
      throw new Error(`bundle-mcp server "${requestedServer}" is not connected`);
    }
    const signal = getSessionMcpRequestSignal();
    signal?.throwIfAborted();
    failIfDisposed();
    waitingSessionCalls += 1;
    try {
      let validatedSession: BundleMcpSession | undefined;
      const activeValidation = validationInFlight;
      if (activeValidation) {
        await joinActiveValidation(activeValidation, options);
        validatedSession = activeValidation.session;
      }
      if (startsOnFirstUse && !currentSession && !processStart) {
        processStart = loadCatalog();
      }
      await racePromiseWithAbortSignal(processStart ?? getCatalog(), signal);
      if (awaitSessionRecovery && catalogInFlight) {
        await racePromiseWithAbortSignal(catalogInFlight, signal);
      }
      if (currentSession && currentSession !== validatedSession) {
        await validateSuspectSession(currentSession, options);
      }
      return requireConnectedSession();
    } finally {
      waitingSessionCalls -= 1;
      if (signal?.aborted) {
        retireUnclaimedStdioSession();
      } else {
        calledBySession = true;
      }
    }
  };

  const runtime: ServerMcpRuntime = {
    get nativeContextKey() {
      return nativeContextKey;
    },
    get nativeCapabilityContext() {
      return nativeContext?.capabilityContext;
    },
    get nativeViewCount() {
      return nativeViewCount;
    },
    resetStartupBackoff() {
      startup.reset();
      if (startupRetryAfterMs !== undefined || (catalogInFlight && !currentSession?.connected)) {
        startupRetryAfterMs = undefined;
        invalidateCatalog();
      }
    },
    pluginOwned:
      !Object.hasOwn(params.cfg?.mcp?.servers ?? {}, serverName) ||
      params.connectionOverrides?.has(serverName) === true,
    sessionId: params.sessionId,
    sessionKey: params.sessionKey,
    workspaceDir: params.workspaceDir,
    agentDir: params.agentDir,
    configFingerprint,
    ...(params.requesterScope ? { requesterScope: params.requesterScope } : {}),
    ...(params.requesterConnect ? { requesterConnect: params.requesterConnect } : {}),
    isRequesterScopedServer: () => params.requesterScope !== undefined,
    canReadLocalFiles: (name) =>
      name === serverName &&
      currentSession?.connected === true &&
      currentSession.transportType === "stdio",
    mcpAppsEnabled,
    createdAt,
    get lastUsedAt() {
      return Math.max(lastUsedAt, ...[...nativeChildren].map((child) => child.lastUsedAt));
    },
    get activeLeases() {
      return (
        activeLeases +
        [...nativeChildren].reduce((sum, child) => sum + (child.activeLeases ?? 0), 0)
      );
    },
    acquireLease() {
      activeLeases += 1;
      let released = false;
      return () => {
        if (released) {
          return;
        }
        released = true;
        activeLeases -= 1;
      };
    },
    getCatalog: (options) => getCatalog(undefined, options?.awaitStartupRetry),
    get retiredCatalog() {
      return retiredCatalog;
    },
    peekCatalog() {
      return (followsShared() && listedCatalogs?.get(catalogIdentity)) || catalog;
    },
    getServerRequestTimeoutMs(requestedServer: string) {
      return requestedServer === serverName ? currentSession?.requestTimeoutMs : undefined;
    },
    markUsed() {
      lastUsedAt = Date.now();
    },
    async callTool(requestedServer, toolName, input, options) {
      const session = await getActiveSession(requestedServer, {
        assertCurrent: options?.assertCurrent,
      });
      const validateResult = session.toolMetadata?.validatorForCall(toolName);
      const toolDefinition: Pick<Tool, "name" | "inputSchema"> = {
        name: toolName,
        inputSchema: session.toolMetadata?.inputSchemaForCall(toolName) ?? { type: "object" },
      };
      const outcome = await withMcpToolResultTrace(async (traceOptions) => {
        const result = await runInteractiveMcpRequest(
          session,
          (requestOptions) => {
            options?.assertCurrent?.();
            return withGuardedFetchRequestAuthority(options?.assertCurrent, () =>
              session.client.callTool(
                {
                  name: toolName,
                  arguments: isRecord(input) ? input : {},
                  ...(options?._meta ? { _meta: options._meta } : {}),
                },
                { ...requestOptions, ...traceOptions, toolDefinition },
              ),
            );
          },
          undefined,
          toolDefinition,
        );
        const tasks = await import("./mcp-task.js");
        const handle = tasks.readMcpTaskHandle(result);
        if (!handle) {
          validateResult?.(result);
          return { result: toLegacyMcpCallToolResult(result) };
        }
        return { handle, tasks };
      });
      if (!outcome.handle) {
        return outcome.result;
      }
      const { handle, tasks } = outcome;
      const taskTrace = getActiveDiagnosticTraceContext();
      const requestTask = <M extends keyof typeof tasks.mcpTaskRequestSchemas>(
        method: M,
        traceOptions?: McpToolTraceOptions,
      ) => {
        const execute = async () => {
          const current = await getActiveSession(requestedServer, {
            failureBackoff: "ignore",
            assertCurrent: options?.assertCurrent,
          });
          return runGuardedMcpRequest(
            current,
            (signal) =>
              current.client.request(
                { method, params: { taskId: handle.taskId } },
                tasks.mcpTaskRequestSchemas[method],
                { timeout: current.requestTimeoutMs, signal, ...traceOptions },
              ),
            { failureBackoff: "ignore" },
          );
        };
        return getActiveDiagnosticTraceContext() === taskTrace
          ? execute()
          : runWithRestoredMcpTrace(taskTrace, execute);
      };
      const task = tasks.createFollowedMcpTask({
        handle,
        get: (signal, traceOptions) =>
          runWithSessionMcpRequestSignal(signal, () => requestTask("tasks/get", traceOptions)),
        cancel: (signal) =>
          runWithSessionMcpRequestSignal(signal, () => requestTask("tasks/cancel")),
        retired: lifecycleAbortController.signal,
        assertCurrent: () => {
          options?.assertCurrent?.();
          getSessionMcpToolCallAuthority()?.();
        },
        validateResult,
      });
      const followed: McpFollowedTask = {
        cancel: async () => {
          const finished = await task.cancel();
          try {
            return finished && toLegacyMcpCallToolResult(finished);
          } catch {
            return undefined;
          }
        },
        settle: async (settleOptions) =>
          toLegacyMcpCallToolResult(await task.settle(settleOptions)),
      };
      if (options?.followTask) {
        return await options.followTask(followed);
      }
      const signal = getSessionMcpRequestSignal();
      try {
        return await followed.settle({ signal });
      } catch (error) {
        if (signal?.aborted) {
          await followed.cancel().catch(() => undefined);
        }
        throw error;
      }
    },
    async listTools(requestedServer, requestParams) {
      const session = await getActiveSession(requestedServer);
      return toLegacyMcpListToolsResult(
        await runGuardedMcpRequest(session, (signal) =>
          runCatalogRequest(() =>
            session.client.request(
              { method: "tools/list", params: requestParams },
              mcpListToolsResultSchema,
              { timeout: session.requestTimeoutMs, signal },
            ),
          ),
        ),
      );
    },
    async listResources(requestedServer, options) {
      const session = await getActiveSession(requestedServer, options);
      return await runGuardedServerRequest(
        session,
        async () => collectServerItems(session, "resources"),
        options,
      );
    },
    async readResource(requestedServer, uri, options) {
      const session = await getActiveSession(requestedServer, options);
      return await runInteractiveMcpRequest(
        session,
        (requestOptions) =>
          session.client.request(
            {
              method: "resources/read",
              params: { uri, ...(options?._meta ? { _meta: options._meta } : {}) },
            },
            requestOptions,
          ),
        options,
      );
    },
    async listResourceTemplates(requestedServer, requestParams) {
      const session = await getActiveSession(requestedServer);
      return toLegacyMcpListResourceTemplatesResult(
        await runGuardedMcpRequest(session, (signal) =>
          session.client.request(
            { method: "resources/templates/list", params: requestParams },
            mcpListResourceTemplatesResultSchema,
            { timeout: session.requestTimeoutMs, signal },
          ),
        ),
      );
    },
    async listPrompts(requestedServer) {
      const session = await getActiveSession(requestedServer);
      return runGuardedServerRequest(session, () => collectServerItems(session, "prompts"));
    },
    async getPrompt(requestedServer, name, args) {
      const session = await getActiveSession(requestedServer);
      return toLegacyMcpGetPromptResult(
        await runInteractiveMcpRequest(session, (requestOptions) =>
          session.client.request(
            { method: "prompts/get", params: { name, ...(args ? { arguments: args } : {}) } },
            mcpGetPromptResultSchema,
            requestOptions,
          ),
        ),
      );
    },
    async joinCleanup() {
      await disposal;
      await Promise.allSettled(disposals.pending);
      if (disposals.failed) {
        recordAgentCleanupFailure();
        const error = new Error("MCP runtime cleanup could not confirm closure");
        recordModelFallbackStop(error);
        throw error;
      }
    },
    dispose() {
      if (!disposal) {
        retiredCatalog = projectFailure(
          undefined,
          serverName,
          "MCP server runtime retired; retry discovery on the next turn.",
        );
        currentSession?.nativeBridge?.emit({ kind: "closed" });
        startup.dispose();
        lifecycleAbortController.abort(
          new Error(`bundle-mcp runtime disposed for session ${params.sessionId}`),
        );
        catalog = null;
        lastListedCatalog = undefined;
        catalogRetryAfterMs = undefined;
        suspectSession = undefined;
        const pendingCatalog = catalogInFlight;
        catalogInFlight = undefined;
        const session = currentSession;
        currentSession = undefined;
        const children = [...nativeChildren];
        nativeChildren.clear();
        disposal = (async () => {
          const childOutcomes = Promise.allSettled(
            children.map(async (child) => {
              await child.dispose();
              await child.joinCleanup?.();
            }),
          );
          if (session) {
            await disposals.dispose(session).catch(() => undefined);
          }
          await pendingCatalog?.catch(() => undefined);
          await Promise.allSettled(disposals.pending);
          if ((await childOutcomes).some((outcome) => outcome.status === "rejected")) {
            disposals.failed = true;
          }
        })();
      }
      void disposal.then(() => {
        if (disposals.failed) {
          recordAgentCleanupFailure();
        }
      });
      return disposal;
    },
  };
  nativeMcpRuntimeBindings.set(runtime, {
    hasServer: (name) => name === serverName,
    async acquire(name, context) {
      failIfDisposed();
      context.assertCurrent();
      if (name !== serverName) {
        throw new Error(`MCP server "${name}" has no projection owner`);
      }
      if (context.capabilities.elicitation && !context.elicit) {
        throw new Error("MCP elicitation capability requires a handler");
      }
      if (context.capabilities.sampling && !context.createMessage) {
        throw new Error("MCP sampling capability requires a handler");
      }
      if (context.capabilities.extensions?.["openai/elicitation"] && !context.elicitCustom) {
        throw new Error("MCP custom elicitation capability requires a handler");
      }
      const key = stableStringify({ capabilities: context.capabilities, roots: context.roots });
      if (
        !nativeContext ||
        nativeContextKey !== key ||
        nativeContext.capabilityContext !== context.capabilityContext
      ) {
        let child = [...nativeChildren].find(
          (candidate) =>
            candidate.nativeContextKey === key &&
            candidate.nativeCapabilityContext === context.capabilityContext,
        );
        if (!child) {
          child = createServerMcpRuntime(params, context);
          nativeChildren.add(child);
        }
        const selected = child;
        const cleanupUnused = async () => {
          if (selected.nativeViewCount === 0) {
            lastUsedAt = Math.max(lastUsedAt, selected.lastUsedAt);
            try {
              await selected.dispose();
              await selected.joinCleanup?.();
              nativeChildren.delete(selected);
            } catch (error) {
              disposals.failed = true;
              recordAgentCleanupFailure();
              throw error;
            }
          }
        };
        try {
          const view = await acquireNativeMcpServer(selected, name, context);
          let releasePromise: Promise<void> | undefined;
          return {
            ...view,
            release() {
              return (releasePromise ??= (async () => {
                try {
                  await view.release();
                } finally {
                  await cleanupUnused();
                }
              })());
            },
          };
        } catch (error) {
          await cleanupUnused();
          throw error;
        }
      }
      nativeViewCount += 1;
      const releaseLease = runtime.acquireLease!();
      let releasePromise: Promise<void> | undefined;
      try {
        await getCatalog(context);
        if (catalogInFlight) {
          await catalogInFlight;
        }
        failIfDisposed();
        context.assertCurrent();
        const session = requireConnectedSession();
        if (!session.nativeBridge) {
          throw new Error("MCP session has no projection binding");
        }
        const bound = session.nativeBridge.bind({
          ...context,
          assertCurrent() {
            failIfDisposed();
            context.assertCurrent();
            if (session !== currentSession || !session.connected) {
              throw new Error("MCP projection connection retired");
            }
          },
        });
        return {
          runtime,
          ...bound.protocol,
          release() {
            return (releasePromise ??= (async () => {
              try {
                await bound.detach();
              } finally {
                nativeViewCount -= 1;
              }
            })());
          },
        };
      } catch (error) {
        nativeViewCount -= 1;
        throw error;
      } finally {
        releaseLease();
      }
    },
  });
  return runtime;
}
