import fs from "node:fs";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { afterAll, afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { awaitGateBeforeSettlement, withinTest } from "../../test/helpers/promise.js";
import { handlePluginsCommand } from "../auto-reply/reply/commands-plugins.js";
import { buildPluginsCommandParams } from "../auto-reply/reply/commands.test-harness.js";
import { runPluginsDoctorCommand } from "../cli/plugins-cli.runtime.js";
import { runPluginsInspectCommand } from "../cli/plugins-inspect-command.js";
import type {
  PluginAcceptedDeclaredSurface,
  PluginInstallRecord,
} from "../config/types.plugins.js";
import { computeDeclaredSurfaceHash } from "./declared-surface-hash.js";
import { readConfigFileSnapshotForWrite, writeConfigFile } from "../config/config.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { defaultRuntime } from "../runtime.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
} from "../state/openclaw-state-db.js";
import { withEnvAsync } from "../test-utils/env.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { setGatewayPluginMetadataSnapshot } from "./current-plugin-metadata-snapshot.js";
import { getGatewayPluginMetadataSnapshot } from "./current-plugin-metadata-state.js";
import { selectInstallMutationWriteOptions } from "./install-config-mutation.js";
import { persistPluginInstall } from "./install-persistence.js";
import { refreshPersistedInstalledPluginIndex } from "./installed-plugin-index-store-write.js";
import { readPersistedInstalledPluginIndexInstallRecordsAsync } from "./installed-plugin-index-records.js";
import { readPersistedInstalledPluginIndex } from "./installed-plugin-index-store.js";
import { writeFixtureJson as writeJson } from "./loader-fixture-builders.test-support.js";
import { loadAndActivateRootPluginRegistry, loadPluginRegistryHandle } from "./loader.js";
import {
  cleanupPluginLoaderFixturesForTest,
  makePluginLoaderTempDir,
  resetPluginLoaderTestStateForTest,
  useNoBundledPlugins,
  writePlugin,
} from "./loader.test-fixtures.js";
import { mutateManagedPluginEnabled } from "./management-mutations.js";
import { withPluginLifecycleLease } from "./plugin-lifecycle-lease.js";
import { clearPluginMetadataLifecycleCaches } from "./plugin-metadata-lifecycle.js";
import { loadPluginMetadataSnapshot } from "./plugin-metadata-snapshot.js";
import { createInspectionFixture } from "./registry-inspection.test-helpers.js";
import {
  capturePluginRegistryLifecycleEpoch,
  capturePluginRegistryLifecycleSignal,
} from "./registry-lifecycle.js";
import { disposePluginRegistryInstances, getActivePluginRegistry } from "./runtime.js";
import { withPluginRuntimeRegistryScope } from "./runtime/gateway-request-scope.js";
import * as statusSnapshot from "./status-snapshot.js";
import {
  withPluginDiagnosticsReportForInspection,
  withPluginDiagnosticsReport,
  buildPluginInspectReport,
  buildPluginSnapshotReport,
} from "./status.js";
import { createDiagnosticsFixture } from "./status.runtime-inspection.test-helpers.js";
import type { OpenClawPluginApi } from "./types.js";

function stateEnv(stateDir: string) {
  return {
    OPENCLAW_HOME: stateDir,
    OPENCLAW_STATE_DIR: stateDir,
    OPENCLAW_CONFIG_PATH: path.join(stateDir, "openclaw.json"),
  };
}

function writePackage(
  dir: string,
  id: string,
  manifest: Record<string, unknown>,
  entries: Record<string, string> = { "index.cjs": "module.exports = { register() {} };\n" },
) {
  fs.mkdirSync(dir, { recursive: true });
  writeJson(dir, "package.json", {
    name: id,
    version: manifest.version ?? "1.0.0",
    openclaw: {
      extensions: Object.keys(entries).map((entry) => `./${entry}`),
    },
  });
  writeJson(dir, "openclaw.plugin.json", { id, configSchema: { type: "object" }, ...manifest });
  for (const [file, body] of Object.entries(entries)) {
    fs.writeFileSync(path.join(dir, file), body);
  }
}

type PreparedInstall = Awaited<ReturnType<typeof readConfigFileSnapshotForWrite>>;

function installSnapshot({ snapshot, writeOptions }: PreparedInstall, source = false) {
  return {
    config: source ? snapshot.sourceConfig : snapshot.config,
    baseHash: snapshot.hash ?? undefined,
    writeOptions: source ? selectInstallMutationWriteOptions(writeOptions) : writeOptions,
  };
}

async function withInstallState(run: (stateDir: string, configPath: string) => Promise<void>) {
  const stateDir = makePluginLoaderTempDir();
  return withEnvAsync(stateEnv(stateDir), async () => {
    useNoBundledPlugins();
    await writeConfigFile({});
    await run(stateDir, path.join(stateDir, "openclaw.json"));
  });
}

async function withInstallLease(
  run: (prepared: PreparedInstall, stateDir: string, configPath: string) => Promise<void>,
) {
  await withInstallState((stateDir, configPath) =>
    withPluginLifecycleLease({}, async () => {
      const prepared = await readConfigFileSnapshotForWrite();
      loadPluginMetadataSnapshot({ allowCurrent: false, config: prepared.snapshot.config });
      await run(prepared, stateDir, configPath);
    }),
  );
}

describe("plugin runtime inspection", () => {
  afterEach(async () => {
    await closeOpenClawStateDatabaseAsync();
    clearPluginMetadataLifecycleCaches();
    resetPluginLoaderTestStateForTest();
    closeOpenClawStateDatabaseForTest();
  });

  afterAll(async () => {
    await closeOpenClawStateDatabaseAsync();
    cleanupPluginLoaderFixturesForTest();
  });

  it.for([false, true])(
    "awaits doctor inspection disposal while the active native registration stays usable (disposal failure: %s)",
    async (disposalFailure, { signal: testSignal }) => {
      const stateDir = makePluginLoaderTempDir();
      const previousExitCode = process.exitCode;
      const output: string[] = [];
      const writeStdout = vi.spyOn(defaultRuntime, "writeStdout").mockImplementation((value) => {
        output.push(value);
      });
      const fixture = createInspectionFixture({ pauseDisposal: true, disposalFailure });
      const { connections, disposalStarted: started, finishDisposal: finish } = fixture.state;
      let command: Promise<void> | undefined;
      let settlement: Promise<void> | undefined;
      try {
        await withEnvAsync(stateEnv(stateDir), async () => {
          useNoBundledPlugins();
          const config = {
            agents: {
              defaults: { systemAgent: { agentId: "main" } },
              entries: { main: { workspace: stateDir } },
            },
            plugins: fixture.config.plugins,
          };
          fs.writeFileSync(path.join(stateDir, "openclaw.json"), "{}");
          await writeConfigFile(config);
          const active = await loadAndActivateRootPluginRegistry({
            config,
            workspaceDir: stateDir,
            cache: false,
          });
          const epoch = capturePluginRegistryLifecycleEpoch(active);
          const signal = capturePluginRegistryLifecycleSignal(active, epoch);
          expect(epoch).toBeDefined();
          const activeConnection = connections[0];
          const readActive = () => activeConnection?.database.prepare("SELECT 42 AS value").get();
          const expectActive = () => {
            expect(readActive()).toEqual({ value: 42 });
            expect(getActivePluginRegistry()).toBe(active);
            expect(capturePluginRegistryLifecycleEpoch(active)).toBe(epoch);
            expect(signal?.aborted).toBe(false);
          };
          expectActive();
          let replied = false;
          process.exitCode = 7;
          command = withPluginRuntimeRegistryScope(active, () =>
            runPluginsDoctorCommand({ json: true }),
          );
          settlement = command.then(
            () => {
              replied = true;
            },
            () => {
              replied = true;
            },
          );
          await withinTest(
            awaitGateBeforeSettlement(
              started.promise,
              command,
              "Doctor skipped inspection disposal",
            ),
            testSignal,
          );
          expect(connections).toHaveLength(2);
          const inspection = connections[1];
          expect(inspection).toMatchObject({ disposals: 1, database: { isOpen: true } });
          expect(inspection?.database.prepare("SELECT 42 AS value").get()).toEqual({ value: 42 });
          expect(replied).toBe(false);
          expect(output).toEqual([]);
          expect(process.exitCode).toBe(7);
          expectActive();
          finish.resolve();
          if (disposalFailure) {
            await expect(command).rejects.toBeInstanceOf(AggregateError);
            await expect(command).rejects.toMatchObject({
              errors: [
                expect.objectContaining({
                  cause: expect.objectContaining({ message: "fixture disposal failed" }),
                }),
              ],
            });
            expect(output).toEqual([]);
            expect(process.exitCode).toBe(7);
          } else {
            await command;
            expect(output).toHaveLength(1);
            expect(process.exitCode, output.join("\n")).toBe(0);
            expect(JSON.parse(output[0] ?? "")).toMatchObject({
              ok: true,
              pluginErrors: [],
              diagnostics: [],
              configurationWarnings: [],
            });
          }
          expect(inspection).toMatchObject({ disposals: 1, database: { isOpen: false } });
          expect(activeConnection?.disposals).toBe(0);
          expect(connections.map((connection) => connection.cleanups)).toEqual([0, 0]);
          expectActive();
        });
      } finally {
        finish.resolve();
        try {
          await settlement;
        } finally {
          await fixture.cleanup();
          writeStdout.mockRestore();
          process.exitCode = previousExitCode;
        }
      }
    },
  );

  it.for([
    "all",
    "single",
    "disposal-error",
    "projection-error",
    "serialization-and-disposal-error",
  ] as const)("keeps native inspection custody through %s", async (mode, { signal }) => {
    const stateDir = makePluginLoaderTempDir();
    const commandMode = mode === "all" || mode === "single" || mode === "disposal-error";
    const fixture = createInspectionFixture({
      contextEngine: true,
      pauseDisposal: commandMode,
      disposalFailure: mode === "disposal-error" || mode === "serialization-and-disposal-error",
    });
    let settlement: Promise<void> | undefined;
    const { plugin, config } = fixture;
    const output: string[] = [];
    const writeStdout = vi.spyOn(defaultRuntime, "writeStdout").mockImplementation((value) => {
      expect(fixture.connection().database.isOpen).toBe(false);
      output.push(value);
    });
    const projectionError = new Error("fixture report projection failed");
    const projection = vi.spyOn(statusSnapshot, "projectPluginInstallHealth");
    try {
      await withEnvAsync(stateEnv(stateDir), async () => {
        useNoBundledPlugins();
        await writeConfigFile(config);
        const active = getActivePluginRegistry();
        if (!commandMode) {
          if (mode.startsWith("projection")) {
            projection.mockImplementation(() => {
              throw projectionError;
            });
          }
          const inspection = withPluginDiagnosticsReportForInspection(
            { config, runtimeInspection: true },
            (report) => {
              expect(report.plugins[0]?.id).toBe(plugin.id);
              expect(fixture.connection().database.prepare("SELECT 42 AS value").get()).toEqual({
                value: 42,
              });
              return JSON.stringify({
                toJSON() {
                  throw projectionError;
                },
              });
            },
          );
          if (!mode.includes("and-disposal")) {
            await expect(inspection).rejects.toBe(projectionError);
          } else {
            await expect(inspection).rejects.toMatchObject({
              errors: [projectionError, expect.any(AggregateError)],
            });
          }
        } else {
          let completed = false;
          const command = runPluginsInspectCommand(mode === "single" ? plugin.id : undefined, {
            all: mode !== "single",
            runtime: true,
            json: true,
          });
          settlement = command.then(
            () => {
              completed = true;
            },
            () => {
              completed = true;
            },
          );
          await withinTest(
            awaitGateBeforeSettlement(
              fixture.state.disposalStarted.promise,
              command,
              "Inspect skipped inspection disposal",
            ),
            signal,
          );
          expect(fixture.state.connections).toHaveLength(1);
          expect(fixture.connection()).toMatchObject({ disposals: 1, database: { isOpen: true } });
          expect(fixture.connection().database.prepare("SELECT 42 AS value").get()).toEqual({
            value: 42,
          });
          expect(completed).toBe(false);
          expect(output).toEqual([]);
          fixture.state.finishDisposal.resolve();
          if (mode === "disposal-error") {
            await expect(command).rejects.toBeInstanceOf(AggregateError);
            await expect(command).rejects.toMatchObject({
              errors: [
                expect.objectContaining({
                  cause: expect.objectContaining({ message: "fixture disposal failed" }),
                }),
              ],
            });
            expect(output).toEqual([]);
          } else {
            await command;
            expect(output).toHaveLength(1);
            const parsed = JSON.parse(output[0] ?? "");
            if (mode === "all") {
              expect(parsed).toHaveLength(1);
            }
            expect(mode === "all" ? parsed[0] : parsed).toMatchObject({
              plugin: { id: plugin.id, contextEngineIds: [plugin.id] },
            });
          }
        }
        expect(getActivePluginRegistry()).toBe(active);
        expect(fixture.connection()).toMatchObject({ disposals: 1, cleanups: 0 });
        expect(fixture.connection().database.isOpen).toBe(false);
        expect(fixture.state.factoryCalls).toBe(0);
      });
    } finally {
      fixture.state.finishDisposal.resolve();
      await settlement;
      projection.mockRestore();
      writeStdout.mockRestore();
      await fixture.cleanup();
    }
  });

  it.each([
    { source: "bundled", runtimeKind: undefined },
    { source: "config", runtimeKind: "memory" },
  ] as const)(
    "enables a $source plugin without manifest kind (runtime kind: $runtimeKind)",
    async ({ source, runtimeKind }) => {
      const stateDir = makePluginLoaderTempDir();
      const bundledDir = makePluginLoaderTempDir();
      const pluginId = "policy-candidate";
      const imported = path.join(stateDir, "runtime-imported");
      const plugin = writePlugin({
        id: pluginId,
        dir: path.join(bundledDir, pluginId),
        filename: "index.cjs",
        body: `require("node:fs").writeFileSync(${JSON.stringify(imported)}, "imported"); module.exports = { id: ${JSON.stringify(pluginId)}, kind: ${JSON.stringify(runtimeKind)}, register() {} };`,
      });
      await withEnvAsync(
        {
          OPENCLAW_STATE_DIR: stateDir,
          OPENCLAW_CONFIG_PATH: path.join(stateDir, "openclaw.json"),
          OPENCLAW_BUNDLED_PLUGINS_DIR: bundledDir,
          OPENCLAW_DISABLE_BUNDLED_PLUGINS: source === "bundled" ? undefined : "1",
        },
        async () => {
          await writeConfigFile({
            plugins: {
              ...(source === "config" ? { load: { paths: [plugin.file] }, allow: [pluginId] } : {}),
              entries: { [pluginId]: { enabled: false } },
            },
          });
          const bootConfig = { plugins: { enabled: false } };
          const boot = loadPluginMetadataSnapshot({ config: bootConfig, env: process.env });
          setGatewayPluginMetadataSnapshot(boot, { config: bootConfig, env: process.env });
          const activeRegistry = getActivePluginRegistry();
          const result = await mutateManagedPluginEnabled({
            pluginId,
            enabled: true,
            caller: "cli",
          });
          expect(result.status).toBe("committed");
          expect(getGatewayPluginMetadataSnapshot()).toBe(boot);
          expect(getActivePluginRegistry()).toBe(activeRegistry);
          const { snapshot } = await readConfigFileSnapshotForWrite();
          expect(snapshot.sourceConfig.plugins?.entries?.[pluginId]?.enabled).toBe(true);
          expect(snapshot.sourceConfig.plugins?.slots?.memory).toBe(
            runtimeKind ? pluginId : undefined,
          );
          expect(fs.existsSync(imported)).toBe(source !== "bundled");
        },
      );
    },
  );

  it.each([
    ["marketplace", "memory", true, ["memory"]],
    ["npm", ["memory", "context-engine"], true, ["memory", "contextEngine"]],
    ["npm", undefined, true, ["contextEngine"]],
    ["npm", "memory", false, []],
  ] as const)(
    "persists first-install slots for %s (%j, enabled: %s)",
    async (source, kind, enable, slots) => {
      await withInstallLease(async (prepared, stateDir, configPath) => {
        const pluginId = "first-slot-candidate";
        const pluginDir =
          source === "npm"
            ? path.join(stateDir, "npm", "projects", pluginId, "node_modules", pluginId)
            : path.join(stateDir, "extensions", pluginId);
        writePackage(
          pluginDir,
          pluginId,
          { kind },
          {
            "index.cjs": `module.exports = { id: ${JSON.stringify(pluginId)}, kind: ${JSON.stringify(kind ?? "context-engine")}, register() { require("node:fs").writeFileSync(${JSON.stringify(path.join(pluginDir, "registered"))}, "registered"); } };\n`,
          },
        );

        await persistPluginInstall({
          snapshot: installSnapshot(prepared),
          pluginId,
          install: { source, installPath: pluginDir, version: "1.0.0" },
          enable,
        });
        expect(fs.existsSync(path.join(pluginDir, "registered"))).toBe(false);

        const expectedSlots = slots.length
          ? Object.fromEntries(slots.map((slot) => [slot, pluginId]))
          : undefined;
        const persisted = JSON.parse(fs.readFileSync(configPath, "utf8"));
        expect(persisted.plugins?.slots).toEqual(expectedSlots);
        expect(persisted.plugins?.load?.paths).toBeUndefined();
        expect(
          (await readPersistedInstalledPluginIndexInstallRecordsAsync())?.[pluginId],
        ).toMatchObject({
          source,
          installPath: pluginDir,
        });
      });
    },
  );

  it("uses replaced package metadata while preserving its old snapshot when config is required", async () => {
    await withInstallState(async (stateDir, configPath) => {
      const pluginId = "same-path-candidate";
      const pluginDir = path.join(stateDir, "extensions", pluginId);
      const writeVersion = (version: "1.0.0" | "2.0.0") => {
        writePackage(pluginDir, pluginId, {
          version,
          kind: version === "1.0.0" ? "context-engine" : ["context-engine", "memory"],
          configSchema:
            version === "2.0.0"
              ? { type: "object", properties: { token: { type: "string" } }, required: ["token"] }
              : { type: "object" },
        });
      };
      const persistVersion = (version: string, prepared: PreparedInstall) =>
        persistPluginInstall({
          snapshot: installSnapshot(prepared, true),
          pluginId,
          install: { source: "path", installPath: pluginDir, version },
        });

      writeVersion("1.0.0");
      await withPluginLifecycleLease({}, async () => {
        await persistVersion("1.0.0", await readConfigFileSnapshotForWrite());
      });
      const before = await withPluginLifecycleLease({}, async () => {
        const prepared = await readConfigFileSnapshotForWrite();
        const retainedSnapshot = loadPluginMetadataSnapshot({
          allowCurrent: false,
          config: prepared.snapshot.sourceConfig,
        });
        expect(prepared.snapshot.sourceConfig.plugins?.slots?.contextEngine).toBe(pluginId);

        writeVersion("2.0.0");
        await persistVersion("2.0.0", prepared);
        return retainedSnapshot;
      });
      const persisted = JSON.parse(fs.readFileSync(configPath, "utf8"));
      expect(persisted.plugins.entries[pluginId].enabled).toBe(false);
      expect(persisted.plugins.slots?.memory).toBeUndefined();
      const index = await readPersistedInstalledPluginIndex();
      expect(index?.installRecords[pluginId]).toMatchObject({
        installPath: pluginDir,
        version: "2.0.0",
      });
      expect(index?.plugins.find((plugin) => plugin.pluginId === pluginId)).toMatchObject({
        packageVersion: "2.0.0",
        enabled: false,
        startup: { memory: true },
      });
      expect(before.byPluginId.get(pluginId)).toMatchObject({
        version: "1.0.0",
        kind: "context-engine",
      });
      expect(before.byPluginId.get(pluginId)?.configSchema).toEqual({ type: "object" });
    });
  });

  it.each(["during-import", "between-entries"] as const)(
    "rechecks install authority when it closes %s",
    async (closedAt) => {
      await withInstallLease(async (prepared, stateDir, configPath) => {
        const previousConfig = fs.readFileSync(configPath, "utf8");
        const pluginId = "slot-authority-candidate";
        const pluginDir = path.join(stateDir, "npm/projects", pluginId, "node_modules", pluginId);
        const entries = Object.fromEntries(
          [
            ["first", "memory"],
            ["second", "context-engine"],
          ].map(([entry, kind]) => [
            `${entry}.cjs`,
            `require("node:fs").writeFileSync(${JSON.stringify(path.join(stateDir, `${entry}.txt`))}, "imported");
module.exports = { id: ${JSON.stringify(`${pluginId}/${entry}`)}, kind: ${JSON.stringify(kind)}, register() {} };
`,
          ]),
        );
        writePackage(pluginDir, pluginId, {}, entries);
        let authorityActive = true;

        await expect(
          persistPluginInstall({
            snapshot: installSnapshot(prepared),
            pluginId,
            install: { source: "npm", installPath: pluginDir, version: "1.0.0" },
            beforePersistentApply() {
              if (
                !authorityActive ||
                (closedAt === "between-entries" && fs.existsSync(path.join(stateDir, "first.txt")))
              ) {
                throw new Error("install authority closed");
              }
              if (closedAt === "during-import") {
                queueMicrotask(() => {
                  authorityActive = false;
                });
              }
            },
          }),
        ).rejects.toThrow("install authority closed");

        expect(fs.existsSync(path.join(stateDir, "first.txt"))).toBe(
          closedAt === "between-entries",
        );
        expect(fs.existsSync(path.join(stateDir, "second.txt"))).toBe(false);
        expect(fs.readFileSync(configPath, "utf8")).toBe(previousConfig);
        expect(
          (await readPersistedInstalledPluginIndexInstallRecordsAsync())?.[pluginId],
        ).toBeUndefined();
      });
    },
  );

  it("captures full registrations through the non-activating inspection mode", async () => {
    const plugin = writePlugin({
      id: "runtime-inspection-route",
      registration: `
if (api.registrationMode === "tool-discovery") {
  api.registerHttpRoute({
    path: "/runtime-inspection", auth: "plugin", handler() { return true; },
  });
}`,
    });
    const stateDir = makePluginLoaderTempDir();
    const config = { plugins: { load: { paths: [plugin.file] }, allow: [plugin.id] } };

    await withEnvAsync({ OPENCLAW_STATE_DIR: stateDir }, async () => {
      useNoBundledPlugins();
      const params = { config, workspaceDir: plugin.dir, env: process.env };

      await withPluginDiagnosticsReport(params, (diagnostics) => {
        expect(diagnostics.plugins.find((entry) => entry.id === plugin.id)?.httpRoutes).toBe(0);
      });

      await withPluginDiagnosticsReport({ ...params, runtimeInspection: true }, (report) => {
        expect(report.plugins.find((entry) => entry.id === plugin.id)?.httpRoutes).toBe(1);
      });
    });
  });

  it.each([
    {
      name: "valid non-official community ClawHub install",
      pluginId: "community-clawhub-demo",
      packageName: "@vendor/community-clawhub-demo",
      overrides: {},
      expectedExitCode: 0,
      expectedReason: "third-party-clawhub",
    },
    {
      name: "missing ClawHub URL",
      pluginId: "community-clawhub-demo",
      packageName: "@vendor/community-clawhub-demo",
      overrides: { clawhubUrl: undefined },
      expectedExitCode: 1,
      expectedReason: "provenance-invalid",
    },
    {
      name: "local sourcePath on community ClawHub record",
      pluginId: "community-clawhub-demo",
      packageName: "@vendor/community-clawhub-demo",
      overrides: { sourcePath: "/tmp/community-clawhub-demo.tgz" },
      expectedExitCode: 1,
      expectedReason: "provenance-invalid",
    },
    {
      name: "conflicting resolvedName on community ClawHub record",
      pluginId: "community-clawhub-demo",
      packageName: "@vendor/community-clawhub-demo",
      overrides: { resolvedName: "@vendor/other" },
      expectedExitCode: 1,
      expectedReason: "provenance-invalid",
    },
    {
      name: "official namesake on community ClawHub channel",
      pluginId: "acpx",
      packageName: "@openclaw/acpx",
      overrides: {},
      expectedExitCode: 1,
      expectedReason: "provenance-invalid",
    },
  ] satisfies Array<{
    name: string;
    pluginId: string;
    packageName: string;
    overrides: Partial<PluginInstallRecord>;
    expectedExitCode: number;
    expectedReason: string;
  }>)(
    "runs plugins doctor with expected exit code for $name",
    async ({ pluginId, packageName, overrides, expectedExitCode, expectedReason }) => {
      const previousExitCode = process.exitCode;
      const output: string[] = [];
      const writeStdout = vi.spyOn(defaultRuntime, "writeStdout").mockImplementation((value) => {
        output.push(value);
      });
      try {
        await withOpenClawTestState(
          { label: "doctor-community-clawhub", env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" } },
          async (state) => {
            useNoBundledPlugins();
            const pluginDir = path.join(state.stateDir, "extensions", pluginId);
            fs.mkdirSync(pluginDir, { recursive: true });
            writeJson(pluginDir, "package.json", {
              name: packageName,
              version: "1.0.0",
              openclaw: { extensions: ["./index.cjs"] },
            });
            writeJson(pluginDir, "openclaw.plugin.json", {
              id: pluginId,
              configSchema: { type: "object" },
            });
            fs.writeFileSync(
              path.join(pluginDir, "index.cjs"),
              `module.exports = { id: ${JSON.stringify(pluginId)}, register() {} };\n`,
            );
            const config = {
              agents: {
                defaults: { systemAgent: { agentId: "main" } },
                entries: { main: { workspace: state.workspaceDir } },
              },
              plugins: {
                allow: [pluginId],
                entries: { [pluginId]: { enabled: true } },
                slots: { memory: "none" },
              },
            };
            await state.writeConfig(config);
            setRuntimeConfigSnapshot(config, config);
            const acceptedSurface: PluginAcceptedDeclaredSurface = {
              channels: [],
              providers: [],
              tools: [],
              contracts: [],
              hooks: [],
              mcpServers: [],
              cliCommands: [],
              cliBackends: [],
              skills: [],
              dangerousConfigFlags: [],
            };
            await refreshPersistedInstalledPluginIndex({
              reason: "source-changed",
              installRecords: {
                [pluginId]: {
                  source: "clawhub",
                  spec: `clawhub:${packageName}@1.0.0`,
                  clawhubPackage: packageName,
                  clawhubUrl: "https://clawhub.ai",
                  clawhubChannel: "community",
                  artifactKind: "npm-pack",
                  installPath: pluginDir,
                  acceptedSurface,
                  acceptedSurfaceHash: computeDeclaredSurfaceHash(acceptedSurface),
                  acceptedSurfaceAt: "2026-12-22T00:00:00.000Z",
                  ...overrides,
                },
              },
            });
            const inspected = buildPluginInspectReport({
              id: pluginId,
              config,
              report: buildPluginSnapshotReport({ config }),
            })!.plugin;
            expect(inspected.trust?.reason).toBe(expectedReason);
            expect(inspected.trustedOfficialInstall).toBeUndefined();

            process.exitCode = undefined;
            await runPluginsDoctorCommand({ json: true });
            const payload = JSON.parse(output[0] ?? "null");
            if (expectedExitCode === 0) {
              expect(payload).toMatchObject({
                ok: true,
                pluginErrors: [],
                diagnostics: [],
                configurationWarnings: [],
              });
            } else {
              expect(payload).toMatchObject({
                ok: false,
                diagnostics: [
                  expect.objectContaining({
                    level: "warn",
                    pluginId,
                    message: expect.stringContaining(`reason=${expectedReason}`),
                  }),
                ],
              });
            }
            expect(process.exitCode, output[0]).toBe(expectedExitCode);
          },
        );
      } finally {
        clearRuntimeConfigSnapshot();
        writeStdout.mockRestore();
        process.exitCode = previousExitCode;
      }
    },
  );
});

it("retires runtime diagnostics after each actual chat inspect reply", async () => {
  await withOpenClawTestState({ label: "diagnostics-chat" }, async (state) => {
    const { id, event, config, disposed } = createDiagnosticsFixture(state);
    await state.writeConfig(config);
    setRuntimeConfigSnapshot(config, config);
    onTestFinished(clearRuntimeConfigSnapshot);
    const before = process.listenerCount(event);
    for (const name of [id, "all"]) {
      const result = await handlePluginsCommand(
        buildPluginsCommandParams({
          cfg: config,
          workspaceDir: state.workspaceDir,
          commandBodyNormalized: `/plugins inspect ${name}`,
        }),
        true,
      );
      expect(result?.reply?.text).toContain("diagnostics-resource-service");
      expect(result?.reply?.text).toContain('"status": "loaded"');
      expect(process.listenerCount(event)).toBe(before);
    }
    expect(fs.readFileSync(disposed, "utf8")).toBe("disposed\ndisposed\n");
  });
});

it("keeps metadata getters live through awaited projection without retiring an independent handle", async () => {
  await withOpenClawTestState({ label: "diagnostics-projection" }, async (state) => {
    const { id, event, config, disposed } = createDiagnosticsFixture(state);
    const params = {
      config,
      env: state.env,
      workspaceDir: state.workspaceDir,
      onlyPluginIds: [id],
    };
    const before = process.listenerCount(event);
    const independent = loadPluginRegistryHandle({ ...params, cache: false });
    const entered = createDeferredCore();
    const release = createDeferredCore();
    let retained: Parameters<OpenClawPluginApi["registerService"]>[0] | undefined;
    const projection = withPluginDiagnosticsReport(params, async (report) => {
      retained = report.services[0]?.service;
      entered.resolve();
      await release.promise;
      return retained?.id;
    });
    try {
      await entered.promise;
      await nextTurn();
      expect(process.listenerCount(event)).toBe(before + 2);
      expect(fs.existsSync(disposed)).toBe(false);
      release.resolve();
      expect(await projection).toBe("diagnostics-resource-service");
      expect(process.listenerCount(event)).toBe(before + 1);
      expect(() => retained?.id).toThrow(/reloaded|disabled|retir/);
      expect(independent.services[0]?.service.id).toBe("diagnostics-resource-service");
    } finally {
      release.resolve();
      await projection;
      await disposePluginRegistryInstances(independent);
    }
    expect(process.listenerCount(event)).toBe(before);
    expect(fs.readFileSync(disposed, "utf8")).toBe("disposed\ndisposed\n");
  });
});

it("preserves the diagnostics projection failure after best-effort instance cleanup", async () => {
  await withOpenClawTestState({ label: "diagnostics-failure" }, async (state) => {
    const { id, event, config, disposed } = createDiagnosticsFixture(state, true);
    const before = process.listenerCount(event);
    const projectionError = new Error("fixture projection rejected");
    await expect(
      withPluginDiagnosticsReport({ config, env: state.env, onlyPluginIds: [id] }, () => {
        throw projectionError;
      }),
    ).rejects.toBe(projectionError);
    expect(process.listenerCount(event)).toBe(before);
    expect(fs.readFileSync(disposed, "utf8")).toBe("disposed\n");
  });
});
