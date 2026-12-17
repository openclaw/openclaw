import assert from "node:assert/strict";
import { calculateCost, type Model } from "openclaw/plugin-sdk/llm";
import {
  registerSingleProviderPlugin,
  useProviderCatalogMetadata,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import {
  clearLiveCatalogCacheForTests,
  type LiveModelCatalogFetchGuard,
} from "openclaw/plugin-sdk/provider-catalog-live-runtime";
import type { ProviderCatalogContext } from "openclaw/plugin-sdk/provider-catalog-shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildMoonshotProvider, MOONSHOT_BASE_URL, MOONSHOT_CN_BASE_URL } from "./api.js";
import plugin from "./index.js";
import manifest from "./openclaw.plugin.json" with { type: "json" };
import discovery from "./provider-discovery.js";

const { fetchCatalog } = vi.hoisted(() => ({ fetchCatalog: vi.fn<LiveModelCatalogFetchGuard>() }));
vi.mock("openclaw/plugin-sdk/ssrf-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/ssrf-runtime")>()),
  fetchWithSsrFGuard: fetchCatalog,
}));

afterEach(() => {
  clearLiveCatalogCacheForTests();
  fetchCatalog.mockReset();
});

useProviderCatalogMetadata(new URL(".", import.meta.url));

const origin = Symbol("catalog source");
const captured = { defaultThinkingLevel: "low" as const, [origin]: true };

function catalogContext(apiKey?: string): ProviderCatalogContext {
  return {
    config: {},
    env: {},
    resolveProviderApiKey: vi.fn(() => ({ apiKey })),
    resolveProviderAuth: vi.fn<ProviderCatalogContext["resolveProviderAuth"]>(() => ({
      apiKey: undefined,
      mode: "none",
      source: "none",
    })),
    manifestModelDefaults: { models: [{ id: "kimi-k3", compat: captured }] },
  };
}

describe("moonshot provider catalog", () => {
  it("keeps captured K3 defaults in both static hooks and standalone rows plain", async () => {
    const provider = await registerSingleProviderPlugin(plugin);
    const ctx = catalogContext();
    const standalone = buildMoonshotProvider();
    const projected = buildMoonshotProvider(ctx.manifestModelDefaults);
    expect(projected).toStrictEqual({
      ...standalone,
      models: standalone.models.map((row) =>
        row.id === "kimi-k3" ? { ...row, compat: { ...row.compat, ...captured } } : row,
      ),
    });
    for (const hook of [provider.staticCatalog, discovery.staticCatalog]) {
      assert(hook);
      const result = await hook.run(ctx);
      expect(result).toStrictEqual({ provider: projected });
      assert(result && "provider" in result);
      const { models } = result.provider;
      expect(models[0]?.compat).toMatchObject({ ...captured, thinkingRequired: true });
      expect(models.flatMap((row) => Object.getOwnPropertySymbols(row.compat ?? {}))).toEqual([
        origin,
      ]);
      expect(models[1]?.compat?.defaultThinkingLevel).toBe("max");
      expect(await hook.run({ ...ctx, manifestModelDefaults: undefined })).toStrictEqual({
        provider: standalone,
      });
    }
    expect(buildMoonshotProvider()).toStrictEqual(standalone);
    expect(ctx.resolveProviderApiKey).not.toHaveBeenCalled();
    expect(ctx.resolveProviderAuth).not.toHaveBeenCalled();
    expect(fetchCatalog).not.toHaveBeenCalled();

    const { models } = standalone;
    const raw = manifest.modelCatalog.providers.moonshot.models.find((row) => row.id === "kimi-k3");
    assert(raw);
    expect(raw.compat.defaultThinkingLevel).toBe("max");
    expect(Object.getOwnPropertySymbols(raw.compat)).toEqual([]);
    expect(models[0]).toMatchObject(raw);
    expect(Object.getOwnPropertySymbols(models[0]?.compat ?? {})).toEqual([]);
    expect(models.map(({ id, compat }) => [id, compat?.defaultThinkingLevel])).toEqual([
      ["kimi-k3", "max"],
      ["kimi-k3.1-pro", "max"],
      ["kimi-k3.1-pro-highspeed", "max"],
      ["kimi-k2.7-code", "low"],
      ["kimi-k2.7-code-highspeed", "low"],
    ]);
  });

  it("scopes discovery before auth and reports strict failure without seeding rows", async () => {
    const { catalog } = await registerSingleProviderPlugin(plugin);
    assert(catalog);
    const ctx = catalogContext("synthetic-key");
    expect(await catalog.run({ ...ctx, providerIds: ["kimi"] })).toBeNull();
    expect(ctx.resolveProviderApiKey).not.toHaveBeenCalled();
    expect(await catalog.run(catalogContext())).toBeNull();
    expect(await catalog.run({ ...ctx, signal: AbortSignal.abort() })).toEqual({
      providers: {},
      outcomes: [{ provider: "moonshot", status: "unavailable" }],
    });
    expect(fetchCatalog).not.toHaveBeenCalled();
    fetchCatalog.mockRejectedValueOnce(new Error("catalog unavailable"));
    expect(await catalog.run(ctx)).toEqual({
      providers: {},
      outcomes: [{ provider: "moonshot", status: "unavailable" }],
    });
    expect(fetchCatalog.mock.calls[0]?.[0].url).toBe(`${MOONSHOT_BASE_URL}/models`);
  });

  it.each([200, 401])("keeps a strict HTTP %i listing free of fallback rows", async (status) => {
    const { catalog } = await registerSingleProviderPlugin(plugin);
    assert(catalog);
    const release = vi.fn(async () => {});
    fetchCatalog.mockResolvedValueOnce({
      response: Response.json({ data: [] }, { status }),
      finalUrl: `${MOONSHOT_BASE_URL}/models`,
      release,
    });
    const result = await catalog.run(catalogContext("synthetic-key"));
    if (status === 401) {
      expect(result).toEqual({
        providers: {},
        outcomes: [{ provider: "moonshot", status: "auth-rejected", rejectionScope: "catalog" }],
      });
    } else {
      expect(result).toMatchObject({
        provider: { models: [] },
        outcomes: [{ provider: "moonshot", status: "ready", modelIdCatalog: { modelIds: [] } }],
      });
    }
    expect(fetchCatalog).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
  });

  it("uses the prepared discovery credential without replacing the runtime credential", async () => {
    const { catalog } = await registerSingleProviderPlugin(plugin);
    assert(catalog);
    const ctx = catalogContext();
    const resolveProviderApiKey = vi.fn(() => ({
      apiKey: "synthetic-runtime-key",
      discoveryApiKey: "synthetic-discovery-key",
      profileId: "moonshot:fixture",
    }));
    const release = vi.fn(async () => {});
    fetchCatalog.mockResolvedValueOnce({
      response: Response.json({ data: [{ id: "kimi-k3" }] }),
      finalUrl: `${MOONSHOT_CN_BASE_URL}/models`,
      release,
    });
    const result = await catalog.run({
      ...ctx,
      providerIds: ["moonshot-ai"],
      config: {
        models: { providers: { moonshot: { baseUrl: MOONSHOT_CN_BASE_URL, models: [] } } },
      },
      resolveProviderApiKey,
    });
    expect(result).toMatchObject({
      provider: {
        apiKey: "synthetic-runtime-key",
        baseUrl: MOONSHOT_CN_BASE_URL,
        models: [{ id: "kimi-k3", compat: captured }],
      },
      outcomes: [{ provider: "moonshot", profileId: "moonshot:fixture", status: "ready" }],
    });
    expect(resolveProviderApiKey).toHaveBeenCalledExactlyOnceWith("moonshot");
    expect(ctx.resolveProviderAuth).not.toHaveBeenCalled();
    expect(fetchCatalog).toHaveBeenCalledOnce();
    const request = fetchCatalog.mock.calls[0]?.[0];
    expect(request?.url).toBe(`${MOONSHOT_CN_BASE_URL}/models`);
    expect(new Headers(request?.init?.headers).get("authorization")).toBe(
      "Bearer synthetic-discovery-key",
    );
    expect(release).toHaveBeenCalledOnce();
  });

  it("marks only exact K3 listings across aliases, regions and accounts", async () => {
    const { catalog } = await registerSingleProviderPlugin(plugin);
    assert(catalog);
    for (const [alias, baseUrl, apiKey, id] of [
      ["moonshotai", MOONSHOT_BASE_URL, "synthetic-a", "kimi-k3"],
      ["moonshot-ai", MOONSHOT_CN_BASE_URL, "synthetic-a", "kimi-k3.1-pro"],
      ["moonshot-ai", MOONSHOT_CN_BASE_URL, "synthetic-b", "kimi-k3"],
      ["moonshot", "https://proxy.example/v1", "synthetic-b", "kimi-k3-preview"],
    ] as const) {
      const ctx = catalogContext(apiKey);
      const release = vi.fn(async () => {});
      fetchCatalog.mockResolvedValueOnce({
        response: Response.json({ data: [{ id }] }),
        finalUrl: `${baseUrl}/models`,
        release,
      });
      const requestContext = {
        ...ctx,
        providerIds: [alias],
        config: { models: { providers: { moonshot: { baseUrl, models: [] } } } },
      };
      const result = await catalog.run(requestContext);
      const compat = id === "kimi-k3" ? captured : { defaultThinkingLevel: "max" };
      expect(result).toMatchObject({
        provider: { baseUrl, models: [{ id, compat }] },
        outcomes: [
          { provider: "moonshot", status: "ready", modelIdCatalog: { baseUrl, modelIds: [id] } },
        ],
      });
      const row = result && "provider" in result ? result.provider.models[0] : undefined;
      expect(Object.getOwnPropertySymbols(row?.compat ?? {})).toEqual(
        id === "kimi-k3" ? [origin] : [],
      );
      expect(ctx.resolveProviderApiKey).toHaveBeenCalledWith("moonshot");
      const request = fetchCatalog.mock.calls.at(-1)?.[0];
      expect(request?.url).toBe(`${baseUrl}/models`);
      expect(new Headers(request?.init?.headers).get("authorization")).toBe(`Bearer ${apiKey}`);
      expect(release).toHaveBeenCalledOnce();
      if (id === "kimi-k3") {
        const plain = await catalog.run({ ...requestContext, manifestModelDefaults: undefined });
        const cached = plain && "provider" in plain ? plain.provider.models[0] : undefined;
        expect(cached?.compat?.defaultThinkingLevel).toBe("max");
        expect(Object.getOwnPropertySymbols(cached?.compat ?? {})).toEqual([]);
        expect(row?.compat).toMatchObject(captured);
      }
    }
    expect(fetchCatalog).toHaveBeenCalledTimes(4);
  });

  it("prices K3 default five-minute cache writes separately from cache reads", () => {
    const provider = buildMoonshotProvider();
    const entry = provider.models.find((model) => model.id === "kimi-k3");
    if (!entry) {
      throw new Error("expected Kimi K3 catalog model");
    }
    const model: Model<"openai-completions"> = {
      ...entry,
      input: ["text"],
      provider: "moonshot",
      api: "openai-completions",
      baseUrl: provider.baseUrl,
    };
    const usage = {
      input: 0,
      output: 0,
      cacheRead: 1000,
      cacheWrite: 1000,
      totalTokens: 2000,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    const cost = calculateCost(model, usage);
    expect(cost.cacheRead).toBeCloseTo(0.0003, 10);
    expect(cost.cacheWrite).toBeCloseTo(0.003, 10);
    expect(cost.total).toBeCloseTo(0.0033, 10);
  });
});
