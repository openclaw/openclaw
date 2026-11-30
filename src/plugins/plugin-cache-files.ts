import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { readRegularFileSync } from "@openclaw/fs-safe/advanced";
import { readFileDescriptorBoundedSync } from "../infra/boundary-file-read.js";
import { resolveRootPathSync } from "../infra/boundary-path.js";
import { materializeErrorStack } from "../infra/error-graph-internal.js";
import { FsSafeError } from "../infra/fs-safe.js";
import { parseJsonWithJson5Fallback } from "../utils/parse-json-compat.js";
import { openPluginRootFileSync } from "./path-safety.js";
import type {
  PluginDirectoryEntry,
  PluginEntryCheck,
  PluginFileCacheEntry,
  PluginJsonCacheResult,
  PluginStatFacts,
} from "./plugin-cache-files.types.js";
import { bindPluginCacheRoot, getPluginCacheRoot } from "./plugin-cache.js";

const DEFAULT_PLUGIN_METADATA_MAX_BYTES = 16 * 1024 * 1024;

// Metadata generations need type/identity facts, not Node's full filesystem objects.
class CachedFileType {
  readonly mode: number;

  constructor(mode: number) {
    this.mode = mode;
  }

  isFile() {
    return (this.mode & fs.constants.S_IFMT) === fs.constants.S_IFREG;
  }

  isDirectory() {
    return (this.mode & fs.constants.S_IFMT) === fs.constants.S_IFDIR;
  }

  isSymbolicLink() {
    return (this.mode & fs.constants.S_IFMT) === fs.constants.S_IFLNK;
  }
}

class CachedStat extends CachedFileType implements PluginStatFacts {
  readonly uid: number;
  readonly nlink: number;
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;

  constructor(stat: fs.Stats) {
    super(stat.mode);
    this.uid = stat.uid;
    this.nlink = stat.nlink;
    this.dev = stat.dev;
    this.ino = stat.ino;
    this.size = stat.size;
    this.mtimeMs = stat.mtimeMs;
  }
}

class CachedDirectoryEntry extends CachedFileType implements PluginDirectoryEntry {
  readonly name: string;

  constructor(entry: fs.Dirent) {
    super(
      entry.isFile()
        ? fs.constants.S_IFREG
        : entry.isDirectory()
          ? fs.constants.S_IFDIR
          : entry.isSymbolicLink()
            ? fs.constants.S_IFLNK
            : 0,
    );
    this.name = entry.name;
  }
}

function capturedPluginFile(
  filePath: string,
  rootRealPath: string,
  contents: Buffer,
  stat: fs.Stats,
): Extract<PluginFileCacheEntry, { ok: true }> {
  return {
    ok: true,
    path: filePath,
    rootRealPath,
    contents,
    hash: crypto.createHash("sha256").update(contents).digest("hex"),
    signature: { size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs },
  };
}

function entryKey(relativePath: string, rejectHardlinks: boolean): string {
  return JSON.stringify([path.normalize(relativePath), rejectHardlinks]);
}

function enforceFileSize(
  entry: PluginFileCacheEntry,
  maxBytes?: number,
  reason: "validation" | "io" = "validation",
  filePath?: string,
): PluginFileCacheEntry {
  if (
    entry.ok &&
    maxBytes !== undefined &&
    Math.max(entry.signature.size, entry.contents.length) > maxBytes
  ) {
    return {
      ok: false,
      failure: {
        ok: false,
        reason,
        error: new FsSafeError(
          "too-large",
          `File exceeds ${maxBytes} bytes: ${filePath ?? entry.path}`,
        ),
      },
    };
  }
  return entry;
}

function pathFacts(targetPath: string) {
  const absolute = path.resolve(targetPath);
  const root = getPluginCacheRoot(path.dirname(absolute));
  const key = path.basename(absolute);
  let facts = root.paths?.get(key);
  if (!facts) {
    facts = {};
    (root.paths ??= new Map()).set(key, facts);
  }
  return facts;
}

export function pluginCacheExistsSync(targetPath: string): boolean {
  const facts = pathFacts(targetPath);
  return (facts.exists ??= fs.existsSync(targetPath));
}

function resolveRealpath(targetPath: string): string {
  const absolute = path.resolve(targetPath);
  if (absolute === targetPath) {
    if (pathFacts(targetPath).nativeRealpath === targetPath) {
      return targetPath;
    }
    if (process.platform !== "win32") {
      const parent = path.dirname(targetPath);
      const stat = pluginCacheLstatSync(targetPath);
      if (parent !== targetPath && stat && !stat.isSymbolicLink()) {
        // Metadata shares ancestor facts until invalidation; actual opens validate independently.
        const realParent = pluginCacheRealpathSync(parent);
        if (realParent) {
          return path.join(realParent, path.basename(targetPath));
        }
      }
    } else if (pluginCacheRealpathSync(targetPath, true) === targetPath) {
      return targetPath;
    }
  }
  // The JavaScript resolver supports paths that the native resolver may reject.
  return fs.realpathSync(targetPath);
}

export function pluginCacheRealpathSync(targetPath: string, native = false): string | null {
  const facts = pathFacts(targetPath);
  const key = native ? "nativeRealpath" : "realpath";
  if (facts[key] === undefined) {
    try {
      facts[key] = native ? fs.realpathSync.native(targetPath) : resolveRealpath(targetPath);
      pathFacts(facts[key])[key] = facts[key];
    } catch {
      facts[key] = null;
    }
  }
  return facts[key];
}

/** A trusted owner that changes permissions replaces its own observed stat. */
export function refreshPluginCacheStat(targetPath: string): PluginStatFacts | null {
  pathFacts(targetPath).stat = undefined;
  return pluginCacheStatSync(targetPath);
}

export function pluginCacheStatSync(
  targetPath: string,
  throwOnError = false,
): PluginStatFacts | null {
  const facts = pathFacts(targetPath);
  if (facts.stat === undefined) {
    facts.statError = undefined;
    try {
      facts.stat = new CachedStat(fs.statSync(targetPath));
      facts.exists = true;
    } catch (error) {
      materializeErrorStack(error);
      facts.statError = error;
      facts.stat = null;
    }
  }
  if (facts.stat === null && throwOnError) {
    throw facts.statError;
  }
  return facts.stat;
}

/** Final symlink checks must retain lstat facts separately from followed target stats. */
export function pluginCacheLstatSync(targetPath: string): PluginStatFacts | null {
  const facts = pathFacts(targetPath);
  if (facts.lstat === undefined) {
    try {
      facts.lstat = new CachedStat(fs.lstatSync(targetPath));
    } catch {
      facts.lstat = null;
    }
  }
  return facts.lstat;
}

export function readPluginCacheDirectory(targetPath: string): PluginDirectoryEntry[] {
  const root = getPluginCacheRoot(targetPath);
  if (!root.directory) {
    try {
      root.directory = {
        ok: true,
        entries: fs
          .readdirSync(targetPath, { withFileTypes: true })
          .map((entry) => new CachedDirectoryEntry(entry)),
      };
    } catch (error) {
      materializeErrorStack(error);
      root.directory = { ok: false, error };
    }
  }
  if (!root.directory.ok) {
    throw root.directory.error;
  }
  return root.directory.entries;
}

/** Discovery validation is immutable metadata; actual imports validate their own file identity. */
export function checkPluginCacheEntry(params: {
  rootDir: string;
  relativePath: string;
  rejectHardlinks: boolean;
  rootRealPath?: string;
}): PluginEntryCheck {
  let root = getPluginCacheRoot(params.rootDir);
  const key = entryKey(params.relativePath, params.rejectHardlinks);
  const cached = root.checkedEntries?.get(key);
  if (cached) {
    return cached;
  }
  const absolutePath = path.resolve(params.rootDir, params.relativePath);
  let checked: PluginEntryCheck;
  if (!pluginCacheExistsSync(absolutePath)) {
    try {
      const resolved = resolveRootPathSync({
        absolutePath,
        rootPath: params.rootDir,
        rootCanonicalPath: params.rootRealPath,
        boundaryLabel: "plugin package directory",
      });
      root = bindPluginCacheRoot(params.rootDir, resolved.rootCanonicalPath);
      checked = {
        ok: true,
        path: resolved.canonicalPath,
        rootRealPath: resolved.rootCanonicalPath,
        exists: false,
      };
    } catch (error) {
      checked = { ok: false, reason: "validation", error };
    }
  } else {
    // A junction at the admitted root is trusted. Only replace the root spelling
    // when Windows supplied a child through a different (for example 8.3) alias.
    const opened = openPluginRootFileSync({
      filePath: absolutePath,
      rootPath: params.rootDir,
      rootRealPath: params.rootRealPath,
      boundaryLabel: "plugin package directory",
      rejectHardlinks: params.rejectHardlinks,
    });
    if (!opened.ok) {
      checked = opened;
    } else {
      fs.closeSync(opened.fd);
      root = bindPluginCacheRoot(params.rootDir, opened.rootRealPath);
      Object.assign(pathFacts(opened.path), { exists: true, stat: new CachedStat(opened.stat) });
      // Safe-open already resolved this path natively. Windows admission can rebase root aliases.
      if (process.platform !== "win32") {
        pathFacts(opened.path).nativeRealpath = opened.path;
      }
      checked = { ok: true, path: opened.path, rootRealPath: opened.rootRealPath, exists: true };
    }
  }
  if (!checked.ok) {
    materializeErrorStack(checked.error);
  }
  (root.checkedEntries ??= new Map()).set(key, checked);
  return checked;
}

/** Reads metadata once under its original boundary policy, including absence and invalid files. */
export function readPluginCacheFile(params: {
  rootDir: string;
  relativePath: string;
  rejectHardlinks: boolean;
  rootRealPath?: string;
  /** null preserves the uncapped bundle JSON contract; ordinary metadata stays bounded. */
  maxBytes?: number | null;
}): PluginFileCacheEntry {
  let root = getPluginCacheRoot(params.rootDir);
  const maxBytes =
    params.maxBytes === null ? undefined : (params.maxBytes ?? DEFAULT_PLUGIN_METADATA_MAX_BYTES);
  const key = entryKey(params.relativePath, params.rejectHardlinks);
  let cached = root.files?.get(key) ?? root.files?.get(JSON.stringify([key, maxBytes]));
  // A successful strict check also satisfies the bundled/raw-reader policy;
  // its failures never stand in for a more permissive read.
  if (!cached && !params.rejectHardlinks) {
    const strict = root.files?.get(entryKey(params.relativePath, true));
    cached = strict?.ok ? strict : undefined;
  }
  if (cached) {
    return enforceFileSize(cached, maxBytes);
  }
  const lexicalRoot = path.resolve(params.rootDir);
  const requestedPath = path.resolve(lexicalRoot, params.relativePath);
  const checked = root.checkedEntries?.get(key);
  if (pathFacts(requestedPath).exists === false || (checked && (!checked.ok || !checked.exists))) {
    const entry: PluginFileCacheEntry = {
      ok: false,
      failure: checked && !checked.ok ? checked : { ok: false, reason: "path" },
    };
    (root.files ??= new Map()).set(key, entry);
    return entry;
  }
  const canonicalRoot = params.rootRealPath ?? pluginCacheRealpathSync(lexicalRoot) ?? lexicalRoot;
  const canonicalCached = getPluginCacheRoot(canonicalRoot).files?.get(key);
  if (canonicalCached?.ok) {
    bindPluginCacheRoot(lexicalRoot, canonicalRoot);
    return enforceFileSize(canonicalCached, maxBytes);
  }
  const absolutePath = path.resolve(canonicalRoot, params.relativePath);
  const opened = openPluginRootFileSync({
    filePath: absolutePath,
    rootRealPath: canonicalRoot,
    rootPath: canonicalRoot,
    boundaryLabel: "plugin root",
    rejectHardlinks: params.rejectHardlinks,
    maxBytes,
  });
  let entry: PluginFileCacheEntry;
  if (!opened.ok) {
    entry = { ok: false, failure: opened };
    if (
      opened.reason === "path" &&
      opened.error &&
      typeof opened.error === "object" &&
      "code" in opened.error &&
      opened.error.code === "ENOENT"
    ) {
      pathFacts(requestedPath).exists = false;
      pathFacts(absolutePath).exists = false;
    }
  } else {
    root = bindPluginCacheRoot(lexicalRoot, opened.rootRealPath);
    try {
      const contents =
        maxBytes === undefined
          ? fs.readFileSync(opened.fd)
          : readFileDescriptorBoundedSync(opened.fd, maxBytes);
      entry = capturedPluginFile(opened.path, opened.rootRealPath, contents, opened.stat);
      Object.assign(pathFacts(absolutePath), { exists: true, stat: new CachedStat(opened.stat) });
      (root.checkedEntries ??= new Map()).set(key, {
        ok: true,
        path: opened.path,
        rootRealPath: opened.rootRealPath,
        exists: true,
      });
    } catch (error) {
      entry = {
        ok: false,
        failure: { ok: false, reason: "io", error },
        failurePhase: "read",
      };
    } finally {
      fs.closeSync(opened.fd);
    }
  }
  // fs-safe can report size rejection as a generic validation failure. Only successful
  // bytes satisfy other limits; failures retain the policy under which they were checked.
  if (!entry.ok) {
    materializeErrorStack(entry.failure.error);
  }
  (root.files ??= new Map()).set(entry.ok ? key : JSON.stringify([key, maxBytes]), entry);
  return entry;
}

/** Catalog files retain the regular-file policy, which rejects final symlinks but allows hardlinks. */
function readPluginCacheRegularFile(params: {
  filePath: string;
  maxBytes?: number;
}): PluginFileCacheEntry {
  const absolutePath = path.resolve(params.filePath);
  const lexicalRoot = path.dirname(absolutePath);
  const canonicalRoot = pluginCacheRealpathSync(lexicalRoot) ?? lexicalRoot;
  const root = bindPluginCacheRoot(lexicalRoot, canonicalRoot);
  const filename = path.basename(absolutePath);
  const key = JSON.stringify(["regular", filename]);
  const limitKey = JSON.stringify(["regular", filename, params.maxBytes]);
  let entry = root.files?.get(key) ?? root.files?.get(limitKey);
  // Absence is shared across reader policies; successful reads still require each policy's checks.
  if (!entry && pathFacts(absolutePath).exists === false) {
    entry = { ok: false, failure: { ok: false, reason: "path" } };
    (root.files ??= new Map()).set(key, entry);
  }
  if (!entry) {
    try {
      const { buffer: contents, stat } = readRegularFileSync({
        filePath: absolutePath,
        maxBytes: params.maxBytes,
      });
      entry = capturedPluginFile(path.join(canonicalRoot, filename), canonicalRoot, contents, stat);
      Object.assign(pathFacts(absolutePath), { exists: true, stat: new CachedStat(stat) });
      (root.files ??= new Map()).set(key, entry);
    } catch (error) {
      materializeErrorStack(error);
      entry = { ok: false, failure: { ok: false, reason: "io", error } };
      // A size rejection cannot stand in for an uncapped reader's policy.
      (root.files ??= new Map()).set(
        error instanceof FsSafeError && error.code === "too-large" ? limitKey : key,
        entry,
      );
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
        pathFacts(absolutePath).exists = false;
      }
    }
  }
  return enforceFileSize(entry, params.maxBytes, "io", absolutePath);
}

export function readPluginCacheJsonFile(
  filePath: string,
  options: { maxBytes?: number } = {},
): PluginJsonCacheResult {
  const file = readPluginCacheRegularFile({ filePath, ...options });
  return file.ok ? parsePluginCacheJson(file) : { ok: false, error: file.failure.error };
}

export function parsePluginCacheJson(
  file: Extract<PluginFileCacheEntry, { ok: true }>,
  options: { json5?: boolean } = {},
): PluginJsonCacheResult {
  const key = options.json5 ? "json5" : "json";
  if (!file[key]) {
    try {
      const source = file.contents.toString("utf8");
      file[key] = {
        ok: true,
        value: options.json5 ? parseJsonWithJson5Fallback(source) : JSON.parse(source),
      };
    } catch (error) {
      materializeErrorStack(error);
      file[key] = { ok: false, error };
    }
  }
  return file[key];
}
