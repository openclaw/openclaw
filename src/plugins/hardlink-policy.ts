import fs from "node:fs";
import path from "node:path";
import { resolveIsNixMode } from "../config/paths.js";
import { pluginCacheRealpathSync, pluginCacheStatSync } from "./plugin-cache-files.js";
import type { PluginOrigin } from "./plugin-origin.types.js";

const NIX_STORE_ROOT = "/nix/store";

function resolveNixStorePluginRoot(rootDir: string): string | null {
  const rootRealPath = pluginCacheRealpathSync(rootDir) ?? path.resolve(rootDir);
  return rootRealPath === NIX_STORE_ROOT || rootRealPath.startsWith(`${NIX_STORE_ROOT}/`)
    ? rootRealPath
    : null;
}

// Multi-user Nix registers store paths as root-owned, read-only directories, so only root can
// add links under them. Outside Nix mode, require that state instead of the mode flag.
function isImmutableRootOwnedDir(realPath: string): boolean {
  const stat = pluginCacheStatSync(realPath);
  if (!stat?.isDirectory() || stat.uid !== 0 || (stat.mode & 0o022) !== 0) {
    return false;
  }
  try {
    fs.accessSync(realPath, fs.constants.W_OK);
    return false;
  } catch {
    return true;
  }
}

export function isTrustedNixStorePluginRoot(params: {
  rootDir: string;
  env?: NodeJS.ProcessEnv;
}): boolean {
  return resolveIsNixMode(params.env) && resolveNixStorePluginRoot(params.rootDir) !== null;
}

export function shouldRejectHardlinkedPluginFiles(params: {
  origin: PluginOrigin;
  rootDir: string;
  env?: NodeJS.ProcessEnv;
}): boolean {
  if (params.origin === "bundled") {
    return false;
  }
  const storeRoot = resolveNixStorePluginRoot(params.rootDir);
  if (storeRoot === null) {
    return true;
  }
  return !resolveIsNixMode(params.env) && !isImmutableRootOwnedDir(storeRoot);
}
