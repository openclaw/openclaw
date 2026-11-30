import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  resolveUpdateInstallationIdentity,
  updateInstallationMismatch,
} from "./installation-identity.js";

const exec = promisify(execFile);

let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-identity-"));
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec("git", ["-C", cwd, ...args], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Identity Fixture",
      GIT_AUTHOR_EMAIL: "identity@example.invalid",
      GIT_COMMITTER_NAME: "Identity Fixture",
      GIT_COMMITTER_EMAIL: "identity@example.invalid",
    },
  });
  return stdout.trim();
}

async function writeManifest(dir: string, name: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "package.json"), JSON.stringify({ name, version: "1.0.0" }));
}

/** A repository with one commit, so Git can answer path questions inside it. */
async function repository(dir: string, name: string, gitDir?: string): Promise<void> {
  await writeManifest(dir, name);
  await exec("git", [
    "-C",
    dir,
    ...(gitDir ? ["init", `--separate-git-dir=${gitDir}`, "-b", "main"] : ["init", "-b", "main"]),
  ]);
  await git(dir, "add", "package.json");
  await git(dir, "commit", "-m", "fixture");
}

/** An npm-global OpenClaw package directory: a package manifest and no Git metadata of its own. */
async function npmPackage(dir: string): Promise<void> {
  await writeManifest(dir, "openclaw");
  await fs.mkdir(path.join(dir, "dist"), { recursive: true });
  await fs.writeFile(path.join(dir, "openclaw.mjs"), "// entry\n");
}

describe("update installation identity", () => {
  it("reports the common directory for a checkout and for its linked worktree", async () => {
    const checkout = path.join(root, "checkout");
    await repository(checkout, "openclaw");
    const worktree = path.join(root, "worktree");
    await git(checkout, "worktree", "add", "--detach", worktree, "HEAD");

    const checkoutIdentity = await resolveUpdateInstallationIdentity(checkout);
    const worktreeIdentity = await resolveUpdateInstallationIdentity(worktree);

    expect(checkoutIdentity).toEqual({
      gitCommonDir: await fs.realpath(path.join(checkout, ".git")),
    });
    expect(worktreeIdentity).toEqual(checkoutIdentity);
  });

  it("keeps an npm package inside another repository on the package path", async () => {
    // Homebrew's prefix is itself a Git repository; a gist or project checkout is too.
    const repositories = [
      [path.join(root, "homebrew"), "homebrew-core"],
      [path.join(root, "project"), "some-project"],
    ] as const;
    for (const [repo, name] of repositories) {
      await repository(repo, name);
      const pkg = path.join(repo, "lib", "node_modules", "openclaw");
      await npmPackage(pkg);
      expect(await resolveUpdateInstallationIdentity(pkg), `${name} package`).toEqual({
        packageRoot: await fs.realpath(pkg),
      });
    }
    const standalone = path.join(root, "standalone");
    await npmPackage(standalone);
    expect(await resolveUpdateInstallationIdentity(standalone)).toEqual({
      packageRoot: await fs.realpath(standalone),
    });
  });

  it("keeps an npm package inside a repository with a separate Git directory on the package path", async () => {
    // `git init --separate-git-dir` makes the common directory something other than `<repo>/.git`;
    // the package still owns no checkout, so release selection and identity must agree on package.
    const repo = path.join(root, "separate");
    await repository(repo, "homebrew-core", path.join(root, "separate.git"));
    const pkg = path.join(repo, "node_modules", "openclaw");
    await npmPackage(pkg);

    expect(await resolveUpdateInstallationIdentity(pkg)).toEqual({
      packageRoot: await fs.realpath(pkg),
    });
  });

  it("keeps an npm package nested inside an OpenClaw checkout on the package path", async () => {
    const checkout = path.join(root, "checkout");
    await repository(checkout, "openclaw");
    const pkg = path.join(checkout, "vendor", "node_modules", "openclaw");
    await npmPackage(pkg);

    expect(await resolveUpdateInstallationIdentity(pkg)).toEqual({
      packageRoot: await fs.realpath(pkg),
    });
    // The checkout around it is still a Git installation.
    expect(await resolveUpdateInstallationIdentity(checkout)).toEqual({
      gitCommonDir: await fs.realpath(path.join(checkout, ".git")),
    });
  });

  it("matches a package identity against its own root, not the enclosing repository", async () => {
    const repo = path.join(root, "homebrew");
    await repository(repo, "homebrew-core");
    const pkg = path.join(repo, "lib", "node_modules", "openclaw");
    await npmPackage(pkg);
    const identity = await resolveUpdateInstallationIdentity(pkg);

    expect(await updateInstallationMismatch(identity, pkg)).toBeUndefined();
  });
});
