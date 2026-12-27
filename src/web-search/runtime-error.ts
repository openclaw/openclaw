import {
  buildOAuthRefreshFailureLoginCommand,
  classifyOAuthRefreshFailureError,
} from "../agents/auth-profiles/oauth-refresh-failure.js";
import { isSignalTimeoutReason } from "../agents/failover/error.js";
import { formatToolExecutionErrorMessage } from "../agents/tool-execution-error.js";
import { diagnosticHttpStatusCode } from "../infra/diagnostic-error-metadata.js";
import type { RunWebSearchResult } from "./runtime-types.js";

export function isMissingCredentialCode(code: unknown): code is string {
  return typeof code === "string" && /^missing_[a-z0-9_]*api_key$/i.test(code);
}

export function formatWebSearchNotConfiguredMessage(provider: string): string {
  return (
    `web_search is not set up: provider "${provider}" has no credentials on this Gateway. ` +
    "Searching again or rewording the query fails the same way until the operator configures it. " +
    "Use another available route instead, such as fetching a known URL or a browser, if this session has one, and tell the user if search was needed."
  );
}

export class WebSearchProviderError extends Error {
  constructor(
    readonly provider: string,
    cause: unknown,
    readonly missingCredentialResult?: Record<string, unknown>,
  ) {
    super(formatToolExecutionErrorMessage(cause, "Search provider failed."), { cause });
    this.name = "WebSearchProviderError";
  }

  toResult(): RunWebSearchResult {
    if (this.missingCredentialResult) {
      return { provider: this.provider, result: this.missingCredentialResult };
    }
    const oauthFailure = classifyOAuthRefreshFailureError(this.cause);
    const status = diagnosticHttpStatusCode(this.cause);
    let message: string;
    let retryable = false;
    if (oauthFailure) {
      const signIn = oauthFailure.provider ? `${oauthFailure.provider} sign-in` : "sign-in";
      const state = oauthFailure.reason
        ? "expired and could not be refreshed"
        : "could not be refreshed";
      const chatLogin = buildOAuthRefreshFailureLoginCommand(oauthFailure.provider, {
        surface: "chat",
      });
      message =
        `Search failed: this search provider's ${signIn} ${state}. ` +
        `The Gateway owner can fix it by sending \`${chatLogin}\` in a private chat or Control UI session, ` +
        `or by running \`${buildOAuthRefreshFailureLoginCommand(oauthFailure.provider)}\`. ` +
        "Other routes, such as web_fetch, may still work.";
    } else if (!status && isSignalTimeoutReason(this.cause)) {
      retryable = true;
      const timeoutMs: unknown =
        this.cause instanceof Error
          ? Object.getOwnPropertyDescriptor(this.cause, "timeoutMs")?.value
          : undefined;
      const bound =
        typeof timeoutMs === "number" && Number.isSafeInteger(timeoutMs) && timeoutMs > 0
          ? ` after ${timeoutMs % 1_000 === 0 ? `${timeoutMs / 1_000}s` : `${timeoutMs}ms`}`
          : "";
      message = `Search timed out${bound}. Try again later or choose another provider.`;
    } else {
      retryable = status === "408" || status === "429" || /^5\d\d$/.test(status ?? "");
      const hint =
        status === "401" || status === "403"
          ? "Check this search provider's credentials and access, or choose another provider."
          : status === "429"
            ? "Check this search provider's quota or try again later."
            : "Check this search provider's configuration and connection, or choose another provider.";
      message = `Search failed${status ? ` (HTTP ${status})` : ""}. ${hint}`;
    }
    return {
      provider: this.provider,
      result: {
        error: "provider_error",
        ...(retryable ? { retryable: true } : {}),
        message,
        docs: "https://docs.openclaw.ai/tools/web",
      },
    };
  }
}
