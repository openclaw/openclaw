import type {
  PluginHttpRouteRegistration,
  PluginRegistry,
} from "../../../plugins/registry-types.js";
import {
  isProtectedPluginRoutePathFromContext,
  resolvePluginRoutePathContext,
  type PluginRoutePathContext,
} from "./path-context.js";
import { findMatchingPluginHttpRoutes } from "./route-match.js";

export function plainPluginRouteMatch(route: PluginHttpRouteRegistration, pathname: string) {
  const literalMatch =
    pathname === route.path ||
    (route.match === "prefix" &&
      pathname.startsWith(route.path.endsWith("/") ? route.path : `${route.path}/`));
  if (
    !literalMatch ||
    route.legacyListeners?.length ||
    route.source === "webhook" ||
    route.source?.endsWith("-webhook") ||
    !route.path.startsWith("/") ||
    /[?#]|:\/\//.test(route.path)
  ) {
    return undefined;
  }
  return route.match;
}

export function matchedPluginRoutesRequireGatewayAuth(
  routes: readonly Pick<PluginHttpRouteRegistration, "auth">[],
): boolean {
  return routes.some((route) => route.auth === "gateway");
}

function findRoutesOutsideProtectedPaths(
  registry: PluginRegistry,
  pathnameOrContext: string | PluginRoutePathContext,
  onGatewayMatch?: (match: "exact" | "prefix") => void,
) {
  const pathContext =
    typeof pathnameOrContext === "string"
      ? resolvePluginRoutePathContext(pathnameOrContext)
      : pathnameOrContext;
  const protectedPath =
    pathContext.malformedEncoding ||
    pathContext.decodePassLimitReached ||
    isProtectedPluginRoutePathFromContext(pathContext);
  if (protectedPath && !onGatewayMatch) {
    return undefined;
  }
  const routes = findMatchingPluginHttpRoutes(registry, pathContext);
  if (onGatewayMatch) {
    const match =
      routes.find((route) => route.auth === "gateway") ?? (protectedPath ? routes[0] : undefined);
    const plainMatch = match && plainPluginRouteMatch(match, pathContext.pathname);
    if (plainMatch) {
      onGatewayMatch(plainMatch);
    }
  }
  return protectedPath ? undefined : routes;
}

export function shouldEnforceGatewayAuthForPluginPath(
  registry: PluginRegistry,
  pathnameOrContext: string | PluginRoutePathContext,
  onMatch?: (match: "exact" | "prefix") => void,
): boolean {
  const routes = findRoutesOutsideProtectedPaths(registry, pathnameOrContext, onMatch);
  return routes === undefined || matchedPluginRoutesRequireGatewayAuth(routes);
}

export function isPluginAuthenticatedRoutePath(
  registry: PluginRegistry,
  pathnameOrContext: string | PluginRoutePathContext,
  onGatewayMatch?: (match: "exact" | "prefix") => void,
): boolean {
  const routes = findRoutesOutsideProtectedPaths(registry, pathnameOrContext, onGatewayMatch);
  return Boolean(routes?.length && routes.every((route) => route.auth === "plugin"));
}
