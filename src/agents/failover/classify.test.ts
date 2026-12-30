import { describe, expect, it } from "vitest";
import { assignTransportErrorDetails } from "../../../packages/ai/src/transports/transport-stream-shared.js";
import { projectProviderError } from "../../../packages/ai/src/utils/provider-error.js";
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
const catalogMiss = {
  type: validation.errorType,
  code: "model_temporarily_unavailable",
  message: "Model synthetic-model is not in its catalog right now",
};
function recordProviderFailure(error: unknown) {
  const output = makeAssistantMessageFixture({ provider: "synthetic" });
  assignTransportErrorDetails(output, error);
  return output;
}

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

  it.each([
    ["the plain error object", [JSON.stringify(catalogMiss)], "server_error"],
    ["no error body", undefined, "format"],
    ["the whole response envelope", [JSON.stringify({ error: catalogMiss })], "format"],
  ])("generic 503 outage code with %s", (_name, details, reason) => {
    const signal = {
      status: 503,
      errorType: catalogMiss.type,
      code: catalogMiss.code,
      headerRetryAfterMs: 15_000,
      message: catalogMiss.message,
      details,
    };
    const classification = classifyFailoverSignal(signal, noPlugin);
    expect(classification).toEqual({
      kind: "reason",
      reason,
      ...(reason === "server_error" && { retryAfterMs: 15_000 }),
    });
    expect(shouldRetryFailoverSignal({ signal, classification })).toBe(reason === "server_error");
  });

  it.each([500, 502, 503])(
    "keeps an invalid request terminal when Retry-After is its only outage sign (HTTP %i)",
    (status) => {
      const error = {
        type: validation.errorType,
        message: "Unrecognized request argument supplied: logprobs",
      };
      const projected = projectProviderError({
        status,
        message: `${status} ${error.message}`,
        headers: new Headers({ "retry-after": "15" }),
        error,
      });
      expect(projected).toMatchObject({
        errorMessage: `${status} ${error.message}; Retry-After: 15 seconds`,
        errorType: validation.errorType,
        retryAfterMs: 15_000,
      });
      const signal = {
        status,
        retryAfterMs: 15_000,
        errorType: projected.errorType,
        message: projected.errorMessage,
        details: projected.errorBody ? [projected.errorBody] : [],
      };
      const classification = classifyFailoverSignal(signal, noPlugin);
      expect(classification).toEqual({ kind: "reason", reason: "format" });
      expect(shouldRetryFailoverSignal({ signal, classification })).toBe(false);
    },
  );

  it.each([
    [
      "an echoed parameter name",
      503,
      { message: "Unrecognized request argument", param: "temporarily_unavailable" },
    ],
    [
      "a specific validation message in the body despite an outage code",
      502,
      {
        code: catalogMiss.code,
        message: rejected.message,
        error: { message: "Invalid request format" },
      },
    ],
  ])("keeps a projected provider rejection terminal: %s", (_name, status, fields) => {
    const error = { type: validation.errorType, ...fields };
    const projected = projectProviderError({
      status,
      message: `${status} ${fields.message}`,
      error,
    });
    const signal = buildAssistantFailoverSignal(
      makeAssistantMessageFixture({ provider: "synthetic", ...projected }),
    );
    expect(signal).toMatchObject({ status, errorType: validation.errorType });
    const classification = classifyFailoverSignal(signal, noPlugin);
    expect(classification).toEqual({ kind: "reason", reason: "format" });
    expect(shouldRetryFailoverSignal({ signal, classification })).toBe(false);
  });

  it("retries the reported catalog outage", () => {
    const error = {
      ...catalogMiss,
      message: `${catalogMiss.message}. It was being served moments ago, so its host is probably restarting; retry in 15 s.`,
    };
    const recorded = recordProviderFailure({
      status: 503,
      message: `503 ${error.message}`,
      headers: new Headers({ "retry-after": "15" }),
      code: error.code,
      type: error.type,
      error,
    });
    const signal = buildAssistantFailoverSignal(recorded);
    expect(signal).toMatchObject({ code: catalogMiss.code, retryAfterMs: 15_000 });
    const classification = classifyFailoverSignal(signal, noPlugin);
    expect(classification).toEqual({
      kind: "reason",
      reason: "server_error",
      retryAfterMs: 15_000,
    });
    expect(shouldRetryFailoverSignal({ signal, classification })).toBe(true);
  });

  it("keeps a validation code in the headline terminal when the body names an outage", () => {
    const headline = JSON.stringify({ error: { ...catalogMiss, code: validation.code } });
    const recorded = recordProviderFailure({
      status: 503,
      message: `503 ${headline}`,
      headers: new Headers({ "retry-after": "15" }),
      error: catalogMiss,
    });
    const signal = buildAssistantFailoverSignal(recorded);
    expect(signal.code).toBe(catalogMiss.code);
    const classification = classifyFailoverSignal(signal, noPlugin);
    expect(classification).toEqual({ kind: "reason", reason: "format" });
    expect(shouldRetryFailoverSignal({ signal, classification })).toBe(false);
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
  ];
  const outages = [
    "The request could not be completed",
    "The model is temporarily unavailable",
    "This model does not support requests right now",
    "This model cannot accept requests right now",
    "Model 'local_model' is not recognized right now",
    "Service unavailable, retry in 15 seconds",
    "The request could not be processed, server overloaded",
    "Parameter server is temporarily unavailable",
    "Unknown upstream_error, please retry",
    "Unknown error while loading model parameters",
    "Unsupported region right now; this option will return shortly",
  ];
  it.each([
    ...rejections.map((message) => [message, "format"] as const),
    ...outages.map((message) => [message, "retry"] as const),
  ])("reads a named outage with the message: %s", (message, expected) => {
    for (const [headline, body] of [
      [message, message],
      [message, catalogMiss.message],
      [catalogMiss.message, message],
    ]) {
      const signal = buildAssistantFailoverSignal(
        recordProviderFailure({
          status: 503,
          message: `503 ${headline}`,
          headers: new Headers({ "retry-after": "15" }),
          error: { ...catalogMiss, message: body },
        }),
      );
      const classification = classifyFailoverSignal(signal, noPlugin);
      expect(classification?.kind === "reason" && classification.reason === "format").toBe(
        expected === "format",
      );
      expect(shouldRetryFailoverSignal({ signal, classification })).toBe(expected === "retry");
    }
  });

  const generic = validation.errorType;
  const types = [generic, "not_found_error", undefined];
  const outage = { code: catalogMiss.code };
  const invalid = { code: validation.code };
  const echo = JSON.stringify(outage);
  const wrappedInvalid = JSON.stringify({ error: invalid });
  const diagnostic = "Provider detail. ".repeat(40);
  const rejectedArgument = "Unrecognized request argument supplied: 'temporarily unavailable'";
  const hinted = `${catalogMiss.message} (scheduler hint: {"retryDelay":"15s"})`;
  type Layout = {
    name: string;
    fields: Record<string, unknown>;
    retryAfter?: false;
    lifted?: true;
    formatOnMain?: (string | undefined)[];
  };
  const layouts: Layout[] = [
    { name: "no code", fields: {} },
    { name: "outage", fields: outage, lifted: true },
    { name: "outage, null param", fields: { ...outage, param: null }, lifted: true },
    { name: "nested outage", fields: { error: outage } },
    { name: "validation", fields: invalid, formatOnMain: types },
    { name: "nested validation", fields: { error: invalid } },
    { name: "outage, nested validation", fields: { ...outage, error: invalid } },
    {
      name: "validation, nested outage",
      fields: { ...invalid, error: outage },
      formatOnMain: types,
    },
    { name: "rejected argument", fields: { message: rejectedArgument } },
    {
      name: "outage, rejected argument",
      fields: { ...outage, message: rejectedArgument },
    },
    { name: "outage, no Retry-After", fields: outage, retryAfter: false },
    {
      name: "outage, Retry-After in message",
      fields: { ...outage, message: "Request rejected. Retry-After: 15 seconds" },
      retryAfter: false,
    },
    {
      name: "outage, retryDelay in message",
      fields: { ...outage, message: hinted },
      retryAfter: false,
    },
    {
      name: "outage, retryDelay in message and Retry-After header",
      fields: { ...outage, message: hinted },
      lifted: true,
    },
    ...["param", "detail", "body"].map((key) => ({
      name: `outage echoed in ${key}`,
      fields: { [key]: echo },
    })),
    { name: "outage, clipped", fields: { ...outage, diagnostic } },
    {
      name: "outage, validation before the cut",
      fields: { ...outage, before: invalid, diagnostic },
    },
    { name: "outage, validation after the cut", fields: { ...outage, diagnostic, error: invalid } },
    ...["Invalid request format", "messages: roles must alternate"].map((message) => ({
      name: `outage, message "${message}"`,
      fields: { ...outage, message },
      formatOnMain: [generic, undefined],
    })),
    {
      name: "outage, unsupported parameter in message",
      fields: { ...outage, message: "Unsupported parameter: logprobs" },
    },
    ...[400, 422, 503].flatMap((prefix) =>
      [
        { carrier: "message", code: "validation", text: `${prefix} ${wrappedInvalid}` },
        {
          carrier: "message",
          code: "outage",
          text: `${prefix} ${JSON.stringify({ error: outage })}`,
        },
        { carrier: "detail", code: "validation", text: `${prefix} ${wrappedInvalid}` },
        { carrier: "body", code: "validation", text: `${prefix} ${wrappedInvalid}` },
        { carrier: "errorBody", code: "validation", text: `${prefix} ${wrappedInvalid}` },
      ].map(({ carrier, code, text }) => ({
        name: `outage, ${prefix} ${code} in ${carrier}`,
        fields: { ...outage, [carrier]: text },
        formatOnMain: prefix === 503 ? [] : [generic],
      })),
    ),
    ...Object.entries({
      "nested unlisted code": { error: { code: "invalid_value" } },
      "nested numeric code": { error: { code: 1214 } },
      "nested HTTP code": { error: { code: 400 } },
      "errors list": { errors: [invalid] },
      "attempts list": { attempts: [{ details: { error: invalid } }] },
      "metadata code": { metadata: invalid },
      "details code": { details: invalid },
      "metadata.raw": { metadata: { raw: wrappedInvalid } },
      "cut JSON in detail": { detail: wrappedInvalid.slice(0, -8) },
      "labeled status in detail": { detail: `status code 400: ${wrappedInvalid}` },
      "detail list": {
        detail: [{ loc: ["body", "model"], msg: "Field required", type: "missing" }],
      },
      "status field": { status: 400 },
      "nested generic error": {
        error: { type: generic, message: "Extra inputs are not permitted" },
      },
      "request id": { request_id: "req_synthetic" },
    }).map(([name, fields]) => ({ name: `outage, ${name}`, fields: { ...outage, ...fields } })),
  ];
  it.each(
    [404, 503].flatMap((status) =>
      types.flatMap((type) =>
        layouts.map(
          (layout) =>
            [
              `${status} ${type === generic ? "generic" : type} (${layout.name})`,
              { status, type, layout },
            ] as const,
        ),
      ),
    ),
  )("outage table: %s", (_name, { status, type, layout }) => {
    const { errorBody, ...error }: Record<string, unknown> = {
      ...(type && { type }),
      message: rejected.message,
      ...layout.fields,
    };
    const recorded = recordProviderFailure({
      status,
      message: `${status} ${String(error.message)}`,
      error,
      ...(errorBody ? { errorBody } : {}),
      ...(layout.retryAfter !== false && { headers: new Headers({ "retry-after": "15" }) }),
    });
    expect(recorded.errorBody?.endsWith("[truncated]")).toBe("diagnostic" in layout.fields);
    const signal = buildAssistantFailoverSignal(recorded);
    const mainReason = (layout.formatOnMain ?? [generic]).includes(type)
      ? "format"
      : status === 404
        ? "model_not_found"
        : "server_error";
    const lifted = status === 503 && type === generic && layout.lifted;
    expect(classifyFailoverSignal(signal, noPlugin)).toEqual({
      kind: "reason",
      reason: lifted ? "server_error" : mainReason,
      ...(lifted && { retryAfterMs: 15_000 }),
    });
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
      "format",
      '500 {"error":{"type":"invalid_request_error","message":"Unsupported parameter: logprobs"}}',
    ],
    [
      "format",
      '502 {"error":{"type":"invalid_request_error","message":"Unrecognized request argument supplied: logprobs"}}',
    ],
    [
      "format",
      '502 {"error":{"type":"invalid_request_error","message":"The \'logprobs\' parameter is not supported by this model"}}',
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
