import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { ModelDefinitionConfig } from "openclaw/plugin-sdk/provider-model-types";
import { describe, expect, it, vi } from "vitest";
import { parseAnthropicModelRef } from "./claude-model-refs.js";
import anthropicManifest from "./openclaw.plugin.json" with { type: "json" };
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

  it.each([false, true])(
    "does not globally select a saved native account reference (ordered: %s)",
    (ordered) => {
      const model = "anthropic/claude-sonnet-4-5";
      const config: OpenClawConfig = {
        auth: {
          profiles: { "claude-cli:account": { provider: "claude-cli", mode: "api_key" } },
          ...(ordered ? { order: { "claude-cli": ["claude-cli:account"] } } : {}),
        },
        agents: {
          defaults: {
            model: { primary: model, fallbacks: ["anthropic/claude-haiku-4-5"] },
            subagents: { model },
          },
          entries: { main: {}, other: {} },
        },
      };
      expect(applyConfigDefaults({ config, env: {} })).toEqual(config);
      config.agents!.entries!.main = {
        model: { primary: model + "@claude-cli:account", fallbacks: [] },
        models: { [model]: { agentRuntime: { id: "claude-cli" } } },
      };
      const selected = applyConfigDefaults({ config, env: {} });
      expect(selected).toEqual(config);
      expect(applyConfigDefaults({ config: selected, env: {} })).toEqual(config);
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
  });

  it.each([
    ["anthropic", "openclaw", "claude-opus-5", "high"],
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

it("declares the shipped subscription setup and separate advanced token", () => {
  const subscription = anthropicManifest.providerAuthChoices.find(
    (choice) => choice.method === "subscription",
  );
  expect(subscription).toMatchObject({
    provider: "anthropic",
    choiceId: "claude-subscription",
    appGuidedAuth: "oauth",
  });
  expect(subscription).not.toHaveProperty("credentialOnly", true);
  const token = anthropicManifest.providerAuthChoices.find(
    (choice) => choice.method === "setup-token",
  );
  expect(token).toMatchObject({ credentialOnly: true, appGuidedSecret: true });
  expect(token).not.toHaveProperty("appGuidedAuth");
});
