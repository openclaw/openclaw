import { createRequireRecord } from "openclaw/plugin-sdk/test-fixtures";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginManifestRecord } from "./manifest-registry.js";
import { createPluginManifestRecordFixture } from "./plugin-metadata.test-support.js";
import { createEmptyPluginRegistry } from "./registry-empty.js";
import type { PluginRecord, PluginRegistry } from "./registry.js";
import { withPluginRuntimeRegistryScope } from "./runtime/gateway-request-scope.js";
import { withPluginRuntimeGenerationRegistryScope } from "./runtime/generation-state.js";
import { setPluginRuntimeLoadContext } from "./runtime/load-context.js";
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

function commitGeneration(
  registry: PluginRegistry,
  entries: Record<string, boolean>,
  providers: Record<string, string[]> = {},
): OpenClawConfig {
  const config: OpenClawConfig = {
    plugins: {
      entries: Object.fromEntries(
        Object.entries(entries).map(([id, enabled]) => [id, { enabled }]),
      ),
    },
  };
  setPluginRuntimeLoadContext(registry, {
    rawConfig: config,
    config,
    activationSourceConfig: config,
    autoEnabledReasons: {},
    workspaceDir: undefined,
    env: {},
    logger: { info() {}, warn() {}, error() {} },
    manifestRegistry: {
      plugins: Object.keys(entries).map((id) =>
        createPluginManifestRecordFixture({
          id,
          origin: "global",
          contracts: { webSearchProviders: providers[id] ?? [id] },
        }),
      ),
      diagnostics: [],
    },
  });
  return config;
}

function loadSearchPlugins(providerFor: (id: string) => string = (id) => id) {
  mocks.loadOpenClawPlugins.mockImplementation(({ onlyPluginIds }: { onlyPluginIds: string[] }) => {
    const registry = createEmptyPluginRegistry();
    for (const id of onlyPluginIds) {
      registry.plugins.push(pluginRecord(id, "loaded"));
      registry.webSearchProviders.push(searchEntry(id, providerFor(id)));
    }
    return registry;
  });
}

function listEntries({
  registry,
  onlyPluginIds,
}: {
  registry: PluginRegistry;
  onlyPluginIds?: readonly string[];
}) {
  return registry.webSearchProviders
    .filter((entry) => !onlyPluginIds || onlyPluginIds.includes(entry.pluginId))
    .map((entry) => `${entry.pluginId}:${entry.provider.id}`);
}

function resolution(
  overrides: Partial<WebProviderRuntimeResolution<string>> &
    Pick<WebProviderRuntimeResolution<string>, "mapRegistryProviders">,
): WebProviderRuntimeResolution<string> {
  return {
    contract: "webSearchProviders",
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

function loadedPluginScopes() {
  return mocks.loadOpenClawPlugins.mock.calls.map(
    ([options]) => requireRecord(options).onlyPluginIds,
  );
}

function preparedSearchRegistry(entries: Record<string, boolean>) {
  const registry = createEmptyPluginRegistry();
  registry.plugins.push(pluginRecord("prepared-search", "loaded"));
  registry.webSearchProviders.push(searchEntry("prepared-search", "shared-search"));
  commitGeneration(registry, entries, {
    "prepared-search": ["shared-search"],
    "lazy-search": ["shared-search"],
  });
  loadSearchPlugins(() => "shared-search");
  return registry;
}

function callerSearchResolution(config: OpenClawConfig, candidates: readonly string[]) {
  return resolution({
    resolveBundledResolutionConfig: ({ manifestRecords }) => ({
      config,
      activationSourceConfig: config,
      autoEnabledReasons: {},
      manifestRecords,
    }),
    resolveCandidatePluginIds: ({ onlyPluginIds }) => [...(onlyPluginIds ?? candidates)],
    mapRegistryProviders: listEntries,
  });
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

  it.each<[string[] | undefined, string[], string[]]>([
    [undefined, [], []],
    [["external-search"], [], []],
    [["external-search"], ["brave", "external-search"], ["external-search:external-search"]],
  ])(
    "answers from the turn's generation with candidates %j and registered providers %j without loading plugins",
    (candidates, registered, expected) => {
      const registry = createEmptyPluginRegistry();
      const requestRegistry = createEmptyPluginRegistry();
      registry.webSearchProviders.push(...registered.map((id) => searchEntry(id)));
      const mapRegistryProviders = vi.fn(listEntries);
      const providers = resolution({
        resolveCandidatePluginIds: () => candidates,
        mapRegistryProviders,
      });
      const activation = vi.spyOn(providers, "resolveBundledResolutionConfig");
      const result = withPluginRuntimeRegistryScope(requestRegistry, () =>
        withPluginRuntimeGenerationRegistryScope(registry, () =>
          resolvePluginWebProviders({ config: {} }, providers),
        ),
      );

      expect(activation).not.toHaveBeenCalled();
      expect(result).toEqual(expected);
      expect(mapRegistryProviders).toHaveBeenCalledExactlyOnceWith({
        registry,
        onlyPluginIds: candidates,
      });
      expect(mocks.loadOpenClawPlugins).not.toHaveBeenCalled();
    },
  );

  it.each<[string, PluginRecord[], { plugins?: { allow?: string[] } }]>([
    ["loaded", [pluginRecord("brave", "loaded")], {}],
    ["disabled", [pluginRecord("brave", "disabled")], {}],
    ["failed", [pluginRecord("brave", "error")], {}],
    [
      "non-allowlisted",
      [pluginRecord("search-fusion", "loaded")],
      { plugins: { allow: ["search-fusion"] } },
    ],
  ])(
    "generation stays authoritative for %s explicit candidate",
    (_label, generationPlugins, config) => {
      const registry = createEmptyPluginRegistry();
      registry.plugins.push(...generationPlugins);
      const mapRegistryProviders = vi.fn(() => []);

      const result = withPluginRuntimeRegistryScope(createEmptyPluginRegistry(), () =>
        withPluginRuntimeGenerationRegistryScope(registry, () =>
          resolvePluginWebProviders(
            { config, onlyPluginIds: ["brave"] },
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
    },
  );

  it("supplements unrecorded candidates, preserves settled outcomes, and shares loader scope", async () => {
    const generationRegistry = createEmptyPluginRegistry();
    const pinnedEntry = searchEntry("pinned-broker");
    generationRegistry.plugins.push(
      pluginRecord("pinned-broker", "loaded"),
      pluginRecord("disabled-search", "disabled"),
      pluginRecord("failed-search", "error"),
    );
    generationRegistry.webSearchProviders.push(pinnedEntry);
    commitGeneration(generationRegistry, { "pinned-broker": true, "delegate-search": true });

    const delegateEntry = searchEntry("delegate-search");
    const extra = createEmptyPluginRegistry();
    extra.plugins.push(pluginRecord("delegate-search", "loaded"));
    extra.webSearchProviders.push(delegateEntry);
    mocks.loadOpenClawPlugins.mockReturnValue(extra);
    mocks.loadOpenClawPluginsAsync.mockResolvedValue(extra);

    let seenRegistry: PluginRegistry | undefined;
    const deps = resolution({
      resolveCandidatePluginIds: ({ onlyPluginIds }) =>
        onlyPluginIds
          ? [...onlyPluginIds]
          : ["pinned-broker", "disabled-search", "failed-search", "delegate-search"],
      mapRegistryProviders: ({ registry, onlyPluginIds }) => {
        seenRegistry = registry;
        return registry.webSearchProviders
          .filter((entry) => !onlyPluginIds || onlyPluginIds.includes(entry.pluginId))
          .map((entry) => entry.provider.id);
      },
    });

    const [listed, searched, unscoped, listedAsync] =
      await withPluginRuntimeGenerationRegistryScope(generationRegistry, async () => [
        resolvePluginWebProviders({ config: {}, includeUnloadedCandidates: true }, deps),
        resolvePluginWebProviders({ config: {}, onlyPluginIds: ["delegate-search"] }, deps),
        resolvePluginWebProviders({ config: {} }, deps),
        await resolvePluginWebProvidersAsync({ config: {}, includeUnloadedCandidates: true }, deps),
      ]);

    expect(listed).toEqual(["pinned-broker", "delegate-search"]);
    expect(searched).toEqual(["delegate-search"]);
    expect(unscoped).toEqual(["pinned-broker"]);
    expect(listedAsync).toEqual(["pinned-broker", "delegate-search"]);
    expect(seenRegistry?.webSearchProviders).toEqual([pinnedEntry, delegateEntry]);
    expect(seenRegistry?.plugins.map((p) => `${p.id}:${p.status}`)).toEqual([
      "pinned-broker:loaded",
      "disabled-search:disabled",
      "failed-search:error",
      "delegate-search:loaded",
    ]);
    expect(mocks.loadOpenClawPlugins).toHaveBeenCalledTimes(2);
    expect(mocks.loadOpenClawPlugins.mock.calls[0]?.[0]).toEqual(
      mocks.loadOpenClawPlugins.mock.calls[1]?.[0],
    );
    expect(requireRecord(mocks.loadOpenClawPlugins.mock.calls[0]?.[0])).toMatchObject({
      cache: true,
      activate: false,
      onlyPluginIds: ["delegate-search"],
    });
    expect(mocks.loadOpenClawPluginsAsync).toHaveBeenCalledOnce();
  });

  it("loads each unrecorded owner in its own scope and never widens an explicit request", () => {
    const generationRegistry = createEmptyPluginRegistry();
    generationRegistry.plugins.push(pluginRecord("pinned-broker", "loaded"));
    generationRegistry.webSearchProviders.push(searchEntry("pinned-broker"));
    commitGeneration(generationRegistry, {
      "pinned-broker": true,
      "search-a": true,
      "search-b": true,
      "search-c": false,
    });
    loadSearchPlugins();
    const deps = resolution({
      resolveCandidatePluginIds: ({ onlyPluginIds }) =>
        onlyPluginIds ? [...onlyPluginIds] : ["pinned-broker", "search-a", "search-b", "search-c"],
      mapRegistryProviders: ({ registry, onlyPluginIds }) =>
        registry.webSearchProviders
          .filter((entry) => !onlyPluginIds || onlyPluginIds.includes(entry.pluginId))
          .map((entry) => entry.provider.id),
    });

    withPluginRuntimeGenerationRegistryScope(generationRegistry, () => {
      expect(resolvePluginWebProviders({ config: {}, onlyPluginIds: ["search-a"] }, deps)).toEqual([
        "search-a",
      ]);
      expect(loadedPluginScopes()).toEqual([["search-a"]]);
      expect(
        resolvePluginWebProviders({ config: {}, includeUnloadedCandidates: true }, deps),
      ).toEqual(["pinned-broker", "search-a", "search-b"]);
      expect(loadedPluginScopes()).toEqual([["search-a"], ["search-a"], ["search-b"]]);
    });
  });

  it("orders prepared and supplemental owners of one provider by manifest", () => {
    const generationRegistry = createEmptyPluginRegistry();
    generationRegistry.plugins.push(pluginRecord("pinned-broker", "loaded"));
    generationRegistry.webSearchProviders.push(
      searchEntry("pinned-broker"),
      searchEntry("pinned-broker", "shared-search"),
    );
    commitGeneration(
      generationRegistry,
      { "lazy-search": true, "pinned-broker": true },
      { "lazy-search": ["shared-search"], "pinned-broker": ["pinned-broker", "shared-search"] },
    );
    loadSearchPlugins(() => "shared-search");
    const deps = resolution({
      resolveCandidatePluginIds: ({ onlyPluginIds }) =>
        onlyPluginIds ? [...onlyPluginIds] : ["lazy-search", "pinned-broker"],
      mapRegistryProviders: listEntries,
    });

    withPluginRuntimeGenerationRegistryScope(generationRegistry, () => {
      expect(
        resolvePluginWebProviders({ config: {}, includeUnloadedCandidates: true }, deps),
      ).toEqual(["lazy-search:shared-search", "pinned-broker:pinned-broker"]);
      expect(
        resolvePluginWebProviders(
          { config: {}, onlyPluginIds: ["pinned-broker"], providerId: "shared-search" },
          deps,
        ),
      ).toEqual(["lazy-search:shared-search"]);
    });
  });

  it.each<[string, string, Record<string, boolean>, string[], string[], string[][]]>([
    [
      "excluded prepared first owner and disabled allowed alternate",
      "lazy-search",
      { "prepared-search": true, "lazy-search": false },
      [],
      [],
      [],
    ],
    [
      "excluded prepared first owner and enabled allowed alternate",
      "lazy-search",
      { "prepared-search": true, "lazy-search": true },
      ["lazy-search:shared-search"],
      ["lazy-search:shared-search"],
      [["lazy-search"], ["lazy-search"]],
    ],
    [
      "caller allowlist without any search owner",
      "unrelated",
      { "prepared-search": true, "lazy-search": true },
      [],
      [],
      [],
    ],
    [
      "allowed prepared first owner",
      "prepared-search",
      { "prepared-search": true, "lazy-search": true },
      ["prepared-search:shared-search"],
      ["prepared-search:shared-search"],
      [],
    ],
  ])(
    "keeps listing and explicit owner selection on the caller allowlist (%s)",
    (_label, allowed, entries, listed, explicit, loads) => {
      const caller: OpenClawConfig = { plugins: { allow: [allowed] } };
      const generationRegistry = preparedSearchRegistry(entries);
      const deps = callerSearchResolution(caller, ["lazy-search", "prepared-search"]);

      withPluginRuntimeGenerationRegistryScope(generationRegistry, () => {
        expect(
          resolvePluginWebProviders({ config: caller, includeUnloadedCandidates: true }, deps),
        ).toEqual(listed);
        expect(
          resolvePluginWebProviders(
            { config: caller, onlyPluginIds: ["prepared-search"], providerId: "shared-search" },
            deps,
          ),
        ).toEqual(explicit);
      });
      expect(loadedPluginScopes()).toEqual(loads);
    },
  );

  it.each<[string, string, string[]]>([
    ["excludes", "unrelated", []],
    ["allows", "prepared-search", ["prepared-search:shared-search"]],
  ])(
    "keeps a caller allowlist that %s the prepared owner when plugins are disabled",
    (_label, allowed, expected) => {
      const caller: OpenClawConfig = { plugins: { enabled: false, allow: [allowed] } };
      const generationRegistry = preparedSearchRegistry({
        "prepared-search": true,
        "lazy-search": true,
      });
      const deps = callerSearchResolution(caller, ["lazy-search", "prepared-search"]);

      withPluginRuntimeGenerationRegistryScope(generationRegistry, () => {
        expect(
          resolvePluginWebProviders({ config: caller, includeUnloadedCandidates: true }, deps),
        ).toEqual(expected);
        expect(
          resolvePluginWebProviders(
            { config: caller, onlyPluginIds: ["prepared-search"], providerId: "shared-search" },
            deps,
          ),
        ).toEqual(expected);
      });
      expect(mocks.loadOpenClawPlugins).not.toHaveBeenCalled();
    },
  );

  it.each<[string, OpenClawConfig, string[]]>([
    ["caller deny", { plugins: { deny: ["prepared-search"] } }, []],
    [
      "caller entry disable",
      { plugins: { entries: { "prepared-search": { enabled: false } } } },
      [],
    ],
    ["no caller exclusion", {}, ["prepared-search:shared-search"]],
  ])("applies the %s to a registered alternate owner", (_label, caller, expected) => {
    const generationRegistry = preparedSearchRegistry({
      "lazy-search": false,
      "prepared-search": true,
    });
    const deps = callerSearchResolution(caller, ["lazy-search", "prepared-search"]);

    withPluginRuntimeGenerationRegistryScope(generationRegistry, () => {
      expect(
        resolvePluginWebProviders(
          { config: caller, onlyPluginIds: ["lazy-search"], providerId: "shared-search" },
          deps,
        ),
      ).toEqual(expected);
    });
    expect(mocks.loadOpenClawPlugins).not.toHaveBeenCalled();
  });

  describe.each(["sync", "async"] as const)("caller exclusions in %s resolution", (mode) => {
    const deny = (id: string): OpenClawConfig => ({ plugins: { deny: [id] } });
    const disable = (id: string): OpenClawConfig => ({
      plugins: { entries: { [id]: { enabled: false } } },
    });
    const allow = (id: string): OpenClawConfig => ({ plugins: { allow: [id] } });
    it.each<[string, string, Record<string, boolean>, OpenClawConfig, string[], string[][]]>([
      [
        "mixed",
        "deny prepared first",
        { "first-search": true, "second-search": true },
        deny("first-search"),
        ["second-search:shared-search"],
        [["second-search"], ["second-search"]],
      ],
      [
        "mixed",
        "disable prepared first",
        { "first-search": true, "second-search": true },
        disable("first-search"),
        ["second-search:shared-search"],
        [["second-search"], ["second-search"]],
      ],
      [
        "mixed",
        "allow only lazy second",
        { "first-search": true, "second-search": true },
        allow("second-search"),
        ["second-search:shared-search"],
        [["second-search"], ["second-search"]],
      ],
      [
        "mixed",
        "no caller restriction",
        { "first-search": true, "second-search": true },
        {},
        ["first-search:shared-search"],
        [],
      ],
      [
        "prepared-only",
        "deny prepared",
        { "first-search": true, "second-search": false },
        deny("first-search"),
        [],
        [],
      ],
      [
        "prepared-only",
        "disable prepared",
        { "first-search": true, "second-search": false },
        disable("first-search"),
        [],
        [],
      ],
      [
        "prepared-only",
        "allow unrelated",
        { "first-search": true, "second-search": false },
        allow("unrelated"),
        [],
        [],
      ],
      [
        "prepared-only",
        "allow prepared",
        { "first-search": true, "second-search": false },
        allow("first-search"),
        ["first-search:shared-search"],
        [],
      ],
    ])(
      "lists the owner explicit search selects (%s, %s)",
      async (_shape, _label, entries, caller, expected, loads) => {
        const generationRegistry = createEmptyPluginRegistry();
        generationRegistry.plugins.push(pluginRecord("first-search", "loaded"));
        generationRegistry.webSearchProviders.push(searchEntry("first-search", "shared-search"));
        commitGeneration(generationRegistry, entries, {
          "first-search": ["shared-search"],
          "second-search": ["shared-search"],
        });
        loadSearchPlugins(() => "shared-search");
        mocks.loadOpenClawPluginsAsync.mockImplementation(async (options: unknown) =>
          mocks.loadOpenClawPlugins(options),
        );
        const deps = callerSearchResolution(caller, ["first-search", "second-search"]);
        const resolve = (params: Parameters<typeof resolvePluginWebProviders>[0]) =>
          mode === "sync"
            ? resolvePluginWebProviders(params, deps)
            : resolvePluginWebProvidersAsync(params, deps);

        await withPluginRuntimeGenerationRegistryScope(generationRegistry, async () => {
          const listed = await resolve({ config: caller, includeUnloadedCandidates: true });
          const explicit = await resolve({
            config: caller,
            onlyPluginIds: ["first-search"],
            providerId: "shared-search",
          });
          expect(listed).toEqual(expected);
          expect(explicit).toEqual(expected);
        });
        expect(loadedPluginScopes()).toEqual(loads);
      },
    );
  });

  it("loads only declared lazy search IDs while keeping prepared legacy providers", () => {
    const generationRegistry = createEmptyPluginRegistry();
    generationRegistry.plugins.push(pluginRecord("legacy-search", "loaded"));
    generationRegistry.webSearchProviders.push(searchEntry("legacy-search"));
    commitGeneration(
      generationRegistry,
      { "legacy-search": true, "config-only": true, partial: true },
      { "legacy-search": [], "config-only": [], partial: ["decl-search"] },
    );
    mocks.loadOpenClawPlugins.mockImplementation(
      ({ onlyPluginIds }: { onlyPluginIds: string[] }) => {
        const registry = createEmptyPluginRegistry();
        for (const id of onlyPluginIds) {
          registry.plugins.push(pluginRecord(id, "loaded"));
          for (const providerId of id === "partial"
            ? ["decl-search", "extra-search"]
            : ["config-search"]) {
            registry.webSearchProviders.push(searchEntry(id, providerId));
          }
        }
        return registry;
      },
    );
    const deps = resolution({
      resolveCandidatePluginIds: ({ onlyPluginIds }) =>
        onlyPluginIds ? [...onlyPluginIds] : ["config-only", "legacy-search", "partial"],
      mapRegistryProviders: listEntries,
    });

    withPluginRuntimeGenerationRegistryScope(generationRegistry, () => {
      expect(
        resolvePluginWebProviders({ config: {}, includeUnloadedCandidates: true }, deps),
      ).toEqual(["legacy-search:legacy-search", "partial:decl-search"]);
      expect(loadedPluginScopes()).toEqual([["partial"]]);
      expect(
        resolvePluginWebProviders(
          { config: {}, onlyPluginIds: ["partial"], providerId: "decl-search" },
          deps,
        ),
      ).toEqual(["partial:decl-search"]);
      expect(
        resolvePluginWebProviders(
          { config: {}, onlyPluginIds: ["partial"], providerId: "extra-search" },
          deps,
        ),
      ).toEqual([]);
      expect(loadedPluginScopes()).toEqual([["partial"], ["partial"]]);
    });
  });

  it.each([
    {
      label: "lazy first omits, lazy second registers",
      caller: {},
      prepared: [],
      firstRegisters: false,
      listed: ["first:only-search", "legacy-search:legacy-search"],
      shared: [],
      loaded: ["first"],
    },
    {
      label: "lazy first omits, prepared second registers",
      caller: {},
      prepared: ["second"],
      firstRegisters: false,
      listed: ["first:only-search", "legacy-search:legacy-search"],
      shared: [],
      loaded: ["first"],
    },
    {
      label: "lazy first registers",
      caller: {},
      prepared: [],
      firstRegisters: true,
      listed: ["first:only-search", "first:shared-search", "legacy-search:legacy-search"],
      shared: ["first:shared-search"],
      loaded: ["first"],
    },
    {
      label: "first excluded by caller",
      caller: { plugins: { deny: ["first"] } },
      prepared: [],
      firstRegisters: true,
      listed: ["legacy-search:legacy-search", "second:shared-search"],
      shared: ["second:shared-search"],
      loaded: ["second"],
    },
  ])(
    "lists and selects one manifest-order owner per declared ID: $label",
    async ({ caller, prepared, firstRegisters, listed, shared, loaded }) => {
      const callerConfig: OpenClawConfig = caller;
      const generationRegistry = createEmptyPluginRegistry();
      generationRegistry.plugins.push(pluginRecord("legacy-search", "loaded"));
      generationRegistry.webSearchProviders.push(searchEntry("legacy-search"));
      for (const id of prepared) {
        generationRegistry.plugins.push(pluginRecord(id, "loaded"));
        generationRegistry.webSearchProviders.push(searchEntry(id, "shared-search"));
      }
      commitGeneration(
        generationRegistry,
        { "legacy-search": true, first: true, second: true },
        {
          "legacy-search": [],
          first: ["shared-search", "only-search"],
          second: ["shared-search"],
        },
      );
      const build = (onlyPluginIds: readonly string[]) => {
        const registry = createEmptyPluginRegistry();
        for (const id of onlyPluginIds) {
          registry.plugins.push(pluginRecord(id, "loaded"));
          if (id === "first") {
            registry.webSearchProviders.push(searchEntry(id, "only-search"));
          }
          if (id === "second" || firstRegisters) {
            registry.webSearchProviders.push(searchEntry(id, "shared-search"));
          }
        }
        return registry;
      };
      mocks.loadOpenClawPlugins.mockImplementation(
        ({ onlyPluginIds }: { onlyPluginIds: string[] }) => build(onlyPluginIds),
      );
      mocks.loadOpenClawPluginsAsync.mockImplementation(
        async ({ onlyPluginIds }: { onlyPluginIds: string[] }) => build(onlyPluginIds),
      );
      const deps = callerSearchResolution(callerConfig, ["first", "legacy-search", "second"]);

      await withPluginRuntimeGenerationRegistryScope(generationRegistry, async () => {
        for (const resolve of [resolvePluginWebProviders, resolvePluginWebProvidersAsync]) {
          const all = await resolve(
            { config: callerConfig, includeUnloadedCandidates: true },
            deps,
          );
          expect(all.toSorted()).toEqual(listed);
          expect(
            await resolve(
              { config: callerConfig, onlyPluginIds: ["first"], providerId: "shared-search" },
              deps,
            ),
          ).toEqual(shared);
          expect(await resolve({ config: callerConfig }, deps)).toContain(
            "legacy-search:legacy-search",
          );
        }
      });
      const loads = [
        ...mocks.loadOpenClawPlugins.mock.calls,
        ...mocks.loadOpenClawPluginsAsync.mock.calls,
      ].map(([options]) => requireRecord(options).onlyPluginIds);
      expect([...new Set(loads.flat())]).toEqual(loaded);
    },
  );

  it.each<{
    label: string;
    first: PluginRecord["status"];
    firstEntry: boolean;
    secondPrepared: boolean;
    caller: OpenClawConfig;
    expected: string[];
    loaded: string[];
  }>([
    {
      label: "loaded first omits, lazy second",
      first: "loaded",
      firstEntry: false,
      secondPrepared: false,
      caller: {},
      expected: [],
      loaded: [],
    },
    {
      label: "loaded first omits, prepared second",
      first: "loaded",
      firstEntry: false,
      secondPrepared: true,
      caller: {},
      expected: [],
      loaded: [],
    },
    {
      label: "failed first with partial entry, lazy second",
      first: "error",
      firstEntry: true,
      secondPrepared: false,
      caller: {},
      expected: [],
      loaded: [],
    },
    {
      label: "failed first, prepared second",
      first: "error",
      firstEntry: false,
      secondPrepared: true,
      caller: {},
      expected: [],
      loaded: [],
    },
    {
      label: "disabled first, lazy second",
      first: "disabled",
      firstEntry: false,
      secondPrepared: false,
      caller: {},
      expected: ["second:shared-search"],
      loaded: ["second"],
    },
    {
      label: "disabled first, prepared second",
      first: "disabled",
      firstEntry: false,
      secondPrepared: true,
      caller: {},
      expected: ["second:shared-search"],
      loaded: [],
    },
    {
      label: "caller-excluded loaded first, lazy second",
      first: "loaded",
      firstEntry: true,
      secondPrepared: false,
      caller: { plugins: { deny: ["first"] } },
      expected: ["second:shared-search"],
      loaded: ["second"],
    },
    {
      label: "loaded first registers, lazy second",
      first: "loaded",
      firstEntry: true,
      secondPrepared: false,
      caller: {},
      expected: ["first:shared-search"],
      loaded: [],
    },
  ])(
    "keeps a recorded first owner terminal for its declared ID: $label",
    async ({ first, firstEntry, secondPrepared, caller: callerConfig, expected, loaded }) => {
      const generationRegistry = createEmptyPluginRegistry();
      generationRegistry.plugins.push(pluginRecord("first", first));
      if (firstEntry) {
        generationRegistry.webSearchProviders.push(searchEntry("first", "shared-search"));
      }
      if (secondPrepared) {
        generationRegistry.plugins.push(pluginRecord("second", "loaded"));
        generationRegistry.webSearchProviders.push(searchEntry("second", "shared-search"));
      }
      commitGeneration(
        generationRegistry,
        { first: first !== "disabled", second: true },
        { first: ["shared-search"], second: ["shared-search"] },
      );
      loadSearchPlugins(() => "shared-search");
      mocks.loadOpenClawPluginsAsync.mockImplementation(async (options: unknown) =>
        mocks.loadOpenClawPlugins(options),
      );
      const deps = callerSearchResolution(callerConfig, ["first", "second"]);

      await withPluginRuntimeGenerationRegistryScope(generationRegistry, async () => {
        for (const resolve of [resolvePluginWebProviders, resolvePluginWebProvidersAsync]) {
          expect(
            await resolve({ config: callerConfig, includeUnloadedCandidates: true }, deps),
          ).toEqual(expected);
          expect(
            await resolve(
              { config: callerConfig, onlyPluginIds: ["first"], providerId: "shared-search" },
              deps,
            ),
          ).toEqual(expected);
        }
      });
      expect([
        ...new Set(
          mocks.loadOpenClawPlugins.mock.calls.flatMap(
            ([options]) => requireRecord(options).onlyPluginIds,
          ),
        ),
      ]).toEqual(loaded);
    },
  );

  it("applies the caller allowlist to a registered alternate owner", () => {
    const caller: OpenClawConfig = { plugins: { allow: ["lazy-search"] } };
    const generationRegistry = preparedSearchRegistry({
      "lazy-search": false,
      "prepared-search": true,
    });
    const deps = callerSearchResolution(caller, ["lazy-search", "prepared-search"]);

    withPluginRuntimeGenerationRegistryScope(generationRegistry, () => {
      expect(
        resolvePluginWebProviders({ config: caller, includeUnloadedCandidates: true }, deps),
      ).toEqual([]);
      expect(
        resolvePluginWebProviders(
          { config: caller, onlyPluginIds: ["lazy-search"], providerId: "shared-search" },
          deps,
        ),
      ).toEqual([]);
    });
    expect(mocks.loadOpenClawPlugins).not.toHaveBeenCalled();
  });

  it.each([
    ["off-search", { "off-search": false, "on-search": true }],
    ["on-search", { "on-search": true, "off-search": false }],
  ])(
    "selects the first enabled owner of a requested provider (first manifest owner %s)",
    (firstOwner, entries) => {
      const generationRegistry = createEmptyPluginRegistry();
      generationRegistry.plugins.push(pluginRecord("pinned-broker", "loaded"));
      commitGeneration(
        generationRegistry,
        { ...entries, "pinned-broker": true, unrelated: true },
        { "off-search": ["shared-search"], "on-search": ["shared-search"] },
      );
      loadSearchPlugins((id) => (id === "unrelated" ? id : "shared-search"));
      const deps = resolution({
        resolveCandidatePluginIds: ({ onlyPluginIds }) =>
          onlyPluginIds ? [...onlyPluginIds] : ["off-search", "on-search", "unrelated"],
        mapRegistryProviders: listEntries,
      });

      withPluginRuntimeGenerationRegistryScope(generationRegistry, () => {
        expect(
          resolvePluginWebProviders(
            { config: {}, onlyPluginIds: [firstOwner], providerId: "shared-search" },
            deps,
          ),
        ).toEqual(["on-search:shared-search"]);
        expect(loadedPluginScopes()).toEqual([["on-search"]]);
      });
    },
  );

  it("applies the caller allowlist to prepared owners of a requested provider", () => {
    const generationRegistry = preparedSearchRegistry({
      "prepared-search": true,
      "lazy-search": true,
    });
    const allowLazy = { plugins: { allow: ["lazy-search"] } };
    const deps = callerSearchResolution(allowLazy, ["prepared-search", "lazy-search"]);

    withPluginRuntimeGenerationRegistryScope(generationRegistry, () => {
      expect(
        resolvePluginWebProviders({ config: allowLazy, includeUnloadedCandidates: true }, deps),
      ).toEqual(["lazy-search:shared-search"]);
      expect(
        resolvePluginWebProviders(
          { config: allowLazy, onlyPluginIds: ["prepared-search"], providerId: "shared-search" },
          deps,
        ),
      ).toEqual(["lazy-search:shared-search"]);
    });
  });

  it("registers supplements with the committed load context and honors restrictive callers", () => {
    const generationRegistry = createEmptyPluginRegistry();
    generationRegistry.plugins.push(pluginRecord("pinned-broker", "loaded"));
    const committedConfig = commitGeneration(generationRegistry, {
      "pinned-broker": true,
      "search-a": true,
      "search-b": true,
    });
    loadSearchPlugins();
    const staleConfig = { plugins: { allow: ["pinned-broker", "search-a"] } };
    const deps = callerSearchResolution(staleConfig, ["pinned-broker", "search-a", "search-b"]);

    withPluginRuntimeGenerationRegistryScope(generationRegistry, () => {
      expect(
        resolvePluginWebProviders({ config: staleConfig, includeUnloadedCandidates: true }, deps),
      ).toEqual(["search-a:search-a"]);
    });
    expect(mocks.loadOpenClawPlugins).toHaveBeenCalledOnce();
    const options = requireRecord(mocks.loadOpenClawPlugins.mock.calls[0]?.[0]);
    expect(requireRecord(options.values).config).toBe(committedConfig);
    expect(options).toMatchObject({ cache: true, activate: false, onlyPluginIds: ["search-a"] });
  });

  it.each<[string, OpenClawConfig, string[], number]>([
    ["no caller restriction", {}, ["search-a:search-a", "search-b:search-b"], 2],
    ["caller deny", { plugins: { deny: ["search-b"] } }, ["search-a:search-a"], 1],
    [
      "caller disable",
      { plugins: { entries: { "search-b": { enabled: false } } } },
      ["search-a:search-a"],
      1,
    ],
  ])(
    "applies the %s to lazy owners in listing and explicit search",
    (_label, caller, listed, loads) => {
      const generationRegistry = createEmptyPluginRegistry();
      generationRegistry.plugins.push(pluginRecord("pinned-broker", "loaded"));
      commitGeneration(generationRegistry, {
        "pinned-broker": true,
        "search-a": true,
        "search-b": true,
      });
      loadSearchPlugins();
      const deps = callerSearchResolution(caller, ["search-a", "search-b"]);

      withPluginRuntimeGenerationRegistryScope(generationRegistry, () => {
        expect(
          resolvePluginWebProviders({ config: caller, includeUnloadedCandidates: true }, deps),
        ).toEqual(listed);
        expect(
          resolvePluginWebProviders(
            { config: caller, onlyPluginIds: ["search-b"], providerId: "search-b" },
            deps,
          ),
        ).toEqual(loads === 2 ? ["search-b:search-b"] : []);
      });
      expect(loadedPluginScopes()).toEqual(
        loads === 2 ? [["search-a"], ["search-b"], ["search-b"]] : [["search-a"]],
      );
    },
  );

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

  it("serves ordinary setup reads from bundled public artifacts", () => {
    const resolveBundledPublicArtifactProviders = vi.fn(() => ["artifact"]);
    const mapRegistryProviders = vi.fn(() => []);
    const deps = resolution({ mapRegistryProviders, resolveBundledPublicArtifactProviders });
    const resolveActivation = vi.spyOn(deps, "resolveBundledResolutionConfig");
    const providers = resolvePluginWebProviders({ config: {}, mode: "setup" }, deps);

    expect(providers).toEqual(["artifact"]);
    expect(resolveBundledPublicArtifactProviders).toHaveBeenCalledWith(
      expect.objectContaining({ onlyPluginIds: ["brave"] }),
    );
    expect(resolveActivation).not.toHaveBeenCalled();
    expect(mocks.loadOpenClawPlugins).not.toHaveBeenCalled();
  });

  it("returns an empty bundled artifact result without activating or loading plugins", () => {
    const resolveBundledPublicArtifactProviders = vi.fn(() => []);
    const mapRegistryProviders = vi.fn(() => []);
    const deps = resolution({ mapRegistryProviders, resolveBundledPublicArtifactProviders });
    const resolveActivation = vi.spyOn(deps, "resolveBundledResolutionConfig");

    const providers = resolvePluginWebProviders({ config: {}, mode: "setup" }, deps);

    expect(providers).toEqual([]);
    expect(resolveActivation).not.toHaveBeenCalled();
    expect(mocks.loadOpenClawPlugins).not.toHaveBeenCalled();
  });

  it("loads restart inspection reads in an independent plugin scope", () => {
    const mapRegistryProviders = vi.fn(() => ["provider"]);
    const loadedRegistry = createEmptyPluginRegistry();
    mocks.loadOpenClawPlugins.mockReturnValue(loadedRegistry);

    const providers = resolvePluginWebProviders(
      { config: {}, mode: "inspection" },
      resolution({ mapRegistryProviders }),
    );

    expect(providers).toEqual(["provider"]);
    expect(mocks.loadOpenClawPlugins).toHaveBeenCalledWith(
      expect.objectContaining({ activate: false }),
    );
    expect(mapRegistryProviders).toHaveBeenCalledWith({
      registry: loadedRegistry,
      onlyPluginIds: ["brave"],
    });
  });

  it("skips public artifacts during restart inspection", () => {
    const resolveBundledPublicArtifactProviders = vi.fn(() => ["artifact"]);
    const mapRegistryProviders = vi.fn(() => ["provider"]);
    const loadedRegistry = createEmptyPluginRegistry();
    mocks.loadOpenClawPlugins.mockReturnValue(loadedRegistry);

    const providers = resolvePluginWebProviders(
      { config: {}, mode: "inspection", onlyPluginIds: ["brave"] },
      resolution({ mapRegistryProviders, resolveBundledPublicArtifactProviders }),
    );

    expect(providers).toEqual(["provider"]);
    expect(resolveBundledPublicArtifactProviders).not.toHaveBeenCalled();
  });

  it("lets the loader enforce activation for an unapproved workspace provider", () => {
    const loadedRegistry = createEmptyPluginRegistry();
    const manifestRecords = [
      createPluginManifestRecordFixture({
        id: "workspace-provider",
        origin: "workspace",
        contracts: { webSearchProviders: ["workspace-provider"] },
      }),
    ];
    const resolveCandidatePluginIds = vi.fn(() => ["workspace-provider"]);
    const mapRegistryProviders = vi.fn(() => ["provider"]);
    mocks.loadOpenClawPlugins.mockReturnValue(loadedRegistry);

    const providers = resolvePluginWebProviders(
      { config: {}, mode: "inspection", manifestRecords },
      resolution({
        resolveCandidatePluginIds,
        mapRegistryProviders,
        resolveBundledPublicArtifactProviders: () => null,
      }),
    );

    expect(providers).toEqual(["provider"]);
    expect(loadedPluginScopes()).toEqual([["workspace-provider"]]);
    expect(requireRecord(mocks.loadOpenClawPlugins.mock.calls[0]?.[0]).values).toMatchObject({
      config: {},
    });
    expect(resolveCandidatePluginIds).toHaveBeenCalledWith(
      expect.objectContaining({ manifestRecords }),
    );
  });

  it("preserves unrestricted provider discovery during restart inspection", () => {
    const loadedRegistry = createEmptyPluginRegistry();
    const resolveCandidatePluginIds = vi.fn(() => undefined);
    const mapRegistryProviders = vi.fn(() => ["provider"]);
    mocks.loadOpenClawPlugins.mockReturnValue(loadedRegistry);

    const providers = resolvePluginWebProviders(
      { config: {}, mode: "inspection" },
      resolution({ resolveCandidatePluginIds, mapRegistryProviders }),
    );

    expect(providers).toEqual(["provider"]);
    expect(loadedPluginScopes()).toEqual([undefined]);
    expect(resolveCandidatePluginIds).toHaveBeenCalledWith(
      expect.objectContaining({ onlyPluginIds: undefined }),
    );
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
