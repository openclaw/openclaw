import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { isTransientNetworkError } from "../infra/retryable-network-errors.js";
import { logWarn } from "../logger.js";
import {
  McpOAuthCredentialsRetainedError,
  McpOAuthRegistrationUnavailableError,
} from "./mcp-oauth-provider.js";
import { McpOAuthScopeLimitError } from "./mcp-oauth-scope-limit.js";

export type McpOAuthSignInAudience = "operator" | "anyone";

export function logMcpOAuthScopeRefusal(error: unknown): void {
  if (error instanceof McpOAuthScopeLimitError) {
    logWarn(`bundle-mcp: OAuth scope limit: ${error.message}`);
  }
}

export async function createMcpOAuthSignInError(
  error: unknown,
  fallback: string,
  audience: McpOAuthSignInAudience = "anyone",
): Promise<Error> {
  logMcpOAuthScopeRefusal(error);
  if (audience === "operator" && error instanceof McpOAuthScopeLimitError) {
    return error;
  }
  const failure = await describeMcpOAuthSignInFailure(error);
  // The SDK error can carry raw provider responses and submitted client metadata.
  // Only the sanitized message may cross the chat or Gateway boundary.
  return new Error(failure?.message ?? fallback);
}

export async function describeMcpOAuthSignInFailure(
  error: unknown,
): Promise<
  { reason: string; message: string; detail?: string; operatorMessage?: string } | undefined
> {
  const {
    AuthorizationServerMismatchError,
    IssuerMismatchError,
    OAuthError,
    OAuthErrorCode,
    RegistrationRejectedError,
  } = await import("@modelcontextprotocol/client");

  if (error instanceof RegistrationRejectedError) {
    const providerCode = safeParseJsonRecord(error.body)?.error;
    const code = Object.values(OAuthErrorCode).find((value) => value === providerCode);
    let stage = "The service declined OpenClaw's registration";
    let action = "Ask the provider whether it accepts OpenClaw as a client.";
    if (error.status === 429 || error.status >= 500) {
      stage = "The service could not register OpenClaw right now";
      action = "Try again later. If the problem continues, check the provider's service status.";
    } else if (code === OAuthErrorCode.InvalidRedirectUri) {
      action =
        "Ask the provider to approve the callback address OpenClaw uses for this connection.";
    } else if (code === OAuthErrorCode.InvalidScope) {
      action = "Check which permissions the provider supports for this connection.";
    } else if (code === OAuthErrorCode.InvalidClientMetadata) {
      action = "Ask the provider which app registration settings OpenClaw needs.";
    }
    const detail = `HTTP ${error.status}${code ? `, ${code}` : ""}`;
    return {
      reason: "registration-rejected",
      detail,
      message: `${stage} (${detail}). There is no sign-in link to open yet. ${action}`,
    };
  }
  if (error instanceof IssuerMismatchError || error instanceof AuthorizationServerMismatchError) {
    return {
      reason: "provider-mismatch",
      message:
        "OpenClaw could not verify the sign-in provider. Review the connection settings before signing in again.",
    };
  }
  if (error instanceof McpOAuthCredentialsRetainedError) {
    return {
      reason: "credentials-retained",
      message:
        "The sign-in service rejected this attempt. Your existing connection was kept. Review its settings before signing in again.",
    };
  }
  if (error instanceof McpOAuthRegistrationUnavailableError) {
    return { reason: "registration-unavailable", message: error.message };
  }
  if (error instanceof McpOAuthScopeLimitError) {
    return {
      reason: "scope-limit",
      message: error.message,
      operatorMessage: error.operatorMessage,
    };
  }
  if (error instanceof OAuthError) {
    return {
      reason: "provider-rejected",
      message:
        "The sign-in service declined this attempt. Check the provider's sign-in requirements.",
    };
  }
  if (isTransientNetworkError(error)) {
    return {
      reason: "network",
      message:
        "OpenClaw could not reach the sign-in service. Check the Gateway's network connection, then try again.",
    };
  }
  return undefined;
}
