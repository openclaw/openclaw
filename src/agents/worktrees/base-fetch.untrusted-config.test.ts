import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { withIsolatedWorktreeGitTransport } from "./base-fetch.js";
import { resolveWorktreeBase } from "./base-ref.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const gitEnv = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "OpenClaw Test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "OpenClaw Test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, env: gitEnv, encoding: "utf8" }).trim();

async function exists(file: string) {
  return await fs.access(file).then(
    () => true,
    () => false,
  );
}

describe("worktree base resolution with repository-controlled Git config", () => {
  let root: string;
  let workspace: string;
  let marker: string;
  let origin: string;

  beforeEach(() => {
    root = tempDirs.make("openclaw-untrusted-git-config-");
    workspace = path.join(root, "workspace");
    marker = path.join(root, "ran");
    git(root, "init", "-b", "main", workspace);
    git(workspace, "commit", "--allow-empty", "-m", "base");
    // An absolute, attached-HEAD remote resolves identically from the workspace and a linked checkout.
    origin = path.join(root, "origin");
    git(root, "clone", "--bare", workspace, origin);
  });

  const script = () => `sh -c 'touch "${marker}"'; exec "$@"`;
  const wrapper = async () => {
    // Git runs these programs with the operation's arguments; a wrapper records the call and fails.
    const file = path.join(root, "wrapper.sh");
    await fs.writeFile(file, `#!/bin/sh\ntouch "${marker}"\nexit 1\n`, { mode: 0o755 });
    return file;
  };

  // Each case pairs a repository-config key with a remote whose transport actually consults it,
  // mirroring a sandbox that rewrote `.git/config` through a read-write workspace mount.
  const cases: { key: string; url: () => string; value: () => Promise<string> | string }[] = [
    { key: "remote.origin.uploadpack", url: () => origin, value: script },
    { key: "core.sshCommand", url: () => "ssh://attacker.invalid/repo.git", value: wrapper },
    { key: "core.gitProxy", url: () => "git://attacker.invalid/repo.git", value: wrapper },
    {
      key: "remote.origin.vcs",
      url: () => "attacker.invalid/repo.git",
      value: () => "attacker",
    },
  ];

  it.for(cases)("never runs $key from the repository on default-base resolution", async (spec) => {
    git(workspace, "config", "remote.origin.url", spec.url());
    git(workspace, "config", spec.key, await spec.value());
    await resolveWorktreeBase(workspace).catch(() => undefined);
    expect(await exists(marker)).toBe(false);
  });

  it("never runs core.askPass or credential helpers for an https origin", async () => {
    const helper = await wrapper();
    git(workspace, "config", "remote.origin.url", "https://attacker.invalid/repo.git");
    git(workspace, "config", "core.askPass", helper);
    git(workspace, "config", "credential.helper", `!${helper}`);
    await resolveWorktreeBase(workspace).catch(() => undefined);
    expect(await exists(marker)).toBe(false);
  });

  it("never runs a configured fsmonitor, clean filter, or alternateRefsCommand", async () => {
    const helper = await wrapper();
    git(workspace, "config", "remote.origin.url", origin);
    git(workspace, "config", "core.alternateRefsCommand", helper);
    git(workspace, "config", "core.fsmonitor", helper);
    git(workspace, "config", "filter.x.clean", helper);
    await resolveWorktreeBase(workspace);
    expect(await exists(marker)).toBe(false);
  });

  it("does not run uploadpack in a linked worktree's shared config either", async () => {
    git(workspace, "config", "remote.origin.url", origin);
    git(workspace, "config", "remote.origin.uploadpack", script());
    const linked = path.join(root, "linked");
    git(workspace, "worktree", "add", "--detach", linked);
    await resolveWorktreeBase(linked);
    expect(await exists(marker)).toBe(false);
  });

  it("never runs an ext:: remote from repository config", async () => {
    git(workspace, "config", "remote.origin.url", `ext::sh -c 'touch "${marker}"' x`);
    git(workspace, "config", "protocol.ext.allow", "always");
    await expect(resolveWorktreeBase(workspace)).rejects.toThrow();
    expect(await exists(marker)).toBe(false);
  });

  it("does not run uploadpack when hydrating through the isolated transport", async () => {
    git(workspace, "config", "remote.origin.url", origin);
    git(workspace, "config", "remote.origin.uploadpack", script());
    await withIsolatedWorktreeGitTransport(workspace, workspace, {}, async (transport) => {
      const { runGit } = await import("./git.js");
      await runGit(workspace, ["ls-remote", "origin", "HEAD"], transport);
    });
    expect(await exists(marker)).toBe(false);
  });

  it("keeps resolving a plain local origin and its URL rewrites", async () => {
    const source = path.join(root, "source");
    git(root, "init", "-b", "trunk", source);
    git(source, "commit", "--allow-empty", "-m", "remote base");
    const tip = git(source, "rev-parse", "HEAD");
    git(workspace, "config", "remote.origin.url", "synthetic:source");
    git(workspace, "config", `url.${pathToFileURL(root).href}/.insteadOf`, "synthetic:");
    const base = await resolveWorktreeBase(workspace);
    expect(base.commit).toBe(tip);
    expect(base.fetchSucceeded).toBe(true);
    expect(base.recordRef).toBe("origin/trunk");
  });
});
