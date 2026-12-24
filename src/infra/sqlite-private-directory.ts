import { createHash, randomUUID } from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { resolveStateDir } from "../config/state-dir.js";
import { resolveRequiredOsHomeDir } from "./home-dir.js";
import { markPrivateDirectoryCreationRefused } from "./private-directory-creation.js";
import {
  hasSqliteSnapshotCapacityCode,
  SqliteSnapshotCapacityError,
} from "./sqlite-snapshot-capacity-error.js";
import {
  resolveOpenClawTmpDirCandidates,
  resolvePreferredOpenClawTmpDir,
  UnsafeTempDirectoryError,
} from "./tmp-openclaw-dir.js";
import { createPrivateWindowsDirectory } from "./windows-private-directory.js";

const SQLITE_DIRECTORY_MODE = 0o700;

export async function createPrivateSqliteDirectory(directoryPath: string): Promise<void> {
  if (process.platform !== "win32") {
    await fs.mkdir(directoryPath, { mode: SQLITE_DIRECTORY_MODE });
    return;
  }
  createPrivateWindowsDirectory(directoryPath);
}

export function resolvePrivateSqliteSnapshotStagingRoot(
  env: NodeJS.ProcessEnv = process.env,
): string {
  try {
    return resolveSnapshotStagingRoot(env);
  } catch (error) {
    if (error instanceof Error && hasSqliteSnapshotCapacityCode(error)) {
      throw new SqliteSnapshotCapacityError(
        `SQLite snapshot staging root is unavailable: ${error.message}; free disk space/quota`,
        { cause: error },
      );
    }
    throw error;
  }
}

function resolveSnapshotTempSelection(env: NodeJS.ProcessEnv) {
  const updateTmp = env.OPENCLAW_UPDATE_IN_PROGRESS === "1" ? env.TMPDIR?.trim() : undefined;
  if (updateTmp && path.isAbsolute(updateTmp)) {
    return { root: updateTmp, namespaced: false, configuredCache: false };
  }
  const appData = process.platform === "win32" ? env.LOCALAPPDATA?.trim() : undefined;
  const defaultRoot = process.platform === "win32" ? "AppData/Local" : ".cache";
  const platformRoot = process.platform === "darwin" ? "Library/Caches" : defaultRoot;
  const configuredCache = [env.XDG_CACHE_HOME?.trim(), appData].find(
    (root) => root && path.isAbsolute(root),
  );
  const cacheRoot = configuredCache ?? path.join(resolveRequiredOsHomeDir(env), platformRoot);
  return { root: cacheRoot, namespaced: true, configuredCache: configuredCache !== undefined };
}

// Retain the enclosing roots: other installations may use sibling namespaces.
// This shares creation's selection without admitting or creating any directory.
export function resolvePrivateSqliteSnapshotTempRootCandidates(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const selected = resolveSnapshotTempSelection(env);
  const options = {
    preferredDir: path.join(selected.root, "openclaw"),
    tmpdir: () => selected.root,
  };
  if (!selected.namespaced) {
    return resolveOpenClawTmpDirCandidates(options);
  }
  const stateDir = resolveStateDir(env);
  const candidates = resolveOpenClawTmpDirCandidates({ ...options, stateDir });
  if (!selected.configuredCache) {
    // An unsafe default cache can send existing users to the general temp root.
    candidates.push(...resolveOpenClawTmpDirCandidates({ stateDir }));
  }
  return [...new Set(candidates)];
}

function resolveSnapshotStagingRoot(env: NodeJS.ProcessEnv): string {
  const selected = resolveSnapshotTempSelection(env);
  const options = {
    preferredDir: path.join(selected.root, "openclaw"),
    tmpdir: () => selected.root,
  };
  if (!selected.namespaced) {
    return resolvePreferredOpenClawTmpDir(options);
  }
  const stateDir = resolveStateDir(env);
  const installation = createHash("sha256").update(stateDir).digest("hex").slice(0, 24);
  fsSync.mkdirSync(selected.root, { recursive: true, mode: SQLITE_DIRECTORY_MODE });
  let admittedRoot: string;
  try {
    admittedRoot = resolvePreferredOpenClawTmpDir({ ...options, stateDir });
  } catch (error) {
    if (selected.configuredCache || !(error instanceof UnsafeTempDirectoryError)) {
      throw error;
    }
    admittedRoot = resolvePreferredOpenClawTmpDir({ stateDir });
  }
  const [enclosing = "", ...inside] = path.relative(admittedRoot, stateDir).split(path.sep);
  const namespace =
    inside.length > 0 && /^sqlite-[a-f0-9]{24}$/u.test(enclosing)
      ? enclosing
      : `sqlite-${installation}`;
  const directory = path.join(admittedRoot, namespace);
  fsSync.mkdirSync(directory, { recursive: true, mode: SQLITE_DIRECTORY_MODE });
  const stat = fsSync.lstatSync(directory);
  if (
    !stat.isDirectory() ||
    (process.getuid && stat.uid !== process.getuid()) ||
    (process.platform !== "win32" && (stat.mode & 0o077) !== 0)
  ) {
    throw new Error("SQLite snapshot namespace must be a private user-owned directory");
  }
  return directory;
}

export async function createPrivateSqliteTempDirectory(
  rootPath: string,
  prefix: string,
): Promise<string> {
  if (process.platform !== "win32") {
    return await fs.mkdtemp(path.join(rootPath, prefix));
  }
  const directoryPath = path.join(rootPath, `${prefix}${randomUUID()}`);
  await createPrivateSqliteDirectory(directoryPath);
  return directoryPath;
}

export function createPrivateSqliteTempDirectorySync(rootPath: string, prefix: string): string {
  if (process.platform !== "win32") {
    try {
      return fsSync.mkdtempSync(path.join(rootPath, prefix));
    } catch (error) {
      throw markPrivateDirectoryCreationRefused(error);
    }
  }
  const directoryPath = path.join(rootPath, `${prefix}${randomUUID()}`);
  createPrivateWindowsDirectory(directoryPath);
  return directoryPath;
}
