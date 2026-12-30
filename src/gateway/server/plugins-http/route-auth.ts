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

export function matchedPluginRoutesRequireGatewayAuth(
  routes: readonly Pick<PluginHttpRouteRegistration, "auth">[],
): boolean {
  return routes.some((route) => route.auth === "gateway");
}

function findRoutesOutsideProtectedPaths(
  registry: PluginRegistry,
  pathnameOrContext: string | PluginRoutePathContext,
) {
  const pathContext =
    typeof pathnameOrContext === "string"
      ? resolvePluginRoutePathContext(pathnameOrContext)
      : pathnameOrContext;
  if (
    pathContext.malformedEncoding ||
    pathContext.decodePassLimitReached ||
    isProtectedPluginRoutePathFromContext(pathContext)
  ) {
    return undefined;
  }
  return findMatchingPluginHttpRoutes(registry, pathContext);
}

export function shouldEnforceGatewayAuthForPluginPath(
  registry: PluginRegistry,
  pathnameOrContext: string | PluginRoutePathContext,
  onMatch?: (match: "exact" | "prefix") => void,
): boolean {
  const routes = findRoutesOutsideProtectedPaths(registry, pathnameOrContext);
  const required = routes === undefined || matchedPluginRoutesRequireGatewayAuth(routes);
  if (required && onMatch) {
    const matches =
      routes ??
      findMatchingPluginHttpRoutes(
        registry,
        typeof pathnameOrContext === "string"
          ? resolvePluginRoutePathContext(pathnameOrContext)
          : pathnameOrContext,
      );
    const match = matches.find((route) => route.auth === "gateway") ?? matches[0];
    if (match) {
      onMatch(match.match);
    }
  }
  return required;
}

export function isPluginAuthenticatedRoutePath(
  registry: PluginRegistry,
  pathnameOrContext: string | PluginRoutePathContext,
): boolean {
  const routes = findRoutesOutsideProtectedPaths(registry, pathnameOrContext);
  return Boolean(routes?.length && routes.every((route) => route.auth === "plugin"));
}
