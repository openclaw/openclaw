import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import {
  GATEWAY_CLIENT_IDS,
  GATEWAY_CLIENT_MODES,
} from "../../../packages/gateway-protocol/src/client-info.js";
import { PROTOCOL_VERSION } from "../../../packages/gateway-protocol/src/index.js";
import { sendJson } from "../../infra/http-json.js";
import { GatewayRequestAuthorityExpiredError } from "../../infra/operator-authority-error.js";
import type { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  getWebhookLegacyListener,
  isLegacyPluginRouteHandoff,
  markPluginHttpRequestClientIp,
  permitsLegacyPluginRoute,
} from "../../plugins/http-legacy-listener.js";
import { getPluginHttpRouteCanonicalPath } from "../../plugins/http-path.js";
import { isPlainPluginHttpRoute } from "../../plugins/http-registry.js";
import {
  respondPluginHttpRouteHandoff,
  runPluginHttpRoute,
} from "../../plugins/http-route-owner.js";
import type { PluginHttpRouteRegistration, PluginRegistry } from "../../plugins/registry.js";
import { withPluginGatewayRequestAuthority } from "../../plugins/runtime/gateway-request-authority.js";
import type { withPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import {
  finishUnreportedWebSocketUpgrade,
  markWebSocketUpgradeAccepted,
  rejectWebSocketUpgrade,
} from "../../shared/websocket-upgrade-reject.js";
import { onUserProfilesChanged } from "../../state/user-profile-events.js";
import { respondControlUiPluginAuthCookieProbe } from "../control-ui-plugin-auth-cookie.js";
import { listControlUiPluginTabAuthGrants } from "../control-ui-plugin-tabs.js";
import { prepareGatewayRecipientProfile } from "../expected-profile.js";
import {
  finishFailedGatewayHttpResponse,
  finishGatewayHttpDatabaseAdmissionError,
} from "../http-common.js";
import { finishGatewayHttpAuthorityError } from "../http-request-authority.js";
import type { AuthorizedGatewayHttpRequest } from "../http-utils.js";
import {
  getRemoteControlUiIngressContext,
  assertRemoteControlUiIngressCurrent,
  hasCurrentRemoteControlUiIngress,
} from "../ingress-attribution.js";
import { hasCurrentGatewayOperatorAccess } from "../operator-access-policy.js";
import { stageGatewayHttpRoute } from "../server-http-trace.js";
import type { GatewayRequestContext, GatewayRequestOptions } from "../server-methods/types.js";
import type { RemoteControlUiIngressContext } from "./client-identity-types.js";
import {
  runWithGatewayHttpWorkAdmission,
  runWithGatewayUpgradeWorkAdmission,
} from "./http-work-admission.js";
import { resolvePluginRouteRuntimeOperatorScopes } from "./plugin-route-runtime-scopes.js";
import {
  resolvePluginRoutePathContext,
  type PluginRoutePathContext,
} from "./plugins-http/path-context.js";
import { matchedPluginRoutesRequireGatewayAuth } from "./plugins-http/route-auth.js";
import { findMatchingPluginHttpRoutes } from "./plugins-http/route-match.js";

export {
  isProtectedPluginRoutePathFromContext,
  resolvePluginRoutePathContext,
  type PluginRoutePathContext,
} from "./plugins-http/path-context.js";
export { findRegisteredPluginHttpRoute } from "./plugins-http/route-match.js";
export {
  isPluginAuthenticatedRoutePath,
  shouldEnforceGatewayAuthForPluginPath,
} from "./plugins-http/route-auth.js";

type SubsystemLogger = ReturnType<typeof createSubsystemLogger>;
type PluginRouteRuntimeScope = Parameters<typeof withPluginRuntimeGatewayRequestScope>[0];

function resolvePluginRoutePathContextForRequest(
  req: IncomingMessage,
  providedPathContext: PluginRoutePathContext | undefined,
): PluginRoutePathContext {
  if (providedPathContext) {
    return providedPathContext;
  }
  const url = new URL(req.url ?? "/", "http://localhost");
  return resolvePluginRoutePathContext(url.pathname);
}

function createPluginRouteRuntimeClient(
  scopes: readonly string[],
  clientIp: string | undefined,
  requestAuth?: AuthorizedGatewayHttpRequest,
  ingress?: RemoteControlUiIngressContext,
): GatewayRequestOptions["client"] {
  const principal = ingress?.resolvePrincipal();
  const authenticatedUserProfile = requestAuth?.authenticatedUserProfile;
  const operatorRoleActor = requestAuth?.operatorRoleActor;
  const operatorAccessAuthority = requestAuth?.operatorAccessAuthority;
  const openclawIdPrincipal = requestAuth?.openclawIdPrincipal;
  const operatorDeviceTokenIdentity = requestAuth?.operatorDeviceTokenIdentity;
  const client: NonNullable<GatewayRequestOptions["client"]> = {
    connId: `plugin-http:${clientIp ?? "unknown"}`,
    ...(clientIp ? { clientIp } : {}),
    ...(authenticatedUserProfile ? { authenticatedUserProfile } : {}),
    ...(operatorDeviceTokenIdentity ? { isDeviceTokenAuth: true } : {}),
    ...(ingress && principal
      ? {
          remoteControlUiIngress: ingress,
          preparedSessionProfile: principal.preparedSessionProfile,
        }
      : {}),
    ...(operatorRoleActor ||
    operatorAccessAuthority !== undefined ||
    principal ||
    openclawIdPrincipal ||
    operatorDeviceTokenIdentity
      ? {
          internal: {
            ...(operatorRoleActor ? { operatorRoleActor } : {}),
            ...(operatorAccessAuthority !== undefined ? { operatorAccessAuthority } : {}),
            ...(principal ? { remoteIngressPrincipal: principal } : {}),
            ...(openclawIdPrincipal ? { openclawIdPrincipal } : {}),
            ...(operatorDeviceTokenIdentity ? { operatorDeviceTokenIdentity } : {}),
          },
        }
      : {}),
    connect: {
      minProtocol: PROTOCOL_VERSION,
      maxProtocol: PROTOCOL_VERSION,
      client: {
        id: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT,
        version: "internal",
        platform: "node",
        mode: GATEWAY_CLIENT_MODES.BACKEND,
      },
      role: "operator",
      scopes: [...scopes],
    },
  };
  if (!principal) {
    prepareGatewayRecipientProfile(client);
  }
  return client;
}

async function withPluginRouteRuntimeScope<T>(
  scope: PluginRouteRuntimeScope,
  run: () => Promise<T>,
  auth: AuthorizedGatewayHttpRequest | undefined,
  isOpen: () => boolean,
): Promise<T> {
  const client = scope.client;
  const stop =
    client?.authenticatedUserProfile && !client.remoteControlUiIngress
      ? onUserProfilesChanged(() => prepareGatewayRecipientProfile(client))
      : undefined;
  try {
    return await withPluginGatewayRequestAuthority(
      scope,
      run,
      auth
        ? {
            personProfileId: auth.personProfileId,
            assertCurrent() {
              if (!isOpen()) {
                throw new GatewayRequestAuthorityExpiredError();
              }
              assertRemoteControlUiIngressCurrent(client?.remoteControlUiIngress);
            },
          }
        : undefined,
    );
  } finally {
    stop?.();
  }
}

function getMissingPluginRouteRuntimeContext(
  route: PluginHttpRouteRegistration,
  context: PluginRouteDispatchContext,
): "caller auth context" | "caller scope context" | undefined {
  if (route.auth !== "gateway") {
    return undefined;
  }
  if (route.gatewayRuntimeScopeSurface === "trusted-operator") {
    return context.gatewayRequestAuth ? undefined : "caller auth context";
  }
  return context.gatewayRequestOperatorScopes === undefined ? "caller scope context" : undefined;
}

function canRunPluginHttpRouteWithoutAdmission(route: PluginHttpRouteRegistration): boolean {
  return (
    route.auth === "gateway" &&
    route.gatewayRuntimeScopeSurface === "trusted-operator" &&
    route.gatewayMethodDispatchAllowed === true
  );
}

function createPluginRouteRuntimeScope(params: {
  registry: PluginRegistry;
  route: PluginHttpRouteRegistration;
  req: IncomingMessage;
  gatewayRequestContext?: GatewayRequestContext;
  gatewayRequestAuth?: AuthorizedGatewayHttpRequest;
  gatewayRequestOperatorScopes?: readonly string[];
  gatewayRequestClientIp?: string;
}): PluginRouteRuntimeScope {
  const ingress = getRemoteControlUiIngressContext(params.req);
  assertRemoteControlUiIngressCurrent(ingress);
  if (params.gatewayRequestClientIp) {
    markPluginHttpRequestClientIp(params.req, params.gatewayRequestClientIp);
  }
  const requestAuth = params.route.auth === "gateway" ? params.gatewayRequestAuth : undefined;
  const runtimeClient =
    params.route.auth === "gateway"
      ? createPluginRouteRuntimeClient(
          requestAuth?.controlUiPluginGrant
            ? params.gatewayRequestOperatorScopes!
            : params.route.gatewayRuntimeScopeSurface === "trusted-operator"
              ? resolvePluginRouteRuntimeOperatorScopes(
                  params.req,
                  requestAuth!,
                  "trusted-operator",
                )
              : params.gatewayRequestOperatorScopes!,
          params.gatewayRequestClientIp,
          requestAuth,
          ingress,
        )
      : undefined;
  const operatorAccessAuthority = runtimeClient?.internal?.operatorAccessAuthority;
  const hasCurrentClientAuthority = () =>
    hasCurrentRemoteControlUiIngress(ingress) &&
    requestAuth?.hasCurrentClientAuthority?.() !== false &&
    hasCurrentGatewayOperatorAccess(operatorAccessAuthority);
  return {
    pluginRegistry: params.registry,
    ...(ingress ? { revalidate: async () => assertRemoteControlUiIngressCurrent(ingress) } : {}),
    ...(requestAuth || operatorAccessAuthority || ingress ? { hasCurrentClientAuthority } : {}),
    ...(params.gatewayRequestContext ? { context: params.gatewayRequestContext } : {}),
    client: runtimeClient,
    ...(operatorAccessAuthority || ingress
      ? {
          signal: AbortSignal.any([
            ...(operatorAccessAuthority ? [operatorAccessAuthority.signal] : []),
            ...(ingress ? [ingress.signal] : []),
          ]),
        }
      : {}),
    isWebchatConnect: () => false,
    ...(params.route.pluginId ? { pluginId: params.route.pluginId } : {}),
    ...(params.route.source ? { pluginSource: params.route.source } : {}),
    ...(params.route.gatewayMethodDispatchAllowed === true
      ? { gatewayMethodDispatchAllowed: true }
      : {}),
  };
}

export type PluginRouteDispatchContext = {
  controlUiBasePath?: string;
  gatewayAuthSatisfied?: boolean;
  gatewayRequestAuth?: AuthorizedGatewayHttpRequest;
  gatewayRequestOperatorScopes?: readonly string[];
  gatewayRequestClientIp?: string;
};

export type PluginHttpRequestHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  pathContext?: PluginRoutePathContext,
  dispatchContext?: PluginRouteDispatchContext,
) => Promise<boolean>;

export type PluginHttpUpgradeHandler = (
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  pathContext?: PluginRoutePathContext,
  dispatchContext?: PluginRouteDispatchContext,
) => Promise<boolean>;

export function createGatewayPluginRequestHandler(params: {
  registry: PluginRegistry;
  getRouteRegistry?: () => PluginRegistry;
  log: SubsystemLogger;
  getGatewayRequestContext?: () => GatewayRequestContext | undefined;
}): PluginHttpRequestHandler {
  const { log } = params;
  return async (req, res, providedPathContext, dispatchContext) => {
    const registry = params.getRouteRegistry?.() ?? params.registry;
    const gatewayRequestContext = params.getGatewayRequestContext?.();
    const routes = registry.httpRoutes ?? [];
    if (routes.length === 0) {
      return false;
    }

    const legacyRequest = getWebhookLegacyListener(req) !== undefined;
    const pathContext = legacyRequest
      ? resolvePluginRoutePathContext(
          URL.parse(req.url ?? "/", "http://localhost")?.pathname ?? "/",
        )
      : resolvePluginRoutePathContextForRequest(req, providedPathContext);
    const ingress = getRemoteControlUiIngressContext(req);
    const remoteGrants = ingress
      ? listControlUiPluginTabAuthGrants(ingress.resolvePrincipal().scopes)
      : undefined;
    const matchedRoutes = findMatchingPluginHttpRoutes(registry, pathContext).filter(
      (route) =>
        permitsLegacyPluginRoute(req, route) &&
        (!remoteGrants ||
          remoteGrants.some(
            (grant) =>
              route.auth === "gateway" &&
              grant.pluginId === route.pluginId &&
              grant.path === route.path &&
              grant.match === route.match,
          )),
    );
    if (legacyRequest) {
      for (const route of routes) {
        if (permitsLegacyPluginRoute(req, route) && !matchedRoutes.includes(route)) {
          matchedRoutes.push(route);
        }
      }
    }
    if (matchedRoutes.length === 0) {
      const basePath = dispatchContext?.controlUiBasePath;
      const { pathname, canonicalPath } = pathContext;
      if (
        !legacyRequest &&
        !ingress &&
        !(basePath && (pathname === basePath || pathname.startsWith(`${basePath}/`))) &&
        routes.some(
          (route) =>
            route.jsonNotFoundForDescendants &&
            canonicalPath.startsWith(`${getPluginHttpRouteCanonicalPath(route)}/`),
        )
      ) {
        sendJson(res, 404, { error: "Not found" });
        return true;
      }
      return false;
    }
    const requiresGatewayAuth = matchedPluginRoutesRequireGatewayAuth(matchedRoutes);
    if (requiresGatewayAuth && dispatchContext?.gatewayAuthSatisfied !== true) {
      log.warn(`plugin http route blocked without gateway auth (${pathContext.canonicalPath})`);
      return false;
    }
    const firstGatewayRoute = matchedRoutes.find((route) => route.auth === "gateway");
    const presentedGatewayRequestAuth = dispatchContext?.gatewayRequestAuth;
    const presentedControlUiPluginGrants = presentedGatewayRequestAuth?.controlUiPluginGrants;
    const controlUiPluginGrant = presentedControlUiPluginGrants?.find(
      (grant) => grant.pluginId === firstGatewayRoute?.pluginId,
    );
    if (presentedControlUiPluginGrants && (!firstGatewayRoute || !controlUiPluginGrant)) {
      log.warn(
        `plugin http route blocked for mismatched control ui grant (${pathContext.canonicalPath})`,
      );
      res.statusCode = 401;
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.end("Unauthorized");
      return true;
    }
    const gatewayRequestAuth = controlUiPluginGrant
      ? {
          ...presentedGatewayRequestAuth!,
          controlUiPluginGrant,
        }
      : presentedGatewayRequestAuth;
    const gatewayRequestOperatorScopes = controlUiPluginGrant
      ? controlUiPluginGrant.scopes
      : dispatchContext?.gatewayRequestOperatorScopes;

    for (const route of matchedRoutes) {
      if (
        controlUiPluginGrant &&
        route.auth === "gateway" &&
        route.pluginId !== controlUiPluginGrant.pluginId
      ) {
        continue;
      }
      const missingRuntimeContext = getMissingPluginRouteRuntimeContext(route, {
        gatewayRequestAuth,
        gatewayRequestOperatorScopes,
      });
      if (missingRuntimeContext) {
        log.warn(
          `plugin http route blocked without ${missingRuntimeContext} (${pathContext.canonicalPath})`,
        );
        return false;
      }
    }

    if (controlUiPluginGrant && respondControlUiPluginAuthCookieProbe(req, res)) {
      return true;
    }

    for (const route of matchedRoutes) {
      if (
        controlUiPluginGrant &&
        route.auth === "gateway" &&
        route.pluginId !== controlUiPluginGrant.pluginId
      ) {
        continue;
      }
      try {
        const runRoute = async () => {
          if (isLegacyPluginRouteHandoff(req, route)) {
            return respondPluginHttpRouteHandoff(req, res);
          }
          if (!legacyRequest && isPlainPluginHttpRoute(route)) {
            stageGatewayHttpRoute(
              res,
              route.match === "prefix" ? "/{pluginRoute}/{path}" : "/{pluginRoute}",
            );
          }
          return (
            (await withPluginRouteRuntimeScope(
              createPluginRouteRuntimeScope({
                registry,
                route,
                req,
                gatewayRequestContext,
                gatewayRequestAuth,
                gatewayRequestOperatorScopes,
                gatewayRequestClientIp: dispatchContext?.gatewayRequestClientIp,
              }),
              async () =>
                runPluginHttpRoute(registry, route, route.handler, () => route.handler(req, res)),
              route.auth === "gateway" ? gatewayRequestAuth : undefined,
              () => !res.writableEnded && !res.destroyed,
            )) !== false
          );
        };
        const handled = canRunPluginHttpRouteWithoutAdmission(route)
          ? await runRoute()
          : await runWithGatewayHttpWorkAdmission(res, runRoute);
        if (handled) {
          return true;
        }
        stageGatewayHttpRoute(res, undefined);
      } catch (err) {
        if (
          finishGatewayHttpAuthorityError(res, err) ||
          finishGatewayHttpDatabaseAdmissionError(res, err)
        ) {
          return true;
        }
        log.warn(`plugin http route failed (${route.pluginId ?? "unknown"}): ${String(err)}`);
        if (legacyRequest) {
          res.destroy(err instanceof Error ? err : undefined);
        } else {
          finishFailedGatewayHttpResponse(res);
        }
        return true;
      }
    }
    return false;
  };
}

export function createGatewayPluginUpgradeHandler(params: {
  registry: PluginRegistry;
  getRouteRegistry?: () => PluginRegistry;
  log: SubsystemLogger;
  getGatewayRequestContext?: () => GatewayRequestContext | undefined;
}): PluginHttpUpgradeHandler {
  const { log } = params;
  return async (req, socket, head, providedPathContext, dispatchContext) => {
    const registry = params.getRouteRegistry?.() ?? params.registry;
    const gatewayRequestContext = params.getGatewayRequestContext?.();
    const routes = registry.httpRoutes ?? [];
    if (routes.length === 0) {
      return false;
    }

    const pathContext = resolvePluginRoutePathContextForRequest(req, providedPathContext);
    const matchedRoutes = findMatchingPluginHttpRoutes(registry, pathContext).filter(
      (route) => typeof route.handleUpgrade === "function",
    );
    if (matchedRoutes.length === 0) {
      return false;
    }
    const requiresGatewayAuth = matchedPluginRoutesRequireGatewayAuth(matchedRoutes);
    if (requiresGatewayAuth && dispatchContext?.gatewayAuthSatisfied !== true) {
      log.warn(`plugin http upgrade blocked without gateway auth (${pathContext.canonicalPath})`);
      rejectWebSocketUpgrade(socket, { status: 401 });
      return true;
    }
    const gatewayRequestAuth = dispatchContext?.gatewayRequestAuth;
    const gatewayRequestOperatorScopes = dispatchContext?.gatewayRequestOperatorScopes;

    for (const route of matchedRoutes) {
      const missingRuntimeContext = getMissingPluginRouteRuntimeContext(route, {
        gatewayRequestAuth,
        gatewayRequestOperatorScopes,
      });
      if (missingRuntimeContext) {
        log.warn(
          `plugin http upgrade blocked without ${missingRuntimeContext} (${pathContext.canonicalPath})`,
        );
        rejectWebSocketUpgrade(socket, { status: 401 });
        return true;
      }
    }

    const operatorAccessAuthority = requiresGatewayAuth
      ? gatewayRequestAuth?.operatorAccessAuthority
      : undefined;
    if (!hasCurrentGatewayOperatorAccess(operatorAccessAuthority)) {
      rejectWebSocketUpgrade(socket, { status: 401 });
      return true;
    }
    const releaseAccessListener = () => {
      operatorAccessAuthority?.signal.removeEventListener("abort", revokeAccess);
      socket.off("close", releaseAccessListener);
    };
    const revokeAccess = () => {
      releaseAccessListener();
      socket.destroy();
    };
    if (operatorAccessAuthority) {
      operatorAccessAuthority.signal.addEventListener("abort", revokeAccess, { once: true });
      socket.once("close", releaseAccessListener);
    }

    for (const route of matchedRoutes) {
      try {
        const handled = await runWithGatewayUpgradeWorkAdmission(
          socket,
          async () =>
            (await withPluginRouteRuntimeScope(
              createPluginRouteRuntimeScope({
                registry,
                route,
                req,
                gatewayRequestContext,
                gatewayRequestAuth,
                gatewayRequestOperatorScopes,
                gatewayRequestClientIp: dispatchContext?.gatewayRequestClientIp,
              }),
              async () => {
                const handleUpgrade = route.handleUpgrade!;
                return runPluginHttpRoute(registry, route, handleUpgrade, () =>
                  handleUpgrade(req, socket, head, () => markWebSocketUpgradeAccepted(socket)),
                );
              },
              route.auth === "gateway" ? gatewayRequestAuth : undefined,
              () => !socket.destroyed,
            )) !== false,
        );
        if (handled) {
          if (!route.reportsUpgradeAcceptance) {
            finishUnreportedWebSocketUpgrade(socket);
          }
          return true;
        }
      } catch (err) {
        log.warn(`plugin http upgrade failed (${route.pluginId ?? "unknown"}): ${String(err)}`);
        releaseAccessListener();
        if (
          !socket.destroyed &&
          !socket.writableEnded &&
          !socket.writableFinished &&
          socket.writableLength === 0 &&
          "bytesWritten" in socket &&
          socket.bytesWritten === 0
        ) {
          rejectWebSocketUpgrade(socket, { status: 503 });
        } else {
          socket.destroy();
        }
        return true;
      }
    }
    releaseAccessListener();
    return false;
  };
}
