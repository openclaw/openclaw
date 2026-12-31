import { describe, expect, it } from "vitest";
import { readProviderRunFailurePresentation } from "./provider-run-failure-presentation.js";
import {
  formatRunFailurePresentationText,
  readRunFailureCause,
  readRunFailureNotice,
} from "./run-failure-notice.js";

it("keeps only a bounded model, an applicable deadline and allowlisted access codes", () => {
  for (const code of [
    "harness_update_required",
    "api_key_rejected",
    "api_key_expired",
    "free_tier_client_restricted",
    "gateway_credential_missing",
    "gateway_provider_not_in_session",
  ]) {
    const cause = readRunFailureCause({ provider: "fixture", providerErrorCode: code });
    expect(cause).toEqual({ provider: "fixture", code });
    expect(readRunFailureCause(cause)).toEqual(cause);
  }
  const mixed = { provider: "p", code: "api_key_expired", providerErrorCode: "api_key_rejected" };
  expect(readRunFailureCause(mixed)?.code).toBe("api_key_rejected");
  expect(
    readRunFailureCause({
      provider: "fixture",
      model: "x".repeat(121),
      failoverReason: "rate_limit",
      rateLimitResetAt: 9e15,
      providerErrorCode: "private-provider-code",
      providerRuntimeFailureKind: "private-runtime-detail",
      httpStatus: Number.POSITIVE_INFINITY,
    }),
  ).toEqual({ provider: "fixture", failoverReason: "rate_limit" });
  expect(
    readRunFailureCause({ provider: "fixture", failoverReason: "rate_limit", httpStatus: 429 }),
  ).toEqual({ provider: "fixture", failoverReason: "rate_limit" });
  expect(
    readRunFailureCause({
      provider: "fixture",
      model: "test-model",
      failoverReason: "billing",
      rateLimitResetAt: 1_800_000_000_000,
    }),
  ).toEqual({ provider: "fixture", model: "test-model", failoverReason: "billing" });
});

describe("desktop failure detail", () => {
  const readDesktop = (message: unknown) => readRunFailureNotice(message, { audience: "desktop" });
  const message = {
    openclawRunError: {
      runId: "failed-run",
      summary: "Your request couldn't be completed.",
      desktopSummary: "OpenClaw storage is busy. Check its status before retrying.",
    },
  };

  it("keeps the shared summary unless the desktop viewer opts in", () => {
    expect(readRunFailureNotice(message)?.summary).toBe(message.openclawRunError.summary);
    expect(readDesktop(message)?.summary).toBe(message.openclawRunError.desktopSummary);
    expect(readRunFailureNotice(message)?.summaryAsTitle).toBeUndefined();
    expect(readDesktop(message)?.summaryAsTitle).toBe(true);
  });

  it("decodes only the shared provider excerpt for plain-text readers", () => {
    const read = (summary: string, desktopSummary?: string) => {
      const receipt = { openclawRunError: { runId: "failed-run", summary, desktopSummary } };
      expect(readRunFailureNotice(receipt)?.summary).toBe(summary);
      return readDesktop(receipt)?.summary;
    };
    const markdown = String.raw`LLM request rejected: Invalid \[model\] at C\:\\models\\v1\.2\.`;
    const literal = String.raw`LLM request rejected: Invalid [model] at C:\models\v1.2.`;
    expect(read(markdown)).toBe(literal);
    expect(read(literal)).toBe(literal);
    const override = String.raw`Check \\fileserver\share and regex \.`;
    expect(read(markdown, override)).toBe(override);
    expect(read(override)).toBe(override);
  });

  it.each([undefined, "", "  ", 42, {}])("ignores invalid desktop detail %j", (desktopSummary) => {
    const notice = readDesktop({
      openclawRunError: { ...message.openclawRunError, desktopSummary },
    });
    expect(notice?.summary).toBe(message.openclawRunError.summary);
    expect(notice?.summaryAsTitle).toBeUndefined();
  });

  it("does not turn an ordinary message into a failure notice", () => {
    expect(readDesktop({ content: "hello", desktopSummary: "internal detail" })).toBeUndefined();
  });

  it("keeps explicit desktop copy and reads only the public presentation fields", () => {
    const receipt = {
      openclawRunError: {
        ...message.openclawRunError,
        presentation: {
          title: "  The shared title. ",
          description: " Check the latest messages. ",
          recoveries: ["refresh", "invented", "start_new_session", "refresh", 5],
          details: "  Published diagnostic.  ",
          rawError: "do not copy",
        },
      },
    };
    const presentation = readRunFailureNotice(receipt)?.presentation;
    expect(presentation).toEqual({
      title: "The shared title.",
      description: "Check the latest messages.",
      recoveries: ["refresh", "start_new_session"],
      details: "Published diagnostic.",
    });
    expect(readDesktop(receipt)?.presentation?.title).toBe(message.openclawRunError.desktopSummary);
    expect(presentation && formatRunFailurePresentationText(presentation)).toBe(
      "The shared title. Check the latest messages.",
    );
    expect(
      readRunFailureNotice({
        openclawRunError: { ...receipt.openclawRunError, presentation: { title: " " } },
      }),
    ).toEqual({
      runId: message.openclawRunError.runId,
      summary: message.openclawRunError.summary,
    });
  });
});

it("preserves HTTP and access-error precedence over connection diagnostics", () => {
  const facts = { failoverReason: "timeout", providerRuntimeFailureKind: "connection" };
  for (const httpStatus of [502, 504]) {
    const observation = { ...facts, provider: "fixture", httpStatus };
    const cause = readRunFailureCause(observation);
    expect(cause?.httpStatus).toBe(httpStatus);
    expect(readProviderRunFailurePresentation(observation)?.title).toBe(
      "The AI service is having trouble.",
    );
    expect(readProviderRunFailurePresentation(cause)?.title).toBe(
      "The AI service is having trouble.",
    );
  }
  expect(readProviderRunFailurePresentation({ ...facts, code: "api_key_rejected" })?.title).toBe(
    "API key rejected",
  );
});

it("retains a bounded service error status for a saved timeout cause", () => {
  const cause = readRunFailureCause({
    provider: "claude-cli",
    failoverReason: "timeout",
    httpStatus: 500,
  });
  expect(cause?.httpStatus).toBe(500);
  expect(readProviderRunFailurePresentation(cause)?.title).toBe(
    "The AI service is having trouble.",
  );
  const timeout = readRunFailureCause({
    provider: "claude-cli",
    failoverReason: "timeout",
    httpStatus: 408,
  });
  expect(readProviderRunFailurePresentation(timeout)?.title).toBe("The request took too long.");
});

it("keeps guidance for a model that was not found without a callable picker", () => {
  expect(readProviderRunFailurePresentation({ failoverReason: "model_not_found" })).toMatchObject({
    description: expect.stringContaining("Choose another model"),
  });
});

it("offers retry for temporary overload but not for an unavailable route", () => {
  expect(readProviderRunFailurePresentation({ failoverReason: "overloaded" })).toMatchObject({
    recoveries: ["retry", "choose_model"],
  });
  expect(readProviderRunFailurePresentation({ failoverReason: "route_unavailable" })).toEqual({
    title: "Model unavailable",
    description: "The model provider cannot serve the selected model right now.",
    recoveries: ["choose_model"],
  });
});

describe("provider notice presentation", () => {
  const options = {
    names: { provider: "Example Router", model: "Example Large" },
    nowMs: Date.UTC(2026, 11, 4, 15),
    locale: "en-US",
    timeZone: "UTC",
  };

  it("puts a useful reset deadline in the rate-limit explanation, not its heading", () => {
    const facts = {
      provider: "internal-provider-id",
      model: "internal-model-id",
      failoverReason: "rate_limit",
    };
    expect(
      readProviderRunFailurePresentation(
        { ...facts, rateLimitResetAt: Date.UTC(2026, 11, 4, 17) },
        options,
      ),
    ).toEqual({
      title: "Rate limit reached",
      description: "Example Router is limiting requests to Example Large until 5:00 PM UTC.",
      recoveries: ["choose_model"],
    });
    expect(readProviderRunFailurePresentation(facts, { nowMs: options.nowMs })).toEqual({
      title: "Rate limit reached",
      description: "The model provider is limiting requests to the selected model.",
      recoveries: ["choose_model"],
    });
  });

  it("keeps simple sign-in failures inline unless the surface can open the credential owner", () => {
    const cause = { provider: "fixture", failoverReason: "auth" };
    expect(readProviderRunFailurePresentation(cause, options)).toEqual({
      title: "OpenClaw couldn’t sign in to Example Router.",
    });
    expect(
      readProviderRunFailurePresentation(cause, { ...options, openModelsAvailable: () => true }),
    ).toEqual({
      title: "Sign-in failed",
      description: "OpenClaw couldn’t sign in to Example Router.",
      recoveries: ["open_models"],
    });
  });

  it.each([
    [
      { failoverReason: "billing" },
      {
        title: "Billing problem",
        description: "Example Router reported a billing problem with the account OpenClaw uses.",
        recoveries: ["choose_model", "open_models"],
      },
    ],
    [
      { failoverReason: "auth_permanent" },
      {
        title: "Account rejected",
        description: "Example Router isn’t accepting the account OpenClaw uses.",
        recoveries: ["open_models"],
      },
    ],
    [
      { code: "api_key_rejected", failoverReason: "auth" },
      {
        title: "API key rejected",
        description: "Check or replace the key OpenClaw uses.",
        recoveries: ["open_models"],
      },
    ],
    [
      { code: "gateway_provider_not_in_session", failoverReason: "auth" },
      {
        title: "Provider outside this session",
        description:
          "This provider is connected but isn’t included in the current credential gateway session. Add it to that session, then try again.",
        recoveries: ["retry"],
      },
    ],
    [
      { code: "gateway_credential_missing", failoverReason: "auth" },
      {
        title: "Credentials not found",
        description:
          "The credential gateway couldn't find credentials for this model provider. Add or reconnect the provider in your gateway or credential vault, then try again.",
        recoveries: ["retry"],
      },
    ],
    [
      { code: "invalid_provider_content_type" },
      {
        title: "The provider didn't return a model response.",
        description:
          "Its address returned something else, such as a web page. Check the provider's base URL. OpenAI-compatible servers usually need /v1 at the end. If you can't change it, choose another model or ask whoever manages OpenClaw.",
        recoveries: ["retry", "choose_model"],
      },
    ],
    [
      { code: "api_key_expired", failoverReason: "auth" },
      {
        title: "API key expired",
        description: "Create a new key with your model provider and replace the one OpenClaw uses.",
        recoveries: ["open_models"],
      },
    ],
    [
      { code: "free_tier_client_restricted", failoverReason: "auth" },
      {
        title: "Free tier restricted",
        description: "You can use this model’s free tier only in the model provider’s own app.",
        recoveries: ["open_models"],
      },
    ],
  ])("keeps the specific presentation and actions for %j", (cause, expected) => {
    expect(
      readProviderRunFailurePresentation(cause, { ...options, openModelsAvailable: () => true }),
    ).toEqual(expected);
    expect(readProviderRunFailurePresentation(cause, options)?.recoveries ?? []).not.toContain(
      "open_models",
    );
  });
});
