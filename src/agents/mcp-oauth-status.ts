import type { McpOAuthStore } from "./mcp-oauth-store.types.js";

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
    // Only a nonrenewable grant changes sign-in state when its access token expires.
    const recheckAt = store.tokens.refresh_token ? undefined : store.tokenExpiresAt;
    if (recheckAt !== undefined && recheckAt <= Date.now()) {
      return { state: "requires-authorization" };
    }
    return {
      state: "authorized",
      ...(store.tokenExpiresAt === undefined ? {} : { expiresAt: store.tokenExpiresAt }),
      ...(includeRecheck && recheckAt !== undefined ? { recheckAt } : {}),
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
