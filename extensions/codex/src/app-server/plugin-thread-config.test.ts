import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  CodexAppInventoryCache,
  defaultCodexAppInventoryCache,
  resolveCodexPluginThreadAppCacheKey,
} from "./app-inventory-cache.js";
import { codexAppInventoryResponse } from "./app-inventory.test-helpers.js";
import {
  CODEX_PLUGINS_MARKETPLACE_NAME,
  CODEX_PLUGINS_WORKSPACE_MARKETPLACE_NAME,
  resolveCodexPluginsPolicy,
  type CodexPluginConfig,
} from "./config.js";
import { refreshCodexPluginRuntimeState } from "./plugin-activation.js";
import {
  createCodexAppInventoryRequest,
  resolveRecoverableCodexPluginConfigKeys,
} from "./plugin-inventory.js";
import {
  appInfo,
  appSummary,
  codexPluginConfig,
  curatedPlugin,
  pluginDetail,
  pluginInstalled,
  pluginList,
  pluginSearch,
  pluginSummary,
} from "./plugin-inventory.test-helpers.js";
import { CodexPluginMetadataCache } from "./plugin-metadata-cache.js";
import {
  buildCodexPluginAppsConfigPatchFromPolicyContext,
  buildCodexPluginThreadConfig,
  buildCodexPluginThreadConfigInputFingerprint,
  buildCodexPluginThreadConfigTimeoutFallback,
  intersectCodexPluginAppPolicyContext,
  isCodexPluginThreadBindingStale,
  mergeCodexThreadConfigs,
  refreshCodexPluginAppApprovalPolicy,
} from "./plugin-thread-config.js";
import { preparePluginThreadConfigForTest } from "./plugin-thread-config.test-helpers.js";
import type {
  CodexAppServerRequestParams,
  CodexConfigReadResponse,
  JsonObject,
  v2,
} from "./protocol.js";

const disabledAppPolicy = {
  enabled: false,
  destructive_enabled: false,
  open_world_enabled: false,
};

const disabledAppsConfig = { "features.apps": false, apps: { _default: disabledAppPolicy } };

type NativeConfigLayerName = NonNullable<CodexConfigReadResponse["origins"][string]>["name"];
type NativeConfigLayer = {
  name: NativeConfigLayerName;
  config: JsonObject;
  disabledReason: string | null;
};

describe("Codex plugin thread config", () => {
  beforeEach(() => {
    defaultCodexAppInventoryCache.clear();
  });

  it.each([
    {
      name: "Apps SDK manifest and legacy runtime",
      manifestPrefix: "asdk_app_",
      runtimePrefix: "connector_",
      denied: undefined,
      pluginEnabled: true,
      allowAll: false,
      accessible: true,
      expected: true,
    },
    {
      name: "legacy manifest and Apps SDK runtime",
      manifestPrefix: "connector_",
      runtimePrefix: "asdk_app_",
      denied: undefined,
      pluginEnabled: true,
      allowAll: false,
      accessible: true,
      expected: true,
    },
    {
      name: "explicit manifest ID denial",
      manifestPrefix: "asdk_app_",
      runtimePrefix: "connector_",
      denied: "asdk_app_",
      pluginEnabled: true,
      allowAll: false,
      accessible: true,
      expected: false,
    },
    {
      name: "disabled plugin under account-wide policy",
      manifestPrefix: "asdk_app_",
      runtimePrefix: "connector_",
      denied: undefined,
      pluginEnabled: false,
      allowAll: true,
      accessible: true,
      expected: false,
    },
    {
      name: "unavailable account metadata",
      manifestPrefix: "asdk_app_",
      runtimePrefix: "connector_",
      denied: undefined,
      pluginEnabled: true,
      allowAll: false,
      accessible: false,
      expected: false,
    },
  ])("resolves installed app identity for $name", async (testCase) => {
    const suffix = "0123456789abcdef0123456789abcdef";
    const manifestId = `${testCase.manifestPrefix}${suffix}`;
    const runtimeId = `${testCase.runtimePrefix}${suffix}`;
    const nativeApps = {
      [runtimeId]: { enabled: true },
      unrelated: { enabled: true },
      ...(testCase.denied ? { [`${testCase.denied}${suffix}`]: { enabled: false } } : {}),
    };
    const request = vi.fn(async (method: string, params?: unknown) => {
      if (method === "plugin/installed") {
        return pluginInstalled([pluginSummary("sample", { installed: true, enabled: true })]);
      }
      if (method === "plugin/read") {
        return pluginDetail("sample", [appSummary(manifestId)]);
      }
      if (method === "app/installed" || method === "app/read") {
        return codexAppInventoryResponse(
          method,
          [appInfo(runtimeId, testCase.accessible)],
          params as CodexAppServerRequestParams<typeof method>,
        );
      }
      if (method === "config/read") {
        return {
          config: { apps: nativeApps },
          layers: [{ name: { type: "user" }, config: { apps: nativeApps } }],
        };
      }
      throw new Error(`unexpected request ${method}`);
    });
    const result = await buildCodexPluginThreadConfig({
      appCache: new CodexAppInventoryCache(),
      appCacheKey: "identity-test",
      request,
      pluginConfig: codexPluginConfig({
        allow_all_plugins: testCase.allowAll,
        plugins: {
          sample: curatedPlugin("sample", { enabled: testCase.pluginEnabled }),
        },
      }),
    });
    expect(Object.hasOwn(result.policyContext.apps, runtimeId)).toBe(testCase.expected);
    expect(Object.hasOwn(result.policyContext.apps, manifestId)).toBe(false);
    if (testCase.expected) {
      expect(result.configPatch?.apps).toMatchObject({
        [runtimeId]: { enabled: true },
        unrelated: { enabled: false },
      });
      expect(result.policyContext.pluginAppIds.sample).toContain(runtimeId);
      expect(result.provisionalAppIds).toEqual([runtimeId]);
      expect(request).toHaveBeenCalledWith("app/read", { appIds: [runtimeId], includeTools: true });
    }
  });

  it.each([
    { name: "plugin without apps", plugin: true, account: false, app: false },
    { name: "blocked plugin app", plugin: true, account: false, app: true },
    { name: "empty account inventory", plugin: false, account: true, app: false },
  ])("starts with apps disabled for $name when native config is unavailable", async (testCase) => {
    const appCache = await cacheApps(testCase.app ? [appInfo("google-calendar-app", true)] : [], {
      callableByAppId: { "google-calendar-app": false },
    });
    const request = vi.fn(async (method: string) => {
      if (method === "plugin/installed") {
        return pluginInstalled([
          pluginSummary("google-calendar", { installed: true, enabled: true }),
        ]);
      }
      if (method === "plugin/read") {
        return pluginDetail(
          "google-calendar",
          testCase.app ? [appSummary("google-calendar-app")] : [],
        );
      }
      if (method === "config/read") {
        throw new Error("config unavailable");
      }
      throw new Error(`unexpected request ${method}`);
    });

    const config = await buildCodexPluginThreadConfig({
      pluginConfig: codexPluginConfig({
        allow_all_plugins: testCase.account,
        allow_destructive_actions: "ask",
        ...(testCase.plugin
          ? { plugins: { "google-calendar": curatedPlugin("google-calendar") } }
          : {}),
      }),
      appCache,
      appCacheKey: "runtime",
      nowMs: 1,
      request,
    });

    expect(config.configPatch).toEqual(disabledAppsConfig);
    expect(config.policyContext.apps).toEqual({});
    expect(config.provisionalAppIds).toBeUndefined();
    expect(request.mock.calls.map(([method]) => method)).not.toContain("config/read");
  });

  it("reuses the existing app policy path for an active workspace plugin", async () => {
    const appCache = await cacheApps([appInfo("workspace-data-app", true)]);
    const methods: string[] = [];

    const config = await buildCodexPluginThreadConfig({
      pluginConfig: codexPluginConfig({
        plugins: {
          workspaceData: {
            marketplaceName: CODEX_PLUGINS_WORKSPACE_MARKETPLACE_NAME,
            pluginName: "workspace-data@workspace-directory",
            allow_destructive_actions: false,
          },
        },
      }),
      appCache,
      appCacheKey: "runtime",
      nowMs: 1,
      request: async (method, params) => {
        methods.push(method);
        if (method === "config/read") {
          return { config: {}, layers: [] };
        }
        if (method === "plugin/installed") {
          expect(params).toEqual({});
          return pluginInstalled(
            [
              pluginSummary("workspace-data@workspace-directory", {
                remotePluginId: "plugin_workspace_data",
                installed: true,
                enabled: true,
              }),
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

    expect(methods).toStrictEqual(["plugin/installed", "plugin/read", "config/read"]);
    expect(config.configPatch?.apps).toEqual({
      _default: disabledAppPolicy,
      "workspace-data-app": {
        enabled: true,
        destructive_enabled: false,
        open_world_enabled: true,
      },
    });
    expect(config.policyContext.apps["workspace-data-app"]).toMatchObject({
      configKey: "workspaceData",
      marketplaceName: CODEX_PLUGINS_WORKSPACE_MARKETPLACE_NAME,
      pluginName: "workspace-data@workspace-directory",
      destructiveApprovalMode: "deny",
    });
    expect(config.diagnostics).toStrictEqual([]);
  });

  it("exposes an owner-installed repository plugin and its authorized GitHub app", async () => {
    const appCache = await cacheApps([appInfo("github-app", true)]);
    const methods: string[] = [];

    const config = await buildCodexPluginThreadConfig({
      pluginConfig: companySecurityReviewPluginConfig(),
      appCache,
      appCacheKey: "runtime",
      configCwd: "/repo/company",
      nowMs: 1,
      request: async (method, params) => {
        methods.push(method);
        if (method === "plugin/installed") {
          expect(params).toEqual({ cwds: ["/repo/company"] });
          return pluginInstalled(
            [pluginSummary("security-review", { installed: true, enabled: true })],
            {
              name: "company-tools",
              path: "/repo/company/.agents/plugins/marketplace.json",
            },
          );
        }
        if (method === "plugin/read") {
          expect(params).toEqual({
            marketplacePath: "/repo/company/.agents/plugins/marketplace.json",
            pluginName: "security-review",
          });
          return pluginDetail("security-review", [appSummary("github-app")], {
            mcpServers: ["github"],
            marketplaceName: "company-tools",
            marketplacePath: "/repo/company/.agents/plugins/marketplace.json",
          });
        }
        if (method === "config/read") {
          expect(params).toEqual({ includeLayers: true, cwd: "/repo/company" });
          return { config: {}, layers: [] };
        }
        throw new Error(`unexpected request ${method}`);
      },
    });

    expect(methods).toEqual(["plugin/installed", "plugin/read", "config/read"]);
    expect(config.policyContext.apps["github-app"]).toMatchObject({
      configKey: "security-review@company-tools",
      marketplaceName: "company-tools",
      pluginName: "security-review",
      mcpServerNames: ["github"],
    });
    expect(config.diagnostics).toEqual([]);
  });

  it("does not silently install an uninstalled repository plugin during a model turn", async () => {
    const appCache = await cacheApps([]);
    const requests: string[] = [];

    const config = await buildCodexPluginThreadConfig({
      pluginConfig: companySecurityReviewPluginConfig(),
      appCache,
      appCacheKey: "runtime",
      configCwd: "/repo/company",
      nowMs: 1,
      request: async (method, params) => {
        requests.push(method);
        if (method === "plugin/installed") {
          expect(params).toEqual({ cwds: ["/repo/company"] });
          return {
            marketplaces: [],
            marketplaceLoadErrors: [],
          } satisfies v2.PluginInstalledResponse;
        }
        if (method === "plugin/search") {
          expect(params).toEqual({
            cwds: ["/repo/company"],
            searchTerm: "security-review",
            limit: 16,
          });
          return pluginSearch(
            [pluginSummary("security-review", { installed: false, enabled: false })],
            {
              name: "company-tools",
              path: "/repo/company/.agents/plugins/marketplace.json",
            },
          );
        }
        if (method === "plugin/read") {
          return pluginDetail("security-review", [], {
            marketplaceName: "company-tools",
            marketplacePath: "/repo/company/.agents/plugins/marketplace.json",
          });
        }
        if (method === "config/read") {
          return { config: {}, layers: [] };
        }
        throw new Error(`unexpected request ${method}`);
      },
    });

    expect(requests).not.toContain("plugin/install");
    expect(config.configPatch?.apps).toEqual({
      _default: disabledAppPolicy,
    });
    expect(config.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "plugin_activation_failed",
        message: expect.stringContaining("/codex plugins install security-review@company-tools"),
      }),
    );
  });

  it("does not silently reactivate an owner-installed but disabled repository plugin", async () => {
    const appCache = await cacheApps([]);
    const methods: string[] = [];

    const config = await buildCodexPluginThreadConfig({
      pluginConfig: companySecurityReviewPluginConfig(),
      appCache,
      appCacheKey: "runtime",
      configCwd: "/repo/company",
      nowMs: 1,
      request: async (method) => {
        methods.push(method);
        if (method === "plugin/installed") {
          return pluginInstalled(
            [pluginSummary("security-review", { installed: true, enabled: false })],
            {
              name: "company-tools",
              path: "/repo/company/.agents/plugins/marketplace.json",
            },
          );
        }
        if (method === "plugin/read") {
          return pluginDetail("security-review", [], {
            marketplaceName: "company-tools",
            marketplacePath: "/repo/company/.agents/plugins/marketplace.json",
          });
        }
        if (method === "config/read") {
          return { config: {}, layers: [] };
        }
        throw new Error(`unexpected request ${method}`);
      },
    });

    expect(methods).toEqual(["plugin/installed", "plugin/read"]);
    expect(methods).not.toContain("plugin/install");
    expect(config.configPatch).toEqual(disabledAppsConfig);
    expect(config.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "plugin_activation_failed",
        message: expect.stringContaining("/codex plugins install security-review@company-tools"),
      }),
    );
  });

  it.each([
    { global: true, override: false, mode: "deny" },
    { global: false, override: true, mode: "allow" },
  ] as const)(
    "applies destructive override $override over global $global policy",
    async ({ global, override, mode }) => {
      const config = await buildReadyGoogleCalendarThreadConfig(
        codexPluginConfig({
          allow_destructive_actions: global,
          plugins: {
            "google-calendar": curatedPlugin("google-calendar", {
              allow_destructive_actions: override,
            }),
          },
        }),
      );
      const apps = config.configPatch?.apps as Record<string, unknown> | undefined;
      expect(apps?.["google-calendar-app"]).toEqual({
        enabled: true,
        destructive_enabled: override,
        open_world_enabled: true,
      });
      for (const key of ["default_tools_enabled", "approvals_reviewer", "tools"]) {
        expect(apps?.["google-calendar-app"]).not.toHaveProperty(key);
      }
      expect(config.policyContext.apps["google-calendar-app"]).toMatchObject({
        allowDestructiveActions: override,
        destructiveApprovalMode: mode,
      });
    },
  );

  it("projects ask approvals for literal __proto__ keys without changing saved settings", async () => {
    const title = "__proto__";
    const nativeConfig = {
      apps: {
        "google-calendar-app": {
          links: {
            [title]: {
              approvals_reviewer: "auto_review",
              default_tools_approval_mode: "approve",
            },
          },
          tools: {
            "calendar/create": { approval_mode: "approve", enabled: false },
            "calendar/read": { approval_mode: "approve", enabled: false },
            [title]: { approval_mode: "approve", enabled: true },
          },
        },
      },
    } satisfies JsonObject;
    const savedConfig = structuredClone(nativeConfig);
    const calendarApp: v2.AppInfo = {
      ...appInfo("google-calendar-app", true),
      toolSummaries: [
        {
          name: "calendar/create",
          title: null,
          description: "Synthetic calendar action.",
          isEnabled: false,
          disabledReason: "App policy",
          isReadOnly: false,
        },
        {
          name: "calendar/read",
          title: null,
          description: "Synthetic calendar action.",
          isEnabled: false,
          disabledReason: "App policy",
          isReadOnly: true,
        },
        {
          name: "calendar/update",
          title,
          description: "Synthetic calendar action.",
          isEnabled: true,
          disabledReason: null,
          isReadOnly: false,
        },
      ],
    };
    const appCache = await cacheApps([calendarApp]);
    const request = vi.fn(async (method: string, params?: unknown) => {
      if (method === "plugin/installed" || method === "plugin/list") {
        return pluginList([pluginSummary("google-calendar", { installed: true, enabled: true })]);
      }
      if (method === "plugin/read") {
        return pluginDetail("google-calendar", [appSummary("google-calendar-app")], {
          mcpServers: ["google-calendar"],
        });
      }
      if (method === "config/read") {
        expect(params).toEqual({ includeLayers: true, cwd: "/repo/project" });
        return { config: nativeConfig, layers: [] };
      }
      throw new Error(`unexpected request ${method}`);
    });

    const build = () =>
      buildCodexPluginThreadConfig({
        pluginConfig: calendarPluginConfig({ allow_destructive_actions: "ask" }),
        appCache,
        appCacheKey: "runtime",
        configCwd: "/repo/project",
        nowMs: 1,
        request,
      });
    const config = await build();
    expect(config.configPatch?.apps).toMatchObject({
      "google-calendar-app": {
        enabled: true,
        approvals_reviewer: "user",
        destructive_enabled: true,
        open_world_enabled: true,
        default_tools_approval_mode: "auto",
        links: {
          [title]: { approvals_reviewer: "user", default_tools_approval_mode: "auto" },
        },
        tools: {
          "calendar/create": { approval_mode: "auto" },
          [title]: { approval_mode: "auto" },
        },
      },
    });
    expect(mergeCodexThreadConfigs(nativeConfig, config.configPatch)?.apps).toMatchObject({
      "google-calendar-app": {
        tools: {
          "calendar/create": { approval_mode: "auto", enabled: false },
          "calendar/read": { approval_mode: "approve", enabled: false },
          [title]: { approval_mode: "auto" },
        },
      },
    });
    expect(config.configPatch).not.toHaveProperty("approvals_reviewer");
    expect(config.policyContext.apps["google-calendar-app"]).toMatchObject({
      allowDestructiveActions: true,
      destructiveApprovalMode: "ask",
    });
    expect(config.diagnostics).toEqual([]);
    expect(nativeConfig).toEqual(savedConfig);
    expect((await build()).fingerprint).toBe(config.fingerprint);
    Object.assign(nativeConfig.apps["google-calendar-app"].links, {
      second: { approvals_reviewer: "auto_review" },
    });
    const addedLink = await build();
    expect(addedLink.fingerprint).not.toBe(config.fingerprint);
    expect(addedLink.configPatch?.apps).toMatchObject({
      "google-calendar-app": {
        links: { second: { approvals_reviewer: "user", default_tools_approval_mode: "auto" } },
      },
    });
    Object.assign(nativeConfig.apps["google-calendar-app"].tools, {
      "calendar/update": { approval_mode: "approve" },
    });
    const addedTool = await build();
    expect(addedTool.fingerprint).not.toBe(addedLink.fingerprint);
    expect(addedTool.configPatch?.apps).toMatchObject({
      "google-calendar-app": { tools: { "calendar/update": { approval_mode: "auto" } } },
    });
    expect(request.mock.calls.filter(([method]) => method === "config/read")).toHaveLength(4);
    expect(request.mock.calls.map(([method]) => method)).not.toContain("config/batchWrite");
    expect(request.mock.calls.map(([method]) => method)).not.toContain("config/value/write");
  });

  it("applies the resolved per-plugin auto reviewer policy over global ask", async () => {
    const config = await buildReadyGoogleCalendarThreadConfig(
      codexPluginConfig({
        allow_destructive_actions: "ask",
        plugins: {
          "google-calendar": curatedPlugin("google-calendar", {
            allow_destructive_actions: "auto",
          }),
        },
      }),
    );

    const apps = config.configPatch?.apps as Record<string, unknown> | undefined;
    const app = apps?.["google-calendar-app"] as Record<string, unknown> | undefined;
    expect(app?.approvals_reviewer).toBeUndefined();
    expect(config.policyContext.apps["google-calendar-app"]?.destructiveApprovalMode).toBe("auto");
  });

  it("rebuilds persisted app policy with the same reviewer precedence", () => {
    const configPatch = buildCodexPluginAppsConfigPatchFromPolicyContext({
      fingerprint: "policy",
      apps: {
        "ask-app": {
          configKey: "ask",
          marketplaceName: CODEX_PLUGINS_MARKETPLACE_NAME,
          pluginName: "ask",
          allowDestructiveActions: true,
          destructiveApprovalMode: "ask",
          mcpServerNames: ["ask"],
        },
        "auto-app": {
          configKey: "auto",
          marketplaceName: CODEX_PLUGINS_MARKETPLACE_NAME,
          pluginName: "auto",
          allowDestructiveActions: true,
          destructiveApprovalMode: "auto",
          mcpServerNames: ["auto"],
        },
      },
      pluginAppIds: {
        ask: ["ask-app"],
        auto: ["auto-app"],
      },
    });

    expect(configPatch).toEqual({
      apps: {
        _default: disabledAppPolicy,
        "ask-app": {
          enabled: true,
          approvals_reviewer: "user",
          destructive_enabled: true,
          open_world_enabled: true,
          default_tools_approval_mode: "auto",
        },
        "auto-app": {
          enabled: true,
          destructive_enabled: true,
          open_world_enabled: true,
        },
      },
    });
    expect(configPatch).not.toHaveProperty("approvals_reviewer");
  });

  it.each([
    {
      name: "read-only",
      appConfig: { tools: { linear_fetch: { approval_mode: "approve" } } },
      allowAllPlugins: false,
    },
    {
      name: "cleared",
      appConfig: {
        tools: { linear_save_issue: { approval_mode: null } },
        links: { account: { approvals_reviewer: null, default_tools_approval_mode: null } },
      },
      allowAllPlugins: true,
    },
  ])(
    "keeps ask policy apps with $name overrides (account-wide: $allowAllPlugins)",
    async ({ appConfig, allowAllPlugins }) => {
      const linearApp: v2.AppInfo = {
        ...appInfo("linear", true),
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
            name: "save_issue",
            title: "linear/save_issue",
            description: "Create or update a Linear issue.",
            isEnabled: true,
            disabledReason: null,
            isReadOnly: false,
          },
        ],
      };
      const appCache = await cacheApps([linearApp]);
      const request = vi.fn(async (method: string, params?: unknown) => {
        if (method === "app/installed" || method === "app/read") {
          return codexAppInventoryResponse(
            method,
            [linearApp],
            // SAFETY: the dispatcher supplies the narrowed inventory method's parameters.
            params as CodexAppServerRequestParams<typeof method>,
          );
        }
        if (method === "plugin/installed" || method === "plugin/list") {
          return pluginList([pluginSummary("linear", { installed: true, enabled: true })]);
        }
        if (method === "plugin/read") {
          return pluginDetail("linear", [appSummary("linear")], { mcpServers: ["linear"] });
        }
        if (method === "config/read") {
          expect(params).toEqual({ includeLayers: true, cwd: "/repo/project" });
          return {
            config: {
              apps: {
                linear: appConfig,
              },
            },
            layers: [],
          };
        }
        throw new Error(`unexpected request ${method}`);
      });

      const config = await buildCodexPluginThreadConfig({
        pluginConfig: codexPluginConfig({
          allow_all_plugins: allowAllPlugins,
          allow_destructive_actions: "ask",
          plugins: allowAllPlugins ? {} : { linear: curatedPlugin("linear") },
        }),
        appCache,
        appCacheKey: "runtime",
        configCwd: "/repo/project",
        nowMs: 1,
        request,
      });

      expect(config.configPatch).toEqual({
        apps: {
          _default: disabledAppPolicy,
          linear: {
            enabled: true,
            approvals_reviewer: "user",
            destructive_enabled: true,
            open_world_enabled: true,
            default_tools_approval_mode: "auto",
          },
        },
      });
      expect(config.provisionalAppIds).toEqual(["linear"]);
      expect(config.diagnostics).toStrictEqual([]);
      expect(request.mock.calls.filter(([method]) => method === "config/read")).toHaveLength(1);
      expect(request.mock.calls.map(([method]) => method)).not.toContain("config/batchWrite");
    },
  );

  it.each([
    ...[
      { type: "legacyManagedConfigTomlFromFile", file: "/etc/codex/managed_config.toml" },
      { type: "legacyManagedConfigTomlFromMdm" },
      { type: "futureConfigSource" },
    ].map((name) => ({ name, hasApps: true, disabled: false })),
    { name: { type: "futureConfigSource" }, hasApps: true, disabled: true },
    { name: { type: "futureConfigSource" }, hasApps: false, disabled: false },
  ])(
    "contains $name.type app policy, apps=$hasApps disabled=$disabled",
    async ({ name, hasApps, disabled }) => {
      const request = vi.fn(async (method: string) => {
        if (method === "app/installed" || method === "app/read") {
          return codexAppInventoryResponse(method, [appInfo("calendar-app", true)]);
        }
        if (method === "config/read") {
          return {
            config: {},
            layers: [
              {
                name,
                config: hasApps
                  ? { apps: { "calendar-app": { approvals_reviewer: "auto_review" } } }
                  : { model: "gpt-5.6-luna" },
                disabledReason: disabled ? "inactive policy" : null,
              },
            ],
          };
        }
        throw new Error(`unexpected request ${method}`);
      });
      const build = buildCodexPluginThreadConfig({
        pluginConfig: codexPluginConfig({
          allow_all_plugins: true,
          allow_destructive_actions: "ask",
        }),
        appCacheKey: "runtime",
        request,
      });

      if (hasApps && !disabled) {
        await expect(build).rejects.toThrow("Could not verify the Codex app allowlist");
      } else {
        const config = await build;
        expect(config.policyContext.apps["calendar-app"]).toMatchObject({
          destructiveApprovalMode: "ask",
        });
        expect(config.diagnostics).toEqual([]);
      }
      expect(request.mock.calls.map(([method]) => method)).not.toContain("config/batchWrite");
      expect(request.mock.calls.map(([method]) => method)).not.toContain("config/value/write");
    },
  );

  it("exposes ready and default-disabled authorized account apps from a complete inventory", async () => {
    const pluginConfig = codexPluginConfig({
      allow_all_plugins: true,
      allow_destructive_actions: false,
    });
    const installedParams: CodexAppServerRequestParams<"app/installed">[] = [];
    const accountApps = [
      { ...appInfo("chatgpt-meetings", true), name: "ChatGPT Meetings" },
      appInfo("disabled-account-app", true, false),
      appInfo("inaccessible-app", false),
      { ...appInfo("slack", true), name: "Slack" },
    ];
    const config = await buildCodexPluginThreadConfig({
      pluginConfig,
      appCacheKey: "runtime",
      request: async (method, rawParams) => {
        if (method === "config/read") {
          expect(rawParams).toEqual({ includeLayers: true });
          return { config: {}, layers: [] };
        }
        if (method !== "app/installed" && method !== "app/read") {
          throw new Error(`unexpected request ${method}`);
        }
        if (method === "app/installed") {
          installedParams.push(rawParams as CodexAppServerRequestParams<"app/installed">);
        }
        return codexAppInventoryResponse(method, accountApps);
      },
    });

    expect(installedParams).toEqual([{ forceRefresh: true }]);
    expect(config.configPatch).toEqual({
      apps: {
        _default: disabledAppPolicy,
        "chatgpt-meetings": {
          enabled: true,
          destructive_enabled: false,
          open_world_enabled: true,
        },
        "disabled-account-app": {
          enabled: true,
          destructive_enabled: false,
          open_world_enabled: true,
        },
        slack: {
          enabled: true,
          destructive_enabled: false,
          open_world_enabled: true,
        },
      },
    });
    expect(config.policyContext.apps).toEqual({
      "chatgpt-meetings": {
        source: "account",
        appName: "ChatGPT Meetings",
        allowDestructiveActions: false,
        allowOpenWorld: true,
        destructiveApprovalMode: "deny",
        mcpServerNames: [],
      },
      "disabled-account-app": {
        source: "account",
        appName: "disabled-account-app",
        allowDestructiveActions: false,
        allowOpenWorld: true,
        destructiveApprovalMode: "deny",
        mcpServerNames: [],
      },
      slack: {
        source: "account",
        appName: "Slack",
        allowDestructiveActions: false,
        allowOpenWorld: true,
        destructiveApprovalMode: "deny",
        mcpServerNames: [],
      },
    });
    expect(config.provisionalAppIds).toEqual(["chatgpt-meetings", "disabled-account-app", "slack"]);
    expect(config.diagnostics).toStrictEqual([]);
  });

  it("does not admit unauthorized or tool-blocked account apps", async () => {
    const accountApps = [
      appInfo("tool-blocked-account-app", true),
      appInfo("unauthorized-account-app", false),
    ];
    const request = vi.fn(async (method: string) => {
      if (method === "app/installed" || method === "app/read") {
        return codexAppInventoryResponse(method, accountApps, undefined, {
          callableByAppId: { "tool-blocked-account-app": false },
        });
      }
      if (method === "config/read") {
        return { config: {}, layers: [] };
      }
      throw new Error(`unexpected request ${method}`);
    });

    const config = await buildCodexPluginThreadConfig({
      pluginConfig: codexPluginConfig({ allow_all_plugins: true }),
      appCacheKey: "runtime",
      request,
    });

    expect(config.configPatch).toEqual(disabledAppsConfig);
    expect(config.policyContext.apps).toStrictEqual({});
    expect(config.provisionalAppIds).toBeUndefined();
    expect(config.diagnostics).toStrictEqual([]);
  });

  it.each([
    {
      name: "excludes an account app explicitly disabled by project config",
      layers: [
        {
          name: { type: "project", dotCodexFolder: "/repo/project/.codex" },
          config: { apps: { "chatgpt-meetings": { enabled: false } } },
          disabledReason: null,
        },
      ],
      meetingsExposed: false,
      slackExposed: true,
    },
    {
      name: "uses the highest-precedence account app configuration",
      layers: [
        {
          name: { type: "project", dotCodexFolder: "/repo/project/.codex" },
          config: { apps: { "chatgpt-meetings": { enabled: true } } },
          disabledReason: null,
        },
        {
          name: { type: "user", file: "/home/test/.codex/config.toml", profile: null },
          config: { apps: { "chatgpt-meetings": { enabled: false } } },
          disabledReason: null,
        },
      ],
      meetingsExposed: true,
      slackExposed: true,
    },
    {
      name: "refuses ask account apps when config cannot be read",
      ask: true,
      configUnavailable: true,
      meetingsExposed: false,
      slackExposed: false,
    },
  ] satisfies Array<{
    name: string;
    layers?: Array<NativeConfigLayer>;
    configUnavailable?: boolean;
    ask?: boolean;
    meetingsExposed: boolean;
    slackExposed: boolean;
  }>)(
    "$name",
    async ({
      layers,
      configUnavailable,
      ask,
      meetingsExposed,
      slackExposed,
    }: {
      layers?: Array<NativeConfigLayer>;
      configUnavailable?: boolean;
      ask?: boolean;
      meetingsExposed: boolean;
      slackExposed: boolean;
    }) => {
      const accountApps = [appInfo("chatgpt-meetings", true, false), appInfo("slack", true)];
      const request = vi.fn(async (method: string, params?: unknown) => {
        if (method === "app/installed" || method === "app/read") {
          return codexAppInventoryResponse(method, accountApps);
        }
        if (method === "config/read") {
          expect(params).toEqual({ includeLayers: true, cwd: "/repo/project" });
          if (configUnavailable) {
            throw new Error("config unavailable");
          }
          return { config: {}, layers };
        }
        throw new Error(`unexpected request ${method}`);
      });

      const build = buildCodexPluginThreadConfig({
        pluginConfig: codexPluginConfig({
          allow_all_plugins: true,
          ...(ask ? { allow_destructive_actions: "ask" } : {}),
        }),
        configCwd: "/repo/project",
        appCacheKey: "runtime",
        request,
      });

      if (configUnavailable) {
        await expect(build).rejects.toThrow("Could not verify the Codex app allowlist");
        expect(request.mock.calls.filter(([method]) => method === "config/read")).toHaveLength(1);
        return;
      }
      const config = await build;

      const apps = config.configPatch?.apps as Record<string, unknown> | undefined;
      expect(Object.hasOwn(apps ?? {}, "chatgpt-meetings")).toBe(meetingsExposed);
      expect(Object.hasOwn(apps ?? {}, "slack")).toBe(slackExposed);
      expect(config.provisionalAppIds ?? []).toEqual(
        [meetingsExposed ? "chatgpt-meetings" : null, slackExposed ? "slack" : null]
          .filter((appId): appId is string => appId !== null)
          .toSorted(),
      );
      expect(request.mock.calls.filter(([method]) => method === "config/read")).toHaveLength(1);
    },
  );

  it.each([
    {
      name: "does not re-admit an explicitly disabled curated plugin app",
      configKey: "google-calendar",
      marketplaceName: CODEX_PLUGINS_MARKETPLACE_NAME,
      pluginName: "google-calendar",
      pluginDisplayName: "Google Calendar",
      enabled: false,
      detailUnavailable: false,
      exposesDisplayName: false,
    },
    {
      name: "does not expose an ambiguously owned curated plugin app",
      configKey: "google-calendar",
      marketplaceName: CODEX_PLUGINS_MARKETPLACE_NAME,
      pluginName: "google-calendar",
      pluginDisplayName: "Google Calendar",
      enabled: true,
      detailUnavailable: true,
      exposesDisplayName: true,
    },
    {
      name: "does not re-admit an explicitly disabled workspace plugin app",
      configKey: "workspaceData",
      marketplaceName: CODEX_PLUGINS_WORKSPACE_MARKETPLACE_NAME,
      pluginName: "workspace-data@workspace-directory",
      pluginDisplayName: "Workspace Data",
      enabled: false,
      detailUnavailable: false,
      exposesDisplayName: false,
    },
  ])("$name", async (testCase) => {
    const ownedApp = {
      ...appInfo("plugin-owned-app", true),
      pluginDisplayNames: testCase.exposesDisplayName ? [testCase.pluginDisplayName] : [],
    };
    const accountApps = [ownedApp, appInfo("unrelated-slack-app", true)];
    const request = vi.fn(async (method: string, params?: unknown) => {
      if (method === "app/installed" || method === "app/read") {
        return codexAppInventoryResponse(method, accountApps);
      }
      if (method === "plugin/installed") {
        return pluginInstalled(
          [
            pluginSummary(testCase.pluginName, {
              ...(testCase.exposesDisplayName ? { name: testCase.pluginDisplayName } : {}),
              ...(testCase.marketplaceName === CODEX_PLUGINS_WORKSPACE_MARKETPLACE_NAME
                ? { remotePluginId: "plugin_workspace_data" }
                : {}),
              installed: true,
              enabled: true,
            }),
          ],
          testCase.marketplaceName === CODEX_PLUGINS_WORKSPACE_MARKETPLACE_NAME
            ? { name: CODEX_PLUGINS_WORKSPACE_MARKETPLACE_NAME, path: null }
            : {},
        );
      }
      if (method === "plugin/read") {
        if (testCase.detailUnavailable) {
          throw new Error("plugin detail unavailable");
        }
        return pluginDetail(
          testCase.pluginName,
          [appSummary("plugin-owned-app")],
          testCase.marketplaceName === CODEX_PLUGINS_WORKSPACE_MARKETPLACE_NAME
            ? { marketplaceName: CODEX_PLUGINS_WORKSPACE_MARKETPLACE_NAME, marketplacePath: null }
            : {},
        );
      }
      if (method === "config/read") {
        expect(params).toEqual({ includeLayers: true });
        return { config: {}, layers: [] };
      }
      throw new Error(`unexpected request ${method}`);
    });

    const config = await buildCodexPluginThreadConfig({
      pluginConfig: codexPluginConfig({
        allow_all_plugins: true,
        plugins: {
          [testCase.configKey]: {
            enabled: testCase.enabled,
            marketplaceName: testCase.marketplaceName,
            pluginName: testCase.pluginName,
          },
        },
      }),
      appCacheKey: "runtime",
      request,
    });

    expect(config.configPatch?.apps).not.toHaveProperty("plugin-owned-app");
    expect(config.configPatch?.apps).toMatchObject({
      "unrelated-slack-app": { enabled: true },
    });
    expect(config.policyContext.apps).not.toHaveProperty("plugin-owned-app");
    expect(config.provisionalAppIds).toEqual(["unrelated-slack-app"]);
    expect(request.mock.calls.map(([method]) => method)).not.toContain("plugin/install");
    if (testCase.detailUnavailable) {
      expect(config.diagnostics).toContainEqual(
        expect.objectContaining({ code: "app_ownership_ambiguous" }),
      );
    }
  });

  it("keeps account apps available when a disabled workspace plugin is missing", async () => {
    const request = vi.fn(async (method: string) => {
      if (method === "app/installed" || method === "app/read") {
        return codexAppInventoryResponse(method, [
          appInfo("plugin-owned-app", true),
          appInfo("unrelated-slack-app", true),
        ]);
      }
      if (method === "plugin/installed") {
        return pluginInstalled([]);
      }
      if (method === "config/read") {
        return { config: {}, layers: [] };
      }
      throw new Error(`unexpected request ${method}`);
    });

    const config = await buildCodexPluginThreadConfig({
      pluginConfig: codexPluginConfig({
        allow_all_plugins: true,
        plugins: {
          workspaceData: {
            enabled: false,
            marketplaceName: CODEX_PLUGINS_WORKSPACE_MARKETPLACE_NAME,
            pluginName: "workspace-data@workspace-directory",
          },
        },
      }),
      appCacheKey: "runtime",
      request,
    });

    expect(config.configPatch?.apps).toMatchObject({
      "plugin-owned-app": { enabled: true },
      "unrelated-slack-app": { enabled: true },
    });
    expect(config.provisionalAppIds).toEqual(["plugin-owned-app", "unrelated-slack-app"]);
    expect(config.diagnostics).toContainEqual(
      expect.objectContaining({ code: "marketplace_missing" }),
    );
  });

  it.each([
    {
      name: "preserves denied enterprise ownership",
      detailUnavailable: false,
      marketplaceName: "company-tools",
    },
    {
      name: "fails closed for unavailable enterprise ownership",
      detailUnavailable: true,
      marketplaceName: "company-tools",
    },
    {
      name: "preserves denied curated ownership",
      detailUnavailable: false,
      marketplaceName: CODEX_PLUGINS_MARKETPLACE_NAME,
    },
    {
      name: "fails closed for unavailable curated ownership",
      detailUnavailable: true,
      marketplaceName: CODEX_PLUGINS_MARKETPLACE_NAME,
    },
  ])(
    "$name for an administrator-disabled marketplace plugin",
    async ({ detailUnavailable, marketplaceName }) => {
      const marketplacePath = `/marketplaces/${marketplaceName}/marketplace.json`;
      const request = vi.fn(async (method: string) => {
        if (method === "app/installed" || method === "app/read") {
          return codexAppInventoryResponse(method, [
            appInfo("admin-denied-app", true),
            appInfo("unrelated-slack-app", true),
          ]);
        }
        if (method === "plugin/installed" || method === "plugin/list") {
          const summaries = [
            pluginSummary("security-review", {
              installed: true,
              enabled: true,
              availability: "DISABLED_BY_ADMIN",
            }),
          ];
          const marketplace = { name: marketplaceName, path: marketplacePath };
          return method === "plugin/installed"
            ? pluginInstalled(summaries, marketplace)
            : pluginList(summaries, marketplace);
        }
        if (method === "plugin/read") {
          if (detailUnavailable) {
            throw new Error("administrator denied plugin ownership details");
          }
          return pluginDetail("security-review", [appSummary("admin-denied-app")], {
            marketplaceName,
            marketplacePath,
          });
        }
        if (method === "config/read") {
          return { config: {}, layers: [] };
        }
        throw new Error(`unexpected request ${method}`);
      });

      const config = await buildCodexPluginThreadConfig({
        pluginConfig: codexPluginConfig({
          allow_all_plugins: true,
          plugins: {
            security: {
              marketplaceName,
              pluginName: "security-review",
            },
          },
        }),
        appCacheKey: "runtime",
        request,
      });

      expect(config.configPatch?.apps).not.toHaveProperty("admin-denied-app");
      expect(config.policyContext.apps).not.toHaveProperty("admin-denied-app");
      expect(config.diagnostics).toContainEqual(
        expect.objectContaining({ code: "plugin_disabled" }),
      );
      if (detailUnavailable) {
        expect(config.configPatch?.apps).not.toHaveProperty("unrelated-slack-app");
        expect(config.diagnostics).toContainEqual(
          expect.objectContaining({ code: "account_app_ownership_unavailable" }),
        );
      } else {
        expect(config.configPatch?.apps).toHaveProperty("unrelated-slack-app");
      }
      expect(request.mock.calls.map(([method]) => method)).not.toContain("plugin/install");
    },
  );

  it.each([
    {
      name: "an enterprise plugin unavailable before installation",
      marketplaceName: "company-tools",
    },
    {
      name: "a curated plugin unavailable before installation",
      marketplaceName: CODEX_PLUGINS_MARKETPLACE_NAME,
    },
    {
      name: "a search fails after returning an unavailable plugin",
      marketplaceName: CODEX_PLUGINS_MARKETPLACE_NAME,
      failNextPage: true,
    },
  ])("fails closed when $name", async ({ marketplaceName, failNextPage }) => {
    const request = vi.fn(async (method: string, params?: unknown) => {
      if (method === "app/installed" || method === "app/read") {
        return codexAppInventoryResponse(method, [
          appInfo("admin-denied-app", true),
          appInfo("unrelated-slack-app", true),
        ]);
      }
      const marketplace = { name: marketplaceName, path: "/company/marketplace.json" };
      if (method === "plugin/installed") {
        return pluginInstalled([], marketplace);
      }
      if (method === "plugin/search") {
        if ((params as v2.PluginSearchParams).cursor) {
          throw new Error("Search page unavailable");
        }
        return pluginSearch(
          [
            pluginSummary("security-review", {
              installed: false,
              enabled: false,
              availability: "DISABLED_BY_ADMIN",
            }),
          ],
          marketplace,
          failNextPage ? "next" : null,
        );
      }
      if (method === "config/read") {
        return { config: {}, layers: [] };
      }
      throw new Error(`unexpected request ${method}`);
    });

    const config = await buildCodexPluginThreadConfig({
      pluginConfig: codexPluginConfig({
        allow_all_plugins: true,
        plugins: {
          security: {
            marketplaceName,
            pluginName: "security-review",
          },
        },
      }),
      appCacheKey: "runtime",
      request,
    });

    expect(config.configPatch?.apps).not.toHaveProperty("admin-denied-app");
    expect(config.configPatch?.apps).not.toHaveProperty("unrelated-slack-app");
    expect(config.diagnostics).toContainEqual(
      expect.objectContaining({ code: "account_app_ownership_unavailable" }),
    );
    expect(request.mock.calls.map(([method]) => method)).not.toContain("plugin/install");
  });

  it("disables configured native apps when inventory fails under ask policy", async () => {
    const config = await buildCodexPluginThreadConfig({
      pluginConfig: codexPluginConfig({
        allow_all_plugins: true,
        allow_destructive_actions: "ask",
      }),
      appCacheKey: "runtime",
      request: async (method) => {
        if (method === "config/read") {
          return {
            config: {
              apps: {
                "chatgpt-meetings": {
                  enabled: true,
                  links: { account: { default_tools_approval_mode: "approve" } },
                },
              },
            },
            layers: [],
          };
        }
        if (method === "app/installed") {
          throw new Error("inventory unavailable");
        }
        throw new Error(`unexpected request ${method}`);
      },
    });

    expect(config.configPatch).toEqual(disabledAppsConfig);
    expect(config.policyContext.apps).toStrictEqual({});
    expect(config.diagnostics).toContainEqual({
      code: "account_app_inventory_unavailable",
      message: "Codex account app inventory was unavailable; account apps were not exposed.",
    });
  });

  it.each([
    {
      scope: "tool",
      appConfig: { tools: { import_meeting: { approval_mode: "approve" } } },
      expectedOverrides: { tools: { import_meeting: { approval_mode: "auto" } } },
    },
    {
      scope: "account",
      appConfig: { links: { account: { default_tools_approval_mode: "approve" } } },
      expectedOverrides: {
        links: { account: { approvals_reviewer: "user", default_tools_approval_mode: "auto" } },
      },
    },
  ])(
    "projects $scope approval overrides for account apps without writing native config",
    async ({ appConfig, expectedOverrides }) => {
      const savedAppConfig = structuredClone(appConfig);
      const request = vi.fn(async (method: string, params?: unknown) => {
        if (method === "app/installed" || method === "app/read") {
          return codexAppInventoryResponse(method, [
            { ...appInfo("chatgpt-meetings", true), name: "ChatGPT Meetings" },
          ]);
        }
        if (method === "config/read") {
          expect(params).toEqual({ includeLayers: true });
          return { config: { apps: { "chatgpt-meetings": appConfig } }, layers: [] };
        }
        throw new Error(`unexpected request ${method}`);
      });

      const config = await buildCodexPluginThreadConfig({
        pluginConfig: codexPluginConfig({
          allow_all_plugins: true,
          allow_destructive_actions: "ask",
        }),
        appCacheKey: "runtime",
        request,
      });

      expect((config.configPatch?.apps as Record<string, unknown>)?.["chatgpt-meetings"]).toEqual({
        enabled: true,
        approvals_reviewer: "user",
        destructive_enabled: true,
        open_world_enabled: true,
        default_tools_approval_mode: "auto",
        ...expectedOverrides,
      });
      expect(config.diagnostics).toEqual([]);
      expect(appConfig).toEqual(savedAppConfig);
      expect(request.mock.calls.filter(([method]) => method === "config/read")).toHaveLength(1);
      expect(request.mock.calls.map(([method]) => method)).not.toContain("config/batchWrite");
      expect(request.mock.calls.map(([method]) => method)).not.toContain("config/value/write");
    },
  );

  it("does not let per-plugin enablement override disabled native plugin support", async () => {
    const config = await buildCodexPluginThreadConfig({
      pluginConfig: {
        codexPlugins: {
          enabled: false,
          plugins: {
            "google-calendar": curatedPlugin("google-calendar", { enabled: true }),
          },
        },
      },
      appCacheKey: "runtime",
      request: async (method) => {
        throw new Error(`unexpected request ${method}`);
      },
    });

    expect(config.enabled).toBe(false);
    expect(config.configPatch).toEqual(disabledAppsConfig);
    expect(config.policyContext.apps).toStrictEqual({});
    expect(config.diagnostics).toStrictEqual([]);
  });

  const appPolicyCases: Array<{
    name: string;
    appEnabled: boolean;
    layers?: Array<NativeConfigLayer>;
    configUnavailable?: boolean;
    exposed: boolean;
  }> = [
    {
      name: "blocks an explicit app-specific Codex disable",
      appEnabled: true,
      layers: [
        {
          name: { type: "project", dotCodexFolder: "/repo/project/.codex" },
          config: { apps: { "google-calendar-app": { enabled: false } } },
          disabledReason: null,
        },
      ],
      exposed: false,
    },
    {
      name: "ignores disabled config layers when deciding plugin admission",
      appEnabled: false,
      layers: [
        {
          name: { type: "project", dotCodexFolder: "/repo/untrusted/.codex" },
          config: { apps: { "google-calendar-app": { enabled: false } } },
          disabledReason: "untrusted project",
        },
        {
          name: { type: "user", file: "/home/test/.codex/config.toml", profile: null },
          config: { apps: { _default: { enabled: false } } },
          disabledReason: null,
        },
      ],
      exposed: true,
    },
    {
      name: "fails closed when Codex config layers cannot be inspected for a globally ready app",
      appEnabled: true,
      configUnavailable: true,
      exposed: false,
    },
  ];

  it.each(appPolicyCases)(
    "$name",
    async ({
      layers,
      configUnavailable,
      exposed,
      appEnabled,
    }: {
      layers?: Array<NativeConfigLayer>;
      configUnavailable?: boolean;
      exposed: boolean;
      appEnabled: boolean;
    }) => {
      const app = appInfo("google-calendar-app", true, appEnabled);
      const appCache = await cacheApps([app]);

      const readyCalendarRequest = createReadyCalendarRequest();
      const request = vi.fn(async (method: string) => {
        if (method === "app/installed" || method === "app/read") {
          return codexAppInventoryResponse(method, [app]);
        }
        if (method === "config/read") {
          if (configUnavailable) {
            throw new Error("config unavailable");
          }
          return { config: {}, layers };
        }
        return readyCalendarRequest(method);
      });

      const build = buildCodexPluginThreadConfig({
        pluginConfig: calendarPluginConfig(),
        appCache,
        appCacheKey: "runtime",
        nowMs: 1,
        request,
      });

      if (configUnavailable) {
        await expect(build).rejects.toThrow("Could not verify the Codex app allowlist");
        expect(request.mock.calls.filter(([method]) => method === "config/read")).toHaveLength(1);
        return;
      }
      const config = await build;

      if (exposed) {
        expect(config.configPatch?.apps).toMatchObject({
          "google-calendar-app": { enabled: true },
        });
        expect(config.provisionalAppIds).toEqual(["google-calendar-app"]);
        expect(config.diagnostics).not.toContainEqual(
          expect.objectContaining({ code: "app_not_ready" }),
        );
      } else {
        expect(config.configPatch?.apps).not.toHaveProperty("google-calendar-app");
        expect(config.provisionalAppIds).toBeUndefined();
        expect(config.diagnostics).toContainEqual(
          expect.objectContaining({ code: "app_not_ready" }),
        );
      }
      expect(request).toHaveBeenCalledWith("config/read", { includeLayers: true });
    },
  );

  it("blocks an authorized enabled plugin app when no runtime tool is callable", async () => {
    const blockedApp = appInfo("google-calendar-app", true);
    const runtimeOptions = { callableByAppId: { "google-calendar-app": false } };
    const appCache = await cacheApps([blockedApp], runtimeOptions);
    const request = vi.fn(createReadyCalendarRequest());

    const config = await buildCodexPluginThreadConfig({
      pluginConfig: calendarPluginConfig(),
      appCache,
      appCacheKey: "runtime",
      nowMs: 1,
      request,
    });

    expect(config.configPatch?.apps).not.toHaveProperty("google-calendar-app");
    expect(config.provisionalAppIds).toBeUndefined();
    expect(config.diagnostics).toContainEqual(expect.objectContaining({ code: "app_not_ready" }));
  });

  it("refreshes missing app inventory when plugin activation becomes unnecessary", async () => {
    const appCache = new CodexAppInventoryCache();
    const installedParams: CodexAppServerRequestParams<"app/installed">[] = [];
    let pluginListCalls = 0;
    const request = vi.fn(async (method: string, params?: unknown) => {
      if (method === "config/read") {
        expect(params).toEqual({ includeLayers: true });
        return { config: {}, layers: [] };
      }
      if (method === "plugin/installed" || method === "plugin/list") {
        pluginListCalls += 1;
        const active = pluginListCalls > 1;
        return pluginList([
          pluginSummary("google-calendar", { installed: active, enabled: active }),
        ]);
      }
      if (method === "plugin/read") {
        return pluginDetail("google-calendar", [appSummary("google-calendar-app")]);
      }
      if (method === "app/installed" || method === "app/read") {
        if (method === "app/installed") {
          installedParams.push(params as CodexAppServerRequestParams<"app/installed">);
        }
        return codexAppInventoryResponse(method, [appInfo("google-calendar-app", true)]);
      }
      throw new Error(`unexpected request ${method}`);
    });

    const config = await buildCodexPluginThreadConfig({
      pluginConfig: calendarPluginConfig(),
      appCache,
      appCacheKey: "runtime",
      request,
    });

    expect(config.configPatch?.apps).toMatchObject({
      "google-calendar-app": {
        enabled: true,
      },
    });
    expect(request.mock.calls.map(([method]) => method)).not.toContain("plugin/install");
    expect(installedParams).toEqual([{ forceRefresh: true }]);
  });

  it("does not expose apps for plugins that OpenClaw policy leaves disabled", async () => {
    const appCache = await cacheApps([appInfo("google-calendar-app", true)]);

    const config = await buildCodexPluginThreadConfig({
      pluginConfig: codexPluginConfig({
        plugins: { "google-calendar": curatedPlugin("google-calendar", { enabled: false }) },
      }),
      appCache,
      appCacheKey: "runtime",
      nowMs: 1,
      request: async (method) => {
        if (method === "plugin/installed" || method === "plugin/list") {
          return pluginList([pluginSummary("google-calendar", { installed: true, enabled: true })]);
        }
        if (method === "config/read") {
          return { config: {}, layers: [] };
        }
        throw new Error(`unexpected request ${method}`);
      },
    });

    expect(config.configPatch).toEqual(disabledAppsConfig);
    expect(config.policyContext.apps).toStrictEqual({});
    expect(config.diagnostics).toStrictEqual([]);
  });

  it.each([false, true])(
    "repairs missing native plugin apps with a cold local cache: %s",
    async (cold) => {
      const appCache = cold ? new CodexAppInventoryCache() : await cacheApps([]);
      const installedParams: CodexAppServerRequestParams<"app/installed">[] = [];
      const readyCalendarRequest = createReadyCalendarRequest();
      const request = vi.fn(async (method: string, params?: unknown) => {
        if (method === "config/read") {
          expect(params).toEqual({ includeLayers: true });
          return { config: {}, layers: [] };
        }
        if (method === "app/installed" || method === "app/read") {
          if (method === "app/installed") {
            installedParams.push(params as CodexAppServerRequestParams<"app/installed">);
            if (!(params as CodexAppServerRequestParams<"app/installed">).forceRefresh) {
              return { apps: [] };
            }
          }
          return codexAppInventoryResponse(method, [appInfo("google-calendar-app", true)]);
        }
        return readyCalendarRequest(method);
      });

      const config = await buildCodexPluginThreadConfig({
        pluginConfig: calendarPluginConfig(),
        appCache,
        appCacheKey: "runtime",
        nowMs: 1,
        request,
      });

      expect(config.configPatch).not.toHaveProperty("approvals_reviewer");
      expect(config.configPatch?.apps).toEqual({
        _default: disabledAppPolicy,
        "google-calendar-app": {
          enabled: true,
          destructive_enabled: true,
          open_world_enabled: true,
        },
      });
      expect(config.policyContext.apps["google-calendar-app"]).toEqual({
        configKey: "google-calendar",
        marketplaceName: CODEX_PLUGINS_MARKETPLACE_NAME,
        pluginName: "google-calendar",
        allowDestructiveActions: true,
        allowOpenWorld: true,
        destructiveApprovalMode: "allow",
        mcpServerNames: [],
      });
      expect(config.diagnostics).toStrictEqual([]);
      expect(installedParams).toEqual([
        ...(cold ? [{ forceRefresh: false }] : []),
        { forceRefresh: true },
      ]);
    },
  );

  it.each(["missing", "inaccessible", "ready"] as const)(
    "bounds readiness repair for an initially %s app without relaxing policy",
    async (unavailable) => {
      const appCache = new CodexAppInventoryCache();
      const metadataCache = new CodexPluginMetadataCache();
      const initiallyReady = unavailable === "ready";
      let ready = initiallyReady;
      let denied = false;
      const request = vi.fn(async (method: string, params?: unknown) => {
        if (method === "plugin/installed") {
          return pluginInstalled([
            pluginSummary("google-calendar", { installed: true, enabled: true }),
          ]);
        }
        if (method === "plugin/read") {
          return pluginDetail("google-calendar", [appSummary("google-calendar-app")]);
        }
        if (method === "app/installed" || method === "app/read") {
          return codexAppInventoryResponse(
            method,
            !ready && unavailable === "missing" ? [] : [appInfo("google-calendar-app", ready)],
            params as CodexAppServerRequestParams<typeof method>,
          );
        }
        if (method === "config/read") {
          const config = { apps: { "google-calendar-app": { enabled: !denied } } };
          return { config, layers: [{ name: { type: "user" }, config }] };
        }
        throw new Error(`unexpected request ${method}`);
      });
      const threadId = "same-native-thread";
      const appCacheKey = "same-account";
      const key = resolveCodexPluginThreadAppCacheKey({ appCacheKey, threadId });
      await appCache.refreshNow({
        key,
        request: createCodexAppInventoryRequest({ request, threadId }),
        nowMs: 0,
        forceRefetch: false,
      });
      request.mockClear();
      const build = (nowMs: number) =>
        buildCodexPluginThreadConfig({
          pluginConfig: calendarPluginConfig(),
          appCache,
          metadataCache,
          appCacheKey,
          threadId,
          nowMs,
          request,
        });

      for (const nowMs of [1, 2, 3]) {
        const config = await build(nowMs);
        expect(Object.hasOwn(config.policyContext.apps, "google-calendar-app")).toBe(
          initiallyReady,
        );
        if (!initiallyReady) {
          expect(config.configPatch).toEqual(disabledAppsConfig);
        }
      }
      expect(request.mock.calls.filter(([method]) => method === "app/installed")).toEqual(
        initiallyReady ? [] : [["app/installed", { forceRefresh: true, threadId }]],
      );
      if (initiallyReady) {
        return;
      }

      ready = true;
      const recovered = await build(60_001);
      expect(recovered.policyContext.apps).toHaveProperty("google-calendar-app");
      expect(recovered.provisionalAppIds).toEqual(["google-calendar-app"]);
      expect(request.mock.calls.filter(([method]) => method === "app/installed")).toHaveLength(2);
      denied = true;
      const revoked = await build(60_002);
      expect(revoked.policyContext.apps).toEqual({});
      expect(revoked.configPatch).toEqual(disabledAppsConfig);
      expect(request.mock.calls.filter(([method]) => method === "app/installed")).toHaveLength(2);
      expect(request.mock.calls.filter(([method]) => method === "config/read")).toHaveLength(2);
    },
  );

  it("refreshes app inventory once for the union of all activated plugin apps", async () => {
    const metadataCache = new CodexPluginMetadataCache();
    const pluginNames = ["calendar", "meetings"] as const;
    const appInfos = pluginNames.map((name) => appInfo(`${name}-app`, true, false));
    const appCache = await cacheApps(appInfos);

    const activatedPlugins = new Set<string>();
    const request = vi.fn(async (method: string, params?: unknown) => {
      if (method === "plugin/installed" || method === "plugin/list") {
        return pluginList(
          pluginNames.map((name) =>
            pluginSummary(name, {
              installed: true,
              enabled: activatedPlugins.has(name),
            }),
          ),
        );
      }
      if (method === "plugin/read") {
        const pluginName = (params as v2.PluginReadParams).pluginName;
        return pluginDetail(pluginName, [appSummary(`${pluginName}-app`)]);
      }
      if (method === "plugin/install") {
        activatedPlugins.add((params as v2.PluginInstallParams).pluginName);
        return { authPolicy: "ON_USE", appsNeedingAuth: [] } satisfies v2.PluginInstallResponse;
      }
      if (method === "app/installed" || method === "app/read") {
        return codexAppInventoryResponse(
          method,
          pluginNames.map((name) => appInfo(`${name}-app`, true, activatedPlugins.has(name))),
        );
      }
      if (method === "config/read") {
        expect(params).toEqual({ includeLayers: true });
        return { config: {}, layers: [] };
      }
      throw new Error(`unexpected request ${method}`);
    });

    const config = await buildCodexPluginThreadConfig({
      pluginConfig: codexPluginConfig({
        plugins: {
          calendar: curatedPlugin("calendar"),
          meetings: curatedPlugin("meetings"),
        },
      }),
      appCache,
      appCacheKey: "runtime",
      metadataCache,
      nowMs: 1,
      request,
    });

    expect(config.configPatch?.apps).toMatchObject({
      "calendar-app": { enabled: true },
      "meetings-app": { enabled: true },
    });
    expect(config.provisionalAppIds).toEqual(["calendar-app", "meetings-app"]);
    expect(request.mock.calls.filter(([method]) => method === "plugin/install")).toHaveLength(2);
    expect(request.mock.calls.filter(([method]) => method === "app/installed")).toEqual([
      ["app/installed", { forceRefresh: true }],
    ]);
    expect(request.mock.calls.filter(([method]) => method === "app/read")).toEqual([
      ["app/read", { appIds: ["calendar-app", "meetings-app"], includeTools: true }],
    ]);
    expect(request.mock.calls.filter(([method]) => method === "config/read")).toHaveLength(1);
  });

  it("finds the exact curated plugin on a later page and activates it before app refresh", async () => {
    const appCache = new CodexAppInventoryCache();
    const marketplaceName = "openai-curated-remote";
    const remotePluginId = "plugin_calendar";
    const candidate = {
      marketplaceName,
      marketplacePath: null,
      plugin: pluginSummary("google-calendar@openai-curated-remote", {
        name: "google-calendar",
        remotePluginId,
      }),
    };
    let installed = false;
    const request = vi.fn(async (method: string, params?: unknown) => {
      if (method === "config/read") {
        expect(params).toEqual({ includeLayers: true });
        return { config: {}, layers: [] };
      }
      if (method === "plugin/installed") {
        return pluginInstalled(
          installed ? [{ ...candidate.plugin, installed, enabled: true }] : [],
          {
            name: marketplaceName,
            path: null,
          },
        );
      }
      if (method === "plugin/list") {
        throw new Error("Full catalog exceeds the WebSocket message limit");
      }
      if (method === "plugin/search") {
        const { cursor } = params as v2.PluginSearchParams;
        if (!cursor) {
          return pluginSearch(
            [pluginSummary("google-calendar")],
            { name: "other", path: "/other.json" },
            "filtered",
          );
        }
        return cursor === "filtered"
          ? { data: [], nextCursor: "last" }
          : { data: [candidate], nextCursor: null };
      }
      if (method === "plugin/read") {
        return pluginDetail("google-calendar", [appSummary("google-calendar-app")]);
      }
      if (method === "plugin/install") {
        installed = true;
        return { authPolicy: "ON_USE", appsNeedingAuth: [] } satisfies v2.PluginInstallResponse;
      }
      if (method === "app/installed" || method === "app/read") {
        return codexAppInventoryResponse(method, [appInfo("google-calendar-app", true, installed)]);
      }
      throw new Error(`unexpected request ${method}: ${JSON.stringify(params)}`);
    });

    const config = await buildCodexPluginThreadConfig({
      pluginConfig: calendarPluginConfig(),
      appCache,
      appCacheKey: "runtime",
      request,
    });

    expect(config.configPatch?.apps).toMatchObject({
      "google-calendar-app": {
        enabled: true,
      },
    });
    const methods = request.mock.calls.map(([method]) => method);
    expect(methods).not.toContain("plugin/list");
    expect(methods.filter((method) => method === "plugin/installed")).toHaveLength(2);
    const search = { searchTerm: "google-calendar", scope: "global", limit: 16 };
    expect(request.mock.calls.filter(([method]) => method === "plugin/search")).toEqual([
      ["plugin/search", search],
      ["plugin/search", { ...search, cursor: "filtered" }],
      ["plugin/search", { ...search, cursor: "last" }],
    ]);
    const target = { remoteMarketplaceName: marketplaceName, pluginName: remotePluginId };
    expect(request).toHaveBeenCalledWith("plugin/read", target);
    expect(request.mock.calls.filter(([method]) => method === "plugin/install")).toEqual([
      ["plugin/install", target],
    ]);
    expect(methods.indexOf("app/installed")).toBeGreaterThan(methods.indexOf("plugin/install"));
  });

  it.each(["missing", "disabled"])(
    "keeps apps hidden when the installed snapshot still reports a %s plugin after install",
    async (state) => {
      let installed = false;
      const request = vi.fn(async (method: string) => {
        if (method === "plugin/installed") {
          return pluginInstalled(
            installed && state === "disabled"
              ? [pluginSummary("google-calendar", { installed })]
              : [],
          );
        }
        if (method === "plugin/search") {
          return pluginSearch([pluginSummary("google-calendar", { installed })]);
        }
        if (method === "plugin/install") {
          installed = true;
          return { authPolicy: "ON_USE", appsNeedingAuth: [] };
        }
        if (method === "app/installed" || method === "app/read") {
          return codexAppInventoryResponse(method, [appInfo("google-calendar-app", true)]);
        }
        return createReadyCalendarRequest()(method);
      });
      const config = await buildCodexPluginThreadConfig({
        pluginConfig: calendarPluginConfig(),
        appCache: new CodexAppInventoryCache(),
        appCacheKey: "runtime",
        request,
      });
      expect(installed).toBe(true);
      expect(config.policyContext.apps).toEqual({});
      expect(config.configPatch?.apps).toEqual({ _default: disabledAppPolicy });
      expect(config.diagnostics.map(({ code }) => code)).toContain("plugin_activation_failed");
      expect(request.mock.calls.map(([method]) => method)).not.toContain("plugin/list");
    },
  );

  it("keeps installed apps available when unrelated native refreshes fail", async () => {
    const appCache = await cacheApps([appInfo("google-calendar-app", true)]);

    const readyCalendarRequest = createReadyCalendarRequest();
    let installed = false;
    const config = await buildCodexPluginThreadConfig({
      pluginConfig: calendarPluginConfig(),
      appCache,
      appCacheKey: "runtime",
      nowMs: 1,
      request: async (method) => {
        if (method === "plugin/installed") {
          return pluginInstalled([
            pluginSummary("google-calendar", { installed, enabled: installed }),
          ]);
        }
        if (method === "plugin/install") {
          installed = true;
          return { authPolicy: "ON_USE", appsNeedingAuth: [] } satisfies v2.PluginInstallResponse;
        }
        if (method === "skills/list") {
          throw new Error("skills/list unavailable");
        }
        if (method === "app/installed" || method === "app/read") {
          return codexAppInventoryResponse(method, [appInfo("google-calendar-app", true)]);
        }
        return readyCalendarRequest(method);
      },
    });

    expect(config.configPatch?.apps).toMatchObject({
      "google-calendar-app": { enabled: true },
    });
    expect(config.policyContext.apps).toHaveProperty("google-calendar-app");
    expect(config.diagnostics).toEqual([]);
  });

  it("isolates an admin-disabled remote plugin and keeps unaffected plugin apps available", async () => {
    const appCache = await cacheApps([appInfo("calendar-app", true), appInfo("github-app", true)]);
    const calendar = pluginSummary("calendar@openai-curated-remote", {
      name: "calendar",
      remotePluginId: "plugins~Plugin_calendar",
      installed: false,
      enabled: false,
      availability: "DISABLED_BY_ADMIN",
    });
    const github = pluginSummary("github@openai-curated-remote", {
      name: "github",
      remotePluginId: "plugins~Plugin_github",
      installed: true,
      enabled: true,
    });
    const request = vi.fn(async (method: string, params?: unknown) => {
      if (method === "config/read") {
        return { config: {}, layers: [] };
      }
      if (method === "plugin/installed" || method === "plugin/list") {
        return method === "plugin/installed"
          ? pluginInstalled([calendar, github], { name: "openai-curated-remote", path: null })
          : pluginList([calendar, github], { name: "openai-curated-remote", path: null });
      }
      if (method === "plugin/read") {
        const pluginName = (params as v2.PluginReadParams).pluginName;
        return pluginName === "plugins~Plugin_calendar"
          ? pluginDetail("calendar", [appSummary("calendar-app")], {
              marketplaceName: "openai-curated-remote",
              marketplacePath: null,
            })
          : pluginDetail("github", [appSummary("github-app")], {
              mcpServers: ["github"],
              marketplaceName: "openai-curated-remote",
              marketplacePath: null,
            });
      }
      throw new Error(`unexpected request ${method}`);
    });

    const config = await buildCodexPluginThreadConfig({
      pluginConfig: codexPluginConfig({
        plugins: {
          calendar: curatedPlugin("calendar", { allow_destructive_actions: false }),
          github: curatedPlugin("github", { allow_destructive_actions: "ask" }),
        },
      }),
      appCache,
      appCacheKey: "runtime",
      nowMs: 1,
      request,
    });

    expect(config.configPatch).toEqual({
      apps: {
        _default: disabledAppPolicy,
        "github-app": {
          enabled: true,
          destructive_enabled: true,
          open_world_enabled: true,
          default_tools_approval_mode: "auto",
          approvals_reviewer: "user",
        },
      },
    });
    expect(config.provisionalAppIds).toEqual(["github-app"]);
    expect(config.policyContext.pluginAppIds).toEqual({ github: ["github-app"] });
    expect(config.policyContext.apps).not.toHaveProperty("calendar-app");
    expect(config.diagnostics).toContainEqual({
      code: "plugin_disabled",
      plugin: expect.objectContaining({ configKey: "calendar", pluginName: "calendar" }),
      message: "calendar is unavailable in openai-curated.",
    });
    expect(request.mock.calls.map(([method]) => method)).not.toContain("plugin/install");
  });

  it("fails closed when the initial app inventory refresh fails", async () => {
    const appCache = new CodexAppInventoryCache();
    const readyCalendarRequest = createReadyCalendarRequest();
    const config = await buildCodexPluginThreadConfig({
      pluginConfig: calendarPluginConfig(),
      appCache,
      appCacheKey: "runtime",
      request: async (method) => {
        if (method === "app/installed") {
          throw new Error("app/installed unavailable");
        }
        return readyCalendarRequest(method);
      },
    });

    expect(config.configPatch).toEqual(disabledAppsConfig);
    expect(config.policyContext.apps).toStrictEqual({});
    expect(config.policyContext.pluginAppIds).toStrictEqual({
      "google-calendar": ["google-calendar-app"],
    });
    expect(config.diagnostics.map((diagnostic) => diagnostic.code)).toStrictEqual([
      "app_inventory_missing",
    ]);
  });

  it("fails closed when app inventory entries are malformed", async () => {
    const appCache = await cacheApps([{ ...appInfo("google-calendar-app", true), id: "" }]);

    const config = await buildCodexPluginThreadConfig({
      pluginConfig: calendarPluginConfig(),
      appCache,
      appCacheKey: "runtime",
      nowMs: 1,
      request: createReadyCalendarRequest(),
    });

    expect(config.configPatch).toEqual(disabledAppsConfig);
    expect(config.policyContext.apps).toStrictEqual({});
    expect(config.diagnostics).toStrictEqual([
      {
        code: "app_not_ready",
        plugin: {
          configKey: "google-calendar",
          marketplaceName: CODEX_PLUGINS_MARKETPLACE_NAME,
          pluginName: "google-calendar",
          enabled: true,
          allowDestructiveActions: true,
          destructiveApprovalMode: "allow",
        },
        message: "google-calendar-app is not accessible for google-calendar.",
      },
    ]);
  });

  it("uses durable policy and app cache key in the cheap input fingerprint", async () => {
    const appCache = new CodexAppInventoryCache();
    const first = buildCodexPluginThreadConfigInputFingerprint({
      policy: resolveCodexPluginsPolicy(codexPluginConfig()),
      appCacheKey: "runtime-a",
    });
    await appCache.refreshNow({
      key: "runtime-a",
      request: async (method, params) => codexAppInventoryResponse(method, [], params),
    });
    const second = buildCodexPluginThreadConfigInputFingerprint({
      policy: resolveCodexPluginsPolicy(codexPluginConfig()),
      appCacheKey: "runtime-a",
    });
    const third = buildCodexPluginThreadConfigInputFingerprint({
      policy: resolveCodexPluginsPolicy(codexPluginConfig()),
      appCacheKey: "runtime-b",
    });
    expect(second).toBe(first);
    expect(third).not.toBe(second);
  });

  it("preserves literal keys when merging native approval configuration", () => {
    const config = mergeCodexThreadConfigs(
      { apps: { calendar: { tools: { read: { enabled: true } } } } },
      { apps: { calendar: { tools: { ["__proto__"]: { approval_mode: "auto" } } } } },
    );
    const wireConfig = JSON.stringify(config);
    expect(JSON.parse(wireConfig)).toEqual({
      apps: {
        calendar: {
          tools: { read: { enabled: true }, ["__proto__"]: { approval_mode: "auto" } },
        },
      },
    });
  });

  it("builds a diagnostic deny-all fallback after plugin config timeout", () => {
    const fallback = buildCodexPluginThreadConfigTimeoutFallback({
      policy: resolveCodexPluginsPolicy(codexPluginConfig()),
      appCacheKey: "runtime",
      message: "Plugin discovery timed out.",
    });

    expect(fallback.configPatch?.apps).toEqual({
      _default: disabledAppPolicy,
    });
    expect(fallback.diagnostics).toEqual([
      { code: "plugin_config_timeout", message: "Plugin discovery timed out." },
    ]);
  });

  it("bounds a coalesced metadata wait by the caller's shared deadline", async () => {
    const metadataCache = new CodexPluginMetadataCache();
    let release: ((response: v2.PluginInstalledResponse) => void) | undefined;
    const pending = metadataCache.load({
      appCacheKey: "runtime",
      queryKind: "installed",
      requestParams: {},
      request: async () =>
        await new Promise<v2.PluginInstalledResponse>((resolve) => {
          release = resolve;
        }),
    });
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    const request = vi.fn(async () => pluginList([]));

    const config = await preparePluginThreadConfigForTest(
      codexPluginConfig({ plugins: { calendar: curatedPlugin("calendar") } }),
      "runtime",
    )({
      requestTimeoutMs: 100,
      signal: new AbortController().signal,
      appCache: new CodexAppInventoryCache(),
      metadataCache,
      client: { request },
    }).build();

    expect(config.diagnostics).toEqual([
      expect.objectContaining({ code: "plugin_config_timeout" }),
    ]);
    expect(request).not.toHaveBeenCalled();
    release?.(pluginInstalled([]));
    await pending;
  });

  it("allows a long-running app server to use its full plugin startup budget", async () => {
    const request = vi.fn(
      async (
        method: string,
        _params: unknown,
        _options: { timeoutMs: number; signal: AbortSignal },
      ) => {
        if (method === "config/read") {
          return { config: {}, layers: [] };
        }
        return method === "plugin/installed" ? pluginInstalled([]) : pluginList([]);
      },
    );

    await preparePluginThreadConfigForTest(
      codexPluginConfig({ plugins: { calendar: curatedPlugin("calendar") } }),
      "runtime-long-startup",
    )({
      requestTimeoutMs: 240_000,
      signal: new AbortController().signal,
      appCache: new CodexAppInventoryCache(),
      metadataCache: new CodexPluginMetadataCache(),
      client: { request },
    }).build();

    expect(request).toHaveBeenCalled();
    const timeoutMs = request.mock.calls[0]?.[2]?.timeoutMs;
    expect(timeoutMs).toBeGreaterThan(55_000);
    expect(timeoutMs).toBeLessThanOrEqual(60_000);
  });

  it("evaluates app metadata and effective config against the resumed thread", async () => {
    const installedStates: Array<{ threadId?: string; enabled: boolean; callable: boolean }> = [];
    const request = vi.fn(async (method: string, params: unknown) => {
      if (method === "plugin/installed") {
        return pluginInstalled([
          pluginSummary("google-calendar", { installed: true, enabled: true }),
        ]);
      }
      if (method === "plugin/read") {
        return pluginDetail("google-calendar", [appSummary("google-calendar-app")]);
      }
      if (method === "app/installed" || method === "app/read") {
        const isResumedThread =
          (params as { threadId?: string } | undefined)?.threadId === "thread-149";
        if (method === "app/installed") {
          installedStates.push({
            ...((params as { threadId?: string } | undefined)?.threadId
              ? { threadId: (params as { threadId: string }).threadId }
              : {}),
            enabled: isResumedThread,
            callable: isResumedThread,
          });
        }
        return codexAppInventoryResponse(
          method,
          [appInfo("google-calendar-app", true, isResumedThread)],
          params as CodexAppServerRequestParams<typeof method>,
          {
            callableByAppId: {
              "google-calendar-app": isResumedThread,
            },
          },
        );
      }
      if (method === "config/read") {
        return { config: {}, layers: [] };
      }
      throw new Error(`unexpected request ${method}`);
    });

    const buildConfig = (threadId?: string) =>
      preparePluginThreadConfigForTest(
        calendarPluginConfig(),
        "runtime",
      )({
        requestTimeoutMs: 1_000,
        signal: new AbortController().signal,
        configCwd: "/workspace/project",
        appCache: new CodexAppInventoryCache(),
        metadataCache: new CodexPluginMetadataCache(),
        client: { request },
      }).build(threadId ? { threadId } : {});

    const resumedConfig = await buildConfig("thread-149");
    const defaultConfig = await buildConfig();

    expect(resumedConfig.configPatch?.apps).toHaveProperty("google-calendar-app");
    expect(defaultConfig.configPatch?.apps).toHaveProperty("google-calendar-app");
    expect(installedStates).toEqual([
      { threadId: "thread-149", enabled: true, callable: true },
      { enabled: false, callable: false },
    ]);
    expect(request.mock.calls.find(([method]) => method === "app/installed")?.[1]).toEqual({
      forceRefresh: false,
      threadId: "thread-149",
    });
    expect(request.mock.calls.find(([method]) => method === "app/read")?.[1]).toEqual({
      appIds: ["google-calendar-app"],
      includeTools: true,
      threadId: "thread-149",
    });
    expect(request.mock.calls.find(([method]) => method === "config/read")?.[1]).toEqual({
      includeLayers: true,
      cwd: "/workspace/project",
    });
  });

  it("refreshes shared plugin metadata after installation while keeping thread readiness separate", async () => {
    const appCache = new CodexAppInventoryCache();
    const metadataCache = new CodexPluginMetadataCache();
    let enabled = false;
    const request = vi.fn(async (method: string, params?: unknown) => {
      if (method === "plugin/installed" || method === "plugin/list") {
        const listed = pluginInstalled([pluginSummary("calendar", { installed: true, enabled })]);
        listed.marketplaces = listed.marketplaces.map((marketplace) => ({
          ...marketplace,
          name: "company-tools",
        }));
        return method === "plugin/list" ? { ...listed, featuredPluginIds: [] } : listed;
      }
      if (method === "plugin/read") {
        return pluginDetail("calendar", [appSummary("calendar-app")]);
      }
      if (method === "app/installed" || method === "app/read") {
        const threadId = (params as { threadId?: string } | undefined)?.threadId;
        return codexAppInventoryResponse(
          method,
          [appInfo("calendar-app", true)],
          params as CodexAppServerRequestParams<typeof method>,
          {
            callableByAppId: { "calendar-app": threadId === "thread-a" },
          },
        );
      }
      if (method === "config/read") {
        return { config: {}, layers: [] };
      }
      throw new Error(`unexpected request ${method}`);
    });
    const build = (threadId: string) =>
      buildCodexPluginThreadConfig({
        pluginConfig: codexPluginConfig({
          plugins: { calendar: { marketplaceName: "company-tools", pluginName: "calendar" } },
        }),
        request,
        configCwd: "/workspace/project",
        appCache,
        appCacheKey: "runtime",
        metadataCache,
        threadId,
      });

    await build("thread-a");
    await build("thread-b");
    enabled = true;
    await refreshCodexPluginRuntimeState({
      request,
      configCwd: "/workspace/project",
      appCacheKey: "runtime",
      metadataCache,
    });

    const ready = await build("thread-a");
    const unavailable = await build("thread-b");
    expect(ready.policyContext.apps).toHaveProperty("calendar-app");
    expect(unavailable.policyContext.apps).not.toHaveProperty("calendar-app");
    expect(request.mock.calls.filter(([method]) => method === "plugin/installed")).toHaveLength(2);
  });

  it("propagates an outer abort while waiting on coalesced metadata", async () => {
    const metadataCache = new CodexPluginMetadataCache();
    let release: ((response: v2.PluginInstalledResponse) => void) | undefined;
    const pending = metadataCache.load({
      appCacheKey: "runtime",
      queryKind: "installed",
      requestParams: {},
      request: async () =>
        await new Promise<v2.PluginInstalledResponse>((resolve) => {
          release = resolve;
        }),
    });
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    const controller = new AbortController();
    const build = preparePluginThreadConfigForTest(
      codexPluginConfig({ plugins: { calendar: curatedPlugin("calendar") } }),
      "runtime",
    )({
      requestTimeoutMs: 1_000,
      signal: controller.signal,
      metadataCache,
      client: { request: vi.fn(async () => pluginList([])) },
    }).build();
    controller.abort(new Error("outer abort"));

    await expect(build).rejects.toThrow("outer abort");
    release?.(pluginInstalled([]));
    await pending;
  });

  it("does not start plugin discovery when the outer signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort(new Error("outer abort"));
    const request = vi.fn(async () => pluginList([]));

    await expect(
      preparePluginThreadConfigForTest(
        { codexPlugins: { enabled: true } },
        "runtime",
      )({ requestTimeoutMs: 1_000, signal: controller.signal, client: { request } }).build(),
    ).rejects.toThrow("outer abort");
    expect(request).not.toHaveBeenCalled();
  });

  it.each(["empty", "fuzzy"])("settles a completed %s search miss", async (search) => {
    const metadataCache = new CodexPluginMetadataCache();
    const appCache = await cacheApps([]);
    const pluginConfig = codexPluginConfig({ plugins: { calendar: curatedPlugin("calendar") } });
    const request = vi.fn(async (method: string, params: unknown) => {
      if (method === "config/read") {
        return { config: {}, layers: [] };
      }
      const marketplace = { name: "openai-curated-remote", path: null };
      if (method === "plugin/installed") {
        expect(params).toEqual({});
        return pluginInstalled([], marketplace);
      }
      if (method === "plugin/search") {
        return pluginSearch(
          search === "empty" ? [] : [pluginSummary("calendar-tools", { name: "calendar" })],
          marketplace,
        );
      }
      throw new Error(`unexpected request ${method}`);
    });
    const build = () =>
      buildCodexPluginThreadConfig({
        pluginConfig,
        appCache,
        appCacheKey: "runtime",
        metadataCache,
        nowMs: 1,
        request,
      });

    const first = await build();
    const second = await build();

    expect(first.diagnostics.map((diagnostic) => diagnostic.code)).toContain("plugin_missing");
    expect(second.diagnostics.map((diagnostic) => diagnostic.code)).toContain("plugin_missing");
    expect(request.mock.calls.map(([method]) => method)).toEqual([
      "plugin/installed",
      "plugin/search",
      "plugin/installed",
    ]);
    expect(
      resolveRecoverableCodexPluginConfigKeys({
        policy: resolveCodexPluginsPolicy(pluginConfig),
        metadataCache,
        appCacheKey: "runtime",
      }),
    ).toEqual([]);
    expect(second.configPatch?.apps).toEqual({
      _default: disabledAppPolicy,
    });
  });

  it.each([
    { name: "missing binding", missing: true, enabled: true, current: "input-2", stale: true },
    { name: "changed input", missing: false, enabled: true, current: "input-2", stale: true },
    { name: "unchanged input", missing: false, enabled: true, current: "input-1", stale: false },
    { name: "disabled plugins", missing: false, enabled: false, current: undefined, stale: true },
    {
      name: "unstamped binding under deny-all",
      missing: true,
      enabled: true,
      denied: true,
      current: "input-2",
      stale: false,
    },
    {
      name: "stamped binding under deny-all",
      missing: false,
      enabled: true,
      denied: true,
      current: "input-2",
      stale: true,
    },
  ])("marks $name stale=$stale", ({ missing, enabled, denied, current, stale }) => {
    expect(
      isCodexPluginThreadBindingStale({
        codexPluginsEnabled: enabled,
        appsDenied: denied,
        currentInputFingerprint: current,
        ...(!missing
          ? {
              bindingFingerprint: "config-1",
              bindingInputFingerprint: "input-1",
              hasBindingPolicyContext: true,
            }
          : {}),
      }),
    ).toBe(stale);
  });
});

async function cacheApps(
  apps: v2.AppInfo[],
  options?: Parameters<typeof codexAppInventoryResponse>[3],
): Promise<CodexAppInventoryCache> {
  const cache = new CodexAppInventoryCache();
  await cache.refreshNow({
    key: "runtime",
    nowMs: 0,
    request: async (method, params) => codexAppInventoryResponse(method, apps, params, options),
  });
  return cache;
}

function companySecurityReviewPluginConfig(): CodexPluginConfig {
  return codexPluginConfig({
    plugins: {
      "security-review@company-tools": {
        marketplaceName: "company-tools",
        pluginName: "security-review",
      },
    },
  });
}

function calendarPluginConfig(
  policy: Omit<NonNullable<CodexPluginConfig["codexPlugins"]>, "plugins"> = {},
): CodexPluginConfig {
  return codexPluginConfig({
    ...policy,
    plugins: { "google-calendar": curatedPlugin("google-calendar") },
  });
}

async function buildReadyGoogleCalendarThreadConfig(
  pluginConfig: CodexPluginConfig,
): Promise<Awaited<ReturnType<typeof buildCodexPluginThreadConfig>>> {
  const appCache = await cacheApps([appInfo("google-calendar-app", true)]);

  return buildCodexPluginThreadConfig({
    pluginConfig,
    appCache,
    appCacheKey: "runtime",
    nowMs: 1,
    request: createReadyCalendarRequest(),
  });
}

function createReadyCalendarRequest() {
  return async (method: string) => {
    if (method === "plugin/installed" || method === "plugin/list") {
      return pluginList([pluginSummary("google-calendar", { installed: true, enabled: true })]);
    }
    if (method === "plugin/read") {
      return pluginDetail("google-calendar", [appSummary("google-calendar-app")]);
    }
    if (method === "config/read") {
      return { config: {}, layers: [] };
    }
    throw new Error(`unexpected request ${method}`);
  };
}

describe("missing configured plugins", () => {
  it.each([
    {
      marketplaceName: CODEX_PLUGINS_MARKETPLACE_NAME,
      code: "plugin_missing",
      actions: false,
      enabled: false,
    },
    {
      marketplaceName: "missing-marketplace",
      code: "marketplace_missing",
      actions: "ask" as const,
      enabled: true,
    },
  ])(
    "keeps healthy runtime apps for $code with actions=$actions enabled=$enabled",
    async ({ marketplaceName, code, actions, enabled }) => {
      const pluginConfig: CodexPluginConfig = codexPluginConfig({
        allow_all_plugins: true,
        allow_destructive_actions: "auto",
        plugins: {
          healthy: curatedPlugin("healthy", { allow_destructive_actions: "ask" }),
          missing: {
            pluginName: "missing",
            marketplaceName,
            enabled,
            allow_destructive_actions: actions,
          },
        },
      });
      const savedSettings = structuredClone(pluginConfig);
      const request = inventoryRequest(() => false);
      const result = await buildCodexPluginThreadConfig({
        pluginConfig,
        appCache: new CodexAppInventoryCache(),
        appCacheKey: "missing-plugin",
        request,
      });
      const methods = request.mock.calls.map(([method]) => method);
      expect(methods.filter((method) => method === "plugin/search")).toHaveLength(enabled ? 1 : 0);
      expect(methods).not.toContain("plugin/list");
      expect(methods).not.toContain("plugin/install");
      for (const [method, params] of request.mock.calls) {
        if (method === "plugin/read") {
          expect(params).toMatchObject({ pluginName: "healthy" });
        }
      }
      expect(result.policyContext.apps["healthy-app"]).toMatchObject({
        pluginName: "healthy",
        marketplaceName: CODEX_PLUGINS_MARKETPLACE_NAME,
        destructiveApprovalMode: "ask",
      });
      expect(result.policyContext.apps["account-app"]).toMatchObject({
        source: "account",
        allowDestructiveActions: true,
        destructiveApprovalMode: "auto",
      });
      expect(result.configPatch?.apps).toMatchObject({
        "healthy-app": { enabled: true, approvals_reviewer: "user" },
        "account-app": { enabled: true, destructive_enabled: true },
      });
      expect(result.diagnostics).toContainEqual(expect.objectContaining({ code }));
      expect(pluginConfig).toEqual(savedSettings);
    },
  );

  it("discovers a previously missing plugin on a later inventory read", async () => {
    let available = false;
    const pluginConfig = codexPluginConfig({
      plugins: {
        healthy: curatedPlugin("healthy"),
        missing: curatedPlugin("missing"),
      },
    });
    const savedSettings = structuredClone(pluginConfig);
    const params = {
      pluginConfig,
      appCache: new CodexAppInventoryCache(),
      appCacheKey: "later-discovery",
      request: inventoryRequest(() => available),
    };
    const first = await buildCodexPluginThreadConfig(params);
    expect(first.policyContext.apps["healthy-app"]).toMatchObject({ pluginName: "healthy" });
    available = true;
    const next = await buildCodexPluginThreadConfig(params);
    expect(next.policyContext.apps["account-app"]).toMatchObject({ pluginName: "missing" });
    expect(pluginConfig).toEqual(savedSettings);
  });
});

function inventoryRequest(isMissingAvailable: () => boolean) {
  return vi.fn(async (method: string, params?: unknown) => {
    const summaries = ["healthy", ...(isMissingAvailable() ? ["missing"] : [])].map((name) =>
      pluginSummary(name, { installed: true, enabled: true }),
    );
    if (method === "plugin/installed") {
      return pluginInstalled(summaries);
    }
    if (method === "plugin/search") {
      return pluginSearch(summaries);
    }
    if (method === "plugin/read") {
      const name = (params as { pluginName: string }).pluginName;
      return pluginDetail(name, [appSummary(name === "healthy" ? "healthy-app" : "account-app")]);
    }
    if (method === "app/installed" || method === "app/read") {
      return codexAppInventoryResponse(method, [
        appInfo("healthy-app", true),
        { ...appInfo("account-app", true), pluginDisplayNames: ["missing"] },
      ]);
    }
    if (method === "config/read") {
      return { config: {}, layers: [] };
    }
    throw new Error(`Unexpected request: ${method}`);
  });
}

describe("Codex native app approval settings", () => {
  it("preserves native approval settings on initial and retained threads", async () => {
    const nativeApp = {
      default_tools_approval_mode: "prompt",
      approvals_reviewer: "auto_review",
      links: { account: { default_tools_approval_mode: "writes" } },
      tools: { read: { approval_mode: "approve" } },
    };
    const nativeConfig = { apps: { "calendar-app": nativeApp } };
    const request = async (method: string, params?: unknown) => {
      if (method === "config/read") {
        return { config: nativeConfig, layers: [] };
      }
      if (method === "app/installed" || method === "app/read") {
        return codexAppInventoryResponse(
          method,
          [appInfo("calendar-app", true)],
          params as CodexAppServerRequestParams<typeof method>,
        );
      }
      throw new Error(`unexpected request ${method}`);
    };
    const config = await buildCodexPluginThreadConfig({
      pluginConfig: codexPluginConfig({
        allow_all_plugins: true,
        allow_destructive_actions: "auto",
      }),
      appCache: new CodexAppInventoryCache(),
      appCacheKey: "native-approval",
      request,
    });
    const replay = await refreshCodexPluginAppApprovalPolicy({
      policyContext: config.policyContext,
      request,
    });

    for (const patch of [
      config.configPatch,
      buildCodexPluginAppsConfigPatchFromPolicyContext(config.policyContext),
      replay.configPatch,
    ]) {
      expect(mergeCodexThreadConfigs(nativeConfig, patch)?.apps).toMatchObject({
        "calendar-app": {
          ...nativeApp,
          enabled: true,
          destructive_enabled: true,
          open_world_enabled: true,
        },
      });
    }
    expect(config.diagnostics).toEqual([]);
    expect(replay.diagnostics).toEqual([]);
  });
});

describe("intersectCodexPluginAppPolicyContext", () => {
  const app = (configKey: string, allowDestructiveActions: boolean) => ({
    configKey,
    marketplaceName: CODEX_PLUGINS_MARKETPLACE_NAME,
    pluginName: configKey,
    allowDestructiveActions,
    mcpServerNames: [],
  });

  it("keeps current limits for apps the saved grant also had", () => {
    const current = {
      fingerprint: "current",
      apps: { shared: app("work", false), added: app("work", false) },
      pluginAppIds: { work: ["shared", "added"] },
    };
    const saved = {
      fingerprint: "saved",
      apps: { shared: app("old", true), removed: app("old", true) },
      pluginAppIds: { old: ["shared", "removed"] },
    };
    expect(intersectCodexPluginAppPolicyContext(current, saved)).toEqual({
      fingerprint: "current",
      apps: {
        shared: { ...app("work", false), allowOpenWorld: true, destructiveApprovalMode: "deny" },
      },
      pluginAppIds: { work: ["shared"] },
    });
  });

  it("never loosens a saved limit", () => {
    const readOnlyTools = { read: { enabled: true } };
    const current = {
      fingerprint: "current",
      apps: { shared: { ...app("work", true), destructiveApprovalMode: "allow" as const } },
      pluginAppIds: { work: ["shared"] },
    };
    const saved = {
      fingerprint: "saved",
      apps: {
        shared: {
          ...app("work", false),
          allowOpenWorld: false,
          destructiveApprovalMode: "ask" as const,
          readOnlyTools,
        },
      },
      pluginAppIds: { work: ["shared"] },
    };
    expect(intersectCodexPluginAppPolicyContext(current, saved).apps.shared).toMatchObject({
      allowDestructiveActions: false,
      allowOpenWorld: false,
      destructiveApprovalMode: "ask",
      readOnlyTools,
    });
  });
});
