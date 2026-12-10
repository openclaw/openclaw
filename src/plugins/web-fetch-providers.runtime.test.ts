// Covers web fetch provider runtime hooks supplied by plugins.
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import "../test-utils/prepare-compiled-subprocesses.js";
import { createEmptyPluginRegistry } from "./registry-empty.js";
import { withPluginRuntimeRegistryScope } from "./runtime/gateway-request-scope.js";

type LoaderModule = typeof import("./loader.js");
type ManifestRegistryModule = typeof import("./manifest-registry.js");
type RuntimeModule = typeof import("./runtime.js");
type WebFetchProvidersRuntimeModule = typeof import("./web-fetch-providers.runtime.js");

let createPluginManifestRecordFixture: (typeof import("./plugin-metadata.test-support.js"))["createPluginManifestRecordFixture"];
let loaderModule: LoaderModule;
let manifestRegistryModule: ManifestRegistryModule;
let loadOpenClawPluginsMock: ReturnType<typeof vi.fn>;
let setActivePluginRegistry: RuntimeModule["setActivePluginRegistry"];
let resetPluginRuntimeStateForTest: RuntimeModule["resetPluginRuntimeStateForTest"];
let resolvePluginWebFetchProviders: WebFetchProvidersRuntimeModule["resolvePluginWebFetchProviders"];

function createWebFetchEnv(overrides?: Partial<NodeJS.ProcessEnv>) {
  return {
    OPENCLAW_HOME: "/tmp/openclaw-home",
    ...overrides,
  } as NodeJS.ProcessEnv;
}

function createFirecrawlAllowConfig() {
  return {
    plugins: {
      allow: ["firecrawl"],
    },
  };
}

function createManifestRegistryFixture(
  origin: "bundled" | "global" = "bundled",
  rootDir = "/tmp/firecrawl",
  source = path.join(rootDir, "index.js"),
): ReturnType<ManifestRegistryModule["loadPluginManifestRegistryCore"]> {
  return {
    plugins: [
      createPluginManifestRecordFixture({
        id: "firecrawl",
        origin,
        rootDir,
        source,
        syntheticAuthRefs: [],
        nonSecretAuthMarkers: [],
        contracts: { webFetchProviders: ["firecrawl"] },
        configUiHints: { "webFetch.apiKey": { label: "key" } },
      }),
      createPluginManifestRecordFixture({
        id: "noise",
        rootDir: "/tmp/noise",
        source: "/tmp/noise/index.js",
        manifestPath: "/tmp/noise/openclaw.plugin.json",
        syntheticAuthRefs: [],
        nonSecretAuthMarkers: [],
        configUiHints: { unrelated: { label: "nope" } },
      }),
    ],
    diagnostics: [],
  };
}

function createRuntimeWebFetchProvider() {
  return {
    pluginId: "firecrawl",
    pluginName: "Firecrawl",
    source: "test" as const,
    provider: {
      id: "firecrawl",
      label: "Firecrawl",
      hint: "Firecrawl runtime provider",
      envVars: ["FIRECRAWL_API_KEY"],
      placeholder: "firecrawl-...",
      signupUrl: "https://example.com/firecrawl",
      credentialPath: "plugins.entries.firecrawl.config.webFetch.apiKey",
      getCredentialValue: () => "configured",
      setCredentialValue: () => {},
      createTool: () => ({
        description: "firecrawl",
        parameters: {},
        execute: async () => ({}),
      }),
    },
  };
}

describe("resolvePluginWebFetchProviders", () => {
  beforeAll(async () => {
    vi.doMock("./plugin-registry-snapshot.js", async () => {
      const actual = await vi.importActual<typeof import("./plugin-registry-snapshot.js")>(
        "./plugin-registry-snapshot.js",
      );
      return {
        ...actual,
        loadPluginRegistrySnapshotWithMetadata: () => ({
          snapshot: { plugins: [], diagnostics: [] },
          source: "derived",
          diagnostics: [],
        }),
      };
    });
    // The snapshot-backed fixture must load after the discovery mock is registered.
    ({ createPluginManifestRecordFixture } = await import("./plugin-metadata.test-support.js"));
    loaderModule = await import("./loader.js");
    manifestRegistryModule = await import("./manifest-registry.js");
    ({ resetPluginRuntimeStateForTest, setActivePluginRegistry } = await import("./runtime.js"));
    ({ resolvePluginWebFetchProviders } = await import("./web-fetch-providers.runtime.js"));
  });

  beforeEach(() => {
    vi.spyOn(manifestRegistryModule, "loadPluginManifestRegistryCore").mockReturnValue(
      createManifestRegistryFixture(),
    );
    loadOpenClawPluginsMock = vi
      .spyOn(loaderModule, "loadOpenClawPlugins")
      .mockImplementation(() => {
        const registry = createEmptyPluginRegistry();
        registry.webFetchProviders = [createRuntimeWebFetchProvider()];
        return registry;
      });
    resetPluginRuntimeStateForTest();
  });

  afterEach(() => {
    resetPluginRuntimeStateForTest();
    vi.restoreAllMocks();
  });

  it("falls back to the plugin loader for non-bundled provider owners", () => {
    vi.mocked(manifestRegistryModule.loadPluginManifestRegistryCore).mockReturnValue(
      createManifestRegistryFixture("global"),
    );

    const providers = resolvePluginWebFetchProviders({});

    expect(providers.map((provider) => `${provider.pluginId}:${provider.id}`)).toEqual([
      "firecrawl:firecrawl",
    ]);
    expect(loadOpenClawPluginsMock).toHaveBeenCalledTimes(1);
  });

  it("discovers an undeclared provider missing from the request registry", () => {
    const providers = withPluginRuntimeRegistryScope(createEmptyPluginRegistry(), () =>
      resolvePluginWebFetchProviders({
        config: {},
        manifestRecords: [createPluginManifestRecordFixture({ id: "firecrawl", origin: "global" })],
      }),
    );
    expect(providers.map(({ id }) => id)).toEqual(["firecrawl"]);
  });

  it("loads manifest-declared web-fetch providers in setup mode without the plugin loader", () => {
    const providers = resolvePluginWebFetchProviders({
      config: createFirecrawlAllowConfig(),
      mode: "setup",
    });

    expect(providers.map((provider) => `${provider.pluginId}:${provider.id}`)).toEqual([
      "firecrawl:firecrawl",
    ]);
    expect(loadOpenClawPluginsMock).not.toHaveBeenCalled();
  });

  it("uses the active registry workspace for candidate discovery when workspaceDir is omitted", () => {
    const env = createWebFetchEnv();
    const rawConfig = createFirecrawlAllowConfig();

    setActivePluginRegistry(
      createEmptyPluginRegistry(),
      undefined,
      "default",
      "/tmp/runtime-workspace",
    );
    vi.mocked(manifestRegistryModule.loadPluginManifestRegistryCore).mockReturnValue(
      createManifestRegistryFixture("global"),
    );

    resolvePluginWebFetchProviders({
      config: rawConfig,
      env,
    });

    expect(manifestRegistryModule.loadPluginManifestRegistryCore).toHaveBeenCalledWith({
      config: rawConfig,
      workspaceDir: "/tmp/runtime-workspace",
      env,
      candidates: [],
      diagnostics: [],
      installRecords: {},
      registryPath: "/tmp/openclaw-home/.openclaw/state/openclaw.sqlite",
    });
    const { logger, ...loadOptions } = (loadOpenClawPluginsMock.mock.calls[0]?.[0] ?? {}) as {
      logger?: Record<string, unknown>;
    } & Record<string, unknown>;
    expect(Object.keys(logger ?? {}).toSorted()).toEqual(["debug", "error", "info", "warn"]);
    expect(loadOptions).toEqual({
      config: createFirecrawlAllowConfig(),
      activationSourceConfig: createFirecrawlAllowConfig(),
      autoEnabledReasons: {},
      workspaceDir: "/tmp/runtime-workspace",
      env,
      cache: true,
      activate: false,
      onlyPluginIds: ["firecrawl"],
    });
  });

  it("resolves web-fetch providers for each active registry workspace", () => {
    const env = createWebFetchEnv();
    const config = createFirecrawlAllowConfig();
    vi.mocked(manifestRegistryModule.loadPluginManifestRegistryCore).mockReturnValue(
      createManifestRegistryFixture("global"),
    );

    setActivePluginRegistry(createEmptyPluginRegistry(), undefined, "default", "/tmp/workspace-a");
    resolvePluginWebFetchProviders({
      config,
      env,
    });

    setActivePluginRegistry(createEmptyPluginRegistry(), undefined, "default", "/tmp/workspace-b");
    resolvePluginWebFetchProviders({
      config,
      env,
    });

    expect(loadOpenClawPluginsMock).toHaveBeenCalledTimes(2);
  });
});
