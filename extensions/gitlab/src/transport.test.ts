import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { RepositorySourceGitRunner } from "openclaw/plugin-sdk/repository-sources";
import { afterAll, expect, it, vi } from "vitest";
import { cloneGitLabProject, resolveGitLabBase } from "./transport.js";

const URL = "https://gitlab.example.test/group/project.git";
const root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-gitlab-transport-"));
const remote = path.join(root, "remote.git");

const name = "Fixture";
const email = "fixture@example.invalid";
const env = {
  ...process.env,
  GIT_AUTHOR_NAME: name,
  GIT_AUTHOR_EMAIL: email,
  GIT_COMMITTER_NAME: name,
  GIT_COMMITTER_EMAIL: email,
};
const git = async (cwd: string, ...args: string[]) =>
  (await promisify(execFile)("git", ["-C", cwd, ...args], { env })).stdout.trim();

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

it("resolves explicit branches, tags, and commits in a fresh clone", async () => {
  const work = path.join(root, "work");
  await promisify(execFile)("git", ["init", "-q", "-b", "main", work]);
  const commit = async (message: string) => {
    await git(work, "commit", "-q", "--allow-empty", "-m", message);
    return await git(work, "rev-parse", "HEAD");
  };
  const tagged = await commit("release");
  await git(work, "tag", "-a", "v1.0.0", "-m", "v1");
  await git(work, "tag", "topic", tagged);
  const head = await commit("main");
  await git(work, "branch", "topic", head);
  // A commit reachable only from a branch that is deleted before cloning.
  await git(work, "checkout", "-q", "-b", "side", tagged);
  const detached = await commit("side");
  await git(work, "checkout", "-q", "main");
  await promisify(execFile)("git", ["clone", "-q", "--bare", work, remote]);
  await git(remote, "config", "uploadpack.allowAnySHA1InWant", "true");
  await git(remote, "branch", "-D", "side");

  const target = path.join(root, "clone");
  const cleanupError = new Error("Host could not confirm Git cleanup");
  let uncertain = false;
  // Serve the public HTTPS fixture from a local bare repository instead of the network.
  const runner =
    (cwd: string): RepositorySourceGitRunner =>
    (args, { input }) => {
      if (uncertain && args.includes("cat-file")) {
        return Promise.reject(cleanupError);
      }
      const localArgs = args.map((arg) =>
        arg === "protocol.allow=never" ? "protocol.allow=always" : arg === URL ? remote : arg,
      );
      return new Promise((resolve, reject) => {
        const child = execFile("git", localArgs, { cwd, env }, (err, stdout) =>
          err ? reject(new Error("Fixture Git failed", { cause: err })) : resolve(stdout),
        );
        child.stdin?.end(input);
      });
    };
  const cloneGit = vi.fn(runner(root));
  await cloneGitLabProject({ url: URL, target }, cloneGit);
  expect(cloneGit).toHaveBeenCalledWith(
    expect.arrayContaining(["clone", "--progress"]),
    expect.anything(),
  );

  for (const [ref, expected] of [
    ["refs/tags/v1.0.0", { commit: tagged, ref: "refs/tags/v1.0.0" }],
    ["refs/tags/topic", { commit: tagged, ref: "refs/tags/topic" }],
    ["refs/heads/topic", { commit: head, ref: "origin/topic" }],
    ["origin/topic", { commit: head, ref: "origin/topic" }],
    ["topic", { commit: head, ref: "origin/topic" }],
    ["v1.0.0", { commit: tagged, ref: "refs/tags/v1.0.0" }],
    [detached, { commit: detached, ref: detached }],
    [undefined, { commit: head, ref: "origin/main" }],
  ] as const) {
    expect(await resolveGitLabBase({ url: URL, ref }, runner(target))).toEqual(expected);
  }
  for (const ref of ["missing", "refs/heads/v1.0.0", "origin/v1.0.0"]) {
    await expect(resolveGitLabBase({ url: URL, ref }, runner(target))).rejects.toThrow(
      "no branch or tag with that name",
    );
  }

  for (const branch of ["release+next", "développement", "feature/nested"]) {
    await git(remote, "branch", branch, head);
    await git(remote, "symbolic-ref", "HEAD", "refs/heads/" + branch);
    for (const ref of [undefined, branch, "refs/heads/" + branch]) {
      expect(await resolveGitLabBase({ url: URL, ref }, runner(target))).toEqual({
        commit: head,
        ref: "origin/" + branch,
      });
    }
  }

  uncertain = true;
  await expect(resolveGitLabBase({ url: URL, ref: head }, runner(target))).rejects.toBe(
    cleanupError,
  );
});
