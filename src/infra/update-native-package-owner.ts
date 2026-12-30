import fs from "node:fs";
import path from "node:path";
import { resolveBunGlobalInstallOwner } from "./detect-package-manager.js";

export function resolvePnpmGlobalDirFromGlobalRoot(globalRoot?: string | null): string | null {
  const trimmed = globalRoot?.trim();
  if (!trimmed) {
    return null;
  }
  const normalized = path.resolve(trimmed);
  if (/^v\d+$/u.test(path.basename(normalized))) {
    return path.dirname(normalized);
  }
  if (path.basename(normalized) !== "node_modules") {
    return null;
  }
  const layoutDir = path.dirname(normalized);
  return /^\d+$/u.test(path.basename(layoutDir)) ? path.dirname(layoutDir) : null;
}

export function resolvePnpmHome(globalRoot?: string | null): string | null {
  const globalDir = resolvePnpmGlobalDirFromGlobalRoot(globalRoot);
  return globalDir && path.basename(globalDir) === "global" ? path.dirname(globalDir) : null;
}

export function resolvePnpmCommand(globalRoot?: string | null): string | undefined {
  const home = resolvePnpmHome(globalRoot);
  if (!home) {
    return undefined;
  }
  const dirs =
    path.basename(globalRoot ?? "") === "node_modules"
      ? [home, path.join(home, "bin")]
      : [path.join(home, "bin"), home];
  const name = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
  return dirs.map((dir) => path.join(dir, name)).find(fs.existsSync);
}

export function resolveNativePackageProjectRoot(
  target: {
    manager: "npm" | "pnpm" | "bun";
    globalRoot: string | null;
    packageRoot: string | null;
  },
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (target.manager === "pnpm") {
    return resolvePnpmGlobalDirFromGlobalRoot(target.globalRoot);
  }
  if (target.manager !== "bun") {
    return null;
  }
  const owner = resolveBunGlobalInstallOwner(target.packageRoot, env);
  if (owner) {
    return owner.globalProjectRoot;
  }
  const modules = target.globalRoot?.trim();
  if (!modules) {
    return null;
  }
  const normalized = path.resolve(modules);
  return path.basename(normalized) === "node_modules" ? path.dirname(normalized) : null;
}
