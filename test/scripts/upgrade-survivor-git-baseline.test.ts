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
    git(remote, "config", "uploadpack.allowFilter", "true");
    git(remote, "config", "uploadpack.allowAnySHA1InWant", "true");
    const commits: string[] = [];
    for (const version of ["2026.11.1", "2026.11.5", "2026.11.12"]) {
      const blob = execFileSync("git", ["-C", remote, "hash-object", "-w", "--stdin"], {
        env,
        input: JSON.stringify({ name: "openclaw", version }),
        encoding: "utf8",
      }).trim();
      const tree = execFileSync("git", ["-C", remote, "mktree"], {
        env,
        input: `100644 blob ${blob}\tpackage.json\n`,
        encoding: "utf8",
      }).trim();
      const parent = commits.at(-1);
      commits.push(
        git(remote, "commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", version),
      );
    }
    const [ancestor, baseline, remoteCandidate] = commits;
    if (!ancestor || !baseline || !remoteCandidate) {
      throw new Error("Git survivor fixture did not produce baseline and candidate commits");
    }
    git(remote, "update-ref", "refs/heads/main", remoteCandidate);
    git(remote, "symbolic-ref", "HEAD", "refs/heads/main");
    git(remote, "update-ref", "refs/tags/v2026.11.5", baseline);
    git(
      root,
      "clone",
      "--depth=1",
      "--filter=blob:none",
      "--no-tags",
      pathToFileURL(remote).href,
      checkout,
    );
    expect(
      spawnSync("git", ["-C", checkout, "cat-file", "-e", baseline], {
        env: { ...env, GIT_NO_LAZY_FETCH: "1" },
      }).status,
    ).not.toBe(0);
    const candidate = git(
      checkout,
      "commit-tree",
      git(checkout, "rev-parse", "HEAD^{tree}"),
      "-p",
      remoteCandidate,
      "-m",
      "unpublished candidate",
    );
    git(checkout, "update-ref", "HEAD", candidate);
    expect(spawnSync("git", ["-C", remote, "cat-file", "-e", candidate], { env }).status).not.toBe(
      0,
    );

    const source = readFileSync("scripts/e2e/upgrade-survivor-docker.sh", "utf8");
    const start = source.indexOf("    git_baseline_label=");
    const end = source.indexOf("    git_package_spec=", start);
    if (start < 0 || end < start) {
      throw new Error("Git survivor baseline flow boundaries are unavailable");
    }
    const containerSource = readFileSync("scripts/e2e/lib/upgrade-survivor/git-release.sh", "utf8");
    const containerStart = containerSource.indexOf("git_release_checkout() {");
    const containerEnd = containerSource.indexOf("\ngit_release_build_checkout()", containerStart);
    if (containerStart < 0 || containerEnd < containerStart) {
      throw new Error("Git survivor container checkout boundaries are unavailable");
    }
    const containerCheckout = containerSource
      .slice(containerStart, containerEnd)
      .replaceAll("/tmp/openclaw-source.git", path.join(checkout, ".git"));
    const result = spawnSync(
      "/bin/bash",
      [
        "-euc",
        `${source.slice(start, end)}
${containerCheckout}
OPENCLAW_UPGRADE_SURVIVOR_GIT_BASELINE_SHA="$baseline_sha"
git_release_checkout "$baseline_sha"
git -C "$git_upstream" update-ref refs/heads/main "$CANDIDATE_SPEC"`,
      ],
      {
        env: {
          ...env,
          ROOT_DIR: checkout,
          source_git: path.join(checkout, ".git"),
          CANDIDATE_SPEC: candidate,
          baseline_version: "2026.11.5",
          git_upstream: path.join(root, "upstream.git"),
          git_checkout: path.join(root, "consumer"),
          ARTIFACT_ROOT: root,
          OPENCLAW_UPGRADE_SURVIVOR_GIT_BASELINE_SHA: kind === "tag" ? "v2026.11.5" : baseline,
        },
        encoding: "utf8",
        timeout: 5_000,
      },
    );
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(`start ${baseline}`);
    expect(git(checkout, "rev-parse", "HEAD")).toBe(candidate);
    expect(git(checkout, "merge-base", baseline, candidate)).toBe(baseline);
    expect(git(path.join(root, "consumer"), "rev-parse", "HEAD")).toBe(baseline);
    expect(
      git(checkout, "ls-remote", path.join(root, "upstream.git"), "refs/tags/v2026.11.5"),
    ).toBe(`${baseline}\trefs/tags/v2026.11.5`);
    const ancestorBlob = git(remote, "rev-parse", `${ancestor}:package.json`);
    expect(
      spawnSync("git", ["-C", checkout, "cat-file", "-e", ancestorBlob], {
        env: { ...env, GIT_NO_LAZY_FETCH: "1" },
      }).status,
    ).toBe(0);
  },
);

it.skipIf(process.platform === "win32").each([
  { scenario: "git-release", memory: "12g" },
  { scenario: "base", memory: "8g" },
])("allocates the $scenario container memory budget", ({ scenario, memory }) => {
  const source = readFileSync("scripts/e2e/upgrade-survivor-docker.sh", "utf8");
  const start = source.indexOf('if [ "$SCENARIO" = "git-release" ]; then');
  const end = source.indexOf('if [ "$SCENARIO" = "abandoned-update" ]', start);
  if (start < 0 || end < start) {
    throw new Error("Git survivor scenario budget boundaries are unavailable");
  }
  const result = spawnSync(
    "/bin/bash",
    [
      "-euc",
      `${source.slice(start, end)}
source scripts/lib/docker-e2e-container.sh
docker_e2e_docker_run_resource_args --init
printf '%s\\n' "\${DOCKER_E2E_RUN_RESOURCE_ARGS[@]}"`,
    ],
    {
      env: {
        PATH: process.env.PATH,
        SCENARIO: scenario,
        BASELINE_SPEC: "",
        OPENCLAW_DOCKER_E2E_AVAILABLE_CPUS: "4",
      },
      encoding: "utf8",
      timeout: 5_000,
    },
  );
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  const args = result.stdout.trim().split("\n");
  expect(args[args.indexOf("--memory") + 1]).toBe(memory);
});
