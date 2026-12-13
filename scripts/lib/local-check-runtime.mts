// Applies resource policy for expensive local and CI check commands.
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
// Native compilers ship their platform binary behind the package's own getExePath.
// tsgo retains declaration emit and Go profiling; tsrs is the default type checker.
export const NATIVE_COMPILER_PACKAGES = new Map([
  ["tsgo", "typescript"],
  ["tsrs", "tsrs"],
]);
// tsrs publishes no Windows or Intel macOS binary yet; those hosts keep type checking with tsgo.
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

/** Return whether local check safeguards are enabled for an environment. */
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
  // Omitted capacity is a physical-only caller; null means discovery was unresolved.
  // A known ancestor ceiling, or unknown ownership, must not select a roomy workload.
  return Math.min(
    resources.totalMemoryBytes,
    resources.memoryCapacityBytes === undefined
      ? resources.totalMemoryBytes
      : (resources.memoryCapacityBytes ?? 0),
  );
}

// Small CI runners share one constraint check for shard concurrency and Go memory policy.
export function isConstrainedCiCheckHost(hostResources: Resources) {
  return !(
    resolveCheckMemoryCapacityBytes(hostResources) >= CI_PARALLEL_MIN_MEMORY_BYTES &&
    hostResources.logicalCpuCount >= CI_PARALLEL_MIN_CPUS
  );
}

/** Ensure local check runs opt into safeguard environment outside CI. */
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
  // Cache lexical membership; assert still resolves the current filesystem path each time.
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
  // Runtimes differ on whether realpath preserves a case-only symlink target.
  // Translate only declared checkout spellings; never canonicalize outside candidates into scope.
  const resolve = (file: string) => {
    // Drive-relative paths can depend on the current directory on Windows.
    const cacheable = path.isAbsolute(file) || !/^[a-z]:/iu.test(file);
    const cached = cacheable ? resolvedPaths.get(file) : undefined;
    if (cached !== undefined) {
      return cached;
    }
    const absolute = path.resolve(declared, file);
    const prefix = prefixes.find((candidate) => withinRoot(candidate, absolute));
    const resolved = prefix ? path.resolve(root, path.relative(prefix, absolute)) : absolute;
    // Watch builds can retain this boundary; cache lexical results, never filesystem checks.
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
      // Generated declaration IDs do not exist yet, but their source directory does.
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

/**
 * Select tsrs by default, retaining tsgo for unsupported platforms and Go profiling.
 * OPENCLAW_TYPECHECKER=tsgo forces the tsgo fallback (full release validation
 * uses it to re-check the release with tsgo).
 */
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

// TypeScript prefixes a Windows compiler path of 248+ characters with \\?\, and the compiler
// then cannot find its own files. Git releases build under the profile folder, so a long user
// name reaches that length; a junction in the temp folder gives the same compiler a short path.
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

/** Resolve a repo tool from this worktree or the primary checkout's installed toolchain. */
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
    // Resolve this checkout's native compiler independently of the ambient bin links.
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

  // Linked worktrees share the primary checkout's .git directory. Its parent
  // owns the installed toolchain that dependency-less worktrees can reuse.
  const primaryPath = path.join(path.dirname(commonDir), "node_modules", ".bin", toolName);
  return fileExists(primaryPath) ? primaryPath : localPath;
}

/** Link explicitly provisioned dependencies for hydration or relocated declarations. */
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
    // Keep existing checkout dependencies locally owned; only absent modules
    // reuse the selected installed toolchain, without reconciling dependencies.
    symlink(modulesDir, localNodeModules, platform === "win32" ? "junction" : "dir");
  } catch (error) {
    // Another local runner may have installed the same stable link concurrently.
    if (!fileExists(localNodeModules)) {
      throw error;
    }
  }
  return localNodeModules;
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

/** Apply the shared memory and scheduler limits for Go-backed check helpers. */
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

/** Apply local tsgo defaults for declaration skipping, caching, throttling, and profiling. */
export function applyLocalTsgoPolicy(
  args: string[],
  env: Env,
  hostResources: Resources,
  project?: string,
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
  const coreTsrs =
    project === "tsconfig.core.json" &&
    resolveTypeCheckTool(process.platform, process.arch, nextEnv, nextArgs) === "tsrs";
  if (
    shouldThrottleLocalChecks(
      nextEnv,
      hostResources,
      "auto",
      coreTsrs ? CI_PARALLEL_MIN_MEMORY_BYTES : DEFAULT_FAST_LOCAL_CHECK_MIN_MEMORY_BYTES,
    ) ||
    (isCiLikeEnv(nextEnv) && isConstrainedCiCheckHost(hostResources))
  ) {
    insertBeforeSeparator(nextArgs, "--singleThreaded");
    insertBeforeSeparator(nextArgs, "--checkers", "1");
    applyThrottledGoRuntimeEnv(nextEnv, hostResources);
  }

  return { env: nextEnv, args: nextArgs };
}

/** Apply oxlint defaults for type-aware checking and throttled worker settings. */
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
  const extensionShard = option("--tsconfig") === "extensions/tsconfig.json";
  const balancedCiShard =
    isCiLikeEnv(nextEnv) &&
    !isLocalCheckEnabled(nextEnv) &&
    isConstrainedCiCheckHost(hostResources) &&
    nextEnv.OPENCLAW_OXLINT_BATCH_CONCURRENCY === "1" &&
    nextEnv.OPENCLAW_OXLINT_BOUNDED_SHARD_ARGS === JSON.stringify(args) &&
    hostResources.platform === "linux" &&
    hostResources.logicalCpuCount >= 4 &&
    hostResources.memoryCapacityBytes != null &&
    resolveCheckMemoryCapacityBytes(hostResources) >= 15 * GIB &&
    (hostResources.memoryLimitBytes ?? 0) >= (extensionShard ? 10 : 14) * GIB &&
    ["config/tsconfig/oxlint.core.json", "extensions/tsconfig.json"].includes(
      option("--tsconfig") ?? "",
    ) &&
    ((!hasFlag(nextArgs, "--threads") && threads === undefined) ||
      threads === "1" ||
      threads === "2");
  if (balancedCiShard) {
    // The batch owner admits only bounded targets and one checker child.
    // A 3-GiB Go target repeatedly collects a larger live graph; keep one child
    // and give its compiler four CPUs instead of duplicating it in parallel.
    if (!hasFlag(nextArgs, "--threads")) {
      insertBeforeSeparator(nextArgs, "--threads=2");
    }
    nextEnv.GOMAXPROCS ||= "4";
    nextEnv.GOGC ||= "100";
    nextEnv.GOMEMLIMIT ||= "8GiB";
  } else if (
    shouldThrottleLocalChecks(nextEnv, hostResources) ||
    (isCiLikeEnv(nextEnv) && isConstrainedCiCheckHost(hostResources))
  ) {
    if (!hasFlag(nextArgs, "--threads")) {
      insertBeforeSeparator(nextArgs, "--threads=1");
    }
    // Oxlint's thread flag does not govern the Go tsgolint helper.
    applyThrottledGoRuntimeEnv(nextEnv, hostResources);
  }

  return { env: nextEnv, args: nextArgs };
}

function shouldThrottleLocalChecks(
  env: Env,
  hostResources: Resources | undefined,
  defaultMode: LocalCheckMode = "throttled",
  minimumMemoryBytes = DEFAULT_FAST_LOCAL_CHECK_MIN_MEMORY_BYTES,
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
    resolvedHostResources.logicalCpuCount < DEFAULT_FAST_LOCAL_CHECK_MIN_CPUS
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
