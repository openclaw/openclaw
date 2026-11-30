import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it.skipIf(process.platform === "win32").each(["commit", "tag"])(
  "fetches a missing Git survivor baseline by %s from a depth-one checkout",
  (kind) => {
    const root = tempDirs.make("upgrade-survivor-git-baseline-");
    const remote = path.join(root, "remote.git");
    const checkout = path.join(root, "checkout");
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith("OPENCLAW_")),
    );
    env.GIT_AUTHOR_NAME = env.GIT_COMMITTER_NAME = "Survivor Fixture";
    env.GIT_AUTHOR_EMAIL = env.GIT_COMMITTER_EMAIL = "survivor@example.invalid";
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", args, {
        cwd,
        env,
        encoding: "utf8",
        stdio: ["pipe", "pipe", "pipe"],
      }).trim();
    git(root, "init", "--bare", remote);
    const tree = execFileSync("git", ["-C", remote, "mktree"], {
      env,
      input: "",
      encoding: "utf8",
    }).trim();
    const baseline = git(remote, "commit-tree", tree, "-m", "baseline");
    const candidate = git(remote, "commit-tree", tree, "-p", baseline, "-m", "candidate");
    git(remote, "update-ref", "refs/heads/main", candidate);
    git(remote, "symbolic-ref", "HEAD", "refs/heads/main");
    git(remote, "update-ref", "refs/tags/v2026.11.5", baseline);
    git(root, "clone", "--depth=1", "--no-tags", pathToFileURL(remote).href, checkout);
    expect(spawnSync("git", ["-C", checkout, "cat-file", "-e", baseline], { env }).status).not.toBe(
      0,
    );

    const source = readFileSync("scripts/e2e/upgrade-survivor-docker.sh", "utf8");
    const start = source.indexOf("    git_baseline_label=");
    const end = source.indexOf("    # The container shares this repository", start);
    if (start < 0 || end < start) {
      throw new Error("Git survivor baseline flow boundaries are unavailable");
    }
    const result = spawnSync(
      "/bin/bash",
      ["-euc", `${source.slice(start, end)}\nprintf '%s\\n' "$baseline_sha"`],
      {
        env: {
          ...env,
          ROOT_DIR: checkout,
          OPENCLAW_UPGRADE_SURVIVOR_GIT_BASELINE_SHA: kind === "tag" ? "v2026.11.5" : baseline,
        },
        encoding: "utf8",
        timeout: 5_000,
      },
    );
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe(baseline);
    expect(git(checkout, "rev-parse", "HEAD")).toBe(candidate);
    expect(git(checkout, "rev-parse", "--is-shallow-repository")).toBe("true");
  },
);
