// @vitest-environment node
import { expect, it } from "vitest";
import { createState } from "./chat-gateway.test-support.ts";
import { handleChatGatewayEvent } from "./chat-gateway.ts";

it.each([
  ["invalid_request_error", "invalid_request_error"],
  ["invalid_request_error password=synthetic-secret", "invalid_request_error password=[redacted]"],
])(
  "preserves redacted OAuth facts alongside classification: %s",
  (providerErrorType, expectedType) => {
    const summary =
      "⚠️ Your refresh token has already been used to generate a new access token. Please try signing in again.";
    const state = createState({ chatRunId: "run-1" });
    handleChatGatewayEvent(state, {
      sessionKey: "main",
      runId: "run-1",
      state: "error",
      errorMessage: summary,
      errorDetail: {
        provider: "openai",
        failoverReason: "refresh_token_reused",
        providerRuntimeFailureKind: "auth_refresh",
        providerErrorType,
        httpStatus: 401,
        providerErrorMessagePreview: '{"access_token":"synthetic-oauth-response"}',
      },
    });
    expect(state.chatRunError).toEqual({
      runId: "run-1",
      summary: `${summary}\n\nProvider: openai\nHTTP status: 401\nReason: refresh_token_reused\nType: ${expectedType}`,
      kind: "auth_refresh",
      provider: "openai",
    });
  },
);

it("updates the same run’s destination when only its structured provider changes", () => {
  const state = createState({ chatRunId: "run-1" });
  for (const provider of [undefined, "openai", "anthropic", undefined]) {
    handleChatGatewayEvent(state, {
      sessionKey: "main",
      runId: "run-1",
      state: "error",
      errorMessage: "Sign in again.",
      errorDetail: { providerRuntimeFailureKind: "auth_refresh", provider },
    });
    expect(state.chatRunError?.provider).toBe(provider);
  }
});
