import { APIError } from "openai/core/error";
import { describe, expect, it } from "vitest";
import { projectProviderError } from "../../../packages/ai/src/utils/provider-error.js";
import { resolveFailoverReasonFromError } from "../failover-error.js";
import { resolveRetryAfterMs } from "../failover/retry-evidence.js";
import { makeAssistantMessageFixture as message } from "../test-helpers/assistant-message-fixtures.js";
import {
  buildAssistantFailoverSignal as signal,
  classifyAssistantFailoverReason as classify,
} from "./assistant-message-failures.js";

describe("buildAssistantFailoverSignal provider timing", () => {
  const signalFor = (error: unknown) => signal(message(projectProviderError(error)));
  const exhaustedTokens = {
    "x-ratelimit-remaining-tokens": "0",
    "x-ratelimit-reset-tokens": "5m",
  };
  const tpm = "Rate limit reached for gpt in organization org-synthetic on tokens per min (TPM)";

  it.each([
    [`${tpm}. Please try again in 6s.`, 6_000],
    [tpm, 300_000],
  ])("uses the explicit retry delay or falls back to the bucket refill: %s", (text, delay) => {
    const error = new APIError(429, { message: text }, undefined, new Headers(exhaustedTokens));
    expect(signalFor(error).retryAfterMs).toBe(delay);
  });

  it.each([
    ["Too many requests", 300_000],
    [`Invalid value for 'mode': "Retry in 2 seconds."`, 300_000],
    ["Please try again in 6 seconds.", 6_000],
  ] as const)(
    "keeps the bucket reset until the selected wait is known (%s)",
    (current, expected) => {
      const error = new APIError(
        429,
        { message: "Please retry in 2 seconds.", attempts: [{ status: 429, message: current }] },
        undefined,
        new Headers(exhaustedTokens),
      );
      const projection = projectProviderError(error);
      expect(signal(message(projection)).retryAfterMs).toBe(expected);
      expect(
        signal(message({ ...projection, errorMessage: "429 busy", errorBody: undefined }))
          .retryAfterMs,
      ).toBeUndefined();
      expect(JSON.stringify(projection)).not.toContain("resetAfterMs");
    },
  );

  it.each([
    { type: "insufficient_balance", code: "rate_limit_error" },
    { code: "insufficient_balance", type: "rate_limit_error" },
    { error: { type: "insufficient_balance" } },
    { details: JSON.stringify({ error: { type: "insufficient_balance" } }) },
    { details: JSON.stringify({ type: "insufficient_balance" }) },
    {
      details: JSON.stringify({
        attempts: [
          { type: "insufficient_balance", status: 429, message: "Insufficient account balance" },
        ],
      }),
    },
  ])("retains the selected attempt's billing labels (%j)", (fields) => {
    const error = new APIError(
      429,
      { attempts: [{ status: 429, message: "Insufficient account balance", ...fields }] },
      undefined,
      new Headers(),
    );
    expect(classify(message(projectProviderError(error)), { providerOwner: null })).toBe("billing");
  });

  it.each(["body", "data"])("uses the same final failure from response.%s on both paths", (key) => {
    for (const encoded of [false, true]) {
      const body = {
        attempts: [
          { status: 503, message: "Service unavailable" },
          { status: 429, message: "Insufficient account balance", type: "insufficient_balance" },
        ],
      };
      const error = Object.assign(new Error("Service unavailable"), {
        status: 503,
        response: { [key]: encoded ? JSON.stringify(body) : body },
      });
      expect(resolveFailoverReasonFromError(error)).toBe("billing");
      expect(classify(message(projectProviderError(error)), { providerOwner: null })).toBe(
        "billing",
      );
    }
  });

  it.each([
    ["Retry in 6 seconds.", 6_000],
    [{ message: "Retry in 6 seconds." }, 6_000],
    [{ error: { message: "Retry in 6 seconds." } }, 6_000],
    [{ received: { message: "Retry in 6 seconds." } }, 300_000],
    ['429 {"trace":{"message":"Retry in 6 seconds."}}', 300_000],
    [
      'HTTP 429 Too Many Requests: {"trace":{"message":"Retry in 6 seconds."},"error":{"message":"Retry in 12 seconds."}}',
      12_000,
    ],
    ['429\nevent: error\ndata: {"received":{"message":"Retry in 6 seconds."}}', 300_000],
    [{ message: '429 {"trace":{"message":"Retry in 6 seconds."}}' }, 300_000],
    ['429 {"message":"Retry in 6 seconds."', 300_000],
    [{ message: `Invalid value for 'mode': "Retry in 6 seconds."` }, 300_000],
  ] as const)("reads only the current wait in a detached response (%j)", (body, expected) => {
    const error = Object.assign(new Error("Too many requests"), {
      status: 429,
      headers: new Headers(exhaustedTokens),
      response: { body },
    });
    expect(resolveRetryAfterMs(error.message, Date.now(), error)).toBe(expected);
    expect(signalFor(error).retryAfterMs).toBe(expected);
  });

  it.each([
    ["Too many requests", 2_000],
    ["Retry in 6 seconds.", 6_000],
    ["Retry in 75 seconds.", 75_000],
  ] as const)("ignores request echoes in serialized attempt details (%s)", (text, expected) => {
    const record = { message: text, request: { input: "Retry in 75 seconds." } };
    for (const details of [record, JSON.stringify(record), "429 " + JSON.stringify([record])]) {
      const error = Object.assign(new Error("Too many requests"), {
        status: 429,
        headers: new Headers({ "retry-after": "2" }),
        response: { body: { attempts: [{ status: 429, message: "Too many requests", details }] } },
      });
      expect(resolveRetryAfterMs(error.message, Date.now(), error)).toBe(expected);
      expect(signalFor(error).retryAfterMs).toBe(expected);
    }
  });

  it.each(["body", "data"])("uses the last attempt under response.%s for timing", (key) => {
    const error = Object.assign(new Error("Too many requests"), {
      status: 429,
      headers: new Headers(exhaustedTokens),
      response: {
        [key]: {
          attempts: [
            { status: 429, message: "Retry in 75 seconds." },
            { status: 429, message: "Retry in 6 seconds." },
          ],
        },
      },
    });
    expect(resolveRetryAfterMs(error.message, Date.now(), error)).toBe(6_000);
    expect(signalFor(error).retryAfterMs).toBe(6_000);
  });

  it.each([
    [
      { details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "12s" }] },
      12_000,
    ],
    [{ message: "Please retry after 6 seconds." }, 6_000],
    [{ message: "Too many requests" }, undefined],
  ] as const)("ignores a stale wait in a streamed API error (%j)", (current, expected) => {
    const attempts = [{ message: "Retry in 75 seconds." }, { status: 429, ...current }];
    const data = JSON.stringify({ error: { code: 429, message: "Too many requests", attempts } });
    const text = "Google Interactions API error HTTP 429: : ping\n\nevent: error\ndata: " + data;
    const error = Object.assign(new Error(text), { status: 429 });
    expect(resolveRetryAfterMs(text, Date.now(), error)).toBe(expected);
    expect(signal(message({ errorMessage: text })).retryAfterMs).toBe(expected);

    // The host redacts a raw event before storing its message. Only a typed
    // service minimum travels separately and survives without the prose.
    const projection = projectProviderError(error);
    const minimum = "details" in current ? expected : undefined;
    expect(projection.retryAfterMs).toBe(minimum);
    expect(projection.errorMessage).not.toContain("75 seconds.");
    expect(signal(message(projection)).retryAfterMs).toBe(minimum);
  });

  it("keeps Gemini RetryInfo that body truncation would cut off, in any key order", () => {
    const body = JSON.stringify({
      error: {
        code: 429,
        status: "RESOURCE_EXHAUSTED",
        message: "You exceeded your current quota.",
        details: [
          {
            "@type": "type.googleapis.com/google.rpc.QuotaFailure",
            violations: [{ quotaMetric: "synthetic-quota-metric".repeat(60) }],
          },
          { retryDelay: "32s", "@type": "type.googleapis.com/google.rpc.RetryInfo" },
        ],
      },
    });
    expect(body.indexOf("retryDelay")).toBeGreaterThan(1_000);
    const error = Object.assign(new Error("429 Too Many Requests"), { status: 429, body });
    const projection = projectProviderError(error);
    expect(projection.errorBody).not.toContain("retryDelay");
    expect(projection.retryAfterMs).toBe(32_000);
    expect(signalFor(error).retryAfterMs).toBe(32_000);
  });
});

describe("classifyAssistantFailoverReason", () => {
  it("recognizes an NVIDIA outage without a loaded provider only when both details agree", () => {
    const errorBody = JSON.stringify({
      detail: "Function id 'sample': DEGRADED function cannot be invoked",
    });
    const error = message({ provider: "nvidia", errorMessage: `400 ${errorBody}`, errorBody });
    expect(classify(error, { providerOwner: null })).toBe("server_error");
    expect(classify({ ...error, errorBody: "{}" }, { providerOwner: null })).toBe("format");
  });

  it("uses the recorded provider floor even when the display message was clipped", () => {
    const error = message({
      errorMessage: "429: rate limited; Retry-After: 7 seconds",
      errorCode: "rate_limit_exceeded",
      retryAfterMs: 62_500,
    });
    expect(signal(error).retryAfterMs).toBe(62_500);
    expect(signal({ ...error, retryAfterMs: null }).retryAfterMs).toBe(Infinity);
    const billing = {
      ...error,
      errorMessage: "402: account balance exhausted",
      errorCode: "insufficient_quota",
    };
    expect(classify(billing, { providerOwner: null })).toBe("billing");
  });
  const stalled = message({
    api: "openai-completions",
    provider: "opencode-go",
    model: "deepseek-v4-flash",
    errorMessage: "opencode-go stream timed out after provider-owned SSE boundary stalled",
    content: [],
  });

  it.each([
    "ENOTFOUND",
    "UND_ERR_CONNECT_TIMEOUT",
    "UND_ERR_DNS_RESOLVE_FAILED",
    "UND_ERR_CONNECT",
    "UND_ERR_SOCKET",
    "UND_ERR_HEADERS_TIMEOUT",
    "UND_ERR_BODY_TIMEOUT",
  ])("classifies structured %s assistant errors as timeouts", (errorCode) => {
    const error = {
      ...stalled,
      provider: "demo-provider",
      errorCode,
      errorMessage: "provider connection closed",
    };
    expect(classify(error)).toBe("timeout");
  });

  it.each([400, 401, 402, 403, 404])(
    "does not classify malformed tool arguments of length %s as auth failures",
    (argumentChars) => {
      const error = message({
        provider: "anthropic",
        errorMessage: "Provider completed tool call with malformed JSON arguments",
        errorCode: "malformed_tool_call_arguments",
        errorBody: JSON.stringify({
          code: "malformed_tool_call_arguments",
          argumentChars,
          argumentHash: "synthetic-hash",
          repairAttempted: true,
        }),
        content: [],
      });
      expect(classify(error, { providerOwner: null })).toBeNull();
    },
  );

  it.each([
    [stalled, "timeout"],
    [{ ...stalled, stopReason: "aborted" }, null],
    [
      message({
        errorMessage: "400 Param Incorrect",
        errorCode: "400",
        errorBody:
          '{"code":"400","message":"Param Incorrect","param":"Not supported model some-model-id"}',
      }),
      "model_not_found",
    ],
  ] as const)("classifies assistant failure %j as %s", (error, reason) => {
    expect(classify(error)).toBe(reason);
  });
});
