import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { withEnvAsync } from "../test-utils/env.js";
import { GIT_RELEASE_LAUNCHER } from "./git-release-paths.js";
import { isForwardingMarker, resolveServingPackageFrontend } from "./update-npm-frontend.js";
import { resolveNpmGlobalPrefixLayoutFromPrefix } from "./update-npm-prefix.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);

// A managed release serving from <state>/git-install, with frontends that forward to its launcher.
async function resolveWithForwardingFrontends(
  managers: Array<"npm" | "bun" | "pnpm">,
  options: { pnpmLayout?: "isolated" | "direct"; pnpmForwards?: boolean; profile?: string } = {},
) {
  const base = dirs.make("openclaw-package-frontend-");
  const stateDir = path.join(base, "state");
  const bunInstall = path.join(base, "bun");
  const npmPrefix = path.join(base, "npm-prefix");
  const pnpmLayout = options.pnpmLayout ?? "isolated";
  const pnpmGlobalRoot =
    pnpmLayout === "isolated"
      ? path.join(base, "pnpm", "global", "v11")
      : path.join(base, "pnpm", "global", "5", "node_modules");
  const pnpmInstall = path.join(base, "pnpm-install");
  const roots = {
    npm: path.join(resolveNpmGlobalPrefixLayoutFromPrefix(npmPrefix).globalRoot, "openclaw"),
    bun: path.join(bunInstall, "install", "global", "node_modules", "openclaw"),
    pnpm:
      pnpmLayout === "isolated"
        ? path.join(pnpmGlobalRoot, "abc123", "node_modules", "openclaw")
        : path.join(pnpmGlobalRoot, "openclaw"),
  };
  const gitInstall = path.join(stateDir, "git-install");
  const releaseRoot = path.join(gitInstall, "releases", "2026.12.11", "openclaw");
  await fs.mkdir(releaseRoot, { recursive: true });
  await fs.symlink(
    path.join("releases", "2026.12.11", "openclaw"),
    path.join(gitInstall, "openclaw"),
  );
  const launcher = path.join(gitInstall, GIT_RELEASE_LAUNCHER);
  await fs.writeFile(launcher, "");
  if (pnpmLayout === "isolated") {
    await fs.mkdir(pnpmGlobalRoot, { recursive: true });
    await fs.mkdir(pnpmInstall, { recursive: true });
    await fs.writeFile(
      path.join(pnpmInstall, "package.json"),
      JSON.stringify({ dependencies: { openclaw: "2026.12.16" } }),
    );
    await fs.symlink(pnpmInstall, path.join(pnpmGlobalRoot, "abc123"), "junction");
  }
  for (const root of Object.values(roots)) {
    await fs.mkdir(root, { recursive: true });
  }
  const otherLauncher = path.join(base, "other-launcher");
  await fs.writeFile(otherLauncher, "");
  for (const manager of managers) {
    const target = manager === "pnpm" && options.pnpmForwards === false ? otherLauncher : launcher;
    await fs.writeFile(path.join(roots[manager], ".openclaw-launcher"), `${target}\n`);
    if (options.profile) {
      const own = path.join(roots[manager], `.openclaw-launcher.${options.profile}`);
      await fs.writeFile(own, `${launcher}\n`);
      await fs.writeFile(path.join(roots[manager], "release-launcher-profile.generated.mjs"), "");
    }
  }
  const result = await withEnvAsync(
    {
      OPENCLAW_STATE_DIR: stateDir,
      OPENCLAW_PROFILE: options.profile,
      BUN_INSTALL: bunInstall,
      BUN_INSTALL_GLOBAL_DIR: undefined,
    },
    () =>
      resolveServingPackageFrontend(releaseRoot, 1000, async (argv) => ({
        code: 0,
        stdout: `${argv[0] === "pnpm" ? pnpmGlobalRoot : npmPrefix}\n`,
        stderr: "",
      })),
  );
  return { result, roots };
}

describe("resolveServingPackageFrontend", () => {
  it("finds a Bun global package that forwards to the serving release", async () => {
    const { result, roots } = await resolveWithForwardingFrontends(["bun"]);
    expect(result).toEqual({ manager: "bun", frontend: roots.bun });
  });

  it("keeps the npm global package when it forwards to the serving release", async () => {
    const { result, roots } = await resolveWithForwardingFrontends(["npm", "bun", "pnpm"]);
    expect(result).toEqual({ manager: "npm", frontend: roots.npm });
  });

  it("finds a pnpm isolated global package that forwards to the serving release", async () => {
    const { result, roots } = await resolveWithForwardingFrontends(["pnpm"]);
    expect(result).toEqual({ manager: "pnpm", frontend: roots.pnpm });
  });

  it("finds a pnpm direct global package that forwards to the serving release", async () => {
    const { result, roots } = await resolveWithForwardingFrontends(["pnpm"], {
      pnpmLayout: "direct",
    });
    expect(result).toEqual({ manager: "pnpm", frontend: roots.pnpm });
  });

  it("ignores a pnpm global package that forwards to another release", async () => {
    const { result } = await resolveWithForwardingFrontends(["pnpm"], { pnpmForwards: false });
    expect(result).toBeUndefined();
  });

  it("finds a shared global package through the profile's own marker", async () => {
    const { result, roots } = await resolveWithForwardingFrontends(["pnpm"], {
      pnpmForwards: false,
      profile: "ops",
    });
    expect(result).toEqual({ manager: "pnpm", frontend: roots.pnpm });
  });
});

it("takes a file for a profile's marker only when it names no other profile's launcher", async () => {
  const base = dirs.make("openclaw-marker-owner-");
  const accepts = async (
    marker: string,
    stateDir: string,
    profile?: string,
    source = "// OpenClaw launcher format: 4\n",
  ) => {
    const file = path.join(base, marker);
    const launcher = path.join(base, stateDir, "git-install", GIT_RELEASE_LAUNCHER);
    await fs.mkdir(path.dirname(launcher), { recursive: true });
    await fs.writeFile(launcher, source);
    await fs.writeFile(file, `${launcher}\n`);
    const env = { OPENCLAW_STATE_DIR: path.join(base, "current"), OPENCLAW_PROFILE: profile };
    return await isForwardingMarker(file, env);
  };
  expect(await accepts(".openclaw-launcher", ".openclaw-ops")).toBe(true);
  expect(await accepts(".openclaw-launcher.ops", ".openclaw-ops")).toBe(true);
  expect(await accepts(".openclaw-launcher.ops", "custom")).toBe(true);
  expect(await accepts(".openclaw-launcher.ops", "current", "ops")).toBe(true);
  expect(await accepts(".openclaw-launcher.ops", "current")).toBe(false);
  expect(await accepts(".openclaw-launcher.ops", ".openclaw")).toBe(false);
  expect(await accepts(".openclaw-launcher.ops", ".openclaw-rescue")).toBe(false);
  expect(await accepts(".openclaw-launcher.ops", ".openclaw-ops", "ops", "export {};\n")).toBe(
    false,
  );
});
