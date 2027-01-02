import fs from "node:fs";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hermeticEnv } from "../commands/doctor-plugin-registry.test-support.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db.js";
import { closeStateDatabaseForTest } from "../test-utils/database-cleanup.js";
import type { PluginCandidate } from "./discovery.js";
import {
  refreshPersistedInstalledPluginIndex,
  writePersistedInstalledPluginIndex,
} from "./installed-plugin-index-store-write.js";
import { readPersistedInstalledPluginIndex } from "./installed-plugin-index-store.js";
import type { InstalledPluginIndex } from "./installed-plugin-index.js";
import { clearPluginMetadataLifecycleCaches } from "./plugin-metadata-lifecycle.js";
import { diffPluginRegistryRecords } from "./plugin-registry-comparison.js";
import { refreshPluginRegistry } from "./plugin-registry-refresh.js";
import {
  inspectPluginRegistry,
  loadPluginRegistrySnapshotWithMetadata,
} from "./plugin-registry.js";
import { resolveManifestSyntheticAuthProviderRefState } from "./synthetic-auth.runtime.js";
import { cleanupTrackedTempDirs, makeTrackedTempDir } from "./test-helpers/fs-fixtures.js";
import {
  createInstalledPluginIndex,
  createInstalledPluginIndexCandidate as createCandidate,
} from "./test-helpers/installed-plugin-index.js";
import { writeManagedNpmPlugin } from "./test-helpers/managed-npm-plugin.js";

const tempDirs: string[] = [];

function writeJson(filePath: string, data: unknown) {
  fs.writeFileSync(filePath, JSON.stringify(data), "utf8");
}

beforeEach(() => {
  clearPluginMetadataLifecycleCaches();
});

afterEach(async () => {
  clearPluginMetadataLifecycleCaches();
  await closeStateDatabaseForTest();
  cleanupTrackedTempDirs(tempDirs);
});

function makeTempDir(): string {
  return makeTrackedTempDir("openclaw-plugin-registry-inspection", tempDirs);
}

function writeManifest(rootDir: string, manifest: Record<string, unknown> = {}) {
  writeJson(path.join(rootDir, "openclaw.plugin.json"), {
    id: "demo",
    name: "Demo",
    configSchema: { type: "object" },
    ...manifest,
  });
}

function createPackagedCandidate(rootDir: string): PluginCandidate {
  const candidate = createCandidate(rootDir);
  writeJson(path.join(rootDir, "package.json"), { name: "demo", version: "1.0.0" });
  return { ...candidate, packageDir: rootDir, packageName: "demo", packageVersion: "1.0.0" };
}

function createEmptyIndex(stateDir: string): InstalledPluginIndex {
  return createInstalledPluginIndex({
    installRecords: {
      missing: {
        source: "npm",
        spec: "missing-plugin@1.0.0",
        installPath: path.join(stateDir, "plugins", "missing"),
      },
    },
    plugins: [],
  });
}

function candidateFixture() {
  const stateDir = makeTempDir();
  const pluginDir = makeTempDir();
  return {
    stateDir,
    pluginDir,
    candidates: [createCandidate(pluginDir)],
    env: hermeticEnv(),
    config: {},
  };
}

function refresh(params: Omit<Parameters<typeof refreshPluginRegistry>[0], "reason">) {
  return refreshPluginRegistry({ ...params, reason: "manual" });
}

function expectFreshness(
  inspection: Awaited<ReturnType<typeof inspectPluginRegistry>>,
  state: "fresh" | "missing" | "stale",
  refreshReasons: typeof inspection.refreshReasons,
) {
  expect(inspection).toMatchObject({ state, refreshReasons });
}

function expectDifference(
  differences: Awaited<ReturnType<typeof inspectPluginRegistry>>["differences"],
  persistedSource: string,
  derivedSource = persistedSource,
  changed = ["record"],
) {
  expect(differences).toEqual([{ pluginId: "demo", changed, persistedSource, derivedSource }]);
}

function pathInstall(sourcePath: string, installPath = sourcePath) {
  return { source: "path" as const, sourcePath, installPath, version: "1.0.0" };
}

async function readIndex(stateDir: string) {
  return expectDefined(await readPersistedInstalledPluginIndex({ stateDir }), "persisted registry");
}

async function installedFixture(sourceDir?: string) {
  const stateDir = makeTempDir();
  const pluginDir = path.join(stateDir, "extensions", "demo");
  fs.mkdirSync(pluginDir, { recursive: true });
  const candidate = createPackagedCandidate(pluginDir);
  const env = hermeticEnv({
    OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
    OPENCLAW_STATE_DIR: stateDir,
  });
  const config = { plugins: { entries: { demo: { enabled: true } } } };
  await refresh({
    stateDir,
    config,
    env,
    installRecords: {
      demo: pathInstall(sourceDir ?? pluginDir, pluginDir),
    },
  });
  return { stateDir, pluginDir, candidate, env, config };
}

function listedPluginsFixture(bundledDir?: string) {
  const stateDir = makeTempDir();
  const addPlugin = (pluginId: string, rootDir = makeTempDir()) => {
    fs.mkdirSync(rootDir, { recursive: true });
    createPackagedCandidate(rootDir);
    writeManifest(rootDir, { id: pluginId, syntheticAuthRefs: [`${pluginId}-auth`] });
    return { pluginId, rootDir, source: path.join(rootDir, "index.ts") };
  };
  const listInConfigFile = (
    paths: string[],
    entries: Record<string, { enabled: boolean }> = {},
  ) => {
    const config = { plugins: { entries, load: { paths } } };
    writeJson(path.join(stateDir, "openclaw.json"), config);
    return config;
  };
  const caller = {
    stateDir,
    workspaceDir: path.join(stateDir, "workspace"),
    env: hermeticEnv({
      OPENCLAW_STATE_DIR: stateDir,
      OPENCLAW_BUNDLED_PLUGINS_DIR: bundledDir,
      OPENCLAW_DISABLE_BUNDLED_PLUGINS: bundledDir ? undefined : "1",
    }),
  };
  return { addPlugin, caller, listInConfigFile };
}

describe("plugin registry inspection", () => {
  it.for(
    ["missing", "symlink-loop"].flatMap((failure) =>
      [false, true].map((removed) => ({ failure, removed })),
    ),
  )(
    "revalidates a $failure configured-path warning after cold inspection (removed: $removed)",
    async ({ failure, removed }, context) => {
      if (failure === "symlink-loop" && process.platform === "win32") {
        context.skip();
      }
      const stateDir = makeTempDir();
      const loadPath = path.join(stateDir, "unavailable-plugin");
      if (failure === "symlink-loop") {
        fs.symlinkSync(loadPath, loadPath);
      }
      const env = hermeticEnv({
        OPENCLAW_STATE_DIR: stateDir,
        OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
      });
      const configured = { plugins: { load: { paths: [loadPath] } } };
      const refreshed = await refresh({ stateDir, config: configured, env });
      const warning = {
        code:
          failure === "missing"
            ? "configured-plugin-path-unavailable"
            : "configured-plugin-path-inspection-failed",
        source: loadPath,
      };
      expect(refreshed.diagnostics).toContainEqual(expect.objectContaining(warning));
      expect(
        refreshed.diagnostics.find((diagnostic) => diagnostic.source === loadPath)?.pluginId,
      ).toBeUndefined();

      const config = removed ? {} : configured;
      const hasWarning = (diagnostics: typeof refreshed.diagnostics) =>
        diagnostics.some(
          (diagnostic) => diagnostic.code === warning.code && diagnostic.source === loadPath,
        );
      for (let inspectionNumber = 0; inspectionNumber < 2; inspectionNumber += 1) {
        await closeOpenClawStateDatabaseAsync();
        clearPluginMetadataLifecycleCaches();
        const inspection = await inspectPluginRegistry({ stateDir, config, env });
        expect(inspection.persisted?.diagnostics).toContainEqual(expect.objectContaining(warning));
        expect.soft(hasWarning(inspection.current.diagnostics)).toBe(!removed);
      }

      const repaired = await refresh({ stateDir, config, env });
      expect(hasWarning(repaired.diagnostics)).toBe(!removed);
    },
  );

  it("goes back to the installed plugin once the config file no longer lists a local copy", async () => {
    const { addPlugin, caller, listInConfigFile } = listedPluginsFixture();
    const installed = addPlugin("first", path.join(caller.stateDir, "extensions", "first"));
    const [first, second] = [addPlugin("first"), addPlugin("second")];
    await refresh({ ...caller, config: listInConfigFile([first.rootDir, second.rootDir]) });
    const saved = await inspectPluginRegistry({ ...caller, config: {} });
    expectFreshness(saved, "fresh", []);
    expect(saved.current.plugins).toMatchObject([first, second]);

    for (const listed of [[second], []]) {
      for (const config of [listInConfigFile(listed.map(({ rootDir }) => rootDir)), {}]) {
        const inspection = await inspectPluginRegistry({ ...caller, config });
        expectFreshness(inspection, "stale", ["source-changed"]);
        expect(inspection.current.plugins).toMatchObject([
          ...listed,
          { ...installed, origin: "global", enabled: true },
        ]);
      }
    }
  });

  it("keeps the synthetic auth of the other plugins after a load path is removed", async () => {
    const bundledDir = makeTempDir();
    const { addPlugin, caller, listInConfigFile } = listedPluginsFixture(bundledDir);
    addPlugin("bundled", path.join(bundledDir, "bundled"));
    addPlugin("installed", path.join(caller.stateDir, "extensions", "installed"));
    const [first, second] = [addPlugin("first"), addPlugin("second")];
    await refresh({ ...caller, config: listInConfigFile([first.rootDir, second.rootDir]) });

    for (const listed of [[second], []]) {
      const config = listInConfigFile(listed.map(({ rootDir }) => rootDir));
      const refs = [
        ...listed.map(({ pluginId }) => `${pluginId}-auth`),
        "bundled-auth",
        "installed-auth",
      ];
      for (const params of [caller, { ...caller, config }]) {
        const { snapshot: index, diagnostics } = loadPluginRegistrySnapshotWithMetadata(params);
        expect(index.plugins).toContainEqual(
          expect.objectContaining({ pluginId: "bundled", enabled: false }),
        );
        for (const provided of [{}, { index, registryDiagnostics: diagnostics }]) {
          expect(resolveManifestSyntheticAuthProviderRefState({ ...params, ...provided })).toEqual({
            refs,
            complete: true,
          });
        }
      }
    }
  });

  type ListedPluginConfig = { listed: boolean; entries: Record<string, { enabled: boolean }> };
  it.each<{ edit: string; saved: ListedPluginConfig; edited: ListedPluginConfig }>([
    {
      edit: "a plugin is switched off",
      saved: { listed: false, entries: {} },
      edited: { listed: false, entries: { installed: { enabled: false } } },
    },
    {
      edit: "a plugin is switched off next to a load path",
      saved: { listed: true, entries: {} },
      edited: { listed: true, entries: { installed: { enabled: false } } },
    },
    {
      edit: "a load path is removed with its plugin's settings",
      saved: { listed: true, entries: { first: { enabled: true } } },
      edited: { listed: false, entries: {} },
    },
  ])("waits for a saved index to offer synthetic auth after $edit", async ({ saved, edited }) => {
    const { addPlugin, caller, listInConfigFile } = listedPluginsFixture();
    addPlugin("installed", path.join(caller.stateDir, "extensions", "installed"));
    const { rootDir } = addPlugin("first");
    const write = ({ listed, entries }: ListedPluginConfig) =>
      listInConfigFile(listed ? [rootDir] : [], entries);
    await refresh({ ...caller, config: write(saved) });

    const params = { ...caller, config: write(edited) };
    const { snapshot: index, diagnostics } = loadPluginRegistrySnapshotWithMetadata(params);
    for (const provided of [{}, { index, registryDiagnostics: diagnostics }]) {
      expect(resolveManifestSyntheticAuthProviderRefState({ ...params, ...provided })).toEqual({
        refs: [],
        complete: false,
      });
    }
  });

  it("drops only the removed ones of several load paths in the same folder", async () => {
    const { caller, listInConfigFile } = listedPluginsFixture();
    const folder = makeTempDir();
    fs.mkdirSync(path.join(folder, ".claude-plugin"));
    writeJson(path.join(folder, ".claude-plugin", "plugin.json"), { name: "bundle" });
    const files = ["first.ts", "second.ts"].map((name) => path.join(folder, name));
    files.forEach((file) => fs.writeFileSync(file, "export default {};"));
    const on = { enabled: true };
    const entries = { bundle: on, first: on, second: on };
    await refresh({ ...caller, config: listInConfigFile([folder, ...files], entries) });
    const env = { ...caller.env, OPENCLAW_STATE_DIR: undefined };
    const readEnabledIds = () =>
      loadPluginRegistrySnapshotWithMetadata({ ...caller, env })
        .snapshot.plugins.filter((plugin) => plugin.enabled)
        .map((plugin) => plugin.pluginId);
    expect(readEnabledIds()).toEqual(["bundle", "first", "second"]);

    listInConfigFile(files, entries);
    expect(readEnabledIds()).toEqual(["first", "second"]);
    listInConfigFile(files.slice(1), entries);
    expect(readEnabledIds()).toEqual(["second"]);
  });

  it.each([
    ["is missing", undefined],
    ["cannot be parsed", "{"],
    ["is not an object", "[]"],
    ["has a plugins section that is not an object", '{ "plugins": true }'],
    ["has a load section that is not an object", '{ "plugins": { "load": ["/plugin"] } }'],
    ["has load paths that are not a list", '{ "plugins": { "load": { "paths": "/plugin" } } }'],
    ["has a load path that is not text", '{ "plugins": { "load": { "paths": [false] } } }'],
    ["uses an unset variable", '{ "plugins": { "load": { "paths": ["${LOCAL}"] } } }'],
  ])("keeps a listed plugin while the config file %s", async (_state, content) => {
    const { addPlugin, caller, listInConfigFile } = listedPluginsFixture();
    const plugin = addPlugin("first");
    await refresh({ ...caller, config: listInConfigFile([plugin.rootDir]) });
    const configPath = path.join(caller.stateDir, "openclaw.json");
    fs.rmSync(configPath);
    if (content) {
      fs.writeFileSync(configPath, content);
    }
    const { snapshot, source } = loadPluginRegistrySnapshotWithMetadata({ ...caller, config: {} });
    expect(source).toBe("persisted");
    expect(snapshot.plugins).toMatchObject([{ ...plugin, enabled: true }]);
  });

  it.each<Record<string, { enabled: boolean }>>([{}, { first: { enabled: true } }])(
    "keeps the saved on/off states for callers without a config (also switched on by id: %j)",
    async (byId) => {
      const { addPlugin, caller, listInConfigFile } = listedPluginsFixture();
      const workspacePlugins = path.join(caller.workspaceDir, ".openclaw", "extensions");
      const tool = addPlugin("tool", path.join(workspacePlugins, "tool"));
      const [first, second] = [addPlugin("first"), addPlugin("second")];
      const { plugins } = listInConfigFile([first.rootDir, second.rootDir], byId);
      const entries = { ...byId, second: { enabled: false }, tool: { enabled: true } };
      await refresh({ ...caller, config: { plugins: { ...plugins, entries } } });
      const { snapshot: saved, source } = loadPluginRegistrySnapshotWithMetadata(caller);
      expect(source).toBe("persisted");
      expect(saved.plugins).toMatchObject([
        { ...first, enabled: true },
        { ...second, enabled: false },
        { ...tool, enabled: true },
      ]);

      const unknown = addPlugin("unknown", path.join(caller.stateDir, "extensions", "unknown"));
      const workspaceCopy = addPlugin("first", path.join(workspacePlugins, "first"));
      listInConfigFile([second.rootDir], byId);
      const { snapshot: current } = loadPluginRegistrySnapshotWithMetadata(caller);
      expect(current.plugins).toMatchObject([
        { ...second, enabled: false },
        { ...workspaceCopy, origin: "workspace", enabled: "first" in byId },
        { ...tool, enabled: true },
        { ...unknown, origin: "global", enabled: false },
      ]);
      expect(current.policyHash).toBe(saved.policyHash);
    },
  );

  it("applies the caller's own settings after a load path is removed", async () => {
    const { addPlugin, caller, listInConfigFile } = listedPluginsFixture();
    const installed = addPlugin("installed", path.join(caller.stateDir, "extensions", "installed"));
    const [first, second] = [addPlugin("first"), addPlugin("second")];
    const entries = { installed: { enabled: false }, second: { enabled: false } };
    await refresh({
      ...caller,
      config: listInConfigFile([first.rootDir, second.rootDir], entries),
    });

    listInConfigFile([first.rootDir], entries);
    const afterDisabledOne = loadPluginRegistrySnapshotWithMetadata(caller);
    expect(afterDisabledOne.source).toBe("persisted");
    expect(afterDisabledOne.discovery).toBeUndefined();
    const readPlugins = (config: NonNullable<Parameters<typeof refresh>[0]["config"]>) =>
      loadPluginRegistrySnapshotWithMetadata({ ...caller, config }).snapshot.plugins;
    expect(readPlugins({})).toMatchObject([
      { ...first, enabled: true },
      { ...installed, enabled: true },
    ]);
    expect(readPlugins(listInConfigFile([], entries))).toMatchObject([
      { ...installed, enabled: false },
    ]);
  });

  it("derives without persisted install records when persisted reads are disabled", async () => {
    const { pluginDir: _pluginDir, ...params } = candidateFixture();
    const { stateDir } = params;
    await writePersistedInstalledPluginIndex(createEmptyIndex(stateDir), { stateDir });

    const result = loadPluginRegistrySnapshotWithMetadata({
      ...params,
      preferPersisted: false,
    });

    expect(result.source).toBe("derived");
    expect(result.snapshot.plugins.map((plugin) => plugin.pluginId)).toEqual(["demo"]);
    expect(result.snapshot.installRecords).not.toHaveProperty("missing");
  });

  it("reports missing, fresh, policy, and manifest freshness from the snapshot selector", async () => {
    const { pluginDir, ...params } = candidateFixture();
    expectFreshness(await inspectPluginRegistry(params), "missing", ["missing"]);
    await refresh(params);
    expectFreshness(await inspectPluginRegistry(params), "fresh", []);

    const policy = await inspectPluginRegistry({
      ...params,
      config: { plugins: { entries: { demo: { enabled: false } } } },
    });
    expectFreshness(policy, "stale", ["policy-changed"]);

    writeManifest(pluginDir, { providers: ["demo-next"] });
    clearPluginMetadataLifecycleCaches();
    expectFreshness(await inspectPluginRegistry(params), "stale", ["stale-manifest"]);
  });

  it("reports a changed packaged runtime entry", async () => {
    const { pluginDir, ...params } = candidateFixture();
    const sourceCandidate = expectDefined(params.candidates[0], "source candidate");
    await refresh(params);
    const builtSource = path.join(pluginDir, "index.js");
    fs.writeFileSync(builtSource, "export default { register() {} };\n", "utf8");
    fs.rmSync(sourceCandidate.source);
    const builtCandidate = { ...sourceCandidate, source: builtSource };

    const builtParams = { ...params, candidates: [builtCandidate] };
    const inspection = await inspectPluginRegistry(builtParams);

    expectFreshness(inspection, "stale", ["source-changed"]);
    expectDifference(inspection.differences, sourceCandidate.source, builtSource);
    expect(inspection.current.plugins[0]?.source).toBe(builtSource);
  });

  it("inspects package changes with fresh file facts", async () => {
    const sourceDir = makeTempDir();
    createPackagedCandidate(sourceDir);
    const { stateDir, pluginDir, candidate, env, config } = await installedFixture(sourceDir);
    writeJson(path.join(pluginDir, "package.json"), { name: "demo", version: "2.0.0" });
    writeJson(path.join(sourceDir, "package.json"), { name: "demo", version: "2.0.0" });

    const inspection = await inspectPluginRegistry({ stateDir, config, env });

    expectFreshness(inspection, "stale", ["stale-package"]);
    expectDifference(inspection.differences, candidate.source);
  });

  it("names the changed facets when persisted and derived sources are identical", async () => {
    const { stateDir, candidate } = await installedFixture();
    const persisted = await readIndex(stateDir);
    const persistedInstall = expectDefined(persisted.installRecords.demo, "persisted install");
    const derived: InstalledPluginIndex = {
      ...persisted,
      installRecords: { demo: { ...persistedInstall, version: "1.1.0" } },
      diagnostics: [
        ...persisted.diagnostics,
        { level: "warn", code: "plugin-verification", pluginId: "demo", message: "moved" },
      ],
    };

    expectDifference(
      diffPluginRegistryRecords(persisted, derived, true, new Map()),
      candidate.source,
      candidate.source,
      ["install", "diagnostics"],
    );
    expect(diffPluginRegistryRecords(persisted, persisted, true, new Map())).toEqual([]);
  });

  it("uses the configured system-agent workspace for the freshness verdict", async () => {
    const stateDir = makeTempDir();
    const workspaceDir = makeTempDir();
    const pluginDir = path.join(workspaceDir, ".openclaw", "extensions", "demo");
    fs.mkdirSync(pluginDir, { recursive: true });
    createCandidate(pluginDir);
    const env = hermeticEnv({ OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" });
    const config = {
      agents: {
        ownership: "explicit" as const,
        defaults: { systemAgent: { agentId: "main" } },
        entries: { main: { workspace: workspaceDir } },
      },
    };
    await refreshPersistedInstalledPluginIndex({ reason: "manual", stateDir, config, env });

    const params = { stateDir, config, env };
    const inspection = await inspectPluginRegistry(params);

    expectFreshness(inspection, "stale", ["source-changed"]);
    expect(inspection.current.workspaceDir).toBe(workspaceDir);
    expect(inspection.current.plugins.map((plugin) => plugin.pluginId)).toEqual(["demo"]);

    await refresh(params);
    expectFreshness(await inspectPluginRegistry(params), "fresh", []);
  });

  it("fails closed when refreshing a copied state root", async () => {
    const sourceStateDir = makeTempDir();
    const copiedStateDir = path.join(makeTempDir(), "copied-state");
    const externalDir = makeTempDir();
    createPackagedCandidate(externalDir);
    const packageName = "openclaw-copied-managed";
    const sourceManagedPath = writeManagedNpmPlugin({
      stateDir: sourceStateDir,
      packageName,
      pluginId: "copied-managed",
      version: "1.0.0",
    });
    const config = { plugins: { load: { paths: [externalDir] } } };

    await refresh({
      stateDir: sourceStateDir,
      config,
      env: hermeticEnv({ OPENCLAW_STATE_DIR: sourceStateDir }),
      installRecords: {
        "copied-managed": {
          source: "npm",
          spec: `${packageName}@1.0.0`,
          installPath: sourceManagedPath,
          resolvedName: packageName,
          resolvedVersion: "1.0.0",
        },
        demo: pathInstall(externalDir),
      },
    });
    await closeOpenClawStateDatabaseAsync();
    clearPluginMetadataLifecycleCaches();
    fs.cpSync(sourceStateDir, copiedStateDir, { recursive: true });

    expect(fs.existsSync(sourceManagedPath)).toBe(true);
    await expect(
      refresh({
        stateDir: copiedStateDir,
        config,
        env: hermeticEnv({ OPENCLAW_STATE_DIR: copiedStateDir }),
      }),
    ).rejects.toThrow("cannot verify npm install ownership outside the selected state directory");
    const persisted = await readIndex(copiedStateDir);
    expect(persisted.installRecords["copied-managed"]?.installPath).toBe(sourceManagedPath);
    expect(persisted.installRecords.demo).toMatchObject({
      source: "path",
      sourcePath: externalDir,
      installPath: externalDir,
    });
  });
});
