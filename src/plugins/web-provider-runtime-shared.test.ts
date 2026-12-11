import { createRequireRecord } from "openclaw/plugin-sdk/test-fixtures";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginManifestRecord } from "./manifest-registry.js";
import { createEmptyPluginRegistry } from "./registry-empty.js";
import type { PluginRecord, PluginRegistry } from "./registry.js";
import { withPluginRuntimeRegistryScope } from "./runtime/gateway-request-scope.js";
import { withPluginRuntimeGenerationRegistryScope } from "./runtime/generation-state.js";
import type { WebProviderRuntimeResolution } from "./web-provider-runtime-shared.js";

const mocks = vi.hoisted(() => ({
  loadOpenClawPlugins: vi.fn(),
  loadOpenClawPluginsAsync: vi.fn(),
  getActivePluginRegistryWorkspaceDir: vi.fn(() => undefined),
  buildPluginRuntimeLoadOptions: vi.fn((values: unknown, overrides?: Record<string, unknown>) => ({
    values,
    ...overrides,
  })),
}));

// mock-isolation: Load calls are the observed boundary; no real plugin registers.
vi.mock("./loader.js", () => ({
  loadOpenClawPlugins: mocks.loadOpenClawPlugins,
  loadOpenClawPluginsAsync: mocks.loadOpenClawPluginsAsync,
}));

// mock-isolation: No process-global registry participates in lookup selection.
vi.mock("./runtime.js", () => ({
  getActivePluginRegistryWorkspaceDir: mocks.getActivePluginRegistryWorkspaceDir,
}));

vi.mock("./runtime/load-context.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./runtime/load-context.js")>()),
  buildPluginRuntimeLoadOptions: mocks.buildPluginRuntimeLoadOptions,
}));

let resolvePluginWebProviders: typeof import("./web-provider-runtime-shared.js").resolvePluginWebProviders;
let resolvePluginWebProvidersAsync: typeof import("./web-provider-runtime-shared.js").resolvePluginWebProvidersAsync;

const requireRecord = createRequireRecord("record", "expected-non-array-record");

function pluginRecord(id: string, status: PluginRecord["status"]): PluginRecord {
  return { id, status } as PluginRecord;
}

function searchEntry(pluginId: string, providerId = pluginId) {
  return {
    pluginId,
    provider: { id: providerId } as PluginRegistry["webSearchProviders"][number]["provider"],
    source: pluginId,
  };
}

function resolution(
  overrides: Partial<WebProviderRuntimeResolution<string>> &
    Pick<WebProviderRuntimeResolution<string>, "mapRegistryProviders">,
): WebProviderRuntimeResolution<string> {
  return {
    resolveBundledResolutionConfig: ({ manifestRecords }) => ({
      config: {},
      activationSourceConfig: {},
      autoEnabledReasons: {},
      manifestRecords,
    }),
    resolveCandidatePluginIds: () => ["brave"],
    ...overrides,
  };
}

describe("web-provider-runtime-shared", () => {
  beforeAll(async () => {
    ({ resolvePluginWebProviders, resolvePluginWebProvidersAsync } =
      await import("./web-provider-runtime-shared.js"));
  });

  beforeEach(() => {
    mocks.loadOpenClawPlugins.mockReset();
    mocks.loadOpenClawPluginsAsync.mockReset();
    mocks.buildPluginRuntimeLoadOptions.mockClear();
  });

  it.each([undefined, ["external-search"]])(
    "answers from the turn's generation with candidates %j and never loads plugins",
    (candidates) => {
      const registry = createEmptyPluginRegistry();
      const requestRegistry = createEmptyPluginRegistry();
      const mapRegistryProviders = vi.fn(() => []);

      const result = withPluginRuntimeRegistryScope(requestRegistry, () =>
        withPluginRuntimeGenerationRegistryScope(registry, () =>
          resolvePluginWebProviders(
            { config: {} },
            resolution({ resolveCandidatePluginIds: () => candidates, mapRegistryProviders }),
          ),
        ),
      );

      expect(result).toEqual([]);
      expect(mapRegistryProviders).toHaveBeenCalledExactlyOnceWith({
        registry,
        onlyPluginIds: candidates,
      });
      expect(mocks.loadOpenClawPlugins).not.toHaveBeenCalled();
    },
  );

  it.each([
    {
      label: "loaded candidate stays in generation",
      generationPlugins: [pluginRecord("brave", "loaded")],
      config: {},
      params: { onlyPluginIds: ["brave"] },
    },
    {
      label: "settled disabled candidate stays in generation without reloading",
      generationPlugins: [pluginRecord("brave", "disabled")],
      config: {},
      params: { onlyPluginIds: ["brave"] },
    },
    {
      label: "settled failed candidate stays in generation without reloading",
      generationPlugins: [pluginRecord("brave", "error")],
      config: {},
      params: { onlyPluginIds: ["brave"] },
    },
    {
      label: "non-allowlisted explicit candidate stays in generation without loading",
      generationPlugins: [pluginRecord("search-fusion", "loaded")],
      config: { plugins: { allow: ["search-fusion"] } },
      params: { onlyPluginIds: ["brave"] },
    },
  ])("generation stays authoritative: $label", ({ generationPlugins, config, params }) => {
    const registry = createEmptyPluginRegistry();
    registry.plugins.push(...generationPlugins);
    const requestRegistry = createEmptyPluginRegistry();
    const mapRegistryProviders = vi.fn(() => []);

    const result = withPluginRuntimeRegistryScope(requestRegistry, () =>
      withPluginRuntimeGenerationRegistryScope(registry, () =>
        resolvePluginWebProviders(
          { config, ...params },
          resolution({
            resolveBundledResolutionConfig: ({ manifestRecords }) => ({
              config,
              activationSourceConfig: config,
              autoEnabledReasons: {},
              manifestRecords,
            }),
            mapRegistryProviders,
          }),
        ),
      ),
    );

    expect(result).toEqual([]);
    expect(mapRegistryProviders).toHaveBeenCalledExactlyOnceWith({
      registry,
      onlyPluginIds: ["brave"],
    });
    expect(mocks.loadOpenClawPlugins).not.toHaveBeenCalled();
  });

  it.each(["sync", "async"] as const)(
    "supplements only unrecorded candidates and preserves settled generation outcomes (%s)",
    async (mode) => {
      const generationRegistry = createEmptyPluginRegistry();
      const pinnedEntry = searchEntry("pinned-broker");
      generationRegistry.plugins.push(
        pluginRecord("pinned-broker", "loaded"),
        pluginRecord("disabled-search", "disabled"),
        pluginRecord("failed-search", "error"),
      );
      generationRegistry.webSearchProviders.push(pinnedEntry);

      const loadedRegistry = createEmptyPluginRegistry();
      const delegateFromLoad = searchEntry("delegate-search");
      loadedRegistry.plugins.push(pluginRecord("delegate-search", "loaded"));
      loadedRegistry.webSearchProviders.push(delegateFromLoad);
      mocks.loadOpenClawPlugins.mockReturnValue(loadedRegistry);
      mocks.loadOpenClawPluginsAsync.mockResolvedValue(loadedRegistry);

      const candidates = ["pinned-broker", "disabled-search", "failed-search", "delegate-search"];
      let seenRegistry: PluginRegistry | undefined;
      const mapRegistryProviders = vi.fn(({ registry }: { registry: PluginRegistry }) => {
        seenRegistry = registry;
        return registry.webSearchProviders.map((entry) => entry.provider.id);
      });
      const res = resolution({
        resolveCandidatePluginIds: () => candidates,
        mapRegistryProviders,
      });

      const result = await withPluginRuntimeGenerationRegistryScope(generationRegistry, () =>
        mode === "async"
          ? resolvePluginWebProvidersAsync({ config: {}, includeUnloadedCandidates: true }, res)
          : resolvePluginWebProviders({ config: {}, includeUnloadedCandidates: true }, res),
      );

      expect(result).toEqual(["pinned-broker", "delegate-search"]);
      expect(seenRegistry?.webSearchProviders).toEqual([pinnedEntry, delegateFromLoad]);
      expect(seenRegistry?.plugins.map((plugin) => `${plugin.id}:${plugin.status}`)).toEqual([
        "pinned-broker:loaded",
        "disabled-search:disabled",
        "failed-search:error",
        "delegate-search:loaded",
      ]);

      const loaderMock =
        mode === "async" ? mocks.loadOpenClawPluginsAsync : mocks.loadOpenClawPlugins;
      expect(loaderMock).toHaveBeenCalledOnce();
      expect(requireRecord(loaderMock.mock.calls[0]?.[0])).toMatchObject({
        cache: true,
        activate: false,
        onlyPluginIds: ["delegate-search"],
      });
    },
  );

  it("supplements an unrecorded explicit onlyPluginIds request from scoped load", () => {
    const generationRegistry = createEmptyPluginRegistry();
    generationRegistry.plugins.push(pluginRecord("pinned-broker", "loaded"));
    const loadedRegistry = createEmptyPluginRegistry();
    loadedRegistry.plugins.push(pluginRecord("brave", "loaded"));
    loadedRegistry.webSearchProviders.push(searchEntry("brave"));
    mocks.loadOpenClawPlugins.mockReturnValue(loadedRegistry);

    const result = withPluginRuntimeGenerationRegistryScope(generationRegistry, () =>
      resolvePluginWebProviders(
        { config: {}, onlyPluginIds: ["brave"] },
        resolution({
          mapRegistryProviders: ({ registry }) =>
            registry.webSearchProviders.map((entry) => entry.provider.id),
        }),
      ),
    );

    expect(result).toEqual(["brave"]);
    expect(mocks.loadOpenClawPlugins).toHaveBeenCalledOnce();
    expect(requireRecord(mocks.loadOpenClawPlugins.mock.calls[0]?.[0])).toMatchObject({
      cache: true,
      activate: false,
      onlyPluginIds: ["brave"],
    });
  });

  it.each([
    { owner: true, pluginId: "brave" },
    { owner: false, pluginId: "other-search" },
  ])(
    "uses the Gateway request registry only when it owns the candidates (owner $owner)",
    ({ owner, pluginId }) => {
      const requestRegistry = createEmptyPluginRegistry();
      requestRegistry.plugins.push({ id: pluginId, status: "loaded" } as never);
      const loadedRegistry = createEmptyPluginRegistry();
      mocks.loadOpenClawPlugins.mockReturnValue(loadedRegistry);
      const mapRegistryProviders = vi.fn(() => []);

      withPluginRuntimeRegistryScope(requestRegistry, () =>
        resolvePluginWebProviders({ config: {} }, resolution({ mapRegistryProviders })),
      );

      expect(mapRegistryProviders).toHaveBeenCalledExactlyOnceWith({
        registry: owner ? requestRegistry : loadedRegistry,
        onlyPluginIds: ["brave"],
      });
      expect(mocks.loadOpenClawPlugins).toHaveBeenCalledTimes(owner ? 0 : 1);
    },
  );

  it("uses the same supplemental loader scope across listing and explicit search", () => {
    const generationRegistry = createEmptyPluginRegistry();
    generationRegistry.plugins = [pluginRecord("pinned-broker", "loaded")];
    generationRegistry.webSearchProviders = [searchEntry("pinned-broker")];

    const delegateEntry = searchEntry("delegate");
    const extra = createEmptyPluginRegistry();
    extra.plugins = [
      pluginRecord("delegate", "loaded"),
      pluginRecord("disabled-search", "disabled"),
    ];
    extra.webSearchProviders = [delegateEntry];
    mocks.loadOpenClawPlugins.mockReturnValue(extra);

    const mapRegistryProviders = vi.fn(
      ({
        registry,
        onlyPluginIds,
      }: {
        registry: PluginRegistry;
        onlyPluginIds?: readonly string[];
      }) =>
        registry.webSearchProviders
          .filter((entry) => !onlyPluginIds || onlyPluginIds.includes(entry.pluginId))
          .map((entry) => entry.provider.id),
    );
    const deps = resolution({
      resolveCandidatePluginIds: ({ onlyPluginIds }) =>
        onlyPluginIds ? [...onlyPluginIds] : ["delegate", "disabled-search", "pinned-broker"],
      mapRegistryProviders,
    });

    const listed = withPluginRuntimeGenerationRegistryScope(generationRegistry, () =>
      resolvePluginWebProviders({ config: {}, includeUnloadedCandidates: true }, deps),
    );
    const searched = withPluginRuntimeGenerationRegistryScope(generationRegistry, () =>
      resolvePluginWebProviders({ config: {}, onlyPluginIds: ["delegate"] }, deps),
    );
    const unscoped = withPluginRuntimeGenerationRegistryScope(generationRegistry, () =>
      resolvePluginWebProviders({ config: {} }, deps),
    );

    expect(listed).toEqual(["pinned-broker", "delegate"]);
    expect(searched).toEqual(["delegate"]);
    expect(unscoped).toEqual(["pinned-broker"]);
    expect(mocks.loadOpenClawPlugins).toHaveBeenCalledTimes(2);
    expect(mocks.loadOpenClawPlugins.mock.calls[0]?.[0]).toEqual(
      mocks.loadOpenClawPlugins.mock.calls[1]?.[0],
    );
    expect(requireRecord(mocks.loadOpenClawPlugins.mock.calls[0]?.[0])).toMatchObject({
      cache: true,
      activate: false,
      onlyPluginIds: ["delegate", "disabled-search"],
    });
  });

  it("loads only the candidate plugins when no generation is bound", () => {
    const loadedRegistry = createEmptyPluginRegistry();
    const config = { plugins: { entries: {} } };
    const resolvedConfig = { plugins: { entries: { brave: { enabled: true } } } };
    const manifestRecords: PluginManifestRecord[] = [];
    const resolveCandidatePluginIds = vi.fn(() => ["brave"]);
    const mapRegistryProviders = vi.fn(() => ["provider"]);
    mocks.loadOpenClawPlugins.mockReturnValue(loadedRegistry);

    const providers = resolvePluginWebProviders(
      {
        config,
        env: { BRAVE_API_KEY: "key" },
        onlyPluginIds: ["brave", "firecrawl"],
        origin: "bundled",
        sandboxed: true,
        workspaceDir: "/workspace",
        manifestRecords,
      },
      resolution({
        resolveBundledResolutionConfig: () => ({
          config: resolvedConfig,
          activationSourceConfig: config,
          autoEnabledReasons: { brave: ["env"] },
          manifestRecords,
        }),
        resolveCandidatePluginIds,
        mapRegistryProviders,
      }),
    );

    expect(providers).toEqual(["provider"]);
    expect(resolveCandidatePluginIds).toHaveBeenCalledWith({
      config,
      workspaceDir: "/workspace",
      env: { BRAVE_API_KEY: "key" },
      onlyPluginIds: ["brave", "firecrawl"],
      origin: "bundled",
      sandboxed: true,
      manifestRecords,
    });
    const loadOptions = requireRecord(mocks.loadOpenClawPlugins.mock.calls[0]?.[0]);
    expect(loadOptions).toMatchObject({ cache: true, activate: false, onlyPluginIds: ["brave"] });
    expect(requireRecord(loadOptions.values)).toMatchObject({
      config: resolvedConfig,
      manifestRegistry: { plugins: manifestRecords, diagnostics: [] },
    });
    expect(mapRegistryProviders).toHaveBeenCalledWith({
      registry: loadedRegistry,
      onlyPluginIds: ["brave"],
    });
  });

  it("serves setup reads from bundled public artifacts before loading plugins", () => {
    const resolveBundledPublicArtifactProviders = vi.fn(() => ["artifact"]);

    const providers = resolvePluginWebProviders(
      { config: {}, mode: "setup" },
      resolution({ mapRegistryProviders: vi.fn(() => []), resolveBundledPublicArtifactProviders }),
    );

    expect(providers).toEqual(["artifact"]);
    expect(mocks.loadOpenClawPlugins).not.toHaveBeenCalled();
  });

  it("caches a scoped setup load when artifacts do not cover the candidates", () => {
    const loadedRegistry = createEmptyPluginRegistry();
    const mapRegistryProviders = vi.fn(() => ["provider"]);
    mocks.loadOpenClawPlugins.mockReturnValue(loadedRegistry);

    const providers = resolvePluginWebProviders(
      { config: {}, mode: "setup" },
      resolution({ mapRegistryProviders, resolveBundledPublicArtifactProviders: () => null }),
    );

    expect(providers).toEqual(["provider"]);
    const loadOptions = requireRecord(mocks.loadOpenClawPlugins.mock.calls[0]?.[0]);
    expect(loadOptions).toMatchObject({ cache: true, onlyPluginIds: ["brave"] });
    expect(mapRegistryProviders).toHaveBeenCalledWith({
      registry: loadedRegistry,
      onlyPluginIds: ["brave"],
    });
  });
});
