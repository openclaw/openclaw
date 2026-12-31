import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import type { UpdateCheckLifecycle } from "./update-check-lifecycle.js";
import {
  closeUpdateFixtureDatabases,
  resetUpdateFixtureModules,
} from "./update-fixture.test-support.js";

vi.mock("./openclaw-root.js", async (original) => ({
  ...(await original<typeof import("./openclaw-root.js")>()),
  resolveOpenClawPackageRoot: vi.fn(),
}));
vi.mock("./restart-sentinel.js", async (original) => ({
  ...(await original<typeof import("./restart-sentinel.js")>()),
  readVerifiedGitUpdateReceipt: async () => null,
}));
vi.mock("./update-check.js", async (original) => ({
  ...(await original<typeof import("./update-check.js")>()),
  resolveNpmChannelTag: vi.fn(),
}));
vi.mock("./telemetry.js", () => ({ checkTelemetryUpdate: vi.fn() }));
vi.mock("../version.js", async (original) => ({
  ...(await original<typeof import("../version.js")>()),
  VERSION: "2026.9.7",
}));
vi.mock("../process/exec.js", () => ({ runCommandWithTimeout: vi.fn() }));

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
let lifecycle: UpdateCheckLifecycle;

async function setupHostUpdate() {
  await resetUpdateFixtureModules();
  const { createMacosAppInstallOwner } = await import("../commands/test-runtime-config-helpers.js");
  const { createTestGatewayScheduler } = await import("../test-utils/gateway-scheduler-clock.js");
  const { resolveOpenClawPackageRoot } = await import("./openclaw-root.js");
  const { createGatewayUpdateLifecycle } = await import("./update-check-lifecycle.js");
  const { runGatewayUpdateCheck } = await import("./update-startup.js");
  const status = await import("./update-status-state.js");
  lifecycle = createGatewayUpdateLifecycle(createTestGatewayScheduler());
  vi.stubEnv("OPENCLAW_NO_AUTO_UPDATE", undefined);
  vi.clearAllMocks();
  return { createMacosAppInstallOwner, resolveOpenClawPackageRoot, runGatewayUpdateCheck, status };
}

afterEach(async () => {
  await lifecycle.stop();
  await lifecycle.scheduler.stop();
  await closeUpdateFixtureDatabases();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it.each(["stable", "beta", "dev", "extended-stable"] as const)(
  "skips remote discovery and automatic updates for app-owned installs on %s",
  async (channel) => {
    const host = await setupHostUpdate();
    const { runCommandWithTimeout } = await import("../process/exec.js");
    const { checkTelemetryUpdate } = await import("./telemetry.js");
    const { resolveNpmChannelTag } = await import("./update-check.js");
    const autoRun = await import("./update-startup-auto-run.js");

    const root = tempDirs.make("openclaw-app-startup-update-");
    const owner = host.createMacosAppInstallOwner();
    await fs.writeFile(path.join(root, "openclaw-install-owner.json"), JSON.stringify(owner));
    vi.mocked(host.resolveOpenClawPackageRoot).mockResolvedValue(root);
    const runAutoUpdate = vi
      .spyOn(autoRun, "runAutoUpdateCommand")
      .mockResolvedValue({ status: "handoff" });

    await host.runGatewayUpdateCheck(
      {
        getConfig: () => ({ update: { channel, auto: { enabled: true } } }),
        log: { info: vi.fn() },
        allowInTests: true,
        isNixMode: false,
      },
      lifecycle,
    );

    expect(checkTelemetryUpdate).not.toHaveBeenCalled();
    expect(resolveNpmChannelTag).not.toHaveBeenCalled();
    expect(runCommandWithTimeout).not.toHaveBeenCalled();
    expect(runAutoUpdate).not.toHaveBeenCalled();
    expect(host.status.getUpdateAvailable()).toBeNull();
    expect(host.status.getUpdateSchedule()).toEqual({
      channel,
      autoEnabled: false,
      install: { kind: "host", owner },
    });
    expect(lifecycle.campaign?.getState()).toBeUndefined();
  },
);

it.each(["checkOnStart", "OPENCLAW_NO_AUTO_UPDATE"])(
  "keeps the startup owner across channel changes with checks disabled by %s",
  async (optOut) => {
    const host = await setupHostUpdate();
    if (optOut === "OPENCLAW_NO_AUTO_UPDATE") {
      vi.stubEnv("OPENCLAW_NO_AUTO_UPDATE", "1");
    }
    const install = { kind: "host" as const, owner: host.createMacosAppInstallOwner() };
    host.status.setUpdateScheduleCache({
      next: { channel: "stable", autoEnabled: false, install },
    });
    for (const channel of ["beta", undefined] as const) {
      await host.runGatewayUpdateCheck({
        getConfig: () => ({
          update: { channel, checkOnStart: optOut !== "checkOnStart", auto: { enabled: true } },
        }),
        log: { info: vi.fn() },
        allowInTests: true,
        isNixMode: false,
      });
      expect(host.status.getUpdateSchedule()).toEqual({
        channel: channel ?? "stable",
        autoEnabled: false,
        install,
      });
    }
    expect(host.resolveOpenClawPackageRoot).not.toHaveBeenCalled();
  },
);
