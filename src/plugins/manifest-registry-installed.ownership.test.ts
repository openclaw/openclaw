// Covers persisted installed package ownership and phase-local path validation.
import fs from "node:fs";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it } from "vitest";
import {
  recordInstalledPluginIndexInstallOwner as withOwner,
  resolveInstalledPluginIndexInstallOwner as installOwner,
} from "./installed-plugin-index-install-owner.js";
import {
  projectInstalledPluginIndexForStore,
  refreshPersistedInstalledPluginIndex,
  writePersistedInstalledPluginIndex,
} from "./installed-plugin-index-store-write.js";
import { readPersistedInstalledPluginIndex as readIndex } from "./installed-plugin-index-store.js";
import {
  loadInstalledPluginIndex,
  resolveInstalledPluginIndexPolicyHash,
} from "./installed-plugin-index.js";
import {
  hasMissingInstalledPluginOwnerMetadata,
  createInstalledPluginOwnershipResolver as ownershipOf,
} from "./installed-plugin-package-ownership.js";
import { resolvePluginManifestInstallOwner as manifestOwner } from "./manifest-install-owner.js";
import { loadPluginManifestRegistryForInstalledIndex as loadRegistry } from "./manifest-registry-installed.js";
import { createIndex } from "./manifest-registry-installed.test-helpers.js";
import { matchesPluginEntryExportId } from "./module-export.js";
import { clearPluginMetadataLifecycleCaches } from "./plugin-metadata-lifecycle.js";
import {
  loadPluginMetadataSnapshot,
  projectPluginMetadataSnapshot,
} from "./plugin-metadata-snapshot.js";
import { writeArtifacts } from "./public-surface.test-support.js";
import { cleanupTrackedTempDirs, makeTrackedTempDir } from "./test-helpers/fs-fixtures.js";
import { readPersistedInstalledPluginIndexRowSync } from "./test-helpers/installed-plugin-index.js";

const tempDirs: string[] = [];

afterEach(() => {
  clearPluginMetadataLifecycleCaches();
  cleanupTrackedTempDirs(tempDirs);
});

function makeTempDir() {
  return makeTrackedTempDir("openclaw-installed-manifest-registry", tempDirs);
}

function writeJson(root: string, filename: string, value: unknown) {
  fs.writeFileSync(path.join(root, filename), JSON.stringify(value), "utf8");
}

function pathInstall(installPath: string) {
  return { source: "path" as const, sourcePath: installPath, installPath };
}

describe("loadPluginManifestRegistryForInstalledIndex", () => {
  it("preserves package entry identities through a persisted cold reload", async () => {
    const stateDir = makeTempDir();
    const packageDir = path.join(stateDir, "extensions", "pack");
    fs.mkdirSync(path.join(packageDir, "dist"), { recursive: true });
    writeJson(packageDir, "package.json", {
      name: "pack",
      version: "1.0.0",
      openclaw: {
        extensions: ["./src/one.ts", "./src/two.ts"],
        runtimeExtensions: ["./dist/one-bundle.cjs", "./dist/two-bundle.cjs"],
      },
    });
    writeJson(packageDir, "openclaw.plugin.json", { id: "pack", configSchema: { type: "object" } });
    for (const entry of ["one", "two"]) {
      fs.writeFileSync(
        path.join(packageDir, "dist", `${entry}-bundle.cjs`),
        `module.exports = { id: "pack/${entry}", register() {} };\n`,
        "utf8",
      );
    }
    const config = {
      plugins: { entries: { "pack/one": { enabled: true }, "pack/two": { enabled: false } } },
    };
    const env = {
      OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
      OPENCLAW_STATE_DIR: stateDir,
      OPENCLAW_VERSION: "2026.4.25",
      VITEST: "true",
    };
    const discovered = loadInstalledPluginIndex({
      config: { plugins: { ...config.plugins, load: { paths: [packageDir] } } },
      env,
      installRecords: {},
      stateDir,
    });
    expect(ownershipOf(discovered).resolveReload("pack/two")).toEqual({
      ok: true,
      value: { kind: "discovered", pluginIds: ["pack/one", "pack/two"] },
    });

    const installRecords = { pack: pathInstall(packageDir) };
    const index = loadInstalledPluginIndex({ config, env, installRecords, stateDir });

    expect(index.plugins.map((p) => [p.pluginId, installOwner(p), p.enabled])).toEqual([
      ["pack/one", "pack", true],
      ["pack/two", "pack", false],
    ]);
    await writePersistedInstalledPluginIndex(index, { stateDir });
    const row = expectDefined(
      readPersistedInstalledPluginIndexRowSync({ stateDir }),
      "saved index",
    );
    expect(row.value_json).not.toContain('"legacyRuntimeId"');
    clearPluginMetadataLifecycleCaches();
    const persisted = expectDefined(await readIndex({ stateDir }), "persisted package index");
    const pluginIds = ["pack/one", "pack/two"];
    const expectedOwnership = { ok: true, value: { installOwner: "pack", pluginIds } };
    const persistedOwnership = ownershipOf(persisted);
    const firstOwnership = persistedOwnership.resolvePackage("pack/one");
    expect(firstOwnership).toMatchObject(expectedOwnership);
    if (!firstOwnership.ok) {
      throw new Error(firstOwnership.error);
    }
    firstOwnership.value.pluginIds.reverse();
    expect(persistedOwnership.resolvePackage("pack/two")).toMatchObject(expectedOwnership);

    const registryParams = { index: persisted, config, env };
    const allEntries = loadRegistry({ ...registryParams, includeDisabled: true });
    expect(
      allEntries.plugins.map((p) => [p.id, path.basename(p.source), manifestOwner(p)]),
    ).toEqual([
      ["pack/one", "one-bundle.cjs", "pack"],
      ["pack/two", "two-bundle.cjs", "pack"],
    ]);

    const enabledEntries = loadRegistry(registryParams);
    expect(enabledEntries.plugins.map(({ id }) => id)).toEqual(["pack/one"]);

    expect(matchesPluginEntryExportId(enabledEntries.plugins[0]!, "pack/one-bundle")).toBe(true);

    const ownerless = {
      ...persisted,
      plugins: persisted.plugins.map((plugin) => {
        const ownerlessPlugin = { ...plugin };
        Reflect.deleteProperty(ownerlessPlugin, "installOwner");
        Reflect.deleteProperty(ownerlessPlugin, "installOwnerAmbiguous");
        return ownerlessPlugin;
      }),
    };
    expect(ownershipOf(ownerless).resolvePackage("pack/one").ok).toBe(false);

    const orphanedOwner = {
      ...persisted,
      installRecords: {
        ...persisted.installRecords,
        orphaned: pathInstall(path.join(stateDir, "removed-orphan")),
      },
    };
    const orphanOwnership = ownershipOf(orphanedOwner);
    expect(orphanOwnership.resolvePackage("orphaned").ok).toBe(false);
    expect(orphanOwnership.resolveLifecycle("orphaned")).toMatchObject({
      ok: true,
      value: { kind: "orphan", installOwner: "orphaned", pluginIds: [] },
    });
    expect(hasMissingInstalledPluginOwnerMetadata(orphanedOwner, env)).toBe(false);

    const withAlias = (second = installRecords.pack) => ({
      ...ownerless,
      installRecords: { "pack/one": installRecords.pack, "pack/two": second },
    });
    const legacyAmbiguous = withAlias();
    const legacyOwnership = ownershipOf(legacyAmbiguous);
    expect(legacyOwnership.resolvePackage("pack/one").ok).toBe(false);
    expect(legacyOwnership.resolveLifecycle("pack/one").ok).toBe(false);
    expect(hasMissingInstalledPluginOwnerMetadata(legacyAmbiguous, env)).toBe(true);

    const packageAlias = path.join(stateDir, "pack-alias");
    fs.symlinkSync(packageDir, packageAlias, process.platform === "win32" ? "junction" : "dir");
    const aliasedAmbiguous = withAlias(pathInstall(packageAlias));
    const aliasedOwnership = ownershipOf(aliasedAmbiguous);
    expect(aliasedOwnership.resolvePackage("pack/one").ok).toBe(false);
    expect(aliasedOwnership.resolveLifecycle("pack/one").ok).toBe(false);
    expect(hasMissingInstalledPluginOwnerMetadata(aliasedAmbiguous, env)).toBe(true);

    const unrelatedOwner = "unrelated";
    const unrelatedPlugin = withOwner(
      {
        ...aliasedAmbiguous.plugins[0]!,
        pluginId: unrelatedOwner,
        rootDir: path.join(stateDir, unrelatedOwner),
      },
      unrelatedOwner,
    );
    const relationScoped = {
      ...aliasedAmbiguous,
      plugins: [...aliasedAmbiguous.plugins, unrelatedPlugin],
      installRecords: {
        ...aliasedAmbiguous.installRecords,
        [unrelatedOwner]: pathInstall(path.join(stateDir, unrelatedOwner)),
      },
    };
    expect(ownershipOf(relationScoped).resolvePackage(unrelatedOwner)).toMatchObject({
      ok: true,
      value: { installOwner: unrelatedOwner, pluginIds: [unrelatedOwner] },
    });

    const ambiguous = {
      ...legacyAmbiguous,
      plugins: ownerless.plugins.map((plugin) => withOwner(plugin, undefined, true)),
    };
    expect(ownershipOf(ambiguous).resolvePackage("pack/one").ok).toBe(false);
    expect(hasMissingInstalledPluginOwnerMetadata(ambiguous, env)).toBe(true);
  });

  it("projects old row and config keys before cold filtering and retains them on refresh", async () => {
    const stateDir = makeTempDir();
    const root = path.join(stateDir, "pack");
    writeArtifacts(root, {
      "package.json": {
        name: "pack",
        openclaw: {
          extensions: ["./one.ts", "./two.ts"],
          runtimeExtensions: ["./one-bundle.mjs", "./two-bundle.mjs"],
        },
      },
      "openclaw.plugin.json": { id: "pack", configSchema: { type: "object" } },
      "one-bundle.mjs": "",
      "two-bundle.mjs": "",
    });
    const env = { OPENCLAW_STATE_DIR: stateDir, OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" };
    const config = {
      plugins: {
        load: { paths: [root] },
        allow: ["pack/one-bundle"],
        entries: {
          "pack/one-bundle": { enabled: true, config: { note: "keep" } },
          "pack/two-bundle": { enabled: false },
        },
      },
    };
    const fresh = loadInstalledPluginIndex({ config, env, stateDir, installRecords: {} });
    expect(fresh.plugins.map((p) => [p.pluginId, p.enabled])).toEqual([
      ["pack/one", true],
      ["pack/two", false],
    ]);
    const raw = expectDefined(projectInstalledPluginIndexForStore(fresh), "serialized index");
    for (const plugin of raw.plugins) {
      plugin.pluginId += "-bundle";
      plugin.enabled = false;
    }
    await writePersistedInstalledPluginIndex(raw, { stateDir });
    const saved = () =>
      expectDefined(readPersistedInstalledPluginIndexRowSync({ stateDir }), "SQLite row")
        .value_json;
    const before = saved();
    clearPluginMetadataLifecycleCaches();
    const index = expectDefined(await readIndex({ stateDir }), "released index");
    const registry = loadRegistry({ index, config, env });
    expect(registry.plugins.map((p) => p.id)).toEqual(["pack/one"]);
    expect(matchesPluginEntryExportId(registry.plugins[0]!, "pack/one-bundle")).toBe(true);
    const diagnostic = {
      level: "warn" as const,
      pluginId: "pack/one-bundle",
      message: "recorded under the released ID",
    };
    const scoped = {
      index: { ...index, diagnostics: [diagnostic] },
      config,
      env,
      pluginIds: ["pack/one-bundle"],
    };
    for (const manifestRegistry of [undefined, registry]) {
      const release = loadRegistry({ ...scoped, manifestRegistry });
      expect(release.plugins.map((plugin) => plugin.id)).toEqual(["pack/one"]);
      const source = loadRegistry({ ...scoped, manifestRegistry, pluginIds: ["pack/one"] });
      expect(source.diagnostics).toContainEqual(diagnostic);
      expect(release.diagnostics).toEqual(source.diagnostics);
    }
    const snapshot = loadPluginMetadataSnapshot({
      index,
      config,
      env,
      stateDir,
      allowCurrent: false,
    });
    const sourceView = projectPluginMetadataSnapshot(snapshot, ["pack/one"]);
    expect(sourceView.plugins.map((plugin) => plugin.id)).toEqual(["pack/one"]);
    expect(projectPluginMetadataSnapshot(snapshot, scoped.pluginIds)).toBe(sourceView);
    expect(saved()).toBe(before);
    const unknown = { ...index, plugins: [{ ...index.plugins[0]!, pluginId: "pack/unlinked" }] };
    const refused = loadRegistry({ index: unknown, config, env, includeDisabled: true });
    expect(refused.plugins).toHaveLength(0);
    expect(refused.diagnostics).toContainEqual(
      expect.objectContaining({
        pluginId: "pack/unlinked",
        message: expect.stringContaining("Unresolved"),
      }),
    );
    const sourceConfig = {
      plugins: {
        ...config.plugins,
        allow: ["pack/one"],
        entries: {
          "pack/one": config.plugins.entries["pack/one-bundle"],
          "pack/two": config.plugins.entries["pack/two-bundle"],
        },
      },
    };
    for (const [policy, savedEnabled] of [
      [sourceConfig, false],
      [config, true],
    ] as const) {
      await writePersistedInstalledPluginIndex(
        { ...raw, policyHash: resolveInstalledPluginIndexPolicyHash(policy, env) },
        { stateDir },
      );
      const runtime = await refreshPersistedInstalledPluginIndex({
        config: policy,
        env,
        stateDir,
        installRecords: {},
        reason: "source-changed",
      });
      expect(runtime.plugins.map((p) => [p.pluginId, p.enabled])).toEqual([
        ["pack/one", true],
        ["pack/two", false],
      ]);
      expect(
        expectDefined(await readIndex({ stateDir }), "republished baseline").plugins.map((p) => [
          p.pluginId,
          p.enabled,
        ]),
      ).toEqual([
        ["pack/one-bundle", savedEnabled],
        ["pack/two-bundle", false],
      ]);
    }
    expect(saved()).not.toMatch(/packEntry(?:Runtime|Stored)Id/);
  });

  it("rejects a shared runtime basename even when a scoped index omits the sibling", () => {
    const stateDir = makeTempDir();
    const root = path.join(stateDir, "pack");
    writeArtifacts(root, {
      "package.json": {
        name: "pack",
        openclaw: {
          extensions: ["./one.ts", "./two.ts"],
          runtimeExtensions: ["./left/index.mjs", "./right/index.mjs"],
        },
      },
      "openclaw.plugin.json": {
        id: "pack",
        legacyPluginIds: ["pack/index"],
        configSchema: { type: "object" },
      },
      "left/index.mjs": "",
      "right/index.mjs": "",
    });
    const config = { plugins: { load: { paths: [root] } } };
    const env = { OPENCLAW_STATE_DIR: stateDir, OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" };
    const index = loadInstalledPluginIndex({ config, env, stateDir, installRecords: {} });
    const scoped = { ...index, plugins: index.plugins.filter((p) => p.pluginId === "pack/one") };
    const registry = loadRegistry({ index: scoped, config, env, includeDisabled: true });
    const entry = expectDefined(registry.plugins[0], "scoped entry");
    expect(matchesPluginEntryExportId(entry, "pack/index")).toBe(false);
  });

  it("rechecks replaced package paths in the next ownership phase", () => {
    const rootDir = makeTempDir();
    const alias = path.join(makeTempDir(), "package");
    const linkType = process.platform === "win32" ? "junction" : "dir";
    fs.symlinkSync(makeTempDir(), alias, linkType);
    const index = createIndex(rootDir);
    withOwner(index.plugins[0]!, "installed");
    index.installRecords = {
      installed: { source: "path", installPath: rootDir },
      orphan: { source: "path", installPath: alias },
    };
    const initial = ownershipOf(index);
    expect(initial.resolvePackage("installed").ok).toBe(true);
    expect(initial.resolveLifecycle("orphan")).toMatchObject({
      ok: true,
      value: { kind: "orphan", installOwner: "orphan" },
    });

    fs.unlinkSync(alias);
    fs.symlinkSync(rootDir, alias, linkType);
    const replaced = ownershipOf(index);
    expect(replaced.resolvePackage("installed")).toMatchObject({
      ok: false,
      error: expect.stringContaining("shares package path ownership"),
    });
    expect(replaced.resolveLifecycle("orphan").ok).toBe(false);
  });
});
