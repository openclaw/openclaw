import path from "node:path";
import { fileURLToPath } from "node:url";
import { getPluginCache } from "../plugins/plugin-cache.js";
import { openClawRootFs, openClawRootFsSync } from "./openclaw-root.fs.runtime.js";
import { resolvePackageReleaseSlotForRootSync } from "./package-release-slot-path.js";
import { runtimeProcessExternalPackageEntrypoints } from "./runtime-process-manifest.js";

type PackageRootOptions = { cwd?: string; argv1?: string; moduleUrl?: string };

const PNPM_VERSIONED_OPENCLAW_ENTRY_PATTERN =
  /^(.*?)([\\/])node_modules\2\.pnpm\2openclaw@[^\\/]+\2node_modules\2openclaw\2.+$/;

/** Keeps replacement and respawn on pnpm's stable package link. */
export function rewritePnpmVersionedOpenClawEntryPath(entryPath: string): string {
  return entryPath.replace(
    PNPM_VERSIONED_OPENCLAW_ENTRY_PATTERN,
    `$1$2node_modules$2openclaw$2${runtimeProcessExternalPackageEntrypoints.cliLauncher}`,
  );
}

/** Capture an installation path while its link still belongs to the running package. */
export function resolveOpenClawInstallationRootSync(
  runningRoot: string,
  argv1: string | undefined,
): string {
  const launcherRoot = argv1 ? findPackageRootSync(path.dirname(path.resolve(argv1))) : null;
  const pnpmRoot = path.dirname(
    rewritePnpmVersionedOpenClawEntryPath(
      path.join(runningRoot, runtimeProcessExternalPackageEntrypoints.cliLauncher),
    ),
  );
  for (const candidate of [launcherRoot, pnpmRoot]) {
    if (!candidate || candidate === runningRoot) {
      continue;
    }
    try {
      if (
        openClawRootFsSync.realpathSync(candidate) === openClawRootFsSync.realpathSync(runningRoot)
      ) {
        return candidate;
      }
    } catch {
      // A missing or unrelated stable link cannot identify this installation.
    }
  }
  // A start through the bin launcher reaches the release by its real path. The
  // release link names this root only while it still selects this release.
  return resolvePackageReleaseSlotForRootSync(runningRoot) ?? runningRoot;
}

function parsePackageName(raw: string): string | null {
  const parsed = JSON.parse(raw) as { name?: unknown };
  return typeof parsed.name === "string" ? parsed.name : null;
}

async function readPackageName(dir: string, signal?: AbortSignal): Promise<string | null> {
  signal?.throwIfAborted();
  const packageNameCache = getPluginCache().sdk.packageNames;
  const packageJsonPath = path.join(path.resolve(dir), "package.json");
  if (packageNameCache.has(packageJsonPath)) {
    return packageNameCache.get(packageJsonPath) ?? null;
  }
  try {
    const name = parsePackageName(
      await openClawRootFs.readFile(packageJsonPath, { encoding: "utf-8", signal }),
    );
    signal?.throwIfAborted();
    packageNameCache.set(packageJsonPath, name);
    return name;
  } catch {
    // Cancelled discovery is not a cached package miss.
    signal?.throwIfAborted();
    packageNameCache.set(packageJsonPath, null);
    return null;
  }
}

function readPackageNameSync(dir: string): string | null {
  const packageNameCache = getPluginCache().sdk.packageNames;
  const packageJsonPath = path.join(path.resolve(dir), "package.json");
  if (packageNameCache.has(packageJsonPath)) {
    return packageNameCache.get(packageJsonPath) ?? null;
  }
  try {
    const name = parsePackageName(openClawRootFsSync.readFileSync(packageJsonPath, "utf-8"));
    packageNameCache.set(packageJsonPath, name);
    return name;
  } catch {
    packageNameCache.set(packageJsonPath, null);
    return null;
  }
}

async function findPackageRoot(startDir: string, signal?: AbortSignal): Promise<string | null> {
  for (const current of iterAncestorDirs(startDir)) {
    const name = await readPackageName(current, signal);
    if (name === "openclaw") {
      return current;
    }
  }
  return null;
}

function findPackageRootSync(startDir: string): string | null {
  for (const current of iterAncestorDirs(startDir)) {
    const name = readPackageNameSync(current);
    if (name === "openclaw") {
      return current;
    }
  }
  return null;
}

function* iterAncestorDirs(startDir: string): Generator<string> {
  let current = path.resolve(startDir);
  for (let i = 0; i < 12; i += 1) {
    yield current;
    // Never walk above a node_modules boundary: a package.json up there belongs
    // to the workspace that installed the tooling (for example an enclosing
    // checkout hosting a nested git worktree), not to the package owning the
    // running code. Crossing it made nested worktrees resolve the ancestor
    // checkout and load its stale bundled plugin manifests.
    if (path.basename(current) === "node_modules") {
      break;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
}

function candidateDirsFromArgv1(argv1: string): string[] {
  const argv1CandidateCache = getPluginCache().sdk.argvDirectories;
  const cacheKey = path.resolve(argv1);
  const cached = argv1CandidateCache.get(cacheKey);
  if (cached) {
    return [...cached];
  }
  const normalized = cacheKey;
  const candidates: string[] = [];

  // Resolve symlinks for version managers (nvm, fnm, n, Homebrew/Linuxbrew)
  // that create symlinks in bin/ pointing to the real package location. Prefer
  // the target so a launcher nested under another OpenClaw checkout keeps its own package root.
  try {
    const resolved = openClawRootFsSync.realpathSync(normalized);
    if (resolved !== normalized) {
      candidates.push(path.dirname(resolved));
    }
  } catch {
    // realpathSync throws if path doesn't exist; keep original candidates
  }
  candidates.push(path.dirname(normalized));

  const parts = normalized.split(path.sep);
  const binIndex = parts.lastIndexOf(".bin");
  if (binIndex > 0 && parts[binIndex - 1] === "node_modules") {
    const binName = path.basename(normalized);
    const nodeModulesDir = parts.slice(0, binIndex).join(path.sep);
    candidates.push(path.join(nodeModulesDir, binName));
  }
  const deduped = dedupeCandidates(candidates);
  argv1CandidateCache.set(cacheKey, deduped);
  return [...deduped];
}

function preparePackageRootSearch(opts: PackageRootOptions, preserveInventory: boolean) {
  const candidates = buildCandidates(opts);
  const cacheKey = candidates.join("\0");
  const searches = getPluginCache().sdk.packageSearches;
  const cached = searches.get(cacheKey);
  return {
    candidates,
    first: cached?.all ? (cached.all[0] ?? null) : cached?.first,
    complete(first: string | null) {
      // Async discovery may overlap a complete inventory; sync discovery only selects one root.
      searches.set(cacheKey, preserveInventory ? { ...searches.get(cacheKey), first } : { first });
      return first;
    },
  };
}

export async function resolveOpenClawPackageRoot(
  opts: PackageRootOptions & { signal?: AbortSignal },
): Promise<string | null> {
  opts.signal?.throwIfAborted();
  const search = preparePackageRootSearch(opts, true);
  if (search.first !== undefined) {
    return search.first;
  }
  for (const candidate of search.candidates) {
    const found = await findPackageRoot(candidate, opts.signal);
    if (found) {
      return search.complete(found);
    }
  }
  return search.complete(null);
}

// Every distinct OpenClaw package root among the runtime hints, in candidate order (symlinked
// launcher via realpath first, then cwd). Callers that need a specific file under the root must
// pick the first root that actually contains it: an installed package root can resolve first but
// omit files the npm allowlist drops (e.g. scripts/), so stopping at root[0] would skip a valid
// source-checkout cwd that still has them. This inventories name-matching roots, not trusted
// executable sources. Execution callers should select their owning package root first.
export function resolveOpenClawPackageRootsSync(opts: PackageRootOptions): string[] {
  const candidates = buildCandidates(opts);
  const cacheKey = candidates.join("\0");
  const searches = getPluginCache().sdk.packageSearches;
  const cached = searches.get(cacheKey)?.all;
  if (cached) {
    return [...cached];
  }
  const seen = new Set<string>();
  const roots: string[] = [];
  for (const candidate of candidates) {
    const found = findPackageRootSync(candidate);
    if (found && !seen.has(found)) {
      seen.add(found);
      roots.push(found);
    }
  }
  searches.set(cacheKey, { all: roots });
  return [...roots];
}

export function resolveOpenClawPackageRootSync(opts: PackageRootOptions): string | null {
  const search = preparePackageRootSearch(opts, false);
  if (search.first !== undefined) {
    return search.first;
  }
  for (const candidate of search.candidates) {
    const found = findPackageRootSync(candidate);
    if (found) {
      return search.complete(found);
    }
  }
  return search.complete(null);
}

function buildCandidates(opts: PackageRootOptions): string[] {
  const candidates: string[] = [];

  if (opts.moduleUrl) {
    try {
      candidates.push(path.dirname(fileURLToPath(opts.moduleUrl)));
    } catch {
      // Ignore invalid file:// URLs and keep other package-root hints.
    }
  }
  if (opts.argv1) {
    candidates.push(...candidateDirsFromArgv1(opts.argv1));
  }
  if (opts.cwd) {
    candidates.push(opts.cwd);
  }

  return dedupeCandidates(candidates);
}

function dedupeCandidates(candidates: readonly string[]): string[] {
  return [...new Set(candidates.map((candidate) => path.resolve(candidate)))];
}
