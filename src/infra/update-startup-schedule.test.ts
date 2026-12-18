import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { OpenClawTestState } from "../test-utils/openclaw-test-state.js";
import {
  closeUpdateFixtureDatabases,
  resetUpdateFixtureModules,
} from "./update-fixture.test-support.js";
import { expectNoCalls, idleActiveWorkInspectors } from "./update-startup-suite.test-support.js";

let { sessionChanges } = await import("../sessions/session-row-changes.js");
let { createGatewaySchedulerClock, createTestGatewayScheduler } =
  await import("../test-utils/gateway-scheduler-clock.js");
let { createOpenClawTestState } = await import("../test-utils/openclaw-test-state.js");
let { resolveOpenClawPackageRoot } = await import("./openclaw-root.js");
let { createGatewayUpdateLifecycle } = await import("./update-check-lifecycle.js");
let { checkUpdateStatus, resolveNpmChannelTag } = await import("./update-check.js");
let autoRun = await import("./update-startup-auto-run.js");
let { createGatewayUpdateCheck } = await import("./update-startup-scheduler.js");
let { runGatewayUpdateCheck } = await import("./update-startup.js");
let { getUpdateSchedule } = await import("./update-status-state.js");
let hostMemory = await import("./host-memory.js");

async function importUpdateFixtureModules() {
  ({ sessionChanges } = await import("../sessions/session-row-changes.js"));
  ({ createGatewaySchedulerClock, createTestGatewayScheduler } =
    await import("../test-utils/gateway-scheduler-clock.js"));
  ({ createOpenClawTestState } = await import("../test-utils/openclaw-test-state.js"));
  ({ resolveOpenClawPackageRoot } = await import("./openclaw-root.js"));
  ({ createGatewayUpdateLifecycle } = await import("./update-check-lifecycle.js"));
  ({ checkUpdateStatus, resolveNpmChannelTag } = await import("./update-check.js"));
  autoRun = await import("./update-startup-auto-run.js");
  ({ createGatewayUpdateCheck } = await import("./update-startup-scheduler.js"));
  ({ runGatewayUpdateCheck } = await import("./update-startup.js"));
  ({ getUpdateSchedule } = await import("./update-status-state.js"));
  hostMemory = await import("./host-memory.js");
}

const { checkTelemetryUpdateMock, refreshRemoteModelCatalogMock, versionMock } = await vi.hoisted(
  () => import("./update-startup.test-support.js"),
);
let state: OpenClawTestState;
let clock: ReturnType<typeof createGatewaySchedulerClock>;
let scheduler: ReturnType<typeof createTestGatewayScheduler>;
let lifecycle: ReturnType<typeof createGatewayUpdateLifecycle>;
let check: ReturnType<typeof createGatewayUpdateCheck> | undefined;
beforeEach(async () => {
  await resetUpdateFixtureModules();
  await importUpdateFixtureModules();
  state = await createOpenClawTestState({
    layout: "state-only",
    prefix: "update-schedule-",
    env: {
      OPENCLAW_PROFILE: undefined,
      OPENCLAW_NO_AUTO_UPDATE: undefined,
      OPENCLAW_SUPERVISOR_MODE: undefined,
      NODE_ENV: "production",
      TZ: "UTC",
      VITEST: undefined,
    },
  });
  versionMock.value = "1.0.0";
  vi.spyOn(process, "constrainedMemory").mockReturnValue(0);
  refreshRemoteModelCatalogMock.mockClear();
  clock = createGatewaySchedulerClock(Date.parse("2026-01-17T10:00:00Z"));
  vi.spyOn(Date, "now").mockImplementation(clock.clock.now);
  scheduler = createTestGatewayScheduler(clock.clock);
  lifecycle = createGatewayUpdateLifecycle(scheduler);
  vi.mocked(resolveOpenClawPackageRoot).mockResolvedValue("/opt/openclaw");
  vi.mocked(checkUpdateStatus).mockResolvedValue({
    root: "/opt/openclaw",
    installKind: "package",
    packageManager: "npm",
  });
  vi.mocked(resolveNpmChannelTag).mockResolvedValue({ tag: "beta", version: "2.0.0-beta.1" });
  checkTelemetryUpdateMock.mockResolvedValue(null);
});
afterEach(async () => {
  await check?.stop();
  check = undefined;
  await lifecycle.stop();
  await scheduler.stop();
  await closeUpdateFixtureDatabases();
  vi.restoreAllMocks();
  await state.cleanup();
});
afterAll(closeUpdateFixtureDatabases);

function checkAutomatically(cfg: OpenClawConfig) {
  return runGatewayUpdateCheck({
    getConfig: () => cfg,
    log: { info: vi.fn() },
    isNixMode: false,
    allowInTests: true,
    activeWorkInspectors: idleActiveWorkInspectors(),
  });
}
function mockAutoUpdate(
  implementation: typeof autoRun.runAutoUpdateCommand = async () => ({ status: "handoff" }),
) {
  return vi.spyOn(autoRun, "runAutoUpdateCommand").mockImplementation(implementation);
}
function createTestUpdateCheck(params: {
  cfg: () => OpenClawConfig;
  activeWorkInspectors: ReturnType<typeof idleActiveWorkInspectors>;
}) {
  return (check = createGatewayUpdateCheck({
    lifecycle,
    getConfig: params.cfg,
    activeWorkInspectors: params.activeWorkInspectors,
    log: { info: vi.fn() },
    isNixMode: false,
    applyRemoteCatalogUpdate: async () => "unchanged",
  }));
}

it("starts daily campaigns only in their scheduled minute, including after restart", async () => {
  const run = vi.fn<typeof autoRun.runAutoUpdateCommand>(async () => ({ status: "handoff" }));
  mockAutoUpdate(run);
  const cfg = {
    update: { channel: "beta" as const, auto: { enabled: true, schedule: "30 10 * * *" } },
  };
  await checkAutomatically(cfg);
  expect(getUpdateSchedule()?.campaign).toBeUndefined();
  clock.setTime(Date.parse("2026-01-17T10:30:00Z"));
  await checkAutomatically(cfg);
  expect(getUpdateSchedule()?.campaign?.state).toBe("countdown");
  await clock.advanceBy(60_000);
  expect(run).toHaveBeenCalledOnce();
  await lifecycle.stop();
  await scheduler.stop();
  await resetUpdateFixtureModules();
  await importUpdateFixtureModules();
  scheduler = createTestGatewayScheduler(clock.clock);
  lifecycle = createGatewayUpdateLifecycle(scheduler);
  mockAutoUpdate(run);
  clock.setTime(Date.parse("2026-01-17T12:00:00Z"));
  await checkAutomatically(cfg);
  expect(getUpdateSchedule()?.campaign).toBeUndefined();
  clock.setTime(Date.parse("2026-01-18T10:30:00Z"));
  await checkAutomatically(cfg);
  await clock.advanceBy(60_000);
  expect(run).toHaveBeenCalledTimes(2);
});

it("uses sub-hourly windows, skips clock jumps, and rearms hot schedule changes", async () => {
  mockAutoUpdate(async () => ({
    status: "skipped",
    message: "fixture",
    result: { status: "skipped", mode: "npm", steps: [], durationMs: 0 },
  }));
  let cfg: OpenClawConfig = {
    update: { channel: "beta", auto: { enabled: true, schedule: "*/5 * * * *" } },
  };
  process.env.NODE_ENV = "production";
  const updateCheck = createTestUpdateCheck({
    cfg: () => cfg,
    activeWorkInspectors: idleActiveWorkInspectors(),
  });
  updateCheck.start();
  await clock.advanceBy(0);
  expect(getUpdateSchedule()?.campaign?.state).toBe("countdown");
  await clock.advanceBy(60_000);
  expect(getUpdateSchedule()?.campaign).toBeUndefined();
  await clock.advanceTo(Date.parse("2026-01-17T10:05:00Z"));
  expect(getUpdateSchedule()?.campaign?.state).toBe("countdown");
  cfg = { update: { channel: "beta", auto: { enabled: true, schedule: "10 10 * * *" } } };
  sessionChanges.emit({ all: true, scope: "config-presentation" });
  await clock.advanceBy(0);
  expect(getUpdateSchedule()?.campaign).toBeUndefined();
  await clock.advanceTo(Date.parse("2026-01-17T10:12:00Z"));
  expect(getUpdateSchedule()?.campaign).toBeUndefined();
  cfg = { update: { channel: "beta", auto: { enabled: true, schedule: "13 10 * * *" } } };
  sessionChanges.emit({ all: true, scope: "config-presentation" });
  await clock.advanceBy(0);
  await clock.advanceBy(60_000);
  expect(getUpdateSchedule()?.campaign?.state).toBe("countdown");
});

it("defers automatic update and catalog checks until constrained memory recovers", async () => {
  vi.mocked(checkUpdateStatus).mockClear();
  const lowMemory = vi.spyOn(hostMemory, "isMemoryPressureHigh").mockReturnValue(true);
  const applyRemoteCatalogUpdate = vi.fn(async () => "unchanged" as const);
  check = createGatewayUpdateCheck({
    lifecycle,
    getConfig: () => ({}),
    log: { info: vi.fn() },
    isNixMode: false,
    applyRemoteCatalogUpdate,
  });
  check.start();

  await clock.advanceBy(0);
  expectNoCalls(checkUpdateStatus, refreshRemoteModelCatalogMock, applyRemoteCatalogUpdate);
  await clock.advanceBy(60_000);
  expectNoCalls(checkUpdateStatus, refreshRemoteModelCatalogMock, applyRemoteCatalogUpdate);
  lowMemory.mockReturnValue(false);
  await clock.advanceBy(59_999);
  expectNoCalls(checkUpdateStatus, refreshRemoteModelCatalogMock, applyRemoteCatalogUpdate);
  await clock.advanceBy(1);
  expect(checkUpdateStatus).toHaveBeenCalledOnce();
  expect(refreshRemoteModelCatalogMock).toHaveBeenCalledOnce();
  expect(applyRemoteCatalogUpdate).toHaveBeenCalledOnce();
});

it("keeps a scheduled update.auto.window open for newer targets, reloads, withdrawals, and avoids duplicate attempts", async () => {
  const run = vi.fn<typeof autoRun.runAutoUpdateCommand>(async () => ({
    status: "skipped",
    message: "fixture",
    result: { status: "skipped", mode: "npm", steps: [], durationMs: 0 },
  }));
  mockAutoUpdate(run);
  let queueSize = 1;
  let cfg: OpenClawConfig = {
    update: { channel: "beta", auto: { enabled: true, schedule: "0 4 * * *", window: "4h" } },
  };
  const expectWaiting = (forceAtMs: number) =>
    expect(getUpdateSchedule()?.campaign).toMatchObject({ state: "waiting-for-idle", forceAtMs });
  const startAt = async (iso: string) => {
    clock.setTime(Date.parse(iso));
    const runner = createTestUpdateCheck({
      cfg: () => cfg,
      activeWorkInspectors: { ...idleActiveWorkInspectors(), getQueueSize: () => queueSize },
    });
    runner.start();
    await clock.advanceBy(0);
    return runner;
  };
  let updateCheck = await startAt("2026-01-17T04:00:00Z");
  const windowEnd = Date.parse("2026-01-17T08:00:00Z");
  expectWaiting(windowEnd);
  vi.mocked(resolveNpmChannelTag).mockResolvedValue({ tag: "beta", version: "2.0.0-beta.2" });
  await clock.advanceTo(Date.parse("2026-01-17T05:00:00Z"));
  expect(getUpdateSchedule()?.target).toEqual({ kind: "package", version: "2.0.0-beta.2" });
  expectWaiting(windowEnd);
  queueSize = 0;
  await clock.advanceBy(5_000);
  expect(getUpdateSchedule()?.campaign?.state).toBe("countdown");
  await clock.advanceBy(60_000);
  expect(run).toHaveBeenCalledOnce();
  await clock.advanceTo(Date.parse("2026-01-17T06:00:00Z"));
  expect(getUpdateSchedule()?.campaign).toBeUndefined();
  expect(run).toHaveBeenCalledOnce();
  queueSize = 1;
  vi.mocked(resolveNpmChannelTag).mockResolvedValue({ tag: "beta", version: "2.0.0-beta.3" });
  const restartAt = async (iso: string) => {
    await updateCheck.stop();
    await lifecycle.stop();
    lifecycle = createGatewayUpdateLifecycle(scheduler);
    updateCheck = await startAt(iso);
  };
  await clock.advanceTo(Date.parse("2026-01-17T07:00:00Z"));
  await restartAt("2026-01-17T07:10:00Z");
  expect(getUpdateSchedule()?.target).toEqual({ kind: "package", version: "2.0.0-beta.3" });
  expectWaiting(windowEnd);
  await restartAt("2026-01-18T05:30:00Z");
  expectWaiting(Date.parse("2026-01-18T08:00:00Z"));
  cfg = {
    update: { channel: "beta", auto: { enabled: true, schedule: "0 4 * * *", window: "3h" } },
  };
  sessionChanges.emit({ all: true, scope: "config-presentation" });
  await clock.advanceBy(0);
  expectWaiting(Date.parse("2026-01-18T07:00:00Z"));
  await restartAt("2026-01-18T05:45:00Z");
  expectWaiting(Date.parse("2026-01-18T07:00:00Z"));
  vi.mocked(resolveNpmChannelTag).mockResolvedValue({ tag: "beta", version: "1.0.0" });
  await clock.advanceTo(Date.parse("2026-01-18T06:45:00Z"));
  expect(getUpdateSchedule()?.campaign).toBeUndefined();
  cfg = { update: { channel: "beta", auto: { enabled: true, window: "4h" } } };
  vi.mocked(resolveNpmChannelTag).mockResolvedValue({ tag: "beta", version: "2.0.0-beta.4" });
  await restartAt("2026-01-19T00:00:00Z");
  expectWaiting(Date.parse("2026-01-19T00:15:00Z"));
});
