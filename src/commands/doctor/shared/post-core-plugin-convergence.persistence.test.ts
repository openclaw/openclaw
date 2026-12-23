import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { afterEach, expect, it as baseIt, vi } from "vitest";
import { withUpdateCommandExecutor } from "../../../cli/update-cli/update-command-executor.js";
import type { PluginInstallRecord } from "../../../config/types.plugins.js";
import { cleanupGatewayRetiredPluginArtifacts } from "../../../gateway/server-retained-plugin-cleanup.js";
import * as temporaryState from "../../../infra/tmp-openclaw-dir.js";
import { createUpdateRun } from "../../../infra/update-run-ledger.js";
import { commitPluginInstallRecordsWithConfig } from "../../../plugins/install-record-commit.js";
import * as pluginInstaller from "../../../plugins/install.js";
import {
  loadInstalledPluginIndexInstallRecords,
  readPersistedInstalledPluginIndexInstallRecordsAsync as readRecords,
} from "../../../plugins/installed-plugin-index-records.js";
import { resolveRetainedManagedNpmInstallMarkerPath } from "../../../plugins/managed-npm-retention.js";
import { withPluginLifecycleLease } from "../../../plugins/plugin-lifecycle-lease.js";
import {
  readPersistedInstalledPluginIndexRowSync as readRow,
  seedInstalledPluginIndex,
} from "../../../plugins/test-helpers/installed-plugin-index.js";
import { writeManagedNpmPlugin } from "../../../plugins/test-helpers/managed-npm-plugin.js";
import { runPluginUpdateAttempt } from "../../../plugins/update-attempt.js";
import { runPluginUpdateWithClawHubLease } from "../../../plugins/update-template-lifecycle.js";
import * as pluginUpdates from "../../../plugins/update.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../../../test-utils/openclaw-test-state.js";
import { repairMissingConfiguredPluginInstalls } from "./missing-configured-plugin-install.js";
import { runPostCorePluginConvergence } from "./post-core-plugin-convergence.js";

afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
});

const it = baseIt.extend<{ state: OpenClawTestState }>({
  state: async ({ task }, use) => withOpenClawTestState({ label: task.name }, use),
});
type Layout = "managed" | "registered";

function useTestControlDirectory(state: OpenClawTestState) {
  const control = state.path("control");
  fs.mkdirSync(control, { mode: 0o700 });
  vi.spyOn(temporaryState, "resolvePreferredOpenClawTmpDir").mockReturnValue(control);
}

function createPeerPlugin(
  state: OpenClawTestState,
  layout: Layout = "managed",
  contents: "missing-modules" | "stale-link" | "package-copy" = "stale-link",
) {
  const packageDir =
    layout === "managed"
      ? state.statePath("npm", "node_modules", "peer-plugin")
      : state.statePath("extensions", "peer-plugin");
  const nodeModules = path.join(packageDir, "node_modules");
  const linkPath = path.join(nodeModules, "openclaw");
  fs.mkdirSync(packageDir, { recursive: true });
  fs.writeFileSync(
    path.join(packageDir, "package.json"),
    JSON.stringify({ name: "peer-plugin", version: "1.0.0", peerDependencies: { openclaw: "*" } }),
  );
  const baselineInstallRecords: Record<string, PluginInstallRecord> = {
    "peer-plugin": { source: "npm", spec: "peer-plugin@1.0.0", installPath: packageDir },
  };
  if (contents !== "missing-modules") {
    fs.mkdirSync(nodeModules);
    if (contents === "stale-link") {
      fs.symlinkSync(state.root, linkPath, "junction");
    } else {
      fs.mkdirSync(linkPath);
      fs.writeFileSync(path.join(linkPath, "package.json"), '{"name":"openclaw"}');
    }
  }
  return {
    nodeModules,
    linkPath,
    params: { cfg: { plugins: { enabled: false } }, env: state.env, baselineInstallRecords },
  };
}

it.for(["managed", "registered"] as const)(
  "fences %s host-link effects when only the raw plugin lease is revoked",
  async (layout, { state }) => {
    const peer = createPeerPlugin(state, layout);
    const { linkPath } = peer;
    await state.writeConfig(peer.params.cfg);
    useTestControlDirectory(state);
    const configBefore = fs.readFileSync(state.configPath, "utf8");
    const run = createUpdateRun({ trigger: "cli" }, { env: state.env });
    await withUpdateCommandExecutor(run.runId, async (executor) => {
      const fence = await executor.enter(state.root, { preflight: true });
      const controller = new AbortController();
      const refusal = new Error("plugin operation revoked while updater remains current");
      let revocations = 0;
      let rowAtRevocation: ReturnType<typeof readRow>;
      const revoke = () => {
        if (controller.signal.aborted) {
          return;
        }
        revocations += 1;
        rowAtRevocation = readRow({ env: state.env });
        controller.abort(refusal);
      };
      const unlink = fs.promises.unlink.bind(fs.promises);
      const unlinkSpy = vi.spyOn(fs.promises, "unlink").mockImplementation(async (file) => {
        await unlink(file);
        if (layout === "managed" && file === linkPath) {
          revoke();
        }
      });
      const lstat = fs.promises.lstat.bind(fs.promises);
      const lstatSpy = vi.spyOn(fs.promises, "lstat").mockImplementation(async (...args) => {
        const result = await lstat(...args);
        if (layout === "registered" && args[0] === linkPath) {
          revoke();
        }
        return result;
      });
      const symlinkSpy = vi.spyOn(fs.promises, "symlink");
      syncBuiltinESMExports();
      const params = {
        ...peer.params,
        beforePersistentEffect: fence.assertCurrent,
      };
      try {
        await expect(
          withPluginLifecycleLease({ env: state.env, signal: controller.signal }, () =>
            runPostCorePluginConvergence(params),
          ),
        ).rejects.toMatchObject({ code: "OPENCLAW_STATE_LEASE_ABORTED" });
        expect({ aborted: controller.signal.aborted, revocations }).toEqual({
          aborted: true,
          revocations: 1,
        });
        expect(() => fence.assertCurrent()).not.toThrow();
        expect(unlinkSpy.mock.calls.filter(([file]) => file === linkPath)).toHaveLength(
          layout === "managed" ? 1 : 0,
        );
        expect(symlinkSpy.mock.calls.filter(([, target]) => target === linkPath)).toHaveLength(0);
        if (layout === "managed") {
          expect(fs.existsSync(linkPath)).toBe(false);
        } else {
          expect(fs.readlinkSync(linkPath)).toBe(state.root);
        }
        expect(rowAtRevocation).toBeDefined();
        expect(readRow({ env: state.env })).toEqual(rowAtRevocation);
        expect(fs.readFileSync(state.configPath, "utf8")).toBe(configBefore);
      } finally {
        unlinkSpy.mockRestore();
        lstatSpy.mockRestore();
        symlinkSpy.mockRestore();
        syncBuiltinESMExports();
      }

      const fresh = await runPostCorePluginConvergence(params);
      expect(fresh).toMatchObject({ errored: false, warnings: [] });
      expect(fresh.changes.length).toBeGreaterThan(0);
      expect(fs.lstatSync(linkPath).isSymbolicLink()).toBe(true);
      expect(fs.realpathSync(linkPath)).not.toBe(fs.realpathSync(state.root));
      expect(() => fence.assertCurrent()).not.toThrow();
    });
  },
);

it("keeps restored indexed packages usable under a fresh owner after marker compensation is interrupted", async ({
  state,
}) => {
  const cfg = { plugins: { enabled: false } };
  await state.writeConfig(cfg);
  const records: Record<string, PluginInstallRecord & { installPath: string }> = {};
  const markerPaths: string[] = [];
  for (const pluginId of ["first-retained", "second-retained"]) {
    const installPath = writeManagedNpmPlugin({
      stateDir: state.stateDir,
      packageName: `@openclaw/${pluginId}`,
      pluginId,
      version: "1.0.0",
    });
    records[pluginId] = {
      source: "npm",
      spec: `@openclaw/${pluginId}@1.0.0`,
      installPath,
      version: "1.0.0",
      resolvedVersion: "1.0.0",
    };
    markerPaths.push(resolveRetainedManagedNpmInstallMarkerPath(installPath));
  }
  await seedInstalledPluginIndex(records, { config: cfg, env: state.env });
  const configBefore = fs.readFileSync(state.configPath, "utf8");
  const controller = new AbortController();
  const refusal = new Error("caller revoked during marker compensation");
  let restoredRow: ReturnType<typeof readRow>;
  const rm = fs.promises.rm.bind(fs.promises);
  const rmSpy = vi.spyOn(fs.promises, "rm").mockImplementation(async (file, options) => {
    await rm(file, options);
    if (file === markerPaths[0]) {
      restoredRow = readRow({ env: state.env });
      controller.abort(refusal);
    }
  });
  await expect(
    withPluginLifecycleLease(
      { env: state.env, assertCurrent: () => controller.signal.throwIfAborted() },
      async () =>
        commitPluginInstallRecordsWithConfig({
          previousInstallRecords: records,
          nextInstallRecords: {},
          nextConfig: { ...cfg, gateway: { port: 18792 } },
          writeOptions: {
            beforeCommit: () => {
              throw new Error("config commit failed");
            },
          },
        }),
    ),
  ).rejects.toBe(refusal);
  rmSpy.mockRestore();
  expect(restoredRow).toBeDefined();
  expect(readRow({ env: state.env })).toEqual(restoredRow);
  expect(await readRecords({ env: state.env })).toEqual(records);
  expect(markerPaths.map((marker) => fs.existsSync(marker))).toEqual([false, true]);
  expect(fs.readFileSync(state.configPath, "utf8")).toBe(configBefore);

  // Continuation needs fresh ownership and metadata, not saved compensation snapshots.
  await withPluginLifecycleLease({ env: state.env }, async (lease) => {
    const freshRecords = await loadInstalledPluginIndexInstallRecords({ env: state.env });
    expect(freshRecords).toEqual(records);
    const result = await runPostCorePluginConvergence({
      cfg,
      env: state.env,
      baselineInstallRecords: freshRecords,
      beforePersistentEffect: () => lease.assertOwned(),
    });
    expect(result).toMatchObject({ errored: false, warnings: [] });
    expect(result.installRecords).toEqual(records);
  });
  const log = { info: vi.fn(), warn: vi.fn() };
  await cleanupGatewayRetiredPluginArtifacts({
    log,
    startupInstallPaths: [],
    startupConfig: cfg,
    signal: new AbortController().signal,
    assertCurrent: () => {},
  });
  expect(controller.signal.aborted).toBe(true);
  for (const record of Object.values(records)) {
    expect(fs.readFileSync(path.join(record.installPath, "dist", "index.js"), "utf8")).toBe(
      "export {};\n",
    );
  }
  expect(log.info).not.toHaveBeenCalled();
  expect(log.warn).not.toHaveBeenCalled();
});

it("preserves the repair index when cancelled", async ({ state }) => {
  const cfg = { plugins: { enabled: false } };
  const previous: Record<string, PluginInstallRecord> = { previous: { source: "archive" } };
  const next: Record<string, PluginInstallRecord> = { next: { source: "archive" } };
  await seedInstalledPluginIndex(previous, { config: cfg, env: state.env });
  const controller = new AbortController();
  const refusal = new Error("initiating operation cancelled during repair");
  await withPluginLifecycleLease({ env: state.env }, async () => {
    const params = {
      cfg,
      env: state.env,
      baselineRecords: next,
      beforePersistentEffect: () => controller.signal.throwIfAborted(),
    };
    const repair = repairMissingConfiguredPluginInstalls(params);
    controller.abort(refusal);
    await expect(repair).rejects.toBe(refusal);
  });
  expect(await readRecords({ env: state.env })).toEqual(previous);
});

it("retains an initiating-owner read failure across install error normalization", async ({
  state,
}) => {
  const cfg = { plugins: { entries: { peerplugin: { enabled: true } } } };
  const record = {
    source: "npm" as const,
    spec: "peerplugin@1.0.0",
    installPath: state.statePath("extensions", "peerplugin"),
  };
  await seedInstalledPluginIndex({}, { config: cfg, env: state.env });
  const refusal = new Error("initiating-owner store read failed");
  let checks = 0;
  vi.spyOn(pluginUpdates, "updateNpmInstalledPlugins").mockImplementationOnce(async (params) => {
    // Use the update error boundary without launching a package child.
    vi.spyOn(pluginInstaller, "installPluginFromNpmSpec").mockImplementationOnce(async () => {
      await Promise.resolve();
      await params.beforePersistentEffect?.();
      return { ok: false, error: "fixture installer did not publish" };
    });
    const attempt = await runPluginUpdateWithClawHubLease({
      pluginId: "peerplugin",
      dryRun: false,
      run: () =>
        runPluginUpdateAttempt({
          pluginId: "peerplugin",
          record,
          config: params.config,
          dryRun: false,
          effectiveSpec: record.spec,
          trustedSourceLinkedOfficialInstall: false,
          logger: {},
          onNpmInstall: () => {},
        }),
    });
    if (attempt.kind !== "exception") {
      throw new Error("fixture expected normalized refusal");
    }
    expect(attempt.error).toBe(refusal);
    return {
      config: params.config,
      changed: false,
      outcomes: [{ pluginId: "peerplugin", status: "error", message: attempt.message }],
    };
  });
  const repair = repairMissingConfiguredPluginInstalls({
    cfg,
    env: state.env,
    baselineRecords: { peerplugin: record },
    beforePersistentEffect: () => {
      if (checks++ === 0) {
        throw refusal;
      }
    },
  });
  await expect(repair).rejects.toBe(refusal);
  expect(await readRecords({ env: state.env })).toEqual({});
});

it.for(["missing-modules", "stale-link", "package-copy"] as const)(
  "submits real host-link effects in the synchronous admission turn: %s",
  async (layout, { state }) => {
    const { nodeModules, linkPath, params } = createPeerPlugin(state, "managed", layout);
    let inAdmissionTurn = false;
    const observations: Array<[effect: string, admitted: boolean]> = [];
    const observe = (effect: string, target: unknown) => {
      if (target === nodeModules || target === linkPath) {
        observations.push([effect, inAdmissionTurn]);
      }
    };
    const mkdir = fs.promises.mkdir.bind(fs.promises);
    vi.spyOn(fs.promises, "mkdir").mockImplementation((...args) => {
      observe("mkdir", args[0]);
      return mkdir(...args);
    });
    const unlink = fs.promises.unlink.bind(fs.promises);
    vi.spyOn(fs.promises, "unlink").mockImplementation((...args) => {
      observe("unlink", args[0]);
      return unlink(...args);
    });
    const rm = fs.promises.rm.bind(fs.promises);
    vi.spyOn(fs.promises, "rm").mockImplementation((...args) => {
      observe("rm", args[0]);
      return rm(...args);
    });
    const symlink = fs.promises.symlink.bind(fs.promises);
    vi.spyOn(fs.promises, "symlink").mockImplementation((...args) => {
      observe("symlink", args[1]);
      return symlink(...args);
    });
    syncBuiltinESMExports();
    await runPostCorePluginConvergence({
      ...params,
      beforePersistentEffect: () => {
        // Observe the submission turn; no lease, filesystem result or clock is mocked.
        inAdmissionTurn = true;
        queueMicrotask(() => {
          inAdmissionTurn = false;
        });
      },
    });
    const firstEffect =
      layout === "missing-modules" ? "mkdir" : layout === "stale-link" ? "unlink" : "rm";
    expect(observations).toEqual([
      [firstEffect, true],
      ["symlink", true],
    ]);
    expect(fs.lstatSync(linkPath).isSymbolicLink()).toBe(true);
    expect(fs.realpathSync(linkPath)).not.toBe(fs.realpathSync(state.root));
  },
);

it("preserves settings without reporting plugin load failures when a configured path disappears", async ({
  state,
}) => {
  useTestControlDirectory(state);
  const installPath = writeManagedNpmPlugin({
    stateDir: state.stateDir,
    packageName: "@acme/updated",
    pluginId: "updated",
    version: "2.0.0",
  });
  fs.writeFileSync(
    path.join(installPath, "openclaw.plugin.json"),
    JSON.stringify({
      id: "updated",
      doctorContract: { configRepair: true },
      configSchema: { type: "object" },
    }),
  );
  fs.writeFileSync(
    path.join(installPath, "doctor-contract-api.mjs"),
    `export function normalizeCompatibilityConfig() { throw new Error("must not run with incomplete discovery"); }`,
  );
  const missing = state.path("unavailable");
  const cfg = {
    plugins: {
      load: { paths: [missing] },
      allow: ["updated", "unavailable"],
      entries: {
        updated: { enabled: true, config: { oldSetting: 1 } },
        unavailable: { enabled: true, config: { retained: 7 } },
      },
    },
  };
  const record: PluginInstallRecord = {
    source: "npm",
    spec: "@acme/updated",
    installPath,
    version: "2.0.0",
  };
  await state.writeConfig(cfg);
  await seedInstalledPluginIndex(
    { updated: { ...record, version: "1.0.0" } },
    { config: cfg, env: state.env },
  );
  const result = await runPostCorePluginConvergence({
    cfg,
    env: state.env,
    baselineInstallRecords: { updated: record },
    configPersistence: "caller",
  });
  expect(result.config).toEqual(cfg);
  expect(result.configChanges).toEqual([]);
  expect(result.warnings).toEqual([]);
  expect(result.notices).toContainEqual(
    expect.objectContaining({
      reason: "configured-plugin-path-unavailable",
      message: expect.stringContaining(missing),
    }),
  );
  expect(result.errored).toBe(false);
});

it.for([
  ["all succeed", undefined],
  ["one throws", "throws"],
  ["one cannot load", "cannot-load"],
] as const)("applies the settings migrations of updated plugins when %s", async ([, failure]) => {
  await withOpenClawTestState(
    {
      label: "convergence-settings-migration",
      env: {
        PROBE_TOKEN: "resolved-token",
        PROBE_PATH: "/resolved-path",
        OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
      },
    },
    async (state) => {
      useTestControlDirectory(state);
      const installPlugin = (
        pluginId: string,
        normalizer: string,
      ): PluginInstallRecord & { installPath: string } => {
        const packageName = `@acme/${pluginId}`;
        const installPath = writeManagedNpmPlugin({
          stateDir: state.stateDir,
          packageName,
          pluginId,
          version: "2.0.0",
        });
        fs.writeFileSync(
          path.join(installPath, "doctor-contract-api.mjs"),
          `export function normalizeCompatibilityConfig({ cfg }) { ${normalizer} }`,
        );
        return { source: "npm", spec: packageName, installPath, version: "2.0.0" };
      };
      const moveToken = (pluginId: string) => `
        const config = structuredClone(cfg);
        const settings = config.plugins.entries["${pluginId}"].config;
        if (settings.oldToken === undefined) return { config, changes: [] };
        settings.token = settings.oldToken;
        if (!settings.path.startsWith("/")) settings.path = "/" + settings.path;
        delete settings.oldToken;
        return { config, changes: ["Moved the token."] };`;
      const records = {
        broken: installPlugin(
          "broken",
          failure === "throws"
            ? 'throw new Error("fixture migration refused");'
            : moveToken("broken"),
        ),
        current: installPlugin("current", moveToken("current")),
        renamed: installPlugin("renamed", moveToken("renamed")),
        updated: installPlugin("updated", moveToken("updated")),
      };
      if (failure === "cannot-load") {
        fs.writeFileSync(
          path.join(records.broken.installPath, "openclaw.plugin.json"),
          JSON.stringify({
            id: "broken",
            doctorContract: { configRepair: true },
            configSchema: { type: "object" },
          }),
        );
        fs.writeFileSync(
          path.join(records.broken.installPath, "doctor-contract-api.mjs"),
          'throw new Error("fixture module refused");',
        );
      }
      const config = (oldToken: string, webPath: string) => ({
        plugins: {
          allow: Object.keys(records),
          entries: Object.fromEntries(
            Object.keys(records).map((id) => [
              id,
              { enabled: true, config: { oldToken, path: webPath } },
            ]),
          ),
        },
      });
      const cfg = config("resolved-token", "/resolved-path");
      await state.writeConfig(config("${PROBE_TOKEN}", "${PROBE_PATH}"));
      await seedInstalledPluginIndex(
        {
          broken: { ...records.broken, version: "1.0.0" },
          // Same artifact with an older install timestamp is not an update.
          current: { ...records.current, installedAt: "2026-01-01T00:00:00.000Z" },
          renamed: { ...records.renamed, version: "1.0.0" },
          updated: { ...records.updated, version: "1.0.0" },
        },
        { config: cfg, env: state.env },
      );

      const result = await runPostCorePluginConvergence({
        cfg,
        env: state.env,
        baselineInstallRecords: records,
        configPersistence: "caller",
      });

      // The first plugin's failed migration keeps its settings; the others still migrate.
      const migrated = { token: "${PROBE_TOKEN}", path: "${PROBE_PATH}" };
      const kept = { oldToken: "${PROBE_TOKEN}", path: "${PROBE_PATH}" };
      expect(result.config.plugins?.entries).toEqual({
        broken: { enabled: true, config: failure ? kept : migrated },
        current: { enabled: true, config: kept },
        renamed: { enabled: true, config: migrated },
        updated: { enabled: true, config: migrated },
      });
      expect(result.configChanges).toEqual([
        "Updated plugin settings for the new plugin versions.",
      ]);
      expect(result.warnings).toEqual(
        failure
          ? [
              expect.objectContaining({
                kind: "load",
                pluginId: "broken",
                message: expect.stringMatching(
                  failure === "throws"
                    ? /Plugin "broken" config repair failed: fixture migration refused.*openclaw doctor --fix/
                    : /Plugin "broken" config repair could not be loaded.*openclaw doctor --fix/,
                ),
              }),
            ]
          : [],
      );
      expect(result.errored).toBe(false);
    },
  );
});
