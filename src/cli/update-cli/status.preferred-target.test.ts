import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import * as updateCheck from "../../infra/update-check.js";
import { readPreferredGitChannelTarget } from "../../infra/update-runner-git-target.js";
import { runCommandWithTimeout } from "../../process/exec.js";
import * as shared from "./shared.js";
import { updateStatusCommand } from "./status.js";
import { cleanupUpdateCommandTest } from "./update-command-cleanup.test-support.js";

const runtime = vi.hoisted(() => ({
  log: vi.fn(),
  error: vi.fn(),
  writeJson: vi.fn(),
  exit: vi.fn(),
}));
vi.mock("../../runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime.js")>()),
  defaultRuntime: runtime,
}));
vi.mock("../../gateway/call.js", () => ({
  callGateway: async () => {
    throw new Error("Gateway unavailable");
  },
}));
vi.mock("../../daemon/service.js", () => ({
  resolveGatewayService: () => ({ readCommand: async () => null }),
}));

afterEach(cleanupUpdateCommandTest);
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it.each(["checkout", "linked"])(
  "reports fresh native release preferences from a %s without changing it",
  async (kind) => {
    const base = tempDirs.make("openclaw-status-channel-target-");
    vi.stubEnv("OPENCLAW_STATE_DIR", tempDirs.make("openclaw-status-state-"));
    const checkout = path.join(base, "installed");
    let root = checkout;
    const source = path.join(base, "source");
    const git = async (cwd: string, ...args: string[]) => {
      const result = await runCommandWithTimeout(["git", "-C", cwd, ...args], { timeoutMs: 5000 });
      expect(result.code, result.stderr).toBe(0);
      return result.stdout.trim();
    };
    await git(base, "init", "--initial-branch=main", source);
    await git(source, "config", "user.name", "OpenClaw Test");
    await git(source, "config", "user.email", "test@openclaw.invalid");
    await git(source, "commit", "--allow-empty", "-m", "original release");
    await git(source, "tag", "v2026.9.1");
    await git(source, "commit", "--allow-empty", "-m", "corrected release");
    const sha = await git(source, "rev-parse", "HEAD");
    await git(source, "commit", "--allow-empty", "-m", "next release");
    const nextSha = await git(source, "rev-parse", "HEAD");
    await git(base, "clone", "--origin", "upstream", source, checkout);
    await git(checkout, "checkout", "--detach", sha);
    if (kind === "linked") {
      const alternate = path.join(base, "alternate.git");
      await git(base, "clone", "--bare", source, alternate);
      await git(alternate, "tag", "v2099.1.1", nextSha);
      await git(checkout, "remote", "add", "alternate", alternate);
      await git(checkout, "config", "extensions.worktreeConfig", "true");
      root = path.join(base, "release");
      await git(checkout, "worktree", "add", "--detach", root, sha);
      await git(root, "config", "--worktree", "branch.main.remote", "alternate");
    }
    // Refresh a moved annotated tag privately; the installed tag stays unchanged.
    await git(source, "tag", "-f", "-a", "v2026.9.1", sha, "-m", "corrected release");
    vi.spyOn(shared, "resolveUpdateRoot").mockResolvedValue(root);
    const checkUpdateStatus = updateCheck.checkUpdateStatus;
    vi.spyOn(updateCheck, "checkUpdateStatus").mockImplementation((options) =>
      checkUpdateStatus({ ...options, includeRegistry: false }),
    );
    const configPath = path.join(base, "openclaw.json");
    vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
    const read = async (config: object) => {
      await fs.writeFile(configPath, JSON.stringify(config));
      const refs = await git(root, "show-ref");
      const gitConfig = await git(root, "config", "--show-origin", "--list");
      await updateStatusCommand({ json: true });
      const currentRefs = await git(root, "show-ref");
      expect(currentRefs).toBe(refs);
      expect(await git(root, "config", "--show-origin", "--list")).toBe(gitConfig);
      expect(await git(root, "rev-parse", "HEAD")).toBe(sha);
      return runtime.writeJson.mock.lastCall?.[0];
    };
    const expectNoTarget = async (config: object = { update: { channel: "stable" } }) =>
      expect(await read(config)).not.toHaveProperty("update.git.preferredTarget");
    const expectTarget = async (channel: string, tag: string, targetSha: string) =>
      expect(await read({ update: { channel } })).toHaveProperty("update.git.preferredTarget", {
        channel,
        tag,
        sha: targetSha,
      });
    for (const channel of ["stable", "beta"] as const) {
      expect(await read({ update: { channel } })).toMatchObject({
        channel: { config: channel, value: channel },
        update: { git: { preferredTarget: { channel, tag: "v2026.9.1", sha } } },
      });
    }
    await git(root, "checkout", "--detach", nextSha);
    await expect(
      readPreferredGitChannelTarget({ root, channel: "stable", sha, timeoutMs: 5000 }),
    ).resolves.toBeUndefined();
    await git(root, "checkout", "--detach", sha);
    await git(source, "tag", "v2026.9.2-beta.1", nextSha);
    await expectTarget("beta", "v2026.9.2-beta.1", nextSha);
    await git(source, "tag", "v2026.9.2", nextSha);
    for (const channel of ["stable", "beta"] as const) {
      await expectTarget(channel, "v2026.9.2", nextSha);
    }
    await git(root, "tag", "v2026.9.3", sha);
    await expectTarget("stable", "v2026.9.2", nextSha);
    await git(root, "tag", "-d", "v2026.9.3");
    await git(source, "tag", "v2099.1.1", `${nextSha}^{tree}`);
    await expectNoTarget();
    await git(source, "tag", "-d", "v2099.1.1");
    await fs.writeFile(path.join(root, "dirty"), "uncommitted");
    await expectNoTarget();
    await fs.rm(path.join(root, "dirty"));
    for (const config of [
      {},
      { update: { channel: "dev" } },
      { update: { channel: "extended-stable" } },
      { update: { channel: "stable" }, $include: "missing.json" },
    ]) {
      const status = await read(config);
      expect(status).not.toHaveProperty("update.git.preferredTarget");
      if (config.update?.channel === "dev") {
        expect(status).toMatchObject({
          update: { git: { upstream: "upstream/main", upstreamSha: nextSha } },
        });
        if (kind === "linked")
          expect(await git(root, "show-ref")).not.toContain("refs/remotes/alternate/main");
      }
    }
    await git(root, "remote", "set-url", "upstream", path.join(base, "missing-remote"));
    await expectNoTarget();
    const failedDev = await read({ update: { channel: "dev" } });
    expect(failedDev).toMatchObject({
      update: { git: { root, sha, fetchOk: false }, error: { status: "failed" } },
      availability: { available: false },
    });
    await git(root, "remote", "remove", "upstream");
    if (kind === "linked") {
      await git(root, "remote", "remove", "alternate");
    }
    await expectNoTarget();
    const packageRoot = tempDirs.make("openclaw-status-package-");
    await fs.writeFile(path.join(packageRoot, "package.json"), '{"name":"openclaw"}');
    vi.mocked(shared.resolveUpdateRoot).mockResolvedValue(packageRoot);
    const packaged = await read({ update: { channel: "stable" } });
    expect(packaged).toMatchObject({ update: { installKind: "package", git: undefined } });
  },
);
