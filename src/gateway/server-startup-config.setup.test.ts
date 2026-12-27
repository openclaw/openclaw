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
import * as preparation from "../plugins/plugin-generation-worker.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { resolveGatewayReloadPluginActivationCandidate } from "./plugin-activation-runtime-config.js";
import { loadGatewayStartupConfigSnapshot } from "./server-startup-config-helpers.js";

const id = "probe-owner";

function writeProbe(rootDir: string, pluginId: string, reason: string, marker?: string) {
  const source = path.join(rootDir, "setup-api.cjs");
  fs.mkdirSync(rootDir, { recursive: true });
  fs.writeFileSync(path.join(rootDir, "package.json"), JSON.stringify({ name: pluginId }));
  fs.writeFileSync(
    source,
    `module.exports = { id: "${pluginId}", register(api) {
      api.registerAutoEnableProbe(() => {
        const marker = ${JSON.stringify(marker)};
        if (marker) require("node:fs").appendFileSync(marker, "${pluginId}\\n");
        return ${JSON.stringify(reason)};
      });
    } };`,
  );
  return { id: pluginId, origin: "config" as const, rootDir, source, setupSource: source };
}

function createProbe(
  rootDir: string,
  cache: ReturnType<typeof createPluginCache>,
  reason = "probe is configured",
) {
  return withPluginCache(cache, () =>
    createPluginMetadataSnapshotFixture({
      plugins: [writeProbe(rootDir, id, reason)],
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

it.each([1, 2])(
  "discards a cancelled reload after capture %i and retries both cold probes",
  async (cancelAfter) => {
    await withOpenClawTestState({ label: "gateway-cancelled-probe" }, async (state) => {
      await using cache = createPluginCache();
      const marker = state.path("calls");
      const allow = [id, "second-owner"];
      const plugins = allow.map((name) => writeProbe(state.path(name), name, "configured", marker));
      const metadataSnapshot = withPluginCache(cache, () =>
        createPluginMetadataSnapshotFixture({ plugins }),
      );
      const entries = Object.fromEntries(allow.map((name) => [name, { config: {} }]));
      const params = {
        sourceConfig: { plugins: { allow, entries } },
        env: state.env,
        metadataSnapshot,
      };
      using prepare = vi.spyOn(preparation, "preparePluginGenerationArtifact");
      const cancelled = resolveGatewayReloadPluginActivationCandidate({
        ...params,
        assertCurrent() {
          if (prepare.mock.calls.length === cancelAfter) {
            throw new Error("invoker closed after capture");
          }
        },
      });
      await expect(cancelled).rejects.toThrow("invoker closed after capture");
      expect(cache.setupModules.size).toBe(0);
      expect(fs.existsSync(marker)).toBe(false);
      for (const capture of prepare.mock.results) {
        if (capture.type !== "return") {
          throw new Error("worker did not return a capture");
        }
        expect(fs.existsSync((await capture.value).artifact.boundaryRoot)).toBe(false);
      }
      const next = await resolveGatewayReloadPluginActivationCandidate(params);
      for (const name of allow) {
        expect(next.plugins?.entries?.[name]?.enabled).toBe(true);
      }
      const roots = plugins.map((record) => record.rootDir);
      expect(prepare.mock.calls.map(([input]) => input.rootDir)).toEqual([
        ...roots.slice(0, cancelAfter),
        ...roots,
      ]);
      expect(fs.readFileSync(marker, "utf8").trim().split("\n")).toEqual(allow);
    });
  },
);
