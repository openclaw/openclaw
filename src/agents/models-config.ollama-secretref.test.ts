import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeAll, expect, it as baseIt, vi } from "vitest";
import type { ModelProviderConfig } from "../config/types.models.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createTestPluginApi } from "../plugin-sdk/plugin-test-api.js";
import { clearLiveCatalogCacheForTests } from "../plugin-sdk/provider-catalog-shared.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { captureProviderCatalogExpiries } from "../plugins/provider-catalog-expiry.js";
import type { OpenClawPluginDefinition, ProviderPlugin } from "../plugins/types.js";
import { NON_ENV_SECRETREF_MARKER } from "../secrets/provider-credential-values.js";
import { loadBundledPluginFacade } from "../test-utils/bundled-plugin-public-surface.js";
import { withEnvAsync } from "../test-utils/env.js";
import { withFetchPreconnect } from "../test-utils/fetch-mock.js";
import { prepareSharedAuthStoreOwnershipForNative } from "./auth-profiles/path-resolve.native.js";
import { setRuntimeAuthProfileStoreSnapshot } from "./auth-profiles/runtime-snapshots.js";
import { withAgentDirEnv } from "./auth-profiles/sqlite.test-support.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { modelDefinition, providerConfig } from "./model-auth.fixtures.test-support.js";
import { planModelsJsonForTest } from "./models-config.plan.test-support.js";

const discovery = vi.hoisted(() => ({ providers: new Array<ProviderPlugin>() }));
vi.mock("../plugins/provider-discovery.runtime.js", () => ({
  resolvePluginDiscoveryProvidersRuntime: () => discovery.providers,
}));

const modelDefaults = { reasoning: false, contextWindow: 8192, maxTokens: 2048 };
const modelFor = (id: string, name = id) => modelDefinition(id, { ...modelDefaults, name });
async function catalogPlan(
  cfg: OpenClawConfig,
  agentDir: string,
  options: {
    authStore?: AuthProfileStore;
    discoveryAuthConfig?: OpenClawConfig;
    previous?: string;
  } = {},
) {
  const plan = await planModelsJsonForTest({
    cfg,
    discoveryAuthConfig: options.discoveryAuthConfig ?? cfg,
    pluginCatalogs: options.previous ? [{ pluginId: "ollama", contents: options.previous }] : [],
    agentDir,
    env: {},
    pluginMetadataSnapshot: createPluginMetadataSnapshotFixture({
      plugins: [{ id: "ollama", providers: discovery.providers.map(({ id }) => id) }],
    }),
    authStore: options.authStore ?? { version: 1, profiles: {} },
  });
  const contents = expectDefined(
    plan.pluginCatalogWrites?.["plugins/ollama/catalog.json"],
    "Ollama writable plugin catalog",
  );
  const catalog = JSON.parse(contents) as {
    providers: { ollama: ModelProviderConfig };
  };
  return { plan, contents, catalog: catalog.providers.ollama };
}

const it = baseIt.extend<{ agentDir: string }>({
  agentDir: async ({ task }, use) =>
    withAgentDirEnv(`ollama-catalog-${task.id}-`, (agentDir) =>
      withEnvAsync({ OLLAMA_API_KEY: undefined }, () => use(agentDir)),
    ),
});
beforeAll(async () => {
  const { default: plugin } = await loadBundledPluginFacade<{
    default: OpenClawPluginDefinition;
  }>({ pluginId: "ollama", artifactBasename: "index.js" });
  const register = expectDefined(plugin.register, "Ollama public register");
  register(
    createTestPluginApi({
      id: "ollama",
      registrationMode: "discovery",
      registerProvider: (provider) => {
        if (provider.id === "ollama") {
          discovery.providers.push(provider);
        }
      },
    }),
  );
});
afterEach(() => {
  clearLiveCatalogCacheForTests();
  vi.unstubAllGlobals();
});

const remote = "https://ollama-profile.example/v1";
const local = "http://127.0.0.1:11434";
const resolved = "resolved-ollama-profile-fixture";
it.for([
  ["profile", remote, false, resolved],
  ["profile", remote, true, resolved],
  ["profile", local, true, resolved],
  ["config", local, false, "OLLAMA_API_KEY"],
  ["config", local, true, "ollama-local"],
  ["config", "http://127.0.0.1:11435", false, NON_ENV_SECRETREF_MARKER],
] as const)(
  "keeps %s refs out of writable plans at %s (explicit=%s, value=%s)",
  async ([owner, baseUrl, explicitModels, runtimeKey], { agentDir }) => {
    const ref = { source: "store", provider: "default", id: "OLLAMA_DISCOVERY_KEY" } as const;
    const profile = { type: "api_key", provider: "ollama", keyRef: ref } as const;
    const authStore: AuthProfileStore = { version: 1, profiles: {} };
    if (owner === "profile") {
      authStore.profiles["ollama:fixture"] = profile;
      prepareSharedAuthStoreOwnershipForNative();
      setRuntimeAuthProfileStoreSnapshot(
        {
          ...authStore,
          profiles: { "ollama:fixture": { ...profile, key: runtimeKey } },
        },
        agentDir,
      );
    }
    const model = modelFor("fixture-model", "Fixture model");
    const provider = { baseUrl, models: explicitModels ? [model] : [] };
    const cfg = providerConfig("ollama", {
      ...provider,
      ...(owner === "config" ? { apiKey: ref } : {}),
    });
    const discoveryAuthConfig: OpenClawConfig =
      owner === "config" ? providerConfig("ollama", { ...provider, apiKey: runtimeKey }) : cfg;
    const authorization: Array<string | null> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      authorization.push(new Headers(init?.headers).get("authorization"));
      const url = input instanceof Request ? input.url : input.toString();
      return Response.json(
        url.endsWith("/api/tags")
          ? { models: [{ name: model.id }] }
          : {
              capabilities: ["completion", "tools"],
              model_info: { "fixture.context_length": 8192 },
            },
      );
    });
    vi.stubGlobal("fetch", withFetchPreconnect(fetchMock));
    const { plan, catalog } = await catalogPlan(cfg, agentDir, { authStore, discoveryAuthConfig });
    if (runtimeKey !== NON_ENV_SECRETREF_MARKER) {
      expect(JSON.stringify(plan)).not.toContain(runtimeKey);
    }
    expect(JSON.stringify(plan)).not.toContain("discoveryApiKey");
    expect(catalog.models.map(({ id }) => id)).toEqual([model.id]);
    expect(catalog.api).toBe("ollama");
    const syntheticLocalAuth =
      owner === "profile" && explicitModels && baseUrl.startsWith("http://127.0.0.1");
    expect(catalog.apiKey).toBe(syntheticLocalAuth ? "ollama-local" : NON_ENV_SECRETREF_MARKER);
    expect(authorization).toEqual(
      syntheticLocalAuth ? [null, null] : [`Bearer ${runtimeKey}`, `Bearer ${runtimeKey}`],
    );
  },
);

it("lists chat models pulled after setup, keeps setup model settings, and keeps setup models when listing fails", async ({
  agentDir,
}) => {
  const setupModel = {
    ...modelFor("qwen2.5:0.5b"),
    params: { keep_alive: "15m" },
    compat: { supportsTools: false },
  };
  const cfg = providerConfig("ollama", {
    baseUrl: local,
    api: "ollama",
    apiKey: "ollama-local",
    models: [setupModel],
  });
  let installed: string[] | undefined = [setupModel.id, "qwen3:0.6b", "nomic-embed-text"];
  let tagsRequests = 0;
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : input.toString();
    if (url.endsWith("/api/tags")) {
      tagsRequests += 1;
      return installed
        ? Response.json({ models: installed.map((name) => ({ name })) })
        : new Response("unavailable", { status: 503 });
    }
    return Response.json({
      capabilities: (typeof init?.body === "string" ? init.body : "").includes("nomic-embed")
        ? ["embedding"]
        : ["completion", "tools"],
      model_info: { "general.context_length": 65_536 },
    });
  });
  vi.stubGlobal("fetch", withFetchPreconnect(fetchMock));
  const { catalog, contents } = await catalogPlan(cfg, agentDir);
  expect(catalog.models[0]).toMatchObject({ contextWindow: 8192, contextTokens: 8192 });
  expect(catalog.models.map(({ id, compat }) => ({ id, compat }))).toEqual([
    { id: setupModel.id, compat: { supportsTools: false } },
    { id: "qwen3:0.6b", compat: expect.objectContaining({ supportsTools: true }) },
  ]);
  const refreshOther = async (contextTokens?: number) => {
    const edited = providerConfig("ollama", {
      ...cfg.models.providers.ollama,
      models: [{ ...setupModel, contextWindow: undefined, contextTokens }],
    });
    const { value } = await captureProviderCatalogExpiries(
      () => catalogPlan(edited, agentDir, { previous: contents }),
      { refresh: true, providerIds: ["other"] },
    );
    return value.catalog.models[0];
  };
  expect(await refreshOther()).toMatchObject({
    id: setupModel.id,
    contextWindow: 65_536,
    contextTokens: 32_768,
    params: { keep_alive: "15m" },
  });
  expect(await refreshOther(8192)).toMatchObject({ contextWindow: 65_536, contextTokens: 8192 });

  installed = undefined;
  const failed = await catalogPlan(cfg, agentDir);
  expect(failed.catalog.models).toMatchObject([{ id: setupModel.id, compat: setupModel.compat }]);
  expect(tagsRequests).toBe(2);
});
