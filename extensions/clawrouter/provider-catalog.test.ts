import type { ProviderRuntimeModel } from "openclaw/plugin-sdk/plugin-entry";
import { clearLiveCatalogCacheForTests } from "openclaw/plugin-sdk/provider-catalog-live-runtime";
import * as ssrfRuntime from "openclaw/plugin-sdk/ssrf-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClawRouterCapabilityOffer } from "./capability-offers.js";
import { selectOpenCodeProxyOffer } from "./opencode-offer.js";
import {
  buildClawRouterProviderConfig,
  normalizeClawRouterResolvedModel,
  prepareClawRouterRequestModel,
} from "./provider-catalog.js";

const PRICING = {
  inputMicrosPerMillion: 3_000_000,
  outputMicrosPerMillion: 15_000_000,
  cachedInputMicrosPerMillion: 300_000,
  cacheWrite5mInputMicrosPerMillion: 3_750_000,
  maxInputTokens: 1_000_000,
  defaultMaxOutputTokens: 64_000,
};

function catalogProvider(
  id: string,
  displayName: string,
  upstream: string,
  capabilities: string[],
  routes: Array<[string, string, string?]> = [],
  model: {
    id?: string;
    input?: unknown;
    nativeCapabilities?: unknown;
    supportedReasoningEfforts?: string[];
    pricing?: typeof PRICING;
  } = {},
) {
  return {
    id,
    displayName,
    openaiCompatible: id === "openai" || id === "deepseek",
    nativeBaseUrl: `/v1/native/${id}`,
    routes: routes.map(([path, requestFormat, endpoint]) => ({
      path,
      requestFormat,
      endpoint,
      methods: ["POST"],
    })),
    models: [{ id: `${id}/${upstream}`, upstream, capabilities, ...model }],
  };
}

const CATALOG = {
  version: "clawrouter.client-catalog.v1",
  providers: [
    catalogProvider(
      "openai",
      "OpenAI",
      "gpt-5.6",
      ["llm.responses", "llm.chat"],
      [["/v1/responses", "openai.responses"]],
      {
        input: ["text", "image"],
        supportedReasoningEfforts: ["none", "low", "medium", "high", "xhigh", "max"],
        pricing: PRICING,
      },
    ),
    catalogProvider("deepseek", "DeepSeek", "deepseek-v4-flash", ["llm.chat"]),
    catalogProvider(
      "anthropic",
      "Anthropic",
      "claude-sonnet-4-6",
      ["llm.messages"],
      [["/v1/messages", "anthropic.messages"]],
      { pricing: PRICING },
    ),
    catalogProvider(
      "google-gemini",
      "Google Gemini",
      "gemini-3.5-flash",
      ["llm.generate", "llm.stream"],
      [
        ["/v1beta/models/${model}:generateContent", "google.generate_content"],
        ["/v1beta/models/${model}:streamGenerateContent", "google.generate_content"],
      ],
      { id: "google/gemini-3.5-flash" },
    ),
    catalogProvider(
      "cohere",
      "Cohere",
      "command-a-plus-05-2026",
      ["llm.chat"],
      [["/v2/chat", "cohere.chat"]],
    ),
  ],
};

function buildFetchGuard() {
  return vi.spyOn(ssrfRuntime, "fetchWithSsrFGuard").mockImplementation(async () => ({
    response: Response.json(CATALOG),
    finalUrl: "https://clawrouter.example/v1/catalog",
    release: async () => undefined,
  }));
}

describe("ClawRouter provider catalog", () => {
  beforeEach(() => {
    clearLiveCatalogCacheForTests();
    vi.spyOn(performance, "now").mockReturnValue(0);
  });
  afterEach(() => vi.restoreAllMocks());

  it("maps every supported catalog protocol to its OpenClaw transport", async () => {
    const fetchGuard = buildFetchGuard();
    const provider = await buildClawRouterProviderConfig({
      apiKey: "clawrouter-test-key",
      baseUrl: "https://clawrouter.example/v1",
    });

    expect(fetchGuard).toHaveBeenCalledOnce();
    expect(provider.models.map((model) => model.id)).toEqual([
      "anthropic/claude-sonnet-4-6",
      "deepseek/deepseek-v4-flash",
      "google/gemini-3.5-flash",
      "openai/gpt-5.6",
    ]);
    const openai = provider.models.find((model) => model.id === "openai/gpt-5.6");
    expect(openai).toMatchObject({
      name: "OpenAI · gpt-5.6",
      api: "openai-responses",
      baseUrl: "https://clawrouter.example/v1",
      reasoning: true,
      input: ["text", "image"],
      cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
      contextWindow: 1_000_000,
      maxTokens: 64_000,
    });
    expect(openai?.thinkingLevelMap).toEqual({
      off: "none",
      minimal: null,
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
      max: "max",
    });
    expect(openai?.compat).toEqual({
      supportsReasoningEffort: true,
      supportedReasoningEfforts: ["none", "low", "medium", "high", "xhigh", "max"],
    });
    const deepseek = provider.models.find((model) => model.id === "deepseek/deepseek-v4-flash");
    expect(deepseek).toMatchObject({
      name: "DeepSeek · deepseek-v4-flash",
      api: "openai-completions",
    });
    expect(deepseek?.compat).toBeUndefined();
    expect(deepseek?.thinkingLevelMap).toBeUndefined();
    expect(
      provider.models.find((model) => model.id === "anthropic/claude-sonnet-4-6"),
    ).toMatchObject({
      name: "Anthropic · claude-sonnet-4-6",
      api: "anthropic-messages",
      baseUrl: "https://clawrouter.example/v1/native/anthropic",
    });
    expect(provider.models.find((model) => model.id === "google/gemini-3.5-flash")).toMatchObject({
      name: "Google Gemini · google/gemini-3.5-flash",
      api: "google-generative-ai",
      baseUrl: "https://clawrouter.example/v1/native/google-gemini/v1beta",
    });
  });

  it("takes reasoning and image input from the bundled row for the same upstream model", async () => {
    vi.spyOn(ssrfRuntime, "fetchWithSsrFGuard").mockImplementation(async () => ({
      response: Response.json({
        providers: [
          ...["gpt-6-luna", "gpt-6.2-astra", "gpt-4.1", "gpt-6-unknown"].map((id) =>
            catalogProvider("openai", "OpenAI", id, ["llm.responses"]),
          ),
          { ...catalogProvider("xai", "xAI", "grok-4.7", ["llm.chat"]), openaiCompatible: true },
          catalogProvider("deepseek", "DeepSeek", "gpt-6.1-sol", ["llm.chat"]),
        ],
      }),
      finalUrl: "https://clawrouter.example/v1/catalog",
      release: async () => undefined,
    }));
    const provider = await buildClawRouterProviderConfig({ apiKey: "fixture-key" });
    expect(
      Object.fromEntries(
        provider.models.map(({ id, reasoning, input }) => [id, { reasoning, input }]),
      ),
    ).toEqual({
      "openai/gpt-6-luna": { reasoning: true, input: ["text", "image"] },
      "openai/gpt-6.2-astra": { reasoning: true, input: ["text", "image"] },
      "openai/gpt-4.1": { reasoning: false, input: ["text", "image"] },
      "openai/gpt-6-unknown": { reasoning: false, input: ["text"] },
      "xai/grok-4.7": { reasoning: false, input: ["text"] },
      "deepseek/gpt-6.1-sol": { reasoning: false, input: ["text"] },
    });
  });

  it("honors declared input before native facts or family heuristics and fails malformed input closed", async () => {
    const rows = [
      { id: "declared-vision", upstream: "unknown", input: ["text", "image", "audio"] },
      { id: "image-only", upstream: "unknown", input: ["image"] },
      { id: "text-sol", upstream: "gpt-6.1-sol", input: ["text"] },
      { id: "openai/gpt-5.6", upstream: "gpt-5.6", input: ["text"] },
      { id: "malformed-sol", upstream: "gpt-6.1-sol", input: "image" },
      { id: "empty-sol", upstream: "gpt-6.1-sol", input: [] },
      { id: "unknown-modality", upstream: "gpt-6.1-sol", input: ["image", "future"] },
      { id: "object-modality", upstream: "gpt-6.1-sol", input: ["image", {}] },
      { id: "null-modality", upstream: "gpt-6.1-sol", input: null },
    ];
    vi.spyOn(ssrfRuntime, "fetchWithSsrFGuard").mockImplementation(async () => ({
      response: Response.json({
        providers: rows.map(({ upstream, ...model }) =>
          catalogProvider("openai", "OpenAI", upstream, ["llm.responses"], [], model),
        ),
      }),
      finalUrl: "https://clawrouter.example/v1/catalog",
      release: async () => undefined,
    }));
    const provider = await buildClawRouterProviderConfig({ apiKey: "fixture-key" });
    expect(Object.fromEntries(provider.models.map((model) => [model.id, model.input]))).toEqual({
      "declared-vision": ["text", "image"],
      "image-only": ["image"],
      "text-sol": ["text"],
      "openai/gpt-5.6": ["text"],
      "malformed-sol": ["text"],
      "empty-sol": ["text"],
      "unknown-modality": ["text"],
      "object-modality": ["text"],
      "null-modality": ["text"],
    });
  });

  it("projects only the selected endpoint's modalities and limits", async () => {
    const facts = {
      input: ["text", "image", "audio"],
      contextWindow: 1_050_000,
      contextTokens: 272_000,
      maxOutputTokens: 128_000,
    };
    const googleRow = (id: string, input: string[]) =>
      catalogProvider(
        "google-gemini",
        "Google",
        id,
        ["llm.stream"],
        [
          [
            "/v1beta/models/${model}:streamGenerateContent",
            "google.generate_content",
            "stream_generate_content",
          ],
        ],
        {
          nativeCapabilities: {
            version: "clawrouter.native-capabilities.v1",
            endpoints: {
              stream_generate_content: { input, contextWindow: 8192 },
              generate_content: facts,
            },
          },
        },
      );
    const rows = [
      catalogProvider("openai", "OpenAI", "gpt-6.1-terra", ["llm.responses", "llm.chat"], [], {
        input: ["text"],
        pricing: PRICING,
        nativeCapabilities: {
          version: "clawrouter.native-capabilities.v1",
          endpoints: {
            responses: facts,
            chat_completions: { input: ["text"], contextWindow: 8192 },
          },
        },
      }),
      catalogProvider("deepseek", "DeepSeek", "deepseek-v4-flash", ["llm.chat"], [], {
        nativeCapabilities: {
          version: "clawrouter.native-capabilities.v1",
          endpoints: { chat_completions: { ...facts, maxOutputTokens: 4096 } },
        },
      }),
      googleRow("gemini-test", ["text"]),
      googleRow("gemini-audio", ["text", "audio"]),
    ];
    vi.spyOn(ssrfRuntime, "fetchWithSsrFGuard").mockResolvedValue({
      response: Response.json({ providers: rows }),
      finalUrl: "https://clawrouter.example/v1/catalog",
      release: async () => undefined,
    });
    const provider = await buildClawRouterProviderConfig({ apiKey: "fixture-key" });
    expect(provider.models.find((model) => model.id === "openai/gpt-6.1-terra")).toMatchObject({
      api: "openai-responses",
      input: ["text", "image", "audio"],
      contextWindow: 1_050_000,
      contextTokens: 272_000,
      maxTokens: 64_000,
    });
    expect(
      provider.models.find((model) => model.id === "deepseek/deepseek-v4-flash"),
    ).toMatchObject({
      input: ["text", "image", "audio"],
      contextWindow: 1_050_000,
      maxTokens: 4096,
    });
    const google = provider.models.find((model) => model.id === "google-gemini/gemini-test");
    expect(google).toMatchObject({ input: ["text"], contextWindow: 8192 });
    expect(google).not.toHaveProperty("contextTokens");
    expect(
      provider.models.find((model) => model.id === "google-gemini/gemini-audio"),
    ).toMatchObject({ api: "google-generative-ai", input: ["text", "audio"] });
  });

  it("rejects malformed endpoint input and ignores unknown capability versions", async () => {
    vi.spyOn(ssrfRuntime, "fetchWithSsrFGuard").mockResolvedValue({
      response: Response.json({
        providers: [
          catalogProvider("openai", "OpenAI", "gpt-6.1-sol", ["llm.responses"], [], {
            input: ["text", "image"],
            nativeCapabilities: {
              version: "clawrouter.native-capabilities.v1",
              endpoints: {
                responses: { input: ["image", "future"], contextWindow: -1, maxOutputTokens: 0 },
              },
            },
          }),
          catalogProvider("deepseek", "DeepSeek", "unknown", ["llm.chat"], [], {
            nativeCapabilities: {
              version: "future",
              endpoints: { chat_completions: { input: ["text", "image"], contextWindow: 999 } },
            },
          }),
        ],
      }),
      finalUrl: "https://clawrouter.example/v1/catalog",
      release: async () => undefined,
    });
    const provider = await buildClawRouterProviderConfig({ apiKey: "fixture-key" });
    for (const model of provider.models) {
      expect(model).toMatchObject({ input: ["text"], contextWindow: 200_000, maxTokens: 32_768 });
    }
  });

  it("rewrites only native protocol model ids at the request boundary", async () => {
    buildFetchGuard();
    const provider = await buildClawRouterProviderConfig({
      apiKey: "clawrouter-test-key",
      baseUrl: "https://clawrouter.example",
    });
    const normalize = (id: string) =>
      normalizeClawRouterResolvedModel({
        ...provider.models.find((model) => model.id === id),
        baseUrl: provider.baseUrl,
        provider: "clawrouter",
      } as ProviderRuntimeModel);
    const normalized = normalize("anthropic/claude-sonnet-4-6");

    expect(normalized).toMatchObject({
      id: "anthropic/claude-sonnet-4-6",
      api: "anthropic-messages",
    });
    expect(prepareClawRouterRequestModel(normalized as ProviderRuntimeModel)).toMatchObject({
      id: "claude-sonnet-4-6",
      params: undefined,
    });

    const normalizedOpenAi = normalize("openai/gpt-5.6");
    expect(prepareClawRouterRequestModel(normalizedOpenAi as ProviderRuntimeModel).id).toBe(
      "openai/gpt-5.6",
    );
  });

  it("validates catalog prices and limits while retaining the first supported duplicate", async () => {
    vi.spyOn(ssrfRuntime, "fetchWithSsrFGuard").mockImplementation(async () => ({
      response: Response.json({
        providers: [
          null,
          {
            ...catalogProvider("invalid", "Invalid", "model", ["llm.chat"]),
            nativeBaseUrl: "/wrong",
          },
          {
            ...catalogProvider("openai", "OpenAI", "model", ["llm.responses"]),
            models: [
              null,
              { id: "missing-upstream", capabilities: ["llm.responses"] },
              { id: "duplicate", upstream: "model", capabilities: ["audio.speech"] },
              {
                id: "duplicate",
                upstream: "model",
                displayName: "First",
                capabilities: ["llm.responses"],
                pricing: {
                  inputMicrosPerMillion: -1,
                  outputMicrosPerMillion: "3000000",
                  cachedInputMicrosPerMillion: 0,
                  cacheWrite5mInputMicrosPerMillion: -1,
                  cacheWrite1hInputMicrosPerMillion: 2_000_000,
                  cacheWriteInputMicrosPerMillion: 125_000,
                  maxInputTokens: 1.5,
                  defaultMaxOutputTokens: 0,
                  serviceTiers: [{ id: " priority " }, null, { id: "priority" }, { id: "default" }],
                },
              },
              {
                id: "duplicate",
                upstream: "model",
                displayName: "Later",
                capabilities: ["llm.responses"],
              },
              { id: "defaults", upstream: "model", capabilities: ["llm.chat"], pricing: null },
              {
                id: "generic",
                upstream: "model",
                capabilities: ["llm.responses"],
                pricing: { cacheWriteInputMicrosPerMillion: 125_000 },
              },
              {
                id: "upper",
                upstream: "model",
                capabilities: ["llm.responses"],
                pricing: {
                  inputMicrosPerMillion: 2_000_000,
                  cacheWriteInputMicrosPerMillion: 5_000_000,
                  settlementBasis: "published_upper_bound",
                },
              },
            ],
          },
        ],
      }),
      finalUrl: "https://clawrouter.example/v1/catalog",
      release: async () => undefined,
    }));

    const provider = await buildClawRouterProviderConfig({ apiKey: "fixture-key" });

    expect(provider.models.map((model) => model.id)).toEqual([
      "defaults",
      "duplicate",
      "generic",
      "upper",
    ]);
    expect(provider.models[3]?.cost.cacheWrite).toBe(2.5);
    expect(provider.models[2]?.cost.cacheWrite).toBe(0.125);
    expect(provider.models[1]).toMatchObject({
      name: "First",
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 2 },
      contextWindow: 200_000,
      maxTokens: 32_768,
      params: { clawrouterRoute: { serviceTiers: ["priority", "priority", "default"] } },
    });
    expect(provider.models[0]).toMatchObject({
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 200_000,
      maxTokens: 32_768,
    });
    expect(provider.models[0]?.params?.clawrouterRoute).not.toHaveProperty("serviceTiers");
  });

  it("reuses granted models for an hour without mixing credentials or endpoints", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
    const fetchGuard = buildFetchGuard();
    const params = {
      apiKey: "catalog-key-a",
      baseUrl: "https://clawrouter.example",
    };
    try {
      const first = await buildClawRouterProviderConfig(params);
      now.mockReturnValue(1_800_000_000_000 + 59 * 60_000);
      expect(await buildClawRouterProviderConfig(params)).toEqual(first);
      expect(fetchGuard).toHaveBeenCalledOnce();

      fetchGuard.mockResolvedValueOnce({
        response: Response.json({ providers: [] }),
        finalUrl: "https://clawrouter.example/v1/catalog",
        release: async () => undefined,
      });
      const otherScope = await buildClawRouterProviderConfig({
        ...params,
        discoveryApiKey: "catalog-key-b",
      });
      expect(otherScope.models).toEqual([]);
      await buildClawRouterProviderConfig({ ...params, baseUrl: "https://other.example" });
      expect(fetchGuard).toHaveBeenCalledTimes(3);
      const headers = fetchGuard.mock.calls[1]?.[0].init?.headers;
      expect(headers).toBeInstanceOf(Headers);
      expect((headers as Headers).get("authorization")).toBe("Bearer catalog-key-b");

      now.mockReturnValue(1_800_000_000_000 + 60 * 60_000);
      await buildClawRouterProviderConfig(params);
      expect(fetchGuard).toHaveBeenCalledTimes(4);
    } finally {
      now.mockRestore();
    }
  });
});

describe("OpenCode catalog offer selection", () => {
  const transports = [
    ["openai-responses", "llm.responses", "openai.responses", "/responses"],
    ["openai-completions", "llm.chat", "openai.chat_completions", "/chat/completions"],
    ["anthropic-messages", "llm.messages", "anthropic.messages", "/v1/messages"],
  ] as const;
  const capabilities = ["llm.responses", "llm.chat", "llm.messages"];
  function offer(index: number, routeKind: "native" | "unified"): ClawRouterCapabilityOffer {
    const [api, , format, suffix] = transports[index]!;
    return {
      providerId: "opencode",
      endpoint: api,
      path: suffix,
      url: `https://clawrouter.example${routeKind === "native" ? "/v1/native/opencode" : "/v1"}${suffix}`,
      routeKind,
      methods: ["POST"],
      requestFormat: format,
      responseFormat: format,
      model: { id: "opencode/model", upstream: "model" },
    };
  }
  const select = (offers: ClawRouterCapabilityOffer[]) =>
    selectOpenCodeProxyOffer("opencode", "opencode/model", "model", capabilities, offers);

  it.each(transports)("preserves the %s native transport", (api, capability) => {
    const native = offer(
      transports.findIndex((row) => row[0] === api),
      "native",
    );
    expect(
      selectOpenCodeProxyOffer("opencode", "opencode/model", "model", [capability], [native]),
    ).toEqual({
      providerId: "opencode",
      modelId: "opencode/model",
      upstream: "model",
      api,
      endpoint: api,
      routeKind: "native",
      url: native.url,
      baseUrl: "https://clawrouter.example/v1/native/opencode",
    });
  });

  it.each(transports.slice(0, 2))(
    "accepts one unified %s offer and prefers native in either order",
    (api) => {
      const index = transports.findIndex((row) => row[0] === api);
      const native = offer(index, "native");
      const unified = offer(index, "unified");
      expect(select([unified])).toMatchObject({ api, routeKind: "unified", url: unified.url });
      for (const offered of [
        [native, unified],
        [unified, native],
      ]) {
        expect(select(offered)).toMatchObject({ api, routeKind: "native", url: native.url });
      }
    },
  );

  it.each(transports)("keeps native opaque catalog identity for %s", (api, capability) => {
    const index = transports.findIndex((row) => row[0] === api);
    const model = { id: "opencode/opaque-catalog-id", upstream: "opaque/upstream-model" };
    const native = { ...offer(index, "native"), model };
    expect(
      selectOpenCodeProxyOffer("opencode", model.id, model.upstream, [capability], [native]),
    ).toMatchObject({ modelId: model.id, upstream: model.upstream, api, routeKind: "native" });
    expect(
      selectOpenCodeProxyOffer(
        "opencode",
        model.id,
        model.upstream,
        [capability],
        [{ ...native, model: { ...model, upstream: "foreign" } }],
      ),
    ).toBeUndefined();
  });

  it.each(["openai-responses", "openai-completions"])(
    "does not use an opaque alias on unified %s",
    (api) => {
      const index = transports.findIndex((row) => row[0] === api);
      const model = { id: "opencode/opaque-catalog-id", upstream: "upstream-model" };
      expect(
        selectOpenCodeProxyOffer("opencode", model.id, model.upstream, capabilities, [
          { ...offer(index, "unified"), model },
        ]),
      ).toBeUndefined();
    },
  );

  it.each([
    { id: "opencode-go/foreign-provider", upstream: "model" },
    { id: "opencode/", upstream: "model" },
    { id: "opencode/opaque-catalog-id", upstream: "" },
  ])("rejects an invalid native identity %j", (model) => {
    expect(
      selectOpenCodeProxyOffer("opencode", model.id, model.upstream, capabilities, [
        { ...offer(0, "native"), model },
      ]),
    ).toBeUndefined();
  });

  it("prioritizes Responses then Chat before preferring a native route within that transport", () => {
    expect(select([offer(2, "native"), offer(1, "native"), offer(0, "unified")])).toMatchObject({
      api: "openai-responses",
      routeKind: "unified",
    });
    expect(select([offer(2, "native"), offer(1, "unified")])).toMatchObject({
      api: "openai-completions",
      routeKind: "unified",
    });
  });

  it.each(["native", "unified"] as const)(
    "rejects ambiguous preferred %s entries without falling through",
    (routeKind) => {
      const first = offer(0, routeKind);
      const second = {
        ...first,
        endpoint: "other-responses",
        path: "/other/responses",
        url: first.url.replace(/responses$/, "other/responses"),
      };
      const lowerPreference = routeKind === "native" ? [offer(0, "unified")] : [];
      expect(
        select([first, second, ...lowerPreference, offer(1, "native"), offer(2, "native")]),
      ).toBeUndefined();
    },
  );
});
