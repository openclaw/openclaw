import type { IncomingMessage } from "node:http";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { PluginHttpRouteRegistration } from "./registry-types.js";

type LegacyEndpoint = Readonly<{ port: number; host?: string }>;
const forwardedRequests = resolveGlobalSingleton(
  Symbol.for("openclaw.pluginHttpLegacyListenerRequests"),
  () => new WeakMap<IncomingMessage, LegacyEndpoint>(),
);

export function markPluginHttpLegacyListener(req: IncomingMessage, endpoint: LegacyEndpoint): void {
  forwardedRequests.set(
    req,
    Object.freeze({
      port: endpoint.port,
      ...(endpoint.host !== undefined ? { host: endpoint.host } : {}),
    }),
  );
}

export function getWebhookLegacyListener(req: IncomingMessage): LegacyEndpoint | undefined {
  return forwardedRequests.get(req);
}

const validatedClientIps = resolveGlobalSingleton(
  Symbol.for("openclaw.pluginHttpRequestClientIps"),
  () => new WeakMap<IncomingMessage, string>(),
);

export function markPluginHttpRequestClientIp(req: IncomingMessage, clientIp: string): void {
  validatedClientIps.set(req, clientIp);
}

export function getPluginHttpRequestClientIp(req: IncomingMessage): string | undefined {
  return validatedClientIps.get(req);
}

function findEndpoint(
  endpoints: PluginHttpRouteRegistration["legacyListeners"],
  endpoint: LegacyEndpoint,
) {
  return endpoints?.find(
    (candidate) => candidate.port === endpoint.port && candidate.host === endpoint.host,
  );
}

export function matchesLegacyTraceTarget(
  endpoint: LegacyEndpoint,
  target: string,
  route: PluginHttpRouteRegistration,
): boolean {
  const listener = findEndpoint(route.legacyListeners, endpoint);
  return (listener?.rawTargets ?? [route.path]).some(
    (registered) =>
      target === registered ||
      (route.match === "prefix" &&
        target.startsWith(registered.endsWith("/") ? registered : registered + "/")),
  );
}

export function isLegacyPluginRouteHandoff(
  req: IncomingMessage,
  route: PluginHttpRouteRegistration,
): boolean {
  const endpoint = getWebhookLegacyListener(req);
  return (
    endpoint !== undefined && findEndpoint(route.legacyListenerHandoffs, endpoint) !== undefined
  );
}

export function permitsLegacyPluginRoute(
  req: IncomingMessage,
  route: PluginHttpRouteRegistration,
): boolean {
  const endpoint = getWebhookLegacyListener(req);
  return (
    !endpoint ||
    (route.auth === "plugin" && findEndpoint(route.legacyListeners, endpoint) !== undefined)
  );
}
