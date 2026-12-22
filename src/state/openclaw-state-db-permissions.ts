import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  statSync,
} from "node:fs";
import path from "node:path";
import { isManagedGitHubProfileId } from "../config/github-identity-profile-id.js";
import { resolveStateDir } from "../config/state-dir.js";
import { createDedupeCache } from "../infra/dedupe.js";
import { hasErrnoCode } from "../infra/errno.js";
import { applyPrivateModeSync, applyPrivateModeToFdSync } from "../infra/private-mode.js";
import { resolveSqliteDatabaseFilePaths } from "../infra/sqlite-files.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveOpenClawStateSqlitePath } from "./openclaw-state-db.paths.js";

const OPENCLAW_STATE_DIR_MODE = 0o700;
const OPENCLAW_STATE_FILE_MODE = 0o600;

const stateDbLog = createSubsystemLogger("state/db");

const chmodWarnedTargets = createDedupeCache({
  ttlMs: 0,
  maxSize: 4096,
});

function bestEffortChmodSync(target: string, mode: number): void {
  let result: ReturnType<typeof applyPrivateModeSync>;
  try {
    result = applyPrivateModeSync(target, mode);
  } catch (error) {
    if (
      !hasErrnoCode(error, "EPERM") ||
      !process.getuid ||
      statSync(target).uid === process.getuid()
    ) {
      throw error;
    }
    result = { applied: false, error };
  }
  if (result.applied || chmodWarnedTargets.check(target)) {
    return;
  }
  stateDbLog.warn(`skipped permission hardening for ${target}: ${String(result.error)}`);
}

const PRIVATE_STATE_STORES = Object.freeze([
  ["client", "credentials.sqlite"],
  ["control", "services.sqlite"],
] as const);

const UPDATE_CAPTURE_ROOT_SUFFIX = ".update-captures";

function bestEffortFchmodSync(fd: number, target: string, mode: number): void {
  let result: ReturnType<typeof applyPrivateModeToFdSync>;
  try {
    result = applyPrivateModeToFdSync(fd, target, mode);
  } catch (error) {
    if (
      !hasErrnoCode(error, "EPERM") ||
      !process.getuid ||
      fstatSync(fd).uid === process.getuid()
    ) {
      throw error;
    }
    result = { applied: false, error };
  }
  if (result.applied || chmodWarnedTargets.check(target)) {
    return;
  }
  stateDbLog.warn(`skipped permission hardening for ${target}: ${String(result.error)}`);
}

function openStorePathSync(target: string, directory: boolean): number | undefined {
  const flags =
    fsConstants.O_RDONLY |
    fsConstants.O_NOFOLLOW |
    (directory ? fsConstants.O_DIRECTORY : fsConstants.O_NONBLOCK);
  try {
    return openSync(target, flags);
  } catch (error) {
    if (hasErrnoCode(error, "ENOENT") || hasErrnoCode(error, "ENOTDIR")) {
      return undefined;
    }
    if (hasErrnoCode(error, "ELOOP") || hasErrnoCode(error, "EMLINK")) {
      stateDbLog.warn(`skipped permission restore for ${target}: symbolic link`);
      return undefined;
    }
    if (hasErrnoCode(error, "EACCES") || hasErrnoCode(error, "EPERM")) {
      if (!chmodWarnedTargets.check(target)) {
        stateDbLog.warn(`skipped permission restore for ${target}: ${String(error)}`);
      }
      return undefined;
    }
    throw error;
  }
}

function describesSamePathSync(fd: number, target: string): boolean {
  try {
    const opened = fstatSync(fd, { bigint: true });
    const named = lstatSync(target, { bigint: true });
    return opened.dev === named.dev && opened.ino === named.ino;
  } catch (error) {
    if (hasErrnoCode(error, "ENOENT") || hasErrnoCode(error, "ENOTDIR")) {
      return false;
    }
    throw error;
  }
}

function restoreAdmittedModeSync(
  fd: number,
  target: string,
  mode: number | "owner",
  kind: "directory" | "file",
): boolean {
  const opened = fstatSync(fd, { bigint: true });
  if (kind === "directory" ? !opened.isDirectory() : !opened.isFile()) {
    stateDbLog.warn(`skipped permission restore for ${target}: not a regular ${kind}`);
    return false;
  }
  if (!describesSamePathSync(fd, target)) {
    return false;
  }
  if (kind === "file" && opened.nlink !== 1n) {
    stateDbLog.warn(`skipped permission restore for ${target}: more than one link`);
    return false;
  }
  const uid = process.getuid?.();
  if (uid !== undefined && opened.uid !== BigInt(uid)) {
    return false;
  }
  const bits = opened.mode & 0o7777n;
  if ((bits & 0o007n) !== 0n) {
    return false;
  }
  if ((bits & 0o7070n) === 0n) {
    return true;
  }
  bestEffortFchmodSync(fd, target, mode === "owner" ? Number(bits & 0o700n) : mode);
  return true;
}

function restoreStoreDirectorySync(
  directory: string,
  files: readonly string[],
  modes: "fixed" | "owner",
): void {
  const directoryFd = openStorePathSync(directory, true);
  if (directoryFd === undefined) {
    return;
  }
  try {
    const directoryMode = modes === "owner" ? modes : OPENCLAW_STATE_DIR_MODE;
    const fileMode = modes === "owner" ? modes : OPENCLAW_STATE_FILE_MODE;
    if (!restoreAdmittedModeSync(directoryFd, directory, directoryMode, "directory")) {
      return;
    }
    for (const file of files) {
      if (!describesSamePathSync(directoryFd, directory)) {
        return;
      }
      const candidate = path.join(directory, file);
      const fileFd = openStorePathSync(candidate, false);
      if (fileFd === undefined) {
        continue;
      }
      try {
        restoreAdmittedModeSync(fileFd, candidate, fileMode, "file");
      } finally {
        closeSync(fileFd);
      }
    }
  } finally {
    closeSync(directoryFd);
  }
}

function childStoreDirectories(directory: string, accepts: (name: string) => boolean): string[] {
  const fd = openStorePathSync(directory, true);
  if (fd === undefined) {
    return [];
  }
  try {
    const entries = readdirSync(directory, { withFileTypes: true });
    if (!describesSamePathSync(fd, directory)) {
      return [];
    }
    return entries
      .filter((entry) => entry.isDirectory() && accepts(entry.name))
      .map((entry) => path.join(directory, entry.name));
  } catch (error) {
    if (hasErrnoCode(error, "ENOENT") || hasErrnoCode(error, "ENOTDIR")) {
      return [];
    }
    if (!hasErrnoCode(error, "EACCES") && !hasErrnoCode(error, "EPERM")) {
      throw error;
    }
    if (!chmodWarnedTargets.check(directory)) {
      stateDbLog.warn(`skipped permission restore for ${directory}: ${String(error)}`);
    }
    return [];
  } finally {
    closeSync(fd);
  }
}

export function restoreCodexRuntimeFileModes(stateDir: string): void {
  if (process.platform !== "win32") {
    restoreStoreDirectorySync(
      path.join(stateDir, "codex-runtime"),
      ["version", "config.toml"],
      "owner",
    );
  }
}

export function restorePrivateStateStoreModes(env: NodeJS.ProcessEnv): void {
  if (process.platform === "win32") {
    return;
  }
  const stateDir = path.resolve(resolveStateDir(env));
  restoreStoreDirectorySync(`${stateDir}${UPDATE_CAPTURE_ROOT_SUFFIX}`, [], "fixed");
  for (const [directory, file] of PRIVATE_STATE_STORES) {
    restoreStoreDirectorySync(
      path.join(stateDir, directory),
      resolveSqliteDatabaseFilePaths(file),
      "fixed",
    );
  }
  restoreCodexRuntimeFileModes(stateDir);
  const [github] = childStoreDirectories(
    path.join(stateDir, "credentials"),
    (name) => name === "github",
  );
  if (!github) {
    return;
  }
  const agentScopes = childStoreDirectories(path.join(github, "agents"), (name) =>
    /^[a-f0-9]{64}$/u.test(name),
  );
  const scopes = [path.join(github, "system"), path.join(github, "personal"), ...agentScopes];
  for (const scope of scopes) {
    for (const profile of childStoreDirectories(scope, isManagedGitHubProfileId)) {
      restoreStoreDirectorySync(profile, ["config.yml", "hosts.yml"], "owner");
    }
  }
}

function resolveStatePermissionDirectory(pathname: string, env: NodeJS.ProcessEnv) {
  const dir = path.dirname(pathname);
  const defaultPath = resolveOpenClawStateSqlitePath(env);
  const isDefaultStateDatabase = path.resolve(pathname) === path.resolve(defaultPath);
  if (isDefaultStateDatabase && dir !== path.dirname(defaultPath)) {
    throw new Error(`OpenClaw state database path resolved outside its state dir: ${pathname}`);
  }
  return { dir, isDefaultStateDatabase };
}

export function ensureOpenClawStatePermissions(
  pathname: string,
  env: NodeJS.ProcessEnv,
  options: { createDirectory?: boolean } = {},
): void {
  const { dir, isDefaultStateDatabase } = resolveStatePermissionDirectory(pathname, env);
  const dirExisted = existsSync(dir);
  if (options.createDirectory) {
    mkdirSync(dir, { recursive: true, mode: OPENCLAW_STATE_DIR_MODE });
  }
  if (isDefaultStateDatabase || !dirExisted) {
    bestEffortChmodSync(dir, OPENCLAW_STATE_DIR_MODE);
  }
  for (const candidate of resolveSqliteDatabaseFilePaths(pathname)) {
    if (existsSync(candidate)) {
      try {
        bestEffortChmodSync(candidate, OPENCLAW_STATE_FILE_MODE);
      } catch (error) {
        if (candidate === pathname || !hasErrnoCode(error, "ENOENT")) {
          throw error;
        }
      }
    }
  }
}

export function hasOpenClawStatePermissionDrift(pathname: string, env: NodeJS.ProcessEnv): boolean {
  const { dir, isDefaultStateDatabase } = resolveStatePermissionDirectory(pathname, env);
  const targets: Array<[string, number]> = resolveSqliteDatabaseFilePaths(pathname).map(
    (candidate) => [candidate, OPENCLAW_STATE_FILE_MODE],
  );
  if (isDefaultStateDatabase) {
    targets.push([dir, OPENCLAW_STATE_DIR_MODE]);
  }
  return targets.some(([target, mode]) => {
    try {
      return (statSync(target).mode & 0o7777) !== mode;
    } catch (error) {
      if (hasErrnoCode(error, "ENOENT")) {
        return false;
      }
      throw error;
    }
  });
}
