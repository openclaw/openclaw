import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { note } from "../../packages/terminal-core/src/note.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import * as pluginInstall from "../plugins/install.js";
import { writePersistedInstalledPluginIndex } from "../plugins/installed-plugin-index-store-write.js";
import { resolveInstalledPluginIndexStorePath } from "../plugins/installed-plugin-index-store.js";
import { markRetainedManagedNpmInstall } from "../plugins/managed-npm-retention.js";
import { isTrustedOfficialPluginInstallRecord } from "../plugins/official-external-install-records.js";
import { cleanupTrackedTempDirs, makeTrackedTempDir } from "../plugins/test-helpers/fs-fixtures.js";
import * as stateDbReadOnly from "../state/openclaw-state-db-readonly.js";
import { runOpenClawStateWriteTransaction } from "../state/openclaw-state-db.js";
import { withMockedPlatform } from "../test-utils/vitest-spies.js";
import {
  checkPluginRegistryRepairPending,
  detectPluginRegistryHealthIssues,
  maybeRepairPluginRegistryState,
  maybeRepairStaleManagedNpmBundledPlugins,
  pluginRegistryIssueToHealthFinding,
  pluginRegistryIssueToRepairEffect,
} from "./doctor-plugin-registry.js";
import {
  readRequiredPersistedInstalledPluginIndex,
  hermeticEnv,
  createCandidate,
  createBundledCandidate,
  createManagedNpmPlugin,
  createCurrentIndex,
  createCurrentIndexWithNpmRecord,
  createCurrentIndexWithPathRecord,
  expectedPluginIndexRecord,
} from "./doctor-plugin-registry.test-support.js";
import { createDoctorPrompter } from "./doctor-prompter.js";
import {
  detectConfiguredPluginInstallHealthIssues,
  repairMissingPluginInstallsForIds,
} from "./doctor/shared/missing-configured-plugin-install.js";

vi.mock("../../packages/terminal-core/src/note.js", () => ({
  note: vi.fn(),
}));

const tempDirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(note).mockReset();
  cleanupTrackedTempDirs(tempDirs);
});

function makeTempDir() {
  return makeTrackedTempDir("openclaw-doctor-plugin-registry", tempDirs);
}

function managedFixture(options: Parameters<typeof createManagedNpmPlugin>[0]) {
  const managed = createManagedNpmPlugin(options);
  const { stateDir, id: pluginId, packageName, version } = options;
  return {
    ...managed,
    persistIndex: async () => {
      const index = createCurrentIndexWithNpmRecord({
        pluginId,
        packageName,
        packageDir: managed.packageDir,
        version,
      });
      await writePersistedInstalledPluginIndex(index, { stateDir });
      return index;
    },
  };
}

function bundledParams(stateDir: string, rootDir: string, id: string, version: string) {
  return {
    stateDir,
    candidates: [createBundledCandidate({ rootDir, id, packageName: `@openclaw/${id}`, version })],
    env: hermeticEnv(),
    config: { plugins: { allow: [id], entries: { [id]: { enabled: true, config: {} } } } },
  };
}

function createBundledNpmFixture(
  options: {
    version?: string;
    packageLock?: boolean;
    json5Manifest?: boolean;
    stateDir?: string;
  } = {},
) {
  const stateDir = options.stateDir ?? makeTempDir();
  const bundledDir = path.join(stateDir, "bundled", "bundled-demo");
  fs.mkdirSync(bundledDir, { recursive: true });
  const managed = managedFixture({
    stateDir,
    id: "bundled-demo",
    packageName: "@openclaw/bundled-demo",
    version: options.version ?? "2026.5.2",
    packageLock: options.packageLock,
  });
  if (options.json5Manifest) {
    fs.writeFileSync(
      path.join(managed.packageDir, "openclaw.plugin.json"),
      "// JSON5 manifest\n{\n  id: 'bundled-demo',\n  name: 'bundled-demo',\n  configSchema: { type: 'object' },\n}\n",
    );
  }
  return {
    stateDir,
    bundledDir,
    managed,
    params: bundledParams(stateDir, bundledDir, "bundled-demo", "2026.5.3"),
  };
}

function linkDirectory(target: string, link: string) {
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
}

function hardLinkSymlink(linkPath: string, secondName: string) {
  if (process.platform === "darwin") {
    // link(2) follows symlinks on macOS; ln -P links the symlink itself.
    execFileSync("ln", ["-P", linkPath, secondName]);
  } else {
    fs.linkSync(linkPath, secondName);
  }
  expect(fs.lstatSync(secondName).isSymbolicLink()).toBe(true);
  expect(fs.lstatSync(secondName).ino).toBe(fs.lstatSync(linkPath).ino);
}

function createLinkedShadowFixture() {
  const fixture = createBundledNpmFixture();
  const targetDir = path.join(fixture.stateDir, "dev", "bundled-demo");
  fs.mkdirSync(targetDir, { recursive: true });
  fs.copyFileSync(
    path.join(fixture.managed.packageDir, "package.json"),
    path.join(targetDir, "package.json"),
  );
  fs.writeFileSync(
    path.join(targetDir, "openclaw.plugin.json"),
    "// JSON5 manifest\n{\n  id: 'bundled-demo',\n  configSchema: { type: 'object' },\n}\n",
  );
  fs.rmSync(fixture.managed.npmRoot, { recursive: true });
  const npmRoot = path.join(fixture.stateDir, "npm");
  const linkPath = path.join(npmRoot, "node_modules", "@openclaw", "bundled-demo");
  fs.writeFileSync(
    path.join(npmRoot, "package.json"),
    JSON.stringify({ dependencies: { "@openclaw/bundled-demo": "2026.5.2" } }),
  );
  linkDirectory(targetDir, linkPath);
  return { ...fixture, targetDir, linkPath };
}

async function createStaleLocalFixture() {
  const stateDir = makeTempDir();
  const bundledDir = path.join(stateDir, "current", "dist", "extensions", "discord");
  const staleDir = path.join(stateDir, "old-checkout", "dist", "extensions", "discord");
  fs.mkdirSync(bundledDir, { recursive: true });
  fs.mkdirSync(staleDir, { recursive: true });
  fs.writeFileSync(
    path.join(stateDir, "old-checkout", "package.json"),
    JSON.stringify({ name: "openclaw" }),
  );
  createCandidate(staleDir, "discord");
  await writePersistedInstalledPluginIndex(
    createCurrentIndexWithPathRecord({
      pluginId: "discord",
      installPath: staleDir,
      version: "2026.5.4-beta.3",
    }),
    { stateDir },
  );
  return {
    stateDir,
    bundledDir,
    staleDir,
    params: bundledParams(stateDir, bundledDir, "discord", "2026.5.20-beta.1"),
  };
}

async function createManagedNpmPeerLinkFixture() {
  const stateDir = makeTempDir();
  const managed = managedFixture({
    stateDir,
    id: "codex",
    packageName: "codex-plugin",
    version: "2026.5.3",
    peerDependencies: {
      openclaw: ">=2026.5.3",
    },
  });
  await managed.persistIndex();
  return { stateDir, managed };
}

describe("maybeRepairPluginRegistryState", () => {
  it.each([false, true])(
    "builds missing registry state only with repair enabled (%s)",
    async (shouldRepair) => {
      const stateDir = makeTempDir();
      const pluginDir = path.join(stateDir, "plugins", "demo");
      fs.mkdirSync(pluginDir, { recursive: true });

      const result = await maybeRepairPluginRegistryState({
        stateDir,
        candidates: [createCandidate(pluginDir)],
        env: hermeticEnv(),
        config: {},
        prompter: { shouldRepair },
      });

      expect(result).toEqual({
        config: {},
        ...(shouldRepair ? { pluginInventoryChanged: true } : {}),
      });
      if (!shouldRepair) {
        expect(fs.existsSync(resolveInstalledPluginIndexStorePath({ stateDir }))).toBe(false);
        return;
      }
      const persisted = await readRequiredPersistedInstalledPluginIndex(stateDir);
      expect(persisted).toMatchObject({ refreshReason: "migration", migrationVersion: 1 });
      expect(persisted.plugins).toStrictEqual([
        expectedPluginIndexRecord({ pluginId: "demo", rootDir: pluginDir, origin: "global" }),
      ]);
    },
  );

  it("preserves the original registry read error and stored records before repair", async () => {
    const stateDir = makeTempDir();
    const records = { authoritative: { source: "npm", spec: "authoritative@1.0.0" } };
    runOpenClawStateWriteTransaction(
      ({ db }) => {
        db.prepare(
          "INSERT OR REPLACE INTO config_machine_state (state_key, value_json, updated_at_ms) VALUES ('plugins.installedIndex', ?, 123)",
        ).run(
          JSON.stringify({
            revision: 123,
            index: { ...createCurrentIndex(), migrationVersion: 0, installRecords: records },
          }),
        );
      },
      { env: { ...process.env, OPENCLAW_STATE_DIR: stateDir } },
    );
    const error = Object.assign(new Error("database is locked"), {
      code: "ERR_SQLITE_ERROR",
      errcode: 5,
    });
    const readSpy = vi.spyOn(stateDbReadOnly, "withExistingOpenClawStateDatabaseReadOnly");
    readSpy.mockImplementationOnce(() => {
      throw error;
    });
    const params = {
      stateDir,
      candidates: [],
      env: hermeticEnv(),
      config: {},
      prompter: { shouldRepair: true },
    };
    await expect(maybeRepairPluginRegistryState(params)).rejects.toBe(error);
    readSpy.mockRestore();
    const row = runOpenClawStateWriteTransaction(
      ({ db }) =>
        db
          .prepare(
            "SELECT updated_at_ms FROM config_machine_state WHERE state_key = 'plugins.installedIndex'",
          )
          .get(),
      { env: { ...process.env, OPENCLAW_STATE_DIR: stateDir } },
    );
    expect(row).toEqual({ updated_at_ms: 123 });
    await maybeRepairPluginRegistryState(params);
    expect((await readRequiredPersistedInstalledPluginIndex(stateDir)).installRecords).toEqual(
      records,
    );
  });

  it("does not warn for uninitialized registry state", async () => {
    const stateDir = makeTempDir();
    await expect(
      detectPluginRegistryHealthIssues({
        stateDir,
        env: hermeticEnv(),
        config: {},
        prompter: { shouldRepair: false },
      }),
    ).resolves.toEqual([]);
  });

  it("maps stale managed npm bundled plugin shadows to structured findings", async () => {
    const { stateDir, managed, params } = createBundledNpmFixture();
    await writePersistedInstalledPluginIndex(createCurrentIndex(), { stateDir });

    const issues = await detectPluginRegistryHealthIssues({
      ...params,
      prompter: { shouldRepair: false },
    });

    const staleIssue = issues.find((issue) => issue.kind === "stale-managed-npm-bundled-plugin");
    expect(staleIssue).toMatchObject({
      kind: "stale-managed-npm-bundled-plugin",
      pluginId: "bundled-demo",
      packageName: "@openclaw/bundled-demo",
      packageDir: managed.packageDir,
      version: "2026.5.2",
    });
    expect(pluginRegistryIssueToHealthFinding(staleIssue!)).toMatchObject({
      checkId: "core/doctor/plugin-registry",
      severity: "warning",
      path: managed.packageDir,
      target: "bundled-demo",
    });
    expect(pluginRegistryIssueToRepairEffect(staleIssue!)).toEqual({
      kind: "package",
      action: "would-remove-stale-managed-npm-bundled-plugin",
      target: managed.packageDir,
      dryRunSafe: false,
    });
  });

  it("reports a stale managed npm package whose manifest uses JSON5", async () => {
    const { stateDir, managed, params } = createBundledNpmFixture({ json5Manifest: true });
    await writePersistedInstalledPluginIndex(createCurrentIndex(), { stateDir });

    const issues = await detectPluginRegistryHealthIssues({
      ...params,
      prompter: { shouldRepair: false },
    });

    expect(issues.filter((issue) => issue.kind === "stale-managed-npm-bundled-plugin")).toEqual([
      {
        kind: "stale-managed-npm-bundled-plugin",
        pluginId: "bundled-demo",
        packageName: "@openclaw/bundled-demo",
        packageDir: managed.packageDir,
        npmRoot: managed.npmRoot,
        version: "2026.5.2",
      },
    ]);
  });

  it("maps stale local bundled install records to structured findings", async () => {
    const { staleDir, params } = await createStaleLocalFixture();

    const issues = await detectPluginRegistryHealthIssues({
      ...params,
      prompter: { shouldRepair: false },
    });

    const staleIssue = issues.find(
      (issue) => issue.kind === "stale-local-bundled-plugin-install-record",
    );
    expect(staleIssue).toEqual({
      kind: "stale-local-bundled-plugin-install-record",
      pluginId: "discord",
      stalePath: staleDir,
    });
    expect(pluginRegistryIssueToHealthFinding(staleIssue!)).toMatchObject({
      checkId: "core/doctor/plugin-registry",
      severity: "warning",
      path: staleDir,
      target: "discord",
    });
  });

  it("refreshes an existing registry during repair", async () => {
    const stateDir = makeTempDir();
    const pluginDir = path.join(stateDir, "plugins", "demo");
    fs.mkdirSync(pluginDir, { recursive: true });
    await writePersistedInstalledPluginIndex(createCurrentIndex(), { stateDir });
    const candidate = createCandidate(pluginDir);
    const prompter = createDoctorPrompter({
      runtime: { log: vi.fn(), error: vi.fn(), exit: vi.fn() },
      options: { repair: true, nonInteractive: true },
    });

    const repair = () =>
      maybeRepairPluginRegistryState({
        stateDir,
        candidates: [candidate],
        env: hermeticEnv(),
        config: {},
        prompter,
      });
    const nextConfig = await repair();

    expect(nextConfig).toStrictEqual({ config: {}, pluginInventoryChanged: true });
    const persisted = await readRequiredPersistedInstalledPluginIndex(stateDir);
    expect(persisted.refreshReason).toBe("migration");
    expect(persisted.plugins).toStrictEqual([
      expectedPluginIndexRecord({
        pluginId: "demo",
        rootDir: pluginDir,
        origin: "global",
      }),
    ]);
    await expect(repair()).resolves.toStrictEqual({ config: {} });
  });

  it("leaves a current registry untouched when discovery carries build metadata the store drops", async () => {
    const stateDir = makeTempDir();
    const pluginDir = path.join(stateDir, "bundled", "demo");
    fs.mkdirSync(pluginDir, { recursive: true });
    const build = {
      bundledDist: true,
      workerEntries: ["./worker.ts"],
      openclawVersion: "2026.4.25",
    };
    const candidate = {
      ...createBundledCandidate({
        rootDir: pluginDir,
        id: "demo",
        packageName: "@openclaw/demo",
        version: "2026.4.25",
        bundledDist: true,
      }),
      packageManifest: { build },
    };
    fs.writeFileSync(
      path.join(pluginDir, "package.json"),
      JSON.stringify({ name: "@openclaw/demo", version: "2026.4.25", openclaw: { build } }),
    );
    const prompter = createDoctorPrompter({
      runtime: { log: vi.fn(), error: vi.fn(), exit: vi.fn() },
      options: { repair: true, nonInteractive: true },
    });
    const params = { stateDir, candidates: [candidate], env: hermeticEnv(), config: {}, prompter };
    await maybeRepairPluginRegistryState(params);
    const databasePath = resolveInstalledPluginIndexStorePath({ stateDir });
    const store = () =>
      [databasePath, `${databasePath}-wal`].map((file) =>
        fs.existsSync(file)
          ? {
              file,
              bytes: fs.readFileSync(file).toString("base64"),
              mtimeMs: fs.statSync(file).mtimeMs,
            }
          : { file },
      );
    const healthy = store();

    await expect(maybeRepairPluginRegistryState(params)).resolves.toStrictEqual({ config: {} });
    expect(store()).toStrictEqual(healthy);
    await expect(checkPluginRegistryRepairPending(params)).resolves.toBe("none");

    const addedDir = path.join(stateDir, "plugins", "added");
    fs.mkdirSync(addedDir, { recursive: true });
    const withAdded = { ...params, candidates: [candidate, createCandidate(addedDir, "added")] };
    await expect(checkPluginRegistryRepairPending(withAdded)).resolves.toBe("work");
    await expect(maybeRepairPluginRegistryState(withAdded)).resolves.toStrictEqual({
      config: {},
      pluginInventoryChanged: true,
    });
    const persisted = await readRequiredPersistedInstalledPluginIndex(stateDir);
    expect(persisted.plugins.map((plugin) => plugin.pluginId).toSorted()).toStrictEqual([
      "added",
      "demo",
    ]);
    expect(
      persisted.plugins.find((plugin) => plugin.pluginId === "demo")?.packageBuild,
    ).toStrictEqual({
      bundledDist: true,
    });
  });

  it("warns about stale managed npm packages that shadow bundled plugins", async () => {
    const { stateDir, managed, params } = createBundledNpmFixture();
    await writePersistedInstalledPluginIndex(createCurrentIndex(), { stateDir });

    await maybeRepairPluginRegistryState({
      ...params,
      prompter: { shouldRepair: false },
    });

    expect(vi.mocked(note).mock.calls.join("\n")).toContain(
      "Managed npm plugin packages shadow bundled plugins",
    );
    expect(vi.mocked(note).mock.calls.join("\n")).toContain("@openclaw/bundled-demo@2026.5.2");
    expect(fs.existsSync(managed.packageDir)).toBe(true);
  });

  it("reports the supported manual recovery for invalid persisted records", async () => {
    const stateDir = makeTempDir();
    const config: OpenClawConfig = {};
    const installRecordsJson = '{"__proto__":{"source":"bogus"}}';
    runOpenClawStateWriteTransaction(
      ({ db }) => {
        const valueJson =
          '{"revision":123,"index":{"version":1,"hostContractVersion":"test",' +
          '"compatRegistryVersion":"test","migrationVersion":1,"policyHash":"test",' +
          '"generatedAtMs":1,"installRecords":' +
          installRecordsJson +
          ',"plugins":[],"diagnostics":[]}}';
        db.prepare(
          `
            INSERT OR REPLACE INTO config_machine_state (state_key, value_json, updated_at_ms)
            VALUES ('plugins.installedIndex', ?, 123)
          `,
        ).run(valueJson);
      },
      { env: { ...process.env, OPENCLAW_STATE_DIR: stateDir } },
    );

    await expect(
      maybeRepairPluginRegistryState({
        stateDir,
        env: hermeticEnv(),
        config,
        prompter: { shouldRepair: true },
      }),
    ).resolves.toEqual({ config });

    const notes = vi.mocked(note).mock.calls.join("\n");
    expect(notes).toContain("Stop the Gateway");
    expect(notes).toContain(
      "delete only the config_machine_state row with state_key='plugins.installedIndex'",
    );
    expect(notes).toContain("rerun `openclaw doctor --fix`");
    const row = runOpenClawStateWriteTransaction(
      ({ db }) =>
        db
          .prepare(
            `SELECT value_json, updated_at_ms
               FROM config_machine_state
              WHERE state_key = 'plugins.installedIndex'`,
          )
          .get() as { value_json: string; updated_at_ms: number | bigint },
      { env: { ...process.env, OPENCLAW_STATE_DIR: stateDir } },
    );
    expect(row.updated_at_ms).toBe(123);
    expect(row.value_json).toContain(installRecordsJson);
  });

  it.each([
    {
      name: "source-external",
      pluginId: "external-demo",
      packageName: "@openclaw/external-demo",
      bundledDist: false,
      missingEntry: false,
      missingSourceEntry: false,
    },
    {
      name: "partial catalog-owned external",
      pluginId: "google-meet",
      packageName: "@openclaw/google-meet",
      bundledDist: undefined,
      missingEntry: true,
      missingSourceEntry: false,
    },
    {
      name: "healthy catalog-owned external beside a broken source copy",
      pluginId: "google-meet",
      packageName: "@openclaw/google-meet",
      bundledDist: undefined,
      missingEntry: false,
      missingSourceEntry: true,
    },
  ])(
    "preserves installed $name plugin payload and records across repeated doctor repairs",
    async ({ pluginId, packageName, bundledDist, missingEntry, missingSourceEntry }) => {
      const stateDir = makeTempDir();
      const version = "2026.5.2";
      const bundledDir = path.join(stateDir, "source", "extensions", pluginId);
      fs.mkdirSync(bundledDir, { recursive: true });
      const managed = managedFixture({ stateDir, id: pluginId, packageName, version });
      if (!missingEntry) {
        fs.writeFileSync(path.join(managed.packageDir, "index.js"), "export default {};\n");
      }
      fs.writeFileSync(
        path.join(managed.packageDir, "package.json"),
        JSON.stringify({ name: packageName, version, openclaw: { extensions: ["./index.js"] } }),
      );
      const initialIndex = await managed.persistIndex();
      const candidate = createBundledCandidate({
        rootDir: bundledDir,
        id: pluginId,
        packageName,
        version: "2026.5.3",
        bundledDist,
      });
      if (missingSourceEntry) {
        const manifestPath = path.join(bundledDir, "package.json");
        const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
        manifest.openclaw = { ...manifest.openclaw, extensions: ["./missing.js"] };
        fs.writeFileSync(manifestPath, JSON.stringify(manifest));
      }
      const config: OpenClawConfig = {
        plugins: { allow: [pluginId], entries: { [pluginId]: { enabled: true } } },
      };
      const env = hermeticEnv({
        OPENCLAW_STATE_DIR: stateDir,
        OPENCLAW_BUNDLED_PLUGINS_DIR: path.dirname(bundledDir),
        OPENCLAW_TEST_TRUST_BUNDLED_PLUGINS_DIR: "1",
      });
      const install = vi
        .spyOn(pluginInstall, "installPluginFromNpmSpec")
        .mockImplementation(async (options) => {
          const npmResolution = {
            name: packageName,
            version,
            resolvedSpec: `${packageName}@${version}`,
            integrity: "sha512-fixture",
          };
          fs.writeFileSync(path.join(managed.packageDir, "index.js"), "export default {};\n");
          await options.onBeforePluginArtifactCommit?.({
            pluginId,
            stagedArtifactDir: managed.packageDir,
            mode: "update",
            sourceRecord: { source: "npm", spec: options.spec, ...npmResolution },
          });
          return {
            ok: true,
            pluginId,
            targetDir: managed.packageDir,
            extensions: ["./index.js"],
            version,
            npmResolution,
          };
        });
      let expectedRecord = expectDefined(
        initialIndex.installRecords[pluginId],
        "fixture install record",
      );

      for (let pass = 0; pass < 2; pass++) {
        await maybeRepairPluginRegistryState({
          stateDir,
          candidates: [candidate],
          env,
          config,
          prompter: { shouldRepair: true },
        });
        const issues = await detectConfiguredPluginInstallHealthIssues({ cfg: config, env });
        expect(issues).toEqual(
          missingEntry && pass === 0
            ? [expect.objectContaining({ kind: "repairable-installed-plugin", pluginId })]
            : [],
        );
        const repaired = await repairMissingPluginInstallsForIds({
          cfg: config,
          pluginIds: [pluginId],
          env,
        });

        expect(fs.existsSync(path.join(managed.packageDir, "openclaw.plugin.json"))).toBe(true);
        expect(repaired.changes).toHaveLength(missingEntry && pass === 0 ? 1 : 0);
        expect(repaired.warnings).toEqual([]);
        expect(repaired.outcomes).toBeUndefined();
        if (missingEntry && pass === 0) {
          expect(repaired.records[pluginId]).toMatchObject(expectedRecord);
          expectedRecord = expectDefined(repaired.records[pluginId], "repaired install record");
        }
        expect(repaired.records[pluginId]).toEqual(expectedRecord);
        expect(
          JSON.parse(fs.readFileSync(path.join(managed.npmRoot, "package.json"), "utf8"))
            .dependencies,
        ).toEqual({ [packageName]: version });
        const persisted = await readRequiredPersistedInstalledPluginIndex(stateDir);
        expect(persisted.installRecords[pluginId]).toEqual(expectedRecord);
      }
      expect(install).toHaveBeenCalledTimes(missingEntry ? 1 : 0);
      expect(vi.mocked(note).mock.calls.join("\n")).not.toContain(
        "Removed stale managed npm plugin package",
      );
    },
  );

  it("keeps a managed plugin available for rollback until post-core repair", async () => {
    const { stateDir, bundledDir, managed, params } = createBundledNpmFixture({
      packageLock: true,
    });
    const { installRecords } = await managed.persistIndex();
    const env = hermeticEnv({
      OPENCLAW_STATE_DIR: stateDir,
      OPENCLAW_BUNDLED_PLUGINS_DIR: path.dirname(bundledDir),
      OPENCLAW_TEST_TRUST_BUNDLED_PLUGINS_DIR: "1",
      OPENCLAW_UPDATE_IN_PROGRESS: "1",
      OPENCLAW_UPDATE_DEFER_CONFIGURED_PLUGIN_INSTALL_REPAIR: "1",
      OPENCLAW_UPDATE_PARENT_SUPPORTS_DOCTOR_CONFIG_WRITE: "1",
    });
    const repair = { ...params, env, prompter: { shouldRepair: true } };
    const lockPath = path.join(managed.npmRoot, "package-lock.json");
    const lock = fs.readFileSync(lockPath, "utf8");

    await repairMissingPluginInstallsForIds({
      cfg: params.config,
      pluginIds: ["bundled-demo"],
      env,
    });
    expect
      .soft((await readRequiredPersistedInstalledPluginIndex(stateDir)).installRecords)
      .toEqual(installRecords);
    await maybeRepairPluginRegistryState(repair);

    expect.soft(fs.existsSync(path.join(managed.packageDir, "openclaw.plugin.json"))).toBe(true);
    expect.soft(fs.readFileSync(lockPath, "utf8")).toBe(lock);
    expect((await readRequiredPersistedInstalledPluginIndex(stateDir)).installRecords).toEqual(
      installRecords,
    );

    await maybeRepairPluginRegistryState({
      ...repair,
      env: { ...env, OPENCLAW_UPDATE_POST_CORE_CONVERGENCE: "1" },
    });
    expect(fs.existsSync(managed.packageDir)).toBe(false);
    expect((await readRequiredPersistedInstalledPluginIndex(stateDir)).installRecords).toEqual({});
  });

  it("does not remove retained managed npm packages during stale bundled repair", async () => {
    const { stateDir, managed, params } = createBundledNpmFixture();
    await markRetainedManagedNpmInstall({
      packageDir: managed.packageDir,
      pluginId: "bundled-demo",
      reason: "test-retained-generation",
    });
    await managed.persistIndex();

    await maybeRepairPluginRegistryState({
      ...params,
      prompter: { shouldRepair: true },
    });

    expect(fs.existsSync(managed.packageDir)).toBe(true);
    const persisted = await readRequiredPersistedInstalledPluginIndex(stateDir);
    expect(persisted.installRecords["bundled-demo"]).toMatchObject({
      source: "npm",
      installPath: managed.packageDir,
      resolvedName: "@openclaw/bundled-demo",
      resolvedVersion: "2026.5.2",
    });
    expect(vi.mocked(note).mock.calls.join("\n")).not.toContain(
      "Removed stale managed npm plugin package",
    );
  });

  it("removes recovered npm install records when a managed package shadows a bundled plugin", async () => {
    const { stateDir, bundledDir, managed, params } = createBundledNpmFixture({
      version: "2026.5.3",
    });
    await managed.persistIndex();

    await maybeRepairPluginRegistryState({
      ...params,
      prompter: { shouldRepair: true },
    });

    expect(fs.existsSync(managed.packageDir)).toBe(false);
    expect(
      JSON.parse(fs.readFileSync(path.join(managed.npmRoot, "package.json"), "utf8")),
    ).not.toHaveProperty("dependencies");
    expect(vi.mocked(note).mock.calls.join("\n")).toContain(
      "Removed stale managed npm plugin package",
    );
    const persisted = await readRequiredPersistedInstalledPluginIndex(stateDir);
    expect(Object.keys(persisted.installRecords)).toEqual([]);
    expect(Object.getPrototypeOf(persisted.installRecords)).toBeNull();
    expect(persisted.refreshReason).toBe("migration");
    expect(persisted.plugins).toStrictEqual([
      expectedPluginIndexRecord({
        pluginId: "bundled-demo",
        rootDir: bundledDir,
        origin: "bundled",
        packageName: "@openclaw/bundled-demo",
        packageVersion: "2026.5.3",
      }),
    ]);
  });

  it.each([false, true])(
    "removes a package-name record that points at the removed shadow (json5=%s)",
    async (json5Manifest) => {
      const { stateDir, managed, params } = createBundledNpmFixture({ json5Manifest });
      await writePersistedInstalledPluginIndex(
        createCurrentIndexWithNpmRecord({
          pluginId: "@openclaw/bundled-demo",
          packageName: "@openclaw/bundled-demo",
          packageDir: managed.packageDir,
          version: "2026.5.2",
        }),
        { stateDir },
      );

      await maybeRepairPluginRegistryState({ ...params, prompter: { shouldRepair: true } });

      expect(fs.existsSync(managed.packageDir)).toBe(false);
      const persisted = await readRequiredPersistedInstalledPluginIndex(stateDir);
      expect(Object.keys(persisted.installRecords)).toEqual([]);
    },
  );

  it("keeps install records outside the removed shadow", async () => {
    const { stateDir, managed, params } = createBundledNpmFixture();
    const linkedDir = path.join(stateDir, "linked", "bundled-demo");
    fs.mkdirSync(linkedDir, { recursive: true });
    const other = createManagedNpmPlugin({
      stateDir,
      id: "other-demo",
      packageName: "@vendor/other-demo",
      version: "1.0.0",
    });
    const linkedRecord: PluginInstallRecord = {
      source: "path",
      sourcePath: linkedDir,
      installPath: linkedDir,
      version: "2026.6.0",
    };
    const otherRecord: PluginInstallRecord = {
      source: "npm",
      spec: "@vendor/other-demo@1.0.0",
      installPath: other.packageDir,
      version: "1.0.0",
      resolvedName: "@vendor/other-demo",
      resolvedVersion: "1.0.0",
      resolvedSpec: "@vendor/other-demo@1.0.0",
      integrity: "sha512-other",
    };
    await writePersistedInstalledPluginIndex(
      createCurrentIndex({ "bundled-demo": linkedRecord, "other-demo": otherRecord }),
      { stateDir },
    );

    await maybeRepairPluginRegistryState({ ...params, prompter: { shouldRepair: true } });

    expect(fs.existsSync(managed.packageDir)).toBe(false);
    expect(fs.existsSync(other.packageDir)).toBe(true);
    const persisted = await readRequiredPersistedInstalledPluginIndex(stateDir);
    expect(persisted.installRecords["bundled-demo"]).toEqual(linkedRecord);
    expect(persisted.installRecords["other-demo"]).toEqual(otherRecord);
  });

  it("unlinks a symlinked shadow but keeps the direct install behind it", async () => {
    const { stateDir, params, targetDir, linkPath } = createLinkedShadowFixture();
    const directRecord: PluginInstallRecord = {
      source: "path",
      sourcePath: targetDir,
      installPath: targetDir,
      version: "2026.5.2",
    };
    await writePersistedInstalledPluginIndex(
      createCurrentIndex({
        "@openclaw/bundled-demo": {
          source: "npm",
          spec: "@openclaw/bundled-demo@2026.5.2",
          installPath: linkPath,
        },
        "bundled-demo": directRecord,
      }),
      { stateDir },
    );

    await maybeRepairPluginRegistryState({ ...params, prompter: { shouldRepair: true } });

    expect(vi.mocked(note).mock.calls.join("\n")).toContain(
      "Removed stale managed npm plugin package",
    );
    expect(fs.lstatSync(linkPath, { throwIfNoEntry: false })).toBeUndefined();
    expect(fs.existsSync(path.join(targetDir, "openclaw.plugin.json"))).toBe(true);
    const persisted = await readRequiredPersistedInstalledPluginIndex(stateDir);
    expect(persisted.installRecords).toEqual({ "bundled-demo": directRecord });
  });

  // Junctions are directories on Windows and cannot be hard-linked.
  it.skipIf(process.platform === "win32")(
    "keeps a record that reaches the install through a second hard link to the removed shadow symlink",
    async () => {
      const { stateDir, params, targetDir, linkPath } = createLinkedShadowFixture();
      const secondName = path.join(stateDir, "dev", "bundled-demo-link");
      hardLinkSymlink(linkPath, secondName);
      const secondNameRecord: PluginInstallRecord = {
        source: "path",
        sourcePath: secondName,
        installPath: secondName,
        version: "2026.5.2",
      };
      await writePersistedInstalledPluginIndex(
        createCurrentIndex({
          "@openclaw/bundled-demo": {
            source: "npm",
            spec: "@openclaw/bundled-demo@2026.5.2",
            installPath: linkPath,
          },
          "bundled-demo": secondNameRecord,
        }),
        { stateDir },
      );

      await maybeRepairPluginRegistryState({ ...params, prompter: { shouldRepair: true } });

      expect(fs.lstatSync(linkPath, { throwIfNoEntry: false })).toBeUndefined();
      expect(fs.realpathSync(secondName)).toBe(fs.realpathSync(targetDir));
      const persisted = await readRequiredPersistedInstalledPluginIndex(stateDir);
      expect(persisted.installRecords).toEqual({ "bundled-demo": secondNameRecord });
    },
  );

  it.skipIf(process.platform === "win32")(
    "retires a record that spells a hard-linked shadow symlink in another case but keeps its second name",
    (context) => {
      const { stateDir, params, linkPath } = createLinkedShadowFixture();
      const respelled = path.join(path.dirname(linkPath), "BUNDLED-DEMO");
      if (!fs.existsSync(respelled)) {
        context.skip("the temp volume tells these spellings apart");
      }
      const secondName = path.join(stateDir, "dev", "bundled-demo-link");
      hardLinkSymlink(linkPath, secondName);
      const secondNameRecord: PluginInstallRecord = { source: "path", installPath: secondName };

      const repair = maybeRepairStaleManagedNpmBundledPlugins({
        ...params,
        prompter: { shouldRepair: true },
        installRecords: {
          "@openclaw/bundled-demo": {
            source: "npm",
            spec: "@openclaw/bundled-demo@2026.5.2",
            installPath: respelled,
          },
          "bundled-demo": secondNameRecord,
        },
      });

      expect(fs.lstatSync(linkPath, { throwIfNoEntry: false })).toBeUndefined();
      expect(fs.existsSync(respelled)).toBe(false);
      expect(fs.existsSync(secondName)).toBe(true);
      expect(repair?.installRecords).toEqual({ "bundled-demo": secondNameRecord });
    },
  );

  it.each([
    {
      stored: "a path that does not resolve",
      location: (stateDir: string) => path.join(stateDir, "gone", "bundled-demo"),
    },
    { stored: "no path", location: () => undefined },
  ])(
    "retires a record stored under the removed plugin id with $stored, as before",
    ({ location }) => {
      const { stateDir, managed, params } = createBundledNpmFixture();
      const installPath = location(stateDir);
      const otherRecord: PluginInstallRecord = {
        source: "path",
        installPath: path.join(stateDir, "gone", "other-demo"),
      };

      const repair = maybeRepairStaleManagedNpmBundledPlugins({
        ...params,
        prompter: { shouldRepair: true },
        installRecords: {
          "bundled-demo": {
            source: "npm",
            spec: "@openclaw/bundled-demo@2026.5.2",
            ...(installPath ? { installPath } : {}),
          },
          "other-demo": otherRecord,
        },
      });

      expect(fs.existsSync(managed.packageDir)).toBe(false);
      expect(repair?.installRecords).toEqual({ "other-demo": otherRecord });
    },
  );

  it("retires a record that spells a single-link shadow symlink in another case", (context) => {
    const { params, targetDir, linkPath } = createLinkedShadowFixture();
    const respelled = path.join(path.dirname(linkPath), "BUNDLED-DEMO");
    if (!fs.existsSync(respelled)) {
      context.skip("the temp volume tells these spellings apart");
    }
    const directRecord: PluginInstallRecord = { source: "path", installPath: targetDir };

    const repair = maybeRepairStaleManagedNpmBundledPlugins({
      ...params,
      prompter: { shouldRepair: true },
      installRecords: {
        "@openclaw/bundled-demo": { source: "path", installPath: respelled },
        "bundled-demo": directRecord,
      },
    });

    expect(fs.lstatSync(linkPath, { throwIfNoEntry: false })).toBeUndefined();
    expect(repair?.installRecords).toEqual({ "bundled-demo": directRecord });
  });

  it("retires a record that reaches the removed shadow through its own symlink", async () => {
    const { stateDir, managed, params } = createBundledNpmFixture();
    const aliasDir = path.join(stateDir, "dev", "bundled-demo");
    linkDirectory(managed.packageDir, aliasDir);
    await writePersistedInstalledPluginIndex(
      createCurrentIndex({
        "bundled-demo": { source: "path", sourcePath: aliasDir, installPath: aliasDir },
      }),
      { stateDir },
    );

    await maybeRepairPluginRegistryState({ ...params, prompter: { shouldRepair: true } });

    expect(fs.existsSync(managed.packageDir)).toBe(false);
    const persisted = await readRequiredPersistedInstalledPluginIndex(stateDir);
    expect(persisted.installRecords).toEqual({});
  });

  it("matches retired records against the removed directory, not a removed link's target", () => {
    const realShadow = createBundledNpmFixture();
    const realAlias = path.join(realShadow.stateDir, "dev", "alias-to-shadow");
    linkDirectory(realShadow.managed.packageDir, realAlias);
    const linked = createLinkedShadowFixture();
    const targetAlias = path.join(linked.stateDir, "dev", "alias-to-target");
    const linkAlias = path.join(linked.stateDir, "dev", "alias-to-link");
    linkDirectory(linked.targetDir, targetAlias);
    linkDirectory(linked.linkPath, linkAlias);
    const record = (installPath: string): PluginInstallRecord => ({ source: "path", installPath });
    const retainedKeys = (
      fixture: Pick<ReturnType<typeof createBundledNpmFixture>, "params">,
      installRecords: Record<string, PluginInstallRecord>,
    ) =>
      Object.keys(
        maybeRepairStaleManagedNpmBundledPlugins({
          ...fixture.params,
          prompter: { shouldRepair: true },
          installRecords,
        })?.installRecords ?? {},
      ).toSorted();

    expect(
      retainedKeys(realShadow, {
        "at-shadow": record(realShadow.managed.packageDir),
        "inside-shadow": record(path.join(realShadow.managed.packageDir, "dist")),
        "trailing-separator": record(`${realShadow.managed.packageDir}${path.sep}`),
        "dot-segments": record(
          [realShadow.managed.packageDir, "..", ".", "bundled-demo"].join(path.sep),
        ),
        "alias-to-shadow": record(realAlias),
        "name-prefix": record(`${realShadow.managed.packageDir}-old`),
        elsewhere: record(path.join(realShadow.stateDir, "elsewhere")),
      }),
    ).toEqual(["elsewhere", "name-prefix"]);
    expect(
      retainedKeys(linked, {
        "at-link": record(linked.linkPath),
        "alias-to-link": record(linkAlias),
        target: record(linked.targetDir),
        "alias-to-target": record(targetAlias),
      }),
    ).toEqual(["alias-to-target", "target"]);
    expect(fs.existsSync(linked.targetDir)).toBe(true);
  });

  function repairWithRelativeLinkRecord(linksDirName: string, upLevels: number) {
    const { stateDir, managed, params } = createBundledNpmFixture();
    const managedFromNpm = path.relative(path.join(stateDir, "npm"), managed.packageDir);
    const linksDir = path.join(stateDir, linksDirName);
    const otherCopy = path.join(stateDir, "work", "npm", managedFromNpm);
    fs.mkdirSync(linksDir, { recursive: true });
    fs.mkdirSync(otherCopy, { recursive: true });
    linkDirectory(linksDir, path.join(stateDir, "dev"));
    const up = Array.from({ length: upLevels }, () => "..");
    fs.symlinkSync(path.join(...up, "npm", managedFromNpm), path.join(linksDir, "demo"), "dir");
    const repair = maybeRepairStaleManagedNpmBundledPlugins({
      ...params,
      prompter: { shouldRepair: true },
      installRecords: { demo: { source: "path", installPath: path.join(stateDir, "dev", "demo") } },
    });
    expect(fs.existsSync(managed.packageDir)).toBe(false);
    expect(fs.existsSync(otherCopy)).toBe(true);
    return Object.keys(repair?.installRecords ?? {});
  }

  it.skipIf(process.platform === "win32")(
    "keeps a record whose relative link resolves outside the removed shadow",
    () => {
      expect(repairWithRelativeLinkRecord(path.join("work", "links"), 1)).toEqual(["demo"]);
    },
  );

  it.skipIf(process.platform === "win32")(
    "retires a record whose relative link resolves into the removed shadow",
    () => {
      expect(repairWithRelativeLinkRecord(path.join("deep", "links"), 2)).toEqual([]);
    },
  );

  function repairWithRespelledRecord(
    stateDir: string,
    respell: (packageDir: string) => string,
    context: { skip: (note?: string) => never },
    platform = process.platform,
  ) {
    const { managed, params } = createBundledNpmFixture({ stateDir });
    const respelled = respell(managed.packageDir);
    if (respelled === managed.packageDir || !fs.existsSync(respelled)) {
      context.skip("the temp volume tells these spellings apart");
    }
    const otherDir = path.join(stateDir, "other-demo");
    fs.mkdirSync(otherDir, { recursive: true });
    const otherRecord: PluginInstallRecord = {
      source: "path",
      installPath: otherDir,
      version: "1.0.0",
    };
    const repair = withMockedPlatform(platform, () =>
      maybeRepairStaleManagedNpmBundledPlugins({
        ...params,
        prompter: { shouldRepair: true },
        installRecords: {
          "bundled-demo": { source: "path", installPath: respelled },
          "other-demo": otherRecord,
        },
      }),
    );
    expect(fs.existsSync(managed.packageDir)).toBe(false);
    expect(repair?.installRecords).toEqual({ "other-demo": otherRecord });
  }

  it.for([process.platform, "win32"] as const)(
    "retires a record that spells the removed shadow in another case (%s path rules)",
    (platform, context) => {
      repairWithRespelledRecord(
        makeTempDir(),
        (packageDir) => path.join(path.dirname(packageDir), "BUNDLED-DEMO"),
        context,
        platform,
      );
    },
  );

  it.for([process.platform, "win32"] as const)(
    "keeps the record of a separate directory whose name differs only in case (%s path rules)",
    (platform, context) => {
      const { managed, params } = createBundledNpmFixture();
      const variantDir = path.join(path.dirname(managed.packageDir), "BUNDLED-DEMO");
      fs.mkdirSync(variantDir, { recursive: true });
      if (fs.statSync(variantDir).ino === fs.statSync(managed.packageDir).ino) {
        context.skip("the temp volume folds case");
      }
      const variantRecord: PluginInstallRecord = {
        source: "path",
        installPath: variantDir,
        version: "1.0.0",
      };
      const repair = withMockedPlatform(platform, () =>
        maybeRepairStaleManagedNpmBundledPlugins({
          ...params,
          prompter: { shouldRepair: true },
          installRecords: {
            "bundled-demo": { source: "path", installPath: managed.packageDir },
            "variant-demo": variantRecord,
          },
        }),
      );
      expect(fs.readdirSync(path.dirname(managed.packageDir))).toEqual(["BUNDLED-DEMO"]);
      expect(repair?.installRecords).toEqual({ "variant-demo": variantRecord });
    },
  );

  it("retires a record that spells the removed shadow in another Unicode form", (context) => {
    const stateDir = path.join(makeTempDir(), "caf\u00e9");
    fs.mkdirSync(stateDir);
    repairWithRespelledRecord(
      stateDir,
      (packageDir) => packageDir.replace("caf\u00e9", "cafe\u0301"),
      context,
    );
  });

  it.skipIf(process.platform === "win32")(
    "settles reachable records by whether their paths still resolve after the repair",
    () => {
      const { stateDir, params, targetDir, linkPath } = createLinkedShadowFixture();
      const secondName = path.join(stateDir, "dev", "bundled-demo-link");
      hardLinkSymlink(linkPath, secondName);
      const linkAlias = path.join(stateDir, "dev", "alias-to-link");
      const targetAlias = path.join(stateDir, "dev", "alias-to-target");
      linkDirectory(linkPath, linkAlias);
      linkDirectory(targetDir, targetAlias);
      const locations: Record<string, string> = {
        "at-link": linkPath,
        "inside-link": path.join(linkPath, "openclaw.plugin.json"),
        "alias-to-link": linkAlias,
        "second-name": secondName,
        target: targetDir,
        "alias-to-target": targetAlias,
      };
      expect(Object.values(locations).filter((location) => !fs.existsSync(location))).toEqual([]);

      const repair = maybeRepairStaleManagedNpmBundledPlugins({
        ...params,
        prompter: { shouldRepair: true },
        installRecords: Object.fromEntries(
          Object.entries(locations).map(([key, installPath]) => [
            key,
            { source: "path", installPath } satisfies PluginInstallRecord,
          ]),
        ),
      });

      const stillResolving = Object.keys(locations).filter((key) =>
        fs.existsSync(expectDefined(locations[key], key)),
      );
      expect(Object.keys(repair?.installRecords ?? {})).toEqual(stillResolving);
      expect(stillResolving).toEqual(["second-name", "target", "alias-to-target"]);
    },
  );

  // Root bypasses directory permissions, and Windows ignores POSIX modes.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "keeps a same-id record whose parent directory denies traversal",
    () => {
      const { stateDir, managed, params } = createBundledNpmFixture({ json5Manifest: true });
      const lockedParent = path.join(stateDir, "locked");
      const installDir = path.join(lockedParent, "bundled-demo");
      fs.mkdirSync(installDir, { recursive: true });
      const lockedRecord: PluginInstallRecord = {
        source: "path",
        sourcePath: installDir,
        installPath: installDir,
      };
      let repair: ReturnType<typeof maybeRepairStaleManagedNpmBundledPlugins>;
      fs.chmodSync(lockedParent, 0o000);
      try {
        expect(() => fs.statSync(installDir)).toThrow(/EACCES/);
        repair = maybeRepairStaleManagedNpmBundledPlugins({
          ...params,
          prompter: { shouldRepair: true },
          installRecords: {
            "@openclaw/bundled-demo": {
              source: "npm",
              spec: "@openclaw/bundled-demo@2026.5.2",
              installPath: managed.packageDir,
            },
            "bundled-demo": lockedRecord,
          },
        });
      } finally {
        fs.chmodSync(lockedParent, 0o755);
      }

      expect(fs.existsSync(managed.packageDir)).toBe(false);
      expect(fs.existsSync(installDir)).toBe(true);
      expect(repair?.installRecords).toEqual({ "bundled-demo": lockedRecord });
    },
  );

  it.each([false, true])(
    "handles stale local bundled plugin install records with repair=%s",
    async (shouldRepair) => {
      const { stateDir, staleDir, bundledDir, params } = await createStaleLocalFixture();
      await maybeRepairPluginRegistryState({ ...params, prompter: { shouldRepair } });

      const notes = vi.mocked(note).mock.calls.join("\n");
      const persisted = await readRequiredPersistedInstalledPluginIndex(stateDir);
      if (shouldRepair) {
        expect(Object.keys(persisted.installRecords)).toEqual([]);
        expect(Object.getPrototypeOf(persisted.installRecords)).toBeNull();
        expect(persisted.refreshReason).toBe("migration");
        expect(persisted.plugins).toStrictEqual([
          expectedPluginIndexRecord({
            pluginId: "discord",
            rootDir: bundledDir,
            origin: "bundled",
            packageName: "@openclaw/discord",
            packageVersion: "2026.5.20-beta.1",
          }),
        ]);
        expect(notes).toContain("Removed stale local bundled plugin install record");
      } else {
        expect(notes).toContain("Local bundled plugin install records shadow bundled plugins");
        expect(notes).toContain("discord");
        expect(notes).toContain(staleDir);
        expect(persisted.installRecords).toHaveProperty("discord");
      }
    },
  );

  it("removes stale managed npm packages from the package lock during repair", async () => {
    const { stateDir, managed, params } = createBundledNpmFixture({ packageLock: true });
    await writePersistedInstalledPluginIndex(createCurrentIndex(), { stateDir });

    await maybeRepairPluginRegistryState({
      ...params,
      prompter: { shouldRepair: true },
    });

    const packageLock = JSON.parse(
      fs.readFileSync(path.join(managed.npmRoot, "package-lock.json"), "utf8"),
    );
    expect(packageLock.packages[""].dependencies).toEqual({ "other-plugin": "1.0.0" });
    expect(packageLock.packages).not.toHaveProperty("node_modules/@openclaw/bundled-demo");
    expect(packageLock.dependencies).not.toHaveProperty("@openclaw/bundled-demo");
    expect(packageLock.dependencies).toHaveProperty("other-plugin");
  });

  it.each([false, true])(
    "handles managed npm openclaw peer links with repair=%s",
    async (shouldRepair) => {
      const { stateDir, managed } = await createManagedNpmPeerLinkFixture();

      await maybeRepairPluginRegistryState({
        stateDir,
        env: hermeticEnv(),
        config: {},
        prompter: { shouldRepair },
      });

      const linkPath = path.join(managed.packageDir, "node_modules", "openclaw");
      const notes = vi.mocked(note).mock.calls.join("\n");
      if (shouldRepair) {
        expect(fs.lstatSync(linkPath).isSymbolicLink()).toBe(true);
        expect(fs.realpathSync(linkPath)).toBe(fs.realpathSync(process.cwd()));
        expect(notes).toContain("Repaired OpenClaw host peer link");
      } else {
        expect(notes).toContain("Managed npm OpenClaw host peer links need repair");
        expect(notes).toContain("codex-plugin");
        expect(notes).toContain("openclaw doctor --fix");
        expect(fs.existsSync(linkPath)).toBe(false);
      }
    },
  );

  it("reports an unreadable managed npm package without aborting doctor", async () => {
    const stateDir = makeTempDir();
    const managed = managedFixture({
      stateDir,
      id: "broken",
      packageName: "broken-plugin",
      version: "2026.5.3",
    });
    fs.writeFileSync(path.join(managed.packageDir, "package.json"), "{", "utf8");
    await managed.persistIndex();

    await expect(
      maybeRepairPluginRegistryState({
        stateDir,
        env: hermeticEnv(),
        config: {},
        prompter: { shouldRepair: false },
      }),
    ).resolves.toEqual({ config: {} });

    const notes = vi.mocked(note).mock.calls.join("\n");
    expect(notes).toContain("Managed npm plugin packages could not be inspected");
    expect(notes).toContain("broken-plugin");
  });

  it("preserves payload and record state for a non-bundled external plugin", async () => {
    const stateDir = makeTempDir();
    const packageName = "@openclaw/external-demo";
    const version = "2026.5.2";
    const { packageDir, persistIndex } = managedFixture({
      stateDir,
      id: "external-demo",
      packageName,
      version,
    });
    const initialIndex = await persistIndex();

    const result = maybeRepairStaleManagedNpmBundledPlugins({
      stateDir,
      candidates: [],
      env: hermeticEnv(),
      config: {
        plugins: {
          allow: ["external-demo"],
          entries: { "external-demo": { enabled: true } },
        },
      },
      prompter: { shouldRepair: true },
    });

    expect(result).toBeNull();
    expect(fs.existsSync(packageDir)).toBe(true);
    expect((await readRequiredPersistedInstalledPluginIndex(stateDir)).installRecords).toEqual(
      initialIndex.installRecords,
    );
  });
});

describe("doctor official plugin provenance", () => {
  const pluginId = "diagnostics-otel";
  const packageName = "@openclaw/diagnostics-otel";
  const legacyRecord: PluginInstallRecord = {
    source: "clawhub",
    spec: `clawhub:${packageName}@2026.7.2`,
  };

  async function createProvenanceFixture(record = legacyRecord) {
    const stateDir = makeTempDir();
    const installRecords = { [pluginId]: record };
    await writePersistedInstalledPluginIndex(
      { ...createCurrentIndex(), installRecords },
      { stateDir },
    );
    return {
      stateDir,
      installRecords,
      params: { stateDir, candidates: [], env: hermeticEnv(), config: {} },
    };
  }

  it("persists missing ClawHub authority from a proven official record", async () => {
    const { stateDir, params } = await createProvenanceFixture();
    expect(
      isTrustedOfficialPluginInstallRecord({ pluginId, packageName, record: legacyRecord }),
    ).toBe(false);

    await maybeRepairPluginRegistryState({ ...params, prompter: { shouldRepair: true } });

    const persisted = await readRequiredPersistedInstalledPluginIndex(stateDir);
    const record = persisted.installRecords[pluginId]!;
    expect(record).toEqual({
      ...legacyRecord,
      clawhubUrl: "https://clawhub.ai",
      clawhubChannel: "official",
    });
    expect(isTrustedOfficialPluginInstallRecord({ pluginId, packageName, record })).toBe(true);

    await maybeRepairPluginRegistryState({ ...params, prompter: { shouldRepair: true } });
    expect((await readRequiredPersistedInstalledPluginIndex(stateDir)).installRecords).toEqual(
      persisted.installRecords,
    );
  });

  it.each([
    { name: "path source", record: { ...legacyRecord, source: "path" } },
    { name: "local source path", record: { ...legacyRecord, sourcePath: "/tmp/local-plugin" } },
    { name: "missing URL only", record: { ...legacyRecord, clawhubChannel: "official" } },
    { name: "missing channel only", record: { ...legacyRecord, clawhubUrl: "https://clawhub.ai" } },
    { name: "custom host", record: { ...legacyRecord, clawhubUrl: "https://example.invalid" } },
    { name: "community channel", record: { ...legacyRecord, clawhubChannel: "community" } },
    { name: "conflicting identity", record: { ...legacyRecord, resolvedName: "@vendor/acpx" } },
    {
      name: "npm-only catalog identity",
      record: { source: "clawhub", spec: "clawhub:@openclaw/acpx" },
    },
    { name: "unlisted spec", record: { source: "clawhub", spec: "clawhub:@vendor/acpx" } },
  ] satisfies Array<{ name: string; record: PluginInstallRecord }>)(
    "preserves unproven $name for reinstall instead of inventing authority",
    async ({ record }) => {
      const { stateDir, installRecords, params } = await createProvenanceFixture(record);
      await maybeRepairPluginRegistryState({ ...params, prompter: { shouldRepair: true } });
      expect((await readRequiredPersistedInstalledPluginIndex(stateDir)).installRecords).toEqual(
        installRecords,
      );
    },
  );

  it("leaves legacy authority untouched without repair", async () => {
    const { stateDir, installRecords, params } = await createProvenanceFixture();
    await maybeRepairPluginRegistryState({ ...params, prompter: { shouldRepair: false } });
    expect((await readRequiredPersistedInstalledPluginIndex(stateDir)).installRecords).toEqual(
      installRecords,
    );
  });
});
