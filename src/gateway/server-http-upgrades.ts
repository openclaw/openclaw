import type { IncomingMessage, Server as HttpServer } from "node:http";
import type { Duplex } from "node:stream";
import type { WebSocketServer } from "ws";
import { getRuntimeConfig } from "../config/io.js";
import {
  createDiagnosticTraceContext,
  runWithDiagnosticTraceContext,
} from "../infra/diagnostic-trace-context.js";
import { isGatewaySuspendControlAvailable } from "../infra/gateway-suspend-coordinator.js";
import { runHttpConnectionRequest } from "../infra/http-request-lifecycle.js";
import {
  getGatewaySuspendAdmissionPhase,
  isGatewayRestartDraining,
  isGatewayWorkAdmissionClosed,
} from "../process/gateway-work-admission.js";
import {
  NODE_DESKTOP_ATTACH_PATH,
  NODE_PORTAL_ATTACH_PATH,
} from "../shared/node-desktop-stream.js";
import { rejectWebSocketUpgrade } from "../shared/websocket-upgrade-reject.js";
import { AUTH_RATE_LIMIT_SCOPE_WORKER_ADMISSION, type AuthRateLimiter } from "./auth-rate-limit.js";
import type { GatewayAuthResult, ResolvedGatewayAuth } from "./auth.js";
import type { NodeDesktopStreamBroker } from "./desktop/node-stream-broker.js";
import type { DesktopSessionRegistry } from "./desktop/session-registry.js";
import { classifyWorkerGatewayPath } from "./gateway-http-route-contracts.js";
import type { AuthorizedGatewayHttpRequest } from "./http-auth-utils.js";
import {
  assertRemoteControlUiIngressCurrent,
  getRemoteControlUiIngressContext,
  markGatewayIngressTransport,
  prepareGatewayIngressAttribution,
  readGatewayIngressTransport,
  readPreparedGatewayIngressAttribution,
  PROXY_ATTRIBUTION_GUIDANCE,
  PROXY_ATTRIBUTION_REQUIRED_REASON,
  type GatewayIngressTransport,
  type GatewayUnattributableProxyReporter,
} from "./ingress-attribution.js";
import { normalizePluginNodeCapabilityScopedUrl } from "./plugin-node-capability.js";
import {
  getHttpAuthUtilsModule,
  getPluginNodeCapabilityAuthModule,
  getPluginRouteRuntimeScopesModule,
} from "./server-http-modules.js";
import {
  getCachedPluginGatewayAuthBypassPaths,
  shouldEnforceDefaultPluginGatewayAuth,
  type ResolvePluginNodeCapabilityRoute,
} from "./server-http-plugin-auth.js";
import type { GatewayRequestContext } from "./server-methods/types.js";
import { rejectGatewayUpgradeServiceUnavailable } from "./server/http-work-admission.js";
import type { PluginHttpUpgradeHandler } from "./server/plugins-http.js";
import { resolvePluginRoutePathContext } from "./server/plugins-http/path-context.js";
import type { PluginRoutePathContext } from "./server/plugins-http/path-context.js";
import type { PreauthConnectionBudget } from "./server/preauth-connection-budget.js";
import { markPublicWorkerIngress } from "./server/public-worker-ingress-context.js";
import { createGatewayTakeoverUpgrade } from "./server/ws-takeover.js";
import {
  GATEWAY_WS_CONNECTION_KIND_PROPERTY,
  type GatewayIngressWebSocket,
  type GatewayWsClient,
} from "./server/ws-types.js";

function rejectUpgradeAuth(socket: Pick<Duplex, "end" | "destroy">, auth: GatewayAuthResult) {
  if (auth.rateLimited) {
    const retryAfterSeconds =
      auth.retryAfterMs && auth.retryAfterMs > 0 ? Math.ceil(auth.retryAfterMs / 1000) : undefined;
    const body = JSON.stringify({
      error: {
        message: "Too many failed authentication attempts. Please try again later.",
        type: "rate_limited",
      },
    });
    rejectWebSocketUpgrade(socket, {
      status: 429,
      body: { contentType: "application/json; charset=utf-8", text: body },
      headers: retryAfterSeconds ? { "Retry-After": String(retryAfterSeconds) } : undefined,
    });
    return;
  }
  if (auth.reason === PROXY_ATTRIBUTION_REQUIRED_REASON) {
    const body = JSON.stringify({
      error: {
        message: `Proxy client attribution is required. ${PROXY_ATTRIBUTION_GUIDANCE}`,
        type: PROXY_ATTRIBUTION_REQUIRED_REASON,
      },
    });
    rejectWebSocketUpgrade(socket, {
      status: 403,
      body: { contentType: "application/json; charset=utf-8", text: body },
    });
    return;
  }
  rejectWebSocketUpgrade(socket, { status: 401 });
}

const upgradeWithTakeover = createGatewayTakeoverUpgrade();

function handleBudgetedGatewayWebSocketUpgrade(params: {
  req: IncomingMessage;
  socket: import("node:stream").Duplex;
  head: Buffer;
  wss: WebSocketServer;
  preauthConnectionBudget: PreauthConnectionBudget;
  preauthBudgetKey: string | undefined;
  ingressName: "Gateway" | "Worker";
  isStartupPending?: () => boolean;
  prepareSocket?: (socket: GatewayIngressWebSocket) => void;
}): void {
  const { req, socket, head, wss, preauthConnectionBudget, preauthBudgetKey, ingressName } = params;
  const allowsRestartStartupPreauth =
    ingressName === "Gateway" &&
    isGatewayRestartDraining() &&
    getGatewaySuspendAdmissionPhase() === "accepting" &&
    params.isStartupPending?.() === true;
  if (
    isGatewayWorkAdmissionClosed() &&
    !allowsRestartStartupPreauth &&
    (ingressName === "Worker" || !isGatewaySuspendControlAvailable())
  ) {
    rejectGatewayUpgradeServiceUnavailable(socket, `${ingressName} websocket admission closed`);
    return;
  }
  if (wss.listenerCount("connection") === 0) {
    rejectGatewayUpgradeServiceUnavailable(socket, `${ingressName} websocket handlers unavailable`);
    return;
  }
  if (!preauthConnectionBudget.acquire(preauthBudgetKey)) {
    rejectGatewayUpgradeServiceUnavailable(socket, "Too many unauthenticated sockets");
    return;
  }

  let budgetTransferred = false;
  // The upgrade owns its budget until the connection handler explicitly claims the socket.
  const releaseUpgradeBudget = () => {
    if (!budgetTransferred) {
      budgetTransferred = true;
      preauthConnectionBudget.release(preauthBudgetKey);
    }
  };
  socket.once("close", releaseUpgradeBudget);
  try {
    // Skip compression on direct-local ingress. Loopback proxies may still serve
    // remote clients, so use the ingress owner's prepared attribution.
    if (readPreparedGatewayIngressAttribution(req)?.kind === "direct-local") {
      delete req.headers["sec-websocket-extensions"];
    }
    const takeoverEnabled =
      ingressName === "Gateway" && process.env.OPENCLAW_EXPERIMENTAL_WS_TAKEOVER === "1";
    upgradeWithTakeover(wss, req, socket, head, takeoverEnabled, (ws) => {
      const ingressSocket = ws as GatewayIngressWebSocket;
      ingressSocket["__openclawPreauthBudgetKey"] = preauthBudgetKey;
      params.prepareSocket?.(ingressSocket);
      wss.emit("connection", ws, req);
      if (ingressSocket["__openclawPreauthBudgetClaimed"]) {
        budgetTransferred = true;
        socket.off("close", releaseUpgradeBudget);
      }
    });
  } catch (error) {
    socket.off("close", releaseUpgradeBudget);
    releaseUpgradeBudget();
    throw error;
  }
}

/** Physical and virtual transports share upgrade admission and route ownership. */
export function attachGatewayUpgradeHandler(opts: {
  httpServer: HttpServer;
  wss: WebSocketServer;
  handlePluginUpgrade?: PluginHttpUpgradeHandler;
  shouldEnforcePluginGatewayAuth?: (pathContext: PluginRoutePathContext) => boolean;
  isPluginAuthenticatedRoute?: (pathContext: PluginRoutePathContext) => boolean;
  resolvePluginNodeCapabilityRoute?: ResolvePluginNodeCapabilityRoute;
  clients: Set<GatewayWsClient>;
  preauthConnectionBudget: PreauthConnectionBudget;
  resolvedAuth: ResolvedGatewayAuth;
  getResolvedAuth?: () => ResolvedGatewayAuth;
  /** Optional rate limiter for auth brute-force protection. */
  rateLimiter?: AuthRateLimiter;
  /** Strict public-ingress limiter; loopback is never exempt. */
  publicRateLimiter?: AuthRateLimiter;
  workerIngressEnabled?: boolean;
  /** Optional logger for error diagnostics. */
  log?: { warn: (msg: string) => void };
  desktopSessionRegistry?: DesktopSessionRegistry;
  nodeDesktopStreamBroker?: NodeDesktopStreamBroker;
  getGatewayRequestContext?: () => GatewayRequestContext | undefined;
  waitForRequestRuntime?: () => Promise<void>;
  isStartupPending?: () => boolean;
  ingressTransport?: GatewayIngressTransport;
  reportUnattributableProxy?: GatewayUnattributableProxyReporter;
  controlUiBasePath?: string;
}) {
  const {
    wss,
    handlePluginUpgrade,
    shouldEnforcePluginGatewayAuth,
    resolvePluginNodeCapabilityRoute,
    clients,
    preauthConnectionBudget,
    resolvedAuth,
    rateLimiter,
    publicRateLimiter,
    workerIngressEnabled,
    log,
  } = opts;
  const getResolvedAuth = opts.getResolvedAuth ?? (() => resolvedAuth);
  const handle = async (req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> => {
    // Node releases socket errors before routing can await a plugin or authenticate.
    socket.once("error", () => socket.destroy());
    const remoteIngress = getRemoteControlUiIngressContext(req);
    // Listener-owned pre-handlers (remote Control UI, OpenClaw ID tunnel) assign first.
    if (!readGatewayIngressTransport(req)) {
      markGatewayIngressTransport(req, opts.ingressTransport ?? { kind: "ordinary" });
    }
    const handleUpgrade = async () => {
      await opts.waitForRequestRuntime?.();
      const configSnapshot = getRuntimeConfig();
      assertRemoteControlUiIngressCurrent(remoteIngress);
      if (remoteIngress) {
        const path = URL.parse(req.url ?? "/", remoteIngress.publicOrigin)?.pathname;
        const basePath = opts.controlUiBasePath ?? "";
        const mainPath = basePath || "/";
        if (
          req.headers.origin !== remoteIngress.publicOrigin ||
          !path ||
          ![mainPath, "/desktop/observe", "/desktop/audio", "/browser/screencast"].includes(path)
        ) {
          rejectWebSocketUpgrade(socket, { status: 403 });
          return;
        }
      }
      const trustedProxies = configSnapshot.gateway?.trustedProxies ?? [];
      const allowRealIpFallback = configSnapshot.gateway?.allowRealIpFallback === true;
      const ingressAttribution = prepareGatewayIngressAttribution({
        req,
        trustedProxies,
        trustedProxy: getResolvedAuth().trustedProxy,
        allowRealIpFallback,
      });
      const requestClientIp =
        ingressAttribution.kind === "unattributable-proxy"
          ? ingressAttribution.remoteAddress
          : ingressAttribution.clientIp;
      const preauthBudgetKey =
        ingressAttribution.kind === "remote-forwarded"
          ? ingressAttribution.rateLimit.subject.key
          : requestClientIp;
      const originalRequestPath = URL.parse(req.url ?? "/", "http://localhost")?.pathname;
      const originalWorkerGatewayRoute = originalRequestPath
        ? classifyWorkerGatewayPath(originalRequestPath)
        : "outside";
      if (
        originalWorkerGatewayRoute !== "outside" &&
        ingressAttribution.kind === "unattributable-proxy"
      ) {
        opts.reportUnattributableProxy?.(ingressAttribution);
        rejectUpgradeAuth(socket, { ok: false, reason: ingressAttribution.reason });
        return;
      }
      if (originalWorkerGatewayRoute === "worker" && !workerIngressEnabled) {
        rejectGatewayUpgradeServiceUnavailable(socket, "Worker websocket ingress unavailable");
        return;
      }
      if (originalWorkerGatewayRoute === "worker") {
        const rateCheck = publicRateLimiter?.check(
          requestClientIp,
          AUTH_RATE_LIMIT_SCOPE_WORKER_ADMISSION,
        );
        if (rateCheck && !rateCheck.allowed) {
          rejectUpgradeAuth(socket, {
            ok: false,
            reason: "rate_limited",
            rateLimited: true,
            retryAfterMs: rateCheck.retryAfterMs,
          });
          return;
        }
        try {
          handleBudgetedGatewayWebSocketUpgrade({
            req,
            socket,
            head,
            wss,
            preauthConnectionBudget,
            preauthBudgetKey: requestClientIp,
            ingressName: "Worker",
            prepareSocket: (workerSocket) => {
              workerSocket[GATEWAY_WS_CONNECTION_KIND_PROPERTY] = "worker";
              markPublicWorkerIngress(workerSocket, {
                clientIp: requestClientIp,
                rateLimiter: publicRateLimiter,
              });
            },
          });
        } catch {
          throw new Error("public worker websocket upgrade failed");
        }
        return;
      }
      if (originalWorkerGatewayRoute !== "outside") {
        rejectWebSocketUpgrade(socket, { status: 404 });
        return;
      }
      const scopedNodeCapability = normalizePluginNodeCapabilityScopedUrl(req.url ?? "/");
      if (scopedNodeCapability.malformedScopedPath) {
        rejectWebSocketUpgrade(socket, { status: scopedNodeCapability.scopedPath ? 400 : 401 });
        return;
      }
      if (scopedNodeCapability.rewrittenUrl) {
        req.url = scopedNodeCapability.rewrittenUrl;
      }
      const resolvedAuthLocal = getResolvedAuth();
      const requestPath = scopedNodeCapability.pathname;
      const pathContext = resolvePluginRoutePathContext(requestPath);
      const workerGatewayRoute = classifyWorkerGatewayPath(requestPath);
      if (workerGatewayRoute !== "outside") {
        rejectWebSocketUpgrade(socket, { status: 404 });
        return;
      }
      const nodeCapability = resolvePluginNodeCapabilityRoute?.(pathContext);
      if (ingressAttribution.kind === "unattributable-proxy") {
        opts.reportUnattributableProxy?.(ingressAttribution);
        if (nodeCapability || !opts.isPluginAuthenticatedRoute?.(pathContext)) {
          rejectUpgradeAuth(socket, { ok: false, reason: ingressAttribution.reason });
          return;
        }
      }
      if (nodeCapability) {
        // Node-capability WebSocket upgrades authenticate before plugin upgrade dispatch so
        // plugin handlers never receive unauthorized scoped capability sockets.
        const { authorizePluginNodeCapabilityRequest } = await getPluginNodeCapabilityAuthModule();
        const ok = await authorizePluginNodeCapabilityRequest({
          req,
          auth: resolvedAuthLocal,
          trustedProxies,
          allowRealIpFallback,
          clients,
          nodeCapability,
          capability: scopedNodeCapability.capability,
          malformedScopedPath: scopedNodeCapability.malformedScopedPath,
          rateLimiter,
        });
        if (!ok.ok) {
          rejectUpgradeAuth(socket, ok);
          return;
        }
      }
      if (handlePluginUpgrade && (!remoteIngress || requestPath === "/browser/screencast")) {
        let pluginGatewayAuthSatisfied = false;
        let pluginGatewayRequestAuth: AuthorizedGatewayHttpRequest | undefined;
        let pluginGatewayRequestOperatorScopes: string[] | undefined;
        const enforcePluginGatewayAuth = (
          shouldEnforcePluginGatewayAuth ?? shouldEnforceDefaultPluginGatewayAuth
        )(pathContext);
        if (
          enforcePluginGatewayAuth &&
          !(await getCachedPluginGatewayAuthBypassPaths(configSnapshot)).has(requestPath)
        ) {
          const { checkGatewayHttpRequestAuth } = await getHttpAuthUtilsModule();
          const authCheck = await checkGatewayHttpRequestAuth({
            req,
            auth: resolvedAuthLocal,
            trustedProxies,
            allowRealIpFallback,
            rateLimiter,
            cfg: configSnapshot,
            getRuntimeConfig,
            getResolvedAuth,
          });
          if (!authCheck.ok) {
            rejectUpgradeAuth(socket, authCheck.authResult);
            return;
          }
          pluginGatewayAuthSatisfied = true;
          pluginGatewayRequestAuth = authCheck.requestAuth;
          const { resolvePluginRouteRuntimeOperatorScopes } =
            await getPluginRouteRuntimeScopesModule();
          pluginGatewayRequestOperatorScopes = resolvePluginRouteRuntimeOperatorScopes(
            req,
            authCheck.requestAuth,
          );
        }
        assertRemoteControlUiIngressCurrent(remoteIngress);
        if (
          await handlePluginUpgrade(req, socket, head, pathContext, {
            gatewayAuthSatisfied: pluginGatewayAuthSatisfied,
            gatewayRequestAuth: pluginGatewayRequestAuth,
            gatewayRequestOperatorScopes: pluginGatewayRequestOperatorScopes,
            gatewayRequestClientIp: requestClientIp,
          })
        ) {
          return;
        }
      }
      if (ingressAttribution.kind === "unattributable-proxy") {
        rejectUpgradeAuth(socket, { ok: false, reason: ingressAttribution.reason });
        return;
      }
      if (requestPath === "/desktop/observe" || requestPath === "/desktop/audio") {
        if (!opts.desktopSessionRegistry) {
          rejectGatewayUpgradeServiceUnavailable(socket, "desktop observe unavailable");
          return;
        }
        // Desktop observers are long-lived Gateway sockets, so they obey the same
        // suspension/restart admission boundary as core upgrades. Without this a
        // drained Gateway would keep accepting new desktop streams.
        if (isGatewayWorkAdmissionClosed()) {
          rejectGatewayUpgradeServiceUnavailable(socket, "Gateway websocket admission closed");
          return;
        }
        if (requestPath === "/desktop/audio") {
          const { handleDesktopAudioUpgrade } = await import("./desktop/audio-bridge.js");
          assertRemoteControlUiIngressCurrent(remoteIngress);
          handleDesktopAudioUpgrade(req, socket, head);
          return;
        }
        const { handleDesktopObserveUpgrade } = await import("./desktop/observe-bridge.js");
        assertRemoteControlUiIngressCurrent(remoteIngress);
        handleDesktopObserveUpgrade(req, socket, head, {
          registry: opts.desktopSessionRegistry,
        });
        return;
      }
      if (requestPath === NODE_DESKTOP_ATTACH_PATH || requestPath === NODE_PORTAL_ATTACH_PATH) {
        const context = opts.getGatewayRequestContext?.();
        if (!opts.nodeDesktopStreamBroker || !context) {
          const feature = requestPath === NODE_DESKTOP_ATTACH_PATH ? "desktop" : "portal";
          rejectGatewayUpgradeServiceUnavailable(socket, `node ${feature} attach unavailable`);
          return;
        }
        if (isGatewayWorkAdmissionClosed()) {
          rejectGatewayUpgradeServiceUnavailable(socket, "Gateway websocket admission closed");
          return;
        }
        await opts.nodeDesktopStreamBroker.handleUpgrade(req, socket, head, context.nodeRegistry);
        return;
      }
      // Plugin-owned upgrade routes have already had the opportunity to claim the socket.
      // Core Gateway control connections remain reachable throughout a held suspension.
      assertRemoteControlUiIngressCurrent(remoteIngress);
      if (remoteIngress && requestPath !== (opts.controlUiBasePath || "/")) {
        rejectWebSocketUpgrade(socket, { status: 404 });
        return;
      }
      try {
        handleBudgetedGatewayWebSocketUpgrade({
          req,
          socket,
          head,
          wss,
          preauthConnectionBudget,
          preauthBudgetKey,
          ingressName: "Gateway",
          isStartupPending: opts.isStartupPending,
        });
      } catch {
        throw new Error("gateway websocket upgrade failed");
      }
    };
    await runHttpConnectionRequest(
      req,
      () => runWithDiagnosticTraceContext(createDiagnosticTraceContext(), handleUpgrade),
      "upgrade",
    ).catch((err: unknown) => {
      const remoteAddress = (socket as { remoteAddress?: string }).remoteAddress ?? "unknown";
      const errorMessage = err instanceof Error ? err.message : String(err);
      log?.warn(`ws upgrade error from ${remoteAddress}: ${errorMessage}`);
      rejectWebSocketUpgrade(socket, {
        status: 503,
        headers: { "Cache-Control": "no-store", "Retry-After": "1" },
      });
    });
  };
  opts.httpServer.on("upgrade", (req, socket, head) => {
    void handle(req, socket, head);
  });
  return handle;
}
