import { once } from "node:events";
import fs from "node:fs/promises";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { recoverInstalledPluginConfigIds } from "../../commands/doctor/shared/installed-plugin-id-recovery.js";
import { seedRecoveryOwner } from "../../commands/doctor/shared/installed-plugin-id-recovery.test-support.js";
import { ConfigReadOnlyError } from "../../config/config-write-guard.js";
import { readConfigFileSnapshot, readConfigFileSnapshotForWrite } from "../../config/config.js";
import { withPluginCohortConfigCapture } from "../../config/plugin-cohort-recovery.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  recordDeferredPluginMigrations,
  type DeferredPluginMigration,
} from "../../infra/deferred-plugin-migrations.js";
import {
  installPackageDir,
  requestDeferredPackageDirInstall,
  resolvePackageDirInstallTransaction,
} from "../../infra/install-package-dir.js";
import * as temporaryState from "../../infra/tmp-openclaw-dir.js";
import { UpdateRequesterRevokedError } from "../../infra/update-requester-authority.js";
import {
  createUpdateRun,
  finishUpdateRun,
  getUpdateRunAsync,
  listUpdateRuns,
} from "../../infra/update-run-ledger.js";
import * as ledger from "../../infra/update-run-ledger.js";
import { renderUpdateRunSummary } from "../../infra/update-run-notice.js";
import { getUpdateRunHistoryStatusAsync } from "../../infra/update-run-reader.js";
import { loadPluginCohortRecovery } from "../../infra/update-run-recovery-store.js";
import { resolvePluginInstallTransactionRequest } from "../../plugins/install-transaction.js";
import { hashStableJson } from "../../plugins/installed-plugin-index-hash.js";
import { readPersistedInstalledPluginIndexInstallRecordsAsync } from "../../plugins/installed-plugin-index-records.js";
import { withPluginLifecycleLease } from "../../plugins/plugin-lifecycle-lease.js";
import * as registryRefresh from "../../plugins/registry-refresh.js";
import { seedInstalledPluginIndex } from "../../plugins/test-helpers/installed-plugin-index.js";
import { writeManagedNpmPlugin } from "../../plugins/test-helpers/managed-npm-plugin.js";
import {
  beginUpdatePluginCohort,
  settleUpdatePluginCohort,
} from "../../plugins/update-cohort-recovery.js";
import { CommandProcessCleanupError } from "../../process/exec-result.js";
import { resolveCommandProcessSignal } from "../../process/exec-spawn.js";
import { observeMainThreadSql } from "../../test-utils/main-thread-sql-spies.test-support.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { maintainPlugins } from "../../update/plugins.js";
import { CliPluginInvocationResources } from "../plugin-invocation-resources.js";
import * as shared from "./shared.js";
import * as failureRecovery from "./update-command-failure-recovery.js";
import { updateFinalizeCommand } from "./update-command-finalize.js";
import * as freshDoctor from "./update-command-fresh-doctor.js";
import { prepareFinalizationPackage } from "./update-command-lifecycle.test-support.js";
import * as triage from "./update-command-triage.js";

const mocks = vi.hoisted(() => ({ convergence: vi.fn() }));
vi.mock("../../commands/doctor/shared/post-core-plugin-convergence.js", () => ({
  runPostCorePluginConvergence: mocks.convergence,
}));
import { postCoreConvergenceResult } from "./update-cli-config.test-support.js";
import { withUpdateCommandExecutor } from "./update-command-executor.js";
import { updatePluginsAfterCoreUpdate } from "./update-command-plugins.js";
import { convergePostCoreUpdatePlugins } from "./update-command-resume.js";

afterEach(() => vi.restoreAllMocks());

function convergenceResult(config: OpenClawConfig) {
  return { ...postCoreConvergenceResult(), config };
}

function beginTestPluginCohort(
  state: OpenClawTestState,
  runId: string,
  fence: Parameters<typeof beginUpdatePluginCohort>[0]["fence"],
) {
  const runtime = { root: state.root, nodePath: process.execPath, buildId: "fixture" };
  return beginUpdatePluginCohort({
    runId,
    installKey: state.root,
    from: { ...runtime, version: "2026.10.9" },
    to: { ...runtime, version: "2026.10.10" },
    env: state.env,
    fence,
  });
}

it.each([
  { owner: "shipped post-core parent", postCore: true, requiresCohort: false, retained: false },
  { owner: "owning outer updater", postCore: false, requiresCohort: true, retained: false },
  { owner: "retained post-core parent", postCore: true, requiresCohort: false, retained: true },
])("keeps plugin publication bound to the $owner contract", async (scenario) => {
  await withOpenClawTestState(
    {
      label: "updater-cohort-parent-contract",
      env: { OPENCLAW_UPDATE_POST_CORE: scenario.postCore ? "1" : undefined },
    },
    async (state) => {
      await prepareUpdate(state, { plugins: { enabled: false } });
      const { runId } = createUpdateRun({ trigger: "cli" }, { env: state.env });
      const installPath = writeManagedNpmPlugin({
        stateDir: state.stateDir,
        packageName: "@example/next",
        pluginId: "next",
        version: "1.0.0",
      });
      const next = {
        next: {
          source: "npm" as const,
          spec: "@example/next@1.0.0",
          version: "1.0.0",
          installPath,
        },
      };
      if (!scenario.requiresCohort) {
        mocks.convergence.mockImplementationOnce(async ({ cfg }) => ({
          ...convergenceResult(cfg),
          changes: ["Installed managed fixture next."],
          installRecords: next,
        }));
      }
      await withUpdateCommandExecutor(runId, async (executor) => {
        const fence = await executor.enter(state.root);
        if (scenario.retained) {
          await beginTestPluginCohort(state, runId, fence);
        }
        const beforeCalls = mocks.convergence.mock.calls.length;
        const convergence = convergePostCoreUpdatePlugins({
          root: state.root,
          channel: "stable",
          requestedChannel: null,
          opts: { json: true, run: { runId, env: state.env, executorFence: fence } },
          requiresCohort: scenario.requiresCohort,
          timeoutMs: 1_000,
          assertCurrent: fence.assertCurrent,
        });
        if (scenario.requiresCohort) {
          await expect(convergence).rejects.toThrow(
            "The outer updater did not retain the plugin cohort before activation",
          );
          expect(mocks.convergence.mock.calls).toHaveLength(beforeCalls);
          expect(
            await readPersistedInstalledPluginIndexInstallRecordsAsync({ env: state.env }),
          ).toEqual({});
          return;
        }
        await convergence;
        expect(
          await readPersistedInstalledPluginIndexInstallRecordsAsync({ env: state.env }),
        ).toEqual(next);
        const pair = loadPluginCohortRecovery(runId, { env: state.env });
        if (scenario.retained) {
          expect(pair?.cohort).toMatchObject({ disposition: "pending", settledPublications: 0 });
          expect(pair?.cohort.publications).toContainEqual(
            expect.objectContaining({ kind: "records" }),
          );
        } else {
          expect(pair).toBeUndefined();
        }
      });
    },
  );
});

it.each([
  { parent: "run-bearing shipped post-core parent", runId: "run-without-executor" },
  { parent: "run-less legacy post-core parent", runId: undefined },
])("binds post-core convergence to the $parent contract", async ({ runId }) => {
  await withOpenClawTestState(
    {
      label: "updater-post-core-native-authority",
      env: { OPENCLAW_UPDATE_POST_CORE: "1", OPENCLAW_UPDATE_RUN_ID: runId },
    },
    async (state) => {
      await prepareUpdate(state, { plugins: { enabled: false } });
      const original = await fs.readFile(state.configPath, "utf8");
      if (!runId) {
        mocks.convergence.mockImplementationOnce(async ({ cfg }) => convergenceResult(cfg));
      }
      const convergence = convergePostCoreUpdatePlugins({
        root: state.root,
        channel: "stable",
        requestedChannel: null,
        opts: { json: true },
        timeoutMs: 1_000,
      });
      if (!runId) {
        await expect(convergence).resolves.toBeDefined();
        return;
      }
      await expect(convergence).rejects.toThrow(
        "Plugin cohort convergence requires its live outer update executor",
      );
      expect(await fs.readFile(state.configPath, "utf8")).toBe(original);
    },
  );
});

it("retains published artifacts when install commit cleanup fails", async () => {
  await withOpenClawTestState({ label: "updater-plugin-commit-cleanup" }, async (state) => {
    const prepared = await prepareUpdate(state, { plugins: { enabled: false } });
    const fence = { assertCurrent() {} };
    const { runId } = createUpdateRun({ trigger: "cli" }, { env: state.env });
    await beginTestPluginCohort(state, runId, fence);
    const files = [state.path("published-first"), state.path("published-second")];
    await Promise.all(files.map((file) => fs.writeFile(file, "published")));
    const failure = new Error("first package commit cleanup failed");
    const transactions = files.map((file, index) => ({
      commit: async () => {
        if (index === 0) {
          throw failure;
        }
      },
      rollback: vi.fn(() => fs.rm(file)),
    }));
    mocks.convergence.mockImplementationOnce(async (owner) => {
      const sink = resolvePluginInstallTransactionRequest(owner)?.transactionSink;
      if (!sink) {
        throw new Error("Convergence lost its deferred transaction sink");
      }
      sink.push(...transactions);
      return {
        ...convergenceResult(owner.cfg),
        installRecords: { first: { source: "archive" }, second: { source: "archive" } },
      };
    });
    await expect(
      updatePluginsAfterCoreUpdate({
        ...prepared,
        configWriteOptions: {},
        cohort: { runId, env: state.env, fence },
      }),
    ).rejects.toThrow("Plugin install transaction commit failed");
    expect(await readPersistedInstalledPluginIndexInstallRecordsAsync({ env: state.env })).toEqual({
      first: { source: "archive" },
      second: { source: "archive" },
    });
    expect(await Promise.all(files.map((file) => fs.readFile(file, "utf8")))).toEqual([
      "published",
      "published",
    ]);
    for (const transaction of transactions) {
      expect(transaction.rollback).not.toHaveBeenCalled();
    }
  });
});

it.each([
  { outcome: "owes the step", shape: "a cohort whose rollback restores the package" },
  { outcome: "fails", shape: "a cohort whose rollback fails", rollbackFails: true },
  { outcome: "fails", shape: "a cohort that also restores channel config", configChanged: true },
  {
    outcome: "fails",
    shape: "a cohort and a refused config write",
    failure: new ConfigReadOnlyError(),
  },
  {
    outcome: "fails",
    shape: "a cohort and a revoked requester",
    failure: new UpdateRequesterRevokedError(),
  },
  {
    outcome: "fails",
    shape: "a cohort and an unsettled child",
    failure: new CommandProcessCleanupError(),
  },
  { outcome: "fails", shape: "no cohort", cohort: false },
  { outcome: "commits", shape: "Windows boot EOF", cohort: false },
])(
  "$outcome after replacing a package with $shape",
  async ({
    outcome,
    rollbackFails = false,
    configChanged = false,
    failure = new Error("plugin registry exploded"),
    cohort = true,
  }) => {
    await withOpenClawTestState({ label: "updater-plugin-work-failed" }, async (state) => {
      const prepared = await prepareUpdate(state, { plugins: { enabled: false } });
      const originalConfig = await fs.readFile(state.configPath, "utf8");
      const fence = { assertCurrent() {} };
      const { runId } = createUpdateRun({ trigger: "cli" }, { env: state.env });
      if (cohort) {
        await beginTestPluginCohort(state, runId, fence);
      }
      const plugin = { stateDir: state.stateDir, packageName: "@example/owed", pluginId: "owed" };
      const installPath = writeManagedNpmPlugin({ ...plugin, version: "1.0.0" });
      const next = writeManagedNpmPlugin({
        ...plugin,
        stateDir: state.path("next"),
        version: "2.0.0",
      });
      const records = {
        owed: {
          source: "npm" as const,
          spec: "@example/owed@1.0.0",
          version: "1.0.0",
          installPath,
        },
      };
      await seedInstalledPluginIndex(records, {
        config: { plugins: { enabled: false } },
        env: state.env,
      });
      const installedVersion = async () =>
        JSON.parse(await fs.readFile(`${installPath}/package.json`, "utf8")).version;
      const input = outcome === "commits" ? new PassThrough() : undefined;
      const nextRecords = { owed: { ...records.owed, version: "2.0.0" } };
      const replaced: { deferred?: boolean; version?: string } = {};
      mocks.convergence.mockImplementationOnce(async (owner) => {
        const sink = resolvePluginInstallTransactionRequest(owner)?.transactionSink;
        replaced.deferred = sink !== undefined;
        const install = {
          sourceDir: next,
          targetDir: installPath,
          mode: "update" as const,
          timeoutMs: 10_000,
          copyErrorPrefix: "Failed to publish fixture plugin",
          hasDeps: false,
          depsLogMessage: "",
        };
        const published = await installPackageDir(
          sink ? requestDeferredPackageDirInstall(install) : install,
        );
        replaced.version = await installedVersion();
        const transaction = resolvePackageDirInstallTransaction(published);
        if (sink && transaction) {
          sink.push(
            rollbackFails
              ? {
                  commit: () => transaction.commit(),
                  rollback: async () => {
                    throw new Error("backup is gone");
                  },
                }
              : transaction,
          );
        }
        if (input) {
          expect(replaced.version).toBe("2.0.0");
          expect(await readPersistedInstalledPluginIndexInstallRecordsAsync()).toEqual(records);
          const eof = once(input, "end");
          input.end();
          await eof;
          expect(resolveCommandProcessSignal()?.aborted).toBe(true);
          return {
            ...convergenceResult(owner.cfg),
            changes: ["Installed owed 2.0.0"],
            installRecords: nextRecords,
          };
        }
        throw failure;
      });
      if (input) {
        const invocation = new CliPluginInvocationResources();
        try {
          await invocation.run(() =>
            maintainPlugins(
              { channel: "stable", timeoutMs: 1_000, acceptCapabilities: false },
              input,
            ),
          );
          expect(await installedVersion()).toBe("2.0.0");
          expect(await readPersistedInstalledPluginIndexInstallRecordsAsync()).toEqual(nextRecords);
        } finally {
          input.destroy();
          await invocation.release();
        }
        return;
      }
      const update = updatePluginsAfterCoreUpdate({
        ...prepared,
        configChanged,
        pluginInstallRecords: records,
        configWriteOptions: {},
        ...(cohort ? { cohort: { runId, env: state.env, fence } } : {}),
      });
      if (outcome === "owes the step") {
        await expect(update).resolves.toMatchObject({
          status: "warning",
          changed: false,
          warnings: [
            {
              reason: "plugin-convergence",
              message: "plugin registry exploded",
              guidance: ["openclaw update repair"],
            },
          ],
        });
      } else if (rollbackFails) {
        await expect(update).rejects.toThrow("Plugin install transaction rollback failed");
      } else {
        await expect(update).rejects.toBe(failure);
      }
      expect(replaced).toEqual({ deferred: cohort, version: "2.0.0" });
      expect(await installedVersion()).toBe(rollbackFails || !cohort ? "2.0.0" : "1.0.0");
      expect(
        await readPersistedInstalledPluginIndexInstallRecordsAsync({ env: state.env }),
      ).toEqual(records);
      expect(await fs.readFile(state.configPath, "utf8")).toBe(originalConfig);
    });
  },
);

it.each([
  { config: "writable", change: false },
  { config: "writable", change: true },
  { config: "writable", change: true, cohort: true },
  { config: "symlinked", change: false },
  { config: "symlinked", change: false, cohort: true },
  { config: "symlinked", change: false, pendingMigration: true },
  { config: "symlinked", change: true },
])(
  "publishes plugin records for a $config config: change=$change cohort=$cohort pendingMigration=$pendingMigration",
  async ({ config, change, cohort = false, pendingMigration = false }) => {
    await withOpenClawTestState({ label: `updater-unchanged-config-${config}` }, async (state) => {
      const pending: DeferredPluginMigration = {
        pluginId: "canvas",
        reason: "Canvas document migration is unfinished.",
        command: "openclaw doctor --fix",
        requiresStateMigration: true,
        configPaths: [["canvasHost"]],
        validationExcludedPaths: [["canvasHost"]],
      };
      const prepared = await prepareUpdate(state, {
        plugins: { enabled: false },
        ...(pendingMigration ? { canvasHost: { root: "/retained/canvas-documents" } } : {}),
      });
      if (pendingMigration) {
        await recordDeferredPluginMigrations({ pending: [pending] });
        prepared.configSnapshot = await readConfigFileSnapshot({
          deferredPluginMigrations: [pending],
        });
        expect(prepared.configSnapshot.valid).toBe(true);
        expect((await readConfigFileSnapshot()).valid).toBe(false);
      }
      if (config === "symlinked") {
        const managed = state.path("managed-config");
        await fs.mkdir(managed);
        await fs.rename(state.configPath, `${managed}/openclaw.json`);
        await fs.symlink(`${managed}/openclaw.json`, state.configPath);
      }
      const original = await fs.readFile(state.configPath, "utf8");
      const runId = cohort ? createUpdateRun({ trigger: "cli" }, { env: state.env }).runId : "";
      const fence = { assertCurrent() {} };
      if (cohort) {
        await beginTestPluginCohort(state, runId, fence);
      }
      const installPath = writeManagedNpmPlugin({
        stateDir: state.stateDir,
        packageName: "@example/next",
        pluginId: "next",
        version: "1.0.0",
      });
      const next = {
        next: {
          source: "npm" as const,
          spec: "@example/next@1.0.0",
          version: "1.0.0",
          installPath,
        },
      };
      mocks.convergence.mockImplementationOnce(async ({ cfg }) => ({
        ...convergenceResult(cfg),
        changes: ["Installed fixture next."],
        ...(change
          ? {
              config: {
                ...cfg,
                plugins: { ...cfg.plugins, entries: { next: { enabled: false } } },
              },
              configChanges: ["Disabled fixture next."],
            }
          : {}),
        installRecords: next,
      }));
      const run = () =>
        updatePluginsAfterCoreUpdate({
          ...prepared,
          configChanged: false,
          configWriteOptions: pendingMigration ? { deferredPluginMigrations: [pending] } : {},
          ...(cohort ? { cohort: { runId, env: state.env, fence } } : {}),
        });
      const update = cohort
        ? withPluginCohortConfigCapture(
            { runId, installKey: state.root, env: state.env, assertCurrent() {} },
            run,
          )
        : run();
      const refused = change && config !== "writable";
      if (refused) {
        await expect(update).rejects.toThrow("is a symlink");
      } else {
        const result = await update;
        expect(result, JSON.stringify(result.warnings)).toMatchObject({
          status: "ok",
          changed: true,
        });
      }
      expect(
        await readPersistedInstalledPluginIndexInstallRecordsAsync({ env: state.env }),
      ).toEqual(refused ? {} : next);
      const saved = await fs.readFile(state.configPath, "utf8");
      if (change && !refused) {
        expect(JSON.parse(saved).plugins.entries).toEqual({ next: { enabled: false } });
      } else {
        expect(saved).toBe(original);
      }
      if (cohort) {
        await settleUpdatePluginCohort({ runId, env: state.env, fence, action: "rollback" });
        expect(await fs.readFile(state.configPath, "utf8")).toBe(original);
      }
      if (config === "symlinked") {
        expect((await fs.lstat(state.configPath)).isSymbolicLink()).toBe(true);
      }
    });
  },
);

it.each([false, true])(
  "binds records-only publication to the planned config link (link re-pointed=%s)",
  async (repointed) => {
    await withOpenClawTestState({ label: "updater-records-only-link" }, async (state) => {
      const prepared = await prepareUpdate(state, { plugins: { enabled: false } });
      const managed = state.path("managed-config");
      await fs.mkdir(managed);
      await fs.rename(state.configPath, `${managed}/openclaw.json`);
      await fs.writeFile(`${managed}/other.json`, JSON.stringify({ gateway: { port: 19003 } }));
      await fs.symlink(`${managed}/openclaw.json`, state.configPath);
      const planned = await readConfigFileSnapshotForWrite();
      mocks.convergence.mockImplementationOnce(async ({ cfg }) => {
        if (repointed) {
          await fs.rm(state.configPath);
          await fs.symlink(`${managed}/other.json`, state.configPath);
        }
        return {
          ...convergenceResult(cfg),
          changes: ["Installed fixture next."],
          installRecords: { next: { source: "archive" } },
        };
      });
      const update = updatePluginsAfterCoreUpdate({
        ...prepared,
        configSnapshot: planned.snapshot,
        configChanged: false,
        configWriteOptions: planned.writeOptions,
      });
      if (repointed) {
        await expect(update).rejects.toThrow("config target changed since last load");
      } else {
        await expect(update).resolves.toMatchObject({ status: "ok", changed: true });
      }
      expect(
        await readPersistedInstalledPluginIndexInstallRecordsAsync({ env: state.env }),
      ).toEqual(repointed ? {} : { next: { source: "archive" } });
    });
  },
);

it.each([
  { edit: "a valid unrelated setting", invalid: false },
  { edit: "an invalid value", invalid: true },
])("publishes records-only around a later config edit with $edit", async ({ invalid }) => {
  await withOpenClawTestState({ label: "updater-unchanged-config-raced" }, async (state) => {
    const prepared = await prepareUpdate(state, { plugins: { enabled: false } });
    mocks.convergence.mockImplementationOnce(async ({ cfg }) => ({
      ...convergenceResult(cfg),
      changes: ["Installed fixture next."],
      installRecords: { next: { source: "archive" } },
    }));
    const edited = { plugins: { enabled: false }, gateway: { port: invalid ? "invalid" : 19002 } };
    const result = await updatePluginsAfterCoreUpdate({
      ...prepared,
      configChanged: false,
      configWriteOptions: {
        beforeCommit: async () => {
          await fs.writeFile(state.configPath, JSON.stringify(edited));
        },
      },
    });
    expect(result.status).toBe(invalid ? "warning" : "ok");
    if (invalid) {
      expect(result.warnings).toContainEqual(
        expect.objectContaining({ reason: "plugin-config-conflict" }),
      );
    }
    expect(await readPersistedInstalledPluginIndexInstallRecordsAsync({ env: state.env })).toEqual(
      invalid ? {} : { next: { source: "archive" } },
    );
    expect(JSON.parse(await fs.readFile(state.configPath, "utf8"))).toEqual(edited);
  });
});

async function prepareUpdate(state: OpenClawTestState, config: OpenClawConfig) {
  const control = state.path("control");
  await fs.mkdir(control, { mode: 0o700 });
  vi.spyOn(temporaryState, "resolvePreferredOpenClawTmpDir").mockReturnValue(control);
  await state.writeConfig(config);
  await seedInstalledPluginIndex({}, { config, env: state.env });
  return {
    root: state.root,
    channel: "stable" as const,
    configSnapshot: await readConfigFileSnapshot(),
    configChanged: true,
    pluginInstallRecords: {},
    timeoutMs: 1_000,
    json: true,
  };
}

it.each(["unrelated", "same-value", "conflict", "include"])(
  "settles plugin finalization after a %s config write",
  async (change) => {
    await withOpenClawTestState({ label: `updater-config-${change}` }, async (state) => {
      const config: OpenClawConfig = {
        plugins: { enabled: false, entries: { fixture: { enabled: true } } },
        gateway: { port: 18789 },
      };
      const prepared = await prepareUpdate(state, config);
      if (change === "include") {
        await fs.writeFile(state.statePath("plugins.json"), JSON.stringify(config.plugins));
        await state.writeConfig({ ...config, plugins: { $include: "./plugins.json" } });
        prepared.configSnapshot = await readConfigFileSnapshot();
      }
      expect(prepared.configSnapshot.valid).toBe(true);
      const preparedWrite = await readConfigFileSnapshotForWrite();
      mocks.convergence.mockImplementationOnce(async ({ cfg }) => {
        const concurrent = {
          ...config,
          gateway: { port: 19001 },
          plugins: {
            ...config.plugins,
            entries: { fixture: { enabled: change === "unrelated" || change === "include" } },
          },
        };
        if (change === "include") {
          await fs.writeFile(
            state.statePath("plugins.json"),
            JSON.stringify({ ...concurrent.plugins, allow: ["fixture"] }),
          );
        } else {
          await state.writeConfig(concurrent);
        }
        return {
          ...convergenceResult(cfg),
          config: {
            ...cfg,
            plugins: {
              ...cfg.plugins,
              entries: change === "conflict" ? {} : { fixture: { enabled: false } },
            },
          },
          configChanges: ["Reconciled fixture policy."],
          installRecords: { fixture: { source: "archive" } },
        };
      });
      const result = await updatePluginsAfterCoreUpdate({
        ...prepared,
        configWriteOptions: preparedWrite.writeOptions,
      });
      const saved = (await readConfigFileSnapshot()).sourceConfig;
      expect(saved.gateway?.port).toBe(change === "include" ? 18789 : 19001);
      expect(saved.plugins?.entries?.fixture?.enabled).toBe(false);
      if (change === "include") {
        expect(saved.plugins?.allow).toEqual(["fixture"]);
        expect(JSON.parse(await fs.readFile(state.configPath, "utf8")).plugins).toEqual({
          $include: "./plugins.json",
        });
      }
      expect(result.status).toBe(change === "conflict" ? "warning" : "ok");
      expect(
        await readPersistedInstalledPluginIndexInstallRecordsAsync({ env: state.env }),
      ).toEqual(change === "conflict" ? {} : { fixture: { source: "archive" } });
      if (change === "conflict") {
        expect(result.configChanges ?? []).toEqual([]);
        expect(result.warnings).toContainEqual(
          expect.objectContaining({
            reason: "plugin-config-conflict",
            guidance: ["openclaw plugins doctor", "openclaw doctor --fix"],
          }),
        );
      }
    });
  },
);

it.each([1, 5])("bounds publication retries after %s late writes", async (writes) => {
  await withOpenClawTestState(
    {
      label: `updater-late-writes-${writes}`,
      env: { UPDATER_RETRY_TOKEN: "synthetic-before-retry" },
    },
    async (state) => {
      const config = {
        plugins: {
          enabled: false,
          entries: { fixture: { enabled: true, config: { apiKey: "${UPDATER_RETRY_TOKEN}" } } },
        },
        gateway: { port: 18789, auth: { token: "${UPDATER_RETRY_TOKEN}" } },
      };
      const prepared = await prepareUpdate(state, config);
      const originalInclude = JSON.stringify(config.plugins);
      await fs.writeFile(state.statePath("plugins.json"), originalInclude);
      await state.writeConfig({ ...config, plugins: { $include: "./plugins.json" } });
      prepared.configSnapshot = await readConfigFileSnapshot();
      const preparedWrite = await readConfigFileSnapshotForWrite();
      mocks.convergence.mockImplementationOnce(async ({ cfg }) => ({
        ...convergenceResult(cfg),
        config: {
          ...cfg,
          plugins: {
            ...cfg.plugins,
            entries: { fixture: { ...cfg.plugins.entries.fixture, enabled: false } },
          },
        },
        installRecords: { fixture: { source: "archive" } },
      }));
      let attempts = 0;
      const result = await updatePluginsAfterCoreUpdate({
        ...prepared,
        configWriteOptions: {
          ...preparedWrite.writeOptions,
          beforeCommit: async () => {
            attempts += 1;
            if (attempts <= writes) {
              if (attempts === 1) {
                process.env.UPDATER_RETRY_TOKEN = "synthetic-after-retry";
                await fs.writeFile(
                  state.statePath("plugins-next.json"),
                  JSON.stringify({ ...config.plugins, allow: ["fixture"] }),
                );
              }
              await state.writeConfig({
                ...config,
                plugins: { $include: "./plugins-next.json" },
                gateway: { ...config.gateway, port: 19000 + attempts },
              });
            }
          },
        },
      });
      expect(attempts).toBe(writes === 1 ? 2 : 5);
      expect(result.status).toBe(writes === 1 ? "ok" : "warning");
      expect((await readConfigFileSnapshot()).sourceConfig.gateway?.port).toBe(19000 + writes);
      const root = JSON.parse(await fs.readFile(state.configPath, "utf8"));
      expect(root.plugins).toEqual({ $include: "./plugins-next.json" });
      expect(root.gateway.auth.token).toBe("${UPDATER_RETRY_TOKEN}");
      expect(await fs.readFile(state.statePath("plugins.json"), "utf8")).toBe(originalInclude);
      expect(JSON.parse(await fs.readFile(state.statePath("plugins-next.json"), "utf8"))).toEqual({
        ...config.plugins,
        allow: ["fixture"],
        entries: {
          fixture: {
            enabled: writes !== 1,
            config: { apiKey: "${UPDATER_RETRY_TOKEN}" },
          },
        },
      });
      expect(
        await readPersistedInstalledPluginIndexInstallRecordsAsync({ env: state.env }),
      ).toEqual(writes === 1 ? { fixture: { source: "archive" } } : {});
    },
  );
});

it.each([
  "records only",
  "records and config",
  "unchanged",
  "completed history",
  "later failure",
  "standalone refresh failure",
  "standalone convergence failure",
  "standalone receipt write failure",
  "standalone receipt unavailable",
] as const)(
  "runs the original-state copy before plugin records publish, never without a change (%s)",
  async (shape) => {
    const standalone = shape.startsWith("standalone");
    const receiptRetry = shape.startsWith("standalone receipt");
    const history = shape === "completed history" || shape === "later failure";
    const changesConfig = shape === "records and config" || history || standalone;
    const runId = "00000000-0000-4000-8000-000000000091";
    await withOpenClawTestState(
      {
        label: "updater-plugin-copy-first",
        env: {
          OPENCLAW_UPDATE_RUN_ID: history ? runId : undefined,
          ...(standalone
            ? { OPENCLAW_SERVICE_REPAIR_POLICY: "external", OPENCLAW_UPDATE_POST_CORE: undefined }
            : {}),
        },
      },
      async (state) => {
        const config: OpenClawConfig = { plugins: { enabled: false } };
        const prepared = await prepareUpdate(state, config);
        const preparedWrite = await readConfigFileSnapshotForWrite();
        const records = { next: { source: "archive" as const } };
        mocks.convergence.mockImplementationOnce(async ({ cfg }) => ({
          ...convergenceResult(cfg),
          ...(shape === "unchanged"
            ? {}
            : { changes: ["Installed fixture next."], installRecords: records }),
          ...(changesConfig
            ? {
                config: {
                  ...cfg,
                  plugins: { ...cfg.plugins, entries: { next: { enabled: true } } },
                },
                configChanges: ["Enabled fixture next."],
              }
            : {}),
        }));
        const terminal = history
          ? finishUpdateRun(
              createUpdateRun({ runId, trigger: "cli" }, { env: state.env }).runId,
              shape === "completed history"
                ? { status: "skipped", reason: "already-current" }
                : { status: "succeeded" },
              { env: state.env },
            )
          : undefined;
        if (shape === "completed history") {
          expect(
            (
              await getUpdateRunHistoryStatusAsync(
                { env: state.env },
                { includeConfigMigrations: true },
              )
            ).lastRun,
          ).toBeUndefined();
        }
        const failure = new Error(
          shape === "standalone convergence failure"
            ? "target config convergence failed"
            : "registry refresh failed",
        );
        if (shape === "later failure" || shape === "standalone refresh failure") {
          vi.spyOn(
            registryRefresh,
            "refreshPluginRegistryAfterConfigMutation",
          ).mockRejectedValueOnce(failure);
        }
        if (standalone) {
          await prepareFinalizationPackage(state.root);
          vi.spyOn(shared, "resolveUpdateRoot").mockResolvedValue(state.root);
          vi.spyOn(freshDoctor, "runUpdateFinalizationDoctorInFreshProcess").mockResolvedValue(
            undefined,
          );
          const completion = vi.spyOn(freshDoctor, "completePostCorePluginUpdate");
          let receiptAttempts = 0;
          let receiptWrites = 0;
          if (receiptRetry) {
            const record = ledger.recordUpdateRunStep;
            vi.spyOn(ledger, "recordUpdateRunStep").mockImplementation((...args) => {
              if (args[1].step === "plugins:config" && ++receiptAttempts === 1) {
                if (shape === "standalone receipt unavailable") {
                  return undefined;
                }
                throw new Error("early history write failed");
              }
              return record(...args);
            });
            completion.mockImplementation(async ({ pluginUpdate }) => ({
              pluginUpdate,
              configSnapshot: await readConfigFileSnapshot(),
            }));
          } else {
            completion.mockRejectedValueOnce(failure);
          }
          vi.spyOn(failureRecovery, "verifyUpdateFailureRecovery").mockImplementation(
            async ({ result }) => result,
          );
          vi.spyOn(triage, "withUpdateFailureTriage").mockImplementation(
            async (_opts, _target, run) => run(),
          );
          expect(process.env.OPENCLAW_UPDATE_RUN_ID).toBeUndefined();
          expect(listUpdateRuns({}, { env: state.env })).toEqual([]);
          const sql = observeMainThreadSql({
            onStatement(statement) {
              if (/^update /iu.test(statement) && /config_migrations_json/u.test(statement)) {
                receiptWrites++;
              }
            },
          });
          try {
            const pending = updateFinalizeCommand({
              json: true,
              yes: true,
              deferCompletionCache: true,
            });
            if (receiptRetry) {
              await expect(pending).resolves.toBeUndefined();
            } else {
              await expect(pending).rejects.toBe(failure);
            }
          } finally {
            sql.restore();
          }
          expect(process.env.OPENCLAW_UPDATE_RUN_ID).toBeUndefined();
          const runs = listUpdateRuns({}, { env: state.env });
          expect(runs).toHaveLength(1);
          const retained = await getUpdateRunAsync(runs[0]!.runId, { env: state.env }, true);
          expect(
            await readPersistedInstalledPluginIndexInstallRecordsAsync({ env: state.env }),
          ).toEqual(records);
          expect(JSON.parse(await fs.readFile(state.configPath, "utf8"))).toMatchObject({
            plugins: { entries: { next: { enabled: true } } },
          });
          expect(freshDoctor.completePostCorePluginUpdate).toHaveBeenCalledTimes(
            shape === "standalone convergence failure" || receiptRetry ? 1 : 0,
          );
          expect(retained).toMatchObject({
            status: receiptRetry ? "succeeded" : "failed",
            phase: "finished",
            configMigrations: [{ kind: "migration", message: "Enabled fixture next." }],
          });
          expect(receiptWrites).toBe(1);
          if (receiptRetry) {
            expect(receiptAttempts).toBe(2);
            expect(renderUpdateRunSummary(retained!)).toContain("Enabled fixture next.");
          }
          return;
        }
        const indexAtCopy: unknown[] = [];
        const pending = updatePluginsAfterCoreUpdate({
          ...prepared,
          configChanged: false,
          configWriteOptions: preparedWrite.writeOptions,
          beforeRecordPublication: async () => {
            indexAtCopy.push(
              await readPersistedInstalledPluginIndexInstallRecordsAsync({ env: state.env }),
            );
          },
        });
        let result: Awaited<ReturnType<typeof updatePluginsAfterCoreUpdate>> | undefined;
        if (shape === "later failure") {
          await expect(pending).rejects.toThrow("registry refresh failed");
        } else {
          result = await pending;
        }
        expect(indexAtCopy.slice(0, 1)).toEqual(shape === "unchanged" ? [] : [{}]);
        const persisted = await readPersistedInstalledPluginIndexInstallRecordsAsync({
          env: state.env,
        });
        expect(persisted).toEqual(shape === "unchanged" ? {} : records);
        if (result) {
          expect(result.reloadTargets).toEqual(
            shape === "unchanged"
              ? undefined
              : [{ pluginId: "next", installHash: hashStableJson(persisted?.next) }],
          );
          expect(
            result.configChanges?.filter((change) => change.kind === "migration") ?? [],
          ).toEqual(
            changesConfig && !history
              ? [{ kind: "migration", message: "Enabled fixture next." }]
              : [],
          );
        }
        if (history) {
          const retained = await getUpdateRunAsync(runId, { env: state.env }, true);
          expect(retained).toMatchObject({
            status: terminal!.status,
            phase: "finished",
            finishedAtMs: terminal!.finishedAtMs,
            configMigrations: [{ kind: "migration", message: "Enabled fixture next." }],
          });
          expect(renderUpdateRunSummary(retained!)).toContain("Enabled fixture next.");
          expect(
            (
              await getUpdateRunHistoryStatusAsync(
                { env: state.env },
                { includeConfigMigrations: true },
              )
            ).lastRun?.configMigrations,
          ).toEqual(retained?.configMigrations);
        }
        if (changesConfig) {
          const saved = (await readConfigFileSnapshot()).sourceConfig;
          expect(saved.plugins?.entries?.next?.enabled).toBe(true);
        }
      },
    );
  },
);

it("prints each skipped plugin and its reason after the update counts", async () => {
  await withOpenClawTestState({ label: "updater-plugin-skip-reasons" }, async (state) => {
    const prepared = await prepareUpdate(state, { plugins: { enabled: false } });
    const message = "Package is managed outside OpenClaw.";
    mocks.convergence.mockImplementationOnce(async ({ cfg: candidate }) => ({
      ...convergenceResult(candidate),
      outcomes: [{ pluginId: "cursor-cli", status: "skipped", message }],
    }));
    const log = vi.fn();
    await updatePluginsAfterCoreUpdate({
      ...prepared,
      configWriteOptions: {},
      json: false,
      runtime: { log, error: vi.fn(), exit: vi.fn() },
    });
    expect(log).toHaveBeenCalledWith(expect.stringContaining("1 skipped"));
    expect(log).toHaveBeenCalledWith(expect.stringContaining(`cursor-cli: ${message}`));
  });
});

it("refuses records-only publication when update authority is revoked before the index write", async () => {
  await withOpenClawTestState({ label: "updater-records-only-revoked" }, async (state) => {
    const prepared = await prepareUpdate(state, { plugins: { enabled: false } });
    const originalConfig = await fs.readFile(state.configPath, "utf8");
    const controller = new AbortController();
    const assertCurrent = () => controller.signal.throwIfAborted();
    mocks.convergence.mockImplementationOnce(async ({ cfg: candidate }) => ({
      ...convergenceResult(candidate),
      changes: ["Installed fixture next."],
      installRecords: { next: { source: "archive" } },
    }));
    const refresh = vi.spyOn(registryRefresh, "refreshPluginRegistryAfterConfigMutation");
    await expect(
      withPluginLifecycleLease({ assertCurrent }, () =>
        updatePluginsAfterCoreUpdate({
          ...prepared,
          configChanged: false,
          configWriteOptions: { beforeCommit: () => controller.abort(new Error("revoked")) },
          assertCurrent,
        }),
      ),
    ).rejects.toThrow("revoked");
    expect(refresh).not.toHaveBeenCalled();
    expect(await fs.readFile(state.configPath, "utf8")).toBe(originalConfig);
    expect(await readPersistedInstalledPluginIndexInstallRecordsAsync({ env: state.env })).toEqual(
      {},
    );
  });
});

it("rolls back the tentative index after a config failure under a live owner", async () => {
  await withOpenClawTestState({ label: "updater-plugin-config-failed" }, async (state) => {
    const prepared = await prepareUpdate(state, { plugins: { enabled: false } });
    const originalConfig = await fs.readFile(state.configPath, "utf8");
    const controller = new AbortController();
    const refusal = new Error("updater config refusal");
    const assertCurrent = () => controller.signal.throwIfAborted();
    mocks.convergence.mockImplementationOnce(async ({ cfg: candidate }) => {
      await Promise.resolve();
      return {
        ...convergenceResult(candidate),
        config: { ...candidate, plugins: { ...candidate.plugins, allow: ["next"] } },
        installRecords: { next: { source: "archive" } },
      };
    });
    const params = {
      ...prepared,
      configWriteOptions: {
        beforeCommit: () => {
          throw refusal;
        },
      },
      assertCurrent,
    };
    await expect(
      withPluginLifecycleLease({ assertCurrent }, () => updatePluginsAfterCoreUpdate(params)),
    ).rejects.toBe(refusal);
    expect(controller.signal.aborted).toBe(false);
    expect(await fs.readFile(state.configPath, "utf8")).toBe(originalConfig);
    expect(await readPersistedInstalledPluginIndexInstallRecordsAsync({ env: state.env })).toEqual(
      {},
    );
  });
});
it.each([true, false])(
  "preserves reference activation only with explicit intent=%s",
  async (explicit) => {
    await withOpenClawTestState(
      { label: `updater-reference-${explicit}`, env: { BROWSER_BIN: "/fixture/browser" } },
      async (state) => {
        const prepared = await prepareUpdate(state, {
          plugins: { enabled: false },
          browser: { executablePath: "$${BROWSER_BIN}" },
        });
        const snapshot = prepared.configSnapshot;
        expect(snapshot.valid).toBe(true);
        expect(snapshot.sourceConfig.browser?.executablePath).toBe("${BROWSER_BIN}");
        mocks.convergence.mockImplementationOnce(async ({ cfg: candidate }) => ({
          ...convergenceResult(candidate),
          config: { ...candidate, plugins: { ...candidate.plugins, allow: ["fixture"] } },
        }));
        await updatePluginsAfterCoreUpdate({
          ...prepared,
          configWriteOptions: {
            explicitSetPaths: explicit ? [["browser", "executablePath"]] : undefined,
          },
        });
        const written = JSON.parse(await fs.readFile(state.configPath, "utf8"));
        expect(written.browser.executablePath).toBe(
          explicit ? "${BROWSER_BIN}" : "$${BROWSER_BIN}",
        );
        expect(
          await readPersistedInstalledPluginIndexInstallRecordsAsync({ env: state.env }),
        ).toEqual({});
      },
    );
  },
);
it.each([false, true])(
  "revalidates against the new host and fences later drift=%s",
  async (drift) => {
    await withOpenClawTestState(
      {
        label: "updater-recovery-host",
        env: {
          OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
          OPENCLAW_COMPATIBILITY_HOST_VERSION: "2026.1.1",
        },
      },
      async (state) => {
        await fs.writeFile(state.path("package.json"), JSON.stringify({ version: "2099.1.1" }));
        const prepared = await prepareUpdate(state, {
          plugins: { enabled: false, entries: { qqbot: { enabled: false } } },
        });
        const original = await fs.readFile(state.configPath, "utf8");
        let ownerRoot = "";
        let reachedCommit = false;
        mocks.convergence.mockImplementationOnce(
          async ({ cfg: candidate, compatibilityHostVersion, env }) => {
            const owner = await seedRecoveryOwner(state, candidate, {
              minHostVersion: ">=2099.1.1",
            });
            ownerRoot = owner.root;
            const recovery = await recoverInstalledPluginConfigIds(candidate, {
              ...env,
              OPENCLAW_COMPATIBILITY_HOST_VERSION: compatibilityHostVersion,
              OPENCLAW_UPDATE_POST_CORE_CONVERGENCE: "1",
            });
            expect(recovery.recovery.size).toBe(1);
            return {
              ...convergenceResult(recovery.config),
              config: recovery.config,
              configChanges: recovery.changes,
              installedPluginIdRecovery: recovery.recovery,
              installRecords: owner.records,
            };
          },
        );
        const update = updatePluginsAfterCoreUpdate({
          ...prepared,
          configWriteOptions: {
            beforeCommit: async () => {
              reachedCommit = true;
              if (drift) {
                await fs.appendFile(`${ownerRoot}/openclaw.plugin.json`, "\n");
              }
            },
          },
        });
        if (drift) {
          await expect(update).rejects.toThrow("Plugin ownership changed");
          expect(reachedCommit).toBe(true);
          expect(await fs.readFile(state.configPath, "utf8")).toBe(original);
        } else {
          await update;
          const saved = JSON.parse(await fs.readFile(state.configPath, "utf8"));
          expect(saved.plugins.entries).toEqual({ "openclaw-qqbot": { enabled: false } });
        }
      },
    );
  },
);
vi.mock("../../plugins/official-external-plugin-catalog.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../plugins/official-external-plugin-catalog.js")>();
  return {
    ...actual,
    resolveOfficialExternalPluginLegacyIds: (
      entry: Parameters<typeof actual.resolveOfficialExternalPluginLegacyIds>[0],
    ) =>
      actual.resolveOfficialExternalPluginId(entry) === "openclaw-qqbot"
        ? ["qqbot"]
        : actual.resolveOfficialExternalPluginLegacyIds(entry),
  };
});
