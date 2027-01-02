import { randomUUID } from "node:crypto";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { hasMcpOAuthAuthorization } from "./mcp-oauth-authorization-facts.js";
import type { McpOAuthMutation, McpOAuthStore } from "./mcp-oauth-store.types.js";

export const MCP_OAUTH_DEFAULT_REDIRECT_URL = "http://127.0.0.1:8989/oauth/callback";

export function resolveMcpOAuthAttemptClient(
  store: McpOAuthStore,
): McpOAuthStore["clientInformation"] {
  const pending = store.pendingClientInformation;
  const requested = URL.parse(store.lastAuthorizationUrl ?? "")?.searchParams.get("client_id");
  return pending && pending.client_id === requested ? pending : store.clientInformation;
}

function beginMcpOAuthAuthorization(store: McpOAuthStore): McpOAuthStore {
  const next = { ...store };
  if (next.credentialState === "uninitialized") {
    delete next.credentialState;
  }
  return next;
}

function bindMcpOAuthTokensIssuer(store: McpOAuthStore): McpOAuthStore {
  const issuedBy = store.discoveryState?.authorizationServerUrl;
  if (
    !store.tokens?.refresh_token ||
    store.tokensAuthorizationServerUrl !== undefined ||
    issuedBy === undefined
  ) {
    return store;
  }
  return { ...store, tokensAuthorizationServerUrl: issuedBy };
}

function applyMcpOAuthAuthorizationChallenge(
  current: McpOAuthStore,
  params: {
    resourceMetadataUrl?: string;
    scope?: string;
    requiresAuthorization?: true;
  },
): McpOAuthStore {
  const next: McpOAuthStore = {
    ...current,
    pendingAuthorizationChallenge: {
      ...current.pendingAuthorizationChallenge,
      ...(params.resourceMetadataUrl ? { resourceMetadataUrl: params.resourceMetadataUrl } : {}),
      ...(params.scope ? { scope: params.scope } : {}),
      ...(params.requiresAuthorization ? { requiresAuthorization: true } : {}),
    },
  };
  if (params.requiresAuthorization) {
    delete next.authorizationId;
  }
  if (
    current.credentialState === undefined &&
    current.tokens === undefined &&
    current.clientInformation === undefined &&
    current.codeVerifier === undefined &&
    current.discoveryState === undefined &&
    current.lastAuthorizationUrl === undefined &&
    current.redirectUrl === undefined
  ) {
    next.credentialState = "uninitialized";
  }
  if (
    params.resourceMetadataUrl &&
    current.discoveryState?.resourceMetadataUrl !== params.resourceMetadataUrl
  ) {
    const bound = bindMcpOAuthTokensIssuer(next);
    delete bound.discoveryState;
    return bound;
  }
  return next;
}

export function applyMcpOAuthMutation(
  store: McpOAuthStore,
  mutation: McpOAuthMutation,
): { store: McpOAuthStore; applied: boolean } {
  switch (mutation.kind) {
    case "beginRefresh":
      if (store.refreshClaim || store.tokens?.refresh_token !== mutation.refreshToken) {
        throw new Error("MCP OAuth refresh ownership changed; sign in again.");
      }
      return { store: { ...store, refreshClaim: mutation.claim }, applied: true };
    case "restoreRefresh": {
      if (store.refreshClaim !== mutation.claim) {
        return { store, applied: false };
      }
      const next = { ...store };
      delete next.refreshClaim;
      return { store: next, applied: true };
    }
    case "ensureAuthorization":
      return !store.authorizationId && hasMcpOAuthAuthorization(store)
        ? { store: { ...store, authorizationId: randomUUID() }, applied: true }
        : { store, applied: false };
    case "clientInformation":
    case "discoveryState": {
      const next = beginMcpOAuthAuthorization(store);
      if (mutation.kind === "clientInformation") {
        next.clientInformation = mutation.clientInformation;
      } else {
        next.discoveryState = mutation.discoveryState;
      }
      return { store: next, applied: true };
    }
    case "authorizationRedirect":
      return {
        store: {
          ...beginMcpOAuthAuthorization(store),
          ...(mutation.codeVerifier ? { codeVerifier: mutation.codeVerifier } : {}),
          lastAuthorizationUrl: mutation.authorizationUrl,
          redirectUrl:
            mutation.redirectUrl ??
            normalizeOptionalString(store.redirectUrl) ??
            MCP_OAUTH_DEFAULT_REDIRECT_URL,
          pendingClientInformation: mutation.clientInformation,
        },
        applied: true,
      };
    case "bindTokensIssuer":
      return { store: bindMcpOAuthTokensIssuer(store), applied: true };
    case "authorizationChallenge":
      return mutation.rejectedAccessToken !== undefined &&
        store.tokens?.access_token !== mutation.rejectedAccessToken
        ? { store, applied: false }
        : { store: applyMcpOAuthAuthorizationChallenge(store, mutation), applied: true };
    case "completeAuthorization": {
      const next = { ...store };
      delete next.codeVerifier;
      delete next.lastAuthorizationUrl;
      delete next.redirectUrl;
      delete next.pendingClientInformation;
      return { store: next, applied: true };
    }
    case "tokens": {
      if (mutation.refreshClaim !== undefined && store.refreshClaim !== mutation.refreshClaim) {
        throw new Error("MCP OAuth refresh ownership changed; sign in again.");
      }
      const tokens = mutation.tokens;
      const next: McpOAuthStore = { ...store, tokens };
      next.authorizationId =
        !mutation.replaceAuthorization && hasMcpOAuthAuthorization(store) && store.authorizationId
          ? store.authorizationId
          : randomUUID();
      if (mutation.refreshClaim !== undefined || mutation.replaceAuthorization) {
        delete next.refreshClaim;
      }
      if (mutation.replaceAuthorization) {
        const client = resolveMcpOAuthAttemptClient(store);
        if (client) {
          next.clientInformation = client;
        }
        delete next.pendingClientInformation;
      }
      delete next.credentialState;
      delete next.pendingAuthorizationChallenge;
      const issuedBy = store.discoveryState?.authorizationServerUrl;
      if (issuedBy === undefined) {
        delete next.tokensAuthorizationServerUrl;
      } else {
        next.tokensAuthorizationServerUrl = issuedBy;
      }
      const tokenExpiresAt = mutation.tokenExpiresAt;
      if (tokenExpiresAt === undefined) {
        delete next.tokenExpiresAt;
      } else {
        next.tokenExpiresAt = tokenExpiresAt;
      }
      return { store: next, applied: true };
    }
    case "invalidate": {
      const { scope, suppressStoredTokens } = mutation;
      const next = { ...store };
      if (scope === "all" || scope === "client") {
        delete next.clientInformation;
        delete next.pendingClientInformation;
      }
      if ((scope === "all" || scope === "tokens") && !suppressStoredTokens) {
        delete next.tokens;
        delete next.refreshClaim;
        delete next.authorizationId;
        delete next.tokenExpiresAt;
        delete next.tokensAuthorizationServerUrl;
        next.credentialState = "cleared";
      }
      if (scope === "all" || scope === "verifier") {
        delete next.codeVerifier;
      }
      if (scope === "all" || scope === "discovery") {
        delete next.discoveryState;
      }
      return { store: next, applied: true };
    }
  }
  void (mutation satisfies never);
  throw new Error("Unknown MCP OAuth mutation");
}
