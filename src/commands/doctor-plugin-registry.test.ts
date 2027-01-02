import fs from "node:fs";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { note } from "../../packages/terminal-core/src/note.js";
import { applyCliProfileEnv, parseCliProfileArgs } from "../cli/profile.js";
import { resolveStateDir } from "../config/paths.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import { loadGlobalRuntimeDotEnvFiles } from "../infra/dotenv-global.js";
import * as pluginInstall from "../plugins/install.js";
import { writePersistedInstalledPluginIndex } from "../plugins/installed-plugin-index-store-write.js";
import { resolveInstalledPluginIndexStorePath } from "../plugins/installed-plugin-index-store.js";
import { markRetainedManagedNpmInstall } from "../plugins/managed-npm-retention.js";
import { isTrustedOfficialPluginInstallRecord } from "../plugins/official-external-install-records.js";
import * as stateDbReadOnly from "../state/openclaw-state-db-readonly.js";
import { runOpenClawStateWriteTransaction } from "../state/openclaw-state-db.js";
import { withEnvAsync } from "../test-utils/env.js";
import { useStateDatabaseTempDirs } from "../test-utils/state-database-temp-dirs.js";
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

const tempDirs = useStateDatabaseTempDirs();

afterEach(() => {
  vi.mocked(note).mockReset();
});

function makeTempDir() {
  return tempDirs.make("openclaw-doctor-plugin-registry-");
}

function managedFixture(options: Parameters<typeof createManagedNpmPlugin>[0]) {
  const managed = createManagedNpmPlugin(options);
  const { stateDir, id: pluginId, packageName, version } = options;
  return {
    ...managed,
    persistIndex: async (recordId = pluginId) => {
      const index = createCurrentIndexWithNpmRecord({
        pluginId: recordId,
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
  options: { version?: string; packageLock?: boolean; json5Manifest?: boolean } = {},
) {
  const stateDir = makeTempDir();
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
      "// JSON5\n{ id: 'bundled-demo', configSchema: { type: 'object' }, }\n",
    );
  }
  return {
    stateDir,
    bundledDir,
    managed,
    params: bundledParams(stateDir, bundledDir, "bundled-demo", "2026.5.3"),
  };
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

  it("maps stale managed npm bundled plugin shadows with JSON5 manifests to structured findings", async () => {
    const { stateDir, managed, params } = createBundledNpmFixture({ json5Manifest: true });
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

  it.each([
    [{ OPENCLAW_PROFILE: undefined, OPENCLAW_CONTAINER_HINT: undefined }, "openclaw doctor --fix"],
    [
      { OPENCLAW_PROFILE: "default", OPENCLAW_CONTAINER_HINT: undefined },
      "openclaw --profile default doctor --fix",
    ],
    [
      { OPENCLAW_PROFILE: "work", OPENCLAW_CONTAINER_HINT: undefined },
      "openclaw --profile work doctor --fix",
    ],
    [
      { OPENCLAW_PROFILE: "work", OPENCLAW_CONTAINER_HINT: "demo", OPENCLAW_STATE_DIR: "custom" },
      "openclaw --container demo doctor --fix",
    ],
    [
      {
        OPENCLAW_PROFILE: "work",
        OPENCLAW_CONTAINER_HINT: undefined,
        OPENCLAW_CONFIG_PATH: "custom.json",
      },
      "openclaw doctor --fix with OPENCLAW_PROFILE=work",
    ],
  ])("scopes every repair hint to the active CLI context for %j", async (env, command) => {
    const routing = { OPENCLAW_STATE_DIR: undefined, OPENCLAW_CONFIG_PATH: undefined };
    await withEnvAsync({ ...routing, ...env }, async () => {
      const issues = [
        { kind: "registry-missing-or-stale", path: "/tmp/state" },
        {
          kind: "stale-managed-npm-bundled-plugin",
          pluginId: "demo",
          packageName: "@openclaw/demo",
          packageDir: "/tmp/demo",
          npmRoot: "/tmp",
        },
        {
          kind: "stale-local-bundled-plugin-install-record",
          pluginId: "discord",
          stalePath: "/tmp/discord",
        },
        {
          kind: "managed-npm-openclaw-peer-link",
          packageName: "@openclaw/demo",
          packageDir: "/tmp/demo",
          reason: "broken",
        },
        {
          kind: "registered-npm-openclaw-host-link",
          packageName: "@openclaw/demo",
          packageDir: "/tmp/demo",
          reason: "broken",
        },
        {
          kind: "stale-managed-npm-install-generation",
          pluginId: "demo",
          packageDir: "/tmp/demo",
        },
      ] satisfies Array<Parameters<typeof pluginRegistryIssueToHealthFinding>[0]>;
      for (const issue of issues) {
        expect(pluginRegistryIssueToHealthFinding(issue).fixHint).toContain(`Run ${command}`);
      }
      const unreadable = pluginRegistryIssueToHealthFinding({
        kind: "registered-npm-package-unreadable",
        packageDir: "/tmp/demo",
        reason: "unreadable",
      });
      expect(unreadable.fixHint).toContain(`then run ${command.replace(" --fix", "")} again.`);
    });
  });

  it("replays the inherited profile hint against only the registry reported by Doctor", async () => {
    const home = makeTempDir();
    const profileDir = path.join(home, ".openclaw-work");
    const stateDir = path.join(home, "work-state");
    await writePersistedInstalledPluginIndex(createCurrentIndex(), { stateDir: profileDir });
    const original = await readRequiredPersistedInstalledPluginIndex(profileDir);
    fs.writeFileSync(path.join(profileDir, ".env"), `OPENCLAW_STATE_DIR='${stateDir}'`);
    runOpenClawStateWriteTransaction(
      ({ db }) => {
        db.prepare(
          "INSERT INTO config_machine_state (state_key, value_json, updated_at_ms) VALUES ('plugins.installedIndex', ?, 1)",
        ).run(JSON.stringify({ revision: 1, index: { installRecords: {} } }));
      },
      { env: hermeticEnv({ OPENCLAW_STATE_DIR: stateDir }) },
    );

    const invocation = (command: string) => {
      const env = hermeticEnv({ OPENCLAW_HOME: home, OPENCLAW_PROFILE: "work" });
      const parsed = parseCliProfileArgs(["node", ...command.split(" ")]);
      if (!parsed.ok) {
        throw new Error(parsed.error);
      }
      if (parsed.profile) {
        applyCliProfileEnv({ profile: parsed.profile, env });
      }
      loadGlobalRuntimeDotEnvFiles({ env, stateEnvPath: path.join(resolveStateDir(env), ".env") });
      return {
        env,
        candidates: [],
        config: {},
        prompter: { shouldRepair: parsed.argv.includes("--fix") },
      };
    };
    const lint = invocation("openclaw doctor --lint");
    const issues = await detectPluginRegistryHealthIssues(lint);
    const issue = expectDefined(
      issues.find((item) => item.kind === "registry-missing-or-stale"),
      "stale registry",
    );
    expect(issue.path).toBe(resolveInstalledPluginIndexStorePath({ stateDir }));
    const hint = await withEnvAsync(
      { ...lint.env, OPENCLAW_CONTAINER_HINT: undefined },
      async () => pluginRegistryIssueToHealthFinding(issue).fixHint,
    );
    const command = expectDefined(hint?.match(/^Run (openclaw .*?--fix)/)?.[1], "repair command");
    await maybeRepairPluginRegistryState(invocation(command));
    expect(await readRequiredPersistedInstalledPluginIndex(profileDir)).toEqual(original);
    expect((await readRequiredPersistedInstalledPluginIndex(stateDir)).refreshReason).toBe(
      "migration",
    );
    expect(hint).toContain("OPENCLAW_PROFILE=work");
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
      json5Manifest: true,
    });
    const npmRecord = (pluginId: string) =>
      createCurrentIndexWithNpmRecord({
        pluginId,
        packageName: "@openclaw/bundled-demo",
        packageDir: managed.packageDir,
        version: "2026.5.2",
      }).installRecords;
    const installRecords = {
      ...npmRecord("bundled-demo"),
      ...npmRecord("@openclaw/bundled-demo"),
    };
    await writePersistedInstalledPluginIndex(createCurrentIndex(installRecords), { stateDir });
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

  it("removes a JSON5 shadow together with the record stored under its npm name", async () => {
    const { stateDir, managed, params } = createBundledNpmFixture({ json5Manifest: true });
    await managed.persistIndex("@openclaw/bundled-demo");

    await maybeRepairPluginRegistryState({ ...params, prompter: { shouldRepair: true } });

    expect(fs.existsSync(managed.packageDir)).toBe(false);
    expect((await readRequiredPersistedInstalledPluginIndex(stateDir)).installRecords).toEqual({});
  });

  it.each<{
    name: string;
    kept: boolean;
    installPath: (fixture: ReturnType<typeof createBundledNpmFixture>) => string | undefined;
  }>([
    {
      name: "keeps a same-id record at a separate install",
      kept: true,
      installPath: ({ stateDir }) => {
        const installDir = path.join(stateDir, "separate");
        fs.mkdirSync(installDir);
        return installDir;
      },
    },
    {
      name: "keeps a same-id record whose path cannot be inspected",
      kept: true,
      installPath: ({ stateDir }) => {
        const loop = path.join(stateDir, "loop");
        fs.symlinkSync(loop, loop, "junction");
        return loop;
      },
    },
    {
      name: "removes a same-id record that links to the shadow",
      kept: false,
      installPath: ({ stateDir, managed }) => {
        const alias = path.join(stateDir, "alias");
        fs.symlinkSync(managed.packageDir, alias, "junction");
        return alias;
      },
    },
    {
      name: "removes a same-id record whose path was already missing",
      kept: false,
      installPath: ({ stateDir }) => path.join(stateDir, "gone"),
    },
    {
      name: "removes a same-id record without a path",
      kept: false,
      installPath: () => undefined,
    },
  ])("$name during stale bundled repair", async ({ kept, installPath }) => {
    const fixture = createBundledNpmFixture();
    const { stateDir, managed, params } = fixture;
    const record: PluginInstallRecord = { source: "path", installPath: installPath(fixture) };
    const unrelatedRecord: PluginInstallRecord = {
      source: "path",
      installPath: path.join(stateDir, "other-gone"),
    };
    await writePersistedInstalledPluginIndex(
      createCurrentIndex({ "bundled-demo": record, "other-demo": unrelatedRecord }),
      { stateDir },
    );

    await maybeRepairPluginRegistryState({ ...params, prompter: { shouldRepair: true } });

    expect(fs.existsSync(managed.packageDir)).toBe(false);
    expect((await readRequiredPersistedInstalledPluginIndex(stateDir)).installRecords).toEqual({
      ...(kept ? { "bundled-demo": record } : {}),
      "other-demo": unrelatedRecord,
    });
  });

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

      await withEnvAsync({ OPENCLAW_PROFILE: undefined, OPENCLAW_CONTAINER_HINT: undefined }, () =>
        maybeRepairPluginRegistryState({
          stateDir,
          env: hermeticEnv(),
          config: {},
          prompter: { shouldRepair },
        }),
      );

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
