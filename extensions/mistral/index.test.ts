import assert from "node:assert/strict";
import { registerSingleProviderPlugin } from "openclaw/plugin-sdk/plugin-test-runtime";
import {
  clearLiveCatalogCacheForTests,
  type LiveModelCatalogFetchGuard,
} from "openclaw/plugin-sdk/provider-catalog-live-runtime";
import type { ProviderCatalogContext } from "openclaw/plugin-sdk/provider-catalog-shared";
import { afterEach, expect, it, vi } from "vitest";
import mistralPlugin from "./index.js";
import manifest from "./openclaw.plugin.json" with { type: "json" };
import { buildMistralProvider } from "./provider-catalog.js";

const { catalogFetch } = vi.hoisted(() => ({ catalogFetch: vi.fn<LiveModelCatalogFetchGuard>() }));
vi.mock("openclaw/plugin-sdk/ssrf-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/ssrf-runtime")>()),
  fetchWithSsrFGuard: catalogFetch,
}));

const id = "mistral-medium-3-5";
const resolveProviderApiKey = vi.fn(() => ({ apiKey: "synthetic-key" }));
const ctx: ProviderCatalogContext = {
  config: {},
  env: {},
  resolveProviderApiKey,
  resolveProviderAuth: () => ({ apiKey: undefined, mode: "none", source: "none" }),
  manifestModelDefaults: { models: [{ id, compat: { defaultThinkingLevel: "high" } }] },
};

afterEach(() => {
  clearLiveCatalogCacheForTests();
  catalogFetch.mockReset();
  resolveProviderApiKey.mockClear();
});

it("keeps standalone defaults separate from the registered static catalog", async () => {
  const original = structuredClone(manifest);
  const raw = original.modelCatalog.providers.mistral.models;
  expect(raw.find((row) => row.id === id)?.compat).toEqual({
    adaptiveThinking: true,
    defaultThinkingLevel: "off",
  });
  const standalone = buildMistralProvider();
  for (const row of standalone.models) {
    expect(row.compat).toStrictEqual(raw.find((entry) => entry.id === row.id)?.compat);
  }
  expect(
    Object.fromEntries(
      standalone.models.flatMap(({ id: modelId, compat }) =>
        compat?.defaultThinkingLevel === undefined ? [] : [[modelId, compat.defaultThinkingLevel]],
      ),
    ),
  ).toEqual({
    "mistral-5-flash": "high",
    "mistral-5-0-flash": "high",
    "mistral-5-nano": "high",
    "mistral-5-0-nano": "high",
    "mistral-large-latest": "high",
    "mistral-large-4": "high",
    "mistral-large-4-0": "high",
    "mistral-medium-3-5": "off",
    "mistral-small-latest": "off",
    "mistral-small-2603": "off",
    "zai-glm-5-3": "high",
    "zai-glm-5": "high",
    "zai-glm-latest": "high",
    "glm-5-latest": "high",
    "glm-5-latest-short": "high",
    "zai-glm-5-3-flash": "high",
  });
  const medium = standalone.models.find((row) => row.id === id);
  expect(medium).toMatchObject({
    compat: { adaptiveThinking: true, defaultThinkingLevel: "off" },
    thinkingLevelMap: { off: "none", minimal: "none", high: "high" },
    cost: { input: 1.5, output: 7.5, cacheRead: 0.15, cacheWrite: 0 },
  });
  expect(Object.getOwnPropertySymbols(medium?.compat ?? {})).toEqual([]);
  expect(manifest).not.toHaveProperty("providerCatalogEntry");
  const captured = {
    ...standalone,
    models: standalone.models.map((row) =>
      row.id === id ? { ...row, compat: { ...row.compat, defaultThinkingLevel: "high" } } : row,
    ),
  };
  const provider = await registerSingleProviderPlugin(mistralPlugin);
  assert(provider.staticCatalog);
  expect(await provider.staticCatalog.run(ctx)).toStrictEqual({ provider: captured });
  expect(buildMistralProvider()).toStrictEqual(standalone);
  expect(resolveProviderApiKey).not.toHaveBeenCalled();
  expect(catalogFetch).not.toHaveBeenCalled();
  expect(manifest).toEqual(original);
});

it("applies captured defaults only to the exact listed ID after live template matching", async () => {
  const baseUrl = "https://mistral.example.test/custom/v1";
  const config = { models: { providers: { mistral: { baseUrl, models: [] } } } };
  const release = vi.fn(async () => {});
  const preview = `${id}-preview`;
  catalogFetch.mockResolvedValue({
    response: Response.json({ data: [{ id }, { id: preview }] }),
    finalUrl: `${baseUrl}/models`,
    release,
  });
  const provider = await registerSingleProviderPlugin(mistralPlugin);
  assert(provider.catalog);
  const profileId = "mistral:listed";
  const result = await provider.catalog.run({
    ...ctx,
    config,
    resolveProviderApiKey: () => ({ ...resolveProviderApiKey(), profileId }),
  });
  expect(result).toMatchObject({
    provider: {
      baseUrl,
      models: [
        { id, compat: { defaultThinkingLevel: "high", adaptiveThinking: true } },
        { id: preview, compat: { defaultThinkingLevel: "off", adaptiveThinking: true } },
      ],
    },
    outcomes: [
      {
        provider: "mistral",
        profileId,
        status: "ready",
        modelIdCatalog: { baseUrl, modelIds: [id, preview] },
      },
    ],
  });
  expect(catalogFetch).toHaveBeenCalledOnce();
  const request = catalogFetch.mock.calls[0]?.[0];
  assert(request);
  expect(request.url).toBe(`${baseUrl}/models`);
  expect(new Headers(request.init?.headers).get("authorization")).toBe("Bearer synthetic-key");
  expect(release).toHaveBeenCalledOnce();
});

it.each([{ ids: [] }, { ids: ["mistral-large-latest"] }])(
  "does not add Medium to a successful account listing of $ids",
  async ({ ids }) => {
    const provider = await registerSingleProviderPlugin(mistralPlugin);
    assert(provider.catalog);
    const baseUrl = manifest.modelCatalog.providers.mistral.baseUrl;
    catalogFetch.mockResolvedValueOnce({
      response: Response.json({ data: ids.map((modelId) => ({ id: modelId })) }),
      finalUrl: `${baseUrl}/models`,
      release: async () => {},
    });
    const result = await provider.catalog.run(ctx);
    assert(result && "provider" in result);
    expect(result.provider.models.map((row) => row.id)).toEqual(ids);
    expect(result.outcomes).toMatchObject([
      { provider: "mistral", status: "ready", modelIdCatalog: { baseUrl, modelIds: ids } },
    ]);
  },
);

it("skips excluded and unauthenticated discovery and never substitutes seeds on failure", async () => {
  const provider = await registerSingleProviderPlugin(mistralPlugin);
  assert(provider.catalog);
  const { run } = provider.catalog;
  expect(await run({ ...ctx, providerIds: ["other"] })).toBeNull();
  expect(resolveProviderApiKey).not.toHaveBeenCalled();
  expect(await run({ ...ctx, resolveProviderApiKey: () => ({ apiKey: undefined }) })).toBeNull();
  const unavailable = { providers: {}, outcomes: [{ provider: "mistral", status: "unavailable" }] };
  expect(await run({ ...ctx, signal: AbortSignal.abort() })).toEqual(unavailable);
  expect(catalogFetch).not.toHaveBeenCalled();
  catalogFetch.mockRejectedValue(new Error("synthetic catalog failure"));
  expect(await run(ctx)).toMatchObject(unavailable);
  expect(catalogFetch).toHaveBeenCalledOnce();
});
