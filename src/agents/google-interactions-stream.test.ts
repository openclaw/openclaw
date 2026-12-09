import type { Model } from "@openclaw/ai/types";
import { afterEach, describe, expect, it, vi } from "vitest";
import { configureAiTransportHost } from "../../packages/ai/src/host.js";
import {
  streamGoogleInteractions,
  streamSimpleGoogleInteractions,
} from "../../packages/ai/src/providers/google-interactions.js";
import { classifyFailoverSignalCore } from "./failover/classify-core.js";
import { shouldRetryFailoverSignal } from "./failover/retry-evidence.js";
import { makeProviderModelFixture } from "./test-helpers/provider-model-fixture.js";

describe("Google Interactions stream recovery", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    configureAiTransportHost({});
  });

  it.each([
    {
      quotaId: "PlanTokensPerMonth",
      perUserQuota: true,
      retryable: false,
      padding: 0,
      encoding: "json",
    },
    {
      quotaId: "PlanTokensPer30Days",
      perUserQuota: true,
      retryable: false,
      padding: 0,
      encoding: "json",
    },
    {
      quotaId: "PlanTokensPerMonth",
      perUserQuota: true,
      retryable: false,
      padding: 5000,
      encoding: "json",
    },
    {
      quotaId: "PlanTokensPerMonth",
      perUserQuota: true,
      retryable: false,
      padding: 0,
      encoding: "array",
    },
    {
      quotaId: "PlanTokensPerMonth",
      perUserQuota: true,
      retryable: false,
      padding: 0,
      encoding: "sse",
    },
    {
      quotaId: "GenerateRequestsPerMinutePerUser",
      perUserQuota: true,
      retryable: true,
      padding: 0,
      encoding: "json",
    },
    {
      quotaId: "PlanTokensPerMonth",
      perUserQuota: false,
      retryable: true,
      padding: 0,
      encoding: "json",
    },
  ])(
    "keeps $quotaId retry policy on its billing route (plan: $perUserQuota, padding: $padding, $encoding)",
    async ({ quotaId, perUserQuota, retryable, padding, encoding }) => {
      const model: Model<"google-interactions"> = makeProviderModelFixture({
        id: "gemini-4-carbon",
        api: "google-interactions",
        provider: "google",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      });
      const fetch = vi.fn(async () => {
        const body = {
          error: {
            code: 429,
            status: "RESOURCE_EXHAUSTED",
            message: `Request cannot be served.${" ".repeat(padding)}`,
            details: [
              {
                "@type": "type.googleapis.com/google.rpc.QuotaFailure",
                violations: [{ quotaId }],
              },
              { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "1s" },
            ],
          },
        };
        return new Response(
          encoding === "sse"
            ? `event: error\ndata: ${JSON.stringify(body)}\n\n`
            : JSON.stringify(encoding === "array" ? [body] : body),
          { status: 429 },
        );
      });
      vi.stubGlobal("fetch", fetch);
      const result = await streamGoogleInteractions(
        model,
        { messages: [{ role: "user", content: "Hello", timestamp: 0 }] },
        { apiKey: "synthetic-token", perUserQuota },
      ).result();
      const signal = {
        message: result.errorMessage,
        code: result.errorCode,
        errorType: result.errorType,
        provider: result.provider,
      };
      const classification = classifyFailoverSignalCore(signal);
      expect(shouldRetryFailoverSignal({ classification, signal })).toBe(retryable);
      expect(classification).toEqual({
        kind: "reason",
        reason: "rate_limit",
        ...(!retryable ? { sameModelRetry: false } : {}),
      });
      expect(result.retryAfterMs).toBe(1000);
      expect(fetch).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["EOF", "[DONE]"])(
    "keeps partial replies retryable after %s without completion",
    async (ending) => {
      const model: Model<"google-interactions"> = makeProviderModelFixture({
        id: "gemini-3-flash-preview",
        name: "Gemini 3 Flash",
        api: "google-interactions",
        provider: "google",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        contextWindow: 128_000,
        maxTokens: 8_192,
      });
      const payload =
        'data: {"event_type":"step.delta","delta":{"type":"text","text":"Partial reply"}}\n\n' +
        (ending === "[DONE]" ? "data: [DONE]\n\n" : "");
      configureAiTransportHost({});
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () =>
            new Response(payload, {
              headers: { "Content-Type": "text/event-stream" },
            }),
        ),
      );

      const result = await streamSimpleGoogleInteractions(
        model,
        {
          messages: [{ role: "user", content: "Hello", timestamp: 0 }],
        },
        { apiKey: "test-key" },
      ).result();

      expect(result.stopReason).toBe("error");
      expect(result.content).toEqual([{ type: "text", text: "Partial reply" }]);
      const signal = {
        provider: result.provider,
        message: result.errorMessage,
        code: result.errorCode,
        errorType: result.errorType,
      };
      const classification = classifyFailoverSignalCore(signal);
      expect({
        classification,
        retryable: shouldRetryFailoverSignal({ classification, signal }),
      }).toEqual({
        classification: { kind: "reason", reason: "timeout" },
        retryable: true,
      });
      expect(result).toMatchObject({
        errorCode: "STREAM_INCOMPLETE",
        errorType: "google_incomplete_stream",
      });
    },
  );
});
