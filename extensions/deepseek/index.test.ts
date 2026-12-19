import { expectDefined } from "@openclaw/normalization-core";
import { createDeferred } from "openclaw/plugin-sdk/concurrency-runtime";
import type { Context, Model, StreamFunction } from "openclaw/plugin-sdk/llm";
import { createAssistantMessageEventStream } from "openclaw/plugin-sdk/llm";
import { registerSingleProviderPlugin } from "openclaw/plugin-sdk/plugin-test-runtime";
import {
  clearLiveCatalogCacheForTests,
  type LiveModelCatalogFetchGuard,
} from "openclaw/plugin-sdk/provider-catalog-live-runtime";
import type { ProviderCatalogContext } from "openclaw/plugin-sdk/provider-catalog-shared";
import { buildOpenAICompletionsParams } from "openclaw/plugin-sdk/provider-transport-runtime";
import { createProviderUsageFetch, makeResponse } from "openclaw/plugin-sdk/test-env";
import { makeAgentAssistantMessage } from "openclaw/plugin-sdk/test-fixtures";
import { afterEach, expect, it, vi } from "vitest";
import { makeTextToolResult } from "../test-support/message-fixtures.test-support.js";
import { createDeepSeekV4ThinkingWrapper } from "./api.js";
import deepseekPlugin from "./index.js";
import { DEEPSEEK_MODEL_CATALOG } from "./models.js";
import { applyDeepSeekConfig } from "./onboard.js";
import manifest from "./openclaw.plugin.json" with { type: "json" };
import { buildDeepSeekProvider } from "./provider-catalog.js";
import discovery from "./provider-discovery.js";

const { catalogFetch } = vi.hoisted(() => ({ catalogFetch: vi.fn<LiveModelCatalogFetchGuard>() }));
vi.mock("openclaw/plugin-sdk/ssrf-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/ssrf-runtime")>()),
  fetchWithSsrFGuard: catalogFetch,
}));

afterEach(() => {
  clearLiveCatalogCacheForTests();
  catalogFetch.mockReset();
});

function catalogContext(): ProviderCatalogContext {
  return {
    config: {},
    env: {},
    resolveProviderApiKey: vi.fn(() => ({ apiKey: "synthetic-key" })),
    resolveProviderAuth: () => ({ apiKey: undefined, mode: "none", source: "none" }),
    manifestModelDefaults: {
      models: [{ id: "deepseek-v4-flash", compat: { defaultThinkingLevel: "low" } }],
    },
  };
}

it("keeps standalone and onboarding defaults plain while captured values own catalog hooks", async () => {
  const original = structuredClone(DEEPSEEK_MODEL_CATALOG);
  const originalManifest = structuredClone(manifest);
  const configured = applyDeepSeekConfig({ models: { mode: "replace" } });
  const standalone = buildDeepSeekProvider();
  expect(standalone.models).toBe(DEEPSEEK_MODEL_CATALOG);
  const flash = expectDefined(manifest.modelCatalog.providers.deepseek.models[0], "Flash row");
  expect(flash).toMatchObject({
    id: "deepseek-v4-flash",
    compat: { defaultThinkingLevel: "high" },
  });
  expect(Object.getOwnPropertySymbols(flash.compat)).toEqual([]);
  expect(standalone.models.map((row) => row.id)).toEqual([
    "deepseek-v4-flash",
    "deepseek-v4-pro",
    "deepseek-v4-flash-vision-exp",
    "deepseek-flash",
  ]);
  for (const row of standalone.models) {
    const raw = expectDefined(
      manifest.modelCatalog.providers.deepseek.models.find((entry) => entry.id === row.id),
      "DeepSeek manifest model",
    );
    expect(row).toMatchObject(raw);
    expect(row.compat).toStrictEqual(raw.compat);
  }

  expect(standalone.models.map((model) => model.compat?.defaultThinkingLevel)).toEqual([
    "high",
    "high",
    "high",
    "high",
  ]);
  expect(configured.models?.providers?.deepseek?.models).toEqual(
    standalone.models.map(({ family: _family, ...model }) => model),
  );
  expect(standalone.models.flatMap((model) => Object.getOwnPropertySymbols(model.compat!))).toEqual(
    [],
  );

  const ctx = catalogContext();
  const provider = await registerSingleProviderPlugin(deepseekPlugin);
  for (const hook of [provider.staticCatalog, discovery.staticCatalog]) {
    const result = await hook!.run(ctx);
    expect(
      result && "provider" in result && result.provider.models[0]?.compat?.defaultThinkingLevel,
    ).toBe("low");
  }
  expect(DEEPSEEK_MODEL_CATALOG).toEqual(original);
  expect(manifest).toEqual(originalManifest);
  expect(ctx.resolveProviderApiKey).not.toHaveBeenCalled();
  expect(catalogFetch).not.toHaveBeenCalled();
});

it("retains strict authenticated discovery and metadata with captured defaults", async () => {
  const ctx = catalogContext();
  const release = vi.fn(async () => {});
  catalogFetch.mockResolvedValue({
    response: Response.json({ data: [{ id: "deepseek-v4-flash" }, { id: "deepseek-v4-pro" }] }),
    finalUrl: "https://api.deepseek.com/models",
    release,
  });
  const provider = await registerSingleProviderPlugin(deepseekPlugin);
  const result = await provider.catalog!.run(ctx);
  expect(result && "provider" in result && result.provider.models).toMatchObject([
    {
      id: "deepseek-v4-flash",
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 1_000_000,
      maxTokens: 384_000,
      cost: { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 },
      thinkingLevelMap: { xhigh: "high", max: "max" },
      compat: { defaultThinkingLevel: "low", codeMode: "preferred" },
    },
    {
      id: "deepseek-v4-pro",
      reasoning: true,
      input: ["text"],
      contextWindow: 1_000_000,
      maxTokens: 384_000,
      cost: { input: 1.32, output: 3.96, cacheRead: 0.044, cacheWrite: 0 },
      thinkingLevelMap: { xhigh: "high", max: "max" },
      compat: { defaultThinkingLevel: "high", codeMode: "preferred" },
    },
  ]);
  expect(ctx.resolveProviderApiKey).toHaveBeenCalledWith("deepseek");
  expect(catalogFetch).toHaveBeenCalledOnce();
  expect(catalogFetch.mock.calls[0]?.[0]).toMatchObject({
    url: "https://api.deepseek.com/models",
  });
  expect(new Headers(catalogFetch.mock.calls[0]?.[0].init?.headers).get("Authorization")).toBe(
    "Bearer synthetic-key",
  );
  expect(result?.outcomes).toMatchObject([
    {
      provider: "deepseek",
      status: "ready",
      modelIdCatalog: { modelIds: ["deepseek-v4-flash", "deepseek-v4-pro"] },
    },
  ]);
  expect(release).toHaveBeenCalledOnce();
});

it("does not discover outside its provider scope or without credentials", async () => {
  const provider = await registerSingleProviderPlugin(deepseekPlugin);
  const ctx = catalogContext();
  expect(await provider.catalog!.run({ ...ctx, providerIds: [] })).toBeNull();
  expect(ctx.resolveProviderApiKey).not.toHaveBeenCalled();
  expect(
    await provider.catalog!.run({ ...ctx, resolveProviderApiKey: () => ({ apiKey: undefined }) }),
  ).toBeNull();
  expect(catalogFetch).not.toHaveBeenCalled();
});

it("keeps a successful empty account catalog empty", async () => {
  catalogFetch.mockResolvedValue({
    response: Response.json({ data: [] }),
    finalUrl: "https://api.deepseek.com/models",
    release: async () => {},
  });
  const provider = await registerSingleProviderPlugin(deepseekPlugin);
  const result = await provider.catalog!.run(catalogContext());
  expect(result && "provider" in result && result.provider.models).toEqual([]);
  expect(result?.outcomes).toMatchObject([
    { provider: "deepseek", status: "ready", modelIdCatalog: { modelIds: [] } },
  ]);
});

it("keeps catalog cancellation unavailable without substituting static models", async () => {
  const controller = new AbortController();
  const reason = new Error("synthetic catalog cancelled");
  const started = createDeferred();
  const responseReady = createDeferred();
  const release = vi.fn(async () => {});
  catalogFetch.mockImplementation(async ({ url }) => {
    started.resolve();
    await responseReady.promise;
    return {
      response: Response.json({ data: [{ id: "deepseek-v4-flash" }] }),
      finalUrl: url,
      release,
    };
  });
  const provider = await registerSingleProviderPlugin(deepseekPlugin);
  const pending = provider.catalog!.run({ ...catalogContext(), signal: controller.signal });
  await started.promise;
  const follower = provider.catalog!.run(catalogContext());
  const settled = Promise.allSettled([pending, follower]);
  try {
    controller.abort(reason);
    expect(await pending).toEqual({
      providers: {},
      outcomes: [{ provider: "deepseek", status: "unavailable" }],
    });
    expect(catalogFetch).toHaveBeenCalledOnce();
    expect(release).not.toHaveBeenCalled();
  } finally {
    responseReady.resolve();
    await settled;
  }
  expect(await follower).toMatchObject({
    provider: { models: [{ id: "deepseek-v4-flash", compat: { defaultThinkingLevel: "low" } }] },
    outcomes: [{ provider: "deepseek", status: "ready" }],
  });
  expect(catalogFetch).toHaveBeenCalledOnce();
  expect(release).toHaveBeenCalledOnce();
});

it.each([
  [undefined, "high"],
  ["none", undefined],
  ["off", undefined],
  ["minimal", "low"],
  ["low", "low"],
  ["medium", "high"],
  ["high", "high"],
  ["xhigh", "high"],
  ["max", "max"],
] as const)("public wrapper maps %s effort and replay", async (thinkingLevel, effort) => {
  expect.hasAssertions();
  const provider = buildDeepSeekProvider();
  const model = {
    ...expectDefined(
      provider.models.find((entry) => entry.id === "deepseek-v4-flash"),
      "DeepSeek V4 catalog model",
    ),
    provider: "deepseek",
    baseUrl: provider.baseUrl,
  } as Model<"openai-completions">;
  const context = {
    messages: [
      { role: "user", content: "hi", timestamp: 1 },
      makeAgentAssistantMessage({
        api: "openai-completions",
        provider: "deepseek",
        model: model.id,
        content: [
          {
            type: "thinking",
            thinking: "call reasoning",
            thinkingSignature: "reasoning_content",
          },
          { type: "toolCall", id: "call_1", name: "read", arguments: {} },
        ],
        stopReason: "toolUse",
      }),
      makeTextToolResult("call_1", "read", "ok", false, 3),
    ],
    tools: [
      {
        name: "read",
        description: "Read data",
        parameters: { type: "object", properties: {}, required: [], additionalProperties: false },
      },
    ],
  } as Context;
  const streamFn: StreamFunction<"openai-completions"> = (streamModel, streamContext, options) => {
    const payload = buildOpenAICompletionsParams(streamModel, streamContext, {
      reasoning: "high",
    } as never);
    options?.onPayload?.(payload, streamModel);
    expect(payload.thinking).toMatchObject({ type: effort ? "enabled" : "disabled" });
    const assistant = (payload.messages as Array<Record<string, unknown>>)[1];
    if (effort) {
      expect(payload.reasoning_effort).toBe(effort);
      expect(assistant?.reasoning_content).toBe("call reasoning");
    } else {
      expect(payload).not.toHaveProperty("reasoning_effort");
      expect(assistant).not.toHaveProperty("reasoning_content");
    }
    const stream = createAssistantMessageEventStream();
    queueMicrotask(() => stream.end());
    return stream;
  };
  const wrapped = createDeepSeekV4ThinkingWrapper(streamFn as never, thinkingLevel as never);
  await expectDefined(wrapped, "DeepSeek thinking wrapper")(model, context, {});
});

it("resolves API-key usage auth from DeepSeek config sources", async () => {
  const provider = await registerSingleProviderPlugin(deepseekPlugin);

  await expect(
    provider.resolveUsageAuth?.({
      env: {},
      resolveApiKeyCandidatesFromConfigAndStore: async (options?: {
        envDirect?: Array<string | undefined>;
      }) => {
        expect(options?.envDirect).toEqual([undefined]);
        return ["config-deepseek-key"];
      },
    } as never),
  ).resolves.toEqual({ token: "config-deepseek-key" });
});

it("fetches DeepSeek usage balance through the provider hook", async () => {
  const provider = await registerSingleProviderPlugin(deepseekPlugin);
  await expect(
    provider.fetchUsageSnapshot?.({
      token: "deepseek-key",
      timeoutMs: 5000,
      fetchFn: createProviderUsageFetch(async () =>
        makeResponse(200, {
          is_available: true,
          balance_infos: [{ currency: "CNY", total_balance: "8.88", granted_balance: "1.00" }],
        }),
      ),
    } as never),
  ).resolves.toMatchObject({
    provider: "deepseek",
    displayName: "DeepSeek",
    windows: [],
    summary: "Balance ¥8.88 · Granted ¥1.00",
  });
});

it("publishes configured DeepSeek models through plugin-owned catalog augmentation", async () => {
  const provider = await registerSingleProviderPlugin(deepseekPlugin);
  const model = {
    id: "deepseek-chat",
    name: "DeepSeek Chat",
    input: ["text"],
    reasoning: false,
    contextWindow: 65536,
  };
  const config = { models: { providers: { deepseek: { models: [model] } } } };

  expect(provider.augmentModelCatalog?.({ config } as never)).toEqual([
    { ...model, provider: "deepseek" },
  ]);
});

it("uses the generated Pro default only for an omitted native Pro request", async () => {
  const provider = await registerSingleProviderPlugin(deepseekPlugin);
  const id = "deepseek-v4-pro";
  const row = expectDefined(
    DEEPSEEK_MODEL_CATALOG.find((entry) => entry.id === id),
    id,
  );
  const compat = expectDefined(row.compat, id);
  const native = {
    ...row,
    api: "openai-completions",
    input: ["text"],
    compat: undefined,
    provider: "deepseek",
    baseUrl: "https://api.deepseek.com",
  } satisfies Model<"openai-completions">;

  async function request(
    modelId = id,
    model: Model<"openai-completions"> = native,
    thinkingLevel?: "low" | "off",
    reasoning?: "max" | "off",
    logicalProvider = provider.id,
  ) {
    const payload: Record<string, unknown> = {};
    const wrapped = expectDefined(
      provider.wrapStreamFn?.({
        provider: logicalProvider,
        modelId,
        thinkingLevel,
        streamFn: (target, _context, options) => {
          options?.onPayload?.(payload, target);
          const stream = createAssistantMessageEventStream();
          stream.end();
          return stream;
        },
      }),
      "DeepSeek request wrapper",
    );
    await wrapped(model, { messages: [] }, { reasoning });
    return payload;
  }

  const standard = { thinking: { type: "enabled" }, reasoning_effort: "high" };
  expect(await request()).toEqual(standard);
  const original = compat.defaultThinkingLevel;
  try {
    compat.defaultThinkingLevel = "low";
    expect(await request()).toEqual({ thinking: { type: "enabled" }, reasoning_effort: "low" });
    for (const sibling of ["deepseek-v4-flash", "deepseek-v4-pro-preview"]) {
      expect(await request(sibling)).toEqual(standard);
      expect(await request(id, { ...native, id: sibling })).toEqual(standard);
    }
    expect(await request(id, { ...native, baseUrl: "https://proxy.example/v1" })).toEqual(standard);
    expect(await request(id, { ...native, provider: "proxy" })).toEqual({});
    expect(await request(id, native, undefined, undefined, "proxy")).toEqual(standard);
    expect(await request(id, { ...native, reasoning: false })).toEqual({});
    compat.defaultThinkingLevel = "off";
    expect(await request()).toEqual({ thinking: { type: "disabled" } });
    expect(await request(id, native, "low")).toEqual({
      thinking: { type: "enabled" },
      reasoning_effort: "low",
    });
    expect(await request(id, native, "off", "max")).toEqual({
      thinking: { type: "enabled" },
      reasoning_effort: "max",
    });
  } finally {
    compat.defaultThinkingLevel = original;
  }
});

it("shapes thinking for a listed DeepSeek reasoning row the bundled catalog does not name", async () => {
  const seen: Array<Record<string, unknown>> = [];
  const streamFn: StreamFunction<"openai-completions"> = (streamModel, _context, options) => {
    const payload: Record<string, unknown> = { model: streamModel.id, messages: [] };
    options?.onPayload?.(payload, streamModel);
    seen.push(payload);
    const stream = createAssistantMessageEventStream();
    queueMicrotask(() => stream.end());
    return stream;
  };
  const wrapped = expectDefined(
    createDeepSeekV4ThinkingWrapper(streamFn as never, "high"),
    "DeepSeek thinking wrapper",
  );
  const base = {
    api: "openai-completions",
    provider: "deepseek",
    baseUrl: "https://api.deepseek.com",
  };
  await wrapped(
    { ...base, id: "deepseek-v5-preview", reasoning: true } as never,
    { messages: [] },
    {},
  );
  await wrapped({ ...base, id: "deepseek-chat", reasoning: false } as never, { messages: [] }, {});
  expect(seen[0]).toMatchObject({ thinking: { type: "enabled" }, reasoning_effort: "high" });
  expect(seen[1]).not.toHaveProperty("thinking");
});
