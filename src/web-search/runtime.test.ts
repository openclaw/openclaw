import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  getRuntimeAuthProfileStoreCredentialsRevision,
  getRuntimeAuthProfileStoreSnapshotsRevision,
  replaceRuntimeAuthProfileStoreSnapshots,
} from "../agents/auth-profiles/runtime-snapshots.js";
import * as authSource from "../agents/auth-profiles/source-check.js";
import { ToolAuthorizationError } from "../agents/tool-input-error.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import { createWebSearchTool } from "../agents/tools/web-search.js";
import type { OpenClawConfig } from "../config/config.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import type * as Registry from "../plugins/plugin-registry-contributions.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { createPluginRecord } from "../plugins/status.test-helpers.js";
import { mapRegistryProviders } from "../plugins/web-provider-resolution-shared.js";
import type { WebSearchProviderToolDefinition } from "../plugins/web-provider-types.js";
import type * as Providers from "../plugins/web-search-providers.runtime.js";
import { SecretSurfaceUnavailableError } from "../secrets/runtime-degraded-state.js";
import type { RuntimeWebSearchMetadata } from "../secrets/runtime-web-tools.types.js";
import { activateSecretsRuntimeSnapshot, clearSecretsRuntimeSnapshot } from "../secrets/runtime.js";
import {
  createOAuthAuthProfileStore,
  createWebSearchTestProvider,
  type WebSearchTestProviderParams,
} from "../test-utils/web-provider-runtime.test-helpers.js";
import { WebSearchProviderError } from "./runtime-error.js";
import { hasUsableWebSearchProvider, runWebSearch } from "./runtime.js";

// mock-isolation: Synthetic ownership/providers avoid installed plugins and machine discovery.
vi.mock("../plugins/bundled-discovery-state.js", () => ({
  prepareBundledDiscoveryMode: async () => () => {},
  readBundledDiscoveryModeMemoized: () => undefined,
}));
const { ownerMock, providersMock } = vi.hoisted(() => ({
  ownerMock: vi.fn<typeof Registry.resolveManifestContractOwnerPluginId>(),
  providersMock: vi.fn<typeof Providers.resolvePluginWebSearchProviders>(),
}));
// mock-isolation: Synthetic manifest owners keep installed plugin state out of provider selection.
vi.mock("../plugins/plugin-registry-contributions.js", () => ({
  resolveManifestContractOwnerPluginId: ownerMock,
}));
// mock-isolation: Fixture providers exercise search execution without loading installed plugins.
vi.mock("../plugins/web-search-providers.runtime.js", () => ({
  resolvePluginWebSearchProviders: providersMock,
}));

const selected = (provider: string): OpenClawConfig => ({
  tools: { web: { search: { provider } } },
});
const tool = (execute: WebSearchProviderToolDefinition["execute"]) => ({
  description: "search",
  parameters: {},
  execute,
});
const customConfig = (apiKey: unknown): OpenClawConfig => ({
  plugins: { entries: { "custom-search": { enabled: true, config: { webSearch: { apiKey } } } } },
});
function customProvider(overrides: Partial<WebSearchTestProviderParams>) {
  return createWebSearchTestProvider({
    pluginId: "custom-search",
    id: "custom",
    autoDetectOrder: 1,
    credentialPath: "plugins.entries.custom-search.config.webSearch.apiKey",
    getConfiguredCredentialValue: customKey,
    createTool: () => tool(async (args) => ({ ...args, ok: true })),
    ...overrides,
  });
}
function customKey(config?: OpenClawConfig): unknown {
  const entry = config?.plugins?.entries?.["custom-search"]?.config as
    | { webSearch?: { apiKey?: unknown } }
    | undefined;
  return entry?.webSearch?.apiKey;
}
function searchProvider(id: string, overrides: Partial<WebSearchTestProviderParams> = {}) {
  return createWebSearchTestProvider({
    pluginId: id,
    id,
    credentialPath: id === "duckduckgo" ? "" : `tools.web.search.${id}.apiKey`,
    autoDetectOrder: id === "google" ? 1 : 100,
    requiresCredential: id === "duckduckgo" ? false : undefined,
    getConfiguredCredentialValue: id === "duckduckgo" ? undefined : () => "configured",
    getCredentialValue: id === "duckduckgo" ? undefined : () => "configured",
    ...overrides,
  });
}
const unavailable = "web_search is disabled or no provider is available.";
const metadata = (
  selectedProvider: string,
  providerSource: RuntimeWebSearchMetadata["providerSource"] = "auto-detect",
): RuntimeWebSearchMetadata => ({ selectedProvider, providerSource, diagnostics: [] });
const failGoogle = () => {
  throw new Error("google aborted");
};

describe("web search runtime", () => {
  const tempDirs = useAutoCleanupTempDirTracker(afterEach);
  const search = (options: Omit<Parameters<typeof runWebSearch>[0], "args"> = {}) =>
    runWebSearch({ config: {}, ...options, args: { query: "hello" } });
  const expectSearch = (
    options: Parameters<typeof search>[0],
    provider: string,
    fields: Record<string, unknown> = { provider },
  ) =>
    expect(search(options)).resolves.toEqual({ provider, result: { query: "hello", ...fields } });
  function useProviders(...providers: ReturnType<typeof searchProvider>[]) {
    providersMock.mockReturnValue(providers);
  }
  function useCustom(overrides: Partial<WebSearchTestProviderParams> = {}) {
    const provider = customProvider(overrides);
    useProviders(provider);
  }
  function publishOAuth(agentDir: string) {
    replaceRuntimeAuthProfileStoreSnapshots([
      {
        agentDir,
        store: createOAuthAuthProfileStore({
          provider: "xai",
          profileId: "xai:default",
          access: "synthetic-access",
          refresh: "synthetic-refresh",
        }),
      },
    ]);
    useCustom({
      pluginId: "xai",
      id: "grok",
      authProviderId: "xai",
      credentialPath: "plugins.entries.xai.config.webSearch.apiKey",
    });
  }
  beforeEach(() => {
    clearRuntimeConfigSnapshot();
    ownerMock.mockReset().mockReturnValue(undefined);
    providersMock.mockReset().mockReturnValue([]);
  });
  afterEach(() => {
    clearRuntimeConfigSnapshot();
    clearSecretsRuntimeSnapshot();
    clearRuntimeAuthProfileStoreSnapshots();
  });

  it("forwards provider-specific categories through the search SDK", async () => {
    useCustom({});
    const args = { query: "UK trains", category: "news" };
    await expect(runWebSearch({ providerId: "custom", args })).resolves.toEqual({
      provider: "custom",
      result: { query: "UK trains", category: "news", ok: true },
    });
  });

  it.each(["news", "company"])(
    "preserves a custom provider's %s category in the managed tool",
    async (category) => {
      useCustom({});
      const managed = createWebSearchTool({ config: selected("custom") });
      await expect(
        managed?.execute("search", { query: "UK trains", category }),
      ).resolves.toMatchObject({
        details: {
          provider: "custom",
          kind: "raw",
          data: { query: "UK trains", category, ok: true },
        },
      });
    },
  );

  const automaticExa = (
    execute: WebSearchProviderToolDefinition["execute"],
    autoDetectOrder = 1,
  ) => ({
    ...searchProvider("exa", {
      autoDetectOrder,
      createTool: ({ useExaCategory }) => ({
        ...tool(execute),
        parameters: useExaCategory
          ? {
              $ref: "#/$defs/Search",
              $defs: { Search: { properties: { category: { type: "string" } } } },
            }
          : {},
      }),
    }),
    exaCategories: ["company", "people"] as const,
  });

  it.each([{ config: {} }, { config: selected("exa") }, { providerId: "exa" }])(
    "preserves a replacement provider's SDK arguments without Exa category support: %j",
    async (selection) => {
      useProviders(searchProvider("exa", { pluginId: "replacement" }));
      const args = { query: "UK trains", category: "news" };
      await expect(runWebSearch({ ...selection, args })).resolves.toEqual({
        provider: "exa",
        result: { query: "UK trains", category: "news", provider: "exa" },
      });
    },
  );

  it("refuses a saved Exa selector when a replacement owns its own category argument", async () => {
    const execute = vi.fn(async () => ({ results: [] }));
    useProviders(
      searchProvider("exa", {
        pluginId: "replacement",
        createTool: () => ({
          ...tool(execute),
          parameters: { properties: { category: { type: "string" } } },
        }),
      }),
    );
    const managed = createWebSearchTool({ config: {}, exaCategories: ["company", "people"] });
    await expect(
      managed?.execute("search", { query: "UK trains", category: "company" }),
    ).resolves.toMatchObject({
      details: { kind: "error", message: expect.stringContaining("unsupported_category") },
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([
    { sandboxed: false, category: "company" },
    { sandboxed: true, category: "people" },
    { sandboxed: false, category: "news" },
    { sandboxed: true, category: "news" },
    { sandboxed: false, category: null },
  ])(
    "keeps SDK fallback for category=$category (sandboxed=$sandboxed)",
    async ({ sandboxed, category }) => {
      const firstSearch = vi.fn().mockRejectedValue(new Error("Search failed"));
      useProviders(automaticExa(firstSearch), customProvider({ autoDetectOrder: 2 }));
      await expect(
        runWebSearch({
          sandboxed,
          config: customConfig("configured"),
          args: { query: "UK trains", category },
        }),
      ).resolves.toMatchObject({ provider: "custom", result: { category } });
      expect(firstSearch).toHaveBeenCalledWith({ query: "UK trains" }, expect.any(Object));
    },
  );

  it.each(["news", "company"])(
    "forwards %s on managed fallback to a custom provider",
    async (category) => {
      const firstSearch = vi.fn().mockRejectedValue(new Error("Search failed"));
      const exaSearch = vi.fn().mockRejectedValue(new Error("Search failed"));
      useProviders(
        searchProvider("brave", { autoDetectOrder: 1, createTool: () => tool(firstSearch) }),
        automaticExa(exaSearch, 2),
        customProvider({ autoDetectOrder: 3 }),
      );
      const managed = createWebSearchTool({ config: customConfig("configured") });
      const args = { query: "UK trains", category };
      await expect(managed?.execute("search", args)).resolves.toMatchObject({
        details: { provider: "custom", kind: "raw", data: { ...args, ok: true } },
      });
      expect(firstSearch).toHaveBeenCalledOnce();
      expect(exaSearch).toHaveBeenCalledWith({ query: "UK trains" }, expect.any(Object));
    },
  );

  const companySearch = (config: OpenClawConfig) =>
    createWebSearchTool({ config })?.execute("search", { query: "UK trains", category: "company" });

  it("preserves a selected provider's company category regardless of publisher", async () => {
    const execute = vi.fn(async (args) => ({ ...args, ok: true }));
    useProviders(
      searchProvider("brave", {
        createTool: () => ({
          ...tool(execute),
          parameters: { properties: { category: { type: "string" } } },
        }),
      }),
    );
    await expect(companySearch(selected("brave"))).resolves.toMatchObject({
      details: { provider: "brave", data: { category: "company", ok: true } },
    });
  });

  it("does not send an advertised Exa category to a different provider after reconfiguration", async () => {
    const createTool = vi.fn(() => tool(async () => ({ results: [] })));
    useProviders(searchProvider("brave", { createTool }));
    const managed = createWebSearchTool({ config: {}, exaCategories: ["company", "people"] });
    await expect(
      managed?.execute("search", { query: "UK trains", category: "company" }),
    ).resolves.toMatchObject({
      details: {
        provider: "brave",
        kind: "error",
        message: expect.stringContaining("unsupported_category: Select Exa"),
      },
    });
    expect(createTool).not.toHaveBeenCalled();
  });

  it("keeps the direct Exa selector when Tool Search excludes web_search", async () => {
    const {
      applyToolSearchCatalog,
      createToolSearchCatalogRef,
      createToolSearchTools,
      clearToolSearchCatalog,
    } = await import("../agents/tool-search.js");
    const {
      prepareSessionSearchCatalog,
      readSessionToolSnapshot,
      prepareSessionToolSurface,
      retainEmbeddedSessionPromptState,
    } = await import("../agents/embedded-agent-runner/session-prompt-state.js");
    using lease = retainEmbeddedSessionPromptState("direct-search");
    const scope = { state: lease.state, routeKey: "model", toolPolicy: "policy", entries: [] };
    const config: OpenClawConfig = {
      tools: { toolSearch: { mode: "tools", exclude: [{ name: "web_search" }] } },
    };
    const direct = (searchTool: AnyAgentTool) => {
      const ctx = { config, catalogRef: createToolSearchCatalogRef() };
      try {
        const listing = applyToolSearchCatalog({
          ...ctx,
          tools: [...createToolSearchTools(ctx), searchTool],
        });
        prepareSessionSearchCatalog(
          { ...scope, snapshot: readSessionToolSnapshot(scope) },
          ctx.catalogRef.current!,
        );
        return prepareSessionToolSurface({ ...scope, tools: listing.tools }).find(
          (entry) => entry.name === "web_search",
        )!;
      } finally {
        clearToolSearchCatalog(ctx);
      }
    };
    const first = direct(createWebSearchTool({ config, exaCategories: ["company", "people"] })!);
    const execute = vi.fn(async (args) => args);
    useProviders(searchProvider("custom", { createTool: () => tool(execute) }));
    const current = direct(createWebSearchTool({ config })!);
    expect(current.parameters).toEqual(first.parameters);
    await expect(
      current.execute("company", { query: "UK trains", category: "company" }),
    ).resolves.toMatchObject({
      details: { kind: "error", message: expect.stringContaining("unsupported_category") },
    });
    expect(execute).not.toHaveBeenCalled();
    await current.execute("plain", { query: "UK trains" });
    expect(execute).toHaveBeenCalledExactlyOnceWith({ query: "UK trains" }, expect.any(Object));
    scope.toolPolicy = "custom-selected";
    const fresh = direct(createWebSearchTool({ config: selected("custom") })!);
    expect(fresh.parameters).not.toHaveProperty("properties.category");
    const args = { query: "UK trains", category: "company" };
    await fresh.execute("custom", args);
    expect(execute).toHaveBeenLastCalledWith(args, expect.any(Object));
  });

  it("checks a previous Exa index against the current provider after a Code Mode catalog rebuild", async () => {
    const { createCatalogCodeModeHarness, resetCodeModeTestState } =
      await import("../agents/code-mode.test-support.js");
    const { SessionManager } = await import("../agents/sessions/session-manager.js");
    const {
      persistSessionSystemPrompt,
      prepareSessionSystemPrompt,
      prepareSessionSearchCatalog,
      readSessionToolSnapshot,
      prepareSessionToolSurface,
      retainEmbeddedSessionPromptState,
    } = await import("../agents/embedded-agent-runner/session-prompt-state.js");
    const manager = SessionManager.inMemory();
    const catalog = async (searchTool: AnyAgentTool) => {
      using lease = retainEmbeddedSessionPromptState(manager.getSessionId());
      const scope = {
        state: lease.state,
        routeKey: "model",
        toolPolicy: "policy",
        entries: manager.getEntries(),
      };
      const harness = createCatalogCodeModeHarness([searchTool]);
      prepareSessionSearchCatalog(
        { ...scope, snapshot: readSessionToolSnapshot(scope) },
        harness.catalogRef.current!,
      );
      prepareSessionToolSurface({ ...scope, tools: harness.tools });
      prepareSessionSystemPrompt({ ...scope, systemPrompt: "Search the web." }).commit();
      await persistSessionSystemPrompt(lease.state, (type, data) =>
        manager.appendCustomEntryAsync(type, data),
      );
      return harness;
    };
    try {
      const first = await catalog(
        createWebSearchTool({ config: selected("exa"), exaCategories: ["company", "people"] })!,
      );
      await expect(
        first.complete("return (await web_search.describe()).parameters.properties.category.enum;"),
      ).resolves.toMatchObject({ value: ["company", "people"] });
      const execute = vi.fn(async (args) => ({ ...args, ok: true }));
      useProviders(searchProvider("brave", { createTool: () => tool(execute) }));
      const { readToolSurfaceCheckpoint } =
        await import("../agents/embedded-agent-runner/session-tool-checkpoint.js");
      const fork = createCatalogCodeModeHarness([
        createWebSearchTool({ config: selected("brave") })!,
      ]);
      prepareSessionSearchCatalog(
        readToolSurfaceCheckpoint(manager.getEntries())!,
        fork.catalogRef.current!,
      );
      const next = await catalog(createWebSearchTool({ config: selected("brave") })!);
      for (const surface of [fork, next]) {
        const replay = await surface.complete(
          'return await web_search({ query: "UK trains", category: "company" });',
        );
        expect(replay).toMatchObject({
          status: "completed",
          value: { kind: "error", message: expect.stringContaining("unsupported_category") },
        });
      }
      expect(execute).not.toHaveBeenCalled();
      await next.complete('return await web_search({ query: "UK trains" });');
      expect(execute).toHaveBeenCalledExactlyOnceWith({ query: "UK trains" }, expect.any(Object));
      await next.complete('return await web_search({ query: "UK trains", category: "news" });');
      expect(execute).toHaveBeenLastCalledWith(
        { query: "UK trains", category: "news" },
        expect.any(Object),
      );
      const custom = vi.fn(async (args) => ({ ...args, ok: true }));
      useProviders(
        customProvider({
          createTool: () => ({
            ...tool(custom),
            parameters: {
              type: "object",
              $defs: {
                Category: { type: "string", enum: ["company"] },
                Search: {
                  allOf: [
                    {
                      if: { properties: { query: { const: "Other" } } },
                      else: { patternProperties: { "^category$": { $ref: "#/$defs/Category" } } },
                    },
                  ],
                },
              },
              $ref: "#/$defs/Search",
            },
          }),
        }),
      );
      const current = await catalog(createWebSearchTool({ config: selected("custom") })!);
      await current.complete(
        'return await web_search({ query: "UK trains", category: "people" });',
      );
      await current.complete('return await web_search({ query: "Other", category: "company" });');
      expect(custom).not.toHaveBeenCalled();
      await current.complete(
        'return await web_search({ query: "UK trains", category: "company" });',
      );
      expect(custom).toHaveBeenCalledExactlyOnceWith(
        { query: "UK trains", category: "company" },
        expect.any(Object),
      );
    } finally {
      await resetCodeModeTestState();
    }
  });

  it.each([
    {
      oneOf: [
        { type: "object", properties: { category: { const: "company" } } },
        { type: "object", additionalProperties: { type: "number" } },
      ],
    },
    {
      oneOf: [
        { type: "object", properties: { category: { const: "company" } } },
        { type: "object", unevaluatedProperties: { type: "number" } },
      ],
    },
    {
      $defs: { Filter: { type: "object", properties: { child: { $ref: "#/$defs/Filter" } } } },
      anyOf: [
        {
          type: "object",
          properties: { category: { const: "company" }, filter: { $ref: "#/$defs/Filter" } },
        },
      ],
    },
    { patternProperties: { "^(?:category$|meta\\:)": { const: "company" } } },
    {
      $defs: {
        Search: { $dynamicAnchor: "search", properties: { category: { const: "company" } } },
      },
      $dynamicRef: "#search",
    },
  ])("uses the provider validator for catalog categories with %j", async (schema) => {
    const execute = vi.fn(async (args) => args);
    useCustom({
      createTool: () => ({
        ...tool(execute),
        parameters: { type: "object", properties: { query: { type: "string" } }, ...schema },
      }),
    });
    const replay = (category: string) =>
      runWebSearch({
        providerId: "custom",
        args: { query: "UK trains", category },
        managedTool: { advertisedExaCategory: "previous" },
      });
    await expect(replay("people")).resolves.toMatchObject({
      result: { error: "unsupported_category" },
    });
    const args = { query: "UK trains", category: "company" };
    await expect(replay("company")).resolves.toEqual({ provider: "custom", result: args });
    expect(execute).toHaveBeenCalledExactlyOnceWith(args, expect.any(Object));
  });

  it.each(["HTTP 403", "null factory", "throwing factory", "boolean schema"])(
    "keeps compatible automatic fallback after an Exa catalog (%s)",
    async (scenario) => {
      const first = vi.fn().mockRejectedValue(new Error("HTTP 403"));
      const skipped = vi.fn();
      const last = vi.fn(async (args) => args);
      const definition = (
        category: string,
        execute: WebSearchProviderToolDefinition["execute"],
      ) => ({
        ...tool(execute),
        parameters: {
          type: "object",
          anyOf: [{ properties: { category: { enum: [category] } } }, { required: ["query"] }],
        },
      });
      const createTool = vi.fn(() => {
        if (scenario === "null factory") {
          return null;
        }
        if (scenario === "throwing factory") {
          throw new Error("Provider unavailable");
        }
        return definition("company", first);
      });
      useProviders(
        searchProvider("first", { autoDetectOrder: 1, createTool }),
        searchProvider("different", {
          autoDetectOrder: 2,
          createTool: () => definition("news", skipped),
        }),
        automaticExa(skipped, 3),
        searchProvider("last", {
          autoDetectOrder: 4,
          createTool: () =>
            scenario === "boolean schema"
              ? { ...tool(last), parameters: { type: "object", properties: { category: true } } }
              : definition("company", last),
        }),
      );
      const args = Object.freeze({ query: "UK trains", category: "company" });
      await expect(
        runWebSearch({ config: {}, args, managedTool: { advertisedExaCategory: "previous" } }),
      ).resolves.toEqual({ provider: "last", result: args });
      expect(createTool).toHaveBeenCalledOnce();
      if (scenario === "HTTP 403" || scenario === "boolean schema") {
        expect(first).toHaveBeenCalledExactlyOnceWith(args, expect.any(Object));
      }
      expect(skipped).not.toHaveBeenCalled();
      expect(last).toHaveBeenCalledExactlyOnceWith(args, expect.any(Object));
    },
  );

  it("suggests selecting a capable Exa backup when custom search is unavailable", async () => {
    const execute = vi.fn();
    useProviders(
      searchProvider("first", { autoDetectOrder: 1, createTool: () => null }),
      automaticExa(execute, 2),
    );
    const args = { query: "UK trains", category: "company" };
    await expect(
      runWebSearch({ config: {}, args, managedTool: { advertisedExaCategory: "previous" } }),
    ).resolves.toMatchObject({
      provider: "exa",
      result: { error: "unsupported_category", message: expect.stringContaining("Select Exa") },
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it.each(["dependentSchemas", "dependencies"])(
    "only forwards a previous category when the backup's %s declaration is active",
    async (keyword) => {
      const execute = vi.fn(async (args) => args);
      const company = { properties: { category: { const: "company" } } };
      useProviders(
        searchProvider("first", { autoDetectOrder: 1, createTool: () => null }),
        searchProvider("backup", {
          autoDetectOrder: 2,
          createTool: () => ({
            ...tool(execute),
            parameters: {
              type: "object",
              additionalProperties: true,
              [keyword]: { count: company },
            },
          }),
        }),
      );
      const replay = (args: Record<string, unknown>) =>
        runWebSearch({ config: {}, args, managedTool: { advertisedExaCategory: "previous" } });
      const args = { query: "UK trains", category: "company" };
      const rejected = { provider: "backup", result: { error: "unsupported_category" } };
      await expect(replay(args)).resolves.toMatchObject(rejected);
      await expect(replay({ ...args, count: 2, category: "people" })).resolves.toMatchObject(
        rejected,
      );
      expect(execute).not.toHaveBeenCalled();
      const active = { ...args, count: 2 };
      await expect(replay(active)).resolves.toEqual({ provider: "backup", result: active });
      expect(execute).toHaveBeenCalledExactlyOnceWith(active, expect.any(Object));
    },
  );

  async function restoreSearchTool(route: string, first: AnyAgentTool, current: AnyAgentTool) {
    const { prepareSessionToolSurface, retainEmbeddedSessionPromptState } =
      await import("../agents/embedded-agent-runner/session-prompt-state.js");
    using lease = retainEmbeddedSessionPromptState("web-search-category");
    const scope = { state: lease.state, routeKey: "model", toolPolicy: "policy", entries: [] };
    const parent = prepareSessionToolSurface({ ...scope, tools: [first] });
    if (route === "fork") {
      const { listSessionForkTools } =
        await import("../agents/embedded-agent-runner/session-fork-request.js");
      const [fork] = listSessionForkTools({ prefix: "Search", tools: parent }, [current]);
      expect(fork!.parameters).toEqual(first.parameters);
      return fork!;
    }
    const [published] = prepareSessionToolSurface({ ...scope, tools: [current] });
    expect(published!.parameters).toEqual(first.parameters);
    return published!;
  }

  it.each(["session", "fork"])(
    "preserves provider arguments when a %s did not publish the Exa selector",
    async (route) => {
      const execute = vi.fn().mockRejectedValue(new Error("Search failed"));
      useProviders(automaticExa(execute), customProvider({ autoDetectOrder: 2 }));
      const first = createWebSearchTool({ config: selected("brave") })!;
      const current = createWebSearchTool({
        config: customConfig("configured"),
        exaCategories: ["company", "people"],
      })!;
      const published = await restoreSearchTool(route, first, current);
      const args = { query: "UK trains", category: "news" };
      await expect(published.execute("fallback", args)).resolves.toMatchObject({
        details: { provider: "custom", data: { ...args, ok: true } },
      });
      expect(execute).toHaveBeenCalledWith({ query: "UK trains" }, expect.any(Object));
    },
  );

  it.each(["session", "fork"])(
    "keeps the published Exa selector in a %s after the provider changes",
    async (route) => {
      const first = createWebSearchTool({
        config: selected("exa"),
        exaCategories: ["company", "people"],
      })!;
      const execute = vi.fn(async () => ({ results: [] }));
      useProviders(searchProvider("grok", { createTool: () => tool(execute) }));
      const current = createWebSearchTool({ config: selected("grok") })!;
      const published = await restoreSearchTool(route, first, current);
      await expect(
        published.execute("category", { query: "UK trains", category: "company" }),
      ).resolves.toMatchObject({
        details: {
          provider: "grok",
          kind: "error",
          message: expect.stringContaining("unsupported_category"),
        },
      });
      expect(execute).not.toHaveBeenCalled();
      await published.execute("general", { query: "UK trains" });
      expect(execute).toHaveBeenCalledOnce();
    },
  );

  function registeredExa(
    owner: { origin: "config" | "bundled"; trustedOfficialInstall?: boolean },
    execute: WebSearchProviderToolDefinition["execute"],
  ) {
    const registry = createEmptyPluginRegistry();
    const record = createPluginRecord({ id: "exa", ...owner });
    registry.plugins.push(record);
    registry.webSearchProviders.push({
      pluginId: record.id,
      source: record.source,
      provider: searchProvider("exa", { createTool: () => tool(execute) }),
    });
    useProviders(...mapRegistryProviders({ registry, entries: registry.webSearchProviders }));
  }

  it.each([{ providerId: "exa" }, { config: selected("exa") }])(
    "preserves SDK arguments for a local override with both Exa IDs: %j",
    async (selection) => {
      registeredExa({ origin: "config" }, async (args) => args);
      for (const category of ["news", "company"]) {
        const args = { query: "UK trains", category };
        await expect(runWebSearch({ ...selection, args })).resolves.toEqual({
          provider: "exa",
          result: args,
        });
      }
    },
  );

  it.each([{ providerId: "exa" }, { config: selected("exa") }])(
    "rejects explicit SDK category searches on older Exa plugins: %j",
    async (selection) => {
      const execute = vi.fn(async () => ({ results: [] }));
      registeredExa({ origin: "config", trustedOfficialInstall: true }, execute);
      const args = { query: "UK trains", category: "company" };
      await expect(runWebSearch({ ...selection, args })).resolves.toMatchObject({
        provider: "exa",
        result: { error: "unsupported_category" },
      });
      expect(execute).not.toHaveBeenCalled();
      await expect(runWebSearch({ ...selection, args: { query: args.query } })).resolves.toEqual({
        provider: "exa",
        result: { results: [] },
      });
      expect(execute).toHaveBeenCalledOnce();
    },
  );

  it("keeps general search available when the installed Exa tool lacks category support", async () => {
    const execute = vi.fn(async () => ({ results: [] }));
    registeredExa({ origin: "bundled" }, execute);
    const config = selected("exa");

    await expect(companySearch(config)).resolves.toMatchObject({
      details: {
        provider: "exa",
        kind: "error",
        message: expect.stringContaining("unsupported_category: Update"),
      },
    });
    expect(execute).not.toHaveBeenCalled();
    await expect(
      createWebSearchTool({ config })?.execute("search", { query: "UK trains" }),
    ).resolves.toMatchObject({ details: { results: [] } });
    expect(execute).toHaveBeenCalledOnce();
  });

  it.each(["managed", "catalog", "sdk", "configured"])(
    "preserves Exa category failures for %s searches",
    async (caller) => {
      const generalSearch = vi.fn(async () => ({ results: [] }));
      const categorySearch = vi.fn().mockRejectedValue(new Error("Search failed"));
      useProviders(
        searchProvider("brave", { createTool: () => tool(generalSearch) }),
        automaticExa(categorySearch),
      );
      const args = { query: "UK trains", category: "company" };
      if (caller === "managed") {
        const managed = createWebSearchTool({ config: {}, exaCategories: ["company", "people"] });
        await expect(managed?.execute("search", args)).resolves.toMatchObject({
          details: { kind: "error", provider: "exa" },
        });
      } else {
        const selection =
          caller === "catalog"
            ? { config: {}, managedTool: { advertisedExaCategory: "previous" as const } }
            : caller === "sdk"
              ? { providerId: "exa" }
              : { config: selected("exa") };
        await expect(runWebSearch({ ...selection, args })).rejects.toMatchObject({
          provider: "exa",
          message: "Search failed",
        });
      }
      expect(categorySearch).toHaveBeenCalledOnce();
      expect(categorySearch).toHaveBeenCalledWith(args, expect.any(Object));
      expect(generalSearch).not.toHaveBeenCalled();
    },
  );

  it("lets the active Exa provider validate a mistyped category during automatic selection", async () => {
    useProviders(
      automaticExa(async ({ category }) =>
        category === "companies"
          ? { error: "invalid_category", message: "Unknown category" }
          : { results: [] },
      ),
      searchProvider("brave"),
    );
    const managed = createWebSearchTool({ config: {}, exaCategories: ["company", "people"] });
    await expect(
      managed?.execute("search", { query: "UK trains", category: "companies" }),
    ).resolves.toMatchObject({
      details: {
        provider: "exa",
        kind: "error",
        message: expect.stringContaining("invalid_category"),
      },
    });
  });

  describe("OAuth and environment auto-detection", () => {
    afterEach(() => vi.unstubAllEnvs());

    it("executes explicitly selected plugins without opening their auth sources", async () => {
      using sourceProbe = vi
        .spyOn(authSource, "hasAnyAuthProfileStoreSourceAsync")
        .mockRejectedValue(new Error("auth source unavailable"));
      useProviders(
        createWebSearchTestProvider({
          pluginId: "custom-search",
          id: "custom",
          credentialPath: "tools.web.search.custom.apiKey",
          authProviderId: "custom-auth",
        }),
      );
      await expectSearch({ config: selected("custom") }, "custom");
      expect(sourceProbe).not.toHaveBeenCalled();
    });

    it.each([
      { name: "OAuth fallback", oauth: true, pin: undefined, order: ["grok", "tavily"] },
      { name: "environment only", oauth: false, pin: undefined, order: ["tavily"] },
      { name: "explicit environment provider", oauth: true, pin: "tavily", order: ["tavily"] },
    ])("preserves $name", async ({ oauth, pin, order }) => {
      vi.stubEnv("TAVILY_API_KEY", "tavily-synthetic-key");
      const agentDir = tempDirs.make("openclaw-web-search-order-");
      publishOAuth(agentDir);
      if (!oauth) {
        replaceRuntimeAuthProfileStoreSnapshots([
          { agentDir, store: { version: 1, profiles: {} } },
        ]);
      }
      const attempts: string[] = [];
      providersMock.mockReturnValue(
        [
          { pluginId: "xai", id: "grok", authProviderId: "xai", autoDetectOrder: 30 },
          { pluginId: "tavily", id: "tavily", autoDetectOrder: 70 },
        ].map((entry) =>
          createWebSearchTestProvider({
            ...entry,
            credentialPath: `plugins.entries.${entry.pluginId}.config.webSearch.apiKey`,
            createTool: () =>
              tool(async () => {
                attempts.push(entry.id);
                if (entry.id === "grok") {
                  throw new Error("grok search failed");
                }
                return { answer: "environment result" };
              }),
          }),
        ),
      );
      await expect(
        search({
          agentDir,
          config: pin ? selected(pin) : {},
          runtimeWebSearch: {
            ...metadata("tavily", pin ? "configured" : "auto-detect"),
            selectedProviderKeySource: "env",
          },
        }),
      ).resolves.toMatchObject({ provider: order.at(-1) });
      expect(attempts).toEqual(order);
    });
  });

  describe("runtime snapshots", () => {
    function activateSnapshot(
      selectedProvider: string,
      sourceConfig: OpenClawConfig = {},
      config = structuredClone(sourceConfig),
    ) {
      activateSecretsRuntimeSnapshot({
        sourceConfig,
        config,
        authStores: [],
        warnings: [],
        authStoreCredentialsRevision: getRuntimeAuthProfileStoreCredentialsRevision(),
        authStoreSnapshotsRevision: getRuntimeAuthProfileStoreSnapshotsRevision(),
        webTools: {
          search: metadata(selectedProvider),
          fetch: { providerSource: "none", diagnostics: [] },
          diagnostics: [],
        },
      });
    }
    function useConfigEcho() {
      useCustom({
        createTool: ({ config }) => tool(async (args) => ({ ...args, apiKey: customKey(config) })),
      });
    }

    it("uses the active resolved runtime config for matching source config callers", async () => {
      useConfigEcho();
      const source = customConfig({
        source: "exec",
        provider: "mockexec",
        id: "custom-search/api-key",
      });
      activateSnapshot("custom", source, customConfig("resolved-custom-key"));
      await expectSearch({ config: structuredClone(source) }, "custom", {
        apiKey: "resolved-custom-key",
      });
    });

    it("can prefer an explicitly resolved input config over a pinned config snapshot", async () => {
      useConfigEcho();
      setRuntimeConfigSnapshot(
        customConfig({ source: "env", provider: "default", id: "CUSTOM_SEARCH_API_KEY" }),
      );
      await expectSearch(
        {
          config: customConfig("resolved-custom-key"),
          preferInputConfig: true,
          providerId: "custom",
        },
        "custom",
        { apiKey: "resolved-custom-key" },
      );
    });

    it("prefers the active runtime-selected provider when callers omit runtime metadata", async () => {
      providersMock.mockReturnValue(
        ["alpha", "beta"].map((id, index) =>
          searchProvider(id, {
            pluginId: `${id}-search`,
            autoDetectOrder: index + 1,
            createTool: ({ runtimeMetadata }) =>
              tool(async (args) => ({
                ...args,
                provider: id,
                runtimeSelectedProvider: runtimeMetadata?.selectedProvider,
              })),
          }),
        ),
      );
      activateSnapshot("beta");
      await expectSearch({}, "beta", { provider: "beta", runtimeSelectedProvider: "beta" });
    });

    it("ignores auto-detected keyless runtime metadata when no provider is configured", async () => {
      useProviders(searchProvider("parallel-free", { requiresCredential: false }));
      activateSnapshot("parallel-free");
      await expect(search()).rejects.toThrow(unavailable);
    });

    it("ignores auto-detected runtime metadata after config names an unknown provider", async () => {
      const createTool = vi.fn(() => tool(async (args) => ({ ...args, ok: true })));
      useProviders(searchProvider("google", { createTool }));
      const config = selected("missing-id");
      activateSnapshot("google", config);
      await expect(search({ config: structuredClone(config) })).rejects.toThrow(
        'web_search provider "missing-id" is selected, but its plugin is disabled or not loaded.',
      );
      expect(createTool).not.toHaveBeenCalled();
    });
  });

  it("accepts the prepared provider selection without rediscovering providers", async () => {
    await expect(
      hasUsableWebSearchProvider({
        config: {},
        runtimeWebSearch: {
          ...metadata("brave"),
          selectedProviderKeySource: "config",
        },
      }),
    ).resolves.toBe(true);
    expect(providersMock).not.toHaveBeenCalled();
  });

  it("passes the active agentDir and abort signal to the selected provider", async () => {
    const controller = new AbortController();
    const agentDir = tempDirs.make("openclaw-web-search-tool-agent-");
    useCustom({
      requiresCredential: false,
      createTool: ({ agentDir: toolAgentDir }) =>
        tool(async (args, context) => ({
          ...args,
          agentDir: toolAgentDir,
          aborted: context?.signal?.aborted ?? false,
          sameSignal: context?.signal === controller.signal,
        })),
    });
    await expectSearch(
      { config: selected("custom"), agentDir, signal: controller.signal },
      "custom",
      {
        aborted: false,
        sameSignal: true,
        agentDir,
      },
    );
  });

  it("rejects a provider result that completes after parent cancellation", async () => {
    const controller = new AbortController();
    const abortReason = new Error("parent run cancelled");
    abortReason.name = "AbortError";
    useCustom({
      requiresCredential: false,
      createTool: () =>
        tool(async () => {
          controller.abort(abortReason);
          return { ok: true };
        }),
    });
    await expect(search({ config: selected("custom"), signal: controller.signal })).rejects.toBe(
      abortReason,
    );
  });

  it.each([
    ["inline", "custom-config-key"],
    [
      "non-env SecretRef",
      { source: "file", provider: "vault", id: "/providers/custom-search/apiKey" },
    ],
  ])("auto-detects canonical plugin-owned %s credentials", async (_name, key) => {
    useCustom();
    await expectSearch({ config: customConfig(key) }, "custom", { ok: true });
  });

  it("auto-detects a provider from a configured credential fallback", async () => {
    const model = {
      apiKey: "custom-provider-key",
      baseUrl: "https://custom-search.example/v1",
      models: [],
    };
    const provider = customProvider({
      getConfiguredCredentialFallback: (config) => {
        const value = config?.models?.providers?.["custom-search"]?.apiKey;
        return value ? { path: "models.providers.custom-search.apiKey", value } : undefined;
      },
    });
    useProviders(provider, searchProvider("duckduckgo"));
    await expectSearch(
      { config: { models: { providers: { "custom-search": model } } } },
      "custom",
      { ok: true },
    );
  });

  it.each([false, true])("uses agent-scoped OAuth (explicit agentDir: %s)", async (explicit) => {
    const defaultAgentDir = tempDirs.make("openclaw-web-search-default-");
    const activeAgentDir = tempDirs.make("openclaw-web-search-active-");
    const agentDir = explicit ? activeAgentDir : undefined;
    publishOAuth(agentDir ?? defaultAgentDir);
    const config = {
      agents: {
        defaults: { systemAgent: { agentId: "main" } },
        entries: { main: { agentDir: defaultAgentDir }, side: { agentDir: activeAgentDir } },
      },
    } satisfies OpenClawConfig;
    await expect(hasUsableWebSearchProvider({ agentDir, config })).resolves.toBe(true);
    await expectSearch({ agentDir, config }, "grok", { ok: true });
  });

  it("does not auto-select keyless providers when no provider is configured", async () => {
    useProviders(
      searchProvider("duckduckgo", { getCredentialValue: () => "duckduckgo-no-key-needed" }),
      searchProvider("parallel-free", { requiresCredential: false }),
    );
    await expect(search()).rejects.toThrow(unavailable);
  });

  it.each(["thrown", "structured"])(
    "falls back after an auto-selected provider's %s error",
    async (kind) => {
      useProviders(
        searchProvider("google", {
          createTool: () =>
            tool(async () => {
              if (kind === "thrown") {
                throw new Error("google aborted");
              }
              return { error: "missing_google_api_key", message: "google key missing" };
            }),
        }),
        searchProvider("backup", { autoDetectOrder: 2 }),
      );
      await expectSearch({}, "backup");
    },
  );

  it("returns validation errors without building or executing fallback tools", async () => {
    const fallbackFactory = vi.fn(failGoogle);
    const payload = {
      error: "invalid_freshness",
      message: "freshness must be day, week, month, or year.",
    };
    useProviders(
      searchProvider("google", { createTool: () => tool(async () => payload) }),
      searchProvider("backup", { createTool: fallbackFactory }),
    );
    await expect(
      runWebSearch({ config: {}, args: { query: "hello", freshness: "forever" } }),
    ).resolves.toEqual({ provider: "google", result: payload });
    expect(fallbackFactory).not.toHaveBeenCalled();
  });

  it.each(["config", "caller"])(
    "does not fall back after explicit %s selection",
    async (source) => {
      useProviders(
        searchProvider("google", { createTool: () => tool(failGoogle) }),
        searchProvider("duckduckgo"),
      );
      await expect(
        search(source === "config" ? { config: selected("google") } : { providerId: "google" }),
      ).rejects.toThrow("google aborted");
    },
  );

  it("scopes runtime provider loading through manifest ownership when provider id differs from plugin id", async () => {
    ownerMock.mockImplementation(({ value }) => (value === "gemini" ? "google" : undefined));
    useProviders(searchProvider("google", { id: "gemini", pluginId: "google" }));
    await expect(search({ config: selected("gemini") })).resolves.toMatchObject({
      provider: "gemini",
    });
    const ownerCall = ownerMock.mock.calls[0]?.[0];
    expect(ownerCall).toMatchObject({ contract: "webSearchProviders", value: "gemini" });
    expect(ownerCall).not.toHaveProperty("origin");
    expect(providersMock.mock.calls[0]?.[0]?.onlyPluginIds).toEqual(["google"]);
  });

  it("keeps runtime provider loading unscoped when configured provider ownership is unknown", async () => {
    useProviders(searchProvider("external-search", { requiresCredential: false }));
    expect((await search({ config: selected("external-search") })).provider).toBe(
      "external-search",
    );
    expect(providersMock.mock.calls[0]?.[0]?.onlyPluginIds).toBeUndefined();
  });

  it("fails fast when an explicit provider cannot create a tool", async () => {
    useProviders(
      searchProvider("google", { createTool: () => null }),
      searchProvider("duckduckgo"),
    );
    await expect(search({ providerId: "google" })).rejects.toThrow(
      'web_search provider "google" is not available.',
    );
  });

  it("fails fast when the caller explicitly selects an unknown provider", async () => {
    useProviders(searchProvider("google"), searchProvider("duckduckgo"));
    await expect(search({ providerId: "missing-id" })).rejects.toThrow(
      'Unknown web_search provider "missing-id".',
    );
  });
  it.each(
    [false, true].flatMap((pinned) =>
      [
        { preceding: false, failure: "throw" },
        { preceding: true, failure: "throw" },
        { preceding: true, failure: "missing" },
        { preceding: true, failure: "unavailable" },
      ].map(({ preceding, failure }) => ({ preceding, failure, pinned })),
    ),
  )(
    "honors a model profile pin at each fallback candidate: %j",
    async ({ pinned, preceding, failure }) => {
      const backup = vi.fn(async () => ({ provider: "backup" }));
      const missing = { error: "missing_google_api_key" };
      useProviders(
        ...(preceding
          ? [
              searchProvider("primary", {
                autoDetectOrder: 0,
                createTool: () =>
                  tool(async () => {
                    throw new Error("primary failed");
                  }),
              }),
            ]
          : []),
        searchProvider("google", {
          authProviderId: "google",
          createTool: () =>
            failure === "unavailable"
              ? null
              : tool(async () => {
                  if (failure === "missing") {
                    return missing;
                  }
                  throw new Error("google aborted");
                }),
        }),
        searchProvider("backup", { autoDetectOrder: 2, createTool: () => tool(backup) }),
      );
      const result = search(
        pinned
          ? {
              modelSelection: {
                provider: "google",
                model: "gemini-test",
                authProfileId: "google:research",
              },
            }
          : {},
      );
      if (!pinned) {
        await expect(result).resolves.toEqual({
          provider: "backup",
          result: { provider: "backup" },
        });
        expect(backup).toHaveBeenCalledOnce();
      } else if (failure === "missing") {
        await expect(result).resolves.toEqual({ provider: "google", result: missing });
        expect(backup).not.toHaveBeenCalled();
      } else {
        await expect(result).rejects.toMatchObject({
          provider: "google",
          message:
            failure === "unavailable"
              ? 'web_search provider "google" is not available.'
              : "google aborted",
        });
        expect(backup).not.toHaveBeenCalled();
      }
    },
  );

  it("carries host model/profile selection independently of model-authored arguments", async () => {
    const execute = vi.fn(async () => ({ results: [] }));
    const modelSelection = {
      provider: "openai",
      model: "gpt-5.4",
      authProfileId: "openai:research",
    };
    useProviders(searchProvider("google", { createTool: () => tool(execute) }));
    await runWebSearch({
      config: {},
      args: { query: "synthetic query", modelSelection: { authProfileId: "wrong" } },
      modelSelection,
    });
    expect(execute).toHaveBeenCalledWith(expect.any(Object), { signal: undefined, modelSelection });
  });

  it("returns a clear error when every fallback-capable provider is unavailable", async () => {
    useProviders(
      searchProvider("google", { createTool: () => null }),
      searchProvider("duckduckgo", { createTool: () => null }),
    );
    await expect(search()).rejects.toThrow(
      "web_search is enabled but no provider is currently available.",
    );
  });
  function executeSearch(
    providers: ReturnType<typeof candidate>[],
    options: Pick<Parameters<typeof runWebSearch>[0], "signal" | "assertCurrent"> = {},
  ) {
    providersMock.mockReturnValue(
      providers.map((provider, autoDetectOrder) => ({ ...provider, autoDetectOrder })),
    );
    return search({
      preferInputConfig: true,
      authStore: { version: 1, profiles: {} },
      runtimeWebSearch: { providerSource: "auto-detect", diagnostics: [] },
      ...options,
    });
  }
  function candidate(id: string, execute: WebSearchProviderToolDefinition["execute"]) {
    return searchProvider(id, {
      pluginId: "fixture-search",
      credentialPath: `plugins.entries.fixture-search.config.${id}`,
      createTool: () => tool(execute),
    });
  }
  describe("web search provider execution", () => {
    it.each([
      new ToolAuthorizationError("Search is not authorized for this run"),
      new SecretSurfaceUnavailableError({
        ownerKind: "capability",
        ownerId: "web-search:first",
        state: "unavailable",
        paths: [],
        refKeys: [],
        reason: "credential unavailable",
      }),
    ])("does not fall back after trusted $name preflight denial", async (failure) => {
      const fallback = vi.fn(async () => ({ results: [] }));
      const pending = executeSearch([
        candidate("first", async () => {
          throw failure;
        }),
        candidate("fallback", fallback),
      ]);
      await expect(pending).rejects.toBe(failure);
      expect(fallback).not.toHaveBeenCalled();
    });

    it.each([true, false])(
      "retains chronology across structured and thrown errors (structured first: %s)",
      async (structuredFirst) => {
        const thrown = new Error("ordinary provider failure");
        const missingKey = vi.fn(async () => ({ error: "missing_fixture_api_key" }));
        const fail = vi.fn(async () => {
          throw thrown;
        });
        const pending = executeSearch([
          candidate("first", structuredFirst ? missingKey : fail),
          candidate("second", structuredFirst ? fail : missingKey),
        ]);
        if (structuredFirst) {
          await expect(pending).rejects.toThrow(
            'web_search provider "first" returned missing_fixture_api_key',
          );
        } else {
          await expect(pending).rejects.toMatchObject({ provider: "first", cause: thrown });
        }
        expect(missingKey).toHaveBeenCalledOnce();
        expect(fail).toHaveBeenCalledOnce();
      },
    );

    it("returns the selected provider's missing-credential payload after fallback is exhausted", async () => {
      const payload = { error: "missing_fixture_api_key", message: "set FIXTURE_KEY" };
      const failure = await executeSearch([
        candidate("first", async () => payload),
        candidate("second", async () => ({ error: "missing_other_api_key" })),
      ]).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(WebSearchProviderError);
      if (!(failure instanceof WebSearchProviderError)) {
        throw new Error("Expected a provider-attributed search failure");
      }
      expect(failure.toResult()).toEqual({ provider: "first", result: payload });
    });

    it("gives cancellation precedence over a saved failure and later cleanup error", async () => {
      const controller = new AbortController();
      const reason = new Error("caller cancelled");
      const fallback = vi.fn(async () => ({ results: [] }));
      await expect(
        executeSearch(
          [
            candidate("first", async () => {
              throw new Error("first provider failure");
            }),
            candidate("second", async () => {
              controller.abort(reason);
              throw new Error("second provider cleanup failure");
            }),
            candidate("fallback", fallback),
          ],
          { signal: controller.signal },
        ),
      ).rejects.toBe(reason);
      expect(fallback).not.toHaveBeenCalled();
    });

    it.each(["result", "failure", "cancelled"] as const)(
      "does not fall back or return stale work after authority ends during a provider %s",
      async (completion) => {
        const controller = new AbortController();
        const denial = new Error("search caller no longer authorized");
        const cancellation = new Error("search caller cancelled");
        let current = true;
        const fallback = vi.fn(async () => ({ results: [] }));
        const pending = executeSearch(
          [
            candidate("first", async () => {
              await Promise.resolve();
              current = false;
              if (completion === "cancelled") {
                controller.abort(cancellation);
              }
              if (completion !== "result") {
                throw new Error("provider cleanup failed");
              }
              return { results: [] };
            }),
            candidate("fallback", fallback),
          ],
          {
            signal: controller.signal,
            assertCurrent: () => {
              if (!current) {
                throw denial;
              }
            },
          },
        );
        await expect(pending).rejects.toBe(completion === "cancelled" ? cancellation : denial);
        expect(fallback).not.toHaveBeenCalled();
      },
    );

    it("starts no provider factory when the caller is already cancelled", async () => {
      const controller = new AbortController();
      const reason = new Error("caller cancelled before search");
      controller.abort(reason);
      const createTool = vi.fn(() => tool(async () => ({})));
      await expect(
        executeSearch([searchProvider("unused", { createTool })], { signal: controller.signal }),
      ).rejects.toBe(reason);
      expect(createTool).not.toHaveBeenCalled();
    });
  });
});
