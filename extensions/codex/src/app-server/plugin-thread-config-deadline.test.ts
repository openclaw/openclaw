import { describe, expect, it, vi } from "vitest";
import { CodexAppInventoryCache } from "./app-inventory-cache.js";
import {
  codexPluginConfig,
  curatedPlugin,
  pluginInstalled,
  pluginList,
} from "./plugin-inventory.test-helpers.js";
import { CodexPluginMetadataCache } from "./plugin-metadata-cache.js";
import { preparePluginThreadConfigForTest } from "./plugin-thread-config.test-helpers.js";

describe("Codex plugin thread config deadline", () => {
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
