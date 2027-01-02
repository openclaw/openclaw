import { describe, expect, it, vi } from "vitest";
import * as models from "./model-definitions.js";
import { resolveThinkingProfile } from "./provider-policy-api.js";
import { applyXaiRuntimeModelCompat } from "./runtime-model-compat.js";

describe("xai provider thinking policy", () => {
  it.each([
    ["xai", "grok-4.3"],
    ["x-ai", "grok-4.3-latest"],
    ["x-ai", "grok-latest"],
  ])("exposes Grok 4.3 thinking levels for %s/%s", (provider, modelId) => {
    const stamped = applyXaiRuntimeModelCompat({ id: modelId, reasoning: true }).compat
      .supportedReasoningEfforts;
    if (!Array.isArray(stamped)) {
      throw new Error("expected runtime normalization to stamp Grok 4.3 efforts");
    }
    for (const profile of [
      resolveThinkingProfile({ provider, modelId }),
      resolveThinkingProfile({ provider, modelId, compat: { supportedReasoningEfforts: stamped } }),
    ]) {
      expect(profile.defaultLevel).toBe("low");
      expect(profile.levels.map((level) => level.id)).toEqual([
        "off",
        "minimal",
        "low",
        "medium",
        "high",
      ]);
    }
  });

  it.each([
    { modelId: "grok-4.3", aliases: ["grok-4.3-latest"], level: "medium" },
    { modelId: "grok-4.5", aliases: ["grok-4.5-latest", "grok-build-latest"], level: "medium" },
    { modelId: "grok-4.5", aliases: [], level: "xhigh", expected: "high" },
    { modelId: "grok-4.6", aliases: [], level: "xhigh" },
    { modelId: "grok-4.7", aliases: ["grok-4.7-latest"], level: "xhigh" },
  ])("resolves $modelId with catalog default $level", ({ modelId, aliases, level, expected }) => {
    const resolve = models.resolveXaiCatalogEntry;
    using _ = vi.spyOn(models, "resolveXaiCatalogEntry").mockImplementation((id) => {
      const row = resolve(id);
      return row?.id === modelId
        ? { ...row, compat: { ...row.compat, defaultThinkingLevel: level } }
        : row;
    });
    const route = { provider: "xai", modelId, reasoning: true };
    for (const id of [modelId, ...aliases]) {
      expect(resolveThinkingProfile({ ...route, modelId: id }).defaultLevel).toBe(
        expected ?? level,
      );
    }
    for (const id of ["grok-latest", "grok-4.3-preview"]) {
      expect(resolveThinkingProfile({ ...route, modelId: id }).defaultLevel).toBe("low");
    }
    for (const id of ["grok-4.5-0610", "grok-4.6-latest", "grok-4.8"]) {
      expect(resolveThinkingProfile({ ...route, modelId: id }).defaultLevel).toBe("high");
    }
    const compat = { supportedReasoningEfforts: ["none", "high"] };
    expect(resolveThinkingProfile({ ...route, compat })).toEqual({
      levels: [{ id: "off" }, { id: "high" }],
      defaultLevel: "high",
    });
  });

  it.each([["x-ai", "grok-build-latest"]])(
    "uses xAI's high reasoning default for %s/%s",
    (provider, modelId) => {
      const profile = resolveThinkingProfile({
        provider,
        modelId,
      });

      expect(profile).toEqual({
        levels: [{ id: "low" }, { id: "medium" }, { id: "high" }],
        defaultLevel: "high",
      });
    },
  );

  it.each([{ efforts: ["low", "medium", "high", "max"] }, { efforts: ["low", "medium", "high"] }])(
    "keeps the beta default within $efforts",
    ({ efforts }) => {
      const profile = resolveThinkingProfile({
        provider: "xai",
        modelId: "grok-5-beta",
        compat: { supportedReasoningEfforts: efforts },
      });
      expect(profile.defaultLevel).toBe("medium");
      expect(profile.levels.map(({ id }) => id)).toEqual(efforts);
    },
  );

  it.each([["xai", "grok-4.8"]])("exposes xhigh reasoning for %s/%s", (provider, modelId) => {
    expect(resolveThinkingProfile({ provider, modelId })).toEqual({
      levels: [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "xhigh" }],
      defaultLevel: "high",
    });
  });

  it("keeps non-reasoning and non-xai routes off-only", () => {
    expect(
      resolveThinkingProfile({
        provider: "xai",
        modelId: "grok-4-fast-non-reasoning",
        reasoning: false,
      }),
    ).toEqual({ levels: [{ id: "off" }], defaultLevel: "off" });
    expect(
      resolveThinkingProfile({
        provider: "openrouter",
        modelId: "x-ai/grok-4.3",
        reasoning: true,
      }),
    ).toEqual({ levels: [{ id: "off" }], defaultLevel: "off" });
  });

  it.each([
    ["xai", "grok-4.20"],
    ["xai", "grok-4-0709"],
    ["xai", "grok-4.8-fast"],
  ])("does not advertise configurable reasoning for %s/%s", (provider, modelId) => {
    expect(resolveThinkingProfile({ provider, modelId })).toEqual({
      levels: [{ id: "off" }],
      defaultLevel: "off",
    });
  });
});
