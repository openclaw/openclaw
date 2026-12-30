import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { git as repoGit, initGit } from "./mobile-release-git.test-support.js";

const SCRIPT_PATH = "scripts/github/resolve-openclaw-ref.sh";
const tempDirs = useAutoCleanupTempDirTracker(afterAll);
let remoteRepo: string;
let remoteSha: string;
let ancestorSha: string;

beforeAll(() => {
  const repo = tempDirs.make("openclaw-ref-remote-");
  const git = (...args: string[]) => repoGit(repo, ...args);
  initGit(repo, { name: "Test User", email: "test-user" });
  git("commit", "--allow-empty", "-qm", "seed");
  ancestorSha = git("rev-parse", "HEAD");
  git("-c", "tag.gpgSign=false", "tag", "v2026.6.20");
  git("commit", "--allow-empty", "-qm", "tip");
  for (const ref of ["release/test", "ambiguous"]) {
    git("branch", ref);
  }
  for (const ref of ["v2026.6.21", "ambiguous"]) {
    git("-c", "tag.gpgSign=false", "tag", ref);
  }
  remoteRepo = repo;
  remoteSha = git("rev-parse", "HEAD");
});

function runResolver(remote: string, args: string[], path = process.env.PATH) {
  return spawnSync("bash", [SCRIPT_PATH, ...args], {
    cwd: process.cwd(),
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: path,
      GITHUB_OUTPUT: "",
      OPENCLAW_REF_REMOTE: remote,
    },
  });
}

function expectOutput(output: string, kind: string, fallback = false) {
  expect(output.trim().split("\n").filter(Boolean).toSorted()).toEqual([
    `fallback=${fallback}`,
    `fast=${!fallback}`,
    `ref_kind=${kind}`,
    `sha=${remoteSha}`,
  ]);
}
function expectFailure(result: ReturnType<typeof runResolver>, stderr: string | RegExp) {
  expect(result).toMatchObject({
    status: 1,
    stdout: "",
    stderr: typeof stderr === "string" ? stderr : expect.stringMatching(stderr),
  });
}

it.each([
  ["branch", "release/test"],
  ["tag", "v2026.6.21"],
  ["sha", null],
] as const)("resolves %s refs", (kind, ref) => {
  const result = runResolver(remoteRepo, ["--ref", ref ?? remoteSha.toUpperCase()]);
  expect(result).toMatchObject({ status: 0, stderr: "" });
  expectOutput(result.stdout, kind, ref === null);
});

it("only fast-resolves an exact advertised branch tip when requested", () => {
  const bin = tempDirs.make("openclaw-ref-probe-");
  writeFileSync(
    join(bin, "timeout"),
    `#!/bin/sh
[ "$1" = --signal=KILL ] && [ "$2" = 7s ] || exit 2
shift 2
exec "$@"
`,
    { mode: 0o755 },
  );
  const resolve = (remote: string, sha: string) =>
    runResolver(
      remote,
      ["--ref", sha, "--expected-sha", sha, "--branch-tip-timeout-seconds", "7"],
      `${bin}:${process.env.PATH}`,
    );
  const tip = resolve(remoteRepo, remoteSha.toUpperCase());
  expect(tip.status).toBe(0);
  expectOutput(tip.stdout, "sha");
  const ancestor = resolve(remoteRepo, ancestorSha);
  expect(ancestor.status).toBe(0);
  expect(ancestor.stdout).toContain("fallback=true");
  const unavailable = resolve(join(remoteRepo, "missing.git"), remoteSha);
  expect(unavailable.status).toBe(0);
  expectOutput(unavailable.stdout, "sha", true);
});

it("compares numeric branch tips as literal object IDs", () => {
  const bin = tempDirs.make("openclaw-ref-numeric-");
  const tip = "1".repeat(40);
  writeFileSync(join(bin, "timeout"), `#!/bin/sh\necho "${tip} refs/heads/main"\n`, {
    mode: 0o755,
  });
  for (const sha of [tip, `${tip.slice(0, -1)}2`]) {
    const result = runResolver(
      remoteRepo,
      ["--ref", sha, "--branch-tip-timeout-seconds", "7"],
      `${bin}:${process.env.PATH}`,
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`fallback=${sha !== tip}`);
  }
});

it.each(["0", "-1", "1s", "1000"])("rejects an invalid branch-tip budget %s", (budget) => {
  const result = runResolver(remoteRepo, [
    "--ref",
    remoteSha,
    "--branch-tip-timeout-seconds",
    budget,
  ]);
  expect(result.status).toBe(2);
  expect(result.stderr).toContain("1 to 999");
});

it("falls back when the lookup times out after advertising a matching tip", () => {
  const bin = tempDirs.make("openclaw-ref-timeout-");
  writeFileSync(
    join(bin, "timeout"),
    `#!/bin/sh
echo "${remoteSha} refs/heads/main"
exit 124
`,
    {
      mode: 0o755,
    },
  );
  const result = runResolver(
    remoteRepo,
    ["--ref", remoteSha, "--branch-tip-timeout-seconds", "10"],
    `${bin}:${process.env.PATH}`,
  );
  expect(result.status).toBe(0);
  expectOutput(result.stdout, "sha", true);
});

it("writes fallback outputs for unresolved refs when a caller supplies an expected SHA", () => {
  const outputPath = join(tempDirs.make("openclaw-ref-output-"), "github-output.txt");
  const result = runResolver(remoteRepo, [
    "--ref",
    "missing-ref",
    "--expected-sha",
    remoteSha,
    "--fallback-ok",
    "--github-output",
    outputPath,
  ]);

  expect(result).toMatchObject({ status: 0, stdout: "" });
  expectOutput(readFileSync(outputPath, "utf8"), "unknown", true);
});

it("does not let fallback mode hide remote lookup failures", () => {
  const missingRemote = join(tempDirs.make("openclaw-ref-missing-"), "missing.git");
  const result = runResolver(missingRemote, [
    "--ref",
    "missing-ref",
    "--expected-sha",
    "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "--fallback-ok",
  ]);

  expectFailure(result, /does not appear to be a git repository/);
});

it("rejects ambiguous branch and tag names before emitting outputs", () => {
  const result = runResolver(remoteRepo, ["--ref", "ambiguous"]);

  expectFailure(result, /Ref resolved ambiguously as both branch and tag: ambiguous/);
});

it("rejects a branch whose resolved SHA differs from expected_sha before emitting outputs", () => {
  const expectedSha = "b".repeat(40);
  const result = runResolver(remoteRepo, ["--ref", "release/test", "--expected-sha", expectedSha]);
  expectFailure(result, `Ref release/test resolved to ${remoteSha}, expected ${expectedSha}.\n`);
});
