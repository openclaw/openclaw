import type { ProviderDefaultThinkingPolicyContext } from "openclaw/plugin-sdk/plugin-entry";
import { describe, expect, it } from "vitest";
import { resolveThinkingProfile, resolveZaiReasoningEffort } from "./provider-policy-api.js";

describe("zai provider thinking policy", () => {
  it.each(["glm-5-turbo", "glm-5v-turbo", "glm-5.1"])(
    "retains the binary offer for %s and accepts only available requests",
    (modelId) => {
      const ctx = { provider: "zai", modelId, modelProfileDefaultThinkingLevel: "low" as const };
      expect(resolveThinkingProfile(ctx)).toEqual({
        levels: [
          { id: "off", label: "off" },
          { id: "low", label: "on" },
        ],
        defaultLevel: "off",
        requestedDefaultLevel: "low",
      });
      for (const override of [
        { modelId: modelId + "-preview" },
        { provider: "other" },
        { thinkingLevelMap: { low: null } },
        { modelProfileDefaultThinkingLevel: "high" as const },
        { modelProfileDefaultThinkingLevel: "off" as const, thinkingLevelMap: { off: null } },
      ]) {
        expect(resolveThinkingProfile({ ...ctx, ...override })).not.toHaveProperty(
          "requestedDefaultLevel",
        );
      }
    },
  );

  const selected: ProviderDefaultThinkingPolicyContext = {
    provider: "zai",
    modelId: "glm-5.3",
    reasoning: true,
    modelProfileDefaultThinkingLevel: "max",
  };
  const defaults: Array<{
    name: string;
    context: ProviderDefaultThinkingPolicyContext;
    requested?: "low" | "max";
  }> = [
    { name: "authored max", context: selected, requested: "max" },
    {
      name: "alternate low",
      context: { ...selected, modelProfileDefaultThinkingLevel: "low" },
      requested: "low",
    },
    {
      name: "no prepared default",
      context: { ...selected, modelProfileDefaultThinkingLevel: undefined },
    },
    { name: "reasoning disabled", context: { ...selected, reasoning: false }, requested: "max" },
    {
      name: "reasoning unreported",
      context: { ...selected, reasoning: undefined },
      requested: "max",
    },
    {
      name: "max unavailable",
      context: { ...selected, thinkingLevelMap: { max: null } },
      requested: "max",
    },
    { name: "preview sibling", context: { ...selected, modelId: "glm-5.3-preview" } },
    { name: "unlisted Flash sibling", context: { ...selected, modelId: "glm-5.3-flash-preview" } },
    { name: "provider alias", context: { ...selected, provider: "z.ai" }, requested: "max" },
  ];

  it.each(defaults)("preserves the provider offer with $name", ({ context, requested }) => {
    const profile = resolveThinkingProfile(context);
    expect(profile).toMatchObject({
      levels: [
        { id: "low", label: "low" },
        { id: "high", label: "high" },
        { id: "max", label: "max" },
      ],
      defaultLevel: "max",
    });
    if (requested === undefined) {
      expect(profile).not.toHaveProperty("requestedDefaultLevel");
    } else {
      expect(profile.requestedDefaultLevel).toBe(requested);
    }
  });

  it.each(["glm-5.3-flash", "glm-5.3-flashx", "glm-5.3-flashx-legal"])(
    "admits %s without overriding the native filtered ladder",
    (modelId) => {
      const context = { ...selected, modelId };
      expect(resolveThinkingProfile(context).requestedDefaultLevel).toBe("max");
      const restricted = { ...context, thinkingLevelMap: { max: null } };
      expect(resolveThinkingProfile(restricted)).not.toHaveProperty("requestedDefaultLevel");
      expect(
        resolveThinkingProfile({ ...restricted, modelProfileDefaultThinkingLevel: "low" })
          .requestedDefaultLevel,
      ).toBe("low");
    },
  );

  it.each(["glm-5.3-flash-preview", " GLM-5.3-FLASH ", "glm-5.3-flashx-legal-v2"])(
    "keeps %s on the unprepared family policy",
    (modelId) => {
      const profile = resolveThinkingProfile({
        ...selected,
        modelId,
        modelProfileDefaultThinkingLevel: "low",
      });
      expect(profile.defaultLevel).toBe("max");
      expect(profile).not.toHaveProperty("requestedDefaultLevel");
    },
  );

  it("exposes GLM 5.3 effort levels for preview models", () => {
    expect(resolveThinkingProfile({ provider: "zai", modelId: "glm-5.3-preview" })).toEqual({
      levels: [
        { id: "low", label: "low" },
        { id: "high", label: "high" },
        { id: "max", label: "max" },
      ],
      defaultLevel: "max",
    });
  });

  it("exposes full GLM 5.2 levels for Flash", () => {
    expect(resolveThinkingProfile({ provider: "zai", modelId: "glm-5.2-flash" })).toEqual({
      levels: [
        { id: "off", label: "off" },
        { id: "low", label: "low" },
        { id: "high", label: "high" },
        { id: "max", label: "max" },
      ],
      defaultLevel: "off",
    });
  });

  it.each([
    { modelId: "glm-5.2", level: "off", requested: "off" },
    { modelId: " GLM-5.2 ", level: "low", requested: "low" },
    { modelId: "glm-5.2", level: undefined, requested: undefined },
    { modelId: "glm-5.2-flash", level: "low", requested: undefined },
    { modelId: "glm-5.2-preview", level: "low", requested: undefined },
  ] as const)(
    "offers the prepared GLM 5.2 intent for $modelId/$level",
    ({ modelId, level, requested }) => {
      const profile = resolveThinkingProfile({
        provider: "zai",
        modelId,
        modelProfileDefaultThinkingLevel: level,
      });
      expect(profile).toMatchObject({
        levels: [
          { id: "off", label: "off" },
          { id: "low", label: "low" },
          { id: "high", label: "high" },
          { id: "max", label: "max" },
        ],
        defaultLevel: "off",
      });
      if (requested === undefined) {
        expect(profile).not.toHaveProperty("requestedDefaultLevel");
      } else {
        expect(profile.requestedDefaultLevel).toBe(requested);
      }
    },
  );

  it.each([
    ["glm-5.3", "minimal", "low"],
    ["glm-5.3", "medium", "high"],
    ["glm-5.3", "adaptive", "max"],
    ["glm-5.3", "xhigh", "max"],
    ["glm-5.2", "low", "high"],
    ["glm-5.2", "off", undefined],
    ["glm-5.2", "max", "max"],
  ] as const)("maps %s %s to reasoning effort %s", (modelId, level, expected) => {
    expect(resolveZaiReasoningEffort(modelId, level)).toBe(expected);
  });
});
