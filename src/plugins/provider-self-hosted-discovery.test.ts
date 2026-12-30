import { beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred, withTestTimeout } from "../../test/helpers/promise.js";
import { configForProviders } from "../agents/model-auth.fixtures.test-support.js";
import { prepareModelCatalogPublication } from "../agents/prepared-model-runtime.catalog-publication.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { defineSelfHostedOpenAICompatibleProvider } from "../plugin-sdk/provider-model-shared.js";
import { registerSingleProviderPlugin } from "../test-utils/plugin-registration.js";
import { runProviderCatalog } from "./provider-discovery.js";
import { discoverOpenAICompatibleLocalModels } from "./provider-self-hosted-discovery.js";

const listenerMatch = vi.hoisted(() => vi.fn());
vi.mock("../infra/ports-inspect.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/ports-inspect.js")>()),
  localListenerHasArgument: listenerMatch,
}));

const fetchWithSsrFGuardMock = vi.hoisted(() => vi.fn());

vi.mock("../infra/net/fetch-guard.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/net/fetch-guard.js")>()),
  fetchWithSsrFGuard: fetchWithSsrFGuardMock,
}));

beforeEach(() => {
  vi.clearAllMocks();
});

function guarded(response: Response) {
  return {
    response,
    finalUrl: "http://127.0.0.1:8080",
    release: vi.fn(async () => undefined),
  };
}

const rawDiscovery = {
  baseUrl: "http://127.0.0.1:8080/v1",
  label: "llama-server",
  rawResult: true,
} as const;
const routerDiscovery = {
  ...rawDiscovery,
  healthPath: "/health",
  modelsPathOrder: "server-first",
  routerModelProps: true,
} as const;

function mockRouterModels(
  count: number,
  props: (url: string) => Promise<Record<string, unknown>> = async () => ({ n_ctx: 8192 }),
) {
  const models = Array.from({ length: count }, (_, index) => ({
    id: `model-${index}`,
    status: { value: "loaded" },
  }));
  fetchWithSsrFGuardMock.mockImplementation(async ({ url }: { url: string }) => {
    if (url.endsWith("/health")) {
      return guarded(new Response(null, { status: 200 }));
    }
    return guarded(Response.json(url.endsWith("/models") ? { data: models } : await props(url)));
  });
  return models;
}

async function discoverModelContexts(
  data: Record<string, unknown>[],
  contextWindow?: number,
): Promise<Record<string, number | undefined>> {
  fetchWithSsrFGuardMock.mockResolvedValueOnce(
    guarded(new Response(JSON.stringify({ data }), { status: 200 })),
  );
  const models = await discoverOpenAICompatibleLocalModels({
    baseUrl: "http://127.0.0.1:8080/v1",
    label: "self-hosted",
    contextWindow,
    discoverRuntimeContext: false,
    env: {},
  });
  return Object.fromEntries(models.map((model) => [model.id, model.contextWindow]));
}

describe("discoverOpenAICompatibleLocalModels raw discovery", () => {
  it("requires a matching local app listener before probing a branded endpoint", async () => {
    const argument = { flag: "--models-preset", value: "/fixture/app/models.ini" };
    mockRouterModels(1);
    listenerMatch.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const options = { ...routerDiscovery, localListenerArgument: argument };
    expect((await discoverOpenAICompatibleLocalModels(options)).kind).toBe("unreachable");
    expect(fetchWithSsrFGuardMock).not.toHaveBeenCalled();
    await expect(discoverOpenAICompatibleLocalModels(options)).resolves.toMatchObject({
      kind: "success",
      matchedLocalListener: true,
      rows: [{ model: { id: "model-0" } }],
    });
    expect(listenerMatch).toHaveBeenCalledWith(new URL(rawDiscovery.baseUrl), argument, undefined);
  });

  it("resolves only the configured provider's request secrets and preserves its transport policy", async () => {
    const config = configForProviders({
      litellm: {
        baseUrl: "https://192.168.1.2/v1",
        headers: {
          "X-Tenant": { source: "env", provider: "default", id: "PROXY_TENANT" },
        },
        request: {
          allowPrivateNetwork: false,
          headers: { "X-Request": "discovery" },
          proxy: {
            mode: "explicit-proxy",
            url: "https://proxy.example:8443",
            tls: { ca: { source: "env", provider: "default", id: "PROXY_CA" } },
          },
        },
        models: [],
      },
      unrelated: {
        baseUrl: "https://other.example/v1",
        headers: {
          "X-Unavailable": { source: "env", provider: "default", id: "MISSING_OTHER_KEY" },
        },
        models: [],
      },
    }) satisfies OpenClawConfig;
    const source = structuredClone(config);
    fetchWithSsrFGuardMock.mockResolvedValueOnce(
      guarded(Response.json({ data: [{ id: "local-qwen" }] })),
    );

    const result = await discoverOpenAICompatibleLocalModels({
      baseUrl: "https://192.168.1.2/v1",
      apiKey: "fixture-key",
      configuredProvider: { config, id: "litellm" },
      env: { PROXY_TENANT: "fixture-tenant", PROXY_CA: "fixture-proxy-ca" },
      label: "LiteLLM",
      rawResult: true,
      discoverRuntimeContext: false,
    });

    expect(result).toMatchObject({ kind: "success", rows: [{ model: { id: "local-qwen" } }] });
    expect(fetchWithSsrFGuardMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        url: "https://192.168.1.2/v1/models",
        init: {
          headers: {
            Authorization: "Bearer fixture-key",
            "X-Tenant": "fixture-tenant",
            "X-Request": "discovery",
          },
        },
        policy: undefined,
        dispatcherPolicy: {
          mode: "explicit-proxy",
          proxyUrl: "https://proxy.example:8443",
          proxyTls: { ca: "fixture-proxy-ca" },
        },
      }),
    );
    expect(config).toEqual(source);
  });

  it("retains discovered total parameter counts and display names", async () => {
    fetchWithSsrFGuardMock.mockResolvedValueOnce(
      guarded(
        Response.json({
          data: [
            { id: "compact-chat", active: true, enabled: false, parameterCount: 70_000_000_000 },
            { id: "compact-chat", name: "Compact Chat", parameterCount: 4_000_000_000 },
            {
              id: "compact-chat",
              archived: false,
              deprecated: true,
              parameterCount: 1_000_000_000,
            },
            { id: "alias", name: "Qwen3 4B" },
            { id: "invalid", parameterCount: 0 },
          ],
        }),
      ),
    );
    const models = await discoverOpenAICompatibleLocalModels({
      baseUrl: "http://127.0.0.1:8080/v1",
      label: "self-hosted",
      discoverRuntimeContext: false,
      env: {},
    });
    expect(models.map(({ id, name, parameterCount }) => ({ id, name, parameterCount }))).toEqual([
      { id: "compact-chat", name: "Compact Chat", parameterCount: 4_000_000_000 },
      { id: "alias", name: "Qwen3 4B", parameterCount: undefined },
      { id: "invalid", name: "invalid", parameterCount: undefined },
    ]);
  });

  it.each([false, true])(
    "keeps the selected chat row separate from the raw listing (reversed: %s)",
    async (reverse) => {
      const id = "shared";
      const chat = { id, model_type: "llm", max_model_len: 8_192, parameterCount: 4_000_000_000 };
      const rows = [
        { ...chat, archived: true, max_model_len: 1_024 },
        { ...chat, enabled: false, max_model_len: 2_048 },
        { ...chat, model_type: "embedding", max_model_len: 32_768 },
        { id, max_model_len: 4_096 },
        chat,
        { ...chat, max_model_len: 16_384, parameterCount: 70_000_000_000 },
        { id: "ranker", model_type: "reranking" },
        { id: "ranker" },
      ];
      const data = reverse ? rows.toReversed() : rows;
      fetchWithSsrFGuardMock
        .mockResolvedValueOnce(guarded(Response.json({ data })))
        .mockResolvedValueOnce(guarded(Response.json({ n_ctx: 4096 })));
      const result = await discoverOpenAICompatibleLocalModels(rawDiscovery);
      expect(result.kind).toBe("success");
      if (result.kind !== "success") {
        return;
      }
      expect(result.rows.map((row) => row.model)).toEqual(data);
      expect(fetchWithSsrFGuardMock).toHaveBeenCalledTimes(2);
      expect(result.catalogRows).toHaveLength(2);
      const selected = result.catalogRows.find((row) => row.id === id);
      expect(selected).toMatchObject({
        chat: true,
        servingTokens: 8_192,
        props: { n_ctx: 4096 },
        model: { model_type: "llm" },
      });
      expect(selected?.model).not.toHaveProperty("parameterCount");
      expect(result.catalogRows.find((row) => row.id === "ranker")?.chat).toBe(false);
      expect(result.rows.filter((row) => row.props).map((row) => row.model)).toEqual([chat]);
    },
  );

  it("preserves health and falls back from root /models to /v1/models", async () => {
    fetchWithSsrFGuardMock
      .mockResolvedValueOnce(guarded(new Response(null, { status: 503 })))
      .mockResolvedValueOnce(guarded(new Response(null, { status: 404 })))
      .mockResolvedValueOnce(
        guarded(
          new Response(JSON.stringify({ data: [{ id: "model", object: "model" }] }), {
            status: 200,
          }),
        ),
      )
      .mockResolvedValueOnce(guarded(new Response(JSON.stringify({ n_ctx: 8192 }))));

    await expect(
      discoverOpenAICompatibleLocalModels({
        ...routerDiscovery,
        serverBaseUrl: "http://127.0.0.1:8080",
      }),
    ).resolves.toMatchObject({
      kind: "success",
      health: "loading",
      rows: [{ model: { id: "model" }, props: { n_ctx: 8192 } }],
    });
    expect(fetchWithSsrFGuardMock.mock.calls.map(([call]) => call.url)).toEqual([
      "http://127.0.0.1:8080/health",
      "http://127.0.0.1:8080/models",
      "http://127.0.0.1:8080/v1/models",
      "http://127.0.0.1:8080/props",
    ]);
  });

  it("separates transport, HTTP, and invalid model-list responses", async () => {
    fetchWithSsrFGuardMock.mockRejectedValueOnce(new Error("connection refused"));
    await expect(
      discoverOpenAICompatibleLocalModels({
        ...rawDiscovery,
        healthPath: "/health",
      }),
    ).resolves.toMatchObject({ kind: "unreachable" });

    fetchWithSsrFGuardMock.mockResolvedValueOnce(guarded(new Response(null, { status: 401 })));
    await expect(
      discoverOpenAICompatibleLocalModels({
        ...rawDiscovery,
        healthPath: "/health",
      }),
    ).resolves.toEqual({ kind: "http-error", path: "/health", status: 401 });

    fetchWithSsrFGuardMock
      .mockResolvedValueOnce(guarded(new Response(null, { status: 200 })))
      .mockResolvedValueOnce(guarded(new Response("<html></html>", { status: 200 })))
      .mockResolvedValueOnce(guarded(new Response("{", { status: 200 })));
    await expect(
      discoverOpenAICompatibleLocalModels({
        ...rawDiscovery,
        healthPath: "/health",
        modelsPathOrder: "server-first",
      }),
    ).resolves.toMatchObject({ kind: "invalid-response", path: "/v1/models" });
  });

  it.each([401, 503])("keeps root model-list HTTP %s failures terminal", async (status) => {
    fetchWithSsrFGuardMock.mockResolvedValueOnce(guarded(new Response(null, { status })));

    await expect(
      discoverOpenAICompatibleLocalModels({
        ...rawDiscovery,
        modelsPathOrder: "server-first",
      }),
    ).resolves.toEqual({ kind: "http-error", path: "/models", status });
    expect(fetchWithSsrFGuardMock).toHaveBeenCalledTimes(1);
  });

  it("probes only available router models without autoloading", async () => {
    fetchWithSsrFGuardMock
      .mockResolvedValueOnce(guarded(new Response(null, { status: 200 })))
      .mockResolvedValueOnce(
        guarded(
          new Response(
            JSON.stringify({
              data: [
                { id: "loaded/model", status: { value: "loaded" } },
                { id: "unloaded/model", status: { value: "unloaded" } },
              ],
            }),
          ),
        ),
      )
      .mockResolvedValueOnce(guarded(new Response(JSON.stringify({ n_ctx: 16_384 }))));

    const result = await discoverOpenAICompatibleLocalModels(routerDiscovery);

    expect(result).toMatchObject({
      kind: "success",
      rows: [
        { model: { id: "loaded/model" }, props: { n_ctx: 16_384 } },
        { model: { id: "unloaded/model" } },
      ],
    });
    expect(fetchWithSsrFGuardMock.mock.calls.map(([call]) => call.url)).toEqual([
      "http://127.0.0.1:8080/health",
      "http://127.0.0.1:8080/models",
      "http://127.0.0.1:8080/props?model=loaded%2Fmodel&autoload=false",
    ]);
  });

  it.each([
    { clock: "monotonic", timeoutMs: 10, advanceMs: 20, expectedProbes: 8 },
    { clock: "wall", timeoutMs: 1_000, advanceMs: 60_000, expectedProbes: 17 },
  ] as const)(
    "schedules $expectedProbes router probes after a $clock clock step",
    async ({ clock, timeoutMs, advanceMs, expectedProbes }) => {
      const started = createDeferred();
      const release = createDeferred();
      const readClock = clock === "monotonic" ? () => 0 : Date.now;
      let offset = 0;
      const now = vi
        .spyOn(clock === "monotonic" ? performance : Date, "now")
        .mockImplementation(() => readClock() + offset);
      let active = 0;
      mockRouterModels(17, async () => {
        if (++active === 8) {
          started.resolve();
        }
        await release.promise;
        return { n_ctx: 8192 };
      });
      const resultPromise = discoverOpenAICompatibleLocalModels({ ...routerDiscovery, timeoutMs });

      try {
        await withTestTimeout(
          started.promise,
          1_000,
          "initial eight property probes did not start",
        );
        offset = advanceMs;
        release.resolve();
        const result = await withTestTimeout(resultPromise, 1_000, "discovery did not finish");

        expect(result.kind === "success" ? result.rows : []).toHaveLength(17);
        expect(
          fetchWithSsrFGuardMock.mock.calls.filter(([call]) => call.url.includes("/props?")).length,
        ).toBe(expectedProbes);
      } finally {
        release.resolve();
        now.mockRestore();
        await withTestTimeout(
          resultPromise,
          1_000,
          "property probes did not settle during cleanup",
        );
      }
    },
  );

  it("bounds concurrent property probes and keeps results associated by model", async () => {
    const started = Array.from({ length: 10 }, () => createDeferred());
    const releases = started.map(() => createDeferred());
    let active = 0;
    let maxActive = 0;
    const models = mockRouterModels(10, async (url) => {
      const modelId = new URL(url).searchParams.get("model");
      const index = Number(modelId?.replace("model-", ""));
      active += 1;
      maxActive = Math.max(maxActive, active);
      started[index]!.resolve();
      await releases[index]!.promise;
      active -= 1;
      return { n_ctx: 8_000 + index };
    });

    const resultPromise = discoverOpenAICompatibleLocalModels(routerDiscovery);

    try {
      await withTestTimeout(
        started[7]!.promise,
        1_000,
        "initial eight property probes did not start",
      );
      releases[7]!.resolve();
      await withTestTimeout(
        started[8]!.promise,
        1_000,
        "model-8 probe did not start after model-7",
      );
      releases[6]!.resolve();
      await withTestTimeout(
        started[9]!.promise,
        1_000,
        "model-9 probe did not start after model-6",
      );
      for (const release of releases.toReversed()) {
        release.resolve();
      }
      const result = await withTestTimeout(resultPromise, 1_000, "discovery did not finish");

      expect(maxActive).toBe(8);
      expect(result.kind === "success" ? result.rows.map((row) => row.props?.n_ctx) : []).toEqual(
        models.map((_, index) => 8_000 + index),
      );
    } finally {
      for (const release of releases) {
        release.resolve();
      }
      await withTestTimeout(resultPromise, 1_000, "property probes did not settle during cleanup");
    }
  });

  it("caps property probes at 200 models", async () => {
    mockRouterModels(201);

    const result = await discoverOpenAICompatibleLocalModels(routerDiscovery);

    expect(result.kind === "success" ? result.rows : []).toHaveLength(201);
    expect(
      fetchWithSsrFGuardMock.mock.calls.filter(([call]) => call.url.includes("/props?")).length,
    ).toBe(200);
  });

  it("keeps explicit Authorization ahead of ambient API-key discovery", async () => {
    fetchWithSsrFGuardMock
      .mockResolvedValueOnce(guarded(new Response(null, { status: 200 })))
      .mockResolvedValueOnce(guarded(new Response(JSON.stringify({ data: [] }))));

    await discoverOpenAICompatibleLocalModels({
      ...rawDiscovery,
      apiKey: "ambient-key",
      headers: { Authorization: "Bearer explicit-key" },
      healthPath: "/health",
      modelsPathOrder: "server-first",
    });

    for (const [call] of fetchWithSsrFGuardMock.mock.calls) {
      expect(call.init.headers).toMatchObject({
        Accept: "application/json",
        Authorization: "Bearer explicit-key",
      });
    }
  });
});

describe("discoverOpenAICompatibleLocalModels context metadata", () => {
  it("uses explicit, metadata, own, parent, then default context precedence", async () => {
    await expect(
      discoverModelContexts([
        { id: "context-length", context_length: 4_096 },
        { id: "context-window", context_window: 8_192 },
        { id: "context-size", context_size: 12_288 },
        { id: "invalid-first", context_length: "invalid", context_window: 8_192 },
        { id: "floored-zero-first", context_length: 0.5, context_window: 8_192 },
        { id: " Base/Model ", max_model_len: 32_768 },
        {
          id: "metadata",
          meta: { n_ctx_train: 24_576 },
          max_model_len: 16_384,
          parent: "Base/Model",
        },
        { id: "own", max_model_len: 16_384, parent: "Base/Model" },
        { id: "child", parent: " Base/Model " },
        { id: "default" },
      ]),
    ).resolves.toEqual({
      "context-length": 4_096,
      "context-window": 8_192,
      "context-size": 12_288,
      "invalid-first": 8_192,
      "floored-zero-first": 0,
      "Base/Model": 32_768,
      metadata: 24_576,
      own: 16_384,
      child: 32_768,
      default: 128_000,
    });

    await expect(
      discoverModelContexts(
        [
          { id: "base", max_model_len: 32_768 },
          {
            id: "configured",
            meta: { n_ctx_train: 24_576 },
            max_model_len: 16_384,
            parent: "base",
          },
        ],
        2_048,
      ),
    ).resolves.toEqual({ base: 2_048, configured: 2_048 });
  });

  it("sizes the output default to the serving window", async () => {
    fetchWithSsrFGuardMock.mockResolvedValueOnce(
      guarded(
        Response.json({
          data: [
            { id: "large" },
            { id: "served-32k", max_model_len: 32_768, meta: { n_ctx_train: 262_144 } },
            { id: "served-8k", max_model_len: 8_192 },
          ],
        }),
      ),
    );
    const models = await discoverOpenAICompatibleLocalModels({
      baseUrl: "http://127.0.0.1:8080/v1",
      label: "self-hosted",
      discoverRuntimeContext: false,
      env: {},
    });
    expect(
      models.map(({ id, contextWindow, maxTokens }) => [id, contextWindow, maxTokens]),
    ).toEqual([
      ["large", 128_000, 32_768],
      ["served-32k", 262_144, 16_384],
      ["served-8k", 8_192, 8_192],
    ]);
  });

  it("inherits only one exact direct parent top-level context", async () => {
    await expect(
      discoverModelContexts([
        { id: "Parent", max_model_len: 8_192 },
        { id: "case-mismatch", parent: "parent" },
        { id: "self", parent: "self" },
        { id: "cycle-a", parent: "cycle-b" },
        { id: "cycle-b", parent: "cycle-a" },
        { id: "grandparent", max_model_len: 4_096 },
        { id: "middle", parent: "grandparent" },
        { id: "child", parent: "middle" },
        { id: "root-only", root: "Parent" },
        { id: "metadata-parent", meta: { n_ctx_train: 6_144 } },
        { id: "metadata-child", parent: "metadata-parent" },
        { id: "invalid-parent", max_model_len: 0 },
        { id: "invalid-child", parent: "invalid-parent" },
      ]),
    ).resolves.toEqual({
      Parent: 8_192,
      "case-mismatch": 128_000,
      self: 128_000,
      "cycle-a": 128_000,
      "cycle-b": 128_000,
      grandparent: 4_096,
      middle: 4_096,
      child: 128_000,
      "root-only": 128_000,
      "metadata-parent": 6_144,
      "metadata-child": 128_000,
      "invalid-parent": 128_000,
      "invalid-child": 128_000,
    });
  });
});

describe("self-hosted model listing outcomes", () => {
  const providers = [
    { id: "vllm", label: "vLLM", defaultBaseUrl: "http://127.0.0.1:8000/v1" },
    { id: "sglang", label: "SGLang", defaultBaseUrl: "http://127.0.0.1:30000/v1" },
  ] as const;
  const apiKey = "fixture-local-key";

  it("reports a failed probe apart from a successful empty listing", async () => {
    const listings: string[] = [];
    const report = (result: { kind: string }) => listings.push(result.kind);
    for (const response of [
      Response.json({ data: [{ id: "model-a" }, { id: "model-b" }] }),
      Response.json({ data: [] }),
      new Response(null, { status: 503 }),
    ]) {
      fetchWithSsrFGuardMock.mockResolvedValueOnce(guarded(response));
      await discoverOpenAICompatibleLocalModels({
        baseUrl: "http://127.0.0.1:8080/v1",
        label: "vLLM",
        discoverRuntimeContext: false,
        env: {},
        onDiscoveryResult: report,
      });
    }

    expect(listings).toEqual(["success", "success", "http-error"]);
  });

  it.each(providers)(
    "$id keeps the last good rows when a refresh listing fails",
    async ({ id, label, defaultBaseUrl }) => {
      const provider = await registerSingleProviderPlugin(
        defineSelfHostedOpenAICompatibleProvider({
          id,
          label,
          hint: "fixture",
          groupHint: "fixture",
          defaultBaseUrl,
          apiKeyEnvVar: "FIXTURE_SELF_HOSTED_API_KEY",
          modelPlaceholder: "model",
        }),
      );
      const auth = {
        authStore: { version: 1 as const, profiles: {} },
        authModes: { [id]: "api_key" as const },
        providerAuthLabels: new Map(),
        credentials: { [id]: { type: "api_key" as const, key: apiKey } },
      };
      const runCatalog = () =>
        runProviderCatalog({
          provider,
          config: {},
          env: {},
          resolveProviderApiKey: () => ({ apiKey }),
          resolveProviderAuth: () => ({
            apiKey,
            discoveryApiKey: undefined,
            mode: "api_key" as const,
            source: "env" as const,
          }),
        });
      const publish = (
        result: Awaited<ReturnType<typeof runCatalog>>,
        inventory: Parameters<typeof prepareModelCatalogPublication>[2],
      ) => {
        const models = result && "provider" in result ? result.provider.models : [];
        const entries = models.map(({ id: modelId, name }) => ({
          provider: id,
          id: modelId,
          name,
        }));
        return prepareModelCatalogPublication(
          {
            entries,
            routeVariants: entries,
            ...(result?.outcomes ? { providerOutcomes: result.outcomes } : {}),
          },
          new Map(),
          inventory,
          auth,
          (value) => value,
        );
      };

      fetchWithSsrFGuardMock.mockResolvedValueOnce(
        guarded(Response.json({ data: [{ id: "model-a" }, { id: "model-b" }] })),
      );
      const listed = await runCatalog();
      expect(listed?.outcomes).toEqual([{ provider: id, status: "ready" }]);
      const accepted = publish(listed, undefined);
      expect(accepted.catalog.entries.map((entry) => entry.id)).toEqual(["model-a", "model-b"]);

      for (const failure of [
        new Response(null, { status: 503 }),
        Response.json({ data: [null, {}, { id: " " }] }),
        Response.json({ data: [{ model_name: "not-a-canonical-id" }] }),
      ]) {
        fetchWithSsrFGuardMock.mockResolvedValueOnce(guarded(failure));
        const published = publish(await runCatalog(), { ...accepted, providers: new Map() });

        expect(published.catalog.entries).toEqual(accepted.catalog.entries);
        expect(published.catalog.providerOutcomes).toEqual([
          { provider: id, status: "unavailable" },
        ]);
      }
    },
  );

  it.each(providers)(
    "$id lets an answered empty listing replace the previous rows",
    async ({ id, label, defaultBaseUrl }) => {
      const provider = await registerSingleProviderPlugin(
        defineSelfHostedOpenAICompatibleProvider({
          id,
          label,
          hint: "fixture",
          groupHint: "fixture",
          defaultBaseUrl,
          apiKeyEnvVar: "FIXTURE_SELF_HOSTED_API_KEY",
          modelPlaceholder: "model",
        }),
      );
      const auth = {
        authStore: { version: 1 as const, profiles: {} },
        authModes: { [id]: "api_key" as const },
        providerAuthLabels: new Map(),
        credentials: { [id]: { type: "api_key" as const, key: apiKey } },
      };
      const accepted = prepareModelCatalogPublication(
        {
          entries: ["model-a", "model-b"].map((modelId) => ({
            provider: id,
            id: modelId,
            name: modelId,
          })),
          routeVariants: [],
          providerOutcomes: [{ provider: id, status: "ready" }],
        },
        new Map(),
        undefined,
        auth,
        (value) => value,
      );

      fetchWithSsrFGuardMock.mockResolvedValueOnce(guarded(Response.json({ data: [] })));
      const empty = await runProviderCatalog({
        provider,
        config: {},
        env: {},
        resolveProviderApiKey: () => ({ apiKey }),
        resolveProviderAuth: () => ({
          apiKey,
          discoveryApiKey: undefined,
          mode: "api_key" as const,
          source: "env" as const,
        }),
      });
      expect(empty?.outcomes).toEqual([{ provider: id, status: "ready" }]);
      const published = prepareModelCatalogPublication(
        {
          entries: [],
          routeVariants: [],
          ...(empty?.outcomes ? { providerOutcomes: empty.outcomes } : {}),
        },
        new Map(),
        { ...accepted, providers: new Map() },
        auth,
        (value) => value,
      ).catalog;

      expect(published.entries).toEqual([]);
      expect(published.providerOutcomes).toEqual([{ provider: id, status: "ready" }]);
    },
  );

  it("preserves advertised audio and explicit audio denials on arbitrary self-hosted deployments", async () => {
    const provider = await registerSingleProviderPlugin(
      defineSelfHostedOpenAICompatibleProvider({
        id: "vllm",
        label: "vLLM",
        hint: "fixture",
        groupHint: "fixture",
        defaultBaseUrl: "http://127.0.0.1:8000/v1",
        apiKeyEnvVar: "VLLM_API_KEY",
        modelPlaceholder: "model",
      }),
    );
    fetchWithSsrFGuardMock.mockResolvedValueOnce(
      guarded(
        Response.json({
          data: [
            { id: "local-voice", input_modalities: ["text", "audio"] },
            {
              id: "local-denied",
              input_modalities: ["text", "audio"],
              capabilities: { audio_input: { supported: false } },
            },
          ],
        }),
      ),
    );
    const result = await runProviderCatalog({
      provider,
      config: {},
      env: {},
      resolveProviderApiKey: () => ({ apiKey: "vllm-local" }),
      resolveProviderAuth: () => ({
        apiKey: "vllm-local",
        discoveryApiKey: undefined,
        mode: "api_key" as const,
        source: "env" as const,
      }),
    });
    const models = result && "provider" in result ? (result.provider.models ?? []) : [];
    const byId = new Map(models.map((model) => [model.id, model]));
    expect(byId.get("local-voice")?.input).toEqual(["text", "audio"]);
    expect(byId.get("local-voice")?.inference).toBeUndefined();
    expect(byId.get("local-denied")?.input).toEqual(["text"]);
    expect(byId.get("local-denied")?.inference).toEqual({ chat: true, audioInput: false });
  });
});
