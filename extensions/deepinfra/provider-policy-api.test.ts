import type { ModelProviderConfig } from "openclaw/plugin-sdk/provider-model-types";
import { describe, expect, it } from "vitest";
import { normalizeConfig, resolveModelProfileClasses } from "./provider-policy-api.js";

describe("deepinfra provider policy public artifact", () => {
  it("preserves unrelated classes and returns the registered cache class once", () => {
    const ctx = {
      provider: "deepinfra",
      modelId: "ANTHROPIC/claude-sonnet-4-6",
      task: "chat",
      runtime: "embedded",
      classes: ["other"],
    } as const;
    const classes = ["other", "openclaw:deepinfra-anthropic"];
    expect(resolveModelProfileClasses(ctx)).toEqual(classes);
    expect(resolveModelProfileClasses({ ...ctx, classes })).toBe(classes);
    expect(resolveModelProfileClasses({ ...ctx, provider: "proxy" })).toBeUndefined();
    expect(resolveModelProfileClasses({ ...ctx, runtime: "external" })).toBeUndefined();
  });

  it("preserves the DeepInfra mid-path /v1 baseUrl without appending another /v1", () => {
    const providerConfig: ModelProviderConfig = {
      baseUrl: "https://api.deepinfra.com/v1/openai",
      api: "openai-completions",
      models: [],
    };

    const normalized = normalizeConfig({ provider: "deepinfra", providerConfig });

    expect(normalized.baseUrl).toBe("https://api.deepinfra.com/v1/openai");
    expect(normalized.baseUrl).not.toMatch(/\/v1\/openai\/v1$/);
  });
});
