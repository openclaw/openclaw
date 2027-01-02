import { describe, expect, it } from "vitest";
import { resolveXaiForwardCompatModel, resolveXaiTransport, XAI_BASE_URL } from "./api.js";

describe("xai api helpers", () => {
  it.each(["https://api.x.ai/v1", "https://api.grok.com/v1"])(
    "routes native %s through Responses",
    (baseUrl) => {
      expect(
        resolveXaiTransport({
          provider: "custom-xai",
          api: "openai-completions",
          baseUrl,
        }),
      ).toEqual({
        api: "openai-responses",
        baseUrl,
      });
    },
  );

  it.each([
    ["xai", "openai-completions"],
    ["x-ai", "openai-responses"],
  ])("keeps default-route xAI transport for %s with %s", (provider, api) => {
    expect(
      resolveXaiTransport({
        provider,
        api,
      }),
    ).toEqual({
      api: "openai-responses",
      baseUrl: XAI_BASE_URL,
    });
  });

  it.each(["openai-completions", "openai-responses"])(
    "preserves explicit foreign proxy routing for %s",
    (api) => {
      expect(
        resolveXaiTransport({
          provider: "x-ai",
          api,
          baseUrl: "https://proxy.example.test/v1",
        }),
      ).toBeUndefined();
    },
  );

  it.each([
    {
      provider: "xai",
      modelId: "grok-4.5",
      cost: { input: 2, output: 6, cacheRead: 0.3, cacheWrite: 0 },
    },
    {
      provider: "xai",
      modelId: "grok-fixture-next",
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    },
  ])(
    "resolves materialized $provider/$modelId with its own known or unknown pricing",
    ({ provider, modelId, cost }) => {
      const model = resolveXaiForwardCompatModel({
        providerId: "xai",
        ctx: {
          provider,
          modelId,
          modelRegistry: { find: () => null } as never,
          providerConfig: { baseUrl: "", models: [] },
        },
      });

      expect(model?.baseUrl).toBe(XAI_BASE_URL);
      expect(model?.reasoning).toBe(true);
      expect(model?.cost).toEqual(cost);
    },
  );
});
