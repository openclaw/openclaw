import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { OpenClawTestState } from "../test-utils/openclaw-test-state.js";
import type { UpdateCheckLifecycle } from "./update-check-lifecycle.js";
import {
  closeUpdateFixtureDatabases,
  resetUpdateFixtureModules,
} from "./update-fixture.test-support.js";
import {
  containingObject,
  matchingObject,
  idleActiveWorkInspectors,
} from "./update-startup-suite.test-support.js";

let machineState = await import("../state/config-machine-state-async.js");
let { createGatewaySchedulerClock, createTestGatewayScheduler } =
  await import("../test-utils/gateway-scheduler-clock.js");
let { createOpenClawTestState } = await import("../test-utils/openclaw-test-state.js");
let sentinel = await import("./restart-sentinel.js");
let { createGatewayUpdateLifecycle } = await import("./update-check-lifecycle.js");
let { checkUpdateStatus, resolveNpmChannelTag } = await import("./update-check.js");
let { getUpdateRun, listUpdateRuns } = await import("./update-run-ledger.js");
let { createDevGitStatus } = await import("./update-startup-git.test-support.js");
let { createGatewayUpdateCheck } = await import("./update-startup-scheduler.js");
let { getUpdateAvailable, getUpdateSchedule } = await import("./update-status-state.js");

async function importUpdateFixtureModules() {
  machineState = await import("../state/config-machine-state-async.js");
  ({ createGatewaySchedulerClock, createTestGatewayScheduler } =
    await import("../test-utils/gateway-scheduler-clock.js"));
  ({ createOpenClawTestState } = await import("../test-utils/openclaw-test-state.js"));
  sentinel = await import("./restart-sentinel.js");
  ({ createGatewayUpdateLifecycle } = await import("./update-check-lifecycle.js"));
  ({ checkUpdateStatus, resolveNpmChannelTag } = await import("./update-check.js"));
  ({ getUpdateRun, listUpdateRuns } = await import("./update-run-ledger.js"));
  ({ createDevGitStatus } = await import("./update-startup-git.test-support.js"));
  ({ createGatewayUpdateCheck } = await import("./update-startup-scheduler.js"));
  ({ getUpdateAvailable, getUpdateSchedule } = await import("./update-status-state.js"));
}

vi.mock("./openclaw-root.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./openclaw-root.js")>()),
  resolveOpenClawPackageRoot: vi.fn(async () => "/opt/openclaw"),
}));

vi.mock("./update-check.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./update-check.js")>()),
  checkUpdateStatus: vi.fn(),
  resolveNpmChannelTag: vi.fn(),
}));

vi.mock("./telemetry.js", () => ({ checkTelemetryUpdate: vi.fn(async () => null) }));
vi.mock("./update-result-telemetry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./update-result-telemetry.js")>()),
  sendUpdateResultTelemetry: vi.fn(async () => {}),
}));
vi.mock("../model-catalog/remote-refresh.js", async (original) => ({
  ...(await original<typeof import("../model-catalog/remote-refresh.js")>()),
  refreshRemoteModelCatalog: async () => ({ status: "disabled" }),
}));

describe("scheduled update discovery and application", () => {
  let testState: OpenClawTestState;
  let clock: ReturnType<typeof createGatewaySchedulerClock>;
  let lifecycle: UpdateCheckLifecycle;
  let check: ReturnType<typeof createGatewayUpdateCheck>;
  let config: OpenClawConfig;
  const info = vi.fn();

  const createCheck = () =>
    createGatewayUpdateCheck({
      lifecycle,
      getConfig: () => config,
      log: { info },
      isNixMode: false,
      applyRemoteCatalogUpdate: async () => "unchanged",
    });

  beforeEach(async () => {
    await resetUpdateFixtureModules();
    await importUpdateFixtureModules();
    vi.clearAllMocks();
    clock = createGatewaySchedulerClock(Date.parse("2026-01-17T10:00:00Z"));
    vi.spyOn(Date, "now").mockImplementation(clock.clock.now);
    lifecycle = createGatewayUpdateLifecycle(createTestGatewayScheduler(clock.clock));
    testState = await createOpenClawTestState({
      layout: "state-only",
      prefix: "openclaw-update-campaign-apply-",
      env: {
        OPENCLAW_PROFILE: undefined,
        OPENCLAW_NO_AUTO_UPDATE: undefined,
        OPENCLAW_SUPERVISOR_MODE: undefined,
        NODE_ENV: "production",
        VITEST: undefined,
      },
    });
    config = {};
    check = createCheck();
  });

  it("reports a failed background update check and keeps its next check scheduled", async () => {
    vi.mocked(checkUpdateStatus).mockRejectedValue(new Error("synthetic update discovery failure"));
    check.start();
    await clock.advanceBy(0);
    expect(info).toHaveBeenCalledExactlyOnceWith(
      "update check failed; retrying at the next scheduled check",
      { error: "Error: synthetic update discovery failure" },
    );
    expect(checkUpdateStatus).toHaveBeenCalledOnce();
    await clock.advanceBy(24 * 60 * 60_000);
    expect(checkUpdateStatus).toHaveBeenCalledTimes(2);
    expect(info).toHaveBeenCalledTimes(2);
  });

  it("rediscovers the installation after a returned failure on the next scheduled check", async () => {
    config = { update: { channel: "dev", auto: { enabled: true } } };
    vi.mocked(checkUpdateStatus)
      .mockResolvedValueOnce({
        ...createDevGitStatus(),
        error: { status: "failed", message: "Git facts unavailable", timeoutMs: 1000 },
      })
      .mockResolvedValue(createDevGitStatus());
    check.start();
    await clock.advanceBy(0);
    expect(info).toHaveBeenCalledExactlyOnceWith(
      "update check failed; retrying at the next scheduled check",
      { error: "Error: Git facts unavailable" },
    );
    expect(checkUpdateStatus).toHaveBeenCalledOnce();

    await clock.advanceBy(24 * 60 * 60_000);
    expect(checkUpdateStatus).toHaveBeenCalledTimes(3);
    expect(getUpdateSchedule()).toMatchObject({
      campaign: { state: "countdown" },
      install: { git: { status: "behind", commitsBehind: 2 } },
    });
    await check.initialize();
    expect(checkUpdateStatus).toHaveBeenCalledTimes(3);
  });

  it("returns cleanup before slow dev git discovery schedules a campaign", async ({ signal }) => {
    const entered = createDeferred();
    const remoteFinished = createDeferred();
    config = { update: { channel: "dev", auto: { enabled: true } } };
    vi.mocked(checkUpdateStatus).mockImplementation(async ({ fetchGit }) => {
      if (!fetchGit) {
        return createDevGitStatus({ upstreamSha: null, ahead: null, behind: null, fetchOk: null });
      }
      entered.resolve();
      await remoteFinished.promise;
      return createDevGitStatus();
    });
    check.start();
    const checking = clock.advanceBy(0);
    try {
      await withinTest(entered.promise, signal);
      expect(getUpdateSchedule()?.campaign).toBeUndefined();
      await clock.advanceBy(65_653);
      remoteFinished.resolve();
      await checking;
      expect(getUpdateSchedule()).toMatchObject({
        campaign: { state: "countdown" },
        install: { git: { status: "behind", commitsBehind: 2 } },
      });
    } finally {
      remoteFinished.resolve();
      await Promise.all([checking, check.stop()]);
    }
  });

  afterEach(async () => {
    await lifecycle.stop();
    await lifecycle.scheduler.stop();
    await closeUpdateFixtureDatabases();
    vi.restoreAllMocks();
    await testState.cleanup();
  });

  it.each([
    { at: "sentinel-read", code: "SQLITE_READONLY", message: "sentinel transaction refused" },
    { at: "state-write", code: "ERR_SQLITE_ERROR", message: "attempt state write refused" },
    { at: "sentinel-read", code: undefined, message: "sentinel transaction unavailable" },
  ] as const)("records and logs $at failure ($code)", async ({ at, code, message }) => {
    vi.mocked(checkUpdateStatus).mockResolvedValue(createDevGitStatus());
    const { runGatewayUpdateCheck } = await import("./update-startup.js");
    const autoRun = await import("./update-startup-auto-run.js");
    const runAutoUpdate = vi
      .spyOn(autoRun, "runAutoUpdateCommand")
      .mockResolvedValue({ status: "handoff" });
    const log = { info: vi.fn() };

    await runGatewayUpdateCheck({
      getConfig: () => ({ update: { channel: "dev", auto: { enabled: true } } }),
      log,
      isNixMode: false,
      allowInTests: true,
      activeWorkInspectors: idleActiveWorkInspectors(),
    });
    expect(getUpdateSchedule()?.campaign?.state).toBe("countdown");
    const error = Object.assign(new Error(message), { code });
    if (at === "sentinel-read") {
      vi.spyOn(sentinel, "readRestartSentinelSnapshot").mockRejectedValue(error);
    } else {
      vi.spyOn(machineState, "writeConfigMachineStateAsync").mockImplementation(() => {
        throw error;
      });
    }

    await clock.advanceBy(60_000);

    const run = getUpdateRun(listUpdateRuns()[0]?.runId ?? "");
    const diagnostic = code ? `${message} | ${code}` : message;
    expect(run).toMatchObject({
      status: "failed",
      reason: code ?? "unexpected-error",
      steps: containingObject({
        status: "failed",
        detail: diagnostic,
        failureFacts: matchingObject({ code: code ?? "Error", message: diagnostic }),
      }),
      verification: { rollbackOutcome: { status: "not-attempted" } },
    });
    expect(runAutoUpdate).not.toHaveBeenCalled();
    expect(getUpdateSchedule()?.campaign).toBeUndefined();
    const failureLog = log.info.mock.calls.find(([line]) => String(line).includes(message));
    expect(failureLog?.[1]).toMatchObject({ channel: "dev", forced: false, tag: "dev" });
  });
  it.each([
    ["stable", { error: "HTTP 503" }, "HTTP 503"],
    ["beta", { error: "TypeError: fetch failed" }, "TypeError: fetch failed"],
    ["extended-stable", { reason: "selector_query_failed" }, "selector_query_failed"],
    ["extended-stable", { reason: "exact_package_mismatch" }, "exact_package_mismatch"],
    [
      "stable",
      {
        error:
          "npm view failed: E403\n403 Forbidden - GET https://mirror.example/tenant/openclaw - denied",
      },
      "registry rejected the request (E403)",
    ],
    [
      "beta",
      {
        error:
          "npm view failed: EAI_AGAIN\nqueryA ETIMEDOUT https://registry.private.example/openclaw",
      },
      "registry lookup failed (EAI_AGAIN)",
    ],
    [
      "stable",
      {
        error: "npm view failed: EAI_AGAIN\nqueryA ETIMEDOUT https://mirror-404.example/openclaw",
      },
      "registry lookup failed (EAI_AGAIN)",
    ],
    [
      "stable",
      {
        error: "Error: spawn C:\\Users\\tenant\\npm-404\\npm.exe ENOENT",
      },
      "npm launch failed (ENOENT)",
    ],
    [
      "stable",
      {
        error: "TimeoutError: request timed out",
      },
      "TimeoutError: request timed out",
    ],
    [
      "stable",
      {
        error: "Error: Command failed during launch or output capture (UNKNOWN)",
      },
      "npm launch failed (UNKNOWN)",
    ],
    [
      "stable",
      {
        error: "npm view failed: npm ERR! 404 Not Found",
      },
      "package metadata not found (HTTP 404)",
    ],
  ] as const)(
    "logs %s registry failure without recording a completed check: %j",
    async (channel, failure, loggedReason) => {
      const tag = channel === "stable" ? "latest" : channel;
      config = { update: { channel, auto: { enabled: true } } };
      vi.mocked(checkUpdateStatus).mockResolvedValue({
        root: "/opt/openclaw",
        installKind: "package",
        packageManager: "npm",
      });
      const prior = {
        lastCheckedAt: "2026-01-16T09:00:00Z",
        lastCheckedChannel: channel,
        lastAvailableVersion: "2027.1.0",
        lastAvailableTag: tag,
      };
      await machineState.writeConfigMachineStateAsync("update.checkState", prior);
      vi.mocked(resolveNpmChannelTag)
        .mockResolvedValueOnce({ tag, version: null, ...failure })
        .mockResolvedValue({ tag, version: "2027.2.0" });
      check.start();
      await clock.advanceBy(0);
      expect(info).toHaveBeenCalledExactlyOnceWith(
        "update check failed; retrying at the next scheduled check",
        { error: `Error: npm ${tag} update check failed: ${loggedReason}` },
      );
      expect(await machineState.readConfigMachineStateAsync("update.checkState")).toEqual(prior);
      expect(getUpdateAvailable()?.latestVersion).toBe("2027.1.0");
      await check.stop();
      await clock.advanceBy(5 * 60_000);
      lifecycle = createGatewayUpdateLifecycle(lifecycle.scheduler);
      check = createCheck();
      check.start();
      await clock.advanceBy(0);
      expect(resolveNpmChannelTag).toHaveBeenCalledTimes(2);
      expect(getUpdateAvailable()?.latestVersion).toBe("2027.2.0");
      expect(await machineState.readConfigMachineStateAsync("update.checkState")).toMatchObject({
        lastCheckedAt: "2026-01-17T10:05:00.000Z",
      });
    },
  );
});
