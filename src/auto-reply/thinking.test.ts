import * as fc from "fast-check";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  prepareProfileOwnedThinkingRow,
  prepareThinkingProfileFixture,
} from "../agents/model-profile-thinking.test-support.js";
import { prepareOpenClawModelProfiles } from "../agents/model-profile.js";
import type { ModelProfileSelection } from "../agents/model-profile.types.js";
import { resolveBuiltInModelProfile } from "../agents/model-profiles/built-in.js";
import { resolveCatalogOwnedModelCompat } from "../agents/model-thinking-compat.js";
import * as claudeThinking from "../plugins/provider-claude-thinking.js";
import { restoreProfileDefaultBindings } from "../plugins/provider-manifest-defaults.js";
import type { ProviderDefaultThinkingPolicyContext } from "../plugins/provider-thinking.types.js";
import {
  THINKING_LEVEL_RANKS,
  type ThinkingCatalogEntry,
  type ThinkLevel,
} from "./thinking.shared.js";

const mocks = vi.hoisted(() => ({ profile: vi.fn() }));
vi.mock("../plugins/provider-thinking.js", () => ({
  resolveEffectiveThinkingProfile: mocks.profile,
}));
const {
  createThinkingCatalogResolver,
  formatThinkingLevels,
  isThinkingLevelSupported,
  listThinkingLevelLabels,
  listThinkingLevelOptions,
  listThinkingLevels,
  normalizeReasoningLevel,
  normalizeThinkLevel,
  prepareThinkingPolicy,
  resolveProviderThinkingLevel,
  resolveSupportedThinkingLevel,
  resolveThinkingDefaultForModel,
  resolveThinkingProfile,
  resolveThinkingSelectionForModel,
  toThinkingCatalogEntry,
} = await import("./thinking.js");

beforeEach(() => {
  mocks.profile.mockReset();
});

function thinkingModel(entry: Omit<ThinkingCatalogEntry, "provider" | "id"> = {}) {
  return {
    provider: "demo",
    model: "demo-model",
    catalog: [{ provider: "demo", id: "demo-model", ...entry }],
  };
}
const baseLevels = ["off", "minimal", "low", "medium", "high"];

it("never treats a custom display label as a provider switch", () => {
  const params = thinkingModel({
    reasoning: true,
    compat: { thinkingLevels: ["off", "low"], thinkingLevelLabels: { low: "on" } },
  });
  expect(prepareThinkingPolicy(params).retryOnLevel).toBeUndefined();
});

it("uses one provider result for the default, explicit selection and retry eligibility", () => {
  const params = thinkingModel({ reasoning: true });
  const catalogResolver = vi.fn(() => params.catalog[0]);
  mocks.profile
    .mockReturnValueOnce({ levels: [{ id: "low" }], defaultLevel: "low" })
    .mockReturnValueOnce({ levels: [{ id: "off" }, { id: "high" }], defaultLevel: "high" });
  const first = prepareThinkingPolicy({ ...params, catalogResolver });
  expect(first.select().level).toBe("low");
  expect(first.select("off")).toStrictEqual({
    requestedLevel: "off",
    level: "low",
    supported: false,
  });
  expect(first.supports("low")).toBe(true);
  expect(first.providerLevel("ultra")).toBe("low");
  expect(catalogResolver).toHaveBeenCalledOnce();
  expect(mocks.profile).toHaveBeenCalledOnce();

  const second = prepareThinkingPolicy({ ...params, catalogResolver });
  expect(second.select().level).toBe("high");
  expect(second.supports("off")).toBe(true);
  expect(second.providerLevel("ultra")).toBe("high");
  expect(first.providerLevel("ultra")).toBe("low");
  expect(first.supports("off")).toBe(false);
  expect(first.select().level).toBe("low");
  expect(catalogResolver).toHaveBeenCalledTimes(2);
  expect(mocks.profile).toHaveBeenCalledTimes(2);
});

it("keeps explicit choices inside the surviving menu across reordered, aliased and excluded levels", async () => {
  const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] satisfies ThinkLevel[];
  const aliases: Partial<Record<ThinkLevel, string>> = {
    minimal: "min",
    medium: "mid",
    xhigh: "extra-high",
    max: "maximum",
  };
  await fc.assert(
    fc.property(
      fc.shuffledSubarray(levels, { minLength: 1 }),
      fc.subarray(levels),
      fc.boolean(),
      fc.constantFrom(...levels, "adaptive" as const),
      (menu, excluded, adaptive, requested) => {
        const available: ThinkLevel[] = menu.filter((level) => !excluded.includes(level));
        if (adaptive) {
          available.push("adaptive");
        }
        fc.pre(available.length > 0);
        const params = thinkingModel({
          reasoning: true,
          compat: {
            thinkingLevels: menu.map((level) => aliases[level] ?? level),
            adaptiveThinking: adaptive,
          },
          thinkingLevelMap: Object.fromEntries(excluded.map((level) => [level, null])),
        });
        const policy = prepareThinkingPolicy(params);
        const result = policy.select(requested);
        expect(policy.supports(requested)).toBe(available.includes(requested));
        const projected = policy.providerLevel("ultra");
        expect(projected).toBe(resolveProviderThinkingLevel({ ...params, level: "ultra" }));
        expect(available).toContain(projected);
        expect(projected && THINKING_LEVEL_RANKS[projected]).toBe(
          Math.max(...available.map((level) => THINKING_LEVEL_RANKS[level])),
        );
        expect(policy.providerLevel("persistent")).toBeUndefined();
        expect(result.requestedLevel).toBe(requested);
        expect(result.supported).toBe(available.includes(requested));
        expect(available).toContain(result.level);
        expect(resolveThinkingSelectionForModel({ ...params, level: result.level })).toStrictEqual({
          requestedLevel: result.level,
          level: result.level,
          supported: true,
        });
        if (result.supported) {
          expect(result.level).toBe(requested);
        }
      },
    ),
  );
});

describe("profile-owned catalog defaults", () => {
  function input(row = prepareProfileOwnedThinkingRow()) {
    return {
      provider: row.provider,
      model: row.id,
      catalog: [row],
      agentRuntime: "openclaw",
      preparedModelProfile: prepareThinkingProfileFixture({
        provider: row.provider,
        modelId: row.id,
        wireModelId: row.id,
        level: "high",
      }),
    };
  }

  it.each(["openclaw", "fixture-native"])(
    "uses genuine row provenance with the matching %s profile without changing its offer",
    (agentRuntime) => {
      const row = prepareProfileOwnedThinkingRow();
      row.compat = {
        ...row.compat,
        thinkingLevels: ["low", "medium", "high"],
        thinkingLevelLabels: { medium: "balanced" },
      };
      const params = {
        ...input(row),
        agentRuntime,
        preparedModelProfile: prepareThinkingProfileFixture({
          provider: row.provider,
          modelId: row.id,
          wireModelId: row.id,
          level: "high",
          runtime: agentRuntime === "openclaw" ? "embedded" : agentRuntime,
        }),
      };
      expect(resolveThinkingProfile(params)).toMatchObject({
        defaultLevel: "medium",
        requestedDefaultLevel: "high",
        levels: [
          { id: "low" },
          { id: "medium", label: "balanced" },
          { id: "high" },
          ...(agentRuntime === "openclaw" ? [{ id: "ultra" }] : []),
        ],
      });
      expect(resolveThinkingSelectionForModel(params)).toMatchObject({
        requestedLevel: "high",
        level: "high",
        requestedProfileDefault: true,
      });
      expect(resolveThinkingSelectionForModel({ ...params, level: "low" })).toEqual({
        requestedLevel: "low",
        level: "low",
        supported: true,
      });
      expect(mocks.profile).not.toHaveBeenCalled();
    },
  );

  it("omits the implicit request when the row offers only harness modes", () => {
    const row = prepareProfileOwnedThinkingRow({ thinkingLevelMap: { high: null } });
    row.compat = { ...row.compat, thinkingLevels: ["high", "ultra"] };
    const params = input(row);
    expect(resolveThinkingProfile(params).levels.map(({ id }) => id)).toEqual(["ultra"]);
    expect(resolveThinkingSelectionForModel(params)).toEqual({
      requestedLevel: "off",
      level: "off",
      supported: false,
    });
    expect(resolveThinkingSelectionForModel({ ...params, level: "high" })).toEqual({
      requestedLevel: "high",
      level: "off",
      supported: false,
    });
    expect(mocks.profile).not.toHaveBeenCalled();
  });

  function markedDefault(
    provider: string,
    model: string,
    defaultThinkingLevel: "off" | "low" | "high" | "max",
    selection?: ModelProfileSelection,
    scope?: "catalog",
  ) {
    const modelProfile = resolveBuiltInModelProfile(
      {
        providerId: provider,
        canonicalModelId: model,
        wireModelId: model,
        runtime: "embedded",
        task: "chat",
      },
      selection,
    );
    const profileId = modelProfile.resolved.profileId;
    const compat = { defaultThinkingLevel };
    restoreProfileDefaultBindings(
      [{ provider, model, profileId, pluginId: provider, defaultThinkingLevel, scope }],
      [{ target: compat, sourceIndex: 0 }],
    );
    const thinkingLevelMap = { [defaultThinkingLevel]: null };
    return {
      provider,
      model,
      agentRuntime: "openclaw",
      catalog: [{ provider, id: model, reasoning: true, compat, thinkingLevelMap }],
      preparedModelProfile: { modelProfile, selection, policy: undefined },
    };
  }

  it("falls back on the catalog ladder only for an excluded automatic off default", () => {
    const params = markedDefault("zai", "glm-5.2", "off");
    const { profileId, selection } = params.preparedModelProfile.modelProfile.resolved;
    expect(selection.source).toBe("model");
    const ladder = resolveThinkingProfile(params).levels.map(({ id }) => id);
    expect(ladder).toEqual(["minimal", "low", "medium", "high", "ultra"]);
    const fallback = { requestedLevel: "medium", level: "medium", supported: true };
    expect(resolveThinkingSelectionForModel(params)).toStrictEqual(fallback);
    const unmarked = { ...params, catalog: structuredClone(params.catalog) };
    expect(resolveThinkingSelectionForModel(unmarked)).toStrictEqual(fallback);
    const clamped = { requestedLevel: "off", level: "minimal", supported: false };
    expect(resolveThinkingSelectionForModel({ ...params, level: "off" })).toStrictEqual(clamped);
    for (const named of [{ agent: profileId }, { defaults: profileId }]) {
      const selected = markedDefault("zai", "glm-5.2", "off", named);
      expect(resolveThinkingSelectionForModel(selected)).toStrictEqual({
        ...clamped,
        requestedProfileDefault: true,
      });
    }
    const auto = markedDefault("zai", "glm-5.2", "off", { defaults: profileId, agent: "auto" });
    expect(resolveThinkingSelectionForModel(auto)).toStrictEqual(fallback);
    const supported = { ...params, catalog: [{ ...params.catalog[0]!, thinkingLevelMap: {} }] };
    expect(resolveThinkingSelectionForModel(supported)).toStrictEqual({
      requestedLevel: "off",
      level: "off",
      supported: true,
      requestedProfileDefault: true,
    });
    expect(mocks.profile).not.toHaveBeenCalled();
  });

  it("preserves the catalog fallback when an excluded automatic maximum would raise effort", () => {
    const automatic = markedDefault("zai", "glm-5.3", "max");
    const { profileId } = automatic.preparedModelProfile.modelProfile.resolved;
    const row = automatic.catalog[0]!;
    const catalog = [
      {
        ...row,
        compat: { ...row.compat, thinkingLevels: ["off", "low", "high", "max"] },
      },
    ];
    const select = (selection?: ModelProfileSelection, level?: ThinkLevel) =>
      resolveThinkingSelectionForModel({
        ...markedDefault("zai", "glm-5.3", "max", selection),
        catalog,
        level,
      });
    const fallback = { requestedLevel: "low", level: "low", supported: true };
    expect(
      resolveThinkingSelectionForModel({
        ...automatic,
        catalog: structuredClone(catalog),
      }),
    ).toStrictEqual(fallback);
    expect(select()).toStrictEqual(fallback);
    expect(select({ defaults: profileId, agent: "auto" })).toStrictEqual(fallback);
    const clamped = { requestedLevel: "max", level: "high", supported: false };
    expect(select(undefined, "max")).toStrictEqual(clamped);
    for (const named of [{ agent: profileId }, { defaults: profileId }]) {
      expect(select(named)).toStrictEqual({ ...clamped, requestedProfileDefault: true });
    }
    expect(
      resolveThinkingSelectionForModel({
        ...automatic,
        catalog: [{ ...catalog[0]!, thinkingLevelMap: {} }],
      }),
    ).toStrictEqual({
      requestedLevel: "max",
      level: "max",
      supported: true,
      requestedProfileDefault: true,
    });
    expect(mocks.profile).not.toHaveBeenCalled();
  });

  it.each([
    {
      provider: "xai",
      model: "grok-4.3",
      profileId: "openclaw/xai-grok-4-3",
      level: "low" as const,
      levels: ["off", "minimal", "low", "medium", "high"],
      excluded: "medium",
      effective: "minimal",
    },
    {
      provider: "xai",
      model: "grok-4.5",
      profileId: "openclaw/xai-grok-frontier",
      level: "high" as const,
      levels: ["low", "medium", "high"],
      excluded: "high",
      effective: "medium",
    },
    {
      provider: "zai",
      model: "glm-5.4",
      profileId: "openclaw/zai-glm-5-4",
      level: "max" as const,
      levels: ["off", "low", "high", "max"],
      excluded: "low",
      effective: "high",
    },
  ])(
    "keeps the supported catalog request for $model when the effective level matches",
    ({ provider, model, profileId, level, levels, excluded, effective }) => {
      const automatic = (selection?: ModelProfileSelection, scope?: "catalog") => {
        const marked = markedDefault(provider, model, level, selection, scope);
        const row = marked.catalog[0]!;
        const compat = { ...row.compat, thinkingLevels: levels };
        const thinkingLevelMap = { ...row.thinkingLevelMap, [excluded]: null };
        return { ...marked, catalog: [{ ...row, compat, thinkingLevelMap }] };
      };
      const params = automatic(undefined, "catalog");
      expect(params.preparedModelProfile.modelProfile.resolved.profileId).toBe(profileId);
      const fallback = { requestedLevel: effective, level: effective, supported: true };
      expect(
        resolveThinkingSelectionForModel({ ...params, catalog: structuredClone(params.catalog) }),
      ).toStrictEqual(fallback);
      expect(resolveThinkingSelectionForModel(params)).toStrictEqual(fallback);
      expect(resolveThinkingDefaultForModel(params)).toBe(effective);
      expect(
        resolveThinkingSelectionForModel(
          automatic({ defaults: profileId, agent: "auto" }, "catalog"),
        ),
      ).toStrictEqual(fallback);
      const clamped = { requestedLevel: level, level: effective, supported: false };
      expect(resolveThinkingSelectionForModel({ ...params, level })).toStrictEqual(clamped);
      const row = params.catalog[0]!;
      for (const selected of [
        automatic(),
        automatic({ agent: profileId }, "catalog"),
        automatic({ defaults: profileId }, "catalog"),
        { ...params, catalog: [{ ...row, compat: { ...row.compat, thinkingRequired: true } }] },
      ]) {
        expect(resolveThinkingSelectionForModel(selected)).toStrictEqual({
          ...clamped,
          requestedProfileDefault: true,
        });
      }
      expect(
        resolveThinkingSelectionForModel({
          ...params,
          catalog: [{ ...row, thinkingLevelMap: {} }],
        }),
      ).toStrictEqual({
        requestedLevel: level,
        level,
        supported: true,
        requestedProfileDefault: true,
      });
      expect(mocks.profile).not.toHaveBeenCalled();
    },
  );

  it.each([undefined, "catalog"] as const)(
    "preserves DeepSeek's automatic high request without a ladder (scope %s)",
    (scope) => {
      const params = markedDefault("deepseek", "deepseek-v4-flash", "high", undefined, scope);
      expect(resolveThinkingSelectionForModel(params)).toStrictEqual({
        requestedLevel: "high",
        level: "medium",
        supported: false,
        requestedProfileDefault: true,
      });
    },
  );

  it("retains intent while the actual row clamps execution, and rejects an equal unmarked copy", () => {
    const row = prepareProfileOwnedThinkingRow({ thinkingLevelMap: { high: null } });
    expect(resolveThinkingSelectionForModel(input(row))).toEqual({
      requestedLevel: "high",
      level: "medium",
      supported: false,
      requestedProfileDefault: true,
    });
    expect(resolveThinkingSelectionForModel(input(structuredClone(row)))).toEqual({
      requestedLevel: "medium",
      level: "medium",
      supported: true,
    });
    expect(mocks.profile).not.toHaveBeenCalled();
  });

  it.each([
    { defaultThinkingLevel: "medium" },
    { thinkingLevels: ["low", "medium"] },
    { supportedReasoningEfforts: ["medium"] },
    { supportedReasoningEfforts: [] },
  ])("keeps an explicit catalog declaration authoritative: %j", (configuredCompat) => {
    const row = prepareProfileOwnedThinkingRow();
    row.compat = resolveCatalogOwnedModelCompat({
      catalogRoute: row,
      catalogCompat: row.compat,
      configuredRoute: row,
      configuredCompat,
    });
    const selection = resolveThinkingSelectionForModel(input(row));
    expect(selection).toEqual({
      requestedLevel: "medium",
      level: "medium",
      supported: true,
    });
  });

  it.each([
    { provider: "other" },
    { modelId: "other" },
    { wireModelId: "other" },
    { catalogCanonicalModelId: "other" },
    { runtime: "other" },
  ])("rejects a prepared identity mismatch: %j", (mismatch) => {
    const params = input();
    params.preparedModelProfile = prepareThinkingProfileFixture({
      provider: "fixture",
      modelId: "model",
      wireModelId: "model",
      level: "high",
      ...mismatch,
    });
    expect(resolveThinkingSelectionForModel(params)).toEqual({
      requestedLevel: "medium",
      level: "medium",
      supported: true,
    });
  });

  it("ignores a size-agnostic prepared default after the row gains a total", () => {
    const row = prepareProfileOwnedThinkingRow();
    const params = input(row);
    row.parameterCount = 1_000_000_000;
    expect(resolveThinkingSelectionForModel(params)).toEqual({
      requestedLevel: "medium",
      level: "medium",
      supported: true,
    });
  });

  it("rejects harness Ultra at the raw profile validation boundary", () => {
    expect(() =>
      prepareOpenClawModelProfiles(
        {
          schemaVersion: 2,
          profiles: [
            {
              apiVersion: "agentprofiles.io/v2",
              kind: "AgentProfile",
              metadata: { namespace: "fixture", name: "ultra" },
              spec: {
                common: { behavior: { chat: { defaults: { reasoning: { level: "ultra" } } } } },
              },
            },
          ],
          bindings: [],
        },
        { fallbackProfileId: "fixture/ultra" },
      ),
    ).toThrow(
      expect.objectContaining({
        issues: expect.arrayContaining([
          expect.stringContaining("/profiles/0/spec/common/behavior/chat/defaults/reasoning/level"),
        ]),
      }),
    );
  });

  it("keeps absent profiles and disabled reasoning out of the default", () => {
    const params = input();
    expect(
      resolveThinkingSelectionForModel({ ...params, preparedModelProfile: undefined }),
    ).toEqual({
      requestedLevel: "medium",
      level: "medium",
      supported: true,
    });
    expect(
      resolveThinkingSelectionForModel(input(prepareProfileOwnedThinkingRow({ reasoning: false }))),
    ).toEqual({
      requestedLevel: "off",
      level: "off",
      supported: true,
    });
  });
});

it("offers only an exact prepared profile default through the selected owner's ladder", () => {
  const backing = " backing-model ";
  const model = thinkingModel({ params: { canonicalModelId: backing }, reasoning: true });
  const preparedModelProfile = prepareThinkingProfileFixture({
    provider: model.provider,
    modelId: model.model,
    wireModelId: model.model,
    catalogCanonicalModelId: backing,
    level: "high",
  });
  const input = { ...model, agentRuntime: "openclaw", preparedModelProfile };
  mocks.profile.mockImplementation(
    ({ context }: { context: ProviderDefaultThinkingPolicyContext }) => ({
      levels: [{ id: "low" }, { id: "medium" }, { id: "high" }],
      defaultLevel: context.modelProfileDefaultThinkingLevel ?? "low",
      requestedDefaultLevel: context.modelProfileDefaultThinkingLevel,
    }),
  );
  expect(resolveThinkingSelectionForModel(input)).toMatchObject({
    level: "high",
    requestedLevel: "high",
  });
  expect(mocks.profile.mock.lastCall?.[0]).toMatchObject({
    context: {
      modelProfileId: "openclaw/thinking-fixture",
      modelProfileDefaultThinkingLevel: "high",
    },
  });
  expect(resolveThinkingSelectionForModel({ ...input, level: "low" }).level).toBe("low");
  expect(
    resolveThinkingSelectionForModel({
      ...input,
      ...thinkingModel({ params: { canonicalModelId: "" }, reasoning: true }),
    }).level,
  ).toBe("low");
  const stale = mocks.profile.mock.lastCall?.[0];
  expect(stale).not.toHaveProperty("context.modelProfileId");
  expect(stale).not.toHaveProperty("context.modelProfileDefaultThinkingLevel");
  expect(
    resolveThinkingSelectionForModel({
      ...input,
      ...thinkingModel({
        params: { canonicalModelId: backing },
        reasoning: true,
        compat: { defaultThinkingLevel: "medium" },
      }),
    }).level,
  ).toBe("medium");
  const disabledHigh = {
    ...input,
    ...thinkingModel({
      params: { canonicalModelId: backing },
      thinkingLevelMap: { high: null },
      reasoning: true,
    }),
  };
  expect(resolveThinkingSelectionForModel(disabledHigh)).toMatchObject({
    requestedLevel: "high",
    level: "medium",
    supported: false,
  });
  mocks.profile.mockReturnValueOnce({
    levels: [{ id: "low" }, { id: "medium" }, { id: "high" }],
    defaultLevel: "high",
  });
  expect(resolveThinkingSelectionForModel(disabledHigh)).toMatchObject({
    requestedLevel: "medium",
    level: "medium",
    supported: true,
  });
  mocks.profile.mockReturnValueOnce({
    levels: [{ id: "low" }, { id: "medium" }, { id: "high" }],
    defaultLevel: "low",
    requestedDefaultLevel: "ultra",
  });
  expect(resolveThinkingSelectionForModel(disabledHigh)).toEqual({
    requestedLevel: "low",
    level: "low",
    supported: true,
  });
});

describe("thinking normalization", () => {
  it("normalizes streaming reasoning visibility", () => {
    expect(normalizeReasoningLevel("streaming")).toBe("stream");
  });
});

describe("prepared catalog identity", () => {
  it.each([{ provider: "demo/team", model: "Reader", expected: baseLevels, defaultLevel: "off" }])(
    "preserves literal identity for $provider/$model",
    ({ provider, model, expected, defaultLevel }) => {
      const thinkingLevelMap = { off: null, minimal: null, low: null, medium: null };
      const catalog = [
        { provider: " DEMO ", id: "demo/Mixed", reasoning: true, thinkingLevelMap },
        { provider: "demo", id: "Mixed", reasoning: false },
        { provider: "demo", id: "Mixed", reasoning: true },
        { provider: "demo", id: "DEMO/Mixed", reasoning: false },
        { provider: "demo", id: "team/Reader", reasoning: true, thinkingLevelMap },
      ];
      const catalogResolver = createThinkingCatalogResolver(catalog);
      for (const source of [{ catalog }, { catalogResolver }]) {
        const params = { provider, model, ...source };
        expect(resolveThinkingProfile(params).levels.map(({ id }) => id)).toEqual(expected);
        expect(resolveThinkingDefaultForModel(params)).toBe(defaultLevel);
      }
    },
  );
});

describe("provider profiles", () => {
  it("retains medium defaults for Qwen chat-template models that declare efforts", () => {
    mocks.profile.mockReturnValue(undefined);
    const declaredCompat = {
      thinkingFormat: "qwen-chat-template",
      supportedReasoningEfforts: ["low", "medium", "xhigh"],
    };
    const catalog = [
      { provider: "local-qwen", id: "qwen-template", reasoning: true, compat: declaredCompat },
      {
        provider: "local-qwen",
        id: "qwen-template-no-high",
        reasoning: true,
        compat: declaredCompat,
        thinkingLevelMap: { high: null },
      },
      {
        provider: "local-qwen",
        id: "qwen-template-undeclared",
        reasoning: true,
        compat: { thinkingFormat: "qwen-chat-template" },
      },
      { provider: "local-qwen", id: "generic", reasoning: true },
    ];
    const resolveDefault = (model: string) =>
      resolveThinkingDefaultForModel({ provider: "local-qwen", model, catalog });

    expect(resolveDefault("qwen-template")).toBe("medium");
    expect(resolveDefault("qwen-template-no-high")).toBe("medium");
    expect(resolveDefault("qwen-template-undeclared")).toBe("medium");
    expect(resolveDefault("generic")).toBe("medium");
  });

  it("uses base levels without a provider", () => {
    expect(listThinkingLevels()).toEqual(baseLevels);
  });

  it("clamps from active provider facts without public artifact fallback", () => {
    expect(
      resolveSupportedThinkingLevel({
        ...thinkingModel(),
        level: "medium",
        providerPolicySource: "active",
      }),
    ).toBe("medium");
    expect(mocks.profile).toHaveBeenCalledWith(expect.objectContaining({ provider: "demo" }), {
      allowPublicArtifactFallback: false,
    });
  });

  it.each([undefined] as const)(
    "preserves binary labels and default %s from catalog context",
    (defaultLevel) => {
      mocks.profile.mockImplementation(({ context }) =>
        context.reasoning && context.compat?.thinkingFormat === "qwen-chat-template"
          ? { levels: [{ id: "off" }, { id: "low", label: "on" }], defaultLevel }
          : undefined,
      );
      const params = {
        provider: "vllm",
        model: "Qwen/Qwen3-8B",
        catalog: [
          {
            provider: "vllm",
            id: "vllm/Qwen/Qwen3-8B",
            reasoning: true,
            thinkingLevelMap: { xhigh: "xhigh", max: "max" },
            compat: { thinkingFormat: "qwen-chat-template", supportedReasoningEfforts: ["xhigh"] },
          },
        ],
      };
      expect(listThinkingLevelLabels(params.provider, params.model, params.catalog)).toEqual([
        "off",
        "on",
      ]);
      expect(formatThinkingLevels(params.provider, params.model, ", ", params.catalog)).toBe(
        "off, on",
      );
      expect(resolveThinkingDefaultForModel(params)).toBe(defaultLevel ?? "low");
      expect(resolveSupportedThinkingLevel({ ...params, level: "adaptive" })).toBe("low");
    },
  );

  it("keeps a configured catalog opt-out authoritative over runtime reasoning", () => {
    mocks.profile.mockReturnValue({ levels: [{ id: "off" }, { id: "low" }] });
    const params = thinkingModel({ reasoning: false, configuredReasoning: false });
    params.catalog.push({ provider: "demo-cli", id: "demo-model", reasoning: true });
    expect(listThinkingLevels(params.provider, params.model, params.catalog, "demo-cli")).toEqual([
      "off",
    ]);
  });

  it("consults the Messages fallback only when the provider leaves reasoning unowned", () => {
    const params = thinkingModel({ api: "anthropic-messages", reasoning: true });
    const fallback = vi.spyOn(claudeThinking, "resolveClaudeThinkingProfile");
    try {
      mocks.profile.mockReturnValueOnce({ levels: [{ id: "low" }], defaultLevel: "low" });
      expect(resolveThinkingProfile(params).defaultLevel).toBe("low");
      expect(fallback).not.toHaveBeenCalled();
      resolveThinkingProfile(params);
      expect(fallback).toHaveBeenCalledTimes(1);
    } finally {
      fallback.mockRestore();
    }
  });

  it("preserves known-empty efforts while offering only host Ultra", () => {
    mocks.profile.mockReturnValue({ levels: [], defaultLevel: null });
    const params = {
      ...thinkingModel({
        api: "anthropic-messages",
        reasoning: true,
        thinkingLevelMap: { xhigh: "xhigh", max: "max" },
        compat: { supportedReasoningEfforts: ["adaptive", "xhigh", "max", "ultra"] },
      }),
      agentRuntime: "openclaw",
    };
    expect(resolveThinkingProfile(params)).toEqual({
      levels: [{ id: "ultra", label: "ultra", rank: 80 }],
      defaultLevel: undefined,
    });
    expect(resolveThinkingDefaultForModel(params)).toBe("off");
    expect(isThinkingLevelSupported({ ...params, level: "off" })).toBe(false);
    expect(isThinkingLevelSupported({ ...params, level: "high" })).toBe(false);
    expect(resolveProviderThinkingLevel({ ...params, level: "ultra" })).toBeUndefined();
    expect(listThinkingLevels(params.provider, params.model, params.catalog, "codex")).toEqual([]);
  });

  it.each([
    { agentRuntime: "openclaw", maxCap: undefined, expected: true },
    { agentRuntime: "auto", maxCap: null, expected: false },
  ])(
    "projects mapped Max for $agentRuntime with cap=$maxCap",
    ({ agentRuntime, maxCap, expected }) => {
      mocks.profile.mockReturnValue({ levels: [{ id: "off" }, { id: "high" }] });
      const params = thinkingModel({
        api: "openai-completions",
        reasoning: true,
        thinkingLevelMap: maxCap === null ? { max: null } : undefined,
        compat: {
          supportedReasoningEfforts: ["ProviderLow", "ProviderHigh"],
          reasoningEffortMap: { high: "ProviderLow", MAX: "ProviderHigh" },
        },
      });
      expect(
        listThinkingLevels(params.provider, params.model, params.catalog, agentRuntime).includes(
          "max",
        ),
      ).toBe(expected);
    },
  );

  it("honors thinking maps before advanced catalog efforts", () => {
    const params = thinkingModel({
      reasoning: true,
      thinkingLevelMap: {
        off: "none",
        minimal: null,
        low: null,
        medium: null,
        high: "high",
        xhigh: null,
        max: "max",
      },
      compat: { supportedReasoningEfforts: ["high", "xhigh", "max"] },
    });
    expect(listThinkingLevels(params.provider, params.model, params.catalog, "openclaw")).toEqual([
      "off",
      "high",
      "max",
      "ultra",
    ]);
    expect(resolveThinkingDefaultForModel(params)).toBe("high");
  });

  it("lets a row with a default thinking level own the profile over the provider hook", () => {
    mocks.profile.mockReturnValue({ levels: [{ id: "low" }], defaultLevel: "low" });
    const params = thinkingModel({
      reasoning: false,
      thinkingLevelMap: { off: null, minimal: null, low: "low", medium: null, xhigh: "max" },
      compat: {
        defaultThinkingLevel: "high",
        adaptiveThinking: true,
        thinkingRequired: true,
        thinkingLevelLabels: { low: "light" },
      },
    });
    expect(resolveThinkingProfile({ ...params, agentRuntime: "openclaw" })).toEqual({
      levels: [
        { id: "low", label: "light", rank: expect.any(Number) },
        { id: "adaptive", label: "adaptive", rank: expect.any(Number) },
        { id: "high", label: "high", rank: expect.any(Number) },
        { id: "xhigh", label: "xhigh", rank: expect.any(Number) },
        { id: "ultra", label: "ultra", rank: expect.any(Number) },
      ],
      defaultLevel: "high",
    });
    expect(mocks.profile).not.toHaveBeenCalled();
  });

  it("keeps a row without a default thinking level on the provider hook", () => {
    mocks.profile.mockReturnValue({ levels: [{ id: "low", label: "on" }], defaultLevel: "low" });
    const params = thinkingModel({ reasoning: true, compat: { adaptiveThinking: true } });
    expect(listThinkingLevels(params.provider, params.model, params.catalog, "codex")).toEqual([
      "low",
      "ultra",
    ]);
  });

  it("lets a stated ladder own the profile without a default", () => {
    mocks.profile.mockReturnValue({ levels: [{ id: "high" }], defaultLevel: "high" });
    const params = thinkingModel({
      api: "openai-responses",
      reasoning: true,
      compat: { thinkingLevels: ["low", "medium", "high"], reasoningEffortMap: { xhigh: "high" } },
    });
    expect(resolveThinkingProfile({ ...params, agentRuntime: "openclaw" })).toMatchObject({
      levels: [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "ultra" }],
      defaultLevel: undefined,
    });
    expect(resolveProviderThinkingLevel({ ...params, level: "ultra" })).toBe("high");
    expect(mocks.profile).not.toHaveBeenCalled();
  });

  it("preserves catalog-advertised advanced levels on other runtimes", () => {
    const params = thinkingModel({
      reasoning: true,
      compat: { supportedReasoningEfforts: ["low", "high", "xhigh", "max", "ultra"] },
    });
    expect(listThinkingLevels(params.provider, params.model, params.catalog, "codex")).toEqual([
      ...baseLevels,
      "xhigh",
      "max",
      "ultra",
    ]);
  });

  it("uses canonical Claude params without a provider profile", () => {
    const params = thinkingModel({
      api: "anthropic-messages",
      reasoning: false,
      params: { canonicalModelId: "claude-fable-5" },
    });
    expect(resolveThinkingProfile(params).levels.map(({ id }) => id)).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
    expect(resolveThinkingDefaultForModel(params)).toBe("medium");
    expect(resolveSupportedThinkingLevel({ ...params, level: "adaptive" })).toBe("medium");
  });

  it.each<{
    levels: ThinkLevel[];
    defaultLevel?: ThinkLevel;
    requested: ThinkLevel;
    expected: ThinkLevel;
  }>([{ levels: ["low", "medium", "high"], requested: "off", expected: "low" }])(
    "clamps $requested to $expected with default $defaultLevel",
    ({ levels, defaultLevel, requested, expected }) => {
      mocks.profile.mockReturnValue({ levels: levels.map((id) => ({ id })), defaultLevel });
      expect(resolveSupportedThinkingLevel({ ...thinkingModel(), level: requested })).toBe(
        expected,
      );
    },
  );

  it("preserves provider ids and labels in options", () => {
    mocks.profile.mockReturnValue({
      levels: [{ id: "off" }, { id: "adaptive", label: "auto" }, { id: "max", label: "maximum" }],
      defaultLevel: "adaptive",
    });
    expect(listThinkingLevelOptions("demo", "demo-model")).toEqual([
      { id: "off", label: "off" },
      { id: "adaptive", label: "auto" },
      { id: "max", label: "maximum" },
    ]);
    expect(resolveThinkingDefaultForModel(thinkingModel())).toBe("adaptive");
  });
});

describe("Persistent turn selection", () => {
  const model = "gpt-6.3-astra";
  const provider = "openai";
  const row = {
    id: model,
    provider,
    api: "openai-responses",
    baseUrl: "https://api.openai.com/v1",
    reasoning: true,
  };
  const compat = {
    defaultThinkingLevel: "medium",
    thinkingLevels: ["low", "medium", "high", "xhigh", "max", "persistent"],
  };

  it.each(["openclaw", "codex"])(
    "keeps Persistent distinct from fixed effort on %s",
    (agentRuntime) => {
      const capabilities =
        agentRuntime === "codex"
          ? { ...compat, supportedReasoningEfforts: [...compat.thinkingLevels] }
          : compat;
      const params = { provider, model, agentRuntime, catalog: [{ ...row, compat: capabilities }] };
      expect(normalizeThinkLevel("PERSISTENT")).toBe("persistent");
      expect(resolveThinkingSelectionForModel({ ...params, level: "persistent" })).toMatchObject({
        level: "persistent",
        supported: true,
      });
      expect(resolveThinkingSelectionForModel(params).level).toBe("medium");
      expect(resolveProviderThinkingLevel({ ...params, level: "persistent" })).toBeUndefined();
      expect(resolveProviderThinkingLevel({ ...params, level: "ultra" })).toBe("max");
    },
  );

  it("offers Persistent only when ClawRouter Responses advertises the deadline", () => {
    const routed = {
      ...row,
      provider: "clawrouter",
      id: `openai/${model}`,
      baseUrl: "https://router.example/v1/native/openai/v1",
      params: {
        persistentReasoning: {
          api: "openai-responses",
          baseUrl: "https://router.example/v1/native/openai/v1",
          deadline: "24h",
        },
      },
    };
    const levels = (entry: typeof routed & { compat?: typeof compat }) =>
      listThinkingLevels(routed.provider, routed.id, [entry], "openclaw");
    expect(levels({ ...routed, compat })).toContain("persistent");
    expect(levels(routed)).not.toContain("persistent");
    expect(levels({ ...routed, baseUrl: "https://other.example/v1", compat })).not.toContain(
      "persistent",
    );
    expect(levels({ ...routed, api: "openai-completions", compat })).not.toContain("persistent");
  });

  it("uses Codex account capabilities without making ChatGPT a Platform endpoint", () => {
    const catalog = [
      {
        ...row,
        api: "openai-chatgpt-responses",
        compat: { supportedReasoningEfforts: ["low", "high", "persistent"] },
      },
    ];
    expect(listThinkingLevels(provider, model, catalog, "codex")).toContain("persistent");
    expect(listThinkingLevels(provider, model, catalog, "openclaw")).not.toContain("persistent");
    expect(
      listThinkingLevels(
        provider,
        model,
        [{ ...row, compat: { supportedReasoningEfforts: ["medium", "high"] } }],
        "codex",
      ),
    ).not.toContain("persistent");
    expect(
      listThinkingLevels(
        provider,
        model,
        [{ ...row, compat, baseUrl: "https://example.org/v1" }],
        "openclaw",
      ),
    ).not.toContain("persistent");
    expect(listThinkingLevels(provider, model, [{ ...row, compat }], "codex")).not.toContain(
      "persistent",
    );
    expect(
      listThinkingLevels(provider, "gpt-6.2-astra", [{ ...row, id: "gpt-6.2-astra" }], "openclaw"),
    ).not.toContain("persistent");
  });
});

describe("Ultra provider boundary", () => {
  it("lowers host Ultra to the strongest native effort without making Ultra the default", () => {
    mocks.profile.mockReturnValue({ levels: [{ id: "high" }, { id: "max" }] });
    const params = { ...thinkingModel({ reasoning: true }), agentRuntime: "openclaw" };
    expect(resolveThinkingSelectionForModel({ ...params, level: "ultra" })).toEqual({
      requestedLevel: "ultra",
      level: "ultra",
      supported: true,
    });
    expect(resolveProviderThinkingLevel({ ...params, level: "ultra" })).toBe("max");
    expect(resolveThinkingSelectionForModel(params).requestedLevel).not.toBe("ultra");
  });

  it("lowers Ultra consistently when a model requires thinking without an effort ladder", () => {
    const params = {
      ...thinkingModel({ reasoning: false, compat: { thinkingRequired: true } }),
      agentRuntime: "openclaw",
    };
    expect(resolveThinkingProfile(params).levels.map(({ id }) => id)).toContain("high");
    expect(resolveProviderThinkingLevel({ ...params, level: "ultra" })).toBe("high");
  });

  it.each([
    { adaptiveThinking: true },
    { thinkingLevelLabels: { high: "thorough" } },
    { thinkingRequired: false },
  ])("preserves standalone catalog metadata through runtime projection %j", (compat) => {
    const params = thinkingModel({ reasoning: true, compat });
    const catalog = params.catalog.map(toThinkingCatalogEntry);
    expect(catalog[0]?.compat).toBe(compat);
    expect(resolveThinkingProfile({ ...params, catalog })).toEqual(resolveThinkingProfile(params));
  });

  it("boosts nonreasoning models only in the host harness", () => {
    const params = { ...thinkingModel({ reasoning: false }), agentRuntime: "openclaw" };
    expect(resolveThinkingSelectionForModel({ ...params, level: "ultra" }).level).toBe("ultra");
    expect(resolveProviderThinkingLevel({ ...params, level: "ultra" })).toBe("off");
    expect(resolveThinkingSelectionForModel(params).requestedLevel).toBe("off");
    expect(listThinkingLevels(params.provider, params.model, params.catalog, "codex")).toEqual([
      "off",
    ]);
  });
});
