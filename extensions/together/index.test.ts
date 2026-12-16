import { createOpenAICompletionsTransportStreamFn } from "@openclaw/ai/transports";
import { streamSimple } from "openclaw/plugin-sdk/llm";
import type { ProviderRuntimeModel } from "openclaw/plugin-sdk/plugin-entry";
import { registerSingleProviderPlugin } from "openclaw/plugin-sdk/plugin-test-runtime";
import { assert, describe, expect, it, onTestFinished, vi } from "vitest";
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

  it.each(nativeBaseUrls)("sends cache fields on both Completions paths at %s", async (baseUrl) => {
    const requests: Request[] = [];
    const capture = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      requests.push(new Request(input, init));
      return new Response(
        'data: {"id":"together-test","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { headers: { "content-type": "text/event-stream" } },
      );
    });
    onTestFinished(() => {
      capture.mockRestore();
    });
    const sessionId = "synthetic-session";
    const key = { prompt_cache_key: sessionId };
    for (const [compat, retention, expected] of [
      [{}, undefined, key],
      [{}, "long", key],
      [{ supportsLongCacheRetention: true }, "none", {}],
      [{ supportsLongCacheRetention: true }, "long", { ...key, prompt_cache_retention: "24h" }],
      [{ supportsLongCacheRetention: true, supportsPromptCacheKey: false }, "long", {}],
    ] as const) {
      const normalized = await normalize(model(baseUrl, { compat }));
      assert(normalized);
      for (const streamFn of [createOpenAICompletionsTransportStreamFn(), streamSimple]) {
        const stream = await streamFn(
          normalized,
          { messages: [{ role: "user", content: "Hello", timestamp: 1 }] },
          {
            apiKey: "synthetic-unused-key",
            sessionId,
            ...(retention ? { cacheRetention: retention } : {}),
          },
        );
        const result = await stream.result();
        expect(result.stopReason, result.errorMessage).toBe("stop");
        expect(requests).toHaveLength(1);
        const request = requests.pop();
        assert(request);
        expect(request.url).toBe(`${baseUrl}/chat/completions`);
        const body: unknown = await request.json();
        assert(body && typeof body === "object");
        expect(body).toMatchObject({ model: normalized.id, stream: true });
        expect(
          Object.fromEntries(
            Object.entries(body).filter(([name]) => name.startsWith("prompt_cache_")),
          ),
        ).toStrictEqual(expected);
      }
    }
  });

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
