import type { ModelProviderConfig } from "openclaw/plugin-sdk/provider-model-types";
import { describe, expect, it } from "vitest";
import { normalizeConfig } from "./provider-policy-api.js";

describe("deepinfra provider policy public artifact", () => {
  it.each([
    "https://api.deepinfra.com/v1/openai",
    "https://proxy.example.test/inference/v1/openai/",
  ])("preserves the DeepInfra mid-path /v1 endpoint at %s", (baseUrl) => {
    const providerConfig: ModelProviderConfig = {
      baseUrl,
      api: "openai-completions",
      models: [],
    };

    const normalized = normalizeConfig({ provider: "deepinfra", providerConfig });

    expect(normalized).toBe(providerConfig);
    expect(normalized.baseUrl).toBe(baseUrl);
    expect(normalized.baseUrl).not.toMatch(/\/v1\/openai\/v1$/);
  });
});
