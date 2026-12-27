import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const GIB = 1024 ** 3;
const DEFAULT_LOCAL_GO_GC = "30";
const DEFAULT_LOCAL_GO_MAX_PROCS = 2;
const DEFAULT_LOCAL_GO_MEMORY_LIMIT = "3GiB";
const DEFAULT_LOCAL_TSGO_BUILD_INFO_FILE = ".artifacts/tsgo-cache/root.tsbuildinfo";
const DEFAULT_FAST_LOCAL_CHECK_MIN_MEMORY_BYTES = 48 * GIB;
const DEFAULT_FAST_LOCAL_CHECK_MIN_CPUS = 12;
const CI_PARALLEL_MIN_CPUS = 8;
const DECLARATION_PATH_CACHE_LIMIT = 16_384;
export const NATIVE_COMPILER_PACKAGES = new Map([
  ["tsgo", "typescript"],
  ["tsrs", "tsrs"],
]);
const TSRS_PLATFORMS = new Set(["darwin-arm64", "linux-arm64", "linux-x64"]);
export const CI_PARALLEL_MIN_MEMORY_BYTES = 24 * GIB;

const EXCLUSIVE_CI_TEST_CONFIGS = new Set([
  "vitest.config.ts",
  "test/vitest/vitest.config.ts",
  "test/vitest/vitest.full-agentic.config.ts",
  "test/vitest/vitest.gateway.config.ts",
  "test/vitest/vitest.gateway-core.config.ts",
  "test/vitest/vitest.gateway-database-workers.config.ts",
  "test/vitest/vitest.gateway-methods.config.ts",
  "test/vitest/vitest.gateway-methods-isolated.config.ts",
  "test/vitest/vitest.gateway-server.config.ts",
  "test/vitest/vitest.gateway-server-isolated.config.ts",
]);

export function isExclusiveCiTestConfig(config: string): boolean {
  return EXCLUSIVE_CI_TEST_CONFIGS.has(config);
}

type Env = NodeJS.ProcessEnv;
type Resources = {
  logicalCpuCount: number;
  totalMemoryBytes: number;
  memoryCapacityBytes?: number | null;
  memoryLimitBytes?: number | null;
  platform?: NodeJS.Platform;
};

type LocalCheckMode = "auto" | "full" | "throttled";
type RepoToolOptions = {
  cwd?: string;
  fileExists?: (candidate: string) => boolean;
  resolveCommonDir?: (cwd: string) => string | null;
};
type NodeModulesLinkOptions = Pick<RepoToolOptions, "cwd" | "fileExists"> & {
  symlink?: typeof fs.symlinkSync;
  platform?: NodeJS.Platform;
};

export function isLocalCheckEnabled(env: Env) {
  const raw = env.OPENCLAW_LOCAL_CHECK?.trim().toLowerCase();
  return raw !== "0" && raw !== "false";
}

function isCiLikeEnv(env: Env = process.env) {
  return env.CI === "true" || env.GITHUB_ACTIONS === "true";
}

export function resolveCheckMemoryCapacityBytes(
  resources: Pick<Resources, "totalMemoryBytes" | "memoryCapacityBytes">,
) {
  return Math.min(
    resources.totalMemoryBytes,
    resources.memoryCapacityBytes === undefined
      ? resources.totalMemoryBytes
      : (resources.memoryCapacityBytes ?? 0),
  );
}

export function isConstrainedCiCheckHost(hostResources: Resources) {
  return !(
    resolveCheckMemoryCapacityBytes(hostResources) >= CI_PARALLEL_MIN_MEMORY_BYTES &&
    hostResources.logicalCpuCount >= CI_PARALLEL_MIN_CPUS
  );
}

export function resolveLocalCheckEnv(env: Env = process.env) {
  if (isCiLikeEnv(env) || isLocalCheckEnabled(env)) {
    return env;
  }

  return {
    ...env,
    OPENCLAW_LOCAL_CHECK: "1",
  };
}

const withinRoot = (root: string, file: string) => {
  const relative = path.relative(root, file);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};

export function createDeclarationInputBoundary(cwd: string) {
  const declared = path.resolve(cwd);
  const prefixes = [declared];
  if (fs.lstatSync(declared).isSymbolicLink()) {
    prefixes.push(path.resolve(path.dirname(declared), fs.readlinkSync(declared)));
  }
  prefixes.push(fs.realpathSync(declared));
  const root = fs.realpathSync.native(declared);
  const resolvedPaths = new Map<string, string>();
  const containedPaths = new Map<string, boolean>();
  const contains = (absolute: string) => {
    const cached = containedPaths.get(absolute);
    if (cached !== undefined) {
      return cached;
    }
    const contained = withinRoot(root, absolute);
    if (containedPaths.size < DECLARATION_PATH_CACHE_LIMIT) {
      containedPaths.set(absolute, contained);
    }
    return contained;
  };
  const resolve = (file: string) => {
    const cacheable = path.isAbsolute(file) || !/^[a-z]:/iu.test(file);
    const cached = cacheable ? resolvedPaths.get(file) : undefined;
    if (cached !== undefined) {
      return cached;
    }
    const absolute = path.resolve(declared, file);
    const prefix = prefixes.find((candidate) => withinRoot(candidate, absolute));
    const resolved = prefix ? path.resolve(root, path.relative(prefix, absolute)) : absolute;
    if (cacheable && resolvedPaths.size < DECLARATION_PATH_CACHE_LIMIT) {
      resolvedPaths.set(file, resolved);
    }
    return resolved;
  };
  return {
    root,
    resolve,
    assert(file: string) {
      const absolute = resolve(file);
      let existing = absolute;
      while (!fs.existsSync(existing) && path.dirname(existing) !== existing) {
        existing = path.dirname(existing);
      }
      const real = fs.realpathSync.native(existing);
      if (!contains(absolute) || !contains(real)) {
        const diagnosis = `Keep declaration dependencies and compiler files physically inside ${root}; shared installs and external symlinks are unsupported. Inspect the reported path and dependency links; this error alone does not establish a missing or undeclared dependency.`;
        throw new Error(`Declaration input escapes checkout: ${absolute} -> ${real}. ${diagnosis}`);
      }
      return absolute;
    },
  };
}

export function resolveTypeCheckTool(
  platform = process.platform,
  arch = process.arch,
  env: NodeJS.ProcessEnv = process.env,
  args: readonly string[] = [],
) {
  const requested = env.OPENCLAW_TYPECHECKER?.trim() || undefined;
  const supportsTsrs = TSRS_PLATFORMS.has(`${platform}-${arch}`);
  const goProfiling = hasFlag(args, "--pprofDir");
  if (requested !== undefined && requested !== "tsrs" && requested !== "tsgo") {
    throw new Error(`OPENCLAW_TYPECHECKER must be tsrs or tsgo; got ${JSON.stringify(requested)}.`);
  }
  if (requested === "tsgo" || (requested === undefined && (!supportsTsrs || goProfiling))) {
    return "tsgo";
  }
  if (!supportsTsrs) {
    throw new Error(
      `tsrs has no binary for ${platform}-${arch}; unset OPENCLAW_TYPECHECKER to use tsgo.`,
    );
  }
  if (goProfiling) {
    throw new Error(
      "tsrs does not support --pprofDir; set OPENCLAW_TYPECHECKER=tsgo or unset it for Go profiling.",
    );
  }
  return "tsrs";
}

const launchableCompilerPaths = new Map<string, string>();

export function launchableCompilerPath(executable: string) {
  if (!executable.startsWith("\\\\?\\")) {
    return executable;
  }
  let shortPath = launchableCompilerPaths.get(executable);
  if (!shortPath) {
    const link = path.join(
      os.tmpdir(),
      `openclaw-tsc-${process.pid}-${launchableCompilerPaths.size}`,
    );
    fs.rmSync(link, { force: true });
    fs.symlinkSync(path.dirname(executable.slice(4)), link, "junction");
    process.once("exit", () => fs.rmSync(link, { force: true }));
    shortPath = path.join(link, path.basename(executable));
    launchableCompilerPaths.set(executable, shortPath);
  }
  return shortPath;
}

export function resolveRepoToolBinPath(
  toolName: string,
  {
    cwd = process.cwd(),
    fileExists = fs.existsSync,
    resolveCommonDir = resolveGitCommonDir,
  }: RepoToolOptions = {},
) {
  const nativePackage = NATIVE_COMPILER_PACKAGES.get(toolName);
  if (nativePackage) {
    const require = createRequire(import.meta.url);
    const inputs = createDeclarationInputBoundary(cwd);
    const fromCheckout = createRequire(path.join(inputs.root, "package.json"));
    const nativeRoot = path.dirname(
      inputs.assert(fromCheckout.resolve(`${nativePackage}/package.json`)),
    );
    const getExePath: { default: () => string } = require(
      inputs.assert(path.join(nativeRoot, "lib/getExePath.js")),
    );
    const executable = getExePath.default();
    inputs.assert(fileURLToPath(pathToFileURL(executable)));
    return launchableCompilerPath(executable);
  }
  const localPath = path.resolve(cwd, "node_modules", ".bin", toolName);
  if (fileExists(localPath)) {
    return localPath;
  }

  const commonDir = resolveCommonDir(cwd);
  if (!commonDir || path.basename(commonDir) !== ".git") {
    return localPath;
  }

  const primaryPath = path.join(path.dirname(commonDir), "node_modules", ".bin", toolName);
  return fileExists(primaryPath) ? primaryPath : localPath;
}

export function ensureRepoNodeModulesLink(
  modulesDir: string,
  {
    cwd = process.cwd(),
    fileExists = fs.existsSync,
    symlink = fs.symlinkSync,
    platform = process.platform,
  }: NodeModulesLinkOptions = {},
) {
  const localNodeModules = path.resolve(cwd, "node_modules");
  if (fileExists(localNodeModules)) {
    return localNodeModules;
  }
  if (!fileExists(modulesDir)) {
    return null;
  }
  try {
    symlink(modulesDir, localNodeModules, platform === "win32" ? "junction" : "dir");
  } catch (error) {
    if (!fileExists(localNodeModules)) {
      throw error;
    }
  }
  return localNodeModules;
}

export function resolveConfiguredModulesDir(checkoutRoot: string): string | undefined {
  const modulesDir =
    (process.env.PNPM_CONFIG_MODULES_DIR ?? process.env.pnpm_config_modules_dir) ||
    process.env.npm_config_modules_dir;
  return modulesDir ? path.resolve(checkoutRoot, modulesDir) : undefined;
}

export function resolveTsxImport(checkoutRoot: string): string {
  const localModulesDir = path.resolve(checkoutRoot, "node_modules");
  const configuredModulesDir = resolveConfiguredModulesDir(checkoutRoot);
  const candidates = configuredModulesDir
    ? [configuredModulesDir, localModulesDir]
    : [localModulesDir];
  for (const selectedModulesDir of candidates) {
    const tsxManifest = path.join(selectedModulesDir, "tsx", "package.json");
    if (!fs.existsSync(tsxManifest)) {
      continue;
    }
    const require = createRequire(tsxManifest);
    const importUrl = pathToFileURL(require.resolve("tsx/esm")).href;
    if (selectedModulesDir === configuredModulesDir) {
      ensureRepoNodeModulesLink(selectedModulesDir, { cwd: checkoutRoot });
    }
    return importUrl;
  }
  throw new Error(
    `Repository dependencies are missing from ${localModulesDir}. Run pnpm install --frozen-lockfile in an independently owned checkout.`,
  );
}

function hasFlag(args: readonly string[], name: string) {
  return args.some((arg) => arg === name || arg.startsWith(`${name}=`));
}

function hasOxlintFormatArg(args: string[]) {
  return args.some(
    (arg) =>
      arg === "--format" ||
      arg.startsWith("--format=") ||
      arg === "-f" ||
      arg.startsWith("-f=") ||
      (arg.startsWith("-f") && arg.length > 2),
  );
}

function applyThrottledGoRuntimeEnv(env: Env, hostResources: Resources) {
  if (!env.GOMAXPROCS) {
    env.GOMAXPROCS = String(
      Math.min(DEFAULT_LOCAL_GO_MAX_PROCS, Math.max(1, hostResources.logicalCpuCount)),
    );
  }
  if (!env.GOGC) {
    env.GOGC = DEFAULT_LOCAL_GO_GC;
  }
  if (!env.GOMEMLIMIT) {
    env.GOMEMLIMIT = DEFAULT_LOCAL_GO_MEMORY_LIMIT;
  }
}

export function applyLocalTsgoPolicy(
  args: string[],
  env: Env,
  hostResources: Resources,
  boundedProject?: "core" | "extensions" | "test",
) {
  const nextEnv = { ...env };
  const nextArgs = [...args];
  const defaultProjectRun = nextArgs.length === 0;

  if (!hasFlag(nextArgs, "--declaration") && !nextArgs.includes("-d")) {
    insertBeforeSeparator(nextArgs, "--declaration", "false");
  }

  const localCheckEnabled = isLocalCheckEnabled(nextEnv);
  if (localCheckEnabled && defaultProjectRun) {
    insertBeforeSeparator(nextArgs, "--incremental");
    insertBeforeSeparator(
      nextArgs,
      "--tsBuildInfoFile",
      nextEnv.OPENCLAW_TSGO_BUILD_INFO_FILE ?? DEFAULT_LOCAL_TSGO_BUILD_INFO_FILE,
    );
  }

  if (localCheckEnabled && nextEnv.OPENCLAW_TSGO_PPROF_DIR && !hasFlag(nextArgs, "--pprofDir")) {
    insertBeforeSeparator(nextArgs, "--pprofDir", nextEnv.OPENCLAW_TSGO_PPROF_DIR);
  }
  const boundedTsrs =
    boundedProject !== undefined &&
    resolveTypeCheckTool(process.platform, process.arch, nextEnv, nextArgs) === "tsrs";
  // The extension and test capacity probes only qualify the Rust checker.
  // Keep the existing host-based limits for their Go and profiling paths.
  const checkResources =
    boundedProject !== undefined && boundedProject !== "core" && !boundedTsrs
      ? { ...hostResources, memoryCapacityBytes: undefined }
      : hostResources;
  if (
    shouldThrottleLocalChecks(
      nextEnv,
      checkResources,
      "auto",
      boundedTsrs ? CI_PARALLEL_MIN_MEMORY_BYTES : DEFAULT_FAST_LOCAL_CHECK_MIN_MEMORY_BYTES,
      boundedProject === "test" && boundedTsrs
        ? CI_PARALLEL_MIN_CPUS
        : DEFAULT_FAST_LOCAL_CHECK_MIN_CPUS,
    ) ||
    (isCiLikeEnv(nextEnv) && isConstrainedCiCheckHost(checkResources))
  ) {
    insertBeforeSeparator(nextArgs, "--singleThreaded");
    insertBeforeSeparator(nextArgs, "--checkers", "1");
    applyThrottledGoRuntimeEnv(nextEnv, checkResources);
  }

  return { env: nextEnv, args: nextArgs };
}

export function applyLocalOxlintPolicy(args: string[], env: Env, hostResources: Resources) {
  const nextEnv = { ...env };
  const nextArgs = [...args];

  insertBeforeSeparator(nextArgs, "--type-aware");
  insertBeforeSeparator(nextArgs, "--tsconfig", "config/tsconfig/oxlint.json");
  if (
    !hasFlag(nextArgs, "--report-unused-disable-directives") &&
    !hasFlag(nextArgs, "--report-unused-disable-directives-severity")
  ) {
    insertBeforeSeparator(nextArgs, "--report-unused-disable-directives-severity", "error");
  }
  if (nextEnv.GITHUB_ACTIONS === "true" && !hasOxlintFormatArg(nextArgs)) {
    insertBeforeSeparator(nextArgs, "--format", "stylish");
  }

  const options = nextArgs.slice(0, nextArgs.includes("--") ? nextArgs.indexOf("--") : undefined);
  const option = (name: string) => {
    const index = options.findIndex((arg) => arg === name || arg.startsWith(`${name}=`));
    return index < 0 ? undefined : (options[index]!.split("=")[1] ?? options[index + 1]);
  };
  const threads = option("--threads");
  const tsconfig = option("--tsconfig");
  const extensionShard = tsconfig === "extensions/tsconfig.json";
  const ci = isCiLikeEnv(nextEnv);
  const constrainedCiHost = ci && isConstrainedCiCheckHost(hostResources);
  const balancedCiShard =
    constrainedCiHost &&
    !isLocalCheckEnabled(nextEnv) &&
    nextEnv.OPENCLAW_OXLINT_BATCH_CONCURRENCY === "1" &&
    nextEnv.OPENCLAW_OXLINT_BOUNDED_SHARD_ARGS === JSON.stringify(args) &&
    hostResources.platform === "linux" &&
    hostResources.logicalCpuCount >= 4 &&
    hostResources.memoryCapacityBytes != null &&
    resolveCheckMemoryCapacityBytes(hostResources) >= 15 * GIB &&
    (hostResources.memoryLimitBytes ?? 0) >= (extensionShard ? 10 : 14) * GIB &&
    (tsconfig === "config/tsconfig/oxlint.core.json" || extensionShard) &&
    ((!hasFlag(nextArgs, "--threads") && threads === undefined) ||
      threads === "1" ||
      threads === "2");
  const roomyNpmCoreShard =
    ci &&
    !constrainedCiHost &&
    !isLocalCheckEnabled(nextEnv) &&
    nextEnv.OPENCLAW_OXLINT_NPM_PREFLIGHT_CORE === "1" &&
    nextEnv.OPENCLAW_OXLINT_BATCH_CONCURRENCY === "1" &&
    tsconfig === "config/tsconfig/oxlint.core.json";
  if (balancedCiShard || roomyNpmCoreShard) {
    if (!hasFlag(nextArgs, "--threads")) {
      insertBeforeSeparator(nextArgs, "--threads=2");
    }
    nextEnv.GOMAXPROCS ||= "4";
    if (balancedCiShard) {
      nextEnv.GOGC ||= "100";
    }
    nextEnv.GOMEMLIMIT ||= "8GiB";
  } else if (shouldThrottleLocalChecks(nextEnv, hostResources) || constrainedCiHost) {
    if (!hasFlag(nextArgs, "--threads")) {
      insertBeforeSeparator(nextArgs, "--threads=1");
    }
    applyThrottledGoRuntimeEnv(nextEnv, hostResources);
  }

  return { env: nextEnv, args: nextArgs };
}

function shouldThrottleLocalChecks(
  env: Env,
  hostResources: Resources | undefined,
  defaultMode: LocalCheckMode = "throttled",
  minimumMemoryBytes = DEFAULT_FAST_LOCAL_CHECK_MIN_MEMORY_BYTES,
  minimumCpuCount = DEFAULT_FAST_LOCAL_CHECK_MIN_CPUS,
) {
  if (!isLocalCheckEnabled(env)) {
    return false;
  }

  const mode = readLocalCheckMode(env, defaultMode);
  if (mode === "throttled") {
    return true;
  }
  if (mode === "full") {
    return false;
  }

  const resolvedHostResources = resolveHostResources(hostResources);
  return (
    resolveCheckMemoryCapacityBytes(resolvedHostResources) < minimumMemoryBytes ||
    resolvedHostResources.logicalCpuCount < minimumCpuCount
  );
}

function resolveGitCommonDir(cwd: string) {
  const result = spawnSync("git", ["rev-parse", "--git-common-dir"], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });

  if (result.status === 0) {
    const raw = result.stdout.trim();
    if (raw.length > 0) {
      return path.resolve(cwd, raw);
    }
  }

  return path.join(cwd, ".git");
}

function insertBeforeSeparator(args: string[], ...items: [string, ...string[]]) {
  if (hasFlag(args, items[0])) {
    return;
  }

  const separatorIndex = args.indexOf("--");
  const insertIndex = separatorIndex === -1 ? args.length : separatorIndex;
  args.splice(insertIndex, 0, ...items);
}

function readLocalCheckMode(env: Env, defaultMode: LocalCheckMode) {
  const raw = env.OPENCLAW_LOCAL_CHECK_MODE?.trim().toLowerCase();
  if (raw === "throttled" || raw === "low-memory") {
    return "throttled";
  }
  if (raw === "full" || raw === "fast") {
    return "full";
  }
  return defaultMode;
}

function resolveHostResources(hostResources: Resources | undefined) {
  if (hostResources) {
    return hostResources;
  }

  return {
    totalMemoryBytes: os.totalmem(),
    logicalCpuCount:
      typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus().length,
  };
}
