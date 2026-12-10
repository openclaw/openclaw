/** Enforces plugin root hardlink and ownership policy with bundled and immutable Nix-store exceptions. */
import path from "node:path";
import { resolveIsNixMode } from "../config/paths.js";
import { pluginCacheRealpathSync } from "./plugin-cache-files.js";
import type { PluginOrigin } from "./plugin-origin.types.js";

const NIX_STORE_ROOT = "/nix/store";

// Hardlinks are rejected for user/config/workspace plugin roots by default. A
// hardlinked file can appear to live under a plugin root while sharing an inode
// with a file created elsewhere, which weakens the root-boundary checks used
// before loading plugin code.
// Update retention copies boundary-checked files instead of adding links. A retention
// directory's name alone cannot prove that every other link is OpenClaw-owned.
//
// Two roots are allowed:
// - bundled: plugins shipped with OpenClaw itself, not user-installed code.
// - /nix/store in OPENCLAW_NIX_MODE: immutable Nix package outputs, where
//   hardlinked files are normal package-store layout rather than user mutation.
/** Returns true when a plugin root resolves inside the immutable Nix store. */
function isNixStorePluginRoot(rootDir: string): boolean {
  const rootRealPath = pluginCacheRealpathSync(rootDir) ?? path.resolve(rootDir);
  return rootRealPath === NIX_STORE_ROOT || rootRealPath.startsWith(`${NIX_STORE_ROOT}/`);
}

/**
 * Returns true for an immutable Nix-store plugin root in OPENCLAW_NIX_MODE. Nix
 * package outputs are read-only and may be owned by a store user other than
 * the Gateway user, so hardlink and ownership checks do not apply to them.
 */
export function isTrustedNixStorePluginRoot(params: {
  rootDir: string;
  env?: NodeJS.ProcessEnv;
}): boolean {
  return resolveIsNixMode(params.env) && isNixStorePluginRoot(params.rootDir);
}

/** Decides whether plugin file hardlinks should fail boundary validation for one root. */
export function shouldRejectHardlinkedPluginFiles(params: {
  origin: PluginOrigin;
  rootDir: string;
  env?: NodeJS.ProcessEnv;
}): boolean {
  return params.origin !== "bundled" && !isTrustedNixStorePluginRoot(params);
}
