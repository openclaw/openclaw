import { describe, expect, it, vi } from "vitest";
import { CodexAppInventoryCache } from "./app-inventory-cache.js";
import { codexAppInventoryResponse } from "./app-inventory.test-helpers.js";
import {
  appInfo,
  appSummary,
  pluginDetail,
  pluginSearch,
  pluginSummary,
  codexPluginConfig,
  curatedPlugin,
  pluginInstalled,
  pluginList,
} from "./plugin-inventory.test-helpers.js";
import { CodexPluginMetadataCache } from "./plugin-metadata-cache.js";
import {
  prepareCodexPluginThreadConfigStartupProvider,
  resolveCodexPluginThreadConfigStartupPolicy,
} from "./plugin-thread-config-deadline.js";
import { preparePluginThreadConfigForTest } from "./plugin-thread-config.test-helpers.js";
import { CodexAppServerLocalRequestCancellationError } from "./rpc-error.js";

describe("Codex plugin thread config deadline", () => {
  it("keeps an empty native policy when no plugins are admitted", async () => {
    const provider = preparePluginThreadConfigForTest(
      codexPluginConfig({ plugins: {} }),
      "empty-native-policy",
      undefined,
      false,
    )({
      requestTimeoutMs: 4_000,
      signal: new AbortController().signal,
      appCache: new CodexAppInventoryCache(),
      metadataCache: new CodexPluginMetadataCache(),
      client: { request: vi.fn() },
    });
    const result = await provider.build();
    expect(result.policyContext.nativeMcp).toEqual({ plugins: [] });
  });

  it.each([false, true])(
    "preserves explicit native policy when hosted apps are unsupported (configured=%s)",
    async (configured) => {
      const startupPolicy = resolveCodexPluginThreadConfigStartupPolicy({
        pluginConfig: configured ? { codexPlugins: { enabled: false } } : {},
        nativeToolSurfaceEnabled: true,
        hostedAppsSupported: false,
      });
      const provider = prepareCodexPluginThreadConfigStartupProvider({
        startupPolicy,
        appCacheKey: "unsupported-hosted-apps",
      });
      expect(provider).toBeDefined();
      const result = await provider!({
        requestTimeoutMs: 4_000,
        signal: new AbortController().signal,
        client: { request: vi.fn() },
      }).build();
      expect(result.configPatch).toMatchObject({ "features.apps": false });
      expect(result.policyContext.nativeMcp).toEqual(configured ? { plugins: [] } : undefined);
    },
  );

  it("keeps grantless native plugin policy stable when hosted tools are absent", async () => {
    const request = vi.fn(async (method: string, params?: unknown) => {
      if (method === "plugin/installed") {
        return pluginInstalled([pluginSummary("calendar", { installed: true, enabled: true })]);
      }
      if (method === "plugin/read") {
        return pluginDetail("calendar", [appSummary("calendar-app")], {
          mcpServers: ["calendar-mcp"],
        });
      }
      if (method === "app/installed" || method === "app/read") {
        expect(params).not.toHaveProperty("threadId");
        return codexAppInventoryResponse(method, [appInfo("calendar-app", true)]);
      }
      if (method === "config/read") {
        return { config: {}, layers: [] };
      }
      throw new Error(`unexpected request ${method}`);
    });
    const provider = preparePluginThreadConfigForTest(
      codexPluginConfig({
        plugins: {
          calendar: curatedPlugin("calendar", {
            read_only: true,
            allow_destructive_actions: false,
          }),
        },
      }),
      "grantless-native-policy",
      undefined,
      false,
    )({
      requestTimeoutMs: 4_000,
      signal: new AbortController().signal,
      appCache: new CodexAppInventoryCache(),
      metadataCache: new CodexPluginMetadataCache(),
      client: { request },
    });
    const initial = await provider.build();
    const resumed = await provider.build({ threadId: "apps-disabled-thread" });
    expect(resumed.fingerprint).toBe(initial.fingerprint);
    expect(initial.configPatch).toMatchObject({ "features.apps": false });
    expect(initial.policyContext.apps).toEqual({});
    expect(initial.policyContext.nativeMcp).toEqual({
      plugins: [
        {
          pluginId: "calendar",
          configKey: "calendar",
          marketplaceName: "openai-curated",
          pluginName: "calendar",
          allowDestructiveActions: false,
          allowOpenWorld: true,
          destructiveApprovalMode: "deny",
          mcpServerNames: ["calendar-mcp"],
        },
      ],
    });
    expect(request.mock.calls.map(([method]) => method)).not.toContain("mcpServerStatus/list");
  });

  it("leaves time to admit installed plugins after a later search page times out", async () => {
    using now = vi.spyOn(performance, "now").mockReturnValue(0);
    const timeouts: number[] = [];
    const request = async (method: string, _params: unknown, options: { timeoutMs: number }) => {
      if (method === "plugin/installed") {
        return pluginInstalled([pluginSummary("healthy", { installed: true, enabled: true })]);
      }
      if (method === "plugin/search") {
        timeouts.push(options.timeoutMs);
        if (timeouts.length === 1) {
          now.mockReturnValue(100);
          return pluginSearch([], {}, "later");
        }
        now.mockReturnValue(100 + options.timeoutMs);
        throw new CodexAppServerLocalRequestCancellationError(method, "timed out", true);
      }
      if (method === "plugin/read") {
        return pluginDetail("healthy", [appSummary("healthy-app")]);
      }
      if (method === "app/installed" || method === "app/read") {
        return codexAppInventoryResponse(method, [appInfo("healthy-app", true)]);
      }
      if (method === "config/read") {
        return { config: {}, layers: [] };
      }
      throw new Error(`unexpected request ${method}`);
    };
    const result = await preparePluginThreadConfigForTest(
      codexPluginConfig({
        plugins: { first: curatedPlugin("missing"), healthy: curatedPlugin("healthy") },
      }),
      "runtime",
    )({
      requestTimeoutMs: 4_000,
      signal: new AbortController().signal,
      appCache: new CodexAppInventoryCache(),
      metadataCache: new CodexPluginMetadataCache(),
      client: { request },
    }).build();
    expect(result.policyContext.apps["healthy-app"]).toMatchObject({ pluginName: "healthy" });
    expect(result.diagnostics.map(({ code }) => code)).toContain("plugin_search_failed");
    expect(timeouts).toEqual([500, 400]);
  });

  it("bounds a shared search by the waiting startup's own search deadline", async () => {
    vi.useFakeTimers();
    const metadataCache = new CodexPluginMetadataCache();
    const owner = Promise.withResolvers<{ hasMarketplace: boolean }>();
    const pending = metadataCache.load({
      appCacheKey: "runtime",
      queryKind: "search",
      catalogScope: "openai-curated",
      requestParams: { searchTerm: "missing", limit: 16, scope: "global" },
      request: () => owner.promise,
    });
    try {
      const request = vi.fn(async (method: string) => {
        if (method === "plugin/installed") {
          return pluginInstalled([]);
        }
        if (method === "app/installed") {
          return { apps: [] };
        }
        throw new Error(`unexpected request ${method}`);
      });
      const build = preparePluginThreadConfigForTest(
        codexPluginConfig({ plugins: { missing: curatedPlugin("missing") } }),
        "runtime",
      )({
        requestTimeoutMs: 4_000,
        signal: new AbortController().signal,
        appCache: new CodexAppInventoryCache(),
        metadataCache,
        client: { request },
      }).build();
      await vi.advanceTimersByTimeAsync(1_000);
      const result = await build;
      expect(result.diagnostics.map(({ code }) => code)).toContain("plugin_search_failed");
      expect(request.mock.calls.map(([method]) => method)).not.toContain("plugin/search");
    } finally {
      owner.resolve({ hasMarketplace: true });
      await pending;
      vi.useRealTimers();
    }
  });

  it("keeps the plugin config deadline bounded when the wall clock rewinds", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    try {
      const capturedTimeoutMs: number[] = [];
      const request = vi.fn(
        async (
          method: string,
          _params: unknown,
          options: { timeoutMs: number; signal: AbortSignal },
        ) => {
          capturedTimeoutMs.push(options.timeoutMs);
          if (capturedTimeoutMs.length === 1) {
            vi.setSystemTime(-120_000);
          }
          if (method === "config/read") {
            return { config: {}, layers: [] };
          }
          return method === "plugin/installed" ? pluginInstalled([]) : pluginList([]);
        },
      );

      const buildPromise = preparePluginThreadConfigForTest(
        codexPluginConfig({ plugins: { calendar: curatedPlugin("calendar") } }),
        "runtime-wall-clock-rewind",
      )({
        requestTimeoutMs: 60_000,
        signal: new AbortController().signal,
        appCache: new CodexAppInventoryCache(),
        metadataCache: new CodexPluginMetadataCache(),
        client: { request },
      }).build();

      await vi.advanceTimersByTimeAsync(60_000).then(() => buildPromise);

      expect(capturedTimeoutMs.length).toBeGreaterThan(1);
      for (const captured of capturedTimeoutMs) {
        expect(captured).toBeLessThanOrEqual(60_000);
      }
    } finally {
      vi.useRealTimers();
    }
  });
});
