import path from "node:path";
import { resolveIsNixMode } from "../config/paths.js";
import { pluginCacheRealpathSync } from "./plugin-cache-files.js";
import type { PluginOrigin } from "./plugin-origin.types.js";

const NIX_STORE_ROOT = "/nix/store";

function isNixStorePluginRoot(rootDir: string): boolean {
  const rootRealPath = pluginCacheRealpathSync(rootDir) ?? path.resolve(rootDir);
  return rootRealPath === NIX_STORE_ROOT || rootRealPath.startsWith(`${NIX_STORE_ROOT}/`);
}

export function shouldRejectHardlinkedPluginFiles(params: {
  origin: PluginOrigin;
  rootDir: string;
  env?: NodeJS.ProcessEnv;
}): boolean {
  if (params.origin === "bundled") {
    return false;
  }
  if (resolveIsNixMode(params.env) && isNixStorePluginRoot(params.rootDir)) {
    return false;
  }
  return true;
}
