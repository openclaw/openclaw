import fs from "node:fs";
import path from "node:path";
import { afterAll, afterEach, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { withArtifactPreservingStateReads } from "../state/artifact-preserving-state-reads.js";
import { withEnvAsync } from "../test-utils/env.js";
import { pluginFixtureConfig } from "./loader-fixture-builders.test-support.js";
import {
  cleanupPluginLoaderFixturesForTest,
  loadOpenClawPlugins,
  makePluginLoaderTempDir,
  resetPluginLoaderTestStateForTest,
  writePlugin,
} from "./loader.test-fixtures.js";
import { resolveRetainedPluginResources } from "./manifest-backup-resources.js";
import { createPluginCache, withPluginCache } from "./plugin-cache.js";
import { loadPluginMetadataSnapshot } from "./plugin-metadata-snapshot.js";
import {
  getPluginRuntimeLoadContext,
  getReusablePluginRuntimeActivation,
} from "./runtime/load-context.js";

afterEach(resetPluginLoaderTestStateForTest);
afterAll(cleanupPluginLoaderFixturesForTest);

async function fixture(run: (root: string, env: NodeJS.ProcessEnv) => Promise<void>) {
  const root = makePluginLoaderTempDir();
  const env = {
    OPENCLAW_STATE_DIR: path.join(root, "state"),
    OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
  };
  await using cache = createPluginCache();
  await withEnvAsync(env, () => withPluginCache(cache, () => run(root, env)));
}

it.each([false, true])("binds the supplied inventory to scoped facts (empty scope=%s)", (empty) =>
  fixture(async (root, env) => {
    const id = "scoped-inventory";
    const plugin = writePlugin({
      id,
      dir: path.join(root, id),
      registration: `api.registerProvider({ id: "${id}", label: "${id}", auth: [] });`,
    });
    const workspaceDir = path.join(root, "workspace");
    const config = pluginFixtureConfig(plugin, { enabled: true });
    const context = { config, env, workspaceDir };
    const metadataSnapshot = loadPluginMetadataSnapshot({ ...context, allowCurrent: false });
    const options = {
      ...context,
      metadataSnapshot,
      onlyPluginIds: empty ? [] : [id],
      activate: false,
      throwOnLoadError: true,
    };
    const registry = loadOpenClawPlugins(options);
    // Catalog workers reuse these facts instead of rerunning setup auto-enable.
    expect(getPluginRuntimeLoadContext(registry)?.metadataSnapshot).toBe(metadataSnapshot);
    expect(
      getReusablePluginRuntimeActivation(registry, { ...context, metadataSnapshot }),
    ).toBeDefined();
    if (!empty) {
      expect(loadOpenClawPlugins(options)).toBe(registry);
      expect(
        loadOpenClawPlugins({ ...options, metadataSnapshot: { ...metadataSnapshot } }),
      ).not.toBe(registry);
    }
  }),
);

it.skipIf(process.platform === "win32")(
  "keeps ordinary artifact-snapshot repair and supplied activation after retained inspection",
  () =>
    fixture(async (root, env) => {
      const id = "permission-owner";
      const bundle = path.join(root, "bundle");
      const plugin = writePlugin({
        id,
        dir: path.join(bundle, id),
        registration: `api.registerProvider({ id: "${id}", label: "${id}", auth: [] });`,
      });
      const manifestPath = path.join(plugin.dir, "openclaw.plugin.json");
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      fs.writeFileSync(
        manifestPath,
        JSON.stringify({
          ...manifest,
          backupResources: [{ scope: "state", relativePath: "owner/data", disposition: "include" }],
        }),
      );
      const config = pluginFixtureConfig(plugin, { enabled: true });
      const pluginEnv = {
        ...env,
        OPENCLAW_BUNDLED_PLUGINS_DIR: bundle,
        OPENCLAW_DISABLE_BUNDLED_PLUGINS: "0",
        OPENCLAW_TEST_TRUST_BUNDLED_PLUGINS_DIR: "1",
      };
      fs.chmodSync(plugin.dir, 0o777);
      const before = fs.readFileSync(manifestPath);
      expect(() => resolveRetainedPluginResources({ config, env: pluginEnv })).toThrow(
        "Cannot verify retained plugin resources",
      );
      expect(fs.statSync(plugin.dir).mode & 0o777).toBe(0o777);
      expect(fs.readFileSync(manifestPath)).toEqual(before);
      const metadataSnapshot = withArtifactPreservingStateReads(() =>
        loadPluginMetadataSnapshot({ config, env: pluginEnv, allowCurrent: false }),
      );
      expect(fs.statSync(plugin.dir).mode & 0o777).toBe(0o755);
      expect(metadataSnapshot.plugins).toContainEqual(expect.objectContaining({ id }));
      const registry = loadOpenClawPlugins({
        config,
        env: pluginEnv,
        metadataSnapshot,
        onlyPluginIds: [id],
        activate: false,
        throwOnLoadError: true,
      });
      expect(registry.providers.map(({ provider }) => provider.id)).toContain(id);
      expect(getPluginRuntimeLoadContext(registry)?.metadataSnapshot).toBe(metadataSnapshot);
    }),
);

it("pins supplied inventory without relabeling a conflicting explicit source", () =>
  fixture(async (root, env) => {
    const id = "inventory-owner";
    const sources = ["A", "B"].map((label) =>
      writePlugin({
        id,
        dir: path.join(root, label),
        registration: `api.registerProvider({ id: "inventory-owner", label: ${JSON.stringify(label)}, auth: [] });`,
      }),
    );
    const config: OpenClawConfig = { plugins: { allow: [id], slots: { memory: "none" } } };
    const snapshots = sources.map((source) =>
      loadPluginMetadataSnapshot({
        config: { ...config, plugins: { ...config.plugins, load: { paths: [source.file] } } },
        env,
        allowCurrent: false,
      }),
    );
    const [metadataA, metadataB] = snapshots;
    if (!metadataA || !metadataB) {
      throw new Error("Missing fixture inventory");
    }
    const options = { config, env, onlyPluginIds: [id], activate: false, throwOnLoadError: true };
    const admitted = loadOpenClawPlugins({ ...options, metadataSnapshot: metadataA });
    expect(admitted.providers.map(({ provider }) => provider.label)).toEqual(["A"]);
    const replacement = loadOpenClawPlugins({ ...options, metadataSnapshot: metadataB });
    expect(replacement.providers.map(({ provider }) => provider.label)).toEqual(["B"]);
    const conflicting = loadOpenClawPlugins({
      ...options,
      metadataSnapshot: metadataA,
      manifestRegistry: metadataB.manifestRegistry,
    });
    expect(conflicting.providers.map(({ provider }) => provider.label)).toEqual(["B"]);
    expect(getPluginRuntimeLoadContext(conflicting)?.metadataSnapshot).toBeUndefined();
    expect(getPluginRuntimeLoadContext(admitted)?.metadataSnapshot).toBe(metadataA);
  }));
