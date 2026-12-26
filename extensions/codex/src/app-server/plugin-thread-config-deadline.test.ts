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
import { buildDisabledAppsConfigPatch } from "./plugin-thread-config.js";
import { preparePluginThreadConfigForTest } from "./plugin-thread-config.test-helpers.js";
import { CodexAppServerLocalRequestCancellationError } from "./rpc-error.js";

describe("Codex plugin thread config deadline", () => {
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

  it.each([
    ["omitted", {}],
    ["explicitly disabled", { codexPlugins: { enabled: false } }],
  ])("denies account apps when codexPlugins is %s", async (_label, pluginConfig) => {
    const request = vi.fn();
    const provider = preparePluginThreadConfigForTest(
      pluginConfig,
      "runtime-default-deny",
    )({
      requestTimeoutMs: 60_000,
      signal: new AbortController().signal,
      client: { request },
    });

    expect(provider).toMatchObject({ enabled: true, appsDenied: true });
    const config = await provider.build();
    expect(config.configPatch).toEqual(buildDisabledAppsConfigPatch());
    expect(config.configPatch).toMatchObject({
      "features.apps": false,
      apps: { _default: { enabled: false } },
    });
    expect(request).not.toHaveBeenCalled();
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
