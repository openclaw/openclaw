import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import { createAssistantMessageEventStream } from "openclaw/plugin-sdk/llm";
import { registerSingleProviderPlugin } from "openclaw/plugin-sdk/plugin-test-runtime";
import { clearLiveCatalogCacheForTests } from "openclaw/plugin-sdk/provider-catalog-live-runtime";
import { buildOpenAICompletionsParams } from "openclaw/plugin-sdk/provider-transport-runtime";
import * as ssrfRuntime from "openclaw/plugin-sdk/ssrf-runtime";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import openrouterPlugin from "./index.js";
import { buildOpenrouterLiveProvider } from "./provider-catalog.js";

afterEach(() => vi.restoreAllMocks());

function catalogFetch(data: unknown[], release = vi.fn(async () => undefined)) {
  return vi.spyOn(ssrfRuntime, "fetchWithSsrFGuard").mockImplementation(async ({ url }) => ({
    response: Response.json({ data }),
    finalUrl: url,
    release,
  }));
}

function textRow(id: string, modality = "text->text", fields: Record<string, unknown> = {}) {
  return { id, architecture: { modality }, ...fields };
}

type Catalog = Awaited<ReturnType<typeof buildOpenrouterLiveProvider>>;
function catalogModel(catalog: Catalog, id: string) {
  const model = catalog.models.find((entry) => entry.id === id);
  if (!model) {
    throw new Error(`Missing discovered model: ${id}`);
  }
  return model;
}

function requestModel(catalog: Catalog, id: string, standalone = false) {
  const row = catalogModel(catalog, id);
  return {
    ...row,
    input: row.input.filter((kind) => kind === "text" || kind === "image"),
    provider: "openrouter",
    api: standalone ? "openclaw-provider-simple:fixture" : "openai-completions",
    baseUrl: catalog.baseUrl,
  };
}

async function reasoningCatalog(id: string, reasoning: Record<string, unknown>) {
  catalogFetch([
    {
      id,
      architecture: { modality: "text->text" },
      supported_parameters: ["reasoning", "tools"],
      reasoning,
    },
  ]);
  return buildOpenrouterLiveProvider({});
}

async function thinkingProfile(catalog: Catalog, id: string) {
  const provider = await registerSingleProviderPlugin(openrouterPlugin);
  const model = catalogModel(catalog, id);
  return {
    provider,
    profile: provider.resolveThinkingProfile?.({
      provider: "openrouter",
      modelId: id,
      api: model.api ?? catalog.api,
      reasoning: model.reasoning,
      compat: model.compat,
      thinkingLevelMap: model.thinkingLevelMap,
    }),
  };
}

describe("OpenRouter provider catalog", () => {
  beforeEach(() => {
    clearLiveCatalogCacheForTests();
  });

  it("discovers text models and preserves bundled routes", async () => {
    const release = vi.fn(async () => undefined);
    const fetchGuard = catalogFetch(
      [
        {
          id: "acme/partial-pricing",
          name: "Partial Pricing Fixture",
          architecture: {
            input_modalities: ["text", "image", "audio", "video"],
            output_modalities: ["text"],
          },
          supported_parameters: ["reasoning", "tools"],
          context_length: 1_048_576,
          top_provider: { context_length: 1_048_576, max_completion_tokens: 65_536 },
          pricing: {
            prompt: "0.0000015",
            completion: "0.0000075",
            input_cache_read: "0.00000015",
            input_cache_write: "0.0000025",
            overrides: [{ min_prompt_tokens: 272_000, prompt: "0.000004" }],
          },
        },
        textRow("google/gemini-3.5-flash-lite", "text+image->text", {
          supported_parameters: ["include_reasoning"],
          context_length: 1_048_576,
          max_completion_tokens: 65_536,
          pricing: { prompt: "0.0000003", completion: "0.0000025" },
        }),
        textRow("google/gemini-3.1-flash-image", "text+image->image", { context_length: 65_536 }),
        textRow("typesafe/jev-1.13", "text->decisions", { context_length: 32000 }),
        textRow("acme/no-tools", "text->text", { supported_parameters: [] }),
        textRow("custom/legacy-model", "text->text"),
      ],
      release,
    );

    const provider = await buildOpenrouterLiveProvider({
      apiKey: "OPENROUTER_API_KEY",
      discoveryApiKey: "resolved-openrouter-key",
    });

    const ids = provider.models.map((model) => model.id);
    expect(provider.apiKey).toBe("OPENROUTER_API_KEY");
    expect(ids).toEqual(
      expect.arrayContaining([
        "openrouter/auto",
        "google/gemini-3.5-flash-lite",
        "acme/partial-pricing",
      ]),
    );
    expect(ids).not.toContain("google/gemini-3.1-flash-image");
    expect(ids).not.toContain("typesafe/jev-1.13");
    expect(provider.models.find((model) => model.id === "acme/partial-pricing")).toMatchObject({
      name: "Partial Pricing Fixture",
      reasoning: true,
      input: ["text", "image"],
      compat: { supportsTools: true },
      contextWindow: 1_048_576,
      maxTokens: 65_536,
      cost: {
        input: 1.5,
        output: 7.5,
        cacheRead: 0.15,
        cacheWrite: 2.5,
        tieredPricing: [
          { input: 1.5, output: 7.5, cacheRead: 0.15, cacheWrite: 2.5, range: [0, 272_001] },
          { input: 4, output: 7.5, cacheRead: 0.15, cacheWrite: 2.5, range: [272_001] },
        ],
      },
    });
    expect(
      provider.models.find((model) => model.id === "google/gemini-3.5-flash-lite")?.compat,
    ).toEqual({ supportsTools: false });
    expect(provider.models.find((model) => model.id === "acme/no-tools")?.compat).toEqual({
      supportsTools: false,
    });
    expect(
      provider.models.find((model) => model.id === "custom/legacy-model")?.compat,
    ).toBeUndefined();
    expect(provider.models.find((model) => model.id === "openrouter/auto")?.compat).toBeUndefined();
    for (const [id, supportsTools] of [
      ["acme/partial-pricing", true],
      ["google/gemini-3.5-flash-lite", false],
      ["acme/no-tools", false],
      ["custom/legacy-model", true],
      ["openrouter/auto", true],
    ] as const) {
      const request = buildOpenAICompletionsParams(
        requestModel(provider, id),
        {
          messages: [{ role: "user", content: "Synthetic request", timestamp: 1 }],
          tools: [{ name: "lookup", description: "Synthetic lookup", parameters: Type.Object({}) }],
        },
        { toolChoice: "required" },
      );
      if (supportsTools) {
        expect(request.tools, id).toHaveLength(1);
        expect(request.tool_choice, id).toBe("required");
      } else {
        expect(request, id).not.toHaveProperty("tools");
        expect(request, id).not.toHaveProperty("tool_choice");
      }
    }
    expect(new Headers(fetchGuard.mock.calls[0]?.[0].init?.headers).get("authorization")).toBe(
      "Bearer resolved-openrouter-key",
    );
    expect(release).toHaveBeenCalledOnce();
  });

  it("keeps vision when the serving route explicitly disables reasoning", async () => {
    const id = "mistralai/nemochonk-flash-422b-a24b-preview";
    catalogFetch([{ id, reasoning: false, supported_parameters: ["tools", "reasoning"] }]);
    const row = catalogModel(await buildOpenrouterLiveProvider({}), id);
    expect(row).toMatchObject({ id, reasoning: false, input: ["text", "image"] });
    expect(row.compat?.thinkingLevels).toBeUndefined();
    expect(row.thinkingLevelMap).toBeUndefined();
  });

  it.each(["reasoning", "reasoning_effort"])(
    "preserves OpenRouter's wire format and advertised limits with %s",
    async (parameter) => {
      const nano = "mistralai/nemochonk-nano-95b-a7b-preview";
      const flash = "mistralai/nemochonk-flash-422b-a24b-preview";
      catalogFetch([
        { id: nano, supported_parameters: [parameter, "tools"] },
        textRow(flash, "text->text", {
          reasoning: { mandatory: true, supported_efforts: ["low", "high"] },
          supported_parameters: ["reasoning"],
        }),
      ]);
      const catalog = await buildOpenrouterLiveProvider({});
      expect(catalogModel(catalog, nano)).toMatchObject({
        input: ["text", "image"],
        compat: { thinkingLevels: ["low", "high", "max"], supportsTools: true },
      });
      const request = buildOpenAICompletionsParams(
        requestModel(catalog, nano),
        { messages: [{ role: "user", content: "Hello", timestamp: 1 }] },
        { reasoning: "high" },
      );
      expect(request).toMatchObject({ model: nano, reasoning: { effort: "high" } });
      expect(request).not.toHaveProperty("reasoning_effort");
      const restricted = catalogModel(catalog, flash);
      expect(restricted).toMatchObject({
        input: ["text"],
        compat: { supportedReasoningEfforts: ["low", "high"], supportsTools: false },
      });
      expect(restricted.compat?.thinkingLevels).toBeUndefined();
    },
  );

  it.each(["mistralai/mistral-5-nano", "mistralai/mistral-5-flash"])(
    "uses the advertised efforts and routed ID for %s",
    async (id) => {
      catalogFetch([
        textRow(id, "text+image->text", {
          supported_parameters: ["tools", "reasoning", "reasoning_effort"],
          reasoning: {
            mandatory: true,
            default_effort: "high",
            supported_efforts: ["max", "high", "low"],
          },
        }),
      ]);
      const catalog = await buildOpenrouterLiveProvider({});
      const { profile } = await thinkingProfile(catalog, id);
      expect(profile?.levels.map((level) => level.id)).toEqual(["low", "high", "max"]);
      expect(profile?.defaultLevel).toBe("high");
      const payload = buildOpenAICompletionsParams(
        requestModel(catalog, id),
        { messages: [{ role: "user", timestamp: 1, content: "Hello" }] },
        { reasoning: "max" },
      );
      expect(payload).toMatchObject({ model: id, reasoning: { effort: "max" } });
    },
  );

  it("carries Grok reasoning capabilities from discovery through selection and requests", async () => {
    const id = "x-ai/grok-4.6";
    const efforts = ["xhigh", "high", "medium", "low"];
    const catalog = await reasoningCatalog(id, { supported_efforts: efforts, mandatory: true });
    const model = catalogModel(catalog, id);
    expect(model?.compat?.supportedReasoningEfforts).toEqual(efforts);
    expect(model?.thinkingLevelMap?.off).toBeNull();
    expect(model.compat?.supportsTools).toBe(true);
    const { provider, profile } = await thinkingProfile(catalog, id);
    expect(profile?.levels.map((level) => level.id).toSorted((a, b) => a.localeCompare(b))).toEqual(
      ["high", "low", "medium", "xhigh"],
    );
    let payload: unknown;
    const streamFn: StreamFn = async (nextModel, context, options) => {
      const request = buildOpenAICompletionsParams(nextModel, context, options);
      payload = (await options?.onPayload?.(request, nextModel)) ?? request;
      return createAssistantMessageEventStream();
    };
    const wrapped = provider.wrapStreamFn?.({
      provider: "openrouter",
      modelId: id,
      thinkingLevel: "low",
      streamFn,
    });
    await wrapped?.(
      requestModel(catalog, id),
      { messages: [{ role: "user", content: "Synthetic request", timestamp: 1 }] },
      { reasoning: "low" },
    );
    expect(payload).toMatchObject({ reasoning: { effort: "low" } });
  });

  it.each([
    {
      name: "mandatory empty selector",
      id: "acme/fixed-empty-efforts",
      mandatory: true,
      efforts: [],
    },
    {
      name: "optional empty selector",
      id: "acme/optional-empty-efforts",
      mandatory: false,
      efforts: [],
    },
  ] as const)(
    "preserves $name through catalog, profile, and request boundaries",
    async ({ id, mandatory, efforts }) => {
      const catalog = await reasoningCatalog(id, {
        mandatory,
        supported_efforts: efforts,
        supports_max_tokens: true,
      });
      const row = catalogModel(catalog, id);
      expect(row.compat?.supportsReasoningEffort).toBe(false);
      expect(row.compat?.supportedReasoningEfforts).toEqual(efforts);
      expect(row.thinkingLevelMap?.off).toBe(mandatory ? null : undefined);
      const { provider, profile } = await thinkingProfile(catalog, id);
      expect(profile?.levels).toEqual(
        mandatory
          ? [{ id: "low", label: "always on" }]
          : [{ id: "off" }, { id: "low", label: "on" }],
      );

      for (const standalone of [false, true]) {
        for (const [selected, withBudget] of [
          [undefined, false],
          ["off", false],
          ["low", false],
          [undefined, true],
        ] as const) {
          const model = requestModel(catalog, id, standalone);
          let payload: unknown;
          const streamFn: StreamFn = async (runtimeModel, context, options) => {
            const request = buildOpenAICompletionsParams(
              { ...runtimeModel, api: "openai-completions" },
              context,
              options,
            );
            if (withBudget) {
              request.reasoning = { max_tokens: 1024, exclude: true };
            }
            payload = (await options?.onPayload?.(request, runtimeModel)) ?? request;
            return createAssistantMessageEventStream();
          };
          const wrap = standalone ? provider.wrapSimpleCompletionStreamFn : provider.wrapStreamFn;
          const wrapped = wrap?.({
            provider: "openrouter",
            modelId: id,
            model,
            sourceApi: standalone ? "openai-completions" : undefined,
            thinkingLevel: selected,
            streamFn,
          });
          await wrapped?.(
            model,
            { messages: [{ role: "user", content: "Synthetic request", timestamp: 1 }] },
            { reasoning: selected },
          );
          expect(payload).not.toHaveProperty("reasoning_effort");
          expect(payload).not.toHaveProperty("reasoning.effort");
          if (selected === undefined) {
            if (withBudget) {
              expect(payload).toMatchObject({ reasoning: { max_tokens: 1024, exclude: true } });
            } else {
              expect(payload).not.toHaveProperty("reasoning");
            }
          } else if (mandatory) {
            expect(payload).not.toHaveProperty("reasoning.enabled", false);
          } else {
            expect(payload).toMatchObject({ reasoning: { enabled: selected !== "off" } });
          }
        }
      }
    },
  );

  it("keeps custom provider credentials and request headers on the configured catalog origin", async () => {
    const fetchGuard = catalogFetch([{ id: "custom/private-model" }]);

    const provider = await buildOpenrouterLiveProvider({
      apiKey: "OPENROUTER_API_KEY",
      discoveryApiKey: "synthetic-private-proxy-key",
      baseUrl: "https://private.example.invalid/router/v1///",
      request: { headers: { "X-Private-Proxy-Tenant": "synthetic-tenant" } },
    });

    const request = fetchGuard.mock.calls[0]?.[0];
    expect(request?.url).toBe("https://private.example.invalid/router/v1/models");
    expect(provider.baseUrl).toBe("https://private.example.invalid/router/v1");
    const headers = new Headers(request?.init?.headers);
    expect(headers.get("authorization")).toBe("Bearer synthetic-private-proxy-key");
    expect(headers.get("x-private-proxy-tenant")).toBe("synthetic-tenant");
    expect(request?.policy).toEqual({ allowedOrigins: ["https://private.example.invalid"] });
  });

  it.each([
    "not a URL",
    "file:///tmp/openrouter",
    `https://${["user", "pass"].join(":")}@private.example.invalid/v1`,
    "https://private.example.invalid/v1?token=synthetic-secret",
    "https://private.example.invalid/v1#synthetic-secret",
  ])("rejects malformed credential destinations before fetching: %s", async (baseUrl) => {
    const fetchGuard = vi
      .spyOn(ssrfRuntime, "fetchWithSsrFGuard")
      .mockRejectedValue(new Error("Unexpected catalog fetch"));

    await expect(
      buildOpenrouterLiveProvider({ apiKey: "synthetic-private-key", baseUrl }),
    ).rejects.toThrow("Invalid OpenRouter API base URL");
    expect(fetchGuard).not.toHaveBeenCalled();
  });

  it("never sends non-secret API-key markers as catalog bearer credentials", async () => {
    const fetchGuard = catalogFetch([{ id: "private/model" }]);

    await buildOpenrouterLiveProvider({
      apiKey: "OPENROUTER_API_KEY",
      baseUrl: "https://private.example.invalid/v1",
    });

    expect(new Headers(fetchGuard.mock.calls[0]?.[0].init?.headers).has("authorization")).toBe(
      false,
    );
  });

  it("isolates successful discovery caches by credential destination and request policy", async () => {
    const fetchGuard = catalogFetch([{ id: "private/model" }]);
    const base = { apiKey: "synthetic-private-key" };
    const tenantA = { headers: { "X-Private-Proxy-Tenant": "tenant-a" } };
    const tenantB = { headers: { "X-Private-Proxy-Tenant": "tenant-b" } };

    await buildOpenrouterLiveProvider({
      ...base,
      baseUrl: "https://first.invalid/v1",
      request: tenantA,
    });
    await buildOpenrouterLiveProvider({
      ...base,
      baseUrl: "https://first.invalid/v1",
      request: tenantB,
    });
    await buildOpenrouterLiveProvider({
      ...base,
      baseUrl: "https://second.invalid/v1",
      request: tenantA,
    });
    await buildOpenrouterLiveProvider({
      ...base,
      baseUrl: "https://first.invalid/v1",
      request: tenantA,
    });

    expect(fetchGuard).toHaveBeenCalledTimes(3);
    expect(fetchGuard.mock.calls.map(([request]) => request.url)).toEqual([
      "https://first.invalid/v1/models",
      "https://first.invalid/v1/models",
      "https://second.invalid/v1/models",
    ]);
  });

  it("honors configured proxy transport, custom auth, and explicitly denied private-network access", async () => {
    const fetchGuard = catalogFetch([{ id: "private/model" }]);

    await buildOpenrouterLiveProvider({
      apiKey: "synthetic-original-key",
      baseUrl: "https://private.example.invalid/router/v1",
      request: {
        allowPrivateNetwork: false,
        auth: { mode: "header", headerName: "X-Proxy-Key", value: "synthetic-override-key" },
        proxy: { mode: "explicit-proxy", url: "https://corporate-proxy.example.invalid" },
      },
    });

    const request = fetchGuard.mock.calls[0]?.[0];
    const headers = new Headers(request?.init?.headers);
    expect(headers.get("x-proxy-key")).toBe("synthetic-override-key");
    expect(headers.has("authorization")).toBe(false);
    expect(request?.policy).toEqual({});
    expect(request?.dispatcherPolicy).toMatchObject({
      mode: "explicit-proxy",
      proxyUrl: "https://corporate-proxy.example.invalid",
    });
  });

  it("does not follow cross-origin catalog pagination with private credentials", async () => {
    const release = vi.fn(async () => undefined);
    const fetchGuard = vi.spyOn(ssrfRuntime, "fetchWithSsrFGuard");
    fetchGuard.mockImplementation(async ({ url }) => ({
      response: Response.json({
        data: [{ id: "private/model" }],
        next: "https://attacker.example.invalid/models?page=2",
      }),
      finalUrl: url,
      release,
    }));

    await expect(
      buildOpenrouterLiveProvider({
        apiKey: "synthetic-private-key",
        baseUrl: "https://private.example.invalid/v1",
      }),
    ).rejects.toThrow("did not include a supported next page");

    expect(fetchGuard).toHaveBeenCalledOnce();
    const request = fetchGuard.mock.calls[0]?.[0];
    expect(request?.url).toBe("https://private.example.invalid/v1/models");
    expect(new Headers(request?.init?.headers).get("authorization")).toBe(
      "Bearer synthetic-private-key",
    );
    expect(release).toHaveBeenCalledOnce();
  });

  it("strips private bearer and custom auth headers after a guarded cross-origin redirect", async () => {
    let requestCount = 0;
    const redirectedUrl = "https://redirect.example.invalid/catalog";
    const fetchGuard = vi.spyOn(ssrfRuntime, "fetchWithSsrFGuard");
    fetchGuard.mockImplementation(async ({ url }) => {
      requestCount += 1;
      return {
        response: Response.json({
          data: [{ id: `private/model-${requestCount}` }],
          ...(requestCount === 1 ? { next: `${redirectedUrl}?page=2` } : {}),
        }),
        finalUrl: requestCount === 1 ? redirectedUrl : url,
        release: async () => undefined,
      };
    });

    await buildOpenrouterLiveProvider({
      apiKey: "synthetic-private-key",
      baseUrl: "https://private.example.invalid/v1",
      request: { headers: { "X-Private-Proxy-Tenant": "synthetic-secret-tenant" } },
    });

    expect(fetchGuard).toHaveBeenCalledTimes(2);
    const redirectedHeaders = new Headers(fetchGuard.mock.calls[1]?.[0].init?.headers);
    expect(redirectedHeaders.has("authorization")).toBe(false);
    expect(redirectedHeaders.has("x-private-proxy-tenant")).toBe(false);
  });

  it("fails closed before discovery when configured request secrets are unresolved", async () => {
    const fetchGuard = vi
      .spyOn(ssrfRuntime, "fetchWithSsrFGuard")
      .mockRejectedValue(new Error("Unexpected catalog fetch"));

    await expect(
      buildOpenrouterLiveProvider({
        apiKey: "synthetic-private-key",
        baseUrl: "https://private.example.invalid/v1",
        request: {
          headers: {
            "X-Private-Proxy-Tenant": {
              source: "env",
              provider: "default",
              id: "SYNTHETIC_MISSING_SECRET",
            },
          },
        },
      }),
    ).rejects.toThrow();
    expect(fetchGuard).not.toHaveBeenCalled();
  });
});
