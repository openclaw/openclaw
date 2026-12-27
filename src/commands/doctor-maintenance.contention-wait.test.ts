import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { waitForCliSignalExit, waitForSignalExitBarriers } from "../cli/signal-exit-barrier.js";
import {
  readGatewayLockProcessNamespace,
  type GatewayLockRole,
} from "../infra/gateway-lock-payload.js";
import * as gatewayLock from "../infra/gateway-lock.js";
import { GatewayStateOwnerContentionError } from "../infra/gateway-state-owner-errors.js";
import { acquireGatewayStateOwner } from "../infra/gateway-state-owner.js";
import { DoctorMaintenanceRefusalError } from "../infra/update-doctor-result.js";
import { createUpdateRun, recordUpdateRunStep } from "../infra/update-run-ledger.js";
import { createDeferredCore } from "../shared/deferred.js";
import { getFileLockProcessStartTime } from "../shared/pid-alive.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
  withOpenClawStateStartupMigrationCheckpointDatabase,
} from "../state/openclaw-state-db.js";
import { beginDoctorMaintenance } from "./doctor-maintenance.js";
import { mockDoctorMaintenancePollClock } from "./doctor-maintenance.test-support.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);

afterEach(async () => {
  await closeOpenClawStateDatabaseAsync();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  closeOpenClawStateDatabaseForTest();
});

const FALLBACK_DEADLINE_MS = 1_200_000;

function holdState(role: GatewayLockRole, update: boolean, pid = process.ppid) {
  const stateDir = dirs.make("doctor-contention-wait-");
  vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
  vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(stateDir, "openclaw.json"));
  vi.stubEnv("OPENCLAW_UPDATE_IN_PROGRESS", update ? "1" : "");
  withOpenClawStateStartupMigrationCheckpointDatabase(() => {});
  closeOpenClawStateDatabaseForTest();
  const databasePath = path.join(stateDir, "state", "openclaw.sqlite");
  const holder = acquireGatewayStateOwner({
    databasePath,
    payload: {
      pid,
      startTime: getFileLockProcessStartTime(pid) ?? undefined,
      processNamespace: readGatewayLockProcessNamespace(),
      role,
      createdAt: new Date().toISOString(),
      configPath: path.join(stateDir, "openclaw.json"),
      stateDir,
    },
  });
  return {
    databasePath,
    holder,
    before: fs.readFileSync(databasePath),
    startDoctor,
    [Symbol.dispose]: () => holder.release(),
  };
}

function startDoctor(startMs = 0, waitForMaintenance = false, serviceInspectionTimeoutMs?: number) {
  const advancePoll = mockDoctorMaintenancePollClock(startMs);
  const firstLog = createDeferredCore();
  const log = vi.fn((..._args: unknown[]) => firstLog.resolve());
  let settled = false;
  const result = beginDoctorMaintenance({
    waitForMaintenance,
    serviceInspectionDeadlineAtMs:
      serviceInspectionTimeoutMs === undefined
        ? undefined
        : Date.now() + serviceInspectionTimeoutMs,
    options: { repair: true, nonInteractive: true },
    root: null,
    runtime: { log, error: vi.fn(), exit: vi.fn() },
  })
    .then(
      (maintenance) => ({ maintenance }),
      (error: unknown) => ({ error }),
    )
    .finally(() => {
      settled = true;
    });
  const advanceTo = (ms: number) => advancePoll(result, ms);
  const firstWait = Promise.race([firstLog.promise, result]);
  return { log, result, advanceTo, firstWait, isSettled: () => settled };
}

it.each(["update", "startup"] as const)(
  "waits for a transient OpenClaw command before %s maintenance",
  async (mode) => {
    using state = holdState("agent-embedded", mode === "update");
    const { databasePath, holder, before } = state;
    const doctor = state.startDoctor(0, mode === "startup");
    await doctor.firstWait;
    expect(doctor.log).toHaveBeenCalledWith(
      `Waiting up to 1200 s for the OpenClaw agent-embedded process ${process.ppid} to release ${databasePath} before Doctor maintenance. Let it finish, or stop it to continue sooner.`,
    );
    await doctor.advanceTo(45_000);
    expect(doctor.log).toHaveBeenCalledWith(
      `Still waiting for the OpenClaw agent-embedded process ${process.ppid} to release ${databasePath} (45 s of 1200 s).`,
    );
    await doctor.advanceTo(FALLBACK_DEADLINE_MS - 1_000);
    expect(doctor.isSettled()).toBe(false);
    expect(fs.readFileSync(databasePath)).toEqual(before);
    holder.release();
    await doctor.advanceTo(FALLBACK_DEADLINE_MS - 500);
    const completed = await doctor.result;
    expect(completed).toHaveProperty("maintenance");
    expect(doctor.log).toHaveBeenCalledWith(
      "State ownership released after 1200 s; continuing Doctor maintenance.",
    );
    await ("maintenance" in completed ? completed.maintenance?.finish({}) : undefined);
  },
);

it.each([
  ["elapsed startup time", 100_000, 0, FALLBACK_DEADLINE_MS, 1100],
  ["twice the rehearsal reserved for Doctor", 0, 400_000, 1_000_000, 1000],
] as const)(
  "enforces the wait deadline with %s",
  async (_name, startMs, rehearsalMs, deadline, seconds) => {
    using state = holdState("agent-embedded", true);
    if (rehearsalMs) {
      const { runId } = createUpdateRun({ trigger: "cli" });
      recordUpdateRunStep(runId, {
        step: "candidate-doctor",
        status: "completed",
        startedAtMs: 1_000,
        endedAtMs: 1_000 + rehearsalMs,
      });
      closeOpenClawStateDatabaseForTest();
    }
    const doctor = state.startDoctor(startMs);
    await doctor.firstWait;
    expect(doctor.log).toHaveBeenCalledWith(expect.stringContaining(`Waiting up to ${seconds} s`));
    await doctor.advanceTo(deadline - 1);
    expect(doctor.isSettled()).toBe(false);
    await doctor.advanceTo(deadline);
    const completed = await doctor.result;
    const error = "error" in completed ? completed.error : undefined;
    expect(error).toBeInstanceOf(DoctorMaintenanceRefusalError);
    expect((error as DoctorMaintenanceRefusalError).refusal).toEqual({
      kind: "deferred",
      reason: "coordinator-contention",
    });
    const message = (error as Error).message;
    expect(message).toContain("Doctor could not enter maintenance.");
    expect(message).toContain(
      `Doctor waited ${seconds} s for the OpenClaw agent-embedded process ${process.ppid} to finish;`,
    );
    expect(message).toContain(`The holder ${process.ppid} is alive on this host, stop it first.`);
    expect(message).toContain("then run openclaw doctor --fix from an independent shell.");
  },
);

it("waits for an unconfirmed holder without advising the operator to stop it", async () => {
  using state = holdState("agent-embedded", false);
  vi.spyOn(gatewayLock, "acquireGatewayLock").mockRejectedValue(
    new gatewayLock.GatewayLockError(
      "lock",
      new GatewayStateOwnerContentionError(
        state.databasePath,
        undefined,
        "recovery steps",
        { pid: 42, role: "agent-embedded" },
        "unconfirmed",
      ),
    ),
  );
  const doctor = state.startDoctor(0, true);
  await doctor.firstWait;
  expect(doctor.log).toHaveBeenCalledWith(
    `Waiting up to 1200 s for the unconfirmed holder 42 to release ${state.databasePath} before Doctor maintenance. recovery steps`,
  );
  await doctor.advanceTo(FALLBACK_DEADLINE_MS);
  const completed = await doctor.result;
  const message = "error" in completed ? String(completed.error) : "";
  expect(message).toContain("recovery steps");
  expect(message).not.toMatch(/stop the gateway/iu);
});

it.runIf(process.platform === "linux")(
  "keeps a legacy Gateway lock and explains how to retry the update",
  async () => {
    using state = holdState("gateway", true);
    state.holder.release();
    const { stateLockPath, configPath, stateDir } = gatewayLock.resolveGatewayLockPaths(
      process.env,
    );
    const legacy = JSON.stringify({
      pid: process.ppid,
      role: "gateway",
      createdAt: new Date().toISOString(),
      configPath,
      stateDir,
    });
    fs.mkdirSync(path.dirname(stateLockPath), { recursive: true });
    fs.writeFileSync(stateLockPath, legacy);
    const acquire = gatewayLock.acquireGatewayLock;
    vi.spyOn(gatewayLock, "acquireGatewayLock").mockImplementation((options) =>
      acquire({ ...options, timeoutMs: 0 }),
    );
    const result = await state.startDoctor().result;
    expect(result).toMatchObject({
      error: {
        message: expect.stringMatching(
          /keep the Gateway stopped.*retry the same update.*when it succeeds, start the Gateway with openclaw gateway/i,
        ),
      },
    });
    expect(fs.readFileSync(stateLockPath, "utf8")).toBe(legacy);
    expect(fs.readFileSync(state.databasePath)).toEqual(state.before);
  },
);

it("preserves accepted shutdown after cancelling a startup maintenance wait", async () => {
  using state = holdState("agent-embedded", false);
  const { databasePath, holder, before } = state;
  const doctor = state.startDoctor(0, true);
  try {
    await doctor.firstWait;
    const drain = waitForSignalExitBarriers("SIGTERM").catch((error: unknown) => error);
    const completed = await doctor.result;
    await drain;
    expect(completed).toHaveProperty("error");
    const error = "error" in completed ? completed.error : undefined;
    expect(error).not.toBeInstanceOf(DoctorMaintenanceRefusalError);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("Doctor interrupted by SIGTERM");
    expect(await waitForCliSignalExit()).toBe(143);
    expect(fs.readFileSync(databasePath)).toEqual(before);
  } finally {
    holder.release();
    await doctor.result;
    await waitForCliSignalExit();
  }
});

it.each([
  ["manual doctor --fix with a transient holder", "agent-embedded", false, process.ppid],
  ["update Doctor with a Gateway holder", "gateway", true, process.ppid],
  ["bounded update Doctor with a Gateway holder", "gateway", true, process.ppid, 60_000],
  ["update Doctor with its own process's owner", "sqlite-maintenance", true, process.pid],
] as const)(
  "keeps immediate contention failure for %s",
  async (_name, role, update, pid, timeoutMs?: number) => {
    using state = holdState(role, update, pid);
    const doctor = state.startDoctor(0, false, timeoutMs);
    try {
      await doctor.firstWait;
      expect(doctor.isSettled()).toBe(true);
    } finally {
      if (!doctor.isSettled()) {
        await doctor.advanceTo(timeoutMs ?? FALLBACK_DEADLINE_MS);
      }
    }
    const completed = await doctor.result;
    expect(completed).toMatchObject({
      error: { message: expect.stringContaining("OpenClaw state database is busy at") },
    });
    expect(doctor.log).not.toHaveBeenCalledWith(expect.stringContaining("Waiting up to"));
  },
);
