import { execFileSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import ciao from "@homebridge/ciao/package.json" with { type: "json" };
import { subset } from "semver";
import { afterEach, expect, it } from "vitest";
import { parse } from "yaml";
import packageJson from "../../package.json" with { type: "json" };
import { collectPackagePatchViolations } from "../../scripts/check-package-patches.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { createNestedGitEnv, writeJsonFile } from "../helpers/temp-repo.js";
import { fixtureFiles } from "./script-fixture-files.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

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
  git(dir, ["add", "package.json", "pnpm-workspace.yaml", "pnpm-lock.yaml"]);
  return dir;
}

it("allows approved pnpm patches together", () => {
  const approvedPatches = [
    ["acorn@8.19.0", "patches/acorn@8.19.0.patch"],
    ["@homebridge/ciao@1.4.0", "patches/@homebridge__ciao@1.4.0.patch"],
    ["proper-lockfile@4.1.2", "patches/proper-lockfile@4.1.2.patch"],
    ["@clawdbot/lobster@2026.10.1", "patches/@clawdbot__lobster@2026.10.1.patch"],
    ["@shinyoshiaki/binary-data@0.6.1", "patches/@shinyoshiaki__binary-data@0.6.1.patch"],
    ["playwright-core@1.66.0", "patches/playwright-core@1.66.0.patch"],
    ["baileys@7.0.1", "patches/baileys@7.0.1.patch"],
    ["vitest@5.1.2", "patches/vitest@5.1.2.patch"],
    ["tinyglobby@0.2.17", "patches/tinyglobby@0.2.17.patch"],
    ["matrix-js-sdk@45.4.0", "patches/matrix-js-sdk@45.4.0.patch"],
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
  ["baileys@7.0.0-rc14", "patches/baileys@7.0.0-rc14.patch"],
  ["matrix-js-sdk@42.4.1", "patches/matrix-js-sdk@42.4.1.patch"],
  ["matrix-js-sdk@43.0.0", "patches/matrix-js-sdk@43.0.0.patch"],
  ["matrix-js-sdk@44.0.0", "patches/matrix-js-sdk@44.0.0.patch"],
  ["matrix-js-sdk@45.4.0", "patches/matrix-js-sdk@45.4.0-other.patch"],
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

it("keeps strict source installs compatible with OpenClaw's Node range", () => {
  // pnpm checks Ciao before it applies the patch, even when both distributions bundle it.
  expect(subset(packageJson.engines.node, ciao.engines.node)).toBe(true);
});

it("keeps Dependabot version updates off exactly the patched packages and their exact pins", () => {
  const readYaml = (file: string) =>
    parse(readFileSync(new URL(`../../${file}`, import.meta.url), "utf8"));
  const patched = Object.keys(readYaml("pnpm-workspace.yaml").patchedDependencies).map(
    (specifier) => specifier.slice(0, specifier.lastIndexOf("@")),
  );
  const npm = readYaml(".github/dependabot.yml").updates.find(
    (update: { "package-ecosystem": string }) => update["package-ecosystem"] === "npm",
  );
  const withExactPins = new Map([
    ["playwright-core", ["playwright-core", "playwright"]],
    ["vitest", ["vitest", "@vitest/*"]],
  ]);
  const byName = (left: Record<string, unknown>, right: Record<string, unknown>) =>
    String(left["dependency-name"]).localeCompare(String(right["dependency-name"]));

  expect(npm.ignore.toSorted(byName)).toEqual(
    patched
      .flatMap((name) => withExactPins.get(name) ?? [name])
      .map((name) => ({
        "dependency-name": name,
        "update-types": [
          "version-update:semver-major",
          "version-update:semver-minor",
          "version-update:semver-patch",
        ],
      }))
      .toSorted(byName),
  );
});
