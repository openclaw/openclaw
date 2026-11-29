/** Resolves the bundled plugin directory for source checkouts, dist builds, and tests. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import { isTruthyEnvValue, isVitestRuntimeEnv } from "../infra/env.js";
import { resolveOpenClawPackageRootSync } from "../infra/openclaw-root.js";
import { isPathInside } from "../infra/path-guards.js";
import { tryProcessCwd } from "../infra/safe-cwd.js";
import { resolveUserPath } from "../utils.js";
import {
  pluginCacheExistsSync,
  pluginCacheRealpathSync,
  readPluginCacheDirectory,
  refreshPluginCacheStat,
} from "./plugin-cache-files.js";
import { getPluginCache } from "./plugin-cache.js";
import {
  resolvePluginRuntimeArtifactPreference,
  type PluginRuntimeArtifactPreference,
} from "./plugin-runtime-artifact-selection.js";

const DISABLED_BUNDLED_PLUGINS_DIR = path.join(os.tmpdir(), "openclaw-empty-bundled-plugins");
const TEST_TRUST_BUNDLED_PLUGINS_DIR_ENV = "OPENCLAW_TEST_TRUST_BUNDLED_PLUGINS_DIR";

/** Diagnostic emitted when source-checkout bundled plugins lack dependency installs. */
type SourceCheckoutDependencyDiagnostic = {
  source: string;
  message: string;
};

/** Returns true when env disables bundled plugin discovery. */
export function areBundledPluginsDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = normalizeOptionalLowercaseString(env.OPENCLAW_DISABLE_BUNDLED_PLUGINS);
  return raw === "1" || raw === "true";
}

function resolveDisabledBundledPluginsDir(): string {
  if (!pluginCacheExistsSync(DISABLED_BUNDLED_PLUGINS_DIR)) {
    fs.mkdirSync(DISABLED_BUNDLED_PLUGINS_DIR, { recursive: true });
    refreshPluginCacheStat(DISABLED_BUNDLED_PLUGINS_DIR);
  }
  return DISABLED_BUNDLED_PLUGINS_DIR;
}

export function isSourceCheckoutRoot(packageRoot: string): boolean {
  return (
    pluginCacheExistsSync(path.join(packageRoot, "pnpm-workspace.yaml")) &&
    pluginCacheExistsSync(path.join(packageRoot, "src")) &&
    pluginCacheExistsSync(path.join(packageRoot, "extensions"))
  );
}

export function shouldTrustTestBundledPluginsDirOverride(env: NodeJS.ProcessEnv): boolean {
  const separateEnv = env !== process.env;
  if (
    !isTruthyEnvValue(env[TEST_TRUST_BUNDLED_PLUGINS_DIR_ENV]) &&
    !(separateEnv && isTruthyEnvValue(process.env[TEST_TRUST_BUNDLED_PLUGINS_DIR_ENV]))
  ) {
    return false;
  }
  return isVitestRuntimeEnv(env) || (separateEnv && isVitestRuntimeEnv(process.env));
}

export function hasUsableBundledPluginTree(pluginsDir: string): boolean {
  if (!pluginCacheExistsSync(pluginsDir)) {
    return false;
  }
  try {
    return readPluginCacheDirectory(pluginsDir).some((entry) => {
      if (!entry.isDirectory()) {
        return false;
      }
      const pluginDir = path.join(pluginsDir, entry.name);
      return (
        pluginCacheExistsSync(path.join(pluginDir, "package.json")) ||
        pluginCacheExistsSync(path.join(pluginDir, "openclaw.plugin.json"))
      );
    });
  } catch {
    return false;
  }
}

function safeRealpathSync(targetPath: string): string | null {
  // Trusted bundled containment requires native platform canonicalization.
  return pluginCacheRealpathSync(targetPath, true);
}

function trustedBundledPluginRootsForPackageRoot(packageRoot: string): string[] {
  const roots = [
    path.join(packageRoot, "dist", "extensions"),
    path.join(packageRoot, "dist-runtime", "extensions"),
  ];
  if (isSourceCheckoutRoot(packageRoot)) {
    roots.push(path.join(packageRoot, "extensions"));
  }
  return roots;
}

function resolvePackageRootsForBundledPlugins(rejectedOverride?: string | null): string[] {
  const argvRoot = resolveOpenClawPackageRootSync({ argv1: process.argv[1] });
  const safeArgvRoot =
    argvRoot &&
    rejectedOverride &&
    isPluginInPackageBundledRoots({ rootDir: rejectedOverride, packageRoot: argvRoot })
      ? null
      : argvRoot;
  const moduleRoot = resolveOpenClawPackageRootSync({ moduleUrl: import.meta.url });
  return uniqueStrings(
    [safeArgvRoot, moduleRoot].filter((entry): entry is string => Boolean(entry)),
  );
}

export function resolveSourceCheckoutDependencyDiagnostic(
  env: NodeJS.ProcessEnv = process.env,
): SourceCheckoutDependencyDiagnostic | null {
  if (areBundledPluginsDisabled(env)) {
    return null;
  }
  for (const packageRoot of resolvePackageRootsForBundledPlugins()) {
    if (!isSourceCheckoutRoot(packageRoot)) {
      continue;
    }
    const extensionsDir = path.join(packageRoot, "extensions");
    if (
      !isPluginInPackageBundledRoots({ rootDir: extensionsDir, packageRoot }) ||
      !hasUsableBundledPluginTree(extensionsDir)
    ) {
      continue;
    }
    if (pluginCacheExistsSync(path.join(packageRoot, "node_modules", ".pnpm"))) {
      continue;
    }
    return {
      source: packageRoot,
      message:
        "OpenClaw source checkout detected without pnpm workspace dependencies; run `pnpm install` from the repo root so bundled plugins can load package-local dependencies.",
    };
  }
  return null;
}

function resolveTrustedExistingOverride(resolvedOverride: string): string | null {
  const realOverride = safeRealpathSync(resolvedOverride);
  if (!realOverride) {
    return null;
  }

  const modulePackageRoot = resolveOpenClawPackageRootSync({ moduleUrl: import.meta.url });
  if (
    !modulePackageRoot ||
    !isPluginInPackageBundledRoots({ rootDir: realOverride, packageRoot: modulePackageRoot })
  ) {
    return null;
  }
  if (!hasUsableBundledPluginTree(realOverride)) {
    return null;
  }
  return realOverride;
}

/** Checks physical containment in a package's source or compiled plugin trees. */
export function isPluginInPackageBundledRoots(params: {
  rootDir: string;
  packageRoot: string;
}): boolean {
  const realPluginRoot = safeRealpathSync(params.rootDir);
  const realPackageRoot = safeRealpathSync(params.packageRoot);
  if (!realPluginRoot || !realPackageRoot) {
    return false;
  }
  return trustedBundledPluginRootsForPackageRoot(params.packageRoot)
    .map((trustedRoot) => safeRealpathSync(trustedRoot))
    .some(
      (trustedRoot) =>
        trustedRoot !== null &&
        isPathInside(realPackageRoot, trustedRoot) &&
        isPathInside(trustedRoot, realPluginRoot),
    );
}

/** A package's native verifier must belong to a distributed plugin, not a nested dependency. */
export function isPackageBundledPluginDirectory(params: {
  rootDir: string;
  packageRoot: string;
}): boolean {
  const directory = safeRealpathSync(params.rootDir);
  return (
    directory !== null &&
    isPluginInPackageBundledRoots(params) &&
    trustedBundledPluginRootsForPackageRoot(params.packageRoot).some(
      (root) => safeRealpathSync(root) === path.dirname(directory),
    )
  );
}

/** Recognizes compiled bundle ownership only; this never confers plugin trust. */
export function isForeignBundledPluginRoot(
  rootDir: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const realRootDir = safeRealpathSync(rootDir);
  if (!realRootDir) {
    return false;
  }
  const extensionsDir = path.dirname(realRootDir);
  const compiledDir = path.dirname(extensionsDir);
  if (
    path.basename(extensionsDir) !== "extensions" ||
    !["dist", "dist-runtime"].includes(path.basename(compiledDir))
  ) {
    // Source extensions remain the documented plugins install --link target.
    return false;
  }
  const packageRoot = path.dirname(compiledDir);
  if (
    resolveOpenClawPackageRootSync({ cwd: packageRoot }) !== packageRoot ||
    !isPluginInPackageBundledRoots({ rootDir: realRootDir, packageRoot })
  ) {
    return false;
  }
  const activeBundledDir = resolveBundledPluginsDir(env);
  const realActiveDir = activeBundledDir ? safeRealpathSync(activeBundledDir) : null;
  if (realActiveDir && isPathInside(realActiveDir, realRootDir)) {
    return false;
  }
  const runningRoots = resolvePackageRootsForBundledPlugins();
  // Unknown roots (e.g. compiled sibling layouts) cannot establish foreign ownership.
  return (
    runningRoots.length > 0 &&
    !runningRoots.some((runningRoot) =>
      isPluginInPackageBundledRoots({ rootDir: realRootDir, packageRoot: runningRoot }),
    )
  );
}

export function resolveBundledDirFromPackageRoot(
  packageRoot: string,
  preference: PluginRuntimeArtifactPreference = "bundled",
): string | undefined {
  const builtExtensionsDir = path.join(packageRoot, "dist", "extensions");
  const runtimeExtensionsDir = path.join(packageRoot, "dist-runtime", "extensions");
  if (isSourceCheckoutRoot(packageRoot)) {
    const sourceExtensionsDir = path.join(packageRoot, "extensions");
    // Runtime execution follows its host graph; candidate/update inspection keeps
    // the packaged default without borrowing the inspecting process's graph.
    const roots =
      preference === "source"
        ? [sourceExtensionsDir]
        : [builtExtensionsDir, runtimeExtensionsDir, sourceExtensionsDir];
    return roots.find(
      (rootDir) =>
        isPluginInPackageBundledRoots({ rootDir, packageRoot }) &&
        hasUsableBundledPluginTree(rootDir),
    );
  }
  return pluginCacheExistsSync(builtExtensionsDir)
    ? [runtimeExtensionsDir, builtExtensionsDir].find((rootDir) =>
        isPluginInPackageBundledRoots({ rootDir, packageRoot }),
      )
    : undefined;
}

function resolveBundledPluginsDirUncached(env: NodeJS.ProcessEnv): string | undefined {
  if (areBundledPluginsDisabled(env)) {
    return resolveDisabledBundledPluginsDir();
  }

  const override = env.OPENCLAW_BUNDLED_PLUGINS_DIR?.trim();
  let rejectedExistingOverride: string | null = null;
  if (override) {
    const resolvedOverride = resolveUserPath(override, env);
    if (pluginCacheExistsSync(resolvedOverride)) {
      if (shouldTrustTestBundledPluginsDirOverride(env)) {
        return path.resolve(resolvedOverride);
      }
      const trustedOverride = resolveTrustedExistingOverride(resolvedOverride);
      if (trustedOverride) {
        return trustedOverride;
      }
      rejectedExistingOverride = resolvedOverride;
    }
  }

  for (const packageRoot of resolvePackageRootsForBundledPlugins(rejectedExistingOverride)) {
    const bundledDir = resolveBundledDirFromPackageRoot(
      packageRoot,
      resolvePluginRuntimeArtifactPreference(),
    );
    if (bundledDir) {
      return bundledDir;
    }
  }

  // bun --compile: ship a sibling bundled plugin tree next to the executable.
  const execDir = path.dirname(process.execPath);
  const siblingBuilt = path.join(execDir, "dist", "extensions");
  if (pluginCacheExistsSync(siblingBuilt)) {
    return siblingBuilt;
  }
  const sibling = path.join(execDir, "extensions");
  if (pluginCacheExistsSync(sibling)) {
    return sibling;
  }

  // npm/dev: walk up from this module to find the bundled plugin tree at the package root.
  try {
    let cursor = path.dirname(fileURLToPath(import.meta.url));
    for (let i = 0; i < 6; i += 1) {
      const candidate = path.join(cursor, "extensions");
      if (pluginCacheExistsSync(candidate)) {
        return candidate;
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        break;
      }
      cursor = parent;
    }
  } catch {
    // ignore
  }

  return undefined;
}

export function resolveBundledPluginsDir(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const disabled = areBundledPluginsDisabled(env);
  const override = disabled ? undefined : env.OPENCLAW_BUNDLED_PLUGINS_DIR?.trim();
  const resolvedOverride = override ? resolveUserPath(override, env) : undefined;
  const trustOverride = shouldTrustTestBundledPluginsDirOverride(env);
  const argv1 = process.argv[1];
  const execPath = process.execPath;
  const cwd = tryProcessCwd();
  const metadata = getPluginCache().metadata;
  const cached = metadata.bundledPluginsDir;
  // Reuse the selected root, not just its filesystem facts. Management scopes and
  // Gateway restart acquire a new owner; config activation retains this inventory.
  if (
    cached &&
    cached.moduleUrl === import.meta.url &&
    cached.disabled === disabled &&
    cached.resolvedOverride === resolvedOverride &&
    cached.trustOverride === trustOverride &&
    cached.argv1 === argv1 &&
    cached.execPath === execPath &&
    cached.cwd === cwd
  ) {
    return cached.value;
  }
  const value = resolveBundledPluginsDirUncached(env);
  metadata.bundledPluginsDir = {
    moduleUrl: import.meta.url,
    disabled,
    resolvedOverride,
    trustOverride,
    argv1,
    execPath,
    cwd,
    value,
  };
  return value;
}
