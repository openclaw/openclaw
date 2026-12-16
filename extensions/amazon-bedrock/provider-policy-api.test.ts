import { describe, expect, it } from "vitest";
import { resolveModelProfileClasses, resolveThinkingProfile } from "./provider-policy-api.js";

describe("amazon-bedrock provider-policy-api", () => {
  const cacheRoute = {
    provider: "amazon-bedrock",
    modelId: "anthropic.claude-sonnet-5",
    runtime: "embedded",
    task: "chat",
    classes: ["fixture:other"],
  } as const;
  const cacheClass = "openclaw:amazon-bedrock-claude-cache";

  it.each([
    cacheRoute.modelId,
    "anthropic.claude-opus-4.7-v1:0",
    "anthropic.claude-opus-4.8-v1:0",
    "us.anthropic.claude-opus-4.8-v1:0",
    "global.anthropic.claude-opus-5",
    "apac.anthropic.claude-sonnet-4-5-20250929-v1:0",
    "us-gov.anthropic.claude-sonnet-5-5",
  ])("adds the Claude cache class just once for %s", (modelId) => {
    const route = { ...cacheRoute, modelId };
    const classes = [...cacheRoute.classes, cacheClass];
    expect(resolveModelProfileClasses(route)).toEqual(classes);
    expect(resolveModelProfileClasses({ ...route, classes })).toEqual(classes);
  });

  it.each([
    { provider: "amazon-bedrock-custom" },
    { runtime: "cli" },
    { classes: ["openclaw:gpt-5-prompt"] },
    { modelId: "amazon.nova-micro-v1:0" },
    { modelId: "claude-sonnet-5" },
    { modelId: "anthropic.claude-sonnet-5-v1:0/gpt-5.4" },
    { modelId: "anthropic.claude-sonnet-5-v1preview" },
    { modelId: "anthropic.claude-sonnet-5-v123abc" },
    { modelId: "anthropic.claude-sonnet-5-20250929-preview" },
    { catalogCanonicalModelId: "claude-sonnet-5-v1preview" },
    { modelId: "anthropic.claude-opus-4-70" },
    { modelId: "anthropic.claude-opus-4.80-v1:0" },
    { modelId: "anthropic.claude-opus-4..8-v1:0" },
    { modelId: "us.anthropic.claude-opus-4.8.v1:0" },
    { modelId: "anthropic.claude-3-7-sonnet-20250219-v1:0" },
    { modelId: "deployment", catalogCanonicalModelId: "claude-sonnet-5" },
    { catalogCanonicalModelId: "claude-3-7-sonnet-20250219" },
    { catalogCanonicalModelId: "" },
    {
      modelId: "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/production",
      catalogCanonicalModelId: "claude-sonnet-5",
    },
  ])("leaves unrelated, ambiguous and indirect routes alone %j", (overrides) => {
    expect(resolveModelProfileClasses({ ...cacheRoute, ...overrides })).toBeUndefined();
  });

  it("exposes adaptive thinking for Bedrock Claude 4.6 before runtime registration", () => {
    const profile = resolveThinkingProfile({
      provider: "amazon-bedrock",
      modelId: "amazon-bedrock/global.anthropic.claude-opus-4-6-v1",
    });

    expect(profile?.levels.map((level) => level.id)).toEqual([
      "off",
      "minimal",
      "low",
      "medium",
      "high",
      "adaptive",
      "max",
    ]);
    expect(profile?.defaultLevel).toBe("adaptive");
  });

  it("offers only the five always-on Ergo efforts", () => {
    const profile = resolveThinkingProfile({
      provider: "amazon-bedrock",
      modelId: "amazon-bedrock/global.amazon.ergo-1.0",
    });
    expect(profile?.levels.map(({ id }) => id)).toEqual(["low", "medium", "high", "xhigh", "max"]);
  });

  it("offers Bedrock Claude Sonnet 4.6 its native max effort", () => {
    const profile = resolveThinkingProfile({
      provider: "amazon-bedrock",
      modelId: "amazon-bedrock/global.anthropic.claude-sonnet-4-6",
    });

    expect(profile?.levels.map((level) => level.id)).toEqual([
      "off",
      "minimal",
      "low",
      "medium",
      "high",
      "adaptive",
      "max",
    ]);
  });

  it.each(["global.anthropic.claude-opus-4-70"])(
    "does not treat numeric Opus version prefixes as supported models: %s",
    (modelId) => {
      const profile = resolveThinkingProfile({ provider: "amazon-bedrock", modelId });

      expect(profile?.levels.map((level) => level.id)).toEqual([
        "off",
        "minimal",
        "low",
        "medium",
        "high",
      ]);
      expect(profile?.defaultLevel).toBeUndefined();
    },
  );

  it.each([
    {
      canonicalModelId: "claude-fable-5",
      defaultLevel: "medium",
      preservesCatalogOptOut: true,
    },
    {
      canonicalModelId: "claude-mythos-5",
      defaultLevel: "high",
      preservesCatalogOptOut: true,
    },
    {
      canonicalModelId: "claude-opus-4-8",
      defaultLevel: "off",
      preservesCatalogOptOut: false,
    },
  ])(
    "resolves $canonicalModelId deployment aliases from canonical metadata",
    ({ canonicalModelId, defaultLevel, preservesCatalogOptOut }) => {
      const profile = resolveThinkingProfile({
        provider: "amazon-bedrock",
        modelId: "production-claude",
        params: { canonicalModelId },
      });

      expect(profile?.defaultLevel).toBe(defaultLevel);
      expect(profile?.levels.map((level) => level.id)).toContain("max");
      expect(profile?.preserveWhenCatalogReasoningFalse === true).toBe(preservesCatalogOptOut);
    },
  );

  it("ignores unrelated providers", () => {
    expect(
      resolveThinkingProfile({ provider: "anthropic", modelId: "claude-opus-4-6" }),
    ).toBeNull();
  });
});
