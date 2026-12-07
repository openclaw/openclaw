// Regression coverage for the plugin config discovery deadline clock domain.
import { describe, expect, it, vi } from "vitest";
import { CodexAppInventoryCache } from "./app-inventory-cache.js";
import {
  codexPluginConfig,
  curatedPlugin,
  pluginInstalled,
  pluginList,
} from "./plugin-inventory.test-helpers.js";
import { CodexPluginMetadataCache } from "./plugin-metadata-cache.js";
import { buildDisabledAppsConfigPatch } from "./plugin-thread-config.js";
import { preparePluginThreadConfigForTest } from "./plugin-thread-config.test-helpers.js";

describe("Codex plugin thread config deadline", () => {
  // Account apps are opt-in: omitting codexPlugins must not leave Codex's native
  // apps feature (on by default) exposing every app on the signed-in account.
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
    // Drive time with fake timers: setSystemTime rewinds the wall clock (Date.now)
    // while advanceTimersByTimeAsync advances the monotonic clock (performance.now).
    // A wall-clock-based remaining budget would grow when Date.now() rewinds; the
    // monotonic budget must stay bounded by the configured startup budget.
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
          // Rewind the wall clock after the first RPC so subsequent remaining-budget
          // computations run against a regressed Date.now().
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

      // Let the config build run to completion under fake timers.
      await vi.advanceTimersByTimeAsync(60_000).then(() => buildPromise);

      // Every RPC must receive a timeout bounded by the 60s startup budget, even
      // after the wall clock rewinds. A wall-clock budget would hand the second
      // RPC a timeoutMs well above 60_000.
      expect(capturedTimeoutMs.length).toBeGreaterThan(1);
      for (const captured of capturedTimeoutMs) {
        expect(captured).toBeLessThanOrEqual(60_000);
      }
    } finally {
      vi.useRealTimers();
    }
  });
});
