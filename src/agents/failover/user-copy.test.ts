import { describe, expect, it } from "vitest";
import { sanitizeUserFacingText } from "../embedded-agent-helpers/sanitize-user-facing-text.js";
import { renderFormatErrorCopy } from "./assistant-request-failure-copy.js";
import { resolveReplyFailoverFacts } from "./request-error-facts.js";
import {
  AUTH_INVALID_TOKEN_USER_TEXT,
  renderBillingReplyCopy as billingCopy,
  renderCliTimeoutReplyCopy,
  renderFailoverCodeUserCopy as codeCopy,
  renderAuthProfileFailoverCopy,
  renderMissingApiKeyReplyCopy as missingKeyCopy,
  renderRateLimitOrOverloadedCopy,
  renderRateLimitReplyCopy,
  renderRateLimitResetCopy,
  renderSanitizedUserFacingText as sanitizedCopy,
  resolveProviderRequestFailureCopy,
} from "./user-copy.js";

describe("failover user copy", () => {
  it("keeps credential-gateway ownership across sanitized and reply error projections", () => {
    const raw = `401 ${JSON.stringify({
      error: "credential_not_found",
      hostname: "api.example.test",
      message: "Private setup instructions https://untrusted.example/?secret=private",
      secret_url: "https://untrusted.example/private-workspace",
    })}`;
    const expected =
      "The credential gateway couldn't find credentials for this model provider. Add or reconnect the provider in your gateway or credential vault, then try again.";
    expect(sanitizedCopy(raw, { errorContext: true })).toBe(expected);
    expect(resolveReplyFailoverFacts(new Error(raw), raw).providerRequestError).toEqual({
      code: "gateway_credential_missing",
      userMessage: expected,
    });
    expect(
      resolveProviderRequestFailureCopy({
        classification: { kind: "reason", reason: "auth" },
        facet: null,
        status: 401,
      })?.userMessage,
    ).toBe(`⚠️ ${AUTH_INVALID_TOKEN_USER_TEXT}`);
  });
  it("does not suggest gateway recovery for a conflicting explicit status", () => {
    expect(
      resolveProviderRequestFailureCopy({
        rawError: '{"error":"no_service"}',
        status: 503,
        classification: { kind: "reason", reason: "overloaded" },
        facet: null,
      })?.code,
    ).not.toBe("gateway_credential_missing");
  });
  it("names the provider instead of showing its id", () => {
    const login = (provider: string) =>
      renderAuthProfileFailoverCopy({ reason: "rate_limit", provider, allInCooldown: true });
    expect(login("claude-cli")).toBe(
      "Claude CLI is limiting requests. Wait a moment and try again.",
    );
    expect(login("workstation")).toBe(
      "workstation is limiting requests. Wait a moment and try again.",
    );
    expect(billingCopy({ provider: "openrouter", model: "kimi-k3", authMode: "oauth" })).toMatch(
      /^⚠️ OpenRouter \(kimi-k3\) returned a billing error/,
    );
    expect(
      renderRateLimitResetCopy({
        provider: "google",
        model: "gemini-3.8-flash",
        rateLimitResetAt: Date.UTC(2026, 10, 25),
        nowMs: Date.UTC(2026, 10, 24),
        locale: "en",
        timeZone: "UTC",
      }),
    ).toMatch(/^⚠️ Google AI Studio \(gemini-3\.8-flash\) is rate-limited\./);
  });

  const retryCopy = "⚠️ The AI service needs a short break. Please try again in a few minutes.";
  const promptCopy =
    "⚠️ The provider rejected this request because the prompt exceeds its per-request limit. Shorten the prompt and try again, or choose a model with a larger limit.";
  const promptMessage =
    "This prompt is longer than the free tier allows for a single request. Shorten it, or add credits to use this model without the free-tier cap.";
  const rate = (raw: string) => renderRateLimitOrOverloadedCopy({ reason: "rate_limit", raw });
  const reply = (fields: Partial<Parameters<typeof renderRateLimitReplyCopy>[0]>) =>
    renderRateLimitReplyCopy({ message: "limited", reason: "rate_limit", ...fields });

  it.each([
    "5-hour limit ·",
    "weekly limit ·",
    "session limit ·",
    "Opus limit ·",
    "individual usage limit · your weekly limit",
  ])("keeps the verified %s reset in text replies under a minute from reset", (window) => {
    const reset = Date.parse("2026-12-23T20:00:00Z");
    const copy = reply({
      message: "You've hit your " + window + " resets 12pm (America/Los_Angeles)",
      code: window.startsWith("5-hour") ? "claude_five_hour_limit" : undefined,
      provider: "claude-cli",
      rateLimitResetAt: reset,
      nowMs: reset - 30_000,
      timeZone: "UTC",
      locale: "en-US",
    });
    expect(copy).toContain("8:00 PM");
    expect(copy).not.toMatch(/few minutes|America|\[path\]/u);
  });

  it.each([undefined, 1_000])(
    "never displays an untrusted or elapsed periodic reset: %s",
    (rateLimitResetAt) => {
      const text = reply({
        message: "You've hit your weekly limit · resets 12pm (America[path]",
        rateLimitResetAt,
        nowMs: 1_000,
      });
      expect(text).toBe("⚠️ Usage limit reached. Choose another model or try again later.");
    },
  );

  it("keeps detailed multiday resets and retry policy ahead of a weekly provider notice", () => {
    const nowMs = Date.parse("2026-12-23T20:00:00Z");
    const fields = {
      message: "You've hit your weekly limit · resets Fri 12pm (America/Los_Angeles)",
      nowMs,
      timeZone: "UTC",
      locale: "en-US",
    };
    expect(reply({ ...fields, rateLimitResetAt: Date.parse("2026-12-25T20:00:00Z") })).toMatch(
      /in 2 days.*Dec 25, 2026.*8:00 PM UTC/u,
    );
    expect(reply({ ...fields, rateLimitRetriesExhausted: 0 })).toContain(
      "Automatic rate-limit recovery is disabled",
    );
  });

  const http400 = (size: number, message = promptMessage) =>
    `400 ${JSON.stringify({ error: { type: "invalid_request_error", message }, request_id: "req_prompt_size_canary", details: "x".repeat(size) })}`;
  it.each([
    ["Weekly usage limit exhausted; resets 2026-10-20 00:00:00 UTC.", false],
    ["您已达到每周/每月使用上限，您的限额将在 2026-10-20 00:00:00 重置。", true],
  ])("extracts quota reset guidance: %s (structured=%s)", (message, structured) => {
    const raw = structured
      ? `429 ${JSON.stringify({ error: { message }, request: { input: "PRIVATE_REQUEST_CANARY" } })}`
      : `429 ${message}`;
    expect(
      reply({
        message: "All models failed (2)",
        reason: "overloaded",
        attempts: [
          { provider: "zai", model: "fixture", reason: "rate_limit", error: raw },
          { provider: "fallback", model: "fixture", reason: "overloaded", error: "overloaded" },
        ],
        sanitizeText: (text) => sanitizeUserFacingText(text, { errorContext: true }),
      }),
    ).toBe(`⚠️ ${message}`);
  });

  it("renders only the allowlisted selected-profile code", () => {
    expect(codeCopy("model_chat_unsupported")).toBe(
      "This model doesn't support chat; pick another model.",
    );
    expect(codeCopy("selected_auth_profile_unavailable")).toBe(
      "This saved login isn't available. Choose another login under Models in the OpenClaw app or run `openclaw configure`.",
    );
    expect(codeCopy("plugin_selected_profile_unavailable")).toBeUndefined();
    expect(codeCopy({ code: "selected_auth_profile_unavailable" })).toBeUndefined();
  });

  it("uses neutral billing copy for subscription credentials", () => {
    expect(billingCopy({ provider: "Anthropic", model: "claude", authMode: "oauth" })).toBe(
      "⚠️ Anthropic (claude) returned a billing error — check your account for subscription or usage limits, then try again.",
    );
    expect(billingCopy({})).toBe(
      "⚠️ The AI service reported a billing problem. Check your account's credit balance and usage limits before trying again.",
    );
  });

  it("keeps already rendered billing copy classified as billing", () => {
    for (const authMode of [undefined, "oauth"] as const) {
      const stored = `${billingCopy({ provider: "openrouter", model: "moonshotai/kimi-k3", authMode })} | 402`;
      expect(sanitizedCopy(stored, { errorContext: true })).toBe(billingCopy({}));
    }
  });

  it.each([
    [
      "402 This request requires more credits, or fewer max_tokens. You requested up to 217003 tokens, but can only afford 134896.",
      "Reduce the maximum output tokens",
    ],
    ["403 Key limit exceeded", "key has reached its spending limit"],
    ["402 insufficient credits", "credit balance and usage limits"],
  ])(
    "retains distinct billing remedies through fallback and normalization: %s",
    (error, expected) => {
      const text = billingCopy({
        attempts: [{ provider: "openrouter", model: "fixture", reason: "billing", error }],
      });
      expect(text).toContain(expected);
      expect(sanitizedCopy(text, { errorContext: true })).toBe(text);
      expect(text).not.toMatch(/ran out|zero balance/);
    },
  );

  it("renders provider-safe missing-key guidance", () => {
    expect(missingKeyCopy({ provider: "openai", providerGuidance: true })).toContain(
      "openclaw configure",
    );
    expect(missingKeyCopy({ provider: "provider-with-secret-name" })).toBe(
      "⚠️ This AI service isn't set up yet. Sign in under Models in the OpenClaw app or run `openclaw configure`.",
    );
  });

  it("renders transient copy from the classified reason", () => {
    const raw = "429 Too Many Requests: model overloaded";
    expect(rate(raw)).toBe(retryCopy);
    expect(renderRateLimitOrOverloadedCopy({ reason: "overloaded", raw })).toBe(
      "The AI service is temporarily overloaded. Please try again in a moment.",
    );
  });

  it.each([
    [`400 ${promptMessage}`, promptCopy],
    [http400(16_384), retryCopy],
  ])("renders prompt-size policy for %s", (raw, expected) => {
    expect(rate(raw)).toBe(expected);
  });

  it("parses a complete bounded HTTP 400 JSON body in both failover and reply copy", () => {
    const raw = http400(700);
    expect([rate(raw), reply({ message: raw })]).toEqual([promptCopy, promptCopy]);
  });

  it("bounds provider diagnostics without dropping the cause", () => {
    const raw = `Invalid parameter: ${"x".repeat(1000)}`;
    const copy = renderFormatErrorCopy(raw);
    expect(copy).toContain("LLM request rejected: Invalid parameter");
    expect(copy).toHaveLength(624);
    expect(copy.endsWith("…")).toBe(true);
  });

  it("redacts credentials and renders provider markup as literal text", () => {
    const raw =
      "Invalid argument api_key=synthetic_secret_value; ![image](https://example.test/pixel)";
    const copy = renderFormatErrorCopy(
      JSON.stringify({
        error: { type: "invalid_request_error", message: raw },
        request: { input: "PRIVATE_PROMPT" },
      }),
    );
    expect(copy).toContain("Invalid argument");
    expect(copy).not.toMatch(/synthetic_secret_value|PRIVATE_PROMPT|!\[image\]\(/);
  });

  const firstAttempt = { provider: "openai", model: "gpt-a", reason: "rate_limit" } as const;
  const secondAttempt = { provider: "anthropic", model: "claude-b", reason: "overloaded" } as const;
  it.each([
    [[firstAttempt], 1_045_000, "⚠️ The AI service needs a short break. Please try again in ~45s."],
    [
      [firstAttempt, secondAttempt],
      undefined,
      "⚠️ The AI services are busy. Please try again in a few minutes.",
    ],
  ] as const)("renders cooldown/exhaustion: %j", (attempts, cooldownExpiry, expected) => {
    expect(reply({ attempts, cooldownExpiry, nowMs: 1_000_000 })).toBe(expected);
  });

  it("preserves the first bounded provider hint from structured exhausted attempts", () => {
    const attempts = [17, 18].map((minutes) => ({
      provider: "mock",
      model: "model",
      reason: "rate_limit" as const,
      error: `Rate limit reached. Please try again in ${minutes} minutes.`,
    }));
    expect(reply({ message: `All models failed: ${"x".repeat(500)}`, attempts })).toBe(
      "⚠️ Rate limit reached. Please try again in 17 minutes.",
    );
  });

  it.each([
    `Rate limit reached. Try again in 17 minutes. ${"x".repeat(301)}`,
    "<html>Rate limit reached. Try again in 17 minutes.</html>",
  ])("keeps unsafe or nonspecific structured provider text generic: %s", (error) => {
    expect(
      reply({
        message: "All models failed (1)",
        attempts: [{ provider: "mock", model: "model", reason: "rate_limit", error }],
      }),
    ).toBe(retryCopy);
  });

  it("renders typed CLI timeout context without losing partial-work warnings", () => {
    expect(
      renderCliTimeoutReplyCopy({
        message: "openai/gpt-5.6-sol: CLI exceeded timeout (90s) and was terminated",
        cliTimeout: {
          mode: "overall",
          timeoutSeconds: 90,
          observedActivity: true,
          activeToolCount: 0,
          backgroundTaskCount: 0,
        },
      }),
    ).toBe(
      "⚠️ The task took too long. Some work may have completed. Check its results before trying again. Try a smaller task, or increase the task time limit in the OpenClaw app settings.",
    );
  });

  const forbidden = "unexpected status 403 Forbidden: insufficient permissions for this key";
  const unauthorized = "status code 401: Incorrect API key provided";
  it.each([
    [
      "unexpected status 401 Unauthorized: Missing bearer or basic authentication in header, url: https://api.openai.com/v1/responses, cf-ray: a38749741971a37b-SEA, request id: req_21723077dbef46fc8a554a7f511bcb2f",
      true,
      `⚠️ ${AUTH_INVALID_TOKEN_USER_TEXT}`,
    ],
    [
      "unexpected status 404 Not Found: The model `gpt-x` does not exist",
      true,
      expect.stringMatching(/^⚠️ This model was not found/),
    ],
    [forbidden, true, forbidden],
    [unauthorized, false, unauthorized],
  ] as const)("renders provider copy in context: %s", (raw, errorContext, expected) => {
    expect(sanitizedCopy(raw, errorContext ? { errorContext } : undefined)).toEqual(expected);
  });
  const aggregate = `All models failed (2): mock/${"model".repeat(60)}: You've hit your session limit · resets 6:20pm (Europe/London) (unknown) | mock/fallback: The usage limit has been reached (rate_limit)`;

  it("keeps reset hints beyond the summary length guard", () => {
    expect(aggregate.length).toBeGreaterThan(300);
    const copy = renderRateLimitOrOverloadedCopy({ reason: "rate_limit", raw: aggregate });
    expect(copy).toContain("resets 6:20pm (Europe/London)");
  });

  it("gives the provider's stated wait for an overload instead of 'in a moment'", () => {
    const nowMs = Date.parse("2026-12-02T15:00:00Z");
    const copy = renderRateLimitOrOverloadedCopy({
      reason: "overloaded",
      raw: "server_is_overloaded",
      provider: "openai",
      model: "gpt-fixture",
      rateLimitResetAt: nowMs + 120_000,
      nowMs,
      locale: "en-US",
      timeZone: "UTC",
    });
    expect(copy).toMatch(
      /^⚠️ OpenAI \(gpt-fixture\) is overloaded\. The provider says to retry in 2 minutes/,
    );
    expect(copy).not.toContain("in a moment");
  });

  it("unwraps provider-prefixed allowance errors and preserves bounded Retry-After waits without raw JSON", () => {
    const allowance =
      '429: Google Interactions API error HTTP 429: {"error":{"message":"You\'ve reached your monthly Google AI Ultra allowance in third-party apps."}}; Retry-After: 30 seconds';
    expect(rate(allowance)).toBe(
      "⚠️ You've reached your monthly Google AI Ultra allowance in third-party apps.; Retry-After: 30 seconds",
    );

    const generic =
      '429: Google Interactions API error HTTP 429: {"error":{"message":"Too many requests."}}; Retry-After: 30 seconds';
    expect(rate(generic)).toBe("⚠️ The AI service needs a short break. Please try again in ~30s.");

    const typeOnly =
      '429: Google Interactions API error HTTP 429: {"error":{"type":"rate_limit_error"}}; Retry-After: 30 seconds';
    expect(rate(typeOnly)).toBe("⚠️ The AI service needs a short break. Please try again in ~30s.");

    const infiniteWait =
      '429: Google Interactions API error HTTP 429: {"error":{"type":"rate_limit_error"}}; Retry-After: Infinity seconds';
    expect(rate(infiniteWait)).toBe(retryCopy);

    const plainTextGuidance =
      "429: Reduce the number of parallel requests.; Retry-After: 30 seconds";
    expect(rate(plainTextGuidance)).toBe(
      "⚠️ Reduce the number of parallel requests.; Retry-After: 30 seconds",
    );
    expect(
      reply({
        message: "All models failed (1)",
        reason: "rate_limit",
        attempts: [
          { provider: "stub1", model: "m1", reason: "rate_limit", error: plainTextGuidance },
        ],
      }),
    ).toBe("⚠️ Reduce the number of parallel requests.; Retry-After: 30 seconds");

    const plainTextGeneric = "429: Too many requests.; Retry-After: 30 seconds";
    expect(rate(plainTextGeneric)).toBe(
      "⚠️ The AI service needs a short break. Please try again in ~30s.",
    );
    const plainTextGenericParallel = "429: Too many parallel requests.; Retry-After: 30 seconds";
    expect(rate(plainTextGenericParallel)).toBe(
      "⚠️ The AI service needs a short break. Please try again in ~30s.",
    );
    expect(
      reply({
        message: "All models failed (2)",
        reason: "rate_limit",
        attempts: [
          {
            provider: "stub1",
            model: "m1",
            reason: "rate_limit",
            error: plainTextGenericParallel,
          },
          {
            provider: "stub2",
            model: "m1",
            reason: "rate_limit",
            error: "429: Rate limit exceeded; quota resets in 5 minutes.",
          },
        ],
      }),
    ).toBe("⚠️ Rate limit exceeded; quota resets in 5 minutes.");
    expect(
      reply({
        message: "All models failed (2)",
        reason: "rate_limit",
        attempts: [
          { provider: "stub1", model: "m1", reason: "rate_limit", error: plainTextGuidance },
          {
            provider: "stub2",
            model: "m1",
            reason: "rate_limit",
            error: "429: Rate limit exceeded; quota resets in 5 minutes.",
          },
        ],
      }),
    ).toBe("⚠️ Rate limit exceeded; quota resets in 5 minutes.");

    expect(
      reply({
        message: "All models failed (2)",
        reason: "rate_limit",
        attempts: [
          { provider: "stub1", model: "m1", reason: "rate_limit", error: generic },
          { provider: "stub2", model: "m1", reason: "rate_limit", error: typeOnly },
        ],
      }),
    ).toBe("⚠️ The AI service needs a short break. Please try again in ~30s.");
  });
});
