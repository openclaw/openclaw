import { describe, expect, it } from "vitest";
import { classifyGooglePlanError, formatGooglePlanError } from "./plan-errors.js";
import { buildGoogleProvider } from "./provider-registration.js";

const dailyLimit = `Google Interactions API error HTTP 429: {"error":{"code":"too_many_requests","message":"You've reached today's AI Ultra limit for gemini-flash-lite-latest in third-party apps. Your daily limit refreshes in 5 hours, 18 minutes. Until then, you can switch to other models."}}`;

describe("Google AI Ultra plan errors", () => {
  it("pauses a daily limit on the shared pool with its reset and no upgrade link", () => {
    const ctx = { errorMessage: dailyLimit, status: 429, modelId: "gemini-flash-lite-latest" };
    expect(classifyGooglePlanError(ctx)).toBe("rate_limit");
    const copy = formatGooglePlanError(ctx);
    expect(copy).toBe(
      "You've reached today's Google AI Ultra plan limit for gemini-3.5-flash-lite. It refreshes in 5 hours, 18 minutes. Until then, switch to another Gemini model or use a Gemini API key.",
    );
    expect(copy).not.toContain("one.google.com");
  });

  it("sends a plan refusal to Google AI plans and leaves API-key refusals alone", () => {
    const plan = {
      errorMessage:
        'Google Interactions API error HTTP 403: {"error":{"code":"permission_denied","message":"Upgrade at https://one.google.com/ai to use AI Ultra in third-party apps."}}',
    };
    expect(classifyGooglePlanError(plan)).toBe("billing");
    expect(formatGooglePlanError(plan)).toContain(
      "Upgrade to Google AI Ultra: https://one.google.com/settings",
    );

    const apiKey = {
      errorMessage:
        'Google Interactions API error HTTP 403: {"error":{"code":403,"message":"API key not valid.","status":"PERMISSION_DENIED"}}',
    };
    expect(classifyGooglePlanError(apiKey)).toBeUndefined();
    expect(formatGooglePlanError(apiKey)).toBeUndefined();
  });

  it("treats a failed interaction as a server error", () => {
    expect(
      classifyGooglePlanError({
        errorMessage: "Google Interactions API completed with status: failed",
      }),
    ).toBe("server_error");
  });

  it("leaves an API-key payment refusal to OpenClaw's default billing handling", () => {
    const google = buildGoogleProvider();
    const prepay = {
      provider: "google",
      status: 402,
      errorMessage:
        'Google Interactions API error HTTP 402: {"error":{"message":"Your prepayment credits are depleted. Please go to AI Studio at https://ai.studio/projects to manage your project and billing. Learn more at https://ai.google.dev/gemini-api/docs/billing#prepay. ","code":"payment_required"}}',
    };
    // undefined hands the error to core, which classifies a 402 as billing with its own copy.
    expect(google.formatUserFacingError?.(prepay)).toBeUndefined();
    expect(google.classifyFailoverReason?.(prepay)).toBeUndefined();

    const plan = {
      provider: "google",
      status: 402,
      errorMessage:
        'Google Interactions API error HTTP 402: {"error":{"message":"Upgrade at https://one.google.com/ai to use AI Ultra in third-party apps."}}',
    };
    expect(google.formatUserFacingError?.(plan)).toContain("no eligible Google AI Ultra plan");
    expect(google.classifyFailoverReason?.(plan)).toBe("billing");
  });

  it("explains a recognized Interactions stream failure without echoing provider text", () => {
    const ctx = {
      errorType: "google_interactions_stream_error",
      code: "malformed_response",
      errorMessage:
        'Google Interactions stream failed: {"tool_result":"fixture-only tool payload","transcript":"fixture-only transcript"}',
    };
    const copy = formatGooglePlanError(ctx);
    expect(copy).toBe(
      "The Google model stopped before returning an answer. Try again, or choose another Gemini model.",
    );
    expect(copy).not.toContain("fixture-only");
    expect(copy).not.toContain("malformed_response");
    expect(copy).not.toContain("google_interactions_stream_error");
    // The explanation only changes chat copy; it adds no failover classification or retry path.
    expect(classifyGooglePlanError(ctx)).toBeUndefined();
  });

  it("leaves other stream codes and other error types on OpenClaw's default path", () => {
    const errorMessage = "Google Interactions stream failed";
    expect(
      formatGooglePlanError({
        errorType: "google_interactions_stream_error",
        code: "internal_error",
        errorMessage,
      }),
    ).toBeUndefined();
    expect(
      formatGooglePlanError({
        errorType: "other_stream_error",
        code: "malformed_response",
        errorMessage,
      }),
    ).toBeUndefined();
    expect(formatGooglePlanError({ code: "malformed_response", errorMessage })).toBeUndefined();
    expect(
      formatGooglePlanError({ errorType: "google_interactions_stream_error", errorMessage }),
    ).toBeUndefined();
  });

  it("wires the stream explanation through the Google provider display hook", () => {
    const google = buildGoogleProvider();
    expect(
      google.formatUserFacingError?.({
        provider: "google",
        modelId: "gemini-4-neon",
        errorType: "google_interactions_stream_error",
        code: "malformed_response",
        errorMessage: "Google Interactions stream failed",
      }),
    ).toContain("The Google model stopped before returning an answer.");
  });

  // Chat shows the first line as the notice title only when it fits 240 characters.
  it("leads each plan message with a short plan sentence for the chat notice title", () => {
    const refusal = formatGooglePlanError({
      status: 403,
      errorMessage: "Upgrade at https://one.google.com/ai to use AI Ultra in third-party apps.",
    });
    expect(refusal?.split("\n")).toEqual([
      "This Google account has no eligible Google AI Ultra plan.",
      expect.stringMatching(
        /^Upgrade to Google AI Ultra: https:\/\/one\.google\.com\/settings\S+$/,
      ),
      "Or use a Gemini API key.",
    ]);

    const longestLimit = formatGooglePlanError({
      status: 429,
      errorMessage:
        "You've reached today's AI Ultra limit for gemini-flash-lite-latest in third-party apps. Your daily limit refreshes in 1 day, 23 hours, 59 minutes and 59 seconds.",
    });
    const title = longestLimit?.split("\n")[0] ?? "";
    expect(title).toMatch(
      /^You've reached today's Google AI Ultra plan limit for gemini-3\.5-flash-lite\./,
    );
    expect(title.length).toBeLessThanOrEqual(240);
  });
});
