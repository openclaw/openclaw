import fs from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import { withUpdateCommandExecutor } from "../cli/update-cli/update-command-executor.js";
import { useExecutorFixture } from "../cli/update-cli/update-command-executor.test-support.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { captureDeliveryQueueStateContext } from "../infra/delivery-queue-state-context.js";
import { writeRestartSentinel } from "../infra/restart-sentinel.js";
import { buildUpdateRestartSentinelPayload } from "../infra/update-restart-sentinel-payload.js";
import { readUpdateRunDriver } from "../infra/update-run-driver.js";
import {
  createUpdateRun,
  finishUpdateRun,
  getUpdateRun,
  getUpdateRunWithReconciliationAsync,
  reconcileAbandonedUpdateRunsAsync,
  recordUpdateRunPhase,
  recordUpdateRunStep,
  recordUpdateRunVerification,
} from "../infra/update-run-ledger.js";
import { loadPluginCohortRecovery } from "../infra/update-run-recovery-store.js";
import { beginUpdatePluginCohort } from "../plugins/update-cohort-recovery.js";
import * as exec from "../process/exec.js";
import { closeOpenClawStateDatabaseForTest } from "../state/openclaw-state-db.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { resolveRuntimeServiceVersion } from "../version.js";
import { finalizeRestartUpdateRun } from "./server-restart-update-run.js";

let runtimeBuildId: string | null = null;
vi.mock("../version.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../version.js")>()),
  resolveRuntimeServiceBuildId: () => runtimeBuildId,
}));

const directories = createTempDirTracker();
const executorFixture = useExecutorFixture("restart-cohort-command-");
function prepareRestartState(prefix: string) {
  vi.stubEnv("OPENCLAW_STATE_DIR", directories.make(prefix));
  setRuntimeConfigSnapshot({});
}

function prepareManagedRestore(
  input: Parameters<typeof createUpdateRun>[0],
  restored: { runningVersion: string; runningBuildId?: string },
) {
  const run = createUpdateRun(input);
  recordUpdateRunPhase(run.runId, "restarting");
  recordUpdateRunPhase(run.runId, "verifying", { after: {} });
  recordUpdateRunVerification(run.runId, {
    serviceRunning: true,
    ...restored,
    versionMatch: true,
    settled: true,
    channelsReady: true,
    pluginErrors: [],
  });
  return buildUpdateRestartSentinelPayload({
    result: {
      status: "error",
      mode: "npm",
      reason: "managed-service-handoff-failed",
      steps: [],
      durationMs: 1,
    },
    meta: { runId: run.runId, handoffId: "managed-update-handoff" },
  });
}

afterEach(() => {
  closeOpenClawStateDatabaseForTest();
  clearRuntimeConfigSnapshot();
  vi.unstubAllEnvs();
  runtimeBuildId = null;
  directories.cleanup();
  clearRuntimeConfigSnapshot();
});

describe("update restart verification ownership", () => {
  it.each(["state-only", "split"] as const)(
    "launches post-ready cohort settlement with its private command environment (%s config)",
    async (layout) => {
      const { root } = executorFixture();
      await withOpenClawTestState({ layout, applyEnv: true }, async (state) => {
        await state.writeConfig({ plugins: { enabled: false } });
        await fs.mkdir(state.home, { recursive: true, mode: 0o700 });
        for (const key of ["HOME", "USERPROFILE", "OPENCLAW_HOME"]) {
          vi.stubEnv(key, state.home);
        }
        const scratch = state.path("scratch");
        await fs.mkdir(scratch, { mode: 0o1700 });
        for (const key of ["TMPDIR", "TMP", "TEMP"]) {
          vi.stubEnv(key, scratch);
        }
        setRuntimeConfigSnapshot({});
        const version = resolveRuntimeServiceVersion();
        const run = createUpdateRun({ trigger: "api", target: { version } });
        recordUpdateRunPhase(run.runId, "restarting", { after: { version } });
        await withUpdateCommandExecutor(run.runId, async (executor) => {
          const fence = await executor.enter(root);
          const runtime = { root, nodePath: process.execPath, version, buildId: null };
          await beginUpdatePluginCohort({
            runId: run.runId,
            installKey: root,
            env: process.env,
            fence,
            from: runtime,
            to: runtime,
          });
        });
        const context = captureDeliveryQueueStateContext();
        vi.stubEnv("OPENCLAW_STATE_DIR", directories.make("unrelated-restart-state-"));
        const expected = {
          HOME: state.home,
          TMPDIR: scratch,
          OPENCLAW_STATE_DIR: state.stateDir,
          OPENCLAW_CONFIG_PATH: state.configPath,
        };
        const execute = exec.runUtf8CommandWithTimeout;
        vi.spyOn(exec, "runUtf8CommandWithTimeout").mockImplementation(async (_argv, options) =>
          execute(
            [
              process.execPath,
              "-e",
              `process.stdin.resume(); process.stdin.on('end', () => {
                const assert = require('node:assert/strict');
                const expected = JSON.parse(process.argv[1]);
                for (const [key, value] of Object.entries(expected)) {
                  assert.equal(process.env[key], value, key);
                }
                process.stderr.write('command environment verified');
                process.exitCode = 23;
              });`,
              JSON.stringify(expected),
            ],
            options,
          ),
        );
        const payload = buildUpdateRestartSentinelPayload({
          result: { status: "ok", mode: "npm", after: { version }, steps: [], durationMs: 1 },
          meta: { runId: run.runId },
        });
        await expect(finalizeRestartUpdateRun(payload, false, context)).rejects.toThrow(
          "command environment verified",
        );
        expect(loadPluginCohortRecovery(run.runId, { env: state.env })).toBeDefined();
        expect(getUpdateRun(run.runId, { env: state.env })).toMatchObject({
          status: "running",
          phase: "verifying",
        });
        expect(getUpdateRun(run.runId)).toBeUndefined();
      });
    },
  );

  it.each(["foreground", "managed", "foreign", "explicit"] as const)(
    "preserves replacement completion ownership during %s history reconciliation",
    async (kind) => {
      prepareRestartState("update-restart-reconciliation-");
      const driver = readUpdateRunDriver()!;
      const version = resolveRuntimeServiceVersion();
      const run = createUpdateRun({
        trigger: "api",
        target: { version },
        origin: { driver: { ...driver, startIdentity: String(Number(driver.startIdentity) + 1) } },
      });
      recordUpdateRunPhase(run.runId, "restarting", { after: { version } });
      const payload = buildUpdateRestartSentinelPayload({
        result: { status: "ok", mode: "npm", after: { version }, steps: [], durationMs: 1 },
        meta: {
          runId: kind === "foreign" ? "another-update" : run.runId,
          ...(kind === "managed" ? { handoffId: "managed-update-handoff" } : {}),
        },
      });
      await writeRestartSentinel(payload);
      if (kind === "explicit") {
        await reconcileAbandonedUpdateRunsAsync({ runIds: [run.runId], explicit: true });
      }
      const observed = (await getUpdateRunWithReconciliationAsync(run.runId)).run;
      expect(observed?.status).toBe(kind === "foreground" ? "running" : "failed");
      if (kind === "foreground") {
        expect(await finalizeRestartUpdateRun(payload)).toMatchObject({
          status: "succeeded",
          verification: { booted: true, serviceRunning: true, versionMatch: true },
        });
      }
    },
  );

  it.each(["failed", "succeeded", "rolled-back"] as const)(
    "does not attribute an unrelated later boot to a terminal %s update",
    async (status) => {
      prepareRestartState("update-terminal-boot-");
      const run = createUpdateRun({ trigger: "cli" });
      const terminal = finishUpdateRun(run.runId, { status, reason: "original-outcome" });
      const payload = {
        kind: "update" as const,
        status: "ok" as const,
        ts: Date.now(),
        sessionKey: "agent:main:later-unrelated-session",
        doctorHint: "later boot hint",
        stats: { runId: run.runId },
      };
      expect(await finalizeRestartUpdateRun(payload, true)).toEqual(terminal);
      expect(getUpdateRun(run.runId)).toEqual(terminal);
    },
  );

  it.each(["api", "chat", "control-ui"] as const)(
    "finishes an unmanaged %s update after replacement startup",
    async (trigger) => {
      prepareRestartState("update-unmanaged-boot-");
      const version = resolveRuntimeServiceVersion();
      const run = createUpdateRun({ trigger, target: { version } });
      recordUpdateRunPhase(run.runId, "restarting", { after: { version } });
      const payload = buildUpdateRestartSentinelPayload({
        result: { status: "ok", mode: "npm", after: { version }, steps: [], durationMs: 1 },
        meta: { runId: run.runId },
      });
      expect(await finalizeRestartUpdateRun(payload)).toMatchObject({
        status: "succeeded",
        phase: "finished",
        finishedAtMs: expect.any(Number),
        verification: { booted: true, serviceRunning: true, versionMatch: true },
      });
    },
  );

  it("preserves managed api verification after replacement startup", async () => {
    prepareRestartState("update-managed-boot-");
    const version = resolveRuntimeServiceVersion();
    const run = createUpdateRun({ trigger: "api", target: { version } });
    recordUpdateRunPhase(run.runId, "verifying", { after: { version } });
    const payload = buildUpdateRestartSentinelPayload({
      result: { status: "ok", mode: "npm", after: { version }, steps: [], durationMs: 1 },
      meta: { runId: run.runId, handoffId: "managed-update-handoff" },
    });
    expect(await finalizeRestartUpdateRun(payload, true)).toMatchObject({
      status: "running",
      phase: "verifying",
      finishedAtMs: null,
      verification: { booted: true, serviceRunning: true, versionMatch: true },
    });
  });

  it("preserves the restored-version verification for a failed managed api update", async () => {
    prepareRestartState("update-managed-restore-");
    const restoredVersion = "1.2.3";
    const targetVersion = "2.0.0";
    vi.stubEnv("OPENCLAW_VERSION", restoredVersion);
    runtimeBuildId = "build-restored";
    const payload = prepareManagedRestore(
      { trigger: "api", target: { version: targetVersion } },
      { runningVersion: restoredVersion, runningBuildId: "build-restored" },
    );
    const observed = await finalizeRestartUpdateRun(payload, true);
    expect(observed?.verification.versionMatch).toBe(true);
    expect(observed?.verification.runningVersion).toBe(restoredVersion);
    expect(observed).toMatchObject({ status: "running", phase: "verifying" });
  });

  it("regrades a restored-version boot reporting a different build against the update target", async () => {
    prepareRestartState("update-managed-restore-build-mismatch-");
    const restoredVersion = "1.2.3";
    vi.stubEnv("OPENCLAW_VERSION", restoredVersion);
    runtimeBuildId = "build-other";
    const payload = prepareManagedRestore(
      { trigger: "api", target: { version: "2.0.0" } },
      { runningVersion: restoredVersion, runningBuildId: "build-restored" },
    );
    const observed = await finalizeRestartUpdateRun(payload, true);
    expect(observed?.verification.versionMatch).toBe(false);
    expect(observed?.verification.runningVersion).toBe(restoredVersion);
  });

  it("reuses a restored-version verification recorded without build identity", async () => {
    prepareRestartState("update-managed-restore-build-unrecorded-");
    const restoredVersion = "1.2.3";
    vi.stubEnv("OPENCLAW_VERSION", restoredVersion);
    runtimeBuildId = "build-other";
    const payload = prepareManagedRestore(
      { trigger: "api", target: { version: "2.0.0" } },
      { runningVersion: restoredVersion },
    );
    const observed = await finalizeRestartUpdateRun(payload, true);
    expect(observed?.verification.versionMatch).toBe(true);
  });

  it("keeps ordinary expected-build checks when target verification already succeeded", async () => {
    prepareRestartState("update-ordinary-build-check-");
    const version = resolveRuntimeServiceVersion();
    runtimeBuildId = "build-running";
    const run = createUpdateRun({ trigger: "api", target: { version } });
    recordUpdateRunPhase(run.runId, "restarting");
    recordUpdateRunPhase(run.runId, "verifying", {
      after: { version, buildId: "build-expected" },
    });
    recordUpdateRunVerification(run.runId, {
      serviceRunning: true,
      runningVersion: version,
      runningBuildId: "build-running",
      versionMatch: true,
    });
    const payload = buildUpdateRestartSentinelPayload({
      result: { status: "ok", mode: "npm", after: { version }, steps: [], durationMs: 1 },
      meta: { runId: run.runId },
    });
    const observed = await finalizeRestartUpdateRun(payload);
    expect(observed?.verification.versionMatch).toBe(false);
  });

  it("measures downtime from the old Gateway's restart fence", async () => {
    prepareRestartState("update-restart-downtime-");
    const version = resolveRuntimeServiceVersion();
    const run = createUpdateRun({ trigger: "api", target: { version } });
    recordUpdateRunPhase(run.runId, "restarting", { after: { version } });
    const fenceAtMs = Date.now() - 4_000;
    recordUpdateRunStep(run.runId, {
      step: "waiting-for-active-work",
      status: "completed",
      endedAtMs: fenceAtMs,
    });
    const payload = buildUpdateRestartSentinelPayload({
      result: { status: "ok", mode: "npm", after: { version }, steps: [], durationMs: 1 },
      meta: { runId: run.runId },
    });
    const finished = await finalizeRestartUpdateRun(payload);
    expect(finished).toMatchObject({ status: "succeeded" });
    expect(finished?.downtimeMs).toBeGreaterThanOrEqual(4_000);
    expect(finished?.downtimeMs).toBeLessThan(60_000);
  });

  it("leaves downtime unmeasured when the older Gateway recorded an inverted wait", async () => {
    prepareRestartState("update-restart-inverted-wait-");
    const version = resolveRuntimeServiceVersion();
    const run = createUpdateRun({ trigger: "api", target: { version } });
    recordUpdateRunPhase(run.runId, "restarting", { after: { version } });
    const fenceAtMs = Date.now() - 4_000;
    recordUpdateRunStep(run.runId, {
      step: "waiting-for-active-work",
      status: "completed",
      startedAtMs: fenceAtMs + 2_187,
      endedAtMs: fenceAtMs,
    });
    const payload = buildUpdateRestartSentinelPayload({
      result: { status: "ok", mode: "npm", after: { version }, steps: [], durationMs: 1 },
      meta: { runId: run.runId },
    });
    const finished = await finalizeRestartUpdateRun(payload);
    expect(finished).toMatchObject({ status: "succeeded", downtimeMs: null });
  });

  it("fails an expired unmanaged pending restart", async () => {
    prepareRestartState("update-unmanaged-expiry-");
    const run = createUpdateRun({ trigger: "api" });
    recordUpdateRunPhase(run.runId, "restarting");
    expect(
      await finalizeRestartUpdateRun(
        {
          kind: "update",
          status: "skipped",
          ts: Date.now(),
          stats: { runId: run.runId, reason: "restart-health-pending" },
        },
        true,
      ),
    ).toMatchObject({ status: "failed", phase: "finished", reason: "restart-unhealthy" });
  });

  it.each(["requested", "restarting", "verifying"] as const)(
    "does not let sentinel expiry finish the orchestrator during %s",
    async (phase) => {
      prepareRestartState("update-boot-owner-");
      const run = createUpdateRun({
        trigger: "cli",
        target: { version: resolveRuntimeServiceVersion() },
      });
      recordUpdateRunPhase(run.runId, phase);
      const observed = await finalizeRestartUpdateRun(
        {
          kind: "update",
          status: "skipped",
          ts: Date.now(),
          stats: { runId: run.runId, reason: "restart-health-pending" },
        },
        true,
      );
      expect(observed).toMatchObject({
        status: "running",
        phase: phase === "restarting" ? "verifying" : phase,
        confirmedAtMs: null,
        verification: { booted: true },
      });
    },
  );
});
