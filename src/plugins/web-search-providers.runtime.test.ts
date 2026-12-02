/** Covers runtime loading and sorting for plugin web search providers. */
import { createRequireRecord } from "openclaw/plugin-sdk/test-fixtures";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createWebSearchTestProvider } from "../test-utils/web-provider-runtime.test-helpers.js";
import {
  createPluginManifestRecordFixture,
  createPluginMetadataSnapshotFixture,
} from "./plugin-metadata.test-support.js";
import * as publicArtifacts from "./web-provider-public-artifacts.explicit.js";

type RegistryModule = typeof import("./registry.js");
type RuntimeModule = typeof import("./runtime.js");
type WebSearchProvidersRuntimeModule = typeof import("./web-search-providers.runtime.js");
type PluginAutoEnableModule = typeof import("../config/plugin-auto-enable.js");
type PluginManifestRegistry = import("./manifest-registry.js").PluginManifestRegistry;
type LoadPluginManifestRegistryForPluginRegistry =
  typeof import("./plugin-registry.js").loadPluginManifestRegistryForPluginRegistry;
type LoadPluginManifestRegistryForInstalledIndex =
  typeof import("./manifest-registry-installed.js").loadPluginManifestRegistryForInstalledIndex;

const BUNDLED_WEB_SEARCH_PROVIDERS = [
  { pluginId: "brave", id: "brave", order: 10 },
  { pluginId: "google", id: "gemini", order: 20 },
  { pluginId: "xai", id: "grok", order: 30 },
  { pluginId: "moonshot", id: "kimi", order: 40 },
  { pluginId: "perplexity", id: "perplexity", order: 50 },
  { pluginId: "firecrawl", id: "firecrawl", order: 60 },
  { pluginId: "exa", id: "exa", order: 65 },
  { pluginId: "tavily", id: "tavily", order: 70 },
  { pluginId: "parallel", id: "parallel", order: 75 },
  { pluginId: "duckduckgo", id: "duckduckgo", order: 100 },
] as const;

let createEmptyPluginRegistry: RegistryModule["createEmptyPluginRegistry"];
const { loadPluginManifestRegistryMock, loadInstalledPluginManifestRegistryMock } = vi.hoisted(
  () => ({
    loadPluginManifestRegistryMock: vi.fn<LoadPluginManifestRegistryForPluginRegistry>(),
    loadInstalledPluginManifestRegistryMock: vi.fn<LoadPluginManifestRegistryForInstalledIndex>(),
  }),
);
let setActivePluginRegistry: RuntimeModule["setActivePluginRegistry"];
let resolvePluginWebSearchProviders: WebSearchProvidersRuntimeModule["resolvePluginWebSearchProviders"];
let resolveRuntimeWebSearchProviders: WebSearchProvidersRuntimeModule["resolveRuntimeWebSearchProviders"];
let resolveRuntimeWebSearchProvidersAsync: WebSearchProvidersRuntimeModule["resolveRuntimeWebSearchProvidersAsync"];
let loadOpenClawPluginsMock: ReturnType<typeof vi.fn>;
let loaderModule: typeof import("./loader.js");
let pluginAutoEnableModule: PluginAutoEnableModule;
let applyPluginAutoEnableSpy: ReturnType<typeof vi.fn>;
let resetPluginRuntimeStateForTest: RuntimeModule["resetPluginRuntimeStateForTest"];

const DEFAULT_WEB_SEARCH_WORKSPACE = "/tmp/workspace";
const EXPECTED_BUNDLED_RUNTIME_WEB_SEARCH_PROVIDER_KEYS = [
  "brave:brave",
  "duckduckgo:duckduckgo",
  "exa:exa",
  "firecrawl:firecrawl",
  "google:gemini",
  "xai:grok",
  "moonshot:kimi",
  "parallel:parallel",
  "perplexity:perplexity",
  "tavily:tavily",
] as const;

function buildMockedWebSearchProviders(params?: {
  config?: { plugins?: Record<string, unknown> };
}) {
  const plugins = params?.config?.plugins as
    | {
        enabled?: boolean;
        allow?: string[];
        entries?: Record<string, { enabled?: boolean }>;
      }
    | undefined;
  if (plugins?.enabled === false) {
    return [];
  }
  const allow = Array.isArray(plugins?.allow) && plugins.allow.length > 0 ? plugins.allow : null;
  const entries = plugins?.entries ?? {};
  const webSearchProviders = BUNDLED_WEB_SEARCH_PROVIDERS.filter((provider) => {
    if (allow && !allow.includes(provider.pluginId)) {
      return false;
    }
    if (entries[provider.pluginId]?.enabled === false) {
      return false;
    }
    return true;
  }).map((provider) => ({
    pluginId: provider.pluginId,
    pluginName: provider.pluginId,
    source: "test" as const,
    provider: {
      id: provider.id,
      label: provider.id,
      hint: `${provider.id} provider`,
      envVars: [`${provider.id.toUpperCase()}_API_KEY`],
      placeholder: `${provider.id}-...`,
      signupUrl: `https://example.com/${provider.id}`,
      autoDetectOrder: provider.order,
      credentialPath: `plugins.entries.${provider.pluginId}.config.webSearch.apiKey`,
      getCredentialValue: () => "configured",
      setCredentialValue: () => {},
      createTool: () => ({
        description: provider.id,
        parameters: {},
        execute: async () => ({}),
      }),
    },
  }));
  return webSearchProviders;
}

function createWebSearchEnv() {
  return { OPENCLAW_HOME: "/tmp/openclaw-home" };
}

function toRuntimeProviderKeys(
  providers: ReturnType<WebSearchProvidersRuntimeModule["resolvePluginWebSearchProviders"]>,
) {
  return providers.map((provider) => `${provider.pluginId}:${provider.id}`);
}

function createManifestRegistryFixture(): PluginManifestRegistry {
  return {
    plugins: (
      [
        ["brave", "webSearch.apiKey", "key"],
        ["noise", "unrelated", "nope"],
      ] as const
    ).map(([id, hint, label]) =>
      createPluginManifestRecordFixture({
        id,
        rootDir: `/tmp/${id}`,
        source: `/tmp/${id}/index.js`,
        manifestPath: `/tmp/${id}/openclaw.plugin.json`,
        syntheticAuthRefs: [],
        nonSecretAuthMarkers: [],
        configUiHints: { [hint]: { label } },
      }),
    ),
    diagnostics: [],
  };
}

function createWebSearchManifestRecord(params: {
  id: string;
  providerId: string;
  origin?: PluginManifestRegistry["plugins"][number]["origin"];
}): PluginManifestRegistry["plugins"][number] {
  return createPluginManifestRecordFixture({
    id: params.id,
    rootDir: `/tmp/${params.id}`,
    source: `/tmp/${params.id}/index.js`,
    manifestPath: `/tmp/${params.id}/openclaw.plugin.json`,
    syntheticAuthRefs: [],
    nonSecretAuthMarkers: [],
    contracts: { webSearchProviders: [params.providerId] },
    ...(params.origin ? { origin: params.origin } : {}),
  });
}

const requireRecord = createRequireRecord("record", "expected-non-array-record");

function requireLastCallFirstArg(
  mock: { mock: { calls: readonly (readonly unknown[])[] } },
  label: string,
): Record<string, unknown> {
  const calls = mock.mock.calls;
  const call = calls[calls.length - 1];
  if (!call) {
    throw new Error(`${label} should have been called`);
  }
  return requireRecord(call[0]);
}

function requirePluginsConfig(params: Record<string, unknown>): Record<string, unknown> {
  const config = requireRecord(params.config);
  return requireRecord(config.plugins);
}

function expectScopedWebSearchCandidates(pluginIds: readonly string[]) {
  expect(loadInstalledPluginManifestRegistryMock).toHaveBeenCalled();
  expect(
    requireLastCallFirstArg(loadOpenClawPluginsMock, "loadOpenClawPlugins").onlyPluginIds,
  ).toEqual([...pluginIds]);
}

vi.mock("./manifest-registry.js", async () => {
  const actual =
    await vi.importActual<typeof import("./manifest-registry.js")>("./manifest-registry.js");
  return {
    ...actual,
    loadPluginManifestRegistryCore: (
      ...args: Parameters<LoadPluginManifestRegistryForPluginRegistry>
    ) => loadPluginManifestRegistryMock(...args),
  };
});
vi.mock("./plugin-registry-snapshot.js", async () => {
  const actual = await vi.importActual<typeof import("./plugin-registry-snapshot.js")>(
    "./plugin-registry-snapshot.js",
  );
  return {
    ...actual,
    loadPluginRegistrySnapshotWithMetadata: () => ({
      source: "derived",
      snapshot: createPluginMetadataSnapshotFixture({
        plugins: [{ id: "__test_manifest_registry_fixture__" }],
      }).index,
      diagnostics: [],
    }),
  };
});
vi.mock("./manifest-registry-installed.js", async () => {
  const actual = await vi.importActual<typeof import("./manifest-registry-installed.js")>(
    "./manifest-registry-installed.js",
  );
  return {
    ...actual,
    loadPluginManifestRegistryForInstalledIndex: (
      ...args: Parameters<LoadPluginManifestRegistryForInstalledIndex>
    ) => loadInstalledPluginManifestRegistryMock(...args),
  };
});

describe("resolvePluginWebSearchProviders", () => {
  beforeAll(async () => {
    ({ createEmptyPluginRegistry } = await import("./registry-empty.js"));
    loaderModule = await import("./loader.js");
    pluginAutoEnableModule = await import("../config/plugin-auto-enable.js");
    ({ resetPluginRuntimeStateForTest, setActivePluginRegistry } = await import("./runtime.js"));
    ({
      resolvePluginWebSearchProviders,
      resolveRuntimeWebSearchProviders,
      resolveRuntimeWebSearchProvidersAsync,
    } = await import("./web-search-providers.runtime.js"));
  });

  beforeEach(() => {
    applyPluginAutoEnableSpy?.mockRestore();
    applyPluginAutoEnableSpy = vi
      .spyOn(pluginAutoEnableModule, "applyPluginAutoEnable")
      .mockImplementation(
        (params) =>
          ({
            config: params.config ?? {},
            changes: [],
            autoEnabledReasons: {},
          }) as ReturnType<PluginAutoEnableModule["applyPluginAutoEnable"]>,
      );
    loadPluginManifestRegistryMock.mockReset();
    loadPluginManifestRegistryMock.mockReturnValue(createManifestRegistryFixture());
    loadInstalledPluginManifestRegistryMock.mockReset();
    loadInstalledPluginManifestRegistryMock.mockReturnValue(createManifestRegistryFixture());
    loadOpenClawPluginsMock = vi
      .spyOn(loaderModule, "loadOpenClawPlugins")
      .mockImplementation((params) => {
        const registry = createEmptyPluginRegistry();
        registry.webSearchProviders = buildMockedWebSearchProviders(params);
        return registry;
      });
    vi.spyOn(loaderModule, "loadOpenClawPluginsAsync").mockResolvedValue(
      createEmptyPluginRegistry(),
    );
    resetPluginRuntimeStateForTest();
    vi.useRealTimers();
  });

  afterEach(() => {
    resetPluginRuntimeStateForTest();
    vi.restoreAllMocks();
  });

  it("loads bundled providers through the plugin loader in alphabetical order", () => {
    const providers = resolvePluginWebSearchProviders({});

    expect(toRuntimeProviderKeys(providers)).toEqual(
      EXPECTED_BUNDLED_RUNTIME_WEB_SEARCH_PROVIDER_KEYS,
    );
    expect(loadOpenClawPluginsMock).toHaveBeenCalledTimes(1);
  });

  it.each(["sync", "async"] as const)(
    "keeps search tools lazy with %s resolution",
    async (mode) => {
      loadInstalledPluginManifestRegistryMock.mockReturnValue({
        plugins: [
          createWebSearchManifestRecord({ id: "brave", providerId: "brave" }),
          createWebSearchManifestRecord({ id: "google", providerId: "gemini" }),
        ],
        diagnostics: [],
      });
      vi.spyOn(
        publicArtifacts,
        "resolveBundledExplicitWebSearchProvidersFromPublicArtifacts",
      ).mockReturnValue([
        createWebSearchTestProvider({
          pluginId: "brave",
          id: "brave",
          credentialPath: "plugins.entries.brave.config.webSearch.apiKey",
          createTool: () => null,
        }),
        createWebSearchTestProvider({
          pluginId: "google",
          id: "gemini",
          credentialPath: "plugins.entries.google.config.webSearch.apiKey",
          createTool: () => null,
        }),
      ]);
      const config = {
        plugins: {
          allow: ["brave", "google"],
          entries: { brave: { enabled: true }, google: { enabled: true } },
        },
      };

      const resolveProviders =
        mode === "async" ? resolveRuntimeWebSearchProvidersAsync : resolveRuntimeWebSearchProviders;
      const providers = await resolveProviders({
        config,
        env: createWebSearchEnv(),
        workspaceDir: DEFAULT_WEB_SEARCH_WORKSPACE,
      });
      expect(toRuntimeProviderKeys(providers)).toEqual(["brave:brave", "google:gemini"]);
      expect(loadOpenClawPluginsMock).toHaveBeenCalledTimes(0);
      expect(loaderModule.loadOpenClawPluginsAsync).not.toHaveBeenCalled();

      expect(providers[0]?.createTool({ config })?.description).toBe("brave");
      expect(loadOpenClawPluginsMock).toHaveBeenCalledTimes(1);
      expect(
        requireLastCallFirstArg(loadOpenClawPluginsMock, "loadOpenClawPlugins").onlyPluginIds,
      ).toEqual(["brave"]);
    },
  );

  it.each(["sync", "async"] as const)(
    "excludes disabled bundled providers during %s resolution",
    async (mode) => {
      loadInstalledPluginManifestRegistryMock.mockReturnValue({
        plugins: [createWebSearchManifestRecord({ id: "brave", providerId: "brave" })],
        diagnostics: [],
      });
      const resolveProviders =
        mode === "async" ? resolveRuntimeWebSearchProvidersAsync : resolveRuntimeWebSearchProviders;
      const providers = await resolveProviders({
        config: { plugins: { entries: { brave: { enabled: false } } } },
        onlyPluginIds: ["brave"],
      });

      expect(providers).toEqual([]);
      expect(loadOpenClawPluginsMock).toHaveBeenCalledTimes(0);
      expect(loaderModule.loadOpenClawPluginsAsync).not.toHaveBeenCalled();
    },
  );

  it("scopes async registration to allowed search plugins and excludes untrusted plugins in a sandbox", async () => {
    const external = createWebSearchManifestRecord({
      id: "custom",
      providerId: "custom",
      origin: "config",
    });
    const manifestRecords = [
      external,
      createWebSearchManifestRecord({ id: "unlisted", providerId: "unlisted", origin: "config" }),
    ];
    const provider = createWebSearchTestProvider({
      id: "custom",
      pluginId: "custom",
      credentialPath: "plugins.entries.custom.config.webSearch.apiKey",
    });
    const registry = createEmptyPluginRegistry();
    registry.webSearchProviders = [
      { pluginId: "custom", pluginName: "Custom search", source: external.source, provider },
    ];
    const loadAsync = vi.mocked(loaderModule.loadOpenClawPluginsAsync);
    loadAsync.mockResolvedValueOnce(registry);
    const params = {
      config: { plugins: { allow: ["custom"], entries: { custom: { enabled: true } } } },
      env: createWebSearchEnv(),
      workspaceDir: DEFAULT_WEB_SEARCH_WORKSPACE,
      manifestRecords,
    };

    const discovered = await resolveRuntimeWebSearchProvidersAsync(params);
    expect(toRuntimeProviderKeys(discovered)).toEqual(["custom:custom"]);
    expect(loadAsync).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ onlyPluginIds: ["custom"] }),
    );
    await expect(
      resolveRuntimeWebSearchProvidersAsync({ ...params, sandboxed: true }),
    ).resolves.toEqual([]);
    expect(loadAsync).toHaveBeenCalledOnce();
    expect(loadOpenClawPluginsMock).not.toHaveBeenCalled();
  });

  it("loads manifest-declared web-search providers in setup mode", () => {
    const providers = resolvePluginWebSearchProviders({
      config: {
        plugins: {
          allow: ["brave"],
        },
      },
      mode: "setup",
    });

    expect(toRuntimeProviderKeys(providers)).toEqual(["brave:brave"]);
    expect(loadOpenClawPluginsMock).not.toHaveBeenCalled();
  });

  it("preserves Moonshot region setup without activating the plugin", async () => {
    loadInstalledPluginManifestRegistryMock.mockReturnValueOnce({
      plugins: [createWebSearchManifestRecord({ id: "moonshot", providerId: "kimi" })],
      diagnostics: [],
    });
    const config = { plugins: { allow: ["moonshot"] } };
    const providers = resolvePluginWebSearchProviders({ config, mode: "setup" });
    const provider = providers[0];
    if (!provider?.runSetup) {
      throw new Error("Expected Moonshot web-search setup from the public artifact");
    }
    const select = vi.fn(async (params: { initialValue?: unknown }) => params.initialValue);

    const next = await provider.runSetup({
      config,
      runtime: {} as never,
      prompter: { select } as never,
    });

    expect(loadOpenClawPluginsMock).not.toHaveBeenCalled();
    expect(select.mock.calls.map(([params]) => requireRecord(params).message)).toEqual([
      "Kimi API region",
    ]);
    expect(next).toEqual({
      plugins: {
        allow: ["moonshot"],
        entries: {
          moonshot: {
            enabled: true,
            config: {
              webSearch: {
                baseUrl: "https://api.moonshot.ai/v1",
              },
            },
          },
        },
      },
    });
  });

  it("loads plugin web-search providers from the auto-enabled config snapshot", () => {
    const rawConfig = { plugins: { allow: ["brave"] } };
    const autoEnabledConfig = {
      plugins: {
        allow: ["brave", "perplexity"],
      },
    };
    applyPluginAutoEnableSpy.mockReturnValue({
      config: autoEnabledConfig,
      changes: [],
      autoEnabledReasons: {},
    });

    resolvePluginWebSearchProviders({
      config: rawConfig,
      env: createWebSearchEnv(),
      workspaceDir: DEFAULT_WEB_SEARCH_WORKSPACE,
    });

    expect(applyPluginAutoEnableSpy).toHaveBeenCalledWith({
      config: rawConfig,
      env: createWebSearchEnv(),
    });
    const loaderParams = requireLastCallFirstArg(loadOpenClawPluginsMock, "loadOpenClawPlugins");
    const plugins = requirePluginsConfig(loaderParams);
    expect(plugins.allow).toEqual(["brave", "perplexity"]);
  });

  it("scopes plugin loading to manifest-declared web-search candidates", () => {
    resolvePluginWebSearchProviders({});

    expectScopedWebSearchCandidates(["brave"]);
  });

  it("keeps allowlist web-search provider discovery scoped to the configured allowlist", () => {
    loadInstalledPluginManifestRegistryMock.mockReturnValueOnce({
      plugins: [
        createWebSearchManifestRecord({ id: "brave", providerId: "brave" }),
        createWebSearchManifestRecord({ id: "google", providerId: "gemini" }),
      ],
      diagnostics: [],
    });

    const providers = resolvePluginWebSearchProviders({
      config: {
        plugins: {
          allow: ["brave"],
        },
      },
      env: createWebSearchEnv(),
      workspaceDir: DEFAULT_WEB_SEARCH_WORKSPACE,
    });

    expect(toRuntimeProviderKeys(providers)).toEqual(["brave:brave"]);
    expectScopedWebSearchCandidates(["brave"]);
    const loaderParams = requireLastCallFirstArg(loadOpenClawPluginsMock, "loadOpenClawPlugins");
    expect(requirePluginsConfig(loaderParams)).toEqual({
      allow: ["brave"],
      entries: { brave: { enabled: true } },
    });
  });

  it("uses the active registry workspace for candidate discovery and snapshot loads when workspaceDir is omitted", () => {
    const env = createWebSearchEnv();
    const rawConfig = { plugins: { allow: ["brave"] } };

    setActivePluginRegistry(
      createEmptyPluginRegistry(),
      undefined,
      "default",
      "/tmp/runtime-workspace",
    );

    resolvePluginWebSearchProviders({
      config: rawConfig,
      env,
    });

    const manifestParams = requireLastCallFirstArg(
      loadInstalledPluginManifestRegistryMock,
      "loadPluginManifestRegistryForInstalledIndex",
    );
    expect(manifestParams.workspaceDir).toBe("/tmp/runtime-workspace");
    const loaderParams = requireLastCallFirstArg(loadOpenClawPluginsMock, "loadOpenClawPlugins");
    expect(loaderParams.workspaceDir).toBe("/tmp/runtime-workspace");
    expect(loaderParams.onlyPluginIds).toEqual(["brave"]);
  });
});
