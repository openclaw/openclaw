import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configureAiTransportHost } from "../host.js";
import type { Context, Model } from "../types.js";
import { streamGoogleInteractions, streamSimpleGoogleInteractions } from "./google-interactions.js";
import { makeProviderModel } from "./provider-model.test-support.js";

const completedSse = (params?: {
  status?: string;
  usage?: Record<string, number> | null;
}): string =>
  `data: ${JSON.stringify({
    event_type: "interaction.completed",
    interaction: {
      status: params?.status ?? "completed",
      ...(params?.usage === null
        ? {}
        : {
            usage: params?.usage ?? {
              total_input_tokens: 1,
              total_output_tokens: 1,
              total_tokens: 2,
            },
          }),
    },
  })}\n\n`;

function makeInteractionsModel(provider = "google"): Model<"google-interactions"> {
  return makeProviderModel("google-interactions", provider, "gemini-3-flash-preview", {
    name: "Gemini 3 Flash",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    reasoning: false,
  });
}

function sseResponse(body: BodyInit): Response {
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

function mockSse(body: BodyInit): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => sseResponse(body)),
  );
}

function requestJson(body: BodyInit | null | undefined): unknown {
  if (typeof body !== "string") {
    throw new Error("expected a JSON string request body");
  }
  return JSON.parse(body);
}

describe("Google Interactions plan auth and allowance", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.unstubAllEnvs();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
    configureAiTransportHost({});
  });

  const basicContext: Context = {
    messages: [{ role: "user", content: "Hello", timestamp: 0 }],
  };

  it("sends plan requests without API billing or device headers and reports zero billed cost", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => sseResponse(completedSse()));
    vi.stubGlobal("fetch", fetchMock);
    const buildModelFetch = vi.fn(
      (_model: Model, _timeoutMs?: number, _options?: unknown) => fetchMock,
    );
    configureAiTransportHost({
      buildModelFetch,
      resolveProviderRequestHeaders: () => ({
        "X-Goog-User-Project": "host-project",
        DPoP: "host-proof",
      }),
    });
    const model = {
      ...makeInteractionsModel(),
      cost: { input: 10, output: 20, cacheRead: 5, cacheWrite: 5 },
      headers: { "X-Goog-Api-Key": "model-key", "x-GOOG-user-project": "model-project" },
    };
    // The Google wrapper passes perUserQuota through the simple options bag.
    const options = {
      apiKey: "plan-token",
      perUserQuota: true,
      headers: { dPoP: "option-proof", "X-Trace": "keep" },
    };
    const result = await streamSimpleGoogleInteractions(model, basicContext, options).result();
    expect(result.stopReason).toBe("stop");
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://generativelanguage.googleapis.com/v1beta/interactions:createPerUserQuota",
    );
    const headers = new Headers(fetchMock.mock.calls[0]?.[1]?.headers);
    expect(headers.get("authorization")).toBe("Bearer plan-token");
    expect(headers.get("content-type")).toBe("application/json");
    expect(headers.get("user-agent")).toMatch(/^openclaw\/\S+$/);
    expect(headers.get("x-trace")).toBe("keep");
    for (const name of ["x-goog-api-key", "x-goog-user-project", "dpop"]) {
      expect(headers.has(name)).toBe(false);
    }
    expect(requestJson(fetchMock.mock.calls[0]?.[1]?.body)).toMatchObject({
      store: false,
      stream: true,
    });
    expect(buildModelFetch.mock.calls[0]).toEqual([
      expect.objectContaining({ id: model.id }),
      3_600_000,
      { sanitizeSse: true },
    ]);
    expect(result.usage.cost).toMatchObject({ total: 0, totalOrigin: "provider-billed" });
  });

  it.each([
    { timeoutMs: 1234, modelTimeoutMs: 5678, expected: 1234 },
    { timeoutMs: undefined, modelTimeoutMs: 5678, expected: 5678 },
  ])(
    "retains configured plan request timeouts ($expected)",
    async ({ timeoutMs, modelTimeoutMs, expected }) => {
      const buildModelFetch = vi.fn((_model: Model, _timeoutMs?: number) => globalThis.fetch);
      mockSse(completedSse());
      configureAiTransportHost({
        buildModelFetch,
        resolveModelRequestTimeoutMs: () => modelTimeoutMs,
      });
      await streamGoogleInteractions(makeInteractionsModel(), basicContext, {
        apiKey: "plan-token",
        perUserQuota: true,
        timeoutMs,
      }).result();
      expect(buildModelFetch.mock.calls[0]?.[1]).toBe(expected);
    },
  );

  it("preserves failed response status, body and Retry-After for host cooldown", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response("burst limit", {
            status: 429,
            headers: { "Retry-After": "60" },
          }),
      ),
    );
    const result = await streamGoogleInteractions(makeInteractionsModel(), basicContext, {
      apiKey: "plan-token",
      perUserQuota: true,
    }).result();
    expect(result.errorMessage).toContain("HTTP 429: burst limit");
    expect(result.errorMessage).toContain("Retry-After: 60 seconds");
    expect(result.retryAfterMs).toBe(60_000);
  });

  it.each([
    {
      details: [
        {
          "@type": "type.googleapis.com/google.rpc.ErrorInfo",
          reason: "RATE_LIMIT_EXCEEDED",
          metadata: { quota_limit: "PlanTokensPerMonth" },
        },
      ],
      message: "Request cannot be served.",
      allowance: true,
    },
    {
      details: [
        {
          "@type": "type.googleapis.com/google.rpc.ErrorInfo",
          reason: "MONTHLY_ALLOWANCE_EXHAUSTED",
        },
      ],
      message: "Request cannot be served.",
      allowance: true,
    },
    {
      details: [
        {
          "@type": "type.googleapis.com/google.rpc.QuotaFailure",
          violations: [{ quotaMetric: "generativelanguage.googleapis.com/plan_tokens_per_month" }],
        },
      ],
      message: "Request cannot be served.",
      allowance: true,
    },
    {
      details: [
        {
          "@type": "type.googleapis.com/google.rpc.QuotaFailure",
          violations: [{ quotaId: "GenerateRequestsPerMinutePerUser" }],
        },
      ],
      message: "Your monthly allowance is available, but requests are too frequent.",
      allowance: false,
    },
    {
      details: [],
      message: "You've reached your monthly Google AI Ultra allowance in third-party apps.",
      allowance: true,
    },
    {
      details: [],
      message: "Too many requests.",
      allowance: false,
    },
  ])("classifies structured plan quotas: %j", async ({ details, message, allowance }) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ error: { code: 429, message, details } }, { status: 429 })),
    );
    const result = await streamGoogleInteractions(makeInteractionsModel(), basicContext, {
      apiKey: "synthetic-plan-token",
      perUserQuota: true,
    }).result();
    expect(result.stopReason).toBe("error");
    expect(result.errorCode).toBe(allowance ? "google_plan_allowance_exhausted" : "429");
    expect(result.errorType).toBe(allowance ? "usage_limit_reached" : undefined);
    expect(result.retryAfterMs).toBeUndefined();
  });

  it.each([
    { quotaValue: 0, quotaId: "PlanTokensPerMonth" },
    { quotaValue: "0", quotaId: "GenerateRequestsPerMinutePerUser" },
  ])("keeps zero quota distinct from spent allowance: %j", async ({ quotaValue, quotaId }) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json(
          {
            error: {
              code: 429,
              message: "Request cannot be served.",
              details: [
                {
                  "@type": "type.googleapis.com/google.rpc.ErrorInfo",
                  metadata: { quota_limit: "PlanTokensPerMonth" },
                },
                {
                  "@type": "type.googleapis.com/google.rpc.QuotaFailure",
                  violations: [{ quotaId: "PlanTokensPerMonth" }, { quotaId, quotaValue }],
                },
              ],
            },
          },
          { status: 429 },
        ),
      ),
    );
    for (const perUserQuota of [true, false]) {
      const result = await streamGoogleInteractions(makeInteractionsModel(), basicContext, {
        apiKey: "synthetic-token",
        perUserQuota,
      }).result();
      expect(result.stopReason).toBe("error");
      expect(result.errorCode).toBe(perUserQuota ? "google_plan_not_on_plan" : "429");
      expect(result.errorType).toBeUndefined();
    }
  });

  it.each([
    {
      code: "invalid_request",
      message: "Model gemini-3-flash-preview is not supported for per-user quota requests.",
    },
    { code: "failed_precondition", message: "User location is not supported for the API use." },
    { code: "invalid_request", message: "Unknown request parameter." },
  ])("does not relabel API-key errors as plan refusals: %j", async (error) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ error }, { status: 400 })),
    );
    const result = await streamGoogleInteractions(makeInteractionsModel(), basicContext, {
      apiKey: "synthetic-api-key",
    }).result();
    expect(result.stopReason).toBe("error");
    expect(result.errorCode).toBe("400");
    expect(result.errorType).toBeUndefined();
  });
});
