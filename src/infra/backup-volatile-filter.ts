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
 * Whether `browser.extraArgs` carries a `user-data-dir` switch in any spelling Chromium
 * accepts. Chromium trims each argument, accepts a switch behind one hyphen or two, reads a
 * value from the same token after `=`, takes a following token as the value, and stops at a
 * bare `--`; the backup cannot mirror all of that closely enough to name the effective root.
 * It does not have to: any such token means the launch configuration is not the managed
 * layout, which is the only case this filter treats as a regenerable cache. Checking for the
 * switch instead of its value is what keeps whitespace, `--` handling, and single-token
 * values from deciding whether profile bytes are dropped.
 */
function hasForwardedUserDataDirSwitch(extraArgs: readonly string[] | undefined): boolean {
  for (const arg of extraArgs ?? []) {
    const body = arg.trim().replace(/^--?/u, "");
    if (body === "user-data-dir" || body.startsWith("user-data-dir=")) {
      return true;
    }
  }
  return false;
}

/** The browser-owned thing a path under `<state>/browser` is, if any. */
export type ChromiumBrowserPathClassification =
  | Readonly<{ kind: "singleton" }>
  | Readonly<{
      kind: "cache";
      /** The `<user-data>/<profileDir>/<cache>` directory that contains the path. */
      root: string;
      /**
       * Whether the tree may be omitted. Only the managed layout — no forwarded
       * `user-data-dir` switch — proves the bytes are a cache, because a launch argument
       * cannot say which profile wrote a directory at an earlier start.
       */
      prunable: boolean;
    }>
  | Readonly<{ kind: "none" }>;

const BROWSER_PATH_NONE: ChromiumBrowserPathClassification = { kind: "none" };

/**
 * Classifies a path against the managed Chromium layout in one pass: the singleton files,
 * the cache position, and whether that position is disposable all come from a single
 * browser-relative split. Callers that also need the cache decision for an ancestor
 * exemption pass this result on instead of asking the layout a second time.
 *
 * Only the `<user-data>/<profileDir>/<cache>` position is recognized; see the note above
 * on why the same names at the user-data root stay archived.
 */
export function classifyChromiumBrowserPath(
  absolutePath: string,
  plan: VolatileFilterPlan,
): ChromiumBrowserPathClassification {
  if (!absolutePath) {
    return BROWSER_PATH_NONE;
  }
  const filePosix = normalizePosix(absolutePath);
  // Resolved once per call rather than per state root: the answer is a property of the
  // launch configuration, and only the managed layout may call a directory a cache.
  let prunable: boolean | undefined;
  for (const stateDir of plan.stateDirs) {
    if (!stateDir) {
      continue;
    }
    const browserParts = relativePathParts(
      filePosix,
      path.posix.join(normalizePosix(stateDir), "browser"),
    );
    // [profileName, "user-data", profileDir, cache, ...rest]
    if (browserParts[1] !== "user-data") {
      continue;
    }
    if (browserParts.length === 3) {
      if (CHROMIUM_SINGLETON_FILES.has(browserParts[2] ?? "")) {
        return { kind: "singleton" };
      }
      continue;
    }
    const cacheDirectory = browserParts[3];
    if (browserParts.length < 4 || !cacheDirectory) {
      continue;
    }
    if (!CHROMIUM_PROFILE_CACHE_DIRECTORIES.has(cacheDirectory)) {
      continue;
    }
    prunable ??= !hasForwardedUserDataDirSwitch(plan.chromiumExtraArgs);
    const root = path.posix.join(
      normalizePosix(stateDir),
      "browser",
      browserParts[0] ?? "",
      "user-data",
      browserParts[2] ?? "",
      cacheDirectory,
    );
    return { kind: "cache", root, prunable };
  }
  return BROWSER_PATH_NONE;
}

type VolatileFilterPlan = {
  /** Canonical state directories the filter should treat as volatile anchors. */
  stateDirs: string[];
  /**
   * Chrome launch arguments from `browser.extraArgs`. A `user-data-dir` switch here means
   * the browser's data root is operator-controlled, so no cache position is provably
   * regenerable and every one of them stays archived.
   */
  chromiumExtraArgs?: readonly string[];
};

/**
 * The single volatile verdict for one path. Callers that already classified the browser
 * layout pass that result in so both walkers consume one decision instead of re-deriving
 * it; everything else gets the classification from this call.
 */
export function isVolatileBackupPath(
  absolutePath: string,
  plan: VolatileFilterPlan,
  browserPath?: ChromiumBrowserPathClassification,
): boolean {
  if (!absolutePath) {
    return false;
  }
  const filePosix = normalizePosix(absolutePath);
  const browser = browserPath ?? classifyChromiumBrowserPath(filePosix, plan);
  // One browser-layout evaluation answers both browser questions below: whether this path
  // is a singleton and whether it sits in a disposable cache tree. Matching the cache root
  // itself, not just its children, lets both the tar walker and SQLite discovery skip the
  // directory unopened instead of enumerating it.
  if (browser.kind === "singleton" || (browser.kind === "cache" && browser.prunable)) {
    return true;
  }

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
