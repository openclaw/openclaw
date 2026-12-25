import fs from "node:fs";
import path from "node:path";
import { isMainThread } from "node:worker_threads";
import { expect, it, vi } from "vitest";
import { createSnapshot } from "../config/mutate.test-support.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createPluginCache, withPluginCache } from "../plugins/plugin-cache.js";
import {
  createPluginGenerationMetrics,
  withPluginGenerationMetrics,
} from "../plugins/plugin-generation-metrics.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { resolveGatewayReloadPluginActivationCandidate } from "./plugin-activation-runtime-config.js";
import { loadGatewayStartupConfigSnapshot } from "./server-startup-config-helpers.js";

const id = "probe-owner";

function createProbe(
  rootDir: string,
  cache: ReturnType<typeof createPluginCache>,
  reason = "probe is configured",
  marker?: string,
) {
  const source = path.join(rootDir, "setup-api.cjs");
  fs.mkdirSync(rootDir, { recursive: true });
  fs.writeFileSync(path.join(rootDir, "package.json"), JSON.stringify({ name: id }));
  fs.writeFileSync(
    source,
    `module.exports = { id: "${id}", register(api) {
      api.registerAutoEnableProbe(() => {
        const marker = ${JSON.stringify(marker)};
        if (marker) require("node:fs").appendFileSync(marker, "probe");
        return ${JSON.stringify(reason)};
      });
    } };`,
  );
  return withPluginCache(cache, () =>
    createPluginMetadataSnapshotFixture({
      plugins: [{ id, origin: "config", rootDir, source, setupSource: source }],
    }),
  );
}

it.each(["startup", "reload"] as const)(
  "prepares a cold setup probe before %s and reuses it on the next read",
  async (phase) => {
    expect(isMainThread).toBe(true);
    await withOpenClawTestState({ label: "gateway-setup-probe" }, async (state) => {
      await using cache = createPluginCache();
      const metadata = createProbe(state.path("plugin"), cache);
      const sourceConfig: OpenClawConfig = {
        plugins: { allow: [id], entries: { [id]: { config: {} } } },
      };
      const snapshot = createSnapshot({ path: state.path("openclaw.json"), sourceConfig });
      const log = { info: vi.fn(), warn: vi.fn() };
      const activate = async () => {
        if (phase === "reload") {
          return resolveGatewayReloadPluginActivationCandidate({
            sourceConfig,
            env: state.env,
            metadataSnapshot: metadata,
          });
        }
        const loaded = await loadGatewayStartupConfigSnapshot({
          minimalTestGateway: false,
          ambientEnvTriggers: "suppress",
          initialSnapshotRead: { snapshot, pluginMetadataSnapshot: metadata },
          log,
        });
        expect(loaded.snapshot.sourceConfig).toBe(sourceConfig);
        return loaded.snapshot.runtimeConfig;
      };
      const metrics = createPluginGenerationMetrics();
      await withPluginCache(cache, () =>
        withPluginGenerationMetrics(metrics, async () => {
          expect(cache.setupModules.size).toBe(0);
          expect((await activate()).plugins?.entries?.[id]?.enabled).toBe(true);
          expect(metrics.workerMs).toBeGreaterThan(0);
          expect(cache.setupModules.size).toBe(1);
          const captures = metrics.captures;
          expect(captures).toBeGreaterThan(0);
          expect((await activate()).plugins?.entries?.[id]?.enabled).toBe(true);
          expect(cache.setupModules.size).toBe(1);
          expect(metrics.captures).toBe(captures);
        }),
      );
      expect(sourceConfig.plugins?.entries?.[id]?.enabled).toBeUndefined();
    });
  },
);

it("uses the replacement inventory and cache for the next config edit", async () => {
  await withOpenClawTestState({ label: "gateway-replaced-probe" }, async (state) => {
    await using initial = createPluginCache();
    await using replacement = createPluginCache();
    const sourceConfig: OpenClawConfig = {
      plugins: { allow: [id], entries: { [id]: { config: {} } } },
    };
    let metadataSnapshot = createProbe(state.path("first"), initial, "");
    const reload = () =>
      resolveGatewayReloadPluginActivationCandidate({
        sourceConfig,
        env: state.env,
        metadataSnapshot,
      });
    await withPluginCache(initial, async () => {
      expect((await reload()).plugins?.entries?.[id]?.enabled).toBeUndefined();
      expect(initial.setupModules.size).toBe(1);
      metadataSnapshot = createProbe(state.path("second"), replacement);
      expect((await reload()).plugins?.entries?.[id]?.enabled).toBe(true);
      expect(initial.setupModules.size).toBe(1);
      expect(replacement.setupModules.size).toBe(1);
    });
  });
});

it("discards a cancelled reload after capture and lets the next one run the probe", async () => {
  await withOpenClawTestState({ label: "gateway-cancelled-probe" }, async (state) => {
    await using cache = createPluginCache();
    const marker = state.path("calls");
    const metadataSnapshot = createProbe(state.path("plugin"), cache, "configured", marker);
    const sourceConfig: OpenClawConfig = {
      plugins: { allow: [id], entries: { [id]: { config: {} } } },
    };
    const params = { sourceConfig, env: state.env, metadataSnapshot };
    const metrics = createPluginGenerationMetrics();
    await withPluginGenerationMetrics(metrics, async () => {
      const cancelled = resolveGatewayReloadPluginActivationCandidate({
        ...params,
        assertCurrent() {
          if (metrics.captures > 0) {
            throw new Error("invoker closed after capture");
          }
        },
      });
      await expect(cancelled).rejects.toThrow("invoker closed after capture");
      expect(cache.setupModules.size).toBe(0);
      expect(fs.existsSync(marker)).toBe(false);
      const next = await resolveGatewayReloadPluginActivationCandidate(params);
      expect(next.plugins?.entries?.[id]?.enabled).toBe(true);
      expect(fs.readFileSync(marker, "utf8")).toBe("probe");
    });
  });
});
