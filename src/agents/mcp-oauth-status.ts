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

export type McpOAuthClientBinding = { client_id: string; issuer: string };

/** One stored principal and the pre-registered client its config requires, if any. */
export type McpOAuthStatusQuery = { storeKey: string; client?: McpOAuthClientBinding };

/** Whether stored credentials belong to the configured pre-registered client, if any. */
export function isMcpOAuthStoreBoundToClient(
  store: McpOAuthStore,
  client: McpOAuthClientBinding | undefined,
): boolean {
  return client
    ? store.clientInformation?.client_id === client.client_id &&
        store.clientInformation.issuer === client.issuer
    : !store.preRegisteredClient;
}

/** A grant bound to another registration needs a new sign-in. */
export function projectMcpOAuthCredentialsStatus(
  store: McpOAuthStore,
  {
    client,
    includeRecheck = false,
  }: { client?: McpOAuthClientBinding; includeRecheck?: boolean } = {},
): McpOAuthPrincipalStatus {
  // A refresh claim also exists briefly during a live exchange; a fenced one persists
  // and blocks every token use until a new sign-in replaces the grant.
  if (
    store.pendingAuthorizationChallenge?.requiresAuthorization === true ||
    store.refreshClaim !== undefined ||
    (store.tokens !== undefined && !isMcpOAuthStoreBoundToClient(store, client))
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
