import assert from "node:assert/strict";
import { registerSingleProviderPlugin } from "openclaw/plugin-sdk/plugin-test-runtime";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import * as guard from "openclaw/plugin-sdk/ssrf-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import bedrockMantlePlugin from "./index.js";

const env = { AWS_BEARER_TOKEN_BEDROCK: "test-token", AWS_REGION: "us-east-1" };
const getTokenProvider = vi.hoisted(() => vi.fn());
vi.mock("@aws/bedrock-token-generator", () => ({ getTokenProvider }));

describe("amazon-bedrock-mantle provider plugin", () => {
  let provider: Awaited<ReturnType<typeof registerSingleProviderPlugin>>;
  beforeEach(async () => {
    vi.restoreAllMocks();
    getTokenProvider.mockReset().mockReturnValue(async () => "synthetic-iam-token");
    provider = await registerSingleProviderPlugin(bedrockMantlePlugin);
  });
  afterEach(() => vi.useRealTimers());
  const catalog = (config = {}, bearerToken = env.AWS_BEARER_TOKEN_BEDROCK) =>
    provider.catalog?.run({
      config,
      env: { ...env, AWS_BEARER_TOKEN_BEDROCK: bearerToken },
    } as never);
  const mockModels = (data: unknown[]) =>
    vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ data }));

  it.each(["chat", "decision"] as const)(
    "prepares %s credentials without requiring chat model limits",
    async (capability) => {
      const prepare = provider.prepareRuntimeAuthV2;
      assert(prepare, "expected capability-aware auth hook");
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockRejectedValue(new Error("unexpected fetch"));
      expect(
        await prepare({
          capability,
          provider: "amazon-bedrock-mantle",
          modelId: "fixture-model",
          model: { id: "fixture-model", provider: "amazon-bedrock-mantle" },
          apiKey: "fixture-token",
          authMode: "api-key",
          env,
        }),
      ).toEqual({ apiKey: "fixture-token" });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(getTokenProvider).not.toHaveBeenCalled();
    },
  );

  it.each(["chat", "decision"] as const)(
    "prepares %s ambient AWS credentials",
    async (capability) => {
      vi.useFakeTimers();
      vi.setSystemTime(1000);
      const prepare = provider.prepareRuntimeAuthV2;
      assert(prepare, "expected capability-aware auth hook");
      expect(
        await prepare({
          capability,
          provider: "amazon-bedrock-mantle",
          modelId: "fixture-model",
          model: { id: "fixture-model", provider: "amazon-bedrock-mantle" },
          apiKey: "__aws_sdk_auth__",
          authMode: "aws-sdk",
          env,
        }),
      ).toEqual({ apiKey: "synthetic-iam-token", expiresAt: 7201000 });
    },
  );

  it.each([
    { caller: 30_000, published: 1_000, expected: 30_000 },
    { caller: 1_000, published: 30_000, expected: 1_000 },
    { caller: undefined, published: 1_000, expected: 30_000 },
    { caller: -1, published: 1_000, expected: 30_000 },
  ])(
    "uses the model listing deadline from the catalog call (caller=$caller, published=$published)",
    async ({ caller, published, expected }) => {
      const key = "plugin.amazon-bedrock-mantle.model-discovery";
      vi.stubEnv("OPENCLAW_TIMEOUTS", undefined);
      setRuntimeConfigSnapshot({ timeouts: { [key]: published } });
      try {
        const request = vi
          .spyOn(guard, "fetchWithSsrFGuard")
          .mockImplementation(async ({ url }) => ({
            response: Response.json({ data: [{ id: "fixture-chat" }] }),
            finalUrl: url,
            release: async () => {},
          }));
        const result = await catalog(
          { timeouts: caller === undefined ? {} : { [key]: caller } },
          "fixture-" + String(caller),
        );
        expect(result).toMatchObject({
          provider: {
            models: expect.arrayContaining([expect.objectContaining({ id: "fixture-chat" })]),
          },
        });
        expect(request).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ timeoutMs: expected }),
        );
      } finally {
        clearRuntimeConfigSnapshot();
        vi.unstubAllEnvs();
      }
    },
  );

  it("uses live plugin config to disable catalog discovery", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected fetch"));
    const result = await catalog({
      plugins: {
        entries: {
          "amazon-bedrock-mantle": { config: { discovery: { enabled: false } } },
        },
      },
    });

    expect(result).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("returns raw discovery for the host to merge with materialized config", async () => {
    const fetchMock = mockModels([
      { id: "anthropic.claude-opus-4-7", object: "model", input_modalities: ["text", "image"] },
    ]);
    const result = await catalog({
      models: {
        providers: {
          "amazon-bedrock-mantle": {
            baseUrl: "https://explicit.example.test/v1",
            models: [{ id: "anthropic.claude-opus-4-7", input: ["text"] }],
          },
        },
      },
    });

    assert(result && "provider" in result, "expected single provider catalog result");
    expect(result.provider.baseUrl).toBe("https://bedrock-mantle.us-east-1.api.aws/v1");
    expect(result.provider.models[0]?.input).toEqual(["text", "image"]);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("classifies rate limit errors for failover", () => {
    const classify = (errorMessage: string) =>
      provider.classifyFailoverReason?.({ errorMessage } as never);
    expect(classify("rate_limit exceeded")).toBe("rate_limit");
    expect(classify("429 Too Many Requests")).toBe("rate_limit");
    expect(classify("some other error")).toBeUndefined();
    expect(classify("overloaded_error")).toBe("overloaded");
  });

  it("registers discovered OpenAI GPT models on the Responses route", async () => {
    mockModels([{ id: "openai.gpt-5.6-luna" }, { id: "openai.gpt-oss-120b" }]);
    const result = await catalog({}, "test-openai-route-token");
    assert(result && "provider" in result, "expected single provider catalog result");
    expect(
      result.provider.models.find((model) => model.id === "openai.gpt-5.6-luna"),
    ).toMatchObject({
      api: "openai-responses",
      baseUrl: "https://bedrock-mantle.us-east-1.api.aws/openai/v1",
    });
    const oss = result.provider.models.find((model) => model.id === "openai.gpt-oss-120b");
    expect(oss?.api ?? result.provider.api).toBe("openai-completions");
    expect(oss).not.toHaveProperty("baseUrl");
  });

  it.each(["claude-opus-5-6", "claude-sonnet-5-6"])(
    "uses Messages for listed %s only",
    async (id) => {
      mockModels([{ id: `anthropic.${id}` }]);
      const result = await catalog({}, `test-${id}`);
      assert(result && "provider" in result);
      expect(result.provider.models.filter((m) => m.id.endsWith("-5-6"))).toMatchObject([
        {
          id: `anthropic.${id}`,
          api: "anthropic-messages",
          input: ["text", "image"],
          params: { canonicalModelId: id },
          contextWindow: 1_000_000,
          maxTokens: 128_000,
        },
      ]);
    },
  );

  it("provides a custom stream only for Mantle Anthropic models", () => {
    const createStream = (modelId: string, api: string) =>
      provider.createStreamFn?.({
        provider: "amazon-bedrock-mantle",
        modelId,
        model: { api },
      } as never);
    expect(typeof createStream("anthropic.claude-opus-4-7", "anthropic-messages")).toBe("function");
    expect(createStream("openai.gpt-oss-120b", "openai-completions")).toBeUndefined();
  });

  it.each([
    {
      id: "claude-opus-5",
      staleCost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      expectedCost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
    },
    {
      id: "claude-sonnet-5",
      staleCost: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
      expectedCost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    },
  ])(
    "restores missing or stale $id pricing during runtime normalization",
    ({ id, staleCost, expectedCost }) => {
      vi.useFakeTimers();
      vi.setSystemTime(Date.UTC(2026, 8, 1));
      for (const cost of [undefined, staleCost]) {
        const normalized = provider.normalizeResolvedModel?.({
          provider: "amazon-bedrock-mantle",
          modelId: `anthropic.${id}`,
          model: { params: { canonicalModelId: id }, cost },
        } as never);
        expect(normalized?.cost).toEqual(expectedCost);
      }
    },
  );

  it.each([
    {
      id: "claude-opus-5-6",
      configuredCost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
    },
    {
      id: "claude-sonnet-5-6",
      configuredCost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
    },
    {
      id: "claude-opus-5-5",
      configuredCost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
    },
    {
      id: "claude-sonnet-5-5",
      configuredCost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
    },
  ])(
    "keeps the configured price of $id instead of forcing its 5.0 sibling's",
    ({ id, configuredCost }) => {
      const normalized = provider.normalizeResolvedModel?.({
        provider: "amazon-bedrock-mantle",
        modelId: `anthropic.${id}`,
        model: { params: { canonicalModelId: id }, cost: configuredCost },
      } as never);
      expect(normalized?.cost ?? configuredCost).toEqual(configuredCost);
    },
  );
});
