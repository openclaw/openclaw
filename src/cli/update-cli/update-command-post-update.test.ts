import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import * as temporaryState from "../../infra/tmp-openclaw-dir.js";
import { createRetainedUpdateRecovery } from "../../infra/update-retained-recovery.test-support.js";
import {
  createUpdateRun,
  getUpdateRun,
  readOwedUpdateSteps,
  recordUpdateRunVerification,
} from "../../infra/update-run-ledger.js";
import { loadUpdateRecovery } from "../../infra/update-run-recovery.js";
import { defaultRuntime } from "../../runtime.js";
import { closeOpenClawStateDatabaseForTest } from "../../state/openclaw-state-db.js";
import { createNodeEvalArgs, resolveTestNodeExecPath } from "../../test-utils/node-process.js";
import { registerMaintenanceCommands } from "../program/register.maintenance.js";
import { registerCurrentCoreServiceReceiptTests } from "./update-command-current-core-service-receipt.test-support.js";
import {
  createManagedServiceIdentityFixture,
  registerServiceInstallationConvergenceTests,
  finishSuccessfulPackageSwitch,
  expectFailureReport,
  expectUpdateFailure,
  managedServiceState,
  mockVerifiedGatewayRun,
  programArguments,
  registerForegroundFinalizationTests,
  registerVerifiedActivationFailureTests,
  registerManagedInstallEnvironmentTest,
  recordVerifiedGatewayRun,
  successfulPluginUpdate,
  runFinalizationFailureWithNativeExecutor,
  taskRecovery,
  validConfigSnapshot,
} from "./update-command-post-update.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const mocks = vi.hoisted(() => ({
  parkForeground: vi.fn(),
  checkCompletionStatus: vi.fn(),
  completePluginUpdate: vi.fn(),
  ensureCompletionCache: vi.fn(),
  loadPluginRecords: vi.fn(),
  markSentinelFailure: vi.fn(async () => undefined),
  printResult: vi.fn(),
  readConfig: vi.fn(),
  createServiceConfigIO: vi.fn(),
  readServiceState: vi.fn(),
  restartService: vi.fn<typeof import("./update-command-service.js").maybeRestartService>(),
  stopService:
    vi.fn<
      typeof import("./update-command-service.js").maybeStopManagedServiceBeforeMutableUpdate
    >(),
  revalidateService:
    vi.fn<
      typeof import("./update-command-service-revalidation.js").revalidateManagedGatewayServiceAfterUpdate
    >(),
  updatePlugins: vi.fn(),
  writeSentinel: vi.fn<
    typeof import("./update-command-result.js").writeControlPlaneUpdateRestartSentinelBestEffort
  >(async () => undefined),
}));

vi.mock("../../infra/update-managed-service-handoff.js", async (original) => ({
  ...(await original<typeof import("../../infra/update-managed-service-handoff.js")>()),
  parkForegroundUpdateHandoff: mocks.parkForeground,
}));
vi.mock("./progress.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./progress.js")>()),
  printResult: mocks.printResult,
  prepareResult:
    async (...args: Parameters<typeof import("./progress.js").printResult>) =>
    () =>
      mocks.printResult(...args.slice(0, 3)),
}));
vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  readConfigFileSnapshot: mocks.readConfig,
}));
vi.mock("../../config/io.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/io.js")>()),
  createConfigIO: mocks.createServiceConfigIO,
}));
vi.mock("../../daemon/service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../daemon/service.js")>()),
  readGatewayServiceState: mocks.readServiceState,
}));
vi.mock("../../commands/doctor-completion.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../commands/doctor-completion.js")>()),
  checkShellCompletionStatus: mocks.checkCompletionStatus,
  ensureCompletionCacheExists: mocks.ensureCompletionCache,
}));
vi.mock("../../plugins/installed-plugin-index-records.js", () => ({
  loadInstalledPluginIndexInstallRecords: mocks.loadPluginRecords,
}));
vi.mock("./update-command-config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./update-command-config.js")>()),
  persistRequestedUpdateChannel: async (params: { configSnapshot: unknown }) =>
    params.configSnapshot,
  preparePostCorePluginConfig: async () => ({
    configSnapshot: await mocks.readConfig(),
    configWriteOptions: {},
    configChanged: false,
    restoredAuthoredChannels: [],
  }),
}));
vi.mock("./update-command-fresh-doctor.js", () => ({
  completePostCorePluginUpdate: mocks.completePluginUpdate,
}));
vi.mock("./update-command-plugins.js", () => ({
  updatePluginsAfterCoreUpdate: mocks.updatePlugins,
}));
vi.mock("./update-command-service-revalidation.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./update-command-service-revalidation.js")>()),
  revalidateManagedGatewayServiceAfterUpdate: mocks.revalidateService,
}));
vi.mock("./update-command-service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./update-command-service.js")>()),
  maybeRestartService: mocks.restartService,
  maybeStopManagedServiceBeforeMutableUpdate: mocks.stopService,
}));
vi.mock("./update-command-result.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./update-command-result.js")>()),
  markControlPlaneUpdateRestartSentinelFailureBestEffort: mocks.markSentinelFailure,
  writeControlPlaneUpdateRestartSentinelBestEffort: mocks.writeSentinel,
}));

import { expectPartialCall } from "../../test-utils/expect-partial-call.js";
import { writeFixtureJson } from "../cli-fixtures.test-support.js";
import { createCliTtyMock } from "../test-runtime-capture.js";
import { registerMaintenanceContentionTests } from "./update-command-maintenance-contention.test-support.js";
import * as postCoreModule from "./update-command-post-core.js";
import { registerBoundaryFinalizationControls } from "./update-command-post-update-boundary.test-support.js";
import { finishUpdate } from "./update-command-post-update.js";
import * as rollbackModule from "./update-command-rollback.js";
import { registerStaleSessionReceiptUpdateTest } from "./update-command-stale-session-receipt.test-support.js";

type FinishUpdateParams = Parameters<typeof finishUpdate>[0];
const ttyMock = createCliTtyMock([process.stdin]);

type OrderedMock = { mock: { invocationCallOrder: number[] } };
function expectBefore(first: OrderedMock, second: OrderedMock, firstIndex = 0, secondIndex = 0) {
  expect(first.mock.invocationCallOrder[firstIndex]).toBeLessThan(
    second.mock.invocationCallOrder[secondIndex] ?? Number.POSITIVE_INFINITY,
  );
}

function expectReportedFailure(reason: string) {
  expect(mocks.printResult).toHaveBeenCalledOnce();
  expectFailureReport(mocks.printResult, reason, expect.objectContaining({ json: true }));
  expect(mocks.writeSentinel.mock.lastCall?.[0].result).toEqual(
    mocks.printResult.mock.lastCall?.[0],
  );
}

afterEach(() => {
  closeOpenClawStateDatabaseForTest();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  ttyMock.restore();
});

describe("successful update finalization ordering", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    const control = tempDirs.make("post-update-native-control-");
    await fs.chmod(control, 0o700);
    vi.spyOn(temporaryState, "resolvePreferredOpenClawTmpDir").mockReturnValue(control);
    mocks.readServiceState.mockReset();
    mocks.restartService.mockReset().mockResolvedValue("ok");
    mocks.stopService.mockReset();
    mocks.loadPluginRecords.mockResolvedValue({});
    mocks.revalidateService.mockReset();
    mocks.revalidateService.mockImplementation(async ({ root, preManagedServiceStop }) => ({
      kind: "owned",
      root,
      fingerprint: "sealed",
      refreshDefinition:
        preManagedServiceStop?.serviceUpdateVerdict?.kind === "owned"
          ? preManagedServiceStop.serviceUpdateVerdict.refreshDefinition
          : true,
    }));
    mocks.readConfig.mockResolvedValue(validConfigSnapshot);
    mocks.createServiceConfigIO.mockReturnValue({ readBestEffortConfig: async () => ({}) });
    mocks.updatePlugins.mockReset().mockResolvedValue(successfulPluginUpdate);
    mocks.completePluginUpdate.mockReset().mockResolvedValue({
      pluginUpdate: successfulPluginUpdate,
      configSnapshot: validConfigSnapshot,
    });
    vi.spyOn(defaultRuntime, "exit").mockImplementation(() => undefined as never);
    vi.spyOn(defaultRuntime, "error").mockImplementation(() => undefined);
    vi.spyOn(defaultRuntime, "log").mockImplementation(() => undefined);
  });

  const ownLedger = () => {
    const env = { OPENCLAW_STATE_DIR: tempDirs.make("post-update-ledger-") };
    const run = { runId: createUpdateRun({ trigger: "cli" }, { env }).runId, env };
    return { restartEnvironment: process.env, run };
  };

  registerForegroundFinalizationTests({ tempDirs, mocks });
  registerMaintenanceContentionTests(() => tempDirs.make("update-maintenance-contention-"), mocks);
  registerStaleSessionReceiptUpdateTest(mocks);
  registerCurrentCoreServiceReceiptTests({
    makeHome: () => tempDirs.make("current-core-service-receipt-"),
    mocks,
  });
  registerServiceInstallationConvergenceTests(() => tempDirs.make("update-install-drift-"), mocks);

  it.each([
    { name: "already-current channel switch", channel: "stable", current: true, keep: false },
    { name: "exact version update", tag: "2026.4.24", current: false, keep: false },
    { name: "update without an explicit target", current: true, keep: true },
    { name: "failed explicit update", channel: "stable", failed: true, keep: true },
    { name: "parent-owned finalization", channel: "stable", deferred: true, keep: true },
    { name: "Gateway-owned restart", channel: "stable", restartPending: true, keep: true },
    { name: "busy activation lock", channel: "stable", locked: true, keep: true },
  ])(
    "reconciles node selection after $name",
    async ({ channel, tag, current, failed, deferred, restartPending, locked, keep }) => {
      const stateDir = tempDirs.make("node-update-selection-");
      const runtime = path.join(stateDir, "node-runtime");
      const retained = path.join(runtime, "releases", "2026.4.25-beta.1");
      await fs.mkdir(retained, { recursive: true });
      if (locked) {
        const holder = spawn(resolveTestNodeExecPath(), [
          ...createNodeEvalArgs(
            `import { claimNodeHostRuntimeActivation } from ${JSON.stringify(new URL("../../../node-host-launcher.mjs", import.meta.url).href)};
const release = claimNodeHostRuntimeActivation(process.argv[1]);
process.stdin.on("end", release).resume();
process.stdout.write("ready");`,
          ),
          runtime,
        ]);
        const closed = once(holder, "close");
        onTestFinished(async () => {
          holder.stdin.end();
          await closed;
        });
        await awaitGateBeforeSettlement(
          once(holder.stdout, "data"),
          closed,
          "The node activation lock holder exited before acquiring its lock.",
        );
      }
      for (const name of ["current", "current.previous"]) {
        await fs.symlink(
          retained,
          path.join(runtime, name),
          process.platform === "win32" ? "junction" : "dir",
        );
      }
      const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
      const run = restartPending
        ? {
            runId: createUpdateRun({ trigger: "cli" }, { env }).runId,
            env,
            completionOwner: "gateway-restart" as const,
            gatewayRestartRequired: true as const,
          }
        : undefined;
      const result = {
        status: failed ? ("error" as const) : current ? ("skipped" as const) : ("ok" as const),
        reason: failed ? "database-schema-preflight" : current ? "already-current" : undefined,
        mode: "npm" as const,
        root: stateDir,
        steps: [],
        durationMs: 0,
      };
      const finishing = finishSuccessfulPackageSwitch(
        { packageRoot: stateDir, restartEnvironment: env },
        {
          opts: { channel, tag, json: true, run },
          requestedChannel: channel ? "stable" : null,
          coreAlreadyCurrent: current,
          deferNodeRuntimeSelection: deferred ? true : undefined,
          result,
          shouldRestart: false,
        },
      );
      if (failed) {
        await expect(finishing).rejects.toMatchObject({
          result: { status: "error", reason: "database-schema-preflight" },
        });
      } else {
        await finishing;
      }
      for (const name of ["current", "current.previous"]) {
        if (keep) {
          expect(await fs.realpath(path.join(runtime, name))).toBe(await fs.realpath(retained));
        } else {
          await expect(fs.lstat(path.join(runtime, name))).rejects.toMatchObject({
            code: "ENOENT",
          });
        }
      }
      expect((await fs.stat(retained)).isDirectory()).toBe(true);
      if (locked) {
        expect(mocks.printResult.mock.lastCall?.[0]).toMatchObject({ status: "ok" });
        expect(defaultRuntime.error).toHaveBeenCalledWith(
          expect.stringMatching(/^Warning:.*previous version.*retry/s),
        );
        expect((await fs.stat(path.join(runtime, "activation.lock"))).isFile()).toBe(true);
      } else {
        await expect(fs.lstat(path.join(runtime, "activation.lock"))).rejects.toMatchObject({
          code: "ENOENT",
        });
      }
    },
  );

  it("refuses same-schema finalization after requester revocation", async () => {
    const { run } = ownLedger();
    await expect(
      finishSuccessfulPackageSwitch({
        run: {
          ...run,
          executorFence: { assertCurrent() {} },
          requesterAuthority: { requester: {}, isCurrent: () => false },
        },
      }),
    ).rejects.toThrow("requester-revoked");
    expect(mocks.updatePlugins).not.toHaveBeenCalled();
    expect(mocks.restartService).not.toHaveBeenCalled();
    expect(getUpdateRun(run.runId, run)?.status).toBe("running");
  });

  it("does not finalize or clean an active durable run without its live executor", async () => {
    const home = tempDirs.make("finalizer-pending-recovery-");
    const env = { HOME: home, OPENCLAW_STATE_DIR: home };
    const run = createUpdateRun({ trigger: "cli" }, { env });
    const runtime = { root: home, nodePath: process.execPath, version: "1.0.0", buildId: null };
    const record = createRetainedUpdateRecovery(
      { runId: run.runId, from: runtime, to: runtime },
      { env },
    );
    const complete = vi.fn(async () => undefined);
    await expect(
      finishSuccessfulPackageSwitch(
        { run: { runId: run.runId, env } },
        {
          packageTransaction: { backupRoot: home, rollback: vi.fn(), complete },
        },
      ),
    ).rejects.toMatchObject({
      name: "UpdateCommandPendingRecoveryFailure",
      cause: { name: "UpdateRecoveryRequiredError" },
      result: { status: "error", recovery: { serviceRestartSafe: false } },
    });
    expect(complete).not.toHaveBeenCalled();
    expect(mocks.restartService).not.toHaveBeenCalled();
    expect(mocks.printResult).not.toHaveBeenCalled();
    expect(loadUpdateRecovery(run.runId, { env })).toEqual(record);
  });

  registerBoundaryFinalizationControls({ makeTempDir: (prefix) => tempDirs.make(prefix), mocks });

  it.each(["local", "fresh"] as const)(
    "keeps service activation behind awaited %s convergence and Doctor",
    async (execution) => {
      const identity = createManagedServiceIdentityFixture(
        tempDirs.make("update-convergence-order-"),
      );
      mocks.readServiceState.mockResolvedValue(managedServiceState(process.env));
      const events: string[] = [];
      const entered = createDeferred();
      const release = createDeferred();
      const plugins = { ...successfulPluginUpdate, changed: true };
      const converge = async () => {
        events.push("plugins");
        entered.resolve();
        await release.promise;
        return plugins;
      };
      vi.spyOn(postCoreModule, "shouldResumePostCoreUpdateInFreshProcess").mockReturnValue(
        execution === "fresh",
      );
      if (execution === "fresh") {
        vi.spyOn(postCoreModule, "continuePostCoreUpdateInFreshProcess").mockImplementationOnce(
          async () => ({ resumed: true, pluginUpdate: await converge() }),
        );
      } else {
        mocks.updatePlugins.mockImplementationOnce(converge);
      }
      mocks.completePluginUpdate.mockImplementationOnce(
        async (params: { beforeDoctor?: () => Promise<void> }) => {
          await params.beforeDoctor?.();
          events.push("doctor");
          return { pluginUpdate: plugins, configSnapshot: validConfigSnapshot };
        },
      );
      const recovery = taskRecovery((phase) => events.push(phase));
      mocks.restartService.mockImplementationOnce(async ({ onGatewayStartAttempted }) => {
        onGatewayStartAttempted?.();
        events.push("start");
        return "ok";
      });
      const onGatewayStartAttempted = vi.fn(() => events.push("activation-attempt"));
      const finishing = finishSuccessfulPackageSwitch(
        {
          restartEnvironment: process.env,
          windowsTaskAutoStartRecovery: recovery,
        },
        {},
        { onGatewayStartAttempted },
      );
      try {
        try {
          await Promise.race([
            entered.promise,
            finishing.then(() => {
              throw new Error("Update completed before plugin convergence entered.");
            }),
          ]);
          expect.soft(mocks.restartService).not.toHaveBeenCalled();
          expect.soft(recovery.restore).not.toHaveBeenCalled();
          expect.soft(onGatewayStartAttempted).not.toHaveBeenCalled();
        } finally {
          release.resolve();
        }
        await finishing;
      } finally {
        identity.restore();
      }
      expect(events.indexOf("doctor")).toBeLessThan(events.indexOf("restore"));
      expect(events.indexOf("restore")).toBeLessThan(events.indexOf("activation-attempt"));
      expect(events.indexOf("activation-attempt")).toBeLessThan(events.indexOf("start"));
      expect(mocks.restartService).toHaveBeenCalledOnce();
      expect(mocks.stopService).not.toHaveBeenCalled();
    },
  );

  it("restarts after completion status inspection fails", async () => {
    ttyMock.set(true);
    mocks.checkCompletionStatus.mockRejectedValueOnce(
      Object.assign(new Error("EACCES: completion profile read denied"), { code: "EACCES" }),
    );

    await expect.soft(finishSuccessfulPackageSwitch(ownLedger())).resolves.toBeUndefined();

    const output = vi.mocked(defaultRuntime.log).mock.calls.flat().map(String).join("\n");
    expect.soft(output).toContain("Shell completion refresh failed");
    expect.soft(output).toContain("Resolve the reported error before retrying");
    expect.soft(output).not.toContain("session only");
    expect.soft(mocks.restartService).toHaveBeenCalledOnce();
    expectBefore(mocks.restartService, mocks.checkCompletionStatus);
  });

  registerVerifiedActivationFailureTests({ tempDirs, mocks });

  it("converges plugins for a switched Git release only after it verified", async () => {
    const { createGitReleaseDirs, publishGitRelease } = await import("../../infra/git-release.js");
    const { gitReleaseSlot } = await import("../../infra/git-release-paths.js");
    const prefix = path.join(
      await fs.realpath(tempDirs.make("git-release-finalize-")),
      "git-install",
    );
    const releaseRoot = (await createGitReleaseDirs(prefix)).releaseRoot;
    await fs.mkdir(releaseRoot, { recursive: true });
    await publishGitRelease({ prefix, releaseRoot, trial: false });

    await finishSuccessfulPackageSwitch(
      {
        packageRoot: gitReleaseSlot(prefix),
        updateMode: "git",
        sealed: true,
        restartEnvironment: process.env,
      },
      { gitRelease: true },
    );

    expect(mocks.restartService).toHaveBeenCalled();
    expect(mocks.updatePlugins).toHaveBeenCalled();
    expectBefore(mocks.restartService, mocks.updatePlugins);
  });

  it("restarts when completion cache refresh reports failure", async () => {
    const root = tempDirs.make("openclaw-completion-failure-");
    await fs.writeFile(
      path.join(root, "openclaw.mjs"),
      'process.stderr.write("injected completion cache failure"); process.exit(1);',
    );

    await finishSuccessfulPackageSwitch({ ...ownLedger(), packageRoot: root });

    const logCalls = vi.mocked(defaultRuntime.log).mock.calls;
    const warningIndex = logCalls.findIndex((call) =>
      call.some((value) => String(value).includes("Completion cache update failed")),
    );
    expect(warningIndex).toBeGreaterThanOrEqual(0);
    expectBefore(mocks.restartService, vi.mocked(defaultRuntime.log), 0, warningIndex);
    expect(logCalls[warningIndex]?.join(" ")).toContain("openclaw completion --write-state");
  });

  it("restarts when shell completion cache generation returns false", async () => {
    vi.stubEnv("OPENCLAW_PROFILE", undefined);
    ttyMock.set(true);
    mocks.checkCompletionStatus.mockResolvedValueOnce({
      shell: "zsh",
      profileInstalled: true,
      cacheExists: true,
      cachePath: "/tmp/openclaw-completion.zsh",
      usesSlowPattern: true,
    });
    mocks.ensureCompletionCache.mockResolvedValueOnce(false);
    const ledger = ownLedger();

    await finishSuccessfulPackageSwitch(ledger);

    expect(readOwedUpdateSteps(ledger.run)).toMatchObject([{ id: "shell-completion" }]);
    const output = vi.mocked(defaultRuntime.log).mock.calls.flat().map(String).join("\n");
    expect(output).toContain("completion cache generation failed");
    expect(output).toContain("Resolve the reported error before retrying");
    expect(output).not.toContain("source /tmp/openclaw-completion.zsh");
    expect(output).toContain("openclaw completion --write-state --install");
    expect(mocks.restartService).toHaveBeenCalledOnce();
    expectBefore(mocks.restartService, mocks.ensureCompletionCache);
  });

  it("reports Windows autostart recovery failure before exiting", async () => {
    const restoreError = new Error("task restore failed");
    const restore = vi.fn(async () => {
      throw restoreError;
    });

    const root = tempDirs.make("post-update-task-recovery-");
    const env = { ...process.env };
    const run: NonNullable<FinishUpdateParams["opts"]["run"]> = {
      runId: createUpdateRun({ trigger: "cli" }, { env }).runId,
      env,
    };
    const ownerFailure = await runFinalizationFailureWithNativeExecutor(root, run, async () => {
      await expectUpdateFailure(
        finishSuccessfulPackageSwitch({
          packageRoot: root,
          run,
          restartEnvironment: process.env,
          json: true,
          windowsTaskAutoStartRecovery: {
            ...taskRecovery(),
            restore,
          },
        }),
        "windows-task-autostart-restore-failed",
        { cause: restoreError, detail: expect.stringContaining(restoreError.message) },
      );

      expect(restore).toHaveBeenCalledOnce();
      expect(mocks.restartService).not.toHaveBeenCalled();
      expectReportedFailure("windows-task-autostart-restore-failed");
      return restoreError;
    });
    expect(ownerFailure).toBe(restoreError);
  });

  it.each([
    {
      name: "retires the wrapper before persisting and printing success",
      denied: false,
      verified: false,
    },
    {
      name: "keeps the package and warns when wrapper retirement fails without a verified restart",
      denied: true,
      verified: false,
    },
    {
      name: "keeps a verified target and warns when wrapper retirement fails",
      denied: true,
      verified: true,
    },
  ])("$name", async ({ denied, verified }) => {
    const home = tempDirs.make("openclaw-finalize-wrapper-");
    const previousRoot = path.join(home, "old-root");
    const wrapper = path.join(home, ".local", "bin", "openclaw");
    await fs.mkdir(path.dirname(wrapper), { recursive: true });
    await fs.writeFile(
      wrapper,
      `#!/usr/bin/env bash\nset -euo pipefail\nexec /usr/bin/node ${previousRoot}/dist/entry.js "$@"\n`,
      { mode: 0o755 },
    );
    vi.stubEnv("PATH", path.dirname(wrapper));
    const unlink = vi.spyOn(fs, "unlink");
    if (denied) {
      unlink.mockRejectedValueOnce(new Error("unlink denied"));
    }
    const rollback = vi.spyOn(rollbackModule, "rollbackFailedUpdate");
    const complete = vi.fn<NonNullable<FinishUpdateParams["packageTransaction"]>["complete"]>(
      async () => undefined,
    );
    if (verified) {
      mocks.restartService.mockImplementationOnce(async ({ onVerified }) => {
        onVerified?.(Date.now());
        return "ok";
      });
    }
    await finishSuccessfulPackageSwitch(
      {
        previousRoot,
        packageRoot: path.join(home, "package"),
        ...(verified ? { restartEnvironment: process.env } : {}),
      },
      {
        installKindChanged: true,
        packageTransaction: { backupRoot: previousRoot, rollback: vi.fn(), complete },
      },
    );
    expect(rollback).not.toHaveBeenCalled();
    expect(complete).toHaveBeenCalledExactlyOnceWith(
      { activationVerified: true },
      expect.any(Function),
    );
    expect(mocks.markSentinelFailure).not.toHaveBeenCalled();
    const reported = mocks.printResult.mock.lastCall?.[0];
    expect(reported).toMatchObject({ status: "ok" });
    expect(
      reported?.steps.filter((step: { name: string }) => step.name === "git-wrapper-retirement"),
    ).toEqual(
      denied
        ? [
            expect.objectContaining({
              exitCode: 0,
              advisory: {
                kind: "recoverable-maintenance",
                message: `Could not finish removing the previous Git checkout's openclaw wrapper: Could not retire ${wrapper}: Error: unlink denied. The package install is kept. If \`openclaw\` still starts the old checkout, remove its wrapper from PATH.`,
              },
            }),
          ]
        : [],
    );
    expect(mocks.writeSentinel.mock.lastCall?.[0].result).toEqual(reported);
    await expect(
      fs.stat(wrapper).then(
        () => true,
        () => false,
      ),
    ).resolves.toBe(denied);
    expect(mocks.writeSentinel).toHaveBeenCalledTimes(2);
    expectBefore(unlink, mocks.writeSentinel, 0, 1);
    expectBefore(mocks.writeSentinel, mocks.printResult, 1);
  });

  registerManagedInstallEnvironmentTest({ tempDirs, mocks });

  describe("managed service finalization", () => {
    let identity: ReturnType<typeof createManagedServiceIdentityFixture>;
    beforeEach(() => {
      identity = createManagedServiceIdentityFixture(
        tempDirs.make("openclaw-post-update-service-home-"),
      );
    });
    afterEach(() => {
      vi.unstubAllEnvs();
      identity.restore();
    });

    it.each([
      { outcome: "unchanged", stoppedAtMs: 500, downtimeMs: 10_700 },
      { outcome: "rolled-back", stoppedAtMs: 500, downtimeMs: 11_500 },
      { outcome: "unverified", stoppedAtMs: 500, downtimeMs: null },
    ] as const)(
      "keeps plugin convergence stopped and measures the full interval through verification ($outcome, initial stop=$stoppedAtMs)",
      async ({ outcome, stoppedAtMs, downtimeMs }) => {
        const changed = outcome !== "unchanged";
        const restartFailed = outcome === "rolled-back" || outcome === "unverified";
        const packageRoot = tempDirs.make("update-downtime-installed-runtime-");
        await writeFixtureJson(path.join(packageRoot, "package.json"), { version: "2026.4.24" });
        const serviceEnv = {
          ...process.env,
          HOME: identity.home,
          OPENCLAW_STATE_DIR: identity.home,
        };
        const run = {
          runId: createUpdateRun({ trigger: "cli" }, { env: serviceEnv }).runId,
          env: serviceEnv,
        };
        const clock = { origin: Date.now(), elapsed: 1_000 };
        const events: string[] = [];
        const windowsEvents: string[] = [];
        const oldRecovery = taskRecovery((phase) => {
          if (phase === "complete") {
            windowsEvents.push("old-complete");
          }
        });
        mocks.readServiceState.mockResolvedValue(
          managedServiceState(serviceEnv, { environment: serviceEnv }),
        );
        mocks.restartService.mockImplementation(async (params) => {
          events.push("start");
          clock.elapsed += events.length === 1 ? 500 : 200;
          if (restartFailed && events.length > 1) {
            recordUpdateRunVerification(run.runId, { serviceRunning: false }, { env: serviceEnv });
            return "restart-health-failed";
          }
          recordVerifiedGatewayRun(run);
          params.onVerified?.(clock.origin + clock.elapsed);
          return "ok";
        });
        const plugins = { ...successfulPluginUpdate, changed };
        mocks.updatePlugins.mockImplementationOnce(async () => {
          events.push("plugins");
          clock.elapsed = 11_000;
          return plugins;
        });
        mocks.completePluginUpdate.mockImplementationOnce(
          async (params: { beforeDoctor?: () => Promise<void> }) => {
            if (changed) {
              await params.beforeDoctor?.();
              events.push("doctor");
              expect(windowsEvents).toEqual([]);
              clock.elapsed += 300;
            }
            return { pluginUpdate: plugins, configSnapshot: validConfigSnapshot };
          },
        );
        vi.spyOn(rollbackModule, "rollbackFailedUpdate").mockImplementationOnce(
          async ({ result }): ReturnType<typeof rollbackModule.rollbackFailedUpdate> => {
            expect(result.reason, JSON.stringify(result.steps)).toBe("restart-unhealthy");
            events.push("rollback");
            expect(getUpdateRun(run.runId, { env: serviceEnv })?.confirmedAtMs).toBeNull();
            clock.elapsed = 12_000;
            if (outcome === "rolled-back") {
              await writeFixtureJson(path.join(packageRoot, "package.json"), {
                version: "2026.4.23",
              });
              mockVerifiedGatewayRun(run);
            }
            return {
              result: {
                ...result,
                after: result.before,
                recovery:
                  outcome === "rolled-back"
                    ? {
                        serviceRestartSafe: true,
                        version: "2026.4.23",
                        packageRollbackVerified: true,
                        service: "healthy",
                      }
                    : {
                        serviceRestartSafe: false,
                        packageRollbackVerified: true,
                        reason: "runtime-verification-failed",
                      },
              },
              rolledBack: outcome === "rolled-back",
              ...(outcome === "rolled-back" ? { verifiedAtMs: clock.origin + clock.elapsed } : {}),
            };
          },
        );
        const complete = vi.fn(async () => {
          expect(getUpdateRun(run.runId, { env: serviceEnv })?.status).toBe("running");
        });
        const finishing = finishSuccessfulPackageSwitch(
          {
            packageRoot,
            restartEnvironment: serviceEnv,
            sealed: true,
            stoppedAtMs: clock.origin + stoppedAtMs,
            run,
            windowsTaskAutoStartRecovery: oldRecovery,
          },
          restartFailed
            ? {
                packageTransaction: {
                  backupRoot: "/tmp/previous-openclaw",
                  rollback: vi.fn(),
                  complete,
                },
              }
            : {},
        );
        if (restartFailed) {
          await expect(finishing).rejects.toMatchObject({
            result: {
              status: "error",
              recovery: { serviceRestartSafe: outcome === "rolled-back" },
            },
          });
        } else {
          await finishing;
        }
        expect(events).toEqual([
          "plugins",
          ...(changed ? ["doctor"] : []),
          "start",
          ...(restartFailed ? ["rollback"] : []),
        ]);
        expect(mocks.stopService).not.toHaveBeenCalled();
        expect(oldRecovery.restore.mock.lastCall?.slice(0, 2)).toEqual([
          true,
          expect.any(Function),
        ]);
        expect(oldRecovery.complete).toHaveBeenLastCalledWith(outcome !== "unverified");
        expect(windowsEvents.at(-1)).toBe("old-complete");
        expect(getUpdateRun(run.runId, { env: serviceEnv })).toMatchObject({
          status:
            outcome === "rolled-back" ? "rolled-back" : restartFailed ? "failed" : "succeeded",
          downtimeMs,
        });
        if (outcome === "rolled-back") {
          expect(complete).toHaveBeenCalledOnce();
        }
      },
    );

    it("skips unsafe metadata refresh for unknown ownership", async () => {
      const portArguments = [...programArguments, "--port", "19305"];
      mocks.readServiceState.mockResolvedValueOnce(
        managedServiceState(
          {},
          {
            programArguments: portArguments,
            managedDefinition: { programArguments: portArguments },
            managedOverrides: { environment: true },
          },
        ),
      );

      await finishSuccessfulPackageSwitch();

      expectPartialCall(mocks.restartService, {
        shouldRestart: true,
        refreshServiceEnv: false,
        serviceInstallEnv: null,
        serviceUpdateVerdict: expect.objectContaining({ refreshDefinition: false }),
      });
      expect(mocks.restartService.mock.lastCall?.[0].gatewayPort).toBe(19305);
    });

    it.each(["inspection", "revalidation"] as const)(
      "does not restart a stopped sealed service when fresh %s fails",
      async (failure) => {
        let now = Date.now();
        vi.spyOn(Date, "now").mockImplementation(() => now);
        mocks.writeSentinel.mockImplementationOnce(async () => {
          now += 100;
        });
        const error = new Error("inspection-secret-canary");
        mocks.readServiceState.mockResolvedValue(managedServiceState());
        if (failure === "inspection") {
          mocks.readServiceState.mockRejectedValueOnce(error);
        } else {
          mocks.revalidateService.mockRejectedValueOnce(error);
        }
        await expectUpdateFailure(
          finishSuccessfulPackageSwitch({
            restartEnvironment: { ...process.env },
            sealed: true,
            json: true,
          }),
          "service-revalidation-failed",
        );

        expect(mocks.restartService).not.toHaveBeenCalled();
        expect(defaultRuntime.error).toHaveBeenCalledWith(
          "Stopped gateway service could not be revalidated; inspect it before restarting manually.",
        );
        expectReportedFailure("service-revalidation-failed");
      },
    );

    it.each([
      {
        name: "marks failed activation without finalizing success",
        activated: false,
        unloaded: false,
      },
      {
        name: "preserves the native context of an unloaded git service",
        activated: true,
        unloaded: true,
      },
    ])("canonical sealed post-update $name", async ({ activated, unloaded }) => {
      const serviceEnv = { MANAGED_VALUE: "revalidated" };
      const { run } = ownLedger();
      mocks.readServiceState.mockResolvedValueOnce(
        managedServiceState(serviceEnv, { environment: serviceEnv }, unloaded),
      );
      mocks.restartService.mockImplementationOnce(async (params) => {
        if (!activated) {
          params.onVerificationFailure?.("readyz-unhealthy");
        }
        return activated ? "ok" : "failed";
      });
      const finishing = finishSuccessfulPackageSwitch({
        restartEnvironment: { ...process.env },
        sealed: true,
        updateMode: unloaded ? "git" : "npm",
        stoppedForUpdate: !unloaded,
        run,
      });
      if (activated) {
        await finishing;
      } else {
        await expectUpdateFailure(finishing, "readyz-unhealthy");
      }

      expect(mocks.restartService).toHaveBeenCalledOnce();
      expect(mocks.restartService).toHaveBeenCalledWith(
        expect.objectContaining({
          refreshServiceEnv: false,
          serviceEnv,
          serviceUpdateVerdict: {
            kind: "owned",
            root: "/tmp/openclaw-update",
            refreshDefinition: false,
            fingerprint: "sealed",
          },
          result: expect.objectContaining({
            after: { version: "2026.4.24", ...(unloaded ? { buildId: "new-build" } : {}) },
          }),
          requireRunningServiceAfterRestart: !unloaded,
        }),
      );
      expectBefore(mocks.revalidateService, mocks.restartService);
      if (activated) {
        expect(mocks.writeSentinel).toHaveBeenCalledTimes(2);
        expectBefore(mocks.restartService, mocks.writeSentinel, 0, 1);
      } else {
        expect(mocks.writeSentinel).toHaveBeenCalledOnce();
        expect(mocks.printResult).toHaveBeenCalledOnce();
        expectFailureReport(mocks.printResult, "readyz-unhealthy");
        expect(mocks.markSentinelFailure).toHaveBeenCalledWith(
          expect.objectContaining({ reason: "readyz-unhealthy" }),
        );
        expect(getUpdateRun(run.runId, run)).toMatchObject({
          status: "failed",
          reason: "readyz-unhealthy",
          steps: expect.arrayContaining([
            expect.objectContaining({
              step: "package rollback",
              status: "skipped",
              detail:
                "No retained previous package transaction is available; automatic package restoration was not attempted.",
            }),
          ]),
        });
      }
    });

    it("leaves native service management blocked when HOME is relocated", async () => {
      const home = tempDirs.make("openclaw-post-update-relocated-home-");
      process.env.HOME = home;
      process.env.USERPROFILE = home;

      await finishSuccessfulPackageSwitch({
        packageRoot: home,
        restartEnvironment: { ...process.env },
        stoppedForUpdate: false,
      });

      expect(mocks.readServiceState).not.toHaveBeenCalled();
      expect(mocks.revalidateService).not.toHaveBeenCalled();
      expectPartialCall(mocks.restartService, {
        shouldRestart: false,
        serviceMutationSkipMessage: expect.stringContaining("HOME set to the OS account home"),
      });
    });
  });

  it.each([
    ["original updater", false, undefined, false, true, true],
    ["migrated worker with the marker", true, undefined, true, true, true],
    ["unadopted worker from a shipped updater", true, undefined, false, false, true],
    ["adopted worker from a shipped updater", true, true, false, true, true],
    ["unverified Gateway", false, undefined, false, true, false],
  ] as const)(
    "runs deferred Doctor inspections after the restart for the %s",
    async (_owner, candidateRuntime, adoptedFinalization, marker, runs, ready) => {
      const root = tempDirs.make("post-activation-inspections-");
      const lintLog = path.join(root, "lint.json");
      const findings = [
        ...(!candidateRuntime || adoptedFinalization
          ? [
              {
                checkId: "core/doctor/runtime-tool-schemas",
                severity: "warning",
                message: "Plugin drift.",
              },
            ]
          : []),
        {
          checkId: "core/doctor/command-owner",
          severity: "info",
          message: "No command owner is configured.",
        },
      ];
      await fs.mkdir(path.join(root, "dist"));
      await fs.writeFile(
        path.join(root, "dist", "index.js"),
        `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(lintLog)}, JSON.stringify({ argv: process.argv.slice(2), inProgress: process.env.OPENCLAW_UPDATE_IN_PROGRESS ?? null }));
process.stdout.write(${JSON.stringify(JSON.stringify({ ok: false, checksRun: 3, findings }))});
process.exitCode = 1;
`,
      );
      vi.stubEnv("OPENCLAW_UPDATE_IN_PROGRESS", "1");
      if (marker) {
        vi.stubEnv("OPENCLAW_UPDATE_PARENT_RUNS_POST_ACTIVATION_INSPECTIONS", "reported-checks");
      }
      const plugins = { ...successfulPluginUpdate, changed: false };
      mocks.updatePlugins.mockResolvedValue(plugins);
      mocks.completePluginUpdate.mockImplementation(async ({ beforeDoctor }) => {
        await beforeDoctor?.();
        expect(process.env.OPENCLAW_UPDATE_PARENT_RUNS_POST_ACTIVATION_INSPECTIONS).toBe(
          runs ? "reported-checks" : "0",
        );
        return { pluginUpdate: plugins, configSnapshot: validConfigSnapshot };
      });
      const events: string[] = [];
      mocks.restartService.mockImplementation(async ({ onVerified }) => {
        events.push(
          await fs.stat(lintLog).then(
            () => "restart after lint",
            () => "restart",
          ),
        );
        if (ready) {
          onVerified?.(Date.now());
        }
        return "ok";
      });
      const doctorStep = {
        name: "openclaw doctor",
        command: "openclaw doctor --fix",
        cwd: root,
        durationMs: 1,
        exitCode: 0,
        deferredInspectionCheckIds: [
          "core/doctor/hooks-model",
          "core/doctor/runtime-tool-schemas",
          "core/doctor/provider-catalog-projection",
        ],
      };
      const initialSteps = [doctorStep];

      await finishSuccessfulPackageSwitch(
        {
          packageRoot: root,
          restartEnvironment: process.env,
          sealed: false,
          stoppedForUpdate: true,
        },
        {
          result: { status: "ok", mode: "npm", root, steps: initialSteps, durationMs: 1 },
          packageUpdateNodeRunner: process.execPath,
        },
        { candidateRuntime, adoptedFinalization },
      );

      expect(events).toEqual(["restart"]);
      const steps = mocks.printResult.mock.lastCall?.[0].steps.filter(
        (step: { name: string }) => !step.name.endsWith("-timing"),
      );
      if (!runs) {
        await expect(fs.stat(lintLog)).rejects.toThrow();
        expect(steps).toEqual(initialSteps);
        return;
      }
      if (!ready) {
        await expect(fs.stat(lintLog)).rejects.toThrow();
        expect(steps).toEqual([
          ...initialSteps,
          expect.objectContaining({
            name: "post-activation doctor inspections",
            advisory: expect.objectContaining({
              kind: "recoverable-maintenance",
              message: expect.stringContaining("Gateway readiness was not verified"),
            }),
          }),
        ]);
        expect(mocks.printResult.mock.lastCall?.[0].status).toBe("ok");
        return;
      }
      const lint = JSON.parse(await fs.readFile(lintLog, "utf8"));
      const program = new Command();
      registerMaintenanceCommands(program);
      const doctor = program.commands.find((command) => command.name() === "doctor");
      assert(doctor);
      doctor.parseOptions(lint.argv.slice(1));
      const options = doctor.opts();
      expect(options.severityMin).toBe("info");
      expect(options.only).toHaveLength(3);
      expect(options.only).toEqual(
        expect.arrayContaining([
          "core/doctor/hooks-model",
          "core/doctor/runtime-tool-schemas",
          "core/doctor/provider-catalog-projection",
        ]),
      );
      expect(lint.inProgress).toBeNull();
      expect(steps).toEqual([
        ...initialSteps,
        expect.objectContaining({
          name: "post-activation doctor inspections",
          exitCode: 1,
          ...(!candidateRuntime || adoptedFinalization
            ? { warnings: ["core/doctor/runtime-tool-schemas: Plugin drift."] }
            : {}),
          doctorLintFindings: findings,
          advisory: {
            kind: "recoverable-maintenance",
            message: expect.stringContaining("openclaw doctor --lint --all --severity-min info"),
          },
        }),
      ]);
      expect(mocks.printResult.mock.lastCall?.[0].status).toBe("ok");
    },
  );
});
