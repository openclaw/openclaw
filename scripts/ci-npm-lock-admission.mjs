import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { npmLockPackageDirsForChangedPaths } from "./lib/npm-lock-package-selection.mjs";

const harnessRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function canSkipNpmLockSetup({ cwd = process.cwd(), base = "", historical = false } = {}) {
  if (
    !base ||
    historical ||
    process.env.OPENCLAW_NPM_LOCK_JOBS !== undefined ||
    process.env.OPENCLAW_NPM_PACKAGE_LOCK_REPO_ROOT !== undefined
  ) {
    return false;
  }
  try {
    const manifest = JSON.parse(readFileSync(path.join(cwd, "package.json"), "utf8"));
    if (
      manifest.scripts?.["deps:npm-lock:check:changed"] !==
      "node scripts/generate-npm-package-lock.mjs --changed"
    ) {
      return false;
    }
    for (const file of [
      "scripts/generate-npm-package-lock.mjs",
      "scripts/generate-npm-package-lock.mts",
      "scripts/changed-lanes.mts",
      "scripts/lib/merge-head-diff-base.mjs",
      "scripts/lib/npm-lock-package-selection.mjs",
      "scripts/lib/npm-lock-package-selection.d.mts",
      "scripts/lib/record-shared.mjs",
      "scripts/lib/record-shared.d.mts",
    ]) {
      if (!readFileSync(path.join(cwd, file)).equals(readFileSync(path.join(harnessRoot, file)))) {
        return false;
      }
    }
    const git = (args) =>
      execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        maxBuffer: 16 * 1024 * 1024,
      });
    if (git(["rev-parse", "refs/remotes/origin/ci-ratchet-base^{commit}"]).trim() !== base) {
      return false;
    }
    const diff = (range) => git(["diff", "--no-renames", "--name-only", "-z", range, "--"]);
    let rangePaths;
    try {
      rangePaths = diff(`${base}...HEAD`);
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !("stderr" in error) ||
        !String(error.stderr).includes("no merge base")
      ) {
        return false;
      }
      rangePaths = diff(`${base}..HEAD`);
    }
    const paths = [
      rangePaths,
      git(["diff", "--no-renames", "--name-only", "-z", "--cached", "--"]),
      git(["diff", "--no-renames", "--name-only", "-z", "--"]),
      git(["ls-files", "--others", "--exclude-standard", "-z"]),
    ]
      .join("\0")
      .split("\0")
      .filter(Boolean);
    return (
      npmLockPackageDirsForChangedPaths(paths, cwd).length === 0 &&
      !paths.some(
        (file) =>
          /(^|\/)(package\.json|package-lock\.json)$/.test(file) ||
          /^(pnpm-lock\.yaml|pnpm-workspace\.yaml|\.npmrc)$/.test(file) ||
          /^(packages|\.github|patches|scripts\/[^/]+)\//.test(file) ||
          /^scripts\/(?:generate-npm-package-lock[./]|(?:ci-npm-lock-admission\.mjs|changed-lanes\.mts|npm-runner\.mts|windows-cmd-helpers\.mjs|tsx\.mjs)$)/.test(
            file,
          ) ||
          file.endsWith(".tgz"),
      )
    );
  } catch {
    return false;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(
    `skip=${canSkipNpmLockSetup({
      base: process.env.CHECKOUT_BASE_SHA,
      historical: process.env.HISTORICAL_TARGET === "true",
    })}`,
  );
}
