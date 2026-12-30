import { projectProviderError } from "@openclaw/ai/internal/shared";
import * as fc from "fast-check";
import { APIError } from "openai/core/error";
import type { AssistantMessage } from "openclaw/plugin-sdk/llm";
import { describe, expect, it } from "vitest";
import { loadBundledProviderPlugin } from "../../test/helpers/media-generation/bundled-provider-builders.js";
import { isRetryableAssistantError } from "../llm/utils/retry.js";
import { maskToken } from "../logging/redact-mask.js";
import {
  captureApiRejection,
  formatRawAssistantErrorForUi,
  MALFORMED_STREAMING_FRAGMENT_ERROR_MESSAGE,
} from "../shared/assistant-error-format.js";
import {
  createCapturedPluginRegistration,
  requireRegisteredProvider,
} from "../test-utils/plugin-registration.js";
import {
  buildAssistantFailoverSignal,
  classifyAssistantFailoverReason,
  isRateLimitAssistantError,
} from "./embedded-agent-helpers/assistant-message-failures.js";
import {
  formatAssistantErrorText,
  formatUserFacingAssistantErrorText,
  GENERIC_ASSISTANT_ERROR_TEXT,
} from "./embedded-agent-helpers/error-text.js";
import { pickFallbackThinkingLevel } from "./embedded-agent-helpers/thinking.js";
import { renderUserFacingText } from "./embedded-agent-helpers/user-facing-text.js";
import { renderRecordedAssistantFailureCopy } from "./failover/assistant-request-failure-copy.js";
import { classifyFailoverSignalCore } from "./failover/classify-core.js";
import { resolveRetryAfterMs, shouldRetryFailoverSignal } from "./failover/retry-evidence.js";
import {
  formatBillingErrorMessage,
  getApiErrorPayloadFingerprint,
  isRawApiErrorPayload,
} from "./failover/user-copy.js";
import { createProviderHttpError } from "./provider-http-errors.js";
import { makeAssistantMessageFixture } from "./test-helpers/assistant-message-fixtures.js";
import { withPreparedFailoverProviders } from "./test-helpers/provider-failover-generation.js";

describe("formatAssistantErrorText", () => {
  it("renders the reasoning-disabled diagnostic template, not arbitrary error text", () => {
    const message = makeAssistantMessageFixture({
      provider: "local",
      model: "proof-model",
      stopReason: "error",
      errorCode: "reasoning_disabled",
      errorMessage: "PRIVATE_PROVIDER_TEXT",
      content: [],
    });
    expect(formatUserFacingAssistantErrorText(message)).toBe(
      "local/proof-model returned only reasoning while configured reasoning: false. " +
        "Set reasoning: true for this model in models.providers.local.models or choose a non-thinking model.",
    );
  });

  const BILLING_ERROR_USER_MESSAGE =
    "⚠️ The AI service reported a billing problem. Check your account's credit balance and usage limits before trying again.";
  const makeAssistantError = (errorMessage: string): AssistantMessage =>
    makeAssistantMessageFixture({
      errorMessage,
      content: [{ type: "text", text: errorMessage }],
    });
  const authInvalidTokenCopy =
    "Couldn't sign in to the AI service. Sign in again under Models in the OpenClaw app or run `openclaw configure`.";
  const replyLimitCopy =
    "The reply length is set too high for this model. Lower its reply limit in the OpenClaw app settings, or choose another model.";
  const tokenLimitBody = JSON.stringify({
    type: "error",
    error: {
      type: "invalid_request_error",
      message:
        "max_tokens (384000) exceeds model's maximum output tokens (65536) for model deepseek-v4-flash:0731",
    },
  });
  const expectCopy = (raw: string, expected: string) =>
    expect(formatAssistantErrorText(makeAssistantError(raw))).toBe(expected);
  const expectBothCopies = (msg: AssistantMessage, expected: string) => {
    expect(formatAssistantErrorText(msg)).toBe(expected);
    expect(formatUserFacingAssistantErrorText(msg)).toBe(expected);
  };

  it("renders the registered Ollama recovery text without changing model_not_found classification", async () => {
    const { api, providers } = createCapturedPluginRegistration({ registrationMode: "discovery" });
    (await loadBundledProviderPlugin("ollama")).register(api);
    const providerOwner = requireRegisteredProvider(providers, "ollama");
    const msg = makeAssistantMessageFixture({
      api: "ollama",
      provider: "ollama",
      model: "qwen3:8b",
      errorMessage: `404 ${JSON.stringify({ error: "model 'qwen3:8b' not found" })}`,
    });

    expect(classifyAssistantFailoverReason(msg, { providerOwner })).toBe("model_not_found");
    expect(formatUserFacingAssistantErrorText(msg, { providerOwner })).toBe(
      'Ollama model "qwen3:8b" was not found. Run `ollama pull qwen3:8b` on the configured Ollama host. Choose another model in the OpenClaw app instead.',
    );
  });

  it("retains affordability from structured provider details without exposing the body", () => {
    const message = makeAssistantMessageFixture({
      errorMessage: "402 Payment Required",
      errorBody: JSON.stringify({
        error: {
          message:
            "This request requires more credits, or fewer max_tokens. You requested up to 217003 tokens, but can only afford 134896.",
        },
        request: "PRIVATE_CANARY",
      }),
    });
    const copy = formatUserFacingAssistantErrorText(message);
    expect(copy).toContain("Reduce the maximum output tokens (`max_tokens`)");
    expect(copy).not.toContain("PRIVATE_CANARY");
  });

  it.each([401, 403])(
    "does not treat an upstream %s with a colliding code as a deployment denial",
    (status) => {
      const message = {
        ...makeAssistantError(`HTTP ${status}: invalid API key`),
        errorCode: "model_request_policy_denied",
      };
      expect(classifyAssistantFailoverReason(message)).toBe("auth");
      expect(formatUserFacingAssistantErrorText(message)).toBe(
        "The model provider rejected your API key. Check or replace the key OpenClaw uses.",
      );
    },
  );

  it.each([
    [
      '<!DOCTYPE html><html><head><title>Just a moment...</title><link rel="dns-prefetch" href="//chatgpt.com"></head><body><span id="challenge-error-text">Enable JavaScript and cookies to continue</span><script src="/cdn-cgi/challenge-platform/h/g/orchestrate/chl_page/v1"></script></body></html>',
      "Couldn't reach the AI service. Try again in a moment. If it continues, open Settings → Logs in the OpenClaw app or run `openclaw logs --follow`.",
    ],
    ["request ended without sending any chunks", "LLM request timed out."],
    [
      "file lock timeout for /tmp/openclaw-oauth-refresh.lock",
      "Another sign-in is still in progress. Wait a moment, then try again.",
    ],
    ["403 <!DOCTYPE html><html><body>Access denied</body></html>", authInvalidTokenCopy],
    [
      "407 Proxy Authentication Required",
      "Couldn't connect to the AI service. For details, open Settings → Logs in the OpenClaw app or run `openclaw logs --follow`.",
    ],
    [
      "Hostname/IP does not match certificate's altnames: Host: api.example.com",
      "Couldn't connect securely to the AI service. For details, open Settings → Logs in the OpenClaw app or run `openclaw logs --follow`.",
    ],
  ])("formats assistant error: %s", (raw, expected) => {
    expectCopy(raw, expected);
  });

  it("explains client-restricted free tiers without exposing the provider response", () => {
    const msg = makeAssistantError(
      '403 {"type":"error","error":{"type":"FreeTierError","message":"OpenCode\\u0027s free tier can only be used from within OpenCode"}}',
    );
    expect(formatUserFacingAssistantErrorText(msg, { provider: "opencode" })).toBe(
      "You can use this model’s free tier only in the model provider’s own app.",
    );
  });

  it("surfaces provider-specific rate limit message with reset time (#54433)", () => {
    const msg = makeAssistantError(
      "You have hit your ChatGPT usage limit (go plan). Try again in ~4381 min.",
    );
    const result = formatAssistantErrorText(msg);
    expect(result).toContain("4381 min");
    expect(result).toContain("go plan");
  });

  it("returns context overflow for Anthropic 'Request size exceeds model context window'", () => {
    const msg = makeAssistantError(
      '{"type":"error","error":{"type":"invalid_request_error","message":"Request size exceeds model context window"}}',
    );
    expect(formatAssistantErrorText(msg)).toContain("Context overflow");
  });
  it.each([
    "Reasoning summaries cannot be disabled",
    "Reasoning summaries cannot be disabled for models with reasoning effort enabled",
  ])("does not suggest changing effort for a mandatory summary (%s)", (message) => {
    const result = formatAssistantErrorText(makeAssistantError("400 " + message));
    expect(result).toContain(message);
    expect(result).not.toContain("/think minimal");
  });

  it.each(["400 ", "OpenAI API error (400): "])(
    "uses the rejected field with a separate diagnostic (%s)",
    (prefix) => {
      const message = "Reasoning is required.";
      const render = (param: string) =>
        formatAssistantErrorText({
          ...makeAssistantError(prefix + message),
          errorBody: JSON.stringify({ message, param }),
        });
      expect(render("reasoning.summary")).toContain("reasoning summary setting");
      expect(render("reasoning.summary")).not.toContain("/think minimal");
      expect(render("reasoning.effort")).toContain("/think minimal");
    },
  );

  it.each([
    [400, 400, "reasoning.summary", "reasoning summary setting", undefined],
    [400, 422, "reasoning.effort", "/think minimal", "minimal"],
    [422, 400, "service_tier", "Reasoning is required", undefined],
    [400, 503, "reasoning.effort", undefined, undefined],
    [503, 400, "reasoning.effort", undefined, undefined],
  ] as const)(
    "keeps a wrapped HTTP rejection consistent across retry and display (%i, %i, %s)",
    (status, upstream, param, advice, retry) => {
      const message = "Reasoning is required.";
      const providerError = Object.assign(new Error(`OpenAI API error (${upstream}): ${message}`), {
        status,
        body: { error: { message, param, type: "invalid_request_error" } },
      });
      const projected = projectProviderError(providerError);
      const assistant = makeAssistantMessageFixture(projected);
      const saved = structuredClone(assistant);
      for (const failure of [
        captureApiRejection(providerError.message, providerError, projected),
        captureApiRejection(projected.errorMessage, assistant),
        captureApiRejection(projected.errorMessage, saved),
      ]) {
        expect(pickFallbackThinkingLevel({ ...failure, attempted: new Set(["off"]) })).toBe(retry);
      }
      for (const reply of [
        formatUserFacingAssistantErrorText(assistant),
        renderRecordedAssistantFailureCopy(saved),
      ]) {
        expect(reply).toBeTruthy();
        if (advice) {
          expect(reply).toContain(advice);
        }
        if (!retry) {
          expect(reply).not.toContain("/think");
        }
      }
    },
  );

  it.each([
    ["reasoning.summary", 422, "reasoning summary setting", undefined],
    ["service_tier", 422, undefined, undefined],
    ["reasoning.effort", 422, "/think minimal", "minimal"],
    ["reasoning.effort", 503, undefined, undefined],
  ] as const)(
    "selects the same nested %s field for advice and retries after a wrapped %i",
    (param, status, hint, expected) => {
      const headline = "Invalid request.";
      const detail = JSON.stringify({ error: { param, message: "Reasoning is required." } });
      const message =
        (status === 422 ? "422 Unprocessable Entity: " : "503 Service Unavailable: ") + detail;
      const attempts = [{ status: 422, details: { error: { param: "reasoning", message } } }];
      const error = Object.assign(new Error("OpenAI API error (400): " + headline), {
        status: 400,
        body: { message: headline, attempts },
      });
      const projected = projectProviderError(error);
      const assistant = makeAssistantMessageFixture(projected);
      const saved = structuredClone(assistant);
      expect(projected.errorBody).not.toContain("[truncated]");
      for (const failure of [
        captureApiRejection(error.message, error, projected),
        captureApiRejection(projected.errorMessage, assistant),
        captureApiRejection(projected.errorMessage, saved),
      ]) {
        expect(pickFallbackThinkingLevel({ ...failure, attempted: new Set(["off"]) })).toBe(
          expected,
        );
      }
      for (const reply of [
        formatUserFacingAssistantErrorText(assistant),
        renderRecordedAssistantFailureCopy(saved),
      ]) {
        expect(reply).toBeTruthy();
        if (hint) {
          expect(reply).toContain(hint);
        } else {
          expect(reply).not.toMatch(/\/think|reasoning summary setting/);
        }
      }
    },
  );

  it("keeps an ambiguous proxy error from suggesting a conversation reset", () => {
    const detail = { param: "reasoning.effort", message: "Reasoning is required." };
    const message = "422 Invalid parameters: " + JSON.stringify({ error: detail });
    const headline = "Invalid request.";
    const error = Object.assign(new Error(headline), {
      status: 400,
      body: {
        message: headline,
        attempts: [{ status: 422, details: { error: { param: "reasoning", message } } }],
      },
    });
    const projected = projectProviderError(error);
    const assistant = makeAssistantMessageFixture(projected);
    const reply = formatUserFacingAssistantErrorText(assistant);
    expect(reply).toBeTruthy();
    expect(reply).not.toMatch(/\/new|\/think|Reasoning is required/);
    expect(
      pickFallbackThinkingLevel({
        ...captureApiRejection(projected.errorMessage, assistant),
        attempted: new Set(["off"]),
      }),
    ).toBeUndefined();
  });

  it.each(["thinking", "reasoning.effort"])(
    "does not treat incomplete JSON, traces or quoted rejections on %s as an effort offer",
    (param) => {
      const trace = { trace: "Reasoning is required." };
      const error = { param: "reasoning.summary", message: "Reasoning is required." };
      for (const message of [
        "400 Bad Request: " + JSON.stringify(trace),
        "400 Bad Request: " + JSON.stringify(trace).slice(0, -1),
        "422 Unprocessable Entity. " + JSON.stringify({ error }),
        "Error: " + JSON.stringify([error]),
        "Error: " + JSON.stringify(trace),
      ]) {
        expect(
          pickFallbackThinkingLevel({ rejection: { param, message }, attempted: new Set(["off"]) }),
        ).toBeUndefined();
      }
    },
  );

  it.each([
    ['{"effort":"high"}', "low."],
    [
      JSON.stringify({ value: { text: '}"', trace: "Supported values are: medium." } }),
      '["low", "medium"].',
    ],
    [JSON.stringify(["Supported values are: medium.", { effort: "high" }]), "low."],
    [JSON.stringify(["Supported values are: medium.", "high"]), "low."],
    ['[1,"Supported values are: medium. PRIVATE_TRACE"] or {"effort":"high"}', "low."],
    ['{"effort":"high"} or {"effort":"max"}', "low."],
  ])("reads an effort offer outside the rejected value %s", (value, offer) => {
    const message = "Unsupported value " + value + ". Supported values are: " + offer;
    const error = { param: "reasoning.effort", type: "invalid_request_error", message };
    const provider = Object.assign(new Error("400 " + message), { status: 400, body: { error } });
    const projected = projectProviderError(provider);
    const assistant = makeAssistantMessageFixture(projected);
    const saved = structuredClone(assistant);
    for (const failure of [
      captureApiRejection(provider.message, provider, projected),
      captureApiRejection(projected.errorMessage, assistant),
      captureApiRejection(projected.errorMessage, saved),
    ]) {
      expect(pickFallbackThinkingLevel({ ...failure, attempted: new Set(["high"]) })).toBe("low");
    }
    for (const text of [
      formatUserFacingAssistantErrorText(assistant),
      renderRecordedAssistantFailureCopy(saved),
    ]) {
      expect(text).toContain("Unsupported value");
      expect(text).toMatch(/Supported values are.*low/);
      expect(text).not.toMatch(/trace|effort|\/think/i);
    }
    expect(
      renderRecordedAssistantFailureCopy(saved, { includeRawFormatDetails: false }),
    ).not.toContain("Unsupported value");
  });

  function sdkValidationCopies(param: string, message: string) {
    const error = new APIError(
      400,
      { param, type: "invalid_request_error", message },
      undefined,
      new Headers(),
    );
    return validationCopies(error);
  }

  function validationCopies(error: Error) {
    const projected = projectProviderError(error);
    const assistant = makeAssistantMessageFixture(projected);
    const saved = structuredClone(assistant);
    return {
      failures: [
        captureApiRejection(error.message, error),
        captureApiRejection(error.message, error, projected),
        captureApiRejection(projected.errorMessage, assistant),
        captureApiRejection(projected.errorMessage, saved),
      ],
      replies: [
        formatUserFacingAssistantErrorText(assistant),
        renderRecordedAssistantFailureCopy(saved),
      ],
    };
  }

  it.each([
    'Invalid request: {"effort":"high"}',
    'Invalid request: {"type":"text","message":"high"}',
    'Invalid request: {"status":"draft","message":"high"}',
    'Invalid request: {"statusCode":200,"message":"Supported values are: medium."}',
    'Invalid request: {"error":false,"attempts":2,"code":null,"param":null,"message":"high"}',
    'Unsupported value {"type":"input_text","message":"Supported values are: medium."}',
    'Param Incorrect: [1,"Supported values are: medium."]',
    '{"value":"Supported values are: medium."}',
    '[provider] {"effort":"high"}',
  ])("keeps the offer after %s", (input) => {
    const { failures, replies } = sdkValidationCopies(
      "reasoning.effort",
      input + ". Supported values are: low.",
    );
    for (const failure of failures) {
      expect(pickFallbackThinkingLevel({ ...failure, attempted: new Set(["high"]) })).toBe("low");
    }
    for (const text of replies) {
      expect(text).toMatch(/Supported values are.*low/);
      expect(text).not.toMatch(/medium|high/);
    }
  });

  it("preserves a provider label on plain validation text without displaying arrays", () => {
    const assistant = makeAssistantError("400 [provider] Invalid service_tier argument");
    for (const text of [
      formatUserFacingAssistantErrorText(assistant),
      renderRecordedAssistantFailureCopy(structuredClone(assistant)),
      ...sdkValidationCopies(
        "service_tier",
        "OpenAI API error (400): [provider] Invalid service_tier argument",
      ).replies,
    ]) {
      expect(text).toContain("\\[provider\\] Invalid service\\_tier argument");
    }
    expect(
      renderRecordedAssistantFailureCopy(assistant, { includeRawFormatDetails: false }),
    ).not.toContain("argument");
    for (const data of ['["PRIVATE"]', '[{"trace":"PRIVATE"}]', '["PRIVATE', "[null]", "[true]"]) {
      expect(formatUserFacingAssistantErrorText(makeAssistantError("400 " + data))).not.toMatch(
        /PRIVATE|LLM request rejected/,
      );
    }
  });

  it("keeps a labeled outage from supplying an effort offer after a validation header", () => {
    const message =
      "Invalid request: [provider] 503 Unsupported reasoning_effort. Supported values are: low.";
    expect(
      pickFallbackThinkingLevel({
        rejection: { param: "reasoning.effort", message },
        attempted: new Set(["high"]),
      }),
    ).toBeUndefined();
  });

  it.each(["", "422: OpenAI API error (400): "])(
    'keeps the summary field for a quoted effort error with prefix "%s"',
    (prefix) => {
      const param = "reasoning.summary";
      const message =
        prefix +
        JSON.stringify({
          error: {
            param: "reasoning.effort",
            message: "Unsupported value. Supported values are: low.",
          },
        });
      const typed = Object.assign(new Error(message), { status: 400, error: { param, message } });
      for (const { failures, replies } of [
        validationCopies(typed),
        sdkValidationCopies(param, message),
      ]) {
        for (const failure of failures) {
          expect(failure.rejection).toMatchObject({ param, message });
          expect(
            pickFallbackThinkingLevel({ ...failure, attempted: new Set(["high"]) }),
          ).toBeUndefined();
        }
        for (const text of replies) {
          expect(text).toContain("reasoning summary setting");
        }
      }
    },
  );

  it("uses the final attempt when transport adds a status to a proxy message", () => {
    const error = { param: "reasoning.effort", message: "Supported values are: low." };
    const message = "422: OpenAI API error (400): " + JSON.stringify({ error });
    for (const status of [400, 503]) {
      const proxy = Object.assign(new Error(message), {
        status: 400,
        error: { message, attempts: [{ status, details: { error } }] },
      });
      for (const failure of validationCopies(proxy).failures) {
        expect(failure.rejection?.upstreamStatus).toBe(status);
        expect(pickFallbackThinkingLevel({ ...failure, attempted: new Set(["high"]) })).toBe(
          status === 400 ? "low" : undefined,
        );
      }
    }
  });

  it.each([
    { statusCode: "HTTP 503" },
    { response: { status: 429 } },
    { status: "RESOURCE_EXHAUSTED" },
  ])("does not treat echoed %j as a provider outage", (status) => {
    const value = JSON.stringify({ ...status, message: "high" });
    const message = "Invalid request: " + value + ". Supported values are: low.";
    const detail = { param: "reasoning.effort", message };
    const proxy = {
      message: "Invalid request.",
      attempts: [
        {
          status: 422,
          details: {
            error: { message: "422 Unprocessable Entity: " + JSON.stringify({ error: detail }) },
          },
        },
      ],
    };
    for (const body of [detail, proxy]) {
      const error = new APIError(
        400,
        { type: "invalid_request_error", ...body },
        undefined,
        new Headers(),
      );
      const assistant = makeAssistantMessageFixture(projectProviderError(error));
      const signal = buildAssistantFailoverSignal(assistant);
      expect(classifyAssistantFailoverReason(assistant)).toBe("format");
      expect(isRateLimitAssistantError(assistant)).toBe(false);
      expect(shouldRetryFailoverSignal({ signal, classification: null })).toBe(false);
    }
  });

  it.each(["HTTP 503", "RESOURCE_EXHAUSTED", { status: 429 }])(
    "distinguishes received data %j from the validation error",
    (received) => {
      const message = JSON.stringify({ error: "validation failed", received });
      for (const diagnostic of [message, JSON.stringify({ error: { message } })]) {
        const error = new APIError(
          400,
          { type: "invalid_request_error", message: diagnostic },
          undefined,
          new Headers(),
        );
        const assistant = makeAssistantMessageFixture(projectProviderError(error));
        expect(classifyAssistantFailoverReason(assistant)).toBe("format");
        expect(isRateLimitAssistantError(assistant)).toBe(false);
        expect(
          shouldRetryFailoverSignal({
            signal: buildAssistantFailoverSignal(assistant),
            classification: null,
          }),
        ).toBe(false);
      }
    },
  );

  it.each(["", ". Supported values are: low."])(
    "recognizes a named field across proxy encodings (%s)",
    (suffix) => {
      const message =
        "Invalid value for 'reasoning.effort': " +
        JSON.stringify({ value: "café", message: "too many requests" }) +
        suffix;
      const encoded = JSON.stringify({ error: { message } }).replace("é", "\\u00e9");
      const indexed = message.replace("reasoning.effort", "messages[0].content");
      const wrapper = JSON.stringify({
        message: indexed,
        attempts: [{ status: 422, details: { error: { message: "Invalid input." } } }],
      });
      for (const errorMessage of [message, indexed, "400 " + encoded, "400 " + wrapper]) {
        const assistant = makeAssistantMessageFixture({ stopReason: "error", errorMessage });
        expect(isRateLimitAssistantError(assistant)).toBe(false);
        expect(
          shouldRetryFailoverSignal({
            signal: buildAssistantFailoverSignal(assistant),
            classification: null,
          }),
        ).toBe(false);
      }
    },
  );

  it.each([
    'Invalid request: {"status":503,"message":"too many requests"}',
    'Invalid value: {"status":429,"message":"too many requests"}',
    'Invalid value for mode:\n\n{"error":{"message":"too many requests"}}',
    'Invalid value: "too many requests"',
    'Invalid value for mode: "too many requests',
    "Invalid value for mode: 'unfinished\nUpstream reports too many requests for 'west'.",
    'Invalid value for mode: "unfinished\r\nUpstream reports too many requests for "west".',
    "Invalid value for mode: 'unfinished. Upstream reports too many requests for 'west'.",
    JSON.stringify({
      error: { details: ["Invalid value for mode: 'unfinished", "Too many requests for 'west'."] },
    }),
    'Invalid choice [{"error":{"message":"too many requests"}}]. Supported values are: low.',
    'Invalid value: {"error":{"message":"too many requests"}}. Supported values are: low.',
    'Invalid choice {"attempts":[{"status":429,"details":"too many requests"}]}. Supported values are: low.',
    'Invalid choice {"broken":"too many requests"',
    '{"error":"Upstream response","received":"too many requests"}',
    '{"error":"validation failed","received":"bad","message":"too many requests"}',
    JSON.stringify({
      message: "Invalid value for mode: 'unfinished",
      detail: "Upstream reports too many requests for 'west'.",
    }),
  ])("preserves ambiguous or incomplete failure evidence %s", (errorMessage) => {
    const assistant = makeAssistantMessageFixture({ stopReason: "error", errorMessage });
    expect(isRateLimitAssistantError(assistant)).toBe(true);
  });

  it.each([
    "Invalid value for 'mode': \"too many requests\"",
    "Unsupported value for messages[0].content: 'too many requests'",
    'Invalid value for mode: {"message":"too many requests"}',
    'Invalid value for mode: "too many requests"—expected low',
    'Invalid value: "too many requests". Supported values are: low.',
    `Invalid value for mode: '{"message":"too many requests"}'`,
    'Invalid value for metadata: {"error":"too many requests"}',
    'Invalid value for metadata: {"attempts":[{"status":429,"message":"too many requests"}]}',
    JSON.stringify({ detail: 'Invalid value for mode: "too many requests"' }),
    "Invalid value for mode: `too many requests`",
    JSON.stringify({
      error: {
        message: "Invalid request",
        details: ["Invalid value for mode: 'too many requests'"],
      },
    }),
    JSON.stringify({ message: "Invalid value for mode: 'can\\'t, too many requests'" }),
  ])("preserves hook text and keeps rejected input out of internal retries for %s", (message) => {
    const seen: string[] = [];
    const classify = ({ errorMessage }: { errorMessage: string }) => {
      seen.push(errorMessage);
      return errorMessage.includes("too many requests") ? ("rate_limit" as const) : null;
    };
    const assistant = makeAssistantMessageFixture({ stopReason: "error", errorMessage: message });
    expect(isRateLimitAssistantError(assistant)).toBe(false);
    for (const input of [
      { message },
      { message: "Invalid request.", details: [message] },
      { details: [message] },
    ]) {
      const signal = { status: 400, errorType: "invalid_request_error", ...input };
      const original = structuredClone(signal);
      seen.length = 0;
      expect(classifyFailoverSignalCore(signal, classify)).toMatchObject({ reason: "format" });
      expect(seen).toEqual([input.message ?? message]);
      expect(shouldRetryFailoverSignal({ signal, classification: null })).toBe(false);
      expect(signal).toEqual(original);
      expect(
        classifyFailoverSignalCore(
          { ...signal, message: message + ". Upstream: too many requests" },
          classify,
        ),
      ).toMatchObject({ reason: "rate_limit" });
    }
  });

  it("preserves shipped detail bounds for the registered hook and filters retry evidence", async () => {
    const { api, providers } = createCapturedPluginRegistration({ registrationMode: "discovery" });
    const provider = "amazon-bedrock-mantle";
    (await loadBundledProviderPlugin(provider)).register(api);
    const providerOwner = requireRegisteredProvider(providers, provider);
    const rejected = `Invalid value for mode: "too many concurrent requests (429) ${"a".repeat(1100)}"`;
    for (const suffix of ["", " Upstream: too many requests"]) {
      const message = rejected + suffix;
      for (const errorMessage of ["400 Invalid request.", "400 " + message]) {
        const assistant = makeAssistantMessageFixture({
          provider,
          stopReason: "error",
          errorType: "invalid_request_error",
          errorMessage,
          errorBody: JSON.stringify({ error: { message } }),
        });
        const signal = buildAssistantFailoverSignal(assistant);
        expect(signal.details?.every((text) => text.length <= 1000)).toBe(true);
        const seen: string[] = [];
        const reason = classifyAssistantFailoverReason(assistant, {
          providerOwner: {
            ...providerOwner,
            classifyFailoverReason(context) {
              seen.push(context.errorMessage);
              return providerOwner.classifyFailoverReason?.(context);
            },
          },
        });
        expect(reason).toBe(suffix ? "rate_limit" : "format");
        expect(seen).toEqual([errorMessage]);
        if (!suffix) {
          expect(shouldRetryFailoverSignal({ signal, classification: null })).toBe(false);
        }
      }
    }
  });

  it("passes the redacted provider diagnostic to the hook and keeps the selected delay", async () => {
    const credential = "fixture-header-credential-321987";
    const quoted = "Retry after 75s";
    const response = Response.json(
      {
        error: {
          message: `Invalid value for mode: "${quoted}". Too many requests. Header=${credential}`,
          param: "mode",
          code: "rate_limit_exceeded",
        },
      },
      { status: 429, headers: { "retry-after": "2" } },
    );
    const error = await createProviderHttpError(response, "Provider", {
      includeRetryFloor: true,
      requestHeaders: { "X-Proxy-Auth": credential },
    });
    const projected = projectProviderError(error, undefined, error.retryAfterMs ?? null);
    const signal = buildAssistantFailoverSignal(makeAssistantMessageFixture(projected));
    const seen: string[] = [];
    const result = classifyFailoverSignalCore(signal, ({ errorMessage }) => {
      seen.push(errorMessage);
      return errorMessage.includes(quoted)
        ? { reason: "rate_limit", retryDelaysMs: [75_000] }
        : null;
    });
    expect(seen[0]).toBe(projected.errorMessage);
    expect(seen[0]).toContain(quoted);
    expect(seen.every((message) => !message.includes(credential))).toBe(true);
    expect(signal.retryAfterMs).toBe(2000);
    expect(result).toEqual({ kind: "reason", reason: "rate_limit" });
    const genuine = "Provider-defined quota response.";
    const echo = 'Invalid value for mode: "Retry after 75s"';
    for (const input of [
      { message: genuine },
      { message: genuine, details: [echo] },
      { details: [genuine, echo] },
    ]) {
      expect(
        classifyFailoverSignalCore({ status: 429, ...input }, ({ errorMessage }) =>
          errorMessage === genuine ? { reason: "rate_limit", retryDelaysMs: [15_000] } : null,
        ),
      ).toEqual({ kind: "reason", reason: "rate_limit", retryDelaysMs: [15_000] });
    }
  });

  it.each([
    [500, "UNAVAILABLE", "overloaded"],
    [503, "UNAVAILABLE", "overloaded"],
    [504, "INTERNAL", "server_error"],
    [503, "DEADLINE_EXCEEDED", "server_error"],
    [503, "MALFORMED_RESPONSE", "server_error"],
  ])(
    "keeps the registered Google reason behind HTTP %d with code %s when the diagnostic echoes input",
    async (status, code, reason) => {
      const { api, providers } = createCapturedPluginRegistration({
        registrationMode: "discovery",
      });
      (await loadBundledProviderPlugin("google")).register(api);
      const providerOwner = requireRegisteredProvider(providers, "google");
      const diagnostic = {
        status: code,
        message: 'Invalid value for mode: "Retry after 75s"',
        param: "mode",
      };
      const response = Response.json(
        {
          error:
            status !== 503
              ? diagnostic
              : { attempts: [{ status, details: { error: diagnostic } }] },
        },
        { status, headers: { "retry-after": "2" } },
      );
      const error = await createProviderHttpError(response, "Google Vertex AI API error", {
        includeRetryFloor: status === 503,
      });
      const projected = projectProviderError(
        error,
        undefined,
        status === 503 ? (error.retryAfterMs ?? null) : undefined,
      );
      const assistant = makeAssistantMessageFixture({ ...projected, provider: "google" });
      expect(assistant.errorCode).toBe(code);
      expect(assistant.errorMessage).toContain("Retry after 75s");
      expect(assistant.retryAfterMs).not.toBe(75_000);
      if (status === 503) {
        expect(assistant.retryAfterMs).toBe(2000);
      }
      expect(classifyAssistantFailoverReason(assistant, { providerOwner })).toBe(reason);
      expect(
        classifyFailoverSignalCore(
          { provider: "google", status, code: diagnostic.status, message: diagnostic.message },
          (context) => providerOwner.classifyFailoverReason?.(context) ?? null,
        ),
      ).toMatchObject({ kind: "reason", reason });
    },
  );

  it.each([
    { status: 403, errorType: "api_error", reason: "server_error" },
    { status: 403, code: "api_error", reason: "server_error" },
    { status: 429, errorType: "rate_limit_error", reason: "rate_limit" },
  ])(
    "keeps the registered Anthropic structured decision for $reason",
    async ({ reason, ...descriptor }) => {
      const { api, providers } = createCapturedPluginRegistration({
        registrationMode: "discovery",
      });
      (await loadBundledProviderPlugin("anthropic")).register(api);
      const provider = requireRegisteredProvider(providers, "anthropic");
      const message = 'Invalid value for mode: "Retry after 75s"';
      const seen: string[] = [];
      expect(
        classifyFailoverSignalCore({ provider: "anthropic", message, ...descriptor }, (context) => {
          seen.push(context.errorMessage);
          return provider.classifyFailoverReason?.(context) ?? null;
        }),
      ).toEqual({ kind: "reason", reason });
      expect(seen).toEqual([message]);
    },
  );

  it("uses independent details internally after one provider classifier call", () => {
    const echo = 'Invalid value for mode: "too many requests"';
    const genuine = "Too many requests from the service.";
    const seen: string[] = [];
    const result = classifyFailoverSignalCore(
      { status: 429, message: "Provider failure.", details: [echo, genuine] },
      ({ errorMessage }) => {
        seen.push(errorMessage);
        return errorMessage === genuine ? { reason: "rate_limit", retryDelaysMs: [15_000] } : null;
      },
    );
    expect(seen).toEqual(["Provider failure."]);
    expect(result).toEqual({ kind: "reason", reason: "rate_limit" });
  });

  it.each([
    { confirmed: true, errorType: "api_error", status: 503, quoted: true, keep: true },
    { confirmed: true, errorType: undefined, status: 503, quoted: true, keep: true },
    { confirmed: false, errorType: "api_error", status: 503, quoted: true, keep: false },
    { confirmed: true, errorType: undefined, status: undefined, quoted: true, keep: false },
    { confirmed: false, errorType: "api_error", status: 503, quoted: false, keep: true },
  ])("requires explicit structured schedule evidence when the diagnostic quotes input", (row) => {
    const message = row.quoted
      ? 'Invalid value for mode: "Retry after 75s"'
      : "Provider temporarily unavailable.";
    const calls: string[] = [];
    const retryDelaysMs = [2_000, 4_000] as const;
    const result = classifyFailoverSignalCore(
      {
        provider: "fixture",
        status: row.status,
        errorType: row.errorType,
        message,
        details: ["Earlier request detail."],
      },
      ({ errorMessage }) => {
        calls.push(errorMessage);
        return {
          reason: "server_error",
          retryDelaysMs,
          ...(row.confirmed && { retryScheduleSource: "structured" as const }),
        };
      },
    );
    expect(calls).toEqual([message]);
    if (row.keep) {
      expect(result).toEqual({ kind: "reason", reason: "server_error", retryDelaysMs });
    } else {
      expect(result).not.toHaveProperty("retryDelaysMs");
    }
  });

  it("checks an echoed retry match at the response-code dispatch", () => {
    const message =
      "400 " +
      JSON.stringify({
        error: { code: "invalid_value", message: 'Invalid value for mode: "too many requests"' },
      });
    const seen: string[] = [];
    const result = classifyFailoverSignalCore(
      { status: 400, provider: "fixture-provider", message },
      ({ errorMessage, responseErrorCode }) => {
        if (responseErrorCode === "invalid_value") {
          seen.push(errorMessage);
          return { reason: "rate_limit", retryDelaysMs: [75_000] };
        }
        return null;
      },
    );
    expect(seen).toEqual([message]);
    expect(result).toMatchObject({ reason: "format" });
  });

  it("preserves the registered provider's primary context error beside a quoted rejection", async () => {
    const { api, providers } = createCapturedPluginRegistration({ registrationMode: "discovery" });
    (await loadBundledProviderPlugin("zai")).register(api);
    const provider = requireRegisteredProvider(providers, "zai");
    const assistant = makeAssistantMessageFixture({
      provider: "zai",
      stopReason: "error",
      errorCode: "400",
      errorMessage:
        "400 " +
        JSON.stringify({
          error: { code: 1261, message: 'Invalid value for mode: "too many requests"' },
        }),
    });
    const codes: string[] = [];
    expect(
      classifyAssistantFailoverReason(assistant, {
        providerOwner: {
          ...provider,
          matchesPrimaryResponseContextOverflow(code) {
            codes.push(code);
            return provider.matchesPrimaryResponseContextOverflow?.(code) ?? false;
          },
        },
      }),
    ).toBe("context_overflow");
    expect(codes).toEqual(["1261"]);
  });

  it("matches a clipped preview to the selected proxy detail under a generic headline", () => {
    const message =
      'Invalid value for mode: "too many concurrent requests ' + "x".repeat(900) + '"';
    const headline = "Invalid request.";
    const projected = projectProviderError({
      status: 400,
      message: headline,
      error: {
        message: headline,
        type: "invalid_request_error",
        attempts: [{ status: 400, details: { error: { message } } }],
      },
    });
    const signal = buildAssistantFailoverSignal(makeAssistantMessageFixture(projected));
    expect(projected.errorBody).toContain("[truncated]");
    const seen: string[] = [];
    const classification = classifyFailoverSignalCore(signal, ({ errorMessage }) => {
      seen.push(errorMessage);
      return errorMessage.includes("too many concurrent requests") ? "rate_limit" : null;
    });
    expect(seen).toEqual([projected.errorMessage]);
    expect(classification).toMatchObject({ reason: "format" });
    expect(shouldRetryFailoverSignal({ signal, classification: null })).toBe(false);
    expect(
      shouldRetryFailoverSignal({
        signal: { ...signal, message: "400 Different validation error" },
        classification: null,
      }),
    ).toBe(true);
  });

  it.each([
    ['Invalid value: "Bad gateway"', "format"],
    ['Invalid value: "ordinary". Service temporarily unavailable', "overloaded"],
  ])("keeps the wrapper parameter with its headline %s", (message, reason) => {
    const attempts = [
      { status: 503, details: { error: { message: 'Invalid value for mode: "ordinary"' } } },
    ];
    const projected = projectProviderError({
      status: 502,
      message: "Request rejected",
      body: { error: { param: "mode", message, attempts } },
    });
    const assistant = makeAssistantMessageFixture(projected);
    expect(classifyAssistantFailoverReason(assistant)).toBe(reason);
    expect(isRetryableAssistantError(assistant)).toBe(reason !== "format");
  });

  it("keeps a rejected value with its own proxy diagnostic", () => {
    const message = "Request rejected";
    const quote = 'Invalid value: "Service temporarily unavailable"';
    const type = "invalid_request_error";
    const field = { type, param: "mode", message: quote };
    for (const padding of ["", "x".repeat(800)]) {
      for (const [detail, reason] of [
        [{ error: { code: "server_error", message: "Dependency incident." } }, "server_error"],
        [{ error: { code: "upstream_error", message: "Dependency incident." } }, "server_error"],
        ["HTTP 503: [Maintenance] Dependency unavailable", "server_error"],
        ["HTTP 503: [Maintenance (planned)] Dependency unavailable", "server_error"],
        ["HTTP 503: [Maintenance & repairs] Dependency unavailable", "server_error"],
        ['HTTP 503: {"message":"Dependency incident."} (upstream gateway)', "server_error"],
        ['HTTP 503: {"message":"Dependency incident."} [upstream gateway]', "server_error"],
        ['HTTP 503: {"message":"Dependency incident."} [upstream] [{"status":422}]', "format"],
        ['HTTP 503: {"message":"Dependency incident."} [{"status":422}]', "format"],
        ['HTTP 503: {"message":"Dependency incident."} [upstream', "format"],
        ['HTTP 503: [{"message":"Dependency incident."}] via proxy', "server_error"],
        ['HTTP 503: {"attempts":[{"status":503}]} via proxy', "format"],
        ['HTTP 503: {"message":"Dependency incident." via proxy', "format"],
        ['HTTP 503: {"code":"unknown_parameter"} via proxy', "format"],
        ['HTTP 503: [upstream] [{"status":503},{"status":422}]', "format"],
        ['HTTP 503: [edge] [upstream] [{"status":503},{"status":422}]', "format"],
        ['HTTP 503: [edge][relay] [upstream] [{"status":503},', "format"],
        ['HTTP 503: [edge] [upstream] {"message":"Dependency incident."}', "server_error"],
        ['HTTP 503: {"message":"Dependency incident."} [edge] [upstream]', "server_error"],
        ['HTTP 503: [edge] {"message":"Dependency incident."} [relay] [upstream]', "server_error"],
        ['HTTP 503: {"message":"Dependency incident."} [edge] [relay] {"status":422}', "format"],
        ['HTTP 503: {"message":"Dependency incident."} [edge] [relay] [{"status":422},', "format"],
        ['HTTP 503: [{"status":503},{"status":422}] [upstream]', "format"],
        ['HTTP 503: [upstream] [{"status":503},', "format"],
        ['HTTP 503: [upstream] {"error":{"code":"unknown_parameter"}}', "format"],
        ['HTTP 503: [upstream] {"message":"Dependency incident."}', "server_error"],
        ['HTTP 503: [0] {"message":"Dependency incident."}', "format"],
        ["HTTP 503: [0, 1]", "format"],
        ['HTTP 503: [true, {"status":503}]', "format"],
        ["HTTP 503: [Service Unavailable]", "overloaded"],
        ["HTTP 422: [Maintenance] Dependency unavailable", "format"],
        ['HTTP 503: [{"attempts":[{"status":503},', "format"],
        ['HTTP 503: [{"status":503},{"status":400}]', "format"],
        [{ error: { message: "Dependency incident." } }, "format"],
        ['HTTP 422: {"error":{"code":"server_error","message":"Dependency incident."}}', "format"],
        [
          'HTTP 400: {"error":{"type":"upstream_error","message":"Dependency incident."}}',
          "format",
        ],
        [
          'HTTP 503: {"error":{"code":"server_error","message":"Dependency incident."}}',
          "server_error",
        ],
        [
          "HTTP 422 " +
            JSON.stringify({
              param: "mode",
              message: 'Invalid value: "ordinary"',
              code: "server_error",
            }),
          "format",
        ],
        [
          {
            status: 503,
            error: { message: 'Invalid value for mode: "ordinary"', code: "server_error" },
          },
          "server_error",
        ],
        [{ status: 503, error: { message: 'Invalid value for mode: "ordinary"' } }, "format"],
        [{ status: 503, param: "mode", message: 'Invalid value: "ordinary"' }, "format"],
        [{ status: 503, param: "mode", message: quote }, "format"],
        [{ status: 503, error: { param: "mode", message: quote } }, "format"],
        [{ status: 503, param: "mode", message: "Invalid value" }, "server_error"],
        [
          { status: 503, error: { param: "mode", message: quote, code: "server_error" } },
          "server_error",
        ],
        [
          { status: 503, param: "mode", message: quote + ". Service temporarily unavailable" },
          "overloaded",
        ],
        [{ status: 503 }, "server_error"],
        [{ status: 503, ...field }, "format"],
        [{ status: 503, error: field }, "format"],
        [
          { status: 503, message: quote, param: "mode", error: { type, message: "Other error" } },
          "format",
        ],
        [field, "format"],
        [{ status: 503, param: "mode", error: { type, message: quote } }, "overloaded"],
        [{ status: 503, ...field, error: "Service temporarily unavailable" }, "overloaded"],
        [
          { status: 503, ...field, message: quote + ". Service temporarily unavailable" },
          "overloaded",
        ],
      ] as const) {
        const attempts = [
          {
            status: 503,
            details: { error: { message: 'Invalid value for mode: "ordinary"' }, padding },
          },
        ];
        const projected = projectProviderError({
          status: 502,
          message,
          type,
          body: { error: { message, attempts, detail } },
        });
        const assistant = makeAssistantMessageFixture(projected);
        const signal = buildAssistantFailoverSignal(assistant);
        const classification = classifyFailoverSignalCore(signal);
        expect(classification).toMatchObject({ reason });
        expect(shouldRetryFailoverSignal({ signal, classification })).toBe(reason !== "format");
        expect(isRetryableAssistantError(assistant)).toBe(reason !== "format");
      }
    }
  });

  it("binds an unnamed value only to the matching parameter diagnostic", () => {
    for (const message of [
      'Invalid value: "too many requests"',
      'Invalid value: {"sample":"too many requests"}',
      'Invalid value: [{"sample":"too many requests"}]',
    ]) {
      for (const padding of ["", "x".repeat(800), "x".repeat(5200)]) {
        const diagnostic = { type: "invalid_request_error", param: "mode", message, padding };
        const error = new APIError(400, diagnostic, undefined, new Headers());
        const projected = projectProviderError(error);
        for (const copy of padding ? [projected] : [projected, structuredClone(projected)]) {
          const assistant = makeAssistantMessageFixture(copy);
          expect(assistant.errorMessage).toContain(message);
          expect(classifyAssistantFailoverReason(assistant)).toBe("format");
          expect(isRateLimitAssistantError(assistant)).toBe(false);
          expect(isRetryableAssistantError(assistant)).toBe(false);
        }
        for (const body of [
          { message },
          { error: { ...diagnostic, message: "Another failure" } },
        ]) {
          const assistant = makeAssistantMessageFixture(
            projectProviderError({ status: 400, message, body }),
          );
          expect(classifyAssistantFailoverReason(assistant)).toBe("rate_limit");
          expect(isRetryableAssistantError(assistant)).toBe(true);
        }
      }
    }
    for (const message of [
      'Invalid value: {"error":{"message":"too many requests"}}',
      'Invalid value: [{"error":{"message":"too many requests"}}]',
    ]) {
      const error = new APIError(400, { param: "mode", message }, undefined, new Headers());
      expect(
        isRetryableAssistantError(makeAssistantMessageFixture(projectProviderError(error))),
      ).toBe(true);
    }
    for (const padding of ["", "x".repeat(800), "x".repeat(5200)]) {
      for (const message of [
        'Invalid value: "retry after 75 seconds"',
        'Invalid value: {"sample":"retry after 75 seconds"}',
      ]) {
        const advice = { type: "invalid_request_error", param: "mode", message, padding };
        const limited = new APIError(429, advice, undefined, new Headers({ "retry-after": "2" }));
        const signal = buildAssistantFailoverSignal(
          makeAssistantMessageFixture(projectProviderError(limited)),
        );
        expect(signal.retryAfterMs).toBe(2000);
      }
    }
  });

  it("filters a complete rejected value before a clipped field without hiding a later outage", () => {
    const message = 'Invalid value for mode: "too many requests"';
    for (const padding of ["", "x".repeat(800), "x".repeat(5200)]) {
      for (const notice of ["", "Service temporarily unavailable"]) {
        const error = new APIError(400, { message, notice, padding }, undefined, new Headers());
        const assistant = makeAssistantMessageFixture(projectProviderError(error));
        const signal = buildAssistantFailoverSignal(assistant);
        expect(assistant.errorBody?.endsWith("[truncated]")).toBe(Boolean(padding));
        expect(assistant.errorMessage).toContain(message);
        const classification = classifyFailoverSignalCore(signal);
        expect(classification).toMatchObject({ reason: notice ? "overloaded" : "format" });
        expect(shouldRetryFailoverSignal({ signal, classification })).toBe(false);
        expect(isRetryableAssistantError(assistant)).toBe(false);
      }
    }
  });

  it("recognizes a clipped preview only when it repeats a complete rejected value", () => {
    const message = `Invalid value for mode: "too many concurrent requests ${"a".repeat(1100)}"`;
    const error = new APIError(400, { message }, undefined, new Headers());
    const assistant = makeAssistantMessageFixture(projectProviderError(error));
    const signal = buildAssistantFailoverSignal(assistant);
    expect(assistant.errorBody).toContain("[truncated]");
    expect(classifyAssistantFailoverReason(assistant)).toBe("format");
    expect(shouldRetryFailoverSignal({ signal, classification: null })).toBe(false);

    const unrelated = { ...signal, message: '400 Invalid value for mode: "something else"' };
    expect(shouldRetryFailoverSignal({ signal: unrelated, classification: null })).toBe(true);
  });

  it("preserves the transport reason when a proxy only reports a generic failure", () => {
    for (const [status, upstream, reason] of [
      [504, 503, "timeout"],
      [522, 500, "timeout"],
      [524, 503, "timeout"],
      [503, 504, "server_error"],
    ] as const) {
      const error = {
        message: 'Invalid value for mode: "ordinary"',
        attempts: [{ status: upstream, details: { error: { message: "Dependency incident." } } }],
      };
      const projected = projectProviderError({ status, body: { error } });
      const signal = buildAssistantFailoverSignal(makeAssistantMessageFixture(projected));
      expect(classifyFailoverSignalCore(signal)).toMatchObject({ reason });
    }
  });

  it.each([
    [503, {}, {}, "server_error"],
    [502, {}, {}, "server_error"],
    [503, { code: "unknown_parameter" }, {}, "format"],
    [
      503,
      { code: "unknown_parameter" },
      { details: { error: { type: "invalid_request_error", message: "Request rejected" } } },
      "format",
    ],
    [503, {}, { code: "unknown_parameter" }, "format"],
    [
      502,
      {},
      { details: { error: { message: 'Invalid value for mode: "unsupported"' } } },
      "format",
    ],
    [502, {}, { details: { code: "unknown_parameter" } }, "format"],
    [502, {}, { code: maskToken("unknown_parameter") }, "format"],
    [503, {}, { code: maskToken("OPENAI_ACCESS_PROGRAM_UNAVAILABLE") }, "format"],
    [502, {}, { code: "upstream_error" }, "server_error"],
  ] as const)(
    "respects explicit validation under HTTP %i with wrapper %j and final attempt %j",
    (status, wrapper, selected, reason) => {
      const error = {
        type: "invalid_request_error",
        message: 'Invalid value for mode: "too many requests"',
        ...wrapper,
        attempts: [{ status: 400 }, { status: 503, ...selected }],
      };
      const signal = {
        status,
        errorType: error.type,
        message: status + " " + JSON.stringify({ error }),
      };
      const classification = classifyFailoverSignalCore(signal);
      expect(classification).toMatchObject({ reason });
      expect(shouldRetryFailoverSignal({ signal, classification })).toBe(reason === "server_error");
      if (reason === "server_error") {
        expect(classifyFailoverSignalCore({ ...signal, code: "unknown_parameter" })).toMatchObject({
          reason: "format",
        });
      }
    },
  );

  it.each([
    [false, 503, { code: "unknown_parameter" }, {}, "format"],
    [true, 503, { code: "unknown_parameter" }, {}, "format"],
    [true, 503, {}, { code: "unknown_parameter" }, "format"],
    [false, 503, {}, { message: "Invalid request format", param: "mode" }, "format"],
    [true, 503, {}, { message: "Invalid request format", param: "mode" }, "format"],
    [true, 503, {}, { message: 'Invalid value for mode: "unsupported"' }, "format"],
    [true, 503, {}, {}, "server_error"],
    [false, 400, {}, {}, "format"],
    [true, 400, {}, {}, "format"],
  ] as const)(
    "uses the selected failure with a clipped preview (%s), HTTP %i, wrapper %j and final error %j",
    (clipped, status, wrapper, final, reason) => {
      const message = 'Invalid value for mode: "ordinary"';
      const type = "invalid_request_error";
      const detail = "message" in final ? final : { type, message: "Request rejected", ...final };
      const error = {
        message,
        type,
        ...wrapper,
        attempts: [
          { status: 400, details: clipped ? "x".repeat(800) : "" },
          { status, details: { error: detail } },
        ],
      };
      const projected = projectProviderError({ status: 502, code: "502", message, error });
      const assistant = makeAssistantMessageFixture(projected);
      const signal = buildAssistantFailoverSignal(assistant);
      expect(isRetryableAssistantError(assistant)).toBe(reason === "server_error");
      expect(projected.errorBody?.endsWith("[truncated]")).toBe(clipped);
      expect(projected.errorCode).toBe("502");
      const classification = classifyFailoverSignalCore(signal);
      expect(classification).toMatchObject({ reason });
      expect(shouldRetryFailoverSignal({ signal, classification })).toBe(reason === "server_error");
      if (reason === "server_error") {
        expect(signal.message).toContain(message);
        expect(JSON.stringify(signal)).not.toContain("Request rejected");
        const different = { ...signal, message: '502 Invalid value for mode: "another"' };
        expect(classifyFailoverSignalCore(different)).toMatchObject({ reason: "format" });
      }
    },
  );

  it.each([
    [
      'Conversation must end with a user message. Invalid value for mode: "ordinary"',
      "Request rejected",
      "format",
    ],
    [
      'Invalid value for other_mode: "invalid request format"',
      'Invalid value for mode: "unsupported"',
      "format",
    ],
    ['Invalid value for other_mode: "invalid request format"', "Request rejected", "server_error"],
    [
      'Bad gateway. Invalid value for mode: "ordinary"',
      'Invalid value for mode: "unsupported"',
      "server_error",
    ],
    ['Invalid value for mode: "Bad gateway"', 'Invalid value for mode: "unsupported"', "format"],
    [
      'Upstream connect error. Invalid value for mode: "ordinary"',
      "Invalid request format",
      "format",
    ],
    ["Request rejected", 'Invalid value for mode: "ordinary"', "format"],
    [
      "Request rejected",
      'Invalid value for mode: "ordinary"',
      "server_error",
      { detail: "Upstream connect error." },
    ],
    [
      "Request rejected",
      'Invalid value for mode: "ordinary"',
      "server_error",
      { body: "Bad gateway." },
    ],
    [
      "Request rejected",
      'Invalid value for mode: "ordinary"',
      "server_error",
      { detail: { message: "Upstream connect error." } },
    ],
    [
      "Request rejected",
      'Invalid value for mode: "ordinary"',
      "format",
      { detail: 'Invalid value for other: "Bad gateway"' },
    ],
    [
      "Request rejected",
      'Invalid value for mode: "ordinary"',
      "format",
      {},
      "Upstream connect error.",
    ],
    [
      "Request failed",
      'Invalid value for mode: "ordinary"',
      "format",
      {},
      "Invalid request format",
      "unknown_parameter",
    ],
  ] as const)(
    "distinguishes wrapper validation from an echoed value in %s with final message %s (#%#)",
    (message, final, reason, fields = {}, earlier = "Invalid request format", code?: string) => {
      for (const clipped of [false, true]) {
        const error = {
          message,
          ...fields,
          attempts: [
            {
              status: 400,
              details: { message: earlier, ...(clipped && { padding: "x".repeat(800) }) },
            },
            { status: 503, details: { error: { message: final, ...(code && { code }) } } },
          ],
        };
        const projected = projectProviderError({ status: 502, message, error });
        expect(projected.errorBody?.endsWith("[truncated]")).toBe(clipped);
        const assistant = makeAssistantMessageFixture(projected);
        const signal = buildAssistantFailoverSignal(assistant);
        const classification = classifyFailoverSignalCore(signal);
        expect(classification).toMatchObject({ reason });
        expect(shouldRetryFailoverSignal({ signal, classification })).toBe(
          reason === "server_error",
        );
        expect(isRetryableAssistantError(assistant)).toBe(reason === "server_error");
      }
    },
  );

  it.each([
    ["Upstream connect error.", undefined, undefined, "server_error"],
    ["Request rejected", "Service temporarily unavailable.", undefined, "overloaded"],
    ["Service temporarily unavailable.", undefined, { code: "unknown_parameter" }, "format"],
    ["Request rejected", undefined, undefined, "format"],
    ["Request rejected", undefined, { type: "overloaded_error" }, "overloaded"],
    ["Request rejected", undefined, { code: "upstream_error" }, "server_error"],
    ["Request rejected", undefined, { code: "EHOSTDOWN" }, "server_error"],
    [
      "Request rejected",
      undefined,
      { code: "unknown_parameter", type: "overloaded_error" },
      "format",
    ],
  ] as const)(
    "keeps the selected proxy decision when JSON is clipped (%s, %s, %j)",
    (message, detail, labels, reason) => {
      for (const clipped of [false, true]) {
        const error = {
          message,
          attempts: [
            {
              status: 503,
              details: {
                message: "Service temporarily unavailable.",
                padding: "x".repeat(clipped ? 5100 : 0),
              },
            },
            {
              status: 503,
              details: {
                error: { message: 'Invalid value for mode: "ordinary"', ...labels },
              },
            },
          ],
          ...(detail && { detail }),
        };
        const projected = projectProviderError({ status: 502, body: { error } });
        expect(projected.errorMessage.endsWith("[truncated]")).toBe(clipped);
        const assistant = makeAssistantMessageFixture(projected);
        const signal = buildAssistantFailoverSignal(assistant);
        const classification = classifyFailoverSignalCore(signal);
        expect(classification).toMatchObject({ reason });
        expect(shouldRetryFailoverSignal({ signal, classification })).toBe(reason !== "format");
        expect(isRetryableAssistantError(assistant)).toBe(reason !== "format");
      }
    },
  );

  it.each([
    [{ detail: "Upstream connect error." }, {}, {}, "server_error"],
    [{}, { details: ["Service temporarily unavailable."] }, {}, "overloaded"],
    [
      {},
      {
        details: [
          {
            status: 503,
            type: "invalid_request_error",
            message: "Service temporarily unavailable.",
          },
        ],
      },
      {},
      "overloaded",
    ],
    [
      {},
      { details: [{ type: "overloaded_error", message: "Dependency incident." }] },
      {},
      "overloaded",
    ],
    [{}, { details: [{ code: "overloaded_error" }] }, {}, "overloaded"],
    [
      {},
      {
        details: [
          {
            status: 503,
            type: "overloaded_error",
            message: "Invalid request: dependency unavailable",
          },
        ],
      },
      {},
      "overloaded",
    ],
    [{ details: [{ message: "Upstream connect error." }] }, {}, {}, "server_error"],
    [{}, { details: ['Invalid value for mode: "Bad gateway"'] }, {}, "format"],
    [{}, { detail: 'Invalid value for other: "Bad gateway"(expected low)' }, {}, "format"],
    [
      {},
      {
        detail:
          'Invalid value for other: "Bad gateway"（expected low）. Service temporarily unavailable.',
      },
      {},
      "overloaded",
    ],
    [{}, { detail: 'HTTP 503: {"error":{"message":"Dependency incident."}}' }, {}, "server_error"],
    [
      {},
      { detail: "HTTP 503: Dependency failed while processing an invalid request" },
      {},
      "server_error",
    ],
    [
      {},
      {
        body: 'HTTP 504: {"error":{"message":"Dependency failed while processing an invalid request"}}',
      },
      {},
      "server_error",
    ],
    [{}, { detail: 'HTTP 503: Provider: Invalid value for mode: "Bad gateway"' }, {}, "format"],
    [
      {},
      { details: ['Invalid value for mode: "line one\nService temporarily unavailable"'] },
      {},
      "format",
    ],
    [
      {},
      {
        details: [
          'Invalid value for mode: "line one\r\nordinary".\nService temporarily unavailable',
        ],
      },
      {},
      "overloaded",
    ],
    [{}, { detail: { status: 503, message: "Dependency incident." } }, {}, "server_error"],
    [
      {},
      {
        detail: {
          status: 503,
          message: "Invalid request format",
          error: "Service temporarily unavailable",
        },
      },
      {},
      "overloaded",
    ],
    [
      {},
      {
        detail: {
          code: 503,
          message: "Service temporarily unavailable",
          error: { message: "Invalid request format" },
        },
      },
      {},
      "overloaded",
    ],
    [
      {},
      {
        detail: {
          code: 503,
          message: "Invalid request format",
          details: [{ type: "overloaded_error" }],
        },
      },
      {},
      "overloaded",
    ],
    [
      {},
      {
        detail: {
          error: {
            status: 503,
            message: "Invalid request format",
            details: [{ status: 503, message: "Dependency incident." }],
          },
        },
      },
      {},
      "server_error",
    ],
    [
      {},
      { details: [{ error: { code: 503, message: "Dependency incident." } }] },
      {},
      "server_error",
    ],
    [
      {},
      { details: [{ code: 400, type: "overloaded_error", message: "Dependency incident." }] },
      {},
      "overloaded",
    ],
    [{}, { details: [{ status: 400, code: 503, message: "Dependency incident." }] }, {}, "format"],
    [
      {},
      { detail: { status: 503, message: "Invalid request handler crashed" } },
      {},
      "server_error",
    ],
    [{}, { detail: { status: 503, message: "Invalid request format" } }, {}, "format"],
    [
      {},
      { detail: { status: 400, error: { status: 503, message: "Dependency incident." } } },
      {},
      "server_error",
    ],
    [
      {},
      {},
      { body: { error: { statusCode: 503, message: "Dependency incident." } } },
      "server_error",
    ],
    [
      {},
      {
        details: [
          {
            response: { status: 503 },
            message: "Dependency failed while processing an invalid request",
          },
        ],
      },
      {},
      "server_error",
    ],
    [
      {},
      { detail: { status: 503, code: "unknown_parameter", message: "Dependency incident." } },
      {},
      "format",
    ],
    [
      {},
      { detail: { status: 503, message: 'Invalid value for mode: "Bad gateway"' } },
      {},
      "format",
    ],
    [{}, { detail: { status: 503, code: "***", message: "Dependency incident." } }, {}, "format"],
    [{}, { detail: { status: 503, code: "***", message: "Bad gateway" } }, {}, "server_error"],
    [{}, {}, { detail: { status: 400, message: "Dependency incident." } }, "format"],
    [
      {},
      {
        detail: {
          message: "Validation failed",
          received: { status: 503, message: "Dependency incident." },
        },
      },
      {},
      "format",
    ],
    [
      {},
      { detail: 'HTTP 503: {"error":{"message":"Authentication service maintenance"}}' },
      {},
      "server_error",
    ],
    [{}, {}, { detail: "HTTP 503: Authentication service maintenance" }, "server_error"],
    [{}, { detail: "HTTP 503: Invalid request: dependency unavailable" }, {}, "server_error"],
    [
      {},
      { detail: { status: 503, type: "invalid_request_error", message: "Dependency incident." } },
      {},
      "server_error",
    ],
    [
      {},
      {
        detail: {
          status: 503,
          type: "invalid_request_error",
          param: "mode",
          message: "Request rejected",
        },
      },
      {},
      "format",
    ],
    [
      {},
      { detail: { type: "overloaded_error", message: "Authentication service maintenance" } },
      {},
      "overloaded",
    ],
    [{}, { detail: 'HTTP 504: {"error":"Too many requests"}' }, {}, "server_error"],
    [
      {},
      { detail: 'HTTP 503: {"error":{"code":"unknown_parameter","message":"Bad gateway"}}' },
      {},
      "format",
    ],
    [{}, { detail: "HTTP 503: Invalid request format" }, {}, "format"],
    [{}, { detail: 'HTTP 503: {"error":{"code":"dependency_incident"}}' }, {}, "server_error"],
    [{}, { detail: "HTTP 503: {}" }, {}, "server_error"],
    [{}, { detail: 'HTTP 503: {"error":{"code":"unknown_parameter"}}' }, {}, "format"],
    [{}, { detail: 'HTTP 503: {"error":{"type":"invalid_request_error"}}' }, {}, "format"],
    [
      {},
      { detail: 'HTTP 503: {"error":{"code":"unknown_parameter","message":"Request rejected"}}' },
      {},
      "format",
    ],
    [{}, { detail: 'HTTP 503: {"error":"Dependency incident."}' }, {}, "server_error"],
    [{}, { detail: 'HTTP 503: {"message":"Dependency incident."}' }, {}, "server_error"],
    [
      {},
      { detail: 'HTTP 503: {"attempts":[],"message":"Dependency incident."}' },
      {},
      "server_error",
    ],
    [
      {},
      { details: [{ status: 503, error: { attempts: [], message: "Dependency incident." } }] },
      {},
      "server_error",
    ],
    [
      {},
      { detail: 'HTTP 503: {"error":{"attempts":[],"code":"unknown_parameter"}}' },
      {},
      "format",
    ],
    [
      {},
      { detail: 'HTTP 503: {"attempts":[],"message":"Invalid value for mode: \\"ordinary\\""}' },
      {},
      "format",
    ],
    [{}, { detail: 'HTTP 503: [{"message":"Dependency incident."}]' }, {}, "server_error"],
    [{}, { detail: 'HTTP 503: ["Dependency incident."]' }, {}, "server_error"],
    [{}, { detail: 'HTTP 503: [{"code":"unknown_parameter"}]' }, {}, "format"],
    [{}, { detail: 'HTTP 503: [{"message":"Dependency incident."}' }, {}, "format"],
    [
      {},
      { detail: 'HTTP 503: {"error":"Invalid value for mode: \\"Bad gateway\\""}' },
      {},
      "format",
    ],
    [{}, {}, { body: 'HTTP 503: {"error":{"message":"Dependency incident."}}' }, "server_error"],
    [
      {},
      { detail: 'HTTP 503: {"error":{"message":"Invalid value for mode: \\"ordinary\\""}}' },
      {},
      "format",
    ],
    [{ type: "overloaded_error" }, {}, {}, "overloaded"],
    [{}, { type: "server_error" }, {}, "server_error"],
    [{}, { body: JSON.stringify({ error: "HTTP 503: Dependency incident." }) }, {}, "server_error"],
    [{}, {}, { detail: { message: "Service temporarily unavailable." } }, "overloaded"],
    [{}, {}, { body: "HTTP 503: Dependency incident." }, "server_error"],
    [{}, {}, { detail: { message: 'Invalid value for retry: "HTTP 503: Failed"' } }, "format"],
    [{}, { body: JSON.stringify({ error: "Service temporarily unavailable." }) }, {}, "overloaded"],
    [{}, { body: { error: { detail: "Upstream connect error." } } }, {}, "server_error"],
    [
      {},
      { body: JSON.stringify({ error: 'Invalid value for mode: "Upstream connect error."' }) },
      {},
      "format",
    ],
  ] as const)(
    "reads independent proxy diagnostics before clipping (%j, %j, %j)",
    (outer, inner, selected, reason) => {
      for (const length of [0, 800, 5200]) {
        const error = {
          message: "Request rejected",
          attempts: [
            {
              status: 503,
              details: {
                type: "overloaded_error",
                message: "Bad gateway",
                padding: "x".repeat(length),
              },
            },
            {
              status: 503,
              details: { error: { message: 'Invalid value for mode: "ordinary"' }, ...selected },
            },
          ],
          ...inner,
        };
        const projected = projectProviderError({ status: 502, body: { error, ...outer } });
        expect(projected.errorBody?.endsWith("[truncated]")).toBe(length > 0);
        expect(projected.errorMessage.endsWith("[truncated]")).toBe(length > 4096);
        const assistant = makeAssistantMessageFixture(projected);
        const signal = buildAssistantFailoverSignal(assistant);
        const classification = classifyFailoverSignalCore(signal);
        expect(classification).toMatchObject({ reason });
        expect(shouldRetryFailoverSignal({ signal, classification })).toBe(reason !== "format");
        expect(isRetryableAssistantError(assistant)).toBe(reason !== "format");
      }
    },
  );

  it("preserves a selected outage when a different diagnostic quotes input", () => {
    const message = "Invalid request format";
    for (const [labels, wrapper, reason] of [
      [{ code: "server_error" }, {}, "server_error"],
      [{ type: "server_error" }, {}, "server_error"],
      [{ code: "unknown_parameter" }, {}, "format"],
      [{ code: "server_error" }, { code: "unknown_parameter" }, "format"],
      [{}, {}, "format"],
    ] as const) {
      const error = {
        message,
        ...wrapper,
        attempts: [
          { status: 503, details: { error: { message: "Dependency incident.", ...labels } } },
        ],
        detail: 'Invalid value for mode: "ordinary"',
      };
      const assistant = makeAssistantMessageFixture(
        projectProviderError({ status: 502, message, body: { error } }),
      );
      const signal = buildAssistantFailoverSignal(assistant);
      const classification = classifyFailoverSignalCore(signal);
      expect(classification).toMatchObject({ reason });
      expect(shouldRetryFailoverSignal({ signal, classification })).toBe(reason === "server_error");
      expect(isRetryableAssistantError(assistant)).toBe(reason === "server_error");
    }
  });

  it("retains explicit field validation on the selected attempt after filtering a wrapper", () => {
    for (const typed of [false, true]) {
      const rejection = {
        message: "Request rejected",
        param: "mode",
        ...(typed && { type: "invalid_request_error" }),
      };
      const error = {
        message: 'Invalid value for other_mode: "ordinary"',
        attempts: [{ status: 503, details: { error: rejection } }],
      };
      const assistant = makeAssistantMessageFixture(
        projectProviderError({ status: 502, body: { error } }),
      );
      const signal = buildAssistantFailoverSignal(assistant);
      const classification = classifyFailoverSignalCore(signal);
      expect(classification).toMatchObject({ reason: typed ? "format" : "server_error" });
      expect(shouldRetryFailoverSignal({ signal, classification })).toBe(!typed);
      expect(isRetryableAssistantError(assistant)).toBe(!typed);
    }
  });

  it("retains the outer overload reason when the selected proxy attempt echoes input", () => {
    const error = {
      message: "Request rejected",
      attempts: [
        { status: 503, details: { error: { message: 'Invalid value for mode: "ordinary"' } } },
      ],
      detail: 'HTTP 503: [{"message":"Dependency incident."}]',
    };
    const assistant = makeAssistantMessageFixture(
      projectProviderError({ status: 529, body: { error } }),
    );
    const signal = buildAssistantFailoverSignal(assistant);
    const classification = classifyFailoverSignalCore(signal);
    expect(classification).toMatchObject({ reason: "overloaded" });
    // HTTP 529 determines the reason. Same-model retry still requires transient evidence.
    expect(shouldRetryFailoverSignal({ signal, classification })).toBe(false);
    expect(isRetryableAssistantError(assistant)).toBe(false);
  });

  it("reads the HTTP status and validation code before clipping an independent JSON detail", () => {
    for (const rejected of [false, true]) {
      const detail = {
        error: {
          padding: "x".repeat(1200),
          message: "Dependency incident.",
          ...(rejected && { code: "unknown_parameter" }),
        },
      };
      const error = {
        message: "Request rejected",
        attempts: [
          { status: 503, details: { error: { message: 'Invalid value for mode: "ordinary"' } } },
        ],
        detail: "HTTP 503: " + JSON.stringify(detail),
      };
      const assistant = makeAssistantMessageFixture(
        projectProviderError({ status: 502, body: { error } }),
      );
      const signal = buildAssistantFailoverSignal(assistant);
      const classification = classifyFailoverSignalCore(signal);
      expect(classification).toMatchObject({ reason: rejected ? "format" : "server_error" });
      expect(shouldRetryFailoverSignal({ signal, classification })).toBe(!rejected);
      expect(isRetryableAssistantError(assistant)).toBe(!rejected);
    }
  });

  it("uses the same delay for thrown SDK errors and assistant projections", () => {
    const headers = { "retry-after": "2" };
    const info = { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "75s" };
    const status = { details: [info] };
    const sdk = (fields: object) => new APIError(429, fields, undefined, new Headers(headers));
    const message = "Too many requests";
    const error = { status: 429, headers, message };
    const proxy = (param: string) => ({
      ...error,
      body: {
        error: {
          message,
          attempts: [
            { details: { error: { message, param: "other" } } },
            { details: { error: { message, param: "mode" } } },
          ],
        },
      },
      error: { message, param, ...status },
    });
    for (const [failure, expected] of [
      [sdk({ param: "mode", message: 'Invalid value: {"retryDelay":"75s"}' }), 2000],
      [sdk({ message, attempts: [{}, { details: { error: status } }] }), 75000],
      [sdk({ message, attempts: [{ details: { error: status } }, {}] }), 2000],
      [{ ...error, body: { detail: info } }, 75000],
      [{ ...error, errorBody: "", body: status }, 75000],
      [{ ...error, body: JSON.stringify([{ message }]), error: { message, ...status } }, 75000],
      [{ ...error, body: [{ message }], error: { message, ...status } }, 75000],
      [
        {
          ...error,
          body: [{ message, param: "mode" }],
          error: { message, param: "other", ...status },
        },
        2000,
      ],
      [
        {
          ...error,
          body: JSON.stringify([{ message }, { message }]),
          error: { message, ...status },
        },
        2000,
      ],
      [
        {
          ...error,
          body: { message: message + "\n" },
          error: { message: message + "\n", ...status },
        },
        75000,
      ],
      [{ ...error, body: { message }, error: { message: " " + message + " ", ...status } }, 75000],
      [{ ...error, body: { message: " " }, error: { message: " ", ...status } }, 2000],
      [proxy("other"), 2000],
      [proxy("mode"), 75000],
      [
        {
          ...error,
          body: { message, status: "RESOURCE_EXHAUSTED" },
          error: { message, statusCode: 429, ...status },
        },
        75000,
      ],
      [
        {
          ...error,
          body: { message, status: "RESOURCE_EXHAUSTED" },
          error: { message, statusCode: 503, ...status },
        },
        2000,
      ],
      [{ ...error, body: message, error: { message, statusCode: 503, ...status } }, 2000],
      [
        {
          ...error,
          body: { message, status: "RESOURCE_EXHAUSTED", statusCode: 429 },
          error: { message, status: 503, ...status },
        },
        2000,
      ],
      [
        {
          ...error,
          body: { message, status: "RESOURCE_EXHAUSTED" },
          error: { message, status: "UNAVAILABLE", ...status },
        },
        2000,
      ],
      [
        {
          ...error,
          body: {
            error: { attempts: [{ details: JSON.stringify({ error: { message, ...status } }) }] },
          },
          error: { message, ...status },
        },
        75000,
      ],
      [
        {
          ...error,
          body: {
            error: { attempts: [{ details: JSON.stringify({ error: { message, ...status } }) }] },
          },
        },
        75000,
      ],
      [
        {
          ...error,
          body: { error: { attempts: [{ status: 429, details: { error: { message } } }] } },
          error: { message, statusCode: 503, ...status },
        },
        2000,
      ],
      [
        {
          ...error,
          body: {
            error: {
              attempts: [{ details: JSON.stringify({ error: { message, statusCode: 429 } }) }],
            },
          },
          error: { message, status: 503, ...status },
        },
        2000,
      ],
      [
        {
          ...error,
          body: {
            error: {
              attempts: [{ details: JSON.stringify({ error: { message, param: "mode" } }) }],
            },
          },
          error: { message, param: "other", ...status },
        },
        2000,
      ],
      [{ ...error, errorBody: { message }, error: { message, ...status } }, 75000],
      [{ ...error, body: message, error: { message, ...status } }, 75000],
      [{ ...error, body: JSON.stringify({ message }), error: { message, ...status } }, 75000],
      [
        { ...error, body: JSON.stringify({ error: { message } }), error: { message, ...status } },
        75000,
      ],
      [
        {
          ...error,
          body: { error: { message, param: "mode" } },
          error: { message, param: "mode", ...status },
        },
        75000,
      ],
      [
        {
          ...error,
          body: { message, param: "mode" },
          error: { message, param: "other", ...status },
        },
        2000,
      ],
      [
        {
          ...error,
          body: { error: { message, code: 429 } },
          error: { message, code: 503, ...status },
        },
        2000,
      ],
      [
        {
          ...error,
          body: { message, type: "quota" },
          error: { message, type: "other", ...status },
        },
        2000,
      ],
      [{ ...error, body: "Another request", error: { message, ...status } }, 2000],
      [{ ...error, errorBody: { message }, body: status }, 2000],
    ] as const) {
      expect(projectProviderError(failure).retryAfterMs).toBe(expected);
      expect(resolveRetryAfterMs(failure.message, 0, failure)).toBe(expected);
    }
  });

  it("uses the selected SDK error for provider waits before clipping", () => {
    const error = {
      details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "75s" }],
      padding: "x".repeat(800),
    };
    const body = { details: [{ error }], padding: error.padding };
    for (const source of [{ body }, { payload: { error } }, { response: { error } }]) {
      const projected = projectProviderError({
        status: 429,
        message: "Too many requests",
        headers: { "retry-after": "2" },
        ...source,
      });
      expect(projected.errorBody).toContain("[truncated]");
      expect(projected.retryAfterMs).toBe(75000);
      for (const copy of [projected, structuredClone(projected)]) {
        const assistant = makeAssistantMessageFixture(copy);
        expect(buildAssistantFailoverSignal(assistant).retryAfterMs).toBe(75000);
      }
    }
    const shadowed = projectProviderError({
      status: 429,
      headers: { "retry-after": "2" },
      body: { message: "Too many requests" },
      payload: { error },
    });
    expect(shadowed.retryAfterMs).toBe(2000);
  });

  it("keeps complete typed waits before clipped text without using rejected or incomplete values", () => {
    const info = { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "75s" };
    const record = JSON.stringify({ error: { details: [info] } });
    const delay = (text: string) => {
      const message = `429: ${text} ... [truncated]`;
      return resolveRetryAfterMs(message, 0, message);
    };
    expect(delay(record + " more text")).toBe(75000);
    expect(delay(JSON.stringify(info))).toBe(75000);
    expect(delay("Invalid value for mode: " + record)).toBeUndefined();
    expect(delay(JSON.stringify(info).slice(0, -1))).toBeUndefined();
    expect(delay(JSON.stringify({ ...info, "@type": "other" }))).toBeUndefined();
    expect(delay(JSON.stringify({ attempts: [{ details: [info] }, {}] }))).toBeUndefined();
  });

  it("keeps the selected proxy wait across objects and serialized responses", () => {
    const wait = (seconds: number) => ({
      details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: `${seconds}s` }],
    });
    for (const [attempts, detail, expected] of [
      [[{ attempts: [wait(75)], ...wait(6) }], {}, 6000],
      [[{ attempts: [wait(75)] }], {}, 2000],
      [[{ error: { attempts: [wait(75)] }, ...wait(6) }], {}, 6000],
      [[{ attempts: [wait(85)], details: { error: { attempts: [wait(95), wait(6)] } } }], {}, 6000],
      [[{ attempts: [wait(85)], ...wait(6), detail: wait(12) }], {}, 12000],
      [[{ attempts: [wait(85)], ...wait(6) }], wait(75), 75000],
      [[], {}, 2000],
      [[{}], {}, 2000],
      [[wait(95), {}], {}, 2000],
      [[wait(95), wait(12)], {}, 12000],
      [[wait(95), wait(12)], wait(75), 75000],
      [[wait(95), wait(75)], wait(12), 75000],
    ] as const) {
      for (const padding of ["", "x".repeat(800)]) {
        for (const body of [
          { padding, attempts: [wait(85)], error: { attempts }, detail },
          { padding, error: { attempts, error: { attempts: [wait(85)] }, detail } },
        ]) {
          const text = JSON.stringify(body);
          for (const fields of [{ body }, { body: text }, { message: text }]) {
            const projected = projectProviderError({
              status: 429,
              message: "Too many requests",
              headers: { "retry-after": "2" },
              ...fields,
            });
            expect(projected.retryAfterMs).toBe(expected);
            const assistant = makeAssistantMessageFixture(structuredClone(projected));
            expect(buildAssistantFailoverSignal(assistant).retryAfterMs).toBe(expected);
            expect(isRetryableAssistantError(assistant)).toBe(expected <= 60000);
          }
        }
      }
    }
    const body = JSON.stringify({
      attempts: [{ attempts: [wait(75)], ...wait(6) }],
      details: Array.from({ length: 65 }, () => ({})),
      detail: { attempts: [wait(95), wait(85)] },
    });
    expect(
      projectProviderError({ status: 429, message: "Too many requests", body }).retryAfterMs,
    ).toBe(85000);
  });

  it("honors independent provider waits beside a proxy attempt list before clipping", () => {
    const wait = (seconds: number) => ({
      details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: `${seconds}s` }],
    });
    for (const [selected, sibling, expected] of [
      [{}, 75, 75000],
      [wait(12), 75, 75000],
      [wait(75), 12, 75000],
      [{}, 12, 12000],
    ] as const) {
      const projected = projectProviderError({
        status: 429,
        message: "Too many requests",
        headers: { "retry-after": "2" },
        body: { attempts: [wait(95), selected], detail: wait(sibling), padding: "x".repeat(800) },
      });
      expect(projected.errorBody).toContain("[truncated]");
      expect(projected.retryAfterMs).toBe(expected);
      const copy = makeAssistantMessageFixture(structuredClone(projected));
      expect(buildAssistantFailoverSignal(copy).retryAfterMs).toBe(expected);
    }
  });

  it("counts captured RetryInfo beyond the raw SDK scan without borrowing a shadowed body", () => {
    const headers = { "retry-after": "2" };
    const info = { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "75s" };
    const nested = { error: { details: [info] } };
    const padding = "x".repeat(800);
    for (const entry of [info, nested]) {
      const body = { details: [...Array.from({ length: 16 }, () => ({})), entry], padding };
      const error = { status: 429, message: "Too many requests", headers, body };
      const projected = projectProviderError(error);
      expect(projected.errorBody).toContain("75s");
      expect(projected.errorBody).toContain("[truncated]");
      expect(projected.retryAfterMs).toBe(75000);
      const active = projectProviderError({ ...error, errorBody: { message: error.message } });
      expect(active.retryAfterMs).toBe(2000);
      for (const message of [projected, active]) {
        const copy = makeAssistantMessageFixture(structuredClone(message));
        expect(buildAssistantFailoverSignal(copy).retryAfterMs).toBe(message.retryAfterMs);
      }
    }
    const errorBody = { message: "Too many requests" };
    for (const entry of [info, nested]) {
      const stale = { details: [entry] };
      for (const fields of [
        { errorBody, body: stale },
        { errorBody, body: JSON.stringify(stale) },
        { body: errorBody, response: { data: stale } },
      ]) {
        const projected = projectProviderError({ status: 429, headers, ...fields });
        expect(projected.retryAfterMs).toBe(2000);
        expect(
          buildAssistantFailoverSignal(makeAssistantMessageFixture(projected)).retryAfterMs,
        ).toBe(2000);
      }
    }
  });

  it("projects a nested RetryInfo before clipping the body preview", () => {
    const details = [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "12s" }];
    const projected = projectProviderError({
      status: 503,
      message: "Bad gateway",
      headers: { "retry-after": "2" },
      body: { body: { details }, padding: "x".repeat(800) },
    });
    expect(projected.errorBody).toContain("[truncated]");
    expect(projected.retryAfterMs).toBe(12000);
    const assistant = makeAssistantMessageFixture(structuredClone(projected));
    expect(buildAssistantFailoverSignal(assistant).retryAfterMs).toBe(12000);
  });

  it.each([
    ["same response", "Resource exhausted", 429, 75_000],
    ["different message", "Service unavailable", 429, 2_000],
    ["different status", "Resource exhausted", 503, 2_000],
  ] as const)(
    "reconciles a typed response carrier with a plain preview from the %s",
    (_label, message, status, delay) => {
      const error = Object.assign(new Error("Resource exhausted"), {
        status: 429,
        headers: new Headers({ "retry-after": "2" }),
        errorBody: "Resource exhausted",
        response: {
          data: {
            error: {
              message,
              status,
              details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "75s" }],
            },
          },
        },
      });
      const projected = projectProviderError(error);
      expect(projected.errorBody).toBe("Resource exhausted");
      expect(projected.retryAfterMs).toBe(delay);
      expect(resolveRetryAfterMs("429 Resource exhausted", Date.now(), error)).toBe(delay);
    },
  );

  it.each([false, true])(
    "retains independent RetryInfo (%s) beside a rejected delay",
    (withInfo) => {
      const body = {
        error: "validation failed",
        received: { retryDelay: "75s" },
        ...(withInfo && {
          details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "12s" }],
        }),
      };
      const error = new APIError(429, body, undefined, new Headers({ "retry-after": "2" }));
      const expected = withInfo ? 12000 : 2000;
      const preview = (length: number) =>
        projectProviderError(
          new APIError(
            429,
            { ...body, tail: "x".repeat(length) },
            undefined,
            new Headers({ "retry-after": "2" }),
          ),
        );
      const clipped = preview(800);
      const longMessage = preview(5000);
      expect(clipped.errorBody).toContain("[truncated]");
      expect(longMessage.errorMessage).toContain("[truncated]");
      expect(clipped.retryAfterMs).toBe(expected);
      for (const failure of [
        projectProviderError(error),
        clipped,
        structuredClone(clipped),
        longMessage,
        structuredClone(longMessage),
        {
          errorMessage: "429 Too many requests",
          retryAfterMs: 2000,
          errorBody: JSON.stringify(body),
        },
      ]) {
        const assistant = makeAssistantMessageFixture(failure);
        expect(buildAssistantFailoverSignal(assistant).retryAfterMs).toBe(expected);
        expect(isRetryableAssistantError(assistant)).toBe(true);
        expect(assistant.errorBody).toContain("75s");
      }
    },
  );

  it.each([
    ["", 2000],
    [" Retry in 12 seconds.", 12000],
  ] as const)(
    "keeps the independent retry wait outside a rejected value %j",
    (suffix, expected) => {
      const message = 'Invalid value for mode: "retry in 75 seconds"' + suffix;
      const error = new APIError(429, { message }, undefined, new Headers({ "retry-after": "2" }));
      const assistant = makeAssistantMessageFixture(projectProviderError(error));
      expect(buildAssistantFailoverSignal(assistant)).toMatchObject({
        status: 429,
        retryAfterMs: expected,
      });
      expect(assistant.errorMessage).toContain(message);
    },
  );

  it("keeps transient markers inside rejected values separate from service errors", async () => {
    await fc.assert(
      fc.property(
        fc.constantFrom(
          "Invalid request: ",
          "Unsupported value ",
          "Invalid choice ",
          "Parameter incorrect: ",
        ),
        fc.constantFrom("HTTP 503", "RESOURCE_EXHAUSTED", "HTTP 429", "timed out"),
        fc.string({ maxLength: 40 }),
        fc.boolean(),
        (prefix, status, note, array) => {
          const item = { status, message: 'nested ["input"] } ' + note };
          const echoed = JSON.stringify(array ? [item] : item);
          const base = prefix + echoed + ". Supported values are: low.";
          const classify = (message: string) => {
            const error = new APIError(
              400,
              { type: "invalid_request_error", param: "reasoning.effort", message },
              undefined,
              new Headers(),
            );
            return classifyAssistantFailoverReason(
              makeAssistantMessageFixture(projectProviderError(error)),
            );
          };
          expect(classify(base)).toBe("format");
          expect(classify(base + " HTTP 429 Too Many Requests.")).toBe("rate_limit");
          expect(classify(base + " HTTP 503 Service Unavailable.")).toBe("overloaded");
        },
      ),
      { numRuns: 64, seed: 26122026 },
    );
  });

  it.each([429, 503])("retains HTTP %i outside an echoed input", (status) => {
    const message = 'Invalid request: {"status":"HTTP 503"}. Supported values are: low.';
    const error = new APIError(status, { message }, undefined, new Headers({ "retry-after": "2" }));
    const assistant = makeAssistantMessageFixture(projectProviderError(error));
    const signal = buildAssistantFailoverSignal(assistant);
    expect(signal).toMatchObject({ status, retryAfterMs: 2_000 });
    expect(shouldRetryFailoverSignal({ signal, classification: null })).toBe(true);
  });

  it("ignores retry instructions anywhere inside a rejected input", async () => {
    await fc.assert(
      fc.property(fc.jsonValue({ maxDepth: 3 }), fc.boolean(), (value, array) => {
        const trace = "Reasoning is required. Supported values are: medium.";
        const quoted = JSON.stringify(
          array ? [value, trace] : { type: "message", status: "complete", message: trace, value },
        );
        const pick = (prefix: string, suffix: string) =>
          pickFallbackThinkingLevel({
            rejection: {
              param: "reasoning.effort",
              message: prefix + quoted + suffix,
            },
            attempted: new Set(["high"]),
          });
        for (const prefix of ["Unsupported value ", "Invalid request: ", "[provider] ", ""]) {
          expect(pick(prefix, ".")).toBeUndefined();
          expect(pick(prefix, ". Supported values are: low.")).toBe("low");
        }
      }),
      { numRuns: 100, seed: 25122026 },
    );
  });

  it("uses a plain list after a quoted value only while the offer is visible", () => {
    const message = 'Unsupported value {"effort":"high"}. Supported values are: [low, medium].';
    const error = { param: "reasoning.effort", message };
    const attempted = new Set<"high">(["high"]);
    expect(pickFallbackThinkingLevel({ rejection: error, attempted })).toBe("low");
    const cause = Object.assign(new Error("400 " + message), { status: 400, body: { error } });
    const projected = projectProviderError(cause);
    expect(projected.errorMessage).not.toContain("Supported values");
    expect(
      pickFallbackThinkingLevel({
        ...captureApiRejection(cause.message, cause, projected),
        attempted,
      }),
    ).toBeUndefined();
  });

  it("keeps quoted data and incomplete values out of retry decisions", () => {
    const offer = "Supported values are: low.";
    for (const message of [
      ...[
        "error",
        "invalid_request_error",
        "overloaded_error",
        "authentication_error",
        "FreeTierError",
        "free_tier_client_restricted",
        "item_conflict",
        "response.failed",
        "rate_limit_exceeded",
        "503",
      ].map((type) => `Invalid request: ${JSON.stringify({ type, message: "high" })}. ${offer}`),
      'Invalid choice {"type":"text","param":"reasoning.summary","message":"high"}. ' + offer,
      ...[400, 422, 429, 503, "503", "HTTP 503", "failed", "RESOURCE_EXHAUSTED"].flatMap((status) =>
        ["status", "statusCode"].map(
          (field) =>
            `Invalid choice ${JSON.stringify({ [field]: status, message: "high" })}. ${offer}`,
        ),
      ),
      'Invalid choice {"status":"draft","statusCode":429,"message":"high"}. ' + offer,
      'Invalid choice {"status":"draft","code":"invalid_value","message":"high"}. ' + offer,
      'Invalid choice {"status":"draft","response":{"status":503},"message":"high"}. ' + offer,
      'Invalid choice {"attempts":[{"status":503}]}. ' + offer,
      'Invalid choice {"text":"Reasoning is required."}.',
      'Unsupported value {"trace":"' + offer + '"}.',
      'Invalid value {"field":1} then {"trace":"' + offer,
      'Invalid value {"field":oops}. ' + offer,
      'Invalid choice ["' + offer,
      'Invalid choice {"status":503,"message":"Overloaded"}. ' + offer,
      'Error: {"error":{"param":"reasoning.summary","message":"' + offer + '"}}',
    ]) {
      expect(
        pickFallbackThinkingLevel({
          rejection: { param: "reasoning.effort", message },
          attempted: new Set(["high"]),
        }),
      ).toBeUndefined();
    }
  });

  it.each(["", "Error Code "])("matches a status inside a Responses code prefix (%s)", (prefix) => {
    const code = "invalid_value";
    const offer = "Unsupported value. Supported values are: low.";
    for (const [param, message, expected] of [
      ["reasoning.summary", "Reasoning is required.", undefined],
      ["service_tier", "Reasoning is required.", undefined],
      ["reasoning.effort", offer, "low"],
    ] as const) {
      for (const status of ["", "400 ", "422: OpenAI API error (400): ", "429 ", "503 "]) {
        const error = { code, param, type: "invalid_request_error", message: status + message };
        const failure = projectProviderError({
          code,
          message: prefix + code + ": " + error.message,
          ...(prefix ? { error } : { response: { error } }),
        });
        const captured = captureApiRejection(failure.errorMessage, failure);
        expect(captured.rejection?.param).toBe(param);
        expect(pickFallbackThinkingLevel({ ...captured, attempted: new Set(["high"]) })).toBe(
          status === "429 " || status === "503 " ? undefined : expected,
        );
      }
    }
  });

  it("does not turn an explanation of the selected field into a separate effort offer", () => {
    const param = "reasoning.effort";
    for (const message of [
      "Reasoning is required.",
      "Unsupported value. Supported values are: low.",
    ]) {
      const rejection = {
        param,
        message: "400 Bad Request: " + JSON.stringify({ error: { param, message } }),
      };
      expect(pickFallbackThinkingLevel({ rejection, attempted: new Set(["off"]) })).toBeUndefined();
    }
  });

  it("does not switch effort when the recorded failure requires conversation recovery", () => {
    const message = "400 Reasoning is required.";
    const errorCode = "item_conflict";
    expect(
      pickFallbackThinkingLevel({ message, errorCode, attempted: new Set(["off"]) }),
    ).toBeUndefined();
    expect(
      formatUserFacingAssistantErrorText(
        makeAssistantMessageFixture({ errorMessage: message, errorCode }),
      ),
    ).toContain("/compact");
  });

  it("uses only the final nested effort offer, including a plain list of levels", () => {
    const first = { status: 503, details: { message: "Reasoning is required." } };
    const error = {
      param: "reasoning.effort",
      message: "Unsupported value. Supported values are: [low, medium].",
    };
    for (const status of [422, 429, 503]) {
      const last = { status, details: { error } };
      const message = "422 Unprocessable Content! " + JSON.stringify({ attempts: [first, last] });
      expect(
        pickFallbackThinkingLevel({
          rejection: { param: "reasoning", message },
          attempted: new Set(["high"]),
        }),
      ).toBe(status === 422 ? "low" : undefined);
    }
  });

  it("keeps a projected server error out of effort advice when its body is truncated", () => {
    const result = formatAssistantErrorText({
      ...makeAssistantError("400 Reasoning is required."),
      errorBody: '{"message":"Reasoning is required.", ... [truncated]',
      errorCode: "server_error",
    });
    expect(result).not.toContain("/think minimal");
  });

  it.each([
    [400, "reasoning.summary", 0, "summary"],
    [422, "reasoning.summary", 5_000, "summary"],
    [429, "reasoning.summary", 0, "neither"],
    [503, "reasoning.summary", 5_000, "neither"],
    [503, "reasoning.effort", 0, "neither"],
    [400, "reasoning.effort", 5_000, "effort"],
  ] as const)(
    "uses the final proxy failure for visible effort advice (%i, %s, %i trace characters)",
    (status, param, length, expected) => {
      const error = {
        trace: "x".repeat(length),
        attempts: [{ status, details: { error: { message: "Reasoning is required.", param } } }],
      };
      const failure = projectProviderError(new APIError(400, error, undefined, new Headers()));
      const text = formatUserFacingAssistantErrorText(makeAssistantMessageFixture(failure));
      expect(text.trim()).not.toBe("");
      expect(text.includes("/think minimal")).toBe(expected === "effort");
      expect(text.includes("reasoning summary")).toBe(expected === "summary");
      if (expected === "summary") {
        expect(text).toBe(
          "The AI service rejected the reasoning summary setting. Use /model list to find another model, then try again.",
        );
      }
    },
  );

  it.each([
    ["invalid_value", true],
    ["invalid_api_key", false],
    ["server_error", false],
  ] as const)(
    "uses the selected summary field without quoting proxy details (%s)",
    (code, expected) => {
      const error = {
        message: "Proxy rejected the request.",
        attempts: [
          {
            status: 400,
            details: { param: "reasoning.effort", message: "Reasoning is required." },
          },
          {
            status: 422,
            details: {
              error: { param: "reasoning.summary", code, message: "Internal trace marker" },
            },
          },
        ],
      };
      const failure = projectProviderError(new APIError(400, error, undefined, new Headers()));
      const text = formatUserFacingAssistantErrorText(makeAssistantMessageFixture(failure));
      expect(text.includes("reasoning summary setting")).toBe(expected);
      expect(text).not.toContain("/think minimal");
      expect(text).not.toContain("Internal trace marker");
    },
  );

  it("returns a reasoning-required message for mandatory reasoning endpoint errors", () => {
    const msg = makeAssistantError(
      "400 Reasoning is mandatory for this endpoint and cannot be disabled.",
    );
    const result = formatAssistantErrorText(msg);
    expect(result).toContain("Reasoning is required");
    expect(result).toContain("/think minimal");
    expect(result).not.toContain("Context overflow");
  });
  it.each([
    [
      '429 status code (exceeded limit)\n{"code":1305,"message":"The service may be temporarily overloaded, please try again later."}',
      "⚠️ The AI service needs a short break. Please try again in a few minutes.",
    ],
    [
      "An error occurred while processing your request. You can retry your request, or contact us through our help center at help.openai.com if the error persists. Please include the request ID synthetic-provider-request-001 in your message.",
      "The AI service returned an internal error. Please try again in a moment.",
    ],
    [
      "Error: 521 <!DOCTYPE html><html><body>rate limit</body></html>",
      "Couldn't reach the AI service. Try again in a moment. If it continues, open Settings → Logs in the OpenClaw app or run `openclaw logs --follow`.",
    ],
    [
      "OAuth token refresh failed for openai: invalid_grant. Please try again or re-authenticate.",
      authInvalidTokenCopy,
    ],
    [
      "Your access token could not be refreshed because you have since logged out or signed in to another account. Please sign in again.",
      authInvalidTokenCopy,
    ],
    [
      'OAuth refresh call "refreshProviderOAuthCredentialWithPlugin(openai)" exceeded hard timeout (120000ms)',
      "Signing in took too long. Try again in a moment. If it keeps happening, sign in again under Models in the OpenClaw app.",
    ],
    [
      'Unexpected event order, got message_start before receiving "message_stop"',
      "LLM request failed: provider returned an invalid streaming response. Please try again.",
    ],
    ["HTTP 402 Payment Required", BILLING_ERROR_USER_MESSAGE],
    ["Provider finish_reason: error", "Provider finish_reason: error"],
  ])("formats provider error: %s", (errorText, expected) => {
    expectCopy(errorText, expected);
  });
  it("returns a recovery hint when tool call input is missing", () => {
    const msg = makeAssistantError("tool_use.input: Field required");
    const result = formatAssistantErrorText(msg);
    expect(result).toContain("Session history looks corrupted");
    expect(result).toContain("/new");
  });
  it("prioritizes thinking-signature replay recovery over invalid-request formatting", () => {
    const msg = makeAssistantError(
      '{"type":"error","error":{"type":"invalid_request_error","message":"messages.1.content.1: Invalid `signature` in `thinking` block"}}',
    );
    const replayCopy =
      "Session history or replay state is invalid. Use /new to start a fresh session and try again.";
    expectBothCopies(msg, replayCopy);
  });
  it.each([
    "400 Incorrect role information",
    "roles must alternate",
    '{"error":{"message":"400 Incorrect role information"}}',
    '{"error":{"message":"roles must alternate"}}',
  ])("preserves ordering recovery for %s", (raw) => {
    expectBothCopies(
      makeAssistantError(raw),
      "Message ordering conflict - please try again. If this persists, use /new to start a fresh session.",
    );
  });
  it.each([
    ["400 System role not supported", "System role not supported"],
    [
      "400 Only user and assistant roles are supported!",
      String.raw`Only user and assistant roles are supported\!`,
    ],
    ["400 Invalid value for messages[0].role", String.raw`Invalid value for messages\[0\]\.role`],
    [
      '400 {"error":{"message":"System role not supported","type":"BadRequestError","code":400}}',
      "System role not supported",
    ],
    [
      '400\n{"error":{"message":"Unsupported role in provider information"}}',
      "Unsupported role in provider information",
    ],
  ])("preserves non-ordering role rejection details for %s", (raw, detail) => {
    expectBothCopies(makeAssistantError(raw), `LLM request rejected: ${detail}`);
  });
  it("points unclassified failures to diagnostics with the provider's reason", () => {
    expect(
      formatUserFacingAssistantErrorText(makeAssistantError("opaque-private-provider-detail"), {
        provider: "openai",
        model: "test-model",
      }),
    ).toBe(
      "⚠️ OpenClaw couldn't finish this reply. For details, open Settings → Logs in the OpenClaw app or run `openclaw logs --follow` in your terminal.\n\nError details: opaque-private-provider-detail",
    );
  });

  it("keeps the generic last resort when no classified facts are available", () => {
    const raw = "opaque-private-provider-detail";
    const msg = makeAssistantMessageFixture({
      errorMessage: raw,
      provider: undefined,
      model: undefined,
      errorType: undefined,
      errorCode: undefined,
      errorBody: undefined,
      content: [{ type: "text", text: raw }],
    });

    expect(formatUserFacingAssistantErrorText(msg)).toBe(
      `${GENERIC_ASSISTANT_ERROR_TEXT}\n\nError details: ${raw}`,
    );
  });

  it("redacts credentials from the provider's reason in classified failure copy", () => {
    const raw = "HTTP 500: Authorization: Bearer sk-secret https://secret.example/path opaque-body";
    const userFacing = formatUserFacingAssistantErrorText(makeAssistantError(raw), {
      provider: "openai",
      providerOwner: {
        id: "openai",
        classifyFailoverReason: () => "server_error",
      },
      model: "gpt-5.6-luna",
    });

    expect(userFacing).toContain("\n\nError details: ");
    expect(userFacing).not.toContain("sk-secret");
  });

  it("classifies service_unavailable text as provider overload", () => {
    expect(
      formatUserFacingAssistantErrorText(makeAssistantError("HTTP 503: service_unavailable"), {
        provider: "openai",
        model: "gpt-5.6-luna",
      }),
    ).toContain("overloaded");
  });

  it("points classified authentication failures at provider re-authentication", () => {
    const raw = "HTTP 401: opaque-auth-canary";
    const userFacing = formatUserFacingAssistantErrorText(makeAssistantError(raw), {
      provider: "openai",
      providerOwner: {
        id: "openai",
        classifyFailoverReason: () => "auth",
      },
      model: "gpt-5.6-luna",
    });

    expect(userFacing).toBe(
      "⚠️ Couldn't sign in to the AI service. Sign in again under Models in the OpenClaw app or run `openclaw configure`.\n\nError details: opaque-auth-canary",
    );
  });
  it("classifies provider upstream_error payloads as server errors for fallback", () => {
    const msg = makeAssistantMessageFixture({
      errorMessage: "Upstream request failed",
      errorType: "upstream_error",
    });

    withPreparedFailoverProviders(["openai"], () => {
      expect(classifyAssistantFailoverReason(msg, { provider: "openai" })).toBe("server_error");
      expect(
        classifyAssistantFailoverReason(
          makeAssistantError(
            '{"error":{"message":"Upstream request failed","type":"upstream_error","param":"","code":null}}',
          ),
        ),
      ).toBe("server_error");
    });
  });
  it.each([
    ["provider message", makeAssistantError(tokenLimitBody)],
    [
      "structured body",
      makeAssistantMessageFixture({
        errorMessage: "400 Param Incorrect",
        errorCode: "400",
        errorBody: tokenLimitBody,
        content: [],
      }),
    ],
  ])("surfaces token limits from %s", (_carrier, msg) => {
    const userFacing = formatUserFacingAssistantErrorText(msg);
    expect(userFacing).toBe(replyLimitCopy);
  });

  it("surfaces token limits from provider-wrapped HTTP errors", () => {
    expectBothCopies(
      makeAssistantError(
        "Error: OpenAI API error (400): max_tokens (384000) exceeds model's maximum output tokens (65536)",
      ),
      replyLimitCopy,
    );
  });
  it("keeps structured 429 billing failures ahead of rate-limit copy", () => {
    const msg = makeAssistantError(
      'HTTP 429: {"error":"insufficient_balance","message":"Insufficient account balance"}',
    );
    expect(
      formatAssistantErrorText(msg, { provider: "openai-compatible", model: "custom-model" }),
    ).toBe(formatBillingErrorMessage("openai-compatible", "custom-model"));
  });

  it("surfaces provider-specific rate limit message from JSON payload (#54433)", () => {
    const msg = makeAssistantError(
      '429 {"type":"error","error":{"type":"rate_limit_error","message":"Rate limit reached. Try again in 30 seconds."}}',
    );
    const result = formatAssistantErrorText(msg);
    expect(result).toContain("30 seconds");
    expect(formatUserFacingAssistantErrorText(msg)).toContain("30 seconds");
  });

  it("uses structured transport codes with a generic provider message", () => {
    expectBothCopies(
      { ...makeAssistantError("Connection error."), errorCode: "ENOTFOUND" },
      "Couldn't connect to the AI service. Check your connection, then try again. For details, open Settings → Logs in the OpenClaw app or run `openclaw logs --follow`.",
    );
  });

  it("returns a friendly disk-space message", () => {
    expectCopy(
      "ENOSPC: no space left on device, write",
      "OpenClaw could not write local session data because the disk is full. Free some disk space and try again.",
    );
  });

  it("returns a missing-scope message for raw OpenAI ChatGPT scope payloads without an HTTP prefix", () => {
    const msg = makeAssistantError(
      '{"type":"error","error":{"type":"permission_error","message":"Missing scopes: api.responses.write model.request"},"code":401}',
    );
    expect(formatAssistantErrorText(msg, { provider: "openai" })).toBe(
      "This login doesn't have the access OpenClaw needs. Sign in again under Models in the OpenClaw app.",
    );
  });

  it("sanitizes raw HTTP 401 / Invalid token errors into a re-auth hint (#56197)", () => {
    const reportedPayload = makeAssistantError('HTTP 401: "Invalid token"');
    const friendly = formatAssistantErrorText(reportedPayload);
    expect(friendly).toBe(authInvalidTokenCopy);
  });

  it("sends a privacy-settings refusal to the settings page instead of another model", () => {
    const msg = makeAssistantError(
      "404 No endpoints found matching your data policy (Free model training). Configure: https://openrouter.ai/settings/privacy?account=private",
    );
    expectBothCopies(
      msg,
      "Your privacy settings with this provider block this model. Change them at https://openrouter.ai/settings/privacy and try again, or choose another model.",
    );
  });

  it("keeps the free daily limit in the detail line that the chat card shows", () => {
    const msg = makeAssistantError(
      "429 Rate limit exceeded: free-models-per-day. Add 10 credits to unlock 1000 free model requests per day: https://openrouter.ai/settings/credits?account=private",
    );
    expect(formatUserFacingAssistantErrorText(msg).split("\n\nError details: ")[1]).toBe(
      "You have used today's free requests. Try again after the daily limit resets, add credits at https://openrouter.ai/settings/credits, or connect another provider.",
    );
  });

  it("uses structured error body detail for model-not-found copy", () => {
    const msg = makeAssistantMessageFixture({
      errorMessage: "400 Param Incorrect",
      errorCode: "400",
      errorBody:
        '{"code":"400","message":"Param Incorrect","param":"Not supported model some-model-id"}',
      content: [],
    });

    expectBothCopies(msg, "This model was not found. Choose another model in the OpenClaw app.");
  });
});

it("truncates fallback raw error text on UTF-16 code-point boundary without dangling surrogates", () => {
  const prefix = "x".repeat(599);
  expect(formatRawAssistantErrorForUi(`${prefix}🎉`)).toBe(`${prefix}…`);
});

it("recognizes provider-prefixed JSON payloads for observation fingerprints", () => {
  const raw =
    'Ollama API error: {"type":"error","error":{"type":"server_error","message":"Boom"},"request_id":"req_123"}';

  expect(isRawApiErrorPayload(raw)).toBe(true);
  expect(getApiErrorPayloadFingerprint(raw)).toBe(
    '{"error":{"message":"Boom","type":"server_error"},"request_id":"req_123","type":"error"}',
  );
});

it("returns neutral copy for token authMode — no 'API key' text", () => {
  const result = formatBillingErrorMessage("Anthropic", "claude-sonnet-4-5", "token");
  expect(result).not.toMatch(/api key/i);
  expect(result).not.toMatch(/top up/i);
  expect(result).toContain("check your account");
});

it("rewrites transport-classified malformed streaming fragments in error context", () => {
  const result = renderUserFacingText(MALFORMED_STREAMING_FRAGMENT_ERROR_MESSAGE, {
    errorContext: true,
  });
  expect(result).toBe("LLM streaming response contained a malformed fragment. Please try again.");
});
