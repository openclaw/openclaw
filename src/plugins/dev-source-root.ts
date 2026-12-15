import fs from "node:fs";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveOpenClawPackageRootSync } from "../infra/openclaw-root.js";
import { isPathInside } from "../infra/path-guards.js";
import { resolveUserPath } from "../utils.js";
import { isPluginInPackageBundledRoots, isSourceCheckoutRoot } from "./bundled-dir.js";
import {
  pluginCacheExistsSync,
  pluginCacheRealpathSync,
  readPluginCacheJsonFile,
} from "./plugin-cache-files.js";
import { getPluginCache } from "./plugin-cache.js";

const OPENCLAW_DEV_SOURCE_ROOT_ENV = "OPENCLAW_DEV_SOURCE_ROOT";

function readStagedOfficialPluginIds(packageRoot: string): readonly unknown[] {
  const result = readPluginCacheJsonFile(path.join(packageRoot, "dist", "build-info.json"));
  if (!result.ok || !isRecord(result.value)) {
    return [];
  }
  const { commit, stagedOfficialPlugins } = result.value;
  return typeof commit === "string" &&
    /^[0-9a-f]{40}$/.test(commit) &&
    isRecord(stagedOfficialPlugins) &&
    stagedOfficialPlugins.commit === commit &&
    Array.isArray(stagedOfficialPlugins.pluginIds)
    ? stagedOfficialPlugins.pluginIds
    : [];
}

function readPackageName(packageJsonPath: string): string | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(packageJsonPath, "utf-8")) as { name?: unknown };
    return typeof parsed.name === "string" ? parsed.name : null;
  } catch {
    return null;
  }
}

export function resolveOpenClawDevSourceRoot(env: NodeJS.ProcessEnv = process.env): string | null {
  const rawRoot = env[OPENCLAW_DEV_SOURCE_ROOT_ENV]?.trim();
  if (!rawRoot) {
    return null;
  }
  const resolvedRoot = resolveUserPath(rawRoot, env);
  const roots = getPluginCache().sdk.devSourceRoots;
  if (roots.has(resolvedRoot)) {
    return roots.get(resolvedRoot) ?? null;
  }
  const realRoot = pluginCacheRealpathSync(resolvedRoot);
  const valid =
    realRoot &&
    readPackageName(path.join(realRoot, "package.json")) === "openclaw" &&
    pluginCacheExistsSync(path.join(realRoot, "src")) &&
    pluginCacheExistsSync(path.join(realRoot, "extensions"));
  const result = valid ? realRoot : null;
  roots.set(resolvedRoot, result);
  return result;
}

export function resolveBundledPluginSourceRoot(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const selected = resolveOpenClawDevSourceRoot(env);
  if (selected) {
    return selected;
  }
  const hostRoot = resolveOpenClawPackageRootSync({ moduleUrl: import.meta.url });
  return hostRoot &&
    (isSourceCheckoutRoot(hostRoot) || readStagedOfficialPluginIds(hostRoot).length > 0)
    ? hostRoot
    : null;
}

export function formatSourceBundledPluginNotice(pluginId: string): string {
  return `Kept bundled plugin "${pluginId}" from the OpenClaw source build; the registry artifact has no matching host SDK build identity. Matching version strings do not establish SDK compatibility.`;
}

export function isBundledPluginInsideDevSourceRoot(params: {
  rootDir: string;
  env: NodeJS.ProcessEnv;
}): boolean {
  const devSourceRoot = resolveBundledPluginSourceRoot(params.env);
  if (!devSourceRoot) {
    return false;
  }
  if (
    !isPluginInPackageBundledRoots({
      packageRoot: devSourceRoot,
      rootDir: resolveUserPath(params.rootDir, params.env),
    })
  ) {
    return false;
  }
  if (resolveOpenClawDevSourceRoot(params.env)) {
    return true;
  }
  const hostRoot = pluginCacheRealpathSync(devSourceRoot);
  const pluginRoot = pluginCacheRealpathSync(resolveUserPath(params.rootDir, params.env));
  if (!isSourceCheckoutRoot(devSourceRoot)) {
    return Boolean(
      hostRoot &&
      pluginRoot &&
      readStagedOfficialPluginIds(hostRoot).includes(path.basename(pluginRoot)) &&
      path.dirname(pluginRoot) === path.join(hostRoot, "dist", "extensions"),
    );
  }
  return Boolean(
    hostRoot &&
    pluginRoot &&
    ["dist", "dist-runtime"].some((tree) =>
      isPathInside(path.join(hostRoot, tree, "extensions"), pluginRoot),
    ),
  );
}
