import { afterEach, assert, describe, expect, it, vi } from "vitest";
import {
  classifyGooglePlanError,
  formatGooglePlanError,
  readGooglePlanAuthError,
} from "./plan-errors.js";
import { buildGoogleProvider } from "./provider-registration.js";

const allowance = {
  code: "google_plan_allowance_exhausted",
  errorType: "usage_limit_reached",
  status: 429,
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Google AI Ultra plan errors", () => {
  it.each([
    ["ACCESS_TOKEN_SCOPE_INSUFFICIENT", "scope-missing"],
    ["Request had insufficient authentication scopes.", "scope-missing"],
    ["SERVICE_DISABLED", "client-disabled"],
    ["OAuth client is not authorized", "client-disabled"],
  ])("distinguishes Google plan auth refusal %s", (detail, kind) => {
    const errorMessage = `Google Interactions API error HTTP 403: ${JSON.stringify({
      error: { code: 403, message: detail, status: "PERMISSION_DENIED" },
    })}`;
    expect(readGooglePlanAuthError(errorMessage)).toBe(kind);
    expect(readGooglePlanAuthError(errorMessage, 401)).toBeUndefined();
    expect(classifyGooglePlanError({ errorMessage })).toBeUndefined();
    expect(formatGooglePlanError({ errorMessage })).toBeUndefined();
  });

  it.each([
    [
      "google_plan_scope_missing",
      'Google no longer grants OpenClaw the Gemini permission.\nSign in again and keep "Use your Google Account to access generative AI capabilities" checked.',
    ],
    [
      "google_plan_client_disabled",
      "Google has disabled Gemini access for OpenClaw’s sign-in.\nSigning in again won’t help. Use a Gemini API key instead.",
    ],
  ])("shows the next step without a renewal loop for %s", (code, copy) => {
    const ctx = { code, status: 403, errorMessage: "Google refused access to AI Ultra." };
    expect(classifyGooglePlanError(ctx)).toBe("auth_permanent");
    expect(formatGooglePlanError(ctx)).toBe(copy);
  });

  it.each([
    { status: 503, message: "Unavailable", delays: [2_000, 4_000] },
    { status: 504, message: "Deadline exceeded", delays: [2_000, 4_000] },
    {
      status: 403,
      message: "Propagation of the new permission may take a few minutes.",
      delays: [2_000, 4_000, 8_000, 15_000, 30_000],
    },
  ])(
    "supplies core retry policy only for plan HTTP $status results",
    async ({ status, message, delays }) => {
      const fetch = vi.fn(async () => Response.json({ error: { message } }, { status }));
      vi.stubGlobal("fetch", fetch);
      const model = {
        id: "gemini-2.5-flash",
        name: "Gemini Flash",
        api: "google-interactions" as const,
        provider: "google",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        reasoning: false,
        input: ["text" as const],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128000,
        maxTokens: 8192,
      };
      const provider = buildGoogleProvider();
      const stream = provider.createStreamFn?.({ provider: "google", modelId: model.id, model });
      assert(stream);
      for (const plan of [true, false]) {
        fetch.mockClear();
        const result = await (
          await stream(
            model,
            { messages: [{ role: "user", content: "hello", timestamp: 0 }] },
            {
              apiKey: plan
                ? JSON.stringify({ token: "synthetic-plan-token" })
                : "synthetic-api-key",
            },
          )
        ).result();
        const ctx = { errorMessage: result.errorMessage ?? "", code: result.errorCode, status };
        expect(result.stopReason).toBe("error");
        if (plan) {
          expect(fetch).toHaveBeenCalledOnce();
        }
        expect(classifyGooglePlanError(ctx)).toEqual(
          plan ? { reason: "server_error", retryDelaysMs: delays } : undefined,
        );
        if (plan && status === 403) {
          expect(formatGooglePlanError(ctx)).toBe(
            "Google hasn’t finished enabling your Gemini permission.\nWait a few minutes, then try again. You don’t need to sign in again.",
          );
        } else {
          expect(formatGooglePlanError(ctx)).toBeUndefined();
        }
      }
    },
  );

  it("pauses the shared allowance with its reset and no upgrade link", () => {
    const ctx = {
      ...allowance,
      errorMessage: "429: Request cannot be served.; Retry-After: 1051200 seconds",
    };
    expect(classifyGooglePlanError(ctx)).toBe("rate_limit");
    const copy = formatGooglePlanError(ctx);
    expect(copy).toBe(
      "You've used your Google AI Ultra plan allowance for Gemini in OpenClaw. It refreshes in 12 days, 4 hours.\nUntil then, use a Gemini API key and claim the monthly Gemini API credits included with Ultra. Antigravity's limits are separate: https://ai.dev/connect",
    );
    expect(copy).not.toContain("one.google.com");
  });

  it.each([
    "429: Request cannot be served.",
    "429: Request cannot be served.; Retry-After: 30 seconds",
  ])(
    "does not present an absent reset or short default retry as an allowance reset: %s",
    (errorMessage) => {
      expect(formatGooglePlanError({ ...allowance, errorMessage })).toBe(
        "You've used your Google AI Ultra plan allowance for Gemini in OpenClaw.\nUntil then, use a Gemini API key and claim the monthly Gemini API credits included with Ultra. Antigravity's limits are separate: https://ai.dev/connect",
      );
    },
  );

  it("leaves a matching API-key message to generic handling", () => {
    const ctx = {
      status: 429,
      errorMessage: "You've reached your monthly Google AI Ultra allowance in third-party apps.",
    };
    expect(classifyGooglePlanError(ctx)).toBeUndefined();
    expect(formatGooglePlanError(ctx)).toBeUndefined();
  });

  it("sends a plan refusal to Google AI plans and leaves API-key refusals alone", () => {
    const plan = {
      errorMessage:
        'Google Interactions API error HTTP 403: {"error":{"code":"permission_denied","message":"Upgrade at https://one.google.com/ai to use AI Ultra in third-party apps."}}',
    };
    expect(classifyGooglePlanError(plan)).toBe("billing");
    expect(formatGooglePlanError(plan)).toContain(
      "Upgrade to Google AI Ultra: https://ai.dev/ultra",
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
      "Upgrade to Google AI Ultra: https://ai.dev/ultra",
      "Or use a Gemini API key.",
    ]);

    const longestLimit = formatGooglePlanError({
      ...allowance,
      errorMessage: "Your allowance refreshes in 12 days, 23 hours, 59 minutes and 59 seconds.",
    });
    const title = longestLimit?.split("\n")[0] ?? "";
    expect(title).toMatch(
      /^You've used your Google AI Ultra plan allowance for Gemini in OpenClaw\./,
    );
    expect(title.length).toBeLessThanOrEqual(240);
  });
});
