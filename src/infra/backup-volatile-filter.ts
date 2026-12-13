import path from "node:path";
import { isLegacyAuditMigrationBackupPath } from "./backup-audit-paths.js";
import { realpathExistingAncestorSync } from "./path-existence.js";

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

/** The Chromium data root the forwarded `user-data-dir` switch would select. */
type ResolvedUserDataDir =
  /** No forwarded switch: every profile keeps its default root beneath the state dir. */
  | Readonly<{ kind: "default" }>
  /** An absolute value, already resolved through whatever links its prefix contains. */
  | Readonly<{ kind: "path"; posix: string }>
  /** A value the backup cannot place, so no tree may be called a regenerable cache. */
  | Readonly<{ kind: "unknown" }>;

/**
 * Resolves the `user-data-dir` switch Chromium would honor. Chromium's `base::CommandLine`
 * accepts a switch behind one hyphen or two and keeps the last occurrence, while the managed
 * launcher appends `browser.extraArgs` after its own flag. Reading both spellings is what
 * keeps a forwarded redirect from being mistaken for an unmodified data root.
 */
function resolveChromiumUserDataDirOverride(extraArgs: readonly string[]): ResolvedUserDataDir {
  let value: string | undefined;
  for (let index = 0; index < extraArgs.length; index += 1) {
    const arg = extraArgs[index] ?? "";
    const prefixLength = arg.startsWith("--") ? 2 : arg.startsWith("-") ? 1 : 0;
    if (prefixLength === 0) {
      continue;
    }
    const body = arg.slice(prefixLength);
    const separator = body.indexOf("=");
    if ((separator === -1 ? body : body.slice(0, separator)) !== "user-data-dir") {
      continue;
    }
    if (separator !== -1) {
      value = body.slice(separator + 1);
      continue;
    }
    const next = extraArgs[index + 1];
    if (next !== undefined && !next.startsWith("-")) {
      value = next;
      index += 1;
    } else {
      value = "";
    }
  }
  return value === undefined ? { kind: "default" } : resolveUserDataDirValue(value);
}

/**
 * Places the switch value in the namespace the backup root uses. A relative, empty, or
 * link-unresolvable value is not evidence that a directory is disposable, so it keeps the
 * tree archived; a redirect spelled through a symlinked alias still compares correctly
 * because both sides resolve links in their existing prefix.
 */
function resolveUserDataDirValue(value: string): ResolvedUserDataDir {
  const trimmed = value.trim();
  if (!trimmed || !path.isAbsolute(trimmed)) {
    return { kind: "unknown" };
  }
  const resolved = realpathExistingAncestorSync(path.resolve(trimmed));
  return resolved ? { kind: "path", posix: normalizePosix(resolved) } : { kind: "unknown" };
}

type ChromiumLayout = Readonly<{
  /** `<state>/browser` in the spelling traversal uses, so reported roots share it. */
  browserRootPosix: string;
  /** The same root with links resolved: the namespace canonical backup roots use. */
  canonicalBrowserRootPosix: string;
}>;

type ChromiumClassificationPlan = Readonly<{
  layouts: readonly ChromiumLayout[];
  dataDir: ResolvedUserDataDir;
}>;

// The plan object is the policy's identity, so resolving state roots and the forwarded
// switch once per plan keeps links and argv parsing out of the per-path hot loop.
const classificationPlans = new WeakMap<VolatileFilterPlan, ChromiumClassificationPlan>();

function canonicalizeBrowserRoot(browserRootPosix: string): string {
  const resolved = realpathExistingAncestorSync(browserRootPosix);
  return resolved ? normalizePosix(resolved) : browserRootPosix;
}

function chromiumClassificationPlan(plan: VolatileFilterPlan): ChromiumClassificationPlan {
  const cached = classificationPlans.get(plan);
  if (cached) {
    return cached;
  }
  const layouts: ChromiumLayout[] = [];
  for (const stateDir of plan.stateDirs) {
    if (!stateDir) {
      continue;
    }
    const browserRootPosix = path.posix.join(normalizePosix(stateDir), "browser");
    layouts.push({
      browserRootPosix,
      canonicalBrowserRootPosix: canonicalizeBrowserRoot(browserRootPosix),
    });
  }
  const computed = {
    layouts,
    dataDir: resolveChromiumUserDataDirOverride(plan.chromiumExtraArgs ?? []),
  };
  classificationPlans.set(plan, computed);
  return computed;
}

/** The browser-owned thing a path under `<state>/browser` is, if any. */
export type ChromiumBrowserPathClassification =
  | Readonly<{ kind: "singleton" }>
  | Readonly<{
      kind: "cache";
      /** The `<user-data>/<profileDir>/<cache>` directory that contains the path. */
      root: string;
      /**
       * Whether the tree may be omitted. A cache position is only disposable while the
       * browser's effective data root sits outside it; everything beneath a real
       * user-data root is durable.
       */
      prunable: boolean;
    }>
  | Readonly<{ kind: "none" }>;

const BROWSER_PATH_NONE: ChromiumBrowserPathClassification = { kind: "none" };

/** Whether this cache position is regenerable rather than live profile data. */
function isCachePositionDisposable(
  dataDir: ResolvedUserDataDir,
  canonicalDefaultRoot: string,
  canonicalCacheRoot: string,
): boolean {
  // Both sides live in the resolved namespace, so a redirect spelled through an alias of
  // the state directory still compares against the right cache position.
  const effectiveRoot =
    dataDir.kind === "default"
      ? canonicalDefaultRoot
      : dataDir.kind === "path"
        ? dataDir.posix
        : null;
  // Without a forwarded switch the default root is the ancestor of every profile cache, so
  // the ordinary layout stays prunable. A redirect that lands on this position or above it
  // makes these bytes the live profile; an unresolvable value is no proof either.
  return effectiveRoot !== null && !isUnder(effectiveRoot, canonicalCacheRoot);
}

/**
 * Splits a path below the browser root, accepting either the spelling traversal produced or
 * the fully resolved one. Backup roots are canonical while operators configure whatever
 * alias they like, and a directory symlinked along either path would otherwise hide the
 * profile layout entirely.
 */
function browserRelativeParts(
  filePosix: string,
  layout: ChromiumLayout,
): Readonly<{ base: string; parts: string[] }> | undefined {
  const bases =
    layout.browserRootPosix === layout.canonicalBrowserRootPosix
      ? [layout.browserRootPosix]
      : [layout.browserRootPosix, layout.canonicalBrowserRootPosix];
  for (const base of bases) {
    if (isUnder(filePosix, base)) {
      return { base, parts: relativePathParts(filePosix, base) };
    }
  }
  return undefined;
}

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
  const { layouts, dataDir } = chromiumClassificationPlan(plan);
  for (const layout of layouts) {
    const match = browserRelativeParts(filePosix, layout);
    if (!match) {
      continue;
    }
    const browserParts = match.parts;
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
    const profileName = browserParts[0] ?? "";
    const profileDirectory = browserParts[2] ?? "";
    const root = path.posix.join(
      match.base,
      profileName,
      "user-data",
      profileDirectory,
      cacheDirectory,
    );
    // A redirect may name this very directory or something deeper inside it, and then
    // these bytes are the live profile rather than a cache.
    const prunable = isCachePositionDisposable(
      dataDir,
      path.posix.join(layout.canonicalBrowserRootPosix, profileName, "user-data"),
      path.posix.join(
        layout.canonicalBrowserRootPosix,
        profileName,
        "user-data",
        profileDirectory,
        cacheDirectory,
      ),
    );
    return { kind: "cache", root, prunable };
  }
  return BROWSER_PATH_NONE;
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
