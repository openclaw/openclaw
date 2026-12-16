import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { withEnvAsync } from "../test-utils/env.js";
import { GIT_RELEASE_LAUNCHER } from "./git-release-paths.js";
import { resolveServingPackageFrontend } from "./update-npm-frontend.js";
import { resolveNpmGlobalPrefixLayoutFromPrefix } from "./update-npm-prefix.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);

let base: string;
beforeEach(() => {
  base = dirs.make("openclaw-package-frontend-");
});

async function setupGitRelease(params: {
  stateDir: string;
  bunGlobalRoot: string;
  npmGlobalRoot?: string;
  releaseId: string;
  version: string;
  forwardLauncher?: boolean;
  launcherTarget?: string;
}): Promise<{ releaseRoot: string; launcherPath: string; slotPath: string }> {
  const gitInstallDir = path.join(params.stateDir, "git-install");
  const releasesDir = path.join(gitInstallDir, "releases", params.releaseId);
  const releaseRoot = path.join(releasesDir, "openclaw");
  await fs.mkdir(releaseRoot, { recursive: true });
  await fs.writeFile(
    path.join(releaseRoot, "package.json"),
    JSON.stringify({ name: "openclaw", version: params.version }),
  );

  // Create the slot symlink: git-install/openclaw -> releases/<id>/openclaw
  const slotPath = path.join(gitInstallDir, "openclaw");
  const relativeTarget = path.relative(path.dirname(slotPath), releaseRoot);
  await fs.symlink(relativeTarget, slotPath);

  // Create the launcher file so realpath resolves
  const launcherPath = path.join(gitInstallDir, GIT_RELEASE_LAUNCHER);
  await fs.writeFile(launcherPath, "#!/usr/bin/env node\n// launcher\n");

  // Set up the Bun global package with a forwarding marker
  const bunPackageRoot = path.join(params.bunGlobalRoot, "openclaw");
  await fs.mkdir(bunPackageRoot, { recursive: true });
  if (params.forwardLauncher !== false) {
    const target = params.launcherTarget ?? launcherPath;
    await fs.writeFile(path.join(bunPackageRoot, ".openclaw-launcher"), `${target}\n`);
  }

  // Optionally set up an npm global root (without a forwarding marker by default)
  if (params.npmGlobalRoot) {
    await fs.mkdir(params.npmGlobalRoot, { recursive: true });
  }

  return { releaseRoot, launcherPath, slotPath };
}

describe("resolveServingPackageFrontend", () => {
  it("returns the Bun frontend when npm has no matching frontend but the Bun marker matches", async () => {
    const stateDir = path.join(base, "state");
    const bunInstall = path.join(base, "bun");
    const bunGlobalRoot = path.join(bunInstall, "install", "global", "node_modules");
    const npmPrefix = path.join(base, "npm-prefix");

    await withEnvAsync(
      { OPENCLAW_STATE_DIR: stateDir, BUN_INSTALL: bunInstall, BUN_INSTALL_GLOBAL_DIR: undefined },
      async () => {
        const { releaseRoot } = await setupGitRelease({
          stateDir,
          bunGlobalRoot,
          // Use the platform's npm global layout (<prefix>/node_modules on Windows)
          npmGlobalRoot: resolveNpmGlobalPrefixLayoutFromPrefix(npmPrefix).globalRoot,
          releaseId: "2026.12.11",
          version: "2026.12.11",
        });

        // npm reports a global prefix, but its global root has no forwarding marker
        const runCommand = async () => ({ code: 0, stdout: `${npmPrefix}\n`, stderr: "" });
        const result = await resolveServingPackageFrontend(releaseRoot, 1000, runCommand);
        expect(result?.manager).toBe("bun");
        expect(result?.frontend).toBe(path.join(bunGlobalRoot, "openclaw"));
      },
    );
  });

  it("returns the npm frontend when the npm marker matches the serving launcher", async () => {
    const stateDir = path.join(base, "state");
    const bunInstall = path.join(base, "bun");
    const bunGlobalRoot = path.join(bunInstall, "install", "global", "node_modules");
    const npmPrefix = path.join(base, "npm-prefix");
    const npmGlobalRoot = resolveNpmGlobalPrefixLayoutFromPrefix(npmPrefix).globalRoot;

    await withEnvAsync(
      { OPENCLAW_STATE_DIR: stateDir, BUN_INSTALL: bunInstall, BUN_INSTALL_GLOBAL_DIR: undefined },
      async () => {
        const { releaseRoot, launcherPath } = await setupGitRelease({
          stateDir,
          bunGlobalRoot,
          releaseId: "2026.12.11",
          version: "2026.12.11",
        });
        // npm global package forwards to the same launcher
        const npmPackageRoot = path.join(npmGlobalRoot, "openclaw");
        await fs.mkdir(npmPackageRoot, { recursive: true });
        await fs.writeFile(path.join(npmPackageRoot, ".openclaw-launcher"), `${launcherPath}\n`);

        const runCommand = async () => ({ code: 0, stdout: `${npmPrefix}\n`, stderr: "" });
        const result = await resolveServingPackageFrontend(releaseRoot, 1000, runCommand);
        expect(result?.manager).toBe("npm");
        expect(result?.frontend).toBe(npmPackageRoot);
      },
    );
  });

  it("returns undefined when the release root does not match the serving slot", async () => {
    const stateDir = path.join(base, "state");
    const bunInstall = path.join(base, "bun");
    const bunGlobalRoot = path.join(bunInstall, "install", "global", "node_modules");

    await withEnvAsync(
      { OPENCLAW_STATE_DIR: stateDir, BUN_INSTALL: bunInstall, BUN_INSTALL_GLOBAL_DIR: undefined },
      async () => {
        await setupGitRelease({
          stateDir,
          bunGlobalRoot,
          releaseId: "2026.12.11",
          version: "2026.12.11",
        });

        // Pass a different root that doesn't match the slot
        const otherRoot = path.join(base, "other-release");
        await fs.mkdir(otherRoot, { recursive: true });
        const runCommand = async () => ({ code: 1, stdout: "", stderr: "" });
        const result = await resolveServingPackageFrontend(otherRoot, 1000, runCommand);
        expect(result).toBeUndefined();
      },
    );
  });

  it("returns undefined when the Bun global package has no forwarding marker", async () => {
    const stateDir = path.join(base, "state");
    const bunInstall = path.join(base, "bun");
    const bunGlobalRoot = path.join(bunInstall, "install", "global", "node_modules");

    await withEnvAsync(
      { OPENCLAW_STATE_DIR: stateDir, BUN_INSTALL: bunInstall, BUN_INSTALL_GLOBAL_DIR: undefined },
      async () => {
        const { releaseRoot } = await setupGitRelease({
          stateDir,
          bunGlobalRoot,
          releaseId: "2026.12.11",
          version: "2026.12.11",
          forwardLauncher: false,
        });

        const runCommand = async () => ({ code: 1, stdout: "", stderr: "" });
        const result = await resolveServingPackageFrontend(releaseRoot, 1000, runCommand);
        expect(result).toBeUndefined();
      },
    );
  });

  it("returns undefined when the forwarding marker points to a different launcher", async () => {
    const stateDir = path.join(base, "state");
    const bunInstall = path.join(base, "bun");
    const bunGlobalRoot = path.join(bunInstall, "install", "global", "node_modules");

    await withEnvAsync(
      { OPENCLAW_STATE_DIR: stateDir, BUN_INSTALL: bunInstall, BUN_INSTALL_GLOBAL_DIR: undefined },
      async () => {
        const { releaseRoot } = await setupGitRelease({
          stateDir,
          bunGlobalRoot,
          releaseId: "2026.12.11",
          version: "2026.12.11",
          launcherTarget: path.join(base, "different-launcher", GIT_RELEASE_LAUNCHER),
        });

        // Create the different launcher so realpath resolves
        await fs.mkdir(path.join(base, "different-launcher"), { recursive: true });
        await fs.writeFile(
          path.join(base, "different-launcher", GIT_RELEASE_LAUNCHER),
          "#!/usr/bin/env node\n",
        );

        const runCommand = async () => ({ code: 1, stdout: "", stderr: "" });
        const result = await resolveServingPackageFrontend(releaseRoot, 1000, runCommand);
        expect(result).toBeUndefined();
      },
    );
  });
});
