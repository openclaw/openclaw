import type { ProviderRuntimeModel } from "openclaw/plugin-sdk/plugin-entry";
import { registerSingleProviderPlugin } from "openclaw/plugin-sdk/plugin-test-runtime";
import { assert, describe, expect, it } from "vitest";
import plugin from "./index.js";

const nativeBaseUrls = ["https://api.together.xyz/v1", "https://api.together.ai/v1"];

function model(
  baseUrl: string,
  overrides: Partial<ProviderRuntimeModel> = {},
): ProviderRuntimeModel {
  return {
    id: "synthetic-model",
    name: "Synthetic Together model",
    provider: "together",
    api: "openai-completions",
    baseUrl,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 8192,
    maxTokens: 128,
    ...overrides,
  };
}

async function normalize(candidate: ProviderRuntimeModel) {
  const provider = await registerSingleProviderPlugin(plugin);
  expect(provider.id).toBe("together");
  assert(provider.normalizeResolvedModel, "Expected Together model normalization");
  return provider.normalizeResolvedModel({
    provider: candidate.provider,
    modelId: candidate.id,
    model: candidate,
  });
}

describe("registered Together model compatibility", () => {
  it.each(nativeBaseUrls.flatMap((baseUrl) => [baseUrl, `${baseUrl}/`, ` ${baseUrl}/// `]))(
    "defaults cache compatibility only for the native route %s",
    async (baseUrl) => {
      const candidate = model(baseUrl);
      const before = structuredClone(candidate);
      const normalized = await normalize(candidate);
      assert(normalized, "Expected Together normalized model");
      expect(normalized).toEqual({
        ...candidate,
        compat: { supportsPromptCacheKey: true, supportsLongCacheRetention: false },
      });
      expect(candidate).toEqual(before);
      expect(await normalize(normalized)).toBe(normalized);
    },
  );

  describe.each(nativeBaseUrls)("%s explicit compatibility", (baseUrl) => {
    it.each([
      [false, false],
      [false, true],
      [true, false],
      [true, true],
    ])("preserves cache key=%s and long retention=%s", async (cacheKey, longRetention) => {
      const candidate = model(baseUrl, {
        compat: {
          supportsPromptCacheKey: cacheKey,
          supportsLongCacheRetention: longRetention,
          supportsStore: false,
        },
      });
      const before = structuredClone(candidate);
      expect(await normalize(candidate)).toBe(candidate);
      expect(candidate).toEqual(before);
    });

    it.each([
      {
        compat: { supportsPromptCacheKey: false },
        expected: { supportsPromptCacheKey: false, supportsLongCacheRetention: false },
      },
      {
        compat: { supportsLongCacheRetention: true },
        expected: { supportsPromptCacheKey: true, supportsLongCacheRetention: true },
      },
    ])("fills only omitted flags beside $compat", async ({ compat, expected }) => {
      const candidate = model(baseUrl, { compat: { ...compat, supportsStore: false } });
      const before = structuredClone(candidate);
      expect(await normalize(candidate)).toEqual({
        ...candidate,
        compat: { ...expected, supportsStore: false },
      });
      expect(candidate).toEqual(before);
    });
  });

  it.each([
    ["https://proxy.example/v1", "openai-completions"],
    ["https://api.together.xyz/custom/v1", "openai-completions"],
    ["https://api.together.xyz/v1", "openai-responses"],
    ["https://api.together.ai/v1", "anthropic-messages"],
  ])("leaves %s on %s unchanged", async (baseUrl, api) => {
    const candidate = model(baseUrl, { api, compat: { supportsStore: false } });
    const before = structuredClone(candidate);
    expect(await normalize(candidate)).toBe(candidate);
    expect(candidate).toEqual(before);
    expect(candidate.compat).not.toHaveProperty("supportsPromptCacheKey");
    expect(candidate.compat).not.toHaveProperty("supportsLongCacheRetention");
  });
});
