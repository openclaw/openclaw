import { afterEach, describe, expect, it, vi } from "vitest";
import { configureAiTransportHost, getAiTransportHost } from "../host.js";
import { makeOpenAIProviderModel } from "./openai-provider.test-support.js";
import { streamSimpleOpenAIResponses } from "./openai-responses.js";

const host = getAiTransportHost();
afterEach(() => configureAiTransportHost(host));

describe.each([false, true])("Responses SDK provider failures (proxy=%s)", (proxy) => {
  it.each([
    { status: 429, code: "rate_limit_exceeded", message: "Token rate limit exceeded" },
    { status: 503, code: "server_error", message: "Temporarily unavailable" },
    { status: 502, message: "empty error response body" },
    { status: 200, message: "HTTP 200 with an empty stream" },
    { code: "ETIMEDOUT", message: "Connection timed out before any response" },
    { code: "ECONNRESET", message: "Connection closed before any response" },
  ])("preserves $message through the real SDK", async ({ status, code, message }) => {
    const upstream = vi.fn<typeof fetch>(async () => {
      if (status === undefined) {
        throw Object.assign(new Error(message), { code });
      }
      return new Response(
        status === 200 || status === 502
          ? status === 200
            ? ""
            : null
          : JSON.stringify({
              error: {
                code,
                message: `${message} https://fixture.invalid/?token=synthetic-credential-value`,
              },
            }),
        {
          status,
          headers: {
            "content-type": status === 200 ? "text/event-stream" : "application/json",
            "x-request-id": "req_sdk",
          },
        },
      );
    });
    const forward = vi.fn<typeof fetch>(async (input, init) => {
      expect(input instanceof Request ? input.url : String(input)).toBe(
        "https://proxy.example/v1/responses",
      );
      return upstream("https://api.openai.com/v1/responses", init);
    });
    configureAiTransportHost({ ...host, buildModelFetch: () => (proxy ? forward : upstream) });
    const model = makeOpenAIProviderModel("openai-responses", {
      id: "fixture",
      provider: proxy ? "fixture-proxy" : "openai",
      baseUrl: proxy ? "https://proxy.example/v1" : "https://api.openai.com/v1",
    });
    const result = await streamSimpleOpenAIResponses(
      model,
      { messages: [] },
      {
        apiKey: "fixture-key",
      },
    ).result();
    expect(result).toMatchObject({
      stopReason: "error",
      provider: model.provider,
      model: model.id,
    });
    expect(result.errorMessage).toContain(code === "ETIMEDOUT" ? "Request timed out." : message);
    if (status !== undefined) {
      expect(result.errorMessage).toContain(String(status));
      expect(result.errorMessage).toContain("request ID: req_sdk");
    }
    if (code && code !== "ETIMEDOUT") {
      expect(result.errorCode).toBe(code);
    }
    expect(JSON.stringify(result)).not.toContain("synthetic-credential-value");
    expect(upstream).toHaveBeenCalledOnce();
    expect(forward).toHaveBeenCalledTimes(proxy ? 1 : 0);
  });
});
