import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import path from "node:path";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { startClawHubPackageFixture } from "../cli/clawhub-package.test-support.js";
import { writeCliPluginFixture } from "../cli/cli-fixtures.test-support.js";
import { CliPluginInvocationResources } from "../cli/plugin-invocation-resources.js";
import * as pluginLifecycleClient from "../cli/plugins-lifecycle-client.js";
import * as configPreparation from "../cli/update-cli/update-command-config.js";
import * as watcherModule from "../gateway/update-run-watcher.js";
import * as windowsBoot from "../gateway/windows-boot-plugin-command.js";
import { listDirectoryTreeStrict } from "../infra/directory-walk.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import * as installStatus from "../infra/update-install-status.js";
import { resolvePluginArtifactDeclaredSurface } from "../plugins/capability-artifact.js";
import { computeDeclaredSurfaceHash } from "../plugins/capability-summary.js";
import { DEMO_PLUGIN_ARCHIVE_ENTRIES } from "../plugins/clawhub.test-support.js";
import * as pluginRecords from "../plugins/installed-plugin-index-records.js";
import * as pluginLease from "../plugins/plugin-lifecycle-lease.js";
import { withPluginLifecycleLease } from "../plugins/plugin-lifecycle-lease.js";
import { seedInstalledPluginIndex } from "../plugins/test-helpers/installed-plugin-index.js";
import * as releaseCohort from "../plugins/update-cohort.js";
import { writeCohortPackage } from "../plugins/update-cohort.test-support.js";
import { resolveCommandProcessSignal } from "../process/exec-spawn.js";
import * as processExec from "../process/exec.js";
import { OPENCLAW_STATE_SCHEMA_VERSION } from "../state/openclaw-state-db-contract.js";
import {
  closeOpenClawStateDatabaseAsync,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { reserveTestPortListener } from "../test-utils/port-claims.js";
import { schedulePluginMaintenance } from "./gateway-trial.js";
import { maintainPlugins } from "./plugins.js";
import { writeTrial } from "./store.js";

const maintenanceOptions = {
  channel: "stable",
  timeoutMs: 5_000,
  acceptCapabilities: false,
} as const;

it.each(["DELETE", "WAL"])(
  "defers candidate maintenance without touching older serving state (%s)",
  async (journalMode) => {
    await withOpenClawTestState({ label: "candidate-plugin-schema" }, async (state) => {
      await state.writeConfig({ plugins: { allow: [] } });
      const database = openOpenClawStateDatabase();
      const file = database.path;
      await closeOpenClawStateDatabaseAsync();
      const old = openNodeSqliteDatabase(file);
      old.exec(`PRAGMA journal_mode = ${journalMode};
        PRAGMA user_version = ${OPENCLAW_STATE_SCHEMA_VERSION - 1};
        UPDATE config_machine_state SET value_json = '${OPENCLAW_STATE_SCHEMA_VERSION - 1}'
          WHERE state_key = 'state.schema.contentVersion';`);
      // Keep WAL/SHM live too: inspection must not checkpoint or remove serving artifacts.
      const snapshot = async () => {
        const files = await listDirectoryTreeStrict(state.stateDir);
        const contents = await Promise.all(
          files
            .filter((entry) => entry.dirent.isFile())
            .map(async ({ relativePath }) => {
              const bytes = await fs.readFile(state.statePath(relativePath));
              return [relativePath, createHash("sha256").update(bytes).digest("hex")] as const;
            }),
        );
        return Object.fromEntries(contents);
      };
      const prepare = vi.spyOn(configPreparation, "preparePostCorePluginConfig");
      const index = vi.spyOn(pluginRecords, "loadInstalledPluginIndexInstallRecords");
      const lease = vi.spyOn(pluginLease, "withPluginLifecycleLease");
      try {
        const before = await snapshot();
        // Exercise the JSON boundary consumed by the older updater.
        const json = JSON.stringify(await maintainPlugins(maintenanceOptions));
        expect(JSON.parse(json)).toEqual({
          status: "warning",
          changed: false,
          warnings: [
            {
              reason: "state-schema-older",
              message:
                "Plugin maintenance deferred: the serving state schema is older. The activated build will converge plugins after readiness.",
              guidance: [],
            },
          ],
          sync: {
            changed: false,
            switchedToBundled: [],
            switchedToNpm: [],
            warnings: [],
            errors: [],
          },
          npm: { changed: false, outcomes: [] },
          integrityDrifts: [],
        });
        expect(await snapshot()).toEqual(before);
        expect(prepare).not.toHaveBeenCalled();
        expect(index).not.toHaveBeenCalled();
        expect(lease).not.toHaveBeenCalled();
      } finally {
        prepare.mockRestore();
        index.mockRestore();
        lease.mockRestore();
        old.close();
      }
    });
  },
);

it.each(["missing", "current", "trial"] as const)(
  "runs ordinary plugin maintenance with %s state",
  async (kind) => {
    await withOpenClawTestState(
      { label: "plugin-maintenance-schema", env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" } },
      async (state) => {
        await state.writeConfig({ plugins: { allow: [] } });
        if (kind !== "missing") {
          const database = openOpenClawStateDatabase();
          const file = database.path;
          await closeOpenClawStateDatabaseAsync();
          if (kind === "trial") {
            const old = openNodeSqliteDatabase(file);
            old.exec(`PRAGMA user_version = ${OPENCLAW_STATE_SCHEMA_VERSION - 1};
              UPDATE config_machine_state SET value_json = '${OPENCLAW_STATE_SCHEMA_VERSION - 1}'
                WHERE state_key = 'state.schema.contentVersion';`);
            old.close();
            await writeTrial({
              v: 2,
              runId: "candidate-trial",
              phase: "trial",
              target: "releases/new/openclaw",
              previous: "releases/old/openclaw",
              version: "2026.11.12",
              attempts: 0,
              createdAt: 0,
            });
          }
        }
        expect(await maintainPlugins(maintenanceOptions)).toMatchObject({
          status: "ok",
          changed: false,
        });
        const inspected = openNodeSqliteDatabase(state.statePath("state", "openclaw.sqlite"), {
          readOnly: true,
        });
        try {
          expect(inspected.prepare("PRAGMA user_version").get()).toEqual({
            user_version: OPENCLAW_STATE_SCHEMA_VERSION,
          });
        } finally {
          inspected.close();
        }
      },
    );
  },
);

it("fails explicitly on unreadable serving state instead of deferring", async () => {
  await withOpenClawTestState({ label: "unreadable-plugin-schema" }, async (state) => {
    await state.writeConfig({ plugins: { allow: [] } });
    await fs.mkdir(state.statePath("state"), { recursive: true });
    await fs.writeFile(state.statePath("state", "openclaw.sqlite"), "not a SQLite database");
    await expect(maintainPlugins(maintenanceOptions)).rejects.toThrow(/database/i);
  });
});

it("converges plugins after a ready Gateway has migrated the deferred serving state", async () => {
  await withOpenClawTestState(
    { label: "ready-plugin-schema", env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" } },
    async (state) => {
      await state.writeConfig({ plugins: { allow: [] } });
      const file = openOpenClawStateDatabase().path;
      await closeOpenClawStateDatabaseAsync();
      const old = openNodeSqliteDatabase(file);
      old.exec(`PRAGMA user_version = ${OPENCLAW_STATE_SCHEMA_VERSION - 1};
        UPDATE config_machine_state SET value_json = '${OPENCLAW_STATE_SCHEMA_VERSION - 1}'
          WHERE state_key = 'state.schema.contentVersion';`);
      old.close();
      expect(await maintainPlugins(maintenanceOptions)).toMatchObject({
        status: "warning",
        changed: false,
      });

      // Ordinary Gateway startup owns convergence before it can announce readiness.
      openOpenClawStateDatabase();
      const backgroundWork: Promise<void>[] = [];
      const wake = vi
        .spyOn(watcherModule, "wakeUpdateRunWatcher")
        .mockImplementation((_id, work) => {
          if (work) {
            backgroundWork.push(work());
          }
          return true;
        });
      const reload = vi
        .spyOn(pluginLifecycleClient, "resolvePluginBatchReload")
        .mockResolvedValue(undefined);
      const installation = vi
        .spyOn(installStatus, "resolveStartupInstallStatus")
        .mockResolvedValue({
          root: null,
          status: { root: null, installKind: "package", packageManager: "npm" },
          installReceipt: null,
        });
      const run =
        process.platform === "win32"
          ? vi.spyOn(windowsBoot, "runWindowsBootPluginCommand")
          : vi.spyOn(processExec, "runCommandWithTimeout");
      run.mockImplementationOnce(async () => ({
        stdout: JSON.stringify(await maintainPlugins(maintenanceOptions)),
        stderr: "",
        code: 0,
        signal: null,
        killed: false,
        termination: "exit",
      }));
      try {
        schedulePluginMaintenance();
        await Promise.all(backgroundWork);
        expect(run).toHaveBeenCalledOnce();
        const result = await run.mock.results[0]?.value;
        expect(result && JSON.parse(result.stdout)).toMatchObject({ status: "ok", changed: false });
      } finally {
        await Promise.all(backgroundWork);
        run.mockRestore();
        installation.mockRestore();
        reload.mockRestore();
        wake.mockRestore();
      }
    },
  );
});

it("closes the ClawHub request and releases the lease on CLI interruption", async ({ signal }) => {
  await withOpenClawTestState(
    {
      label: "interrupted-plugin-maintenance",
      applyEnv: false,
      env: {
        OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
        CLAWHUB_TOKEN: undefined,
        CLAWHUB_AUTH_TOKEN: undefined,
        no_proxy: "127.0.0.1",
      },
    },
    async (state) => {
      const pluginId = "maintenance-fixture";
      const installPath = state.statePath("extensions", pluginId);
      const config = { plugins: { allow: [pluginId], entries: { [pluginId]: { enabled: true } } } };
      await state.writeConfig(config);
      await writeCliPluginFixture(
        installPath,
        pluginId,
        { id: pluginId },
        "export default { register() {} };\n",
      );

      const arrived = createDeferred<string>();
      const closed = createDeferred();
      let held: ServerResponse | undefined;
      let cleaningUp = false;
      let requests = 0;
      const registry = await reserveTestPortListener({
        offsets: [0],
        signal,
        createListener: () =>
          createServer((req, res) => {
            requests++;
            if (cleaningUp || held) {
              res.writeHead(400).end();
              return;
            }
            held = res;
            req.socket.once("close", () => closed.resolve());
            arrived.resolve(`${req.method} ${req.url}`);
          }),
      });
      const invocation = new CliPluginInvocationResources();
      const interrupted = new DOMException("CLI stopping (SIGTERM)", "AbortError");
      try {
        const clawhubUrl = `http://127.0.0.1:${registry.claim.port}`;
        state.envVars.OPENCLAW_CLAWHUB_URL = clawhubUrl;
        state.envVars.CLAWHUB_CONFIG_PATH = state.path("unused-clawhub-config.json");
        state.applyEnv();
        await seedInstalledPluginIndex(
          {
            [pluginId]: {
              source: "clawhub",
              spec: `clawhub:${pluginId}`,
              clawhubPackage: pluginId,
              clawhubFamily: "code-plugin",
              clawhubUrl,
              installPath,
              version: "1.0.0",
            },
          },
          { config },
        );
        const tryLease = () =>
          withPluginLifecycleLease({ waitMs: 0 }, async (lease) => lease.assertOwned());
        const maintenance = invocation.run(() =>
          maintainPlugins({ channel: "stable", timeoutMs: 120_000, acceptCapabilities: false }),
        );
        // Surface the actual maintenance result if the fixture never reaches package work.
        const request = await withinTest(Promise.race([arrived.promise, maintenance]), signal);
        expect(request, "Expected the installed plugin's ClawHub metadata request").toBe(
          "GET /api/v1/packages/maintenance-fixture",
        );
        await expect(tryLease()).rejects.toMatchObject({ outcome: { kind: "held" } });
        expect(held?.socket?.destroyed).toBe(false);
        invocation.beginClose(interrupted);

        // Neither the much longer HTTP deadline nor fixture cleanup can supply this close.
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(5_000)]);
        await expect(
          withinTest(closed.promise, deadline),
          "CLI interruption must close the held ClawHub metadata socket before the fixture replies",
        ).resolves.toBeUndefined();
        await expect(withinTest(maintenance, deadline)).rejects.toBe(interrupted);
        await expect(tryLease()).resolves.toBeUndefined();
        expect(requests).toBe(1);
      } finally {
        // Let even an uncancelled client finish without triggering transient network retries.
        cleaningUp = true;
        invocation.beginClose(interrupted);
        if (held && !held.destroyed) {
          held.writeHead(400).end();
        }
        try {
          await invocation.release();
        } finally {
          try {
            registry.listener.closeAllConnections();
            await registry.releaseListener();
          } finally {
            await registry.claim.release();
          }
        }
      }
    },
  );
});

it("finishes publishing the replacement record when Windows boot stops package commands", async () => {
  const version = "2026.3.22";
  const fixture = await startClawHubPackageFixture({
    name: "demo",
    id: "demo",
    version,
    files: DEMO_PLUGIN_ARCHIVE_ENTRIES,
  });
  const clawhubUrl = fixture.url;
  try {
    await withOpenClawTestState(
      {
        label: "boot-plugin-stop",
        env: {
          OPENCLAW_CLAWHUB_URL: clawhubUrl,
          OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
          CLAWHUB_TOKEN: "fixture-token",
          no_proxy: "127.0.0.1",
        },
      },
      async (state) => {
        const installPath = state.statePath("extensions", "demo");
        writeCohortPackage(installPath, "demo", { packageName: "demo" });
        const config = { plugins: { entries: { demo: { enabled: true } } } };
        const acceptedSurface = resolvePluginArtifactDeclaredSurface(installPath, state.env, {
          config,
        });
        const previousIntegrity = "sha256-previous-install";
        await state.writeConfig(config);
        await seedInstalledPluginIndex(
          {
            demo: {
              source: "clawhub",
              spec: "clawhub:demo",
              clawhubPackage: "demo",
              clawhubUrl,
              installPath,
              version: "1.0.0",
              integrity: previousIntegrity,
              acceptedSurface,
              acceptedSurfaceHash: computeDeclaredSurfaceHash(acceptedSurface),
              acceptedSurfaceIntegrity: previousIntegrity,
            },
          },
          { config, env: state.env },
        );
        const installed = () => fs.readFile(path.join(installPath, "index.js"), "utf8");
        const record = async () =>
          (await pluginRecords.readPersistedInstalledPluginIndexInstallRecordsAsync())?.demo
            ?.version;
        const input = new PassThrough();
        const converge = releaseCohort.convergePluginReleaseCohort;
        using boundary = vi.spyOn(releaseCohort, "convergePluginReleaseCohort");
        boundary.mockImplementationOnce(async (params) => {
          const result = await converge(params);
          expect(result.updateOutcomes).toContainEqual(
            expect.objectContaining({ pluginId: "demo", status: "updated" }),
          );
          expect(await installed()).toBe(DEMO_PLUGIN_ARCHIVE_ENTRIES["index.js"]);
          expect(await record()).toBe("1.0.0");
          const ended = once(input, "end");
          input.end();
          await ended;
          expect(resolveCommandProcessSignal()?.aborted).toBe(true);
          return result;
        });
        const invocation = new CliPluginInvocationResources();
        try {
          await invocation.run(() =>
            windowsBoot.withBootPluginCommandStop(input, () =>
              maintainPlugins({ ...maintenanceOptions, timeoutMs: 30_000 }),
            ),
          );
          expect(boundary).toHaveBeenCalledOnce();
          expect(await installed()).toBe(DEMO_PLUGIN_ARCHIVE_ENTRIES["index.js"]);
          expect(await record()).toBe(version);
        } finally {
          input.destroy();
          await invocation.release();
        }
      },
    );
  } finally {
    await fixture.close();
  }
});
