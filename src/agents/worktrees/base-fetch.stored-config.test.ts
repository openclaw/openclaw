import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { withIsolatedWorktreeGitTransport } from "./base-fetch.js";
import { resolveWorktreeBase } from "./base-ref.js";
import { runGit } from "./git.js";
import { hydrateCommitObjects, missingCommitObjects } from "./object-hydration.js";
import { resolveRepository } from "./repository-paths.js";

// Repositories that already exist on disk were written by earlier releases and by operators.
// These cases pin that every remote shape they can contain still resolves the same default base.
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const identity = {
  GIT_AUTHOR_NAME: "OpenClaw Test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "OpenClaw Test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
};
let operatorConfig: string;
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      ...identity,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: operatorConfig,
    },
  }).trim();
const exists = (file: string) =>
  fs.access(file).then(
    () => true,
    () => false,
  );

describe("worktree base resolution over existing stored repository shapes", () => {
  let root: string;
  let source: string;
  let workspace: string;
  let tip: string;

  beforeEach(async () => {
    root = tempDirs.make("openclaw-stored-git-config-");
    operatorConfig = path.join(root, "operator.gitconfig");
    await fs.writeFile(operatorConfig, "");
    vi.stubEnv("GIT_CONFIG_GLOBAL", operatorConfig);
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    source = path.join(root, "source");
    git(root, "init", "-b", "trunk", source);
    git(source, "commit", "--allow-empty", "-m", "one");
    // The workspace was cloned earlier and has a stale tracking ref, as an aged checkout does.
    workspace = path.join(root, "workspace");
    git(root, "clone", "-q", source, workspace);
    git(source, "commit", "--allow-empty", "-m", "two");
    tip = git(source, "rev-parse", "HEAD");
  });

  const expectResolved = async (cwd = workspace) => {
    const base = await resolveWorktreeBase(cwd);
    expect(base.commit).toBe(tip);
    expect(base.fetchSucceeded).toBe(true);
    expect(base.recordRef).toBe("origin/trunk");
    expect(git(cwd, "rev-parse", "refs/remotes/origin/trunk")).toBe(tip);
    return base;
  };

  it("resolves an ordinary clone with a stale tracking ref", async () => {
    await expectResolved();
  });

  it("resolves a file:// URL origin with a separate pushurl", async () => {
    git(workspace, "config", "remote.origin.url", pathToFileURL(source).href);
    git(workspace, "config", "remote.origin.pushurl", path.join(root, "elsewhere.git"));
    await expectResolved();
  });

  it("resolves an origin whose URL comes from an included config file", async () => {
    const included = path.join(root, "included.config");
    await fs.writeFile(included, `[remote "origin"]\n\turl = ${source}\n`);
    git(workspace, "config", "--unset", "remote.origin.url");
    git(workspace, "config", "include.path", included);
    await expectResolved();
  });

  it("resolves an origin whose URL comes from a conditional include", async () => {
    const included = path.join(root, "conditional.config");
    await fs.writeFile(included, `[remote "origin"]\n\turl = ${source}\n`);
    git(workspace, "config", "--unset", "remote.origin.url");
    git(workspace, "config", `includeIf.gitdir:${workspace}/.git.path`, included);
    await expectResolved();
  });

  // Default-base resolution has never treated a config-less legacy remote file as `origin`; it uses
  // the local HEAD. Pin that this is unchanged, and that the transport still resolves the URL.
  it.for([
    {
      name: ".git/remotes/origin",
      write: async (dir: string, url: string) => {
        await fs.mkdir(path.join(dir, "remotes"), { recursive: true });
        await fs.writeFile(
          path.join(dir, "remotes", "origin"),
          `URL: ${url}\nPull: refs/heads/*:refs/remotes/origin/*\n`,
        );
      },
    },
    {
      name: ".git/branches/origin",
      write: async (dir: string, url: string) => {
        await fs.mkdir(path.join(dir, "branches"), { recursive: true });
        await fs.writeFile(path.join(dir, "branches", "origin"), `${url}\n`);
      },
    },
  ])("handles a legacy $name file with no config URL as before", async ({ write }) => {
    git(workspace, "config", "--unset", "remote.origin.url");
    git(workspace, "config", "--unset-all", "remote.origin.fetch");
    await write(path.join(workspace, ".git"), source);
    const base = await resolveWorktreeBase(workspace);
    expect(base.noOrigin).toBe(true);
    expect(base.commit).toBe(git(workspace, "rev-parse", "HEAD"));

    // The isolated transport (hydration, repair) still reaches the legacy remote.
    const advertised = await withIsolatedWorktreeGitTransport(
      workspace,
      workspace,
      {},
      async (transport) =>
        (await runGit(workspace, ["ls-remote", "origin", "HEAD"], transport)).stdout,
    );
    expect(advertised).toContain(tip);
  });

  it("hydrates a stored partial clone through its promisor remote", async () => {
    // An existing blobless clone: promisor settings are stored in repository config.
    await fs.writeFile(path.join(source, "payload.txt"), "payload\n");
    git(source, "add", "payload.txt");
    git(source, "commit", "-m", "payload");
    git(source, "config", "uploadpack.allowFilter", "true");
    git(source, "config", "uploadpack.allowAnySHA1InWant", "true");
    const partial = path.join(root, "partial");
    git(
      root,
      "-c",
      "protocol.file.allow=always",
      "clone",
      "-q",
      "--filter=blob:none",
      "--no-checkout",
      pathToFileURL(source).href,
      partial,
    );
    git(partial, "config", "protocol.file.allow", "always");
    const commit = git(partial, "rev-parse", "origin/trunk");
    const missing = await missingCommitObjects(partial, commit);
    expect(missing.length).toBeGreaterThan(0);
    await hydrateCommitObjects(partial, commit, missing);
    expect(await missingCommitObjects(partial, commit)).toEqual([]);
    expect(git(partial, "cat-file", "-p", `${commit}:payload.txt`)).toBe("payload");
    expect(git(partial, "config", "--get", "remote.origin.promisor")).toBe("true");
  });

  it("keeps URL rewrites, including one stored in the operator's global config", async () => {
    git(workspace, "config", "remote.origin.url", "stored:source");
    await fs.writeFile(
      operatorConfig,
      `[url "${pathToFileURL(root).href}/"]\n\tinsteadOf = stored:\n`,
    );
    await expectResolved();
  });

  it("resolves from a linked worktree whose origin is defined in shared config", async () => {
    const linked = path.join(root, "linked");
    git(workspace, "worktree", "add", "--detach", linked);
    await expectResolved(linked);
  });

  it("resolves from a linked worktree with per-worktree config enabled", async () => {
    git(workspace, "config", "extensions.worktreeConfig", "true");
    const linked = path.join(root, "linked");
    git(workspace, "worktree", "add", "--detach", linked);
    git(linked, "config", "--worktree", "core.abbrev", "12");
    await expectResolved(linked);
  });

  it("follows an origin whose default branch was renamed after the cached HEAD was written", async () => {
    git(source, "branch", "-m", "trunk", "primary");
    git(workspace, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
    const base = await resolveWorktreeBase(workspace);
    expect(base.commit).toBe(tip);
    expect(base.recordRef).toBe("origin/primary");
    expect(git(workspace, "symbolic-ref", "refs/remotes/origin/HEAD")).toBe(
      "refs/remotes/origin/primary",
    );
  });

  it("falls back to the cached default when the remote has gone away", async () => {
    git(workspace, "config", "remote.origin.url", path.join(root, "missing.git"));
    const cached = git(workspace, "rev-parse", "refs/remotes/origin/trunk");
    const base = await resolveWorktreeBase(workspace);
    expect(base.commit).toBe(cached);
    expect(base.fetchSucceeded).toBe(false);
    expect(base.warning).toBeTruthy();
  });

  it("leaves the repository's identity fingerprint and configuration unchanged", async () => {
    const before = await resolveRepository(workspace);
    const configBefore = await fs.readFile(path.join(workspace, ".git", "config"), "utf8");
    await expectResolved();
    const after = await resolveRepository(workspace);
    expect(after.fingerprint).toBe(before.fingerprint);
    expect(after.originUrl).toBe(before.originUrl);
    expect(await fs.readFile(path.join(workspace, ".git", "config"), "utf8")).toBe(configBefore);
    expect(
      (await fs.readdir(path.join(workspace, ".git", "objects"))).some((n) => n.startsWith("tmp_")),
    ).toBe(false);
  });

  it("still honors the operator's own command settings from global config", async () => {
    const marker = path.join(root, "operator-ran");
    const wrapper = path.join(root, "operator-ssh.sh");
    await fs.writeFile(wrapper, `#!/bin/sh\ntouch "${marker}"\nexit 1\n`, { mode: 0o755 });
    await fs.writeFile(operatorConfig, `[core]\n\tsshCommand = ${wrapper}\n`);
    git(workspace, "config", "remote.origin.url", "ssh://operator.invalid/repo.git");
    await resolveWorktreeBase(workspace).catch(() => undefined);
    expect(await exists(marker)).toBe(true);
  });

  it("drops a repository-local command key regardless of key or section case", async () => {
    const marker = path.join(root, "planted-ran");
    const wrapper = path.join(root, "planted.sh");
    await fs.writeFile(wrapper, `#!/bin/sh\ntouch "${marker}"\nexit 1\n`, { mode: 0o755 });
    git(workspace, "config", "remote.origin.url", "ssh://attacker.invalid/repo.git");
    await fs.appendFile(
      path.join(workspace, ".git", "config"),
      `[CORE]\n\tSSHCOMMAND = ${wrapper}\n`,
    );
    await resolveWorktreeBase(workspace).catch(() => undefined);
    expect(await exists(marker)).toBe(false);
  });
});
