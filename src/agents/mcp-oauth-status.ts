import type { McpOAuthStore } from "./mcp-oauth-store.types.js";

// Leave time for the request to reach the MCP server before the bearer expires.
function usableUntil(expiresAt: number): number {
  return expiresAt - 30_000;
}

export function isStoredMcpOAuthAccessTokenUsable(
  store: McpOAuthStore,
  params: { acceptUnknownExpiry?: boolean; rejectedAccessToken?: string } = {},
): boolean {
  const tokens = store.tokens;
  if (!tokens?.access_token || params.rejectedAccessToken === tokens.access_token) {
    return false;
  }
  return store.tokenExpiresAt === undefined
    ? params.acceptUnknownExpiry === true || !tokens.refresh_token
    : Date.now() < usableUntil(store.tokenExpiresAt);
}

/** Persisted OAuth authorization state for one principal and MCP server. */
export type McpOAuthPrincipalStatus =
  | { state: "authorized"; expiresAt?: number; recheckAt?: number }
  | { state: "requires-authorization" }
  | { state: "pending-authorization" }
  | { state: "unauthenticated" };

export function projectMcpOAuthCredentialsStatus(
  store: McpOAuthStore,
  { includeRecheck = false }: { includeRecheck?: boolean } = {},
): McpOAuthPrincipalStatus {
  // A refresh claim also exists briefly during a live exchange; a fenced one persists
  // and blocks every token use until a new sign-in replaces the grant.
  if (
    store.pendingAuthorizationChallenge?.requiresAuthorization === true ||
    store.refreshClaim !== undefined
  ) {
    return { state: "requires-authorization" };
  }
  if (store.tokens) {
    if (!store.tokens.refresh_token && !isStoredMcpOAuthAccessTokenUsable(store)) {
      return { state: "requires-authorization" };
    }
    return {
      state: "authorized",
      ...(store.tokenExpiresAt === undefined ? {} : { expiresAt: store.tokenExpiresAt }),
      ...(includeRecheck && !store.tokens.refresh_token && store.tokenExpiresAt !== undefined
        ? { recheckAt: usableUntil(store.tokenExpiresAt) }
        : {}),
    };
  }
  if (
    store.clientInformation ||
    store.codeVerifier ||
    store.discoveryState ||
    store.lastAuthorizationUrl ||
    store.redirectUrl ||
    store.pendingAuthorizationChallenge
  ) {
    return { state: "pending-authorization" };
  }
  return { state: "unauthenticated" };
}
