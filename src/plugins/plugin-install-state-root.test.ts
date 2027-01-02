import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hermeticEnv } from "../commands/doctor-plugin-registry.test-support.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db.js";
import { runTemplatePluginBatch } from "../templates/plugin-runtime.js";
import { closeStateDatabaseForTest } from "../test-utils/database-cleanup.js";
import { withEnvAsync } from "../test-utils/env.js";
import { resolvePluginNpmProjectDir } from "./install-paths.js";
import { hashJson, hashStableJson } from "./installed-plugin-index-hash.js";
import { recordInstalledPluginIndexInstallOwner } from "./installed-plugin-index-install-owner.js";
import { loadInstalledPluginIndexInstallRecords } from "./installed-plugin-index-records.js";
import { loadInstalledPluginIndex } from "./installed-plugin-index.js";
import { createInstalledPluginOwnershipResolver } from "./installed-plugin-package-ownership.js";
import { configReferencesNpmInstallPath, reconcileNpmPluginLoadPath } from "./installs.js";
import { inspectPluginGenerationSources } from "./plugin-generation-source-inspection.js";
import {
  resolvePluginInstallStateRoot,
  resolveStateInstalledPluginIndex,
} from "./plugin-install-state-root.js";
import { clearPluginMetadataLifecycleCaches } from "./plugin-metadata-lifecycle.js";
import { refreshPluginRegistry } from "./plugin-registry-refresh.js";
import { loadPluginRegistrySnapshotWithMetadata } from "./plugin-registry.js";
import { collectInstalledPluginSourceSnapshots } from "./plugin-source-snapshot-collection.js";
import { cleanupTrackedTempDirs, makeTrackedTempDir } from "./test-helpers/fs-fixtures.js";
import {
  createInstalledPluginIndex,
  createInstalledPluginIndexCandidate,
  readPersistedInstalledPluginIndexRowSync,
  seedInstalledPluginIndex,
} from "./test-helpers/installed-plugin-index.js";
import { removePluginInstallOwnerFromConfig } from "./uninstall-package-config.js";

const tempDirs: string[] = [];

beforeEach(() => {
  clearPluginMetadataLifecycleCaches();
});

afterEach(async () => {
  clearPluginMetadataLifecycleCaches();
  await closeStateDatabaseForTest();
  cleanupTrackedTempDirs(tempDirs);
});

function createPlugin(rootDir: string, entry = "index.js"): void {
  const source = path.join(rootDir, entry);
  fs.mkdirSync(path.dirname(source), { recursive: true });
  createInstalledPluginIndexCandidate(rootDir);
  fs.writeFileSync(source, "module.exports = {};\n");
  fs.writeFileSync(
    path.join(rootDir, "package.json"),
    JSON.stringify({
      name: "demo",
      version: "1.0.0",
      openclaw: { extensions: [`./${entry}`] },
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

const itsFolder = (installPath: string) => installPath;

async function createStates(
  install: Install,
  recordedPath = (original: string) => install.resolvePath(original),
  {
    linkedExtensions = false,
    entry,
    listed,
    indexed = true,
  }: {
    linkedExtensions?: boolean;
    entry?: string;
    listed?: (installPath: string) => string;
    indexed?: boolean;
  } = {},
) {
  const root = fs.realpathSync(makeTrackedTempDir("openclaw-plugin-state-root", tempDirs));
  const original = path.join(root, "original");
  const copy = path.join(root, "copy");
  const recorded = install.record(recordedPath(original));
  const params = (stateDir: string) => ({
    stateDir,
    config: listed ? { plugins: { load: { paths: [listed(recorded.installPath!)] } } } : {},
    env: hermeticEnv({ OPENCLAW_STATE_DIR: stateDir, OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" }),
  });
  if (linkedExtensions) {
    fs.mkdirSync(path.join(root, "data"));
    fs.mkdirSync(original);
    fs.symlinkSync(path.join(root, "data"), path.join(original, "extensions"), "junction");
  }
  createPlugin(recorded.installPath!, entry);
  await seedInstalledPluginIndex(
    { demo: recorded },
    { ...params(original), ...(indexed ? {} : { config: {} }) },
  );
  fs.writeFileSync(path.join(original, "openclaw.json"), JSON.stringify(params(original).config));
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
      const states = await createStates(install, undefined, { linkedExtensions });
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

  it("keeps plugin folders beside the config file when snapshots are collected", async () => {
    const root = fs.realpathSync(makeTrackedTempDir("openclaw-plugin-config-snapshots", tempDirs));
    const configDir = path.join(root, "config");
    const stateDir = path.join(root, ".openclaw");
    const env = hermeticEnv({
      OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
      OPENCLAW_HOME: root,
      OPENCLAW_CONFIG_PATH: path.join(configDir, "openclaw.json"),
      OPENCLAW_STATE_DIR: undefined,
    });
    const record = npmInstall.record(npmInstall.resolvePath(configDir));
    createPlugin(record.installPath!);
    createPlugin(npmInstall.resolvePath(stateDir));
    fs.mkdirSync(path.join(configDir, "state"));
    fs.writeFileSync(path.join(configDir, "state", "openclaw.sqlite"), "");
    const digest = "a".repeat(64);

    await withEnvAsync(env, async () => {
      await seedInstalledPluginIndex({ demo: record }, { config: {} });
      await collectInstalledPluginSourceSnapshots(stateDir, [
        {
          formatVersion: 1,
          generation: "1",
          installRecordHash: digest,
          contentDigest: digest,
          dependencyClosureDigest: digest,
          buildResolutionDigest: digest,
          platform: process.platform,
          arch: process.arch,
          abi: process.versions.modules,
          artifact: {
            path: path.join(stateDir, "snapshot", "demo"),
            identity: "identity",
            manifestIdentity: "manifest",
            manifestDigest: digest,
            tokenIdentity: "token-identity",
          },
        },
      ]);
      const { index } = JSON.parse(readPersistedInstalledPluginIndexRowSync({})!.value_json);
      expect(index.installRecords.demo).toEqual(record);
    });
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

  it.each([
    { originalExists: true, indexed: true },
    { originalExists: true, indexed: false },
    { originalExists: false, indexed: true },
  ])(
    "keeps a copied npm install on the folder the config lists (original exists: $originalExists, entry indexed: $indexed)",
    async ({ originalExists, indexed }) => {
      const states = await createStates(npmInstall, undefined, { listed: itsFolder, indexed });
      const { recorded, ownPath, copyParams } = states;
      if (!originalExists) {
        fs.rmSync(states.original, { recursive: true });
      }
      const refresh = (config: OpenClawConfig) =>
        refreshPluginRegistry({ ...copyParams, config, reason: "source-changed" });

      await withEnvAsync(copyParams.env, async () => {
        await expect(loadInstalledPluginIndexInstallRecords(copyParams)).resolves.toEqual({
          demo: recorded,
        });
        await refresh(copyParams.config);
        const installs = await loadInstalledPluginIndexInstallRecords(copyParams);
        expect(installs).toEqual({ demo: recorded });

        const config = { plugins: { ...copyParams.config.plugins, installs } };
        const index = loadInstalledPluginIndex({ config, installRecords: installs });
        expect(index.plugins).toMatchObject(
          originalExists ? [{ origin: "config", rootDir: recorded.installPath }] : [],
        );
        expect(createInstalledPluginOwnershipResolver(index).resolveUpdate("demo")).toMatchObject({
          ok: true,
          value: { kind: originalExists ? "package" : "orphan" },
        });
        expect(configReferencesNpmInstallPath({ config, install: installs.demo })).toBe(true);
        expect(
          reconcileNpmPluginLoadPath({
            config,
            previousInstall: installs.demo,
            nextInstall: { source: "npm", installPath: `${ownPath}-next` },
          }).plugins?.load?.paths,
        ).toEqual([`${ownPath}-next`]);
        expect(
          removePluginInstallOwnerFromConfig(config, "demo").config.plugins?.load?.paths ?? [],
        ).toEqual([]);

        fs.writeFileSync(path.join(copyParams.stateDir, "openclaw.json"), "{}");
        await refresh({});
        await expect(loadInstalledPluginIndexInstallRecords(copyParams)).resolves.toEqual({
          demo: { ...recorded, installPath: ownPath },
        });
      });
    },
  );

  it("keeps every plugin of an npm package the config lists in one place", async () => {
    const { recorded, copyParams } = await createStates(npmInstall, undefined, {
      listed: itsFolder,
    });
    const [demo] = createInstalledPluginIndex().plugins;
    const rootDir = recorded.installPath!;
    const index = createInstalledPluginIndex({
      installRecords: { demo: recorded },
      plugins: [
        recordInstalledPluginIndexInstallOwner({ ...demo!, origin: "config", rootDir }, "demo"),
        recordInstalledPluginIndexInstallOwner({ ...demo!, pluginId: "second", rootDir }, "demo"),
      ],
    });
    expect(
      resolveStateInstalledPluginIndex(index, resolvePluginInstallStateRoot(copyParams)),
    ).toEqual(index);
  });

  it("keeps a copied npm install as recorded while the config cannot be read", async () => {
    const { recorded, copyParams } = await createStates(npmInstall);
    fs.writeFileSync(path.join(copyParams.stateDir, "openclaw.json"), "{");
    await expect(loadInstalledPluginIndexInstallRecords(copyParams)).resolves.toEqual({
      demo: recorded,
    });
  });

  it.each(
    [
      { entry: "an extension folder", install: marketplaceInstall, listed: itsFolder },
      {
        entry: "a file in an npm install",
        install: npmInstall,
        listed: (installPath: string) => path.join(installPath, "index.js"),
      },
      { entry: "the folder around an npm install", install: npmInstall, listed: path.dirname },
    ].flatMap(({ entry, install, listed }) =>
      [true, false].map((hasOwnFiles) => ({ entry, install, listed, hasOwnFiles })),
    ),
  )(
    "leaves $entry the config lists to the user (copy has its own files: $hasOwnFiles)",
    async ({ install, listed, hasOwnFiles }) => {
      const states = await createStates(install, undefined, { listed });
      const { recorded, ownPath, copyParams } = states;
      if (!hasOwnFiles) {
        fs.rmSync(ownPath, { recursive: true });
      }
      const installs = await loadInstalledPluginIndexInstallRecords(copyParams);
      expect(installs.demo).toEqual(hasOwnFiles ? { ...recorded, installPath: ownPath } : recorded);

      const index = loadInstalledPluginIndex({ ...copyParams, installRecords: installs });
      const update = createInstalledPluginOwnershipResolver(index, copyParams.env).resolveUpdate(
        "demo",
      );
      expect(update).toMatchObject({
        ok: true,
        value: {
          kind: "operator-managed",
          rootDir: recorded.installPath,
          shadowedInstallOwner: "demo",
          ...(hasOwnFiles ? { shadowedInstallRecord: { installPath: ownPath } } : {}),
        },
      });
      expect(update.ok && "shadowedInstallRecord" in update.value).toBe(hasOwnFiles);
    },
  );

  it("leaves a whole package to the user when the config lists one of its plugins", async () => {
    const { recorded, ownPath, copyParams } = await createStates(npmInstall, undefined, {
      listed: path.dirname,
    });
    fs.rmSync(ownPath, { recursive: true });
    const [demo] = createInstalledPluginIndex().plugins;
    const child = { ...demo!, pluginId: "pack/child", rootDir: recorded.installPath! };
    const index = createInstalledPluginIndex({
      installRecords: { pack: recorded },
      plugins: [recordInstalledPluginIndexInstallOwner({ ...child, origin: "config" }, "pack")],
    });
    const ownership = createInstalledPluginOwnershipResolver(index, copyParams.env);
    for (const pluginId of ["pack", "pack/child"]) {
      expect(ownership.resolveUpdate(pluginId)).toMatchObject({
        ok: true,
        value: {
          kind: "operator-managed",
          pluginIds: ["pack/child"],
          shadowedInstallOwner: "pack",
        },
      });
    }
  });

  it.each([
    {
      plugin: "installed from a local folder",
      install: {
        ...marketplaceInstall,
        record: (installPath: string) =>
          ({ source: "path", sourcePath: `${installPath}-source`, installPath }) as const,
      },
      listed: itsFolder,
    },
    { plugin: "from another state that no config entry lists", install: npmInstall },
  ])("does not hold back a plugin $plugin", async ({ install, listed }) => {
    const { recorded, ownPath, copyParams } = await createStates(install, undefined, { listed });
    fs.rmSync(ownPath, { recursive: true });
    const installRecords = await loadInstalledPluginIndexInstallRecords(copyParams);
    const index = loadInstalledPluginIndex({ ...copyParams, installRecords });
    expect(index.plugins).toMatchObject([
      { origin: listed ? "config" : "global", rootDir: recorded.installPath },
    ]);
    expect(
      createInstalledPluginOwnershipResolver(index, copyParams.env).resolveUpdate("demo"),
    ).toMatchObject({ ok: true, value: { kind: "package" } });
  });

  it.each(["index", "demo-tools"])(
    "still updates a plugin when the config lists its file dist/%s.js, which loads as another plugin",
    async (fileId) => {
      const entry = `dist/${fileId}.js`;
      const { ownPath, copyParams } = await createStates(npmInstall, undefined, {
        entry,
        listed: (installPath) => path.join(installPath, entry),
      });
      fs.rmSync(ownPath, { recursive: true });
      const installRecords = await loadInstalledPluginIndexInstallRecords(copyParams);
      const index = loadInstalledPluginIndex({ ...copyParams, installRecords });
      const ownership = createInstalledPluginOwnershipResolver(index, copyParams.env);
      for (const pluginId of ["demo", fileId]) {
        expect(ownership.resolveUpdate(pluginId)).toMatchObject({
          ok: true,
          value: { kind: "package", installOwner: "demo", pluginIds: [fileId] },
        });
      }
    },
  );

  it("still updates its own plugin while the config file lists the previous folder", async () => {
    const { original, recorded, originalParams } = await createStates(npmInstall);
    const listing = (installPath: string) => ({ plugins: { load: { paths: [installPath] } } });
    fs.writeFileSync(
      path.join(original, "openclaw.json"),
      JSON.stringify(listing(`${recorded.installPath}-previous`)),
    );
    const index = loadInstalledPluginIndex({
      ...originalParams,
      config: listing(recorded.installPath!),
      installRecords: { demo: recorded },
    });
    expect(index.plugins).toMatchObject([{ origin: "config", rootDir: recorded.installPath }]);
    expect(
      createInstalledPluginOwnershipResolver(index, originalParams.env).resolveUpdate("demo"),
    ).toMatchObject({ ok: true, value: { kind: "package" } });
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
