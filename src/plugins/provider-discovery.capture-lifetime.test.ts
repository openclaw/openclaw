import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { isMainThread } from "node:worker_threads";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { withPluginMetadataSnapshotScope } from "./current-plugin-metadata-snapshot.js";
import {
  bindPluginMetadataSnapshotCache,
  createPluginCache,
  getPluginMetadataSnapshotCache,
  retirePluginCache,
  withPluginCache,
} from "./plugin-cache.js";
import { withPluginGenerationSourceCustody } from "./plugin-generation-source-lookup.js";
import { bindPluginInstanceModuleLoader } from "./plugin-instance-module-loader.js";
import { PluginInstance } from "./plugin-instance.js";
import type { PluginMetadataRegistryView } from "./plugin-metadata-snapshot.types.js";
import { createPluginMetadataSnapshotFixture } from "./plugin-metadata.test-support.js";
import { withPluginSourceCaptureDirectory } from "./plugin-package-metadata-capture.js";
import { resolveRuntimePluginDiscoveryProviders } from "./provider-discovery.js";
import { packagedDiscoveryProbePath } from "./provider-discovery.packaged.test-support.js";
import { resolvePluginDiscoveryProvidersRuntime } from "./provider-discovery.runtime.js";
import {
  prepareProviderModelPolicySurfaces,
  resolveProviderModelPolicySurface,
} from "./provider-model-routes.js";
import { withInstalledOfficialProviderCustody } from "./provider-policy-custody.test-support.js";
import { resolveSyntheticAuthWithProvider } from "./provider-synthetic-auth.js";
import { createEmptyPluginRegistry } from "./registry-empty.js";
import { withPluginRuntimeRegistryScope } from "./runtime/gateway-request-scope.js";
import { withPluginRuntimeGenerationRegistryScope } from "./runtime/generation-state.js";
import { createPluginRecord } from "./status.test-helpers.js";

const temp = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => {
  vi.restoreAllMocks();
});

function writeWorkerDiscoveryFixture(id: string) {
  const rootDir = temp.make("provider-discovery-worker-");
  const discovery = path.join(rootDir, "provider-discovery.cjs");
  const packageFile = path.join(rootDir, "package-runtime.cjs");
  fs.writeFileSync(packageFile, "module.exports = {};");
  fs.writeFileSync(
    discovery,
    `module.exports = {
    id: ${JSON.stringify(id)}, label: "Worker fixture", auth: [],
    staticCatalog: { order: "simple", run: async () => null }
  };`,
  );
  const plugin = { id, rootDir, origin: "global" as const, providers: [id] };
  return { packageFile, plugin: { ...plugin, providerDiscoverySource: discovery } };
}

const discoveryParams = (id: string, pluginMetadataSnapshot: PluginMetadataRegistryView) => ({
  config: { plugins: { allow: [id] } },
  env: {},
  onlyPluginIds: [id],
  pluginMetadataSnapshot,
  discoveryEntriesOnly: true,
});

it("captures an installed discovery package in the preparation worker", async () => {
  expect(isMainThread).toBe(true);
  const id = "worker-discovery";
  const { packageFile, plugin } = writeWorkerDiscoveryFixture(id);
  const metadata = createPluginMetadataSnapshotFixture({ plugins: [plugin] });
  const hostReads = (["openSync", "readFileSync"] as const).map((name) => vi.spyOn(fs, name));
  try {
    const providers = await resolveRuntimePluginDiscoveryProviders(discoveryParams(id, metadata));
    expect(providers.map((provider) => provider.id)).toEqual([id]);
    expect(
      hostReads
        .flatMap((spy) => spy.mock.calls.map(([target]) => target))
        .filter((target) => target === packageFile),
    ).toEqual([]);
  } finally {
    await retirePluginCache(getPluginMetadataSnapshotCache(metadata));
  }
});

it("prepares discovery in the snapshot's cache and keeps sync readers unchanged", async () => {
  const id = "foreign-cache-discovery";
  const { plugin } = writeWorkerDiscoveryFixture(id);
  const { plugin: syncPlugin } = writeWorkerDiscoveryFixture(`${id}-sync`);
  const foreign = createPluginCache();
  const metadata = withPluginCache(foreign, () =>
    createPluginMetadataSnapshotFixture({ plugins: [plugin, syncPlugin] }),
  );
  try {
    const providers = await resolveRuntimePluginDiscoveryProviders(discoveryParams(id, metadata));
    expect(providers.map((provider) => provider.id)).toEqual([id]);
    const sync = await withPluginGenerationSourceCustody(async () =>
      resolvePluginDiscoveryProvidersRuntime(discoveryParams(`${id}-sync`, metadata)),
    );
    expect(sync).toEqual([]);
  } finally {
    await retirePluginCache(foreign);
  }
});

it("refuses an installed provider policy read that Doctor never prepared", async () => {
  expect(isMainThread).toBe(true);
  await expect(
    withInstalledOfficialProviderCustody(temp.make("policy-cold-"), async (snapshot) =>
      resolveProviderModelPolicySurface("arcee", snapshot),
    ),
  ).rejects.toThrow("Plugin arcee Doctor source must be prepared before loading");
});

it("reads an installed provider policy Doctor prepared in its repair scope's cache", async () => {
  expect(isMainThread).toBe(true);
  const repairScope = createPluginCache();
  try {
    const surface = await withInstalledOfficialProviderCustody(
      temp.make("policy-prepared-"),
      async (snapshot) => {
        bindPluginMetadataSnapshotCache(snapshot, repairScope);
        const prepared = await withPluginCache(repairScope, () =>
          withPluginMetadataSnapshotScope(snapshot, async () => {
            await prepareProviderModelPolicySurfaces();
            return resolveProviderModelPolicySurface("arcee", snapshot);
          }),
        );
        expect(prepared).not.toBeNull();
        expect([...repairScope.setupModules.keys()]).toEqual([
          expect.stringMatching(/^setup:arcee:/),
        ]);
        return resolveProviderModelPolicySurface("arcee", snapshot);
      },
    );
    expect(surface).not.toBeNull();
  } finally {
    await retirePluginCache(repairScope);
  }
});

it("does not serve a provider policy prepared for an earlier inventory", async () => {
  expect(isMainThread).toBe(true);
  const [earlier, refreshed] = [createPluginCache(), createPluginCache()];
  try {
    await expect(
      withInstalledOfficialProviderCustody(temp.make("policy-refresh-"), async (snapshot) => {
        bindPluginMetadataSnapshotCache(snapshot, earlier);
        await withPluginCache(earlier, () =>
          withPluginMetadataSnapshotScope(snapshot, () => prepareProviderModelPolicySurfaces()),
        );
        const next = { ...snapshot, plugins: [...snapshot.plugins] };
        bindPluginMetadataSnapshotCache(next, refreshed);
        return resolveProviderModelPolicySurface("arcee", next);
      }),
    ).rejects.toThrow("Plugin arcee Doctor source must be prepared before loading");
  } finally {
    await Promise.all([retirePluginCache(earlier), retirePluginCache(refreshed)]);
  }
});

it("resolves host SDK imports in a packaged discovery hook after leaving its inventory scope", async () => {
  const root = temp.make("packaged-discovery-");
  const config = JSON.parse(fs.readFileSync(path.resolve("tsconfig.json"), "utf8")) as {
    compilerOptions: { paths: Record<string, string[]> };
  };
  const tsconfig = path.join(root, "tsconfig.json");
  // Compile host workspace imports without giving the packaged plugin a source SDK alias.
  fs.writeFileSync(
    tsconfig,
    JSON.stringify({
      extends: path.resolve("tsconfig.json"),
      compilerOptions: {
        paths: Object.fromEntries(
          Object.entries(config.compilerOptions.paths)
            .filter(([name]) => !name.startsWith("openclaw/"))
            .map(([name, targets]) => [name, targets.map((target) => path.resolve(target))]),
        ),
      },
    }),
  );
  const result = await promisify(execFile)(
    process.execPath,
    [
      "--import",
      pathToFileURL(path.resolve("scripts/tsx.mjs")).href,
      packagedDiscoveryProbePath,
      root,
    ],
    {
      cwd: root,
      env: {
        ...process.env,
        OPENCLAW_STATE_DIR: path.join(root, "state"),
        TSX_TSCONFIG_PATH: tsconfig,
      },
    },
  );
  expect(result.stderr).toBe("");
});

it.each([true, false])(
  "keeps discovery with its exact source owner (selected runtime: %s)",
  async (selected) => {
    const rootDir = temp.make("provider-discovery-capture-");
    const captures = temp.make("provider-discovery-captures-");
    const id = "captured-discovery";
    const source = path.join(rootDir, "index.cjs");
    const discovery = path.join(rootDir, "provider-discovery.cjs");
    fs.writeFileSync(source, "module.exports = {};");
    const writeDiscovery = (value: string) =>
      fs.writeFileSync(
        discovery,
        `module.exports = {
    id: ${JSON.stringify(id)}, label: "Capture fixture", auth: [],
    resolveSyntheticAuth: () => ({ apiKey: ${JSON.stringify(value)}, source: "fixture", mode: "api-key" })
  };`,
      );
    writeDiscovery("synthetic-before");
    const owner = { id, rootDir, source, origin: "global" as const };
    const metadata = createPluginMetadataSnapshotFixture({
      plugins: [{ ...owner, providers: [id], providerDiscoverySource: discovery }],
    });
    const cache = getPluginMetadataSnapshotCache(metadata);
    const record = createPluginRecord(owner);
    const registry = { ...createEmptyPluginRegistry(), plugins: [record] };
    const instance = new PluginInstance(id, { record, registry });
    const inCapture = <T>(read: () => T) =>
      withPluginSourceCaptureDirectory(captures, () => withPluginCache(cache, read));
    try {
      inCapture(() => bindPluginInstanceModuleLoader({ instance, ...owner }));
      instance.loadModule(source);
      writeDiscovery("synthetic-after");
      const discover = () =>
        resolvePluginDiscoveryProvidersRuntime({
          config: { plugins: { allow: [id] } },
          env: {},
          onlyPluginIds: [id],
          pluginMetadataSnapshot: metadata,
          discoveryEntriesOnly: true,
          includeSyntheticAuthProviders: true,
        });
      const generation = selected ? registry : createEmptyPluginRegistry();
      const providers = inCapture(() =>
        withPluginRuntimeRegistryScope(registry, () =>
          withPluginRuntimeGenerationRegistryScope(generation, discover),
        ),
      );
      expect(providers).toHaveLength(1);
      const read = () =>
        resolveSyntheticAuthWithProvider(providers[0]!, { config: {}, provider: id });
      expect(read()?.apiKey).toBe(selected ? "synthetic-before" : "synthetic-after");
      await instance.dispose();
      if (selected) {
        expect(read).toThrow();
      } else {
        expect(read()?.apiKey).toBe("synthetic-after");
        await retirePluginCache(cache);
        expect(read).toThrow();
      }
    } finally {
      await instance.dispose();
      await retirePluginCache(cache);
    }
  },
);
