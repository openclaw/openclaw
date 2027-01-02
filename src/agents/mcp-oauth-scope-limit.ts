import { randomUUID } from "node:crypto";
import type { FetchLike } from "@modelcontextprotocol/client";
import { redactSensitiveUrlLikeString } from "@openclaw/net-policy/redact-sensitive-url";
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { redactToolPayloadText } from "../logging/redact.js";
import type { McpOAuthIdentity } from "./mcp-oauth-identity.js";
import type { McpOAuthScopeLimit, McpOAuthStore } from "./mcp-oauth-store.types.js";

const MAX_REPORTED_SCOPES = 8;
const MAX_REPORTED_SCOPE_LENGTH = 80;
const OFFLINE_ACCESS = "offline_access";
const STRICT_STATE_PREFIX = "strict-";

export class McpOAuthScopeLimitError extends Error {
  readonly #detail: string | undefined;

  constructor(summary: string, scopes: readonly string[] = [], options?: ErrorOptions) {
    super(summary, options);
    this.name = "McpOAuthScopeLimitError";
    this.#detail = scopes.length > 0 ? describeScopes(scopes) : undefined;
  }

  get operatorDetail(): string | undefined {
    return this.#detail;
  }

  get operatorMessage(): string {
    return this.#detail ? `${this.message} Scope names: ${this.#detail}.` : this.message;
  }
}

function scopeNames(scope: unknown): string[] {
  return typeof scope === "string" ? [...new Set(scope.split(/\s+/u).filter(Boolean))] : [];
}

function describeScope(name: string): string {
  const safe = redactToolPayloadText(redactSensitiveUrlLikeString(name))
    .replace(/([?#=]).*$/su, "$1***")
    .replace(/[^\x21\x23-\x5b\x5d-\x7e]/gu, "?");
  return `"${safe.slice(0, MAX_REPORTED_SCOPE_LENGTH)}"`;
}

function describeScopes(names: readonly string[]): string {
  const shown = names.slice(0, MAX_REPORTED_SCOPES).map(describeScope).join(", ");
  const hidden = names.length - MAX_REPORTED_SCOPES;
  return `${shown}${hidden > 0 ? ` and ${hidden} more` : ""}`;
}

function nextStep(identity: McpOAuthIdentity, shared: string, requester: string): string {
  return identity.principal === "requester" ? requester : shared;
}

export function mcpOAuthSavedScopeReason(identity: McpOAuthIdentity): string {
  return `requires a new sign-in${nextStep(identity, " by an operator", "")} because its saved sign-in is not confirmed to be within \`oauth.scope\`, which \`oauth.strictScope\` requires.`;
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

export function coversMcpOAuthScopeLimit(
  limit: McpOAuthScopeLimit,
  scope: string | undefined,
): boolean {
  return isWithinMcpOAuthScopeLimit(limit, scope) && scopeNames(scope).length === limit.length;
}

export function registrationCoversMcpOAuthScopeLimit(
  limit: McpOAuthScopeLimit | undefined,
  registeredScope: string | undefined,
): boolean {
  const registered = scopeNames(registeredScope);
  return !limit || registered.length === 0 || limit.every((name) => registered.includes(name));
}

export function createMcpOAuthState(limit: McpOAuthScopeLimit | undefined): string {
  return `${limit ? STRICT_STATE_PREFIX : ""}${randomUUID()}`;
}

export function isStrictMcpOAuthRequest(requested: URLSearchParams): boolean {
  return requested.get("state")?.startsWith(STRICT_STATE_PREFIX) === true;
}

export function canReuseMcpOAuthRequest(
  limit: McpOAuthScopeLimit | undefined,
  requested: URLSearchParams,
): boolean {
  if (isStrictMcpOAuthRequest(requested) !== (limit !== undefined)) {
    return false;
  }
  if (!limit) {
    return true;
  }
  return coversMcpOAuthScopeLimit(limit, requested.get("scope") ?? undefined);
}

export function applyMcpOAuthScopeLimit(
  store: McpOAuthStore,
  limit: McpOAuthScopeLimit | undefined,
): McpOAuthStore {
  return !store.tokens || isWithinMcpOAuthScopeLimit(limit, store.tokens.scope)
    ? store
    : {
        ...store,
        pendingAuthorizationChallenge: {
          ...store.pendingAuthorizationChallenge,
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
      `MCP server "${params.identity.serverName}" asked for an OAuth scope that \`oauth.strictScope\` does not allow. The saved sign-in was not changed. ${nextStep(params.identity, "An operator can allow this by adding the scope to `oauth.scope` and signing in again.", "Ask an operator to review this permission.")}`,
      refused,
    );
  }
  const granted = scopeNames(params.granted);
  const needed = requested.length > 0 ? requested : limit.filter((name) => name !== OFFLINE_ACCESS);
  if (
    isWithinMcpOAuthScopeLimit(limit, params.granted) &&
    needed.every((name) => granted.includes(name))
  ) {
    throw new McpOAuthScopeLimitError(
      `MCP server "${params.identity.serverName}" refused this request for insufficient OAuth scope. The saved sign-in already has every scope it can get under \`oauth.strictScope\`, so signing in again would not change this. ${nextStep(params.identity, "An operator can change the allowed scopes in `oauth.scope`.", "Ask an operator to review which scopes are allowed.")}`,
    );
  }
}

export function confirmMcpOAuthGrantedScope(
  identity: McpOAuthIdentity,
  limit: McpOAuthScopeLimit,
  requested: string | undefined,
  returned: string | undefined,
  source: "browser" | "refresh" = "browser",
): string {
  const asked = scopeNames(requested);
  const granted = scopeNames(returned);
  const refused = granted.filter((name) => !limit.includes(name));
  const unasked = granted.filter((name) => !asked.includes(name));
  if (granted.length > 0 && refused.length === 0 && unasked.length === 0) {
    return granted.join(" ");
  }
  const service = `The sign-in service for MCP server "${identity.serverName}" granted`;
  const unconfirmedStep =
    source === "refresh"
      ? nextStep(identity, "An operator needs to sign in again.", "Sign in again.")
      : nextStep(
          identity,
          "An operator should check whether the provider reports granted scopes.",
          "Contact your operator.",
        );
  let summary = `The scope granted for MCP server "${identity.serverName}" could not be confirmed, which \`oauth.strictScope\` requires. The new token was not saved. ${unconfirmedStep}`;
  if (refused.length > 0) {
    summary = `${service} an OAuth scope that \`oauth.strictScope\` does not allow. The new token was not saved. ${nextStep(identity, "An operator can add the scope to `oauth.scope`, or limit what the service grants, and then sign in again.", "Ask an operator to review this permission, then sign in again.")}`;
  } else if (unasked.length > 0) {
    summary = `${service} an OAuth scope that OpenClaw did not ask for in this request. The new token was not saved. ${nextStep(identity, "An operator needs to sign in again to ask for every allowed scope.", "Sign in again to ask for every allowed scope.")}`;
  }
  throw new McpOAuthScopeLimitError(summary, refused.length > 0 ? refused : unasked);
}

export function resolveMcpOAuthRefreshScope(
  limit: McpOAuthScopeLimit,
  recorded: string | undefined,
): string {
  const granted = scopeNames(recorded);
  return limit.filter((name) => granted.includes(name)).join(" ");
}

export function mcpOAuthRefreshScopeRejectedError(
  identity: McpOAuthIdentity,
  requested: string | undefined,
  cause: Error,
): McpOAuthScopeLimitError {
  return new McpOAuthScopeLimitError(
    `The sign-in service for MCP server "${identity.serverName}" refused to renew the sign-in with the requested OAuth scopes. ${nextStep(identity, "An operator needs to sign in again. If this happens again, they can remove the scopes that the service does not grant from `oauth.scope`.", "Sign in again. If this happens again, ask an operator to review the allowed scopes.")}`,
    scopeNames(requested),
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
