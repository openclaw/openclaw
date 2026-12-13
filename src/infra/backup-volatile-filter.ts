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

/**
 * Returns the pruned cache root that contains a path, or `null`. Only the
 * `<user-data>/<profileDir>/<cache>` position is recognized; see the note above on why
 * the same names at the user-data root stay archived.
 *
 * The root is returned rather than a boolean because callers must inspect the directory
 * before pruning it. `browser.extraArgs` is appended after OpenClaw's own
 * `--user-data-dir`, and Chromium honors the last switch, so an operator can point the
 * browser's user-data root at a path that occupies a cache position. Reading the
 * directory is the only way to tell a cache from a redirected data root.
 */
export function resolveChromiumCacheRootPath(
  absolutePath: string,
  plan: VolatileFilterPlan,
): string | null {
  if (!absolutePath) {
    return null;
  }
  const filePosix = normalizePosix(absolutePath);
  for (const stateDir of plan.stateDirs) {
    if (!stateDir) {
      continue;
    }
    const stateDirPosix = normalizePosix(stateDir);
    const browserParts = relativePathParts(filePosix, path.posix.join(stateDirPosix, "browser"));
    // [profileName, "user-data", profileDir, cache, ...rest]
    if (browserParts[1] !== "user-data" || browserParts.length < 4) {
      continue;
    }
    const cacheDirectory = browserParts[3];
    if (!cacheDirectory || !CHROMIUM_PROFILE_CACHE_DIRECTORIES.has(cacheDirectory)) {
      continue;
    }
    return path.posix.join(
      stateDirPosix,
      "browser",
      browserParts[0] ?? "",
      "user-data",
      browserParts[2] ?? "",
      cacheDirectory,
    );
  }
  return null;
}

function isChromiumCacheBackupPathAt(filePosix: string, stateDirPosix: string): boolean {
  const browserParts = relativePathParts(filePosix, path.posix.join(stateDirPosix, "browser"));
  if (browserParts[1] !== "user-data") {
    return false;
  }
  const userDataParts = browserParts.slice(2);
  return (
    userDataParts.length >= 2 && CHROMIUM_PROFILE_CACHE_DIRECTORIES.has(userDataParts[1] ?? "")
  );
}

type VolatileFilterPlan = {
  /** Canonical state directories the filter should treat as volatile anchors. */
  stateDirs: string[];
};

/**
 * Reports whether a path belongs to a pruned Chromium disk-cache tree. Callers that
 * protect an owner nested inside one use this to keep the tree traversable instead of
 * dropping the owner along with its pruned ancestor.
 */
export function isChromiumCacheBackupPath(absolutePath: string, plan: VolatileFilterPlan): boolean {
  if (!absolutePath) {
    return false;
  }
  const filePosix = normalizePosix(absolutePath);
  return plan.stateDirs.some(
    (stateDir) =>
      Boolean(stateDir) && isChromiumCacheBackupPathAt(filePosix, normalizePosix(stateDir)),
  );
}

export function isVolatileBackupPath(absolutePath: string, plan: VolatileFilterPlan): boolean {
  if (!absolutePath) {
    return false;
  }
  const filePosix = normalizePosix(absolutePath);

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
    // and SQLite discovery skip the directory unopened instead of enumerating it.
    if (isChromiumCacheBackupPathAt(filePosix, stateDirPosix)) {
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
