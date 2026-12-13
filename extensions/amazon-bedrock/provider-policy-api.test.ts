// Amazon Bedrock tests cover provider policy api plugin behavior.
import { describe, expect, it } from "vitest";
import { resolveThinkingProfile } from "./provider-policy-api.js";

describe("amazon-bedrock provider-policy-api", () => {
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
