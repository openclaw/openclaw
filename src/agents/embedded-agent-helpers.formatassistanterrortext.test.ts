import { projectProviderError } from "@openclaw/ai/internal/shared";
import * as fc from "fast-check";
import { APIError } from "openai/core/error";
import type { AssistantMessage } from "openclaw/plugin-sdk/llm";
import { describe, expect, it } from "vitest";
import { loadBundledProviderPlugin } from "../../test/helpers/media-generation/bundled-provider-builders.js";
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
import { resolveFailoverReasonFromError } from "./failover-error.js";
import { renderRecordedAssistantFailureCopy } from "./failover/assistant-request-failure-copy.js";
import { classifyFailoverSignal } from "./failover/classify.js";
import {
  classifyRateLimitWindow,
  hasLongWindowRateLimitEvidence,
  hasOrganizationTpmRateLimitEvidence,
  hasSharedRateLimitEvidence,
  resolveRetryAfterMs,
  shouldRetryFailoverSignal,
} from "./failover/retry-evidence.js";
import {
  formatBillingErrorMessage,
  getApiErrorPayloadFingerprint,
  isRawApiErrorPayload,
} from "./failover/user-copy.js";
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

  it.each([true, false])(
    "keeps selected effort vetoes across nested attempts (serialized %s)",
    (serialized) => {
      const veto = { code: "invalid_api_key" };
      const rejection = {
        param: "reasoning.effort",
        message: "Invalid value for 'reasoning.effort': \"high\". Supported values are: low.",
      };
      const attempts = [veto, { status: 422, details: rejection }];
      const plain = { error: { attempts } };
      for (const [labels, details, expected] of [
        [veto, plain, undefined],
        [{ type: "insufficient_balance" }, plain, undefined],
        [{ type: "rate_limit_error" }, plain, undefined],
        [{}, { ...veto, error: { attempts } }, undefined],
        [{}, { error: { ...veto, attempts } }, undefined],
        [{}, plain, "low"],
      ] as const) {
        const last = { ...labels, details: serialized ? JSON.stringify(details) : details };
        const body = { message: "Invalid request", attempts: [veto, last] };
        const sdk = new APIError(422, body, undefined, new Headers());
        const projected = projectProviderError(sdk);
        const raw = JSON.stringify({ error: body });
        for (const failure of [
          captureApiRejection("422 " + raw, { status: 422, errorBody: raw }),
          captureApiRejection(projected.errorMessage, sdk, projected),
        ]) {
          const level = pickFallbackThinkingLevel({ ...failure, attempted: new Set(["high"]) });
          expect(level).toBe(expected);
        }
      }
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

  it.each([
    [
      'Upstream reported "invalid value" before returning HTTP 503 Service Unavailable for "chat".',
      "overloaded",
    ],
    [
      'Upstream reported "invalid value" before returning too many concurrent requests for "chat".',
      "rate_limit",
    ],
    [
      '400 Invalid value for "mode". Upstream returned too many concurrent requests for "chat".',
      "rate_limit",
    ],
    [
      '400 Invalid value for mode. {"error":{"message":"Too many concurrent requests"}}',
      "rate_limit",
    ],
    ['400 Invalid value for reasoning.effort. "Too many concurrent requests"', "rate_limit"],
  ])("preserves an independent service error in %s", (errorMessage, reason) => {
    const signal = buildAssistantFailoverSignal(
      makeAssistantMessageFixture({ errorMessage, stopReason: "error" }),
    );
    const classification = classifyFailoverSignal(signal, { providerPlugin: null });
    expect(classification).toMatchObject({ reason });
    expect(shouldRetryFailoverSignal({ signal, classification })).toBe(true);
  });

  it("recognizes a separate rejection after a quoted label", () => {
    const signal = buildAssistantFailoverSignal(
      makeAssistantMessageFixture({
        errorMessage:
          'Server said "invalid value" earlier. Invalid value for "mode": "too many concurrent requests".',
        stopReason: "error",
      }),
    );
    const classification = classifyFailoverSignal(signal, { providerPlugin: null });
    expect(classification).toMatchObject({ reason: "format" });
    expect(shouldRetryFailoverSignal({ signal, classification })).toBe(false);
  });

  it.each(["too many requests", 'quoted "HTTP 503" and [data]'])(
    "ignores a quoted rejection of %s without hiding the following diagnostic",
    (input) => {
      const message = "Invalid value for 'reasoning.effort': " + JSON.stringify(input);
      const make = (errorMessage: string) =>
        makeAssistantMessageFixture({ stopReason: "error", errorMessage });
      const assistant = make(message + ". Supported values are: low.");
      expect(isRateLimitAssistantError(assistant)).toBe(false);
      expect(
        shouldRetryFailoverSignal({
          signal: buildAssistantFailoverSignal(assistant),
          classification: null,
        }),
      ).toBe(false);
      expect(isRateLimitAssistantError(make(message + ". HTTP 429 Too many requests."))).toBe(true);
    },
  );

  it.each(["400 Invalid request", "Parameter incorrect"])(
    "uses the supported-values boundary for quoted inputs after %s",
    (prefix) => {
      const value = JSON.stringify('reported "too many requests"');
      const message = prefix + ": " + value + ". Supported values are: low.";
      for (const errorMessage of [message, JSON.stringify({ error: { message } })]) {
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
    JSON.stringify({
      type: "invalid_request_error",
      message: "Input should be an integer",
      received: "too many requests",
    }),
    ...[false, true].map((array) => {
      const attempt = { status: 422, details: { message: 'Invalid value: "too many requests"' } };
      const proxy = { attempts: [attempt] };
      return "Invalid value: " + JSON.stringify(array ? [proxy] : proxy);
    }),
  ])("removes the received value from a nested rejection in %s", (message) => {
    const make = (errorMessage: string) =>
      makeAssistantMessageFixture({ stopReason: "error", errorMessage });
    const assistant = make(message);
    expect(isRateLimitAssistantError(assistant)).toBe(false);
    expect(
      shouldRetryFailoverSignal({
        signal: buildAssistantFailoverSignal(assistant),
        classification: null,
      }),
    ).toBe(false);
    expect(isRateLimitAssistantError(make(message + " HTTP 429 Too many requests."))).toBe(true);
  });

  it.each([
    'Invalid value: {"response":{"statusCode":429},"code":"rate_limit_exceeded","message":"Too many requests"}',
    'Invalid value: [{"response":{"status":429},"code":429,"message":"Too many requests"}]',
    'Invalid value: [{"status":429,"param":"model","message":"Too many requests"}]',
    'Invalid value: {"code":"rate_limit_exceeded","statusCode":429}',
    'Invalid value: [{"statusCode":429,"type":"rate_limit_error","message":"Too many requests"}]',
    'Invalid value: {"response":{"status":429},"type":"rate_limit_error","message":"Too many requests"}',
    'Invalid value: [{"response":{"statusCode":429},"type":"rate_limit_error","message":"Too many requests"}]',
    'Invalid request: {"status":503,"message":"too many requests"}',
    'Invalid value: {"error":{"message":"too many requests"}}. Supported values are: low.',
    'Invalid choice {"attempts":[{"status":429,"details":"too many requests"}]}. Supported values are: low.',
    'Invalid value: [{"attempts":[{"status":429,"message":"too many requests"}]}]',
    'Invalid value: [{"error":{"message":"too many requests"}}]',
    'Invalid value: [{"status":429,"type":"rate_limit_error","message":"Too many requests"}]',
    'Invalid value: {"status":429,"type":"rate_limit_error","message":"Too many requests"}',
    '400 Invalid request: "too many requests".',
    '400 Invalid value for mode\n\n{"error":{"message":"Too many concurrent requests"}}',
    'Invalid value: "too many requests',
    'Invalid choice {"broken":"too many requests"',
    '{"error":"Upstream response","received":"too many requests"}',
    '{"error":"validation failed","received":"bad","message":"too many requests"}',
  ])("preserves ambiguous or incomplete failure evidence %s", (errorMessage) => {
    const assistant = makeAssistantMessageFixture({ stopReason: "error", errorMessage });
    expect(isRateLimitAssistantError(assistant)).toBe(true);
  });

  it.each([
    '{"error":"too many concurrent requests"}',
    '{"error":{"message":"timed out"}}',
    '[{"type":"rate_limit_error","message":"too many requests"}]',
    '{"attempts":[{"status":429,"details":"too many requests"}]}',
  ])("separates a named JSON value from a real service failure: %s", (input) => {
    const prefix = "Invalid value for mode: " + input;
    const separated = "400 Invalid value for mode:\n\n" + input;
    expect(
      isRateLimitAssistantError(
        makeAssistantMessageFixture({ stopReason: "error", errorMessage: separated }),
      ),
    ).toBe(false);
    for (const [suffix, reason] of [
      ["", "format"],
      [". HTTP 429 Too many concurrent requests.", "rate_limit"],
      [". HTTP 503 Service Unavailable.", "overloaded"],
    ] as const) {
      const message = prefix + suffix;
      const error = new APIError(400, { message }, undefined, new Headers());
      const assistant = makeAssistantMessageFixture(projectProviderError(error));
      for (const signal of [{ status: 400, message }, buildAssistantFailoverSignal(assistant)]) {
        const classification = classifyFailoverSignal(signal, { providerPlugin: null });
        expect(classification).toMatchObject({ reason });
        expect(shouldRetryFailoverSignal({ signal, classification })).toBe(reason !== "format");
        expect(signal.message).toContain("Invalid value for mode");
      }
    }
  });

  it.each([
    '{"status":429,"message":"Too many requests"}',
    '[{"statusCode":429,"message":"Too many requests"}]',
    '{"response":{"status":429},"message":"Too many requests"}',
    '[{"response":{"statusCode":429},"message":"Too many requests"}]',
  ])("distinguishes an unnamed provider status from rejected JSON: %s", (input) => {
    const message = "Invalid value: " + input;
    for (const [text, reason] of [
      [message, "rate_limit"],
      [message + ". Supported values are: low.", "format"],
      ["Invalid value for mode: " + input, "format"],
    ] as const) {
      const error = new APIError(400, { message: text }, undefined, new Headers());
      const assistant = makeAssistantMessageFixture(projectProviderError(error));
      const signal = buildAssistantFailoverSignal(assistant);
      const classification = classifyFailoverSignal(signal, { providerPlugin: null });
      expect(classification).toMatchObject({ reason });
      expect(shouldRetryFailoverSignal({ signal, classification })).toBe(reason === "rate_limit");
    }
  });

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
          for (const value of [array ? [item] : item, status + note]) {
            const base = prefix + JSON.stringify(value) + ". Supported values are: low.";
            const check = (suffix: string, reason: string) => {
              const message = base + suffix;
              const detail = { type: "invalid_request_error", param: "reasoning.effort", message };
              const raw = makeAssistantMessageFixture({
                errorMessage: "400: " + message,
                errorType: detail.type,
              });
              expect(classifyAssistantFailoverReason(raw)).toBe(reason);

              const error = new APIError(400, detail, undefined, new Headers());
              const projected = makeAssistantMessageFixture(projectProviderError(error));
              const redacted =
                typeof value === "string" &&
                projected.errorMessage === "400: [Malformed diagnostic JSON redacted]";
              expect(classifyAssistantFailoverReason(projected)).toBe(redacted ? "format" : reason);
            };
            check("", "format");
            check(" HTTP 429 Too Many Requests.", "rate_limit");
            check(" HTTP 503 Service Unavailable.", "overloaded");
          }
        },
      ),
      { numRuns: 64, seed: 26122026 },
    );
  });

  it("excludes rejected input from the registered Cloudflare quota hook", async () => {
    const { api, providers } = createCapturedPluginRegistration({ registrationMode: "discovery" });
    (await loadBundledProviderPlugin("cloudflare-ai-gateway")).register(api);
    const providerPlugin = requireRegisteredProvider(providers, "cloudflare-ai-gateway");
    const quota = "workers_ai quota limit exceeded";
    const message = "Invalid value for 'mode': " + JSON.stringify(quota);
    const fields = { provider: "workers_ai", param: "limit", message: 'Invalid value: "medium"' };
    const classify = (raw: string) =>
      classifyFailoverSignal({ status: 400, message: raw }, { providerPlugin });
    expect(classify(JSON.stringify(fields, null, 2))).toMatchObject({ reason: "format" });
    expect(classify(JSON.stringify(fields))).toMatchObject({ reason: "rate_limit" });
    const nested =
      '{"attempts":[{"error":"validation failed","provider":"workers_ai","received":[\n"HTTP 429"\n],"param":"limit"}]}';
    expect(classify(nested)).toMatchObject({ reason: "format" });
    expect(classify('workers_ai Invalid choice [\n"medium"\n] limit')).toMatchObject({
      reason: "format",
    });
    for (const status of [400, 422]) {
      for (const signal of [
        { status, message },
        { status, message: "Invalid input", details: [message] },
      ]) {
        const classification = classifyFailoverSignal(signal, { providerPlugin });
        expect(classification).toEqual({ kind: "reason", reason: "format" });
        expect(shouldRetryFailoverSignal({ signal, classification })).toBe(false);
      }
      expect(
        classifyFailoverSignal({ status, message: "workers_ai quota" }, { providerPlugin }),
      ).toMatchObject({ reason: "rate_limit" });
    }
  });

  const quotaEcho = `Invalid value for 'mode': "too many requests"`;
  it.each([
    ["detail", { detail: quotaEcho }],
    ["body", { body: quotaEcho }],
    ["nested", { error: { body: { detail: quotaEcho } } }],
    ["serialized", { body: JSON.stringify({ detail: quotaEcho }) }],
  ] as const)("filters the same rejected input from %s and its extracted details", (_, shape) => {
    const errorBody = JSON.stringify(shape);
    const assistant = makeAssistantMessageFixture({
      errorMessage: "400 " + errorBody,
      errorBody,
      stopReason: "error",
    });
    const signal = buildAssistantFailoverSignal(assistant);
    const classification = classifyFailoverSignal(signal, { providerPlugin: null });
    expect(classification).toMatchObject({ reason: "format" });
    expect(shouldRetryFailoverSignal({ signal, classification })).toBe(false);
    expect(isRateLimitAssistantError(assistant)).toBe(false);
    expect(assistant.errorMessage).toContain("too many requests");
  });

  it("filters confirmed echoes before the detail limit can remove the closing quote", () => {
    const message = `Invalid value for 'mode': "too many concurrent requests ${"x".repeat(1_000)}"`;
    for (const errorBody of [message, JSON.stringify({ detail: message })]) {
      const signal = buildAssistantFailoverSignal(
        makeAssistantMessageFixture({
          errorMessage: "400 " + errorBody,
          errorBody,
          stopReason: "error",
        }),
      );
      const classification = classifyFailoverSignal(signal, { providerPlugin: null });
      expect(classification).toMatchObject({ reason: "format" });
      expect(shouldRetryFailoverSignal({ signal, classification })).toBe(false);
      expect(signal.message).toContain("too many concurrent requests");
    }
  });

  it("keeps validation evidence when only a long body describes the rejected value", () => {
    const message = `Invalid value for 'mode': "too many concurrent requests ${"x".repeat(1_200)}"`;
    for (const errorBody of [message, JSON.stringify({ detail: message })]) {
      const signal = buildAssistantFailoverSignal(
        makeAssistantMessageFixture({
          errorMessage: "Request rejected",
          errorBody,
          stopReason: "error",
        }),
      );
      const classification = classifyFailoverSignal(signal, { providerPlugin: null });
      expect(classification).toMatchObject({ reason: "format" });
      expect(shouldRetryFailoverSignal({ signal, classification })).toBe(false);
      expect(signal.details?.every((detail) => detail.length <= 1_000)).toBe(true);
    }
  });

  it.each([false, true])(
    "retains fields preceding a clipped SDK message (nested hint %s)",
    (nested) => {
      const message = `Invalid value for 'mode': "too many concurrent requests ${"x".repeat(800)}"`;
      for (const hint of ["invalid value", "too many concurrent requests"]) {
        const error = new APIError(
          400,
          {
            code: "invalid_value",
            hint: nested ? { code: "invalid_value", message: hint } : hint,
            message,
          },
          undefined,
          new Headers(),
        );
        const signal = buildAssistantFailoverSignal(
          makeAssistantMessageFixture(projectProviderError(error)),
        );
        expect(signal.details?.[0]).toContain("... [truncated]");
        const classification = classifyFailoverSignal(signal, { providerPlugin: null });
        const retry = hint === "too many concurrent requests";
        expect(classification).toMatchObject({ reason: retry ? "rate_limit" : "format" });
        expect(shouldRetryFailoverSignal({ signal, classification })).toBe(retry);
      }
    },
  );

  it.each(["detail", "body"])(
    "checks a clipped %s against the full SDK message without hiding a sibling",
    (key) => {
      const message = `Invalid value for 'mode': "too many concurrent requests ${"x".repeat(800)}"`;
      for (const hint of [undefined, "invalid value", "too many concurrent requests"]) {
        const error = new APIError(
          400,
          { message, [key]: message, ...(hint ? { a: hint } : {}) },
          undefined,
          new Headers(),
        );
        const signal = buildAssistantFailoverSignal(
          makeAssistantMessageFixture(projectProviderError(error)),
        );
        expect(signal.details?.[0]).toContain(`"${key}":`);
        expect(signal.details?.[0]).toContain("... [truncated]");
        const classification = classifyFailoverSignal(signal, { providerPlugin: null });
        const retry = hint === "too many concurrent requests";
        expect(classification).toMatchObject({ reason: retry ? "rate_limit" : "format" });
        expect(shouldRetryFailoverSignal({ signal, classification })).toBe(retry);
      }
    },
  );

  it.each(["message", "body", "detail"])(
    "filters a repeated clipped %s inside the SDK error without losing a service hint",
    (key) => {
      const message = `Invalid value for 'mode': "too many concurrent requests ${"x".repeat(800)}"`;
      const quota = "too many concurrent requests";
      for (const hint of [undefined, "invalid value", quota]) {
        const error = APIError.generate(
          400,
          { error: { message, error: { [key]: message, ...(hint ? { a: hint } : {}) } } },
          undefined,
          new Headers(),
        );
        const signal = buildAssistantFailoverSignal(
          makeAssistantMessageFixture(projectProviderError(error)),
        );
        expect(signal.details?.[0]).toContain('"error":{');
        expect(signal.details?.[0]).toContain("... [truncated]");
        const classification = classifyFailoverSignal(signal, { providerPlugin: null });
        expect(classification).toMatchObject({ reason: hint === quota ? "rate_limit" : "format" });
        expect(shouldRetryFailoverSignal({ signal, classification })).toBe(hint === quota);
      }
    },
  );

  it.each([400, 422, 503])(
    "checks a named field against the selected attempt and its details behind HTTP %s",
    (status) => {
      const rejected = 'Invalid request: "ultra". Supported values are: low.';
      const previous = { status: 422, details: { param: "mode", message: rejected } };
      const unavailable = "503 upstream returned an empty response";
      for (const [diagnostic, retry] of [
        [{ param: "mode", message: rejected }, false],
        [{ error: { param: "mode", message: rejected } }, false],
        [{ param: "mode", details: rejected }, false],
        [{ param: "mode", message: unavailable }, true],
        [{ error: { param: "mode", message: unavailable } }, true],
        [{ param: "mode", message: rejected, details: unavailable }, true],
        [{ error: { param: "mode", message: rejected }, details: unavailable }, true],
      ] as const) {
        const last = { status: 503, ...diagnostic };
        const errorBody = JSON.stringify({ attempts: [previous, last] });
        const errorMessage = status + " " + errorBody;
        const errorType = "invalid_request_error";
        const assistant = makeAssistantMessageFixture({
          errorBody,
          errorMessage,
          errorType,
          stopReason: "error",
        });
        for (const signal of [
          { status, message: errorMessage, errorType },
          buildAssistantFailoverSignal(assistant),
        ]) {
          const classification = classifyFailoverSignal(signal, { providerPlugin: null });
          expect(classification).toMatchObject({ reason: retry ? "server_error" : "format" });
          expect(shouldRetryFailoverSignal({ signal, classification })).toBe(retry);
        }
      }
    },
  );

  it.each(["", "422 Unprocessable Entity: "])(
    "reads the rejected field from the selected serialized diagnostic (%s)",
    (prefix) => {
      // Keep both attempts inside the SDK preview so the inner error is complete.
      const message = 'Invalid request: "x". Supported values: y.';
      const rejection = { error: { param: "mode", message } };
      const previous = { status: 422, details: rejection };
      const outage = { status: 503, details: { message: "upstream returned an empty response" } };
      for (const [inner, retry] of [
        [rejection, false],
        [{ attempts: [outage, previous] }, false],
        [{ attempts: [previous, outage] }, true],
        [{ error: { message } }, true],
      ] as const) {
        const diagnostic = prefix + JSON.stringify(inner);
        const last = { status: 503, details: { error: { message: diagnostic } } };
        const body = {
          type: "invalid_request_error",
          message: "Invalid request",
          attempts: [previous, last],
        };
        const error = new APIError(503, body, undefined, new Headers());
        const signal = buildAssistantFailoverSignal(
          makeAssistantMessageFixture(projectProviderError(error)),
        );
        expect(signal.details?.[0]).not.toContain("[truncated]");
        const classification = classifyFailoverSignal(signal, { providerPlugin: null });
        expect(classification).toMatchObject({ reason: retry ? "server_error" : "format" });
        expect(shouldRetryFailoverSignal({ signal, classification })).toBe(retry);
      }
    },
  );

  it.each(["detail", "body"])(
    "checks upstream attempts in %s before treating the headline as a field rejection",
    (key) => {
      const message = 'Invalid request: "ultra". Supported values are: low.';
      const rejected = { status: 422, details: { param: "mode", message } };
      const outage = { status: 503, details: { message: "upstream returned an empty response" } };
      for (const [inner, retry] of [
        [{ attempts: [rejected, outage] }, true],
        [{ attempts: [outage, rejected] }, false],
        [outage.details, false],
      ] as const) {
        for (const value of [inner, JSON.stringify(inner)]) {
          const diagnostic = { message, param: "mode", [key]: value };
          const nested = { attempts: [{ status: 503, details: diagnostic }] };
          const error = new APIError(503, nested, undefined, new Headers());
          for (const signal of [
            { status: 503, message: JSON.stringify(diagnostic) },
            buildAssistantFailoverSignal(makeAssistantMessageFixture(projectProviderError(error))),
          ]) {
            const classification = classifyFailoverSignal(signal, { providerPlugin: null });
            expect(classification).toMatchObject({ reason: retry ? "server_error" : "format" });
            expect(shouldRetryFailoverSignal({ signal, classification })).toBe(retry);
          }
        }
      }
    },
  );

  it("keeps a field across an encoded detail only within the same attempt", () => {
    const detail = 'Invalid request: "HTTP 503". Supported values are: low.';
    for (const [body, retry] of [
      [{ detail }, false],
      [{ attempts: [{ status: 503, details: { detail } }] }, true],
    ] as const) {
      const error = new APIError(
        503,
        { type: "invalid_request_error", param: "mode", body: JSON.stringify(body) },
        undefined,
        new Headers(),
      );
      const signal = buildAssistantFailoverSignal(
        makeAssistantMessageFixture(projectProviderError(error)),
      );
      const classification = classifyFailoverSignal(signal, { providerPlugin: null });
      expect(classification).toMatchObject({ reason: retry ? "server_error" : "format" });
      expect(shouldRetryFailoverSignal({ signal, classification })).toBe(retry);
    }
  });

  it.each(["message", "error", "detail", "body"])(
    "selects the final attempt before matching a wrapper parameter in %s",
    (key) => {
      const outage = { status: 503, details: { message: "upstream returned an empty response" } };
      const rejection = {
        status: 422,
        details: { param: "mode", message: 'Invalid value: "ultra"' },
      };
      for (const [attempts, retry] of [
        [[rejection, outage], true],
        [[outage, rejection], false],
      ] as const) {
        const diagnostic = { param: "model", [key]: JSON.stringify({ attempts }) };
        const error = new APIError(503, diagnostic, undefined, new Headers());
        for (const signal of [
          { status: 503, message: JSON.stringify(diagnostic) },
          buildAssistantFailoverSignal(makeAssistantMessageFixture(projectProviderError(error))),
        ]) {
          const classification = classifyFailoverSignal(signal, { providerPlugin: null });
          expect(classification).toMatchObject({ reason: retry ? "server_error" : "format" });
          expect(shouldRetryFailoverSignal({ signal, classification })).toBe(retry);
        }
      }
    },
  );

  it.each([undefined, "invalid_request_error"])(
    "does not borrow an earlier rejection for a field on a later 503 (%s)",
    (errorType) => {
      const message = "503 upstream returned an empty response";
      const previous = {
        status: 422,
        details: { param: "mode", message: 'Invalid value: "ultra"' },
      };
      for (const last of [
        { status: 503, param: "model", details: message },
        { status: 503, details: { param: "model", message } },
        { status: 503, details: { error: { param: "model", message } } },
      ]) {
        const errorBody = JSON.stringify({ attempts: [previous, last] });
        const errorMessage = "422 " + errorBody;
        const assistant = makeAssistantMessageFixture({
          errorBody,
          errorMessage,
          errorType,
          stopReason: "error",
        });
        for (const signal of [
          { status: 422, message: errorMessage, errorType },
          buildAssistantFailoverSignal(assistant),
        ]) {
          const classification = classifyFailoverSignal(signal, { providerPlugin: null });
          expect(classification).toMatchObject({ reason: "server_error" });
          expect(shouldRetryFailoverSignal({ signal, classification })).toBe(true);
        }
      }
    },
  );

  it("ignores only a matching clipped SDK copy of a confirmed rejected value", () => {
    const message = `Invalid value for 'mode': "too many concurrent requests ${"x".repeat(800)}"`;
    for (const body of [{ message }, { detail: message }]) {
      const error = new APIError(400, body, undefined, new Headers({ "retry-after": "2" }));
      const signal = buildAssistantFailoverSignal(
        makeAssistantMessageFixture(projectProviderError(error)),
      );
      expect(signal.details?.[0]).toContain("... [truncated]");
      const classification = classifyFailoverSignal(signal, { providerPlugin: null });
      expect(classification).toMatchObject({ reason: "format" });
      expect(shouldRetryFailoverSignal({ signal, classification })).toBe(false);
      const independent = { ...signal, details: ["too many concurrent requests... [truncated]"] };
      expect(classifyFailoverSignal(independent, { providerPlugin: null })).toMatchObject({
        reason: "rate_limit",
      });
    }
  });

  it("retains a named invalid parameter outside a generic rejected value", () => {
    const signal = {
      status: 503,
      message: 'Invalid request: "ultra". Supported values are: low. Invalid parameter: mode.',
      errorType: "invalid_request_error",
    };
    const classification = classifyFailoverSignal(signal, { providerPlugin: null });
    expect(classification).toMatchObject({ reason: "format" });
    expect(shouldRetryFailoverSignal({ signal, classification })).toBe(false);
  });

  it.each(["detail", "body"])("keeps a named rejection in the SDK %s terminal", (key) => {
    const message = 'Invalid request: "ultra". Supported values are: low.';
    for (const explanation of ["Invalid parameter: mode.", 'Invalid parameter: "mode".']) {
      const error = new APIError(
        503,
        { type: "invalid_request_error", message, [key]: explanation },
        undefined,
        new Headers(),
      );
      const signal = buildAssistantFailoverSignal(
        makeAssistantMessageFixture(projectProviderError(error)),
      );
      expect(signal.details).toContain(explanation);
      const classification = classifyFailoverSignal(signal, { providerPlugin: null });
      expect(classification).toMatchObject({ reason: "format" });
      expect(shouldRetryFailoverSignal({ signal, classification })).toBe(false);
    }
  });

  it.each([
    ["detail", { status: 503 }, { response: { statusCode: 429 } }],
    ["attempt", { status: 503, response: { statusCode: 429 } }, {}],
    ["wrapped detail", { status: 503 }, { status: 503, response: { status: 429 } }],
    ["attempt status code", { status: 503, statusCode: 429 }, {}],
  ] as const)("keeps the selected 429 on the %s behind a 503", (_, wrapper, status) => {
    const invalid = { param: "mode", message: 'Invalid value: "ultra".' };
    const detail = { ...invalid, ...status };
    for (const details of [detail, JSON.stringify(detail)]) {
      const limited = { ...wrapper, details };
      for (const attempts of [[limited], [{ details: invalid }, limited]]) {
        const body = { attempts };
        const message = "503 " + JSON.stringify(body);
        const error = new APIError(503, body, undefined, new Headers({ "retry-after": "2" }));
        const sdk = buildAssistantFailoverSignal(
          makeAssistantMessageFixture(projectProviderError(error)),
        );
        expect(sdk).toMatchObject({ status: 503, retryAfterMs: 2_000 });
        for (const signal of [{ message, status: 503 }, sdk]) {
          const original = signal.message;
          const classification = classifyFailoverSignal(signal, { providerPlugin: null });
          expect(classification).toMatchObject({ reason: "rate_limit" });
          expect(shouldRetryFailoverSignal({ signal, classification })).toBe(true);
          expect(signal).toMatchObject({ status: 503, message: original });
        }
      }
    }
  });
  it.each(["inline", "detached"])(
    "keeps selected structured waits in the %s quota check",
    (source) => {
      for (const seconds of [12, 75]) {
        const body = JSON.stringify({
          attempts: [
            { status: 422, details: { details: [{ retryDelay: "90s" }] } },
            { status: 429, details: { details: [{ retryDelay: seconds + "s" }] } },
          ],
        });
        const signal =
          source === "inline"
            ? { status: 429, message: "429 " + body }
            : { status: 429, message: "Too many requests", details: [body] };
        const classification = classifyFailoverSignal(signal, { providerPlugin: null });
        expect(classification).toMatchObject({ reason: "rate_limit" });
        expect(shouldRetryFailoverSignal({ signal, classification })).toBe(seconds < 60);
        expect(classifyRateLimitWindow(signal).kind).toBe(seconds < 60 ? "short" : "long");
        expect(resolveRetryAfterMs(signal.message, Date.now(), signal.details?.[0])).toBe(
          seconds * 1000,
        );
      }
    },
  );

  it.each(["outer", "nested"])("keeps %s SDK getters in classification only", (level) => {
    let reads = 0;
    const message = {
      get message() {
        reads++;
        return "Too many concurrent requests";
      },
    };
    class ProviderFailure extends Error {
      status = 400;
      get body() {
        reads++;
        return { error: { message: "Too many concurrent requests" } };
      }
    }
    const error =
      level === "outer"
        ? new ProviderFailure("Request failed upstream")
        : Object.assign(new Error("Request failed upstream"), {
            status: 400,
            body: { error: message },
          });
    expect(resolveFailoverReasonFromError(error)).toBe("rate_limit");
    const classified = reads;
    expect(classified).toBeGreaterThan(0);
    expect(resolveRetryAfterMs(error.message, Date.now(), error)).toBeUndefined();
    expect(reads).toBe(classified);
  });

  it.each([
    "429 Too Many Requests: ",
    "503 Service Unavailable\n",
    "429 RESOURCE_EXHAUSTED: ",
    "429 status code (exceeded limit)\n",
    "503 status code (no body)\r\n",
    "got status: RESOURCE_EXHAUSTED. ",
    "429: got status: RESOURCE_EXHAUSTED. ",
  ])("preserves a structured retry floor after %s", (prefix) => {
    const body = JSON.stringify({
      error: {
        details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "75s" }],
      },
    });
    expect(resolveRetryAfterMs(prefix + body)).toBe(75_000);
    expect(classifyRateLimitWindow(prefix + body)).toEqual({ kind: "long" });
    expect(resolveRetryAfterMs(prefix + "Invalid value for mode: " + body)).toBeUndefined();
  });

  it.each([
    ["Your credit balance is too low", "Too many requests", "rate_limit"],
    ["Too many requests", "Your credit balance is too low", "billing"],
    ["Too many requests", { error: { code: "insufficient_quota" } }, "billing"],
  ] as const)(
    "classifies a selected 429 behind a billing conflict (%s, %j)",
    (message, details, reason) => {
      const body = { message, attempts: [{ status: 429, details }] };
      const error = new APIError(503, body, undefined, new Headers({ "retry-after": "2" }));
      const sdk = buildAssistantFailoverSignal(
        makeAssistantMessageFixture(projectProviderError(error)),
      );
      for (const signal of [{ message: "503 " + JSON.stringify(body), status: 503 }, sdk]) {
        const original = signal.message;
        const observed: string[] = [];
        const classification = classifyFailoverSignal(
          { ...signal, provider: "example" },
          {
            providerPlugin: {
              id: "example",
              classifyFailoverReason(ctx) {
                observed.push(ctx.errorMessage ?? "");
                return undefined;
              },
            },
          },
        );
        expect(classification).toMatchObject({ reason });
        expect(observed.length).toBeGreaterThan(0);
        expect(observed.join(" ")).not.toContain(message);
        expect(signal.message).toBe(original);
      }
    },
  );

  const invalidMode = { param: "mode", message: 'Invalid value: "ultra".' };
  const limitedMode = { 400: "rate_limit", 422: "rate_limit", 503: "rate_limit" } as const;
  it.each([
    ["a prefixed body", { body: "429: " + JSON.stringify({ error: invalidMode }) }, limitedMode],
    [
      "a selected response with its own attempts",
      {
        attempts: [
          {
            status: 503,
            details: {
              response: { statusCode: 429 },
              body: { attempts: [{ status: 422, details: invalidMode }] },
            },
          },
        ],
      },
      limitedMode,
    ],
    [
      "a forbidden attempt enclosing a rate limit",
      {
        status: 503,
        body: JSON.stringify({
          attempts: [{ status: 403, details: { body: { status: 429, ...invalidMode } } }],
        }),
      },
      { 400: "auth", 422: "auth", 503: "server_error" },
    ],
  ] as const)("keeps client status precedence for %s", (_, body, expected) => {
    const raw = JSON.stringify(body);
    for (const status of [400, 422, 503] as const) {
      const error = new APIError(status, body, undefined, new Headers({ "retry-after": "2" }));
      const reason = expected[status];
      for (const signal of [
        { status, message: raw },
        buildAssistantFailoverSignal(makeAssistantMessageFixture(projectProviderError(error))),
      ]) {
        const original = { ...signal };
        const classification = classifyFailoverSignal(signal, { providerPlugin: null });
        expect(classification).toMatchObject({ reason });
        expect(shouldRetryFailoverSignal({ signal, classification })).toBe(reason !== "auth");
        expect(signal).toEqual(original);
      }
    }
  });

  it("does not let a nested rate limit override a 403", () => {
    // A conflicting 403 and 429 on the same attempt leave a transport 503
    // on the existing server-error path. Neither one promotes a rate limit.
    for (const [status, attempt, reason, shouldRetry] of [
      [403, 503, "auth", false],
      [400, 403, "auth", false],
      [503, 403, "server_error", true],
    ] as const) {
      const limited = {
        status: attempt,
        response: { statusCode: 429 },
        details: { param: "mode", message: 'Invalid value: "ultra".' },
      };
      const signal = { status, message: JSON.stringify({ attempts: [limited] }) };
      const classification = classifyFailoverSignal(signal, { providerPlugin: null });
      expect(classification).not.toMatchObject({ reason: "rate_limit" });
      expect(classification).toMatchObject({ reason });
      expect(shouldRetryFailoverSignal({ signal, classification })).toBe(shouldRetry);
    }
  });

  it("does not promote a 429 from a superseded attempt, trace or rejected value", () => {
    const limited = { response: { statusCode: 429 } };
    const invalid = { param: "mode", message: 'Invalid value: "ultra".' };
    for (const details of [
      { ...invalid, trace: limited },
      { ...invalid, type: "invalid_request_error", received: limited },
    ]) {
      const attempts = [{ status: 429 }, { status: 422, details: JSON.stringify(details) }];
      const signal = { message: JSON.stringify({ attempts }), status: 503 };
      const classification = classifyFailoverSignal(signal, { providerPlugin: null });
      expect(classification).toMatchObject({ reason: "format" });
      expect(shouldRetryFailoverSignal({ signal, classification })).toBe(false);
    }
  });

  it("keeps independent provider failures beside a JSON validation detail", () => {
    const body = { detail: `Invalid value for 'mode': "HTTP 503"`, code: "rate_limit_exceeded" };
    const signal = { message: JSON.stringify(body), status: 429 };
    const classification = classifyFailoverSignal(signal, { providerPlugin: null });
    expect(classification).toMatchObject({ reason: "rate_limit" });
    expect(shouldRetryFailoverSignal({ signal, classification })).toBe(true);
  });

  it.each(["ultra", "HTTP 503", "too many requests"])(
    "keeps an SDK field rejection with a generic headline and received value %s terminal",
    (received) => {
      const error = new APIError(
        503,
        {
          type: "invalid_request_error",
          message: "Invalid request",
          param: "mode",
          received,
        },
        undefined,
        new Headers(),
      );
      const signal = buildAssistantFailoverSignal(
        makeAssistantMessageFixture(projectProviderError(error)),
      );
      const classification = classifyFailoverSignal(signal, { providerPlugin: null });
      expect(classification).toMatchObject({ reason: "format" });
      expect(shouldRetryFailoverSignal({ signal, classification })).toBe(false);
    },
  );

  it.each(["Unknown", "Unsupported", "Invalid"])(
    "does not carry an earlier %s parameter into a final outage",
    (label) => {
      const invalid = {
        status: 422,
        details: { message: label + ' parameter: mode. Invalid value: "ultra"' },
      };
      const outage = { status: 503 };
      for (const [first, last, retry] of [
        [invalid, outage, true],
        [outage, { ...invalid, status: 503 }, false],
      ] as const) {
        const message = JSON.stringify({ attempts: [first, last] });
        const signal = { status: 503, message };
        const classification = classifyFailoverSignal(signal, { providerPlugin: null });
        expect(classification).toMatchObject({ reason: retry ? "server_error" : "format" });
        expect(shouldRetryFailoverSignal({ signal, classification })).toBe(retry);
      }
    },
  );

  it("requires the selected error to reject the field outside a trace", () => {
    const rejection = { message: 'Invalid value: "ultra"' };
    const service = { param: "model", message: "upstream returned an empty response" };
    for (const [details, retry] of [
      [{ ...service, trace: rejection }, true],
      [{ error: { ...service, trace: rejection } }, true],
      [{ ...service, ...rejection }, false],
      [{ param: "mode", error: { body: { detail: rejection.message } } }, false],
    ] as const) {
      const message = JSON.stringify({ attempts: [{ status: 503, details }] });
      const signal = { status: 503, message };
      const classification = classifyFailoverSignal(signal, { providerPlugin: null });
      expect(classification).toMatchObject({ reason: retry ? "server_error" : "format" });
      expect(shouldRetryFailoverSignal({ signal, classification })).toBe(retry);
    }
  });

  it.each([400, 422])("keeps a final HTTP %i when a message begins with a count", (status) => {
    const previous = { status: 422, details: { message: "Unknown parameter: mode" } };
    for (const [fields, message] of [
      [{ status }, "429 tokens supplied. The maximum is 256."],
      [{ statusCode: status }, "403 characters supplied."],
      [{ response: { status } }, "402 characters in prompt."],
      [{}, "503 bytes supplied."],
    ] as const) {
      const error = new APIError(
        status,
        { attempts: [previous, { ...fields, message }] },
        undefined,
        new Headers(),
      );
      const signal = buildAssistantFailoverSignal(
        makeAssistantMessageFixture(projectProviderError(error)),
      );
      const classification = classifyFailoverSignal(signal, { providerPlugin: null });
      expect(classification).toMatchObject({ reason: "format" });
      expect(shouldRetryFailoverSignal({ signal, classification })).toBe(false);
    }
  });

  it.each([400, 422, 503])("uses the final proxy attempt behind HTTP %i", (status) => {
    const errorType = "invalid_request_error";
    const invalid = {
      status: 422,
      details: {
        error: { type: errorType, param: "mode", message: `Invalid value for 'mode': "HTTP 503"` },
      },
    };
    const outage = { status: 503 };
    const text = { details: "503 upstream returned an empty response" };
    const unquoted = {
      status: 422,
      details: { code: "unknown_parameter", message: "Unknown parameter: mode" },
    };
    for (const [first, last, rawReason, assistantReason = rawReason] of [
      [unquoted, outage, "server_error"],
      [outage, unquoted, "format"],
      [invalid, outage, "server_error"],
      [outage, invalid, "format"],
      [invalid, text, "server_error"],
      [invalid, { message: text.details }, "server_error"],
      [invalid, { message: "HTTP 503" }, "server_error"],
      // The SDK and raw envelope can classify the same outage differently.
      // Both retry after the superseded validation failure.
      [
        invalid,
        { message: "503 Service Unavailable" },
        "overloaded",
        status === 503 ? "server_error" : "overloaded",
      ],
      [invalid, { message: text.details, details: null }, "server_error"],
      [text, invalid, "format"],
      [{ message: text.details }, invalid, "format"],
      [invalid, { ...invalid, message: text.details }, "format"],
    ] as const) {
      const error = { type: errorType, message: "Invalid request", attempts: [first, last] };
      const body = JSON.stringify({ error });
      const sdk = new APIError(status, error, undefined, new Headers());
      for (const [signal, reason] of [
        [{ message: status + " " + body, status, errorType }, rawReason],
        [
          buildAssistantFailoverSignal(makeAssistantMessageFixture(projectProviderError(sdk))),
          assistantReason,
        ],
      ] as const) {
        const classification = classifyFailoverSignal(signal, { providerPlugin: null });
        expect(classification).toMatchObject({ reason });
        expect(shouldRetryFailoverSignal({ signal, classification })).toBe(
          reason === "server_error" || reason === "overloaded",
        );
      }
    }
  });

  it.each(["message", "detail", "body"])(
    "checks a generic 503 in %s against the selected field",
    (key) => {
      const errorType = "invalid_request_error";
      const text = 'Invalid request: "HTTP 429". Supported values are: low.';
      for (const param of [undefined, "mode"]) {
        const errorBody = JSON.stringify({ type: errorType, param, [key]: text });
        const signal = buildAssistantFailoverSignal(
          makeAssistantMessageFixture({
            errorMessage: "503 " + errorBody,
            errorBody,
            errorType,
            stopReason: "error",
          }),
        );
        const classification = classifyFailoverSignal(signal, { providerPlugin: null });
        expect(classification).toMatchObject({ reason: param ? "format" : "server_error" });
        expect(shouldRetryFailoverSignal({ signal, classification })).toBe(!param);
        expect(signal.message).toContain("HTTP 429");
      }
    },
  );

  it.each(["detail", "body"])("keeps a rejected field with its nested %s on a 503", (key) => {
    const errorType = "invalid_request_error";
    const text = 'Invalid request: "ultra". Supported values are: low.';
    const details = { error: { param: "mode", [key]: text } };
    const prior = { status: 422, details };
    for (const [payload, rejected] of [
      [details, true],
      [{ message: "Invalid request", ...details }, true],
      [{ attempts: [{ status: 503, details }] }, true],
      [{ attempts: [{ status: 503, details: { message: "Invalid request", ...details } }] }, true],
      [{ attempts: [prior, { status: 503, details: { error: { [key]: text } } }] }, false],
    ] as const) {
      const errorBody = JSON.stringify(payload);
      const errorMessage = "503 " + errorBody;
      const assistant = makeAssistantMessageFixture({
        errorMessage,
        errorBody,
        errorType,
        stopReason: "error",
      });
      for (const signal of [
        { status: 503, errorType, message: errorMessage },
        buildAssistantFailoverSignal(assistant),
      ]) {
        const classification = classifyFailoverSignal(signal, { providerPlugin: null });
        expect(classification).toMatchObject({ reason: rejected ? "format" : "server_error" });
        expect(shouldRetryFailoverSignal({ signal, classification })).toBe(!rejected);
      }
    }
  });

  it.each([422, 503])("uses a selected field without an error type under HTTP %i", (status) => {
    const detail = 'Invalid request: "ultra". Supported values are: low.';
    const error = { param: "mode", detail };
    for (const [message, expected] of [
      [undefined, "format"],
      ["Service unavailable", "overloaded"],
    ] as const) {
      const details = { message, error };
      const errorBody = JSON.stringify({ attempts: [{ status: 503, details }] });
      const errorMessage = status + " " + errorBody;
      const assistant = makeAssistantMessageFixture({
        errorBody,
        errorMessage,
        stopReason: "error",
      });
      for (const signal of [
        { status, message: errorMessage },
        buildAssistantFailoverSignal(assistant),
      ]) {
        const classification = classifyFailoverSignal(signal, { providerPlugin: null });
        expect(classification).toMatchObject({ reason: expected });
        expect(shouldRetryFailoverSignal({ signal, classification })).toBe(Boolean(message));
      }
    }
  });

  it("keeps a wrapper headline separate from the field in its nested diagnostic", () => {
    const message = "Invalid request";
    const error = { param: "mode", detail: 'Invalid request: "ultra". Supported values are: low.' };
    const details = { message, error };
    const errorBody = JSON.stringify({ attempts: [{ status: 503, details }] });
    const failure = captureApiRejection("503 " + errorBody, { errorBody });
    expect(failure.rejection?.message).toBe(message);
    expect(failure.rejection?.param).toBeUndefined();
    expect(pickFallbackThinkingLevel({ ...failure, attempted: new Set(["high"]) })).toBeUndefined();
  });

  it("preserves specific validation evidence and independent provider verdicts on a final 503", () => {
    const signal = {
      status: 503,
      errorType: "invalid_request_error",
      message: 'Invalid value: "HTTP 429".',
    };
    const explicit = { ...signal, code: "unknown_parameter" };
    const classification = classifyFailoverSignal(explicit, { providerPlugin: null });
    expect(classification).toMatchObject({ reason: "format" });
    expect(shouldRetryFailoverSignal({ signal: explicit, classification })).toBe(false);

    const seen: string[] = [];
    const providerPlugin = {
      id: "test-provider",
      classifyFailoverReason(error: { errorMessage: string }) {
        seen.push(error.errorMessage);
        return "route_unavailable" as const;
      },
    };
    expect(classifyFailoverSignal(signal, { providerPlugin })).toMatchObject({
      reason: "route_unavailable",
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]).not.toContain("HTTP 429");
    expect(signal.message).toContain("HTTP 429");
  });

  it.each([
    `Invalid value for 'mode': "ultra"`,
    'Invalid choice for mode: "daily"',
    'Unsupported value for "settings.mode": {"text":"HTTP 503"}',
  ])("recognizes a named field in untyped rejection prose: %s", (message) => {
    for (const signal of [
      { message: "503 " + message },
      { status: 503, message },
      { status: 503, message: JSON.stringify({ attempts: [{ message }] }) },
      { status: 503, message: JSON.stringify({ error: { detail: message } }) },
      { status: 503, details: [message] },
    ]) {
      const classification = classifyFailoverSignal(signal, { providerPlugin: null });
      expect(classification).toMatchObject({ reason: "format" });
      expect(shouldRetryFailoverSignal({ signal, classification })).toBe(false);
    }
  });

  it("uses only the diagnostic retained by the SDK for a field rejection", () => {
    for (const [message, reason] of [
      [`Invalid value for 'mode': "ultra"`, "format"],
      ['Invalid choice for mode: "daily"', "format"],
      ['Unsupported value for settings.mode: {"text":"HTTP 503"}', "format"],
      // A quoted key and colon can look like malformed JSON to the redactor.
      ['Unsupported value for "settings.mode": {"text":"HTTP 503"}', "server_error"],
    ] as const) {
      const error = new APIError(503, { message }, undefined, new Headers());
      const projected = projectProviderError(error);
      if (reason === "server_error") {
        expect(projected.errorMessage).toContain("[Malformed diagnostic JSON redacted]");
      }
      const signal = buildAssistantFailoverSignal(makeAssistantMessageFixture(projected));
      const classification = classifyFailoverSignal(signal, { providerPlugin: null });
      expect(classification).toMatchObject({ reason });
      expect(shouldRetryFailoverSignal({ signal, classification })).toBe(reason === "server_error");
    }
  });

  it("keeps validation conflicts scoped to identifiable rejections", () => {
    const quoted = `Invalid value: ${JSON.stringify(JSON.stringify({ response: { statusCode: 429 } }))}.`;
    const field = { param: "mode", message: quoted };
    for (const status of [400, 422]) {
      const last = { status: 503, details: { param: "mode" } };
      for (const [previous, reason] of [
        [{ trace: "Unknown parameter: mode" }, "format"],
        [{ details: { code: "unknown_parameter", param: "mode" } }, "server_error"],
        [{ message: "Unknown parameter: mode" }, "server_error"],
      ] as const) {
        const body = {
          trace: "Unknown parameter: mode",
          attempts: [{ status: 422, ...previous }, last],
        };
        const signal = { status, message: status + " " + JSON.stringify(body) };
        const classification = classifyFailoverSignal(signal, { providerPlugin: null });
        expect(classification).toMatchObject({ reason });
        expect(shouldRetryFailoverSignal({ signal, classification })).toBe(
          reason === "server_error",
        );
      }
      for (const details of [
        field,
        JSON.stringify(field),
        { param: "mode", message: "Upstream unavailable" },
      ]) {
        const body = { attempts: [{ status: 422 }, { status: 503, details }] };
        const projected = projectProviderError(
          new APIError(status, body, undefined, new Headers()),
        );
        if (details === field || typeof details === "string") {
          expect(projected.errorMessage).toContain("[Malformed diagnostic JSON redacted]");
        }
        const signal = buildAssistantFailoverSignal(makeAssistantMessageFixture(projected));
        const classification = classifyFailoverSignal(signal, { providerPlugin: null });
        expect(classification).toMatchObject({ reason: "format" });
        expect(shouldRetryFailoverSignal({ signal, classification })).toBe(false);
      }
    }
  });

  it("does not promote a direct status diagnostic to an effort offer", () => {
    const offer = {
      param: "reasoning.effort",
      message: `Invalid value for 'reasoning.effort': "high". Supported values are: low.`,
    };
    for (const [attempt, expected] of [
      [offer, undefined],
      [{ error: offer }, undefined],
      [{ details: offer }, "low"],
      [
        { details: { status: 429, body: { attempts: [{ status: 422, details: offer }] } } },
        undefined,
      ],
    ] as const) {
      const sdk = new APIError(
        422,
        { message: "Invalid request", attempts: [{ status: 422, ...attempt }] },
        undefined,
        new Headers(),
      );
      const projected = projectProviderError(sdk);
      const failure = captureApiRejection(projected.errorMessage, sdk, projected);
      expect(pickFallbackThinkingLevel({ ...failure, attempted: new Set(["high"]) })).toBe(
        expected,
      );
    }
  });

  it.each([undefined, "Busy.", 'Invalid value for mode: "daily limit reached"'])(
    "retains the short 429 default without a selected wait (%s)",
    (message) => {
      const body = JSON.stringify({ attempts: [{ status: 429, message }] });
      expect(classifyRateLimitWindow("429 " + body)).toEqual({ kind: "short" });
      expect(classifyRateLimitWindow({ message: "HTTP 429 " + body })).toEqual({ kind: "short" });
      expect(classifyRateLimitWindow("503 " + body)).toEqual({ kind: "unknown" });
    },
  );

  it.each([
    ["Daily limit reached.", { kind: "long" }],
    ["Retry in 75 seconds.", { kind: "long" }],
    ["Retry in 2 seconds.", { kind: "short", retryAfterSeconds: 2 }],
  ])("keeps a selected quota above the short 429 default (%s)", (message, expected) => {
    const body = JSON.stringify({ attempts: [{ status: 429, message }] });
    expect(classifyRateLimitWindow("429 " + body)).toEqual(expected);
  });

  it("keeps the last attempt's wait and quota independent of wrapper prose", () => {
    const echo = `Invalid value for 'mode': "retry in 75 seconds"`;
    const scope = "Rate limit reached in organization example on tokens per minute";
    const wrapper = (message: string, details: string) =>
      "503 " +
      JSON.stringify({
        message,
        attempts: [
          { status: 429, details: "retry in 75 seconds" },
          { status: 429, details },
        ],
      }) +
      "; Retry-After: 2 seconds";
    const selected = wrapper(scope, echo);
    expect(resolveRetryAfterMs(selected)).toBe(2_000);
    expect(resolveRetryAfterMs(echo)).toBeUndefined();
    expect(resolveRetryAfterMs(wrapper("Busy", echo + ". Retry in 75 seconds."))).toBe(75_000);
    expect(hasSharedRateLimitEvidence(selected)).toBe(false);
    expect(hasOrganizationTpmRateLimitEvidence(selected)).toBe(false);
    expect(hasOrganizationTpmRateLimitEvidence(wrapper("Busy", scope))).toBe(true);
    expect(classifyRateLimitWindow(selected)).toEqual({ kind: "short", retryAfterSeconds: 2 });
    expect(hasLongWindowRateLimitEvidence(wrapper("Daily limit reached.", echo))).toBe(false);
    expect(hasLongWindowRateLimitEvidence(wrapper("Busy", "Daily limit reached."))).toBe(true);
  });

  it("reads a late timing field without reopening trace or rejected waits", () => {
    const last = (hint: string) =>
      "503 " +
      JSON.stringify({
        attempts: [
          {
            status: 429,
            details: {
              message: "busy",
              code: "first",
              type: "quota",
              param: "mode",
              error: { message: "second", code: "third", type: "fourth", param: "fifth" },
              detail: { message: "sixth", code: "seventh", type: "eighth", param: "ninth" },
              body: { message: hint },
              trace: "Retry in 90 seconds.",
            },
          },
        ],
      }) +
      "; Retry-After: 2 seconds";
    expect(resolveRetryAfterMs(last("Retry in 75 seconds."))).toBe(75_000);
    expect(resolveRetryAfterMs(last('Invalid value for mode: "Retry in 75 seconds."'))).toBe(2_000);
  });

  it("keeps quota window and scope labels out of rejected inputs", () => {
    const scope = "Rate limit reached in organization example on tokens per minute";
    const field = (value: string) => `Invalid value for 'mode': ${JSON.stringify(value)}`;
    expect(hasOrganizationTpmRateLimitEvidence(scope)).toBe(true);
    expect(hasSharedRateLimitEvidence(scope)).toBe(true);
    expect(hasOrganizationTpmRateLimitEvidence(field(scope))).toBe(false);
    expect(hasSharedRateLimitEvidence(field(scope))).toBe(false);
    expect(hasSharedRateLimitEvidence(field("project quota"))).toBe(false);
    expect(hasLongWindowRateLimitEvidence(field("daily"))).toBe(false);
    expect(classifyRateLimitWindow(field("daily")).kind).toBe("unknown");
    const actual = field("requests per minute") + ". Daily limit reached.";
    expect(hasLongWindowRateLimitEvidence(actual)).toBe(true);
    expect(classifyRateLimitWindow(actual).kind).toBe("long");
    expect(hasSharedRateLimitEvidence(field("x") + ". Project quota exceeded.")).toBe(true);
  });

  it.each(["ultra", "HTTP 503", "too many requests"])(
    "keeps a field-specific validation failure terminal on a 503 with rejected value %s",
    (value) => {
      const message = "Invalid value for 'mode': " + JSON.stringify(value) + ".";
      const errorType = "invalid_request_error";
      const error = new APIError(503, { type: errorType, message }, undefined, new Headers());
      const assistant = makeAssistantMessageFixture(projectProviderError(error));
      for (const signal of [
        { status: 503, errorType, message },
        buildAssistantFailoverSignal(assistant),
      ]) {
        const classification = classifyFailoverSignal(signal, { providerPlugin: null });
        expect(classification).toMatchObject({ reason: "format" });
        expect(shouldRetryFailoverSignal({ signal, classification })).toBe(false);
      }
    },
  );

  it.each([429, 503])("retains HTTP %i outside an echoed input", (status) => {
    const message = 'Invalid request: {"status":"HTTP 503"}. Supported values are: low.';
    for (const type of [undefined, "invalid_request_error"]) {
      const error = new APIError(
        status,
        { type, message },
        undefined,
        new Headers({ "retry-after": "2" }),
      );
      const assistant = makeAssistantMessageFixture(projectProviderError(error));
      const signal = buildAssistantFailoverSignal(assistant);
      const classification = classifyFailoverSignal(signal);
      expect(signal).toMatchObject({ status, retryAfterMs: 2_000 });
      expect(classification).toMatchObject({
        reason: status === 503 ? "server_error" : "rate_limit",
      });
      expect(shouldRetryFailoverSignal({ signal, classification })).toBe(true);
    }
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
