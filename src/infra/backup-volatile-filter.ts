import path from "node:path";
import { isLegacyAuditMigrationBackupPath } from "./backup-audit-paths.js";

// These live-mutation paths are transient or have durable equivalents in state;
// archiving their changing bytes would race the size captured by the tar header.
const CHROMIUM_SINGLETON_FILES = new Set(["SingletonCookie", "SingletonLock", "SingletonSocket"]);
// Chromium regenerates these disk caches on launch; archiving them bloats the backup
// and the SQLite header probe with tens of thousands of dispensable files (issue #217300).
//
// Matched by layout, not by bare name: only `<user-data>/<cache>` and
// `<user-data>/<profile>/<cache>` count. `Service Worker/CacheStorage` is deliberately
// absent: it backs the Cache API, so an application's offline response has no other
// copy and must stay in the archive. `WebStorage/<bucket>/CacheStorage` stays too.
const CHROMIUM_REGENERABLE_CACHE_DIRECTORIES = new Set([
  "Cache",
  "Code Cache",
  "GPUCache",
  "ShaderCache",
  "GrShaderCache",
  "DawnWebGPUCache",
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
 * True for a Chromium cache root and everything below it. Chromium writes disk
 * caches either at `<user-data>/<cache>` (GPU and shader caches) or at
 * `<user-data>/<profileDir>/<cache>`; deeper matches are deliberately ignored so
 * profile data that merely shares a cache name keeps being archived.
 */
function isChromiumCacheRoot(userDataParts: readonly string[]): boolean {
  const cacheRootDepth = userDataParts.findIndex((part) =>
    CHROMIUM_REGENERABLE_CACHE_DIRECTORIES.has(part),
  );
  return cacheRootDepth === 0 || cacheRootDepth === 1;
}

type VolatileFilterPlan = {
  /** Canonical state directories the filter should treat as volatile anchors. */
  stateDirs: string[];
};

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
    // Chromium disk caches sit either directly under user-data/ or one profile
    // directory below it. Matching the cache root itself (not only its children)
    // lets both the tar walker and SQLite discovery skip the directory unopened.
    if (browserParts[1] === "user-data" && isChromiumCacheRoot(browserParts.slice(2))) {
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
