import { AcpRuntimeError } from "@openclaw/acp-core/runtime/errors";
import { toErrorObject } from "@openclaw/normalization-core/error-coercion";
import { describe, expect, it } from "vitest";
import { appendAudienceFailureDetail } from "../../auto-reply/reply/agent-runner-failure-audience.js";
import { decodePostgresError } from "../../infra/postgres-sync/protocol.js";
import { formatUserFacingAssistantErrorText } from "../embedded-agent-helpers/error-text.js";
import {
  coerceToFailoverError,
  describeFailoverError,
  FailoverError,
  isNonProviderRuntimeCoordinationError,
} from "../failover-error.js";
import {
  appendFailedCandidateAttempt,
  throwFallbackFailureSummary,
} from "../model-fallback-attempt.js";
import type { FallbackAttempt } from "../model-fallback.types.js";
import { makeAssistantMessageFixture as makeAssistant } from "../test-helpers/assistant-message-fixtures.js";
import {
  appendFailoverErrorDetail,
  appendProviderErrorDetail,
  ERROR_DETAILS_HINT,
  PROVIDER_SCHEMA_REJECTION_USER_TEXT,
  renderAssistantRequestFailureCopy,
  renderRecordedAssistantFailureCopy,
  renderFormatErrorCopy,
  renderRuntimeCoordinationFailureCopy,
} from "./assistant-request-failure-copy.js";
import { isAuthErrorMessage } from "./message-patterns.js";
import { resolveReplyFailoverFacts } from "./request-error-facts.js";

describe("renderAssistantRequestFailureCopy", () => {
  const runFailure =
    "⚠️ OpenClaw couldn't finish this reply. For details, open Settings → Logs in the OpenClaw app or run `openclaw logs --follow` in your terminal.";
  const live = (fields: Parameters<typeof makeAssistant>[0]) =>
    formatUserFacingAssistantErrorText(makeAssistant(fields));
  const copies = (assistant: ReturnType<typeof makeAssistant>) => [
    formatUserFacingAssistantErrorText(assistant),
    renderRecordedAssistantFailureCopy(assistant),
  ];
  it("preserves safe expired-key recovery in terminal output and history", () => {
    const raw = "401 PRIVATE_PROVIDER_DETAIL Authorization: Bearer synthetic-secret-canary";
    const expiredKeyCopy =
      "⚠️ Your API key has expired. Create a new key with your model provider and replace the one OpenClaw uses.";
    expectBoth(expiredKeyCopy, {
      provider: "opencode",
      stopReason: "error",
      errorCode: "api_key_expired",
      errorType: "authentication_error",
      errorMessage: raw,
      errorBody: JSON.stringify({ error: { code: "api_key_expired", message: raw } }),
    });
    expect(renderRecordedAssistantFailureCopy({ errorMessage: expiredKeyCopy })).toBe(
      expiredKeyCopy,
    );
  });

  const loading = (fields: Parameters<typeof makeAssistant>[0]) =>
    makeAssistant({
      errorCode: "model_load_failed",
      errorMessage: "PRIVATE_DETAIL",
      errorBody: '{"requestedContextLength":49152}',
      ...fields,
    });
  function expectBoth(expected: string, fields: Parameters<typeof makeAssistant>[0]) {
    expect(copies(makeAssistant(fields))).toEqual([expected, expected]);
  }

  it("preserves approval-expiry guidance in assistant history", () => {
    const message =
      "Codex node execution approval expired before a decision. Retry the action and approve the new request.";
    const errorMessage = message + " | INVALID_REQUEST";
    expectBoth(`⚠️ ${message}`, { errorMessage, errorCode: "INVALID_REQUEST" });
    expect(isAuthErrorMessage(errorMessage)).toBe(false);
  });

  it("keeps structured failure guidance when error text is missing", () => {
    expect(renderRecordedAssistantFailureCopy({ errorCode: "context_overflow" })).toBe(
      "Context overflow: prompt too large for the model. Try /reset (or /new) to start a fresh session, or use a larger-context model.",
    );
    expect(renderRecordedAssistantFailureCopy({})).toBeUndefined();
  });

  it.each([
    [
      { errorMessage: "Invalid session transcript entry: model_change PRIVATE_CANARY" },
      "OpenClaw couldn't read this conversation's history. Ask the Gateway operator to try `openclaw doctor --fix`. If it still fails, preserve the history and contact support with the Gateway logs.",
    ],
    [
      { errorCode: "incomplete_tool_call", errorMessage: "PRIVATE_PROVIDER_DETAIL" },
      "⚠️ The task couldn't finish. Some actions may have completed; check their results before continuing.",
    ],
    [
      { errorMessage: '{"error":{"message":"database is locked PRIVATE_CANARY"}}' },
      `${runFailure}\n\nError details: database is locked PRIVATE_CANARY`,
    ],
  ])("renders safe live guidance for %j", (fields, expected) => {
    expect(live(fields)).toBe(expected);
  });

  it("gives useful storage guidance without internal details", () => {
    const copy = live({ errorMessage: "disk I/O error" });
    expect(copy).toContain("couldn't save");
    expect(copy).toContain("Check the storage");
    expect(copy).toContain("openclaw logs --follow");
    expect(copy).not.toMatch(/SQLite|openai\/test-model|I\/O/);
  });

  it("gives the same reconciliation guidance in live replies and saved history", () => {
    const assistant = makeAssistant({
      errorMessage: "Session actor requires reconciliation before another command",
    });
    const copy = formatUserFacingAssistantErrorText(assistant);
    expect(copy).toContain("reopen the conversation");
    expect(copy).toContain("restart OpenClaw");
    expect(copy).not.toContain("Session actor");
    expect(renderRecordedAssistantFailureCopy(assistant)).toBe(copy);
  });

  it.each([
    ["user request", "57014"],
    ["statement timeout", "57014"],
    ["user request", undefined],
  ])("retains storage guidance for %s (code=%s) in live and saved replies", (cause, errorCode) => {
    const error = decodePostgresError({
      name: "error",
      code: "57014",
      message: `canceling statement due to ${cause} PRIVATE_STORAGE_DETAIL`,
    });
    expectBoth(
      `⚠️ PostgreSQL canceled a database operation or its statement timed out. Check the conversation for completed work before trying again. If it happens again, ask the operator to check PostgreSQL timeouts and server activity. ${ERROR_DETAILS_HINT}`,
      {
        errorMessage: error.message,
        errorType: error.name,
        errorCode,
      },
    );
  });

  it("keeps provider-owned 57014 errors out of storage cancellation handling", () => {
    const copy = "⚠️ The AI service needs a short break. Please try again in a few minutes.";
    expect(
      copies(
        makeAssistant({
          errorCode: "57014",
          errorType: "rate_limit_error",
          errorMessage: "Rate limit reached PRIVATE_PROVIDER_DETAIL",
        }),
      ),
    ).toEqual([`${copy}\n\nError details: Rate limit reached PRIVATE_PROVIDER_DETAIL`, copy]);
  });

  it.each([true, false])(
    "renders safe model memory guidance in live and saved replies (body-only=%s)",
    (bodyOnly) => {
      const detail = "model requires more system memory (10.2 GiB) than is available (5.1 GiB)";
      const body = JSON.stringify({ error: detail, private: "PRIVATE_PROVIDER_CANARY" });
      const assistant = makeAssistant({
        provider: "ollama",
        stopReason: "error",
        errorMessage: bodyOnly ? "500 Internal Server Error" : `500 ${body}`,
        errorBody: body,
      });
      const results = copies(assistant);
      for (const copy of results) {
        expect(copy).toMatch(/could not (?:be loaded|load)|couldn't load/i);
        expect(copy).toContain("memory");
        expect(copy).toContain("smaller model");
        expect(copy).toMatch(/free(?:ing)? (?:up )?memory/);
        expect(copy).not.toMatch(/PRIVATE_PROVIDER_CANARY|10\.2|5\.1|\{"error"/);
      }
      expect(results[0]).toBe(results[1]);
    },
  );

  it("renders loading facts consistently in live replies and saved history without provider prose", () => {
    const assistant = loading({
      model: "local/model",
      errorMessage: "PRIVATE_PROVIDER_DETAIL",
      errorBody: JSON.stringify({
        requestedContextLength: 49152,
        message: "PRIVATE_PROVIDER_DETAIL",
        nextStep: "PRIVATE_INJECTION",
      }),
    });
    const expected = String.raw`Could not load model "local\/model" with 49152 context tokens. Wait for loading to finish on the model server, then retry, or lower the model's configured context size.`;
    expect(copies(assistant)).toEqual([expected, expected]);
  });

  it("bounds, redacts, and escapes loading model labels", () => {
    const assistant = loading({
      model: `local/[model]\nAuthorization: Bearer sk-test ${"x".repeat(800)}`,
    });
    const copy = formatUserFacingAssistantErrorText(assistant);
    expect(renderRecordedAssistantFailureCopy(assistant)).toBe(copy);
    expect(copy).toContain(String.raw`local\/\[model\]`);
    expect(copy).not.toMatch(/sk-test|PRIVATE_DETAIL|\n/);
    expect(copy.length).toBeLessThan(500);
  });

  it("keeps malformed loading facts out of the copy", () => {
    const assistant = loading({
      errorBody: JSON.stringify({ requestedContextLength: Number.MAX_SAFE_INTEGER + 1 }),
    });
    expect(formatUserFacingAssistantErrorText(assistant)).toBe(
      `${runFailure}\n\nError details: PRIVATE_DETAIL`,
    );
    expect(renderRecordedAssistantFailureCopy(assistant)).toBeUndefined();
  });

  it("renders bounded guidance for a typed runtime code", () => {
    const code = "runner-offline";
    const error = Object.assign(new Error("private runtime diagnostic"), {
      name: "WorkerRunnerUnavailableError",
      code,
    });
    const runtimeCode = isNonProviderRuntimeCoordinationError(error) ? code : undefined;
    expect(renderRuntimeCoordinationFailureCopy(runtimeCode)).toBe(
      "⚠️ The device runner is offline. Reconnect it, retry later, or bring the session back to this gateway.",
    );
  });

  it("gives recovery guidance after a tool-result request is rejected", () => {
    const detail = "A maximum of 4 blocks with cache_control may be provided. Found 5.";
    const errorBody = JSON.stringify({
      error: {
        message: "All target providers failed.",
        attempts: [
          { status: 400, details: { error: { type: "invalid_request_error", message: detail } } },
        ],
      },
    });
    expect(
      live({
        errorCode: "400",
        errorMessage: `400: ${errorBody}`,
        errorBody,
      }),
    ).toBe(
      "The AI service couldn't accept this conversation. Start a new conversation with /new, or choose another model in the OpenClaw app.",
    );
  });

  it("gives the custom-model opt-out for rejected reasoning controls", () => {
    const detail = "'reasoning_effort' is not supported for this model";
    expectBoth(
      "This model endpoint does not support reasoning_effort. Set compat.supportsReasoningEffort: false on this model in your custom provider configuration and try again.",
      {
        provider: "custom-local",
        model: "reasoning-model",
        errorMessage: `400 ${JSON.stringify({ error: { type: "invalid_request_error", message: detail } })}`,
      },
    );
  });

  it("preserves the provider rejection across live and saved replies", () => {
    expectBoth(String.raw`LLM request rejected: Invalid service\_tier argument`, {
      errorMessage: "Invalid service_tier argument",
      errorType: "invalid_request_error",
      errorBody: "PRIVATE_NON_ERROR_BODY",
    });
    expectBoth(
      String.raw`LLM request rejected: gpt\-test does not support Ultrafast\. Choose a supported speed\.`,
      {
        errorMessage: "gpt-test does not support Ultrafast. Choose a supported speed.",
        errorType: "invalid_request_error",
      },
    );
  });

  it("explains an Ollama embedding model rejection in live and saved replies", () => {
    const errorBody = JSON.stringify({ error: '"bge-m3:latest" does not support chat' });
    expectBoth(
      String.raw`bge\-m3\:latest is an embedding model and cannot chat; pick a chat model with /model (or remove it from models.providers.ollama.models).`,
      { provider: "ollama", model: "bge-m3:latest", errorMessage: "400 " + errorBody, errorBody },
    );
  });

  it("unwraps direct and nested upstream rejections with status prefix", () => {
    const prefix = "422 Unprocessable Entity: ";
    const inner = JSON.stringify({
      error: { type: "invalid_request_error", message: "Unsupported parameter" },
      request: { input: "PRIVATE_PROMPT" },
    });
    for (const errorMessage of [
      prefix + inner,
      JSON.stringify({ error: { type: "invalid_request_error", message: prefix + inner } }),
    ]) {
      expectBoth("LLM request rejected: Unsupported parameter", { errorMessage });
    }
  });

  it.each([
    JSON.stringify({
      error: { type: "invalid_request_error", message: '{"input":"PRIVATE_PROMPT"}' },
    }),
    "422 Unprocessable Content: <html>PRIVATE_PROMPT</html>",
    '400 Bad Request: [{"input":"PRIVATE_PROMPT"}]',
    '422 Unprocessable Entity: [{"input":"PRIVATE_PROMPT"',
  ])("keeps raw response bodies out of live and saved replies: %s", (errorMessage) => {
    for (const copy of copies(makeAssistant({ errorMessage }))) {
      expect(copy).not.toContain("PRIVATE");
    }
    expect(renderFormatErrorCopy(errorMessage)).toBe(PROVIDER_SCHEMA_REJECTION_USER_TEXT);
  });

  it("handles partial model context", () => {
    expect(renderAssistantRequestFailureCopy({ model: "test-model" })).toBe(runFailure);
  });
});

it("gives compacted-history recovery guidance for structured and terminal item conflicts", () => {
  const expected =
    "⚠️ The AI service could not recover saved conversation state (item_conflict). Retry this turn. If it still fails, run /compact or choose another model, and share the Gateway logs with the operator.";
  for (const message of [
    {
      errorCode: "item_conflict",
      errorType: "invalid_request_error",
      errorMessage: "An input item conflicts with an existing record.",
    },
    { errorMessage: "LLM request rejected: An input item conflicts with an existing record." },
  ]) {
    expect(renderRecordedAssistantFailureCopy(message)).toBe(expected);
    expect(
      formatUserFacingAssistantErrorText(makeAssistant({ ...message, stopReason: "error" })),
    ).toBe(expected);
  }
  expect(renderRecordedAssistantFailureCopy({ errorMessage: expected })).toBe(expected);
});

it("appends the provider's reason to classified and generic failure copy", () => {
  const cases = [
    [
      '502 {"error":{"message":"Upstream provider openai returned 429: Rate limit reached","type":"upstream_error"}}',
      "Upstream provider openai returned 429: Rate limit reached",
    ],
    [
      '529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
      "Overloaded",
    ],
    [
      '402 {"error":{"message":"Your credit balance is too low."}}',
      "Your credit balance is too low.",
    ],
    ["Provider stream ended without a reason", "Provider stream ended without a reason"],
  ] as const;
  for (const [raw, detail] of cases) {
    const assistant = makeAssistant({ errorMessage: raw });
    const live = formatUserFacingAssistantErrorText(assistant);
    expect(live.endsWith(`\n\nError details: ${detail}`)).toBe(true);
    expect(live.split(detail)).toHaveLength(2);
  }
  for (const raw of [
    "connect ECONNREFUSED 10.0.0.5:11434",
    '400 {"error":{"type":"invalid_request_error","message":"Bad tool schema"}}',
    '429 {"error":{"type":"rate_limit_error","message":"Rate limit reached: try again in 20s"}}',
  ]) {
    const text = formatUserFacingAssistantErrorText(makeAssistant({ errorMessage: raw }));
    expect(text).not.toContain("Error details:");
  }
});

it("reads the requested model's reason after fallbacks fail", () => {
  const error = new FailoverError("All models failed (2)", {
    reason: "server_error",
    rawError: "fallback timed out",
    requested: { provider: "openai", model: "gpt-5.4" },
    attempts: [
      {
        provider: "openai",
        model: "gpt-5.4",
        reason: "server_error",
        status: 502,
        error: '502 {"error":{"message":"Upstream gateway failed"}}',
        errorIsProviderDiagnostic: true,
      },
      { provider: "anthropic", model: "claude", reason: "timeout", error: "timed out" },
    ],
  });
  expect(appendFailoverErrorDetail("⚠️ Failed.", error)).toBe(
    "⚠️ Failed.\n\nError details: Upstream gateway failed",
  );
});

it("shows timeout diagnostics without inventing a duration for generic errors", () => {
  const idle = formatUserFacingAssistantErrorText(
    makeAssistant({ errorMessage: "LLM idle timeout (120s): no response from model" }),
  );
  expect(idle).toContain(
    "Error details: Model response watchdog limit: 120s; elapsed time not reported; no response from model",
  );
  expect(appendProviderErrorDetail("Timed out.", "Request timed out.", "timeout")).toBe(
    "Timed out.\n\nError details: Timeout stage and duration were not reported.",
  );
  expect(appendProviderErrorDetail("Failed.", "Connection error.", "timeout")).toBe("Failed.");
});

it("applies direct and group timeout-detail settings without losing safe shared facts", () => {
  const error = new FailoverError("Request timed out.", {
    reason: "timeout",
    rawError: "LLM idle timeout (120s): no response from model",
  });
  expect(appendAudienceFailureDetail("Failed.", error, { ChatType: "direct" })).toContain("120s");
  expect(appendAudienceFailureDetail("Failed.", error, { ChatType: "group" })).toBe("Failed.");
  expect(
    appendAudienceFailureDetail(
      "Failed.",
      error,
      { ChatType: "group" },
      {
        messages: { providerErrorDetails: { group: true } },
      },
    ),
  ).toContain("120s");
  expect(
    appendAudienceFailureDetail(
      "Failed.",
      error,
      { ChatType: "direct" },
      {
        messages: { providerErrorDetails: { direct: false } },
      },
    ),
  ).toBe("Failed.");
});

it("keeps known native timeout details in opted-in shared replies", () => {
  const detail =
    "Execution time limit reached; elapsed: 1200.003829s; limit: 1200s; pending stage: saving conversation progress.";
  expect(appendProviderErrorDetail("Failed.", detail, "timeout", undefined, true)).toBe(
    "Failed.\n\nError details: " + detail,
  );
});

it("does not share unstructured timeout diagnostics", () => {
  expect(
    appendProviderErrorDetail(
      "Failed.",
      "Timeout while reading Confidential Forecast",
      "timeout",
      undefined,
      true,
    ),
  ).toBe("Failed.");
  const error = new FailoverError("Request timed out.", {
    reason: "timeout",
    timeout: { timeoutPhase: "provider", retryCount: 6 },
  });
  expect(appendFailoverErrorDetail("Failed.", error, true)).toBe(
    "Failed.\n\nError details: Stage: model request; duration not reported; retries: 6.",
  );
});

it.each([false, true])("does not disclose timeout payload echoes (shared=%s)", (shared) => {
  expect(
    appendProviderErrorDetail(
      "Failed.",
      '408 {"error":{"message":"Timeout while processing private project summary"}}',
      "timeout",
      undefined,
      shared,
    ),
  ).toBe("Failed.");
});

it("keeps the aggregate provider diagnostic when the requested attempt has no diagnostic", () => {
  const error = new FailoverError("All models failed", {
    reason: "server_error",
    rawError: '502 {"error":{"message":"Upstream unavailable"}}',
    requested: { provider: "openai", model: "example" },
    attempts: [
      { provider: "openai", model: "example", reason: "unknown", error: "Local setup failure" },
    ],
  });
  expect(appendFailoverErrorDetail("Failed.", error)).toBe(
    "Failed.\n\nError details: Upstream unavailable",
  );
});

it("keeps the requested timeout stage and retries separate from fallback failures", () => {
  const requested = { provider: "openai", model: "example" };
  const fallback = { provider: "other", model: "example" };
  const attempts: FallbackAttempt[] = [];
  appendFailedCandidateAttempt({
    attempts,
    candidate: requested,
    error: new FailoverError("Request timed out.", {
      ...requested,
      reason: "timeout",
      rawError: "Request timed out.",
      timeout: { timeoutPhase: "provider", retryCount: 6 },
    }),
  });
  const lastError = new FailoverError("Unavailable", { ...fallback, reason: "server_error" });
  appendFailedCandidateAttempt({ attempts, candidate: fallback, error: lastError });
  let error: unknown;
  try {
    throwFallbackFailureSummary({
      attempts,
      lastError,
      label: "models",
      formatAttempt: (attempt) => attempt.error,
      candidates: [
        { ...requested, routeOrigin: "requested", routeResolution: "resolved" },
        { ...fallback, routeOrigin: "configured-fallback", routeResolution: "resolved" },
      ],
    });
  } catch (failure) {
    error = failure;
  }
  expect(appendFailoverErrorDetail("Failed.", error)).toBe(
    "Failed.\n\nError details: Stage: model request; duration not reported; retries: 6.",
  );
});

it("strips account identifiers from the provider's reason", () => {
  const live = (message: string) =>
    formatUserFacingAssistantErrorText(
      makeAssistant({ errorMessage: `429 ${JSON.stringify({ error: { message } })}` }),
    ).split("\n\nError details: ")[1];
  expect(
    live(
      "Rate limit reached for gpt-6.3-astra in organization org-Xy12AbCdEf on tokens per min (TPM): Limit 2000000, Used 1998500, Requested 4200. Please try again in 30ms.",
    ),
  ).toBe(
    "Rate limit reached for gpt-6.3-astra in organization [id] on tokens per min (TPM): Limit 2000000, Used 1998500, Requested 4200. Please try again in 30ms.",
  );
  expect(live("Quota exceeded for proj_Ab12Cd34Ef. Contact owner@example.com.")).toBe(
    "Quota exceeded for [id]. Contact [email].",
  );
});

it("strips IPv6, bracketed hosts, host ports and single-segment private paths", () => {
  for (const identifier of [
    "::1",
    "::1.",
    "2001:db8::",
    "2001:db8::1",
    "fe80::1%eth0",
    "::ffff:192.0.2.1",
    "[::1]:8080",
    "[2001:db8::1]:443",
    "[private-host]:8080",
    "localhost:11434",
    "api.example.com:443",
    "C:\\secret",
    "C:/secret",
    "C:\\Users\\private\\key.txt",
    "\\\\server\\share\\secret",
    "~/secret",
    "~\\secret",
    "/secret",
  ]) {
    const raw = JSON.stringify({ error: { message: "Upstream failed at " + identifier } });
    for (const shared of [false, true]) {
      const text = appendProviderErrorDetail("Failed.", raw, "server_error", undefined, shared);
      expect(text).toContain("Error details: Upstream failed at");
      expect(text).not.toContain(identifier);
    }
  }
  expect(
    appendProviderErrorDetail(
      "Failed.",
      "Upstream failed at 2001:db8:abcd:1234:5678:9abc:def0:1234: unavailable",
      "server_error",
    ),
  ).toBe("Failed.\n\nError details: Upstream failed at [ip]: unavailable");
  expect(
    appendProviderErrorDetail(
      "Failed.",
      "Upstream returned 429: Rate limit reached",
      "server_error",
    ),
  ).toContain("429: Rate limit reached");
  expect(
    appendProviderErrorDetail("Failed.", "Overloaded. Retry after 12:30", "server_error"),
  ).toBe("Failed.\n\nError details: Overloaded. Retry after 12:30");
});

it("preserves provider details in shared formatting when direct delivery opts out", () => {
  const message = makeAssistant({
    errorMessage: '502 {"error":{"message":"Upstream refused this request"}}',
  });
  expect(formatUserFacingAssistantErrorText(message)).toContain("Error details:");
  expect(
    formatUserFacingAssistantErrorText(message, {
      cfg: { messages: { providerErrorDetails: { direct: false } } },
    }),
  ).toBe(formatUserFacingAssistantErrorText(message));
});

describe("ACP agent response detail", () => {
  it("classifies the simple internal-error envelope without changing its original response", () => {
    const message = "Internal error: 404 This model is no longer available to new users.";
    const error = new AcpRuntimeError("ACP_TURN_FAILED", "401 PRIVATE_WRAPPER_DIAGNOSTIC", {
      agentResponse: { message, code: -32603 },
    });
    const facts = resolveReplyFailoverFacts(error, error.message);
    expect(facts).toMatchObject({
      reason: "model_not_found",
      agentResponse: { message, code: -32603 },
    });
    expect(facts.providerRequestError?.userMessage).toContain("Choose another model");
    expect(appendFailoverErrorDetail(facts.providerRequestError!.userMessage, error)).not.toMatch(
      /Error details:|PRIVATE_/,
    );
    expect(error.message).toBe("401 PRIVATE_WRAPPER_DIAGNOSTIC");
    const auth = new AcpRuntimeError("ACP_TURN_FAILED", "404 PRIVATE_WRAPPER_DIAGNOSTIC", {
      agentResponse: {
        message: "Authentication required: Sign in again to continue.",
        code: -32000,
      },
    });
    expect(resolveReplyFailoverFacts(auth, auth.message).reason).toBe("auth");
    const unclassified = new AcpRuntimeError("ACP_TURN_FAILED", "404 PRIVATE_WRAPPER_DIAGNOSTIC", {
      agentResponse: { message: "Internal error: Request denied for this action.", code: -32603 },
    });
    expect(resolveReplyFailoverFacts(unclassified, unclassified.message).reason).toBeUndefined();
    expect(appendFailoverErrorDetail("Failed.", unclassified)).toContain(
      "Error details: Request denied for this action.",
    );
  });

  it.each([
    [
      "The action is not available for this account.",
      "The action is not available for this account.",
    ],
    ["Authentication required: Sign in again to continue.", "Sign in again to continue."],
    ['503 {"error":{"message":"Service capacity reached"}}', "Service capacity reached"],
  ])("shows a proven reason without host diagnostics: %s", (message, detail) => {
    const error = new AcpRuntimeError("ACP_TURN_FAILED", "host stderr PRIVATE_DIAGNOSTIC", {
      agentResponse: { message, code: -32603 },
    });
    for (const shared of [false, true]) {
      expect(appendFailoverErrorDetail("Failed.", error, shared)).toBe(
        `Failed.\n\nError details: ${detail}`,
      );
    }
  });

  it("keeps foreign failover detail without trusting response metadata", () => {
    const malformed = {
      name: "FailoverError",
      reason: "unknown",
      agentResponse: { message: 42, code: -32603 },
    };
    const agentResponse = { message: "Internal error: SPOOFED_AGENT_REASON", code: -32603 };
    const spoofed = {
      ...malformed,
      reason: "server_error",
      rawError: '500 {"error":{"message":"Ordinary provider failure"}}',
      agentResponse,
    };
    const requested = { provider: "fixture-provider", model: "requested" };
    for (const { error, detail } of [
      { error: malformed, detail: undefined },
      {
        error: toErrorObject(spoofed, "Non-Error thrown"),
        detail: "Ordinary provider failure",
      },
      {
        error: {
          ...spoofed,
          requested,
          attempts: [
            {
              ...requested,
              reason: "server_error",
              error: '500 {"error":{"message":"Requested provider failure"}}',
              errorIsProviderDiagnostic: true,
              agentResponse,
            },
          ],
        },
        detail: "Requested provider failure",
      },
    ]) {
      const expected = detail ? `Failed.\n\nError details: ${detail}` : "Failed.";
      expect(coerceToFailoverError(error)).toBe(error);
      const enriched = coerceToFailoverError(error, { authMode: "token" });
      expect(enriched).toBeInstanceOf(FailoverError);
      for (const value of [error, enriched]) {
        const described = describeFailoverError(value);
        expect(described.agentResponse).toBeUndefined();
        expect(described.reason).toBe(detail ? "server_error" : "unknown");
        expect(appendFailoverErrorDetail("Failed.", value)).toBe(expected);
      }
    }
  });

  it("does not infer an agent response from host text or an arbitrary cause", () => {
    const message = "The action is not available for this account.";
    const marked = new AcpRuntimeError("ACP_TURN_FAILED", "host diagnostic", {
      agentResponse: { message, code: -32603 },
    });
    for (const error of [
      new AcpRuntimeError("ACP_TURN_FAILED", message),
      new Error("host failure", { cause: marked }),
    ]) {
      expect(appendFailoverErrorDetail("Failed.", error)).toBe("Failed.");
    }
  });

  it.each([
    "Internal error: 404 This model is no longer available to new users.",
    "Internal error: model requires more system memory (10.2 GiB) than is available (5.1 GiB)",
    "Internal error: connect ECONNREFUSED 10.0.0.5:11434",
    'Internal error: 408 {"error":{"message":"Timeout while processing PRIVATE_PROMPT"}}',
    'Internal error: 400 {"error":{"type":"invalid_request_error","message":"Bad tool schema PRIVATE_PROMPT"}}',
    "Internal error: 502 <html>PRIVATE_PROMPT</html>",
    'Internal error: {"input":"PRIVATE_PROMPT"}',
    "Internal error",
    "",
  ])("keeps transport, schema and raw bodies out of details: %s", (message) => {
    const error = new AcpRuntimeError("ACP_TURN_FAILED", "host diagnostic", {
      agentResponse: { message, code: -32603 },
    });
    for (const shared of [false, true]) {
      expect(appendFailoverErrorDetail("Failed.", error, shared)).toBe("Failed.");
    }
  });
});
