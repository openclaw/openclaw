import path from "node:path";
import { isLegacyAuditMigrationBackupPath } from "./backup-audit-paths.js";

const CHROMIUM_SINGLETON_FILES = new Set(["SingletonCookie", "SingletonLock", "SingletonSocket"]);
const VOLATILE_DIRECTORY_RULES = [
  [
    ["sandbox/skills-workspaces", "cache/control-ui-assets", "tmp/plugin-captures", "tmp/pg"],
    undefined,
  ],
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

type VolatileFilterPlan = {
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
    // Win32 realpath preserves an existing TMP/PG spelling on the state volume.
    if (path.win32.isAbsolute(stateDir) && path.win32.parse(stateDir).root.length > 1) {
      const relative = path.win32.relative(stateDir, absolutePath);
      if (/^tmp\\pg(?:\\|$)/iu.test(relative)) {
        return true;
      }
    }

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
