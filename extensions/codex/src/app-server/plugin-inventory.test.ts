import { describe, expect, it, vi } from "vitest";
import { CodexAppInventoryCache } from "./app-inventory-cache.js";
import { appMetadata, codexAppInventoryResponse } from "./app-inventory.test-helpers.js";
import {
  CODEX_PLUGINS_MARKETPLACE_NAME,
  CODEX_PLUGINS_WORKSPACE_MARKETPLACE_NAME,
  resolveCodexPluginsPolicy,
} from "./config.js";
import {
  readCodexPluginInventory,
  resolveRecoverableCodexPluginConfigKeys,
  toCodexPluginOwnedAccountApp,
} from "./plugin-inventory.js";
import {
  appInfo,
  appSummary,
  asPluginInstalled,
  codexPluginConfig,
  curatedPlugin,
  pluginDetail,
  pluginInstalled,
  pluginList,
  pluginSearch,
  pluginSummary,
} from "./plugin-inventory.test-helpers.js";
import { CodexPluginMetadataCache } from "./plugin-metadata-cache.js";
import type { v2 } from "./protocol.js";

describe("Codex plugin inventory", () => {
  it.each([true, false])(
    "returns enabled migrated plugins with stable app ids and authorized metadata=%s",
    async (authorized) => {
      const appCache = authorized
        ? await cachedApps(appInfo("google-calendar-app", true))
        : new CodexAppInventoryCache();
      if (!authorized) {
        await appCache.refreshNow({
          key: "runtime",
          nowMs: 0,
          request: async (method) =>
            codexAppInventoryResponse(
              method,
              method === "app/installed" ? [appInfo("google-calendar-app", true)] : [],
            ),
        });
      }
      const { request, calls } = inventoryRequest(
        pluginInstalled([activePlugin("google-calendar"), activePlugin("slack")]),
        pluginDetail("google-calendar", [appSummary("google-calendar-app")]),
        { marketplacePath: "/marketplaces/openai-curated", pluginName: "google-calendar" },
      );
      const inventory = await readCodexPluginInventory({
        policy: pluginPolicy({
          "google-calendar": curatedPlugin("google-calendar"),
          slack: curatedPlugin("slack", { enabled: false }),
        }),
        appCache,
        appCacheKey: "runtime",
        nowMs: 1,
        request,
      });

      expect(inventory.records).toHaveLength(1);
      const record = inventory.records[0];
      expect(record).toMatchObject({
        policy: { pluginName: "google-calendar" },
        summary: { installed: true, enabled: true },
        appOwnership: "proven",
      });
      expect(record?.ownedAppIds).toStrictEqual(["google-calendar-app"]);
      expect(record?.apps).toStrictEqual([
        {
          id: "google-calendar-app",
          name: "google-calendar-app",
          accessible: authorized,
        },
      ]);
      expect(calls).toEqual(["plugin/installed", "plugin/read"]);
    },
  );

  it("reuses one installed snapshot for consecutive configured plugin inventories", async () => {
    const metadataCache = new CodexPluginMetadataCache();
    const calls: Array<{ method: string; params: unknown }> = [];
    const params = {
      policy: pluginPolicy({ github: curatedPlugin("github") }),
      appCacheKey: "runtime",
      configCwd: "/repo/project",
      metadataCache,
      request: async (method: string, requestParams?: unknown) => {
        calls.push({ method, params: requestParams });
        if (method === "plugin/installed") {
          return pluginInstalled([activePlugin("github")]);
        }
        if (method === "plugin/read") {
          return pluginDetail("github", []);
        }
        throw new Error(`unexpected request ${method}`);
      },
    };

    const first = await readCodexPluginInventory(params);
    const second = await readCodexPluginInventory(params);

    expect(first.records[0]?.summary.id).toBe("github");
    expect(second.records[0]?.summary.id).toBe("github");
    expect(calls).toEqual([
      { method: "plugin/installed", params: { cwds: ["/repo/project"] } },
      ...Array.from({ length: 2 }, () => ({
        method: "plugin/read",
        params: { marketplacePath: "/marketplaces/openai-curated", pluginName: "github" },
      })),
    ]);
  });

  it("does not treat malformed activation flags as permission to read or install", async () => {
    const request = vi.fn(async () => ({
      marketplaces: [
        {
          name: CODEX_PLUGINS_MARKETPLACE_NAME,
          plugins: [{ ...activePlugin("calendar"), enabled: "false" }],
        },
      ],
      marketplaceLoadErrors: [],
    }));
    await expect(
      readCodexPluginInventory({
        policy: pluginPolicy({ calendar: curatedPlugin("calendar") }),
        request,
      }),
    ).rejects.toThrow("incomplete installed plugin inventory");
    expect(request).toHaveBeenCalledExactlyOnceWith("plugin/installed", {});
  });

  it("searches only for an explicitly requested missing plugin", async () => {
    const calls: Array<{ method: string; params: unknown }> = [];
    const inventory = await readCodexPluginInventory({
      policy: pluginPolicy({ calendar: curatedPlugin("calendar") }),
      request: async (method, params) => {
        calls.push({ method, params });
        if (method === "plugin/installed") {
          return pluginInstalled([]);
        }
        if (method === "plugin/search") {
          return pluginSearch([pluginSummary("calendar")]);
        }
        if (method === "plugin/read") {
          return pluginDetail("calendar", []);
        }
        throw new Error(`unexpected request ${method}`);
      },
    });

    expect(calls).toEqual([
      { method: "plugin/installed", params: {} },
      { method: "plugin/search", params: { searchTerm: "calendar", scope: "global", limit: 16 } },
      {
        method: "plugin/read",
        params: { marketplacePath: "/marketplaces/openai-curated", pluginName: "calendar" },
      },
    ]);
    expect(inventory.records[0]).toMatchObject({
      activationRequired: true,
      summary: { id: "calendar", installed: false },
    });
  });

  it("matches namespaced curated plugin ids by normalized path segment", async () => {
    const appCache = await cachedApps(appInfo("github-app", true));

    const listed = pluginList([
      activePlugin("openai-curated/github", {
        name: "GitHub",
      }),
    ]);
    const inventory = await readCodexPluginInventory({
      policy: pluginPolicy({ github: curatedPlugin("github") }),
      appCache,
      appCacheKey: "runtime",
      nowMs: 1,
      request: inventoryRequest(
        asPluginInstalled(listed),
        pluginDetail("github", [appSummary("github-app")]),
        { marketplacePath: "/marketplaces/openai-curated", pluginName: "github" },
      ).request,
    });

    expect(inventory.records).toHaveLength(1);
    const record = inventory.records[0];
    expect(record).toMatchObject({
      policy: { pluginName: "github" },
      summary: { id: "openai-curated/github", installed: true, enabled: true },
      appOwnership: "proven",
    });
    expect(record?.ownedAppIds).toStrictEqual(["github-app"]);
    expect(inventory.diagnostics.map((diagnostic) => diagnostic.code)).not.toContain(
      "plugin_missing",
    );
  });

  it("resolves an installed workspace plugin from the one canonical installed snapshot", async () => {
    const appCache = await cachedApps(appInfo("workspace-data-app", true));
    const calls: Array<{ method: string; params: unknown }> = [];
    const exactSummary = activePlugin("workspace-data@workspace-directory", {
      name: "Workspace Data",
      remotePluginId: "plugin_workspace_data",
    });

    const inventory = await readCodexPluginInventory({
      policy: pluginPolicy({
        workspaceData: workspacePlugin("workspace-data@workspace-directory"),
      }),
      appCache,
      appCacheKey: "runtime",
      nowMs: 1,
      request: async (method, params) => {
        calls.push({ method, params });
        if (method === "plugin/installed") {
          return pluginInstalled(
            [
              activePlugin("other-workspace-data@workspace-directory", {
                name: "Workspace Data",
                remotePluginId: "wrong-workspace-data-id",
              }),
              exactSummary,
            ],
            { name: CODEX_PLUGINS_WORKSPACE_MARKETPLACE_NAME, path: null },
          );
        }
        if (method === "plugin/read") {
          expect(params).toEqual({
            remoteMarketplaceName: CODEX_PLUGINS_WORKSPACE_MARKETPLACE_NAME,
            pluginName: "plugin_workspace_data",
          });
          return pluginDetail("workspace-data", [appSummary("workspace-data-app")], {
            marketplaceName: CODEX_PLUGINS_WORKSPACE_MARKETPLACE_NAME,
            marketplacePath: null,
          });
        }
        throw new Error(`unexpected request ${method}`);
      },
    });

    expect(calls[0]).toStrictEqual({ method: "plugin/installed", params: {} });
    expect(calls.map((call) => call.method)).not.toContain("plugin/list");
    expect(inventory.records[0]?.summary).toBe(exactSummary);
    expect(inventory.records[0]?.ownedAppIds).toStrictEqual(["workspace-data-app"]);
    expect(inventory.diagnostics).toStrictEqual([]);
  });

  it("fails closed before plugin/read when a workspace summary lacks remotePluginId", async () => {
    const calls: string[] = [];
    const inventory = await readCodexPluginInventory({
      policy: pluginPolicy({
        workspaceData: workspacePlugin("workspace-data@workspace-directory"),
      }),
      request: async (method) => {
        calls.push(method);
        if (method === "plugin/installed") {
          return pluginInstalled(
            [
              activePlugin("workspace-data@workspace-directory", {
                name: "Workspace Data",
              }),
            ],
            { name: CODEX_PLUGINS_WORKSPACE_MARKETPLACE_NAME, path: null },
          );
        }
        throw new Error(`unexpected request ${method}`);
      },
    });

    expect(calls).toStrictEqual(["plugin/installed"]);
    expect(inventory.records[0]?.detail).toBeUndefined();
    expect(inventory.diagnostics.map((diagnostic) => diagnostic.code)).toStrictEqual([
      "plugin_detail_unavailable",
    ]);
  });

  it("diagnoses every missing workspace owner from the canonical installed snapshot", async () => {
    const calls: Array<{ method: string; params: unknown }> = [];
    const inventory = await readCodexPluginInventory({
      policy: pluginPolicy({
        github: curatedPlugin("github"),
        workspaceData: workspacePlugin("workspace-data@workspace-directory"),
        workspaceMetrics: workspacePlugin("workspace-metrics@workspace-directory"),
      }),
      request: async (method, params) => {
        calls.push({ method, params });
        if (method === "plugin/read") {
          return pluginDetail("github", []);
        }
        if (method !== "plugin/installed") {
          throw new Error(`unexpected request ${method}`);
        }
        return pluginInstalled([activePlugin("github")]);
      },
    });

    expect(calls).toStrictEqual([
      { method: "plugin/installed", params: {} },
      {
        method: "plugin/read",
        params: { marketplacePath: "/marketplaces/openai-curated", pluginName: "github" },
      },
    ]);
    expect(inventory.records.map((record) => record.policy.configKey)).toStrictEqual(["github"]);
    expect(
      inventory.diagnostics.map((diagnostic) => ({
        code: diagnostic.code,
        configKey: diagnostic.plugin?.configKey,
        message: diagnostic.message,
      })),
    ).toStrictEqual([
      {
        code: "marketplace_missing",
        configKey: "workspaceData",
        message: "Codex marketplace workspace-directory was not found.",
      },
      {
        code: "marketplace_missing",
        configKey: "workspaceMetrics",
        message: "Codex marketplace workspace-directory was not found.",
      },
    ]);
  });

  it("marks display-name-only app matches ambiguous instead of exposing app ids", async () => {
    const appCache = await cachedApps({
      ...appInfo("calendar-app", true),
      pluginDisplayNames: ["Google Calendar"],
    });

    const inventory = await readCodexPluginInventory({
      policy: pluginPolicy({
        "google-calendar": curatedPlugin("google-calendar"),
      }),
      appCache,
      appCacheKey: "runtime",
      nowMs: 1,
      request: inventoryRequest(
        pluginInstalled([activePlugin("google-calendar", { name: "Google Calendar" })]),
        pluginDetail("google-calendar", []),
      ).request,
    });

    expect(inventory.records[0]?.appOwnership).toBe("ambiguous");
    expect(inventory.records[0]?.ownedAppIds).toStrictEqual([]);
    expect(inventory.diagnostics.map((diagnostic) => diagnostic.code)).toStrictEqual([
      "app_ownership_ambiguous",
    ]);
  });

  it("fails closed when the app inventory cache is missing", async () => {
    const appCache = new CodexAppInventoryCache();
    const inventory = await readCodexPluginInventory({
      policy: pluginPolicy({
        "google-calendar": curatedPlugin("google-calendar"),
      }),
      appCache,
      appCacheKey: "runtime",
      request: async (method) => {
        if (method === "app/installed" || method === "app/read") {
          return codexAppInventoryResponse(method, []);
        }
        if (method === "plugin/installed") {
          return pluginInstalled([activePlugin("google-calendar")]);
        }
        if (method === "plugin/read") {
          return pluginDetail("google-calendar", [appSummary("google-calendar-app")]);
        }
        throw new Error(`unexpected request ${method}`);
      },
    });

    expect(inventory.appInventory?.state).toBe("missing");
    expect(inventory.records[0]?.ownedAppIds).toEqual(["google-calendar-app"]);
    expect(inventory.records[0]?.apps).toStrictEqual([]);
    expect(inventory.diagnostics.map((diagnostic) => diagnostic.code)).toStrictEqual([
      "app_inventory_missing",
    ]);
  });
});

function inventoryRequest(
  installed: v2.PluginInstalledResponse,
  detail: v2.PluginReadResponse,
  readParams?: unknown,
) {
  const calls: string[] = [];
  const request: Parameters<typeof readCodexPluginInventory>[0]["request"] = async (
    method,
    params,
  ) => {
    calls.push(method);
    if (method === "plugin/installed") {
      return installed;
    }
    if (method === "plugin/read") {
      if (readParams !== undefined) {
        expect(params).toEqual(readParams);
      }
      return detail;
    }
    throw new Error(`unexpected request ${method}`);
  };
  return { request, calls };
}

type ConfiguredPlugin = {
  enabled?: boolean;
  marketplaceName:
    | typeof CODEX_PLUGINS_MARKETPLACE_NAME
    | typeof CODEX_PLUGINS_WORKSPACE_MARKETPLACE_NAME;
  pluginName: string;
};

function pluginPolicy(plugins: Record<string, ConfiguredPlugin>) {
  return resolveCodexPluginsPolicy(codexPluginConfig({ plugins }));
}

function workspacePlugin(pluginName: string): ConfiguredPlugin {
  return { marketplaceName: CODEX_PLUGINS_WORKSPACE_MARKETPLACE_NAME, pluginName };
}

async function cachedApps(...apps: v2.AppInfo[]): Promise<CodexAppInventoryCache> {
  const cache = new CodexAppInventoryCache();
  await cache.refreshNow({
    key: "runtime",
    nowMs: 0,
    request: async (method, params) => codexAppInventoryResponse(method, apps, params),
  });
  return cache;
}

function activePlugin(id: string, overrides: Partial<v2.PluginSummary> = {}): v2.PluginSummary {
  return pluginSummary(id, { installed: true, enabled: true, ...overrides });
}

function configuredPlugin(
  marketplaceName: string,
  pluginName: string,
  configKey = `${pluginName}@${marketplaceName}`,
) {
  return codexPluginConfig({ plugins: { [configKey]: { marketplaceName, pluginName } } });
}

describe("Codex marketplace-qualified plugin inventory", () => {
  it("rejects same-name plugins from other marketplaces across all pages", async () => {
    const request = vi.fn(async (method: string, params?: unknown) => {
      if (method === "plugin/installed") {
        return pluginInstalled([activePlugin("audit")], { name: "other" });
      }
      if (method === "plugin/search") {
        const { cursor } = params as v2.PluginSearchParams;
        const name = cursor ? "another" : "other";
        return pluginSearch(
          [pluginSummary("audit")],
          { name, path: `/${name}.json` },
          cursor ? null : "two",
        );
      }
      throw new Error(`unexpected request ${method}`);
    });
    const inventory = await readCodexPluginInventory({
      policy: resolveCodexPluginsPolicy(configuredPlugin("trusted-company", "audit")),
      configCwd: "/repo/company",
      request,
    });

    const cwds = ["/repo/company"];
    const search = { cwds, searchTerm: "audit", limit: 16 };
    expect(request.mock.calls).toEqual([
      ["plugin/installed", { cwds }],
      ["plugin/search", search],
      ["plugin/search", { ...search, cursor: "two" }],
    ]);
    expect(inventory.policy.pluginPolicies).toEqual([]);
    expect(inventory.records).toEqual([]);
    expect(inventory.diagnostics).toEqual([
      expect.objectContaining({ code: "marketplace_missing" }),
    ]);
  });

  it.each([
    ["ambiguous", 2],
    ["repeated cursor", 2],
    ["page limit", 8],
    ["unavailable", 1],
    ["missing remote id", 1],
    ["malformed policy", 1],
  ] as const)("retries a discarded search on a later inventory read (%s)", async (cause, count) => {
    const metadataCache = new CodexPluginMetadataCache();
    const policy = pluginPolicy({ calendar: curatedPlugin("calendar") });
    const params = { appCacheKey: "runtime", metadataCache, policy };
    const candidate = pluginSummary("calendar");
    let pages = 0;
    let recovered = false;
    const request = vi.fn(async (method: string) => {
      if (method === "plugin/installed") {
        return pluginInstalled([]);
      }
      if (method === "plugin/search") {
        pages++;
        if (recovered) {
          return pluginSearch([candidate]);
        }
        if (cause === "unavailable") {
          throw new Error("Method not found");
        }
        if (cause === "missing remote id") {
          return pluginSearch([candidate], { path: null });
        }
        if (cause === "malformed policy") {
          return {
            data: [
              {
                marketplaceName: CODEX_PLUGINS_MARKETPLACE_NAME,
                marketplacePath: "/marketplace.json",
                plugin: { ...candidate, installPolicy: false },
              },
            ],
            nextCursor: null,
          };
        }
        if (pages === 1) {
          return pluginSearch([candidate], {}, "first");
        }
        if (cause === "ambiguous") {
          return pluginSearch([candidate], { path: "/different/marketplace.json" });
        }
        return pluginSearch([], {}, cause === "repeated cursor" ? "first" : String(pages));
      }
      if (method === "plugin/read") {
        return pluginDetail("calendar", []);
      }
      throw new Error(`unexpected request ${method}`);
    });

    const skipped = await readCodexPluginInventory({ ...params, request });
    expect(skipped.records).toEqual([]);
    expect(skipped.diagnostics).toEqual([
      expect.objectContaining({
        code: "plugin_search_failed",
        message: expect.stringContaining("calendar"),
      }),
    ]);
    expect(request.mock.calls.map(([method]) => method)).toEqual([
      "plugin/installed",
      ...Array.from({ length: count }, () => "plugin/search"),
    ]);
    expect(resolveRecoverableCodexPluginConfigKeys(params)).toEqual(["calendar"]);
    recovered = true;
    const next = await readCodexPluginInventory({ ...params, request });
    expect(next.records[0]?.detail?.summary.id).toBe("calendar");
    expect(pages).toBe(count + 1);
  });

  it("selects the authorized marketplace when two catalogs contain the same plugin name", async () => {
    const inventory = await readCodexPluginInventory({
      policy: resolveCodexPluginsPolicy(configuredPlugin("trusted-company", "audit")),
      request: async (method, params) => {
        if (method === "plugin/installed") {
          return {
            marketplaces: ["untrusted", "trusted"].flatMap(
              (trust) =>
                pluginInstalled([activePlugin("audit")], {
                  name: `${trust}-company`,
                  path: `/${trust}/marketplace.json`,
                }).marketplaces,
            ),
            marketplaceLoadErrors: [],
          } satisfies v2.PluginInstalledResponse;
        }
        if (method === "plugin/read") {
          expect(params).toEqual({
            marketplacePath: "/trusted/marketplace.json",
            pluginName: "audit",
          });
          return pluginDetail("audit", [], {
            marketplaceName: "trusted-company",
            marketplacePath: "/trusted/marketplace.json",
          });
        }
        throw new Error(`unexpected request ${method}`);
      },
    });

    expect(inventory.records).toHaveLength(1);
    expect(inventory.records[0]?.policy.marketplaceName).toBe("trusted-company");
  });

  it("isolates repository and curated searches in the same workspace", async () => {
    const metadataCache = new CodexPluginMetadataCache();
    let catalogCalls = 0;
    const inventory = await readCodexPluginInventory({
      policy: resolveCodexPluginsPolicy(
        codexPluginConfig({
          plugins: {
            "a-security": {
              marketplaceName: "company-tools",
              pluginName: "security-review",
            },
            "z-calendar": {
              marketplaceName: "openai-curated",
              pluginName: "calendar",
            },
          },
        }),
      ),
      appCacheKey: "runtime",
      configCwd: "/repo/company",
      metadataCache,
      request: async (method) => {
        if (method === "plugin/installed") {
          return { marketplaces: [], marketplaceLoadErrors: [] };
        }
        if (method === "plugin/search") {
          catalogCalls += 1;
          return catalogCalls === 1
            ? pluginSearch([pluginSummary("security-review")], {
                name: "company-tools",
                path: "/repo/company/.agents/plugins/marketplace.json",
              })
            : pluginSearch([pluginSummary("calendar")], {
                name: "openai-curated",
                path: "/managed/openai-curated/marketplace.json",
              });
        }
        if (method === "plugin/read") {
          return pluginDetail(catalogCalls === 1 ? "security-review" : "calendar", []);
        }
        throw new Error(`unexpected request ${method}`);
      },
    });

    expect(catalogCalls).toBe(2);
    expect(inventory.records.map((record) => record.policy.configKey)).toEqual([
      "a-security",
      "z-calendar",
    ]);
    expect(inventory.diagnostics).toEqual([]);
  });

  it("never exposes plugins disabled by an administrator", async () => {
    const calls: string[] = [];
    const inventory = await readCodexPluginInventory({
      policy: resolveCodexPluginsPolicy(configuredPlugin("enterprise", "audit")),
      request: async (method, params) => {
        calls.push(method);
        if (method === "plugin/installed") {
          return pluginInstalled(
            [
              pluginSummary("audit", {
                installed: true,
                enabled: true,
                availability: "DISABLED_BY_ADMIN",
              }),
            ],
            { name: "enterprise", path: "/enterprise/marketplace.json" },
          );
        }
        if (method === "plugin/read") {
          expect(params).toEqual({
            marketplacePath: "/enterprise/marketplace.json",
            pluginName: "audit",
          });
          return pluginDetail("audit", [appSummary("admin-denied-app")], {
            marketplaceName: "enterprise",
            marketplacePath: "/enterprise/marketplace.json",
          });
        }
        throw new Error(`unexpected request ${method}`);
      },
    });

    expect(calls).toEqual(["plugin/installed", "plugin/read"]);
    expect(inventory.records[0]).toMatchObject({
      activationRequired: true,
      ownedAppIds: ["admin-denied-app"],
    });
    expect(inventory.diagnostics).toEqual([expect.objectContaining({ code: "plugin_disabled" })]);
  });
});

const approvalAppMetadata = appMetadata("linear");

describe("Codex owned app approval metadata", () => {
  it("keeps approval checks conservative when tool metadata is absent", () => {
    expect(toCodexPluginOwnedAccountApp(approvalAppMetadata)).not.toHaveProperty(
      "approvalOverrideToolConfigKeys",
    );
    expect(
      toCodexPluginOwnedAccountApp({ ...approvalAppMetadata, toolSummaries: [] })
        .approvalOverrideToolConfigKeys,
    ).toStrictEqual([]);
  });

  it("preserves writable approval checks for keys shared with read-only tools", () => {
    const app = {
      ...approvalAppMetadata,
      toolSummaries: [
        {
          name: "fetch",
          title: "Fetch",
          description: "Fetch a Linear issue.",
          isEnabled: true,
          disabledReason: null,
          isReadOnly: true,
        },
        {
          name: "linear_fetch",
          title: "Save issue",
          description: "Create or update a Linear issue.",
          isEnabled: false,
          disabledReason: "App policy",
          isReadOnly: false,
        },
      ],
    };

    expect(toCodexPluginOwnedAccountApp(app).approvalOverrideToolConfigKeys).toStrictEqual([
      "Save issue",
      "linear_fetch",
      "linear_linear_fetch",
    ]);
  });
});
