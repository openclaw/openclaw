import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hermeticEnv } from "../commands/doctor-plugin-registry.test-support.js";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db.js";
import { runTemplatePluginBatch } from "../templates/plugin-runtime.js";
import { closeStateDatabaseForTest } from "../test-utils/database-cleanup.js";
import { resolvePluginNpmProjectDir } from "./install-paths.js";
import { hashJson, hashStableJson } from "./installed-plugin-index-hash.js";
import { loadInstalledPluginIndexInstallRecords } from "./installed-plugin-index-records.js";
import { inspectPluginGenerationSources } from "./plugin-generation-source-inspection.js";
import {
  resolvePluginInstallStateRoot,
  resolveStateInstalledPluginIndex,
} from "./plugin-install-state-root.js";
import { clearPluginMetadataLifecycleCaches } from "./plugin-metadata-lifecycle.js";
import { refreshPluginRegistry } from "./plugin-registry-refresh.js";
import { loadPluginRegistrySnapshotWithMetadata } from "./plugin-registry.js";
import { cleanupTrackedTempDirs, makeTrackedTempDir } from "./test-helpers/fs-fixtures.js";
import {
  createInstalledPluginIndex,
  createInstalledPluginIndexCandidate,
  readPersistedInstalledPluginIndexRowSync,
  seedInstalledPluginIndex,
} from "./test-helpers/installed-plugin-index.js";

const tempDirs: string[] = [];

beforeEach(() => {
  clearPluginMetadataLifecycleCaches();
});

afterEach(async () => {
  clearPluginMetadataLifecycleCaches();
  await closeStateDatabaseForTest();
  cleanupTrackedTempDirs(tempDirs);
});

function createPlugin(rootDir: string): void {
  fs.mkdirSync(rootDir, { recursive: true });
  createInstalledPluginIndexCandidate(rootDir);
  fs.writeFileSync(path.join(rootDir, "index.js"), "module.exports = {};\n");
  fs.writeFileSync(
    path.join(rootDir, "package.json"),
    JSON.stringify({
      name: "demo",
      version: "1.0.0",
      openclaw: { extensions: ["./index.js"] },
    }),
  );
}

type Install = {
  resolvePath: (stateDir: string) => string;
  record: (installPath: string) => PluginInstallRecord;
};

const marketplaceInstall: Install = {
  resolvePath: (stateDir) => path.join(stateDir, "extensions", "demo"),
  record: (installPath) => ({
    source: "marketplace",
    marketplaceSource: "example/plugins",
    marketplacePlugin: "demo",
    version: "1.0.0",
    installPath,
  }),
};

const npmInstall: Install = {
  resolvePath: (stateDir) =>
    path.join(
      resolvePluginNpmProjectDir({ npmDir: path.join(stateDir, "npm"), packageName: "demo" }),
      "node_modules",
      "demo",
    ),
  record: (installPath) => ({ source: "npm", spec: "demo@1.0.0", version: "1.0.0", installPath }),
};

const gitInstall: Install = {
  resolvePath: (stateDir) => path.join(stateDir, "git", "git-0123456789abcdef", "repo"),
  record: (installPath) => ({
    source: "git",
    gitUrl: "https://example.invalid/demo.git",
    version: "1.0.0",
    installPath,
  }),
};

async function createStates(
  install: Install,
  recordedPath = (original: string) => install.resolvePath(original),
  linkedExtensions = false,
) {
  const root = fs.realpathSync(makeTrackedTempDir("openclaw-plugin-state-root", tempDirs));
  const original = path.join(root, "original");
  const copy = path.join(root, "copy");
  const params = (stateDir: string) => ({
    stateDir,
    config: {},
    env: hermeticEnv({ OPENCLAW_STATE_DIR: stateDir, OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" }),
  });
  if (linkedExtensions) {
    fs.mkdirSync(path.join(root, "data"));
    fs.mkdirSync(original);
    fs.symlinkSync(path.join(root, "data"), path.join(original, "extensions"), "junction");
  }
  const recorded = install.record(recordedPath(original));
  createPlugin(recorded.installPath!);
  await seedInstalledPluginIndex({ demo: recorded }, params(original));
  await closeOpenClawStateDatabaseAsync();
  clearPluginMetadataLifecycleCaches();
  fs.cpSync(original, copy, { recursive: true });
  if (linkedExtensions) {
    fs.rmSync(path.join(copy, "extensions"));
    fs.cpSync(path.join(root, "data"), path.join(copy, "extensions"), { recursive: true });
  }
  return {
    original,
    recorded,
    ownPath: install.resolvePath(copy),
    originalParams: params(original),
    copyParams: params(copy),
  };
}

describe("plugin installs in a copied state directory", () => {
  it.each([
    { layout: "extensions", install: marketplaceInstall, originalExists: true },
    { layout: "extensions", install: marketplaceInstall, originalExists: false },
    { layout: "npm", install: npmInstall, originalExists: true },
    { layout: "npm", install: npmInstall, originalExists: false },
    { layout: "git", install: gitInstall, originalExists: true },
    { layout: "git", install: gitInstall, originalExists: false },
    {
      layout: "linked extensions",
      install: marketplaceInstall,
      originalExists: true,
      linkedExtensions: true,
    },
  ])(
    "uses the copy's $layout files (original exists: $originalExists)",
    async ({ install, originalExists, linkedExtensions }) => {
      const states = await createStates(install, undefined, linkedExtensions);
      if (!originalExists) {
        fs.rmSync(states.original, { recursive: true });
      }
      const ownPlugin = {
        pluginId: "demo",
        rootDir: states.ownPath,
        manifestPath: path.join(states.ownPath, "openclaw.plugin.json"),
        source: path.join(states.ownPath, "index.js"),
      };

      const records = await loadInstalledPluginIndexInstallRecords(states.copyParams);
      expect(records.demo?.installPath).toBe(states.ownPath);
      expect(loadPluginRegistrySnapshotWithMetadata(states.copyParams)).toMatchObject({
        source: "persisted",
        snapshot: { plugins: [ownPlugin] },
      });
      const refreshed = await refreshPluginRegistry({ ...states.copyParams, reason: "manual" });
      expect(refreshed.plugins).toMatchObject([ownPlugin]);
    },
  );

  it("stores the copy's own paths on its first write", async () => {
    const states = await createStates(marketplaceInstall);
    const own = { ...states.recorded, installPath: states.ownPath };

    await seedInstalledPluginIndex({ demo: states.recorded }, states.copyParams);
    const row = readPersistedInstalledPluginIndexRowSync(states.copyParams);
    const { installRecords, plugins } = JSON.parse(row!.value_json).index;
    expect(installRecords.demo).toEqual(own);
    expect(plugins).toMatchObject([
      {
        rootDir: states.ownPath,
        manifestPath: path.join(states.ownPath, "openclaw.plugin.json"),
        source: path.join(states.ownPath, "index.js"),
        installRecordHash: hashJson(installRecords.demo),
      },
    ]);
  });

  it("reloads the copy's own files after a template batch", async () => {
    const { copyParams, ownPath } = await createStates(marketplaceInstall);
    fs.writeFileSync(path.join(ownPath, "index.js"), "module.exports = { own: true };\n");
    const records = await loadInstalledPluginIndexInstallRecords(copyParams);
    const reloadPlugins = vi.fn(async () => {
      await seedInstalledPluginIndex(records, copyParams);
      return { operationId: "reload", generation: 2, pluginIds: ["demo"] };
    });

    await runTemplatePluginBatch(
      { env: copyParams.env, reloadPlugins },
      ["demo"],
      async (batch) => batch!.retain("demo"),
      (failure) => new Error("batch failed", { cause: failure }),
    );
    expect(reloadPlugins).toHaveBeenCalledWith(
      [
        {
          pluginId: "demo",
          installHash: hashStableJson(records.demo),
          sourceDigests: inspectPluginGenerationSources([{ pluginId: "demo", rootDir: ownPath }])
            .sourceDigests,
        },
      ],
      undefined,
    );
  });

  it("keeps plugin folders beside the config file when the active state is named", () => {
    const root = makeTrackedTempDir("openclaw-plugin-config-root", tempDirs);
    const env = hermeticEnv({
      OPENCLAW_HOME: root,
      OPENCLAW_CONFIG_PATH: path.join(root, "config", "openclaw.json"),
    });
    const active = resolvePluginInstallStateRoot({ env }).installRoots;

    expect(active.extensionsDir).toBe(path.join(root, "config", "extensions"));
    expect(resolvePluginInstallStateRoot({ env, stateDir: active.stateDir }).installRoots).toEqual(
      active,
    );
  });

  it("treats a linked state directory as itself when its database is read from a copy", () => {
    const root = fs.realpathSync(makeTrackedTempDir("openclaw-plugin-state-link", tempDirs));
    const stateDir = path.join(root, "real");
    const linkedStateDir = path.join(root, "linked");
    const rootDir = marketplaceInstall.resolvePath(stateDir);
    createPlugin(rootDir);
    fs.symlinkSync(stateDir, linkedStateDir, "junction");
    fs.mkdirSync(path.join(stateDir, "state"));
    fs.writeFileSync(path.join(stateDir, "state", "openclaw.sqlite"), "");
    const index = createInstalledPluginIndex();
    const plugins = index.plugins.map((plugin) => ({ ...plugin, rootDir, sourceAdmissions: {} }));
    const env = hermeticEnv({ OPENCLAW_STATE_DIR: linkedStateDir });

    expect(
      resolveStateInstalledPluginIndex(
        { ...index, plugins },
        resolvePluginInstallStateRoot({ env, filePath: path.join(root, "private.sqlite") }),
      ).plugins,
    ).toEqual(plugins);
  });

  it("leaves the original state on its own plugin files", async () => {
    const states = await createStates(marketplaceInstall);
    const records = await loadInstalledPluginIndexInstallRecords(states.originalParams);
    expect(records.demo).toEqual(states.recorded);
  });

  it.each([
    {
      name: "a linked plugin",
      install: {
        ...marketplaceInstall,
        record: (installPath: string): PluginInstallRecord => ({
          source: "path",
          sourcePath: installPath,
          installPath,
        }),
      },
    },
    {
      name: "an extensions folder that no state directory owns",
      install: marketplaceInstall,
      recordedPath: (original: string) => path.join(original, "..", "shared", "extensions", "demo"),
    },
  ])("keeps the recorded path for $name", async ({ install, recordedPath }) => {
    const states = await createStates(install, recordedPath);
    createPlugin(states.ownPath);
    const records = await loadInstalledPluginIndexInstallRecords(states.copyParams);
    expect(records.demo).toEqual(states.recorded);
  });

  it("keeps loading the recorded files when the copy has none", async () => {
    const states = await createStates(marketplaceInstall);
    fs.rmSync(states.ownPath, { recursive: true });
    const records = await loadInstalledPluginIndexInstallRecords(states.copyParams);
    expect(records.demo).toEqual(states.recorded);
  });
});
