import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { withEnvAsync } from "../test-utils/env.js";
import { GIT_RELEASE_LAUNCHER } from "./git-release-paths.js";
import { resolveServingBunFrontend } from "./update-npm-frontend.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);

let base: string;
beforeEach(() => {
  base = dirs.make("openclaw-bun-frontend-");
});

async function setupGitRelease(params: {
  stateDir: string;
  bunGlobalRoot: string;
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

  // Set up Bun global package with forwarding marker
  const bunPackageRoot = path.join(params.bunGlobalRoot, "openclaw");
  await fs.mkdir(bunPackageRoot, { recursive: true });
  const launcherPath = path.join(gitInstallDir, GIT_RELEASE_LAUNCHER);

  if (params.forwardLauncher !== false) {
    const target = params.launcherTarget ?? launcherPath;
    await fs.writeFile(path.join(bunPackageRoot, ".openclaw-launcher"), `${target}\n`);
  }

  // Create the launcher file so realpath resolves
  await fs.writeFile(launcherPath, "#!/usr/bin/env node\n// launcher\n");

  return { releaseRoot, launcherPath, slotPath };
}

describe("resolveServingBunFrontend", () => {
  it("returns the Bun global frontend path when the forwarding launcher matches the serving release", async () => {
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
        });

        const result = await resolveServingBunFrontend(releaseRoot);
        expect(result).toBe(path.join(bunGlobalRoot, "openclaw"));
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
        const { releaseRoot } = await setupGitRelease({
          stateDir,
          bunGlobalRoot,
          releaseId: "2026.12.11",
          version: "2026.12.11",
        });

        // Pass a different root that doesn't match the slot
        const otherRoot = path.join(base, "other-release");
        await fs.mkdir(otherRoot, { recursive: true });
        const result = await resolveServingBunFrontend(otherRoot);
        expect(result).toBeUndefined();
        expect(releaseRoot).toBeDefined(); // suppress unused warning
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

        const result = await resolveServingBunFrontend(releaseRoot);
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

        const result = await resolveServingBunFrontend(releaseRoot);
        expect(result).toBeUndefined();
      },
    );
  });
});
