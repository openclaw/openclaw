import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { McpOAuthSession, McpOAuthStore } from "./mcp-oauth-store.types.js";

export function hasMcpOAuthAuthorization(store: McpOAuthStore): boolean {
  return Boolean(
    store.tokens?.access_token &&
    store.credentialState === undefined &&
    store.pendingAuthorizationChallenge?.requiresAuthorization !== true,
  );
}

export function readMcpOAuthAuthorizationState(
  authorizationUrl: string | undefined,
): string | undefined {
  return normalizeOptionalString(URL.parse(authorizationUrl ?? "")?.searchParams.get("state"));
}

export function readMcpOAuthAttemptSession(
  store: Pick<McpOAuthStore, "authorizationSession" | "lastAuthorizationUrl">,
): McpOAuthSession | undefined {
  const session = store.authorizationSession;
  return session && session.state === readMcpOAuthAuthorizationState(store.lastAuthorizationUrl)
    ? { agentId: session.agentId, sessionKey: session.sessionKey }
    : undefined;
}

export type McpOAuthAuthorizationFact = {
  authorizationId: string | null;
  expiresAt?: number;
};

export function projectMcpOAuthAuthorization(store: McpOAuthStore): McpOAuthAuthorizationFact {
  return {
    authorizationId: hasMcpOAuthAuthorization(store) ? (store.authorizationId ?? null) : null,
    ...(!store.tokens?.refresh_token && store.tokenExpiresAt !== undefined
      ? { expiresAt: store.tokenExpiresAt }
      : {}),
  };
}

export type McpOAuthAuthorizationReceipt = {
  kind: "mcp-oauth-authorization";
  storeKey: string;
  authorization: McpOAuthAuthorizationFact;
};

export function isMcpOAuthAuthorizationReceipt(
  value: unknown,
): value is McpOAuthAuthorizationReceipt {
  if (
    !isRecord(value) ||
    value.kind !== "mcp-oauth-authorization" ||
    typeof value.storeKey !== "string" ||
    !isRecord(value.authorization)
  ) {
    return false;
  }
  const { authorizationId, expiresAt } = value.authorization;
  return (
    (authorizationId === null ||
      (typeof authorizationId === "string" && authorizationId.length > 0)) &&
    (expiresAt === undefined || (typeof expiresAt === "number" && Number.isFinite(expiresAt)))
  );
}
