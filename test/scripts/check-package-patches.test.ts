import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { collectPackagePatchViolations } from "../../scripts/check-package-patches.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { createNestedGitEnv, writeJsonFile } from "../helpers/temp-repo.js";
import { fixtureFiles } from "./script-fixture-files.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const historyDir = "downstream/patches/2026.7.1-2";
const firstReplay = `${historyDir}/0001-fix-memory-disable-QMD-GPU-acceleration-by-default.patch`;
const secondReplay = `${historyDir}/0002-fix-package-include-Discord-runtime-in-distribution.patch`;

function writePatches(root: string, file: string, patches: readonly (readonly [string, string])[]) {
  const header = file === "pnpm-workspace.yaml" ? "packages:\n  - ." : "lockfileVersion: '9.0'";
  const rows = patches.map(([key, value]) => `  "${key}": "${value}"`);
  fixtureFiles(root).write(file, `${header}\npatchedDependencies:\n${rows.join("\n")}\n`);
}

function violation(file: string, kind: string, detail: string) {
  return { file, kind, detail };
}

function git(cwd: string, args: string[]) {
  execFileSync("git", args, { cwd, env: createNestedGitEnv() });
}

function makeRepo() {
  const dir = tempDirs.make("openclaw-package-patches-");
  git(dir, ["init", "-q", "--initial-branch=main"]);
  writeJsonFile(path.join(dir, "package.json"), { name: "fixture" });
  writeFileSync(path.join(dir, "pnpm-workspace.yaml"), "packages:\n  - .\n", "utf8");
  writeFileSync(path.join(dir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n", "utf8");
  cpSync(path.resolve(import.meta.dirname, "../..", historyDir), path.join(dir, historyDir), {
    recursive: true,
  });
  git(dir, ["add", "package.json", "pnpm-workspace.yaml", "pnpm-lock.yaml", historyDir]);
  return dir;
}

it("accepts the exact replay series but rejects swapped bytes, edits and additional copies", () => {
  const dir = makeRepo();
  const { read, write } = fixtureFiles(dir);
  expect(collectPackagePatchViolations(dir)).toEqual([]);

  const extra = `${historyDir}/0012-copy.patch`;
  write(extra, read(firstReplay));
  write(firstReplay, read(secondReplay));
  write(secondReplay, `${read(secondReplay)}\n`);
  git(dir, ["add", extra]);
  expect(collectPackagePatchViolations(dir)).toEqual([
    violation(firstReplay, "patchFile", "downstream replay patch changed"),
    violation(secondReplay, "patchFile", "downstream replay patch changed"),
    violation(extra, "patchFile", "new package patch file"),
  ]);
});

it("requires every replay patch in both the worktree and Git index", () => {
  const dir = makeRepo();
  rmSync(path.join(dir, firstReplay));
  git(dir, ["rm", "--cached", secondReplay]);
  expect(collectPackagePatchViolations(dir)).toEqual([
    violation(firstReplay, "patchFile", "missing downstream replay patch"),
    violation(secondReplay, "patchFile", "missing downstream replay patch"),
  ]);
});

it("rejects staged replay edits even after restoring the worktree bytes", () => {
  const dir = makeRepo();
  const { read, write } = fixtureFiles(dir);
  const original = read(firstReplay);
  write(firstReplay, `${original}\n`);
  git(dir, ["add", firstReplay]);
  write(firstReplay, original);
  expect(collectPackagePatchViolations(dir)).toEqual([
    violation(firstReplay, "patchFile", "downstream replay patch changed"),
  ]);
});

it("rejects an executable replay patch in the index even with unchanged bytes", () => {
  const dir = makeRepo();
  git(dir, ["update-index", "--chmod=+x", firstReplay]);
  expect(collectPackagePatchViolations(dir)).toEqual([
    violation(firstReplay, "patchFile", "downstream replay patch changed"),
  ]);
});

it.runIf(process.platform !== "win32")(
  "rejects executable and symlinked replay files on disk",
  () => {
    const dir = makeRepo();
    const { file, read, write } = fixtureFiles(dir);
    chmodSync(file(firstReplay), 0o755);
    const copy = write("copy.txt", read(secondReplay));
    rmSync(file(secondReplay));
    symlinkSync(copy, file(secondReplay));
    expect(collectPackagePatchViolations(dir)).toEqual([
      violation(firstReplay, "patchFile", "downstream replay patch changed"),
      violation(secondReplay, "patchFile", "downstream replay patch changed"),
    ]);
  },
);

it("does not approve replay paths as workspace patches for approved pnpm packages", () => {
  const dir = makeRepo();
  writePatches(dir, "pnpm-workspace.yaml", [["acorn@8.19.0", firstReplay]]);
  expect(collectPackagePatchViolations(dir)).toEqual([
    violation("pnpm-workspace.yaml", "patchedDependency", `acorn@8.19.0 -> ${firstReplay}`),
  ]);
});

it("does not accept a replay path as the lockfile hash of an approved package", () => {
  const dir = makeRepo();
  writePatches(dir, "pnpm-lock.yaml", [["acorn@8.19.0", firstReplay]]);
  expect(collectPackagePatchViolations(dir)).toEqual([
    violation("pnpm-lock.yaml", "patchedDependency", `acorn@8.19.0 -> ${firstReplay}`),
  ]);
});

it("allows approved pnpm patches together", () => {
  const approvedPatches = [
    ["acorn@8.19.0", "patches/acorn@8.19.0.patch"],
    ["@homebridge/ciao@1.3.12", "patches/@homebridge__ciao@1.3.12.patch"],
    ["proper-lockfile@4.1.2", "patches/proper-lockfile@4.1.2.patch"],
    ["@clawdbot/lobster@2026.10.1", "patches/@clawdbot__lobster@2026.10.1.patch"],
    ["@shinyoshiaki/binary-data@0.6.1", "patches/@shinyoshiaki__binary-data@0.6.1.patch"],
    ["@openclaw/crabline@0.2.0", "patches/@openclaw__crabline@0.2.0.patch"],
    ["playwright-core@1.64.1", "patches/playwright-core@1.64.1.patch"],
    ["minizlib@3.1.0", "patches/minizlib@3.1.0.patch"],
    ["baileys@7.0.0-rc14", "patches/baileys@7.0.0-rc14.patch"],
    ["vitest@5.0.5", "patches/vitest@5.0.5.patch"],
    ["tinyglobby@0.2.17", "patches/tinyglobby@0.2.17.patch"],
    ["matrix-js-sdk@44.0.0", "patches/matrix-js-sdk@44.0.0.patch"],
    ["ghostty-web@0.4.0", "patches/ghostty-web@0.4.0.patch"],
  ] as const;
  const dir = makeRepo();
  const hash = "a9aea1790d2c65b1ae543c77faca4119bbfb91ee3b6ca6c38d1cad4f5702ada2";
  writePatches(dir, "pnpm-workspace.yaml", approvedPatches);
  const hashes = approvedPatches.map(([specifier]) => [specifier, hash] as const);
  writePatches(dir, "pnpm-lock.yaml", hashes);
  for (const [, patchPath] of approvedPatches) {
    fixtureFiles(dir).write(patchPath, "diff\n");
  }
  git(dir, ["add", "pnpm-workspace.yaml", "pnpm-lock.yaml", "patches"]);

  expect(collectPackagePatchViolations(dir)).toEqual([]);
});

it.each([
  ["left-pad@1.3.0", "patches/left-pad@1.3.0.patch"],
  ["tar@7.5.22", "patches/tar@7.5.22.patch"],
  ["apache-arrow@21.2.0", "patches/apache-arrow@21.2.0.patch"],
  ["baileys@7.0.0-rc12", "patches/baileys@7.0.0-rc12.patch"],
  ["baileys@7.0.0-rc13", "patches/baileys@7.0.0-rc13.patch"],
  ["matrix-js-sdk@42.4.1", "patches/matrix-js-sdk@42.4.1.patch"],
  ["matrix-js-sdk@43.0.0", "patches/matrix-js-sdk@43.0.0.patch"],
  ["matrix-js-sdk@44.0.0", "patches/matrix-js-sdk@44.0.0-other.patch"],
  ["tinyglobby@0.2.16", "patches/tinyglobby@0.2.16.patch"],
  ["tinyglobby@0.2.17", "patches/tinyglobby@0.2.17-other.patch"],
])("rejects unapproved workspace patch %s -> %s", (specifier, patchPath) => {
  const dir = makeRepo();
  writePatches(dir, "pnpm-workspace.yaml", [[specifier, patchPath]]);
  fixtureFiles(dir).write(patchPath, "diff\n");
  fixtureFiles(dir).write("fixtures/fixture.patch", "diff\n");
  git(dir, ["add", "pnpm-workspace.yaml", "patches", "fixtures"]);

  expect(collectPackagePatchViolations(dir)).toEqual([
    violation("pnpm-workspace.yaml", "patchedDependency", `${specifier} -> ${patchPath}`),
    violation("fixtures/fixture.patch", "patchFile", "new package patch file"),
    violation(patchPath, "patchFile", "new package patch file"),
  ]);
});

it.each([false, true])(
  "rejects lockfile and package-local patches with toolchain metadata %s",
  (withToolchain) => {
    const dir = makeRepo();
    writeJsonFile(path.join(dir, "package.json"), {
      pnpm: { patchedDependencies: { "nested@1.0.0": "patches/nested.patch" } },
    });
    fixtureFiles(dir).write(
      "pnpm-lock.yaml",
      `${withToolchain ? "---\nlockfileVersion: '9.0'\npatchedDependencies:\n  toolchain@1.0.0: toolhash\n---\n" : ""}lockfileVersion: '9.0'
patchedDependencies:
  hidden@1.0.0: abc123
`,
    );
    git(dir, ["add", "package.json", "pnpm-lock.yaml"]);

    expect(collectPackagePatchViolations(dir)).toEqual([
      ...(withToolchain
        ? [violation("pnpm-lock.yaml", "patchedDependency", "toolchain@1.0.0 -> toolhash")]
        : []),
      violation("pnpm-lock.yaml", "patchedDependency", "hidden@1.0.0 -> abc123"),
      violation(
        "package.json",
        "packageJsonPatchedDependency",
        "nested@1.0.0 -> patches/nested.patch",
      ),
    ]);
  },
);

it.each([
  "patches/@agentclientprotocol__claude-agent-acp@0.33.1.patch",
  "packages/deleted/package.json",
])("allows deletion of tracked patch inputs: %s", (file) => {
  const dir = makeRepo();
  writeJsonFile(path.join(dir, file), {
    pnpm: { patchedDependencies: { "deleted-only@1.0.0": "patches/deleted-only.patch" } },
  });
  git(dir, ["add", file]);
  rmSync(path.join(dir, file));

  expect(collectPackagePatchViolations(dir)).toEqual([]);
});
