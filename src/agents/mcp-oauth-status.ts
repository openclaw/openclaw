import type { McpOAuthStore } from "./mcp-oauth-store.types.js";

function usableUntil(expiresAt: number): number {
  return expiresAt - 30_000;
}

/**
 * Whether saved credentials name the authorization server that issued them. The MCP SDK
 * stamps `issuer` on every credential it saves; unstamped ones predate that binding, and the
 * SDK would stamp them with whichever server discovery resolves next. They require sign-in.
 */
export function hasMcpOAuthIssuer(credential: { issuer?: unknown } | undefined): boolean {
  return typeof credential?.issuer === "string" && credential.issuer.length > 0;
}

export function isStoredMcpOAuthAccessTokenUsable(
  store: McpOAuthStore,
  params: { acceptUnknownExpiry?: boolean; rejectedAccessToken?: string } = {},
): boolean {
  const tokens = store.tokens;
  if (
    !tokens?.access_token ||
    !hasMcpOAuthIssuer(tokens) ||
    params.rejectedAccessToken === tokens.access_token
  ) {
    return false;
  }
  return store.tokenExpiresAt === undefined
    ? params.acceptUnknownExpiry === true || !tokens.refresh_token
    : Date.now() < usableUntil(store.tokenExpiresAt);
}

export type McpOAuthPrincipalStatus =
  | { state: "authorized"; expiresAt?: number; recheckAt?: number }
  | { state: "requires-authorization" }
  | { state: "pending-authorization" }
  | { state: "unauthenticated" };

export type McpOAuthClientBinding = { client_id: string; issuer: string };

export type McpOAuthStatusQuery = { storeKey: string; client?: McpOAuthClientBinding };

export function isMcpOAuthStoreBoundToClient(
  store: McpOAuthStore,
  client: McpOAuthClientBinding | undefined,
): boolean {
  return client
    ? store.preRegisteredClient === true &&
        store.clientInformation?.client_id === client.client_id &&
        store.clientInformation.issuer === client.issuer
    : !store.preRegisteredClient;
}

export function isMcpOAuthTokenBoundToClient(
  store: McpOAuthStore,
  client: McpOAuthClientBinding | undefined,
): boolean {
  return (
    isMcpOAuthStoreBoundToClient(store, client) &&
    (!client || store.tokens?.issuer === client.issuer)
  );
}

export function projectMcpOAuthCredentialsStatus(
  store: McpOAuthStore,
  {
    client,
    includeRecheck = false,
  }: { client?: McpOAuthClientBinding; includeRecheck?: boolean } = {},
): McpOAuthPrincipalStatus {
  if (
    store.pendingAuthorizationChallenge?.requiresAuthorization === true ||
    store.refreshClaim !== undefined ||
    (store.tokens !== undefined && !isMcpOAuthTokenBoundToClient(store, client))
  ) {
    return { state: "requires-authorization" };
  }
  if (store.tokens) {
    if (
      !hasMcpOAuthIssuer(store.tokens) ||
      (!store.tokens.refresh_token && !isStoredMcpOAuthAccessTokenUsable(store))
    ) {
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
  if (store.lastAuthorizationUrl && store.codeVerifier && store.redirectUrl) {
    return {
      state: isMcpOAuthStoreBoundToClient(store, client)
        ? "pending-authorization"
        : "requires-authorization",
    };
  }
  return { state: "unauthenticated" };
}
