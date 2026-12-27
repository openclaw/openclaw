import { isHttpLoopback, isHttpsOrHttpLoopback } from "@openclaw/net-policy/url-protocol";
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { readResponseWithLimit } from "../infra/http-response-body.js";
import { fetchWithSsrFGuard } from "../infra/net/fetch-guard.js";
import type { McpOAuthStore } from "./mcp-oauth-store.types.js";

export function hasRegisteredOAuthRedirect(redirectUris: string[], redirectUrl: string): boolean {
  if (redirectUris.includes(redirectUrl)) {
    return true;
  }
  const loopback = URL.parse(redirectUrl);
  if (!loopback || !isHttpLoopback(loopback)) {
    return false;
  }
  return redirectUris.includes(redirectUrl.replace(/^(http:\/\/[^/?#]+):\d+(?=[/?#]|$)/iu, "$1"));
}

export function mcpOAuthMetadataClientId(
  client: McpOAuthStore["clientInformation"],
): string | undefined {
  return client && !("redirect_uris" in client) ? client.client_id : undefined;
}

export function hasStoredMcpOAuthCallbackRelay(store: McpOAuthStore): boolean {
  const clientId = mcpOAuthMetadataClientId(store.clientInformation);
  return Boolean(
    clientId && store.redirectUrl && store.redirectUrl === mcpOAuthCallbackRelayUrl(clientId),
  );
}

function mcpOAuthCallbackRelayUrl(clientId: string): string | undefined {
  const url = URL.parse(clientId);
  return url && url.protocol === "https:" && !url.username && !url.password
    ? new URL("/oauth/relay/callback", url.origin).href
    : undefined;
}

export async function resolveMcpOAuthCallbackRelay(
  clientMetadataUrl: string,
  gatewayCallback: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const relay = mcpOAuthCallbackRelayUrl(clientMetadataUrl);
  const gateway = URL.parse(gatewayCallback);
  if (!relay || !gateway || !isHttpsOrHttpLoopback(gateway)) {
    return undefined;
  }
  const documentRequest = {
    url: clientMetadataUrl,
    outboundHttpFamily: "mcp" as const,
    capture: false as const,
    auditContext: "mcp-oauth-client-metadata",
    requireHttps: true,
    maxRedirects: 0,
    timeoutMs: resolveTimeoutMs("agents.mcp-oauth-callback-relay.mcp-o-auth-callback-relay", 5_000),
    useEnvProxyForEligibleUrls: true,
    signal,
  };
  try {
    const fetched = await fetchWithSsrFGuard(documentRequest);
    try {
      if (!fetched.response.ok) {
        return undefined;
      }
      const bytes = await readResponseWithLimit(fetched.response, 64 * 1024, {
        signal: fetched.signal,
      });
      const uris = safeParseJsonRecord(bytes.toString("utf8"))?.redirect_uris;
      return Array.isArray(uris) &&
        uris.every((uri): uri is string => typeof uri === "string") &&
        !hasRegisteredOAuthRedirect(uris, gatewayCallback) &&
        uris.includes(relay)
        ? relay
        : undefined;
    } finally {
      await fetched.release();
    }
  } catch {
    return undefined;
  }
}
