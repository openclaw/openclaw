import type { FetchLike } from "@modelcontextprotocol/client";
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import type { McpOAuthIdentity } from "./mcp-oauth-identity.js";
import type { McpOAuthScopeLimit, McpOAuthStore } from "./mcp-oauth-store.types.js";

const MAX_REPORTED_SCOPES = 8;
const MAX_REPORTED_SCOPE_LENGTH = 80;
const OFFLINE_ACCESS = "offline_access";

export class McpOAuthScopeLimitError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "McpOAuthScopeLimitError";
  }
}

function scopeNames(scope: unknown): string[] {
  return typeof scope === "string" ? [...new Set(scope.split(/\s+/u).filter(Boolean))] : [];
}

function describeScopes(names: readonly string[]): string {
  const shown = names
    .slice(0, MAX_REPORTED_SCOPES)
    .map(
      (name) =>
        `"${name.replace(/[^\x21\x23-\x5b\x5d-\x7e]/gu, "?").slice(0, MAX_REPORTED_SCOPE_LENGTH)}"`,
    )
    .join(", ");
  const hidden = names.length - MAX_REPORTED_SCOPES;
  return `OAuth scope${names.length === 1 ? "" : "s"} ${shown}${hidden > 0 ? ` and ${hidden} more` : ""}`;
}

function nextStep(identity: McpOAuthIdentity, operatorStep: string, requesterEnd = ""): string {
  return identity.principal === "requester"
    ? `Ask an operator to review this permission${requesterEnd}.`
    : operatorStep;
}

export function resolveMcpOAuthScopeLimit(
  config: { scope?: unknown; strictScope?: unknown } | undefined,
): McpOAuthScopeLimit | undefined {
  return config?.strictScope === true ? scopeNames(config.scope) : undefined;
}

export function isWithinMcpOAuthScopeLimit(
  limit: McpOAuthScopeLimit | undefined,
  scope: string | undefined,
): boolean {
  if (!limit) {
    return true;
  }
  const names = scopeNames(scope);
  return names.length > 0 && names.every((name) => limit.includes(name));
}

export function dropRefusedMcpOAuthChallenge(
  store: McpOAuthStore,
  limit: McpOAuthScopeLimit | undefined,
): McpOAuthStore {
  const challenge = store.pendingAuthorizationChallenge;
  if (challenge?.scope === undefined || isWithinMcpOAuthScopeLimit(limit, challenge.scope)) {
    return store;
  }
  const { resourceMetadataUrl } = challenge;
  return {
    ...store,
    pendingAuthorizationChallenge: resourceMetadataUrl ? { resourceMetadataUrl } : undefined,
  };
}

export function applyMcpOAuthScopeLimit(
  store: McpOAuthStore,
  limit: McpOAuthScopeLimit | undefined,
): McpOAuthStore {
  if (!limit) {
    return store;
  }
  const current = dropRefusedMcpOAuthChallenge(store, limit);
  return !current.tokens || isWithinMcpOAuthScopeLimit(limit, current.tokens.scope)
    ? current
    : {
        ...current,
        pendingAuthorizationChallenge: {
          ...current.pendingAuthorizationChallenge,
          requiresAuthorization: true,
        },
      };
}

export function assertMcpOAuthScopeChallengeAllowed(params: {
  identity: McpOAuthIdentity;
  limit: McpOAuthScopeLimit | undefined;
  requested: string | undefined;
  granted: string | undefined;
}): void {
  const { limit } = params;
  if (!limit) {
    return;
  }
  const requested = scopeNames(params.requested);
  const refused = requested.filter((name) => !limit.includes(name));
  if (refused.length > 0) {
    throw new McpOAuthScopeLimitError(
      `MCP server "${params.identity.serverName}" asked for ${describeScopes(refused)}, which \`oauth.strictScope\` does not allow. The saved sign-in was not changed. ${nextStep(params.identity, "To allow this request, add the scope to `oauth.scope` and sign in again.")}`,
    );
  }
  const granted = scopeNames(params.granted);
  const needed = requested.length > 0 ? requested : limit.filter((name) => name !== OFFLINE_ACCESS);
  if (needed.every((name) => granted.includes(name))) {
    throw new McpOAuthScopeLimitError(
      `MCP server "${params.identity.serverName}" refused this request for insufficient OAuth scope. The saved sign-in already has every scope it can get under \`oauth.strictScope\`, so signing in again would not change this.${params.identity.principal === "requester" ? " Ask an operator to review which scopes are allowed." : ""}`,
    );
  }
}

export function confirmMcpOAuthGrantedScope(
  identity: McpOAuthIdentity,
  limit: McpOAuthScopeLimit,
  scope: string | undefined,
): string {
  if (isWithinMcpOAuthScopeLimit(limit, scope)) {
    return scopeNames(scope).join(" ");
  }
  const refused = scopeNames(scope).filter((name) => !limit.includes(name));
  throw new McpOAuthScopeLimitError(
    refused.length > 0
      ? `The sign-in service for MCP server "${identity.serverName}" granted ${describeScopes(refused)}, which \`oauth.strictScope\` does not allow. The new token was not saved. ${nextStep(identity, "Add the scope to `oauth.scope`, or limit what the service grants, then sign in again.", ", then sign in again")}`
      : `The scope granted for MCP server "${identity.serverName}" could not be confirmed, which \`oauth.strictScope\` requires. The new token was not saved. Sign in again.`,
  );
}

export function limitMcpOAuthRefreshRequest(
  form: URLSearchParams,
  limit: McpOAuthScopeLimit,
  store: McpOAuthStore,
): URLSearchParams {
  const recorded = scopeNames(store.tokens?.scope);
  const offlineAccessOffered =
    store.discoveryState?.authorizationServerMetadata?.scopes_supported?.includes(OFFLINE_ACCESS);
  const scope = limit.filter(
    (name) => recorded.includes(name) || (name === OFFLINE_ACCESS && offlineAccessOffered),
  );
  const limited = new URLSearchParams(form);
  limited.set("scope", scope.join(" "));
  return limited;
}

export function mcpOAuthRefreshScopeRejectedError(
  identity: McpOAuthIdentity,
  requested: string | undefined,
  cause: Error,
): McpOAuthScopeLimitError {
  return new McpOAuthScopeLimitError(
    `The sign-in service for MCP server "${identity.serverName}" refused to renew the sign-in with ${describeScopes(scopeNames(requested))}. Sign in again. ${nextStep(identity, "If this happens again, remove the scopes that the service does not grant from `oauth.scope`.")}`,
    { cause },
  );
}

export function withMcpOAuthRegistrationScope(
  fetchFn: FetchLike,
  limit: McpOAuthScopeLimit | undefined,
): FetchLike {
  if (!limit) {
    return fetchFn;
  }
  return async (url, init) => {
    const registration =
      init?.method === "POST" && typeof init.body === "string"
        ? safeParseJsonRecord(init.body)
        : undefined;
    return await fetchFn(
      url,
      registration && "redirect_uris" in registration
        ? { ...init, body: JSON.stringify({ ...registration, scope: limit.join(" ") }) }
        : init,
    );
  };
}
