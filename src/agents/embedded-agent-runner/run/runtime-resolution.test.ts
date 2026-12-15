import { describe, expect, it, vi } from "vitest";
import * as providerThinking from "../../../plugins/provider-thinking.js";
import { prepareCandidateModelProfile } from "../../model-profile-selection.js";
import {
  prepareProfileOwnedThinkingRow,
  prepareThinkingProfileFixture,
} from "../../model-profile-thinking.test-support.js";
import {
  resolveInitialThinkLevel,
  resolveRequestStreamTransportOverrides,
} from "./runtime-resolution.js";

vi.mock("../../../plugins/provider-manifest-defaults.generated.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../../plugins/provider-manifest-defaults.generated.js")
  >()),
  PROVIDER_MANIFEST_MODEL_DEFAULTS: [
    {
      profileId: "fixture/catalog-default",
      pluginId: "fixture",
      providerCatalogEntry: "catalog.ts",
      provider: "fixture",
      model: "model",
      defaultThinkingLevel: "medium",
    },
  ],
}));

describe("resolveRequestStreamTransportOverrides", () => {
  it("keeps an empty request stream parameter record on the implicit runtime route", () => {
    expect(resolveRequestStreamTransportOverrides({})).toBeUndefined();
  });
});

describe("resolveInitialThinkLevel", () => {
  it.each(["low", "high"] as const)(
    "uses the marked row's prepared %s intent while retaining explicit overrides",
    (level) => {
      const model = prepareProfileOwnedThinkingRow({ thinkingLevelMap: { high: null } });
      const preparedModelProfile = prepareThinkingProfileFixture({
        provider: model.provider,
        modelId: model.id,
        wireModelId: model.id,
        level,
      });
      using owner = vi.spyOn(providerThinking, "resolveEffectiveThinkingProfile");
      const input = {
        provider: model.provider,
        modelId: model.id,
        model,
        agentRuntime: "openclaw",
        preparedModelProfile,
      };
      expect(resolveInitialThinkLevel(input)).toBe(level === "high" ? "medium" : "low");
      expect(resolveInitialThinkLevel({ ...input, requested: "high" })).toBe("high");
      expect(
        resolveInitialThinkLevel({
          ...input,
          config: { agents: { defaults: { thinkingDefault: "low" } } },
        }),
      ).toBe("low");
      expect(owner).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["the selected size class", 25_000_000_000, undefined, undefined, "max"],
    ["an explicit request", 25_000_000_000, "low", undefined, "low"],
    ["a configured default", 25_000_000_000, undefined, "low", "low"],
    ["a different size class", 70_000_000_000, undefined, undefined, "off"],
    ["a missing size", undefined, undefined, undefined, "off"],
  ] as const)(
    "resolves the standalone GLM-5.2 level with %s",
    (_name, parameterCount, requested, thinkingDefault, expected) => {
      const provider = "zai";
      const modelId = "glm-5.2";
      const model = { id: modelId, reasoning: true, parameterCount: 25_000_000_000 };
      const modelProfile = "openclaw/zai-glm-5-3";
      const config = { agents: { defaults: { modelProfile, thinkingDefault } } };
      const preparedModelProfile = prepareCandidateModelProfile({
        config,
        provider,
        modelId,
        wireModelId: model.id,
        selectedModel: model,
        runtime: "openclaw",
      });
      expect(preparedModelProfile.modelProfile.resolved).toMatchObject({
        profileId: modelProfile,
        selection: { source: "defaults-explicit" },
        context: { runtime: "embedded", modelSizeClass: "medium" },
      });
      expect(
        resolveInitialThinkLevel({
          config,
          provider,
          modelId,
          model: { ...model, parameterCount },
          agentRuntime: "openclaw",
          preparedModelProfile,
          requested,
        }),
      ).toBe(expected);
    },
  );

  it("uses the admitted wire row and its map for the implicit profile default", () => {
    const provider = "runtime-fixture";
    const modelId = "logical-model";
    const model = {
      id: "wire-deployment",
      reasoning: true,
      params: { canonicalModelId: " backing-model " },
    };
    const preparedModelProfile = prepareThinkingProfileFixture({
      provider,
      modelId,
      wireModelId: model.id,
      catalogCanonicalModelId: model.params.canonicalModelId,
      level: "high",
    });
    using owner = vi
      .spyOn(providerThinking, "resolveEffectiveThinkingProfile")
      .mockImplementation(({ context }) => ({
        levels: [{ id: "low" }, { id: "medium" }, { id: "high" }],
        defaultLevel: context.modelProfileDefaultThinkingLevel ?? "low",
        requestedDefaultLevel: context.modelProfileDefaultThinkingLevel,
      }));
    const input = { provider, modelId, model, agentRuntime: "openclaw", preparedModelProfile };

    expect(resolveInitialThinkLevel(input)).toBe("high");
    expect(owner).toHaveBeenCalledTimes(1);
    expect(owner.mock.calls[0]?.[0].context.params).toEqual(model.params);
    const restrictedModel = { ...model, thinkingLevelMap: { high: null } };
    expect(resolveInitialThinkLevel({ ...input, model: restrictedModel })).toBe("medium");
    expect(owner).toHaveBeenCalledTimes(2);
    expect(
      resolveInitialThinkLevel({
        ...input,
        model: restrictedModel,
        config: { agents: { defaults: { thinkingDefault: "high" } } },
      }),
    ).toBe("high");
    expect(
      resolveInitialThinkLevel({
        ...input,
        config: { agents: { defaults: { thinkingDefault: "low" } } },
      }),
    ).toBe("low");
    expect(resolveInitialThinkLevel({ ...input, requested: "ultra" })).toBe("ultra");
    expect(owner).toHaveBeenCalledTimes(2);
  });

  it.each([
    {
      name: "a wire map removes Medium",
      row: { thinkingLevelMap: { medium: null } },
      expected: "medium",
      ownerCalls: 2,
    },
    {
      name: "the row declares its own ladder default",
      row: { compat: { defaultThinkingLevel: "low" } },
      expected: "medium",
      ownerCalls: 1,
    },
    {
      name: "the owner changes its answer for wire parameters",
      row: { params: { canonicalModelId: "backing-model" } },
      expected: "high",
      ownerCalls: 2,
    },
  ] as const)("keeps the standalone default when $name", (fixture) => {
    const provider = "runtime-fixture";
    const modelId = "logical-model";
    const model = { id: "wire-deployment", reasoning: true, ...fixture.row };
    const catalogCanonicalModelId =
      "params" in fixture.row ? fixture.row.params?.canonicalModelId : undefined;
    const preparedModelProfile = prepareThinkingProfileFixture({
      provider,
      modelId,
      wireModelId: model.id,
      catalogCanonicalModelId,
      level: "high",
    });
    using owner = vi
      .spyOn(providerThinking, "resolveEffectiveThinkingProfile")
      .mockImplementation(({ context }) => ({
        levels: [{ id: "low" }, { id: "medium" }, { id: "high" }],
        defaultLevel: catalogCanonicalModelId ? (context.params ? "low" : "high") : undefined,
      }));

    expect(
      resolveInitialThinkLevel({
        provider,
        modelId,
        model,
        agentRuntime: "openclaw",
        preparedModelProfile,
      }),
    ).toBe(fixture.expected);
    expect(owner).toHaveBeenCalledTimes(fixture.ownerCalls);
    expect(owner.mock.lastCall?.[0].context).toMatchObject({
      provider,
      modelId,
      agentRuntime: undefined,
      thinkingLevelMap: undefined,
      compat: undefined,
    });
    expect(owner.mock.lastCall?.[0].context).not.toHaveProperty("modelProfileDefaultThinkingLevel");
    expect(owner.mock.lastCall?.[0].context).not.toHaveProperty("params");
  });

  it("preserves logical Ultra until the provider runtime boundary", () => {
    expect(
      resolveInitialThinkLevel({
        requested: "ultra",
        config: {},
        provider: "openai",
        modelId: "gpt-5.5",
        model: { reasoning: true },
      }),
    ).toBe("ultra");
  });
});
