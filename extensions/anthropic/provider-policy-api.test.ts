import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { ModelDefinitionConfig } from "openclaw/plugin-sdk/provider-model-types";
import { describe, expect, it, vi } from "vitest";
import { parseAnthropicModelRef } from "./claude-model-refs.js";
import {
  applyConfigDefaults,
  deprecatedProfileIds,
  normalizeConfig,
  isResponseModelEquivalent,
  resolveThinkingProfile,
  resolveProactiveCadenceMs,
} from "./provider-policy-api.js";

it("recognizes a dated release of the requested model, not a different model", () => {
  const check = (responseModelId: string) =>
    isResponseModelEquivalent({
      provider: "anthropic",
      requestedModelId: "claude-haiku-4-5",
      responseModelId,
    });
  expect(check("claude-haiku-4-5-20251001")).toBe(true);
  expect(check("claude-sonnet-4-5-20250929")).toBe(false);
});

function createModel(id: string, name: string): ModelDefinitionConfig {
  return {
    id,
    name,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 8_192,
  };
}

function apiKeyDefaults(
  defaults: NonNullable<NonNullable<OpenClawConfig["agents"]>["defaults"]> = {},
  ordered = false,
) {
  return applyConfigDefaults({
    config: {
      auth: {
        profiles: { "anthropic:default": { provider: "anthropic", mode: "api_key" } },
        ...(ordered ? { order: { anthropic: ["anthropic:default"] } } : {}),
      },
      agents: { defaults },
    },
    env: {},
  });
}

const modelRefCases: Array<[string, string | null, string | null, boolean | null]> = [
  ["", null, null, null],
  ["claude-test", "anthropic", "claude-test", false],
  ["anthropic/", null, null, null],
  ["AWS-BEDROCK/anthropic.claude-test", "amazon-bedrock", "anthropic.claude-test", true],
];

describe("anthropic provider policy public artifact", () => {
  it.each(modelRefCases)(
    "parses Anthropic model ref %s",
    (raw, provider, model, explicitProvider) => {
      expect(parseAnthropicModelRef(raw)).toEqual(
        provider === null ? null : { provider, model, explicitProvider },
      );
    },
  );

  it("publishes native Claude profiles retired from generic auth", () => {
    expect(deprecatedProfileIds).toEqual(["anthropic:claude-cli"]);
  });

  it("normalizes Claude CLI provider config", () => {
    const normalized = normalizeConfig({
      provider: "claude-cli",
      providerConfig: {
        baseUrl: "https://api.anthropic.com",
        models: [createModel("claude-sonnet-4-6", "Claude Sonnet 4.6")],
      },
    });
    expect(normalized.api).toBe("anthropic-messages");
  });

  it("does not normalize non-Anthropic provider config", () => {
    const providerConfig = {
      baseUrl: "https://chatgpt.com/backend-api/codex",
      models: [createModel("gpt-5.4", "GPT-5.4")],
    };

    expect(normalizeConfig({ provider: "openai", providerConfig })).toBe(providerConfig);
  });

  it("applies Anthropic API-key defaults without loading the full provider plugin", () => {
    expect(apiKeyDefaults({}, true).agents?.defaults?.contextPruning).toMatchObject({
      mode: "cache-ttl",
      ttl: "1h",
    });
  });

  it("adds cacheRetention defaults for dated Anthropic primary model refs", () => {
    const nextConfig = apiKeyDefaults({ model: { primary: "anthropic/claude-sonnet-4-20250514" } });

    expect(
      nextConfig.agents?.defaults?.models?.["anthropic/claude-sonnet-4-6"]?.params?.cacheRetention,
    ).toBe("short");
  });

  it("seeds only omitted API-key cache params from the generated config default", async () => {
    vi.resetModules();
    vi.doMock("./model-profiles/api-key-cache.generated.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("./model-profiles/api-key-cache.generated.js")>()),
      ANTHROPIC_API_KEY_PROFILE_DEFAULTS: { cache: { retention: "none" } },
    }));
    try {
      const { applyConfigDefaults: apply } = await import("./provider-policy-api.js");
      const primary = "anthropic/claude-opus-5-5";
      const bedrock = "amazon-bedrock/us.anthropic.claude-sonnet-4-6";
      const explicit = "anthropic/claude-sonnet-5";
      const unrelated = "amazon-bedrock/amazon.nova-pro-v1:0";
      const defaults = {
        model: { primary },
        models: {
          [bedrock]: { params: { temperature: 0 } },
          [explicit]: { params: { cacheRetention: "long" } },
          [unrelated]: {},
        },
      };
      const config = { agents: { defaults } };
      const env = { ANTHROPIC_API_KEY: "fixture", OPENCLAW_CACHE_RETENTION: "long" };
      const seeded = apply({ config, env });
      expect(seeded.agents?.defaults?.models).toEqual({
        [primary]: { params: { cacheRetention: "none" } },
        [bedrock]: { params: { temperature: 0, cacheRetention: "none" } },
        [explicit]: { params: { cacheRetention: "long" } },
        "anthropic/claude-sonnet-5-6": { params: { cacheRetention: "none" } },
        "anthropic/claude-sonnet-5-5": { params: { cacheRetention: "none" } },
        "anthropic/claude-sonnet-4-6": { params: { cacheRetention: "none" } },
        [unrelated]: {},
      });
      expect(apply({ config: seeded, env })).toBe(seeded);
      const oauth = apply({ config, env: { ...env, ANTHROPIC_OAUTH_TOKEN: "fixture" } });
      expect(oauth.agents?.defaults?.models).toBe(defaults.models);
      expect(defaults.models[bedrock].params).toEqual({ temperature: 0 });
    } finally {
      vi.doUnmock("./model-profiles/api-key-cache.generated.js");
      vi.resetModules();
    }
  });

  const modelProfileId = "openclaw/anthropic-opus-sonnet-5";
  const opus55Default = {
    modelProfileId: "openclaw/anthropic-opus-5-5",
    modelProfileDefaultThinkingLevel: "medium",
  } as const;

  it.each(["opus", "sonnet"])(
    "keeps the ordinary high default and full ladder for Claude %s 5",
    (family) => {
      const modelId = `claude-${family}-5`;
      const input = { provider: "anthropic", agentRuntime: "openclaw", modelId };
      const legacy = resolveThinkingProfile(input);
      const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "adaptive", "max"];
      expect(legacy).toStrictEqual({ levels: levels.map((id) => ({ id })), defaultLevel: "high" });
      expect(resolveThinkingProfile({ ...input, modelId: `${family}-5` })).toStrictEqual(legacy);
      expect(resolveThinkingProfile({ ...input, ...opus55Default })).toStrictEqual(legacy);
      const prepared = {
        ...input,
        modelProfileId,
        modelProfileDefaultThinkingLevel: "high" as const,
      };
      expect(
        resolveThinkingProfile({ ...prepared, modelProfileDefaultThinkingLevel: "xhigh" }),
      ).toStrictEqual({ ...legacy, requestedDefaultLevel: "xhigh" });
      expect(resolveThinkingProfile({ ...prepared, agentRuntime: "claude-cli" })).toStrictEqual(
        legacy,
      );
      const expected = { ...legacy, requestedDefaultLevel: "high" };
      expect(resolveThinkingProfile(prepared)).toStrictEqual(expected);
      expect(
        resolveThinkingProfile({ ...prepared, thinkingLevelMap: { high: null } }),
      ).toStrictEqual(expected);
      expect(
        resolveThinkingProfile({
          ...prepared,
          modelId: `${modelId}-20261101`,
          params: { canonicalModelId: `anthropic/CLAUDE.${family}.5` },
        }),
      ).toStrictEqual(expected);
    },
  );

  it.each([
    ["us.anthropic.claude-opus-5-v1:0", "claude-opus-5"],
    ["team/claude-sonnet-5-20261101", "sonnet-5"],
  ])(
    "keeps alternate profile intent separate from the %s native ladder",
    (modelId, canonicalModelId) => {
      const params = Object.freeze({ canonicalModelId });
      const input = Object.freeze({
        provider: "anthropic",
        agentRuntime: "openclaw",
        modelId,
        params,
      });
      const legacy = resolveThinkingProfile(input);
      expect(
        resolveThinkingProfile({
          ...input,
          modelProfileId,
          modelProfileDefaultThinkingLevel: "low",
        }),
      ).toStrictEqual({ ...legacy, requestedDefaultLevel: "low" });
      expect(legacy?.defaultLevel).toBe("high");
      expect(input.params).toEqual({ canonicalModelId });
    },
  );

  it.each([
    ["deployment", "claude-opus-5"],
    ["deployment", "claude-sonnet-5-20261101"],
    ["opus", "claude-opus-5"],
    ["claude-sonnet-5-5", "sonnet-5"],
    ["claude-opus-5-1", "claude-opus-5"],
  ])("keeps native policy for %s with 5.0 metadata %s", (modelId, canonicalModelId) => {
    const input = {
      provider: "anthropic",
      agentRuntime: "openclaw",
      modelId,
      params: { canonicalModelId },
    };
    const legacy = resolveThinkingProfile(input);
    expect(legacy?.defaultLevel).toBe("high");
    expect(legacy).not.toHaveProperty("requestedDefaultLevel");
    expect(
      resolveThinkingProfile({ ...input, modelProfileId, modelProfileDefaultThinkingLevel: "low" }),
    ).toStrictEqual(legacy);
  });

  it.each(["", "   ", "claude-opus-5-1", "gpt-5.5"])(
    "does not consume 5.0 profile intent after a nonmatching canonical identity %j",
    (canonicalModelId) => {
      expect(
        resolveThinkingProfile({
          provider: "anthropic",
          agentRuntime: "openclaw",
          modelId: "claude-opus-5",
          params: { canonicalModelId },
          modelProfileId,
          modelProfileDefaultThinkingLevel: "low",
        }),
      ).not.toHaveProperty("requestedDefaultLevel");
    },
  );

  it.each([
    ["opus-5", undefined, "5", true],
    ["opus", undefined, "5-6", true],
    ["sonnet", undefined, "5-6", false],
    ["sonnet-5", "claude-opus-5", "5", false],
    ["opus", "claude-sonnet-5-6", "5-6", false],
  ] as const)(
    "retains cohort intent and admits family intent only on an eligible %s route",
    (modelId, canonicalModelId, release, acceptsOpus) => {
      const input = {
        provider: "anthropic",
        agentRuntime: "openclaw",
        modelId,
        ...(canonicalModelId ? { params: { canonicalModelId } } : {}),
      };
      const native = resolveThinkingProfile(input);
      const expected = { ...native, requestedDefaultLevel: "low" };
      const profileInput = { ...input, modelProfileDefaultThinkingLevel: "low" as const };
      expect(
        resolveThinkingProfile({
          ...profileInput,
          modelProfileId: `openclaw/anthropic-opus-sonnet-${release}`,
        }),
      ).toStrictEqual(expected);
      expect(
        resolveThinkingProfile({
          ...profileInput,
          modelProfileId: `openclaw/anthropic-opus-${release}`,
        }),
      ).toStrictEqual(acceptsOpus ? expected : native);
    },
  );

  it.each(["https://api.anthropic.com", "https://proxy.example/v1", undefined])(
    "uses the prepared Opus 5.5 default without changing its ladder (%s)",
    (baseUrl) => {
      vi.stubEnv("ANTHROPIC_BASE_URL", "https://proxy.example/v1");
      try {
        const input = {
          provider: "anthropic",
          modelId: "deployment",
          params: { canonicalModelId: "anthropic/CLAUDE.OPUS.5.5" },
          agentRuntime: "openclaw",
          api: "anthropic-messages",
          baseUrl,
        };
        const legacy = resolveThinkingProfile(input);
        expect(legacy).toMatchObject({
          defaultLevel: "medium",
          preserveWhenCatalogReasoningFalse: true,
        });
        expect(
          resolveThinkingProfile({ ...input, modelProfileDefaultThinkingLevel: "high" }),
        ).toEqual({
          ...legacy,
          requestedDefaultLevel: "high",
        });
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it("accepts the prepared Sonnet 5.5 default without changing its existing ladder", () => {
    const input = {
      provider: "anthropic",
      modelId: "deployment",
      params: { canonicalModelId: "anthropic/CLAUDE.SONNET.5.5" },
      agentRuntime: "openclaw",
    };
    const legacy = resolveThinkingProfile(input);
    expect(legacy).toEqual({
      levels: ["off", "low", "medium", "high", "xhigh", "max"].map((id) => ({ id })),
      defaultLevel: "high",
    });
    expect(
      resolveThinkingProfile({ ...input, modelProfileDefaultThinkingLevel: "medium" }),
    ).toEqual({
      ...legacy,
      requestedDefaultLevel: "medium",
    });
    expect(resolveThinkingProfile({ ...input, ...opus55Default })).toStrictEqual({
      ...legacy,
      requestedDefaultLevel: "medium",
    });
  });

  it.each([
    { disabledThinking: true, xhighEffort: true, defaultLevel: "off" },
    { disabledThinking: true, xhighEffort: false, defaultLevel: "adaptive" },
    { disabledThinking: false, xhighEffort: true, defaultLevel: "adaptive" },
  ])(
    "uses the listed Opus 4.8 capabilities (disabled=$disabledThinking, xhigh=$xhighEffort)",
    ({ disabledThinking, xhighEffort, defaultLevel }) => {
      const profile = resolveThinkingProfile({
        provider: "anthropic",
        agentRuntime: "openclaw",
        modelId: "deployment",
        params: {
          canonicalModelId: "anthropic/claude-opus-4-8",
          claudeCapabilities: {
            adaptiveThinking: true,
            disabledThinking,
            xhighEffort,
            maxEffort: true,
          },
        },
        ...opus55Default,
      });
      expect(profile?.defaultLevel).toBe(defaultLevel);
      expect(profile).not.toHaveProperty("requestedDefaultLevel");
      expect(profile?.levels.some(({ id }) => id === "off")).toBe(disabledThinking);
      expect(profile?.levels.some(({ id }) => id === "xhigh")).toBe(
        disabledThinking && xhighEffort,
      );
    },
  );

  it.each([
    ["anthropic", "openclaw", "claude-opus-4-6", "adaptive"],
    ["anthropic", "openclaw", "claude-opus-4-7", "off"],
    ["anthropic", "openclaw", "claude-opus-4-8", "off"],
    ["anthropic", "claude-cli", "claude-opus-4-8", "off"],
    ["anthropic", "openclaw", "claude-opus-5", "high"],
    ["anthropic", "openclaw", "claude-sonnet-5", "high"],
    ["anthropic", "openclaw", "claude-opus-5-1", "high"],
    ["anthropic", "openclaw", "claude-sonnet-5-50", "high"],
    ["anthropic", "claude-cli", "claude-opus-5", "high"],
    ["anthropic", "claude-cli", "claude-sonnet-5", "high"],
    ["anthropic", undefined, "claude-opus-5", "high"],
    ["anthropic", undefined, "claude-sonnet-5", "high"],
    ["claude-cli", "claude-cli", "claude-opus-5", "high"],
    ["claude-cli", "claude-cli", "claude-sonnet-5", "high"],
    ["anthropic", "claude-cli", "claude-opus-5-5", "medium"],
    ["anthropic", undefined, "claude-opus-5-5", "medium"],
    ["claude-cli", "claude-cli", "claude-opus-5-5", "medium"],
    ["amazon-bedrock", "openclaw", "us.anthropic.claude-opus-5-5-v1:0", undefined],
    ["anthropic", "claude-cli", "claude-sonnet-5-5", "high"],
    ["anthropic", undefined, "claude-sonnet-5-5", "high"],
    ["claude-cli", "claude-cli", "claude-sonnet-5-5", "high"],
    ["anthropic", "claude-cli", "claude-haiku-5-5", "medium"],
    ["anthropic", undefined, "claude-haiku-5-5", "medium"],
    ["claude-cli", "claude-cli", "claude-haiku-5-5", "medium"],
    ["amazon-bedrock", "openclaw", "us.anthropic.claude-haiku-5-5-v1:0", undefined],
  ] as const)(
    "keeps %s/%s/%s on its existing default",
    (provider, agentRuntime, modelId, expected) => {
      const profile = resolveThinkingProfile({
        provider,
        agentRuntime,
        modelId,
        modelProfileDefaultThinkingLevel: "xhigh",
      });
      expect(profile?.defaultLevel).toBe(expected);
      expect(profile ?? {}).not.toHaveProperty("requestedDefaultLevel");
    },
  );

  it("accepts the prepared Haiku 5.5 default without changing its existing ladder", () => {
    const input = {
      provider: "anthropic",
      modelId: "deployment",
      params: { canonicalModelId: "anthropic/CLAUDE.HAIKU.5.5" },
      agentRuntime: "openclaw",
    };
    const legacy = resolveThinkingProfile(input);
    expect(legacy).toEqual({
      levels: ["off", "low", "medium", "high", "xhigh", "max"].map((id) => ({ id })),
      defaultLevel: "medium",
    });
    expect(resolveThinkingProfile({ ...input, modelProfileDefaultThinkingLevel: "high" })).toEqual({
      ...legacy,
      requestedDefaultLevel: "high",
    });
  });

  it("keeps the claude-sonnet-5-5 thinking profile identical across API and CLI routes", () => {
    const modelId = "claude-sonnet-5-5";
    expect(resolveThinkingProfile({ provider: "claude-cli", modelId })).toEqual(
      resolveThinkingProfile({ provider: "anthropic", modelId }),
    );
  });

  it("keeps direct-only Mythos thinking disabled on the CLI route", () => {
    expect(resolveThinkingProfile({ provider: "claude-cli", modelId: "claude-mythos-5" })).toEqual({
      levels: [{ id: "off" }],
      defaultLevel: "off",
    });
  });

  it.each([
    ["amazon-bedrock", "us.anthropic.claude-opus-5-v1:0"],
    ["google-vertex", "claude-sonnet-5"],
  ])("leaves Claude 5 thinking policy to %s", (provider, modelId) => {
    expect(
      resolveThinkingProfile({
        provider,
        modelId,
        agentRuntime: "openclaw",
        modelProfileId,
        modelProfileDefaultThinkingLevel: "high",
      }),
    ).toBeNull();
  });

  it("does not expose Anthropic thinking profiles for unrelated providers", () => {
    expect(resolveThinkingProfile({ provider: "openai", modelId: "claude-opus-4-7" })).toBeNull();
  });
});

it.each([
  ["api_key", 1_800_000],
  ["oauth", 3_600_000],
] as const)("resolves %s proactive cadence without writing retired config", (mode, cadence) => {
  const config: OpenClawConfig = {
    auth: { profiles: { "anthropic:default": { provider: "anthropic", mode } } },
    agents: { defaults: {} },
  };
  expect(resolveProactiveCadenceMs({ config, env: {} })).toBe(cadence);
  expect(applyConfigDefaults({ config, env: {} }).agents?.defaults).not.toHaveProperty("heartbeat");
});
