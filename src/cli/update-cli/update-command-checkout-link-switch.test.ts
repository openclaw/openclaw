import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import * as updateGlobal from "../../infra/update-global.js";
import type { ResolvedGlobalInstallTarget } from "../../infra/update-global.js";
import * as gitReleaseRunner from "../../infra/update-runner-git-release.js";
import * as processRunner from "../../process/exec.js";
import { closeStateDatabaseForTest } from "../../test-utils/database-cleanup.js";
import { createCommandResult } from "../../test-utils/npm-spec-install-test-helpers.js";
import { updateGitInstall } from "./update-command-git.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
let base: string;
let checkout: string;
let globalRoot: string;
let link: string;

async function writeManifest(root: string) {
  await fs.mkdir(path.join(root, "dist"), { recursive: true });
  await fs.writeFile(path.join(root, "package.json"), '{"name":"openclaw","version":"2026.11.5"}');
}

function pnpmTarget(packageRoot = link): ResolvedGlobalInstallTarget {
  return {
    manager: "pnpm",
    command: "pnpm",
    globalRoot,
    packageRoot,
    pnpmIsolated: { layoutVersion: 11 },
  };
}

beforeEach(async () => {
  base = dirs.make("update-checkout-link-switch-");
  checkout = path.join(base, "checkout");
  await writeManifest(checkout);
  await fs.mkdir(path.join(checkout, ".git"));
  globalRoot = path.join(base, "pnpm-home", "global", "v11", "group", "node_modules");
  link = path.join(globalRoot, "openclaw");
  await fs.mkdir(globalRoot, { recursive: true });
  await fs.symlink(checkout, link);
  vi.stubEnv("HOME", base);
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(base, "state"));
  vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(base, "state", "openclaw.json"));
  await fs.mkdir(path.join(base, "state"), { recursive: true });
  await fs.writeFile(
    path.join(base, "state", "openclaw.json"),
    `${JSON.stringify({ update: { channel: "dev" } })}\n`,
  );
  vi.spyOn(processRunner, "runCommandWithTimeout").mockResolvedValue(
    createCommandResult({ stderr: "not available in this fixture", code: 1 }),
  );
});

afterEach(async () => {
  await closeStateDatabaseForTest();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it.each(["pnpm", "bun"] as const)(
  "points npm's and %s's global links to the checkout at the release after a Git update",
  async (manager) => {
    // The CLI must run the selected release from whichever manager's bin is first on PATH.
    const release = path.join(base, "state", "git-install", "openclaw");
    const npmLink = path.join(base, "npm-global", "lib", "node_modules", "openclaw");
    await fs.mkdir(path.dirname(npmLink), { recursive: true });
    await fs.symlink(checkout, npmLink);
    vi.stubEnv("PATH", "");
    vi.spyOn(updateGlobal, "resolveGlobalInstallTarget").mockImplementation(async (params) =>
      params.manager === manager
        ? { ...pnpmTarget(), manager, command: manager }
        : params.manager === "npm"
          ? { ...pnpmTarget(npmLink), manager: "npm", command: "npm" }
          : {
              ...pnpmTarget(path.join(base, "absent", "openclaw")),
              manager: "npm",
              command: "npm",
            },
    );
    vi.spyOn(gitReleaseRunner, "updateGitRelease").mockResolvedValue({
      status: "ok",
      mode: "git",
      root: release,
      steps: [],
      durationMs: 0,
    });

    const result = await updateGitInstall({
      root: checkout,
      switchToGit: false,
      installKind: "git",
      timeoutMs: 1_000,
      startedAt: Date.now(),
      progress: {},
      channel: "dev",
      beforeGitMutation: async () => {},
      validateCandidate: async () => [],
      inspectGitTarget: async () => {},
    });

    expect(result.steps.filter((step) => step.name === "git-release-cli")).toEqual([]);
    // Each link is now a directory whose entry starts the release launcher.
    for (const packageRoot of [npmLink, link]) {
      expect((await fs.lstat(packageRoot)).isDirectory()).toBe(true);
      await expect(fs.readFile(path.join(packageRoot, "openclaw.mjs"), "utf8")).resolves.toContain(
        path.join(base, "state", "git-install", "openclaw-launcher.mjs"),
      );
    }
    await expect(fs.access(path.join(checkout, "package.json"))).resolves.toBeUndefined();
  },
);
