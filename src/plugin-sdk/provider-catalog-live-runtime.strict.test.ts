import { createServer, type ServerResponse } from "node:http";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import type { ModelProviderConfig } from "../config/types.models.js";
import { fetchWithSsrFGuard } from "../infra/net/fetch-guard.js";
import {
  captureProfileDefaultSources,
  restoreProfileDefaultBindings,
} from "../plugins/provider-manifest-defaults.js";
import { createDeferredCore } from "../shared/deferred.js";
import { reserveTestPortListener } from "../test-utils/port-claims.js";
import {
  buildLiveModelProviderConfig,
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

afterEach(() => {
  vi.useRealTimers();
  clearLiveCatalogCacheForTests();
  fetchGuard.mockReset();
});

describe("strict catalog acquisition", () => {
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

  it("routes live catalog acquisition through the configured provider proxy", async () => {
    const release = vi.fn(async () => {});
    fetchGuard.mockImplementation(async ({ url }) => ({
      response: Response.json({ data: [{ id: "known" }] }),
      finalUrl: url,
      release,
    }));
    await expect(
      buildOpenAICompatibleProviderCatalog({
        providerId: "demo",
        buildProvider: () => ({ ...seed }),
        discoveryMode: "strict",
        ctx: {
          config: {
            models: {
              providers: {
                demo: {
                  baseUrl: seed.baseUrl,
                  models: seed.models,
                  request: {
                    proxy: { mode: "explicit-proxy", url: "http://127.0.0.1:8888" },
                    allowPrivateNetwork: true,
                  },
                },
              },
            },
          },
          env: {},
          resolveProviderApiKey: () => ({ apiKey: "fixture-key" }),
          resolveProviderAuth: () => {
            throw new Error("Do not reselect auth");
          },
        },
      }),
    ).resolves.toMatchObject({ provider: { models: seed.models } });
    expect(fetchGuard).toHaveBeenCalledOnce();
    expect(fetchGuard.mock.calls[0]![0]).toMatchObject({
      dispatcherPolicy: { mode: "explicit-proxy", proxyUrl: "http://127.0.0.1:8888" },
      policy: { allowPrivateNetwork: true },
    });
    expect(release).toHaveBeenCalledOnce();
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

    it("separates strict discovery cache entries by effective transport route", async () => {
      const release = vi.fn(async () => {});
      fetchGuard.mockImplementation(async ({ url, dispatcherPolicy, policy }) => ({
        response: Response.json({
          data:
            dispatcherPolicy?.mode === "explicit-proxy"
              ? [{ id: "proxied" }]
              : policy?.allowPrivateNetwork
                ? [{ id: "private-only" }]
                : [{ id: "direct-only" }],
        }),
        finalUrl: url,
        release,
      }));
      const acquire = (transport: {
        dispatcherPolicy?: { mode: "direct" } | { mode: "explicit-proxy"; proxyUrl: string };
        allowPrivateNetwork?: boolean;
      }) =>
        buildLiveModelProviderConfig({
          ...catalogParams,
          discoveryMode: "strict" as const,
          ...transport,
        });
      const modelIds = (provider: ModelProviderConfig) => provider.models.map((model) => model.id);

      expect(modelIds(await acquire({ dispatcherPolicy: { mode: "direct" } }))).toEqual([
        "direct-only",
      ]);
      expect(
        modelIds(
          await acquire({
            dispatcherPolicy: { mode: "explicit-proxy", proxyUrl: "http://127.0.0.1:8888" },
          }),
        ),
      ).toEqual(["proxied"]);
      expect(modelIds(await acquire({ allowPrivateNetwork: true }))).toEqual(["private-only"]);
      expect(fetchGuard).toHaveBeenCalledTimes(3);

      expect(modelIds(await acquire({ dispatcherPolicy: { mode: "direct" } }))).toEqual([
        "direct-only",
      ]);
      expect(
        modelIds(
          await acquire({
            dispatcherPolicy: { mode: "explicit-proxy", proxyUrl: "http://127.0.0.1:8888" },
          }),
        ),
      ).toEqual(["proxied"]);
      expect(modelIds(await acquire({ allowPrivateNetwork: true }))).toEqual(["private-only"]);
      expect(fetchGuard).toHaveBeenCalledTimes(3);
      expect(fetchGuard.mock.calls[0]![0]).toMatchObject({
        dispatcherPolicy: { mode: "direct" },
      });
      expect(fetchGuard.mock.calls[1]![0]).toMatchObject({
        dispatcherPolicy: { mode: "explicit-proxy", proxyUrl: "http://127.0.0.1:8888" },
      });
      expect(fetchGuard.mock.calls[2]![0]).toMatchObject({
        policy: { allowPrivateNetwork: true },
      });
      expect(release).toHaveBeenCalledTimes(3);
    });

    it("separates default discovery cache entries by effective transport route", async () => {
      const release = vi.fn(async () => {});
      fetchGuard.mockImplementation(async ({ url }) => ({
        response: Response.json({ data: [] }),
        finalUrl: url,
        release,
      }));
      const direct = { dispatcherPolicy: { mode: "direct" as const } };
      const proxied = {
        dispatcherPolicy: { mode: "explicit-proxy" as const, proxyUrl: "http://127.0.0.1:8888" },
      };
      await getCachedLiveProviderModelRows({ ...catalogParams, ...direct });
      await getCachedLiveProviderModelRows({ ...catalogParams, ...proxied });
      await getCachedLiveProviderModelRows({ ...catalogParams, ...direct });
      await getCachedLiveProviderModelRows({ ...catalogParams, ...proxied });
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
