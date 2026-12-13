import path from "node:path";
import { isLegacyAuditMigrationBackupPath } from "./backup-audit-paths.js";

// These live-mutation paths are transient or have durable equivalents in state;
// archiving their changing bytes would race the size captured by the tar header.
const CHROMIUM_SINGLETON_FILES = new Set(["SingletonCookie", "SingletonLock", "SingletonSocket"]);
// Chromium regenerates these disk caches on launch; archiving them bloats the backup
// and the SQLite header probe with tens of thousands of dispensable files (issue #217300).
//
// Matched at the one position where the name is unambiguous: `<user-data>/<profile>/<cache>`.
// OpenClaw launches the managed browser with `--user-data-dir=<state>/browser/<name>/user-data`
// and never sets `--profile-directory`, so the profile directory is Chromium's own and every
// one of these names directly inside it is a cache. The same names one level higher are
// ambiguous: `browser.extraArgs` is forwarded, and Chromium accepts any `--profile-directory`
// value, so `user-data/Cache` can be an operator's profile whose bookmarks, preferences, and
// offline app data must survive a verified backup. Those roots stay archived, as does any
// cache-named directory nested deeper (`<profile>/Extensions/<id>/Cache`).
//
// Every name here is one Chromium writes inside a profile directory. `ShaderCache` and
// `GrShaderCache` are deliberately absent: Chromium creates those process-wide, directly
// under `user-data/`, which is exactly the ambiguous position above, so they stay archived.
//
// `Service Worker/CacheStorage` is deliberately absent: it backs the Cache API, so an
// application's offline response has no other copy and must stay in the archive.
// `WebStorage/<bucket>/CacheStorage` stays too.
const CHROMIUM_PROFILE_CACHE_DIRECTORIES = new Set([
  "Cache",
  "Code Cache",
  "GPUCache",
  "DawnWebGPUCache",
  "DawnGraphiteCache",
]);
const VOLATILE_DIRECTORY_RULES = [
  // Older installs keep the obsolete Control UI cache until Doctor removes it.
  [["sandbox/skills-workspaces", "cache/control-ui-assets", "tmp/plugin-captures"], undefined],
  [
    ["sessions", "cron/runs", "logs"],
    [".jsonl", ".log"],
  ],
  [
    ["delivery-queue", "session-delivery-queue"],
    [".json", ".delivered", ".tmp"],
  ],
] as const;
const SQLITE_MEMORY_TRANSIENT_PATH_PATTERN =
  /(?:^|\/)(?:[^/]+\.sqlite\.(?:generation-(?:lock|writer)|reindex-lock)\.sqlite|[^/]+\.sqlite\.(?:backup|memory-reindex|tmp)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:-wal|-shm|-journal)?$/iu;

function normalizePosix(input: string): string {
  if (!input) {
    return input;
  }
  // Swap Windows-style separators, then collapse `.`/`..` segments so ancestry
  // checks cannot be bypassed by a path that traverses out of the anchor.
  return path.posix.normalize(input.replaceAll("\\", "/"));
}

function isUnder(childPosix: string, parentPosix: string): boolean {
  if (!parentPosix) {
    return false;
  }
  const p = parentPosix.endsWith("/") ? parentPosix : `${parentPosix}/`;
  return childPosix === parentPosix || childPosix.startsWith(p);
}

function hasExtension(filePosix: string, extensions: readonly string[]): boolean {
  const ext = path.posix.extname(filePosix).toLowerCase();
  return extensions.includes(ext);
}

/** Transient names apply to every selected backup root, not just OpenClaw state. */
export function isTransientBackupPath(filePath: string): boolean {
  return /.+\.(?:sock$|pid$|tmp(?:\.|$))/iu.test(path.posix.basename(normalizePosix(filePath)));
}

export function isTransientSqliteBackupPath(filePath: string): boolean {
  const normalizedPath = normalizePosix(filePath);
  return SQLITE_MEMORY_TRANSIENT_PATH_PATTERN.test(normalizedPath);
}

function relativePathParts(filePosix: string, root: string): string[] {
  return isUnder(filePosix, root)
    ? path.posix.relative(root, filePosix).split("/").filter(Boolean)
    : [];
}

/** The Chromium data root a forwarded `--user-data-dir` switch would select. */
type ChromiumUserDataDirOverride =
  | { kind: "none" }
  | { kind: "absolute"; path: string }
  | { kind: "indeterminate" };

/**
 * Resolves the `--user-data-dir` switch Chromium would honor. The managed launcher
 * appends `browser.extraArgs` after its own flag and Chromium keeps the last one, so a
 * forwarded switch can relocate the browser's data root anywhere — including onto or
 * below a cache position this filter would otherwise prune. A relative or empty value
 * resolves against a working directory the backup cannot see, so it stays inconclusive.
 */
function resolveChromiumUserDataDirOverride(
  extraArgs: readonly string[],
): ChromiumUserDataDirOverride {
  let value: string | undefined;
  for (let index = 0; index < extraArgs.length; index += 1) {
    const arg = extraArgs[index] ?? "";
    if (arg === "--user-data-dir") {
      const next = extraArgs[index + 1];
      if (next !== undefined && !next.startsWith("-")) {
        value = next;
        index += 1;
      } else {
        value = "";
      }
      continue;
    }
    if (arg.startsWith("--user-data-dir=")) {
      value = arg.slice("--user-data-dir=".length);
    }
  }
  if (value === undefined) {
    return { kind: "none" };
  }
  return resolveUserDataDirValue(value);
}

/** Normalizes the switch value so trailing separators cannot defeat a root comparison. */
function resolveUserDataDirValue(value: string): ChromiumUserDataDirOverride {
  const trimmed = value.trim();
  if (!trimmed || !path.isAbsolute(trimmed)) {
    return { kind: "indeterminate" };
  }
  const normalized = normalizePosix(trimmed).replace(/(?<!^)\/+$/u, "");
  return { kind: "absolute", path: normalized || "/" };
}

export type ChromiumCacheMatch = Readonly<{
  /** The `<user-data>/<profileDir>/<cache>` directory that contains the path. */
  root: string;
  /**
   * Whether the tree may be omitted. A cache position is only disposable while the
   * browser's effective data root sits outside it; everything beneath a real user-data
   * root is durable, and an inconclusive switch is not evidence that a directory is.
   */
  prunable: boolean;
}>;

/** Recognizes the cache position inside one state directory; see the layout note above. */
function matchChromiumCachePathInState(
  filePosix: string,
  stateDirPosix: string,
  extraArgs: readonly string[] | undefined,
): ChromiumCacheMatch | null {
  const browserParts = relativePathParts(filePosix, path.posix.join(stateDirPosix, "browser"));
  // [profileName, "user-data", profileDir, cache, ...rest]
  if (browserParts[1] !== "user-data" || browserParts.length < 4) {
    return null;
  }
  const cacheDirectory = browserParts[3];
  if (!cacheDirectory || !CHROMIUM_PROFILE_CACHE_DIRECTORIES.has(cacheDirectory)) {
    return null;
  }
  const defaultUserDataRoot = path.posix.join(
    stateDirPosix,
    "browser",
    browserParts[0] ?? "",
    "user-data",
  );
  const root = path.posix.join(defaultUserDataRoot, browserParts[2] ?? "", cacheDirectory);
  const override = resolveChromiumUserDataDirOverride(extraArgs ?? []);
  const effectiveUserDataRoot =
    override.kind === "absolute"
      ? normalizePosix(override.path)
      : override.kind === "none"
        ? defaultUserDataRoot
        : null;
  return {
    root,
    // The redirect may name this very directory or something deeper inside it, and then
    // these bytes are the live profile rather than a cache. An unresolvable switch is no
    // proof either, so it also keeps the tree archived. A redirect that leaves this
    // position out of the data root's ancestry keeps it a regenerable cache.
    prunable: effectiveUserDataRoot !== null && !isUnder(effectiveUserDataRoot, root),
  };
}

/**
 * Classifies a path against the managed Chromium layout, returning the cache root it
 * belongs to and whether that root may be omitted. One result drives both the omission
 * and the exceptions callers grant to owners nested inside the tree, so the two never
 * disagree about which directories are pruned.
 *
 * Only the `<user-data>/<profileDir>/<cache>` position is recognized; see the note above
 * on why the same names at the user-data root stay archived.
 */
export function matchChromiumCachePath(
  absolutePath: string,
  plan: VolatileFilterPlan,
): ChromiumCacheMatch | null {
  if (!absolutePath) {
    return null;
  }
  const filePosix = normalizePosix(absolutePath);
  for (const stateDir of plan.stateDirs) {
    if (!stateDir) {
      continue;
    }
    const match = matchChromiumCachePathInState(
      filePosix,
      normalizePosix(stateDir),
      plan.chromiumExtraArgs,
    );
    if (match) {
      return match;
    }
  }
  return null;
}

type VolatileFilterPlan = {
  /** Canonical state directories the filter should treat as volatile anchors. */
  stateDirs: string[];
  /**
   * Chrome launch arguments from `browser.extraArgs`. A `--user-data-dir` switch here
   * relocates the browser's data root and protects the cache position it covers.
   */
  chromiumExtraArgs?: readonly string[];
};

export function isVolatileBackupPath(absolutePath: string, plan: VolatileFilterPlan): boolean {
  if (!absolutePath) {
    return false;
  }
  const filePosix = normalizePosix(absolutePath);
  // Resolved once: the same match decides the cache omission here and the exception
  // callers grant to owners nested inside that tree.
  const chromiumCache = matchChromiumCachePath(filePosix, plan);

  for (const stateDir of plan.stateDirs) {
    if (!stateDir) {
      continue;
    }
    const stateDirPosix = normalizePosix(stateDir);

    if (
      isUnder(filePosix, stateDirPosix) &&
      isLegacyAuditMigrationBackupPath(filePosix, stateDirPosix)
    ) {
      return true;
    }
    const browserParts = relativePathParts(filePosix, path.posix.join(stateDirPosix, "browser"));
    if (
      browserParts.length === 3 &&
      browserParts[1] === "user-data" &&
      CHROMIUM_SINGLETON_FILES.has(browserParts[2] ?? "")
    ) {
      return true;
    }
    // Matching the cache root itself, not just its children, lets both the tar walker
    // and SQLite discovery skip the directory unopened instead of enumerating it. A
    // redirected data root keeps this position archived, so the match also decides
    // whether the tree is durable.
    if (chromiumCache?.prunable) {
      return true;
    }

    for (const [directories, extensions] of VOLATILE_DIRECTORY_RULES) {
      if (
        (!extensions || hasExtension(filePosix, extensions)) &&
        directories.some((directory) =>
          isUnder(filePosix, path.posix.join(stateDirPosix, directory)),
        )
      ) {
        return true;
      }
    }

    if (hasExtension(filePosix, [".jsonl", ".log"])) {
      const agentParts = relativePathParts(filePosix, path.posix.join(stateDirPosix, "agents"));
      if (agentParts.length >= 3 && agentParts[1] === "sessions") {
        return true;
      }
    }

    if (isUnder(filePosix, stateDirPosix) && isTransientBackupPath(filePosix)) {
      return true;
    }
  }

  return false;
}
