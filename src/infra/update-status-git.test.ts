import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { VERSION } from "../version.js";
import { createGatewayUpdateLifecycle } from "./update-check-lifecycle.js";
import { checkUpdateStatus } from "./update-check.js";
import {
  createGitUpdateFixture,
  runFixtureGit,
} from "./update-runner-git-candidate.test-support.js";
import { refreshGatewayUpdateStatus } from "./update-status-schedule.js";
import { getUpdateAvailable, getUpdateSchedule } from "./update-status-state.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);

afterEach(() => {
  vi.unstubAllEnvs();
});

async function createStableGitInstall() {
  const scheduler = createTestGatewayScheduler();
  const lifecycle = createGatewayUpdateLifecycle(scheduler);
  const fixture = await createGitUpdateFixture(dirs.make("openclaw-status-git-"));
  const { root, remote, beforeSha } = fixture;
  await runFixtureGit(root, "checkout", "--detach", beforeSha);
  await runFixtureGit(remote, "tag", "v2026.9.1");
  lifecycle.installStatus = {
    root,
    status: await checkUpdateStatus({ root, includeRegistry: false }),
    installReceipt: null,
  };
  return {
    ...fixture,
    lifecycle,
    stop: async () => {
      await lifecycle.stop();
      await scheduler.stop();
    },
  };
}

it.each([false, true])(
  "shows a newer Stable Git release without scheduling it (automatic updates: %s)",
  async (enabled) => {
    const install = await createStableGitInstall();
    try {
      const { root, remote, beforeSha, lifecycle } = install;
      const config: OpenClawConfig = { update: { channel: "stable", auto: { enabled } } };
      const refresh = () => refreshGatewayUpdateStatus(() => config);
      const refs = await runFixtureGit(root, "show-ref");

      await refresh();
      expect(getUpdateAvailable()).toBeNull();
      expect(getUpdateSchedule()?.install).toMatchObject({
        kind: "git",
        git: { status: "current", currentSha: beforeSha },
      });

      await install.advanceRemote();
      await runFixtureGit(remote, "tag", "v2099.1.1");
      await runFixtureGit(remote, "tag", "v2099.1.2-beta.1");
      await refresh();
      expect(getUpdateAvailable()).toEqual({
        currentVersion: VERSION,
        latestVersion: "2099.1.1",
        channel: "stable",
      });
      expect(getUpdateSchedule()).toEqual({
        channel: "stable",
        autoEnabled: enabled,
        install: { kind: "git" },
      });
      expect(lifecycle.campaign?.getState()).toBeUndefined();
      expect(await runFixtureGit(root, "show-ref")).toBe(refs);
      expect(await runFixtureGit(root, "rev-parse", "HEAD")).toBe(beforeSha);

      await runFixtureGit(root, "remote", "set-url", "origin", `${remote}-missing`);
      await refresh();
      expect(getUpdateAvailable()).toBeNull();
      expect(getUpdateSchedule()?.install).toEqual({ kind: "git" });
    } finally {
      await install.stop();
    }
  },
);
