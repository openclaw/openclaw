import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import {
  createAssistantMessageEventStream,
  streamSimple,
  type Model,
  type SimpleStreamOptions,
  type Usage,
} from "openclaw/plugin-sdk/llm";
import {
  capturePluginRegistration,
  registerSingleProviderPlugin,
  requireRegisteredProvider,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { makeAgentAssistantMessage } from "openclaw/plugin-sdk/test-fixtures";
import { assert, expect, it, vi } from "vitest";
import { createProviderDynamicModelContext } from "../test-support/provider-model-test-helpers.js";
import plugin from "./index.js";
import { buildFireworksProvider } from "./provider-catalog.js";

const glmId = "accounts/fireworks/routers/glm-5p3-fast";
const kimiId = "accounts/fireworks/routers/kimi-k2.6-synthetic-test";
const proxy = "https://proxy.example/v1";
const customId = "accounts/fireworks/routers/custom";

function usage(read: number, state: "available" | "unavailable"): Usage {
  return {
    input: 100 - read,
    output: 10,
    cacheRead: read,
    cacheWrite: 0,
    cacheTelemetry: { state },
    totalTokens: 110,
    cost: {
      input: ((100 - read) * 2) / 1e6,
      output: 40 / 1e6,
      cacheRead: read / 1e6,
      cacheWrite: 0,
      total: 0.5,
      totalOrigin: "provider-billed",
    },
  };
}

function createModel(overrides: Partial<Model> = {}): Model {
  return {
    api: "openai-completions",
    provider: "fireworks",
    id: kimiId,
    name: "Kimi",
    baseUrl: "https://api.fireworks.ai/inference/v1",
    reasoning: false,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    maxTokens: 256000,
    ...overrides,
  };
}

function wrapModel(model: Model, streamFn?: StreamFn, sourceApi?: Model["api"]) {
  return requireRegisteredProvider(
    capturePluginRegistration(plugin).providers,
    "fireworks",
  ).wrapStreamFn?.({ provider: model.provider, modelId: model.id, model, streamFn, sourceApi });
}

it.each([
  "https://api.fireworks.ai:8443/inference/v1",
  "http://api.fireworks.ai/inference/v1",
  "https://api.fireworks.ai/inference/v1/other",
  "https://api.fireworks.ai/inference/v1?route=other",
  "not a URL",
])("does not apply native capabilities to %s", async (baseUrl) => {
  const provider = await registerSingleProviderPlugin(plugin);
  const model = createModel({ id: glmId, baseUrl });
  expect(
    provider.normalizeResolvedModel?.({ provider: model.provider, modelId: model.id, model }),
  ).toBe(model);
  expect(wrapModel(model)).toBeUndefined();
});

it.each([
  ["legacy qualified row", glmId, [{ id: `fireworks/${glmId}`, off: true }], false],
  ["legacy custom row", customId, [{ id: `fireworks/${customId}`, off: true }], false],
  [
    "exact row before legacy fallback",
    glmId,
    [{ id: `fireworks/${glmId}`, off: true }, { id: glmId }],
    true,
  ],
  ["merged row", glmId, [{ id: glmId }, { id: glmId, off: true }], false],
  ["foreign prefix", glmId, [{ id: `other/${glmId}`, off: true }], true],
] as const)(
  "serializes the selected model's usage preference for a %s",
  async (_name, id, rows, enabled) => {
    const provider = await registerSingleProviderPlugin(plugin);
    const catalog = buildFireworksProvider();
    const template = catalog.models.find((row) => row.id === glmId);
    assert(template);
    const models = rows.map((row) => ({
      ...template,
      id: row.id,
      ...("off" in row ? { compat: { supportsUsageInStreaming: false } } : {}),
    }));
    const config = { models: { providers: { fireworks: { baseUrl: catalog.baseUrl, models } } } };
    const original = createModel({ id });
    const model = provider.normalizeResolvedModel?.({
      config,
      provider: "fireworks",
      modelId: original.id,
      model: original,
    });
    assert(model);
    const stream = streamSimple(
      model,
      { messages: [{ role: "user", content: "Hi", timestamp: 1 }] },
      {
        apiKey: "synthetic-unused-key",
        onPayload(payload) {
          expect(payload).toHaveProperty("stream", true);
          if (enabled) {
            expect(payload).toHaveProperty("stream_options.include_usage", true);
          } else {
            expect(payload).not.toHaveProperty("stream_options");
          }
          throw new Error("captured before request");
        },
      },
    );
    expect((await stream.result()).errorMessage).toBe("captured before request");
  },
);

it.each([
  ["no rows", [], false],
  ["only unrelated rows", [customId], false],
  ["a matching row", [glmId], true],
] as const)(
  "respects inline selection when the canonical entry has %s",
  async (_name, ids, enabled) => {
    const provider = await registerSingleProviderPlugin(plugin);
    const catalog = buildFireworksProvider();
    const template = catalog.models.find((row) => row.id === glmId);
    assert(template);
    const config = {
      models: {
        providers: {
          Fireworks: {
            ...catalog,
            models: [{ ...template, compat: { supportsUsageInStreaming: false } }],
          },
          fireworks: { ...catalog, models: ids.map((id) => ({ ...template, id })) },
        },
      },
    };
    const model = provider.normalizeResolvedModel?.({
      config,
      provider: "fireworks",
      modelId: glmId,
      model: createModel({ id: glmId }),
    });
    assert(model);
    const stream = streamSimple(
      model,
      { messages: [{ role: "user", content: "Hi", timestamp: 1 }] },
      {
        apiKey: "synthetic-unused-key",
        onPayload(payload) {
          assert(payload !== null && typeof payload === "object");
          expect(Object.hasOwn(payload, "stream_options")).toBe(enabled);
          if (enabled) {
            expect(payload).toHaveProperty("stream_options.include_usage", true);
          }
          throw new Error("captured before request");
        },
      },
    );
    expect((await stream.result()).errorMessage).toBe("captured before request");
  },
);

it.each(["https://api.fireworks.ai:443/inference/v1", "https://api.fireworks.ai/inference/v1"])(
  "preserves merged inline opt-outs on %s",
  async (baseUrl) => {
    const provider = await registerSingleProviderPlugin(plugin);
    const catalog = buildFireworksProvider();
    const template = catalog.models.find((row) => row.id === glmId);
    assert(template);
    const saved = {
      ...template,
      compat: { supportsUsageInStreaming: false, supportsPromptCacheKey: false },
    };
    const config = {
      models: {
        providers: {
          fireworks: { ...catalog, baseUrl, models: [] },
          Fireworks: { ...catalog, baseUrl, models: [template] },
          " Fireworks ": { ...catalog, baseUrl, models: [saved] },
        },
      },
    };
    const model = provider.normalizeResolvedModel?.({
      config,
      provider: "fireworks",
      modelId: glmId,
      model: createModel({ id: glmId, baseUrl }),
    });
    assert(model);
    expect(model.compat).toMatchObject(saved.compat);
    let serialized = "";
    const stream = streamSimple(
      model,
      { messages: [{ role: "user", content: "Hi", timestamp: 1 }] },
      {
        apiKey: "synthetic-unused-key",
        sessionId: "synthetic-session",
        onPayload(payload) {
          serialized = JSON.stringify(payload);
          throw new Error("captured before request");
        },
      },
    );
    expect((await stream.result()).errorMessage).toBe("captured before request");
    const payload: unknown = JSON.parse(serialized);
    expect(payload).toHaveProperty("stream", true);
    expect(payload).not.toHaveProperty("stream_options");
    expect(payload).not.toHaveProperty("prompt_cache_key");
  },
);

type SavedOptOut = {
  id: string;
  provider?: string;
  baseUrl?: string;
  modelBaseUrl?: string;
  applies?: false;
};

it.each<[string, SimpleStreamOptions, Partial<Model<"openai-completions">>, string?, SavedOptOut?]>(
  [
    ["default router session affinity", { cacheRetention: "long" }, {}, "synthetic-session"],
    [
      "native router with an explicit default HTTPS port",
      {},
      { baseUrl: "https://api.fireworks.ai:443/inference/v1" },
      "synthetic-session",
    ],
    [
      "catalog opt-out across equivalent native endpoints",
      {},
      {},
      "synthetic-session",
      { id: glmId, baseUrl: "https://API.FIREWORKS.AI:443/inference/v1/" },
    ],
    ["explicit Kimi key", { promptCacheKey: "cache-key" }, { id: kimiId }, "cache-key"],
    ["synthesized router", {}, { id: customId }, "synthetic-session"],
    ["templated router", {}, { id: customId, compat: {} }, "synthetic-session"],
    ["templated proxy", {}, { id: customId, baseUrl: proxy, compat: {} }],
    [
      "router independent of its template's opt-out",
      {},
      { id: customId, compat: {} },
      "synthetic-session",
      { id: glmId },
    ],
    ["configured router opt-out", {}, { id: customId }, "synthetic-session", { id: customId }],
    ["configured catalog opt-out", {}, {}, "synthetic-session", { id: glmId }],
    [
      "configured catalog opt-out with a padded provider URL",
      {},
      {},
      "synthetic-session",
      { id: glmId, baseUrl: "https://api.fireworks.ai/inference/v1 " },
    ],
    [
      "configured catalog opt-out with a padded model URL",
      {},
      {},
      "synthetic-session",
      { id: glmId, modelBaseUrl: " https://api.fireworks.ai/inference/v1/ " },
    ],
    [
      "configured catalog opt-out with a blank model URL",
      {},
      {},
      "synthetic-session",
      { id: glmId, modelBaseUrl: "  " },
    ],
    [
      "native route with a proxy alias",
      {},
      {},
      "synthetic-session",
      { id: glmId, provider: "fireworks-ai", baseUrl: proxy, applies: false },
    ],
    [
      "native route with a different saved endpoint",
      {},
      {},
      "synthetic-session",
      { id: glmId, baseUrl: proxy, applies: false },
    ],
    [
      "stream usage opt-out",
      {},
      { compat: { supportsUsageInStreaming: false } },
      "synthetic-session",
    ],
    ["non-streaming request", {}, { params: { streaming: false } }, "synthetic-session"],
    ["disabled cache affinity", { cacheRetention: "none" }, {}],
    ["no synthetic affinity without a session", { sessionId: undefined }, {}],
    ["explicit capability opt-out", {}, { compat: { supportsPromptCacheKey: false } }],
    ["no Fireworks affinity for a custom proxy", {}, { baseUrl: proxy }],
  ],
)("sends %s in the provider request", async (_name, options, overrides, affinity, optOut) => {
  const provider = await registerSingleProviderPlugin(plugin);
  const catalog = buildFireworksProvider();
  const template = catalog.models.find((row) => row.id === glmId);
  assert(template);
  const config = optOut
    ? {
        models: {
          providers: {
            [optOut.provider ?? "fireworks"]: {
              ...catalog,
              baseUrl: optOut.baseUrl ?? catalog.baseUrl,
              models: [
                {
                  ...template,
                  id: optOut.id,
                  baseUrl: optOut.modelBaseUrl,
                  compat: { supportsUsageInStreaming: false },
                },
              ],
            },
          },
        },
      }
    : undefined;
  const originalModel =
    overrides.id === customId
      ? provider.resolveDynamicModel?.(
          createProviderDynamicModelContext({
            provider: "fireworks",
            modelId: customId,
            models: overrides.compat
              ? [
                  createModel({
                    ...overrides,
                    id: glmId,
                    compat:
                      optOut?.id === glmId ? { supportsUsageInStreaming: false } : overrides.compat,
                  }),
                ]
              : [],
          }),
        )
      : createModel({ id: glmId, ...overrides });
  assert(originalModel);
  const model =
    provider.normalizeResolvedModel?.({
      config,
      provider: originalModel.provider,
      modelId: originalModel.id,
      model: originalModel,
    }) ?? originalModel;
  if (overrides.baseUrl === proxy || overrides.compat?.supportsPromptCacheKey === false) {
    expect(model).not.toHaveProperty("promptCacheKeyScope");
  } else {
    expect(model).toHaveProperty("promptCacheKeyScope", "session");
  }
  let serializedPayload = "";
  const stream = await (wrapModel(model, streamSimple) ?? streamSimple)(
    model,
    { messages: [{ role: "user", content: "Hi", timestamp: 1 }] },
    {
      sessionId: "synthetic-session",
      ...options,
      apiKey: "synthetic-unused-key",
      onPayload(value) {
        serializedPayload = JSON.stringify(value);
        throw new Error("captured before request");
      },
    },
  );
  expect((await stream.result()).errorMessage).toBe("captured before request");
  const payload: unknown = JSON.parse(serializedPayload);
  if (affinity === undefined) {
    expect(payload).not.toHaveProperty("prompt_cache_key");
  } else {
    expect(payload).toHaveProperty("prompt_cache_key", affinity);
  }
  expect(payload).not.toHaveProperty("prompt_cache_retention");
  if (
    overrides.baseUrl === proxy ||
    (optOut?.id === originalModel.id && optOut.applies !== false) ||
    overrides.compat?.supportsUsageInStreaming === false ||
    overrides.params?.streaming === false
  ) {
    expect(payload).not.toHaveProperty("stream_options");
  } else {
    expect(payload).toHaveProperty("stream_options.include_usage", true);
  }
});

it.each<[string, string[], number, boolean, number, boolean?, Model["api"]?]>([
  ["header-only hit", ["100", "80"], 0, false, 80, true],
  ["header-only miss", ["100", "0"], 0, false, 0, true],
  ["API alias hit", ["100", "80"], 0, false, 80, true, "provider-stream:synthetic-fireworks"],
  ["explicit body zero", ["100", "80"], 0, true, 0],
  ["body hit", ["100", "80"], 40, true, 40],
  ["missing headers", [], 0, false, 0],
  ["invalid cache count", ["100", "101"], 0, false, 0],
  ["mismatched prompt count", ["200", "80"], 0, false, 0],
])("accounts for %s", async (_name, headers, read, known, expected, available, api) => {
  const model = createModel({
    id: glmId,
    ...(api ? { api } : {}),
    cost: { input: 2, output: 4, cacheRead: 1, cacheWrite: 0 },
  });
  const message = makeAgentAssistantMessage({
    content: [{ type: "text", text: "Synthetic reply." }],
    usage: usage(read, known ? "available" : "unavailable"),
  });
  const baseStreamFn: StreamFn = async (nextModel, _context, options) => {
    await options?.onResponse?.(
      {
        status: 200,
        headers: Object.fromEntries(
          headers.map((value, i) => [`fireworks-${i ? "cached-" : ""}prompt-tokens`, value]),
        ),
      },
      nextModel,
    );
    const stream = createAssistantMessageEventStream();
    stream.push({ type: "done", reason: "stop", message });
    return stream;
  };
  const onResponse = vi.fn();
  const stream = await (wrapModel(model, baseStreamFn, "openai-completions") ?? baseStreamFn)(
    model,
    { messages: [] },
    { onResponse },
  );
  for await (const event of stream) {
    if (event.type === "done") {
      expect(event.message.usage.cacheRead).toBe(expected);
    }
  }
  expect((await stream.result()).usage).toMatchObject(
    usage(expected, known || available ? "available" : "unavailable"),
  );
  expect(onResponse).toHaveBeenCalledTimes(1);
});

it.each<[string, Record<string, unknown>]>([
  ["accounts/fireworks/routers/kimi-k2.5-synthetic-test", {}],
  [kimiId, { reasoning_effort: "high", reasoning: { effort: "high" }, reasoningEffort: "high" }],
])("sanitizes %s before invoking the caller payload hook", async (id, payload) => {
  const model = createModel({ id });
  const onPayload = vi.fn((value) => expect(value).toEqual({ thinking: { type: "disabled" } }));
  const base: StreamFn = (nextModel, _context, options) => {
    options?.onPayload?.(payload, nextModel);
    const stream = createAssistantMessageEventStream();
    stream.end();
    return stream;
  };
  await (wrapModel(model, base) ?? base)(model, { messages: [] }, { onPayload });
  expect(onPayload).toHaveBeenCalledOnce();
});

it("returns no provider wrapper for non-target Fireworks requests", () => {
  expect([
    wrapModel(createModel({ id: "not-kimi", baseUrl: proxy })),
    wrapModel(createModel({ api: "openai-responses" })),
    wrapModel(createModel({ provider: "fireworks-ai" })),
    wrapModel(createModel({ provider: "openai" })),
  ]).toEqual([undefined, undefined, expect.any(Function), undefined]);
});

it.each<
  [string, string[], number | undefined, [number, number, number], "available" | "unavailable"]
>([
  // A body write leaves 40 uncached tokens; an 80-token header read cannot come out of them.
  ["header read beyond the uncached input", ["100", "80"], undefined, [40, 0, 60], "unavailable"],
  ["header read beside a body write", ["100", "30"], undefined, [10, 30, 60], "available"],
  ["explicit body zero beside a write", ["100", "30"], 0, [40, 0, 60], "available"],
])("keeps billed writes for %s", async (_name, headers, bodyRead, expected, state) => {
  const model = createModel({
    id: glmId,
    cost: { input: 2, output: 4, cacheRead: 1, cacheWrite: 3 },
  });
  const message = makeAgentAssistantMessage({
    content: [{ type: "text", text: "Synthetic reply." }],
    usage: {
      input: 40,
      output: 10,
      cacheRead: 0,
      cacheWrite: 60,
      cacheTelemetry: { state: bodyRead === undefined ? "unavailable" : "available" },
      totalTokens: 110,
      cost: {
        input: 80 / 1e6,
        output: 40 / 1e6,
        cacheRead: 0,
        cacheWrite: 180 / 1e6,
        total: 0.5,
        totalOrigin: "provider-billed",
      },
    },
  });
  const baseStreamFn: StreamFn = async (nextModel, _context, options) => {
    await options?.onResponse?.(
      {
        status: 200,
        headers: Object.fromEntries(
          headers.map((value, i) => [`fireworks-${i ? "cached-" : ""}prompt-tokens`, value]),
        ),
      },
      nextModel,
    );
    const stream = createAssistantMessageEventStream();
    stream.push({ type: "done", reason: "stop", message });
    return stream;
  };
  const stream = await (wrapModel(model, baseStreamFn, "openai-completions") ?? baseStreamFn)(
    model,
    { messages: [] },
    {},
  );
  const [input, cacheRead, cacheWrite] = expected;
  const result = (await stream.result()).usage;
  expect(result).toMatchObject({
    input,
    cacheRead,
    cacheWrite,
    totalTokens: 110,
    cacheTelemetry: { state },
  });
  expect(result.cost.total).toBe(0.5);
  expect(result.cost.totalOrigin).toBe("provider-billed");
  expect(result.cost.input).toBeCloseTo((input * 2) / 1e6, 12);
  expect(result.cost.cacheRead).toBeCloseTo(cacheRead / 1e6, 12);
  expect(result.cost.cacheWrite).toBeCloseTo((cacheWrite * 3) / 1e6, 12);
});
