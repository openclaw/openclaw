import { describe, expect, it } from "vitest";
import { assignTransportErrorDetails } from "../../../packages/ai/src/transports/transport-stream-shared.js";
import { buildAssistantFailoverSignal } from "../embedded-agent-helpers/assistant-message-failures.js";
import { makeAssistantMessageFixture } from "../test-helpers/assistant-message-fixtures.js";
import { isCloudCodeAssistFormatError } from "./classify-core.js";
import {
  classifyFailoverReason,
  classifyFailoverSignal,
  isAuthErrorMessage,
  isBillingErrorMessage,
  isServerErrorMessage,
  isTimeoutErrorMessage,
} from "./classify.js";
import { shouldRetryFailoverSignal } from "./retry-evidence.js";
import { renderRateLimitOrOverloadedCopy } from "./user-copy.js";

const noPlugin = { providerPlugin: null };
const llamaStartupBanner = `llama.cpp backend initialized\n${".".repeat(180)}\n`;
type Signal = Parameters<typeof classifyFailoverSignal>[0];
type Options = Parameters<typeof classifyFailoverSignal>[1];
const validation = { errorType: "invalid_request_error", code: "unknown_parameter" };
const validationSignal = (status: number) => ({
  status,
  message: `${status} Unknown parameter: 'logprobs'`,
  ...validation,
});
const rateLimitCode = "rate_limit_exceeded";
const claudeLoginTimeLimit =
  "Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login` to sign in again, or use `claude setup-token` and set CLAUDE_CODE_OAUTH_TOKEN for unattended jobs";
const rejected = { code: rateLimitCode, message: "Request rejected" };
const promptRejection = {
  code: rateLimitCode,
  message: "This prompt is longer than the free tier allows for a single request. Shorten it.",
};
const validationError = {
  type: validation.errorType,
  code: validation.code,
  message: "Unsupported parameter: context_length_exceeded",
};
const restarting = {
  type: validation.errorType,
  code: "model_temporarily_unavailable",
  message:
    "Model synthetic-model is not in its catalog right now. It was being served moments ago, so its host is probably restarting; retry in 15 s.",
};
function classifyRecorded(
  error: Record<string, unknown>,
  {
    status = 503,
    headline = String(error.message),
    headers = { "retry-after": "15" },
    errorBody = "",
  }: {
    status?: number;
    headline?: string;
    headers?: Record<string, string>;
    errorBody?: string;
  } = {},
) {
  const output = makeAssistantMessageFixture({ provider: "synthetic" });
  assignTransportErrorDetails(output, {
    status,
    message: `${status} ${headline}`,
    error,
    ...(errorBody && { errorBody }),
    headers: new Headers(headers),
  });
  const signal = buildAssistantFailoverSignal(output);
  const classification = classifyFailoverSignal(signal, noPlugin);
  return { classification, retry: shouldRetryFailoverSignal({ signal, classification }) };
}
const outageRetry = {
  classification: { kind: "reason", reason: "server_error", retryAfterMs: 15_000 },
  retry: true,
};
const terminal = { classification: { kind: "reason", reason: "format" }, retry: false };

describe("failover classification", () => {
  it.each([
    "model requires more system memory (10.2 GiB) than is available (5.1 GiB)",
    "CUDA out of memory. Tried to allocate 512 MiB",
    "llama_model_load: failed to allocate memory",
    "llama_model_load: unable to allocate CUDA0 buffer",
    "llama_context: failed to allocate compute buffers",
    `${llamaStartupBanner}llama_context: failed to allocate compute buffers`,
    "insufficient memory to load model",
    "failed to load model: not enough system memory",
    "process ran out of memory while loading model weights",
    "llama-server reported out-of-memory during startup: allocation failed",
  ])("does not replay a model memory failure even with HTTP 500: %s", (message) => {
    const signal = { status: 500, message, provider: "ollama" };
    const classification = classifyFailoverSignal(signal, noPlugin);
    expect(classification).toEqual({ kind: "reason", reason: "route_unavailable" });
    expect(classifyFailoverReason(message, noPlugin)).toBe("route_unavailable");
    expect(shouldRetryFailoverSignal({ signal, classification })).toBe(false);
  });

  it("preserves model memory evidence carried only in the provider body", () => {
    expect(
      classifyFailoverSignal(
        {
          status: 500,
          message: "500 Internal Server Error",
          details: ["model requires more system memory (10.2 GiB) than is available (5.1 GiB)"],
        },
        noPlugin,
      ),
    ).toEqual({ kind: "reason", reason: "route_unavailable" });
  });

  it.each([
    "500 Internal Server Error",
    "out of memory",
    "insufficient memory",
    "failed to allocate memory for the HTTP response",
    `${llamaStartupBanner}failed to allocate compute buffers`,
    "model endpoint failed: out of memory in request cache",
    "oMLX memory guard aborted this request mid-prefill: process memory limit exceeded",
    "oMLX prefill memory guard rejected this prompt",
  ])("keeps unrelated HTTP 500s retryable: %s", (message) => {
    const signal = { status: 500, message, provider: "openai" };
    const classification = classifyFailoverSignal(signal, noPlugin);
    expect(classification).toEqual({ kind: "reason", reason: "server_error" });
    expect(shouldRetryFailoverSignal({ signal, classification })).toBe(true);
  });

  const rejections = [
    "'claude-zzz-9-9' does not support the `speed` parameter. This feature is only available on supported models.",
    "This model doesn't support the logprobs option",
    "The provider cannot accept field 'logprobs'",
    "This endpoint does not currently allow the parameter top_k",
    "does not support provider option fast_pretreatment",
    "This model endpoint does not support reasoning_effort.",
    "Unrecognized request argument supplied: logprobs",
    'Unrecognized field "quoteTimestamp"',
    "Unknown parameter: 'input[0].content[0].image_url'",
    "Unknown request parameter.",
    "Unsupported parameter: messages.1.reasoning_content",
    "Unsupported parameter temperature",
    "Unsupported 'logprobs' parameter",
    "Unsupported parameter value for dimensions: 4",
    "Unsupported thinking field",
    "unsupported_parameter",
    "Invalid parameter provider-key",
    "Invalid service_tier argument",
    "code 1210: invalid request parameters",
    "Client specified an invalid argument",
    "InternalError.Algo.InvalidParameter: Value error, batch size is invalid, it should not be larger than 10.: input.contents",
    "Invalid value \"high\" for parameter 'mode'",
    "Invalid value for 'temperature'.",
    "Invalid value 'off' for reasoning.effort.",
    "property 'reasoning' is unsupported",
    "unrecognized property 'reasoning_content'",
    "The 'logprobs' option was not accepted",
    "The 'reasoning.effort' parameter is not supported",
    "The requested parameter is not supported for this model",
    "`file` attachment-intent parameter is not supported",
    "The parameter input specified in the request is not valid.",
    "Parameter top_k is deprecated for this model.",
    "The model parameter `max_tokens` is deprecated; use `max_completion_tokens`.",
    "`temperature` is deprecated for this model.",
    "'reasoning_effort' is not supported for this model",
    "reasoning is required; reasoning_content is unsupported",
    "'logprobs' is not a valid parameter",
    "Unsupported value: 'off' is not supported with the 'reasoning_effort' parameter.",
    "Unsupported reasoning_effort",
    "Unsupported reasoning.effort; supported values are: low, medium",
    "Invalid reasoning_effort. Supported values are: low.",
    "Extra inputs are not permitted: body.dimensions",
    "The `speed` parameter can't be used with this model",
    "The `speed` parameter is unavailable for this model",
    "Unrecognized request argument supplied: 'temporarily unavailable'",
    "Unknown field: temporarily_unavailable",
    "Unsupported reasoning effort.",
    "Invalid reasoning_effort",
    "Reasoning summaries are not supported for this reasoning effort.",
    "Invalid service tier with reasoning effort high.",
    "The selected Codex model does not support audio input.",
    "does not support input videos",
    "gpt-test does not support Ultrafast. Choose a supported speed.",
    "The requested combination of response modalities (TEXT) is not supported by the model.",
    "invalid input",
    "input must be a string",
    "batch size is invalid, it should not be larger than 3",
    "Invalid top_p: expected a value less than or equal to 1.",
    "Invalid schema for function 'lookup': parameters must be an object",
    "You are not allowed to sample from this model",
    "The request could not be completed",
    "Fix the request and retry",
    "The `speed` parameter can't be used with this model. Remove it and retry in 15 seconds.",
    "Request rejected; try again in 20 seconds",
    "The `speed` parameter is temporarily unavailable; remove it",
    "These options are currently unavailable; remove them",
    "The model is restarting; drop the service_tier field",
    "At capacity for this argument",
    "The unsupported_property is temporarily rejected",
    "Image input is temporarily unavailable; remove it",
    "Audio is currently unavailable for this model; send text",
    "Tool input is temporarily rejected",
    "Choose another model. Image input is unavailable right now",
    "Temporarily unavailable",
    "The model is temporarily limited to 8k tokens; shorten the request",
    "The service is temporarily rejecting images; remove them",
    "The `speed` parameter can't be used with this model. Remove it and try again later.",
    "Request rejected. Retry-After: 15 seconds",
    "Remove the option, then try again",
  ];
  it.each(rejections)("sends once when no temporary outage is described: %s", (message) => {
    expect(classifyRecorded({ ...restarting, message })).toEqual(terminal);
    expect(classifyRecorded(restarting, { headline: message })).toEqual(terminal);
    expect(classifyRecorded({ ...restarting, message }, { headline: restarting.message })).toEqual(
      terminal,
    );
  });

  it.each([
    restarting.message,
    "The model is temporarily unavailable",
    "The host is temporarily down",
    "The endpoint is temporarily offline",
    "Model gpt-5.4 is temporarily unavailable",
    "Images were accepted. The provider's servers are at capacity",
    "Model synthetic-model is currently unavailable",
    "The model is unavailable right now",
    "The model server is starting up",
    "The provider is at capacity",
  ])("retries a named outage by its Retry-After header: %s", (message) => {
    expect(classifyRecorded({ ...restarting, message })).toEqual(outageRetry);
    expect(classifyRecorded({ ...restarting, message }, { headers: {} })).toEqual(terminal);
  });

  const nested = { code: validation.code };
  const wrappedCode = JSON.stringify({ error: nested });
  const echo = JSON.stringify({ code: restarting.code });
  const diagnostic = "Provider detail. ".repeat(40);
  it.each<[string, Record<string, unknown>, Parameters<typeof classifyRecorded>[1]?]>([
    ["no code", { code: undefined }],
    ["a validation code", nested],
    [
      "an outage code only in a nested error",
      { code: undefined, error: { code: restarting.code } },
    ],
    ["an outage code echoed in param", { code: undefined, param: echo }],
    ["a nested validation code", { error: nested }],
    ["a nested unlisted code", { error: { code: "invalid_value" } }],
    ["a validation code before a cut body", { before: nested, diagnostic }],
    ["a validation code after a cut body", { diagnostic, error: nested }],
    ["an HTTP-prefixed validation error in detail", { detail: `400 ${wrappedCode}` }],
    ["a separate response body", {}, { errorBody: `400 ${wrappedCode}` }],
    ["an errors list", { errors: [nested] }],
    ["a request id", { request_id: "req_synthetic" }],
    [
      "a known rejection in the message",
      { message: `Invalid request format. ${restarting.message}` },
    ],
    ["a validation code in the headline", {}, { headline: `${wrappedCode} ${restarting.message}` }],
    ["a longer headline than the body", {}, { headline: `${restarting.message} Remove speed.` }],
    ["HTTP 400", {}, { status: 400 }],
  ])("keeps a described outage terminal with %s", (_name, fields, options) => {
    expect(classifyRecorded({ ...restarting, ...fields }, options)).toEqual(terminal);
  });

  it("admits and paces a named outage by the standard Retry-After header only", () => {
    const vendor = { "retry-after-ms": "120000" };
    expect(classifyRecorded(restarting, { headers: vendor })).toEqual(terminal);
    for (const ms of ["120000", "9007199254740993"]) {
      const headers = { "retry-after": "15", "retry-after-ms": ms };
      expect(classifyRecorded(restarting, { headers })).toEqual(outageRetry);
    }
  });

  it("ignores a null param beside a named outage", () => {
    expect(classifyRecorded({ ...restarting, param: null })).toEqual(outageRetry);
  });

  it.each([400, 429, 503])("does not retry an unavailable provider route on HTTP %i", (status) => {
    const signal = { status, message: "Upstream service unavailable; try again later" };
    const classification = classifyFailoverSignal(signal, {
      providerPlugin: { id: "prepared-owner", classifyFailoverReason: () => "route_unavailable" },
    });
    expect(classification).toEqual({ kind: "reason", reason: "route_unavailable" });
    expect(shouldRetryFailoverSignal({ signal, classification })).toBe(false);
    const refused = { code: "ECONNREFUSED", errorType: "local_daemon_connection_refused" };
    const wrapped = { ...refused, message: `Error: ${status} upstream unavailable` };
    expect(shouldRetryFailoverSignal({ signal: wrapped, classification })).toBe(false);
    expect(shouldRetryFailoverSignal({ signal: refused, classification })).toBe(false);
    expect(shouldRetryFailoverSignal({ signal: { code: refused.code }, classification })).toBe(
      false,
    );
  });

  it.each([
    ["403", true, "auth"],
    ["response_code=403", true, "auth"],
    ['{"status":403}', true, "auth"],
    ['{"code":"403"}', true, "auth"],
    ['{"argumentChars":403}', false, null],
    ['{"requestId":"403"}', false, null],
    ["deadline expired", false, "timeout"],
    ["Deadline expired before operation could complete.", false, "timeout"],
    ["request timed out", false, "timeout"],
    ["token has expired", true, "auth"],
    ["API key expired. Please renew the API key.", true, "auth"],
    ["Your session has expired", true, "auth"],
  ] as const)(
    "keeps auth evidence distinct from deadline failures: %s",
    (message, auth, reason) => {
      expect(isAuthErrorMessage(message)).toBe(auth);
      expect(classifyFailoverReason(message, noPlugin)).toBe(reason);
    },
  );

  it.each([
    ["auth", { status: 403, message: "provider refusal" }, noPlugin],
    [
      "rate_limit",
      {
        status: 402,
        message: "Organization spend limit reached. See https://example.invalid/subscription",
      },
      noPlugin,
    ],
    ["server_error", { status: 500, message: "[Malformed diagnostic JSON redacted]" }],
    ["billing", validationSignal(402)],
    ["overloaded", validationSignal(529)],
    ["format", validationSignal(404)],
    [
      "format",
      '404 {"error":{"type":"invalid_request_error","message":"Unsupported parameter: logprobs"}}',
    ],
    [
      null,
      "402 records processed. See https://example.invalid/organizations/synthetic/settings/keys",
      noPlugin,
    ],
    ["auth", { message: "Not logged in · Please run /login", provider: "claude-cli" }],
    ["auth", { message: claudeLoginTimeLimit, provider: "claude-cli" }],
    [null, { message: claudeLoginTimeLimit, provider: "openai" }],
    [
      "auth_permanent",
      {
        message:
          "Your organization has disabled Claude subscription access for Claude Code · Use an Anthropic API key instead, or ask your admin to enable access",
      },
    ],
    [null, { message: "Not logged in · Please run /login", provider: "openai" }],
    [null, "Not logged in · Please run /login"],
    [
      "format",
      {
        status: 500,
        message: `500 ${validationError.message}`,
        ...validation,
        details: [JSON.stringify(validationError)],
      },
    ],
    ["format", `502 ${JSON.stringify({ error: validationError })}`],
    ["format", `502: ${JSON.stringify({ error: validationError })}`],
    ["rate_limit", rejected, noPlugin],
    [
      "rate_limit",
      { status: 400, ...rejected },
      {
        providerPlugin: { id: "prepared-owner", classifyFailoverReason: () => "rate_limit" },
      },
    ],
    ["timeout", { message: "504 <!doctype html><html><body>Cloudflare</body></html>" }],
  ] satisfies [string | null, Signal | string, Options?][])(
    "classification policy: %s for %j",
    (reason, signal, opts?: Options) =>
      expect(
        classifyFailoverSignal(typeof signal === "string" ? { message: signal } : signal, opts),
      ).toEqual(reason ? { kind: "reason", reason } : null),
  );

  it.each([400, 403, 422])("preserves provider-owned service failures on HTTP %i", (status) => {
    const signal = { status, message: "Upstream account unavailable", errorType: "server_error" };
    expect(classifyFailoverSignal(signal, noPlugin)).toEqual({
      kind: "reason",
      reason: status === 403 ? "auth" : "format",
    });
    expect(
      classifyFailoverSignal(signal, {
        providerPlugin: { id: "prepared-owner", classifyFailoverReason: () => "server_error" },
      }),
    ).toEqual({ kind: "reason", reason: "server_error" });
  });

  it.each([400, 422])("leaves placeholder-only HTTP %i failures unclassified", (status) => {
    for (const body of [
      "[Malformed diagnostic JSON redacted]",
      "[Oversized diagnostic JSON redacted]",
      "[Unserializable]",
    ]) {
      expect(
        classifyFailoverSignal({ status, message: `${status}: ${body}` }, noPlugin),
      ).toBeNull();
    }
    expect(
      classifyFailoverSignal({ status, message: `${status} status code (no body)` }, noPlugin),
    ).toBeNull();
    expect(classifyFailoverSignal(validationSignal(status), noPlugin)).toEqual({
      kind: "reason",
      reason: "format",
    });
    expect(
      classifyFailoverSignal(
        { status, message: "[Malformed diagnostic JSON redacted] Unsupported parameter: logprobs" },
        noPlugin,
      ),
    ).toEqual({ kind: "reason", reason: "format" });
  });

  it.each([
    {
      status: 400,
      code: promptRejection.code,
      message: `400 ${promptRejection.message}`,
      details: [JSON.stringify(promptRejection), rateLimitCode],
    },
    {
      status: 422,
      message: `422 ${JSON.stringify({ error: rejected })}`,
    },
  ])("does not replay a rejection based only on its inner code: $status", (signal) => {
    expect(classifyFailoverSignal(signal, noPlugin)).toEqual({
      kind: "reason",
      reason: "rate_limit",
      sameModelRetry: false,
    });
  });

  it.each([
    [
      isBillingErrorMessage,
      "## Payments\nHandle insufficient credits.\n## Plans\nUpgrade your plan.",
    ],
    [isCloudCodeAssistFormatError, "tool_use.id: image dimensions exceed max allowed size"],
  ] as const)("guards message classification with %s: %s", (predicate, message) =>
    expect(predicate(message)).toBe(false),
  );

  it("keeps server evidence retryable without a raw timeout match", () => {
    const message = "Proxy notice: Status: Internal Server Error; code:500";
    expect(isServerErrorMessage(message)).toBe(true);
    expect(isTimeoutErrorMessage(message)).toBe(false);
    expect(classifyFailoverReason(message)).toBe("timeout");
  });

  it("keeps HTTP 429 overload wording in rate-limit backoff and copy", () => {
    const message =
      '429 status code (exceeded limit)\n{"code":1305,"message":"The service may be temporarily overloaded, please try again later."}';
    expect(classifyFailoverReason(message)).toBe("rate_limit");
    expect(renderRateLimitOrOverloadedCopy({ reason: "rate_limit", raw: message })).toBe(
      "⚠️ The AI service needs a short break. Please try again in a few minutes.",
    );
  });

  it.each([
    [
      '401: authentication failed (status=503): {"error":"Too many concurrent requests"}',
      "overloaded",
    ],
    ['authentication failed (status=503): {"error":"Too many concurrent requests"}', "overloaded"],
    ["401: authentication failed (status=503)", "overloaded"],
    ["401: authentication failed (status=529): Overloaded", "overloaded"],
    ["401: authentication failed (status=500): Internal Server Error", "server_error"],
    ["401: authentication failed (status=502): Bad Gateway", "server_error"],
    ["401: authentication failed (status=504): Gateway Timeout", "timeout"],
    ['401: authentication failed (status=429): {"error":"Too many requests"}', "rate_limit"],
    ['401: {"error":"Too many concurrent requests"}', "overloaded"],
  ] as const)(
    "treats auth-wrapped upstream transient failures as %s instead of auth: %s",
    (message, expectedReason) => {
      const signal: Signal = {
        status: 401,
        code: "authentication_error",
        message,
        provider: "openai",
      };
      const classification = classifyFailoverSignal(signal, noPlugin);
      expect(classification).toEqual({ kind: "reason", reason: expectedReason });
      expect(classifyFailoverReason(message, noPlugin)).toBe(expectedReason);
      expect(isAuthErrorMessage(message)).toBe(false);
      expect(shouldRetryFailoverSignal({ signal, classification })).toBe(true);
    },
  );

  it("preserves auth-wrapped upstream 5xx evidence carried only in error details", () => {
    const signal: Signal = {
      status: 401,
      code: "authentication_error",
      message: "401 Unauthorized",
      provider: "openai",
      details: ['authentication failed (status=503): {"error":"Too many concurrent requests"}'],
    };
    const classification = classifyFailoverSignal(signal, noPlugin);
    expect(classification).toEqual({ kind: "reason", reason: "overloaded" });
    expect(shouldRetryFailoverSignal({ signal, classification })).toBe(true);
  });

  it.each([
    ["401: authentication failed (status=401): invalid token", "auth", true],
    ["401: authentication failed (status=403): forbidden", "auth", true],
    ["401: authentication failed: invalid_api_key", "auth", true],
    ["401: authentication failed (status=503): api key revoked", "auth_permanent", true],
  ] as const)(
    "keeps genuine HTTP 401 auth rejections classified as %s: %s",
    (message, expectedReason, isAuth) => {
      const signal: Signal = {
        status: 401,
        code: "authentication_error",
        message,
        provider: "openai",
      };
      const classification = classifyFailoverSignal(signal, noPlugin);
      expect(classification).toEqual({ kind: "reason", reason: expectedReason });
      expect(isAuthErrorMessage(message)).toBe(isAuth);
      expect(shouldRetryFailoverSignal({ signal, classification })).toBe(false);
    },
  );
});
