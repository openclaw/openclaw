import type { IncomingMessage } from "node:http";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { PluginHttpRouteRegistration } from "./registry-types.js";

type LegacyEndpoint = Readonly<{ port: number; host?: string }>;
const forwardedRequests = resolveGlobalSingleton(
  Symbol.for("openclaw.pluginHttpLegacyListenerRequests"),
  () => new WeakMap<IncomingMessage, LegacyEndpoint>(),
);

/** Host-owned attribution; forwarded headers never select a legacy account endpoint. */
export function markPluginHttpLegacyListener(req: IncomingMessage, endpoint: LegacyEndpoint): void {
  forwardedRequests.set(
    req,
    Object.freeze({
      port: endpoint.port,
      ...(endpoint.host !== undefined ? { host: endpoint.host } : {}),
    }),
  );
}

/** Configured endpoint accepting this request, or undefined on the ordinary Gateway listener. */
export function getWebhookLegacyListener(req: IncomingMessage): LegacyEndpoint | undefined {
  return forwardedRequests.get(req);
}

const validatedClientIps = resolveGlobalSingleton(
  Symbol.for("openclaw.pluginHttpRequestClientIps"),
  () => new WeakMap<IncomingMessage, string>(),
);

/** Host-owned client address after Gateway trusted-proxy attribution. */
export function markPluginHttpRequestClientIp(req: IncomingMessage, clientIp: string): void {
  validatedClientIps.set(req, clientIp);
}

export function getPluginHttpRequestClientIp(req: IncomingMessage): string | undefined {
  return validatedClientIps.get(req);
}

function hasEndpoint(endpoints: readonly LegacyEndpoint[] | undefined, endpoint: LegacyEndpoint) {
  return (
    endpoints?.some(
      (candidate) => candidate.port === endpoint.port && candidate.host === endpoint.host,
    ) === true
  );
}

export function isLegacyPluginRouteHandoff(
  req: IncomingMessage,
  route: PluginHttpRouteRegistration,
): boolean {
  const endpoint = getWebhookLegacyListener(req);
  return endpoint !== undefined && hasEndpoint(route.legacyListenerHandoffs, endpoint);
}

export function permitsLegacyPluginRoute(
  req: IncomingMessage,
  route: PluginHttpRouteRegistration,
): boolean {
  const endpoint = getWebhookLegacyListener(req);
  return !endpoint || (route.auth === "plugin" && hasEndpoint(route.legacyListeners, endpoint));
}
