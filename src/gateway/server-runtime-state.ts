import type { IncomingMessage, Server as HttpServer, ServerResponse } from "node:http";
import type { WebSocketServer } from "ws";
import { WebSocketServer as NpmWebSocketServer } from "../../packages/gateway-client/src/websocket.js";
import { resolveSandboxHostPort } from "../agents/sandbox-host.js";
import { isCoreCanvasHostEnabled } from "../canvas/config.js";
import { resolveCanvasNodeCapability } from "../canvas/constants.js";
import type { CliDeps } from "../cli/deps.types.js";
import type { DeferredHookWake } from "../cron/wake-contract.js";
import type { GatewayScheduler } from "../infra/gateway-scheduler.js";
import { gatewaySubsystems } from "../infra/gateway-subsystems.js";
import { closeHttpServers } from "../infra/http-server-lifecycle.js";
import { captureSqliteReadOnlyWorkerScope } from "../infra/sqlite-readonly-worker-context.js";
import type { GatewayTlsRuntime } from "../infra/tls/gateway.js";
import type { createSubsystemLogger } from "../logging/subsystem.js";
import type { PluginRegistry } from "../plugins/registry.js";
import { getGatewayContextLifetime } from "../plugins/runtime/gateway-context-binding.js";
import type { PluginRuntimeCore } from "../plugins/runtime/types-core.js";
import { getSpawnBroker, runWithSpawnBroker } from "../process/spawn-broker/context.js";
import type { AuthRateLimiter } from "./auth-rate-limit.js";
import type { ResolvedGatewayAuth } from "./auth.js";
import type { NodeDesktopStreamBroker } from "./desktop/node-stream-broker.js";
import type { DesktopSessionRegistry } from "./desktop/session-registry.js";
import { matchGatewayHookPath } from "./gateway-http-route-contracts.js";
import type { PreparedReadinessChecker } from "./health/types.js";
import type { HooksConfigResolved } from "./hooks.js";
import type { GatewayHttpRequestLifetime } from "./http-request-authority.js";
import {
  createGatewayUnattributableProxyReporter,
  type GatewayIngressTransport,
  type GatewayTailscaleIngressEndpoint,
  type GatewayTailscaleIngressMode,
} from "./ingress-attribution.js";
import {
  createSandboxHostHttpRequestHandler,
  createSandboxHostHttpServer,
} from "./mcp-app-sandbox-http.js";
import { isLoopbackHost, resolveGatewayListenHosts } from "./net.js";
import { createGatewayPortalService, type GatewayPortalService } from "./portals/portal-service.js";
import { bindGatewayControlUiIngressHost } from "./remote-control-ui-ingress-host.js";
import { MAX_PREAUTH_PAYLOAD_BYTES } from "./server-constants.js";
import type { ControlUiRootState } from "./server-control-ui-root.js";
import { setGatewayHookRoute, setGatewayHttpRoute } from "./server-http-trace.js";
import { attachGatewayUpgradeHandler } from "./server-http-upgrades.js";
import { createGatewayHttpServer, getGatewayHttpRequestHandler } from "./server-http.js";
import type { PluginRouteAuthCheck } from "./server-http.types.js";
import type { GatewayRequestContext } from "./server-methods/types.js";
import type { HookClientIpConfig, HooksRequestHandler } from "./server/hooks-request-handler.js";
import { listenGatewayHttpServer } from "./server/http-listen.js";
import { runWithGatewayHttpWorkAdmission } from "./server/http-work-admission.js";
import { startPluginLegacyListeners } from "./server/plugin-legacy-listeners.js";
import type { PluginHttpRequestHandler, PluginHttpUpgradeHandler } from "./server/plugins-http.js";
import type { PluginRoutePathContext } from "./server/plugins-http/path-context.js";
import {
  isPluginAuthenticatedRoutePath,
  plainPluginRouteMatch,
  shouldEnforceGatewayAuthForPluginPath,
} from "./server/plugins-http/route-auth.js";
import { findMatchingPluginNodeCapabilityRoute } from "./server/plugins-http/route-capability.js";
import { findMatchingPluginHttpRoutes } from "./server/plugins-http/route-match.js";
import {
  createPreauthConnectionBudget,
  type PreauthConnectionBudget,
} from "./server/preauth-connection-budget.js";
import type { StartupChecker } from "./server/readiness.js";
import { GATEWAY_PER_MESSAGE_DEFLATE } from "./server/ws-compression.js";
import type { GatewayWsClient } from "./server/ws-types.js";
import type { ArtifactTransferHttpCallback } from "./worker-environments/artifact-transfer-http.js";
import type { NodeWorkspaceTransferHttpCallback } from "./worker-environments/node-workspace-transfer-http.js";

const loadGatewayPluginsHttpModule = async () => await import("./server/plugins-http.js");

function hasMatchingGatewayPluginRoute(
  registry: PluginRegistry,
  pathContext: PluginRoutePathContext | undefined,
  requiresUpgrade: boolean,
): boolean {
  if (!pathContext) {
    return (registry.httpRoutes ?? []).length > 0;
  }
  const matchingRoutes = findMatchingPluginHttpRoutes(registry, pathContext);
  return requiresUpgrade
    ? matchingRoutes.some((route) => typeof route.handleUpgrade === "function")
    : matchingRoutes.length > 0;
}

export async function createGatewayHttpTransport(params: {
  scheduler: GatewayScheduler;
  cfg: import("../config/config.js").OpenClawConfig;
  getRuntimeConfig?: () => import("../config/config.js").OpenClawConfig;
  bindHost: string;
  port: number;
  onListening?: () => void;
  testListener?: HttpServer;
  updateCanary?: boolean;
  controlUiEnabled?: boolean;
  controlUiBasePath: string;
  controlUiRoot?: ControlUiRootState;
  openAiChatCompletionsEnabled?: boolean;
  openResponsesEnabled?: boolean;
  resolvedAuth: ResolvedGatewayAuth;
  getResolvedAuth: () => ResolvedGatewayAuth;
  rateLimiter?: AuthRateLimiter;
  joinRateLimiter?: AuthRateLimiter;
  gatewayTls?: GatewayTlsRuntime;
  hooksConfig: () => HooksConfigResolved | null;
  getHookClientIpConfig: () => HookClientIpConfig;
  pluginRegistry: PluginRegistry;
  getPluginRouteRegistry?: () => PluginRegistry;
  isRequestRuntimeReady?: () => boolean;
  isStartupPluginRuntimeReady?: () => boolean;
  isChannelAutostartSuppressed?: () => boolean;
  getGatewayRequestContext?: () => GatewayRequestContext | undefined;
  httpRequestLifetime?: GatewayHttpRequestLifetime;
  deferHookWake?: DeferredHookWake;
  deps: CliDeps;
  log: { info: (msg: string) => void; warn: (msg: string) => void };
  logHooks: ReturnType<typeof createSubsystemLogger>;
  logPlugins: ReturnType<typeof createSubsystemLogger>;
  getReadiness?: PreparedReadinessChecker;
  getStartup?: StartupChecker;
  isStartupPending?: () => boolean;
  waitForRequestRuntime?: () => Promise<void>;
  isTerminalEnabled: () => boolean;
  handleWatchNodeRequest?: (req: IncomingMessage, res: ServerResponse) => Promise<boolean>;
  handleNodeWorkerBundleTransferRequest?: ArtifactTransferHttpCallback;
  handleWorkerBootstrapArtifactTransferRequest?: ArtifactTransferHttpCallback;
  handleNodeWorkspaceTransferRequest?: NodeWorkspaceTransferHttpCallback;
  workerIngressEnabled?: boolean;
  desktopSessionRegistry?: DesktopSessionRegistry;
  nodeDesktopStreamBroker?: NodeDesktopStreamBroker;
  clients: Set<GatewayWsClient>;
  tailscaleMode?: "off" | GatewayTailscaleIngressMode;
  prepareManagedTailscaleIngress?: (
    endpoint: GatewayTailscaleIngressEndpoint,
    sandbox?: () => Promise<{ targetPort: number; httpsPort: number }>,
    sandboxWanted?: boolean,
  ) => Promise<void>;
}): Promise<{
  httpServer: HttpServer;
  httpServers: HttpServer[];
  httpBindHosts: string[];
  startListening: () => Promise<void>;
  wss: WebSocketServer;
  preauthConnectionBudget: PreauthConnectionBudget;
  portalService: GatewayPortalService;
  startPermanentPortals: (onChanged: () => void) => void;
  getTailscaleIngressEndpoint: () => GatewayTailscaleIngressEndpoint | undefined;
  getMcpAppSandboxPort: () => number | undefined;
  ensureSandboxHostPort: () => Promise<number>;
  dispatchHookAgentTurn: (
    pluginId: string,
    params: Parameters<PluginRuntimeCore["hooks"]["dispatchHookAgentTurn"]>[0],
  ) => ReturnType<PluginRuntimeCore["hooks"]["dispatchHookAgentTurn"]>;
}> {
  const spawnBroker = getSpawnBroker();
  const runWithReadOnlyWorkers = captureSqliteReadOnlyWorkerScope();
  if (params.testListener) {
    const address = params.testListener.address();
    if (
      params.gatewayTls?.enabled ||
      params.bindHost !== "127.0.0.1" ||
      !address ||
      typeof address === "string" ||
      address.address !== params.bindHost ||
      address.port !== params.port
    ) {
      throw new Error("Test Gateway listener must own the configured HTTP loopback endpoint");
    }
  }
  const loadRuntimeConfig = params.getRuntimeConfig ?? (() => params.cfg);
  const resolvePluginRouteRegistry = () =>
    params.getPluginRouteRegistry?.() ?? params.pluginRegistry;

  let loadedHooksRequestHandler: HooksRequestHandler | null = null;
  let loadedHookDispatcher:
    | ReturnType<(typeof import("./server/hooks.js"))["createGatewayHookDispatcher"]>
    | undefined;
  const getHookDispatcher = async () => {
    const { createGatewayHookDispatcher } = await import("./server/hooks.js");
    return (loadedHookDispatcher ??= runWithSpawnBroker(spawnBroker, () =>
      runWithReadOnlyWorkers(() =>
        createGatewayHookDispatcher({
          deps: params.deps,
          logHooks: params.logHooks,
          deferHookWake: params.deferHookWake,
          resolvePluginRegistry: resolvePluginRouteRegistry,
          ...(params.getGatewayRequestContext
            ? { resolveGatewayContext: params.getGatewayRequestContext }
            : {}),
        }),
      ),
    ));
  };
  const handleHooksRequest: HooksRequestHandler = async (req, res) => {
    const hooksConfig = params.hooksConfig();
    if (!hooksConfig) {
      return false;
    }
    const url = new URL(req.url ?? "/", "http://localhost");
    const basePath = hooksConfig.basePath;
    const match = matchGatewayHookPath(url.pathname, basePath);
    if (!match) {
      return false;
    }
    if (match.builtIn) {
      setGatewayHookRoute(res, basePath, match.builtIn);
    }
    return await runWithGatewayHttpWorkAdmission(res, async () => {
      if (!loadedHooksRequestHandler) {
        const { createGatewayHooksRequestHandler } = await import("./server/hooks.js");
        loadedHooksRequestHandler = createGatewayHooksRequestHandler({
          scheduler: params.scheduler,
          deps: params.deps,
          dispatcher: await getHookDispatcher(),
          getHooksConfig: params.hooksConfig,
          getClientIpConfig: params.getHookClientIpConfig,
          bindHost: params.bindHost,
          port: params.port,
          logHooks: params.logHooks,
          ...(params.getGatewayRequestContext
            ? { resolveGatewayContext: params.getGatewayRequestContext }
            : {}),
        });
      }
      setGatewayHttpRoute(res, undefined);
      return await loadedHooksRequestHandler(req, res);
    });
  };

  const handleMcpOAuthCallbackRequest = async (req: IncomingMessage, res: ServerResponse) => {
    const { handleMcpOAuthCallback } = await import("./mcp-oauth-callback.js");
    return await handleMcpOAuthCallback(req, res, {
      config: loadRuntimeConfig(),
      log: params.log,
    });
  };

  let loadedPluginRequestHandler: PluginHttpRequestHandler | null = null;
  let loadedPluginUpgradeHandler: PluginHttpUpgradeHandler | null = null;
  const handlePluginRequest: PluginHttpRequestHandler = async (
    req,
    res,
    pathContext,
    dispatchContext,
  ) => {
    if (loadedPluginRequestHandler) {
      return await loadedPluginRequestHandler(req, res, pathContext, dispatchContext);
    }
    const registry = resolvePluginRouteRegistry();
    if (!hasMatchingGatewayPluginRoute(registry, pathContext, false)) {
      return false;
    }
    const { createGatewayPluginRequestHandler } = await loadGatewayPluginsHttpModule();
    loadedPluginRequestHandler = createGatewayPluginRequestHandler({
      registry: params.pluginRegistry,
      getRouteRegistry: resolvePluginRouteRegistry,
      log: params.logPlugins,
      getGatewayRequestContext: params.getGatewayRequestContext,
    });
    return await loadedPluginRequestHandler(req, res, pathContext, dispatchContext);
  };
  const handlePluginUpgrade: PluginHttpUpgradeHandler = async (
    req,
    socket,
    head,
    pathContext,
    dispatchContext,
  ) => {
    if (loadedPluginUpgradeHandler) {
      return await loadedPluginUpgradeHandler(req, socket, head, pathContext, dispatchContext);
    }
    const registry = resolvePluginRouteRegistry();
    if (!hasMatchingGatewayPluginRoute(registry, pathContext, true)) {
      return false;
    }
    const { createGatewayPluginUpgradeHandler } = await loadGatewayPluginsHttpModule();
    loadedPluginUpgradeHandler = createGatewayPluginUpgradeHandler({
      registry: params.pluginRegistry,
      getRouteRegistry: resolvePluginRouteRegistry,
      log: params.logPlugins,
      getGatewayRequestContext: params.getGatewayRequestContext,
    });
    return await loadedPluginUpgradeHandler(req, socket, head, pathContext, dispatchContext);
  };
  const shouldEnforcePluginGatewayAuth: PluginRouteAuthCheck = (pathContext, onMatch) =>
    shouldEnforceGatewayAuthForPluginPath(resolvePluginRouteRegistry(), pathContext, onMatch);
  const isPluginAuthenticatedRoute: PluginRouteAuthCheck = (pathContext, onMatch) =>
    isPluginAuthenticatedRoutePath(resolvePluginRouteRegistry(), pathContext, onMatch);
  const resolvePluginNodeCapabilityRoute = (pathContext: PluginRoutePathContext) => {
    const coreCanvasCapability = isCoreCanvasHostEnabled(loadRuntimeConfig())
      ? resolveCanvasNodeCapability(pathContext.candidates)
      : undefined;
    if (coreCanvasCapability) {
      return coreCanvasCapability;
    }
    const route = findMatchingPluginNodeCapabilityRoute(resolvePluginRouteRegistry(), pathContext);
    return route
      ? { ...route.nodeCapability, pluginMatch: plainPluginRouteMatch(route, pathContext.pathname) }
      : undefined;
  };

  const managedTailscaleMode =
    !params.updateCanary && params.tailscaleMode && params.tailscaleMode !== "off"
      ? params.tailscaleMode
      : undefined;
  const bindHosts = await resolveGatewayListenHosts(params.bindHost);
  if (!isLoopbackHost(params.bindHost)) {
    params.log.warn(
      "⚠️  Gateway is binding to a non-loopback address. " +
        "Configure authentication before exposing to public networks.",
    );
  }
  if (params.cfg.gateway?.controlUi?.dangerouslyAllowHostHeaderOriginFallback === true) {
    params.log.warn(
      "⚠️  gateway.controlUi.dangerouslyAllowHostHeaderOriginFallback=true is enabled. " +
        "Host-header origin fallback weakens origin checks and should only be used as break-glass.",
    );
  }
  const wss = new NpmWebSocketServer({
    noServer: true,
    maxPayload: MAX_PREAUTH_PAYLOAD_BYTES,
    allowSynchronousEvents: false,
    perMessageDeflate: GATEWAY_PER_MESSAGE_DEFLATE,
  });
  const preauthConnectionBudget = createPreauthConnectionBudget();

  const httpServers: HttpServer[] = [];
  const gatewayHttpServers: HttpServer[] = [];
  const httpBindHosts: string[] = [];
  const portalService = createPortalServiceForTransport({
    httpBindHosts,
    httpServers,
    getGatewayIdentityHeaders: () => {
      const trustedProxy = params.getResolvedAuth().trustedProxy;
      return [trustedProxy?.userHeader, ...(trustedProxy?.requiredHeaders ?? [])].filter(
        (name): name is string => Boolean(name),
      );
    },
    ingress: params.cfg.gateway?.portals?.ingress,
    permanent: params.cfg.gateway?.portals?.permanent,
    managedTailscale: Boolean(managedTailscaleMode),
    gatewayOrigins: [
      params.cfg.gateway?.publicOrigin,
      ...(params.cfg.gateway?.controlUi?.allowedOrigins ?? []),
    ].filter((origin): origin is string => Boolean(origin)),
    ...(params.gatewayTls?.enabled ? { tlsOptions: params.gatewayTls.tlsOptions } : {}),
  });
  const reportUnattributableProxy = createGatewayUnattributableProxyReporter(params.log);
  let controlUiUpgradeHandler: ReturnType<typeof attachGatewayUpgradeHandler> | undefined;
  const createGatewayListener = (
    ingressTransport: GatewayIngressTransport,
    tlsOptions: GatewayTlsRuntime["tlsOptions"] | undefined,
    testListener?: HttpServer,
  ): HttpServer => {
    const httpServer = createGatewayHttpServer({
      testListener,
      clients: params.clients,
      controlUiEnabled: params.controlUiEnabled,
      controlUiBasePath: params.controlUiBasePath,
      controlUiRoot: params.controlUiRoot,
      openAiChatCompletionsEnabled: params.openAiChatCompletionsEnabled,
      openResponsesEnabled: params.openResponsesEnabled,
      handleWatchNodeRequest: params.handleWatchNodeRequest,
      handleHooksRequest,
      handleMcpOAuthCallbackRequest,
      handlePluginRequest,
      shouldEnforcePluginGatewayAuth,
      isPluginAuthenticatedRoute,
      resolvePluginNodeCapabilityRoute,
      resolvedAuth: params.resolvedAuth,
      getResolvedAuth: params.getResolvedAuth,
      rateLimiter: params.rateLimiter,
      joinRateLimiter: params.joinRateLimiter,
      handleNodeWorkerBundleTransferRequest: params.handleNodeWorkerBundleTransferRequest,
      handleWorkerBootstrapArtifactTransferRequest:
        params.handleWorkerBootstrapArtifactTransferRequest,
      handleNodeWorkspaceTransferRequest: params.handleNodeWorkspaceTransferRequest,
      getReadiness: params.getReadiness,
      getStartup: params.getStartup,
      getRuntimeConfig: loadRuntimeConfig,
      getGatewayRequestContext: params.getGatewayRequestContext,
      waitForRequestRuntime: params.waitForRequestRuntime,
      isRequestRuntimeReady: params.isRequestRuntimeReady,
      isStartupPluginRuntimeReady: params.isStartupPluginRuntimeReady,
      isChannelAutostartSuppressed: params.isChannelAutostartSuppressed,
      httpRequestLifetime: params.httpRequestLifetime,
      isTerminalEnabled: params.isTerminalEnabled,
      tlsOptions,
      ingressTransport,
      reportUnattributableProxy,
    });
    const upgradeHandler = attachGatewayUpgradeHandler({
      httpServer,
      controlUiBasePath: params.controlUiBasePath,
      wss,
      handlePluginUpgrade,
      shouldEnforcePluginGatewayAuth,
      isPluginAuthenticatedRoute,
      resolvePluginNodeCapabilityRoute,
      clients: params.clients,
      preauthConnectionBudget,
      resolvedAuth: params.resolvedAuth,
      getResolvedAuth: params.getResolvedAuth,
      rateLimiter: params.rateLimiter,
      publicRateLimiter: params.joinRateLimiter,
      workerIngressEnabled: params.workerIngressEnabled,
      log: params.log,
      desktopSessionRegistry: params.desktopSessionRegistry,
      nodeDesktopStreamBroker: params.nodeDesktopStreamBroker,
      getGatewayRequestContext: params.getGatewayRequestContext,
      waitForRequestRuntime: params.waitForRequestRuntime,
      isStartupPending: params.isStartupPending,
      ingressTransport,
      reportUnattributableProxy,
    });
    if (ingressTransport.kind === "ordinary") {
      controlUiUpgradeHandler ??= upgradeHandler;
    }
    return httpServer;
  };
  for (const host of bindHosts) {
    const httpServer = createGatewayListener(
      { kind: "ordinary" },
      params.gatewayTls?.enabled ? params.gatewayTls.tlsOptions : undefined,
      host === params.bindHost ? params.testListener : undefined,
    );
    gatewayHttpServers.push(httpServer);
    httpServers.push(httpServer);
  }
  const tailscaleHttpServer = managedTailscaleMode
    ? createGatewayListener({ kind: "managed-tailscale", mode: managedTailscaleMode }, undefined)
    : undefined;
  if (tailscaleHttpServer) {
    httpServers.push(tailscaleHttpServer);
  }
  let tailscaleIngressEndpoint: GatewayTailscaleIngressEndpoint | undefined;
  const httpServer = gatewayHttpServers[0];
  if (!httpServer) {
    throw new Error("Gateway HTTP server failed to start");
  }
  if (params.getGatewayRequestContext && controlUiUpgradeHandler) {
    const gatewayLifetime = getGatewayContextLifetime(params.getGatewayRequestContext).signal;
    const requestLifetime = params.httpRequestLifetime?.requestEntryLifetime;
    bindGatewayControlUiIngressHost(params.getGatewayRequestContext, {
      resolveGatewayContext: params.getGatewayRequestContext,
      controlUiBasePath: params.controlUiBasePath,
      getResolvedAuth: params.getResolvedAuth,
      getRuntimeConfig: loadRuntimeConfig,
      handleRequest: getGatewayHttpRequestHandler(httpServer),
      handleUpgrade: controlUiUpgradeHandler,
      handleSandboxRequest: createSandboxHostHttpRequestHandler({ clients: params.clients }),
      admissionSignal: requestLifetime?.signal ?? gatewayLifetime,
      signal: requestLifetime
        ? AbortSignal.any([gatewayLifetime, requestLifetime.retainedSignal])
        : gatewayLifetime,
    });
  }
  let mcpAppSandboxPort: number | undefined;
  let sandboxHostStartPromise: Promise<number> | null = null;
  let startListeningPromise: Promise<void> | null = null;
  let startListeningComplete = false;
  const startSandboxHost = async (): Promise<number> => {
    if (params.updateCanary) {
      throw new Error("Sandbox host is disabled during update validation");
    }
    if (sandboxHostStartPromise) {
      return await sandboxHostStartPromise;
    }
    sandboxHostStartPromise = (async () => {
      if (httpBindHosts.length === 0) {
        throw new Error("Gateway listener must start before the sandbox host");
      }
      const sandboxPort = resolveSandboxHostPort(params.port, params.cfg.mcp?.apps?.sandboxPort);
      const sandboxServers = bindHosts.map(() =>
        createSandboxHostHttpServer(
          params.gatewayTls?.enabled ? params.gatewayTls.tlsOptions : undefined,
          { clients: params.clients },
        ),
      );
      httpServers.push(...sandboxServers);
      try {
        for (const host of httpBindHosts) {
          const index = bindHosts.indexOf(host);
          const server = sandboxServers[index];
          if (!server) {
            throw new Error(`Missing sandbox host HTTP server for bind host ${host}`);
          }
          await listenGatewayHttpServer({
            httpServer: server,
            bindHost: host,
            port: sandboxPort,
            retryEaddrinuse: false,
            serviceName: "MCP App sandbox",
            endpointScheme: params.gatewayTls?.enabled ? "https" : "http",
          });
        }
      } catch (error) {
        await closeHttpServers(sandboxServers);
        for (const server of sandboxServers) {
          const index = httpServers.indexOf(server);
          if (index >= 0) {
            httpServers.splice(index, 1);
          }
        }
        throw error;
      }
      mcpAppSandboxPort = sandboxPort;
      return sandboxPort;
    })();
    const startAttempt = sandboxHostStartPromise;
    void startAttempt.catch(() => {
      if (sandboxHostStartPromise === startAttempt) {
        sandboxHostStartPromise = null;
      }
    });
    return await startAttempt;
  };
  const ensureSandboxHostPort = async (): Promise<number> => {
    if (!startListeningComplete) {
      if (!startListeningPromise) {
        throw new Error("Gateway listener must start before the sandbox host");
      }
      await startListeningPromise;
    }
    return await startSandboxHost();
  };
  const startListening = async (): Promise<void> => {
    if (startListeningPromise) {
      await startListeningPromise;
      return;
    }
    startListeningPromise = (async () => {
      if (tailscaleHttpServer) {
        await listenGatewayHttpServer({
          httpServer: tailscaleHttpServer,
          bindHost: "127.0.0.1",
          port: 0,
          retryEaddrinuse: false,
          serviceName: "Tailscale gateway ingress",
        });
        const address = tailscaleHttpServer.address();
        if (!address || typeof address === "string") {
          throw new Error("Tailscale gateway ingress failed to resolve its loopback port");
        }
        tailscaleIngressEndpoint = { host: "127.0.0.1", port: address.port };
        let sandboxTargetPort: number | undefined;
        const sandbox =
          managedTailscaleMode === "serve"
            ? async () => {
                const httpsPort = resolveSandboxHostPort(
                  params.port,
                  params.cfg.mcp?.apps?.sandboxPort,
                );
                if (sandboxTargetPort === undefined) {
                  const server = createSandboxHostHttpServer(undefined, {
                    clients: params.clients,
                  });
                  await listenGatewayHttpServer({
                    httpServer: server,
                    bindHost: "127.0.0.1",
                    port: 0,
                    retryEaddrinuse: false,
                    serviceName: "Tailscale sandbox ingress",
                  });
                  httpServers.push(server);
                  const sandboxAddress = server.address();
                  if (!sandboxAddress || typeof sandboxAddress === "string") {
                    throw new Error(
                      "Tailscale sandbox ingress failed to resolve its loopback port",
                    );
                  }
                  sandboxTargetPort = sandboxAddress.port;
                }
                return { targetPort: sandboxTargetPort, httpsPort };
              }
            : undefined;
        await params.prepareManagedTailscaleIngress?.(
          tailscaleIngressEndpoint,
          sandbox,
          !params.cfg.mcp?.apps?.sandboxOrigin,
        );
      }
      const requiredAlias =
        params.bindHost !== "127.0.0.1" && bindHosts.includes("127.0.0.1")
          ? "127.0.0.1"
          : undefined;
      const listenOrder = requiredAlias
        ? [requiredAlias, ...bindHosts.filter((host) => host !== requiredAlias)]
        : bindHosts;
      const boundHosts = new Set<string>();
      for (const host of listenOrder) {
        const index = bindHosts.indexOf(host);
        const server = gatewayHttpServers[index];
        if (!server) {
          throw new Error(`Missing gateway HTTP server for bind host ${host}`);
        }
        const requiredLoopbackAlias = host === requiredAlias;
        try {
          if (server !== params.testListener) {
            await listenGatewayHttpServer({
              httpServer: server,
              bindHost: host,
              port: params.port,
              retryEaddrinuse: !requiredLoopbackAlias,
            });
          }
          boundHosts.add(host);
        } catch (err) {
          if (host === bindHosts[0] || requiredLoopbackAlias) {
            throw err;
          }
          params.log.warn(
            `gateway: failed to bind loopback alias ${host}:${params.port} (${String(err)})`,
          );
        }
      }
      httpBindHosts.push(...bindHosts.filter((host) => boundHosts.has(host)));
      if (httpBindHosts.length === 0) {
        throw new Error("Gateway HTTP server failed to start");
      }
      params.onListening?.();
      if (!params.updateCanary) {
        await portalService.startIngress();
      }
      if (!params.updateCanary && params.cfg.mcp?.apps?.enabled === true) {
        await startSandboxHost();
      }
      if (!params.updateCanary) {
        startPluginLegacyListeners({
          gatewayServer: httpServer,
          httpServers,
          getRegistry: resolvePluginRouteRegistry,
          warn: (message) => params.logPlugins.warn(message),
        });
      }
      startListeningComplete = true;
    })();
    await startListeningPromise;
  };
  return {
    httpServer,
    httpServers,
    httpBindHosts,
    startListening,
    wss,
    preauthConnectionBudget,
    portalService,
    startPermanentPortals: (onChanged) =>
      portalService.startPermanent({ onChanged, warn: (message) => params.log.warn(message) }),
    getTailscaleIngressEndpoint: () => tailscaleIngressEndpoint,
    getMcpAppSandboxPort: () => mcpAppSandboxPort,
    ensureSandboxHostPort,
    dispatchHookAgentTurn: async (pluginId, hookParams) =>
      await (await getHookDispatcher()).dispatchHookAgentTurn(hookParams, pluginId),
  };
}

function createPortalServiceForTransport(
  options: Parameters<typeof createGatewayPortalService>[0],
): ReturnType<typeof createGatewayPortalService> {
  if (
    gatewaySubsystems.portals &&
    (options.ingress || Object.keys(options.permanent ?? {}).length > 0)
  ) {
    return createGatewayPortalService(options);
  }
  let service: GatewayPortalService | undefined;
  let closed = !gatewaySubsystems.portals;
  return {
    startIngress: () => Promise.resolve(),
    startPermanent: () => undefined,
    isPermanentPort: () => false,
    listClosedPermanent: () => [],
    list: () => service?.list() ?? [],
    listWorkerPortals: (...args) => service?.listWorkerPortals(...args) ?? [],
    async open(input) {
      if (closed && !service) {
        await input.onClose?.();
        throw new Error("portals unavailable");
      }
      service ??= createGatewayPortalService(options);
      return service.open(input);
    },
    async close(id, assertCurrent) {
      if (!service) {
        assertCurrent?.();
        return;
      }
      await service.close(id, assertCurrent);
    },
    async closeWorkerPortals(...args) {
      await service?.closeWorkerPortals(...args);
    },
    async closeAll() {
      closed = true;
      await service?.closeAll();
    },
  };
}
