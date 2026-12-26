import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { withEnvAsync } from "../test-utils/env.js";
import { GIT_RELEASE_LAUNCHER } from "./git-release-paths.js";
import { resolveServingPackageFrontend } from "./update-npm-frontend.js";
import { resolveNpmGlobalPrefixLayoutFromPrefix } from "./update-npm-prefix.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);

// A managed release serving from <state>/git-install, with frontends that forward to its launcher.
async function resolveWithForwardingFrontends(
  managers: Array<"npm" | "bun" | "pnpm">,
  options: {
    pnpmLayout?: "isolated" | "direct";
    pnpmForwards?: boolean;
    otherNpmPrefix?: boolean;
    unreadableNpmMarker?: boolean;
    npmCommand?: boolean;
    npmCommandMode?: number;
    npmSbin?: boolean;
  } = {},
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
  }
  const otherNpmPrefix = path.join(base, "other-npm");
  const searched = [otherNpmPrefix, npmPrefix].map(resolveNpmGlobalPrefixLayoutFromPrefix);
  await fs.mkdir(path.join(searched[0]!.globalRoot, "openclaw"), { recursive: true });
  if (options.unreadableNpmMarker) {
    await fs.mkdir(path.join(roots.npm, ".openclaw-launcher"));
  }
  if (options.npmCommand) {
    const { binDir } = searched[1]!;
    const entry = path.join(roots.npm, "openclaw.mjs");
    await fs.writeFile(entry, "", { mode: options.npmCommandMode ?? 0o755 });
    await fs.mkdir(binDir, { recursive: true });
    if (process.platform === "win32") {
      const script = `"%~dp0\\node_modules\\openclaw\\openclaw.mjs" %*\r\n`;
      await fs.writeFile(path.join(binDir, "openclaw.cmd"), script);
    } else {
      await fs.symlink(entry, path.join(binDir, "openclaw"));
    }
  }
  const reportedNpmPrefix = options.otherNpmPrefix ? otherNpmPrefix : npmPrefix;
  const result = await withEnvAsync(
    {
      OPENCLAW_STATE_DIR: stateDir,
      BUN_INSTALL: bunInstall,
      BUN_INSTALL_GLOBAL_DIR: undefined,
      PATH: searched
        .map(({ prefix, binDir }) => (options.npmSbin ? path.join(prefix, "sbin") : binDir))
        .join(path.delimiter),
    },
    () =>
      resolveServingPackageFrontend(releaseRoot, 1000, async (argv) => ({
        code: 0,
        stdout: `${argv[0] === "pnpm" ? pnpmGlobalRoot : reportedNpmPrefix}\n`,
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

  it("finds the npm package on PATH when npm reports another prefix", async () => {
    const { result, roots } = await resolveWithForwardingFrontends(["npm"], {
      otherNpmPrefix: true,
      npmCommand: true,
    });
    expect(result).toEqual({ manager: "npm", frontend: roots.npm });
  });

  it("ignores a leftover npm package on PATH that has no command", async () => {
    const { result, roots } = await resolveWithForwardingFrontends(["npm", "bun"], {
      otherNpmPrefix: true,
    });
    expect(result).toEqual({ manager: "bun", frontend: roots.bun });
  });

  it("ignores an npm package whose command is not on PATH", async () => {
    const { result, roots } = await resolveWithForwardingFrontends(["npm", "bun"], {
      otherNpmPrefix: true,
      npmCommand: true,
      npmSbin: true,
    });
    expect(result).toEqual({ manager: "bun", frontend: roots.bun });
  });

  it.skipIf(process.platform === "win32")(
    "ignores an npm package on PATH whose command is not executable",
    async () => {
      const { result, roots } = await resolveWithForwardingFrontends(["npm", "bun"], {
        otherNpmPrefix: true,
        npmCommand: true,
        npmCommandMode: 0o644,
      });
      expect(result).toEqual({ manager: "bun", frontend: roots.bun });
    },
  );

  it("finds the Bun package when an npm package marker on PATH cannot be read", async () => {
    using read = vi.spyOn(fs, "readFile");
    const { result, roots } = await resolveWithForwardingFrontends(["bun"], {
      otherNpmPrefix: true,
      npmCommand: true,
      unreadableNpmMarker: true,
    });
    expect(read).toHaveBeenCalledWith(path.join(roots.npm, ".openclaw-launcher"), "utf8");
    expect(result).toEqual({ manager: "bun", frontend: roots.bun });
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
});
