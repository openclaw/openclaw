import { createServer, type ServerResponse } from "node:http";
import { normalizeModelCatalog } from "@openclaw/model-catalog-core/model-catalog-normalize";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { buildAnthropicRequest } from "../../packages/ai/src/transports/anthropic-messages.js";
import { resolveAnthropicTransportOptions } from "../../packages/ai/src/transports/anthropic-transport-options.js";
import { AuthStorage } from "../agents/sessions/auth-storage.js";
import { parseRegistryRuntimeModels } from "../agents/sessions/model-registry-runtime-model.js";
import { captureProviderSource } from "../agents/sessions/model-registry-sources.js";
import { ModelRegistry } from "../agents/sessions/model-registry.js";
import type { ModelProviderConfig } from "../config/types.models.js";
import { validateConfigObjectRaw } from "../config/validation-core.js";
import { fetchWithSsrFGuard } from "../infra/net/fetch-guard.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import {
  captureProfileDefaultSources,
  prepareProviderManifestModelDefaults,
  restoreProfileDefaultBindings,
} from "../plugins/provider-manifest-defaults.js";
import { createDeferredCore } from "../shared/deferred.js";
import { loadBundledPluginFacade } from "../test-utils/bundled-plugin-public-surface.js";
import { reserveTestPortListener } from "../test-utils/port-claims.js";
import {
  buildLiveModelProviderConfig,
  buildOpenAICompatibleLiveModels,
  buildOpenAICompatibleProviderCatalog,
  buildOpenAICompatibleProviderFamilyCatalog,
  clearLiveCatalogCacheForTests,
  getCachedLiveProviderModelRows,
  getCachedUpstreamProviderCatalog,
  type LiveModelCatalogFetchGuard,
} from "./provider-catalog-live-runtime.js";
import { getCachedLiveCatalogValue } from "./provider-catalog-shared.js";
import { buildCatalogModel } from "./provider-catalog.test-support.js";

const { fetchGuard } = vi.hoisted(() => ({ fetchGuard: vi.fn<LiveModelCatalogFetchGuard>() }));
vi.mock("./ssrf-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./ssrf-runtime.js")>()),
  fetchWithSsrFGuard: fetchGuard,
}));

const seed: ModelProviderConfig = {
  baseUrl: "https://catalog.example/v1",
  api: "openai-completions",
  models: [buildCatalogModel("known", { name: "Known" })],
};

const catalogParams = {
  providerId: "demo",
  endpoint: `${seed.baseUrl}/models`,
  providerConfig: seed,
  models: seed.models,
  apiKey: "synthetic-key",
  fetchGuard,
};
const projectRows = (rows: readonly unknown[], fallback: ModelProviderConfig) =>
  rows.length ? fallback.models : [];

async function requestBudgets(
  model: NonNullable<ReturnType<ModelRegistry["find"]>>,
): Promise<number[]> {
  expect(model.api).toBe("anthropic-messages");
  const anthropic = { ...model, api: "anthropic-messages" as const };
  const budgets: number[] = [];
  for (const reasoning of ["off", "max"] as const) {
    const { params } = await buildAnthropicRequest(
      anthropic,
      { messages: [] },
      resolveAnthropicTransportOptions(anthropic, { reasoning }),
      "transport",
      false,
      false,
    );
    assert(params.max_tokens !== undefined);
    budgets.push(params.max_tokens);
  }
  return budgets;
}

afterEach(() => {
  vi.useRealTimers();
  clearLiveCatalogCacheForTests();
  fetchGuard.mockReset();
});

describe("strict catalog acquisition", () => {
  it.each([
    ["live-only", "fixture/live-only", undefined, [32000, 48384]],
    ["listed128000", "fixture/live-only", 128000, [128000, 128000]],
    ["listed65536", "fixture/live-only", 65536, [65536, 65536]],
    ["known static", "openai/gpt-5.4", undefined, [128000, 128000]],
  ] as const)(
    "keeps Vercel %s output origin through runtime admission",
    async (_label, id, listed, expected) => {
      const raw = {
        data: [
          {
            id,
            type: "language",
            tags: ["reasoning"],
            ...(listed === undefined ? {} : { max_tokens: listed }),
          },
        ],
      };
      const response = () => Response.json(raw);
      fetchGuard.mockImplementation(async ({ url }) => ({
        response: response(),
        finalUrl: url,
        release: async () => {},
      }));
      const fetch = vi.fn(async () => response());
      vi.stubGlobal("fetch", fetch);
      try {
        const { buildVercelAiGatewayProvider } = await loadBundledPluginFacade<{
          buildVercelAiGatewayProvider: (options: {
            discoveryMode: "strict";
          }) => Promise<ModelProviderConfig>;
        }>({ pluginId: "vercel-ai-gateway", artifactBasename: "api.js" });
        const provider = await buildVercelAiGatewayProvider({ discoveryMode: "strict" });
        expect(provider.api).toBe("anthropic-messages");
        expect(provider.baseUrl).toBe("https://ai-gateway.vercel.sh");
        const [selected] = parseRegistryRuntimeModels(
          { "vercel-ai-gateway": captureProviderSource(provider, "static") },
          new Map(),
        );
        assert(selected);
        expect(selected.id).toBe(id);
        expect(selected.maxTokens).toBe(listed ?? 128000);
        expect(await requestBudgets(selected)).toEqual(expected);
        expect(fetchGuard.mock.calls.length + fetch.mock.calls.length).toBe(1);
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it.each([
    ["omitted", undefined, undefined, 32_768, [32_000, 32_768]],
    ["prefix borrowed", 49_152, undefined, 49_152, [32_000, 48_384]],
    ["listed", 49_152, 49_152, 49_152, [49_152, 49_152]],
  ] as const)(
    "preserves %s live budget through manifest decoration",
    async (_kind, seedLimit, listedLimit, expectedModelLimit, expectedBudgets) => {
      const providerId = "deepseek";
      const id = "deepseek-v4-flash";
      const api = "anthropic-messages" as const;
      const baseUrl = "https://catalog.example/v1";
      const catalog = normalizeModelCatalog(
        {
          providers: {
            [providerId]: {
              api,
              baseUrl,
              models: [
                {
                  id,
                  name: id,
                  input: ["text"],
                  reasoning: true,
                  contextWindow: 128_000,
                  compat: { defaultThinkingLevel: "off" },
                },
              ],
            },
          },
        },
        { ownedProviders: new Set([providerId]) },
      );
      assert(catalog);
      expect(catalog.providers?.[providerId]?.models[0]?.maxTokens).toBeUndefined();
      const prepared = prepareProviderManifestModelDefaults({
        pluginId: "deepseek",
        origin: "bundled",
        providerCatalogEntry: "./provider-discovery.ts",
        providerDiscoverySource: "/plugins/deepseek/provider-discovery.ts",
        modelCatalog: catalog,
      });
      const defaults = prepared.defaults?.[providerId];
      assert(defaults);
      expect(prepared.modelCatalog?.providers?.[providerId]?.models[0]?.maxTokens).toBeUndefined();
      expect(defaults.models[0]).toMatchObject({ id, compat: { defaultThinkingLevel: "high" } });
      fetchGuard.mockImplementation(async ({ url }) => ({
        response: Response.json({
          data: [
            {
              id,
              object: "model",
              ...(listedLimit === undefined ? {} : { max_tokens: listedLimit }),
            },
          ],
        }),
        finalUrl: url,
        release: async () => {},
      }));
      const result = await buildOpenAICompatibleProviderCatalog({
        providerId,
        discoveryMode: "strict",
        manifestModelDefaults: defaults,
        buildProvider: () => ({
          api,
          baseUrl,
          models:
            seedLimit === undefined
              ? []
              : [
                  buildCatalogModel("deepseek-v4", {
                    maxTokens: seedLimit,
                    contextWindow: 128_000,
                    reasoning: true,
                  }),
                ],
        }),
        ctx: {
          config: {},
          env: {},
          manifestModelDefaults: defaults,
          resolveProviderApiKey: () => ({ apiKey: "synthetic-key", profileId: "account" }),
          resolveProviderAuth: () => {
            throw new Error("Do not reselect auth");
          },
        },
      });
      assert(result && "provider" in result);
      expect(result.outcomes).toEqual([
        {
          provider: providerId,
          profileId: "account",
          status: "ready",
          modelIdCatalog: { baseUrl, modelIds: [id] },
        },
      ]);
      const row = result.provider.models[0];
      assert(row);
      expect(row.maxTokens).toBe(expectedModelLimit);
      expect(row.compat?.defaultThinkingLevel).toBe("high");
      expect(captureProfileDefaultSources([row.compat])).toEqual(
        captureProfileDefaultSources(defaults.models.map((model) => model.compat)),
      );
      const registry = ModelRegistry.fromCapturedSources(
        AuthStorage.inMemory(),
        "/synthetic/models.json",
        {
          modelsJsonContents: null,
          pluginCatalogs: [],
          staticProviderConfigs: { [providerId]: result.provider },
          pluginMetadataSnapshot: createPluginMetadataSnapshotFixture({
            plugins: [
              {
                id: "deepseek",
                providers: [providerId],
                modelCatalog: prepared.modelCatalog,
                manifestModelDefaults: prepared.defaults,
              },
            ],
          }),
        },
      );
      const model = registry.find(providerId, id);
      assert(model);
      expect(model.maxTokens).toBe(expectedModelLimit);
      expect(await requestBudgets(model)).toEqual(expectedBudgets);
    },
  );

  it.each<{
    label: string;
    seedBaseUrl?: string;
    seedLimit?: number;
    listedLimit?: number;
    providerLimit?: number;
    expected: number[];
  }>([
    {
      label: "listed other endpoint",
      seedBaseUrl: "https://pinned.example.test/v1",
      listedLimit: 65_536,
      expected: [32_000, 48_384],
    },
    {
      label: "provider other endpoint",
      seedBaseUrl: "https://pinned.example.test/v1",
      providerLimit: 65_536,
      expected: [32_000, 48_384],
    },
    {
      label: "listed wins over equal exact seed",
      seedBaseUrl: "https://pinned.example.test/v1",
      seedLimit: 65_536,
      listedLimit: 65_536,
      expected: [32_000, 48_384],
    },
    {
      label: "exact seed wins on its endpoint",
      seedBaseUrl: "https://pinned.example.test/v1",
      seedLimit: 65_536,
      expected: [65_536, 65_536],
    },
    { label: "listed same endpoint", listedLimit: 65_536, expected: [65_536, 65_536] },
    { label: "provider same endpoint", providerLimit: 65_536, expected: [65_536, 65_536] },
  ])(
    "keeps account budget ownership for $label",
    async ({ seedBaseUrl, seedLimit, listedLimit, providerLimit, expected }) => {
      const providerId = "budget-compatible";
      const api = "anthropic-messages" as const;
      const baseUrl = "https://catalog.example.test/v1";
      const id = "budget-model";
      const parsed = validateConfigObjectRaw({
        models: {
          providers: {
            [providerId]: {
              api,
              baseUrl,
              ...(providerLimit === undefined ? {} : { maxTokens: providerLimit }),
              models: [
                {
                  id,
                  name: id,
                  reasoning: true,
                  contextWindow: 128_000,
                  ...(seedBaseUrl ? { baseUrl: seedBaseUrl } : {}),
                  ...(seedLimit === undefined ? {} : { maxTokens: seedLimit }),
                },
              ],
            },
          },
        },
      });
      assert(parsed.ok);
      const provider = parsed.config.models?.providers?.[providerId];
      assert(provider);
      fetchGuard.mockImplementation(async ({ url }) => ({
        response: Response.json({
          data: [
            {
              id,
              object: "model",
              ...(listedLimit === undefined ? {} : { max_tokens: listedLimit }),
            },
          ],
        }),
        finalUrl: url,
        release: async () => {},
      }));
      const result = await buildOpenAICompatibleProviderCatalog({
        providerId,
        discoveryMode: "strict",
        buildProvider: () => provider,
        modelDiscovery: {
          projectRows: (rows, fallback) =>
            buildOpenAICompatibleLiveModels(rows, fallback, undefined, undefined, "account"),
        },
        ctx: {
          config: {},
          env: {},
          resolveProviderApiKey: () => ({ apiKey: "synthetic-key", profileId: "account" }),
          resolveProviderAuth: () => {
            throw new Error("Do not reselect auth");
          },
        },
      });
      assert(result && "provider" in result);
      const registry = ModelRegistry.fromCapturedSources(
        AuthStorage.inMemory(),
        "/synthetic/models.json",
        {
          modelsJsonContents: null,
          pluginCatalogs: [],
          staticProviderConfigs: { [providerId]: result.provider },
          pluginMetadataSnapshot: createPluginMetadataSnapshotFixture(),
        },
      );
      const model = registry.find(providerId, id);
      assert(model);
      expect(model).toMatchObject({ api, baseUrl: seedBaseUrl ?? baseUrl, maxTokens: 65_536 });
      expect(await requestBudgets(model)).toEqual(expected);
    },
  );

  it("applies defaults after inference without changing the shared listing", async () => {
    const providerId = "tencent-tokenhub";
    const model = "hy4-flash";
    const ids = [model, "hy4-flash-2030", "hy4-preview"];
    const provider = {
      ...seed,
      models: [
        buildCatalogModel(model, { reasoning: true, compat: { defaultThinkingLevel: "high" } }),
        buildCatalogModel("hy4-preview"),
        buildCatalogModel("unlisted"),
      ],
    };
    const release = vi.fn(async () => {});
    fetchGuard.mockImplementation(async ({ url }) => ({
      response: Response.json({ data: ids.map((id) => ({ id })) }),
      finalUrl: url,
      release,
    }));
    for (const defaultThinkingLevel of ["high", "off"]) {
      const source = {
        profileId: "fixture/flash",
        pluginId: "tencent",
        provider: providerId,
        model,
        defaultThinkingLevel,
      };
      const compat = { defaultThinkingLevel };
      restoreProfileDefaultBindings([source], [{ target: compat, sourceIndex: 0 }]);
      const manifestModelDefaults = { models: [{ id: model, compat }] };
      const params = {
        providerId,
        buildProvider: () => provider,
        discoveryMode: "strict" as const,
        ctx: {
          config: {},
          env: {},
          manifestModelDefaults,
          resolveProviderApiKey: () => ({ apiKey: "test-key", profileId: "account" }),
          resolveProviderAuth: () => {
            throw new Error("Do not reselect auth");
          },
        },
      };
      for (const enabled of [true, false]) {
        const result = await buildOpenAICompatibleProviderCatalog({
          ...params,
          ...(enabled ? { manifestModelDefaults } : {}),
        });
        assert(result && "provider" in result);
        expect(result.outcomes).toEqual([
          {
            provider: providerId,
            profileId: "account",
            status: "ready",
            modelIdCatalog: { baseUrl: seed.baseUrl, modelIds: ids },
          },
        ]);
        expect(result.provider.models.map((row) => row.id)).toEqual(ids);
        const [exact, inferred, preview] = result.provider.models;
        expect(exact?.compat?.defaultThinkingLevel).toBe(enabled ? defaultThinkingLevel : "high");
        expect(captureProfileDefaultSources([exact?.compat])[0]).toBe(enabled ? source : undefined);
        expect(inferred?.compat?.defaultThinkingLevel).toBe("high");
        expect(preview?.compat?.defaultThinkingLevel).toBeUndefined();
        expect(captureProfileDefaultSources([inferred?.compat, preview?.compat])).toEqual([]);
      }
    }
    expect(fetchGuard).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
  });

  it("preserves missing auth, excluded providers and failed listings with defaults", async () => {
    const params = {
      providerId: "demo",
      buildProvider: () => seed,
      manifestModelDefaults: {
        models: [{ id: "known", compat: { defaultThinkingLevel: "high" } }],
      },
      discoveryMode: "strict" as const,
    };
    const run = (apiKey?: string, providerIds?: string[]) =>
      buildOpenAICompatibleProviderCatalog({
        ...params,
        ctx: {
          config: {},
          env: {},
          providerIds,
          resolveProviderApiKey: () => ({ apiKey, profileId: "account" }),
          resolveProviderAuth: () => {
            throw new Error("Do not reselect auth");
          },
        },
      });
    await expect(run()).resolves.toBeNull();
    await expect(run("test-key", ["other"])).resolves.toBeNull();
    expect(fetchGuard).not.toHaveBeenCalled();
    fetchGuard.mockRejectedValueOnce(new Error("catalog unavailable"));
    await expect(run("test-key")).resolves.toEqual({
      providers: {},
      outcomes: [{ provider: "demo", profileId: "account", status: "unavailable" }],
    });
  });

  it("keeps a shared upstream acquisition alive after one consumer cancels", async () => {
    const started = createDeferredCore();
    const responseReady = createDeferredCore();
    const release = vi.fn(async () => {});
    fetchGuard.mockImplementation(async ({ url }) => {
      started.resolve();
      await responseReady.promise;
      return {
        response: Response.json({
          alpha: { id: "alpha", models: {} },
          beta: { id: "beta", models: {} },
        }),
        finalUrl: url,
        release,
      };
    });
    const acquire = (signal: AbortSignal, providerId = "alpha") =>
      getCachedUpstreamProviderCatalog({
        endpoint: catalogParams.endpoint,
        providerId,
        fetchGuard,
        signal,
      });
    const firstController = new AbortController();
    const secondController = new AbortController();
    const first = acquire(firstController.signal);
    const second = acquire(secondController.signal, "beta");
    const settled = Promise.allSettled([first, second]);
    try {
      await started.promise;
      expect(fetchGuard).toHaveBeenCalledOnce();
      const reason = { source: "first catalog consumer closed" };
      firstController.abort(reason);
      responseReady.resolve();
      await expect(first).rejects.toBe(reason);
      const expected = { id: "beta", models: {} };
      await expect(second).resolves.toEqual(expected);
      await expect(acquire(secondController.signal, "beta")).resolves.toEqual(expected);
      expect(fetchGuard).toHaveBeenCalledOnce();
      expect(release).toHaveBeenCalledOnce();
    } finally {
      responseReady.resolve();
      firstController.abort();
      secondController.abort();
      await settled;
    }
  });

  it("preserves HTTP catalog availability and releases admitted bodies before teardown", async () => {
    for (const mode of ["shared", "abandoned", "capacity"] as const) {
      const responseReady = createDeferredCore<ServerResponse>();
      const firstChunkRead = createDeferredCore();
      const released = createDeferredCore();
      let response: ServerResponse | undefined;
      let requests = 0;
      const reserved = await reserveTestPortListener({
        offsets: [0],
        createListener: () =>
          createServer((_request, reply) => {
            requests += 1;
            response = reply;
            reply.setHeader("content-type", "application/json");
            reply.write('{"data":[');
            responseReady.resolve(reply);
          }),
      });
      const controllers = [new AbortController(), new AbortController()];
      const pending: Array<Promise<unknown>> = [];
      const heldCompletion = createDeferredCore<string>();
      const held =
        mode === "capacity"
          ? Array.from({ length: 100 }, (_, index) =>
              getCachedLiveCatalogValue({
                keyParts: ["held-http-catalog", index],
                load: () => heldCompletion.promise,
              }),
            )
          : [];
      const releases: Array<() => Promise<void>> = [];
      const restoreReaders: Array<() => void> = [];
      const observedGuard: LiveModelCatalogFetchGuard = async (params) => {
        const result = await fetchWithSsrFGuard({
          ...params,
          requireHttps: false,
          policy: { allowPrivateNetwork: true, hostnameAllowlist: ["127.0.0.1"] },
          dispatcherPolicy: { mode: "direct" },
        });
        releases.push(result.release);
        const body = result.response.body;
        if (!body) {
          throw new Error("Expected the real catalog response body");
        }
        const getReader = body.getReader.bind(body);
        const readerSpy = vi.spyOn(body, "getReader").mockImplementation(() => {
          const reader = getReader();
          const read = reader.read.bind(reader);
          const readSpy = vi.spyOn(reader, "read").mockImplementation(async () => {
            const chunk = await read();
            if (!chunk.done && chunk.value.byteLength > 0) {
              firstChunkRead.resolve();
            }
            return chunk;
          });
          restoreReaders.push(() => readSpy.mockRestore());
          return reader;
        });
        restoreReaders.push(() => readerSpy.mockRestore());
        return {
          ...result,
          release: async () => {
            await result.release();
            released.resolve();
          },
        };
      };
      fetchGuard.mockImplementation(observedGuard);
      const baseUrl = `http://127.0.0.1:${reserved.claim.port}/${mode}`;
      const acquire = (signal: AbortSignal) =>
        mode === "capacity"
          ? buildOpenAICompatibleProviderCatalog({
              providerId: "demo",
              buildProvider: () => ({ ...seed, baseUrl }),
              discoveryMode: "strict",
              ctx: {
                config: {},
                env: {},
                signal,
                resolveProviderApiKey: () => ({ apiKey: "fixture-key" }),
                resolveProviderAuth: () => {
                  throw new Error("Do not reselect auth");
                },
              },
            })
          : getCachedLiveProviderModelRows({
              providerId: "demo",
              endpoint: `${baseUrl}/models`,
              requireHttps: false,
              signal,
              fetchGuard: observedGuard,
            });
      try {
        pending.push(acquire(controllers[0]!.signal));
        if (mode === "shared") {
          pending.push(acquire(controllers[1]!.signal));
        }
        const settled = Promise.allSettled(pending);
        await Promise.race([
          firstChunkRead.promise,
          pending[0]!.then((value) => {
            if (mode === "capacity") {
              expect(value).toMatchObject({ outcomes: [{ provider: "demo", status: "ready" }] });
            }
            throw new Error("Catalog completed before the held body was read");
          }),
        ]);
        const reply = await responseReady.promise;
        if (mode === "capacity") {
          reply.end('{"id":"known"}]}');
          const expected = {
            provider: { models: seed.models },
            outcomes: [{ provider: "demo", status: "ready" }],
          };
          await expect(pending[0]).resolves.toMatchObject(expected);
          await expect(acquire(controllers[0]!.signal)).resolves.toMatchObject(expected);
        } else {
          const reason = new Error("catalog consumer closed");
          controllers[0]!.abort(reason);
          await expect(pending[0]).rejects.toBe(reason);
          reply.end('{"id":"known"}]}');
          if (mode === "shared") {
            await expect(pending[1]).resolves.toEqual([{ id: "known" }]);
          } else {
            await released.promise;
            await expect(acquire(controllers[1]!.signal)).resolves.toEqual([{ id: "known" }]);
          }
        }
        await released.promise;
        await settled;
        expect(requests).toBe(1);
      } finally {
        try {
          controllers.forEach((controller) => controller.abort());
          heldCompletion.resolve("settled");
          response?.destroy();
          reserved.listener.closeAllConnections();
          await Promise.allSettled([...pending, ...held]);
          await Promise.all(releases.map((release) => release()));
        } finally {
          restoreReaders.forEach((restore) => restore());
          try {
            await reserved.releaseListener();
          } finally {
            await reserved.claim.release();
          }
        }
      }
    }
  });

  it("family adapter reports cancellation while admitted metadata finishes", async () => {
    const controller = new AbortController();
    const started = createDeferredCore();
    const responseReady = createDeferredCore();
    const released = createDeferredCore();
    fetchGuard.mockImplementation(async ({ url }) => {
      started.resolve();
      await responseReady.promise;
      return {
        response: Response.json({ data: [{ id: "known" }] }),
        finalUrl: url,
        release: async () => released.resolve(),
      };
    });
    const ctx = {
      config: {},
      env: {},
      signal: controller.signal,
      resolveProviderApiKey: () => ({ apiKey: "fixture-key" }),
      resolveProviderAuth: () => {
        throw new Error("Do not reselect auth");
      },
    };
    const pending = buildOpenAICompatibleProviderFamilyCatalog({
      discoveryMode: "strict",
      credentialProviderId: "family",
      entries: [
        {
          id: "demo",
          label: "Demo",
          baseUrl: seed.baseUrl,
          models: seed.models,
          buildProvider: () => seed,
        },
      ],
      staticCatalog: async () => ({ providers: {} }),
      augmentModelCatalog: () => [],
    }).catalog.run(ctx);
    try {
      await started.promise;
      controller.abort(new Error("Catalog owner closed"));
      await expect(pending).resolves.toMatchObject({
        outcomes: [{ provider: "demo", status: "unavailable" }],
      });
      expect(fetchGuard).toHaveBeenCalledOnce();
    } finally {
      responseReady.resolve();
      await released.promise;
      await pending;
    }
  });

  it("preserves failure, caches authoritative empty until expiry and supports bypass", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(0);
    const release = vi.fn(async () => {});
    const failure = new Error("catalog transport unavailable");
    fetchGuard
      .mockRejectedValueOnce(failure)
      .mockResolvedValueOnce({
        response: Response.json({ data: [] }),
        finalUrl: `${seed.baseUrl}/models`,
        release,
      })
      .mockImplementation(async () => ({
        response: Response.json({ data: [{ id: "known" }] }),
        finalUrl: `${seed.baseUrl}/models`,
        release,
      }));
    const params = {
      discoveryMode: "strict" as const,
      providerId: "demo",
      providerConfig: seed,
      apiKey: "synthetic-key",
      fetchGuard,
    };
    const acquire = (ttlMs = 1_000) =>
      buildLiveModelProviderConfig({
        ...params,
        ttlMs,
        endpoint: `${seed.baseUrl}/models`,
        models: seed.models,
      });
    await expect(acquire()).rejects.toBe(failure);
    expect(fetchGuard).toHaveBeenCalledTimes(1);
    await expect(acquire()).resolves.toMatchObject({ models: [] });
    await expect(acquire()).resolves.toMatchObject({ models: [] });
    expect(fetchGuard).toHaveBeenCalledTimes(2);
    vi.setSystemTime(999);
    await expect(acquire()).resolves.toMatchObject({ models: [] });
    expect(fetchGuard).toHaveBeenCalledTimes(2);
    await expect(acquire(0)).resolves.toMatchObject({ models: seed.models });
    await expect(acquire()).resolves.toMatchObject({ models: [] });
    expect(fetchGuard).toHaveBeenCalledTimes(3);
    vi.setSystemTime(1_000);
    await expect(acquire()).resolves.toMatchObject({ models: seed.models });
    await expect(acquire()).resolves.toMatchObject({ models: seed.models });
    expect(fetchGuard).toHaveBeenCalledTimes(4);
    expect(release).toHaveBeenCalledTimes(3);
  });

  describe("projection cache isolation", () => {
    it("separates concurrent strict and advisory calls", async () => {
      const held = createDeferredCore();
      const release = vi.fn(async () => {});
      fetchGuard.mockImplementation(async ({ url }) => {
        await held.promise;
        return { response: Response.json({ data: [] }), finalUrl: url, release };
      });
      const acquire = (mode: "strict" | "advisory") =>
        buildLiveModelProviderConfig({
          ...catalogParams,
          discoveryMode: mode === "strict" ? "strict" : undefined,
          projectRows,
        });
      const first = acquire("strict");
      const second = acquire("advisory");
      const startedRequests = fetchGuard.mock.calls.length;
      held.resolve();
      await expect(first).resolves.toMatchObject({
        models: [],
      });
      await expect(second).resolves.toMatchObject({
        models: seed.models,
      });
      expect(startedRequests).toBe(2);
      await expect(acquire("strict")).resolves.toMatchObject({ models: [] });
      expect(fetchGuard).toHaveBeenCalledTimes(2);
      await expect(acquire("advisory")).resolves.toMatchObject({ models: seed.models });
      await expect(acquire("strict")).resolves.toMatchObject({ models: [] });
      expect(fetchGuard).toHaveBeenCalledTimes(3);
      expect(release).toHaveBeenCalledTimes(3);
    });

    it("preserves auth isolation with custom key parts", async () => {
      const release = vi.fn(async () => {});
      fetchGuard
        .mockResolvedValueOnce({
          response: Response.json({ data: [] }),
          finalUrl: catalogParams.endpoint,
          release,
        })
        .mockImplementation(async ({ url }) => ({
          response: Response.json({ data: [{ id: "known" }] }),
          finalUrl: url,
          release,
        }));
      const params = {
        ...catalogParams,
        discoveryMode: "strict" as const,
        discoveryApiKey: "synthetic-resolved-first",
        cacheKeyParts: ["shared-catalog"],
        projectRows,
      };
      const changed = { ...params, discoveryApiKey: "synthetic-resolved-second" };
      await expect(buildLiveModelProviderConfig(params)).resolves.toMatchObject({ models: [] });
      await expect(buildLiveModelProviderConfig(changed)).resolves.toMatchObject({
        models: seed.models,
      });
      await expect(buildLiveModelProviderConfig(changed)).resolves.toMatchObject({
        models: seed.models,
      });
      await expect(buildLiveModelProviderConfig(params)).resolves.toMatchObject({ models: [] });
      expect(fetchGuard).toHaveBeenCalledTimes(2);
      expect(release).toHaveBeenCalledTimes(2);
    });
  });

  it.each([401, 503])(
    "HTTP %s preserves a healthy family sibling and captured auth",
    async (status) => {
      const release = vi.fn(async () => {});
      fetchGuard.mockImplementation(async ({ url, init }) => {
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer resolved-family-key");
        return {
          response: url.includes("unavailable")
            ? Response.json({}, { status })
            : Response.json({ data: [{ id: "known" }] }),
          finalUrl: url,
          release,
        };
      });
      const family = buildOpenAICompatibleProviderFamilyCatalog({
        discoveryMode: "strict",
        credentialProviderId: "family",
        entries: ["unavailable", "healthy"].map((id) => ({
          id,
          label: id,
          baseUrl: `https://${id}.example/v1`,
          models: seed.models,
          buildProvider: () => ({ ...seed, baseUrl: `https://${id}.example/v1` }),
        })),
        staticCatalog: async () => ({ providers: {} }),
        augmentModelCatalog: () => [],
      });
      const resolveProviderApiKey = vi.fn(() => ({
        apiKey: "family:profile",
        discoveryApiKey: "resolved-family-key",
        profileId: "family:profile",
      }));
      const resolveProviderAuth = vi.fn(() => {
        throw new Error("Do not reselect auth");
      });
      await expect(
        family.catalog.run({ config: {}, env: {}, resolveProviderApiKey, resolveProviderAuth }),
      ).resolves.toMatchObject({
        providers: { healthy: { models: seed.models } },
        outcomes: [
          {
            provider: "unavailable",
            profileId: "family:profile",
            status: status === 401 ? "auth-rejected" : "unavailable",
            ...(status === 401 ? { rejectionScope: "catalog" } : {}),
          },
          { provider: "healthy", profileId: "family:profile", status: "ready" },
        ],
      });
      expect(resolveProviderApiKey).toHaveBeenCalledOnce();
      expect(resolveProviderAuth).not.toHaveBeenCalled();
      expect(release).toHaveBeenCalledTimes(2);
    },
  );
});
