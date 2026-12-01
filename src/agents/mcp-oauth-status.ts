import type { McpOAuthStore } from "./mcp-oauth-store.types.js";

/** Persisted OAuth authorization state for one principal and MCP server. */
export type McpOAuthPrincipalStatus =
  | { state: "authorized"; expiresAt?: number }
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
  client?: McpOAuthClientBinding,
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
    return {
      state: "authorized",
      ...(store.tokenExpiresAt === undefined ? {} : { expiresAt: store.tokenExpiresAt }),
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
