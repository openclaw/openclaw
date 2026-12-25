import fs from "node:fs";
import module from "node:module";
import os from "node:os";
import path from "node:path";

// Platform helpers that npm installs as optional dependencies of these packages.
// They carry the native binaries (`engines.node >= 22`), so a Node that skips
// optional dependencies leaves the JavaScript package installed without them.
const NATIVE_HELPER_PACKAGES = ["@openclaw/fs-safe", "@openclaw/proc-safe"];

function defaultLibc() {
  try {
    const header = process.report?.getReport?.()?.header;
    if (header && typeof header === "object") {
      return header.glibcVersionRuntime ? "gnu" : "musl";
    }
  } catch {
    // An unreadable report leaves the helper name unknown, and this check stays quiet.
  }
  return undefined;
}

/**
 * The platform helper npm installs for `packageName` on the target, or null when
 * the package has no helper for that platform.
 *
 * @param {string} packageName
 * @param {{ platform?: string, arch?: string, libc?: string }} [target]
 * @returns {string | null}
 */
export function platformHelperPackageName(packageName, target = {}) {
  const platform = target.platform ?? process.platform;
  const arch = target.arch ?? process.arch;
  if (platform === "win32") {
    return `${packageName}-${platform}-${arch}-msvc`;
  }
  if (platform === "linux") {
    const libc = target.libc ?? defaultLibc();
    return libc ? `${packageName}-${platform}-${arch}-${libc}` : null;
  }
  return `${packageName}-${platform}-${arch}`;
}

function readManifest(manifestPath) {
  try {
    return JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch {
    return undefined;
  }
}

/**
 * Native helper packages this install expects for the current platform but cannot
 * resolve. Empty when every installed helper package is complete.
 *
 * @param {string} packageRoot
 * @param {{ platform?: string, arch?: string, libc?: string }} [target]
 */
export function missingNativeHelpers(packageRoot, target = {}) {
  const require = module.createRequire(path.join(packageRoot, "openclaw.mjs"));
  const missing = [];
  for (const packageName of NATIVE_HELPER_PACKAGES) {
    let manifestPath;
    try {
      manifestPath = require.resolve(`${packageName}/package.json`);
    } catch {
      // The package itself is not installed (a source checkout resolves it from the
      // workspace); only an installed package can be missing its own optional helper.
      continue;
    }
    const helperName = platformHelperPackageName(packageName, target);
    if (!helperName) {
      continue;
    }
    const optionalDependencies = readManifest(manifestPath)?.optionalDependencies;
    if (!optionalDependencies || !(helperName in optionalDependencies)) {
      continue;
    }
    // Read the helper from the same modules folder that holds the installed package.
    // Module resolution would also walk up into a parent checkout (or NODE_PATH) that
    // ships a helper of its own and hide the gap in this install.
    const modulesDirectory = path.dirname(path.dirname(path.dirname(manifestPath)));
    if (!fs.existsSync(path.join(modulesDirectory, helperName, "package.json"))) {
      missing.push(helperName);
    }
  }
  return missing;
}

/** The npx cache folder that holds this install, when it was started through npx. */
export function resolveNpxCacheDirectory(packageRoot) {
  let current = path.resolve(packageRoot);
  while (true) {
    const parent = path.dirname(current);
    if (parent === current) {
      return undefined;
    }
    if (path.basename(parent) === "_npx") {
      return current;
    }
    current = parent;
  }
}

/** A command the person can run to drop the incomplete copy, then start again. */
export function formatIncompleteInstallRepair(packageRoot) {
  const npxCache = resolveNpxCacheDirectory(packageRoot);
  if (npxCache) {
    const fromHome = npxCache.startsWith(os.homedir())
      ? `~${npxCache.slice(os.homedir().length)}`
      : npxCache;
    return [`  rm -rf "${fromHome}"`, `  npx --yes openclaw@latest`].join("\n");
  }
  return `  npm install -g openclaw@latest`;
}

export function formatMissingNativeHelpersWarning(packageRoot, missing) {
  const packages = missing.join(", ");
  const helper = missing.length === 1 ? "helper" : "helpers";
  return [
    `openclaw: this copy is incomplete: missing the ${process.platform}-${process.arch} platform ${helper} ${packages}`,
    "An unsupported Node leaves these optional platform packages out of the install it caches, and a newer Node then reuses that copy. Install the supported Node first, then drop this copy and run again:",
    formatIncompleteInstallRepair(packageRoot),
  ].join("\n");
}
