import { execFileSync, execSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { withDistArtifactOwnership } from "../../scripts/lib/dist-artifact-ownership.mts";
import { writePackageDistInventoryForPublish } from "../../scripts/lib/package-dist-inventory.ts";
import { PACKAGE_LIFECYCLE_PENDING_RELATIVE_PATH } from "../../scripts/lib/package-lifecycle-marker.mjs";
import { completePendingPackageLifecycle } from "../../src/infra/package-lifecycle.js";
import { collectGitRuntimeErrors } from "../../src/infra/update-git-runtime.js";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { fixtureFiles } from "./script-fixture-files.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const testNodeExecPath = resolveTestNodeExecPath();
const assertionScript = "scripts/e2e/lib/update-channel-switch/assertions.mjs";

it.each([
  { name: "already-current", version: "2026.11.15-beta.1", status: "skipped", exit: 0 },
  { name: "different version", version: "2026.11.10-beta.3", status: "skipped", exit: 1 },
  { name: "failed", version: "2026.11.15-beta.1", status: "failed", exit: 1 },
])("checks the beta channel switch receipt: $name", ({ version, status, exit }) => {
  const receipt = {
    runId: "beta-switch",
    phase: "finished",
    status,
    reason: "already-current",
    target: { kind: "package", version },
    steps: [{ step: "requested", status: "completed" }],
  };
  const result = spawnSync(
    testNodeExecPath,
    [assertionScript, "assert-update", "beta", "2026.11.15-beta.1"],
    { encoding: "utf8", env: { ...process.env, UPDATE_JSON: JSON.stringify(receipt) } },
  );
  expect(result.status, result.stderr).toBe(exit);
});

it.each([
  {
    name: "owner refusal",
    status: "1",
    message:
      "The resident launcher owns this installation. --channel stable requires the in-place installer, which cannot replace it.",
    exit: 0,
  },
  { name: "successful switch", status: "0", message: "", exit: 1 },
  { name: "unrelated failure", status: "1", message: "npm install failed", exit: 1 },
])("checks the resident-owned Git-to-package refusal: $name", ({ status, message, exit }) => {
  const result = spawnSync(
    testNodeExecPath,
    [assertionScript, "assert-owner-refusal", status, "--channel stable"],
    {
      encoding: "utf8",
      env: { ...process.env, UPDATE_JSON: JSON.stringify({ ok: false, error: { message } }) },
    },
  );
  expect(result.status, result.stderr).toBe(exit);
});

it("preserves the package-derived Git fixture identity through build and lifecycle completion", async () => {
  const root = tempDirs.make("update-channel-git-fixture-");
  const { file, write, json } = fixtureFiles(root);
  const packageCommit = "a".repeat(40);
  const runtimeEntry = "export {};\n";
  json("package.json", { name: "openclaw", version: "2026.8.1", engines: { node: ">=22.22.3" } });
  write("dist/entry.js", runtimeEntry);
  write("dist/check-release.js", runtimeEntry);
  write("dist/gateway-trial.js", runtimeEntry);
  json("dist/build-info.json", { commit: packageCommit, version: "2026.8.1" });
  execFileSync(testNodeExecPath, ["scripts/e2e/lib/package-git-fixture.mjs", "prepare", root]);
  const pnpmPin = "pnpm@12.15.0+sha512.fixture";
  execFileSync(testNodeExecPath, [assertionScript, "prepare-git-fixture", root, pnpmPin]);
  expect(existsSync(file("src/update/check-release.ts"))).toBe(true);
  expect(JSON.parse(readFileSync(file("package.json"), "utf8")).packageManager).toBe(pnpmPin);
  mkdirSync(file("scripts/lib"), { recursive: true });
  for (const name of [
    "node-version.mjs",
    "cli-root-options.mjs",
    "scripts/preinstall-package-manager-warning.mjs",
    "scripts/postinstall-bundled-plugins.mjs",
    "scripts/lib/fs-safe-prebuild.mjs",
    "scripts/lib/fs-safe-npm-cli-preload.generated.mjs",
    "scripts/lib/fs-safe-npm-cli-protocol.mjs",
    "runtime-process-bootstrap.generated.mjs",
    "runtime-process-scripts.generated.mjs",
    "scripts/windows-cmd-helpers.mjs",
    "scripts/lib/package-lifecycle-marker.mjs",
  ]) {
    copyFileSync(name, file(name));
  }
  await writePackageDistInventoryForPublish(root);
  const git = (args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  git(["init", "-q"]);
  git(["add", "."]);
  git([
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "fixture",
  ]);
  const sha = git(["rev-parse", "HEAD"]);
  const manifest = JSON.parse(readFileSync(file("package.json"), "utf8")) as {
    scripts: { build: string };
  };
  const preflight = tempDirs.make("update-channel-preflight-");
  const home = tempDirs.make("update-channel-lifecycle-home-");
  execFileSync("git", ["clone", "--quiet", root, preflight]);
  for (const checkout of [preflight, root]) {
    const checked = fixtureFiles(checkout);
    const gitStatus = () =>
      execFileSync("git", ["status", "--porcelain"], { cwd: checkout, encoding: "utf8" });
    await withDistArtifactOwnership(checkout, async () => {
      expect(gitStatus()).toBe("");
    });
    expect(await collectGitRuntimeErrors({ root: checkout, sha })).not.toEqual([]);
    execSync(manifest.scripts.build, { cwd: checkout });
    expect(await collectGitRuntimeErrors({ root: checkout, sha })).toEqual([]);
    checked.write(PACKAGE_LIFECYCLE_PENDING_RELATIVE_PATH, "pending\n");
    await completePendingPackageLifecycle({
      packageRoot: checkout,
      runScript: ({ relativePath }) => {
        execFileSync(testNodeExecPath, [join(checkout, relativePath)], {
          cwd: checkout,
          env: {
            ...process.env,
            HOME: home,
            OPENCLAW_HOME: home,
            OPENCLAW_STATE_DIR: join(home, "state"),
            OPENCLAW_CONFIG_PATH: join(home, "config.json"),
            STATE_DIRECTORY: undefined,
            OPENCLAW_DISABLE_BUNDLED_PLUGIN_POSTINSTALL: undefined,
          },
        });
      },
    });
    expect({
      errors: await collectGitRuntimeErrors({ root: checkout, sha }),
      pending: existsSync(checked.file(PACKAGE_LIFECYCLE_PENDING_RELATIVE_PATH)),
      build: JSON.parse(checked.read("dist/build-info.json")),
      entry: checked.read("dist/entry.js"),
      status: gitStatus(),
    }).toEqual({
      errors: [],
      pending: false,
      build: { commit: sha, version: "2026.8.1" },
      entry: runtimeEntry,
      status: "",
    });
  }
});

it("rejects retained runtime staging at the channel update success boundary", () => {
  const root = tempDirs.make("update-channel-staging-cleanup-");
  const assertCleanup = () =>
    spawnSync(testNodeExecPath, [assertionScript, "assert-runtime-staging-clean", root], {
      encoding: "utf8",
    });
  writeFileSync(join(root, "operator-update-notes.tmp"), "unrelated input");
  expect(assertCleanup().status).toBe(0);
  const staging = join(
    root,
    "packages",
    "nested",
    "node_modules.openclaw-update-00000000-0000-4000-8000-000000000000.tmp",
  );
  mkdirSync(staging, { recursive: true });
  writeFileSync(join(staging, "previous"), "recoverable original");
  const result = assertCleanup();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("successful update retained runtime staging entries");
  expect(readFileSync(join(staging, "previous"), "utf8")).toBe("recoverable original");
});

it.each(["detached", "detached-preflight"])("checks %s source and selected commit", (mode) => {
  const { file, write } = fixtureFiles(tempDirs.make("update-channel-detached-"));
  const source = file("source");
  const release = file("release");
  mkdirSync(source);
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", source, ...args], { encoding: "utf8" }).trim();
  git("init", "-q");
  write("source/operator-update-tracked.txt", "committed content\n");
  git("add", ".");
  git(
    "-c",
    "user.name=F",
    "-c",
    "user.email=f@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "fixture",
  );
  const sha = git("rev-parse", "HEAD");
  git("worktree", "add", "-q", "--detach", release, sha);
  const dirty = mode === "detached";
  const trackedContent = dirty ? "retain tracked edit\n" : "committed content\n";
  if (dirty) {
    write("source/operator-update-tracked.txt", trackedContent);
    write("source/operator-update-notes.tmp", "retain user notes\n");
  }
  const check = () =>
    spawnSync(
      testNodeExecPath,
      [assertionScript, "assert-detached-switch", source, release, sha, mode],
      {
        encoding: "utf8",
      },
    );
  expect(check().status, check().stderr).toBe(0);
  write("source/operator-update-notes.tmp", "");
  expect(check().stderr).toContain(
    dirty ? "source operator-update-notes.tmp changed" : "source checkout has local input",
  );
  if (dirty) {
    write("source/operator-update-notes.tmp", "retain user notes\n");
  } else {
    rmSync(file("source/operator-update-notes.tmp"));
  }
  write("source/operator-update-tracked.txt", "corrupted\n");
  expect(check().stderr).toContain(
    dirty ? "source operator-update-tracked.txt changed" : "source checkout has local input",
  );
  write("source/operator-update-tracked.txt", trackedContent);
  write("release/operator-update-tracked.txt", "retain tracked edit\n");
  expect(check().stderr).toContain("local input leaked into the release");
});
