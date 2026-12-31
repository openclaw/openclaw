import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { VERSION } from "../version.js";
import { createGatewayUpdateLifecycle } from "./update-check-lifecycle.js";
import { checkUpdateStatus } from "./update-check.js";
import {
  createGitFixtureCheckout,
  runFixtureGit,
} from "./update-runner-git-candidate.test-support.js";
import { runGatewayUpdateCheck } from "./update-startup.js";
import { refreshGatewayUpdateStatus } from "./update-status-schedule.js";
import { getUpdateAvailable, getUpdateSchedule } from "./update-status-state.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);

it("checks a detached Stable Git release without installing or changing refs", async () => {
  const scheduler = createTestGatewayScheduler();
  const lifecycle = createGatewayUpdateLifecycle(scheduler);
  try {
    const { root, remote, beforeSha, advanceRemote } = await createGitFixtureCheckout(
      dirs.make("openclaw-status-git-"),
    );
    await runFixtureGit(root, "checkout", "--detach", beforeSha);
    await runFixtureGit(root, "tag", "v2026.9.1");
    await runFixtureGit(remote, "tag", "v2026.9.1");
    await advanceRemote();
    await runFixtureGit(remote, "tag", "v2099.1.1");
    await runFixtureGit(remote, "tag", "v2099.1.2-beta.1");
    await runFixtureGit(root, "tag", "v2099.1.3");
    const refs = await runFixtureGit(root, "show-ref");
    const status = await checkUpdateStatus({ root, includeRegistry: false });
    expect(status.git).toMatchObject({ sha: beforeSha, dirty: false, upstream: null });
    lifecycle.installStatus = { root, status, installReceipt: null };
    let cfg: OpenClawConfig = { update: { channel: "stable" } };
    const refresh = () => refreshGatewayUpdateStatus(() => cfg);
    const pending = refresh();
    expect(refresh()).toBe(pending);
    await pending;
    const available = { currentVersion: VERSION, latestVersion: "2099.1.1", channel: "stable" };
    expect(getUpdateAvailable()).toEqual(available);
    expect(getUpdateSchedule()?.install).toEqual({ kind: "git" });
    expect(getUpdateSchedule()?.target).toBeUndefined();
    for (const checkOnStart of [true, false]) {
      await runGatewayUpdateCheck({
        getConfig: () => ({ update: { ...cfg.update, checkOnStart } }),
        log: { info: vi.fn() },
        isNixMode: false,
        allowInTests: true,
      });
      expect(getUpdateAvailable()).toEqual(available);
      expect(lifecycle.campaign?.getState()).toBeUndefined();
    }
    await runFixtureGit(remote, "tag", "-d", "v2099.1.1");
    await refresh();
    expect(getUpdateAvailable()).toBeNull();
    await runFixtureGit(remote, "tag", "v2099.1.1");
    for (const channel of ["beta", "extended-stable"] as const) {
      cfg = { update: { channel } };
      await refresh();
      expect(getUpdateAvailable()).toBeNull();
    }
    cfg = { update: { channel: "stable" } };
    const superseded = refresh();
    cfg = { update: { channel: "dev" } };
    await expect(superseded).rejects.toThrow("superseded");
    expect(getUpdateAvailable()).toBeNull();
    cfg = { timeouts: { "gateway.update-status-git": 60000 } };
    await refresh();
    expect(getUpdateAvailable()).toEqual(available);
    await runFixtureGit(root, "remote", "set-url", "origin", remote + "-missing");
    await expect(refresh()).rejects.toThrow("could not be checked");
    expect(getUpdateAvailable()).toEqual(available);
    await runFixtureGit(root, "remote", "set-url", "origin", remote);
    await runFixtureGit(remote, "tag", "-d", "v2099.1.1");
    await refresh();
    expect(getUpdateAvailable()).toBeNull();
    await runFixtureGit(remote, "tag", "v2099.1.1");
    await runFixtureGit(root, "rm", "openclaw.mjs");
    await expect(refresh()).rejects.toThrow("Resolve local changes");
    expect(getUpdateAvailable()).toBeNull();
    expect(await runFixtureGit(root, "show-ref")).toBe(refs);
    expect(await runFixtureGit(root, "rev-parse", "HEAD")).toBe(beforeSha);
  } finally {
    await lifecycle.stop();
    await scheduler.stop();
    vi.unstubAllEnvs();
  }
});

it.each(["dirty checkout", "previous HEAD"])(
  "rechecks Stable Git after caching a %s",
  async (initial) => {
    const scheduler = createTestGatewayScheduler();
    const lifecycle = createGatewayUpdateLifecycle(scheduler);
    try {
      const { root, remote, beforeSha, advanceRemote } = await createGitFixtureCheckout(
        dirs.make("openclaw-status-retry-"),
      );
      await runFixtureGit(root, "checkout", "--detach", beforeSha);
      await advanceRemote();
      await runFixtureGit(remote, "tag", "v2099.1.2");
      if (initial === "dirty checkout") {
        await runFixtureGit(root, "rm", "openclaw.mjs");
      }
      const status = await checkUpdateStatus({ root, includeRegistry: false });
      expect(status.git).toMatchObject({ sha: beforeSha, dirty: initial === "dirty checkout" });
      lifecycle.installStatus = { root, status, installReceipt: null };
      const refresh = () => refreshGatewayUpdateStatus(() => ({ update: { channel: "stable" } }));
      if (initial === "dirty checkout") {
        await expect(refresh()).rejects.toThrow("Resolve local changes");
        await runFixtureGit(root, "restore", "--staged", "--worktree", "openclaw.mjs");
      } else {
        await runFixtureGit(root, "commit", "--allow-empty", "-m", "new HEAD");
      }
      await refresh();
      expect(getUpdateAvailable()?.latestVersion).toBe("2099.1.2");
    } finally {
      await lifecycle.stop();
      await scheduler.stop();
      vi.unstubAllEnvs();
    }
  },
);
